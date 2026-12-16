/**
 * Swipe a rendered element sideways with a finger, through real DOM touch
 * events, for component tests of `useSwipeNavigation` surfaces.
 *
 * The hook's own suite drives the handlers directly; this helper is for the
 * surfaces that spread them, so a test proves the handlers reach the element
 * and page the surface. `Date.now` is pinned for the gesture so the swipe is
 * always inside `GESTURE_THRESHOLDS.deliberateSwipeTime`, whatever the machine.
 *
 * Needs the jsdom environment. jsdom's TouchEvent takes plain `{ clientX,
 * clientY }` objects for `touches` / `changedTouches`.
 */

import { fireEvent } from '@testing-library/react';
import { vi } from 'vitest';

export interface TouchSwipeOptions {
	/** Horizontal travel in px (default 200, well over the 50px threshold). */
	distance?: number;
	/** Gesture length in ms (default 100). */
	durationMs?: number;
	/** Where the finger lands (default 300, 300). */
	startX?: number;
	startY?: number;
}

/**
 * Swipe `element` so the finger moves `direction`: 'left' pages a surface to
 * its next item, 'right' to its previous one.
 */
export function swipeHorizontally(
	element: Element,
	direction: 'left' | 'right',
	{ distance = 200, durationMs = 100, startX = 300, startY = 300 }: TouchSwipeOptions = {}
): void {
	const endX = direction === 'left' ? startX - distance : startX + distance;
	const midX = (startX + endX) / 2;
	const startTime = 1_000_000;
	const now = vi.spyOn(Date, 'now').mockReturnValue(startTime);
	try {
		fireEvent.touchStart(element, {
			touches: [{ clientX: startX, clientY: startY }],
			changedTouches: [{ clientX: startX, clientY: startY }],
		});
		fireEvent.touchMove(element, {
			touches: [{ clientX: midX, clientY: startY }],
			changedTouches: [{ clientX: midX, clientY: startY }],
		});
		now.mockReturnValue(startTime + durationMs);
		fireEvent.touchEnd(element, {
			touches: [],
			changedTouches: [{ clientX: endX, clientY: startY }],
		});
	} finally {
		now.mockRestore();
	}
}
