/**
 * Automatic updates (opt-in `autoInstallUpdates`): download an available
 * update without asking, then restart into it at a moment that loses no work.
 *
 * The rules live in `src/shared/autoUpdatePolicy.ts`. This module gathers the
 * live state they read (busy agents, queued work, Cue runs, Auto Runs and their
 * projections), and carries out a restart: save every resumable Auto Run
 * (`saveAutoRunsForRestart`), then `updates.install()`. A failed save keeps the
 * app running; the next evaluation tries again.
 *
 * `useAutoInstallUpdates` drives it from App.
 */

import { useBatchStore } from '../stores/batchStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import { selectHasAnyRunnableQueuedWork, useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { getBusyGroupChatIds } from '../utils/groupChatStatus';
import { getActiveTerminalTasks } from '../utils/collectActiveOperations';
import { generateId } from '../utils/ids';
import { logger } from '../utils/logger';
import { autoRunActiveElapsedMs } from '../hooks/batch/useTimeTracking';
import {
	getTrackedAutoRunId,
	saveAutoRunsForRestart,
	selectResumableAutoRunIds,
} from './autoRunRestartResume';
import { flushSessionsBeforeQuit } from './confirmQuit';
import type { RestartPendingMode } from '../stores/restartPendingStore';
import {
	decideAutoUpdateRestart,
	projectAutoRunRemaining,
	type AutoUpdateRestartDecision,
	type AutoUpdateRestartInput,
} from '../../shared/autoUpdatePolicy';
import { compareVersions } from '../../shared/pathUtils';
import { ipcErrorMessage } from '../../shared/serializeError';

const LOG_CONTEXT = '[AutoUpdate]';

/** How often a downloaded update re-checks whether it may restart. */
export const AUTO_UPDATE_EVALUATE_INTERVAL_MS = 60 * 1000;

/**
 * Whether a downloaded version is a forward update. A rollback (an older
 * version the user asked for by hand) is never installed unattended.
 */
export function isForwardUpdate(version: string | undefined, currentVersion: string): boolean {
	return Boolean(version) && compareVersions(version as string, currentVersion) > 0;
}

/**
 * Download the release an automatic update will install. Nothing is started
 * while a download runs or one is waiting to install: either it is this same
 * update, or it is a rollback the user asked for, which an automatic download
 * must not replace. Failures are logged, not raised: the next daily check
 * tries again.
 */
export async function downloadUpdateForAutoInstall(targetTag: string): Promise<void> {
	const status = await window.maestro.updates.getStatus();
	if (status.status === 'downloading' || status.status === 'downloaded') return;
	logger.info(`${LOG_CONTEXT} Downloading update for automatic install`, undefined, { targetTag });
	const result = await window.maestro.updates.download(targetTag);
	if (!result.success) {
		logger.warn(`${LOG_CONTEXT} Automatic update download failed`, undefined, {
			targetTag,
			error: result.error,
		});
	}
}

