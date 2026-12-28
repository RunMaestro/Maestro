/**
 * useAutoRunAchievements - extracted from App.tsx
 *
 * Tracks elapsed time for active auto-runs and updates achievement stats:
 *   - 60-second interval progress tracker for active batch sessions
 *   - Badge unlock triggers standing ovation overlay
 *   - Peak usage stats tracker (max agents, concurrent queries, queue depth)
 *
 * Reads from: sessionStore (usagePeaksKey via sessions), settingsStore (autoRunStats, usageStats),
 *             batchStore (activeBatchSessionIds), modalStore (setStandingOvationData)
 *
 * PERF: Does not subscribe to full sessions[]. Peak-stats use a narrow count signature;
 * streaming log/token flushes must not wake App via this hook.
 */

import { useEffect, useRef } from 'react';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useModalStore } from '../../stores/modalStore';
import { isMirroredBatchRun } from '../../stores/batchStore';
import { CONDUCTOR_BADGES } from '../../constants/conductorBadges';
import type { AchievementTimeSource } from '../../types';
import { cueService } from '../../services/cue';
import { submitLeaderboardTimeDelta, noteAutoRunCreditAccrued } from '../../services/leaderboard';
import { beginSleepAwareSpan, sleepAwareElapsedMs } from '../../services/systemSleep';
import type { SleepAwareSpan } from '../../services/systemSleep';

// ============================================================================
// Dependencies interface
// ============================================================================

export interface UseAutoRunAchievementsDeps {
	/** IDs of sessions with active batch runs, including display-only mirrors */
	activeBatchSessionIds: string[];
	/**
	 * Whether this renderer owns app-wide side effects (`useIsLifecycleOwner`).
	 * Cue credit is broadcast to every window and every web-desktop client, so
	 * only the owner may credit it, or each one adds the same minutes and ships
	 * the same delta to the leaderboard. Defaults to true (single-window app).
	 */
	isLifecycleOwner?: boolean;
}

// ============================================================================
// Hook implementation
// ============================================================================

