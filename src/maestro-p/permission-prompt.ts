// Mid-turn permission prompts on a turn that does not bypass permissions.
//
// maestro-p bypasses permission prompts unless the caller names its own
// `--permission-mode` (Maestro's read-only mode is `plan`) or a
// `--permission-prompt-tool` (Maestro's Standard mode, see permission-tool.ts;
// withPermissionBypass). Such a turn meets prompts, and the TUI then waits for a
// person who is not at the terminal.
//
// With a prompt tool, the tool decides: maestro-p finds the tool call the prompt
// is for, asks the tool, and answers "Yes" (option 1, never an "always allow"
// option) or refuses with the tool's reason. Without one, it refuses, as
// `claude -p` refuses what it cannot ask about (measured: a plan-mode prompt for
// a plan file that resolves through a symlink ends `success`, the plan in the
// reply, the refused Write in `permission_denials`).
//
// A refusal moves the selector to the prompt's "No", opens the amendment with
// Tab, and sends a reason, so the model reads why and carries on. A plain "No"
// (or Esc) would interrupt the turn instead: claude answers "What should Claude
// do instead?" and the turn ends with no reply.
//
// The prompt is read by its SHAPE on a replayed grid (see dialog-shape.ts), so a
// conversation that quotes a prompt's wording is never answered.

import { canonicalJson } from '../shared/canonicalJson';
import { readDialogShape, SELECTOR_ROW_REGEX, type DialogShape } from './dialog-shape';

/** A tool permission prompt: "Do you want to <act>?" over numbered Yes / No options. */
export const PERMISSION_PROMPT_SHAPE: DialogShape = {
	heading: /^[\s│]*Do\s+you\s+want\s+to\b/i,
	option: /^[\s│]*(?:[›❯]\s*)?\d+\.\s+(?:Yes|No)\b.*$/i,
	target: /^[\s│]*(?:[›❯]\s*)?\d+\.\s+No\b.*$/i,
};

// The hint claude draws under a prompt whose "No" can carry a reason. It goes
// away once Tab has opened that reason's field.
const AMEND_HINT_REGEX = /tab\s*to\s*amend/i;

// The prompt is the last thing claude paints, its hint the prompt's last row.
const AMEND_HINT_LOOKBACK = 4096;

/**
 * Cheap pre-check on the ANSI-stripped output: whether its newest part can hold a
 * prompt worth replaying the screen for.
 */
export function mayShowPermissionPrompt(output: string): boolean {
	return AMEND_HINT_REGEX.test(output.slice(-AMEND_HINT_LOOKBACK));
}

/** What the amendment says. It becomes the refused tool call's result, which the model reads. */
export const PERMISSION_REFUSAL_REASON =
	'This turn runs with no one to approve tool calls, so this call was refused. Do not retry it; continue without it.';

/**
 * The state of a permission prompt on `screen` (a replayed grid):
 * - `none`: no prompt, or one this module must not answer (no amendment offered).
 * - `offered`: a prompt whose "No" can carry a reason; the field is still closed.
 * - `amending`: the reason's field is open, which only Tab on "No" does.
 */
export function readPermissionPrompt(screen: string): 'none' | 'offered' | 'amending' {
	const read = readDialogShape(screen, PERMISSION_PROMPT_SHAPE);
	if (read.kind !== 'shown') return 'none';
	if (read.rows.some((row) => AMEND_HINT_REGEX.test(row))) return 'offered';
	// No hint left: the field is open only if the selector sits on "No". A
	// prompt that never offered an amendment has its selector elsewhere and is
	// left alone.
	for (let i = read.rows.length - 1; i > 0; i -= 1) {
		if (!SELECTOR_ROW_REGEX.test(read.rows[i])) continue;
		return PERMISSION_PROMPT_SHAPE.target.test(read.rows[i]) ? 'amending' : 'none';
	}
	return 'none';
}

/** Longest reason typed into a prompt's amendment. */
export const PERMISSION_REASON_MAX_CHARS = 400;

/**
 * A reason as it can be typed into the amendment: one line, no control
 * characters (each is a keystroke to the TUI: Enter, Esc, Tab), and bounded.
 * Empty falls back to `fallback`.
 */
export function permissionAmendmentText(
	reason: string,
	fallback: string = PERMISSION_REFUSAL_REASON
): string {
	const text = reason
		.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	if (!text) return fallback;
	return text.length <= PERMISSION_REASON_MAX_CHARS
		? text
		: `${text.slice(0, PERMISSION_REASON_MAX_CHARS - 3).trimEnd()}...`;
}

/**
 * Whether the prompt's open field shows the whole reason, so Enter sends all of
 * it. Read from the prompt's own rows: the conversation above can show the reason
 * an earlier refusal sent. Compared without whitespace, in case the row wraps.
 */
