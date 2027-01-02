/**
 * Web/Live IPC Handlers
 *
 * This module handles IPC calls for web interface and live session operations:
 * - web:broadcastUserInput: Broadcast user input to web clients
 * - web:broadcastAutoRunState: Broadcast AutoRun state to web clients
 * - web:claimAutoRunStart / web:releaseAutoRunStartClaim: Serialize Auto Run starts across clients
 * - web:takeOrphanedAutoRuns / web:abandonAutoRunReclaim: Hand a reloaded client back its runs
 * - web:controlWizard: Act on an inline wizard that runs in a desktop window
 * - web:broadcastTabsChange: Broadcast tab changes to web clients
 * - web:broadcastSessionState: Broadcast session state changes to web clients
 * - live:broadcastActiveSession: Broadcast active session change
 * - live:getState: Read Live mode (on/off, URL, tunnel)
 * - live:set: Turn Live mode on or off (the LIVE pill; idempotent)
 * - live:setHttps: Turn HTTPS on or off, or change its port
 * - live:startServer: Start the web server
 * - live:stopServer: Stop the web server
 * - live:persistCurrentToken: Persist the running server's token and enable persistent web link
 * - live:clearPersistentToken: Clear the persisted token and disable persistent web link
 * - webserver:getUrl: Get the web server URL
 * - webserver:getConnectedClients: Get connected client count
 *
 * Extracted from main/index.ts to improve code organization.
 */
import { ipcMain, app, BrowserWindow, powerMonitor } from 'electron';
import * as fs from 'fs/promises';
import { logger } from '../../utils/logger';
import { WebServer } from '../../web-server';
import type { WebServerOptions } from '../../web-server/WebServer';
import type { AITabData } from '../../web-server/services/broadcastService';
import { getAutoRunStateTracker, type AutoRunOwner } from '../../autorun/autorun-state-tracker';
import type { AutoRunBroadcastState } from '../../../shared/autoRunBroadcast';
import type { BatchRunConfig } from '../../../shared/types';
import type { AutoRunRemoteControl } from '../../../shared/autoRunRemote';
import type { WebHttpsChange } from '../../../shared/webHttps';
import { parseWizardRemoteAction } from '../../../shared/wizardRemote';
import type { SettingsStoreInterface } from '../../stores/types';
import {
	writeCliServerInfo,
	readCliServerInfo,
	cliServerInfoPath,
	parseCliServerInfo,
} from '../../../shared/cli-server-discovery';
import { getCliSecret } from '../../web-server/auth/cli-secret';
import { getWebUserStore } from '../../web-server/auth/web-user-store';
import {
	createLiveModeController,
	enablePersistentWebLink,
	setLiveModeController,
	type MachineLocalStore,
} from '../../web-server/live-mode';
import { createSafeSend, isWebContentsAvailable } from '../../utils/safe-send';
import type { tunnelManager } from '../../tunnel-manager';
import { registerRemoteAccessHandlers } from './remote-access';

/**
 * Tell every window (and web-desktop client) a setting main wrote itself: the
 * settings file watcher ignores main's own writes.
 */
const notifySettingChanged = createSafeSend(() => BrowserWindow.getAllWindows());

/**
 * Dependencies required for web handlers
 */
export interface WebHandlerDependencies {
	getWebServer: () => WebServer | null;
	setWebServer: (server: WebServer | null) => void;
	createWebServer: (options?: WebServerOptions) => WebServer;
	settingsStore: SettingsStoreInterface;
	/** Remote Control (the tunnel). Live off stops it first, as the pill always did. */
	tunnelManager?: Pick<
		typeof tunnelManager,
		'start' | 'stop' | 'getStatus' | 'onEstablished' | 'onStateChanged'
	>;
	/** Machine-local store (`maestro-bootstrap`) holding Remote Control's restart memory. */
	machineLocalStore?: MachineLocalStore;
}

