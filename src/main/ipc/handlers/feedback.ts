/**
 * Feedback IPC Handlers
 *
 * Thin IPC wrappers over the feedback service in `src/main/feedback`, which
 * owns the logic so `maestro-cli feedback` (over the WS bridge) files the
 * identical issue the desktop modal does.
 */

import { ipcMain, type WebContents } from 'electron';
import { logger } from '../../utils/logger';
import { withIpcErrorLogging, createHandlerOpts } from '../../utils/ipcHandler';
import type { DebugPackageDependencies } from '../../debug-package';
import type { MaestroCliManager } from '../../maestro-cli-manager';
import type {
	composeFeedbackPromptFromText,
	submitFeedback,
	submitFeedbackConversation,
} from '../../feedback';
import {
	checkFeedbackDraftsForRestart,
	readOwnDraftId,
	readSavedRevisions,
	releaseFeedbackDraftsForRestart,
	saveFeedbackDraftsForRestart,
	type FeedbackDraftWindow,
} from '../../feedback/restart-drafts';

const LOG_CONTEXT = '[Feedback]';

type FeedbackModule = typeof import('../../feedback');
type FeedbackAccountsModule = typeof import('../../feedback/accounts');

let feedbackModulePromise: Promise<FeedbackModule> | null = null;
function loadFeedback(): Promise<FeedbackModule> {
	if (!feedbackModulePromise) {
		feedbackModulePromise = import('../../feedback').catch((err) => {
			feedbackModulePromise = null;
			throw err;
		});
	}
	return feedbackModulePromise;
}

let feedbackAccountsPromise: Promise<FeedbackAccountsModule> | null = null;
function loadFeedbackAccounts(): Promise<FeedbackAccountsModule> {
	if (!feedbackAccountsPromise) {
		feedbackAccountsPromise = import('../../feedback/accounts').catch((err) => {
			feedbackAccountsPromise = null;
			throw err;
		});
	}
	return feedbackAccountsPromise;
}

/**
 * Helper to create handler options with consistent context
 */
const handlerOpts = createHandlerOpts(LOG_CONTEXT);

/**
 * Dependencies required for feedback handler registration
 */
export interface FeedbackHandlerDependencies {
	getProcessManager: () => unknown;
	debugPackageDeps?: DebugPackageDependencies;
	/**
	 * Resolves the maestro-cli install status so the conversation prompt can tell
	 * the feedback agent whether live diagnostics are actually available. Optional:
	 * without it the prompt simply omits the CLI from the environment block and the
	 * agent falls back to reading logs directly.
	 */
	getMaestroCliManager?: () => MaestroCliManager;
	/**
	 * The open app windows (`windowRegistry.getAppWindows()`), whose Feedback
	 * drafts a restart started in another window saves first.
	 */
	getAppWindows: () => readonly FeedbackDraftWindow[];
}

/**
 * Register feedback IPC handlers.
 */
