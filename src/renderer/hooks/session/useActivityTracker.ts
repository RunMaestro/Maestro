import { useEffect, useRef, useCallback } from 'react';
import { updateSessionWith } from '../../stores/sessionStore';
import { useEventListener } from '../utils/useEventListener';
import { subscribeToActivity } from '../../utils/activityBus';
import { isWebDesktop } from '../../utils/runtimeContext';

const ACTIVITY_TIMEOUT_MS = 60000; // 1 minute of inactivity = idle
const TICK_INTERVAL_MS = 1000; // Update every second
const BATCH_UPDATE_INTERVAL_MS = 30000; // Batch updates every 30 seconds to reduce re-renders

export interface UseActivityTrackerReturn {
	onActivity: () => void; // Call this when user activity is detected
}

/**
 * Hook to track user activity and update session's activeTimeMs.
 * When the user is active (touched keyboard/mouse in the last minute),
 * time is added to the active session.
 *
 * Note: To avoid causing re-renders every second (which can reset scroll positions
 * in virtualized lists), we accumulate time locally and only batch-update the
 * session state every 30 seconds.
 *
 * CPU optimization: The interval stops after 60s of inactivity and restarts
 * when user activity is detected. This means zero CPU usage when truly idle.
 */
export function useActivityTracker(activeSessionId: string | null): UseActivityTrackerReturn {
	const lastActivityRef = useRef<number>(Date.now());
	const isActiveRef = useRef<boolean>(false);
	const accumulatedTimeRef = useRef<number>(0);
	const lastBatchUpdateRef = useRef<number>(Date.now());
	const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
	const activeSessionIdRef = useRef(activeSessionId);

	activeSessionIdRef.current = activeSessionId;

	const flushAccumulatedTime = useCallback((sessionId: string) => {
		const accumulatedTime = accumulatedTimeRef.current;
		if (accumulatedTime <= 0) return;
		accumulatedTimeRef.current = 0;
		updateSessionWith(sessionId, (session) => ({
			...session,
			activeTimeMs: (session.activeTimeMs || 0) + accumulatedTime,
		}));
	}, []);

	const stopInterval = useCallback(() => {
		if (intervalRef.current) {
			clearInterval(intervalRef.current);
			intervalRef.current = null;
		}
	}, []);

	const startInterval = useCallback(() => {
		// Desktop owns activeTimeMs so read-only mobile/web browsing never dirties
		// sessions and fires spurious sessions:setMany writes on thread switch.
		if (isWebDesktop()) return;
		if (!intervalRef.current && !document.hidden) {
			intervalRef.current = setInterval(() => {
				const now = Date.now();
				const timeSinceLastActivity = now - lastActivityRef.current;

				// Check if still active (activity within the last minute)
				if (timeSinceLastActivity < ACTIVITY_TIMEOUT_MS && isActiveRef.current) {
					// Accumulate time locally instead of updating state every second
					accumulatedTimeRef.current += TICK_INTERVAL_MS;

					// Only batch-update state every 30 seconds to avoid causing re-renders
					const timeSinceLastBatchUpdate = now - lastBatchUpdateRef.current;
					if (timeSinceLastBatchUpdate >= BATCH_UPDATE_INTERVAL_MS && activeSessionIdRef.current) {
						lastBatchUpdateRef.current = now;
						flushAccumulatedTime(activeSessionIdRef.current);
					}
				} else {
					// Mark as inactive and stop the interval to save CPU
					isActiveRef.current = false;
					stopInterval();
				}
			}, TICK_INTERVAL_MS);
		}
	}, [flushAccumulatedTime, stopInterval]);

	// Handle visibility changes
	useEventListener(
		'visibilitychange',
		() => {
			if (document.hidden) {
				stopInterval();
			} else if (isActiveRef.current) {
				// Only restart if user was active
				startInterval();
			}
		},
		{ target: typeof document !== 'undefined' ? document : null }
	);

	// Cleanup on unmount or session change
	useEffect(() => {
		// Capture the current session ID for cleanup
		const sessionIdAtMount = activeSessionId;

		return () => {
			stopInterval();
			// Flush any accumulated time when effect cleans up (e.g., session change)
			if (!isWebDesktop() && sessionIdAtMount) {
				flushAccumulatedTime(sessionIdAtMount);
			}
		};
	}, [activeSessionId, flushAccumulatedTime, stopInterval]);

	// Mark activity occurred and restart interval if needed
	const onActivity = useCallback(() => {
		lastActivityRef.current = Date.now();
		const wasInactive = !isActiveRef.current;
		isActiveRef.current = true;

		// Restart interval if it was stopped due to inactivity
		if (wasInactive) {
			startInterval();
		}
	}, [startInterval]);

	// Listen to global activity events via shared activity bus
	// (Consolidates keydown/mousedown/wheel/touchstart into a single set of passive listeners
	// shared with useHandsOnTimeTracker and useGitStatusPolling)
	useEffect(() => subscribeToActivity(onActivity), [onActivity]);

	return { onActivity };
}
