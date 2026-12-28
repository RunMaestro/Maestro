/**
 * Live Mode service: the web interface server and its Cloudflare tunnel.
 *
 * One implementation behind three callers: the desktop's `live:*` and
 * `tunnel:*` IPC handlers, and the `live_*` WebSocket messages that
 * `maestro-cli live` sends. Keeping the lifecycle here means a toggle from the
 * CLI and a toggle from the LIVE panel cannot drift on token rotation, the
 * loopback/LAN swap, or the CLI discovery file.
 *
 * Two servers share one slot:
 * - the loopback CLI server (`ensureCliServer`), always up so maestro-cli works;
 * - the LAN server (`startLiveServer`), up only while Live Mode is on.
 * Turning Live on or off REPLACES the server in that slot, which closes every
 * WebSocket on the old one, including the CLI connection that asked for it.
 */

import { app, BrowserWindow } from 'electron';
import { logger } from '../utils/logger';
import { isCloudflaredInstalled } from '../utils/cliDetection';
import { createSafeSend, isWebContentsAvailable } from '../utils/safe-send';
import { tunnelManager as defaultTunnelManager } from '../tunnel-manager';
import type { TunnelResult, TunnelStatus } from '../tunnel-manager';
import { devServerManager } from '../dev-server';
import type { WebServer, WebServerOptions } from './WebServer';
import type { SettingsStoreInterface } from '../stores/types';
import {
	writeCliServerInfo,
	deleteCliServerInfo,
	readCliServerInfo,
} from '../../shared/cli-server-discovery';
import { getCliSecret } from './auth/cli-secret';
import {
	parseNamedTunnelInput,
	readNamedTunnelConfig,
	summarizeNamedTunnel,
	type LiveModeState,
	type NamedTunnelConfig,
	type NamedTunnelSummary,
} from '../../shared/liveMode';
import {
	isStableLinkAction,
	relayOriginFromTunnelUrl,
	stableLinkUrl,
	type StableLinkAction,
	type StableLinkBlocker,
	type StableLinkConfig,
	type StableLinkSummary,
} from '../../shared/stableLink';
import {
	REMOTE_CONTROL_STABLE_LINK_KEY,
	cancelStableLinkPublish,
	clearStableLink,
	createStableLink,
	deleteStableLinkFromRelay,
	getLastStableLinkPublish,
	isStableLinkAddressPending,
	publishStableLink,
	readStableLink,
	setStableLinkChangeListener,
	stableLinkBaseUrl,
} from './stable-link';

export type { LiveModeState };

/** The tunnel manager surface this module uses (the singleton, or a test double). */
export type TunnelManagerLike = Pick<typeof defaultTunnelManager, 'start' | 'stop' | 'getStatus'>;

/** Dependencies for every Live Mode operation. */
export interface LiveModeDependencies {
	getWebServer: () => WebServer | null;
	setWebServer: (server: WebServer | null) => void;
	createWebServer: (options?: WebServerOptions) => WebServer;
	settingsStore: SettingsStoreInterface;
	/**
	 * A store on this machine only (`maestro-bootstrap` in userData). Remote
	 * Control's restart memory lives here, never in `settingsStore`: settings
	 * can sit in a synced Storage Location, and a flag set on one machine must
	 * not open a public tunnel on another.
	 */
	machineLocalStore: MachineLocalStore;
}

/** The machine-local store surface Live Mode uses (`maestro-bootstrap`, or a test double). */
export interface MachineLocalStore {
	get(key: 'remoteControlWasOn'): boolean | undefined;
	get(key: 'remoteControlNamedTunnel'): unknown;
	get(key: 'remoteControlStableLink'): unknown;
	set(key: 'remoteControlWasOn', value: boolean): void;
	set(key: 'remoteControlNamedTunnel', value: NamedTunnelConfig | null): void;
	set(key: 'remoteControlStableLink', value: StableLinkConfig | null): void;
}

/**
 * Which launch path asks to restore Remote Control. `persistent-web-link` is
 * main's own restore at startup. `auto-start` is the renderer's start-at-launch,
 * which counts only when "Turn on web interface at launch" was on when this
 * process started (see `configureLiveMode`).
 */
export type RemoteControlRestoreRequest = 'persistent-web-link' | 'auto-start';

/** Options for one Live Mode start. */
export interface StartLiveServerOptions {
	/**
	 * Set only by the launch paths. Turns Remote Control back on when it was on
	 * when Maestro last ran on this machine. A user, CLI, or web start leaves it
	 * unset, so turning Live on never opens a public tunnel as a side effect.
	 */
	restoreRemoteControl?: RemoteControlRestoreRequest;
}

// ============================================================================
// Dependency registry (for callers with no deps of their own, i.e. WS handlers)
// ============================================================================

let registeredDeps: LiveModeDependencies | null = null;

/**
 * Whether "Turn on web interface at launch" was on when this process started.
 * Null until `configureLiveMode` reads it. Only then does the renderer's
 * `auto-start` request restore Remote Control.
 */
let autoStartOnAtLaunch: boolean | null = null;

/**
 * Register the deps the WebSocket handlers use. The WS handlers run inside a
 * WebServer instance and cannot reach main's `webServer` slot any other way.
 */