export function registerFeedbackHandlers(deps: FeedbackHandlerDependencies): void {
	logger.info('Registering feedback IPC handlers', LOG_CONTEXT);

	ipcMain.handle(
		'feedback:check-gh-auth',
		withIpcErrorLogging(handlerOpts('check-gh-auth'), async (payload?: { fresh?: boolean }) =>
			(await loadFeedback()).checkFeedbackGhAuth({ fresh: payload?.fresh === true })
		)
	);

	ipcMain.handle(
		'feedback:gh-login-command',
		withIpcErrorLogging(handlerOpts('gh-login-command'), async () =>
			(await loadFeedback()).getFeedbackGhLoginCommand()
		)
	);

	ipcMain.handle(
		'feedback:search-issues',
		withIpcErrorLogging(handlerOpts('search-issues'), async (payload: { query: string }) =>
			(await loadFeedback()).searchFeedbackIssues(payload)
		)
	);

	ipcMain.handle(
		'feedback:subscribe-issue',
		withIpcErrorLogging(
			handlerOpts('subscribe-issue'),
			async (payload: { issueNumber: number; comment?: string; allowSecrets?: boolean }) =>
				(await loadFeedback()).subscribeFeedbackIssue(payload)
		)
	);

	ipcMain.handle(
		'feedback:submit',
		withIpcErrorLogging(handlerOpts('submit'), async (...args: Parameters<typeof submitFeedback>) =>
			(await loadFeedback()).submitFeedback(...args)
		)
	);

	ipcMain.handle(
		'feedback:get-conversation-prompt',
		withIpcErrorLogging(handlerOpts('get-conversation-prompt'), async () =>
			(await loadFeedback()).buildFeedbackConversationPrompt(deps.getMaestroCliManager?.())
		)
	);

	ipcMain.handle(
		'feedback:submit-conversation',
		withIpcErrorLogging(
			handlerOpts('submit-conversation'),
			async (payload: Parameters<typeof submitFeedbackConversation>[0]) =>
				(await loadFeedback()).submitFeedbackConversation(payload, deps.debugPackageDeps)
		)
	);

	ipcMain.handle(
		'feedback:list-accounts',
		withIpcErrorLogging(handlerOpts('list-accounts'), async () =>
			(await loadFeedbackAccounts()).listFeedbackAccounts(
				() => deps.debugPackageDeps?.getAgentDetector() ?? null
			)
		)
	);

	ipcMain.handle(
		'feedback:remember-account',
		withIpcErrorLogging(handlerOpts('remember-account'), async (payload: { key: string | null }) =>
			(await loadFeedbackAccounts()).rememberFeedbackAccount(payload?.key ?? null)
		)
	);

	ipcMain.handle(
		'feedback:compose-prompt',
		withIpcErrorLogging(
			handlerOpts('compose-prompt'),
			async (...args: Parameters<typeof composeFeedbackPromptFromText>) =>
				(await loadFeedback()).composeFeedbackPromptFromText(...args)
		)
	);

	// Persisted, resumable feedback drafts. Listed most-recently-updated first
	// so the renderer can treat drafts[0] as the "most recent" draft.
	ipcMain.handle(
		'feedback:drafts:list',
		withIpcErrorLogging(handlerOpts('drafts-list'), async () =>
			(await loadFeedback()).listFeedbackDrafts()
		)
	);

	ipcMain.handle(
		'feedback:drafts:save',
		withIpcErrorLogging(handlerOpts('drafts-save'), async (draft: unknown, options?: unknown) =>
			(await loadFeedback()).saveFeedbackDraft(draft, options)
		)
	);

	// The window that starts a restart saves its own Feedback draft; these
	// reach every OTHER app window's draft. The first saves them before the
	// restart goes further; the second, near the point of no return, asks
	// whether any changed since or is still being written to, confirms every
	// draft an editor holds (the starting window's too) is still stored, and
	// pauses those editors; the third lifts the pause when the restart does not
	// go ahead. None throws: a window that fails or stays silent comes back as
	// a result that holds the restart.
	const otherAppWindows = (sender: WebContents | undefined) =>
		deps
			.getAppWindows()
			.filter(
				({ browserWindow }) => browserWindow.isDestroyed() || browserWindow.webContents !== sender
			);
	ipcMain.handle('feedback:drafts:saveOpenForRestart', (event) =>
		saveFeedbackDraftsForRestart(otherAppWindows(event?.sender))
	);
	ipcMain.handle(
		'feedback:drafts:checkOpenForRestart',
		(event, savedRevisions: unknown, ownDraftId: unknown) =>
			checkFeedbackDraftsForRestart(
				otherAppWindows(event?.sender),
				readSavedRevisions(savedRevisions),
				{
					ownDraftId: readOwnDraftId(ownDraftId),
					storedDraftIds: async () => (await loadFeedback()).storedFeedbackDraftIds(),
				}
			)
	);
	ipcMain.handle('feedback:drafts:releaseOpenForRestart', (event) =>
		releaseFeedbackDraftsForRestart(otherAppWindows(event?.sender))
	);

	ipcMain.handle(
		'feedback:drafts:delete',
		withIpcErrorLogging(
			handlerOpts('drafts-delete'),
			async (payload: { id?: string }): Promise<Record<string, never>> => {
				await (
					await loadFeedback()
				).deleteFeedbackDraft(typeof payload?.id === 'string' ? payload.id : '');
				return {};
			}
		)
	);

	// Submitted-issue history, most-recent-first.
	ipcMain.handle(
		'feedback:issues:list',
		withIpcErrorLogging(handlerOpts('issues-list'), async () =>
			(await loadFeedback()).listSubmittedIssues()
		)
	);

	// Delete one history record locally (does not touch GitHub).
	ipcMain.handle(
		'feedback:issues:delete',
		withIpcErrorLogging(
			handlerOpts('issues-delete'),
			async (payload: { number?: number }): Promise<Record<string, never>> => {
				await (
					await loadFeedback()
				).deleteSubmittedIssue(typeof payload?.number === 'number' ? payload.number : NaN);
				return {};
			}
		)
	);

	ipcMain.handle(
		'feedback:issues:refresh-states',
		withIpcErrorLogging(handlerOpts('issues-refresh-states'), async () =>
			(await loadFeedback()).refreshSubmittedIssueStates()
		)
	);
}
