/**
 * Preload API for feedback submission
 *
 * Provides the window.maestro.feedback namespace for:
 * - Checking GitHub CLI auth status for feedback submission
 * - Submitting structured feedback to an active agent session
 */

import { ipcRenderer } from 'electron';

import {
	FEEDBACK_RESTART_DRAFT_REQUEST_CHANNEL,
	type FeedbackAttachmentPayload,
	type FeedbackAuthResponse,
	type FeedbackConversationSubmitPayload,
	type FeedbackDraft,
	type FeedbackDraftSaveOptions,
	type FeedbackDraftSaveResult,
	type FeedbackGhLoginCommand,
	type FeedbackIssueSearchResponse,
	type FeedbackRestartDraftCheckResult,
	type FeedbackRestartDraftReply,
	type FeedbackRestartDraftRequest,
	type FeedbackRestartDraftSaveResult,
	type FeedbackSubmissionPayload,
	type FeedbackSubmitResponse,
	type SubmittedIssue,
} from '../../shared/feedback';
import { subscribeIpcWithFallback } from './ipc-helpers';
import type { FeedbackAccountsResponse } from '../../shared/feedbackAccounts';

export type {
	FeedbackAttachmentPayload,
	FeedbackAuthResponse,
	FeedbackCategory,
	FeedbackConversationSubmitPayload,
	FeedbackDraft,
	FeedbackDraftAttachment,
	FeedbackDraftMessage,
	FeedbackDraftResponse,
	FeedbackDraftStructured,
	FeedbackSubmissionPayload,
	FeedbackSubmitResponse,
	SubmittedIssue,
} from '../../shared/feedback';

/**
 * Feedback API
 */
export interface FeedbackApi {
	/**
	 * Check whether gh CLI is available and authenticated. `fresh` skips the
	 * cached verdict (after a login, or "Check again").
	 */
	checkGhAuth: (options?: { fresh?: boolean }) => Promise<FeedbackAuthResponse>;
	/**
	 * The gh login command, with the gh binary feedback uses
	 */
	getGhLoginCommand: () => Promise<FeedbackGhLoginCommand>;
	/**
	 * Submit structured user feedback and create a GitHub issue
	 */
	submit: (payload: FeedbackSubmissionPayload) => Promise<FeedbackSubmitResponse>;
	composePrompt: (
		feedbackText: string,
		attachments?: FeedbackAttachmentPayload[]
	) => Promise<{ prompt: string }>;
	/**
	 * Get the conversation system prompt for the feedback chat interface
	 */
	getConversationPrompt: () => Promise<{ prompt: string; environment: string; cwd: string }>;
	/**
	 * Submit feedback from the conversational interface
	 */
	submitConversation: (
		payload: FeedbackConversationSubmitPayload
	) => Promise<FeedbackSubmitResponse>;
	/**
	 * Search existing GitHub issues for potential duplicates
	 */
	searchIssues: (query: string) => Promise<FeedbackIssueSearchResponse>;
	/**
	 * Subscribe to an existing issue (+1 reaction) and optionally comment
	 */
	subscribeIssue: (
		issueNumber: number,
		comment?: string,
		options?: { allowSecrets?: boolean }
	) => Promise<FeedbackSubmitResponse>;
	/**
	 * Persisted, resumable feedback drafts (list / upsert / delete)
	 */
	drafts: {
		list: () => Promise<{ drafts: FeedbackDraft[] }>;
		save: (
			draft: FeedbackDraft,
			options?: FeedbackDraftSaveOptions
		) => Promise<FeedbackDraftSaveResult<FeedbackDraft>>;
		delete: (id: string) => Promise<Record<string, never>>;
		/**
		 * Before a restart or a quit: have every other app window save its open
		 * draft. Resolves with each window's draft revision, or why it could not
		 * be saved: a restart then waits, a quit goes ahead.
		 */
		saveOpenForRestart: () => Promise<FeedbackRestartDraftSaveResult>;
		/**
		 * Near the point of no return: did any of those drafts change since the
		 * save that returned `savedRevisions`, or is one still being written to?
		 * Also confirms every draft an editor holds is still stored, this
		 * window's own (`ownDraftId`) included. Pauses those Feedback editors.
		 */
		checkOpenForRestart: (
			savedRevisions: Record<string, number>,
			ownDraftId: string | null
		) => Promise<FeedbackRestartDraftCheckResult>;
		/** Lift that pause, for a restart that is not going ahead. */
		releaseOpenForRestart: () => Promise<void>;
		/**
		 * Answer main's request about this window's draft during a restart
		 * started in another window. A callback that throws still answers, with
		 * a failure. Returns the unsubscribe.
		 */
		onRestartRequest: (
			callback: (request: FeedbackRestartDraftRequest, responseChannel: string) => Promise<void>
		) => () => void;
		sendRestartResponse: (responseChannel: string, reply: FeedbackRestartDraftReply) => void;
	};
	/** Persisted history of issues the user has submitted (list / delete / refresh state) */
	issues: {
		list: () => Promise<{ issues: SubmittedIssue[] }>;
		delete: (issueNumber: number) => Promise<Record<string, never>>;
		refreshStates: () => Promise<{ issues: SubmittedIssue[] }>;
	};
	/**
	 * Accounts the feedback chat can run as, checked and in pick order
	 */
	listAccounts: () => Promise<FeedbackAccountsResponse>;
	/**
	 * Remember the account the next conversation tries first
	 */
	rememberAccount: (key: string | null) => Promise<void>;
}