export function permissionRefusalTyped(
	screen: string,
	reason: string = PERMISSION_REFUSAL_REASON
): boolean {
	const read = readDialogShape(screen, PERMISSION_PROMPT_SHAPE);
	if (read.kind !== 'shown') return false;
	return withoutWhitespace(read.rows.join('')).includes(withoutWhitespace(reason));
}

// The option that approves this one call. The others that start "Yes" also
// allow later calls ("always allow", "don't ask again", "switch to auto mode"),
// which a single decision must never grant.
const APPROVE_ONCE_ROW_REGEX = /^[\s│]*[›❯]\s*1\.\s+Yes\s*$/;

/** Whether the prompt is shown with its selector on plain "1. Yes". */
export function permissionApproveSelected(screen: string): boolean {
	const read = readDialogShape(screen, PERMISSION_PROMPT_SHAPE);
	if (read.kind !== 'shown') return false;
	for (let i = read.rows.length - 1; i > 0; i -= 1) {
		if (SELECTOR_ROW_REGEX.test(read.rows[i])) return APPROVE_ONCE_ROW_REGEX.test(read.rows[i]);
	}
	return false;
}

// The full-width rule claude draws above a prompt's box (the tool's title, its
// command or diff, then the heading).
const PROMPT_TOP_RULE_REGEX = /^\s*─{10,}\s*$/;
const PROMPT_BODY_MAX_ROWS = 60;

/**
 * The rows of the prompt's box above its heading: what the call does (a Bash
 * command, a file name, a diff, an MCP tool's description). Bounded by the rule
 * above the box, or by a row budget when the box has scrolled past the top.
 */
export function permissionPromptBody(screen: string): string | null {
	const rows = screen.split('\n');
	let heading = -1;
	for (let i = rows.length - 1; i >= 0; i -= 1) {
		if (PERMISSION_PROMPT_SHAPE.heading.test(rows[i])) {
			heading = i;
			break;
		}
	}
	if (heading < 0) return null;
	let top = Math.max(0, heading - PROMPT_BODY_MAX_ROWS);
	for (let i = heading - 1; i >= top; i -= 1) {
		if (PROMPT_TOP_RULE_REGEX.test(rows[i])) {
			top = i + 1;
			break;
		}
	}
	return rows.slice(top, heading).join('\n');
}

/** A tool call the transcript shows open, as a prompt may be asking about it. */
export interface PromptedToolCall {
	id: string;
	name: string;
	input: Record<string, unknown>;
}

// Calls that never ask for permission themselves: a Task's own tool calls ask.
const NEVER_PROMPTING_TOOLS = new Set(['Task', 'Agent']);

// The title rows claude draws at the top of a tool's box, and the tools each
// may be for. A box with another title is for any tool not named here.
const BASH_TITLE_ROW_REGEX = /^\s*Bash command\s*$/;
// A subagent's call carries its agent in the title: "Bash command · from the
// general-purpose agent".
const SUBAGENT_TITLE_SUFFIX_REGEX = /\s+·\s+from the .+ agent\s*$/;
const FILE_WRITE_TITLE_ROW_REGEX = /^\s*(?:Create|Edit|Overwrite) file\s*$/;
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// An MCP tool's box: "<server> <em dash> <Tool> Tool: (MCP)" over one
// "key: value" row per argument.
const MCP_TITLE_ROW_REGEX = /^\s*(.+?)\s+\u2014\s+(.+?)(?:\s+Tool:)?\s*\(MCP\)\s*$/;
const MCP_TOOL_NAME_REGEX = /^mcp__(.+?)__(.+)$/;
const FILE_INPUT_KEYS = ['file_path', 'notebook_path', 'path'];
const TARGET_INPUT_KEYS = ['url', 'query', 'pattern'];

// The dashed rules that split a prompt's box into sections: the title and
// what the call acts on, then the command, the arguments or a diff.
const SECTION_RULE_ROW_REGEX = /^\s*╌{5,}/;

function flatPromptText(text: string): string {
	return text.replace(/[\s│]+/g, '');
}

