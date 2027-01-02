import { ipcRenderer } from 'electron';
import { subscribeIpc } from '../ipc-helpers';
import type { AITabData } from '../../web-server/types';
import type { MediaOpenMode } from '../../../shared/mediaTypes';
import type { OpenUiSurfaceRequest } from '../../../shared/uiSurfaces';
import type { SnoozeCommandRequest, SnoozeCommandResult } from '../../../shared/snoozeCommands';
import type { DraftCommandRequest, DraftCommandResult } from '../../../shared/draftCommands';
import type {
	ClosedTabCommandRequest,
	ClosedTabCommandResult,
} from '../../../shared/closedTabCommands';
import type { RecallCommandRequest, RecallCommandResult } from '../../../shared/recallCommands';
import type {
	MessagePinCommandRequest,
	MessagePinCommandResult,
} from '../../../shared/messagePinCommands';
import type {
	DeclinedStepCommandRequest,
	DeclinedStepCommandResult,
} from '../../../shared/declinedStepCommands';
import type {
	AutoDriveFilterCommandRequest,
	AutoDriveFilterCommandResult,
} from '../../../shared/autoDriveFilterCommand';
import type { MessageDeleteRequest, MessageDeleteResult } from '../../../shared/messageDeletion';
import type { NavigateRequest, NavigateResult } from '../../../shared/interfaceNavigation';
import type { SessionRefreshRequest, SessionRefreshResult } from '../../../shared/sessionRefresh';
import type {
	AgentErrorClearRequest,
	AgentErrorClearResult,
} from '../../../shared/agentErrorClear';
import type {
	ThroughputGaugeCommandRequest,
	ThroughputGaugeCommandResult,
} from '../../../shared/throughputGaugeCommands';
import type {
	AccountCommandRequest,
	AccountCommandResult,
} from '../../../shared/agentAccountCommands';
import type {
	ChatShellCommandRequest,
	ChatShellCommandResult,
} from '../../../shared/chatShellCommands';
import type { StarTabResult } from '../../../shared/starTab';
import type { ReorderTabResult } from '../../../shared/reorderTab';
import type { OpenSurfaceResult } from '../../../shared/uiSurfaces';

