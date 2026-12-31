/**
 * toolActivityLabel - turn a raw agent tool call into ONE short line of plain
 * English ("Read src/App.tsx", "Ran npm test", "Edited themes.ts").
 *
 * This is deliberately NOT `summarizeToolInput`
 * (`components/TerminalOutput/utils/toolSummaries.ts`). That helper builds the
 * verbose in-chat tool cell: every input key dumped as `key=value`, full
 * untruncated command text, plus a separate output preview. It is the right
 * thing for the chat transcript and the wrong thing for a live activity feed,
 * where the whole point is that a user glancing at the panel can tell at a
 * glance whether the agent is making progress or spinning in a loop.
 *
 * Tool names vary per provider (Claude Code `Read`/`Bash`/`Edit`, OpenCode
 * lowercase `read`/`bash`, Codex `shell`/`apply_patch`/`update_plan`, Copilot
 * `write_to_file`, Grok `run_terminal_command`/`search_replace`, Antigravity
 * `run_command`/`view_file` with PascalCase keys, MCP `mcp__server__tool`), so
 * matching is done on a normalized
 * name and every unknown tool still gets a usable "Used <name>" line rather than
 * being dropped.
 */

import { truncateCommand, truncatePath } from './formatters';
import { compactToolInput } from './toolOutput';

/** A tool call rendered as one short, human-readable line. */
export interface ToolActivityLabel {
	/** Past/present-tense verb phrase, e.g. `Read`, `Ran`, `Edited`. */
	verb: string;
	/** What it acted on: a path, command, pattern, or URL. May be empty. */
	target: string;
	/**
	 * Whether `target` is a LITERAL the user could paste into a shell or an
	 * editor (a path, a command, a glob, a regex, a URL) rather than prose we
	 * wrote about the call ("Verifying the harness (3/7)", "create issue").
	 *
	 * The activity feed renders a literal target as inline code - the same chip
	 * markdown backticks get - so a command reads as a command. Running prose
	 * through that treatment instead dresses an English sentence up as something
	 * you could run, which is why this is decided HERE, next to the code that
	 * knows which of the two it just built, and not guessed at by the renderer.
	 */
	targetIsCode: boolean;
}

/** Max characters of `target` shown on the single line. */
const MAX_TARGET_LENGTH = 72;

/**
 * Normalize a provider tool name for matching: lowercase and strip separators so
 * `write_to_file`, `writeToFile`, and `WriteToFile` all collapse to one key.
 */
function normalizeToolName(toolName: string): string {
	return toolName.toLowerCase().replace(/[-_\s]/g, '');
}

/** First string-valued key present on the input record, else undefined. */
function firstString(input: Record<string, unknown>, keys: string[]): string | undefined {
	for (const key of keys) {
		const value = input[key];
		if (typeof value === 'string' && value.trim()) return value.trim();
	}
	return undefined;
}

/**
 * Coerce a command value to a string. Codex and OpenCode deliver `command` as an
 * argv array (`['npm', 'test']`); Claude Code sends a single string.
 */
function commandString(value: unknown): string | undefined {
	if (typeof value === 'string' && value.trim()) return value.trim();
	if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string')) {
		return value.join(' ');
	}
	return undefined;
}

/**
 * Summarize a TodoWrite/update_plan payload as "<current task> (done/total)".
 * Mirrors the in-chat summary so the two surfaces agree on wording.
 */
function todoSummary(value: unknown): string | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const todos = value as Array<{
		content?: string;
		status?: string;
		activeForm?: string;
		step?: string;
	}>;
	const completed = todos.filter((t) => t.status === 'completed').length;
	const current = todos.find((t) => t.status === 'in_progress');
	const label =
		current?.activeForm || current?.content || current?.step || todos[0]?.content || todos[0]?.step;
	if (!label) return `${todos.length} tasks`;
	return `${label} (${completed}/${todos.length})`;
}

