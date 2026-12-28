// The startup dialogs the driver answers by moving claude's selector (the
// add-dir dialog, the account-switch dialog) are read off a replayed grid (see
// screen-replay.ts) by their SHAPE, not by their wording alone. `--resume`
// repaints the conversation on the startup screen before the input editor, so
// a conversation that discussed one of these dialogs puts its wording there
// too, and that quote must never be answered.
//
// A real dialog draws its heading at the start of a row, draws the option the
// driver answers with, and leaves nothing below that option but its own options
// and its footer. Text that merely quotes it has something in front of the
// heading, or the input editor (or another selector) below it.

// The shape is a harness rule's `heading` / `option` / `target`, built in or
// downloaded (see src/shared/harness-rules/).
import type { DialogShape } from '../shared/harness-rules/rules';

export type { DialogShape };

/**
 * What a replayed screen shows of one dialog:
 * - `none`: no dialog. Either the heading is absent, or it is text further up
 *   the screen: quoted mid-row, or followed by the input editor or by rows the
 *   dialog never draws.
 * - `painting`: the heading starts a row and nothing contradicts a dialog yet,
 *   but its target option is not drawn.
 * - `shown`: the whole dialog is the last thing on screen, as claude leaves it
 *   while it waits for an answer. `rows` runs from the heading down.
 */
export type DialogShapeRead =
	| { kind: 'none' }
	| { kind: 'painting' }
	| { kind: 'shown'; rows: string[] };

/** The hint row claude's select dialogs draw under their options. */
export const DIALOG_FOOTER_ROW_REGEX = /Enter\s*to\s*confirm|Esc\s*to\s*(?:cancel|exit)/i;

// A selector or the input editor's prompt.
export const SELECTOR_ROW_REGEX = /^[\s│]*[›❯]/;

// The rule claude draws right above a dialog's heading, as wide as the dialog.
const DIALOG_TOP_RULE_REGEX = /^─{40,}/;

/**
 * `rows` from the heading down, without what claude draws to the right of the
 * dialog. On a wide screen claude (2.1.351) shows a pane of file changes there,
 * with or without a `│` divider, and its text on the dialog's rows would read as
 * text the dialog never draws. The rule above the heading gives the width; a
 * dialog with no such rule is returned whole.
 */
function dialogRows(rows: string[], heading: number): string[] {
	const fromHeading = rows.slice(heading);
	const width = DIALOG_TOP_RULE_REGEX.exec(rows[heading - 1] ?? '')?.[0].length;
	if (width === undefined) return fromHeading;
	return fromHeading.map((row) => row.slice(0, width).trimEnd());
}

export function readDialogShape(screen: string, shape: DialogShape): DialogShapeRead {
	const rows = screen.split('\n');
	let heading = -1;
	for (let i = rows.length - 1; i >= 0; i -= 1) {
		if (shape.heading.test(rows[i])) {
			heading = i;
			break;
		}
	}
	if (heading < 0) return { kind: 'none' };
	const dialog = dialogRows(rows, heading);
	const below = dialog.slice(1);
	const target = below.findIndex((row) => shape.target.test(row));
	if (target < 0) {
		const foreignSelector = below.some(
			(row) => SELECTOR_ROW_REGEX.test(row) && !shape.option.test(row)
		);
		return foreignSelector ? { kind: 'none' } : { kind: 'painting' };
	}
	const foreignTail = below
		.slice(target + 1)
		.some(
			(row) => row.trim() !== '' && !shape.option.test(row) && !DIALOG_FOOTER_ROW_REGEX.test(row)
		);
	return foreignTail ? { kind: 'none' } : { kind: 'shown', rows: dialog };
}

/**
 * Where the selector of a dialog that is `shown` sits: on the option the driver
 * answers with (`target`), on another of the dialog's options (`other`), or on
 * neither (null: no selector drawn yet, or a row this shape does not know, which
 * is never confirmed). The newest selector row counts, as claude leaves the
 * screen after a repaint.
 */
export function readDialogSelection(screen: string, shape: DialogShape): 'target' | 'other' | null {
	const read = readDialogShape(screen, shape);
	if (read.kind !== 'shown') return null;
	const selector = newestSelectorRow(read.rows);
	if (selector < 0) return null;
	const row = read.rows[selector];
	if (shape.target.test(row)) return 'target';
	return shape.option.test(row) ? 'other' : null;
}

/**
 * The row, counted from the heading, of the selector of a dialog that is
 * `shown`; null when no selector is drawn. A key the driver sent has been read
 * only once this changes: claude may repaint the dialog unchanged meanwhile.
 */
export function readDialogSelectorRow(screen: string, shape: DialogShape): number | null {
	const read = readDialogShape(screen, shape);
	if (read.kind !== 'shown') return null;
	const selector = newestSelectorRow(read.rows);
	return selector < 0 ? null : selector;
}

/**
 * Which way the selector of a `shown` dialog must move to reach its target:
 * `up` when the target is drawn above the newest selector row, else `down`.
 * Claude does not always wrap its selector at the ends of a list (2.1.347 lists
 * "Continue" above a selected "Go Back" and Down stays put), so the driver must
 * press the key that heads toward the target.
 */
export function readDialogTargetDirection(screen: string, shape: DialogShape): 'up' | 'down' {
	const read = readDialogShape(screen, shape);
	if (read.kind !== 'shown') return 'down';
	const selector = newestSelectorRow(read.rows);
	if (selector < 0) return 'down';
	// The target row nearest the selector: the one in the option block it moves through.
	let nearest = -1;
	read.rows.forEach((row, i) => {
		if (i === 0 || !shape.target.test(row)) return;
		if (nearest < 0 || Math.abs(i - selector) < Math.abs(nearest - selector)) nearest = i;
	});
	return nearest > 0 && nearest < selector ? 'up' : 'down';
}

// The newest selector row below a dialog's heading (rows[0]), as claude leaves
// the screen after a repaint; -1 when none is drawn.
function newestSelectorRow(rows: readonly string[]): number {
	for (let i = rows.length - 1; i > 0; i -= 1) {
		if (SELECTOR_ROW_REGEX.test(rows[i])) return i;
	}
	return -1;
}
