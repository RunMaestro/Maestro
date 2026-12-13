/**
 * Preload API for Symphony operations
 *
 * Provides the window.maestro.symphony namespace for:
 * - Registry and issue fetching
 * - Contribution lifecycle management
 * - Real-time updates
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type {
	RegisteredRepository as SymphonyRepository,
	SymphonyRegistry,
	DocumentReference,
	SymphonyIssue,
	ActiveContribution,
	CompletedContribution,
	ContributorStats,
	SymphonyState,
	CompleteContributionResponse,
} from '../../shared/symphony-types';

export type {
	SymphonyRepository,
	SymphonyRegistry,
	DocumentReference,
	SymphonyIssue,
	ActiveContribution,
	CompletedContribution,
	ContributorStats,
	SymphonyState,
	CompleteContributionResponse,
};

export type ClaimedByPR = NonNullable<SymphonyIssue['claimedByPr']>;
export type ContributionProgress = ActiveContribution['progress'];
export type ContributionTokenUsage = ActiveContribution['tokenUsage'];
export type CompletedTokenUsage = CompletedContribution['tokenUsage'];

export interface GetRegistryResponse {
	success: boolean;
	registry?: SymphonyRegistry;
	fromCache?: boolean;
	cacheAge?: number;
	error?: string;
}

export interface GetIssuesResponse {
	success: boolean;
	issues?: SymphonyIssue[];
	fromCache?: boolean;
	cacheAge?: number;
	error?: string;
}

export interface GetIssueCountsResponse {
	success: boolean;
	counts?: Record<string, number>;
	fromCache?: boolean;
	cacheAge?: number;
	error?: string;
}

export interface GetStateResponse {
	success: boolean;
	state?: SymphonyState;
	error?: string;
}

export interface StartContributionParams {
	repoSlug: string;
	repoUrl: string;
	repoName: string;
	issueNumber: number;
	issueTitle: string;
	documentPaths: DocumentReference[];
	agentType: string;
	sessionId: string;
	baseBranch?: string;
	autoRunFolderPath?: string;
}

export interface StartContributionResponse {
	success: boolean;
	contributionId?: string;
	localPath?: string;
	branchName?: string;
	error?: string;
}

export interface CreateDraftPRResponse {
	success: boolean;
	prUrl?: string;
	prNumber?: number;
	error?: string;
}

/**
 * Creates the Symphony API object for preload exposure
 */
