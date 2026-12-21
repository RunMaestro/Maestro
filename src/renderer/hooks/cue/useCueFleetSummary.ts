/**
 * The Cue fleet summary behind the Dashboard tab: fetched on mount, re-fetched
 * every 30 s while the window is visible, and at most every 5 s on Cue activity
 * (a busy install logs a heartbeat run every few seconds, so refetching on
 * every event would query the database continuously for no visible change).
 *
 * Reads `window.maestro.cue` directly rather than through `cueService`, which
 * swallows failures: the Dashboard shows a fetch error in its error banner.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CueFleetSummary } from '../../../shared/cue/fleet-summary';
import { cueService } from '../../services/cue';
import { useThrottledCallback } from '../utils/useThrottle';

const POLL_INTERVAL_MS = 30_000;
const ACTIVITY_THROTTLE_MS = 5_000;

export interface UseCueFleetSummaryReturn {
	summary: CueFleetSummary | null;
	error: string | null;
	refresh: () => Promise<void>;
}

export function useCueFleetSummary(enabled: boolean = true): UseCueFleetSummaryReturn {
	const [summary, setSummary] = useState<CueFleetSummary | null>(null);
	const [error, setError] = useState<string | null>(null);
	const mountedRef = useRef(true);
	// Read by the throttled refresh: its trailing call can land after the
	// Dashboard tab was left, and must not query for a hidden view.
	const enabledRef = useRef(enabled);
	enabledRef.current = enabled;

	const refresh = useCallback(async () => {
		try {
			const next = await window.maestro.cue.getFleetSummary();
			if (!mountedRef.current) return;
			setSummary(next);
			setError(null);
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err instanceof Error ? err.message : 'Failed to load the Cue fleet summary');
		}
	}, []);

	const throttledRefresh = useThrottledCallback(() => {
		if (enabledRef.current) void refresh();
	}, ACTIVITY_THROTTLE_MS);

	useEffect(() => {
		mountedRef.current = true;
		if (!enabled) return;
		void refresh();
		const unsubscribe = cueService.onActivityUpdate(() => throttledRefresh());
		const intervalId = setInterval(() => {
			if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
			void refresh();
		}, POLL_INTERVAL_MS);
		return () => {
			mountedRef.current = false;
			unsubscribe();
			clearInterval(intervalId);
		};
	}, [enabled, refresh, throttledRefresh]);

	return { summary, error, refresh };
}
