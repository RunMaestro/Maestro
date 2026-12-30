/**
 * Tests for useKeyboardVisibility.ts
 *
 * The hook reads the Visual Viewport API to detect the on-screen keyboard and
 * report the pixel offset it eats from the bottom of the layout viewport. These
 * tests drive a fake visualViewport so we can simulate the keyboard opening,
 * closing, and the API being unavailable entirely.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useKeyboardVisibility } from '../../../renderer/hooks/utils/useKeyboardVisibility';

/** A minimal, drivable stand-in for window.visualViewport. */
interface FakeViewport {
	height: number;
	offsetTop: number;
	scale: number;
	addEventListener: (type: string, cb: () => void) => void;
	removeEventListener: (type: string, cb: () => void) => void;
	/** Fire every listener registered for `type`. */
	dispatch: (type: string) => void;
	/** Live count of listeners for a type (asserts cleanup on unmount). */
	listenerCount: (type: string) => number;
}

function createFakeViewport(height: number, offsetTop = 0): FakeViewport {
	const listeners = new Map<string, Array<() => void>>();
	return {
		height,
		offsetTop,
		scale: 1,
		addEventListener(type, cb) {
			const list = listeners.get(type) ?? [];
			list.push(cb);
			listeners.set(type, list);
		},
		removeEventListener(type, cb) {
			const list = listeners.get(type) ?? [];
			listeners.set(
				type,
				list.filter((fn) => fn !== cb)
			);
		},
		dispatch(type) {
			(listeners.get(type) ?? []).forEach((fn) => fn());
		},
		listenerCount(type) {
			return (listeners.get(type) ?? []).length;
		},
	};
}

