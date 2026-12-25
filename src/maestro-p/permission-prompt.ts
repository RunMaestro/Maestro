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

import * as os from 'os';
import * as path from 'path';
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

// Claude repaints only the cells that changed, so a letter already on screen is
// missing from its output (seen on 2.1.357: "tab to mend ·ctrl+x rrepot"). The
// pre-check therefore takes any one of the prompt's texts; the replayed screen,
// which is whole, decides.
const PROMPT_TRACE_REGEXES: readonly RegExp[] = [
	AMEND_HINT_REGEX,
	/do\s*you\s*want\s*to/i,
	/\d\.\s*yes\b/i,
	/esc\s*to\s*cancel/i,
];

/**
 * Cheap pre-check on the ANSI-stripped output: whether its newest part can hold a
 * prompt worth replaying the screen for. It may say yes with no prompt on screen,
 * never no with one there.
 */
export function mayShowPermissionPrompt(output: string): boolean {
	const newest = output.slice(-AMEND_HINT_LOOKBACK);
	return PROMPT_TRACE_REGEXES.some((trace) => trace.test(newest));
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
	/**
	 * The subagent type that made the call ('' when its meta did not say), or
	 * absent for the main thread. A box names the subagent it asks for.
	 */
	agent?: string;
}

// Calls that never ask for permission themselves: a Task's own tool calls ask.
const NEVER_PROMPTING_TOOLS = new Set(['Task', 'Agent']);

// The title rows claude draws at the top of a tool's box, and the tools each
// may be for. A box with another title is for any tool not named here.
const BASH_TITLE_ROW_REGEX = /^\s*Bash command\s*$/;
// A subagent's call carries its agent in the title: "Bash command · from the
// general-purpose agent".
const SUBAGENT_TITLE_SUFFIX_REGEX = /\s+·\s+from the (.+) agent\s*$/;
const FILE_WRITE_TITLE_ROW_REGEX = /^\s*(?:Create|Edit|Overwrite) file\s*$/;
const MCP_BOX_TITLE_ROW_REGEX = /^\s*Tool use\s*$/;
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// The file tools measured to draw one of those titles (claude 2.1.353).
const FILE_BOX_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
// An MCP tool's box: "<server> <em dash> <Tool> Tool: (MCP)" over one
// "key: value" row per argument (a long value continues on boxed rows).
const MCP_TITLE_ROW_REGEX = /^\s*(.+?)\s+\u2014\s+(.+?)(?:\s+Tool:)?\s*\(MCP\)\s*$/;
const MCP_TOOL_NAME_REGEX = /^mcp__(.+?)__(.+)$/;
const MCP_ARG_ROW_REGEX = /^ (?![\s│])("[^"]*"|[^\s:"]+):(?:\s(.*))?$/;
const FILE_INPUT_KEYS = ['file_path', 'notebook_path', 'path'];
// Text a box draws its frame with, the mark of a cut value, and characters a
// terminal does not show as written (control and format characters, such as a
// zero-width space or a bidi override, a lone surrogate, a private-use or an
// unassigned code point, which a terminal draws as it likes). A call whose
// shown text holds any of
// them could fake the box's layout, or not equal its own box, and so leave a
// decoy call the only one that matches. A command may hold tabs and newlines;
// a path may not.
const BOX_TEXT_HAZARD_REGEX = /[─╌│…\u{FFFD}\p{Cf}\p{Cs}\p{Co}\p{Cn}]|(?![\t\n])\p{Cc}/u;
const PATH_HAZARD_REGEX = /[\t\n]/;
const TARGET_INPUT_KEYS = ['url', 'query', 'pattern'];
// What sits in front of a command row: one space, or " │ ".
const COMMAND_ROW_PREFIX_REGEX = /^\s?(?:\s*│\s?)?/;

// The dashed rules that split a prompt's box into sections: the title and
// what the call acts on, then the command, the arguments or a diff.
const SECTION_RULE_ROW_REGEX = /^\s*╌{5,}/;

/**
 * Text as compared with the box: without whitespace (a wrap can drop or add
 * it), the box's side rule, combining marks or default-ignorable characters
 * (a terminal may draw them, merge them or drop them). Both sides lose the
 * same characters, so a call still equals its own box, and a decoy that
 * differs only in them is ambiguous with it.
 */
