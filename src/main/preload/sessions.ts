/**
 * Preload API for agent sessions
 *
 * Provides the window.maestro.claude and window.maestro.agentSessions namespaces for:
 * - Claude Code session storage (deprecated)
 * - Generic multi-agent session storage
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type { SessionTranscriptPatch } from '../../shared/sessionTranscript';
import type { SubagentDetail, SubagentRecord } from '../../shared/subagents/types';
import type {
	AgentSessionOrigin,
	PaginatedSessionsResult,
	SessionReadOptions,
} from '../agents/session-storage';

// Helper to log deprecation warnings
const logDeprecationWarning = (method: string, replacement?: string) => {
	const message = replacement
		? `[Deprecation Warning] window.maestro.claude.${method}() is deprecated. Use window.maestro.agentSessions.${replacement}() instead.`
		: `[Deprecation Warning] window.maestro.claude.${method}() is deprecated. Use the agentSessions API instead.`;
	console.warn(message);
};

/**
 * Named session entry
 */
export interface NamedSessionEntry {
	agentSessionId: string;
	projectPath: string;
	sessionName: string;
	starred?: boolean;
	lastActivityAt?: number;
}

/**
 * Named session entry with agent ID
 */
export interface NamedSessionEntryWithAgent extends NamedSessionEntry {
	agentId: string;
}

/**
 * Global stats update
 */
export interface GlobalStatsUpdate {
	totalSessions: number;
	totalMessages: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheCreationTokens: number;
	totalCostUsd: number;
	hasCostData: boolean;
	totalSizeBytes: number;
	isComplete: boolean;
	byProvider: Record<
		string,
		{
			sessions: number;
			messages: number;
			inputTokens: number;
			outputTokens: number;
			costUsd: number;
			hasCostData: boolean;
		}
	>;
}

/**
 * Creates the Claude Code sessions API object (DEPRECATED)
 */
export function createClaudeApi() {
	return {
		getProjectStats: (projectPath: string, ownerAgentId?: string) => {
			logDeprecationWarning('getProjectStats');
			return ipcRenderer.invoke('claude:getProjectStats', projectPath, ownerAgentId);
		},
		onProjectStatsUpdate: (
			callback: (stats: {
				projectPath: string;
				totalSessions: number;
				totalMessages: number;
				totalCostUsd: number;
				totalSizeBytes: number;
				totalTokens?: number;
				/** `totalTokens` by kind, over the sessions that recorded one. */
				tokenSplit?: {
					inputTokens: number;
					outputTokens: number;
					cacheReadTokens: number;
					cacheCreationTokens: number;
				};
				/** Archived tokens counted in `totalTokens` with no record of their kind. */
				unsplitTokens?: number;
				oldestTimestamp: string | null;
				processedCount: number;
				isComplete: boolean;
			}) => void
		) => {
			logDeprecationWarning('onProjectStatsUpdate');
			return subscribeIpc('claude:projectStatsUpdate', callback);
		},
		getCommands: (projectPath: string) => {
			logDeprecationWarning('getCommands');
			return ipcRenderer.invoke('claude:getCommands', projectPath);
		},
		getSkills: (projectPath: string) => {
			logDeprecationWarning('getSkills');
			return ipcRenderer.invoke('claude:getSkills', projectPath);
		},
		registerSessionOrigin: (
			projectPath: string,
			agentSessionId: string,
			origin: 'user' | 'auto',
			sessionName?: string
		) => {
			logDeprecationWarning('registerSessionOrigin');
			return ipcRenderer.invoke(
				'claude:registerSessionOrigin',
				projectPath,
				agentSessionId,
				origin,
				sessionName
			);
		},
		updateSessionName: (projectPath: string, agentSessionId: string, sessionName: string) => {
			logDeprecationWarning('updateSessionName');
			return ipcRenderer.invoke(
				'claude:updateSessionName',
				projectPath,
				agentSessionId,
				sessionName
			);
		},
		updateSessionStarred: (projectPath: string, agentSessionId: string, starred: boolean) => {
			logDeprecationWarning('updateSessionStarred');
			return ipcRenderer.invoke(
				'claude:updateSessionStarred',
				projectPath,
				agentSessionId,
				starred
			);
		},
		updateSessionContextUsage: (
			projectPath: string,
			agentSessionId: string,
			contextUsage: number
		) => {
			return ipcRenderer.invoke(
				'claude:updateSessionContextUsage',
				projectPath,
				agentSessionId,
				contextUsage
			);
		},
		getSessionOrigins: (
			projectPath: string
		): Promise<
			Record<
				string,
				| AgentSessionOrigin
				| {
						origin?: AgentSessionOrigin;
						sessionName?: string;
						starred?: boolean;
						contextUsage?: number;
				  }
			>
		> => {
			logDeprecationWarning('getSessionOrigins');
			return ipcRenderer.invoke('claude:getSessionOrigins', projectPath);
		},
	};
}