/** The policy input from the live stores, without Cue (which needs an IPC read). */
export function buildAutoUpdateRestartInput(
	now: number = Date.now(),
	options?: { allowAutoRunResume?: boolean }
): AutoUpdateRestartInput {
	const allowAutoRunResume = options?.allowAutoRunResume ?? true;
	const { batchRunStates } = useBatchStore.getState();
	const sessionState = useSessionStore.getState();
	const resumable = new Set(selectResumableAutoRunIds(batchRunStates));
	const running = Object.entries(batchRunStates).filter(([, state]) => state.isRunning);
	const runningIds = new Set(running.map(([sessionId]) => sessionId));

	const runs = running.map(([sessionId, state]) => ({
		sessionId,
		resumable: allowAutoRunResume && resumable.has(sessionId),
		// A run already stopping ends on its own in moments; cutting its cleanup
		// short gains nothing.
		projection: state.isStopping
			? ({ kind: 'eta', remainingMs: 0 } as const)
			: projectAutoRunRemaining({
					goalMode: state.goalMode,
					totalTasksAcrossAllDocs: state.totalTasksAcrossAllDocs,
					completedTasksAcrossAllDocs: state.completedTasksAcrossAllDocs,
					initialCompletedTasks: state.initialCompletedTasks,
					activeElapsedMs: autoRunActiveElapsedMs(state, now),
					loopEnabled: state.loopEnabled,
					loopIteration: state.loopIteration,
					maxLoops: state.maxLoops,
					errorPaused: state.errorPaused,
				}),
	}));

	// An Auto Run's own agent reads busy for the whole run; only an agent busy
	// OUTSIDE a run is an interactive turn. Busy group chats hold the restart
	// too: a restart cuts off a moderator or participant turn just like an
	// agent turn.
	const gcStore = useGroupChatStore.getState();
	const hasBusyGroupChat = getBusyGroupChatIds(gcStore.groupChats, gcStore).length > 0;
	const interactiveWork =
		sessionState.sessions.some((s) => s.state === 'busy' && !runningIds.has(s.id)) ||
		selectHasAnyRunnableQueuedWork(sessionState) ||
		hasBusyGroupChat;

	return {
		interactiveWork,
		runs,
		maxWaitHours: useSettingsStore.getState().autoInstallUpdatesMaxWaitHours,
	};
}

/**
 * Whether a Cue run is in flight. A restart would kill it, so it counts as
 * interactive work. A failed read answers yes: an unattended restart must not
 * guess that nothing is running.
 */
async function isCueRunActive(): Promise<boolean> {
	if (!useSettingsStore.getState().encoreFeatures.maestroCue) return false;
	try {
		const runs = await window.maestro.cue.getActiveRuns();
		return runs.length > 0;
	} catch (error) {
		logger.warn(`${LOG_CONTEXT} Could not read active Cue runs; waiting`, undefined, {
			error: String(error),
		});
		return true;
	}
}

/**
 * Whether any terminal tab has a running child process (build, test, etc.).
 * Fails closed on IPC error: an unattended restart must not guess that nothing
 * is running in a terminal.
 */
async function hasActiveTerminalWork(): Promise<boolean> {
	if (!window.maestro.process?.getActiveProcesses) return false;
	try {
		const tasks = await getActiveTerminalTasks(useSessionStore.getState().sessions, {
			failClosed: true,
		});
		return tasks.length > 0;
	} catch (error) {
		logger.warn(`${LOG_CONTEXT} Could not read active terminal processes; waiting`, undefined, {
			error: String(error),
		});
		return true;
	}
}

/** Decide, from the live state, whether the downloaded update may restart now. */
export async function evaluateAutoUpdateRestart(
	now: number = Date.now(),
	options?: { allowAutoRunResume?: boolean }
): Promise<AutoUpdateRestartDecision> {
	// Run async main-process checks BEFORE reading the renderer snapshot so a
	// turn or group chat that starts while an IPC is in flight is never missed.
	if ((await isCueRunActive()) || (await hasActiveTerminalWork())) {
		return { action: 'wait', reason: 'interactive-work', sessionIds: [] };
	}
	const input = buildAutoUpdateRestartInput(now, options);
	return decideAutoUpdateRestart(input);
}

export type DeferredRestartResult =
	| { ok: true }
	| { ok: false; stage: 'cancelled' }
	| { ok: false; stage: 'busy'; decision: AutoUpdateRestartDecision }
	| { ok: false; stage: 'save'; error: unknown }
	| { ok: false; stage: 'flush'; error: unknown }
	| { ok: false; stage: 'checkpoint'; error: unknown }
	| { ok: false; stage: 'install'; message: string }
	| { ok: false; stage: 'relaunch'; message: string };

export interface DeferredRestartOptions {
	/** Returns true if the user canceled or superseded this restart request. */
	isCancelled?: () => boolean;
	/** Called at the point of no return, immediately before install() or relaunch(). */
	onCommit?: () => void;
	/** Whether Auto Runs may be saved and resumed across this restart. */
	allowAutoRunResume?: boolean;
	/** Override for idle re-evaluation right before commit (for tests). */
	reEvaluate?: () => Promise<AutoUpdateRestartDecision>;
}

