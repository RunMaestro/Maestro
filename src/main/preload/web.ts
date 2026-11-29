/**
 * Preload API for web interface operations
 *
 * Provides the window.maestro.web, webserver, and live namespaces for:
 * - Broadcasting state to web clients
 * - Web server management
 * - Live session management
 */

import { ipcRenderer } from 'electron';
import type {
	AutoRunBroadcastState,
	AutoRunOwner,
	OrphanedAutoRun,
} from '../../shared/autoRunBroadcast';
import type { BatchRunConfig } from '../../shared/types';
import type { LiveModeSetResult, LiveModeStateEvent, LiveModeStatus } from '../../shared/liveMode';
import type { AutoRunRemoteControl, AutoRunRemoteResult } from '../../shared/autoRunRemote';
import type { GoalLoopStats } from '../../shared/goalDriven/types';

/**
 * Auto Run state for broadcasting
 */
export interface AutoRunState {
	isRunning: boolean;
	totalTasks: number;
	completedTasks: number;
	currentTaskIndex: number;
	isStopping?: boolean;
	totalDocuments?: number;
	currentDocumentIndex?: number;
	totalTasksAcrossAllDocs?: number;
	completedTasksAcrossAllDocs?: number;
	errorPaused?: boolean;
	errorMessage?: string;
	errorType?: string;
	errorRecoverable?: boolean;
	errorDocumentIndex?: number;
	errorTaskDescription?: string;
	// Goal-Driven mode fields
	goalMode?: boolean;
	goalProgress?: number;
	goalRationale?: string;
	goalIteration?: number;
	// Delegated work the run is waiting on (both modes)
	pendingDelegations?: import('../../shared/autoRunDelegation').AutoRunPendingDelegation[];
	goalLoops?: GoalLoopStats;
}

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
		/** Private host readiness probe; never exposed through the remote bridge. */
		onLiteReady: (getReady: () => boolean) => {
			const handler = (_event: Electron.IpcRendererEvent, responseChannel: string) => {
				if (responseChannel.startsWith('remote:liteReady:response:')) {
					ipcRenderer.send(responseChannel, getReady());
				}
			};
			ipcRenderer.on('remote:liteReady', handler);
			return () => ipcRenderer.removeListener('remote:liteReady', handler);
		},

		// Atomically reserve one agent before a renderer starts an Auto Run. Main
		// owns the claim so simultaneous desktop/browser starts cannot both win.
		// `owner` records who started the run so a reload can hand it back (#1470).
		claimAutoRunStart: (sessionId: string, owner?: AutoRunOwner) =>
			ipcRenderer.invoke('web:claimAutoRunStart', sessionId, owner) as Promise<boolean>,
		releaseAutoRunStartClaim: (sessionId: string) =>
			ipcRenderer.invoke('web:releaseAutoRunStartClaim', sessionId) as Promise<boolean>,
		// The runs this client's previous page left running when it reloaded.
		takeOrphanedAutoRuns: (instanceId: string) =>
			ipcRenderer.invoke('web:takeOrphanedAutoRuns', instanceId) as Promise<OrphanedAutoRun[]>,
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

		/** Restore the requested closed conversation on its owning desktop. */
		requestReopenTab: (sessionId: string, tabId: string) =>
			ipcRenderer.invoke('web:requestReopenTab', sessionId, tabId) as Promise<{
				tabId: string;
			} | null>,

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
		openLitePairing: () => ipcRenderer.invoke('webserver:openLitePairing') as Promise<void>,
		getUrl: () => ipcRenderer.invoke('webserver:getUrl'),
		getConnectedClients: () => ipcRenderer.invoke('webserver:getConnectedClients'),
	};
}

/**
 * Creates the live session API object for preload exposure
 */
export function createLiveApi() {
	return {
		toggle: (sessionId: string, agentSessionId?: string) =>
			ipcRenderer.invoke('live:toggle', sessionId, agentSessionId),
		getStatus: (sessionId: string) => ipcRenderer.invoke('live:getStatus', sessionId),
		getDashboardUrl: () => ipcRenderer.invoke('live:getDashboardUrl'),
		getLiveSessions: () => ipcRenderer.invoke('live:getLiveSessions'),
		broadcastActiveSession: (sessionId: string) =>
			ipcRenderer.invoke('live:broadcastActiveSession', sessionId),
		disableAll: () => ipcRenderer.invoke('live:disableAll'),
		/** Live mode as main sees it (the LIVE pill reads this on mount). */
		getState: () => ipcRenderer.invoke('live:getState') as Promise<LiveModeStatus>,
		/** Turn Live mode on or off. Idempotent; the same switch `maestro-cli live` runs. */
		set: (live: boolean) => ipcRenderer.invoke('live:set', live) as Promise<LiveModeSetResult>,
		startServer: () => ipcRenderer.invoke('live:startServer'),
		stopServer: () => ipcRenderer.invoke('live:stopServer'),
		persistCurrentToken: () => ipcRenderer.invoke('live:persistCurrentToken'),

		// Fires when the machine moves between networks and the LAN address in
		// the URL/QR code goes stale. The server stays up; only the address to
		// display changed.
		onUrlChanged: (handler: (data: { url: string }) => void) => {
			const wrappedHandler = (_event: Electron.IpcRendererEvent, data: { url: string }) =>
				handler(data);
			ipcRenderer.on('live:urlChanged', wrappedHandler);
			return () => ipcRenderer.removeListener('live:urlChanged', wrappedHandler);
		},
		// Fires after every Live switch, from any window or from the CLI, so
		// each window's LIVE pill follows main.
		onStateChanged: (handler: (state: LiveModeStateEvent) => void) => {
			const wrappedHandler = (_event: Electron.IpcRendererEvent, state: LiveModeStateEvent) =>
				handler(state);
			ipcRenderer.on('live:stateChanged', wrappedHandler);
			return () => ipcRenderer.removeListener('live:stateChanged', wrappedHandler);
		},
		clearPersistentToken: () => ipcRenderer.invoke('live:clearPersistentToken'),
	};
}

export type WebApi = ReturnType<typeof createWebApi>;
export type WebserverApi = ReturnType<typeof createWebserverApi>;
export type LiveApi = ReturnType<typeof createLiveApi>;
