/**
 * Carry running Auto Runs across an app quit: an update restart, or a normal
 * quit the user confirmed with a run going.
 *
 * Before the app quits, `saveAutoRunsForRestart` writes
 * each run this client owns to main (`autorun:saveRestartResume`). On the next
 * launch, `resumeAutoRunsAfterRestart` takes the saved runs and starts each one
 * again at the place it stopped. The format and its rules are in
 * `src/shared/autorunRestartResume.ts`.
 *
 * The batch store knows where a run is (document index, loop pass, goal
 * iteration) but not how it was launched, so the runners report their launch
 * config and active working copy here. That registry is module scope and
 * dies with the renderer on purpose: it only has to live until the quit.
 *
 * The task in flight at the quit is not finished: its box is still unchecked,
 * so the resumed run picks it up again from the top. That is the same contract
 * as a resume after an agent error.
 *
 * The run's active elapsed time and its Usage Dashboard row also cross the
 * quit, so the resumed launch continues the same clock and the same stats row:
 * the time the app was down is not counted, and a long run can still set the
 * longest-run record.
 */

import type { BatchRunConfig } from '../types';
import { useBatchStore } from '../stores/batchStore';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { notifyToast } from '../stores/notificationStore';
import { logger } from '../utils/logger';
import { generateId } from '../utils/ids';
import { autoRunActiveElapsedMs } from '../hooks/batch/useTimeTracking';
import {
	carryOverFromEntry,
	isRestartEntryCommitted,
	isRestartEntryFresh,
	remainingGoalIterations,
	type AutoRunRestartEntry,
	type AutoRunRestartReason,
} from '../../shared/autorunRestartResume';

const LOG_CONTEXT = '[AutoRunRestartResume]';

interface TrackedLaunch {
	/** Unique id for this launch, so a replacement run never matches an old checkpoint. */
	runId: string;
	/** Launch config without any resume point or carry-over it was started from. */
	config: BatchRunConfig;
	folderPath: string;
	/** Usage Dashboard row the run records into, once stats gave it one. */
	statsAutoRunId?: string;
	/** Working copy of the reset-on-completion document now being processed. */
	workingCopy?: { documentIndex: number; loopIteration: number; path: string };
}

const launches = new Map<string, TrackedLaunch>();

/** Called by a runner once it has claimed the agent and is about to start. */
export function trackAutoRunLaunch(
	sessionId: string,
	config: BatchRunConfig,
	folderPath: string
): void {
	// The saved entry recomputes these from the live run, which already includes
	// what this launch inherited; keeping them would count the inheritance twice.
	const { resumeFrom: _resumeFrom, carryOver: _carryOver, ...launchConfig } = config;
	launches.set(sessionId, { runId: generateId(), config: launchConfig, folderPath });
}

/** Return the per-launch runId for an active tracked Auto Run, if any. */
export function getTrackedAutoRunId(sessionId: string): string | undefined {
	return launches.get(sessionId)?.runId;
}

/**
 * Resume cursor snapshot for a running Auto Run: the exact fields
 * `buildRestartEntries()` writes to disk so `performDeferredRestart()` can
 * detect if the run advanced during an async flush or check.
 */
export interface AutoRunResumeCursor {
	runId: string;
	documentIndex: number;
	loopIteration: number;
	workingCopyPath?: string;
	goalIterationsCompleted?: number;
}

function computeAutoRunCursor(
	state: ReturnType<typeof useBatchStore.getState>['batchRunStates'][string],
	launch: TrackedLaunch
): AutoRunResumeCursor {
	const lastDocumentIndex = Math.max(0, launch.config.documents.length - 1);
	const documentIndex = Math.min(Math.max(0, state.currentDocumentIndex || 0), lastDocumentIndex);
	const loopIteration = Math.max(0, state.loopIteration || 0);
	const workingCopy = launch.workingCopy;
	const workingCopyPath =
		workingCopy &&
		workingCopy.documentIndex === documentIndex &&
		workingCopy.loopIteration === loopIteration
			? workingCopy.path
			: undefined;
	return {
		runId: launch.runId,
		documentIndex,
		loopIteration,
		...(workingCopyPath && { workingCopyPath }),
		...(state.goalMode && {
			// The runner sets `goalIteration` only after a loop finishes, so it
			// already counts finished loops (0 while the first loop runs).
			goalIterationsCompleted: Math.max(0, state.goalIteration ?? 0),
		}),
	};
}

