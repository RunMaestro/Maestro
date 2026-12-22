/**
 * The other app windows' Feedback drafts, saved before a restart.
 *
 * Each app window keeps its own Feedback editor in memory, and a restart ends
 * every window. The window that starts the restart (always the primary, since
 * restarts run only in the lifecycle owner) saves its own draft; this asks
 * every OTHER app window to save its draft too, then asks them again near
 * the point of no return whether a draft changed since, whether a reply or
 * image is still on its way into one, and which stored draft each editor
 * holds, which must still be on disk. That second question also pauses each
 * window's Feedback editor, so a draft that has not changed by then cannot
 * change before the restart commits; a restart that does not happen releases
 * the pause. Windows are asked in parallel, so the worst-case wait is one
 * timeout.
 *
 * Fails closed and never throws. A window that reports a failed save, or does
 * not answer in time, holds the restart. A window that is closed or has
 * crashed is skipped: its editor is already gone, so there is nothing left to
 * save.
 *
 * A quit uses the save and the check, saving again while a draft is missing,
 * and goes ahead whatever they resolve with (`saveSessionsAndConfirmQuit`): the
 * user already chose to quit.
 */

import type { BrowserWindow } from 'electron';
import {
	FEEDBACK_RESTART_DRAFT_REQUEST_CHANNEL,
	type FeedbackRestartDraftCheckResult,
	type FeedbackRestartDraftHoldReason,
	type FeedbackRestartDraftReply,
	type FeedbackRestartDraftRequest,
	type FeedbackRestartDraftSaveResult,
} from '../../shared/feedback';
import { requestFromRenderer } from '../web-server/callbacks/remoteRequest';
import { isWebContentsAvailable } from '../utils/safe-send';
import { logger } from '../utils/logger';

const LOG_CONTEXT = 'Feedback';

/** A save writes one small file; a window slower than this holds the restart. */
export const FEEDBACK_RESTART_DRAFT_TIMEOUT_MS = 5_000;

/** The window fields this needs; a `RegisteredWindow` satisfies it. */
export interface FeedbackDraftWindow {
	id: string;
	browserWindow: BrowserWindow;
}

type WindowOutcome =
	| { kind: 'reply'; windowId: string; reply: FeedbackRestartDraftReply }
	| { kind: 'no-answer'; windowId: string }
	| { kind: 'gone' };

/** The fallback `requestFromRenderer` resolves when the window stays silent. */
const NO_REPLY = Symbol('no-reply');

function parseReply(raw: unknown): FeedbackRestartDraftReply {
	const reply = raw as
		| {
				ok?: unknown;
				revision?: unknown;
				hasDraft?: unknown;
				draftId?: unknown;
				busy?: unknown;
				error?: unknown;
		  }
		| null
		| undefined;
	if (
		reply?.ok === true &&
		typeof reply.revision === 'number' &&
		Number.isFinite(reply.revision) &&
		typeof reply.hasDraft === 'boolean' &&
		(reply.draftId === undefined ||
			reply.draftId === null ||
			(typeof reply.draftId === 'string' && reply.draftId !== '')) &&
		(reply.busy === undefined || typeof reply.busy === 'boolean')
	) {
		return {
			ok: true,
			revision: reply.revision,
			hasDraft: reply.hasDraft,
			draftId: typeof reply.draftId === 'string' ? reply.draftId : null,
			busy: reply.busy === true,
		};
	}
	if (reply?.ok === false && typeof reply.error === 'string') {
		return { ok: false, error: reply.error };
	}
	return { ok: false, error: 'The window sent a malformed Feedback draft reply.' };
}

