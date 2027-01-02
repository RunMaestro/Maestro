/**
 * The Auto Run programme's actions: queue it, open it, step through the
 * queue, dismiss, save it as an image, finish the tasks a run left, and answer
 * the CLI.
 *
 * Every way in lands here. A run's end queues its review
 * (`queueAutoRunReview()`, from the finished notice) and marks its agent as
 * waiting; `useAutoRunReviewAutoOpen()` opens it
 * (`openPendingAutoRunReview()`) once that agent is the active one and the user
 * is not typing, dictating, or in another modal. The review shows one agent's
 * runs at a time (see `src/shared/autoRunReviewQueue.ts`). The finished notice's "View programme" (a `ToastClickAction`), the History
 * entry's button, the palette command and its hotkey all open the queue on
 * their run (`showAutoRunReview()`); the modal's buttons call
 * `stepAutoRunReview()`, `closeAutoRunReview()`, `saveAutoRunProgrammeImage()`
 * and `finishProgrammeTasks()`; and `maestro-cli autorun programme` reaches the
 * image and the queue, and dismisses from it (`dismissAutoRunReview()`,
 * `dismissAllAutoRunReviews()`), through `runRemoteAutoRunProgrammeCommand()`. The data is always the run's own
 * History entry (`HistoryEntry.autoRunProgramme`), built by
 * `buildAutoRunProgramme()` in shared code the CLI also uses.
 */