/** Read the current live resume cursor for a tracked Auto Run, if it is running. */
export function getLiveAutoRunCursor(sessionId: string): AutoRunResumeCursor | undefined {
	const launch = launches.get(sessionId);
	const state = useBatchStore.getState().batchRunStates[sessionId];
	if (!launch || !state || !state.isRunning || state.isStopping || state.mirrored) {
		return undefined;
	}
	return computeAutoRunCursor(state, launch);
}

/** Compare two Auto Run resume cursors for exact equality. */
export function autoRunCursorsMatch(a: AutoRunResumeCursor, b: AutoRunResumeCursor): boolean {
	return (
		a.runId === b.runId &&
		a.documentIndex === b.documentIndex &&
		a.loopIteration === b.loopIteration &&
		a.workingCopyPath === b.workingCopyPath &&
		a.goalIterationsCompleted === b.goalIterationsCompleted
	);
}

/** Called by a runner once it knows the Usage Dashboard row it records into. */
export function noteAutoRunStatsId(sessionId: string, statsAutoRunId: string | null): void {
	const launch = launches.get(sessionId);
	if (launch && statsAutoRunId) launch.statsAutoRunId = statsAutoRunId;
}

/** Called by the document runner when it starts work in a working copy. */
export function noteAutoRunWorkingCopy(
	sessionId: string,
	documentIndex: number,
	loopIteration: number,
	path: string
): void {
	const launch = launches.get(sessionId);
	if (launch) launch.workingCopy = { documentIndex, loopIteration, path };
}

/** Called by a runner when its run ends, however it ends. */
export function untrackAutoRunLaunch(sessionId: string): void {
	launches.delete(sessionId);
}

/**
 * Agents whose Auto Run would resume after a restart: running here (not a
 * mirror of another client's run), not already stopping, and launched through
 * a runner that reported its config.
 */
export function selectResumableAutoRunIds(
	batchRunStates: ReturnType<typeof useBatchStore.getState>['batchRunStates']
): string[] {
	return Object.entries(batchRunStates)
		.filter(
			([sessionId, state]) =>
				state.isRunning && !state.isStopping && !state.mirrored && launches.has(sessionId)
		)
		.map(([sessionId]) => sessionId);
}

/** Build the entries for every resumable run. Exported for tests. */
export function buildRestartEntries(
	reason: AutoRunRestartReason,
	now: number = Date.now(),
	options?: { attemptId?: string; committed?: boolean }
): AutoRunRestartEntry<BatchRunConfig>[] {
	const { batchRunStates } = useBatchStore.getState();
	const sessionState = useSessionStore.getState();
	const entries: AutoRunRestartEntry<BatchRunConfig>[] = [];

	for (const sessionId of selectResumableAutoRunIds(batchRunStates)) {
		const state = batchRunStates[sessionId];
		const launch = launches.get(sessionId)!;
		const cursor = computeAutoRunCursor(state, launch);
		const sessionName = selectSessionById(sessionId)(sessionState)?.name;
		const elapsedMs = Math.max(0, Math.round(autoRunActiveElapsedMs(state, now)));

		entries.push({
			sessionId,
			...(sessionName && { sessionName }),
			folderPath: launch.folderPath,
			config: launch.config,
			resumeFrom: {
				documentIndex: cursor.documentIndex,
				loopIteration: cursor.loopIteration,
				...(cursor.workingCopyPath && { workingCopyPath: cursor.workingCopyPath }),
			},
			...(cursor.goalIterationsCompleted !== undefined && {
				goalIterationsCompleted: cursor.goalIterationsCompleted,
			}),
			elapsedMs,
			...(state.initialCompletedTasks !== undefined && {
				initialCompletedTasks: state.initialCompletedTasks,
			}),
			...(launch.statsAutoRunId && { statsAutoRunId: launch.statsAutoRunId }),
			reason,
			runId: cursor.runId,
			...(options?.attemptId && {
				attemptId: options.attemptId,
				committed: options.committed ?? false,
			}),
			savedAt: now,
		});
	}
	return entries;
}

