/**
 * Cue Recovery Service - owns engine bootstrap and sleep/wake recovery.
 *
 * Wraps three previously-scattered concerns into one place:
 * 1. Database init + event prune at engine start
 * 2. Sleep gap detection (heartbeat-based)
 * 3. Missed-event reconciliation after wake
 *
 * Database lifecycle (init / shutdown) used to live inline in `engine.start()`
 * and `engine.stop()`. Sleep detection lived inside `cue-heartbeat.ts`. Splitting
 * them out lets the engine become a thin façade that just calls
 * `recoveryService.init()` / `detectSleepAndReconcile()` / `shutdown()`.
 */

import type { MainLogLevel } from '../../shared/logger-types';
import {
	DEFAULT_CUE_HISTORY_RETENTION_MS,
	resolveCueHistoryRetentionMs,
} from '../../shared/cue/retention';
import {
	closeCueDb,
	failOrphanedRunningEvents,
	getLastHeartbeat,
	initCueDb,
	pruneCueEvents,
	quarantineCorruptCueDb,
} from './cue-db';
import { isSqliteCorruptionError } from '../../shared/sqliteErrors';
import {
	formatCueStartFailureReason,
	isCueDbFromNewerBuildError,
} from '../../shared/cue/lease-reason';
import {
	reconcileMissedTimeEvents,
	type ReconcileConfig,
	type ReconcileSessionInfo,
} from './cue-reconciler';
import { captureException } from '../utils/sentry';
import type { CueConfig, CueEvent, CueSubscription } from './cue-types';
import type { ResolveCueRunAttribution } from './stats/cue-run-attribution';

/** Sleep gap threshold for triggering reconciliation. Same as the old heartbeat module. */
export const SLEEP_THRESHOLD_MS = 120_000; // 2 minutes
/**
 * Fallback prune window: Cue events older than this are pruned at engine start
 * when the user's `cueHistoryRetentionDays` setting is missing or unusable.
 *
 * Aliases {@link DEFAULT_CUE_HISTORY_RETENTION_MS} so the fallback and the
 * setting's own default are the same number. They used to differ (this was a
 * hardcoded 7 days), which would have had the engine delete a week of rows the
 * Activity Log promised to keep for two.
 */
export const EVENT_PRUNE_AGE_MS = DEFAULT_CUE_HISTORY_RETENTION_MS;

/** Stamped on a run whose engine died before the run finished. */
export const ORPHANED_RUN_MESSAGE =
	'The Cue engine exited before this run finished (crash, forced kill, or power loss). Its outcome was not recorded.';

export type CueRecoveryInitResult = { ok: true } | { ok: false; error: Error };

export interface CueRecoveryServiceDeps {
	onLog: (level: MainLogLevel, message: string, data?: unknown) => void;
	/** Snapshot of current sessions, used by the reconciler to fire missed events. */
	getSessions: () => Map<
		string,
		{ config: CueConfig; sessionName: string; ownershipWarning?: string }
	>;
	/** Dispatch a missed event back through the engine's normal execution path. */
	onDispatch: (sessionId: string, sub: CueSubscription, event: CueEvent) => void;
	/**
	 * The trigger sources' record of their own runs (the session registry), so
	 * a catch-up and the trigger's own timer never both run one missed window.
	 * See `ReconcileConfig.firedRecord`.
	 */
	firedRecord?: ReconcileConfig['firedRecord'];
	/**
	 * The user's `cueHistoryRetentionDays` setting, read fresh on every `init()`
	 * so a change takes effect at the next engine start without an app restart.
	 *
	 * Returns `unknown` on purpose: the settings store's declared type describes
	 * what the app writes, not what is on disk, and this value can also arrive
	 * from a hand-edited JSON file or the CLI. `resolveCueHistoryRetentionMs()`
	 * does the clamping. Omit the dep (tests, older call sites) to prune with
	 * {@link EVENT_PRUNE_AGE_MS}.
	 */
	getCueHistoryRetentionDays?: () => unknown;
	/**
	 * Finds the tokens and provider of runs the prune is about to delete, so
	 * the daily statistics keep them. Omit (tests) to keep counts and run time
	 * only.
	 */
	resolveRunAttribution?: ResolveCueRunAttribution;
}

export interface CueRecoveryService {
	/**
	 * Initialize the Cue database and prune old events. Returns `{ ok: true }`
	 * on success, `{ ok: false, error }` on failure (engine should not start).
	 * Failures are also reported to Sentry.
	 */
	init(): CueRecoveryInitResult;
	/**
	 * Detect a sleep gap since the last recorded heartbeat and dispatch
	 * catch-up events for missed time.heartbeat subscriptions. Safe to call
	 * even if the heartbeat row is empty (returns silently).
	 */
	detectSleepAndReconcile(options?: { atEngineStart?: boolean }): void;
	/** Close the Cue database. Non-fatal if already closed. */
	shutdown(): void;
}

