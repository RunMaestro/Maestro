import { useCallback } from 'react';
import type { MutableRefObject } from 'react';
import type { BatchRunState } from '../../../types';
import { formatElapsedTime } from '../../../../shared/formatters';
import { logger } from '../../../utils/logger';
import { generateId } from '../../../utils/ids';
import {
	isMirroredBatchRun,
	noteAutoRunEndingOnAgentError,
	takeAutoRunEndedOnAgentError,
	useBatchStore,
} from '../../../stores/batchStore';
import { selectSessionById, useSessionStore } from '../../../stores/sessionStore';
import type { BatchAction } from '../batchReducer';
import { claimFlushState, type AutoRunFlushStateRefs } from './batchFlushState';
import type { ErrorResolutionEntry } from './useBatchControlActions';
import type { BatchCompleteInfo, NewAutoRunHistoryEntry } from '../useBatchProcessor';
import { aggregateAutoRunHistoryTotals, mergeFinalSummaryTotals } from './batchFinalSummary';
import { abortAutoRunTurns } from './autoRunTurnAbort';
import {
	KILLED_PROCESS_EXIT_WAIT_MS,
	watchProcessExits,
	type ProcessExitWatch,
} from './processExitWatch';

interface TimeTrackingApi {
	getElapsedTime: (sessionId: string) => number;
	stopTracking: (sessionId: string) => void;
}

/**
 * This agent's Auto Run processes among the ones main lists: the root session
 * process and the task processes, whose ids are `${sessionId}-batch-${timestamp}`.
 */
function runProcessIds(activeProcesses: Array<{ sessionId: string }>, sessionId: string): string[] {
	return activeProcesses
		.filter(
			(proc) => proc.sessionId === sessionId || proc.sessionId.startsWith(`${sessionId}-batch-`)
		)
		.map((proc) => proc.sessionId);
}

export interface UseBatchKillActionDeps {
	broadcastAutoRunState: (sessionId: string, state: BatchRunState | null) => void;
	flushDebouncedUpdate: (sessionId: string) => void;
	dispatch: (action: BatchAction) => void;
	timeTracking: TimeTrackingApi;
	autoRunFlushStateRefs: AutoRunFlushStateRefs;
	errorResolutionRefs: MutableRefObject<Record<string, ErrorResolutionEntry>>;
	stopRequestedRefs: MutableRefObject<Record<string, boolean>>;
	isMountedRef: MutableRefObject<boolean>;
	onAddHistoryEntry: (entry: NewAutoRunHistoryEntry) => void | Promise<void>;
	onComplete?: (info: BatchCompleteInfo) => void;
}

export interface UseBatchKillActionReturn {
	killBatchRun: (sessionId: string) => Promise<void>;
	/** End a run whose loop threw: the same steps as a kill, reported as a failure with its reason. */
	endFailedRun: (sessionId: string, error: unknown) => Promise<void>;
}

/**
 * Force-kill the running Auto Run for a session.
 *
 * Order of operations matters:
 *  - Atomically claim the flush-state ref BEFORE tearing down `timeTracking`,
 *    so the elapsed-time read sees the live tracker (not the zeroed value).
 *  - Write the final history entry + endAutoRun stats from the captured
 *    snapshot, since the natural-loop cleanup would invoke `onComplete` with
 *    `elapsedTimeMs: 0` after `stopTracking`.
 *  - Read how the run ended (an agent error pause) in the same synchronous
 *    step as that claim. The loop's own cleanup can run during the awaits that
 *    follow, and only the owner of the run's end may consume that record.
 *  - Kill agent processes, set the stop flag, resolve any pending error
 *    resolution promise, flush debounced state updates, dispatch
 *    `COMPLETE_BATCH`, broadcast null to web clients, then `stopTracking`
 *    and `power.removeReason`.
 *  - Report the run (`onComplete`) last, once the killed processes have
 *    exited. A kill only starts termination, and a subscriber to the run's end
 *    must not start while the worker can still write files. Only the report
 *    waits: the run itself is cleared by then, so nothing after the wait
 *    touches run state that a newer run could own.
 *
 * `stopRequestedRefs[sessionId]` is intentionally NOT deleted here - the
 * async loop is mid-iteration and re-checks this flag at boundaries.
 * Deleting it before the loop observes it would let the loop spawn a fresh
 * agent for the next task and the kill would effectively do nothing.
 */
