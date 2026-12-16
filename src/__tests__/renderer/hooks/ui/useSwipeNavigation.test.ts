/**
 * Tests for useSwipeNavigation - swipe left for next, swipe right for previous,
 * on every surface that has previous / next controls.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import {
	useSwipeNavigation,
	type UseSwipeNavigationOptions,
} from '../../../../renderer/hooks/ui/useSwipeNavigation';
import type { TouchHandlers } from '../../../../renderer/hooks/utils/useEdgeSwipeHandlers';
import { GESTURE_THRESHOLDS } from '../../../../renderer/utils/touch';

function touchEvent(
	type: 'touchstart' | 'touchmove' | 'touchend',
	x: number,
	target: Element,
	host: Element,
	nativeEvent: Event
): React.TouchEvent {
	const touch = { clientX: x, clientY: 300 };
	return {
		type,
		touches: type === 'touchend' ? [] : [touch],
		changedTouches: [touch],
		target,
		currentTarget: host,
		nativeEvent,
		preventDefault: vi.fn(),
	} as unknown as React.TouchEvent;
}

interface SwipeSpec {
	fromX: number;
	toX: number;
	target?: Element;
	duration?: number;
}

/**
 * Drive start -> move -> end through each handler set in order, the way a
 * bubbling touch reaches nested surfaces: innermost first, one native event.
 */
function swipe(chain: Array<{ handlers: TouchHandlers; host: Element }>, spec: SwipeSpec) {
	const target = spec.target ?? chain[0].host;
	const startTime = 1_000_000;
	const now = vi.spyOn(Date, 'now').mockReturnValue(startTime);
	const native = {
		start: new Event('touchstart'),
		move: new Event('touchmove'),
		end: new Event('touchend'),
	};
	for (const { handlers, host } of chain) {
		handlers.onTouchStart(touchEvent('touchstart', spec.fromX, target, host, native.start));
	}
	for (const { handlers, host } of chain) {
		handlers.onTouchMove(
			touchEvent('touchmove', (spec.fromX + spec.toX) / 2, target, host, native.move)
		);
	}
	now.mockReturnValue(startTime + (spec.duration ?? 100));
	for (const { handlers, host } of chain) {
		handlers.onTouchEnd(touchEvent('touchend', spec.toX, target, host, native.end));
	}
	now.mockRestore();
}

function setup(overrides: Partial<UseSwipeNavigationOptions> = {}) {
	const actions = { onPrevious: vi.fn(), onNext: vi.fn() };
	const { result } = renderHook(() => useSwipeNavigation({ ...actions, ...overrides }));
	return { handlers: result.current, actions };
}

describe('useSwipeNavigation', () => {
	let host: HTMLDivElement;

	beforeEach(() => {
		host = document.createElement('div');
		document.body.appendChild(host);
	});

	afterEach(() => {
		host.remove();
		vi.restoreAllMocks();
	});

	it('swipe left goes to the next item, swipe right to the previous one', () => {
		const { handlers, actions } = setup();

		swipe([{ handlers, host }], { fromX: 300, toX: 100 });
		expect(actions.onNext).toHaveBeenCalledTimes(1);
		expect(actions.onPrevious).not.toHaveBeenCalled();

		swipe([{ handlers, host }], { fromX: 100, toX: 300 });
		expect(actions.onPrevious).toHaveBeenCalledTimes(1);
		expect(actions.onNext).toHaveBeenCalledTimes(1);
	});

	it('does nothing in a direction with no callback (the end of the list)', () => {
		const onPrevious = vi.fn();
		const { handlers } = setup({ onPrevious, onNext: undefined });

		swipe([{ handlers, host }], { fromX: 300, toX: 100 });
		expect(onPrevious).not.toHaveBeenCalled();
	});

	it('does nothing while disabled', () => {
		const { handlers, actions } = setup({ enabled: false });

		swipe([{ handlers, host }], { fromX: 300, toX: 100 });
		swipe([{ handlers, host }], { fromX: 100, toX: 300 });
		expect(actions.onNext).not.toHaveBeenCalled();
		expect(actions.onPrevious).not.toHaveBeenCalled();
	});

	it('ignores a drift shorter than the swipe distance', () => {
		const { handlers, actions } = setup();

		swipe([{ handlers, host }], { fromX: 300, toX: 300 - GESTURE_THRESHOLDS.swipeDistance + 10 });
		expect(actions.onNext).not.toHaveBeenCalled();
	});

	it('accepts a deliberate tablet-speed swipe slower than a phone flick', () => {
		const { handlers, actions } = setup();

		swipe([{ handlers, host }], {
			fromX: 400,
			toX: 200,
			duration: GESTURE_THRESHOLDS.swipeTime + 100,
		});
		expect(actions.onNext).toHaveBeenCalledTimes(1);
	});

	it('never starts on a text field', () => {
		const input = document.createElement('input');
		host.appendChild(input);
		const { handlers, actions } = setup();

		swipe([{ handlers, host }], { fromX: 300, toX: 100, target: input });
		expect(actions.onNext).not.toHaveBeenCalled();
	});

	it('never starts on content opted out with data-no-swipe-dismiss', () => {
		const canvas = document.createElement('div');
		canvas.setAttribute('data-no-swipe-dismiss', '');
		host.appendChild(canvas);
		const { handlers, actions } = setup();

		swipe([{ handlers, host }], { fromX: 300, toX: 100, target: canvas });
		expect(actions.onNext).not.toHaveBeenCalled();
	});

	it('ignores a portal touch that only bubbles through the React tree', () => {
		const portal = document.createElement('div');
		document.body.appendChild(portal);
		const { handlers, actions } = setup();

		swipe([{ handlers, host }], { fromX: 300, toX: 100, target: portal });
		expect(actions.onNext).not.toHaveBeenCalled();
		portal.remove();
	});

	it('lets a strip scroll before it pages, then pages once the strip is at its end', () => {
		const strip = document.createElement('div');
		strip.style.overflowX = 'auto';
		Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 800 });
		Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 400 });
		host.appendChild(strip);
		const { handlers, actions } = setup();

		// At its left edge: a swipe left scrolls the strip, a swipe right pages back.
		strip.scrollLeft = 0;
		swipe([{ handlers, host }], { fromX: 300, toX: 100, target: strip });
		expect(actions.onNext).not.toHaveBeenCalled();
		swipe([{ handlers, host }], { fromX: 100, toX: 300, target: strip });
		expect(actions.onPrevious).toHaveBeenCalledTimes(1);
	});

	it('the innermost surface claims a swipe, so an outer one does not also page', () => {
		const inner = document.createElement('div');
		host.appendChild(inner);
		const outer = setup();
		const innerSurface = setup();

		swipe(
			[
				{ handlers: innerSurface.handlers, host: inner },
				{ handlers: outer.handlers, host },
			],
			{ fromX: 300, toX: 100, target: inner }
		);
		expect(innerSurface.actions.onNext).toHaveBeenCalledTimes(1);
		expect(outer.actions.onNext).not.toHaveBeenCalled();
	});

	it('an inner surface with nothing that way passes the swipe to the outer one', () => {
		const inner = document.createElement('div');
		host.appendChild(inner);
		const outer = setup();
		const innerSurface = setup({ onNext: undefined });

		swipe(
			[
				{ handlers: innerSurface.handlers, host: inner },
				{ handlers: outer.handlers, host },
			],
			{ fromX: 300, toX: 100, target: inner }
		);
		expect(outer.actions.onNext).toHaveBeenCalledTimes(1);
	});
});
