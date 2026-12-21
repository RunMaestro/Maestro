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
import { heldStoredDraftId, useFeedbackDraftStore } from '../stores/feedbackDraftStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import { selectHasAnyRunnableQueuedWork, useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { getBusyGroupChatIds } from '../utils/groupChatStatus';
import { getActiveTerminalTasks } from '../utils/collectActiveOperations';
import { generateId } from '../utils/ids';
import { logger } from '../utils/logger';
import { autoRunActiveElapsedMs } from '../hooks/batch/useTimeTracking';
import {
	autoRunCursorsMatch,
	getLiveAutoRunCursor,
	getTrackedAutoRunId,
	saveAutoRunsForRestart,
	selectResumableAutoRunIds,
	type AutoRunResumeCursor,
} from './autoRunRestartResume';
import { flushSessionsBeforeQuit } from './confirmQuit';
import { hasActiveShellCommands } from './shellCommand';
import type { RestartPendingMode } from '../stores/restartPendingStore';
import {
	decideAutoUpdateRestart,
	projectAutoRunRemaining,
	type AutoUpdateRestartDecision,
	type AutoUpdateRestartInput,
} from '../../shared/autoUpdatePolicy';
import { compareVersions } from '../../shared/pathUtils';
import { ipcErrorMessage } from '../../shared/serializeError';
import {
	FEEDBACK_RESTART_DRAFT_PAUSE_MS,
	type FeedbackRestartDraftCheckResult,
	type FeedbackRestartDraftHoldReason,
	type FeedbackRestartDraftReply,
	type FeedbackRestartDraftSaveResult,
} from '../../shared/feedback';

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
		hasBusyGroupChat ||
		hasActiveShellCommands();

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
	options?: { allowAutoRunResume?: boolean; skipAutoRunWait?: boolean }
): Promise<AutoUpdateRestartDecision> {
	// Run async main-process checks BEFORE reading the renderer snapshot so a
	// turn or group chat that starts while an IPC is in flight is never missed.
	if ((await isCueRunActive()) || (await hasActiveTerminalWork())) {
		return { action: 'wait', reason: 'interactive-work', sessionIds: [] };
	}
	const input = buildAutoUpdateRestartInput(now, options);
	return decideAutoUpdateRestart(input, { skipAutoRunWait: options?.skipAutoRunWait });
}

export type DeferredRestartResult =
	| { ok: true }
	| { ok: false; stage: 'cancelled' }
	| {
			ok: false;
			stage: 'busy';
			decision: AutoUpdateRestartDecision;
			reason?: string;
			/** True when running work caused the refusal, which a forced restart can override. */
			work?: boolean;
	  }
	| { ok: false; stage: 'draft'; message: string }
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
	/** Downloaded update version approved by the watcher (for `mode === 'update'`). */
	expectedVersion?: string;
	/** Skip idle/busy checks (for explicit force restarts) while still saving drafts and checkpoints. */
	force?: boolean;
	/** Skip the finishing-soon wait window (for explicit "Restart and Resume" clicks) while still blocking on interactive work. */
	skipAutoRunWait?: boolean;
	/** Override for idle re-evaluation right before commit (for tests). */
	reEvaluate?: () => Promise<AutoUpdateRestartDecision>;
}

/**
 * Save any open Feedback draft before a restart commits. A no-op when the
 * Feedback editor is empty; an editor with nothing it has not written leaves
 * the stored copy as it is, writing its own back only if the draft limit
 * dropped it; and a draft another window saved over meanwhile is kept, with
 * this one saved beside it (see `saveActiveDraftForRestart`). Returns
 * `{ ok: false, message }` if the save fails so the caller keeps Maestro open
 * instead of discarding the user's draft.
 */
export async function saveActiveFeedbackDraftForRestart(): Promise<
	{ ok: true; revision: number } | { ok: false; message: string }
