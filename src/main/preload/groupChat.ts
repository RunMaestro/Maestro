/**
 * Preload API for group chat operations
 *
 * Provides the window.maestro.groupChat namespace for:
 * - Group chat creation and management
 * - Moderator and participant control
 * - Chat history and messages
 */

import { ipcRenderer } from 'electron';
import type { GroupChatSteerResult } from '../../shared/groupChatSteering';
import type {
	GroupChatWorkflowAction,
	GroupChatWorkflowActionResult,
	GroupChatWorkflowRun,
} from '../../shared/group-chat-workflow-types';

/**
 * Moderator configuration
 */
export interface ModeratorConfig {
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	/** Claude token-source opt-in (Claude Code moderator only). */
	enableMaestroP?: boolean;
	/** Refines enableMaestroP: 'interactive' (always TUI) vs 'dynamic' (auto-switch). */
	maestroPMode?: 'interactive' | 'dynamic';
	/** Optional maestro-p script override. */
	maestroPPath?: string;
}

/**
 * Participant definition
 */
export interface Participant {
	name: string;
	agentId: string;
	sessionId: string;
	addedAt: number;
}

/**
 * Chat message
 */
export interface ChatMessage {
	timestamp: string;
	from: string;
	content: string;
}

/**
 * History entry
 */
export interface GroupChatHistoryEntry {
	id: string;
	timestamp: number;
	summary: string;
	participantName: string;
	participantColor: string;
	type: 'user' | 'delegation' | 'response' | 'synthesis' | 'error';
	elapsedTimeMs?: number;
	tokenCount?: number;
	cost?: number;
	fullResponse?: string;
}

/**
 * Moderator usage stats
 */
export interface ModeratorUsage {
	contextUsage: number;
	totalCost: number;
	tokenCount: number;
}

/**
 * Creates the Group Chat API object for preload exposure
 */
