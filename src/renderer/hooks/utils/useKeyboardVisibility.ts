/**
 * useKeyboardVisibility - virtual-keyboard visibility detection
 *
 * Detects when the on-screen keyboard appears/disappears on phones and tablets
 * using the Visual Viewport API, and reports the pixel offset the keyboard eats
 * from the bottom of the layout viewport. Callers use that offset to lift fixed
 * bottom controls (the AI input + send buttons) above the keyboard.
 *
 * Ported verbatim (behavior-preserving) from the legacy mobile app at
 * `src/web/hooks/useKeyboardVisibility.ts`. It is pure Visual Viewport API with
 * zero app coupling, so it is a no-op on the Electron desktop app and anywhere
 * the Visual Viewport API is unavailable (both return `{ keyboardOffset: 0,
 * isKeyboardVisible: false }`).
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

import { useState, useEffect, useCallback } from 'react';
import { useEventListener } from './useEventListener';

/** Minimum offset (in pixels) to consider the keyboard visible. */
const KEYBOARD_VISIBILITY_THRESHOLD = 50;

/** Return value from useKeyboardVisibility. */
export interface UseKeyboardVisibilityReturn {
	/** Current keyboard offset in pixels (0 when the keyboard is hidden). */
	keyboardOffset: number;
	/** Whether the virtual keyboard is currently visible. */
	isKeyboardVisible: boolean;
}

/**
 * Hook for detecting virtual-keyboard visibility.
 *
 * The Visual Viewport API reports the actual visible area of the viewport,
 * which shrinks when the keyboard appears. Comparing the visual viewport height
 * to `window.innerHeight` (and subtracting the viewport's `offsetTop`) yields
 * the space the keyboard occupies.
 *
 * @returns Keyboard visibility state and offset.
 */
export function useKeyboardVisibility(): UseKeyboardVisibilityReturn {
	const [keyboardOffset, setKeyboardOffset] = useState(0);
	const [isKeyboardVisible, setIsKeyboardVisible] = useState(false);

	const viewport = typeof window !== 'undefined' ? (window.visualViewport ?? null) : null;

	const calculateOffset = useCallback(() => {
		if (typeof window === 'undefined') return;
		const currentViewport = window.visualViewport;
		if (!currentViewport) return;

		// Measure height consumed by the on-screen keyboard directly from
		// innerHeight - visualViewport.height (without subtracting offsetTop,
		// because iOS pans visualViewport.offsetTop on input focus while the
		// keyboard is still open, which otherwise drops offset below threshold).
		const offset = Math.max(0, window.innerHeight - currentViewport.height);

		if (offset > KEYBOARD_VISIBILITY_THRESHOLD) {
			setKeyboardOffset(offset);
			setIsKeyboardVisible(true);
		} else {
			setKeyboardOffset(0);
			setIsKeyboardVisible(false);
		}
	}, []);

	useEffect(() => {
		calculateOffset();
	}, [calculateOffset]);

	useEventListener('resize', calculateOffset, { target: viewport });
	useEventListener(
		'scroll',
		() => {
			if (isKeyboardVisible) calculateOffset();
		},
		{ target: viewport }
	);

	return {
		keyboardOffset,
		isKeyboardVisible,
	};
}

export default useKeyboardVisibility;
