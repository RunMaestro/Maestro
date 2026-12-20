/**
 * Tests for useDrawerSwipes - the finger gestures that open and close the Left
 * Bar and Right Bar at every width.
 *
 * The cases that matter are the ones the phone-only version got wrong on a
 * tablet: no gesture at all above 768px, and one shared "close" gesture that
 * assumed a single open drawer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import {
	DRAWER_SWIPE_MAX_TIME_MS,
	useDrawerSwipes,
	type UseDrawerSwipesOptions,
} from '../../../../renderer/hooks/ui/useDrawerSwipes';
import type { TouchHandlers } from '../../../../renderer/hooks/utils/useEdgeSwipeHandlers';

const VIEWPORT_WIDTH = 1133; // an iPad mini held sideways

function touchEvent(
	type: 'touchstart' | 'touchmove' | 'touchend',
	x: number,
	y: number,
	target: Element,
	host: Element
): React.TouchEvent {
	const touch = { clientX: x, clientY: y };
	return {
		type,
		touches: type === 'touchend' ? [] : [touch],
		changedTouches: [touch],
		target,
		currentTarget: host,
		preventDefault: vi.fn(),
	} as unknown as React.TouchEvent;
}

interface SwipeSpec {
	fromX: number;
	toX: number;
	/** Element the finger lands on; defaults to the host itself. */
	target?: Element;
	duration?: number;
}

/** Drive start -> move -> end through one handler set with a controlled duration. */
function swipe(handlers: Partial<TouchHandlers>, host: Element, spec: SwipeSpec) {
	const h = handlers as TouchHandlers;
	const target = spec.target ?? host;
	const startTime = 1_000_000;
	const now = vi.spyOn(Date, 'now').mockReturnValue(startTime);
	h.onTouchStart?.(touchEvent('touchstart', spec.fromX, 300, target, host));
	h.onTouchMove?.(touchEvent('touchmove', (spec.fromX + spec.toX) / 2, 300, target, host));
	now.mockReturnValue(startTime + (spec.duration ?? 100));
	h.onTouchEnd?.(touchEvent('touchend', spec.toX, 300, target, host));
	now.mockRestore();
}

function setup(overrides: Partial<UseDrawerSwipesOptions> = {}) {
	const actions = {
		openLeft: vi.fn(),
		closeLeft: vi.fn(),
		openRight: vi.fn(),
		closeRight: vi.fn(),
	};
	const { result } = renderHook(() =>
		useDrawerSwipes({
			isNarrowViewport: false,
			leftOpen: false,
			rightOpen: false,
			enabled: true,
			...actions,
			...overrides,
		})
	);
	return { swipes: result.current, actions };
}

