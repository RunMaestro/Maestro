import { useState, useEffect, useCallback, useRef } from 'react';
import type { CueRunResult, CueSessionStatus } from '../../shared/cue';
export type { CueRunResult, CueSessionStatus } from '../../shared/cue';
import { cueService } from '../services/cue';
import { notifyToast } from '../stores/notificationStore';

export interface UseCueReturn {
	sessions: CueSessionStatus[];
	activeRuns: CueRunResult[];
	activityLog: CueRunResult[];
	queueStatus: Record<string, number>;
	/** Lifetime count of Cue events from the on-disk journal. */
	eventCount: number;
	loading: boolean;
	error: string | null;
	/**
	 * Why the engine is idle although Cue is switched on, normally another
	 * Maestro process holding the engine lease. `null` while it is running.
	 */
	leaseBlockedReason: string | null;
	enable: () => Promise<void>;
	disable: () => Promise<void>;
	stopRun: (runId: string) => Promise<void>;
	stopAll: () => Promise<void>;
	triggerSubscription: (
		subscriptionName: string,
		prompt?: string,
		sourceAgentId?: string
	) => Promise<void>;
	refresh: () => Promise<void>;
}

const POLL_INTERVAL_MS = 10_000;

export interface UseCueOptions {
	/** Override the default 10s polling interval (e.g. 30s on the pipeline tab). */
	pollIntervalMs?: number;
}

/**
 * Hook that manages Cue state for the renderer.
 * Fetches status, active runs, and activity log from the Cue IPC API.
 * Auto-refreshes on mount, listens for activity updates, and polls periodically.
 *
 * Polling is gated on `document.visibilityState === 'visible'` - hidden tabs
 * skip their polls so a minimized app (or a tab behind another window) doesn't
 * burn IPC/DB cycles on state nobody is watching. The activity-update listener
 * stays active regardless, because it only fires when runs actually change.
 */