async function discardAttemptCheckpoints(
	attemptId: string,
	savedAutoRuns: boolean
): Promise<{ ok: true } | { ok: false; error: unknown }> {
	if (!savedAutoRuns) return { ok: true };
	try {
		await window.maestro.autorun.discardRestartResume?.(attemptId);
		return { ok: true };
	} catch (error) {
		logger.warn(`${LOG_CONTEXT} Could not discard saved Auto Run resume entries`, undefined, {
			attemptId,
			error: String(error),
		});
		return { ok: false, error };
	}
}

/**
 * The refusal message for an install or relaunch the main process turned down,
 * plus a note when this attempt's checkpoints could not be removed: they were
 * already committed, so they would resume on the next launch.
 */
function refusalMessage(
	message: string,
	discarded: { ok: true } | { ok: false; error: unknown }
): string {
	if (discarded.ok) return message;
	return `${message} The saved Auto Run progress could not be cleared either: ${ipcErrorMessage(discarded.error)}`;
}

function decisionMatchesSavedRuns(
	decision: AutoUpdateRestartDecision,
	savedRuns: Map<string, string>
): decision is Extract<AutoUpdateRestartDecision, { action: 'restart' }> {
	if (decision.action !== 'restart') return false;
	for (const sessionId of decision.resumeSessionIds) {
		const savedRunId = savedRuns.get(sessionId);
		const currentRunId = getTrackedAutoRunId(sessionId);
		if (!savedRunId || !currentRunId || savedRunId !== currentRunId) {
			return false;
		}
	}
	return true;
}

/**
 * Save any Auto Runs the decision names, then either install the downloaded
 * update or relaunch into the build on disk. Returns `{ ok: false }` (and
 * leaves the app running) when canceled, busy, saving/checkpointing fails, or
 * install/relaunch is refused, so no run is lost to a restart it would not
 * come back from.
 */
