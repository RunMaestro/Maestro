/**
 * Tests for renderer/utils/canvasText.ts, the one canvas word-wrap the
 * achievement card, the Document Graph and the Auto Run programme share.
 */

import { describe, it, expect } from 'vitest';
import { fitCanvasText, wrapCanvasText } from '../../../renderer/utils/canvasText';

/** A context whose every character is 10px wide. */
const ctx = {
	measureText: (text: string) => ({ width: text.length * 10 }),
} as unknown as CanvasRenderingContext2D;

describe('wrapCanvasText', () => {
	it('breaks between words at the width', () => {
		expect(wrapCanvasText(ctx, 'one two three four', 90)).toEqual(['one two', 'three', 'four']);
	});

	it('keeps a single word longer than the width on its own line', () => {
		expect(wrapCanvasText(ctx, 'extraordinarily long', 50)).toEqual(['extraordinarily', 'long']);
	});

	it('stops at maxLines and marks the cut with an ellipsis', () => {
		const lines = wrapCanvasText(ctx, 'one two three four five', 90, 2);
		expect(lines).toHaveLength(2);
		expect(lines[1].endsWith('...')).toBe(true);
	});

	it('adds no ellipsis when everything fit', () => {
		expect(wrapCanvasText(ctx, 'one two', 90, 2)).toEqual(['one two']);
	});

	it('narrows only the first line for a run-in label', () => {
		// 'one two' (70px) no longer fits beside a 30px label in 90px.
		expect(wrapCanvasText(ctx, 'one two three', 90, Infinity, 30)).toEqual(['one', 'two three']);
	});
});

describe('fitCanvasText', () => {
	it('returns text that fits unchanged', () => {
		expect(fitCanvasText(ctx, 'Short', 100)).toBe('Short');
	});

	it('cuts to the width and ends with an ellipsis', () => {
		const fitted = fitCanvasText(ctx, 'Ship the Billing API', 100);
		expect(fitted.endsWith('…')).toBe(true);
		expect(fitted.length * 10).toBeLessThanOrEqual(100);
	});

	it('keeps as much as fits, without measuring every length of a long text', () => {
		let measured = 0;
		const counting = {
			measureText: (text: string) => {
				measured++;
				return { width: text.length * 10 };
			},
		} as unknown as CanvasRenderingContext2D;

		expect(fitCanvasText(counting, 'x'.repeat(10_000), 100)).toBe(`${'x'.repeat(9)}…`);
		expect(measured).toBeLessThan(30);
	});

	it('returns nothing when not even the ellipsis fits', () => {
		expect(fitCanvasText(ctx, 'Anything', 5)).toBe('');
	});
});