/** Answer to a browser's tab edit when no web server is running to pass it on. */
const WEB_SERVER_UNAVAILABLE = { success: false, error: 'The web server is not running' };

export interface EnsureCliServerDependencies extends WebHandlerDependencies {
	/** Optional shutdown predicate so fast-quit aborts in-flight CLI server boot. */
	isShuttingDown?: () => boolean;
}

/**
 * Write the CLI discovery file for the currently-running server so the CLI
 * can locate it. Centralized so `ensureCliServer` and `live:startServer`
 * cannot drift on pid/startedAt semantics or future fields.
 */
function refreshCliDiscoveryFile(port: number, token: string): void {
	writeCliServerInfo({
		port,
		token,
		pid: process.pid,
		startedAt: Date.now(),
		// What lets the CLI through the Web Login gate. Per boot, so a stale
		// file from a previous run cannot open this one.
		cliSecret: getCliSecret(),
		// Stamp the running build's version so the CLI can detect version skew
		// (e.g. a freshly-built CLI talking to an older still-running app).
		version: app.getVersion(),
	});
}

/**
 * Verify the discovery file on disk matches the running server. Used by
 * `ensureCliServer` to detect silent write failures or external interference
 * (deleted file, stale pid, etc.).
 */
function discoveryFileMatches(port: number, token: string): boolean {
	const info = readCliServerInfo();
	return info !== null && info.port === port && info.token === token && info.pid === process.pid;
}

/** Number of times `ensureCliServer` will retry on failure. */
const ENSURE_CLI_MAX_ATTEMPTS = 3;

/**
 * Ensure the CLI server is running and the discovery file is published.
 *
 * Called during app initialization to make the web server always available
 * for CLI IPC connections. The server it creates binds 127.0.0.1 only: the URL
 * token is a capability anyone who sees it can use, so it must not be on the
 * network unless the user turned on Live Mode (`live:startServer`). An
 * already-running Live Mode server is left as it is.
 *
 * Retries on any failure (port collision, transient fs error, etc.) and
 * verifies the discovery file is actually present on disk after each attempt.
 * Historically this could fail silently when a later `whenReady` step threw
 * before we got here, leaving the CLI unable to connect until the user
 * manually toggled Live Mode.
 */
export async function ensureCliServer(deps: EnsureCliServerDependencies): Promise<boolean> {
	const { getWebServer, setWebServer, createWebServer } = deps;

	for (let attempt = 1; attempt <= ENSURE_CLI_MAX_ATTEMPTS; attempt++) {
		if (deps.isShuttingDown?.()) return false;
		try {
			let webServer = getWebServer();

			if (!webServer) {
				logger.info(`Creating CLI server (attempt ${attempt})`, 'CliServer');
				webServer = createWebServer();
				setWebServer(webServer);
			}

			if (!webServer.isActive()) {
				logger.info(`Starting CLI server (attempt ${attempt})`, 'CliServer');
				const { port, token } = await webServer.start();
				if (deps.isShuttingDown?.()) {
					await webServer.stop().catch(() => {});
					setWebServer(null);
					return false;
				}
				logger.info(`CLI server running on port ${port}`, 'CliServer');
				refreshCliDiscoveryFile(port, token);
			} else {
				if (deps.isShuttingDown?.()) return false;
				refreshCliDiscoveryFile(webServer.getPort(), webServer.getSecurityToken());
			}

			if (deps.isShuttingDown?.()) return false;
			if (discoveryFileMatches(webServer.getPort(), webServer.getSecurityToken())) {
				if (attempt > 1) {
					logger.info(`CLI discovery file confirmed after ${attempt} attempt(s)`, 'CliServer');
				}
				return true;
			}

			logger.warn(
				`CLI discovery file missing/mismatched after write (attempt ${attempt}); will retry`,
				'CliServer'
			);
		} catch (error: any) {
			if (deps.isShuttingDown?.()) return false;
			logger.error(
				`Failed to start CLI server (attempt ${attempt}): ${error?.message ?? error}`,
				'CliServer'
			);
			// Tear down the (potentially half-initialized) server so the next
			// attempt creates a fresh instance instead of reusing a broken one.
			const existing = getWebServer();
			if (existing) {
				try {
					await existing.stop();
				} catch {
					// Best-effort cleanup - the next attempt will recreate the server.
				}
				setWebServer(null);
			}
		}

		if (attempt < ENSURE_CLI_MAX_ATTEMPTS) {
			if (deps.isShuttingDown?.()) return false;
			await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
		}
	}

	logger.error(
		`Gave up starting CLI server after ${ENSURE_CLI_MAX_ATTEMPTS} attempts - maestro-cli will be unavailable until Live Mode is toggled`,
		'CliServer'
	);
	return false;
}

