/**
 * QuickChatRoot - render entry for the Quick Chat window.
 *
 * The main process loads the main renderer bundle into a small frameless
 * window with `?quickChat`, and main.tsx mounts this instead of the full app.
 * The chat itself is QuickChatView; this gives it the window's chrome.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { QuickChatSnapshot } from '../../shared/quickChat';
import { FONT_SCALE_DEFAULT, FONT_SCALE_MAX, FONT_SCALE_MIN } from '../../shared/scaleRange';
import { useWindowSettingsSync } from '../hooks/settings/useWindowSettingsSync';
import type { UseFontScaleReturn } from '../hooks/ui/useFontScale';
import { ZOOM_VIEWER_ATTR, useZoomViewerStore } from '../components/ZoomViewer';
import { LayerStackProvider } from '../contexts/LayerStackContext';
import { openAgentFileInMainWindow } from '../services/openAgentFile';
import { QuickChatView } from './QuickChatView';
import type { QuickChatChrome } from './quickChatChrome';

/**
 * Follow a value the main process owns: read it once, then take every change
 * it announces. The read and the announcements are separate IPC messages with
 * no ordering between them, so a change announced while the read is in flight
 * wins: the read's answer may predate it.
 */
function followMainValue<T>(
	read: () => Promise<T>,
	subscribe: (callback: (value: T) => void) => () => void,
	apply: (value: T) => void
): () => void {
	let announced = false;
	const off = subscribe((value) => {
		announced = true;
		apply(value);
	});
	void read().then((value) => {
		if (!announced) apply(value);
	});
	return off;
}

function followSnapshot(apply: (snapshot: QuickChatSnapshot) => void): () => void {
	const off = window.maestro.quickChat.onSnapshot(apply);
	void window.maestro.quickChat.getSnapshot().then(apply);
	return off;
}

const onSummoned = (callback: () => void) => window.maestro.quickChat.onFocusInput(callback);
const hide = () => void window.maestro.quickChat.window('hide');

/** The pin and the text zoom, which the main process owns (so `maestro-cli quick-chat` reaches them). */
function useWindowChrome(onError: (message: string | null) => void): QuickChatChrome {
	const [pinned, setPinned] = useState(true);
	const [fontScaleValue, setFontScaleValue] = useState(FONT_SCALE_DEFAULT);

	useEffect(() => {
		const offPinned = followMainValue(
			window.maestro.quickChat.getPinned,
			window.maestro.quickChat.onPinned,
			setPinned
		);
		const offFontScale = followMainValue(
			window.maestro.quickChat.getFontScale,
			window.maestro.quickChat.onFontScale,
			setFontScaleValue
		);
		return () => {
			offPinned();
			offFontScale();
		};
	}, []);

	const togglePinned = useCallback(() => {
		window.maestro.quickChat
			.setPinned(!pinned)
			.then((next) => {
				setPinned(next);
				onError(null);
			})
			.catch((err: unknown) =>
				onError(`Could not change the pin: ${err instanceof Error ? err.message : String(err)}`)
			);
	}, [pinned, onError]);

	// The zoom is owned by the main process (so `maestro-cli quick-chat font`
	// reaches it, and it is saved with the window's other per-device state);
	// this is the control the shared FontScaleControl draws.
	const fontScale = useMemo<UseFontScaleReturn>(() => {
		const change = (request: Parameters<typeof window.maestro.quickChat.setFontScale>[0]) =>
			void window.maestro.quickChat
				.setFontScale(request)
				.then(setFontScaleValue)
				.catch((err: unknown) =>
					onError(
						`Could not change the text size: ${err instanceof Error ? err.message : String(err)}`
					)
				);
		return {
			fontScale: fontScaleValue,
			adjustFontScale: (direction) => change({ step: direction }),
			resetFontScale: () => change({ reset: true }),
			canDecrease: fontScaleValue > FONT_SCALE_MIN,
			canIncrease: fontScaleValue < FONT_SCALE_MAX,
		};
	}, [fontScaleValue, onError]);

	return useMemo(
		() => ({
			embedded: false,
			followSnapshot,
			onSummoned,
			close: hide,
			openFile: openAgentFileInMainWindow,
			fontScale,
			pin: { pinned, toggle: togglePinned },
		}),
		[fontScale, pinned, togglePinned]
	);
}

/**
 * The window's root. It boots its own renderer, so it brings the layer stack
 * the full-screen diagram viewer registers with (Escape closes the viewer first).
 */
export function QuickChatRoot() {
	return (
		<LayerStackProvider>
			<QuickChatWindow />
		</LayerStackProvider>
	);
}

function QuickChatWindow() {
	// This window boots its own renderer and never runs useSettings: load the
	// settings, follow changes made in the main window, and apply the typography.
	useWindowSettingsSync();
	const [error, setError] = useState<string | null>(null);
	const chrome = useWindowChrome(setError);
	const textareaRef = useRef<HTMLTextAreaElement>(null);

	useEffect(
		() =>
			window.maestro.quickChat.onFocusInput(() => {
				// Summoned with a diagram still open: the keyboard goes back to the
				// viewer, or arrows and Enter would land in the draft hidden behind it.
				if (useZoomViewerStore.getState().request) {
					document.querySelector<HTMLElement>(`[${ZOOM_VIEWER_ATTR}]`)?.focus();
					return;
				}
				textareaRef.current?.focus();
			}),
		[]
	);

	return (
		<QuickChatView chrome={chrome} error={error} onError={setError} textareaRef={textareaRef} />
	);
}