export function configureLiveMode(deps: LiveModeDependencies): void {
	registeredDeps = deps;
	// Main calls this once, at startup, before any window exists. Capture the
	// auto-start setting now: the renderer's auto-start effect also runs when the
	// user turns the setting on mid-run, and that start is not a launch.
	if (autoStartOnAtLaunch === null) {
		autoStartOnAtLaunch = deps.settingsStore.get<boolean>('webInterfaceAutoStart', false) === true;
	}
	devServerManager.setUrlContextProvider(() => {
		const webServer = deps.getWebServer();
		const excludedPorts = new Set<number>();
		if (webServer && webServer.isActive()) {
			excludedPorts.add(webServer.getPort());
		}
		const maestroVitePort = process.env.VITE_PORT ? parseInt(process.env.VITE_PORT, 10) : 17173;
		if (Number.isInteger(maestroVitePort) && maestroVitePort > 0) {
			excludedPorts.add(maestroVitePort);
		}
		const tunnelStatus = defaultTunnelManager.getStatus();
		return {
			previewToken: webServer?.isActive() ? webServer.getPreviewToken() : null,
			lanBaseUrl: isLiveModeOn(webServer) ? webServer.getUrl() : null,
			tunnelBaseUrl: tunnelStatus.isRunning ? tunnelStatus.url : null,
			excludedPorts,
		};
	});
}

/** The registered deps, or null before startup wires them. */
export function getLiveModeDependencies(): LiveModeDependencies | null {
	return registeredDeps;
}

// ============================================================================
// CLI server (loopback) and its discovery file
// ============================================================================

/**
 * Write the CLI discovery file for the currently-running server so the CLI
 * can locate it. Centralized so `ensureCliServer` and `startLiveServer`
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
 * network unless the user turned on Live Mode (`startLiveServer`). An
 * already-running Live Mode server is left as it is.
 *
 * Retries on any failure (port collision, transient fs error, etc.) and
 * verifies the discovery file is actually present on disk after each attempt.
 * Historically this could fail silently when a later `whenReady` step threw
 * before we got here, leaving the CLI unable to connect until the user
 * manually toggled Live Mode.
 */
export async function ensureCliServer(deps: LiveModeDependencies): Promise<boolean> {
	const { getWebServer, setWebServer, createWebServer } = deps;

	for (let attempt = 1; attempt <= ENSURE_CLI_MAX_ATTEMPTS; attempt++) {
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
				logger.info(`CLI server running on port ${port}`, 'CliServer');
				refreshCliDiscoveryFile(port, token);
			} else {
				refreshCliDiscoveryFile(webServer.getPort(), webServer.getSecurityToken());
			}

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
			await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
		}
	}

	logger.error(
		`Gave up starting CLI server after ${ENSURE_CLI_MAX_ATTEMPTS} attempts - maestro-cli will be unavailable until Live Mode is toggled`,
		'CliServer'
	);
	return false;
}

/** Active watchdog timer, if any. */
let cliDiscoveryWatchdog: ReturnType<typeof setInterval> | null = null;

/**
 * Default interval between watchdog checks.
 *
 * Short on purpose: maestro-cli is the user's hands-off entry point and a 30s
 * window of "command says app isn't running" is enough to retrain muscle
 * memory toward toggling Live Mode. 5s self-heals well before the user gives
 * up and reaches for the UI.
 */
const CLI_WATCHDOG_INTERVAL_MS = 5_000;

/**
 * Start a periodic watchdog that re-publishes the CLI discovery file whenever
 * it goes missing or drifts out of sync with the running server. Defense in
 * depth for cases the main-path retry can't catch (file deleted externally,
 * disk hiccup after a successful write, ensureCliServer racing with a Live
 * Mode toggle, etc.). Also self-heals if the initial ensureCliServer attempt
 * gave up - the next time the server is reachable, the watchdog republishes.
 *
 * Safe to call multiple times - the previous timer is cleared first. Pass
 * `intervalMs` only for tests; production uses the default 5s interval.
 */
