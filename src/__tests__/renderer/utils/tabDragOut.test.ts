import { describe, expect, it } from 'vitest';
import {
	TAB_TEAR_OFF_MARGIN,
	tabTearOffPoint,
	type TabDragEndSample,
} from '../../../renderer/utils/tabDragOut';

// A tab strip across the top of a maximized window: x 300-1400, y 90-125.
const STRIP = { left: 300, top: 90, right: 1400, bottom: 125 };
// The window's content sits at (0, 33) on screen, under the menu bar.
const SCREEN_OFFSET = { x: 0, y: 33 };

function sample(
	clientX: number,
	clientY: number,
	dropEffect: DataTransfer['dropEffect'] | null = 'none'
): TabDragEndSample {
	return {
		clientX,
		clientY,
		screenX: clientX + SCREEN_OFFSET.x,
		screenY: clientY + SCREEN_OFFSET.y,
		dataTransfer: dropEffect === null ? null : { dropEffect },
	};
}

describe('tabTearOffPoint', () => {
	it('tears off a chip released below the strip inside a maximized window', () => {
		expect(tabTearOffPoint(sample(700, 500), STRIP)).toEqual({ x: 700, y: 533 });
	});

	it('tears off a chip released over a side bar, or outside the window', () => {
		expect(tabTearOffPoint(sample(100, 400), STRIP)).toEqual({ x: 100, y: 433 });
		expect(tabTearOffPoint(sample(700, -20), STRIP)).toEqual({ x: 700, y: 13 });
		expect(tabTearOffPoint(sample(2000, 100), STRIP)).toEqual({ x: 2000, y: 133 });
	});

	it('keeps a release on the strip, or within the margin around it, as a reorder', () => {
		expect(tabTearOffPoint(sample(800, 100), STRIP)).toBeNull();
		expect(tabTearOffPoint(sample(800, 125 + TAB_TEAR_OFF_MARGIN), STRIP)).toBeNull();
		expect(tabTearOffPoint(sample(300 - TAB_TEAR_OFF_MARGIN, 100), STRIP)).toBeNull();
		expect(tabTearOffPoint(sample(800, 125 + TAB_TEAR_OFF_MARGIN + 1), STRIP)).toEqual({
			x: 800,
			y: 125 + TAB_TEAR_OFF_MARGIN + 1 + SCREEN_OFFSET.y,
		});
	});

	it('ignores a drop a target took: a tile drop, a reorder, or another app', () => {
		expect(tabTearOffPoint(sample(700, 500, 'move'), STRIP)).toBeNull();
		expect(tabTearOffPoint(sample(700, 500, 'copy'), STRIP)).toBeNull();
	});

	it('reads the point alone when the event carries no dataTransfer', () => {
		expect(tabTearOffPoint(sample(700, 500, null), STRIP)).toEqual({ x: 700, y: 533 });
	});

	it('ignores the (0, 0) screen point some platforms report for a cancelled drag', () => {
		const cancelled = { clientX: 0, clientY: 0, screenX: 0, screenY: 0, dataTransfer: null };
		expect(tabTearOffPoint(cancelled, STRIP)).toBeNull();
	});

	it('ignores a point that is not a finite number', () => {
		expect(tabTearOffPoint(sample(Number.NaN, 500), STRIP)).toBeNull();
	});
});