/**
 * Async version of {@link discoveryFileMatches} used by the periodic watchdog
 * so polling never blocks the main thread with `fs.readFileSync`.
 */
async function discoveryFileMatchesAsync(port: number, token: string): Promise<boolean> {
	try {
		const raw = await fs.readFile(cliServerInfoPath(), 'utf-8');
		const info = parseCliServerInfo(raw);
		return info !== null && info.port === port && info.token === token && info.pid === process.pid;
	} catch {
		return false;
	}
}

/** Active watchdog timer, if any. */
let cliDiscoveryWatchdog: ReturnType<typeof setInterval> | null = null;
/** Active resume/focus listener cleanup for the watchdog, if any. */
let cliDiscoveryWatchdogCleanup: (() => void) | null = null;

/**
 * Default interval between periodic watchdog checks.
 *
 * Uses async `fs.promises.readFile` at 30s intervals alongside immediate
 * re-checks on system resume and window focus so we avoid periodic main-thread
 * sync I/O while still self-healing promptly when the user returns to the app.
 */
const CLI_WATCHDOG_INTERVAL_MS = 30_000;

/**
 * Start a periodic watchdog that re-publishes the CLI discovery file whenever
 * it goes missing or drifts out of sync with the running server. Defense in
 * depth for cases the main-path retry can't catch (file deleted externally,
 * disk hiccup after a successful write, ensureCliServer racing with a Live
 * Mode toggle, etc.). Also self-heals if the initial ensureCliServer attempt
 * gave up - the next time the server is reachable, the watchdog republishes.
 *
 * Safe to call multiple times - the previous timer and event listeners are
 * cleared first. Pass `intervalMs` only for tests; production uses the default
 * 30s interval plus immediate re-checks on resume and focus.
 */
export function startCliDiscoveryWatchdog(
	deps: WebHandlerDependencies,
	intervalMs: number = CLI_WATCHDOG_INTERVAL_MS
): void {
	stopCliDiscoveryWatchdog();
	let stopped = false;
	let checkInFlight = false;

	const runCheck = async (): Promise<void> => {
		if (stopped || checkInFlight) return;
		checkInFlight = true;
		try {
			const webServer = deps.getWebServer();
			if (!webServer) {
				// No server yet (initial ensureCliServer never succeeded) - try to
				// bring one up so maestro-cli works without forcing a Live Mode toggle.
				await ensureCliServer(deps).catch((err: unknown) => {
					logger.error(
						`Watchdog ensureCliServer failed: ${err instanceof Error ? err.message : String(err)}`,
						'CliServer'
					);
				});
				return;
			}
			if (!webServer.isActive()) {
				return;
			}
			const port = webServer.getPort();
			const token = webServer.getSecurityToken();
			if (await discoveryFileMatchesAsync(port, token)) {
				return;
			}
			if (stopped) return;
			// Re-check live server state after the async read in case the server stopped or restarted.
			const currentServer = deps.getWebServer();
			if (!currentServer || !currentServer.isActive()) {
				return;
			}
			const currentPort = currentServer.getPort();
			const currentToken = currentServer.getSecurityToken();
			logger.warn('CLI discovery file is missing or stale - watchdog republishing', 'CliServer');
			try {
				refreshCliDiscoveryFile(currentPort, currentToken);
			} catch (err: any) {
				logger.error(
					`Watchdog failed to refresh CLI discovery file: ${err?.message ?? err}`,
					'CliServer'
				);
			}
		} finally {
			checkInFlight = false;
		}
	};

	const triggerCheck = () => {
		void runCheck();
	};

	cliDiscoveryWatchdog = setInterval(triggerCheck, intervalMs);
	// Don't keep the event loop alive just for the watchdog - Electron's
	// lifecycle owns process exit and we don't want this timer to delay quit.
	cliDiscoveryWatchdog.unref?.();

	powerMonitor?.on?.('resume', triggerCheck);
	app?.on?.('browser-window-focus', triggerCheck);
	cliDiscoveryWatchdogCleanup = () => {
		stopped = true;
		powerMonitor?.removeListener?.('resume', triggerCheck);
		app?.removeListener?.('browser-window-focus', triggerCheck);
	};
}