async function askWindow(
	win: FeedbackDraftWindow,
	request: FeedbackRestartDraftRequest,
	timeoutMs: number
): Promise<WindowOutcome> {
	if (!isWebContentsAvailable(win.browserWindow)) return { kind: 'gone' };
	const reply = await requestFromRenderer<FeedbackRestartDraftReply | typeof NO_REPLY>(
		win.browserWindow,
		FEEDBACK_RESTART_DRAFT_REQUEST_CHANNEL,
		{ fallback: NO_REPLY, parse: parseReply, timeoutMs, args: [request] }
	);
	if (reply === NO_REPLY) {
		// `requestFromRenderer` also falls back at once when the send throws,
		// which is a window torn down mid-request.
		return isWebContentsAvailable(win.browserWindow)
			? { kind: 'no-answer', windowId: win.id }
			: { kind: 'gone' };
	}
	return { kind: 'reply', windowId: win.id, reply };
}

/**
 * Ask each window to save its open Feedback draft. Resolves with every
 * answering window's draft revision, keyed by window ID, for
 * {@link checkFeedbackDraftsForRestart}; or, when any window could not save or
 * did not answer, with the reason the restart has to wait. A failed save is
 * reported over a silent window.
 */
export async function saveFeedbackDraftsForRestart(
	windows: readonly FeedbackDraftWindow[],
	timeoutMs = FEEDBACK_RESTART_DRAFT_TIMEOUT_MS
): Promise<FeedbackRestartDraftSaveResult> {
	const outcomes = await Promise.all(windows.map((win) => askWindow(win, 'save', timeoutMs)));
	const revisions: Record<string, number> = {};
	let hold: FeedbackRestartDraftHoldReason | null = null;
	for (const outcome of outcomes) {
		if (outcome.kind === 'gone') continue;
		if (outcome.kind === 'no-answer') {
			logger.warn('A window did not answer the Feedback draft save', LOG_CONTEXT, {
				windowId: outcome.windowId,
			});
			hold ??= 'no-answer';
			continue;
		}
		if (!outcome.reply.ok) {
			logger.warn('A window could not save its Feedback draft', LOG_CONTEXT, {
				windowId: outcome.windowId,
				error: outcome.reply.error,
			});
			hold = 'save-failed';
			continue;
		}
		revisions[outcome.windowId] = outcome.reply.revision;
	}
	return hold ? { ok: false, reason: hold } : { ok: true, revisions };
}

/** What {@link checkFeedbackDraftsForRestart} needs besides the windows. */
export interface FeedbackDraftCheckOptions {
	/**
	 * The stored draft the restarting window's own editor holds, or null. Its
	 * stored copy can be dropped by the other windows' saves, so it is
	 * confirmed with theirs.
	 */
	ownDraftId: string | null;
	/** The ids of the drafts on disk, read after every window has answered. */
	storedDraftIds: () => Promise<ReadonlySet<string>>;
	timeoutMs?: number;
}

/**
 * Which hold the check reports when there are several, highest first. `busy`
 * ranks last, so it means every draft is stored as it is now: a quit goes ahead
 * on it, and a draft that is not stored must not be hidden behind it.
 */
const CHECK_RESULT_RANK: Record<FeedbackRestartDraftCheckResult, number> = {
	unchanged: 0,
	busy: 1,
	'no-answer': 2,
	missing: 3,
	changed: 4,
};

/**
 * Ask each window again, near the point of no return, whether its Feedback
 * draft changed since {@link saveFeedbackDraftsForRestart}; each window pauses
 * its Feedback editor as it answers. A window that was not asked to save
 * (opened since) counts as changed when its editor holds a draft. A window
 * with a reply or image still on its way into its draft is `busy`: the pause
 * stops typing, not work already running. Last, every stored draft an editor
 * holds, the restarting window's own included, must still be on disk: a save
 * that added a draft can trim another out at the draft limit, and the editor
 * that holds it has nothing new to save, so it would not write it back. A
 * window that closed since is skipped.
 */
