/**
 * The Auto Run programme's actions: open it, save it as an image, finish the
 * tasks a run left, and draw it for the CLI.
 *
 * Every way in lands here. The finished notice's "View programme" (a
 * `ToastClickAction`), the History entry's button, the palette command and its
 * hotkey all call `openAutoRunProgramme()`; the modal's buttons call
 * `saveAutoRunProgrammeImage()` and `finishProgrammeTasks()`; and
 * `maestro-cli autorun programme --output` reaches `renderAutoRunProgrammeImage()`
 * through `runRemoteAutoRunProgrammeCommand()`. The data is always the run's own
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
} from '../../shared/autoRunProgrammeCommands';
import { readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import { normalizeRootRelativePath } from '../../shared/pathContainment';
import { isSameDirectory } from '../../shared/sameDirectory';
import type { HistoryEntry } from '../../shared/types';
import { renderAutoRunProgrammeImage } from '../components/AutoRunProgramme/programmeImage';
import { DEFAULT_BATCH_PROMPT } from '../hooks/batch/batchUtils';
import { useModalStore } from '../stores/modalStore';
import { notifyToast } from '../stores/notificationStore';
import { selectActiveSession, useSessionStore } from '../stores/sessionStore';
import { useBatchStore } from '../stores/batchStore';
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
	return entry ? buildAutoRunProgramme(entry, entries) : null;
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
	useModalStore.getState().openModal('autoRunProgramme', { programme });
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
	const programme = buildAutoRunProgramme(entry, runEntries);
	if (!programme) return false;
	useModalStore.getState().openModal('autoRunProgramme', { programme });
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
			useModalStore.getState().openModal('autoRunProgramme', { programme });
			return true;
		}
	}
	return openAutoRunProgramme({});
}

/** "Save as image": the same native save path the achievement card uses. */
export async function saveAutoRunProgrammeImage(programme: AutoRunProgramme): Promise<void> {
	try {
		const dataUrl = await renderAutoRunProgrammeImage(programme);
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
 * from the modal, and runs each document once.
 */
export async function finishProgrammeTasks(programme: AutoRunProgramme): Promise<boolean> {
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
	await launch(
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
	);
	return true;
}

/** `maestro-cli autorun programme --output`: draw one run's programme for the CLI. */
export async function runRemoteAutoRunProgrammeCommand(
	request: ProgrammeCommandRequest
): Promise<ProgrammeCommandResult> {
	const programme = await loadAutoRunProgramme({
		sessionId: request.sessionId,
		entryId: request.entryId,
	});
	if (!programme) {
		return { success: false, error: `No Auto Run programme for run ${request.entryId}` };
	}
	return { success: true, dataUrl: await renderAutoRunProgrammeImage(programme) };
}