> {
	const store = useFeedbackDraftStore.getState();
	const revision = store.draftRevision;
	if (!store.activeDraft) return { ok: true, revision };
	const saved = await store.saveActiveDraftForRestart();
	if (!saved) {
		return {
			ok: false,
			message:
				useFeedbackDraftStore.getState().saveError ??
				'Could not save your Feedback draft before restarting.',
		};
	}
	return { ok: true, revision };
}

/**
 * Answer main when a restart started in another window reaches this window's
 * Feedback draft: `save` saves it the way the starting window saves its own;
 * `check` pauses the Feedback editor and reports the draft revision, so main
 * can tell whether the draft changed after that save, knowing it cannot change
 * again before the restart commits, plus the stored draft the editor holds
 * and whether a reply or image is still on its way into it; `release` lifts
 * the pause for a restart that is not going ahead. Installed once per app
 * window; returns the unsubscribe.
 */
export function installFeedbackDraftRestartResponder(): () => void {
	return window.maestro.feedback.drafts.onRestartRequest(async (request, responseChannel) => {
		let reply: FeedbackRestartDraftReply;
		if (request === 'save') {
			const saved = await saveActiveFeedbackDraftForRestart();
			reply = saved.ok
				? {
						ok: true,
						revision: saved.revision,
						hasDraft: useFeedbackDraftStore.getState().activeDraft !== null,
					}
				: { ok: false, error: saved.message };
		} else {
			const store = useFeedbackDraftStore.getState();
			// Paused in the same call as the revision is read, so nothing can
			// change the draft between the answer and the pause.
			if (request === 'check') store.pauseForRestart(FEEDBACK_RESTART_DRAFT_PAUSE_MS);
			else store.releaseRestartPause();
			const state = useFeedbackDraftStore.getState();
			reply = {
				ok: true,
				revision: state.draftRevision,
				hasDraft: state.activeDraft !== null,
				// The pause stops typing, not a reply or image already on its way,
				// and the stored draft this editor holds must still be on disk.
				draftId: heldStoredDraftId(state),
				busy: state.draftWorkPending,
			};
		}
		window.maestro.feedback.drafts.sendRestartResponse(responseChannel, reply);
	});
}

/** What a restart held by another window's Feedback draft tells the user. */
const OTHER_WINDOW_DRAFT_MESSAGE: Record<FeedbackRestartDraftHoldReason, string> = {
	'save-failed':
		'Could not save the Feedback draft open in another Maestro window. Save it there, then try again.',
	'no-answer': 'Another Maestro window did not respond about its Feedback draft. Try again.',
};

/** A Feedback draft that a reply or image is still on its way into. */
const OWN_DRAFT_BUSY_MESSAGE =
	'Your Feedback draft is still receiving a reply or an image. Try again once it finishes.';
const OTHER_WINDOW_DRAFT_BUSY_MESSAGE =
	'The Feedback draft in another Maestro window is still receiving a reply or an image. Try again once it finishes.';

/**
 * A Feedback draft open in an editor that is no longer stored: the draft limit
 * dropped it when another save added a draft. The next attempt saves it again.
 */
const DRAFT_MISSING_MESSAGE =
	'A Feedback draft open in Maestro was no longer saved. Try again to save it before restarting.';

/**
 * How long before the other windows' Feedback editor pauses run out the
 * restart stops counting on them: past this it holds instead of committing.
 */
const OTHER_WINDOW_PAUSE_MARGIN_MS = 5_000;

/** A restart that took so long to get ready that those pauses may have ended. */
const OTHER_WINDOW_PAUSE_EXPIRED_MESSAGE =
	'The restart took too long to get ready, so the other windows are no longer held. Try again.';

/**
 * Have every other app window save its open Feedback draft. Never throws: a
 * call that fails holds the restart as a window that did not answer would.
 */
async function saveOtherWindowFeedbackDrafts(): Promise<FeedbackRestartDraftSaveResult> {
	try {
		return await window.maestro.feedback.drafts.saveOpenForRestart();
	} catch (error) {
		logger.warn(`${LOG_CONTEXT} Could not ask other windows to save Feedback drafts`, undefined, {
			error: String(error),
		});
		return { ok: false, reason: 'no-answer' };
	}
}

