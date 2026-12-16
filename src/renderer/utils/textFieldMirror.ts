/**
 * Where text sits inside a native `<textarea>` or `<input>`.
 *
 * A form field exposes its value and its one selection, never the geometry of
 * the glyphs. The standard way to find out where a character is drawn is a
 * mirror: a hidden div given the field's exact type and box metrics, holding
 * the same text, so the browser wraps it at the same points. Measuring a span
 * in the mirror then measures the field.
 *
 * The metrics are COPIED FROM THE LIVE COMPUTED STYLE rather than restated in
 * CSS, so a theme, zoom, or font change can never make the two disagree.
 */

import type { TextRange } from './occurrenceSelection';

export type TextField = HTMLTextAreaElement | HTMLInputElement;

/** Style properties that must match the field or the measurements drift. */
export const MIRRORED_STYLE_PROPS = [
	'fontFamily',
	'fontSize',
	'fontWeight',
	'fontStyle',
	'lineHeight',
	'letterSpacing',
	'wordSpacing',
	'textTransform',
	'textIndent',
	'tabSize',
	'whiteSpace',
	'wordBreak',
	'overflowWrap',
	'paddingTop',
	'paddingRight',
	'paddingBottom',
	'paddingLeft',
	'borderTopWidth',
	'borderRightWidth',
	'borderBottomWidth',
	'borderLeftWidth',
	'borderRadius',
] as const;

/** Copy the mirrored metrics from `computed` onto `target`. */
export function copyMirroredStyles(
	computed: CSSStyleDeclaration,
	target: CSSStyleDeclaration
): void {
	for (const prop of MIRRORED_STYLE_PROPS) {
		target[prop] = computed[prop];
	}
}

/** A rectangle in the field's content coordinates (padding box, unscrolled). */
export interface FieldTextRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

/**
 * The rectangles each range occupies inside `field`, one list per range (a
 * range that wraps across lines gets one rectangle per line; a caret gets one
 * zero-width rectangle). Coordinates are relative to the field's padding box
 * with scrolling ignored, so the caller subtracts `scrollTop` / `scrollLeft`
 * to place them on screen and compares them with `scrollTop` to scroll one
 * into view.
 *
 * `ranges` must be sorted and must not overlap.
 */
export function measureFieldRanges(
	field: TextField,
	ranges: readonly TextRange[]
): FieldTextRect[][] {
	const doc = field.ownerDocument;
	const win = doc.defaultView ?? window;
	const computed = win.getComputedStyle(field);
	const isInput = field instanceof HTMLInputElement;

	const mirror = doc.createElement('div');
	copyMirroredStyles(computed, mirror.style);
	Object.assign(mirror.style, {
		position: 'absolute',
		top: '0',
		left: '-100000px',
		visibility: 'hidden',
		overflow: 'hidden',
		boxSizing: 'content-box',
		borderStyle: 'solid',
		borderColor: 'transparent',
		// An <input> never wraps; a textarea wraps inside its content box, which
		// excludes the scrollbar - hence clientWidth, not the CSS width.
		whiteSpace: isInput ? 'pre' : computed.whiteSpace,
		width: isInput
			? 'auto'
			: `${Math.max(
					0,
					field.clientWidth - parseFloat(computed.paddingLeft) - parseFloat(computed.paddingRight)
				)}px`,
	});

	const value = field.value;
	const spans: HTMLSpanElement[] = [];
	let cursor = 0;
	for (const range of ranges) {
		mirror.appendChild(doc.createTextNode(value.slice(cursor, range.from)));
		const span = doc.createElement('span');
		// A caret has no text to measure; a zero-width space gives it a line box.
		span.textContent = range.from === range.to ? '\u200b' : value.slice(range.from, range.to);
		mirror.appendChild(span);
		spans.push(span);
		cursor = range.to;
	}
	// A trailing newline needs a character after it or the last line collapses.
	mirror.appendChild(doc.createTextNode(`${value.slice(cursor)}\u200b`));

	doc.body.appendChild(mirror);
	try {
		const box = mirror.getBoundingClientRect();
		const originX = box.left + parseFloat(computed.borderLeftWidth);
		const originY = box.top + parseFloat(computed.borderTopWidth);
		// An <input> centers its single line vertically in the content box.
		let inputOffsetY = 0;
		if (isInput && spans.length > 0) {
			const lineHeight = spans[0].getBoundingClientRect().height;
			const padTop = parseFloat(computed.paddingTop);
			const contentHeight = field.clientHeight - padTop - parseFloat(computed.paddingBottom);
			inputOffsetY = (contentHeight - lineHeight) / 2;
		}
		return spans.map((span, i) => {
			const isCaret = ranges[i].from === ranges[i].to;
			return Array.from(span.getClientRects()).map((r) => ({
				left: r.left - originX,
				top: r.top - originY + inputOffsetY,
				width: isCaret ? 0 : r.width,
				height: r.height,
			}));
		});
	} finally {
		mirror.remove();
	}
}
