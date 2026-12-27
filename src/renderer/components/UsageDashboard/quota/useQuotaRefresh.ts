/**
 * useQuotaRefresh
 *
 * Refresh state machine shared by the provider quota panels. Owns the manual
 * Refresh handler, its optional Cmd/Ctrl+R chord, the visual-busy dwell (so a
 * sub-100ms IPC round-trip still animates a full beat), and read/write of the
 * persisted per-provider auto-refresh interval. (Opening the dashboard samples
 * any provider with no usable snapshot via `useQuotaTabDiscovery`, so the panel
 * itself does not auto-sample.)
 *
 * The periodic background sampling is NOT driven here - it lives in the main
 * process (`usage-refresh-scheduler.ts`), which reads the same persisted
 * `usageRefreshIntervals` map and samples on cadence even when the dashboard is
 * closed. This hook only surfaces the dropdown's current value and persists the
 * user's choice; the main scheduler is the sole driver.
 *
 * Provider specifics live in `doRefresh`, which should be the provider
 * store's `sample()`: the store, not this hook, owns the in-flight sample so it
 * survives the panel unmounting. Pass the store's `sampling` flag in
 * `refreshing` so a remounted panel still reads as busy.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useUIStore } from '../../../stores/uiStore';
import { useCommandKeyShortcut } from '../../../hooks/keyboard/useCommandKeyShortcut';

/** Minimum spinner dwell so a fast IPC round-trip still animates a full beat. */
const MIN_VISIBLE_MS = 900;

export interface UseQuotaRefreshActionOptions {
	/** Whether the provider store reports an in-flight pull or sample. */
	refreshing: boolean;
	/** Provider refresh: trigger the main sampler, then re-pull the store. */
	doRefresh: () => Promise<void>;
	/**
	 * Claim Cmd/Ctrl+R for this Refresh while it is mounted.
	 *
	 * Off by default: only one mounted Refresh may answer the chord. The
	 * Provider Usage tab gives it to "Refresh all", or to the one group's own
	 * button when there is only one group.
	 */
	refreshHotkey?: boolean;
}

export interface UseQuotaRefreshActionResult {
	isBusy: boolean;
	handleRefresh: () => Promise<void>;
}

export interface UseQuotaRefreshOptions extends UseQuotaRefreshActionOptions {
	/**
	 * Provider id this panel refreshes (`claude-code`, `codex`, ...). Keys the
	 * persisted auto-refresh interval so each provider has its own cadence.
	 */
	providerId: string;
}

export interface UseQuotaRefreshResult extends UseQuotaRefreshActionResult {
	refreshIntervalMs: number;
	setRefreshIntervalMs: (ms: number) => void;
}

/** The manual Refresh alone: busy dwell, in-flight guard, and the optional chord. */
export function useQuotaRefreshAction(
	opts: UseQuotaRefreshActionOptions
): UseQuotaRefreshActionResult {
	const { refreshing, refreshHotkey = false } = opts;

	// Visual gate kept independent of `refreshing` so a fast sample still
	// animates the button for a full beat instead of flashing.
	const [visualBusy, setVisualBusy] = useState(false);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const doRefreshRef = useRef(opts.doRefresh);
	useEffect(() => {
		doRefreshRef.current = opts.doRefresh;
	});

	const handleRefresh = useCallback(async () => {
		if (refreshing || visualBusy) return;
		setVisualBusy(true);
		const start = Date.now();
		try {
			await doRefreshRef.current();
		} catch {
			// Provider logs carry the detail; keep the last good snapshot map
			// rather than blowing up the dashboard.
		}
		if (!mountedRef.current) return;
		const elapsed = Date.now() - start;
		if (elapsed < MIN_VISIBLE_MS) {
			await new Promise((r) => setTimeout(r, MIN_VISIBLE_MS - elapsed));
		}
		if (!mountedRef.current) return;
		setVisualBusy(false);
	}, [refreshing, visualBusy]);

	// Cmd/Ctrl+R re-samples, same path as the Refresh button - so the
	// busy guard inside handleRefresh covers a held-down key too. Nothing else
	// owns the chord while a true modal is up: the app-level handler blocks its
	// own Cmd+R (read-only toggle) behind `hasOpenModal()`.
	useCommandKeyShortcut('r', handleRefresh, refreshHotkey);

	return { isBusy: refreshing || visualBusy, handleRefresh };
}

export function useQuotaRefresh(opts: UseQuotaRefreshOptions): UseQuotaRefreshResult {
	const { providerId } = opts;
	const action = useQuotaRefreshAction(opts);

	// Interval is persisted per provider in uiStore (alongside the hidden-account
	// map) so the dropdown survives closing the dashboard / switching tabs. The
	// main-process scheduler reads the same persisted value and is the sole driver
	// of background sampling - this hook never arms its own timer.
	const refreshIntervalMs = useUIStore((s) => s.usageRefreshIntervals[providerId] ?? 0);
	const setRefreshIntervalMs = useCallback(
		(ms: number) => useUIStore.getState().setUsageRefreshInterval(providerId, ms),
		[providerId]
	);

	return { ...action, refreshIntervalMs, setRefreshIntervalMs };
}
