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

/** The rows that tell one dialog apart from a quote of it. */
export interface DialogShape {
	/** The heading, anchored at the start of a row. */
	heading: RegExp;
	/** Any of the dialog's own options, highlighted or not, alone on its row. */
	option: RegExp;
	/** The option the driver answers with, alone on its row. */
	target: RegExp;
}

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
const SELECTOR_ROW_REGEX = /^[\s│]*[›❯]/;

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
	const below = rows.slice(heading + 1);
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
	return foreignTail ? { kind: 'none' } : { kind: 'shown', rows: rows.slice(heading) };
}
