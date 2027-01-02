/**
 * Preload API for web interface operations
 *
 * Provides the window.maestro.web, webserver, and live namespaces for:
 * - Broadcasting state to web clients
 * - Web server management
 * - Live session management
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type {
	AutoRunBroadcastState,
	AutoRunOwner,
	OrphanedAutoRun,
} from '../../shared/autoRunBroadcast';
import type { BatchRunConfig } from '../../shared/types';
import type { QueueSteerResult } from '../../shared/chatSteering';
import type { LiveModeSetResult, LiveModeStateEvent, LiveModeStatus } from '../../shared/liveMode';
import {
	REMOTE_ACCESS_ACTION_CHANNEL,
	REMOTE_ACCESS_CLOSE_CHANNEL,
	REMOTE_ACCESS_OPEN_CHANNEL,
	REMOTE_ACCESS_VISIBILITY_CHANNEL,
	type RemoteAccessAction,
	type RemoteAccessPayload,
	type RemoteAccessState,
} from '../../shared/remoteDesktopAccess';
import type { WebHttpsChange, WebHttpsStatus } from '../../shared/webHttps';
import type { AutoRunRemoteControl, AutoRunRemoteResult } from '../../shared/autoRunRemote';
import type { WizardRemoteAction, WizardRemoteResult } from '../../shared/wizardRemote';

/**
 * Auto Run state for broadcasting (canonical shape in shared/autoRunBroadcast.ts)
 */
export type AutoRunState = AutoRunBroadcastState;

/**
 * AI Tab state for broadcasting
 */
export interface AiTabState {
	id: string;
	agentSessionId: string | null;
	name: string | null;
	starred: boolean;
	inputValue: string;
	usageStats?: any;
	createdAt: number;
	state: 'idle' | 'busy';
	thinkingStartTime?: number | null;
}

/**
 * Creates the web interface API object for preload exposure
 */
export function createWebApi() {
	return {
		getAutoRunStates: () =>
			ipcRenderer.invoke('web:getAutoRunStates') as Promise<Record<string, AutoRunBroadcastState>>,
		startAutoRun: (sessionId: string, config: BatchRunConfig, folderPath: string) =>
			ipcRenderer.invoke(
				'web:startAutoRun',
				sessionId,
				config,
				folderPath
			) as Promise<AutoRunRemoteResult>,
		controlAutoRun: (sessionId: string, control: AutoRunRemoteControl) =>
			ipcRenderer.invoke('web:controlAutoRun', sessionId, control) as Promise<AutoRunRemoteResult>,
		/** Act on an inline wizard that runs in the desktop window owning `sessionId`. */
		controlWizard: (sessionId: string, tabId: string, action: WizardRemoteAction) =>
			ipcRenderer.invoke(
				'web:controlWizard',
				sessionId,
				tabId,
				action
			) as Promise<WizardRemoteResult>,
		/** Private host readiness probe; never exposed through the remote bridge. */
		onLiteReady: (getReady: () => boolean) =>
			subscribeIpc('remote:liteReady', (responseChannel: string) => {
				if (responseChannel.startsWith('remote:liteReady:response:')) {
					ipcRenderer.send(responseChannel, getReady());
				}
			}),

		// Atomically reserve one agent before a renderer starts an Auto Run. Main
		// owns the claim so simultaneous desktop/browser starts cannot both win.
		// `owner` records who started the run so a reload can hand it back (#1470).
		claimAutoRunStart: (sessionId: string, owner?: AutoRunOwner) =>
			ipcRenderer.invoke('web:claimAutoRunStart', sessionId, owner) as Promise<boolean>,
		releaseAutoRunStartClaim: (sessionId: string) =>
			ipcRenderer.invoke('web:releaseAutoRunStartClaim', sessionId) as Promise<boolean>,
		// The runs this client's previous page left running when it reloaded.
		takeOrphanedAutoRuns: (instanceId: string) =>
			ipcRenderer.invoke('web:takeOrphanedAutoRuns', instanceId) as Promise<
				OrphanedAutoRun<Partial<AutoRunBroadcastState>, BatchRunConfig>[]
			>,
		abandonAutoRunReclaim: (sessionId: string, instanceId: string) =>
			ipcRenderer.invoke('web:abandonAutoRunReclaim', sessionId, instanceId) as Promise<boolean>,

		// Create a tab in the Electron renderer, which owns canonical tab state.
		requestNewTab: (sessionId: string, background = false) =>
			ipcRenderer.invoke('web:requestNewTab', sessionId, background) as Promise<{
				tabId: string;
			} | null>,
		/** Wait for the owning renderer to close this conversation. */
		requestCloseTab: (sessionId: string, tabId: string) =>
			ipcRenderer.invoke('web:requestCloseTab', sessionId, tabId) as Promise<boolean>,
		requestRenameTab: (sessionId: string, tabId: string, newName: string) =>
			ipcRenderer.invoke('web:requestRenameTab', sessionId, tabId, newName) as Promise<{
				success: boolean;
				error?: string;
			}>,
		requestStarTab: (sessionId: string, tabId: string, starred: boolean) =>
			ipcRenderer.invoke('web:requestStarTab', sessionId, tabId, starred) as Promise<{
				success: boolean;
				error?: string;
			}>,
		requestMarkTabUnread: (sessionId: string, tabId: string, unread: boolean) =>
			ipcRenderer.invoke('web:requestMarkTabUnread', sessionId, tabId, unread) as Promise<{
				success: boolean;
				error?: string;
			}>,

		/** Restore the requested closed conversation on its owning desktop. */
		requestReopenTab: (sessionId: string, tabId: string) =>
			ipcRenderer.invoke('web:requestReopenTab', sessionId, tabId) as Promise<{
				tabId: string;
			} | null>,

		/** Steer a queued message into the running turn, from the desktop that owns the turn. */
		requestSteerQueueItem: (sessionId: string, itemId: string) =>
			ipcRenderer.invoke('web:requestSteerQueueItem', sessionId, itemId) as Promise<{
				success: boolean;
				result?: QueueSteerResult;
				error?: string;
			}>,

		// Broadcast user input to web clients (for keeping web interface in sync)
		broadcastUserInput: (sessionId: string, command: string, inputMode: 'ai' | 'terminal') =>
			ipcRenderer.invoke('web:broadcastUserInput', sessionId, command, inputMode),

		// Broadcast AutoRun state to web clients (for showing task progress on mobile)
		broadcastAutoRunState: (sessionId: string, state: AutoRunState | null) =>
			ipcRenderer.invoke('web:broadcastAutoRunState', sessionId, state),

		// Broadcast tab changes to web clients (for tab sync)
		broadcastTabsChange: (
			sessionId: string,
			aiTabs: AiTabState[],
			activeTabId: string,
			activeTabChanged = false
		) =>
			ipcRenderer.invoke(
				'web:broadcastTabsChange',
				sessionId,
				aiTabs,
				activeTabId,
				activeTabChanged
			),

		// Broadcast session state change to web clients (for real-time busy/idle updates)
		broadcastSessionState: (
			sessionId: string,
			state: string,
			additionalData?: {
				name?: string;
				toolType?: string;
				inputMode?: string;
				cwd?: string;
			}
		) => ipcRenderer.invoke('web:broadcastSessionState', sessionId, state, additionalData),
	};
}