export function createTabRemoteApi() {
	return {
		/**
		 * Subscribe to remote tab selection from web interface
		 */
		onRemoteSelectTab: (
			callback: (sessionId: string, tabId: string, aiTabs?: AITabData[]) => void
		): (() => void) => subscribeIpc('remote:selectTab', callback),

		/**
		 * Subscribe to remote new tab from web interface
		 */
		onRemoteNewTab: (
			callback: (
				sessionId: string,
				responseChannel: string,
				background?: boolean,
				tabId?: string
			) => void
		): (() => void) =>
			subscribeIpc(
				'remote:newTab',
				(sessionId: string, responseChannel: string, background?: boolean, tabId?: string) =>
					typeof tabId === 'string'
						? callback(sessionId, responseChannel, background === true, tabId)
						: callback(sessionId, responseChannel, background === true)
			),

		/**
		 * Send response for remote new tab
		 */
		sendRemoteNewTabResponse: (responseChannel: string, result: { tabId: string } | null): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a request to land on one specific AI tab.
		 *
		 * Separate from `onRemoteSelectTab` because this one ANSWERS: the caller
		 * (A Cappella's dispatch executor) has to know whether the tab was simply
		 * focused, woken out of a snooze, or reopened from the closed-tab history,
		 * and only the renderer can tell it apart.
		 */
		onRemoteFocusAiTab: (
			callback: (sessionId: string, tabId: string, responseChannel: string) => void
		): (() => void) => {
			const handler = (_: unknown, sessionId: string, tabId: string, responseChannel: string) =>
				callback(sessionId, tabId, responseChannel);
			ipcRenderer.on('remote:focusAiTab', handler);
			return () => ipcRenderer.removeListener('remote:focusAiTab', handler);
		},

		/**
		 * Subscribe to `navigate_command` (`maestro-cli nav` and the voice
		 * Operator): the keyboard's own Next / Previous Unread, Agent, and Tab
		 * walks, the unread filters, and a read of where the window is. A round
		 * trip: every verb answers with where the window landed.
		 */
		onRemoteNavigateCommand: (
			callback: (request: NavigateRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:navigateCommand', callback),

		/** Send the answer for `remote:navigateCommand`. */
		sendRemoteNavigateCommandResponse: (responseChannel: string, result: NavigateResult): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Send response for a remote AI tab focus
		 */
		sendRemoteFocusAiTabResponse: (
			responseChannel: string,
			result: {
				ok: boolean;
				tabId?: string;
				action?: 'focused' | 'woke' | 'reopened';
				reason?: string;
			}
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote close tab from web interface
		 */
		onRemoteCloseTab: (
			callback: (sessionId: string, tabId: string, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:closeTab', callback),
		/** Reply after the owner has applied (or declined) a close. */
		sendRemoteCloseTabResponse: (responseChannel: string, closed: boolean): void => {
			ipcRenderer.send(responseChannel, closed);
		},
		/** Subscribe to a restore of a specific closed AI conversation. */
		onRemoteReopenTab: (
			callback: (sessionId: string, tabId: string, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:reopenTab', callback),
		/** Reply with the restored tab's canonical id, or null if it could not be restored. */
		sendRemoteReopenTabResponse: (
			responseChannel: string,
			result: { tabId: string } | null
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote rename tab from web interface
		 */
		onRemoteRenameTab: (
			callback: (sessionId: string, tabId: string, newName: string, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:renameTab', callback),

		sendRemoteRenameTabResponse: (
			responseChannel: string,
			result: { success: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote star / unstar (`maestro-cli tab star`). A round
		 * trip: the answer says whether the star took, or why it was refused.
		 */
		onRemoteStarTab: (
			callback: (
				sessionId: string,
				tabId: string,
				starred: boolean,
				responseChannel: string
			) => void
		): (() => void) => subscribeIpc('remote:starTab', callback),

		sendRemoteStarTabResponse: (responseChannel: string, result: StarTabResult): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote draft verb (`maestro-cli drafts`). A round trip,
		 * like the snooze verbs: the caller is told what was listed, edited,
		 * sent or deleted.
		 */
		onRemoteDraftCommand: (
			callback: (request: DraftCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:draftCommand', callback),

		sendRemoteDraftCommandResponse: (responseChannel: string, result: DraftCommandResult): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote snooze verb (`maestro-cli snooze`).
		 *
		 * A round trip rather than a fire-and-forget send: every verb answers the
		 * caller with what it parked, woke, or listed, so the response channel is
		 * part of the contract rather than an optimization.
		 */
		onRemoteSnoozeCommand: (
			callback: (request: SnoozeCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:snoozeCommand', callback),

		/**
		 * Subscribe to a remote account command (`maestro-cli account`). Same
		 * contract as `onRemoteSnoozeCommand`: the caller is waiting on the reply.
		 */
		onRemoteAccountCommand: (
			callback: (request: AccountCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:accountCommand', callback),

		sendRemoteAccountCommandResponse: (
			responseChannel: string,
			result: AccountCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote chat shell command (`maestro-cli dispatch --shell`,
		 * `maestro-cli shell`). Same contract as `onRemoteSnoozeCommand`.
		 */
		onRemoteChatShellCommand: (
			callback: (request: ChatShellCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:chatShellCommand', callback),

		sendRemoteChatShellCommandResponse: (
			responseChannel: string,
			result: ChatShellCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		sendRemoteSnoozeCommandResponse: (
			responseChannel: string,
			result: SnoozeCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote closed-tab verb (`maestro-cli tab closed` /
		 * `tab reopen`). A round trip: the caller is told what is on the stack or
		 * which tab came back.
		 */
		onRemoteClosedTabCommand: (
			callback: (request: ClosedTabCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:closedTabCommand', callback),

		sendRemoteClosedTabCommandResponse: (
			responseChannel: string,
			result: ClosedTabCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote Recall verb (`maestro-cli recall search` /
		 * `recall open`). A round trip: the caller is told the hits, or which
		 * message the desktop jumped to.
		 */
		onRemoteRecallCommand: (
			callback: (request: RecallCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:recallCommand', callback),

		sendRemoteRecallCommandResponse: (
			responseChannel: string,
			result: RecallCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote message-pin verb (`maestro-cli tab pins ...`). A
		 * round trip: every verb answers with the tab's pins after it ran.
		 */
		onRemoteMessagePinCommand: (
			callback: (request: MessagePinCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:messagePinCommand', callback),

		sendRemoteMessagePinCommandResponse: (
			responseChannel: string,
			result: MessagePinCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to a declined-step verb (`maestro-cli tab refusals ...`). A round trip. */
		onRemoteDeclinedStepCommand: (
			callback: (request: DeclinedStepCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:declinedStepCommand', callback),

		sendRemoteDeclinedStepCommandResponse: (
			responseChannel: string,
			result: DeclinedStepCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to `maestro-cli auto-drive filter`. A round trip. */
		onRemoteAutoDriveFilterCommand: (
			callback: (request: AutoDriveFilterCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:autoDriveFilterCommand', callback),

		sendRemoteAutoDriveFilterCommandResponse: (
			responseChannel: string,
			result: AutoDriveFilterCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote message Delete (`maestro-cli tab delete-message`, a Federation
		 * client deleting a hosted agent's message). A round trip: answered with the removed ids.
		 */
		onRemoteDeleteMessage: (
			callback: (request: MessageDeleteRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:deleteMessage', callback),

		sendRemoteDeleteMessageResponse: (
			responseChannel: string,
			result: MessageDeleteResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote Refresh Session from Disk (`maestro-cli tab refresh`). A round
		 * trip: answered with what was reloaded, or why nothing was.
		 */
		onRemoteRefreshSession: (
			callback: (request: SessionRefreshRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:refreshSession', callback),

		sendRemoteRefreshSessionResponse: (
			responseChannel: string,
			result: SessionRefreshResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote Clear Error (`maestro-cli clear-error`). A round trip: answered
		 * with the tabs whose error was cleared.
		 */
		onRemoteClearAgentErrors: (
			callback: (request: AgentErrorClearRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:clearAgentErrors', callback),

		sendRemoteClearAgentErrorsResponse: (
			responseChannel: string,
			result: AgentErrorClearResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote Throughput Gauge verb (`maestro-cli
		 * throughput-gauge`). Main sends it to the primary window only. A round
		 * trip, like snooze: every verb answers with the gauge's status after it
		 * ran, so a script can verify the change.
		 */
		onRemoteThroughputGaugeCommand: (
			callback: (request: ThroughputGaugeCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:throughputGaugeCommand', callback),

		sendRemoteThroughputGaugeCommandResponse: (
			responseChannel: string,
			result: ThroughputGaugeCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote tab move (`maestro-cli tab move`). A round trip:
		 * the answer says where the tab was and where it is now, or why it stayed.
		 */
		onRemoteReorderTab: (
			callback: (sessionId: string, tabId: string, toIndex: number, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:reorderTab', callback),

		sendRemoteReorderTabResponse: (responseChannel: string, result: ReorderTabResult): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote bookmark toggle from web interface
		 */
		onRemoteToggleBookmark: (callback: (sessionId: string) => void): (() => void) =>
			subscribeIpc('remote:toggleBookmark', callback),

		/**
		 * Subscribe to remote open file tab from web interface.
		 *
		 * `background: true` creates the preview tab without moving the view at all:
		 * neither the active agent nor the active tab within any agent changes.
		 * `switchToAgent: false` is the older, weaker `--no-switch` ask - stay on
		 * the current agent, but still activate the tab inside the target one.
		 * `mediaMode: 'queue'` adds audio/video to the player without playing it.
		 * `heading` lands the preview on that heading of a markdown file.
		 */
		onRemoteOpenFileTab: (
			callback: (
				sessionId: string,
				filePath: string,
				options: {
					background: boolean;
					switchToAgent: boolean;
					mediaMode: MediaOpenMode;
					heading?: string;
					documentChat?: boolean;
				}
			) => void
		): (() => void) =>
			subscribeIpc(
				'remote:openFileTab',
				(
					sessionId: string,
					filePath: string,
					options?: {
						background?: boolean;
						switchToAgent?: boolean;
						mediaMode?: MediaOpenMode;
						heading?: string;
						documentChat?: boolean;
					}
				) =>
					callback(sessionId, filePath, {
						background: options?.background === true,
						switchToAgent: options?.switchToAgent !== false,
						mediaMode: options?.mediaMode === 'queue' ? 'queue' : 'play',
						...(options?.heading ? { heading: options.heading } : {}),
						...(options?.documentChat === true ? { documentChat: true } : {}),
					})
			),

		/**
		 * Subscribe to a remote request to render the Document Graph over an
		 * explicit set of documents (from `maestro-cli open-graph`). Paths are
		 * ABSOLUTE - the renderer relativizes them against the graph's own root,
		 * which is not always the cwd the caller resolved against.
		 */
		onRemoteOpenDocumentGraph: (
			callback: (params: {
				sessionId: string;
				files?: string[];
				directory?: string;
				focusPath?: string;
			}) => void
		): (() => void) => subscribeIpc('remote:openDocumentGraph', callback),

		/**
		 * Subscribe to remote refresh file tree from web interface
		 */
		onRemoteRefreshFileTree: (callback: (sessionId: string) => void): (() => void) =>
			subscribeIpc('remote:refreshFileTree', callback),

		/**
		 * Subscribe to a remote request to open one of the app's modals /
		 * dashboards (from `maestro-cli open`). `surface` is a `UiSurface.id`
		 * and `tab` (when present) has already been validated against it in
		 * the main process. A round trip: the caller is told whether the
		 * surface appeared, or why it did not.
		 */
		onRemoteOpenModal: (
			callback: (params: OpenUiSurfaceRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:openModal', callback),

		sendRemoteOpenModalResponse: (responseChannel: string, result: OpenSurfaceResult): void => {
			ipcRenderer.send(responseChannel, result);
		},
	};
}