/** Stop the discovery-file watchdog (called on app quit). */
export function stopCliDiscoveryWatchdog(): void {
	if (cliDiscoveryWatchdog) {
		clearInterval(cliDiscoveryWatchdog);
		cliDiscoveryWatchdog = null;
	}
	if (cliDiscoveryWatchdogCleanup) {
		cliDiscoveryWatchdogCleanup();
		cliDiscoveryWatchdogCleanup = null;
	}
}

/**
 * Accept a run owner only when it has the shape a reload needs to hand the run
 * back. A malformed one is dropped rather than refused: the run still starts,
 * it just cannot be resumed after a reload, which is today's behaviour.
 */
function asAutoRunOwner(owner: unknown): AutoRunOwner | undefined {
	if (!owner || typeof owner !== 'object') return undefined;
	const { instanceId, config, folderPath } = owner as Partial<AutoRunOwner>;
	if (typeof instanceId !== 'string' || instanceId === '') return undefined;
	if (typeof folderPath !== 'string' || !config || typeof config !== 'object') return undefined;
	return { instanceId, config, folderPath };
}

/**
 * Register all web/live-related IPC handlers.
 */
export function registerWebHandlers(deps: WebHandlerDependencies): void {
	const { getWebServer, setWebServer, createWebServer, settingsStore } = deps;
	ipcMain.handle('web:getAutoRunStates', () => {
		const server = getWebServer();
		if (!server) throw new Error('Host Auto Run inventory is unavailable');
		return server.getAutoRunStates();
	});
	ipcMain.handle(
		'web:startAutoRun',
		async (_, sessionId: string, config: BatchRunConfig, folderPath: string) => {
			const server = getWebServer();
			if (!server) return { success: false, error: 'Host Auto Run owner is unavailable' };
			return server.requestStartAutoRun(sessionId, config, folderPath);
		}
	);
	ipcMain.handle(
		'web:controlAutoRun',
		async (_, sessionId: string, control: AutoRunRemoteControl) => {
			const server = getWebServer();
			if (!server) return { success: false, error: 'Host Auto Run owner is unavailable' };
			return server.requestControlAutoRun(sessionId, control);
		}
	);
	ipcMain.handle(
		'web:controlWizard',
		async (_, sessionId: unknown, tabId: unknown, request: unknown) => {
			const action = parseWizardRemoteAction(request);
			if (typeof sessionId !== 'string' || !sessionId || typeof tabId !== 'string' || !tabId)
				return { success: false, error: 'The wizard action names no tab' };
			if (!action) return { success: false, error: 'Unknown wizard action' };
			const server = getWebServer();
			if (!server) return { success: false, error: 'The desktop wizard is unavailable' };
			return server.requestControlWizard(sessionId, tabId, action);
		}
	);

	const hasNonBridgeWebClients = (webServer: WebServer | null): boolean =>
		Boolean(
			webServer &&
			(typeof webServer.hasNonBridgeClients === 'function'
				? webServer.hasNonBridgeClients()
				: webServer.getWebClientCount() > 0)
		);

	// Broadcast user input to non-bridge web clients (called when desktop sends a message)
	ipcMain.handle(
		'web:broadcastUserInput',
		async (_, sessionId: string, command: string, inputMode: 'ai' | 'terminal') => {
			const webServer = getWebServer();
			const nonBridge = hasNonBridgeWebClients(webServer);
			logger.debug(
				`web:broadcastUserInput called - webServer: ${webServer ? 'exists' : 'null'}, hasNonBridgeClients: ${nonBridge}`,
				'WebBroadcast'
			);
			if (webServer && nonBridge) {
				webServer.broadcastUserInput(sessionId, command, inputMode);
				return true;
			}
			return false;
		}
	);

	// Broadcast AutoRun state to web clients (called when batch processing state changes)
	// Always store state even if no clients are connected, so new clients get initial state
	ipcMain.handle('web:claimAutoRunStart', async (_, sessionId: string, owner?: AutoRunOwner) => {
		return getAutoRunStateTracker().tryClaimStart(sessionId, asAutoRunOwner(owner));
	});
	ipcMain.handle('web:releaseAutoRunStartClaim', async (_, sessionId: string) => {
		return getAutoRunStateTracker().releaseStartClaim(sessionId);
	});
	// A reloaded client asking for the runs its previous page left running
	// (#1470). Main answers only with runs that same client started.
	ipcMain.handle('web:takeOrphanedAutoRuns', async (_, instanceId: string) => {
		if (typeof instanceId !== 'string' || instanceId === '') return [];
		return getAutoRunStateTracker().takeOrphanedRuns(instanceId);
	});
	ipcMain.handle('web:abandonAutoRunReclaim', async (_, sessionId: string, instanceId: string) => {
		return getAutoRunStateTracker().abandonReclaim(sessionId, instanceId);
	});

	ipcMain.handle(
		'web:broadcastAutoRunState',
		async (_, sessionId: string, state: AutoRunBroadcastState | null) => {
			// Feed the first-party main-process tracker FIRST, unconditionally.
			// The web-server branch below returns early when Live Mode is off, so
			// anything downstream of it (dispatch callbacks, and later Cue's
			// agent.completed) would otherwise never learn that an Auto Run batch
			// finished. Auto Run finality is main-process state now, not a
			// web-broadcast side effect.
			getAutoRunStateTracker().update(sessionId, state);

			const webServer = getWebServer();
			if (webServer) {
				// Always call broadcastAutoRunState - it stores the state for new clients
				// and broadcasts to any currently connected clients
				webServer.broadcastAutoRunState(sessionId, state);
				return true;
			}
			return false;
		}
	);

	// Broadcast tab changes to web clients
	ipcMain.handle('web:requestNewTab', async (_, sessionId: string, background = false) => {
		const webServer = getWebServer();
		return webServer?.requestNewTab(sessionId, background) ?? null;
	});
	ipcMain.handle('web:requestCloseTab', async (_, sessionId: string, tabId: string) => {
		if (typeof sessionId !== 'string' || !sessionId || typeof tabId !== 'string' || !tabId)
			return false;
		return getWebServer()?.requestCloseTab(sessionId, tabId) ?? false;
	});
	ipcMain.handle(
		'web:requestRenameTab',
		async (_, sessionId: string, tabId: string, newName: string) =>
			getWebServer()?.requestRenameTab(sessionId, tabId, newName) ?? WEB_SERVER_UNAVAILABLE
	);
	ipcMain.handle(
		'web:requestStarTab',
		async (_, sessionId: string, tabId: string, starred: boolean) =>
			getWebServer()?.requestStarTab(sessionId, tabId, starred) ?? WEB_SERVER_UNAVAILABLE
	);
	ipcMain.handle(
		'web:requestMarkTabUnread',
		async (_, sessionId: string, tabId: string, unread: boolean) =>
			getWebServer()?.requestMarkTabUnread(sessionId, tabId, unread) ?? WEB_SERVER_UNAVAILABLE
	);

	ipcMain.handle('web:requestReopenTab', async (_, sessionId: string, tabId: string) => {
		if (typeof sessionId !== 'string' || !sessionId || typeof tabId !== 'string' || !tabId)
			return null;
		return getWebServer()?.requestReopenTab(sessionId, tabId) ?? null;
	});

	ipcMain.handle('web:requestSteerQueueItem', async (_, sessionId: string, itemId: string) => {
		if (typeof sessionId !== 'string' || !sessionId || typeof itemId !== 'string' || !itemId)
			return { success: false, error: 'A steer needs an agent id and a queued message id' };
		return (
			getWebServer()?.requestSteerQueueItem(sessionId, itemId) ?? {
				success: false,
				error: 'Desktop unavailable',
			}
		);
	});

	ipcMain.handle(
		'web:broadcastTabsChange',
		async (
			_,
			sessionId: string,
			aiTabs: AITabData[],
			activeTabId: string,
			activeTabChanged = false
		) => {
			const webServer = getWebServer();
			if (webServer && webServer.getWebClientCount() > 0) {
				webServer.broadcastTabsChange(sessionId, aiTabs, activeTabId, activeTabChanged);
				return true;
			}
			return false;
		}
	);

	// Broadcast session state change to web clients (for real-time busy/idle updates)
	// This is called directly from the renderer to bypass debounced persistence
	// which resets state to 'idle' before saving
	ipcMain.handle(
		'web:broadcastSessionState',
		async (
			_,
			sessionId: string,
			state: string,
			additionalData?: {
				name?: string;
				toolType?: string;
				inputMode?: string;
				cwd?: string;
			}
		) => {
			const webServer = getWebServer();
			if (webServer && hasNonBridgeWebClients(webServer)) {
				webServer.broadcastSessionStateChange(sessionId, state, additionalData);
				return true;
			}
			return false;
		}
	);

	ipcMain.handle('live:broadcastActiveSession', async (_, sessionId: string) => {
		const webServer = getWebServer();
		if (webServer) {
			webServer.broadcastActiveSessionChange(sessionId);
		}
	});

	// Live mode switches. Every one goes through the ONE controller, which
	// runs them single-flight and tells every window the result
	// (`live:stateChanged`). `maestro-cli live on|off` reaches the same object
	// over the `live_command` WS message.
	const liveMode = createLiveModeController({
		getWebServer,
		setWebServer,
		createWebServer,
		settingsStore,
		ensureCliServer: () => ensureCliServer(deps),
		publishCliDiscovery: refreshCliDiscoveryFile,
		tunnel: {
			start: (port, named) =>
				deps.tunnelManager?.start(port, named ?? null) ??
				Promise.resolve({ success: false, error: 'Remote Control is not available' }),
			stop: () => deps.tunnelManager?.stop() ?? Promise.resolve(),
			getStatus: () =>
				deps.tunnelManager?.getStatus() ?? { isRunning: false, url: null, error: null },
			onEstablished: (listener) => deps.tunnelManager?.onEstablished(listener) ?? (() => {}),
			onStateChanged: (listener) => deps.tunnelManager?.onStateChanged(listener) ?? (() => {}),
		},
		// userData, never the synced Storage Location: Remote Control's restart
		// memory must stay on the machine that turned it on.
		machineLocalStore: deps.machineLocalStore,
		accessRevokers: [
			() => getWebUserStore().logoutAll(),
			// Loaded on demand: A Cappella is off by default and must cost nothing then.
			async () => (await import('../../acappella')).getACappellaTransport()?.revokeAllDevices(),
		],
		onStateChanged: (state) => {
			// Each window draws its own Left Bar with its own LIVE pill.
			for (const win of BrowserWindow.getAllWindows()) {
				if (isWebContentsAvailable(win)) {
					win.webContents.send('live:stateChanged', state);
				}
			}
		},
		onSettingChanged: (change) => notifySettingChanged('settings:externalChange', change),
	});
	setLiveModeController(liveMode);

	ipcMain.handle('live:getState', async () => liveMode.getStatus());

	// The LIVE pill and auto-start. Idempotent: `on` while on keeps the token.
	// Only the renderer's start-at-launch passes `restoreRemoteControl`; the
	// pill does not. The controller honors it only when auto-start was on when
	// this process began.
	ipcMain.handle(
		'live:set',
		async (_, live: unknown, options?: { restoreRemoteControl?: boolean }) =>
			liveMode.set(
				live === true,
				options?.restoreRemoteControl === true ? { restoreRemoteControl: 'auto-start' } : undefined
			)
	);

	// The Remote Control modal's HTTPS row; `maestro-cli live https` reaches the same call.
	ipcMain.handle('live:setHttps', async (_, change: WebHttpsChange) => liveMode.setHttps(change));

	// The Remote Control modal's "Disconnect Everyone"; `maestro-cli live disconnect-all`
	// reaches the same call. Not on the web bridge, like every other switch here.
	ipcMain.handle('live:disconnectAll', async () => liveMode.disconnectAll());

	// Start web server (creates if needed, starts if not running). Used by the
	// port-change restart, which wants a fresh server even while Live is on.
	ipcMain.handle('live:startServer', async () => liveMode.startServer());

	// Stop web server and clean up
	ipcMain.handle('live:stopServer', async () => liveMode.stopServer());

	// Persist the current web server's security token and enable persistent web link.
	ipcMain.handle('live:persistCurrentToken', async () => {
		const webServer = getWebServer();
		if (!webServer || !webServer.isActive()) {
			return { success: false, message: 'Web server is not running.' };
		}
		try {
			enablePersistentWebLink(settingsStore, webServer.getSecurityToken());
			logger.info(
				'Persisted current web server token and enabled persistent web link',
				'WebServer'
			);
			return { success: true };
		} catch (error: any) {
			logger.error(`Failed to persist web server token: ${error.message}`, 'WebServer');
			return { success: false, message: error.message };
		}
	});

	// Clear persistent web link token and disable the flag on the main side.
	// Flag is cleared first: a crash between the two writes leaves
	// persistentWebLink=false with a stale token, which the factory ignores.
	ipcMain.handle('live:clearPersistentToken', async () => {
		try {
			settingsStore.set('persistentWebLink', false);
			settingsStore.set('webAuthToken', null);
			logger.info('Cleared persistent web link token and disabled flag', 'WebServer');
			return { success: true };
		} catch (error: any) {
			// Rollback the flag so disk state stays consistent - prevents
			// persistentWebLink=false with a stale token on next startup.
			try {
				settingsStore.set('persistentWebLink', true);
			} catch {
				// Best-effort rollback - disk may be completely unavailable
			}
			logger.error(`Failed to clear persistent token: ${error.message}`, 'WebServer');
			return { success: false, message: error.message };
		}
	});

	// Web server management
	registerRemoteAccessHandlers(getWebServer);
	ipcMain.handle('webserver:getUrl', async () => {
		return getWebServer()?.getSecureUrl();
	});

	ipcMain.handle('webserver:getConnectedClients', async () => {
		return getWebServer()?.getWebClientCount() || 0;
	});

	ipcMain.handle('webserver:hasNonBridgeClients', async () => {
		return hasNonBridgeWebClients(getWebServer());
	});
}