export function useBatchKillAction({
	broadcastAutoRunState,
	flushDebouncedUpdate,
	dispatch,
	timeTracking,
	autoRunFlushStateRefs,
	errorResolutionRefs,
	stopRequestedRefs,
	isMountedRef,
	onAddHistoryEntry,
	onComplete,
}: UseBatchKillActionDeps): UseBatchKillActionReturn {
	const forceEndRun = useCallback(
		async (sessionId: string, failure?: string) => {
			// A mirrored run's process was spawned by another Maestro client and is
			// tracked in that client's refs, so there is nothing here to kill and the
			// history entry this would write would be a fabrication.
			if (isMirroredBatchRun(sessionId)) return;

			// console.assert is a no-op in production builds and silently continues
			// on failure - use logger.warn so the precondition violation reaches
			// the same telemetry pipeline as the rest of this file.
			if (sessionId.includes('-batch-')) {
				logger.warn(
					'[BatchProcessor:killBatchRun] sessionId must not contain "-batch-"',
					undefined,
					{ sessionId }
				);
			}

			// Set the stop flag synchronously, before any await. The processing loop
			// checks this flag at iteration boundaries; setting it early gives the loop
			// the earliest possible chance to exit during the awaits below (stats,
			// history, process enumeration). Intentionally NOT deleted later - see
			// the comment on the trailing power.removeReason call.
			stopRequestedRefs.current[sessionId] = true;

			// Recorded before anything below clears the pause: a run killed while an
			// agent error stands ended on that error (Cue reports it as `failed`).
			noteAutoRunEndingOnAgentError(sessionId);

			// A client mirroring this run reads how it ended off the last frame it
			// drew, and the frame sent at the end of a kill is no run at all. Mark the
			// run as stopping first, as Stop does, so a kill does not mirror as a run
			// that reached its end. The flag goes into the store, not only into this
			// one frame: the loop still broadcasts progress from the store until its
			// task settles, and such a frame must not take the flag back off.
			const runningState = useBatchStore.getState().batchRunStates[sessionId];
			if (runningState?.isRunning && !runningState.isStopping) {
				dispatch({ type: 'SET_STOPPING', sessionId });
				const stoppingState = useBatchStore.getState().batchRunStates[sessionId];
				if (stoppingState) {
					broadcastAutoRunState(sessionId, { ...stoppingState, isStopping: true });
				}
			}

			// The run's completion, built while its totals can still be read and
			// reported after its processes are gone (step 9).
			let completion: BatchCompleteInfo | undefined;
			let processExits: ProcessExitWatch | undefined;
			let runningAtKill: Promise<string[]> = Promise.resolve([]);

			// 0. Flush Auto Run stats + history BEFORE we tear down timeTracking below.
			//    stopTracking() deletes the tracker, so elapsed time must be captured now.
			//    Atomically claiming the ref ensures the loop's normal cleanup won't double-write.
			const flushState = claimFlushState(autoRunFlushStateRefs, sessionId);
			if (flushState) {
				// Read with the claim, before any await. This path now owns the run's
				// end, and the loop's own cleanup can run during the awaits below: it
				// reports nothing (the claim is taken) and so must not be the one to
				// consume how the run ended.
				const failed = takeAutoRunEndedOnAgentError(sessionId) || failure !== undefined;
				// Only this path reports the run, so only it needs to know when the
				// run's processes are gone. Both start here, in the same synchronous
				// step: the listener has to be in place before any of them can exit,
				// and the list has to be main's view from before any later kill (a
				// second Force Kill can overtake this one during the awaits below, and
				// main stops listing a process the moment it is killed).
				try {
					processExits = watchProcessExits();
					runningAtKill = window.maestro.process
						.getActiveProcesses()
						.then((active) => runProcessIds(active, sessionId))
						.catch(() => []);
				} catch (watchError) {
					logger.warn(
						'[BatchProcessor:killBatchRun] Could not watch for process exits:',
						undefined,
						watchError
					);
				}
				const elapsedMs = timeTracking.getElapsedTime(sessionId);
				let finalTotals = {
					totalCompletedTasks: flushState.getCompletedTasks(),
					totalElapsedMs: elapsedMs,
					totalInputTokens: flushState.getInputTokens(),
					totalOutputTokens: flushState.getOutputTokens(),
					totalCost: flushState.getTotalCost(),
				};
				try {
					if (window.maestro.history?.getAll) {
						const historyEntries = await window.maestro.history.getAll(undefined, sessionId);
						finalTotals = mergeFinalSummaryTotals(
							finalTotals,
							aggregateAutoRunHistoryTotals(
								historyEntries,
								selectSessionById(sessionId)(useSessionStore.getState())?.toolType
							)
						);
					}
				} catch (historyError) {
					logger.warn(
						'[BatchProcessor:killBatchRun] Failed to aggregate Auto Run history totals:',
						undefined,
						{ sessionId, error: historyError }
					);
				}
				if (flushState.statsAutoRunId) {
					try {
						await window.maestro.stats.endAutoRun(
							flushState.statsAutoRunId,
							finalTotals.totalElapsedMs,
							finalTotals.totalCompletedTasks
						);
					} catch (statsError) {
						logger.warn(
							'[BatchProcessor:killBatchRun] Failed to end stats tracking:',
							undefined,
							statsError
						);
					}
				}
				const autoRunProgramme = flushState.getProgramme?.();
				const programmeEntryId = autoRunProgramme ? generateId() : undefined;
				try {
					await onAddHistoryEntry({
						...(programmeEntryId ? { id: programmeEntryId, autoRunProgramme } : {}),
						type: 'AUTO',
						timestamp: Date.now(),
						summary: `Auto Run ${failure === undefined ? 'killed' : 'failed'}: ${finalTotals.totalCompletedTasks} task${finalTotals.totalCompletedTasks !== 1 ? 's' : ''} in ${formatElapsedTime(finalTotals.totalElapsedMs)}`,
						fullResponse: [
							'**Auto Run Summary**',
							'',
							`- **Status:** ${failure === undefined ? 'Killed by user' : `Stopped on an error: ${failure}`}`,
							`- **Tasks Completed:** ${finalTotals.totalCompletedTasks}`,
							`- **Total Duration:** ${formatElapsedTime(finalTotals.totalElapsedMs)}`,
							finalTotals.totalInputTokens > 0 || finalTotals.totalOutputTokens > 0
								? `- **Total Tokens:** ${(finalTotals.totalInputTokens + finalTotals.totalOutputTokens).toLocaleString()} (${finalTotals.totalInputTokens.toLocaleString()} in / ${finalTotals.totalOutputTokens.toLocaleString()} out)`
								: '',
							finalTotals.totalCost > 0
								? `- **Total Cost:** $${finalTotals.totalCost.toFixed(4)}`
								: '',
						]
							// Drop the conditional token/cost placeholders so zero-cost,
							// zero-token kills don't render trailing blank lines, matching
							// buildFinalSummary's filter-then-join.
							.filter(Boolean)
							.join('\n'),
						projectPath: flushState.projectPath,
						sessionId,
						success: false,
						elapsedTimeMs: finalTotals.totalElapsedMs,
						usageStats:
							finalTotals.totalInputTokens > 0 || finalTotals.totalOutputTokens > 0
								? {
										inputTokens: finalTotals.totalInputTokens,
										outputTokens: finalTotals.totalOutputTokens,
										cacheReadInputTokens: 0,
										cacheCreationInputTokens: 0,
										totalCostUsd: finalTotals.totalCost,
										contextWindow: 0,
									}
								: undefined,
					});
				} catch (historyError) {
					logger.warn(
						'[BatchProcessor:killBatchRun] Failed to add history entry:',
						undefined,
						historyError
					);
				}

				// The kill path owns onComplete (local stats, the leaderboard, the toast,
				// Cue's `autorun.completed`). The natural-loop cleanup is unreliable for
				// this: it calls timeTracking.stopTracking before reading getElapsedTime,
				// so it would invoke onComplete with elapsedTimeMs:0, which the handler
				// gates out. Built here, from the totals just captured; sent in step 9.
				completion = {
					sessionId,
					sessionName: flushState.sessionName,
					completedTasks: finalTotals.totalCompletedTasks,
					totalTasks: Math.max(flushState.getTotalTasks(), finalTotals.totalCompletedTasks),
					wasStopped: true,
					elapsedTimeMs: finalTotals.totalElapsedMs,
					carriedElapsedMs: flushState.carriedElapsedMs,
					inputTokens: finalTotals.totalInputTokens,
					outputTokens: finalTotals.totalOutputTokens,
					totalCostUsd: finalTotals.totalCost,
					documentsProcessed: flushState.getDocumentsProcessed(),
					documents: flushState.getDocuments?.() ?? [],
					failed,
					// Left undefined when a registration predates the field; the
					// handler counts a missing kind as spec-driven.
					kind: flushState.kind,
					...(flushState.cueRunId ? { cueRunId: flushState.cueRunId } : {}),
					result: `Auto Run stopped: completed ${finalTotals.totalCompletedTasks} of ${Math.max(flushState.getTotalTasks(), finalTotals.totalCompletedTasks)} tasks across ${flushState.getDocumentsProcessed()} document(s).${failure === undefined ? '' : `. It stopped on an error: ${failure}`}`,
					...(programmeEntryId ? { programmeEntryId } : {}),
				};
			}

			// 1. Kill all active batch processes for this session and wait for termination before cleanup.
			// Batch process session IDs are generated as: `${sessionId}-batch-${timestamp}`.
			let killedProcessIds: string[] = [];
			try {
				const activeProcesses = await window.maestro.process.getActiveProcesses();
				killedProcessIds = runProcessIds(activeProcesses, sessionId);

				// Fallback to legacy direct ID in case process listing is stale.
				const killIds = killedProcessIds.length > 0 ? killedProcessIds : [sessionId];
				await Promise.allSettled(killIds.map((id) => window.maestro.process.kill(id)));
			} catch (error) {
				logger.error('[BatchProcessor:killBatchRun] Failed to kill process:', undefined, error);
			}

			// 1b. Release the runner from a turn it may never get back (a missed exit, a queue that
			// never drains). After the kill, so the loop's own cleanup (its queue drain included)
			// never runs while the run's process is still alive. An aborted spawn also kills its
			// own process by its exact key, which covers one that started after the list above.
			abortAutoRunTurns(sessionId);

			// 2. (Stop flag was set synchronously at the top of this function, before any await.)

			// 3. Resolve any pending error state
			const errorResolution = errorResolutionRefs.current[sessionId];
			if (errorResolution) {
				errorResolution.resolve('abort');
				delete errorResolutionRefs.current[sessionId];
			}

			// 4. Flush any debounced state updates
			flushDebouncedUpdate(sessionId);

			// 5. Immediately reset batch state
			dispatch({
				type: 'COMPLETE_BATCH',
				sessionId,
				finalSessionIds: [],
			});

			// 6. Broadcast cleared state to web clients
			broadcastAutoRunState(sessionId, null);

			// 7. Clean up tracking
			timeTracking.stopTracking(sessionId);
			// Intentionally do NOT delete stopRequestedRefs[sessionId] here. The async
			// processing loop is still mid-iteration (its in-flight processTask is about
			// to reject because we just killed the process). It re-checks the stop flag
			// at the next iteration boundary. Deleting the flag synchronously here turns
			// it back into `undefined` (falsy) before the loop observes it, so the loop
			// spawns a fresh agent for the next task and the "kill" effectively does
			// nothing. The loop's natural-completion cleanup at the end of startBatchRun
			// handles the delete once it has actually exited.
			//
			// 8. Allow system to sleep
			window.maestro.power.removeReason(`autorun:${sessionId}`);

			// 9. Report the run's end, once the processes that did its work are gone: an
			// `autorun.completed` subscriber (a reviewer, the next run) must not start
			// while the worker can still write files. The kills above only started
			// termination (see processExitWatch.ts), so this waits for main to announce
			// each exit. The run is already cleared, and nothing below reads or writes
			// run state: a run started during the wait is not touched.
			if (!completion) return;
			try {
				if (processExits) {
					const processIds = [...new Set([...(await runningAtKill), ...killedProcessIds])];
					const unannounced = await processExits.settled(processIds, KILLED_PROCESS_EXIT_WAIT_MS);
					if (unannounced.length > 0) {
						// Reported anyway: a run whose end cannot be confirmed must still end.
						logger.warn(
							'[BatchProcessor:killBatchRun] No exit was announced for killed processes; reporting the run anyway:',
							undefined,
							{ sessionId, processIds: unannounced, waitedMs: KILLED_PROCESS_EXIT_WAIT_MS }
						);
					}
				}
			} finally {
				processExits?.stop();
			}
			// Wrapped in try/catch so a callback failure stays inside this kill.
			if (isMountedRef.current && onComplete) {
				try {
					onComplete(completion);
				} catch (completeError) {
					logger.error(
						'[BatchProcessor:killBatchRun] onComplete callback threw:',
						undefined,
						completeError
					);
				}
			}
		},
		[
			autoRunFlushStateRefs,
			broadcastAutoRunState,
			dispatch,
			errorResolutionRefs,
			flushDebouncedUpdate,
			isMountedRef,
			onAddHistoryEntry,
			onComplete,
			stopRequestedRefs,
			timeTracking,
		]
	);

	const killBatchRun = useCallback((sessionId: string) => forceEndRun(sessionId), [forceEndRun]);
	const endFailedRun = useCallback(
		(sessionId: string, error: unknown) =>
			forceEndRun(sessionId, error instanceof Error ? error.message : String(error)),
		[forceEndRun]
	);

	return { killBatchRun, endFailedRun };
}