describe('useDrawerSwipes', () => {
	let shell: HTMLDivElement;
	let panel: HTMLDivElement;

	beforeEach(() => {
		Object.defineProperty(window, 'innerWidth', { configurable: true, value: VIEWPORT_WIDTH });
		shell = document.createElement('div');
		panel = document.createElement('div');
		shell.appendChild(panel);
		document.body.appendChild(shell);
	});

	afterEach(() => {
		shell.remove();
		vi.restoreAllMocks();
	});

	it('spreads nothing outside the web build (the default runtime gate)', () => {
		const { swipes } = setup({ enabled: undefined });
		expect(swipes).toEqual({ edge: {}, leftPanel: {}, rightPanel: {}, backdrop: {} });
	});

	describe('columns (a tablet held sideways)', () => {
		it('opens each panel with a swipe in from its screen edge', () => {
			const { swipes, actions } = setup();

			swipe(swipes.edge, shell, { fromX: 8, toX: 180 });
			expect(actions.openLeft).toHaveBeenCalledTimes(1);

			swipe(swipes.edge, shell, { fromX: VIEWPORT_WIDTH - 8, toX: VIEWPORT_WIDTH - 200 });
			expect(actions.openRight).toHaveBeenCalledTimes(1);
		});

		it('arms each edge on its own: an open Right Bar does not block the Left Bar', () => {
			const { swipes, actions } = setup({ rightOpen: true });

			swipe(swipes.edge, shell, { fromX: 8, toX: 180 });
			expect(actions.openLeft).toHaveBeenCalledTimes(1);

			// The right edge is inside the open panel: nothing left to open.
			swipe(swipes.edge, shell, { fromX: VIEWPORT_WIDTH - 8, toX: VIEWPORT_WIDTH - 200 });
			expect(actions.openRight).not.toHaveBeenCalled();
		});

		it('never starts an edge swipe away from the edges', () => {
			const { swipes, actions } = setup();
			swipe(swipes.edge, shell, { fromX: 400, toX: 700 });
			swipe(swipes.edge, shell, { fromX: 700, toX: 400 });
			expect(actions.openLeft).not.toHaveBeenCalled();
			expect(actions.openRight).not.toHaveBeenCalled();
		});

		it('closes only the panel the finger is on when both are open', () => {
			const { swipes, actions } = setup({ leftOpen: true, rightOpen: true });

			// A swipe RIGHT on the Left Bar used to close the Right Bar.
			swipe(swipes.leftPanel, panel, { fromX: 100, toX: 230 });
			expect(actions.closeRight).not.toHaveBeenCalled();
			expect(actions.closeLeft).not.toHaveBeenCalled();

			swipe(swipes.leftPanel, panel, { fromX: 200, toX: 40 });
			expect(actions.closeLeft).toHaveBeenCalledTimes(1);
			expect(actions.closeRight).not.toHaveBeenCalled();

			swipe(swipes.rightPanel, panel, { fromX: 900, toX: 1080 });
			expect(actions.closeRight).toHaveBeenCalledTimes(1);
			expect(actions.closeLeft).toHaveBeenCalledTimes(1);
		});

		it('closes the Right Bar drawer from the backdrop, never the Left Bar column', () => {
			// An iPad held sideways: the Left Bar is a column and the Right Bar a
			// drawer, so the backdrop is the drawer's alone.
			const { swipes, actions } = setup({ leftOpen: true, rightOpen: true });
			swipe(swipes.backdrop, shell, { fromX: 400, toX: 600 });
			expect(actions.closeRight).toHaveBeenCalledTimes(1);
			swipe(swipes.backdrop, shell, { fromX: 600, toX: 400 });
			expect(actions.closeLeft).not.toHaveBeenCalled();
		});

		it('gives a closed panel no close gesture', () => {
			const { swipes } = setup();
			expect(swipes.leftPanel).toEqual({});
			expect(swipes.rightPanel).toEqual({});
			expect(swipes.backdrop).toEqual({});
		});

		it('counts a swipe slower than the 300ms flick window', () => {
			const { swipes, actions } = setup({ rightOpen: true });
			// 150px in 400ms is 0.375 px/ms: under the velocity floor too, so only
			// the longer window lets it through.
			swipe(swipes.rightPanel, panel, { fromX: 900, toX: 1050, duration: 400 });
			expect(actions.closeRight).toHaveBeenCalledTimes(1);

			swipe(swipes.rightPanel, panel, {
				fromX: 900,
				toX: 1050,
				duration: DRAWER_SWIPE_MAX_TIME_MS + 100,
			});
			expect(actions.closeRight).toHaveBeenCalledTimes(1);
		});
	});

	describe('drawers (a narrow viewport)', () => {
		it('opens a drawer from its edge while both are closed', () => {
			const { swipes, actions } = setup({ isNarrowViewport: true });
			swipe(swipes.edge, shell, { fromX: 8, toX: 180 });
			swipe(swipes.edge, shell, { fromX: VIEWPORT_WIDTH - 8, toX: VIEWPORT_WIDTH - 200 });
			expect(actions.openLeft).toHaveBeenCalledTimes(1);
			expect(actions.openRight).toHaveBeenCalledTimes(1);
		});

		it('disarms both edges while a drawer is open (one drawer at a time)', () => {
			const { swipes, actions } = setup({ isNarrowViewport: true, rightOpen: true });
			swipe(swipes.edge, shell, { fromX: 8, toX: 180 });
			expect(actions.openLeft).not.toHaveBeenCalled();
		});

		it('closes whichever drawer is open from the backdrop', () => {
			const left = setup({ isNarrowViewport: true, leftOpen: true });
			swipe(left.swipes.backdrop, shell, { fromX: 600, toX: 400 });
			expect(left.actions.closeLeft).toHaveBeenCalledTimes(1);

			const right = setup({ isNarrowViewport: true, rightOpen: true });
			swipe(right.swipes.backdrop, shell, { fromX: 100, toX: 300 });
			expect(right.actions.closeRight).toHaveBeenCalledTimes(1);
		});
	});

	describe('where a gesture may start', () => {
		it('not from a text field or a resize grip', () => {
			const { swipes, actions } = setup({ leftOpen: true });
			const input = document.createElement('input');
			const grip = document.createElement('div');
			grip.className = 'resize-handle';
			panel.append(input, grip);

			swipe(swipes.leftPanel, panel, { fromX: 200, toX: 40, target: input });
			swipe(swipes.leftPanel, panel, { fromX: 200, toX: 40, target: grip });
			expect(actions.closeLeft).not.toHaveBeenCalled();
		});

		it('not from a portal whose touches only bubble through React', () => {
			const { swipes, actions } = setup({ leftOpen: true });
			const menu = document.createElement('div');
			document.body.appendChild(menu);

			swipe(swipes.leftPanel, panel, { fromX: 200, toX: 40, target: menu });
			expect(actions.closeLeft).not.toHaveBeenCalled();
			menu.remove();
		});

		it('not while a modal covers the app', () => {
			let blocked = true;
			const { swipes, actions } = setup({ isBlocked: () => blocked });

			swipe(swipes.edge, shell, { fromX: 8, toX: 180 });
			expect(actions.openLeft).not.toHaveBeenCalled();

			blocked = false;
			swipe(swipes.edge, shell, { fromX: 8, toX: 180 });
			expect(actions.openLeft).toHaveBeenCalledTimes(1);
		});

		it('not from a strip the swipe would scroll, until that strip is at its end', () => {
			const { swipes, actions } = setup({ rightOpen: true });
			const strip = document.createElement('div');
			strip.style.overflowX = 'auto';
			Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 600 });
			Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 300 });
			Object.defineProperty(strip, 'scrollLeft', { configurable: true, writable: true, value: 0 });
			panel.appendChild(strip);

			// Scrolled in: a swipe right pulls the strip back toward its start.
			strip.scrollLeft = 120;
			swipe(swipes.rightPanel, panel, { fromX: 900, toX: 1080, target: strip });
			expect(actions.closeRight).not.toHaveBeenCalled();

			// At its start there is nothing to pull, so the panel takes the swipe.
			strip.scrollLeft = 0;
			swipe(swipes.rightPanel, panel, { fromX: 900, toX: 1080, target: strip });
			expect(actions.closeRight).toHaveBeenCalledTimes(1);
		});
	});
});