export async function checkFeedbackDraftsForRestart(
	windows: readonly FeedbackDraftWindow[],
	savedRevisions: Readonly<Record<string, number>>,
	{
		ownDraftId,
		storedDraftIds,
		timeoutMs = FEEDBACK_RESTART_DRAFT_TIMEOUT_MS,
	}: FeedbackDraftCheckOptions
): Promise<FeedbackRestartDraftCheckResult> {
	const outcomes = await Promise.all(windows.map((win) => askWindow(win, 'check', timeoutMs)));
	let result: FeedbackRestartDraftCheckResult = 'unchanged';
	const report = (next: FeedbackRestartDraftCheckResult) => {
		if (CHECK_RESULT_RANK[next] > CHECK_RESULT_RANK[result]) result = next;
	};
	const heldDraftIds = ownDraftId ? [ownDraftId] : [];
	for (const outcome of outcomes) {
		if (outcome.kind === 'gone') continue;
		// A check reads the store and cannot fail, so a reply that is not ok is
		// a malformed one: as unknown as no answer.
		if (outcome.kind === 'no-answer' || !outcome.reply.ok) {
			logger.warn('A window did not answer the restart Feedback draft check', LOG_CONTEXT, {
				windowId: outcome.windowId,
			});
			report('no-answer');
			continue;
		}
		if (outcome.reply.busy) {
			logger.info('A Feedback draft is still being written to', LOG_CONTEXT, {
				windowId: outcome.windowId,
			});
			report('busy');
		}
		const saved = Object.hasOwn(savedRevisions, outcome.windowId)
			? savedRevisions[outcome.windowId]
			: undefined;
		const changed = saved === undefined ? outcome.reply.hasDraft : outcome.reply.revision !== saved;
		if (changed) {
			logger.info('A Feedback draft changed while the restart prepared', LOG_CONTEXT, {
				windowId: outcome.windowId,
			});
			report('changed');
		}
		if (outcome.reply.draftId) heldDraftIds.push(outcome.reply.draftId);
	}
	if (heldDraftIds.length > 0) {
		let stored: ReadonlySet<string> | null = null;
		try {
			stored = await storedDraftIds();
		} catch (error) {
			// Unconfirmed is as unsafe as gone: hold.
			logger.warn('Could not read the stored Feedback drafts for a restart', LOG_CONTEXT, {
				error: String(error),
			});
		}
		const missing = heldDraftIds.filter((id) => !stored?.has(id));
		if (missing.length > 0) {
			logger.info('A Feedback draft an editor holds is not confirmed stored', LOG_CONTEXT, {
				draftIds: missing,
			});
			report('missing');
		}
	}
	return result;
}

/** The restarting window's own draft id as the renderer sent it, or null. */
export function readOwnDraftId(raw: unknown): string | null {
	return typeof raw === 'string' && raw !== '' ? raw : null;
}

/**
 * Lift the pause {@link checkFeedbackDraftsForRestart} put on each window's
 * Feedback editor, for a restart that is not going ahead. A window that does
 * not answer lifts it on its own once the pause runs out.
 */
export async function releaseFeedbackDraftsForRestart(
	windows: readonly FeedbackDraftWindow[],
	timeoutMs = FEEDBACK_RESTART_DRAFT_TIMEOUT_MS
): Promise<void> {
	const outcomes = await Promise.all(windows.map((win) => askWindow(win, 'release', timeoutMs)));
	for (const outcome of outcomes) {
		if (outcome.kind === 'no-answer') {
			logger.warn('A window did not answer the restart Feedback draft release', LOG_CONTEXT, {
				windowId: outcome.windowId,
			});
		}
	}
}

/**
 * The saved revisions as the renderer sent them back, keeping only entries
 * whose value is a finite number. A dropped entry makes that window count as
 * newly opened, which holds the restart if its editor holds a draft.
 */
export function readSavedRevisions(raw: unknown): Record<string, number> {
	const revisions: Record<string, number> = {};
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return revisions;
	for (const [windowId, revision] of Object.entries(raw)) {
		if (typeof revision === 'number' && Number.isFinite(revision)) {
			revisions[windowId] = revision;
		}
	}
	return revisions;
}