export async function performDeferredRestart(
	mode: RestartPendingMode,
	decision: Extract<AutoUpdateRestartDecision, { action: 'restart' }>,
	options?: DeferredRestartOptions
): Promise<DeferredRestartResult> {
	const attemptId = generateId();
	const disarmQuitSave = () => {
		if (mode === 'relaunch') {
			window.maestro.app.cancelQuitSave?.();
		}
	};

	// Validate relaunch BEFORE saving Auto Runs or arming app:quitSavePending,
	// so a refused relaunch never starts the 35 s pre-quit save timer.
	if (mode === 'relaunch') {
		const check = await window.maestro.app.canRelaunch();
		if (!check.success) {
			logger.warn(`${LOG_CONTEXT} Relaunch unavailable`, undefined, { error: check.error });
			return {
				ok: false,
				stage: 'relaunch',
				message: check.error ?? 'Could not relaunch Maestro.',
			};
		}
		if (options?.isCancelled?.()) {
			return { ok: false, stage: 'cancelled' };
		}
	}

	let savedAutoRuns = false;
	const savedRuns = new Map<string, string>();
	if (decision.resumeSessionIds.length > 0) {
		for (const sessionId of decision.resumeSessionIds) {
			const runId = getTrackedAutoRunId(sessionId);
			if (runId) savedRuns.set(sessionId, runId);
		}
		try {
			await saveAutoRunsForRestart('update', { attemptId, committed: false });
			savedAutoRuns = true;
		} catch (error) {
			logger.warn(`${LOG_CONTEXT} Could not save Auto Runs; ${mode} restart postponed`, undefined, {
				error: String(error),
			});
			return { ok: false, stage: 'save', error };
		}
	}

	if (mode === 'relaunch') {
		const flush = await flushSessionsBeforeQuit();
		if (!flush.ok) {
			disarmQuitSave();
			await discardAttemptCheckpoints(attemptId, savedAutoRuns);
			logger.warn(`${LOG_CONTEXT} Could not flush sessions; ${mode} restart postponed`, undefined, {
				error: String(flush.error),
			});
			return { ok: false, stage: 'flush', error: flush.error };
		}
	}

	if (options?.isCancelled?.()) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		return { ok: false, stage: 'cancelled' };
	}

	// Re-evaluate idle state for BOTH update and relaunch after async saves/flushes.
	const reEvaluate =
		options?.reEvaluate ??
		(() =>
			evaluateAutoUpdateRestart(undefined, {
				allowAutoRunResume: options?.allowAutoRunResume,
			}));
	const latestDecision = await reEvaluate();
	if (options?.isCancelled?.()) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		return { ok: false, stage: 'cancelled' };
	}
	if (!decisionMatchesSavedRuns(latestDecision, savedRuns)) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		logger.info(`${LOG_CONTEXT} New work started during save; returning to waiting`, undefined, {
			latestDecision,
		});
		return { ok: false, stage: 'busy', decision: latestDecision };
	}

	// Reconcile and commit this attempt's checkpoints: any run that finished during
	// the save/flush drops out of activeRunIds and is removed from disk.
	if (savedAutoRuns) {
		const activeRunIds = latestDecision.resumeSessionIds
			.map((id) => savedRuns.get(id))
			.filter((id): id is string => Boolean(id));
		try {
			await window.maestro.autorun.commitRestartResume?.(attemptId, activeRunIds);
		} catch (error) {
			disarmQuitSave();
			logger.warn(`${LOG_CONTEXT} Could not commit Auto Run checkpoints`, undefined, {
				attemptId,
				error: String(error),
			});
			return { ok: false, stage: 'checkpoint', error };
		}
	}

	// Final synchronous check with zero awaits between decision and IPC call.
	if (options?.isCancelled?.()) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		return { ok: false, stage: 'cancelled' };
	}
	const syncDecision = decideAutoUpdateRestart(
		buildAutoUpdateRestartInput(undefined, { allowAutoRunResume: options?.allowAutoRunResume })
	);
	if (!decisionMatchesSavedRuns(syncDecision, savedRuns)) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		logger.info(`${LOG_CONTEXT} New work started before commit; returning to waiting`, undefined, {
			syncDecision,
		});
		return { ok: false, stage: 'busy', decision: syncDecision };
	}

	if (mode === 'update') {
		logger.info(`${LOG_CONTEXT} Restarting into the downloaded update`, undefined, {
			resumedAutoRuns: latestDecision.resumeSessionIds,
		});
		// Point of no return: updates.install() quits and installs the update.
		options?.onCommit?.();
		const installResult = await window.maestro.updates.install();
		if (installResult && installResult.accepted === false) {
			const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
			logger.warn(`${LOG_CONTEXT} Update install refused`, undefined, {
				error: installResult.error,
			});
			return {
				ok: false,
				stage: 'install',
				message: refusalMessage(installResult.error ?? 'Could not install update.', discarded),
			};
		}
		return { ok: true };
	}

	logger.info(`${LOG_CONTEXT} Relaunching into installed build`, undefined, {
		resumedAutoRuns: latestDecision.resumeSessionIds,
	});
	// Point of no return: app.relaunch() quits and spawns the replacement build.
	options?.onCommit?.();
	const result = await window.maestro.app.relaunch();
	if (!result.success) {
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		logger.warn(`${LOG_CONTEXT} Relaunch refused`, undefined, { error: result.error });
		return {
			ok: false,
			stage: 'relaunch',
			message: refusalMessage(result.error ?? 'Could not relaunch Maestro.', discarded),
		};
	}
	return { ok: true };
}

/**
 * Restart into the downloaded update: save the Auto Runs the decision names,
 * then install. Resolves false (and leaves the app running) when the save
 * fails, so no run is lost to a restart it would not come back from.
 */
export async function performAutoUpdateRestart(
	decision: Extract<AutoUpdateRestartDecision, { action: 'restart' }>
): Promise<boolean> {
	const result = await performDeferredRestart('update', decision);
	return result.ok;
}
