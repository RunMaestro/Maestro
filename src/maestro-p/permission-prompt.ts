// Mid-turn permission prompts on a turn that does not bypass permissions.
//
// maestro-p bypasses permission prompts on every turn but one that names its own
// `--permission-mode` (Maestro's read-only mode is `plan`; see
// withPermissionBypass). Such a turn can still meet a prompt: in plan mode claude
// 2.1.353 asks before it writes its plan file when that file resolves through a
// symlink (a multi-account setup that links `<config dir>/plans` to another
// account's), and the TUI then waits for a person who is not there. The turn sat
// on the prompt until the idle timeout and returned no plan.
//
// `claude -p` cannot ask, so it refuses the tool call and the model carries on
// (measured: the same prompt ends `success`, the plan in the reply, the refused
// Write in `permission_denials`). maestro-p refuses the same way: it moves the
// selector to the prompt's "No", opens the amendment with Tab, and sends a reason.
// A plain "No" (or Esc) would interrupt the turn instead: claude answers "What
// should Claude do instead?" and the turn ends with no reply.
//
// The prompt is read by its SHAPE on a replayed grid (see dialog-shape.ts), so a
// conversation that quotes a prompt's wording is never answered.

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

/**
 * Whether the prompt's open field shows the whole reason, so Enter sends all of
 * it. Read from the prompt's own rows: the conversation above can show the reason
 * an earlier refusal sent. Compared without whitespace, in case the row wraps.
 */
export function permissionRefusalTyped(screen: string): boolean {
	const read = readDialogShape(screen, PERMISSION_PROMPT_SHAPE);
	if (read.kind !== 'shown') return false;
	return withoutWhitespace(read.rows.join('')).includes(
		withoutWhitespace(PERMISSION_REFUSAL_REASON)
	);
}

function withoutWhitespace(text: string): string {
	return text.replace(/\s+/g, '');
}

/** The prompt's heading row, for the stderr note. */
export function permissionPromptHeading(screen: string): string | null {
	const read = readDialogShape(screen, PERMISSION_PROMPT_SHAPE);
	return read.kind === 'shown' ? read.rows[0].replace(/^[\s│]+|[\s│]+$/g, '') : null;
}
