/**
 * Preload API for Symphony operations
 *
 * Provides the window.maestro.symphony namespace for:
 * - Registry and issue fetching
 * - Contribution lifecycle management
 * - Real-time updates
 */

import { ipcRenderer } from 'electron';
import { bindInvoke, subscribeIpc } from './ipc-helpers';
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

const invoke = bindInvoke('symphony');

/**
 * Creates the Symphony API object for preload exposure
 */
export function createSymphonyApi() {
	return {
		// Registry operations
		getRegistry: invoke<[forceRefresh?: boolean], GetRegistryResponse>('getRegistry'),
		getIssues: invoke<[repoSlug: string, forceRefresh?: boolean], GetIssuesResponse>('getIssues'),
		getIssueCounts: invoke<[repoSlugs: string[], forceRefresh?: boolean], GetIssueCountsResponse>(
			'getIssueCounts'
		),

		// State operations
		getState: invoke<[], GetStateResponse>('getState'),
		getActive: invoke<
			[],
			{ success: boolean; contributions?: ActiveContribution[]; error?: string }
		>('getActive'),
		getCompleted: invoke<
			[limit?: number],
			{ success: boolean; contributions?: CompletedContribution[]; error?: string }
		>('getCompleted'),
		getStats: invoke<[], { success: boolean; stats?: ContributorStats; error?: string }>(
			'getStats'
		),

		// Contribution lifecycle
		start: invoke<[params: StartContributionParams], StartContributionResponse>('start'),
		registerActive: invoke<
			[
				params: {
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
				},
			],
			{ success: boolean; error?: string }
		>('registerActive'),
		updateStatus: invoke<
			[
				params: {
					contributionId: string;
					status?: string;
					progress?: Partial<ContributionProgress>;
					tokenUsage?: Partial<ContributionTokenUsage>;
					timeSpent?: number;
					error?: string;
					draftPrNumber?: number;
					draftPrUrl?: string;
				},
			],
			{ success: boolean; updated?: boolean; error?: string }
		>('updateStatus'),
		complete: invoke<
			[
				params: {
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
				},
			],
			CompleteContributionResponse
		>('complete'),
		cancel: invoke<
			[contributionId: string, cleanup?: boolean],
			{ success: boolean; cancelled?: boolean; error?: string }
		>('cancel'),
		checkPRStatuses: invoke<
			[],
			{
				success: boolean;
				checked?: number;
				merged?: number;
				closed?: number;
				errors?: string[];
				error?: string;
			}
		>('checkPRStatuses'),
		syncContribution: invoke<
			[contributionId: string],
			{
				success: boolean;
				message?: string;
				prCreated?: boolean;
				prMerged?: boolean;
				prClosed?: boolean;
				error?: string;
			}
		>('syncContribution'),

		// Cache operations
		clearCache: invoke<[], { success: boolean; cleared?: boolean; error?: string }>('clearCache'),

		// Clone and contribution start helpers
		cloneRepo: invoke<
			[params: { repoUrl: string; localPath: string }],
			{ success: boolean; error?: string }
		>('cloneRepo'),
		startContribution: invoke<
			[
				params: {
					contributionId: string;
					sessionId: string;
					repoSlug: string;
					issueNumber: number;
					issueTitle: string;
					localPath: string;
					documentPaths: DocumentReference[];
				},
			],
			{
				success: boolean;
				branchName?: string;
				draftPrNumber?: number;
				draftPrUrl?: string;
				autoRunPath?: string;
				error?: string;
			}
		>('startContribution'),
		createDraftPR: invoke<
			[params: { contributionId: string; title: string; body: string }],
			CreateDraftPRResponse
		>('createDraftPR'),
		fetchDocumentContent: (
			url: string
		): Promise<{ success: boolean; content?: string; error?: string }> =>
			ipcRenderer.invoke('symphony:fetchDocumentContent', { url }),
		manualCredit: invoke<
			[
				params: {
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
				},
			],
			{ success: boolean; contributionId?: string; error?: string }
		>('manualCredit'),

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