export function createSymphonyApi() {
	return {
		// Registry operations
		getRegistry: (forceRefresh?: boolean): Promise<GetRegistryResponse> =>
			ipcRenderer.invoke('symphony:getRegistry', forceRefresh),

		getIssues: (repoSlug: string, forceRefresh?: boolean): Promise<GetIssuesResponse> =>
			ipcRenderer.invoke('symphony:getIssues', repoSlug, forceRefresh),

		getIssueCounts: (
			repoSlugs: string[],
			forceRefresh?: boolean
		): Promise<GetIssueCountsResponse> =>
			ipcRenderer.invoke('symphony:getIssueCounts', repoSlugs, forceRefresh),

		// State operations
		getState: (): Promise<GetStateResponse> => ipcRenderer.invoke('symphony:getState'),

		getActive: (): Promise<{
			success: boolean;
			contributions?: ActiveContribution[];
			error?: string;
		}> => ipcRenderer.invoke('symphony:getActive'),

		getCompleted: (
			limit?: number
		): Promise<{ success: boolean; contributions?: CompletedContribution[]; error?: string }> =>
			ipcRenderer.invoke('symphony:getCompleted', limit),

		getStats: (): Promise<{ success: boolean; stats?: ContributorStats; error?: string }> =>
			ipcRenderer.invoke('symphony:getStats'),

		// Contribution lifecycle
		start: (params: StartContributionParams): Promise<StartContributionResponse> =>
			ipcRenderer.invoke('symphony:start', params),

		registerActive: (params: {
			contributionId: string;
			repoSlug: string;
			repoName: string;
			issueNumber: number;
			issueTitle: string;
			localPath: string;
			branchName: string;
			sessionId: string;
			agentType: string;
			totalDocuments: number;
			draftPrNumber?: number;
			draftPrUrl?: string;
		}): Promise<{ success: boolean; error?: string }> =>
			ipcRenderer.invoke('symphony:registerActive', params),

		updateStatus: (params: {
			contributionId: string;
			status?: string;
			progress?: Partial<ContributionProgress>;
			tokenUsage?: Partial<ContributionTokenUsage>;
			timeSpent?: number;
			error?: string;
			draftPrNumber?: number;
			draftPrUrl?: string;
		}): Promise<{ success: boolean; updated?: boolean; error?: string }> =>
			ipcRenderer.invoke('symphony:updateStatus', params),

		complete: (params: {
			contributionId: string;
			prBody?: string;
			stats?: {
				inputTokens: number;
				outputTokens: number;
				estimatedCost: number;
				timeSpentMs: number;
				documentsProcessed: number;
				tasksCompleted: number;
			};
		}): Promise<CompleteContributionResponse> => ipcRenderer.invoke('symphony:complete', params),

		cancel: (
			contributionId: string,
			cleanup?: boolean
		): Promise<{ success: boolean; cancelled?: boolean; error?: string }> =>
			ipcRenderer.invoke('symphony:cancel', contributionId, cleanup),

		checkPRStatuses: (): Promise<{
			success: boolean;
			checked?: number;
			merged?: number;
			closed?: number;
			errors?: string[];
			error?: string;
		}> => ipcRenderer.invoke('symphony:checkPRStatuses'),

		syncContribution: (
			contributionId: string
		): Promise<{
			success: boolean;
			message?: string;
			prCreated?: boolean;
			prMerged?: boolean;
			prClosed?: boolean;
			error?: string;
		}> => ipcRenderer.invoke('symphony:syncContribution', contributionId),

		// Cache operations
		clearCache: (): Promise<{ success: boolean; cleared?: boolean; error?: string }> =>
			ipcRenderer.invoke('symphony:clearCache'),

		// Clone and contribution start helpers
		cloneRepo: (params: {
			repoUrl: string;
			localPath: string;
		}): Promise<{ success: boolean; error?: string }> =>
			ipcRenderer.invoke('symphony:cloneRepo', params),

		startContribution: (params: {
			contributionId: string;
			sessionId: string;
			repoSlug: string;
			issueNumber: number;
			issueTitle: string;
			localPath: string;
			documentPaths: DocumentReference[];
		}): Promise<{
			success: boolean;
			branchName?: string;
			draftPrNumber?: number;
			draftPrUrl?: string;
			autoRunPath?: string;
			error?: string;
		}> => ipcRenderer.invoke('symphony:startContribution', params),

		createDraftPR: (params: {
			contributionId: string;
			title: string;
			body: string;
		}): Promise<CreateDraftPRResponse> => ipcRenderer.invoke('symphony:createDraftPR', params),

		fetchDocumentContent: (
			url: string
		): Promise<{ success: boolean; content?: string; error?: string }> =>
			ipcRenderer.invoke('symphony:fetchDocumentContent', { url }),

		manualCredit: (params: {
			repoSlug: string;
			repoName: string;
			issueNumber: number;
			issueTitle: string;
			prNumber: number;
			prUrl: string;
			startedAt?: string;
			completedAt?: string;
			wasMerged?: boolean;
			mergedAt?: string;
			tokenUsage?: {
				inputTokens?: number;
				outputTokens?: number;
				totalCost?: number;
			};
			timeSpent?: number;
			documentsProcessed?: number;
			tasksCompleted?: number;
		}): Promise<{ success: boolean; contributionId?: string; error?: string }> =>
			ipcRenderer.invoke('symphony:manualCredit', params),

		// Real-time updates
		onUpdated: (callback: () => void) => subscribeIpc('symphony:updated', () => callback()),

		onContributionStarted: (
			callback: (data: {
				contributionId: string;
				sessionId: string;
				localPath: string;
				branchName: string;
			}) => void
		) => subscribeIpc('symphony:contributionStarted', callback),

		onPRCreated: (
			callback: (data: { contributionId: string; prNumber: number; prUrl: string }) => void
		) => subscribeIpc('symphony:prCreated', callback),
	};
}

export type SymphonyApi = ReturnType<typeof createSymphonyApi>;