/**
 * Creates the feedback API object for preload exposure
 */
export function createFeedbackApi(): FeedbackApi {
	return {
		checkGhAuth: (options?: { fresh?: boolean }): Promise<FeedbackAuthResponse> =>
			ipcRenderer.invoke('feedback:check-gh-auth', { fresh: options?.fresh === true }),

		getGhLoginCommand: (): Promise<FeedbackGhLoginCommand> =>
			ipcRenderer.invoke('feedback:gh-login-command'),

		submit: (payload: FeedbackSubmissionPayload): Promise<FeedbackSubmitResponse> =>
			ipcRenderer.invoke('feedback:submit', {
				...payload,
				attachments: payload.attachments ?? [],
			}),

		composePrompt: (
			feedbackText: string,
			attachments: FeedbackAttachmentPayload[] = []
		): Promise<{ prompt: string }> =>
			ipcRenderer.invoke('feedback:compose-prompt', { feedbackText, attachments }),

		getConversationPrompt: (): Promise<{ prompt: string; environment: string; cwd: string }> =>
			ipcRenderer.invoke('feedback:get-conversation-prompt'),

		submitConversation: (
			payload: FeedbackConversationSubmitPayload
		): Promise<FeedbackSubmitResponse> =>
			ipcRenderer.invoke('feedback:submit-conversation', payload),

		searchIssues: (query: string) => ipcRenderer.invoke('feedback:search-issues', { query }),

		subscribeIssue: (
			issueNumber: number,
			comment?: string,
			options?: { allowSecrets?: boolean }
		): Promise<FeedbackSubmitResponse> =>
			ipcRenderer.invoke('feedback:subscribe-issue', {
				issueNumber,
				comment,
				allowSecrets: options?.allowSecrets === true,
			}),

		drafts: {
			list: (): Promise<{ drafts: FeedbackDraft[] }> => ipcRenderer.invoke('feedback:drafts:list'),
			save: (
				draft: FeedbackDraft,
				options?: FeedbackDraftSaveOptions
			): Promise<FeedbackDraftSaveResult<FeedbackDraft>> =>
				ipcRenderer.invoke('feedback:drafts:save', draft, options),
			delete: (id: string): Promise<Record<string, never>> =>
				ipcRenderer.invoke('feedback:drafts:delete', { id }),
			saveOpenForRestart: (): Promise<FeedbackRestartDraftSaveResult> =>
				ipcRenderer.invoke('feedback:drafts:saveOpenForRestart'),
			checkOpenForRestart: (
				savedRevisions: Record<string, number>,
				ownDraftId: string | null
			): Promise<FeedbackRestartDraftCheckResult> =>
				ipcRenderer.invoke('feedback:drafts:checkOpenForRestart', savedRevisions, ownDraftId),
			releaseOpenForRestart: (): Promise<void> =>
				ipcRenderer.invoke('feedback:drafts:releaseOpenForRestart'),
			onRestartRequest: (callback) =>
				subscribeIpcWithFallback<[FeedbackRestartDraftRequest, string]>(
					FEEDBACK_RESTART_DRAFT_REQUEST_CHANNEL,
					{ ok: false, error: 'The window failed to answer about its Feedback draft.' },
					callback
				),
			sendRestartResponse: (responseChannel: string, reply: FeedbackRestartDraftReply): void => {
				ipcRenderer.send(responseChannel, reply);
			},
		},
		issues: {
			list: (): Promise<{ issues: SubmittedIssue[] }> => ipcRenderer.invoke('feedback:issues:list'),
			delete: (issueNumber: number): Promise<Record<string, never>> =>
				ipcRenderer.invoke('feedback:issues:delete', { number: issueNumber }),
			refreshStates: (): Promise<{ issues: SubmittedIssue[] }> =>
				ipcRenderer.invoke('feedback:issues:refresh-states'),
		},

		listAccounts: (): Promise<FeedbackAccountsResponse> =>
			ipcRenderer.invoke('feedback:list-accounts'),

		rememberAccount: (key: string | null): Promise<void> =>
			ipcRenderer.invoke('feedback:remember-account', { key }),
	};
}
