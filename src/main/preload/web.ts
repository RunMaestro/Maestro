/**
 * Preload API for web interface operations
 *
 * Provides the window.maestro.web, webserver, and live namespaces for:
 * - Broadcasting state to web clients
 * - Web server management
 * - Live session management
 */

import { ipcRenderer } from 'electron';
import type { LiveModeState } from '../../shared/liveMode';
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
		// Atomically reserve one agent before a renderer starts an Auto Run. Main
		// owns the claim so simultaneous desktop/browser starts cannot both win.
		claimAutoRunStart: (sessionId: string) =>
			ipcRenderer.invoke('web:claimAutoRunStart', sessionId) as Promise<boolean>,
		releaseAutoRunStartClaim: (sessionId: string) =>
			ipcRenderer.invoke('web:releaseAutoRunStartClaim', sessionId) as Promise<boolean>,

		// Create a tab in the Electron renderer, which owns canonical tab state.
		requestNewTab: (sessionId: string, background = false) =>
			ipcRenderer.invoke('web:requestNewTab', sessionId, background) as Promise<{
				tabId: string;
			} | null>,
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
		startServer: (options?: { restoreRemoteControl?: boolean }) =>
			ipcRenderer.invoke('live:startServer', options),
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
		clearPersistentToken: () => ipcRenderer.invoke('live:clearPersistentToken'),

		// Fires whenever main starts or stops the web interface or the tunnel,
		// whoever asked (the LIVE panel or `maestro-cli live`), so every window's
		// panel follows the real state.
		onStateChanged: (handler: (state: LiveModeState) => void) => {
			const wrappedHandler = (_event: Electron.IpcRendererEvent, state: LiveModeState) =>
				handler(state);
			ipcRenderer.on('live:stateChanged', wrappedHandler);
			return () => ipcRenderer.removeListener('live:stateChanged', wrappedHandler);
		},
	};
}

export type WebApi = ReturnType<typeof createWebApi>;
export type WebserverApi = ReturnType<typeof createWebserverApi>;
export type LiveApi = ReturnType<typeof createLiveApi>;
