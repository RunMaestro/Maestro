import { describe, expect, it } from 'vitest';
import { tabDragOutPoint, type TabDragEndSample } from '../../../renderer/utils/tabDragOut';

// A 1000x800 window whose top-left corner sits at (100, 50) on screen.
const FRAME = { screenX: 100, screenY: 50, outerWidth: 1000, outerHeight: 800 };

function sample(
	screenX: number,
	screenY: number,
	dropEffect: DataTransfer['dropEffect'] | null = 'none'
): TabDragEndSample {
	return { screenX, screenY, dataTransfer: dropEffect === null ? null : { dropEffect } };
}

describe('tabDragOutPoint', () => {
	it('returns the release point when the chip was dropped outside the window', () => {
		expect(tabDragOutPoint(sample(1500, 300), FRAME)).toEqual({ x: 1500, y: 300 });
		expect(tabDragOutPoint(sample(40, 300), FRAME)).toEqual({ x: 40, y: 300 });
		expect(tabDragOutPoint(sample(500, 900), FRAME)).toEqual({ x: 500, y: 900 });
	});

	it('treats the right and bottom edges as outside, the left and top as inside', () => {
		expect(tabDragOutPoint(sample(1100, 300), FRAME)).toEqual({ x: 1100, y: 300 });
		expect(tabDragOutPoint(sample(100, 50), FRAME)).toBeNull();
	});

	it('ignores a release inside the window', () => {
		expect(tabDragOutPoint(sample(600, 400), FRAME)).toBeNull();
	});

	it('ignores a drop a target claimed, even outside the window', () => {
		expect(tabDragOutPoint(sample(1500, 300, 'move'), FRAME)).toBeNull();
		expect(tabDragOutPoint(sample(1500, 300, 'copy'), FRAME)).toBeNull();
	});

	it('reads the point alone when the event carries no dataTransfer', () => {
		expect(tabDragOutPoint(sample(1500, 300, null), FRAME)).toEqual({ x: 1500, y: 300 });
	});

	it('ignores the (0, 0) point some platforms report for a cancelled drag', () => {
		expect(tabDragOutPoint(sample(0, 0), FRAME)).toBeNull();
	});

	it('ignores a point that is not a finite number', () => {
		expect(tabDragOutPoint(sample(Number.NaN, 300), FRAME)).toBeNull();
	});
});
