/**
 * The other app windows' Feedback drafts, saved before a restart.
 *
 * Each app window keeps its own Feedback editor in memory, and a restart ends
 * every window. The window that starts the restart (always the primary, since
 * restarts run only in the lifecycle owner) saves its own draft; this asks
 * every OTHER app window to save its draft too, then asks them again near
 * the point of no return whether a draft changed since. That second question
 * also pauses each window's Feedback editor, so a draft that has not changed
 * by then cannot change before the restart commits; a restart that does not
 * happen releases the pause. Windows are asked in parallel, so the
 * worst-case wait is one timeout.
 *
 * Fails closed and never throws. A window that reports a failed save, or does
 * not answer in time, holds the restart. A window that is closed or has
 * crashed is skipped: its editor is already gone, so there is nothing left to
 * save.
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
		| { ok?: unknown; revision?: unknown; hasDraft?: unknown; error?: unknown }
		| null
		| undefined;
	if (
		reply?.ok === true &&
		typeof reply.revision === 'number' &&
		Number.isFinite(reply.revision) &&
		typeof reply.hasDraft === 'boolean'
	) {
		return { ok: true, revision: reply.revision, hasDraft: reply.hasDraft };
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
			logger.warn('A window did not answer the restart Feedback draft save', LOG_CONTEXT, {
				windowId: outcome.windowId,
			});
			hold ??= 'no-answer';
			continue;
		}
		if (!outcome.reply.ok) {
			logger.warn('A window could not save its Feedback draft before restart', LOG_CONTEXT, {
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

/**
 * Ask each window again, near the point of no return, whether its Feedback
 * draft changed since {@link saveFeedbackDraftsForRestart}; each window pauses
 * its Feedback editor as it answers. A window that was not asked to save
 * (opened since) counts as changed when its editor holds a draft. `changed`
 * is reported over a silent window; a window that closed since is skipped.
 */
export async function checkFeedbackDraftsForRestart(
	windows: readonly FeedbackDraftWindow[],
	savedRevisions: Readonly<Record<string, number>>,
	timeoutMs = FEEDBACK_RESTART_DRAFT_TIMEOUT_MS
): Promise<FeedbackRestartDraftCheckResult> {
	const outcomes = await Promise.all(windows.map((win) => askWindow(win, 'check', timeoutMs)));
	let result: FeedbackRestartDraftCheckResult = 'unchanged';
	for (const outcome of outcomes) {
		if (outcome.kind === 'gone') continue;
		// A check reads the store and cannot fail, so a reply that is not ok is
		// a malformed one: as unknown as no answer.
		if (outcome.kind === 'no-answer' || !outcome.reply.ok) {
			logger.warn('A window did not answer the restart Feedback draft check', LOG_CONTEXT, {
				windowId: outcome.windowId,
			});
			if (result === 'unchanged') result = 'no-answer';
			continue;
		}
		const saved = Object.hasOwn(savedRevisions, outcome.windowId)
			? savedRevisions[outcome.windowId]
			: undefined;
		const changed = saved === undefined ? outcome.reply.hasDraft : outcome.reply.revision !== saved;
		if (changed) {
			logger.info('A Feedback draft changed while the restart prepared', LOG_CONTEXT, {
				windowId: outcome.windowId,
			});
			result = 'changed';
		}
	}
	return result;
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