/**
 * `mcp__linear__create_issue` -> `linear: create issue`. MCP tool names are
 * server-namespaced and unreadable raw, but the two segments are meaningful.
 */
function mcpLabel(toolName: string): ToolActivityLabel | null {
	const match = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(toolName);
	if (!match) return null;
	const [, server, tool] = match;
	return { verb: `Called ${server}`, target: tool.replace(/_/g, ' '), targetIsCode: false };
}

/**
 * Describe a tool call as a single plain-language line.
 *
 * @param toolName - Raw provider tool name (e.g. `Bash`, `apply_patch`).
 * @param input - The tool's input payload. Some providers (Codex `apply_patch`,
 *   Copilot) send a raw string instead of an object; both are handled.
 */
export function describeToolActivity(toolName: string, input: unknown): ToolActivityLabel {
	const name = (toolName || '').trim();
	const record: Record<string, unknown> =
		input && typeof input === 'object' && !Array.isArray(input)
			? (input as Record<string, unknown>)
			: {};
	// A raw-string input is the payload itself (a patch body, a command), so it
	// stands in for whatever key the object form would have used.
	const rawInput = typeof input === 'string' ? input.trim() : undefined;

	const filePath = firstString(record, [
		'file_path',
		'filePath',
		'notebook_path',
		'notebookPath',
		'path',
		'file',
		'target_file',
		// Antigravity spells its parameters in PascalCase (one 'Path' from agy 1.6).
		'Path',
		'AbsolutePath',
		'TargetFile',
		'DirectoryPath',
		'SearchPath',
		'SearchDirectory',
	]);
	const command =
		commandString(record.command ?? record.cmd ?? record.script ?? record.CommandLine) ?? rawInput;
	const pattern = firstString(record, ['pattern', 'regex', 'query', 'search', 'Query', 'Pattern']);
	const url = firstString(record, ['url', 'uri', 'Url']);

	const shorten = (value: string | undefined, isPath: boolean): string => {
		if (!value) return '';
		return isPath
			? truncatePath(value, MAX_TARGET_LENGTH)
			: truncateCommand(value, MAX_TARGET_LENGTH);
	};

	const mcp = mcpLabel(name);
	if (mcp) return mcp;

	switch (normalizeToolName(name)) {
		case 'read':
		case 'view':
		case 'readfile':
		case 'viewfile':
		case 'catfile':
			return { verb: 'Read', target: shorten(filePath, true), targetIsCode: true };

		case 'write':
		case 'writefile':
		case 'writetofile':
		case 'createfile':
		case 'create':
			return { verb: 'Wrote', target: shorten(filePath, true), targetIsCode: true };

		case 'edit':
		case 'multiedit':
		case 'strreplace':
		case 'strreplaceeditor':
		case 'strreplacebasededittool':
		case 'applypatch':
		case 'patch':
		case 'editfile':
		case 'searchreplace':
		case 'replacefilecontent':
		case 'multireplacefilecontent':
			// Codex sends apply_patch as one raw diff string with no path field;
			// fall back to the patch body so the line is not left bare.
			return {
				verb: 'Edited',
				target: shorten(filePath ?? rawInput, !!filePath),
				targetIsCode: true,
			};

		case 'notebookedit':
			return { verb: 'Edited notebook', target: shorten(filePath, true), targetIsCode: true };

		case 'bash':
		case 'shell':
		case 'sh':
		case 'execcommand':
		case 'localshell':
		case 'runcommand':
		case 'terminal':
		case 'runterminalcmd':
		case 'runterminalcommand':
			return { verb: 'Ran', target: shorten(command, false), targetIsCode: true };

		case 'bashoutput':
			return { verb: 'Checked background output', target: '', targetIsCode: false };

		case 'killshell':
		case 'killbash':
			return { verb: 'Stopped a background command', target: '', targetIsCode: false };

		case 'grep':
		case 'search':
		case 'ripgrep':
		case 'searchfiles':
		case 'grepsearch':
			return { verb: 'Searched for', target: shorten(pattern, false), targetIsCode: true };

		case 'glob':
		case 'find':
		case 'fileglob':
		case 'globfilesearch':
		case 'findbyname':
			return {
				verb: 'Looked for files matching',
				target: shorten(pattern, false),
				targetIsCode: true,
			};

		case 'ls':
		case 'list':
		case 'listdirectory':
		case 'listdir':
			return { verb: 'Listed', target: shorten(filePath, true), targetIsCode: true };

		case 'webfetch':
		case 'fetch':
			return { verb: 'Fetched', target: shorten(url, false), targetIsCode: true };

		case 'websearch':
			return { verb: 'Searched the web for', target: shorten(pattern, false), targetIsCode: false };

		case 'task':
		case 'agent':
		case 'dispatchagent':
			return {
				verb: 'Delegated to a subagent',
				target: shorten(firstString(record, ['description', 'prompt', 'subagent_type']), false),
				targetIsCode: false,
			};

		case 'todowrite':
		case 'updateplan':
		case 'todoread':
			return {
				verb: 'Updated the task list',
				target: shorten(todoSummary(record.todos ?? record.plan ?? record.steps), false),
				targetIsCode: false,
			};

		case 'askuserquestion':
			return { verb: 'Asked you a question', target: '', targetIsCode: false };

		case 'exitplanmode':
			return { verb: 'Presented a plan', target: '', targetIsCode: false };

		default: {
			// Unknown tool: still emit a line. Prefer whichever recognizable field
			// the payload carried so the user sees more than a bare tool name.
			const fallback = filePath ?? command ?? pattern ?? url;
			return {
				verb: `Used ${name || 'a tool'}`,
				target: shorten(fallback, fallback === filePath),
				// Whatever the fallback found is a path, command, pattern, or URL.
				targetIsCode: true,
			};
		}
	}
}