import {
	buildAutoRunProgramme,
	findLatestProgrammeEntry,
	programmeImageFileName,
	type AutoRunProgramme,
} from '../../shared/autoRunProgramme';
import type {
	ProgrammeCommandRequest,
	ProgrammeCommandResult,
	ProgrammeQueueSnapshot,
} from '../../shared/autoRunProgrammeCommands';
import {
	agentReviews,
	currentReview,
	reviewCounterText,
	type AutoRunReview,
	type ReviewStep,
} from '../../shared/autoRunReviewQueue';
import { readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import { normalizeRootRelativePath } from '../../shared/pathContainment';
import { isSameDirectory } from '../../shared/sameDirectory';
import type { HistoryEntry } from '../../shared/types';
import { renderAutoRunProgrammeImage } from '../components/AutoRunProgramme/programmeImage';
import type { ProgrammeStock } from '../components/AutoRunProgramme/programmeStyle';
import { DEFAULT_BATCH_PROMPT } from '../hooks/batch/batchUtils';
import { useAutoRunReviewStore } from '../stores/autoRunReviewStore';
import { useModalStore } from '../stores/modalStore';
import { notifyToast } from '../stores/notificationStore';
import { selectActiveSession, useSessionStore } from '../stores/sessionStore';
import { useBatchStore } from '../stores/batchStore';
import { useSettingsStore } from '../stores/settingsStore';
import { generateId } from '../utils/ids';
import { saveImageDataUrlToDisk } from '../utils/imageExport';
import { captureException } from '../utils/sentry';
import { getAutoRunLauncher } from './batchResumer';

async function readHistory(sessionId?: string): Promise<HistoryEntry[]> {
	const entries = (await window.maestro.history.getAll(undefined, sessionId)) as
		| HistoryEntry[]
		| undefined;
	return Array.isArray(entries) ? entries : [];
}

/** The agent's Left Bar name, for a run whose record kept none. */
function agentNameOf(sessionId: string | undefined): string | undefined {
	if (!sessionId) return undefined;
	return useSessionStore.getState().sessions.find((session) => session.id === sessionId)?.name;
}

/**
 * Find one run's programme. With an `entryId`, that run; without one, the
 * newest run that has a programme, for `sessionId` when given.
 */
export async function loadAutoRunProgramme(target: {
	sessionId?: string;
	entryId?: string;
}): Promise<AutoRunProgramme | null> {
	const entries = await readHistory(target.sessionId);
	const entry = target.entryId
		? entries.find((candidate) => candidate.id === target.entryId)
		: findLatestProgrammeEntry(entries);
	if (!entry) return null;
	return buildAutoRunProgramme(entry, entries, {
		agentName: agentNameOf(entry.sessionId ?? target.sessionId),
	});
}

/** The queue entry for a built programme. */
function reviewOf(
	programme: AutoRunProgramme,
	sessionId?: string,
	transient?: boolean
): AutoRunReview {
	const owner = programme.sessionId ?? sessionId;
	return {
		entryId: programme.entryId,
		...(owner ? { sessionId: owner } : {}),
		finishedAt: programme.finishedAt,
		...(transient ? { transient: true } : {}),
	};
}

/** The agent whose runs the open review shows, or `null` when it is closed. */
function shownAgent(): { sessionId: string | undefined } | null {
	if (!useModalStore.getState().isOpen('autoRunProgramme')) return null;
	const current = currentReview(useAutoRunReviewStore.getState().queue);
	return current ? { sessionId: current.sessionId } : null;
}

/**
 * Show one run's programme: the queue opens on it. Any agent's run can be
 * shown this way; the review then steps through that agent's runs. A run its
 * completion did not queue (an older History row) joins for this viewing only.
 * A modal already open moves to this run, since the user asked for it.
 */
export function showAutoRunReview(programme: AutoRunProgramme, sessionId?: string): void {
	const store = useAutoRunReviewStore.getState();
	const review = reviewOf(programme, sessionId, true);
	store.focus(review, programme);
	if (review.sessionId) store.clearPending(review.sessionId);
	useModalStore.getState().openModal('autoRunProgramme');
}

/**
 * Open one agent's waiting review by itself, on the first of its runs that
 * finished since its review last showed (its later runs are one step away).
 * Called by `useAutoRunReviewAutoOpen()` once that agent is active and the user
 * is free. `false` when the agent has nothing queued.
 */
export function openPendingAutoRunReview(sessionId: string): boolean {
	const store = useAutoRunReviewStore.getState();
	const pendingId = store.pendingAutoOpen[sessionId];
	store.clearPending(sessionId);
	const runs = agentReviews(store.queue, sessionId);
	const target = runs.find((review) => review.entryId === pendingId) ?? runs[0];
	if (!target) return false;
	store.focus(target, store.programmes[target.entryId]);
	useModalStore.getState().openModal('autoRunProgramme');
	return true;
}

/**
 * A run just finished: queue its review and mark its agent as waiting. Nothing
 * opens here: `useAutoRunReviewAutoOpen()` waits until the user is on that
 * agent and not typing, dictating, or in another modal. A review already on
 * screen for the same agent just grows; one on screen for another agent leaves
 * this run waiting. The same completion twice queues it once. The programme is
 * built now, while the run is fresh in History, so the queue can name it; the
 * modal builds it again on demand if this load fails.
 *
 * With `autoRunProgrammeAutoOpen` off ("Don't show these again") the run is not
 * queued at all: nobody would be dismissing the pile. View programme still
 * opens it from its History entry, the finished notice, or the palette.
 */
export function queueAutoRunReview(target: {
	sessionId: string;
	entryId: string;
	finishedAt?: number;
}): void {
	if (!useSettingsStore.getState().autoRunProgrammeAutoOpen) return;
	const store = useAutoRunReviewStore.getState();
	store.enqueue({
		entryId: target.entryId,
		sessionId: target.sessionId,
		finishedAt: target.finishedAt ?? Date.now(),
	});
	if (shownAgent()?.sessionId !== target.sessionId) {
		store.markPending(target.sessionId, target.entryId);
	}
	void loadQueuedReview({ entryId: target.entryId, sessionId: target.sessionId });
}

/** The programme no longer opens by itself: drop every wait, and its Left Bar dot. */
export function stopWaitingAutoRunReviews(): void {
	useAutoRunReviewStore.getState().clearAllPending();
}

/**
 * Build a queued run's programme when the queue has none for it yet. `null`
 * when its History entry is gone or has no programme.
 */
export async function loadQueuedReview(
	review: Pick<AutoRunReview, 'entryId' | 'sessionId'>
): Promise<AutoRunProgramme | null> {
	const cached = useAutoRunReviewStore.getState().programmes[review.entryId];
	if (cached) return cached;
	try {
		const programme = await loadAutoRunProgramme(review);
		if (programme) useAutoRunReviewStore.getState().cacheProgramme(programme);
		return programme;
	} catch (error) {
		captureException(error, { extra: { area: 'autoRunProgramme', action: 'loadQueuedReview' } });
		return null;
	}
}

/** Prev / Next in the open review. */
export function stepAutoRunReview(step: ReviewStep): void {
	useAutoRunReviewStore.getState().step(step);
}

/**
 * Close the modal once the agent it showed (`before`) has no run left: the run
 * now current belongs to another agent, or the queue is empty.
 */
function closeWhenAgentDone(before: { sessionId: string | undefined } | null): void {
	if (!before) return;
	const current = currentReview(useAutoRunReviewStore.getState().queue);
	if (!current || (current.sessionId ?? '') !== (before.sessionId ?? '')) {
		useModalStore.getState().closeModal('autoRunProgramme');
	}
}

/** Dismiss one run's review; the agent's next one shows, and the modal closes after its last. */
export function dismissAutoRunReview(entryId: string): boolean {
	const store = useAutoRunReviewStore.getState();
	const before = shownAgent();
	const queued = store.queue.reviews.some((review) => review.entryId === entryId);
	if (queued) store.dismiss(entryId);
	closeWhenAgentDone(before);
	return queued;
}

/**
 * Dismiss every queued review, or with `scope` every review of one agent. The
 * modal closes when the agent it shows has none left.
 */
export function dismissAllAutoRunReviews(scope?: { sessionId: string | undefined }): void {
	const before = shownAgent();
	useAutoRunReviewStore.getState().dismissAll(scope);
	closeWhenAgentDone(before);
}

/**
 * The modal closed (Escape, the X): the runs of the agent it showed leave the
 * queue, and other agents' runs stay. Each run's History entry still opens it.
 */
export function closeAutoRunReview(): void {
	useAutoRunReviewStore.getState().close();
	useModalStore.getState().closeModal('autoRunProgramme');
}

/** The queue as the CLI reads it: every agent's runs, each named by its agent. */
export function autoRunReviewSnapshot(): ProgrammeQueueSnapshot {
	const { queue, programmes, pendingAutoOpen } = useAutoRunReviewStore.getState();
	const current = currentReview(queue);
	return {
		open: useModalStore.getState().isOpen('autoRunProgramme'),
		counter: reviewCounterText(queue),
		reviews: queue.reviews.map((review) => {
			const programme = programmes[review.entryId];
			const agentName = programme?.agentName ?? agentNameOf(review.sessionId);
			return {
				entryId: review.entryId,
				...(review.sessionId ? { sessionId: review.sessionId } : {}),
				...(agentName ? { agentName } : {}),
				finishedAt: review.finishedAt,
				...(programme ? { title: programme.title } : {}),
				current: review === current,
				waiting: !!review.sessionId && review.sessionId in pendingAutoOpen,
			};
		}),
	};
}

/** Open the programme of one run (or the newest run of one agent). */
export async function openAutoRunProgramme(target: {
	sessionId?: string;
	entryId?: string;
}): Promise<boolean> {
	const programme = await loadAutoRunProgramme(target);
	if (!programme) {
		notifyToast({
			color: 'yellow',
			title: 'No Programme',
			message: target.entryId
				? 'That Auto Run has no programme. Runs from before this version do not record one.'
				: 'No finished Auto Run has a programme yet.',
			flashWhenToastsOff: true,
		});
		return false;
	}
	showAutoRunReview(programme, target.sessionId);
	return true;
}

/**
 * Open the programme of a History entry already in hand (the History panel's
 * button). Built from the row itself, so a mirrored row opens too; the agent's
 * local History, when it has one, only adds the notes of a run that kept none.
 */
export async function openAutoRunProgrammeForEntry(entry: HistoryEntry): Promise<boolean> {
	if (!buildAutoRunProgramme(entry)) return false;
	const runEntries = entry.sessionId
		? await readHistory(entry.sessionId).catch((error: unknown) => {
				captureException(error, { extra: { area: 'autoRunProgramme', action: 'readRunHistory' } });
				return [];
			})
		: [];
	const programme = buildAutoRunProgramme(entry, runEntries, {
		agentName: agentNameOf(entry.sessionId),
	});
	if (!programme) return false;
	showAutoRunReview(programme, entry.sessionId);
	return true;
}

/**
 * "Show last Auto Run programme": the active agent's newest run first, then the
 * newest run of any agent, so the command works from wherever the user is.
 */
export async function openLastAutoRunProgramme(): Promise<boolean> {
	const active = selectActiveSession(useSessionStore.getState());
	if (active) {
		const programme = await loadAutoRunProgramme({ sessionId: active.id });
		if (programme) {
			showAutoRunReview(programme, active.id);
			return true;
		}
	}
	return openAutoRunProgramme({});
}

/** "Save as image", on the stock the modal shows: the same native save path the achievement card uses. */
export async function saveAutoRunProgrammeImage(
	programme: AutoRunProgramme,
	stock: ProgrammeStock
): Promise<void> {
	try {
		const dataUrl = await renderAutoRunProgrammeImage(programme, stock);
		const result = await saveImageDataUrlToDisk(dataUrl, programmeImageFileName(programme));
		if (result.error) {
			notifyToast({ color: 'red', title: 'Could Not Save Image', message: result.error });
			return;
		}
		if (result.saved && result.path) {
			notifyToast({ color: 'green', title: 'Image Saved', message: result.path });
		}
	} catch (error) {
		notifyToast({
			color: 'red',
			title: 'Could Not Save Image',
			message: error instanceof Error ? error.message : String(error),
			flashWhenToastsOff: true,
		});
		captureException(error, { extra: { area: 'autoRunProgramme', action: 'saveImage' } });
	}
}

/** Why "Finish the last task" cannot start right now, or `null` when it can. */
/**
 * The documents "Finish the last task" may launch, as paths inside the Auto Run
 * folder. A programme can come from a History row another machine wrote (a
 * Federation mirror), so its names are untrusted: an absolute name, or one that
 * climbs out of the folder, makes the whole list unusable.
 */
function finishableDocuments(programme: AutoRunProgramme): string[] | null {
	const documents: string[] = [];
	for (const name of programme.remainingDocuments) {
		const normalized = normalizeRootRelativePath(name);
		if (!normalized) return null;
		documents.push(normalized);
	}
	return documents;
}

export function finishProgrammeBlocker(programme: AutoRunProgramme): string | null {
	if (!programme.tasksRemain || programme.remainingDocuments.length === 0) {
		return 'Every task in this run is done.';
	}
	const sessionId = programme.sessionId;
	const session = sessionId
		? useSessionStore.getState().sessions.find((candidate) => candidate.id === sessionId)
		: undefined;
	if (!session) return 'The agent that ran this Auto Run is gone.';
	// A hosted agent's Auto Run runs on its host; launching here would run it on
	// this machine against the host's paths.
	if (readLiftedTo(session.liftedTo)) return 'This agent runs on its host. Finish the run there.';
	if (useBatchStore.getState().batchRunStates[session.id]?.isRunning) {
		return 'This agent is already running an Auto Run.';
	}
	// The run is relaunched in the agent's OWN folder, never a folder the record
	// names: the record may come from another machine.
	if (!session.autoRunFolderPath) return 'This agent has no Auto Run folder.';
	if (programme.folderPath && !isSameDirectory(programme.folderPath, session.autoRunFolderPath)) {
		return 'This run used a different Auto Run folder than the agent has now.';
	}
	if (!finishableDocuments(programme)) {
		return 'This run names a document outside the Auto Run folder.';
	}
	if (!getAutoRunLauncher()) return 'Auto Run cannot start from this window.';
	return null;
}

/**
 * "Finish the last task": start an Auto Run over the documents this run left
 * unchecked tasks in, through the same `startBatchRun` the Auto Run modal's Go
 * button calls. It uses the agent's saved Auto Run prompt, like a run started
 * from the modal, and runs each document once. Returns whether it launched, at
 * once: the launcher's promise lasts until the RUN ends, so it is never awaited.
 */
export function finishProgrammeTasks(programme: AutoRunProgramme): boolean {
	const blocker = finishProgrammeBlocker(programme);
	const launch = getAutoRunLauncher();
	const session = useSessionStore
		.getState()
		.sessions.find((candidate) => candidate.id === programme.sessionId);
	const folderPath = session?.autoRunFolderPath;
	const documents = finishableDocuments(programme);
	if (blocker || !launch || !session || !folderPath || !documents) {
		notifyToast({
			color: 'yellow',
			title: 'Cannot Finish the Run',
			message: blocker ?? 'Auto Run cannot start from this window.',
			flashWhenToastsOff: true,
		});
		return false;
	}
	void launch(
		session.id,
		{
			documents: documents.map((filename) => ({
				id: generateId(),
				filename,
				resetOnCompletion: false,
				isDuplicate: false,
			})),
			prompt: session.batchRunnerPrompt?.trim() || DEFAULT_BATCH_PROMPT,
			loopEnabled: false,
			maxLoops: null,
			playbookName: programme.title,
		},
		folderPath
	).catch((error: unknown) => {
		notifyToast({
			type: 'error',
			title: 'Auto Run failed',
			message: error instanceof Error ? error.message : String(error),
			flashWhenToastsOff: true,
		});
	});
	return true;
}

/**
 * `maestro-cli autorun programme`: draw one run's programme (`--output`), read
 * the review queue (`--queue`), step through it (`--step`), or dismiss from it
 * (`--dismiss`, `--dismiss-all`), through the same functions the modal's
 * buttons call. `stock` is the active theme's, so the PNG matches the modal.
 */
export async function runRemoteAutoRunProgrammeCommand(
	request: ProgrammeCommandRequest,
	stock: ProgrammeStock
): Promise<ProgrammeCommandResult> {
	switch (request.action) {
		case 'render': {
			const programme = await loadAutoRunProgramme({
				sessionId: request.sessionId,
				entryId: request.entryId,
			});
			if (!programme) {
				return { success: false, error: `No Auto Run programme for run ${request.entryId}` };
			}
			return { success: true, dataUrl: await renderAutoRunProgrammeImage(programme, stock) };
		}
		case 'queue':
			return { success: true, queue: autoRunReviewSnapshot() };
		case 'step':
			stepAutoRunReview(request.direction);
			return { success: true, queue: autoRunReviewSnapshot() };
		case 'dismiss':
			if (!dismissAutoRunReview(request.entryId)) {
				return { success: false, error: `Run ${request.entryId} is not in the review queue` };
			}
			return { success: true, queue: autoRunReviewSnapshot() };
		case 'dismiss-all':
			dismissAllAutoRunReviews(request.sessionId ? { sessionId: request.sessionId } : undefined);
			return { success: true, queue: autoRunReviewSnapshot() };
	}
}