describe('useKeyboardVisibility', () => {
	let originalInnerHeight: number;
	let originalVisualViewport: PropertyDescriptor | undefined;

	function setInnerHeight(height: number) {
		Object.defineProperty(window, 'innerHeight', {
			writable: true,
			configurable: true,
			value: height,
		});
	}

	function setVisualViewport(vp: FakeViewport | undefined) {
		Object.defineProperty(window, 'visualViewport', {
			writable: true,
			configurable: true,
			value: vp,
		});
	}

	beforeEach(() => {
		originalInnerHeight = window.innerHeight;
		originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
		vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		document.getElementById('root')?.remove();
		setInnerHeight(originalInnerHeight);
		if (originalVisualViewport) {
			Object.defineProperty(window, 'visualViewport', originalVisualViewport);
		} else {
			delete (window as unknown as { visualViewport?: unknown }).visualViewport;
		}
	});

	it('reports no keyboard when the visual viewport fills the window', () => {
		setInnerHeight(800);
		setVisualViewport(createFakeViewport(800));

		const { result } = renderHook(() => useKeyboardVisibility());

		expect(result.current.isKeyboardVisible).toBe(false);
		expect(result.current.keyboardOffset).toBe(0);
	});

	it('detects the keyboard when the viewport shrinks past the threshold', () => {
		setInnerHeight(800);
		const vp = createFakeViewport(800);
		setVisualViewport(vp);

		const { result } = renderHook(() => useKeyboardVisibility());

		// Keyboard opens: visible viewport shrinks by 300px.
		act(() => {
			vp.height = 500;
			vp.dispatch('resize');
		});

		expect(result.current.isKeyboardVisible).toBe(true);
		expect(result.current.keyboardOffset).toBe(300);
	});

	it('ignores sub-threshold shrink (e.g. URL bar collapse)', () => {
		setInnerHeight(800);
		const vp = createFakeViewport(800);
		setVisualViewport(vp);

		const { result } = renderHook(() => useKeyboardVisibility());

		// 40px < 50px threshold: not a keyboard.
		act(() => {
			vp.height = 760;
			vp.dispatch('resize');
		});

		expect(result.current.isKeyboardVisible).toBe(false);
		expect(result.current.keyboardOffset).toBe(0);
	});

	it('clears the offset when the keyboard is dismissed', () => {
		setInnerHeight(800);
		const vp = createFakeViewport(800);
		setVisualViewport(vp);

		const { result } = renderHook(() => useKeyboardVisibility());

		act(() => {
			vp.height = 500;
			vp.dispatch('resize');
		});
		expect(result.current.isKeyboardVisible).toBe(true);

		act(() => {
			vp.height = 800;
			vp.dispatch('resize');
		});
		expect(result.current.isKeyboardVisible).toBe(false);
		expect(result.current.keyboardOffset).toBe(0);
	});

	it('keeps the full offset and undoes the pan when iOS slides the page up', () => {
		setInnerHeight(678);
		const vp = createFakeViewport(678);
		setVisualViewport(vp);
		const { result } = renderHook(() => useKeyboardVisibility());

		act(() => {
			vp.height = 366;
			vp.dispatch('resize');
		});
		expect(result.current.keyboardOffset).toBe(312);
		expect(window.scrollTo).not.toHaveBeenCalled();

		// The input is already lifted by 312; the pan would move it a second time.
		act(() => {
			vp.offsetTop = 312;
			vp.dispatch('scroll');
		});
		expect(result.current.keyboardOffset).toBe(312);
		expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
	});

	it('measures against the shell when iOS shrinks innerHeight with the keyboard', () => {
		const root = document.createElement('div');
		root.id = 'root';
		Object.defineProperty(root, 'offsetHeight', { value: 678 });
		document.body.appendChild(root);
		setInnerHeight(678);
		const vp = createFakeViewport(678);
		setVisualViewport(vp);
		const { result } = renderHook(() => useKeyboardVisibility());

		// Geometry recorded on iOS 26.5 and 27: one event, already panned.
		act(() => {
			setInnerHeight(366);
			vp.height = 366;
			vp.offsetTop = 312;
			vp.dispatch('resize');
		});

		expect(result.current.keyboardOffset).toBe(312);
		expect(result.current.isKeyboardVisible).toBe(true);
		expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
	});

	it('picks up the keyboard from a scroll event alone', () => {
		setInnerHeight(800);
		const vp = createFakeViewport(800);
		setVisualViewport(vp);
		const { result } = renderHook(() => useKeyboardVisibility());

		act(() => {
			vp.height = 500;
			vp.dispatch('scroll');
		});

		expect(result.current.keyboardOffset).toBe(300);
	});

	it('keeps the pan for a field in a dialog, and undoes it once focus leaves', () => {
		const dialog = document.createElement('div');
		dialog.style.position = 'fixed';
		const dialogField = document.createElement('input');
		dialog.appendChild(dialogField);
		const composer = document.createElement('textarea');
		document.body.append(dialog, composer);
		setInnerHeight(800);
		const vp = createFakeViewport(800);
		setVisualViewport(vp);
		const { unmount } = renderHook(() => useKeyboardVisibility());

		dialogField.focus();
		act(() => {
			vp.height = 500;
			vp.offsetTop = 300;
			vp.dispatch('resize');
			vp.dispatch('scroll');
		});
		expect(window.scrollTo).not.toHaveBeenCalled();

		// The keyboard stays up, so no viewport event follows.
		composer.focus();
		expect(window.scrollTo).toHaveBeenCalledWith(0, 0);

		unmount();
		dialog.remove();
		composer.remove();
	});

	it('leaves a pinch-zoomed page alone', () => {
		setInnerHeight(800);
		const vp = createFakeViewport(800);
		setVisualViewport(vp);
		const { result } = renderHook(() => useKeyboardVisibility());

		act(() => {
			vp.scale = 2;
			vp.height = 400;
			vp.offsetTop = 100;
			vp.dispatch('resize');
			vp.dispatch('scroll');
		});

		expect(result.current.isKeyboardVisible).toBe(false);
		expect(window.scrollTo).not.toHaveBeenCalled();
	});

	it('is a safe no-op when the Visual Viewport API is unavailable', () => {
		setInnerHeight(800);
		setVisualViewport(undefined);

		const { result } = renderHook(() => useKeyboardVisibility());

		expect(result.current.isKeyboardVisible).toBe(false);
		expect(result.current.keyboardOffset).toBe(0);
	});

	it('removes its viewport listeners on unmount', () => {
		setInnerHeight(800);
		const vp = createFakeViewport(800);
		setVisualViewport(vp);

		const { unmount } = renderHook(() => useKeyboardVisibility());

		expect(vp.listenerCount('resize')).toBe(1);
		expect(vp.listenerCount('scroll')).toBe(1);

		unmount();

		expect(vp.listenerCount('resize')).toBe(0);
		expect(vp.listenerCount('scroll')).toBe(0);
	});
});
