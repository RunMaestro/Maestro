/**
 * Tests for useResizablePanel - shared drag-to-resize logic. Exercises the
 * Pointer Events path (converted from mouse events) including delta direction
 * per side, min/max clamping, the commit on pointer up (the caller's setWidth
 * owns persistence; the hook never writes a setting), the rendered-width
 * commit, the live custom property, and listener teardown.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { renderHook, act } from '@testing-library/react';
import { useResizablePanel } from '../../../renderer/hooks/ui/useResizablePanel';

// jsdom has no PointerEvent constructor; MouseEvent carries clientX and matches
// the 'pointermove' / 'pointerup' listeners by their type string.
function pointer(type: string, clientX: number): MouseEvent {
	return new MouseEvent(type, { clientX, bubbles: true });
}

describe('useResizablePanel', () => {
	let handle: HTMLDivElement;
	let panel: HTMLDivElement;

	beforeEach(() => {
		handle = document.createElement('div');
		panel = document.createElement('div');
		document.body.appendChild(handle);
		document.body.appendChild(panel);
		(window.maestro.settings.set as ReturnType<typeof vi.fn>).mockClear();
	});

	afterEach(() => {
		handle.remove();
		panel.remove();
		vi.restoreAllMocks();
	});

	function render(opts: {
		side: 'left' | 'right';
		width?: number;
		minWidth?: number;
		maxWidth?: number;
		widthCssVar?: string;
		setWidth: (w: number) => void;
	}) {
		const externalRef = { current: panel } as React.RefObject<HTMLDivElement>;
		return renderHook(() =>
			useResizablePanel({
				width: opts.width ?? 200,
				minWidth: opts.minWidth ?? 100,
				maxWidth: opts.maxWidth ?? 300,
				setWidth: opts.setWidth,
				side: opts.side,
				externalRef,
				widthCssVar: opts.widthCssVar,
			})
		);
	}

	function startDrag(
		result: { current: { onResizeStart: (e: React.PointerEvent) => void } },
		clientX = 100
	) {
		act(() => {
			result.current.onResizeStart({
				preventDefault: () => {},
				clientX,
				pointerId: 1,
				currentTarget: handle,
			} as unknown as React.PointerEvent);
		});
	}

	it('resizes a left panel by the drag delta and clamps to max', () => {
		const setWidth = vi.fn();
		const { result } = render({ side: 'left', setWidth });

		startDrag(result, 100);
		expect(result.current.isResizing).toBe(true);

		// Drag right by 50 -> 250 (within bounds).
		act(() => {
			handle.dispatchEvent(pointer('pointermove', 150));
		});
		expect(panel.style.width).toBe('250px');

		// Drag far right -> clamps to maxWidth 300.
		act(() => {
			handle.dispatchEvent(pointer('pointermove', 500));
		});
		expect(panel.style.width).toBe('300px');

		// Release: commit the clamped width through the caller's setter, which
		// owns persistence. The hook itself writes no setting.
		act(() => {
			handle.dispatchEvent(pointer('pointerup', 500));
		});
		expect(setWidth).toHaveBeenCalledTimes(1);
		expect(setWidth).toHaveBeenCalledWith(300);
		expect(window.maestro.settings.set).not.toHaveBeenCalled();
		expect(result.current.isResizing).toBe(false);
	});

	it('inverts the delta for a right panel and clamps to min', () => {
		const setWidth = vi.fn();
		const { result } = render({ side: 'right', minWidth: 150, maxWidth: 400, setWidth });

		startDrag(result, 100);

		// side 'right': delta = startX - clientX. Drag right (130) shrinks by 30 -> 170.
		act(() => {
			handle.dispatchEvent(pointer('pointermove', 130));
		});
		expect(panel.style.width).toBe('170px');

		// Drag much further right -> clamps to min 150.
		act(() => {
			handle.dispatchEvent(pointer('pointermove', 400));
		});
		expect(panel.style.width).toBe('150px');

		act(() => {
			handle.dispatchEvent(pointer('pointerup', 400));
		});
		expect(setWidth).toHaveBeenCalledWith(150);
		expect(window.maestro.settings.set).not.toHaveBeenCalled();
	});

	describe('committing the rendered width', () => {
		// The layout can refuse part of a drag: the main panel's floor squeezes a
		// column, and a drawer stops at its viewport cap. jsdom lays nothing out,
		// so the rendered width is stubbed.
		function renderedAs(width: number) {
			vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ width } as DOMRect);
		}

		it('commits what the layout gave the panel when that is less than the drag asked for', () => {
			const setWidth = vi.fn();
			const { result } = render({
				side: 'right',
				width: 384,
				minWidth: 360,
				maxWidth: 800,
				setWidth,
			});
			renderedAs(477.4);

			startDrag(result, 700);
			act(() => {
				handle.dispatchEvent(pointer('pointermove', 400)); // asks for 684
			});
			expect(panel.style.width).toBe('684px');
			act(() => {
				handle.dispatchEvent(pointer('pointerup', 400));
			});

			// 684 would leave the next drag starting 207px away from the panel.
			expect(setWidth).toHaveBeenCalledWith(477);
		});

		it('never commits below minWidth, however small the panel rendered', () => {
			const setWidth = vi.fn();
			const { result } = render({
				side: 'right',
				width: 384,
				minWidth: 360,
				maxWidth: 800,
				setWidth,
			});
			renderedAs(200);

			startDrag(result, 700);
			act(() => {
				handle.dispatchEvent(pointer('pointermove', 600));
			});
			act(() => {
				handle.dispatchEvent(pointer('pointerup', 600));
			});
			expect(setWidth).toHaveBeenCalledWith(360);
		});

		it('keeps the requested width when the panel rendered at least that wide', () => {
			const setWidth = vi.fn();
			const { result } = render({ side: 'left', setWidth });
			renderedAs(250);

			startDrag(result, 100);
			act(() => {
				handle.dispatchEvent(pointer('pointermove', 150));
			});
			act(() => {
				handle.dispatchEvent(pointer('pointerup', 150));
			});
			expect(setWidth).toHaveBeenCalledWith(250);
		});

		it('keeps the requested width when the panel is not laid out (measures 0)', () => {
			const setWidth = vi.fn();
			const { result } = render({ side: 'left', setWidth });
			renderedAs(0);

			startDrag(result, 100);
			act(() => {
				handle.dispatchEvent(pointer('pointermove', 150));
			});
			act(() => {
				handle.dispatchEvent(pointer('pointerup', 150));
			});
			expect(setWidth).toHaveBeenCalledWith(250);
		});
	});

	describe('starting from the rendered width', () => {
		// Stored 558, laid out at 345: the main panel's floor is squeezing a
		// Right Bar whose width was picked on a bigger screen.
		function renderedAs(width: number) {
			vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ width } as DOMRect);
		}

		it('moves with the finger from the first pixel when the panel is squeezed', () => {
			const setWidth = vi.fn();
			const { result } = render({
				side: 'right',
				width: 558,
				minWidth: 300,
				maxWidth: 800,
				setWidth,
			});
			renderedAs(345);

			startDrag(result, 700);
			// 20px toward the panel's own edge shrinks it by 20 from what is on
			// screen (345), not from the stored 558.
			act(() => {
				handle.dispatchEvent(pointer('pointermove', 720));
			});
			expect(panel.style.width).toBe('325px');
		});

		it('starts from the stored width when the panel is laid out at it', () => {
			const { result } = render({ side: 'left', width: 200, setWidth: vi.fn() });
			renderedAs(200);

			startDrag(result, 100);
			act(() => {
				handle.dispatchEvent(pointer('pointermove', 130));
			});
			expect(panel.style.width).toBe('230px');
		});
	});

	describe('widthCssVar', () => {
		it('keeps the custom property in step with the width during the drag', () => {
			const { result } = render({
				side: 'left',
				widthCssVar: '--panel-width',
				setWidth: vi.fn(),
			});

			startDrag(result, 100);
			act(() => {
				handle.dispatchEvent(pointer('pointermove', 150));
			});
			expect(panel.style.getPropertyValue('--panel-width')).toBe('250px');

			act(() => {
				handle.dispatchEvent(pointer('pointermove', 900));
			});
			expect(panel.style.getPropertyValue('--panel-width')).toBe('300px');
		});

		it('writes no custom property when none is named', () => {
			const { result } = render({ side: 'left', setWidth: vi.fn() });
			const setProperty = vi.spyOn(panel.style, 'setProperty');

			startDrag(result, 100);
			act(() => {
				handle.dispatchEvent(pointer('pointermove', 150));
			});
			expect(setProperty).not.toHaveBeenCalled();
		});
	});

	it('stops tracking after pointer up (later moves have no effect)', () => {
		const setWidth = vi.fn();
		const { result } = render({ side: 'left', setWidth });

		startDrag(result, 100);
		act(() => {
			handle.dispatchEvent(pointer('pointermove', 150));
		});
		act(() => {
			handle.dispatchEvent(pointer('pointerup', 150));
		});

		panel.style.width = '999px'; // sentinel after the drag ends
		act(() => {
			handle.dispatchEvent(pointer('pointermove', 250));
		});
		expect(panel.style.width).toBe('999px');
	});

	it('treats pointercancel like pointer up (commits and tears down)', () => {
		const setWidth = vi.fn();
		const { result } = render({ side: 'left', setWidth });

		startDrag(result, 100);
		act(() => {
			handle.dispatchEvent(pointer('pointermove', 140));
		});
		act(() => {
			handle.dispatchEvent(pointer('pointercancel', 140));
		});
		expect(setWidth).toHaveBeenCalledWith(240);
		expect(result.current.isResizing).toBe(false);
	});
});
