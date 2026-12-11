import { ipcRenderer } from 'electron';
import type { AITabData } from '../../web-server/types';
import type { MediaOpenMode } from '../../../shared/mediaTypes';
import type { OpenUiSurfaceRequest } from '../../../shared/uiSurfaces';
import type { SnoozeCommandRequest, SnoozeCommandResult } from '../../../shared/snoozeCommands';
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
	ThroughputGaugeCommandRequest,
	ThroughputGaugeCommandResult,
} from '../../../shared/throughputGaugeCommands';
import type {
	AccountCommandRequest,
	AccountCommandResult,
} from '../../../shared/agentAccountCommands';

export function createTabRemoteApi() {
	return {
		/**
		 * Subscribe to remote tab selection from web interface
		 */
		onRemoteSelectTab: (
			callback: (sessionId: string, tabId: string, aiTabs?: AITabData[]) => void
		): (() => void) => {
			const handler = (_: unknown, sessionId: string, tabId: string, aiTabs?: AITabData[]) =>
				callback(sessionId, tabId, aiTabs);
			ipcRenderer.on('remote:selectTab', handler);
			return () => ipcRenderer.removeListener('remote:selectTab', handler);
		},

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
		): (() => void) => {
			const handler = (
				_: unknown,
				sessionId: string,
				responseChannel: string,
				background?: boolean,
				tabId?: string
			) =>
				typeof tabId === 'string'
					? callback(sessionId, responseChannel, background === true, tabId)
					: callback(sessionId, responseChannel, background === true);
			ipcRenderer.on('remote:newTab', handler);
			return () => ipcRenderer.removeListener('remote:newTab', handler);
		},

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
		): (() => void) => {
			const handler = (_: unknown, sessionId: string, tabId: string, responseChannel: string) =>
				callback(sessionId, tabId, responseChannel);
			ipcRenderer.on('remote:closeTab', handler);
			return () => ipcRenderer.removeListener('remote:closeTab', handler);
		},
		/** Reply after the owner has applied (or declined) a close. */
		sendRemoteCloseTabResponse: (responseChannel: string, closed: boolean): void => {
			ipcRenderer.send(responseChannel, closed);
		},
		/** Subscribe to a restore of a specific closed AI conversation. */
		onRemoteReopenTab: (
			callback: (sessionId: string, tabId: string, responseChannel: string) => void
		): (() => void) => {
			const handler = (_: unknown, sessionId: string, tabId: string, responseChannel: string) =>
				callback(sessionId, tabId, responseChannel);
			ipcRenderer.on('remote:reopenTab', handler);
			return () => ipcRenderer.removeListener('remote:reopenTab', handler);
		},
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
		): (() => void) => {
			const handler = (
				_: unknown,
				sessionId: string,
				tabId: string,
				newName: string,
				responseChannel: string
			) => callback(sessionId, tabId, newName, responseChannel);
			ipcRenderer.on('remote:renameTab', handler);
			return () => ipcRenderer.removeListener('remote:renameTab', handler);
		},

		sendRemoteRenameTabResponse: (
			responseChannel: string,
			result: { success: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote star tab from web interface
		 */
		onRemoteStarTab: (
			callback: (sessionId: string, tabId: string, starred: boolean) => void
		): (() => void) => {
			const handler = (_: unknown, sessionId: string, tabId: string, starred: boolean) =>
				callback(sessionId, tabId, starred);
			ipcRenderer.on('remote:starTab', handler);
			return () => ipcRenderer.removeListener('remote:starTab', handler);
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
		): (() => void) => {
			const handler = (_: unknown, request: SnoozeCommandRequest, responseChannel: string) =>
				callback(request, responseChannel);
			ipcRenderer.on('remote:snoozeCommand', handler);
			return () => ipcRenderer.removeListener('remote:snoozeCommand', handler);
		},

		/**
		 * Subscribe to a remote account command (`maestro-cli account`). Same
		 * contract as `onRemoteSnoozeCommand`: the caller is waiting on the reply.
		 */
		onRemoteAccountCommand: (
			callback: (request: AccountCommandRequest, responseChannel: string) => void
		): (() => void) => {
			const handler = (_: unknown, request: AccountCommandRequest, responseChannel: string) =>
				callback(request, responseChannel);
			ipcRenderer.on('remote:accountCommand', handler);
			return () => ipcRenderer.removeListener('remote:accountCommand', handler);
		},

		sendRemoteAccountCommandResponse: (
			responseChannel: string,
			result: AccountCommandResult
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
		): (() => void) => {
			const handler = (_: unknown, request: ClosedTabCommandRequest, responseChannel: string) =>
				callback(request, responseChannel);
			ipcRenderer.on('remote:closedTabCommand', handler);
			return () => ipcRenderer.removeListener('remote:closedTabCommand', handler);
		},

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
		): (() => void) => {
			const handler = (_: unknown, request: RecallCommandRequest, responseChannel: string) =>
				callback(request, responseChannel);
			ipcRenderer.on('remote:recallCommand', handler);
			return () => ipcRenderer.removeListener('remote:recallCommand', handler);
		},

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
		): (() => void) => {
			const handler = (_: unknown, request: MessagePinCommandRequest, responseChannel: string) =>
				callback(request, responseChannel);
			ipcRenderer.on('remote:messagePinCommand', handler);
			return () => ipcRenderer.removeListener('remote:messagePinCommand', handler);
		},

		sendRemoteMessagePinCommandResponse: (
			responseChannel: string,
			result: MessagePinCommandResult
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
		): (() => void) => {
			const handler = (
				_: unknown,
				request: ThroughputGaugeCommandRequest,
				responseChannel: string
			) => callback(request, responseChannel);
			ipcRenderer.on('remote:throughputGaugeCommand', handler);
			return () => ipcRenderer.removeListener('remote:throughputGaugeCommand', handler);
		},

		sendRemoteThroughputGaugeCommandResponse: (
			responseChannel: string,
			result: ThroughputGaugeCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote reorder tab from web interface
		 */
		onRemoteReorderTab: (
			callback: (sessionId: string, fromIndex: number, toIndex: number) => void
		): (() => void) => {
			const handler = (_: unknown, sessionId: string, fromIndex: number, toIndex: number) =>
				callback(sessionId, fromIndex, toIndex);
			ipcRenderer.on('remote:reorderTab', handler);
			return () => ipcRenderer.removeListener('remote:reorderTab', handler);
		},

		/**
		 * Subscribe to remote bookmark toggle from web interface
		 */
		onRemoteToggleBookmark: (callback: (sessionId: string) => void): (() => void) => {
			const handler = (_: unknown, sessionId: string) => callback(sessionId);
			ipcRenderer.on('remote:toggleBookmark', handler);
			return () => ipcRenderer.removeListener('remote:toggleBookmark', handler);
		},

		/**
		 * Subscribe to remote open file tab from web interface.
		 *
		 * `background: true` creates the preview tab without moving the view at all:
		 * neither the active agent nor the active tab within any agent changes.
		 * `switchToAgent: false` is the older, weaker `--no-switch` ask - stay on
		 * the current agent, but still activate the tab inside the target one.
		 * `mediaMode: 'queue'` adds audio/video to the player without playing it.
		 */
		onRemoteOpenFileTab: (
			callback: (
				sessionId: string,
				filePath: string,
				options: { background: boolean; switchToAgent: boolean; mediaMode: MediaOpenMode }
			) => void
		): (() => void) => {
			const handler = (
				_: unknown,
				sessionId: string,
				filePath: string,
				options?: { background?: boolean; switchToAgent?: boolean; mediaMode?: MediaOpenMode }
			) =>
				callback(sessionId, filePath, {
					background: options?.background === true,
					switchToAgent: options?.switchToAgent !== false,
					mediaMode: options?.mediaMode === 'queue' ? 'queue' : 'play',
				});
			ipcRenderer.on('remote:openFileTab', handler);
			return () => ipcRenderer.removeListener('remote:openFileTab', handler);
		},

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
		): (() => void) => {
			const handler = (
				_: unknown,
				params: { sessionId: string; files?: string[]; directory?: string; focusPath?: string }
			) => callback(params);
			ipcRenderer.on('remote:openDocumentGraph', handler);
			return () => ipcRenderer.removeListener('remote:openDocumentGraph', handler);
		},

		/**
		 * Subscribe to remote refresh file tree from web interface
		 */
		onRemoteRefreshFileTree: (callback: (sessionId: string) => void): (() => void) => {
			const handler = (_: unknown, sessionId: string) => callback(sessionId);
			ipcRenderer.on('remote:refreshFileTree', handler);
			return () => ipcRenderer.removeListener('remote:refreshFileTree', handler);
		},

		/**
		 * Subscribe to a remote request to open one of the app's modals /
		 * dashboards (from `maestro-cli open`). `surface` is a `UiSurface.id`
		 * and `tab` (when present) has already been validated against it in
		 * the main process.
		 */
		onRemoteOpenModal: (callback: (params: OpenUiSurfaceRequest) => void): (() => void) => {
			const handler = (_: unknown, params: OpenUiSurfaceRequest) => callback(params);
			ipcRenderer.on('remote:openModal', handler);
			return () => ipcRenderer.removeListener('remote:openModal', handler);
		},
	};
}
