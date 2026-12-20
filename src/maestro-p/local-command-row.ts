// Transcript-side completion for slash-command prompts in run mode.
//
// A prompt that starts with `/` is not sent to the model: the TUI runs it as a
// slash command. Claude's built-in LOCAL commands (`/compact`, `/clear`,
// `/cost`, ...) never write an assistant `end_turn` row, so the run-mode loop,
// which finishes a turn on `end_turn`, rode the idle watchdog out to
// `--max-wait` and exited 3 (`timeout`) for a command that had already
// succeeded (issue #1754). `claude -p "/compact"` returns a success result in
// a few seconds.
//
// What every local command DOES write is its output, as the last row of the
// command. Two shapes are in the wild, depending on the claude version:
//
//   { type: 'user', message: { role: 'user',
//       content: '<local-command-stdout>Compacted (ctrl+o ...)</local-command-stdout>' } }
//
//   { type: 'system', subtype: 'local_command',
//       content: '<local-command-stdout>Goodbye!</local-command-stdout>' }
//
// Both are preceded by a `<command-name>/compact</command-name>` row, and a
// `/compact` additionally writes its `compact_boundary` and summary rows
// BEFORE the output row, so the output row is the one that means "done".
//
// Prompt commands (custom commands, skills) also start with `/` but expand
// into a model turn that ends with `end_turn` as usual; they write no
// `<local-command-stdout>` row, so they are unaffected.
//
// A command claude does not have writes neither: the TUI logs one
// `{ type: 'system', subtype: 'informational', content: 'Unknown command: /x' }`
// row and goes idle, so that row ends the turn too, as a failure.

import { stripAnsiCodes } from '../shared/stringUtils';

const OUTPUT_TAG = /<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/g;
const UNKNOWN_COMMAND = /^Unknown command: \/\S+/;

/** True when the TUI will run this prompt as a slash command. */
export function isSlashCommandPrompt(prompt: string): boolean {
	return prompt.trimStart().startsWith('/');
}

// The commands that move claude onto a new session: `/clear` and its aliases.
const SESSION_ROTATING_COMMANDS = new Set(['/clear', '/reset', '/new']);

/** True when this prompt is a command that moves claude onto a new session. */
export function rotatesSession(prompt: string): boolean {
	const command = prompt.trimStart().split(/\s/, 1)[0];
	return SESSION_ROTATING_COMMANDS.has(command);
}

/**
 * The sessions a new transcript was made from, read from its `derived-from` row
 * (`/clear` writes `{ sessions: [{ id: <cleared session>, via: 'clear' }] }`,
 * claude 2.1.353). Null for every other row.
 */
export function derivedFromSessionIds(entry: unknown): string[] | null {
	if (!entry || typeof entry !== 'object') return null;
	const row = entry as { type?: unknown; sessions?: unknown };
	if (row.type !== 'derived-from' || !Array.isArray(row.sessions)) return null;
	return row.sessions
		.map((s) => (s && typeof s === 'object' ? (s as { id?: unknown }).id : undefined))
		.filter((id): id is string => typeof id === 'string');
}

/**
 * The output of a local slash command when `entry` is the row that reports
 * it, ANSI-stripped and trimmed (possibly empty). Null for every other row,
 * including the `<command-name>` row that announces the command.
 */
export function localCommandOutput(entry: unknown): string | null {
	if (!entry || typeof entry !== 'object') return null;
	const e = entry as Record<string, unknown>;
	let content: unknown;
	if (e.type === 'system' && e.subtype === 'local_command') {
		content = e.content;
	} else if (e.type === 'user' && e.isMeta !== true && e.message && typeof e.message === 'object') {
		content = (e.message as { content?: unknown }).content;
	} else {
		return null;
	}
	const text = contentText(content);
	if (text === null) return null;
	const parts: string[] = [];
	let matched = false;
	for (const match of text.matchAll(OUTPUT_TAG)) {
		matched = true;
		parts.push(stripAnsiCodes(match[2]).trim());
	}
	return matched ? parts.filter(Boolean).join('\n') : null;
}

/**
 * Claude's refusal of a slash command it does not have (`Unknown command:
 * /commit`), ANSI-stripped and trimmed, when `entry` is that row. Null for
 * every other row.
 */
export function unknownSlashCommandError(entry: unknown): string | null {
	const text = informationalText(entry);
	return text !== null && UNKNOWN_COMMAND.test(text) ? text : null;
}

// A UserPromptSubmit hook that exits 2 blocks the prompt: claude records this
// informational row, puts the prompt back in its editor, and no turn follows
// (claude 2.1.353). `claude -p` ends there too, with the row's text as a
// successful result and no turns.
const PROMPT_BLOCKED_BY_HOOK = /^UserPromptSubmit operation blocked by hook\b/;

/**
 * Claude's notice that a UserPromptSubmit hook blocked the prompt, ANSI-stripped
 * and trimmed, when `entry` is that row. Null for every other row.
 */
export function promptBlockedByHookMessage(entry: unknown): string | null {
	const text = informationalText(entry);
	return text !== null && PROMPT_BLOCKED_BY_HOOK.test(text) ? text : null;
}

function informationalText(entry: unknown): string | null {
	if (!entry || typeof entry !== 'object') return null;
	const e = entry as Record<string, unknown>;
	if (e.type !== 'system' || e.subtype !== 'informational' || typeof e.content !== 'string') {
		return null;
	}
	return stripAnsiCodes(e.content).trim();
}

const COMMAND_NAME_TAG = /<command-name>(\/[^<\s]+)<\/command-name>/;

/** The command a `<command-name>` row announces (`/clear`), or null for every other row. */
export function localCommandName(entry: unknown): string | null {
	if (!entry || typeof entry !== 'object') return null;
	const e = entry as Record<string, unknown>;
	if (e.type !== 'user' || !e.message || typeof e.message !== 'object') return null;
	const text = contentText((e.message as { content?: unknown }).content);
	return text?.match(COMMAND_NAME_TAG)?.[1] ?? null;
}

/** True for a row of a conversation: a prompt the user sent or a reply. */
export function isConversationRow(entry: unknown): boolean {
	if (!entry || typeof entry !== 'object') return false;
	const e = entry as Record<string, unknown>;
	return e.type === 'assistant' || (e.type === 'user' && e.isMeta !== true);
}

function contentText(content: unknown): string | null {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return null;
	let text = '';
	for (const block of content) {
		if (!block || typeof block !== 'object') continue;
		const { type, text: blockText } = block as { type?: unknown; text?: unknown };
		if (type === 'tool_result') return null;
		if (type === 'text' && typeof blockText === 'string') text += blockText;
	}
	return text;
}
