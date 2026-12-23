/**
 * Table-cell wrapping rule shared by the chat and document markdown renderers.
 *
 * A browser lays out an auto-width table from each column's min-content width.
 * A short value like `12-14` or `2026-12-21` has a break opportunity at every
 * hyphen, so its min-content is `12-`, and a table next to a long prose column
 * squeezes the short column down to that and wraps the value over two lines.
 * Keeping short cells on one line makes their min-content equal their full
 * width, so the space comes out of the prose column instead, which can wrap at
 * no cost to legibility.
 */

import type { CSSProperties } from 'react';
import type { Element, ElementContent } from 'hast';

/** Cells whose text is at most this many characters never wrap. */
export const MAX_NOWRAP_TABLE_CELL_CHARS = 20;

function collectText(nodes: ElementContent[]): string {
	let text = '';
	for (const child of nodes) {
		if (child.type === 'text') text += child.value;
		else if (child.type === 'element') text += collectText(child.children);
	}
	return text;
}

/** Whether a cell is short enough that it should stay on one line. */
export function isCompactTableCell(node: Element | undefined): boolean {
	if (!node) return false;
	const text = collectText(node.children).trim();
	return text.length > 0 && text.length <= MAX_NOWRAP_TABLE_CELL_CHARS;
}

/** `white-space` for a table cell: `nowrap` when compact, else `normal`. */
export function tableCellWhiteSpace(node: Element | undefined): CSSProperties['whiteSpace'] {
	return isCompactTableCell(node) ? 'nowrap' : 'normal';
}