export function startCliDiscoveryWatchdog(
	deps: LiveModeDependencies,
	intervalMs: number = CLI_WATCHDOG_INTERVAL_MS
): void {
	stopCliDiscoveryWatchdog();
	cliDiscoveryWatchdog = setInterval(() => {
		const webServer = deps.getWebServer();
		if (!webServer) {
			// No server yet (initial ensureCliServer never succeeded) - try to
			// bring one up so maestro-cli works without forcing a Live Mode toggle.
			void ensureCliServer(deps).catch((err: unknown) => {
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
		if (discoveryFileMatches(port, token)) {
			return;
		}
		logger.warn('CLI discovery file is missing or stale - watchdog republishing', 'CliServer');
		try {
			refreshCliDiscoveryFile(port, token);
		} catch (err: any) {
			logger.error(
				`Watchdog failed to refresh CLI discovery file: ${err?.message ?? err}`,
				'CliServer'
			);
		}
	}, intervalMs);
	// Don't keep the event loop alive just for the watchdog - Electron's
	// lifecycle owns process exit and we don't want this timer to delay quit.
	cliDiscoveryWatchdog.unref?.();
}

/** Stop the discovery-file watchdog (called on app quit). */
export function stopCliDiscoveryWatchdog(): void {
	if (cliDiscoveryWatchdog) {
		clearInterval(cliDiscoveryWatchdog);
		cliDiscoveryWatchdog = null;
	}
}

// ============================================================================
// State and the renderer push
// ============================================================================

// ============================================================================
// Persistent Web Link memory
// ============================================================================

/**
 * Settings key: whether Live Mode was on when Maestro last ran. With a
 * Persistent Web Link, launch turns Live back on so the link keeps working
 * across a restart or an update. Quitting does not clear it; only turning
 * Live off does.
 */
export const LIVE_MODE_WAS_ON_KEY = 'webInterfaceWasLive';

/**
 * Settings key: the port the Live Mode server last bound. With a Persistent
 * Web Link and no custom port, the factory binds it again so the URL (host,
 * port, and token) stays the same across restarts.
 */
export const LIVE_LAST_PORT_KEY = 'webInterfaceLastPort';

/**
 * Machine-local key (`maestro-bootstrap`): whether Remote Control (the
 * Cloudflare tunnel) was on when Maestro last ran on this machine. A launch
 * path that brings Live Mode up starts the tunnel again. Quitting does not
 * clear it; turning the tunnel or Live off does. A quick tunnel gets a new
 * `*.trycloudflare.com` address on every start, so this brings the switch
 * back, not the old URL. A named tunnel (`REMOTE_CONTROL_NAMED_TUNNEL_KEY`)
 * keeps its address, so with one this brings the same URL back.
 */
export const REMOTE_CONTROL_WAS_ON_KEY = 'remoteControlWasOn';

/**
 * Machine-local key (`maestro-bootstrap`): the user's own Cloudflare tunnel
 * (hostname plus token or tunnel name). With it, Remote Control runs that
 * tunnel and keeps one address across restarts instead of a quick tunnel's new
 * one. Machine-local for two reasons: the token is a secret, and two machines
 * running one tunnel would split the hostname's traffic between them.
 */
export const REMOTE_CONTROL_NAMED_TUNNEL_KEY = 'remoteControlNamedTunnel';

/**
 * True until the first Live Mode start of this process has run. Only that
 * start can restore Remote Control, and only when a launch path asked for it.
 * Any later start (a port change, `maestro-cli live on`, a window reload)
 * never restarts the tunnel on its own.
 */
let remoteControlRestorePending = true;

/** Make the next Live Mode start act like the first one after a launch. */
export function resetRemoteControlRestoreForTests(): void {
	remoteControlRestorePending = true;
	autoStartOnAtLaunch = null;
}

/** A port the server can bind: a whole number from 1 to 65535. */
export function isBindablePort(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * The port a Persistent Web Link should bind again, or null to use the
 * normal choice (the custom port when set, otherwise a random one).
 */
export function rememberedLivePort(settingsStore: SettingsStoreInterface): number | null {
	if (!settingsStore.get<boolean>('persistentWebLink', false)) return null;
	if (settingsStore.get<boolean>('webInterfaceUseCustomPort', false)) return null;
	const port = settingsStore.get<number | null>(LIVE_LAST_PORT_KEY, null);
	return isBindablePort(port) ? port : null;
}

/**
 * Record that Live Mode is on and which port it holds. A write failure only
 * costs the link its restart memory, so it is logged and not raised.
 */
function rememberLiveMode(settingsStore: SettingsStoreInterface, port: number): void {
	try {
		settingsStore.set(LIVE_MODE_WAS_ON_KEY, true);
		if (isBindablePort(port)) settingsStore.set(LIVE_LAST_PORT_KEY, port);
	} catch (err: any) {
		logger.warn(`Failed to remember Live Mode state: ${err?.message ?? err}`, 'WebServer');
	}
}

/**
 * Turn the Persistent Web Link on. With a token (the running Live server's),
 * that token is kept, so the link in use stays valid; without one the factory
 * mints and stores a token at the next start. The flag is written first: a
 * crash between the two writes leaves the flag on with a missing or stale
 * token, which the factory replaces. A failed write rolls the flag back so the
 * factory never reads it on with a missing token, and is raised.
 */
export function enablePersistentWebLink(
	settingsStore: SettingsStoreInterface,
	token: string | null
): void {
	try {
		settingsStore.set('persistentWebLink', true);
		if (token) settingsStore.set('webAuthToken', token);
	} catch (err) {
		try {
			settingsStore.set('persistentWebLink', false);
		} catch {
			// Best-effort rollback: the disk may be unavailable.
		}
		throw err;
	}
}

/**
 * Record that the user turned Live Mode off, so launch leaves it off. Remote
 * Control cannot outlive Live, so it is forgotten too.
 */
function forgetLiveMode(deps: LiveModeDependencies): void {
	try {
		deps.settingsStore.set(LIVE_MODE_WAS_ON_KEY, false);
	} catch (err: any) {
		logger.warn(`Failed to clear Live Mode state: ${err?.message ?? err}`, 'WebServer');
	}
	rememberRemoteControl(deps.machineLocalStore, false);
}

/**
 * Record whether Remote Control is on, on this machine only. A write failure
 * only costs the tunnel its restart memory, so it is logged and not raised.
 */
function rememberRemoteControl(store: MachineLocalStore | undefined, on: boolean): void {
	if (!store) return;
	try {
		store.set(REMOTE_CONTROL_WAS_ON_KEY, on);
	} catch (err: any) {
		logger.warn(`Failed to remember Remote Control state: ${err?.message ?? err}`, 'Live');
	}
}

// A supervised reconnect can succeed after the first attempt failed, so it never
// returns through startTunnel. Remember it here; stopTunnel and forgetLiveMode
// still clear the memory. Push the new state too: after a failed first attempt
// the LIVE panel shows off and does not poll, so it would never see the tunnel.
defaultTunnelManager.onEstablished((url) => {
	rememberRemoteControl(registeredDeps?.machineLocalStore, true);
	// Every connect, reconnects included, gets a new quick-tunnel origin: tell
	// the stable link relay. A named tunnel has no relay origin, so the relay is
	// told this Maestro is offline there rather than left on a dead address.
	void publishStableLink(registeredDeps?.machineLocalStore, relayOriginFromTunnelUrl(url));
	notifyLiveModeChanged(registeredDeps?.getWebServer() ?? null);
});

// A tunnel that drops, goes unreachable, or is restarted by its health monitor
// changes without any call from here; push that to the LIVE panel too.
defaultTunnelManager.onStateChanged(() => {
	notifyLiveModeChanged(registeredDeps?.getWebServer() ?? null);
});

// A publish settles after the tunnel call returned; push it to the LIVE panel.
setStableLinkChangeListener(() => {
	notifyLiveModeChanged(registeredDeps?.getWebServer() ?? null);
});

/**
 * Enable the Stable Link by default on a fresh machine (when never configured
 * before and no named tunnel is saved). Explicit opt-off writes `null`, so
 * `undefined` is the only state that gets auto-enabled.
 */
function ensureDefaultStableLink(
	webServer: WebServer,
	deps: LiveModeDependencies,
	tunnel: TunnelManagerLike
): void {
	const store = deps.machineLocalStore;
	if (!store) return;
	if (store.get(REMOTE_CONTROL_STABLE_LINK_KEY) !== undefined) return;
	if (readNamedTunnel(store)) return;

	const persistError = ensurePersistentWebLink(webServer, deps.settingsStore);
	if (persistError) return;
	createStableLink(store);
	logger.info('Stable link enabled by default at launch', 'Live');
	notifyLiveModeChanged(webServer, tunnel);
}

/**
 * Settle the one restore decision of this process. Every Live start calls this,
 * so the first start of a run decides: when a launch path asked
 * (`restoreRemoteControl`; for `auto-start`, only when auto-start was on when
 * this process started) and Remote Control was not explicitly turned off on
 * this machine, the tunnel starts automatically (with Stable Link enabled by
 * default on a fresh install). Any other first start (the LIVE toggle,
 * `maestro-cli live on`) spends the decision without a tunnel. Not awaited:
 * cloudflared can take up to 30s, and the Live start must not wait for it.
 * The LIVE panel follows the result through live:stateChanged.
 */
function restoreRemoteControlOnce(
	webServer: WebServer,
	deps: LiveModeDependencies,
	tunnel: TunnelManagerLike,
	options: StartLiveServerOptions
): void {
	if (!remoteControlRestorePending) return;
	remoteControlRestorePending = false;
	if (!options.restoreRemoteControl) return;
	// The renderer sends `auto-start` whenever its auto-start effect runs. That
	// includes the user turning the setting on mid-run, which is not a launch.
	if (options.restoreRemoteControl === 'auto-start' && autoStartOnAtLaunch !== true) return;
	const savedRemoteControl = deps.machineLocalStore?.get(REMOTE_CONTROL_WAS_ON_KEY);
	if (savedRemoteControl === false) return;
	if (tunnel.getStatus().isRunning) return;

	const launchTunnel = () => {
		if (!isLiveModeOn(webServer) || tunnel.getStatus().isRunning) return;
		ensureDefaultStableLink(webServer, deps, tunnel);
		logger.info(
			savedRemoteControl === true
				? 'Restoring Remote Control (Cloudflare tunnel) at launch'
				: 'Starting Remote Control (Cloudflare tunnel) by default at launch',
			'Live'
		);
		void startTunnel(webServer, tunnel, deps.machineLocalStore).then(
			(result) => {
				if (!result.success) {
					logger.error(`Failed to restore Remote Control at launch: ${result.error}`, 'Live');
				}
			},
			(error) => {
				logger.error(`Failed to restore Remote Control at launch: ${String(error)}`, 'Live');
			}
		);
	};

	// On a fresh machine with no saved preference yet, only auto-start the real
	// tunnel if cloudflared is installed so installs without it stay error-free.
	if (savedRemoteControl === undefined && tunnel === defaultTunnelManager) {
		void isCloudflaredInstalled()
			.then((installed) => {
				if (!installed) return;
				launchTunnel();
			})
			.catch(() => {
				// Best-effort detection; skip default auto-start if lookup fails.
			});
		return;
	}

	launchTunnel();
}

/**
 * At launch, turn Live Mode back on when the user has a Persistent Web Link
 * and Live was on when Maestro last ran (quit, crash, or update restart).
 * Skipped when "start the web interface automatically" is on: the renderer
 * owns that start, and two starts at once would race for the server slot.
 * This is a launch path, so it also brings Remote Control back.
 */
export async function restorePersistentLiveMode(
	deps: LiveModeDependencies,
	tunnel: TunnelManagerLike = defaultTunnelManager
): Promise<{ restored: boolean; error?: string }> {
	const { settingsStore } = deps;
	// A stable link saved before it required the Persistent Web Link gets one now.
	if (readStableLink(deps.machineLocalStore)) {
		ensurePersistentWebLink(deps.getWebServer(), settingsStore);
	}
	if (!settingsStore.get<boolean>('persistentWebLink', false)) return { restored: false };
	if (!settingsStore.get<boolean>(LIVE_MODE_WAS_ON_KEY, false)) return { restored: false };
	if (settingsStore.get<boolean>('webInterfaceAutoStart', false)) return { restored: false };
	if (isLiveModeOn(deps.getWebServer())) return { restored: false };

	logger.info('Restoring Live Mode for the Persistent Web Link', 'WebServer');
	const result = await startLiveServer(deps, tunnel, {
		restoreRemoteControl: 'persistent-web-link',
	});
	if (!result.success) {
		logger.error(`Failed to restore Live Mode at launch: ${result.error}`, 'WebServer');
		return { restored: false, error: result.error };
	}
	return { restored: true };
}

function isAddressInUse(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE';
}

/** True while the LAN web interface (not the loopback CLI server) is running. */
export function isLiveModeOn(webServer: WebServer | null): webServer is WebServer {
	return !!webServer && webServer.isActive() && webServer.isLanAccessible();
}

/**
 * Tunnel status with the web server's token path appended so the URL stays
 * usable. tunnelManager itself is token-agnostic; composition happens here.
 */
export function getTunnelState(
	webServer: WebServer | null,
	tunnel: TunnelManagerLike = defaultTunnelManager
): TunnelStatus {
	const status = tunnel.getStatus();
	if (!status.isRunning || !status.url) return status;

	const serverUrl = webServer?.getSecureUrl();
	if (!serverUrl) return status;

	try {
		const tokenPath = new URL(serverUrl).pathname;
		if (tokenPath && tokenPath !== '/' && !status.url.endsWith(tokenPath)) {
			return { ...status, url: status.url + tokenPath };
		}
	} catch {
		// Malformed server URL - fall back to bare tunnel URL
	}
	return status;
}

/** Snapshot of Live Mode: server, URL, tunnel. */
export function getLiveModeState(
	webServer: WebServer | null,
	tunnel: TunnelManagerLike = defaultTunnelManager
): LiveModeState {
	const live = isLiveModeOn(webServer);
	return {
		live,
		url: live ? webServer.getSecureUrl() : null,
		tunnel: getTunnelState(webServer, tunnel),
		namedTunnel: getNamedTunnelSummary(webServer),
		stableLink: getStableLinkSummary(webServer),
	};
}

/**
 * Tell every window the Live Mode state changed. The LIVE panel keeps its
 * state in React, so without this a toggle from `maestro-cli live` would leave
 * the panel showing the old state. Broadcast rather than main-window only:
 * each window draws its own Left Bar with its own LIVE panel.
 */
export function notifyLiveModeChanged(
	webServer: WebServer | null,
	tunnel: TunnelManagerLike = defaultTunnelManager
): void {
	const state = getLiveModeState(webServer, tunnel);
	devServerManager.notifyUrlsChanged();
	for (const win of BrowserWindow.getAllWindows()) {
		try {
			if (isWebContentsAvailable(win)) {
				win.webContents.send('live:stateChanged', state);
			}
		} catch (error) {
			// A window closing mid-broadcast is routine, not a fault.
			logger.debug('Failed to send live:stateChanged to a window', 'Live', {
				error: String(error),
			});
		}
	}
}

// ============================================================================
// Live Mode server
// ============================================================================

/**
 * Start the LAN web interface (replacing the loopback CLI server). Remote
 * Control comes back only when a launch path passes `restoreRemoteControl`.
 */
export async function startLiveServer(
	deps: LiveModeDependencies,
	tunnel: TunnelManagerLike = defaultTunnelManager,
	options: StartLiveServerOptions = {}
): Promise<{ success: boolean; url?: string; error?: string }> {
	const { getWebServer, setWebServer, createWebServer, settingsStore } = deps;
	try {
		let webServer = getWebServer();

		// Rotate the security token on every Live toggle unless the user
		// opted into Persistent Web Link. After stopLiveServer the CLI-only
		// server (spun up by ensureCliServer) keeps the previous token -
		// reusing it on the next Live ON would silently leak the prior URL.
		// Tear it down so createWebServer() mints a fresh ephemeral token.
		// The CLI-only server is also bound to loopback, so it has to be
		// replaced by a LAN server either way; a persistent token survives
		// the swap because the factory reads it from settings.
		const persistentWebLink = settingsStore.get<boolean>('persistentWebLink', false);
		if (webServer && (!persistentWebLink || !webServer.isLanAccessible())) {
			try {
				await webServer.stop();
			} catch (err: any) {
				// Don't drop the reference - the old server may still be bound
				// to its port. Nulling it would leak a live server and the next
				// start() would either collide on a custom port or run a second
				// server in parallel on a random one.
				logger.error(
					`Failed to stop existing server before token rotation: ${err?.message ?? err}`,
					'WebServer'
				);
				return { success: false, error: err?.message ?? String(err) };
			}
			setWebServer(null);
			webServer = null;
		}

		// The factory binds this port again for a Persistent Web Link; read it
		// first so a bind failure on it can fall back to a fresh port.
		const rememberedPort = webServer ? null : rememberedLivePort(settingsStore);

		// Create web server if it doesn't exist
		if (!webServer) {
			logger.info('Creating LAN web server for Live Mode', 'WebServer');
			webServer = createWebServer({ lanAccess: true });
			setWebServer(webServer);
		}

		// Start if not already running
		if (!webServer.isActive()) {
			logger.info('Starting web server', 'WebServer');
			let started: { port: number; token: string; url: string };
			try {
				started = await webServer.start();
			} catch (error) {
				if (rememberedPort === null || !isAddressInUse(error)) throw error;
				// Another program took the remembered port while Maestro was
				// closed. Serving on a new port beats not serving at all; the
				// token still persists, and the new port is remembered below.
				logger.warn(
					`Persistent Web Link port ${rememberedPort} is in use; starting on a new port`,
					'WebServer'
				);
				setWebServer(null);
				settingsStore.set(LIVE_LAST_PORT_KEY, null);
				webServer = createWebServer({ lanAccess: true });
				setWebServer(webServer);
				started = await webServer.start();
			}
			const { port, token, url } = started;
			logger.info(`Web server running at ${url} (port ${port})`, 'WebServer');
			rememberLiveMode(settingsStore, port);

			// Refresh CLI discovery file so the CLI can reconnect after a
			// stop/start cycle (ensureCliServer only runs once at app launch).
			// Non-fatal: the server is genuinely up - a failure here would only
			// break CLI IPC, so don't let it mask the UI's success path.
			try {
				refreshCliDiscoveryFile(port, token);
			} catch (err: any) {
				logger.error(`Failed to write CLI discovery file: ${err?.message ?? err}`, 'WebServer');
			}
			notifyLiveModeChanged(webServer);
			restoreRemoteControlOnce(webServer, deps, tunnel, options);
			return { success: true, url };
		}

		// Already running - refresh discovery file in case it's stale.
		// Same non-fatal treatment: server is up, CLI discovery is secondary.
		rememberLiveMode(settingsStore, webServer.getPort());
		try {
			refreshCliDiscoveryFile(webServer.getPort(), webServer.getSecurityToken());
		} catch (err: any) {
			logger.error(`Failed to refresh CLI discovery file: ${err?.message ?? err}`, 'WebServer');
		}
		notifyLiveModeChanged(webServer);
		restoreRemoteControlOnce(webServer, deps, tunnel, options);
		return { success: true, url: webServer.getSecureUrl() };
	} catch (error: any) {
		logger.error(`Failed to start web server: ${error.message}`, 'WebServer');
		return { success: false, error: error.message };
	}
}

/**
 * Stop the tunnel before anything else on every Live-off path. Stopping it also
 * cancels a launch restore still waiting on cloudflared, so that restore cannot
 * connect after Live is off and save Remote Control as on again. A failure is
 * logged: the server still has to go down.
 */
async function stopTunnelForLiveOff(tunnel: TunnelManagerLike): Promise<void> {
	try {
		await tunnel.stop();
	} catch (error) {
		logger.error(`Failed to stop tunnel while turning Live off: ${String(error)}`, 'Live');
	}
	markStableLinkOffline();
}

/** Stop the web server and bring the loopback CLI server back. */
export async function stopLiveServer(
	deps: LiveModeDependencies,
	tunnel: TunnelManagerLike = defaultTunnelManager
): Promise<{ success: boolean; error?: string }> {
	const { getWebServer, setWebServer } = deps;
	await stopTunnelForLiveOff(tunnel);
	forgetLiveMode(deps);
	const webServer = getWebServer();
	if (!webServer) {
		// Even with no server, ensure the CLI channel is available so
		// maestro-cli works after Live Mode toggles.
		await ensureCliServer(deps);
		return { success: true };
	}

	try {
		logger.info('Stopping web server', 'WebServer');
		await webServer.stop();
		setWebServer(null); // Allow garbage collection, will recreate on next start
		deleteCliServerInfo();
		logger.info('Web server stopped and cleaned up', 'WebServer');
	} catch (error: any) {
		logger.error(`Failed to stop web server: ${error.message}`, 'WebServer');
		return { success: false, error: error.message };
	}

	// Bring the CLI server back up on a fresh port + token, bound to
	// loopback. The user turned off Live Mode (closing the LAN URL) but
	// the CLI server must remain reachable for maestro-cli.
	await ensureCliServer(deps);
	notifyLiveModeChanged(getWebServer());
	return { success: true };
}

/** Mark every live session offline, stop the server, restore the CLI server. */
export async function disableAllLive(
	deps: LiveModeDependencies,
	tunnel: TunnelManagerLike = defaultTunnelManager
): Promise<{ success: boolean; count: number; error?: string }> {
	const { getWebServer, setWebServer } = deps;
	await stopTunnelForLiveOff(tunnel);
	forgetLiveMode(deps);
	const webServer = getWebServer();
	if (!webServer) {
		await ensureCliServer(deps);
		notifyLiveModeChanged(getWebServer());
		return { success: true, count: 0 };
	}

	// First mark all sessions as offline
	const liveSessions = webServer.getLiveSessions();
	const count = liveSessions.length;
	for (const session of liveSessions) {
		webServer.setSessionOffline(session.sessionId);
	}

	// Then stop the server
	try {
		logger.info(`Disabled ${count} live sessions, stopping server`, 'Live');
		await webServer.stop();
		setWebServer(null);
		deleteCliServerInfo();
	} catch (error: any) {
		logger.error(`Failed to stop web server during disableAll: ${error.message}`, 'WebServer');
		return { success: false, count, error: error.message };
	}

	// Bring the CLI server back up on a fresh port + token, bound to
	// loopback, so maestro-cli keeps working after Live Mode is disabled.
	await ensureCliServer(deps);
	notifyLiveModeChanged(getWebServer());
	return { success: true, count };
}

/**
 * Turn Live Mode off the way the LIVE panel's toggle does. Every Live-off path
 * stops the tunnel first (it points at the server about to go away), so this is
 * disableAllLive with the tunnel passed through.
 */
export async function turnLiveModeOff(
	deps: LiveModeDependencies,
	tunnel: TunnelManagerLike = defaultTunnelManager
): Promise<{ success: boolean; count: number; error?: string }> {
	return disableAllLive(deps, tunnel);
}

// ============================================================================
// Cloudflare tunnel
// ============================================================================

/**
 * Start a Cloudflare tunnel to the Live Mode server: the user's own named
 * tunnel when one is saved on this machine, otherwise a quick tunnel. Refuses
 * while Live is off: the only server running then is the loopback CLI server, and
 * tunneling it would publish the CLI's control channel to the internet.
 */
export async function startTunnel(
	webServer: WebServer | null,
	tunnel: TunnelManagerLike = defaultTunnelManager,
	machineLocalStore: MachineLocalStore | undefined = registeredDeps?.machineLocalStore
): Promise<TunnelResult> {
	if (!isLiveModeOn(webServer)) {
		return {
			success: false,
			error: 'Live mode is off. Turn on the web interface before starting the tunnel.',
		};
	}

	// Get web server URL (includes the security token)
	const parsedUrl = new URL(webServer.getSecureUrl());
	const port = parseInt(parsedUrl.port, 10);
	const tokenPath = parsedUrl.pathname; // e.g., "/7d7f7162-614c-43e2-bb8a-8a8123c2f56a"

	const result = await tunnel.start(port, readNamedTunnel(machineLocalStore));
	notifyLiveModeChanged(webServer, tunnel);

	if (result.success && result.url) {
		rememberRemoteControl(machineLocalStore, true);
		// Append the token path to the tunnel URL for security
		// e.g., "https://xyz.trycloudflare.com" + "/TOKEN" = "https://xyz.trycloudflare.com/TOKEN"
		return { success: true, url: result.url + tokenPath };
	}
	return result;
}

/**
 * Stop the Cloudflare tunnel, so the next launch leaves Remote Control off.
 * 'Off' is saved before the stop and again after it: a start still in flight
 * (a launch restore) can resolve while the stop waits for cloudflared to exit,
 * and its 'on' must not be the last write.
 */
export async function stopTunnel(
	webServer: WebServer | null,
	tunnel: TunnelManagerLike = defaultTunnelManager,
	machineLocalStore: MachineLocalStore | undefined = registeredDeps?.machineLocalStore
): Promise<{ success: true }> {
	rememberRemoteControl(machineLocalStore, false);
	await tunnel.stop();
	rememberRemoteControl(machineLocalStore, false);
	markStableLinkOffline(machineLocalStore);
	notifyLiveModeChanged(webServer, tunnel);
	return { success: true };
}

// ============================================================================
// Named Cloudflare tunnel (fixed Remote Control address)
// ============================================================================

/** The saved named tunnel on this machine, or null (quick tunnel). */
export function readNamedTunnel(
	machineLocalStore: MachineLocalStore | undefined = registeredDeps?.machineLocalStore
): NamedTunnelConfig | null {
	if (!machineLocalStore) return null;
	try {
		return readNamedTunnelConfig(machineLocalStore.get(REMOTE_CONTROL_NAMED_TUNNEL_KEY));
	} catch (err: any) {
		logger.warn(`Failed to read the named tunnel: ${err?.message ?? err}`, 'Live');
		return null;
	}
}

/**
 * The secret-free view of the saved named tunnel, with the origin it must
 * forward to while Live is on. Null when Remote Control uses a quick tunnel.
 */
export function getNamedTunnelSummary(
	webServer: WebServer | null,
	machineLocalStore: MachineLocalStore | undefined = registeredDeps?.machineLocalStore
): NamedTunnelSummary | null {
	const config = readNamedTunnel(machineLocalStore);
	if (!config) return null;
	let port: number | null = null;
	if (isLiveModeOn(webServer)) {
		const parsed = parseInt(new URL(webServer.getSecureUrl()).port, 10);
		port = isBindablePort(parsed) ? parsed : null;
	}
	return summarizeNamedTunnel(config, port);
}

/** Result of saving or clearing the named tunnel. */
export interface SetNamedTunnelResult {
	success: boolean;
	error?: string;
	namedTunnel: NamedTunnelSummary | null;
	/** Set when a running tunnel was restarted onto the new setting. */
	tunnel?: TunnelResult;
}

/**
 * Save (or, with null, clear) the user's own Cloudflare tunnel on this machine.
 * A tunnel already running moves onto the new setting at once, so the address
 * shown is never one the process is not serving.
 */
export async function setNamedTunnel(
	input: { hostname: string; tunnel: string } | null,
	webServer: WebServer | null = registeredDeps?.getWebServer() ?? null,
	tunnel: TunnelManagerLike = defaultTunnelManager,
	machineLocalStore: MachineLocalStore | undefined = registeredDeps?.machineLocalStore
): Promise<SetNamedTunnelResult> {
	if (!machineLocalStore) {
		return {
			success: false,
			error: 'Live mode control is not ready yet. Retry once the app has finished starting.',
			namedTunnel: null,
		};
	}

	let config: NamedTunnelConfig | null = null;
	if (input) {
		const parsed = parseNamedTunnelInput(input);
		if ('error' in parsed) {
			return {
				success: false,
				error: parsed.error,
				namedTunnel: getNamedTunnelSummary(webServer, machineLocalStore),
			};
		}
		config = parsed.config;
	}

	machineLocalStore.set(REMOTE_CONTROL_NAMED_TUNNEL_KEY, config);
	logger.info(
		config
			? `Remote Control will use the named tunnel for ${config.hostname}`
			: 'Remote Control will use a quick tunnel',
		'Live'
	);

	let restarted: TunnelResult | undefined;
	if (tunnel.getStatus().isRunning && isLiveModeOn(webServer)) {
		restarted = await startTunnel(webServer, tunnel, machineLocalStore);
	} else {
		notifyLiveModeChanged(webServer, tunnel);
	}

	return {
		success: true,
		namedTunnel: getNamedTunnelSummary(webServer, machineLocalStore),
		...(restarted ? { tunnel: restarted } : {}),
	};
}

// ============================================================================
// Stable link (fixed Remote Control address through runmaestro.ai)
// ============================================================================

/**
 * Tell the stable link relay this Maestro is offline, so its page says so
 * instead of forwarding to a dead tunnel. Not awaited: the quit path cannot
 * wait on the network, and a lost update only leaves a dead forward behind.
 */
export function markStableLinkOffline(
	machineLocalStore: MachineLocalStore | undefined = registeredDeps?.machineLocalStore
): void {
	void publishStableLink(machineLocalStore, null);
}

/**
 * Tell every window (and web-desktop client) a setting main wrote itself: the
 * settings file watcher ignores main's own writes, so without this the LIVE
 * panel would keep showing the old value.
 */
const notifySettingChanged = createSafeSend(() => BrowserWindow.getAllWindows());

/**
 * A stable link needs the Persistent Web Link: without it the token, and so
 * the link, changes at the next restart. Turn it on when it is off. While Live
 * is on, the running LAN server's token is kept so the link in use stays
 * valid; the loopback CLI server's token is never saved. Returns an error
 * message, or null.
 */
function ensurePersistentWebLink(
	webServer: WebServer | null,
	settingsStore: SettingsStoreInterface
): string | null {
	if (settingsStore.get<boolean>('persistentWebLink', false)) return null;
	try {
		enablePersistentWebLink(
			settingsStore,
			isLiveModeOn(webServer) ? webServer.getSecurityToken() || null : null
		);
	} catch (err: any) {
		const message = err?.message ?? String(err);
		logger.error(
			`Failed to turn on the Persistent Web Link for the stable link: ${message}`,
			'Live'
		);
		return `Could not turn on the Persistent Web Link: ${message}`;
	}
	logger.info('Persistent Web Link turned on for the stable link', 'Live');
	notifySettingChanged('settings:externalChange', { key: 'persistentWebLink', value: true });
	return null;
}

/** The access token the stable link carries, or null when there is none to give. */
function stableLinkToken(webServer: WebServer | null, settingsStore?: SettingsStoreInterface) {
	if (isLiveModeOn(webServer)) return webServer.getSecurityToken() || null;
	if (!settingsStore?.get<boolean>('persistentWebLink', false)) return null;
	const stored = settingsStore.get<string | null>('webAuthToken', null);
	return typeof stored === 'string' && /^[0-9a-f-]{36}$/i.test(stored) ? stored : null;
}

/**
 * What the LIVE panel and the CLI show for the stable link: the link to
 * bookmark (never the write key), why it cannot forward yet, and how the last
 * update to runmaestro.ai went. Null while the stable link is off.
 */
export function getStableLinkSummary(
	webServer: WebServer | null,
	deps: Pick<LiveModeDependencies, 'settingsStore' | 'machineLocalStore'> | null = registeredDeps
): StableLinkSummary | null {
	const config = readStableLink(deps?.machineLocalStore);
	if (!config) return null;
	const token = stableLinkToken(webServer, deps?.settingsStore);
	let blocker: StableLinkBlocker = null;
	if (readNamedTunnel(deps?.machineLocalStore)) blocker = 'named-tunnel';
	else if (!deps?.settingsStore.get<boolean>('persistentWebLink', false)) {
		blocker = 'persistent-link-off';
	}
	return {
		url: token ? stableLinkUrl(config.slug, token, stableLinkBaseUrl()) : null,
		slug: config.slug,
		blocker,
		lastPublish: getLastStableLinkPublish(config.slug),
		addressPending: isStableLinkAddressPending(),
	};
}

/** Result of turning the stable link on, off, or making a new one. */
export interface SetStableLinkResult {
	success: boolean;
	error?: string;
	stableLink: StableLinkSummary | null;
}

/**
 * Turn the stable link on (keeps the existing link), off (runmaestro.ai
 * forgets it), or make a new one (the old link stops working). Off and rotate
 * remove the old link from the relay first and stop if they cannot: saying the
 * link is gone while it still forwards would be worse than an error.
 */
export async function setStableLink(
	action: StableLinkAction,
	webServer: WebServer | null = registeredDeps?.getWebServer() ?? null,
	tunnel: TunnelManagerLike = defaultTunnelManager,
	deps: Pick<LiveModeDependencies, 'settingsStore' | 'machineLocalStore'> | null = registeredDeps
): Promise<SetStableLinkResult> {
	const store = deps?.machineLocalStore;
	if (!deps || !store) {
		return {
			success: false,
			error: 'Live mode control is not ready yet. Retry once the app has finished starting.',
			stableLink: null,
		};
	}

	if (!isStableLinkAction(action)) {
		return {
			success: false,
			error: `Unknown stable link action: ${String(action)}`,
			stableLink: getStableLinkSummary(webServer, deps),
		};
	}

	// One path for the LIVE panel and `maestro-cli live stable-link`: a link
	// that cannot survive a restart is not made at all.
	if (action !== 'off') {
		const persistError = ensurePersistentWebLink(webServer, deps.settingsStore);
		if (persistError) {
			return {
				success: false,
				error: persistError,
				stableLink: getStableLinkSummary(webServer, deps),
			};
		}
	}

	const existing = readStableLink(store);
	if (action !== 'on' && existing) {
		cancelStableLinkPublish();
		const removed = await deleteStableLinkFromRelay(existing);
		if (!removed.ok) {
			return {
				success: false,
				error: `${removed.error} The current link still works; try again.`,
				stableLink: getStableLinkSummary(webServer, deps),
			};
		}
	}

	if (action === 'off') {
		clearStableLink(store);
		logger.info('Stable link turned off', 'Live');
	} else if (action === 'rotate' || !existing) {
		createStableLink(store);
		logger.info(action === 'rotate' ? 'Stable link replaced' : 'Stable link turned on', 'Live');
	}

	if (action !== 'off') {
		const { isRunning, url } = tunnel.getStatus();
		// Not awaited: the relay may retry for a while. The panel follows the
		// result through live:stateChanged.
		if (isRunning) void publishStableLink(store, relayOriginFromTunnelUrl(url));
	}
	notifyLiveModeChanged(webServer, tunnel);
	return { success: true, stableLink: getStableLinkSummary(webServer, deps) };
}