/**
 * Creates the web server API object for preload exposure
 */
export function createWebserverApi() {
	return {
		getUrl: () => ipcRenderer.invoke('webserver:getUrl'),
		getConnectedClients: () => ipcRenderer.invoke('webserver:getConnectedClients'),
		hasNonBridgeClients: () =>
			ipcRenderer.invoke('webserver:hasNonBridgeClients') as Promise<boolean>,
	};
}

/**
 * Creates the Remote Desktop Access API object for preload exposure. Desktop
 * only: main refuses these channels to every caller but a desktop window.
 */
export function createRemoteAccessApi() {
	return {
		/** Attach this window's controls. Pair every call with `close`. */
		open: () => ipcRenderer.invoke(REMOTE_ACCESS_OPEN_CHANNEL) as Promise<RemoteAccessState>,
		action: (action: RemoteAccessAction, payload?: RemoteAccessPayload) =>
			ipcRenderer.invoke(
				REMOTE_ACCESS_ACTION_CHANNEL,
				action,
				payload
			) as Promise<RemoteAccessState>,
		close: () => ipcRenderer.invoke(REMOTE_ACCESS_CLOSE_CHANNEL) as Promise<void>,
		/** Main asks for the controls to show (a code is ready) or to go (the server stopped). */
		onVisibility: (callback: (visible: boolean) => void) =>
			subscribeIpc<[boolean]>(REMOTE_ACCESS_VISIBILITY_CHANNEL, callback),
	};
}

/**
 * Creates the live session API object for preload exposure
 */
export function createLiveApi() {
	return {
		broadcastActiveSession: (sessionId: string) =>
			ipcRenderer.invoke('live:broadcastActiveSession', sessionId),
		/** Live mode as main sees it (the LIVE pill reads this on mount). */
		getState: () => ipcRenderer.invoke('live:getState') as Promise<LiveModeStatus>,
		/** Turn Live mode on or off. Idempotent; the same switch `maestro-cli live` runs. */
		set: (live: boolean, options?: { restoreRemoteControl?: boolean }) =>
			ipcRenderer.invoke('live:set', live, options) as Promise<LiveModeSetResult>,
		/** Turn HTTPS on or off, or move it to another port. Saved on this machine. */
		setHttps: (change: WebHttpsChange) =>
			ipcRenderer.invoke('live:setHttps', change) as Promise<{
				success: boolean;
				error?: string;
				https: WebHttpsStatus;
			}>,
		/** Cut off everyone who has the web link, and replace the link. */
		disconnectAll: () =>
			ipcRenderer.invoke('live:disconnectAll') as Promise<{ success: boolean; error?: string }>,
		startServer: () => ipcRenderer.invoke('live:startServer'),
		stopServer: () => ipcRenderer.invoke('live:stopServer'),
		persistCurrentToken: () => ipcRenderer.invoke('live:persistCurrentToken'),

		// Fires when the machine moves between networks and the LAN address in
		// the URL/QR code goes stale. The server stays up; only the address to
		// display changed.
		onUrlChanged: (handler: (data: { url: string }) => void) =>
			subscribeIpc('live:urlChanged', handler),
		// Fires after every Live switch, from any window or from the CLI, so
		// each window's LIVE pill follows main.
		onStateChanged: (handler: (state: LiveModeStateEvent) => void) =>
			subscribeIpc('live:stateChanged', handler),
		clearPersistentToken: () => ipcRenderer.invoke('live:clearPersistentToken'),
	};
}

export type WebApi = ReturnType<typeof createWebApi>;
export type WebserverApi = ReturnType<typeof createWebserverApi>;
export type LiveApi = ReturnType<typeof createLiveApi>;
