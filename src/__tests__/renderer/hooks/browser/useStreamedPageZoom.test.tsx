import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useStreamedPageZoom } from '../../../../renderer/hooks/browser/useStreamedPageZoom';

const ROOM = { width: 400, height: 800 };
/** A 1440 px page on a phone: 400 x 444 px, in the middle. */
const PAGE = { width: 1440, height: 1600 };

const element = document.createElement('div');
element.getBoundingClientRect = () =>
	({ left: 0, top: 0, right: 400, bottom: 800, x: 0, y: 0, ...ROOM }) as DOMRect;

function render() {
	return renderHook(
		({ preset, enabled }) =>
			useStreamedPageZoom({
				host: { current: element },
				hostSize: ROOM,
				frame: PAGE,
				resetKey: preset,
				enabled,
			}),
		{ initialProps: { preset: 'desktop', enabled: true } }
	);
}

const touch = (pointerId: number, clientX: number, clientY: number, pointerType = 'touch') => ({
	pointerId,
	isPrimary: pointerId === 1,
	pointerType,
	clientX,
	clientY,
	preventDefault: vi.fn(),
	stopPropagation: vi.fn(),
});
type Zoom = ReturnType<typeof render>['result'];

/** Two fingers around the middle that end `factor` times as far apart. */
function pinch(result: Zoom, factor: number) {
	act(() => {
		const { touchHandlers } = result.current;
		const on = touchHandlers!;
		on.onPointerDownCapture(touch(1, 150, 400) as never);
		on.onPointerDownCapture(touch(2, 250, 400) as never);
		on.onPointerMoveCapture(touch(1, 200 - 50 * factor, 400) as never);
		on.onPointerMoveCapture(touch(2, 200 + 50 * factor, 400) as never);
		on.onPointerUpCapture(touch(1, 0, 400) as never);
		on.onPointerUpCapture(touch(2, 0, 400) as never);
	});
}

describe('useStreamedPageZoom', () => {
	it('grows the picture with the fingers, never below the whole page', () => {
		const { result } = render();
		const fitted = result.current.box!;
		expect(fitted.width).toBe(400);
		pinch(result, 3);
		expect(result.current.box!.width).toBeCloseTo(1200);
		expect(result.current.box!.height).toBeCloseTo(fitted.height * 3);
		pinch(result, 0.1);
		expect(result.current.box).toEqual(fitted);
	});

	it('moves the zoomed picture first and leaves the rest of a drag to the page', () => {
		const { result } = render();
		// Nothing to move yet: the page gets the whole step.
		expect(result.current.pan(30, 40)).toEqual({ dx: 30, dy: 40 });
		pinch(result, 3);
		let rest = { dx: 0, dy: 0 };
		act(() => {
			rest = result.current.pan(100, 0);
		});
		expect(rest).toEqual({ dx: 0, dy: 0 });
		act(() => {
			rest = result.current.pan(1000, 0);
		});
		// The right edge of the picture is at the right edge of the screen.
		expect(result.current.box!.left + result.current.box!.width).toBeCloseTo(400);
		expect(rest.dx).toBeGreaterThan(0);
	});

	it('takes a two-finger touch from the page, and leaves one finger and the mouse to it', () => {
		const { result } = render();
		const { touchHandlers } = result.current;
		const on = touchHandlers!;
		const first = touch(1, 150, 400);
		const mouse = touch(9, 150, 400, 'mouse');
		const second = touch(2, 250, 400);
		const lift = touch(1, 150, 400);
		act(() => {
			on.onPointerDownCapture(first as never);
			on.onPointerDownCapture(mouse as never);
			on.onPointerDownCapture(second as never);
			on.onPointerUpCapture(lift as never);
		});
		expect(first.stopPropagation).not.toHaveBeenCalled();
		expect(mouse.stopPropagation).not.toHaveBeenCalled();
		expect(second.stopPropagation).toHaveBeenCalled();
		// Or the page would read the lift as a tap.
		expect(lift.stopPropagation).toHaveBeenCalled();
	});

	it('shows the whole page again when the user picks another width', () => {
		const { result, rerender } = render();
		pinch(result, 3);
		rerender({ preset: 'tablet', enabled: true });
		expect(result.current.box!.width).toBe(400);
	});

	it('shows the whole page and takes no touch while it is off', () => {
		const { result, rerender } = render();
		pinch(result, 3);
		rerender({ preset: 'desktop', enabled: false });
		expect(result.current.box!.width).toBe(400);
		expect(result.current.touchHandlers).toBeUndefined();
	});
});