export function useAutoRunAchievements(deps: UseAutoRunAchievementsDeps): void {
	const { activeBatchSessionIds, isLifecycleOwner = true } = deps;
	// Mirrors belong to another renderer (web-desktop <-> desktop). Their owner
	// records achievement time; observing their progress must not credit it twice.
	const ownedBatchSessionCount = activeBatchSessionIds.filter(
		(sessionId) => !isMirroredBatchRun(sessionId)
	).length;

	// PERF: Peak-stats signature only - do not subscribe to full sessions[]. Streaming
	// log/token flushes must not wake App; re-run when agent/busy/queue counts shift.
	const usagePeaksKey = useSessionStore((s) => {
		let nonTerminal = 0;
		let busy = 0;
		let queueDepth = 0;
		for (const sess of s.sessions) {
			if (sess.toolType !== 'terminal') nonTerminal++;
			if (sess.state === 'busy') busy++;
			queueDepth += sess.executionQueue?.length || 0;
		}
		return `${nonTerminal}|${busy}|${queueDepth}`;
	});
	// The peak-usage effect below is a no-op until settings hydrate (the store
	// would otherwise max against zeroed defaults). Subscribing here re-runs it
	// on the render after hydration, so the sample taken during load is not lost.
	const settingsLoaded = useSettingsStore((s) => s.settingsLoaded);
	const maestroCueEnabled = useSettingsStore((s) => s.encoreFeatures?.maestroCue === true);
	const cueCreditListening = maestroCueEnabled || !settingsLoaded;

	// --- Store actions (stable via getState) ---
	const { updateAutoRunProgress, updateUsageStats } = useSettingsStore.getState();

	// --- Refs ---
	// `lastUpdateSpan` is sleep-aware: the interval below is frozen while the
	// machine sleeps but the wall clock is not, so a plain `Date.now()` delta
	// would credit an overnight sleep as Auto Run time on the first tick after
	// wake. `null` means no active run.
	const autoRunProgressRef = useRef<{ lastUpdateSpan: SleepAwareSpan | null }>({
		lastUpdateSpan: null,
	});
	// Cue credit that arrived before settings hydrated. The store still holds
	// the zeroed default then, so crediting would persist a few minutes as the
	// lifetime total, and the leaderboard submit would drop the delta for want
	// of a registration. Held here and applied once settings are loaded.
	const pendingCueCreditMsRef = useRef(0);

	// Credit a block of achievement time and raise the standing ovation if it
	// crosses a badge threshold. Shared by the Auto Run timer below and the Cue
	// credit subscription so both paths accrue through the identical
	// updateAutoRunProgress flow. The local badge and the leaderboard both read
	// cumulativeTimeMs, so there is a single source of truth and no drift.
	const creditAchievementTime = (deltaMs: number, source: AchievementTimeSource): void => {
		if (deltaMs <= 0) return;
		const autoRunStats = useSettingsStore.getState().autoRunStats;
		const { newBadgeLevel } = updateAutoRunProgress(deltaMs, source);
		if (newBadgeLevel !== null) {
			const badge = CONDUCTOR_BADGES.find((b) => b.level === newBadgeLevel);
			if (badge) {
				useModalStore.getState().openModal('standingOvation', {
					badge,
					isNewRecord: false, // Record is determined at completion
					recordTimeMs: autoRunStats.longestRunMs,
				});
			}
		}
	};

	// Track elapsed time for active auto-runs and update achievement stats every minute
	// This allows badges to be unlocked during an auto-run, not just when it completes
	useEffect(() => {
		// Only the renderer that owns a run may credit its achievement time.
		if (ownedBatchSessionCount === 0) {
			autoRunProgressRef.current.lastUpdateSpan = null;
			return;
		}

		// Initialize last update time on first active run
		if (autoRunProgressRef.current.lastUpdateSpan === null) {
			autoRunProgressRef.current.lastUpdateSpan = beginSleepAwareSpan();
		}

		// Set up interval to update progress every minute
		const intervalId = setInterval(() => {
			const span = autoRunProgressRef.current.lastUpdateSpan;
			if (!span) return;
			const elapsedMs = sleepAwareElapsedMs(span);
			autoRunProgressRef.current.lastUpdateSpan = beginSleepAwareSpan();

			// Multiply by number of concurrent sessions so each active Auto Run contributes its time
			// e.g., 2 sessions running for 1 minute = 2 minutes toward cumulative achievement time
			const deltaMs = elapsedMs * ownedBatchSessionCount;

			// Update achievement stats with the delta (raises ovation on badge unlock)
			creditAchievementTime(deltaMs, 'autoRun');

			// Record the same delta as locally-credited-but-unshipped. Auto Run
			// submits its whole elapsed time once at completion (useBatchHandlers),
			// which retires this counter - so whatever is left at the next launch
			// is time from a run that quit or crashed before it could submit.
			void noteAutoRunCreditAccrued(deltaMs);
		}, 60000); // Every 60 seconds

		return () => {
			clearInterval(intervalId);
		};
	}, [ownedBatchSessionCount]);

	// Credit autonomous Cue AI time toward the Conductor level. The main-process
	// Cue engine emits `conductorTimeCredit` once per naturally-completed agent
	// run, already gated (no command nodes) and floored to whole minutes, so the
	// renderer simply accrues it through the same path as Auto Run. Subscribed
	// whenever the Cue Encore Feature is on, regardless of whether any Auto Run
	// is active; with Cue off there is no engine to credit, so no listener.
	// Before settings hydrate the flag is not known yet, so the listener stays
	// up then and holds any credit until the load settles it.
	const creditCueTime = (creditMs: number): void => {
		if (!(creditMs > 0)) return;
		creditAchievementTime(creditMs, 'cue');
		// Ship the same delta to the leaderboard. The server accumulates from
		// deltaMs, so time credited only locally would drift below the server
		// total forever. deltaRuns is 0 because a Cue run is not an Auto Run and
		// must not inflate totalRuns.
		//
		// This lives here rather than in creditAchievementTime because the Auto
		// Run timer above shares that helper, and Auto Run already submits its
		// full elapsed time once on completion (useBatchHandlers) - submitting
		// per tick too would double-count.
		void submitLeaderboardTimeDelta({ deltaMs: creditMs, source: 'cue' });
	};

	useEffect(() => {
		if (!isLifecycleOwner || !cueCreditListening) return;
		const unsubscribe = cueService.onActivityUpdate((payload) => {
			if (payload?.type !== 'conductorTimeCredit') return;
			if (!useSettingsStore.getState().settingsLoaded) {
				pendingCueCreditMsRef.current += payload.creditMs > 0 ? payload.creditMs : 0;
				return;
			}
			creditCueTime(payload.creditMs);
		});
		return unsubscribe;
	}, [isLifecycleOwner, cueCreditListening]);

	useEffect(() => {
		if (!settingsLoaded || !isLifecycleOwner) return;
		const pending = pendingCueCreditMsRef.current;
		if (pending <= 0) return;
		pendingCueCreditMsRef.current = 0;
		creditCueTime(pending);
	}, [settingsLoaded, isLifecycleOwner]);

	// Track peak usage stats for achievements image
	useEffect(() => {
		// Nothing sampled before hydration is trustworthy as a peak, and the
		// store would be comparing it against zeros. Wait for the real baseline.
		if (!settingsLoaded) return;
		const sessions = useSessionStore.getState().sessions;

		// Count current active agents (non-terminal sessions)
		const activeAgents = sessions.filter((s) => s.toolType !== 'terminal').length;

		// Count busy sessions (currently processing)
		const busySessions = sessions.filter((s) => s.state === 'busy').length;

		// Count auto-run sessions (sessions with active batch runs)
		const autoRunSessions = activeBatchSessionIds.length;

		// Count total queue depth across all sessions
		const totalQueueDepth = sessions.reduce((sum, s) => sum + (s.executionQueue?.length || 0), 0);

		// Update usage stats (only updates if new values are higher)
		updateUsageStats({
			maxAgents: activeAgents,
			maxDefinedAgents: activeAgents, // Same as active agents for now
			maxSimultaneousAutoRuns: autoRunSessions,
			maxSimultaneousQueries: busySessions,
			maxQueueDepth: totalQueueDepth,
		});
		// usagePeaksKey encodes the same counts read above; include it so peaks
		// refresh when agent/busy/queue shift without a full sessions[] sub.
	}, [usagePeaksKey, activeBatchSessionIds, settingsLoaded]);
}