/** What a tool call is FOR, with the literal it ran or touched kept apart. */
export interface ToolIntent {
	/** Plain words: the agent's own description of the call, else our verb for it. */
	text: string;
	/** The command, path or pattern, when there is one. */
	code?: string;
}

/** Max characters of `code` kept. A row truncates it to fit; this only bounds what is sent. */
const MAX_INTENT_CODE_LENGTH = 200;

/** The `cd <dir> &&` an agent opens most commands with. It hides the command in a one-line row. */
const LEADING_CD = /^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&]+)\s*(?:&&|;|\n)\s*(?=\S)/;

/**
 * Describe a tool call by its purpose. `describeToolActivity()` names what was run; an agent often
 * says why in the call's own `description` ("Fetch the review packets"), and that reads better than
 * the shell line that does it. The description is trusted only beside a command or a script: on
 * other tools (create an issue, save a note) a `description` field is the content being written.
 */
export function describeToolIntent(toolName: string, input: unknown): ToolIntent {
	const record: Record<string, unknown> =
		input && typeof input === 'object' && !Array.isArray(input)
			? (input as Record<string, unknown>)
			: {};
	const command =
		commandString(record.command ?? record.cmd ?? record.script ?? record.CommandLine) ??
		firstString(record, ['code']);
	if (command) {
		const { verb } = describeToolActivity(toolName, input);
		return {
			text: firstString(record, ['description']) ?? (/^(Called|Used) /.test(verb) ? 'Ran' : verb),
			code: truncateCommand(command.replace(LEADING_CD, ''), MAX_INTENT_CODE_LENGTH),
		};
	}
	const { verb, target, targetIsCode } = describeToolActivity(toolName, input);
	if (!target) return { text: verb };
	return targetIsCode ? { text: verb, code: target } : { text: `${verb} ${target}` };
}

/**
 * How a tool call ended, as the activity feed renders it. `running` is also
 * what we show when a provider sends no status at all - an unfinished call is
 * the honest reading of "we saw it start and never saw it end".
 *
 * Lives here rather than in the store because it is decided from the same raw
 * provider payload `describeToolActivity` reads, and the two must be derived
 * together: a row's glyph and its text describe one event.
 */
