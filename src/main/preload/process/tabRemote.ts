import { ipcRenderer } from 'electron';
import type { AITabData } from '../../web-server/types';
import type { MediaOpenMode } from '../../../shared/mediaTypes';
import type { SnoozeCommandRequest, SnoozeCommandResult } from '../../../shared/snoozeCommands';
import type { DraftCommandRequest, DraftCommandResult } from '../../../shared/draftCommands';
import type {
	AccountCommandRequest,
	AccountCommandResult,
} from '../../../shared/agentAccountCommands';
import type {
	ChatShellCommandRequest,
	ChatShellCommandResult,
} from '../../../shared/chatShellCommands';
import type { ReopenClosedTabResult } from '../../../shared/reopenClosedTab';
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
			callback: (sessionId: string, responseChannel: string, background?: boolean) => void
		): (() => void) => {
			const handler = (
				_: unknown,
				sessionId: string,
				responseChannel: string,
				background?: boolean
			) => callback(sessionId, responseChannel, background === true);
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
		 * Subscribe to remote close tab from web interface
		 */
		onRemoteCloseTab: (callback: (sessionId: string, tabId: string) => void): (() => void) => {
			const handler = (_: unknown, sessionId: string, tabId: string) => callback(sessionId, tabId);
			ipcRenderer.on('remote:closeTab', handler);
			return () => ipcRenderer.removeListener('remote:closeTab', handler);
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
		): (() => void) => {
			const handler = (
				_: unknown,
				sessionId: string,
				tabId: string,
				starred: boolean,
				responseChannel: string
			) => callback(sessionId, tabId, starred, responseChannel);
			ipcRenderer.on('remote:starTab', handler);
			return () => ipcRenderer.removeListener('remote:starTab', handler);
		},

		sendRemoteStarTabResponse: (responseChannel: string, result: StarTabResult): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote Reopen Closed Tab (`maestro-cli tab reopen`). A
		 * round trip: the answer names the tab that came back, or says the
		 * agent's closed-tab history was empty.
		 */
		onRemoteReopenClosedTab: (
			callback: (sessionId: string, background: boolean, responseChannel: string) => void
		): (() => void) => {
			const handler = (
				_: unknown,
				sessionId: string,
				background: boolean,
				responseChannel: string
			) => callback(sessionId, background, responseChannel);
			ipcRenderer.on('remote:reopenClosedTab', handler);
			return () => ipcRenderer.removeListener('remote:reopenClosedTab', handler);
		},

		sendRemoteReopenClosedTabResponse: (
			responseChannel: string,
			result: ReopenClosedTabResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote draft verb (`maestro-cli drafts`). A round trip,
		 * like the snooze verbs: the caller is told what was listed, edited,
		 * sent or deleted.
		 */
		onRemoteDraftCommand: (
			callback: (request: DraftCommandRequest, responseChannel: string) => void
		): (() => void) => {
			const handler = (_: unknown, request: DraftCommandRequest, responseChannel: string) =>
				callback(request, responseChannel);
			ipcRenderer.on('remote:draftCommand', handler);
			return () => ipcRenderer.removeListener('remote:draftCommand', handler);
		},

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

		/**
		 * Subscribe to a remote chat shell command (`maestro-cli dispatch --shell`,
		 * `maestro-cli shell`). Same contract as `onRemoteSnoozeCommand`.
		 */
		onRemoteChatShellCommand: (
			callback: (request: ChatShellCommandRequest, responseChannel: string) => void
		): (() => void) => {
			const handler = (_: unknown, request: ChatShellCommandRequest, responseChannel: string) =>
				callback(request, responseChannel);
			ipcRenderer.on('remote:chatShellCommand', handler);
			return () => ipcRenderer.removeListener('remote:chatShellCommand', handler);
		},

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
		 * Subscribe to a remote tab move (`maestro-cli tab move`). A round trip:
		 * the answer says where the tab was and where it is now, or why it stayed.
		 */
		onRemoteReorderTab: (
			callback: (sessionId: string, tabId: string, toIndex: number, responseChannel: string) => void
		): (() => void) => {
			const handler = (
				_: unknown,
				sessionId: string,
				tabId: string,
				toIndex: number,
				responseChannel: string
			) => callback(sessionId, tabId, toIndex, responseChannel);
			ipcRenderer.on('remote:reorderTab', handler);
			return () => ipcRenderer.removeListener('remote:reorderTab', handler);
		},

		sendRemoteReorderTabResponse: (responseChannel: string, result: ReorderTabResult): void => {
			ipcRenderer.send(responseChannel, result);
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
				}
			) => void
		): (() => void) => {
			const handler = (
				_: unknown,
				sessionId: string,
				filePath: string,
				options?: {
					background?: boolean;
					switchToAgent?: boolean;
					mediaMode?: MediaOpenMode;
					heading?: string;
				}
			) =>
				callback(sessionId, filePath, {
					background: options?.background === true,
					switchToAgent: options?.switchToAgent !== false,
					mediaMode: options?.mediaMode === 'queue' ? 'queue' : 'play',
					...(options?.heading ? { heading: options.heading } : {}),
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
		 * the main process. A round trip: the caller is told whether the
		 * surface appeared, or why it did not.
		 */
		onRemoteOpenModal: (
			callback: (params: { surface: string; tab?: string }, responseChannel: string) => void
		): (() => void) => {
			const handler = (
				_: unknown,
				params: { surface: string; tab?: string },
				responseChannel: string
			) => callback(params, responseChannel);
			ipcRenderer.on('remote:openModal', handler);
			return () => ipcRenderer.removeListener('remote:openModal', handler);
		},

		sendRemoteOpenModalResponse: (responseChannel: string, result: OpenSurfaceResult): void => {
			ipcRenderer.send(responseChannel, result);
		},
	};
}