/**
 * Whether any other window's Feedback draft changed since
 * {@link saveOtherWindowFeedbackDrafts}. Never throws: a call that fails counts
 * as a window that did not answer.
 */
async function checkOtherWindowFeedbackDrafts(
	savedRevisions: Record<string, number>,
	ownDraftId: string | null
): Promise<FeedbackRestartDraftCheckResult> {
	try {
		return await window.maestro.feedback.drafts.checkOpenForRestart(savedRevisions, ownDraftId);
	} catch (error) {
		logger.warn(`${LOG_CONTEXT} Could not check other windows' Feedback drafts`, undefined, {
			error: String(error),
		});
		return 'no-answer';
	}
}

/**
 * Lift the pause a check put on the other windows' Feedback editors. Never
 * throws: a window it does not reach lifts the pause on its own when it runs
 * out.
 */
async function releaseOtherWindowFeedbackDrafts(): Promise<void> {
	try {
		await window.maestro.feedback.drafts.releaseOpenForRestart();
	} catch (error) {
		logger.warn(`${LOG_CONTEXT} Could not release other windows' Feedback drafts`, undefined, {
			error: String(error),
		});
	}
}

/**
 * A restart a Feedback draft holds back. One the user forced stops and says
 * why; an unattended one returns to waiting and tries again, carrying the
 * reason for the Update dialog to show.
 */
function feedbackDraftHold(force: boolean, message: string): DeferredRestartResult {
	if (force) return { ok: false, stage: 'draft', message };
	return {
		ok: false,
		stage: 'busy',
		decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
		reason: message,
	};
}

/**
 * A restart held because a Feedback draft changed while it prepared. One the
 * user forced stops and says so; an unattended one returns to waiting.
 */
