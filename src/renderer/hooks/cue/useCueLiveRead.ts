/**
 * A read of the Cue engine that a visible view keeps fresh: fetched on mount,
 * re-fetched every 30 s while the window is visible, and at most every 5 s on
 * Cue activity (a busy install logs a heartbeat run every few seconds, so
 * refetching on every event would query the database continuously for no
 * visible change).
 *
 * `read` must have a stable identity, and must reject on failure: the message
 * is what the view shows.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { cueService } from '../../services/cue';
import { useThrottledCallback } from '../utils/useThrottle';

const POLL_INTERVAL_MS = 30_000;
const ACTIVITY_THROTTLE_MS = 5_000;

export interface CueLiveRead<T> {
	/** Null until the first answer lands. */
	data: T | null;
	error: string | null;
	refresh: () => Promise<void>;
}

export function useCueLiveRead<T>(
	read: () => Promise<T>,
	enabled: boolean,
	failureMessage: string
): CueLiveRead<T> {
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState<string | null>(null);
	const mountedRef = useRef(true);
	// Read by the throttled refresh: its trailing call can land after the view
	// was left, and must not query for a hidden one.
	const enabledRef = useRef(enabled);
	enabledRef.current = enabled;

	const refresh = useCallback(async () => {
		try {
			const next = await read();
			if (!mountedRef.current) return;
			setData(next);
			setError(null);
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err instanceof Error ? ipcErrorMessage(err, failureMessage) : failureMessage);
		}
	}, [read, failureMessage]);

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

	return { data, error, refresh };
}
