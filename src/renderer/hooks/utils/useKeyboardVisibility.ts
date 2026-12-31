/**
 * useKeyboardVisibility - virtual-keyboard visibility detection
 *
 * Detects when the on-screen keyboard appears/disappears on phones and tablets
 * using the Visual Viewport API, and reports the pixel offset the keyboard eats
 * from the bottom of the layout viewport. Callers use that offset to lift fixed
 * bottom controls (the AI input + send buttons) above the keyboard.
 *
 * It is a no-op on the Electron desktop app and anywhere the Visual Viewport API
 * is unavailable (both return `{ keyboardOffset: 0, isKeyboardVisible: false }`).
 *
 * @example
 * ```tsx
 * const { keyboardOffset, isKeyboardVisible } = useKeyboardVisibility();
 *
 * return (
 *   <div style={{ '--keyboard-offset': `${isKeyboardVisible ? keyboardOffset : 0}px` }}>
 *     ...app shell...
 *   </div>
 * );
 * ```
 */

import { useState, useEffect } from 'react';

/** Minimum offset (in pixels) to consider the keyboard visible. */
const KEYBOARD_VISIBILITY_THRESHOLD = 50;

/** Above this the user has pinch-zoomed, so a short viewport is not a keyboard. */
const PINCH_ZOOM_SCALE = 1.01;

/** Return value from useKeyboardVisibility. */
export interface UseKeyboardVisibilityReturn {
	/** Current keyboard offset in pixels (0 when the keyboard is hidden). */
	keyboardOffset: number;
	/** Whether the virtual keyboard is currently visible. */
	isKeyboardVisible: boolean;
}

function isPinchZoomed(viewport: VisualViewport): boolean {
	return (viewport.scale ?? 1) > PINCH_ZOOM_SCALE;
}

/**
 * True when the focused field sits in a dialog, sheet, or drawer: a fixed layer
 * the shell padding does not lift, so the iOS pan is what brings it into view.
 * Stops at `body`, which is itself fixed on iOS.
 */
function isFocusInFixedLayer(): boolean {
	let el = document.activeElement;
	while (el && el !== document.body && el !== document.documentElement) {
		if (getComputedStyle(el).position === 'fixed') return true;
		el = el.parentElement;
	}
	return false;
}

/**
 * Pixels the keyboard covers at the bottom of the app shell, or 0 without one.
 *
 * Measured against `#root` (100dvh, which the keyboard does not change) and NOT
 * `window.innerHeight`: when iOS WebKit pans the page to reveal a focused field
 * it shrinks `innerHeight` to the visible height too, and the order in which
 * the two change differs between events. `offsetTop` stays out of the sum
 * because the hook undoes that pan.
 */
function measureKeyboardOffset(viewport: VisualViewport): number {
	if (isPinchZoomed(viewport)) return 0;
	const shellHeight = document.getElementById('root')?.offsetHeight || window.innerHeight;
	const offset = shellHeight - viewport.height;
	// Small jitters (URL-bar collapse, etc.) don't read as a keyboard.
	return offset > KEYBOARD_VISIBILITY_THRESHOLD ? offset : 0;
}

/**
 * Hook for detecting virtual-keyboard visibility.
 *
 * The Visual Viewport API reports the actual visible area of the viewport,
 * which shrinks when the keyboard appears. The shell height minus that is the
 * space the keyboard occupies.
 *
 * iOS also pans the page up by about the keyboard's height on focus. The caller
 * already lifts the input by the offset, so keeping the pan as well moves
 * everything twice: the input leaves the top of the screen and only blank
 * padding shows. While the keyboard is up the hook scrolls the page back to 0,
 * except when the focused field is in a dialog, which nothing else lifts.
 *
 * @returns Keyboard visibility state and offset.
 */
export function useKeyboardVisibility(): UseKeyboardVisibilityReturn {
	const [keyboardOffset, setKeyboardOffset] = useState(0);

	useEffect(() => {
		const viewport = window.visualViewport;
		if (!viewport) return;

		// Both events measure: iOS can report the final geometry on either one.
		const update = () => setKeyboardOffset(measureKeyboardOffset(viewport));

		viewport.addEventListener('resize', update);
		viewport.addEventListener('scroll', update);
		update();

		return () => {
			viewport.removeEventListener('resize', update);
			viewport.removeEventListener('scroll', update);
		};
	}, []);

	// Runs after the lifted layout is committed, so the input is already on
	// screen and the browser has no reason to pan again.
	useEffect(() => {
		const viewport = window.visualViewport;
		if (!viewport || keyboardOffset === 0) return;

		const undoPan = () => {
			if (isPinchZoomed(viewport) || isFocusInFixedLayer()) return;
			if (window.scrollY > 0 || viewport.offsetTop > 0) window.scrollTo(0, 0);
		};

		undoPan();
		viewport.addEventListener('scroll', undoPan);
		// Focus can go from a dialog back to the input with the keyboard still up.
		document.addEventListener('focusin', undoPan);
		return () => {
			viewport.removeEventListener('scroll', undoPan);
			document.removeEventListener('focusin', undoPan);
		};
	}, [keyboardOffset]);

	return {
		keyboardOffset,
		isKeyboardVisible: keyboardOffset > 0,
	};
}

export default useKeyboardVisibility;
