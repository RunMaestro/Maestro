import { useState, useEffect, useCallback } from 'react';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useEventListener } from '../utils/useEventListener';

/**
 * Detects if the device is a mobile phone (not tablet/iPad) in landscape orientation.
 * Used to provide a focused reading view that hides all UI except message history.
 *
 * Detection criteria:
 * - Screen height <= 500px (typical phone in landscape, excludes tablets)
 * - The DEVICE is in landscape (see isDeviceLandscape)
 * - Touch device (has touch capability)
 */
/**
 * Orientation of the device, not of the viewport.
 *
 * Firefox for Android shrinks the LAYOUT viewport when the soft keyboard opens
 * (Chrome 108+ and iOS Safari shrink only the visual viewport), so a portrait
 * phone with the keyboard up reports `innerWidth > innerHeight`. Read as
 * landscape, that hid the composer the moment it was tapped: the textarea
 * unmounted, the keyboard closed, the viewport grew back, and the tap appeared
 * to do nothing. `screen.orientation` does not move with the keyboard. Where it
 * is missing (older iOS, jsdom) the viewport comparison stands, and iOS never
 * resizes the layout viewport for its keyboard.
 */
function isDeviceLandscape(): boolean {
	const type = window.screen?.orientation?.type;
	if (type) return type.startsWith('landscape');
	return window.innerWidth > window.innerHeight;
}

export function useMobileLandscape(): boolean {
	const studio = useSettingsStore(selectStudioEnabled);
	const [isMobileLandscape, setIsMobileLandscape] = useState(false);

	const checkMobileLandscape = useCallback(() => {
		const isTouchDevice = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
		setIsMobileLandscape(isTouchDevice && isDeviceLandscape() && window.innerHeight <= 500);
	}, []);

	useEffect(() => {
		if (studio) {
			// Studio keeps a compact collapsible composer pill and overlay drawers,
			// so hiding all chrome in phone landscape would strand users in a dead end.
			setIsMobileLandscape(false);
			return;
		}
		checkMobileLandscape();
	}, [studio, checkMobileLandscape]);

	const screenOrientation =
		typeof window !== 'undefined' ? (window.screen?.orientation ?? null) : null;
	const hasOrientationEvents =
		screenOrientation !== null && typeof screenOrientation.addEventListener === 'function';
	useEventListener('resize', checkMobileLandscape, { enabled: !studio });
	useEventListener('orientationchange', checkMobileLandscape, { enabled: !studio });
	useEventListener('change', checkMobileLandscape, {
		target: hasOrientationEvents ? screenOrientation : null,
		enabled: !studio,
	});

	return studio ? false : isMobileLandscape;
}