function feedbackDraftChangedHold(force: boolean): DeferredRestartResult {
	if (force) {
		return {
			ok: false,
			stage: 'draft',
			message: 'Your Feedback draft changed while preparing to restart. Try again.',
		};
	}
	return {
		ok: false,
		stage: 'busy',
		decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
	};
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

function savedRunsStillMatchLive(runs: Map<string, AutoRunResumeCursor>): boolean {
	for (const [sessionId, savedCursor] of runs) {
		const currentCursor = getLiveAutoRunCursor(sessionId);
		if (!currentCursor || !autoRunCursorsMatch(savedCursor, currentCursor)) {
			return false;
		}
	}
	return true;
}

/** Each running Auto Run's session, mapped to its per-launch run id. */
function snapshotRunningAutoRuns(): Map<string, string | undefined> {
	return new Map(
		Object.entries(useBatchStore.getState().batchRunStates)
			.filter(([, state]) => state.isRunning)
			.map(([sessionId]) => [sessionId, getTrackedAutoRunId(sessionId)])
	);
}

/**
 * Whether an Auto Run is running now that was not running in `before`, or
 * that replaced the run a session had then. A forced restart saves only the
 * runs it was asked to save, so a run that started after the click would be
 * cut off with no checkpoint.
 */
function autoRunStartedSince(before: Map<string, string | undefined>): boolean {
	for (const [sessionId, runId] of snapshotRunningAutoRuns()) {
		if (!before.has(sessionId) || before.get(sessionId) !== runId) return true;
	}
	return false;
}

function decisionMatchesSavedRuns(
	decision: AutoUpdateRestartDecision,
	savedRuns: Map<string, AutoRunResumeCursor>
): decision is Extract<AutoUpdateRestartDecision, { action: 'restart' }> {
	if (decision.action !== 'restart') return false;
	for (const sessionId of decision.resumeSessionIds) {
		const savedCursor = savedRuns.get(sessionId);
		const currentCursor = getLiveAutoRunCursor(sessionId);
		if (!savedCursor || !currentCursor || !autoRunCursorsMatch(savedCursor, currentCursor)) {
			return false;
		}
	}
	return true;
}

/**
 * Exact-equality check against the runs and cursors that were committed to
 * disk. Unlike `decisionMatchesSavedRuns`, a run that finished and dropped out
 * during the commit await, or advanced to a different document/loop/working
 * copy/goal iteration, returns false so its committed checkpoint is discarded
 * instead of resuming a finished or stale run on the next launch.
 */
function decisionEqualsCommittedRuns(
	decision: AutoUpdateRestartDecision,
	committedRuns: Map<string, AutoRunResumeCursor>
): decision is Extract<AutoUpdateRestartDecision, { action: 'restart' }> {
	if (decision.action !== 'restart') return false;
	if (decision.resumeSessionIds.length !== committedRuns.size) return false;
	return decisionMatchesSavedRuns(decision, committedRuns);
}

/**
 * Module-level mutual-exclusion guard shared by every restart path in this
 * renderer (`useAutoInstallUpdates`, `useRestartWhenIdle`, and the update
 * dialog's immediate restart). Prevents overlapping attempts from overwriting
 * each other's per-session Auto Run checkpoints on disk.
 */
let restartAttemptInFlight = false;

export async function runExclusiveRestartAttempt<T>(
	fn: () => Promise<T>
): Promise<{ acquired: true; value: T } | { acquired: false }> {
	if (restartAttemptInFlight) {
		return { acquired: false };
	}
	restartAttemptInFlight = true;
	try {
		return { acquired: true, value: await fn() };
	} finally {
		restartAttemptInFlight = false;
	}
}

/**
 * Save any Auto Runs the decision names, then either install the downloaded
 * update or relaunch into the build on disk. Returns `{ ok: false }` (and
 * leaves the app running) when another restart attempt is already in flight,
 * canceled, busy, saving/checkpointing fails, or install/relaunch is refused,
 * so no run is lost to a restart it would not come back from.
 */
export async function performDeferredRestart(
	mode: RestartPendingMode,
	decision: Extract<AutoUpdateRestartDecision, { action: 'restart' }>,
	options?: DeferredRestartOptions
): Promise<DeferredRestartResult> {
	const attempt = await runExclusiveRestartAttempt(async () => {
		const pause: OtherWindowPause = { requested: false };
		let result: DeferredRestartResult | undefined;
		try {
			result = await performDeferredRestartExclusive(mode, decision, options, pause);
			return result;
		} finally {
			// Once the other windows' Feedback editors are paused, every way out
			// but the commit lifts the pause.
			if (pause.requested && !result?.ok) await releaseOtherWindowFeedbackDrafts();
		}
	});
	if (!attempt.acquired) {
		return {
			ok: false,
			stage: 'busy',
			decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
		};
	}
	return attempt.value;
}

/** Whether a restart attempt has paused the other windows' Feedback editors. */
interface OtherWindowPause {
	requested: boolean;
}

async function performDeferredRestartExclusive(
	mode: RestartPendingMode,
	decision: Extract<AutoUpdateRestartDecision, { action: 'restart' }>,
	options: DeferredRestartOptions | undefined,
	pause: OtherWindowPause
): Promise<DeferredRestartResult> {
	const attemptId = generateId();
	const runningAtStart = snapshotRunningAutoRuns();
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

	const force = options?.force === true;

	// A reply or image still on its way into this window's Feedback draft
	// would land after the save, and the restart would lose it. Wait for it
	// here, before the other windows are asked to save or paused for nothing.
	if (useFeedbackDraftStore.getState().draftWorkPending) {
		logger.info(
			`${LOG_CONTEXT} Feedback draft is still receiving a reply or image; ${mode} restart postponed`
		);
		return feedbackDraftHold(force, OWN_DRAFT_BUSY_MESSAGE);
	}

	// Save every window's live Feedback draft before touching checkpoints or
	// quitting so a deferred restart never discards an unsaved draft. This
	// window saves its own; main asks each other app window to save its own.
	const draftResult = await saveActiveFeedbackDraftForRestart();
	if (!draftResult.ok) {
		logger.warn(
			`${LOG_CONTEXT} Could not save Feedback draft; ${mode} restart postponed`,
			undefined,
			{
				message: draftResult.message,
			}
		);
		return { ok: false, stage: 'draft', message: draftResult.message };
	}
	const savedDraftRevision = draftResult.revision;
	if (options?.isCancelled?.()) {
		return { ok: false, stage: 'cancelled' };
	}
	const otherDrafts = await saveOtherWindowFeedbackDrafts();
	if (!otherDrafts.ok) {
		logger.warn(
			`${LOG_CONTEXT} Could not save a Feedback draft in another window; ${mode} restart postponed`,
			undefined,
			{ reason: otherDrafts.reason }
		);
		return feedbackDraftHold(force, OTHER_WINDOW_DRAFT_MESSAGE[otherDrafts.reason]);
	}
	if (options?.isCancelled?.()) {
		return { ok: false, stage: 'cancelled' };
	}

	let savedAutoRuns = false;
	const savedRuns = new Map<string, AutoRunResumeCursor>();
	if (decision.resumeSessionIds.length > 0) {
		for (const sessionId of decision.resumeSessionIds) {
			const cursor = getLiveAutoRunCursor(sessionId);
			if (cursor) savedRuns.set(sessionId, cursor);
		}
		try {
			const savedCount = await saveAutoRunsForRestart('update', { attemptId, committed: false });
			savedAutoRuns = savedCount > 0;
		} catch (error) {
			logger.warn(`${LOG_CONTEXT} Could not save Auto Runs; ${mode} restart postponed`, undefined, {
				error: String(error),
			});
			return { ok: false, stage: 'save', error };
		}
		if (options?.isCancelled?.()) {
			const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
			if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
			return { ok: false, stage: 'cancelled' };
		}
	}

	// Both modes save the debounced sessions before the point of no return. An
	// update install quits through main's install path, which never asks this
	// window to save, so without this a change from the last couple of seconds
	// was lost; Restart When Idle reaches that path with no one watching.
	const flush = await flushSessionsBeforeQuit(
		mode === 'relaunch' ? { restartPrep: true } : { armQuitDeadline: false }
	);
	if (!flush.ok) {
		disarmQuitSave();
		await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		logger.warn(`${LOG_CONTEXT} Could not flush sessions; ${mode} restart postponed`, undefined, {
			error: String(flush.error),
		});
		return { ok: false, stage: 'flush', error: flush.error };
	}
	if (mode === 'relaunch') {
		// Switch main from the forced-quit save timeout to an abort-only prep
		// deadline so slow post-flush Cue/terminal checks cannot close Maestro
		// without relaunching.
		window.maestro.app.restartPrepPending?.();
	}

	if (options?.isCancelled?.()) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		return { ok: false, stage: 'cancelled' };
	}

	// Re-evaluate idle state for BOTH update and relaunch after async saves/flushes
	// unless this is an explicit force restart from the dialog.
	let latestDecision: AutoUpdateRestartDecision = decision;
	if (!force) {
		const reEvaluate =
			options?.reEvaluate ??
			(() =>
				evaluateAutoUpdateRestart(undefined, {
					allowAutoRunResume: options?.allowAutoRunResume,
					skipAutoRunWait: options?.skipAutoRunWait,
				}));
		latestDecision = await reEvaluate();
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
			return {
				ok: false,
				stage: 'busy',
				decision: latestDecision,
				...(latestDecision.action === 'wait' && { work: true }),
			};
		}
	} else if (!savedRunsStillMatchLive(savedRuns) || autoRunStartedSince(runningAtStart)) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		logger.info(`${LOG_CONTEXT} An Auto Run changed or started during forced save; aborting`);
		return {
			ok: false,
			stage: 'busy',
			decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
		};
	}

	// Reconcile and commit this attempt's checkpoints: any run that finished during
	// the save/flush drops out of activeRunIds and is removed from disk.
	const committedRuns = new Map<string, AutoRunResumeCursor>();
	if (savedAutoRuns) {
		const activeRunIds: string[] = [];
		for (const sessionId of latestDecision.resumeSessionIds) {
			const cursor = savedRuns.get(sessionId);
			if (cursor) {
				committedRuns.set(sessionId, cursor);
				activeRunIds.push(cursor.runId);
			}
		}
		let promotedRunIds: string[] | undefined;
		try {
			promotedRunIds = await window.maestro.autorun.commitRestartResume?.(attemptId, activeRunIds);
		} catch (error) {
			disarmQuitSave();
			await discardAttemptCheckpoints(attemptId, savedAutoRuns);
			logger.warn(`${LOG_CONTEXT} Could not commit Auto Run checkpoints`, undefined, {
				attemptId,
				error: String(error),
			});
			return { ok: false, stage: 'checkpoint', error };
		}
		if (Array.isArray(promotedRunIds)) {
			const promotedSet = new Set(promotedRunIds);
			const allPromoted = activeRunIds.every((id) => promotedSet.has(id));
			if (!allPromoted) {
				disarmQuitSave();
				const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
				if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
				logger.warn(
					`${LOG_CONTEXT} Not all Auto Run checkpoints were promoted; returning to waiting`,
					undefined,
					{ attemptId, activeRunIds, promotedRunIds }
				);
				return {
					ok: false,
					stage: 'busy',
					decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
				};
			}
		}
	}

	if (options?.isCancelled?.()) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		return { ok: false, stage: 'cancelled' };
	}

	// Order: the other windows' draft check, then the terminal and Cue check as
	// the last await. Answering pauses each window's Feedback editor, and a
	// window with a reply or image still on its way into its draft holds the
	// restart, so a draft that has not changed by now cannot change before the
	// commit. The same check confirms every draft an editor holds, this
	// window's included, is still stored: another window's save can trim one
	// out at the draft limit. A shell command started during an await after
	// the terminal check would be seen by no later check and killed by the
	// restart, so that check stays last. The pauses run out on their own, so
	// the commit below also checks they still hold, on the monotonic clock
	// their timers run on: a wall clock set back would hide that they ended.
	pause.requested = true;
	const pauseDeadline =
		performance.now() + FEEDBACK_RESTART_DRAFT_PAUSE_MS - OTHER_WINDOW_PAUSE_MARGIN_MS;
	const otherDraftsCheck = await checkOtherWindowFeedbackDrafts(
		otherDrafts.revisions,
		heldStoredDraftId(useFeedbackDraftStore.getState())
	);
	if (otherDraftsCheck !== 'unchanged') {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		switch (otherDraftsCheck) {
			case 'no-answer':
				logger.info(
					`${LOG_CONTEXT} Another window did not confirm its Feedback draft; returning to waiting`
				);
				return feedbackDraftHold(force, OTHER_WINDOW_DRAFT_MESSAGE['no-answer']);
			case 'busy':
				logger.info(
					`${LOG_CONTEXT} Another window's Feedback draft is still receiving a reply or image; returning to waiting`
				);
				return feedbackDraftHold(force, OTHER_WINDOW_DRAFT_BUSY_MESSAGE);
			case 'missing':
				logger.info(
					`${LOG_CONTEXT} An open Feedback draft is no longer stored; returning to waiting`
				);
				return feedbackDraftHold(force, DRAFT_MISSING_MESSAGE);
			case 'changed':
				logger.info(
					`${LOG_CONTEXT} Feedback draft edited during preparation; returning to waiting`
				);
				return feedbackDraftChangedHold(force);
		}
	}

	// Re-check Cue and terminal work on EVERY path (both with and without saved
	// Auto Runs) right before the final synchronous check, catching commands
	// started during the commit await or while another terminal was scanning.
	if (!force && ((await isCueRunActive()) || (await hasActiveTerminalWork()))) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		const waitDecision: AutoUpdateRestartDecision = {
			action: 'wait',
			reason: 'interactive-work',
			sessionIds: [],
		};
		logger.info(`${LOG_CONTEXT} Terminal or Cue work started before commit; returning to waiting`);
		return { ok: false, stage: 'busy', decision: waitDecision, work: true };
	}

	// Final synchronous check with zero awaits between decision and IPC call.
	if (options?.isCancelled?.()) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		return { ok: false, stage: 'cancelled' };
	}
	if (useFeedbackDraftStore.getState().draftWorkPending) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		logger.info(
			`${LOG_CONTEXT} Feedback draft started receiving a reply or image during preparation; returning to waiting`
		);
		return feedbackDraftHold(force, OWN_DRAFT_BUSY_MESSAGE);
	}
	if (useFeedbackDraftStore.getState().draftRevision !== savedDraftRevision) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		logger.info(`${LOG_CONTEXT} Feedback draft edited during preparation; returning to waiting`);
		return feedbackDraftChangedHold(force);
	}
	if (performance.now() >= pauseDeadline) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		logger.info(
			`${LOG_CONTEXT} Other windows' Feedback pauses may have ended; returning to waiting`
		);
		return feedbackDraftHold(force, OTHER_WINDOW_PAUSE_EXPIRED_MESSAGE);
	}
	if (!force) {
		const syncDecision = decideAutoUpdateRestart(
			buildAutoUpdateRestartInput(undefined, { allowAutoRunResume: options?.allowAutoRunResume }),
			{ skipAutoRunWait: options?.skipAutoRunWait }
		);
		if (!decisionEqualsCommittedRuns(syncDecision, committedRuns)) {
			disarmQuitSave();
			const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
			if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
			logger.info(
				`${LOG_CONTEXT} Active runs changed during commit; returning to waiting`,
				undefined,
				{
					syncDecision,
				}
			);
			return {
				ok: false,
				stage: 'busy',
				decision: syncDecision,
				...(syncDecision.action === 'wait' && { work: true }),
			};
		}
	} else if (!savedRunsStillMatchLive(committedRuns) || autoRunStartedSince(runningAtStart)) {
		disarmQuitSave();
		const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
		if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
		logger.info(`${LOG_CONTEXT} An Auto Run changed or started during forced commit; aborting`);
		return {
			ok: false,
			stage: 'busy',
			decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
		};
	}

	if (mode === 'update') {
		logger.info(`${LOG_CONTEXT} Restarting into the downloaded update`, undefined, {
			resumedAutoRuns: latestDecision.resumeSessionIds,
		});
		// Point of no return: updates.install() quits and installs the update.
		options?.onCommit?.();
		const installResult = await window.maestro.updates.install({
			requireCueIdle: !force,
			attemptId,
			...(options?.expectedVersion && { expectedVersion: options.expectedVersion }),
		});
		if (installResult && installResult.accepted === false) {
			const discarded = await discardAttemptCheckpoints(attemptId, savedAutoRuns);
			if (installResult.busy) {
				if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
				logger.info(
					`${LOG_CONTEXT} Update install deferred: ${installResult.error ?? 'main busy'}`
				);
				return {
					ok: false,
					stage: 'busy',
					decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
					...(installResult.error && { reason: installResult.error }),
					...(installResult.work && { work: true }),
				};
			}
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
		if (result.busy) {
			if (!discarded.ok) return { ok: false, stage: 'checkpoint', error: discarded.error };
			logger.info(`${LOG_CONTEXT} Relaunch deferred: active Cue run in main`);
			return {
				ok: false,
				stage: 'busy',
				decision: { action: 'wait', reason: 'interactive-work', sessionIds: [] },
				...(result.error && { reason: result.error }),
				...(result.work && { work: true }),
			};
		}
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
	decision: Extract<AutoUpdateRestartDecision, { action: 'restart' }>,
	options?: { expectedVersion?: string }
): Promise<boolean> {
	const result = await performDeferredRestart('update', decision, {
		expectedVersion: options?.expectedVersion,
	});
	return result.ok;
}
