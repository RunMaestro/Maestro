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
import { logger } from '../utils/logger';
import { autoRunActiveElapsedMs } from '../hooks/batch/useTimeTracking';
import { saveAutoRunsForRestart, selectResumableAutoRunIds } from './autoRunRestartResume';
import { flushSessionsBeforeQuit } from './confirmQuit';
import type { RestartPendingMode } from '../stores/restartPendingStore';
import {
	decideAutoUpdateRestart,
	projectAutoRunRemaining,
	type AutoUpdateRestartDecision,
	type AutoUpdateRestartInput,
} from '../../shared/autoUpdatePolicy';
import { compareVersions } from '../../shared/pathUtils';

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
export function buildAutoUpdateRestartInput(now: number = Date.now()): AutoUpdateRestartInput {
	const { batchRunStates } = useBatchStore.getState();
	const sessionState = useSessionStore.getState();
	const resumable = new Set(selectResumableAutoRunIds(batchRunStates));
	const running = Object.entries(batchRunStates).filter(([, state]) => state.isRunning);
	const runningIds = new Set(running.map(([sessionId]) => sessionId));

	const runs = running.map(([sessionId, state]) => ({
		sessionId,
		resumable: resumable.has(sessionId),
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

/** Decide, from the live state, whether the downloaded update may restart now. */
export async function evaluateAutoUpdateRestart(
	now: number = Date.now()
): Promise<AutoUpdateRestartDecision> {
	const input = buildAutoUpdateRestartInput(now);
	if (!input.interactiveWork && (await isCueRunActive())) {
		return { action: 'wait', reason: 'interactive-work', sessionIds: [] };
	}
	return decideAutoUpdateRestart(input);
}

export type DeferredRestartResult =
	| { ok: true }
	| { ok: false; stage: 'save'; error: unknown }
	| { ok: false; stage: 'relaunch'; message: string };

/**
 * Save any Auto Runs the decision names, then either install the downloaded
 * update or relaunch into the build on disk. Returns `{ ok: false }` (and
 * leaves the app running) when saving fails or relaunch is refused, so no run
 * is lost to a restart it would not come back from.
 */
export async function performDeferredRestart(
	mode: RestartPendingMode,
	decision: Extract<AutoUpdateRestartDecision, { action: 'restart' }>
): Promise<DeferredRestartResult> {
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
	}

	if (decision.resumeSessionIds.length > 0) {
		try {
			await saveAutoRunsForRestart('update');
		} catch (error) {
			logger.warn(`${LOG_CONTEXT} Could not save Auto Runs; ${mode} restart postponed`, undefined, {
				error: String(error),
			});
			return { ok: false, stage: 'save', error };
		}
	}

	if (mode === 'update') {
		logger.info(`${LOG_CONTEXT} Restarting into the downloaded update`, undefined, {
			resumedAutoRuns: decision.resumeSessionIds,
		});
		await window.maestro.updates.install();
		return { ok: true };
	}

	logger.info(`${LOG_CONTEXT} Relaunching into installed build`, undefined, {
		resumedAutoRuns: decision.resumeSessionIds,
	});
	await flushSessionsBeforeQuit();
	const result = await window.maestro.app.relaunch();
	if (!result.success) {
		logger.warn(`${LOG_CONTEXT} Relaunch refused`, undefined, { error: result.error });
		return {
			ok: false,
			stage: 'relaunch',
			message: result.error ?? 'Could not relaunch Maestro.',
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
