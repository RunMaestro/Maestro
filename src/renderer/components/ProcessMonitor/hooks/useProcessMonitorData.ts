import { useCallback, useEffect, useRef, useState } from 'react';
import { logger } from '../../../utils/logger';
import { captureException } from '../../../utils/sentry';
import type { ActiveProcess } from '../types';

const POLL_INTERVAL_MS = 2000;

export interface UseProcessMonitorDataResult {
	activeProcesses: ActiveProcess[];
	/** When `activeProcesses` was read. Uptimes count to here, so they hold still on pause. */
	sampledAt: number;
	isLoading: boolean;
	isPaused: boolean;
	togglePaused: () => void;
	/** Read the list now, past the main process's short cache. Works while paused. */
	refresh: () => Promise<void>;
}

// Owns the active-process polling lifecycle.
// - Fetches on mount, then every POLL_INTERVAL_MS while the document is visible.
// - Stops while document.hidden; fetches once and resumes when it is visible again.
// - Stops while the user has it paused, which outranks visibility. Resuming fetches at once.
// - The pause is not remembered: a monitor always opens live.
export function useProcessMonitorData(): UseProcessMonitorDataResult {
	const [snapshot, setSnapshot] = useState<{ processes: ActiveProcess[]; sampledAt: number }>(
		() => ({ processes: [], sampledAt: Date.now() })
	);
	const [isLoading, setIsLoading] = useState(true);
	const [isPaused, setIsPaused] = useState(false);
	// Read when a poll lands, which can be after the pause that should stop it.
	const isPausedRef = useRef(false);
	const hasLoadedRef = useRef(false);

	const fetchActiveProcesses = useCallback(async (isRequested = false) => {
		try {
			const processes = await window.maestro.process.getActiveProcesses({
				includeUsage: true,
				...(isRequested ? { bypassCache: true } : {}),
			});
			// A poll already on its way must not move the rows the user just froze. The first
			// read still lands, or a quick pause would leave the list loading forever.
			if (isPausedRef.current && hasLoadedRef.current && !isRequested) return;
			hasLoadedRef.current = true;
			setSnapshot({ processes, sampledAt: Date.now() });
		} catch (error) {
			logger.error('Failed to fetch active processes:', undefined, error);
			captureException(error);
		} finally {
			setIsLoading(false);
		}
	}, []);

	const refresh = useCallback(() => fetchActiveProcesses(true), [fetchActiveProcesses]);

	const togglePaused = useCallback(() => {
		isPausedRef.current = !isPausedRef.current;
		setIsPaused(isPausedRef.current);
	}, []);

	useEffect(() => {
		if (isPaused) return;

		let interval: ReturnType<typeof setInterval> | null = null;
		const startPolling = () => {
			interval ??= setInterval(() => void fetchActiveProcesses(), POLL_INTERVAL_MS);
		};
		const stopPolling = () => {
			if (interval) clearInterval(interval);
			interval = null;
		};
		const handleVisibilityChange = () => {
			if (document.hidden) {
				stopPolling();
			} else {
				// Catch up immediately, then resume the interval.
				void fetchActiveProcesses();
				startPolling();
			}
		};

		void fetchActiveProcesses();
		if (!document.hidden) startPolling();
		document.addEventListener('visibilitychange', handleVisibilityChange);

		return () => {
			stopPolling();
			document.removeEventListener('visibilitychange', handleVisibilityChange);
		};
	}, [fetchActiveProcesses, isPaused]);

	return {
		activeProcesses: snapshot.processes,
		sampledAt: snapshot.sampledAt,
		isLoading,
		isPaused,
		togglePaused,
		refresh,
	};
}