/**
 * Save every resumable run so the next launch continues it. Resolves to the
 * number saved. Rejects when the save fails, so the caller can keep the app
 * running instead of restarting into a run that will not come back.
 */
export async function saveAutoRunsForRestart(
	reason: AutoRunRestartReason,
	options?: { attemptId?: string; committed?: boolean }
): Promise<number> {
	const entries = buildRestartEntries(reason, Date.now(), options);
	if (entries.length === 0) return 0;
	const saved = await window.maestro.autorun.saveRestartResume(entries);
	logger.info(`${LOG_CONTEXT} Saved Auto Runs for restart`, undefined, {
		reason,
		sessionIds: entries.map((e) => e.sessionId),
	});
	return saved;
}

/** The config a saved run is launched with on the next start. */
export function buildResumedConfig(entry: AutoRunRestartEntry<BatchRunConfig>): BatchRunConfig {
	const carryOver = carryOverFromEntry(entry);
	const config: BatchRunConfig = { ...entry.config, ...(carryOver && { carryOver }) };
	if (config.goalConfig) {
		return {
			...config,
			goalConfig: {
				...config.goalConfig,
				maxIterations: remainingGoalIterations(
					config.goalConfig.maxIterations,
					entry.goalIterationsCompleted ?? 0
				),
			},
		};
	}
	return { ...config, resumeFrom: entry.resumeFrom };
}

type StartBatchRun = (
	sessionId: string,
	config: BatchRunConfig,
	folderPath: string
) => Promise<void>;

/**
 * Take the runs saved by the previous launch and start them again. Resolves to
 * the number started. Runs that cannot resume (stale entry, agent deleted,
 * agent already running Auto Run) are skipped and named in a toast.
 */
export async function resumeAutoRunsAfterRestart(
	startBatchRun: StartBatchRun,
	now: number = Date.now()
): Promise<number> {
	const entries =
		(await window.maestro.autorun.takeRestartResume()) as AutoRunRestartEntry<BatchRunConfig>[];
	if (entries.length === 0) return 0;

	const resumed: string[] = [];
	const skipped: string[] = [];

	for (const entry of entries) {
		if (!isRestartEntryCommitted(entry)) {
			logger.info(`${LOG_CONTEXT} Dropping uncommitted saved Auto Run`, undefined, {
				sessionId: entry.sessionId,
				attemptId: entry.attemptId,
			});
			continue;
		}
		const label = entry.sessionName || entry.sessionId;
		if (!isRestartEntryFresh(entry, now)) {
			logger.warn(`${LOG_CONTEXT} Dropping stale saved Auto Run`, undefined, {
				sessionId: entry.sessionId,
				savedAt: entry.savedAt,
			});
			continue;
		}
		const session = selectSessionById(entry.sessionId)(useSessionStore.getState());
		if (!session || useBatchStore.getState().batchRunStates[entry.sessionId]?.isRunning) {
			skipped.push(label);
			continue;
		}

		resumed.push(session.name || label);
		// startBatchRun resolves when the RUN ends, so it is never awaited here.
		void startBatchRun(entry.sessionId, buildResumedConfig(entry), entry.folderPath).catch(
			(error: unknown) => {
				logger.error(`${LOG_CONTEXT} Resumed Auto Run failed to start`, undefined, {
					sessionId: entry.sessionId,
					error: String(error),
				});
			}
		);
	}

	if (resumed.length > 0) {
		notifyToast({
			type: 'success',
			title: resumed.length === 1 ? 'Auto Run Resumed' : `${resumed.length} Auto Runs Resumed`,
			message: `Picked up where Maestro left off before it quit: ${resumed.join(', ')}`,
		});
	}
	if (skipped.length > 0) {
		notifyToast({
			type: 'warning',
			title: 'Auto Run Not Resumed',
			message: `Could not continue after the restart: ${skipped.join(', ')}`,
			dismissible: true,
		});
	}
	return resumed.length;
}

/** Test seam: forget every tracked launch. */
export function resetAutoRunRestartTrackingForTests(): void {
	launches.clear();
}
