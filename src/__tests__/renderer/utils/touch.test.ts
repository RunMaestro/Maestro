/**
 * Tests for the hoisted touch primitives in `src/renderer/utils/touch.ts`.
 * Focuses on `isCoarsePointer` (the new helper) and `triggerHaptic`.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
	isCoarsePointer,
	triggerHaptic,
	supportsHaptics,
	isTapGesture,
	installPointerTypeTracking,
	isTouchEmulatedMouseEvent,
	resetPointerTypeTrackingForTests,
	GESTURE_THRESHOLDS,
	HAPTIC_PATTERNS,
	SWIPE_START_IGNORED_SELECTOR,
	swipeWouldScroll,
} from '../../../renderer/utils/touch';

describe('touch primitives', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('isCoarsePointer', () => {
		it('returns true when the coarse-pointer media query matches', () => {
			vi.spyOn(window, 'matchMedia').mockImplementation(
				(query: string) =>
					({
						matches: query === '(pointer: coarse)',
						media: query,
					}) as MediaQueryList
			);
			expect(isCoarsePointer()).toBe(true);
		});

		it('returns false when the media query does not match (fine pointer)', () => {
			vi.spyOn(window, 'matchMedia').mockImplementation(
				(query: string) =>
					({
						matches: false,
						media: query,
					}) as MediaQueryList
			);
			expect(isCoarsePointer()).toBe(false);
		});

		it('falls back to false when matchMedia throws', () => {
			vi.spyOn(window, 'matchMedia').mockImplementation(() => {
				throw new Error('matchMedia unavailable');
			});
			expect(isCoarsePointer()).toBe(false);
		});
	});

	describe('triggerHaptic', () => {
		it('calls navigator.vibrate with the given pattern when supported', () => {
			const vibrate = vi.fn();
			Object.defineProperty(navigator, 'vibrate', {
				configurable: true,
				value: vibrate,
			});
			expect(supportsHaptics()).toBe(true);
			triggerHaptic(HAPTIC_PATTERNS.tap);
			expect(vibrate).toHaveBeenCalledWith(HAPTIC_PATTERNS.tap);
		});

		it('is a no-op when vibrate is unavailable', () => {
			Object.defineProperty(navigator, 'vibrate', {
				configurable: true,
				value: undefined,
			});
			expect(supportsHaptics()).toBe(false);
			// Should not throw.
			expect(() => triggerHaptic(HAPTIC_PATTERNS.success)).not.toThrow();
		});
	});

	describe('isTapGesture', () => {
		it('treats a stationary touch as a tap', () => {
			expect(isTapGesture({ x: 100, y: 100 }, { x: 100, y: 100 })).toBe(true);
		});

		it('treats sub-tolerance jitter on both axes as a tap', () => {
			const tol = GESTURE_THRESHOLDS.tapMoveTolerance;
			expect(isTapGesture({ x: 0, y: 0 }, { x: tol, y: tol })).toBe(true);
			expect(isTapGesture({ x: 20, y: 20 }, { x: 20 - tol, y: 20 - tol })).toBe(true);
		});

		it('treats travel past the tolerance on either axis as a scroll (not a tap)', () => {
			const tol = GESTURE_THRESHOLDS.tapMoveTolerance;
			expect(isTapGesture({ x: 0, y: 0 }, { x: tol + 1, y: 0 })).toBe(false);
			expect(isTapGesture({ x: 0, y: 0 }, { x: 0, y: tol + 1 })).toBe(false);
			// A vertical scroll gesture (common on a terminal scrollback).
			expect(isTapGesture({ x: 50, y: 50 }, { x: 52, y: 140 })).toBe(false);
		});

		it('honors an explicit tolerance override', () => {
			expect(isTapGesture({ x: 0, y: 0 }, { x: 40, y: 0 }, 50)).toBe(true);
			expect(isTapGesture({ x: 0, y: 0 }, { x: 60, y: 0 }, 50)).toBe(false);
		});
	});

	describe('isTouchEmulatedMouseEvent', () => {
		const fire = (type: 'pointerover' | 'pointerdown', pointerType: string) => {
			const event = new Event(type, { bubbles: true });
			Object.defineProperty(event, 'pointerType', { value: pointerType });
			document.dispatchEvent(event);
		};

		afterEach(() => {
			resetPointerTypeTrackingForTests();
		});

		it('falls back to the primary pointer before any pointer event is seen', () => {
			installPointerTypeTracking();
			vi.spyOn(window, 'matchMedia').mockImplementation(
				(query: string) =>
					({ matches: query === '(pointer: coarse)', media: query }) as MediaQueryList
			);
			expect(isTouchEmulatedMouseEvent()).toBe(true);
		});

		it('follows the pointer that produced the latest pointerover or pointerdown', () => {
			installPointerTypeTracking();
			fire('pointerover', 'touch');
			expect(isTouchEmulatedMouseEvent()).toBe(true);
			fire('pointerover', 'mouse');
			expect(isTouchEmulatedMouseEvent()).toBe(false);
			fire('pointerdown', 'pen');
			expect(isTouchEmulatedMouseEvent()).toBe(true);
		});

		it('installs its listeners once however many times it is called', () => {
			const add = vi.spyOn(document, 'addEventListener');
			installPointerTypeTracking();
			installPointerTypeTracking();
			expect(add.mock.calls.filter(([type]) => type === 'pointerover')).toHaveLength(1);
		});
	});
});

describe('swipe start guards', () => {
	/** A scroller 300px wide over 600px of content, with a child to land on. */
	function makeStrip(overflowX: string, scrollLeft: number) {
		const boundary = document.createElement('div');
		const strip = document.createElement('div');
		const child = document.createElement('span');
		strip.style.overflowX = overflowX;
		Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 600 });
		Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 300 });
		Object.defineProperty(strip, 'scrollLeft', { configurable: true, value: scrollLeft });
		strip.appendChild(child);
		boundary.appendChild(strip);
		document.body.appendChild(boundary);
		return { boundary, strip, child };
	}

	afterEach(() => {
		document.body.innerHTML = '';
	});

	it('a strip in the middle of its range scrolls either way', () => {
		const { child, boundary } = makeStrip('auto', 120);
		expect(swipeWouldScroll(child, 'left', boundary)).toBe(true);
		expect(swipeWouldScroll(child, 'right', boundary)).toBe(true);
	});

	it('a strip at its start passes a rightward swipe on, at its end a leftward one', () => {
		const atStart = makeStrip('auto', 0);
		expect(swipeWouldScroll(atStart.child, 'right', atStart.boundary)).toBe(false);
		expect(swipeWouldScroll(atStart.child, 'left', atStart.boundary)).toBe(true);

		const atEnd = makeStrip('scroll', 300);
		expect(swipeWouldScroll(atEnd.child, 'left', atEnd.boundary)).toBe(false);
		expect(swipeWouldScroll(atEnd.child, 'right', atEnd.boundary)).toBe(true);
	});

	it('ignores clipped content that cannot scroll (truncated text)', () => {
		const { child, boundary } = makeStrip('hidden', 0);
		expect(swipeWouldScroll(child, 'left', boundary)).toBe(false);
	});

	it('does not look past the boundary', () => {
		const { strip } = makeStrip('auto', 120);
		expect(swipeWouldScroll(strip, 'left', strip)).toBe(false);
		expect(swipeWouldScroll(null, 'left')).toBe(false);
	});

	it('names text fields, resize grips and opted-out surfaces as non-starters', () => {
		const host = document.createElement('div');
		host.innerHTML =
			'<input /><textarea></textarea><div class="resize-handle"></div>' +
			'<div data-resize-handle></div><div data-no-swipe-dismiss><i></i></div><p></p>';
		const ignored = (sel: string) =>
			host.querySelector(sel)?.closest(SWIPE_START_IGNORED_SELECTOR) != null;
		expect(ignored('input')).toBe(true);
		expect(ignored('textarea')).toBe(true);
		expect(ignored('.resize-handle')).toBe(true);
		expect(ignored('[data-resize-handle]')).toBe(true);
		expect(ignored('i')).toBe(true);
		expect(ignored('p')).toBe(false);
	});
});