export function createCueRecoveryService(deps: CueRecoveryServiceDeps): CueRecoveryService {
	function openCueDb(): void {
		initCueDb((level, msg) => deps.onLog(level as MainLogLevel, msg));
		// Throws here when the file is damaged; the rollup itself finishes in the
		// background, after the orphan sweep below has settled every row it reads.
		const pruning = pruneCueEvents(
			resolveCueHistoryRetentionMs(deps.getCueHistoryRetentionDays?.()),
			{ orphanedMessage: ORPHANED_RUN_MESSAGE, resolveAttribution: deps.resolveRunAttribution }
		);
		void Promise.resolve(pruning).catch(reportPruneFailure);
		const orphaned = failOrphanedRunningEvents(ORPHANED_RUN_MESSAGE);
		if (orphaned > 0) {
			deps.onLog(
				'warn',
				`[CUE] Marked ${orphaned} run(s) left running by an engine that exited unexpectedly as failed`
			);
		}
	}

	/** Not fatal: the rows that were not pruned stay, and the next engine start tries again. */
	function reportPruneFailure(error: unknown): void {
		const err = error instanceof Error ? error : new Error(String(error));
		deps.onLog('warn', `[CUE] Could not prune old Cue history: ${err.message}`);
		captureException(err, { extra: { operation: 'cue.pruneHistory' } });
	}

	function init(): CueRecoveryInitResult {
		try {
			try {
				openCueDb();
			} catch (error) {
				// A damaged cue.db fails the same way on every boot, so without this
				// Cue never starts again until the user finds and deletes the file.
				// Corruption can surface in initCueDb() or only on the first write
				// (pruneCueEvents), which is why the whole open sequence is retried.
				if (!isSqliteCorruptionError(error) || !quarantineCorruptCueDb()) throw error;
				deps.onLog(
					'warn',
					'[CUE] Cue database was corrupt - moved it aside and started a new one. Past Cue activity history is not shown.'
				);
				// Reported, not thrown: the engine recovers, but we still want to
				// know how often this happens.
				captureException(error, { extra: { operation: 'cue.dbCorruptRecovered' } });
				openCueDb();
			}
			return { ok: true };
		} catch (error) {
			const err = error instanceof Error ? error : new Error(String(error));
			if (isCueDbFromNewerBuildError(err)) {
				// An expected state after going back from a Release Candidate, not a
				// bug: the newer build fenced cue.db on purpose. Say so in words the
				// user can act on, and keep it out of Sentry.
				deps.onLog('warn', `[CUE] ${formatCueStartFailureReason(err)} (${err.message})`);
				return { ok: false, error: err };
			}
			deps.onLog(
				'error',
				`[CUE] Failed to initialize Cue database - engine will not start: ${err.message}`
			);
			captureException(err, { extra: { operation: 'cue.dbInit' } });
			return { ok: false, error: err };
		}
	}

	function detectSleepAndReconcile(options: { atEngineStart?: boolean } = {}): void {
		try {
			const lastHeartbeat = getLastHeartbeat();
			if (lastHeartbeat === null) return; // First ever start - nothing to reconcile

			const now = Date.now();
			const gapMs = now - lastHeartbeat;

			// A negative gap means the system clock jumped backward since the
			// last heartbeat. Running reconciliation in that state would fire
			// "missed" events that haven't actually been missed.
			if (gapMs < 0) {
				deps.onLog(
					'cue',
					`[CUE] Clock moved backward (gap: ${gapMs}ms) - skipping sleep reconciliation`
				);
				return;
			}

			if (gapMs < SLEEP_THRESHOLD_MS) return;

			const gapMinutes = Math.round(gapMs / 60_000);
			// At engine start the gap is the engine's downtime (stopped, killed,
			// or the app closed), not the machine sleeping; only a gap seen while
			// running is a sleep. Reconciliation is the same either way.
			deps.onLog(
				'cue',
				options.atEngineStart === true
					? `[CUE] Engine was not running for ${gapMinutes}m. Reconciling missed events.`
					: `[CUE] Sleep detected (gap: ${gapMinutes}m). Reconciling missed events.`
			);

			const reconcileSessions = new Map<string, ReconcileSessionInfo>();
			const sessions = deps.getSessions();
			for (const [sessionId, state] of sessions) {
				reconcileSessions.set(sessionId, {
					config: state.config,
					sessionName: state.sessionName,
					ownershipWarning: state.ownershipWarning,
				});
			}

			reconcileMissedTimeEvents({
				sleepStartMs: lastHeartbeat,
				wakeTimeMs: now,
				sessions: reconcileSessions,
				// At engine start every heartbeat fires on its own; see ReconcileConfig.
				skipHeartbeats: options.atEngineStart === true,
				firedRecord: deps.firedRecord,
				onDispatch: (sessionId, sub, event) => {
					deps.onDispatch(sessionId, sub, event);
				},
				onLog: (level, message) => {
					deps.onLog(level as MainLogLevel, message);
				},
			});
		} catch (error) {
			const err = error instanceof Error ? error : new Error(String(error));
			deps.onLog('warn', `[CUE] Sleep detection failed: ${err.message}`);
			captureException(err, { extra: { operation: 'cue.sleepDetection' } });
		}
	}

	function shutdown(): void {
		try {
			closeCueDb();
		} catch (error) {
			const err = error instanceof Error ? error : new Error(String(error));
			deps.onLog('error', `[CUE] Shutdown/closeCueDb failed: ${err.message}`);
			captureException(err, { extra: { operation: 'cue.shutdown.closeCueDb' } });
		}
	}

	return { init, detectSleepAndReconcile, shutdown };
}