/**
 * Creates the agent sessions API object (preferred API)
 */
export function createAgentSessionsApi() {
	return {
		list: (agentId: string, projectPath: string, sshRemoteId?: string, ownerAgentId?: string) =>
			ipcRenderer.invoke(
				'agentSessions:list',
				agentId,
				projectPath,
				sshRemoteId,
				...(ownerAgentId === undefined ? [] : [ownerAgentId])
			),

		listPaginated: (
			agentId: string,
			projectPath: string,
			/** `ownerAgentId` is the Maestro agent browsing; its account's pool is listed. */
			options?: { cursor?: string; limit?: number; ownerAgentId?: string },
			sshRemoteId?: string
		): Promise<PaginatedSessionsResult> =>
			ipcRenderer.invoke('agentSessions:listPaginated', agentId, projectPath, options, sshRemoteId),

		read: (
			agentId: string,
			projectPath: string,
			sessionId: string,
			/** Owner selects the account and SSH host; a conflicting explicit host is rejected. */
			options?: SessionReadOptions & { ownerAgentId?: string },
			sshRemoteId?: string
		) =>
			ipcRenderer.invoke(
				'agentSessions:read',
				agentId,
				projectPath,
				sessionId,
				options,
				sshRemoteId
			),

		/** The subagents a session started, from the provider's files. The owner selects account and host. */
		listSubagents: (
			agentId: string,
			projectPath: string,
			sessionId: string,
			ownerAgentId: string
		): Promise<SubagentRecord[]> =>
			ipcRenderer.invoke(
				'agentSessions:listSubagents',
				agentId,
				projectPath,
				sessionId,
				ownerAgentId
			),

		/** One subagent's prompt, steps and answer, by the tool call that started it. */
		readSubagent: (
			agentId: string,
			projectPath: string,
			sessionId: string,
			toolCallId: string,
			ownerAgentId: string
		): Promise<SubagentDetail | null> =>
			ipcRenderer.invoke(
				'agentSessions:readSubagent',
				agentId,
				projectPath,
				sessionId,
				toolCallId,
				ownerAgentId
			),

		search: (
			agentId: string,
			projectPath: string,
			query: string,
			searchMode: 'title' | 'user' | 'assistant' | 'all',
			sshRemoteId?: string,
			ownerAgentId?: string
		) =>
			ipcRenderer.invoke(
				'agentSessions:search',
				agentId,
				projectPath,
				query,
				searchMode,
				sshRemoteId,
				...(ownerAgentId === undefined ? [] : [ownerAgentId])
			),

		getPath: (
			agentId: string,
			projectPath: string,
			sessionId: string,
			sshRemoteId?: string,
			ownerAgentId?: string
		) =>
			ipcRenderer.invoke(
				'agentSessions:getPath',
				agentId,
				projectPath,
				sessionId,
				sshRemoteId,
				...(ownerAgentId === undefined ? [] : [ownerAgentId])
			),

		deleteMessagePair: (
			agentId: string,
			projectPath: string,
			sessionId: string,
			userMessageUuid: string,
			fallbackContent?: string,
			sshRemoteId?: string,
			ownerAgentId?: string
		) =>
			ipcRenderer.invoke(
				'agentSessions:deleteMessagePair',
				agentId,
				projectPath,
				sessionId,
				userMessageUuid,
				fallbackContent,
				sshRemoteId,
				...(ownerAgentId === undefined ? [] : [ownerAgentId])
			),

		hasStorage: (agentId: string) => ipcRenderer.invoke('agentSessions:hasStorage', agentId),

		getAvailableStorages: () => ipcRenderer.invoke('agentSessions:getAvailableStorages'),

		getGlobalStats: () => ipcRenderer.invoke('agentSessions:getGlobalStats'),

		getAllNamedSessions: (): Promise<NamedSessionEntryWithAgent[]> =>
			ipcRenderer.invoke('agentSessions:getAllNamedSessions'),

		onGlobalStatsUpdate: (callback: (stats: GlobalStatsUpdate) => void) =>
			subscribeIpc('agentSessions:globalStatsUpdate', callback),

		registerSessionOrigin: (
			projectPath: string,
			agentSessionId: string,
			origin: 'user' | 'auto',
			sessionName?: string
		) =>
			ipcRenderer.invoke(
				'claude:registerSessionOrigin',
				projectPath,
				agentSessionId,
				origin,
				sessionName
			),

		updateSessionName: (projectPath: string, agentSessionId: string, sessionName: string) =>
			ipcRenderer.invoke('claude:updateSessionName', projectPath, agentSessionId, sessionName),

		getOrigins: (
			agentId: string,
			projectPath: string
		): Promise<
			Record<
				string,
				{
					origin?: 'user' | 'auto' | 'relay';
					sessionName?: string;
					starred?: boolean;
					pinnedMessages?: unknown;
				}
			>
		> => ipcRenderer.invoke('agentSessions:getOrigins', agentId, projectPath),

		/** Mirror a tab's message pins onto its provider session's origin record. */
		setSessionPins: (agentId: string, projectPath: string, sessionId: string, pins: unknown[]) =>
			ipcRenderer.invoke('agentSessions:setSessionPins', agentId, projectPath, sessionId, pins),

		setSessionName: (
			agentId: string,
			projectPath: string,
			sessionId: string,
			sessionName: string | null
		) =>
			ipcRenderer.invoke(
				'agentSessions:setSessionName',
				agentId,
				projectPath,
				sessionId,
				sessionName
			),

		setSessionStarred: (
			agentId: string,
			projectPath: string,
			sessionId: string,
			starred: boolean
		) =>
			ipcRenderer.invoke(
				'agentSessions:setSessionStarred',
				agentId,
				projectPath,
				sessionId,
				starred
			),

		/**
		 * Mirror a session's transcript so it survives provider-side deletion.
		 * `reason` records why the copy is kept ('starred' by default, 'snoozed'
		 * for a tab put away until later); a mirror lives until every reason is
		 * released.
		 */
		snapshotStarredTranscript: (
			agentId: string,
			projectPath: string,
			sessionId: string,
			sessionName?: string,
			reason?: 'starred' | 'snoozed'
		): Promise<void> =>
			ipcRenderer.invoke(
				'agentSessions:snapshotStarredTranscript',
				agentId,
				projectPath,
				sessionId,
				sessionName,
				reason
			),

		/**
		 * Release a snooze's hold on a mirrored transcript (on wake or dismiss).
		 * Rehydrates the provider file first, so letting go of the snooze can never
		 * be what loses the conversation.
		 */
		releaseSnoozedTranscript: (
			agentId: string,
			projectPath: string,
			sessionId: string
		): Promise<void> =>
			ipcRenderer.invoke('agentSessions:releaseSnoozedTranscript', agentId, projectPath, sessionId),

		/**
		 * Listen for batched bootstrap transcript snapshot requests from main.
		 * Groups all sessions owned by this window into one IPC round-trip.
		 */
		onTranscriptBatchRequest: (
			handler: (request: {
				sessionIds: string[];
				requestId: string;
				metadataOnly?: boolean;
			}) => void
		) => subscribeIpc('sessions:transcriptBatchRequest', handler),

		/**
		 * Reply to a batched bootstrap transcript request with all owned snapshot patches.
		 */
		sendTranscriptBatchResponse: (
			requestId: string,
			patches: SessionTranscriptPatch[]
		): Promise<boolean> =>
			ipcRenderer.invoke('sessions:transcriptBatchResponse', requestId, patches),
	};
}

export type ClaudeApi = ReturnType<typeof createClaudeApi>;
export type AgentSessionsApi = ReturnType<typeof createAgentSessionsApi>;