function alnumLower(text: string): string {
	return text.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** The box's sections, split at its dashed rules. */
function boxSections(rows: readonly string[]): string[][] {
	const sections: string[][] = [[]];
	for (const row of rows) {
		if (SECTION_RULE_ROW_REGEX.test(row)) sections.push([]);
		else sections[sections.length - 1].push(row);
	}
	return sections;
}

/**
 * Whether the prompt's body shows this call, on positive evidence only, every
 * comparison whole (never a substring or a prefix: `make` is not
 * `rm -rf out && make`):
 * - The box's kind agrees both ways: a "Bash command" box is for Bash alone, a
 *   box titled "(MCP)" for an MCP tool alone, a file box for a file tool.
 * - Bash: the command is a section of the box, or the description is the rest
 *   of the top section. A PreToolUse hook can rewrite the command the prompt
 *   shows (RTK turns `cat f` into `rtk read f`) while the transcript keeps the
 *   model's; the description is left alone.
 * - MCP: the title names the call's server and tool, and every argument of the
 *   call has its row.
 * - A file tool: the row under the title is the file's path (relative to the
 *   working directory, so the end of the call's absolute path).
 * - Any other tool: a row of the box is its URL, query or pattern.
 * Run on a call list read to the end of the transcript (see findPromptedCall),
 * where the prompt's own call is always present, so a second call that also
 * fits makes the match ambiguous rather than wrong.
 */
function promptShowsCall(call: PromptedToolCall, rows: readonly string[]): boolean {
	const sections = boxSections(rows);
	const top = sections[0].filter((row) => row.trim() !== '');
	const title = (top[0] ?? '').replace(SUBAGENT_TITLE_SUFFIX_REGEX, '');
	const isBash = call.name === 'Bash';
	const mcpName = MCP_TOOL_NAME_REGEX.exec(call.name);
	const mcpTitle = top.map((row) => MCP_TITLE_ROW_REGEX.exec(row)).find((m) => m !== null);
	if (BASH_TITLE_ROW_REGEX.test(title) !== isBash) return false;
	if ((mcpTitle !== undefined) !== (mcpName !== null)) return false;
	if (FILE_WRITE_TITLE_ROW_REGEX.test(title) && !FILE_WRITE_TOOLS.has(call.name)) return false;

	if (mcpName && mcpTitle) {
		if (alnumLower(mcpTitle[1]) !== alnumLower(mcpName[1])) return false;
		if (alnumLower(mcpTitle[2]) !== alnumLower(mcpName[2])) return false;
		const argRows = (sections[1] ?? []).map((row) => row.trim());
		return Object.keys(call.input).every((key) => argRows.some((row) => row.startsWith(`${key}:`)));
	}

	if (isBash) {
		const { command, description } = call.input;
		if (typeof command === 'string' && flatPromptText(command).length > 0) {
			const flat = flatPromptText(command);
			if (sections.slice(1).some((rowsOf) => flatPromptText(rowsOf.join('')) === flat)) return true;
		}
		if (typeof description === 'string' && flatPromptText(description).length > 0) {
			return flatPromptText(top.slice(1).join('')) === flatPromptText(description);
		}
		return false;
	}

	const shown = top.slice(1).map((row) => flatPromptText(row));
	for (const key of FILE_INPUT_KEYS) {
		const value = call.input[key];
		if (typeof value !== 'string') continue;
		const file = flatPromptText(value);
		if (shown.some((row) => row.length > 0 && (file === row || file.endsWith(`/${row}`)))) {
			return true;
		}
	}
	const boxRows = rows.map((row) => flatPromptText(row));
	return TARGET_INPUT_KEYS.some((key) => {
		const value = call.input[key];
		if (typeof value !== 'string') return false;
		const target = flatPromptText(value);
		const bare = flatPromptText(value.replace(/^https?:\/\//, ''));
		return target.length > 0 && boxRows.some((row) => row === target || row === bare);
	});
}

/**
 * The open call a prompt asks about, or null when the screen does not say which.
 *
 * A call matches only on positive evidence that the prompt shows it (see
 * promptShowsCall). One match is the call; several are only one call when they
 * are the same call twice (same tool, same input). Every other case is null,
 * and the prompt is refused: the prompt's own call may not be in the transcript
 * yet, and asking the user about another call would approve one they never saw.
 */
export function matchPromptedCall(
	calls: readonly PromptedToolCall[],
	body: string
): PromptedToolCall | null {
	const rows = body.split('\n');
	const matched = calls.filter(
		(call) => !NEVER_PROMPTING_TOOLS.has(call.name) && promptShowsCall(call, rows)
	);
	if (matched.length === 0) return null;
	const first = matched[0];
	const same = matched.every(
		(call) => call.name === first.name && canonicalJson(call.input) === canonicalJson(first.input)
	);
	return same ? first : null;
}

function withoutWhitespace(text: string): string {
	return text.replace(/\s+/g, '');
}

/** The prompt's heading row, for the stderr note. */
export function permissionPromptHeading(screen: string): string | null {
	const read = readDialogShape(screen, PERMISSION_PROMPT_SHAPE);
	return read.kind === 'shown' ? read.rows[0].replace(/^[\s│]+|[\s│]+$/g, '') : null;
}