export type ToolActivityStatus = 'running' | 'completed' | 'failed';

/** The tool lifecycle payload, as providers deliver it over IPC. */
interface ToolActivityState {
	status?: unknown;
	/** Codex `command_execution` carries the shell's exit code here. */
	exitCode?: unknown;
	exit_code?: unknown;
	/** Claude/Pi/Oh My Pi spell the same outcome as a boolean. */
	isError?: unknown;
	is_error?: unknown;
}

/** A finished-and-fine wording, in the spellings providers actually send. */
const COMPLETED_STATUSES = new Set(['completed', 'complete', 'success', 'succeeded', 'done']);
/** A finished-and-broken wording. */
const FAILED_STATUSES = new Set(['failed', 'failure', 'error', 'errored', 'cancelled', 'canceled']);

/** The first numeric exit code the payload carries, in either spelling. */
function exitCodeOf(state: ToolActivityState): number | undefined {
	for (const value of [state.exitCode, state.exit_code]) {
		if (typeof value === 'number' && Number.isFinite(value)) return value;
	}
	return undefined;
}

/**
 * Decide how a tool call ended from its raw provider payload.
 *
 * The provider's `status` word is NOT enough on its own. Codex reports a shell
 * command that exited non-zero as `status: 'completed'` and puts the failure in
 * `exit_code` (see `transformItemCompleted` in `codex-output-parser.ts`), so a
 * feed that trusted the word alone drew a check mark next to a failed build.
 * That is precisely the row an operator is scanning for: the whole reason to
 * watch an Auto Run is to catch it grinding on something that is not working.
 *
 * So the failure signals win over the status word, in this order:
 *  1. a non-zero exit code, or an `isError` flag;
 *  2. an explicitly failed status word;
 *  3. an explicitly completed status word, or a zero exit code from a provider
 *     that sent no word at all;
 *  4. otherwise still running - the reading that cannot mislead, because it
 *     resolves itself the moment a completion arrives.
 */
export function describeToolActivityStatus(state: unknown): ToolActivityStatus {
	const record: ToolActivityState =
		state && typeof state === 'object' ? (state as ToolActivityState) : {};

	const exitCode = exitCodeOf(record);
	if (exitCode !== undefined && exitCode !== 0) return 'failed';
	if (record.isError === true || record.is_error === true) return 'failed';

	const status = typeof record.status === 'string' ? record.status.trim().toLowerCase() : '';
	if (FAILED_STATUSES.has(status)) return 'failed';
	if (COMPLETED_STATUSES.has(status)) return 'completed';
	if (exitCode === 0) return 'completed';
	return 'running';
}

/** The longest status word a tool state keeps (`toolActivityState()`). */
const MAX_TOOL_STATUS_CHARS = 64;

/**
 * The part of a provider's tool state the Thought Stream reads, and nothing else: `input` (capped
 * by `compactToolInput()`) for the line, and the outcome fields `describeToolActivityStatus()`
 * reads for the glyph. A tool's output (a whole file read, a shell's output) is dropped, so a
 * tool event that crosses a process or a machine carries a few hundred bytes, not the result.
 * Undefined for a state that is not an object.
 */
export function toolActivityState(state: unknown): Record<string, unknown> | undefined {
	if (!state || typeof state !== 'object' || Array.isArray(state)) return undefined;
	const record = state as Record<string, unknown>;
	const kept: Record<string, unknown> = {};
	if (record.input !== undefined) kept.input = compactToolInput(record.input).input;
	if (typeof record.status === 'string')
		kept.status = record.status.slice(0, MAX_TOOL_STATUS_CHARS);
	for (const key of ['exitCode', 'exit_code'] as const) {
		const value = record[key];
		if (typeof value === 'number' && Number.isFinite(value)) kept[key] = value;
	}
	for (const key of ['isError', 'is_error'] as const) {
		if (typeof record[key] === 'boolean') kept[key] = record[key];
	}
	return kept;
}