export function createGroupChatApi() {
	return {
		// Storage
		create: (
			name: string,
			moderatorAgentId: string,
			moderatorConfig?: ModeratorConfig,
			requireIdleParticipants?: boolean
		) =>
			ipcRenderer.invoke(
				'groupChat:create',
				name,
				moderatorAgentId,
				moderatorConfig,
				requireIdleParticipants
			),

		list: () => ipcRenderer.invoke('groupChat:list'),

		load: (id: string) => ipcRenderer.invoke('groupChat:load', id),

		delete: (id: string) => ipcRenderer.invoke('groupChat:delete', id),

		rename: (id: string, name: string) => ipcRenderer.invoke('groupChat:rename', id, name),

		update: (
			id: string,
			updates: {
				name?: string;
				moderatorAgentId?: string;
				moderatorConfig?: ModeratorConfig;
				requireIdleParticipants?: boolean;
			}
		) => ipcRenderer.invoke('groupChat:update', id, updates),

		archive: (id: string, archived: boolean) =>
			ipcRenderer.invoke('groupChat:archive', id, archived),

		// Chat log
		appendMessage: (id: string, from: string, content: string) =>
			ipcRenderer.invoke('groupChat:appendMessage', id, from, content),

		getMessages: (id: string) => ipcRenderer.invoke('groupChat:getMessages', id),

		saveImage: (id: string, imageData: string, filename: string) =>
			ipcRenderer.invoke('groupChat:saveImage', id, imageData, filename),

		// Moderator
		startModerator: (id: string) => ipcRenderer.invoke('groupChat:startModerator', id),

		sendToModerator: (id: string, message: string, images?: string[], readOnly?: boolean) =>
			ipcRenderer.invoke('groupChat:sendToModerator', id, message, images, readOnly),

		// Execution queue. The queue lives in MAIN, so every one of these returns
		// the whole state and main also broadcasts it on `groupChat:queueState` -
		// a client renders what it is told rather than its own private copy, which
		// is what made a phone's queue invisible to the desktop.
		submitMessage: (id: string, item: unknown) =>
			ipcRenderer.invoke('groupChat:submitMessage', id, item),
		getQueue: (id: string) => ipcRenderer.invoke('groupChat:getQueue', id),
		queueAdd: (id: string, item: unknown) => ipcRenderer.invoke('groupChat:queueAdd', id, item),
		queueRemove: (id: string, itemId: string) =>
			ipcRenderer.invoke('groupChat:queueRemove', id, itemId),
		queueReorder: (id: string, itemId: string, toIndex: number) =>
			ipcRenderer.invoke('groupChat:queueReorder', id, itemId, toIndex),
		queueResume: (id: string) => ipcRenderer.invoke('groupChat:queueResume', id),
		/** Steer a queued message into the running round. Resolves a GroupChatSteerResult. */
		queueSteer: (id: string, itemId: string): Promise<GroupChatSteerResult> =>
			ipcRenderer.invoke('groupChat:queueSteer', id, itemId),
		/** Steer new text into the running round. Queues nothing; resolves a GroupChatSteerResult. */
		steerNew: (id: string, text: string, readOnly?: boolean): Promise<GroupChatSteerResult> =>
			ipcRenderer.invoke('groupChat:steerNew', id, text, readOnly),
		/** Edit one queued message. Resolves `{ state, outcome }`. */
		queueEdit: (id: string, itemId: string, patch: { text: string; images?: string[] }) =>
			ipcRenderer.invoke('groupChat:queueEdit', id, itemId, patch),
		onQueueState: (callback: (groupChatId: string, state: unknown) => void) => {
			const handler = (_e: unknown, groupChatId: string, state: unknown) =>
				callback(groupChatId, state);
			ipcRenderer.on('groupChat:queueState', handler);
			return () => ipcRenderer.removeListener('groupChat:queueState', handler);
		},
		stopModerator: (id: string) => ipcRenderer.invoke('groupChat:stopModerator', id),

		stopAll: (id: string) => ipcRenderer.invoke('groupChat:stopAll', id),

		reportAutoRunComplete: (groupChatId: string, participantName: string, summary: string) =>
			ipcRenderer.invoke('groupChat:reportAutoRunComplete', groupChatId, participantName, summary),

		getModeratorSessionId: (id: string) =>
			ipcRenderer.invoke('groupChat:getModeratorSessionId', id),

		// Staged workflow runs: read the run, approve its plan, or cancel it
		workflowAction: (
			id: string,
			action: GroupChatWorkflowAction
		): Promise<GroupChatWorkflowActionResult> =>
			ipcRenderer.invoke('groupChat:workflowAction', id, action),

		// Participants
		addParticipant: (id: string, name: string, agentId: string, cwd?: string) =>
			ipcRenderer.invoke('groupChat:addParticipant', id, name, agentId, cwd),

		sendToParticipant: (id: string, name: string, message: string, images?: string[]) =>
			ipcRenderer.invoke('groupChat:sendToParticipant', id, name, message, images),

		removeParticipant: (id: string, name: string) =>
			ipcRenderer.invoke('groupChat:removeParticipant', id, name),

		resetParticipantContext: (
			id: string,
			name: string,
			cwd?: string
		): Promise<{ newAgentSessionId: string }> =>
			ipcRenderer.invoke('groupChat:resetParticipantContext', id, name, cwd),

		// History
		getHistory: (id: string) => ipcRenderer.invoke('groupChat:getHistory', id),

		addHistoryEntry: (id: string, entry: Omit<GroupChatHistoryEntry, 'id'>) =>
			ipcRenderer.invoke('groupChat:addHistoryEntry', id, entry),

		deleteHistoryEntry: (groupChatId: string, entryId: string) =>
			ipcRenderer.invoke('groupChat:deleteHistoryEntry', groupChatId, entryId),

		clearHistory: (id: string) => ipcRenderer.invoke('groupChat:clearHistory', id),

		getHistoryFilePath: (id: string) => ipcRenderer.invoke('groupChat:getHistoryFilePath', id),

		// Export
		getImages: (id: string): Promise<Record<string, string>> =>
			ipcRenderer.invoke('groupChat:getImages', id),

		// Events
		onMessage: (callback: (groupChatId: string, message: ChatMessage) => void) => {
			const handler = (_: any, groupChatId: string, message: ChatMessage) =>
				callback(groupChatId, message);
			ipcRenderer.on('groupChat:message', handler);
			return () => ipcRenderer.removeListener('groupChat:message', handler);
		},

		onStateChange: (
			callback: (
				groupChatId: string,
				state: 'idle' | 'moderator-thinking' | 'agent-working'
			) => void
		) => {
			const handler = (
				_: any,
				groupChatId: string,
				state: 'idle' | 'moderator-thinking' | 'agent-working'
			) => callback(groupChatId, state);
			ipcRenderer.on('groupChat:stateChange', handler);
			return () => ipcRenderer.removeListener('groupChat:stateChange', handler);
		},

		onParticipantsChanged: (
			callback: (groupChatId: string, participants: Participant[]) => void
		) => {
			const handler = (_: any, groupChatId: string, participants: Participant[]) =>
				callback(groupChatId, participants);
			ipcRenderer.on('groupChat:participantsChanged', handler);
			return () => ipcRenderer.removeListener('groupChat:participantsChanged', handler);
		},

		onModeratorUsage: (callback: (groupChatId: string, usage: ModeratorUsage) => void) => {
			const handler = (_: any, groupChatId: string, usage: ModeratorUsage) =>
				callback(groupChatId, usage);
			ipcRenderer.on('groupChat:moderatorUsage', handler);
			return () => ipcRenderer.removeListener('groupChat:moderatorUsage', handler);
		},

		onHistoryEntry: (callback: (groupChatId: string, entry: GroupChatHistoryEntry) => void) => {
			const handler = (_: any, groupChatId: string, entry: GroupChatHistoryEntry) =>
				callback(groupChatId, entry);
			ipcRenderer.on('groupChat:historyEntry', handler);
			return () => ipcRenderer.removeListener('groupChat:historyEntry', handler);
		},

		onParticipantState: (
			callback: (groupChatId: string, participantName: string, state: 'idle' | 'working') => void
		) => {
			const handler = (
				_: any,
				groupChatId: string,
				participantName: string,
				state: 'idle' | 'working'
			) => callback(groupChatId, participantName, state);
			ipcRenderer.on('groupChat:participantState', handler);
			return () => ipcRenderer.removeListener('groupChat:participantState', handler);
		},

		onParticipantLiveOutput: (
			callback: (groupChatId: string, participantName: string, chunk: string) => void
		) => {
			const handler = (_: any, groupChatId: string, participantName: string, chunk: string) =>
				callback(groupChatId, participantName, chunk);
			ipcRenderer.on('groupChat:participantLiveOutput', handler);
			return () => ipcRenderer.removeListener('groupChat:participantLiveOutput', handler);
		},

		onAutoRunTriggered: (
			callback: (
				groupChatId: string,
				participantName: string,
				filename?: string,
				agentId?: string
			) => void
		) => {
			const handler = (
				_: any,
				groupChatId: string,
				participantName: string,
				filename?: string,
				agentId?: string
			) => callback(groupChatId, participantName, filename, agentId);
			ipcRenderer.on('groupChat:autoRunTriggered', handler);
			return () => ipcRenderer.removeListener('groupChat:autoRunTriggered', handler);
		},

		onAutoRunBatchComplete: (callback: (groupChatId: string, participantName: string) => void) => {
			const handler = (_: any, groupChatId: string, participantName: string) =>
				callback(groupChatId, participantName);
			ipcRenderer.on('groupChat:autoRunBatchComplete', handler);
			return () => ipcRenderer.removeListener('groupChat:autoRunBatchComplete', handler);
		},

		onModeratorSessionIdChanged: (callback: (groupChatId: string, sessionId: string) => void) => {
			const handler = (_: any, groupChatId: string, sessionId: string) =>
				callback(groupChatId, sessionId);
			ipcRenderer.on('groupChat:moderatorSessionIdChanged', handler);
			return () => ipcRenderer.removeListener('groupChat:moderatorSessionIdChanged', handler);
		},

		onWorkflowRunChanged: (
			callback: (groupChatId: string, run: GroupChatWorkflowRun | null) => void
		) => {
			const handler = (_: any, groupChatId: string, run: GroupChatWorkflowRun | null) =>
				callback(groupChatId, run);
			ipcRenderer.on('groupChat:workflowRunChanged', handler);
			return () => ipcRenderer.removeListener('groupChat:workflowRunChanged', handler);
		},
	};
}

export type GroupChatApi = ReturnType<typeof createGroupChatApi>;
