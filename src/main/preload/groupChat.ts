/**
 * Preload API for group chat operations
 *
 * Provides the window.maestro.groupChat namespace for:
 * - Group chat creation and management
 * - Moderator and participant control
 * - Chat history and messages
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type { GroupChatSteerResult } from '../../shared/groupChatSteering';
import type {
	GroupChatWorkflowAction,
	GroupChatWorkflowActionResult,
	GroupChatWorkflowStageEdit,
	GroupChatWorkflowRun,
} from '../../shared/group-chat-workflow-types';
import type { GroupChat, ModeratorConfig } from '../../shared/group-chat-types';

// One definition for the moderator config, shared with the main process and
// the renderer; a local copy here drifted and dropped sshRemoteConfig (#1895).
export type { ModeratorConfig };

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
		): Promise<GroupChat> =>
			ipcRenderer.invoke(
				'groupChat:create',
				name,
				moderatorAgentId,
				moderatorConfig,
				requireIdleParticipants
			),

		list: (): Promise<GroupChat[]> => ipcRenderer.invoke('groupChat:list'),

		load: (id: string): Promise<GroupChat | null> => ipcRenderer.invoke('groupChat:load', id),

		delete: (id: string): Promise<boolean> => ipcRenderer.invoke('groupChat:delete', id),

		rename: (id: string, name: string): Promise<GroupChat> =>
			ipcRenderer.invoke('groupChat:rename', id, name),

		update: (
			id: string,
			updates: {
				name?: string;
				moderatorAgentId?: string;
				moderatorConfig?: ModeratorConfig | null;
				requireIdleParticipants?: boolean;
			}
		): Promise<GroupChat> => ipcRenderer.invoke('groupChat:update', id, updates),

		archive: (id: string, archived: boolean): Promise<GroupChat> =>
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
		onQueueState: (callback: (groupChatId: string, state: unknown) => void) =>
			subscribeIpc('groupChat:queueState', callback),
		stopModerator: (id: string) => ipcRenderer.invoke('groupChat:stopModerator', id),

		stopAll: (id: string) => ipcRenderer.invoke('groupChat:stopAll', id),

		reportAutoRunComplete: (groupChatId: string, participantName: string, summary: string) =>
			ipcRenderer.invoke('groupChat:reportAutoRunComplete', groupChatId, participantName, summary),

		getModeratorSessionId: (id: string) =>
			ipcRenderer.invoke('groupChat:getModeratorSessionId', id),

		// Staged workflow runs: read the run, approve its plan, cancel it, dismiss a
		// finished one, or change a stage that has not started (`edit-stage` with its edit)
		workflowAction: (
			id: string,
			action: GroupChatWorkflowAction,
			edit?: GroupChatWorkflowStageEdit
		): Promise<GroupChatWorkflowActionResult> =>
			ipcRenderer.invoke('groupChat:workflowAction', id, action, edit),

		// Participants
		addParticipant: (id: string, name: string, agentId: string, cwd?: string) =>
			ipcRenderer.invoke('groupChat:addParticipant', id, name, agentId, cwd),

		sendToParticipant: (id: string, name: string, message: string, images?: string[]) =>
			ipcRenderer.invoke('groupChat:sendToParticipant', id, name, message, images),

		removeParticipant: (id: string, name: string): Promise<GroupChat | null> =>
			ipcRenderer.invoke('groupChat:removeParticipant', id, name),

		resetParticipantContext: (
			id: string,
			name: string,
			cwd?: string
		): Promise<{ newAgentSessionId: string }> =>
			ipcRenderer.invoke('groupChat:resetParticipantContext', id, name, cwd),

		// History
		getHistory: (id: string): Promise<GroupChatHistoryEntry[]> =>
			ipcRenderer.invoke('groupChat:getHistory', id),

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
		onMessage: (callback: (groupChatId: string, message: ChatMessage) => void) =>
			subscribeIpc('groupChat:message', callback),

		onStateChange: (
			callback: (
				groupChatId: string,
				state: 'idle' | 'moderator-thinking' | 'agent-working'
			) => void
		) => subscribeIpc('groupChat:stateChange', callback),

		onParticipantsChanged: (callback: (groupChatId: string, participants: Participant[]) => void) =>
			subscribeIpc('groupChat:participantsChanged', callback),

		onModeratorUsage: (callback: (groupChatId: string, usage: ModeratorUsage) => void) =>
			subscribeIpc('groupChat:moderatorUsage', callback),

		onHistoryEntry: (callback: (groupChatId: string, entry: GroupChatHistoryEntry) => void) =>
			subscribeIpc('groupChat:historyEntry', callback),

		onParticipantState: (
			callback: (groupChatId: string, participantName: string, state: 'idle' | 'working') => void
		) => subscribeIpc('groupChat:participantState', callback),

		onParticipantLiveOutput: (
			callback: (groupChatId: string, participantName: string, chunk: string) => void
		) => subscribeIpc('groupChat:participantLiveOutput', callback),

		onAutoRunTriggered: (
			callback: (
				groupChatId: string,
				participantName: string,
				filename?: string,
				agentId?: string
			) => void
		) => subscribeIpc('groupChat:autoRunTriggered', callback),

		onAutoRunBatchComplete: (callback: (groupChatId: string, participantName: string) => void) =>
			subscribeIpc('groupChat:autoRunBatchComplete', callback),

		onModeratorSessionIdChanged: (callback: (groupChatId: string, sessionId: string) => void) =>
			subscribeIpc('groupChat:moderatorSessionIdChanged', callback),

		onWorkflowRunChanged: (
			callback: (groupChatId: string, run: GroupChatWorkflowRun | null) => void
		) => subscribeIpc('groupChat:workflowRunChanged', callback),
	};
}

export type GroupChatApi = ReturnType<typeof createGroupChatApi>;