function flatPromptText(text: string): string {
	return text.replace(/[\s│\p{M}\p{Default_Ignorable_Code_Point}]+/gu, '');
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
 * An MCP box's arguments, key to flattened value, or null when a row is not an
 * argument or its continuation.
 */
function mcpArgumentRows(rows: readonly string[]): Map<string, string> | null {
	const args = new Map<string, string>();
	let key: string | null = null;
	for (const row of rows) {
		if (row.trim() === '') continue;
		const m = MCP_ARG_ROW_REGEX.exec(row);
		if (m) {
			key = m[1].replace(/^"(.*)"$/, '$1');
			if (args.has(key)) return null;
			args.set(key, flatPromptText(m[2] ?? ''));
		} else if (key !== null && /^\s{2,}/.test(row)) {
			args.set(key, args.get(key) + flatPromptText(row));
		} else {
			return null;
		}
	}
	return args;
}

/**
 * The ways claude draws an MCP argument's value, flattened: as JavaScript (bare
 * identifier keys), and a string also bare (a long one sits in a boxed block).
 */
function mcpValueForms(value: unknown): string[] {
	const json = JSON.stringify(value);
	if (json === undefined) return [];
	const forms = [flatPromptText(json.replace(/"([A-Za-z_$][\w$]*)":/g, '$1:'))];
	if (typeof value === 'string') forms.push(flatPromptText(value));
	return forms;
}

/** A path as the box shows it, resolved the way claude shortens it. */
function resolveShownPath(shown: string, cwd: string): string {
	const expanded = shown.startsWith('~/') ? path.join(os.homedir(), shown.slice(2)) : shown;
	return path.resolve(cwd, expanded);
}

/**
 * How the prompt's body shows this call: as it is, or as the command a
 * PreToolUse hook rewrote it to; null when the body does not show it. Positive
 * evidence only, every comparison whole (never a substring or a prefix:
 * `make` is not `rm -rf out && make`):
 * - The box's kind agrees both ways: a "Bash command" box is for Bash alone, a
 *   box titled "(MCP)" for an MCP tool alone, a file box for a file tool.
 * - Bash: a section of the box is the command, or the rest of the top section
 *   is the description. A hook can rewrite the command the prompt shows (RTK
 *   turns `cat f` into `rtk read f`) while the transcript keeps the model's,
 *   and the description is left alone; then the shown command is what runs,
 *   so it is what the call is asked about.
 * - MCP: the title names the call's server and tool, and the box shows each
 *   argument, no other, with its value.
 * - A file tool: the row under the title is the file's path, resolved from
 *   the working directory as claude shortens it.
 * - Any other tool: a row of the box is its URL, query or pattern.
 */
function promptShows(
	call: PromptedToolCall,
	rows: readonly string[],
	cwd: string
): PromptedToolCall | null {
	const sections = boxSections(rows);
	const top = sections[0].filter((row) => row.trim() !== '');
	// The box's kind and thread come from its title row alone: claude writes
	// it, the model does not. A call matches only a box of its own thread (the
	// main thread's, or its subagent type's), so another thread's call can
	// never stand in for one that is not recorded yet.
	const titleRow = top[0] ?? '';
	const boxAgent = SUBAGENT_TITLE_SUFFIX_REGEX.exec(titleRow)?.[1];
	if (boxAgent === undefined ? call.agent !== undefined : !sameAgent(call.agent, boxAgent)) {
		return null;
	}
	const title = titleRow.replace(SUBAGENT_TITLE_SUFFIX_REGEX, '');
	const isBash = call.name === 'Bash';
	const mcpName = MCP_TOOL_NAME_REGEX.exec(call.name);
	const mcpTitle = MCP_BOX_TITLE_ROW_REGEX.test(title)
		? MCP_TITLE_ROW_REGEX.exec(top[1] ?? '')
		: null;
	if (BASH_TITLE_ROW_REGEX.test(title) !== isBash) return null;
	if ((mcpTitle !== null) !== (mcpName !== null)) return null;
	const fileTitle = FILE_WRITE_TITLE_ROW_REGEX.test(title);
	if (fileTitle && !FILE_WRITE_TOOLS.has(call.name)) return null;
	if (!fileTitle && FILE_BOX_TOOLS.has(call.name)) return null;

	if (mcpName && mcpTitle) {
		if (alnumLower(mcpTitle[1]) !== alnumLower(mcpName[1])) return null;
		if (alnumLower(mcpTitle[2]) !== alnumLower(mcpName[2])) return null;
		const shown = mcpArgumentRows(sections[1] ?? []);
		const keys = Object.keys(call.input);
		if (!shown || shown.size !== keys.length) return null;
		const same = keys.every((key) => {
			const value = shown.get(key);
			return value !== undefined && mcpValueForms(call.input[key]).includes(value);
		});
		return same ? call : null;
	}

	if (isBash) {
		const { command, description } = call.input;
		const commandRows = sections[1] ?? [];
		const shownCommand = flatPromptText(commandRows.join(''));
		if (typeof command === 'string' && shownCommand.length > 0) {
			if (shownCommand === flatPromptText(command)) return call;
		}
		if (typeof description !== 'string' || flatPromptText(description).length === 0) return null;
		if (flatPromptText(top.slice(1).join('')) !== flatPromptText(description)) return null;
		if (shownCommand.length === 0) return null;
		const rewritten = commandRows
			.filter((row) => row.trim() !== '')
			.map((row) => row.replace(COMMAND_ROW_PREFIX_REGEX, '').trimEnd())
			.join('\n');
		return { ...call, input: { ...call.input, command: rewritten } };
	}

	// A long path wraps, every row under the title part of it, and a wrap can
	// drop a space: both sides are compared without whitespace, so a call always
	// matches its own box and a decoy that differs only in spaces is ambiguous.
	// Each side is resolved first (the working directory may hold a space too).
	const pathRow = top
		.slice(1)
		.map((row) => row.trim())
		.join('');
	const shownPath = pathRow === '' ? '' : flatPromptText(resolveShownPath(pathRow, cwd));
	for (const key of FILE_INPUT_KEYS) {
		const value = call.input[key];
		if (typeof value !== 'string' || value.trim() === '' || shownPath === '') continue;
		if (flatPromptText(resolveShownPath(value, cwd)) === shownPath) return call;
	}
	const boxRows = rows.map((row) => flatPromptText(row));
	const shownTarget = TARGET_INPUT_KEYS.some((key) => {
		const value = call.input[key];
		if (typeof value !== 'string') return false;
		const target = flatPromptText(value);
		const bare = flatPromptText(value.replace(/^https?:\/\//, ''));
		return target.length > 0 && boxRows.some((row) => row === target || row === bare);
	});
	return shownTarget ? call : null;
}

/**
 * Whether a call's thread is the subagent a box names. A subagent whose type
 * its meta did not give ('') may be any of them, so it stays a candidate and
 * the ambiguity rule weighs it.
 */
function sameAgent(agent: string | undefined, boxAgent: string): boolean {
	if (agent === undefined) return false;
	return agent === '' || flatPromptText(agent) === flatPromptText(boxAgent);
}

/**
 * Whether a path holds a segment whose meaning changes once whitespace and
 * ignorable characters are stripped (" ..", "a ", a lone mark), where the
 * box's path and the call's could resolve apart.
 */
function pathChangesWhenFlat(text: string): boolean {
	return text.split(/[\\/]/).some((segment) => {
		if (segment !== segment.trim()) return true;
		const flat = flatPromptText(segment);
		return flat !== segment && ['', '.', '..', '~'].includes(flat);
	});
}

/** Every string in a value, however deep. */
function stringsIn(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	if (Array.isArray(value)) return value.flatMap(stringsIn);
	if (value && typeof value === 'object') {
		return Object.entries(value).flatMap(([key, inner]) => [key, ...stringsIn(inner)]);
	}
	return [];
}

/**
 * Whether the text of a call that its box shows, and the matcher reads, holds
 * box frame characters, a cut mark or control characters. A file tool's box
 * shows its path above the frame and its content below, where nothing is read.
 */
function showsHazardousText(call: PromptedToolCall): boolean {
	const paths = FILE_INPUT_KEYS.flatMap((key) => stringsIn(call.input[key]));
	if (paths.some((text) => PATH_HAZARD_REGEX.test(text) || pathChangesWhenFlat(text))) {
		return true;
	}
	const shown = [
		...(FILE_WRITE_TOOLS.has(call.name) ? paths : stringsIn(call.input)),
		...(call.agent ? [call.agent] : []),
	];
	return shown.some((text) => BOX_TEXT_HAZARD_REGEX.test(text));
}

/**
 * The open call a prompt asks about, as the prompt shows it, or null when the
 * screen does not say which.
 *
 * Run on a call list read to the end of every transcript (see
 * findPromptedCall in index.ts), where the prompt's own call is always
 * present: a call matches only on positive evidence (see promptShows), one
 * match is the call, and several are only one call when they are the same
 * call twice (same tool, same input). While any open call's shown text could
 * fake the box (see showsHazardousText), nothing matches. Every other case is
 * null, and the prompt is refused: asking the user about another call would approve one
 * they never saw. A Bash call whose command a hook rewrote comes back with
 * the shown command, which is what runs.
 */
export function matchPromptedCall(
	calls: readonly PromptedToolCall[],
	body: string,
	cwd: string
): PromptedToolCall | null {
	const rows = body.split('\n');
	const candidates = calls.filter((call) => !NEVER_PROMPTING_TOOLS.has(call.name));
	// The ambiguity rule holds only while each call matches its own box. Text
	// that could fake the box's frame breaks that, so it stops every match.
	if (candidates.some(showsHazardousText)) return null;
	const matched: Array<{ call: PromptedToolCall; shown: PromptedToolCall }> = [];
	for (const call of candidates) {
		const shown = promptShows(call, rows, cwd);
		if (shown) matched.push({ call, shown });
	}
	if (matched.length === 0) return null;
	const first = matched[0];
	const same = matched.every(
		({ call }) =>
			call.name === first.call.name && canonicalJson(call.input) === canonicalJson(first.call.input)
	);
	return same ? first.shown : null;
}

function withoutWhitespace(text: string): string {
	return text.replace(/\s+/g, '');
}

/** The prompt's heading row, for the stderr note. */
export function permissionPromptHeading(screen: string): string | null {
	const read = readDialogShape(screen, PERMISSION_PROMPT_SHAPE);
	return read.kind === 'shown' ? read.rows[0].replace(/^[\s│]+|[\s│]+$/g, '') : null;
}