export function useCue(options?: UseCueOptions): UseCueReturn {
	const pollIntervalMs = options?.pollIntervalMs ?? POLL_INTERVAL_MS;
	const [sessions, setSessions] = useState<CueSessionStatus[]>([]);
	const [activeRuns, setActiveRuns] = useState<CueRunResult[]>([]);
	const [activityLog, setActivityLog] = useState<CueRunResult[]>([]);
	const [queueStatus, setQueueStatus] = useState<Record<string, number>>({});
	const [eventCount, setEventCount] = useState(0);
	const [leaseBlockedReason, setLeaseBlockedReason] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const mountedRef = useRef(true);
	// Monotonic token bumped on disable() so an older in-flight refresh()
	// cannot restore a stale leaseBlockedReason after Cue was switched off.
	const leaseEpochRef = useRef(0);

	const refresh = useCallback(async () => {
		const epoch = leaseEpochRef.current;
		try {
			setError(null);
			// NOTE: these reads bypass the cueService wrapper deliberately.
			// cueService.* read methods swallow IPC failures and return safe
			// defaults so the rest of the UI degrades silently - but useCue
			// powers the Cue dashboard, where an IPC failure must surface as
			// a user-visible error banner. Going direct preserves the catch
			// path below; the wrapper would make `err` unreachable here.
			// The lease reason is settled on its own: a failure there must not
			// discard the status data, which would leave the dashboard stale.
			const [core, blocked] = await Promise.allSettled([
				Promise.all([
					window.maestro.cue.getStatus(),
					window.maestro.cue.getActiveRuns(),
					window.maestro.cue.getActivityLog(1000),
					window.maestro.cue.getQueueStatus(),
					window.maestro.cue.getEventCount(),
				]),
				window.maestro.cue.getLeaseBlockedReason(),
			]);
			if (!mountedRef.current) return;
			if (epoch === leaseEpochRef.current) {
				if (blocked.status === 'fulfilled') {
					setLeaseBlockedReason(blocked.value);
				} else {
					setLeaseBlockedReason(null);
				}
			}
			if (core.status === 'rejected') throw core.reason;
			const [statusData, runsData, logData, queueData, eventCountData] = core.value;
			setSessions(statusData);
			setActiveRuns(runsData);
			setActivityLog(logData);
			setQueueStatus(queueData);
			setEventCount(eventCountData);
			if (blocked.status === 'rejected') {
				const reason = blocked.reason;
				setError(reason instanceof Error ? reason.message : 'Failed to fetch Cue lease status');
			}
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err instanceof Error ? err.message : 'Failed to fetch Cue status');
		} finally {
			if (mountedRef.current) {
				setLoading(false);
			}
		}
	}, []);

	const enable = useCallback(async () => {
		await cueService.enable();
		await refresh();
	}, [refresh]);

	const disable = useCallback(async () => {
		await cueService.disable();
		leaseEpochRef.current += 1;
		if (mountedRef.current) {
			setLeaseBlockedReason(null);
		}
		await refresh();
	}, [refresh]);

	const stopRun = useCallback(
		async (runId: string) => {
			await cueService.stopRun(runId);
			await refresh();
		},
		[refresh]
	);

	const stopAll = useCallback(async () => {
		await cueService.stopAll();
		await refresh();
	}, [refresh]);

	const triggerSubscription = useCallback(
		async (subscriptionName: string, prompt?: string, sourceAgentId?: string) => {
			// Engine returns false when the subscription wasn't found OR every
			// dispatch was skipped (e.g. empty prompts on every fan-out target).
			// Surface both as a toast so the user isn't left wondering why the
			// manual trigger button did nothing.
			const dispatched = await cueService.triggerSubscription(
				subscriptionName,
				prompt,
				sourceAgentId
			);
			if (!dispatched) {
				notifyToast({
					type: 'warning',
					title: `"${subscriptionName}" didn't run`,
					message:
						'No dispatch fired. Check that each agent on this trigger has a prompt configured.',
				});
			} else {
				notifyToast({
					type: 'success',
					title: `"${subscriptionName}" triggered`,
					message: 'Manual run dispatched - watch the pipeline for activity.',
				});
			}
			await refresh();
		},
		[refresh]
	);

	// Initial fetch + event subscription + polling
	useEffect(() => {
		mountedRef.current = true;
		refresh();

		// Subscribe to real-time activity updates. The payload is a typed
		// CueLogPayload discriminated union - narrow via `payload.type` to
		// surface user-facing events (queueOverflow, …) as toasts.
		const unsubscribe = cueService.onActivityUpdate((payload) => {
			if (payload?.type === 'queueOverflow') {
				// Append the queuedAt timestamp suffix so back-to-back drops
				// produce distinct toast titles rather than collapsing into
				// one - the user needs to see every drop.
				// A burst arrives as its first drop plus one summary per window
				// with `droppedCount` (the main process coalesces them).
				const queuedDate = new Date(payload.queuedAt);
				const stamp = `${queuedDate.toLocaleTimeString()}.${queuedDate.getMilliseconds()}ms`;
				const count = payload.droppedCount ?? 1;
				notifyToast({
					type: 'warning',
					title: `Cue queue overflow: ${payload.sessionName} (${stamp})`,
					message:
						count > 1
							? `${count} more "${payload.subscriptionName}" events were dropped or not admitted in the last few seconds - raise queue_size or max_concurrent, or narrow the trigger.`
							: payload.outcome === 'incoming-rejected'
								? `Incoming "${payload.subscriptionName}" event was not admitted - existing queued events were kept. Increase queue_size or max_concurrent to allow more work.`
								: `Oldest queued "${payload.subscriptionName}" event was dropped - raise queue_size or max_concurrent to avoid loss.`,
				});
			}
			refresh();
		});

		// Periodic polling for status updates (timer counts, next trigger estimates).
		// Skip the tick entirely if the window/tab is hidden - minimized or
		// background renderers produce no user-visible benefit from the poll
		// and running it just generates churn on the main-process IPC handlers.
		const intervalId = setInterval(() => {
			if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
			refresh();
		}, pollIntervalMs);

		return () => {
			mountedRef.current = false;
			unsubscribe();
			clearInterval(intervalId);
		};
	}, [refresh, pollIntervalMs]);

	return {
		sessions,
		activeRuns,
		activityLog,
		queueStatus,
		eventCount,
		loading,
		error,
		leaseBlockedReason,
		enable,
		disable,
		stopRun,
		stopAll,
		triggerSubscription,
		refresh,
	};
}
