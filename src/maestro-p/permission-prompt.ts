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

const PATH_INPUT_KEYS = ['file_path', 'notebook_path', 'path'];
// A Bash prompt shows the call's description as well as its command. A
// PreToolUse hook can rewrite the command the prompt shows (RTK turns
// `cat f` into `rtk read f`) while the transcript keeps the model's, so the
// description, which hooks leave alone, still ties the prompt to its call.
const TEXT_INPUT_KEYS = ['command', 'description', 'url'];
const FINGERPRINT_MAX_CHARS = 60;
const FINGERPRINT_MIN_CHARS = 3;

function flatPromptText(text: string): string {
	return text.replace(/[\s│]+/g, '');
}

/**
 * What of a call the prompt shows: its command, description or URL (the start
 * of it, since a long one wraps), or its file's name (the heading names the
 * file). Empty for a call whose prompt shows none of these (an MCP tool).
 */
function callFingerprints(call: PromptedToolCall): string[] {
	const prints: string[] = [];
	for (const key of PATH_INPUT_KEYS) {
		const value = call.input[key];
		if (typeof value === 'string') prints.push(flatPromptText(path.basename(value)));
	}
	for (const key of TEXT_INPUT_KEYS) {
		const value = call.input[key];
		if (typeof value === 'string') {
			prints.push(
				flatPromptText(value.replace(/^https?:\/\//, '')).slice(0, FINGERPRINT_MAX_CHARS)
			);
		}
	}
	return prints.filter((print) => print.length >= FINGERPRINT_MIN_CHARS);
}

/**
 * The open call a prompt asks about, or null when the screen does not say which.
 *
 * A call matches when what the prompt shows of it (see callFingerprints) is in
 * the prompt's body. One match is the call; several are only one call when they
 * are the same call twice (same tool, same input). With no match, a lone open
 * call that shows nothing checkable (an MCP tool) is the call. Every other case
 * is null, and the prompt is refused: asking the user about the wrong call would
 * approve a call they never saw.
 */
export function matchPromptedCall(
	calls: readonly PromptedToolCall[],
	body: string
): PromptedToolCall | null {
	const candidates = calls.filter((call) => !NEVER_PROMPTING_TOOLS.has(call.name));
	const flatBody = flatPromptText(body);
	const matched = candidates.filter((call) =>
		callFingerprints(call).some((print) => flatBody.includes(print))
	);
	if (matched.length > 0) {
		const first = matched[0];
		const same = matched.every(
			(call) => call.name === first.name && canonicalJson(call.input) === canonicalJson(first.input)
		);
		return same ? first : null;
	}
	if (candidates.length === 1 && callFingerprints(candidates[0]).length === 0) {
		return candidates[0];
	}
	return null;
}

function withoutWhitespace(text: string): string {
	return text.replace(/\s+/g, '');
}

/** The prompt's heading row, for the stderr note. */
export function permissionPromptHeading(screen: string): string | null {
	const read = readDialogShape(screen, PERMISSION_PROMPT_SHAPE);
	return read.kind === 'shown' ? read.rows[0].replace(/^[\s│]+|[\s│]+$/g, '') : null;
}
