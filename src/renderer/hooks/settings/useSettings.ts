/**
 * useSettings - Thin adapter over settingsStore
 *
 * Delegates all state and actions to the Zustand settingsStore.
 * Keeps DOM/lifecycle side effects that require React hooks:
 * 1. Load settings on mount
 * 2. Reload settings on system resume from sleep
 * 3. External change reload and typography CSS variable sync
 * 4. Global hotkey registration failure toasts
 */

import { useEffect } from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import { shallow } from 'zustand/shallow';
import {
	useSettingsStore,
	loadAllSettings,
	selectIsLeaderboardRegistered,
	type SettingsStore,
} from '../../stores/settingsStore';
import { notifyToast } from '../../stores/notificationStore';
import { describeGlobalHotkeyStatus, globalHotkeyLabel } from '../../../shared/global-hotkeys';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { logger } from '../../utils/logger';
import {
	usePublishTypographyVars,
	useReloadSettingsOnExternalChange,
} from './useWindowSettingsSync';

export type UseSettingsReturn = SettingsStore & {
	isLeaderboardRegistered: boolean;
};

// PERF: Identity selector reused across renders so the hook doesn't allocate a new
// selector function each call (Zustand's useStoreWithEqualityFn would otherwise see
// a fresh selector and recompute every render).
const selectAllSettings = (s: SettingsStore): SettingsStore => s;

/**
 * Every setting and setter, with NONE of useSettings' lifecycle effects (load on
 * mount, reload on resume or external change, typography vars, hotkey toasts).
 *
 * Use this from a component that may mount many times at once - each Settings
 * section is its own component so the tab and the search results can both
 * render it, and calling useSettings there would re-read the settings file once
 * per section on every mount.
 */
export function useSettingsValues(): SettingsStore {
	// PERF: Subscribe with shallow equality on the top-level state so a `set()` call that
	// only flips one field doesn't re-render every consumer of useSettings.
	return useStoreWithEqualityFn(useSettingsStore, selectAllSettings, shallow);
}

/**
 * Mounts the main window's settings lifecycle side effects WITHOUT subscribing
 * the caller to the full settingsStore:
 * 1. Load settings on mount
 * 2. Reload settings on system resume from sleep
 * 3. External change reload and typography CSS variable sync
 * 4. Global hotkey registration failure toasts
 *
 * Pair this with granular `useSettingsStore(...)` selectors (or `useStoreWithEqualityFn`
 * with `shallow`) in root components like `App.tsx` so high-frequency mutations
 * (`totalActiveTimeMs` ticks, shortcut mastery updates, panel/modal resizes, etc.)
 * never re-render the console root.
 */
export function useSettingsLifecycle(): void {
	// Load settings on mount
	useEffect(() => {
		window.__updateSplash?.(45, 'Reading the score...');
		loadAllSettings();
	}, []);

	// Reload settings when system resumes from sleep/suspend
	useEffect(() => {
		if (!window.maestro?.app?.onSystemResume) {
			return;
		}
		const cleanup = window.maestro.app.onSystemResume(() => {
			logger.info('[Settings] System resumed from sleep, reloading settings');
			loadAllSettings();
		});
		return cleanup;
	}, []);

	// Shared with every secondary window (see useWindowSettingsSync).
	useReloadSettingsOnExternalChange();
	usePublishTypographyVars();

	// Surface global-hotkey registration failures (e.g. combo already owned by
	// another app). Mounted here so the toast fires even when Settings is closed.
	useEffect(() => {
		if (!window.maestro?.app?.onGlobalHotkeyRegistrationFailed) return;
		const cleanup = window.maestro.app.onGlobalHotkeyRegistrationFailed((status) => {
			const combo = status.keys.length > 0 ? formatShortcutKeys(status.keys) : '(none)';
			logger.warn(`[Settings] Global hotkey '${status.id}' registration failed: ${combo}`);
			notifyToast({
				color: 'orange',
				title: `Global hotkey unavailable: ${globalHotkeyLabel(status.id)}`,
				message: describeGlobalHotkeyStatus(status, combo),
				dismissible: true,
			});
		});
		return cleanup;
	}, []);
}

export function useSettings(): UseSettingsReturn {
	const store = useSettingsValues();
	const isLeaderboardRegistered = useSettingsStore(selectIsLeaderboardRegistered);

	useSettingsLifecycle();

	return {
		...store,
		isLeaderboardRegistered,
	};
}
