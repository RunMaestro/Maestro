/**
 * Live mode controller: the ONE place that turns the web interface on and off.
 *
 * The Left Bar LIVE pill (through `live:set`), the raw `live:startServer` /
 * `live:stopServer` / `live:disableAll` channels, and `maestro-cli live on|off`
 * (the `live_command` WS message) all land here, so they reach the same code.
 *
 * - Live is "a LAN server is running": `isActive() && isLanAccessible()`. Main
 *   holds no separate flag, so the answer cannot drift from the socket.
 * - Switches are single-flight. Two concurrent starts (auto-start in two
 *   windows) used to each create a server, and the one `setWebServer()` dropped
 *   kept listening on 0.0.0.0 with a token nothing showed or stopped.
 * - `set()` is idempotent: `on` while on (or `off` while off) does nothing, so
 *   a repeated `live on` never rotates the token and kicks every phone.
 * - After every switch every window is told (`onStateChanged`), so each LIVE
 *   pill follows main instead of its own React state.
 * - Remote Control (the Cloudflare tunnel) rides the same queue. It forwards to
 *   the LAN server, so it starts only while Live is on: the only server running
 *   otherwise is the loopback CLI server, and tunneling that would publish the
 *   CLI's control channel to the internet.
 * - `disconnectAll()` is the answer to a stolen link. It replaces the saved token
 *   before anything else, so no later failure can bring the old link back.
 * - A Persistent Web Link remembers that Live was on and which port it held
 *   (`LIVE_MODE_WAS_ON_KEY`, `LIVE_LAST_PORT_KEY`). `restorePersistent()` turns
 *   it back on at launch, and the factory binds the same port, so the whole
 *   URL survives a restart or an update. Turning Live off clears the memory;
 *   quitting does not.
 * - Remote Control remembers that it was on (`REMOTE_CONTROL_WAS_ON_KEY`, in a
 *   machine-local store). The first Live start of a launch path brings the
 *   tunnel back; any other start never opens a public tunnel on its own.
 * - Remote Control runs the user's own Cloudflare tunnel when one is saved on
 *   this machine (`REMOTE_CONTROL_NAMED_TUNNEL_KEY`), so its address stays the
 *   same across restarts; otherwise a quick tunnel with a new address each start.
 * - The stable link gives a quick tunnel one fixed address through runmaestro.ai.
 *   This module decides when the relay hears a new origin or "offline";
 *   `stable-link.ts` owns the stored identity and the HTTP.
 * - HTTPS is a second listener on the running Live server. Turning it on or off
 *   touches neither the server nor its token, so nobody is disconnected from the
 *   HTTP address. A listener that cannot start never fails the Live switch.
 */

import { randomUUID } from 'crypto';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { createKeyedWriteQueue } from '../utils/atomic-json-store';
import { deleteCliServerInfo } from '../../shared/cli-server-discovery';
import { errorText } from '../../shared/serializeError';
import type { WebServer } from './WebServer';
import type { WebServerOptions } from './WebServer';
import type { SettingsStoreInterface } from '../stores/types';
import {
	parseNamedTunnelInput,
	readNamedTunnelConfig,
	summarizeNamedTunnel,
	type LiveModeSetResult,
	type LiveModeStateEvent,
	type LiveModeStatus,
	type NamedTunnelConfig,
	type NamedTunnelSummary,
	type RemoteControlSetResult,
} from '../../shared/liveMode';
import {
	isBindablePort,
	readWebHttpsConfig,
	toHttpsUrl,
	type WebHttpsChange,
	type WebHttpsConfig,
	type WebHttpsStatus,
} from '../../shared/webHttps';
import type { TunnelResult, TunnelStatus } from '../tunnel-manager';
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

const LOG_CONTEXT = 'LiveMode';

/** One queue key: every switch runs strictly after the previous one. */
const SWITCH_KEY = 'live';

/**
 * Stable link changes queue among themselves, apart from the switches: each can
 * wait on runmaestro.ai, and Live off must never wait behind that.
 */
const STABLE_LINK_QUEUE_KEY = 'stable-link';

// ============================================================================
// Persistent Web Link memory
// ============================================================================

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
	} catch (err) {
		logger.warn(`Failed to remember Live Mode state: ${errorText(err)}`, 'WebServer');
	}
}

/** Record that the user turned Live Mode off, so launch leaves it off. */
function forgetLiveMode(settingsStore: SettingsStoreInterface): void {
	try {
		settingsStore.set(LIVE_MODE_WAS_ON_KEY, false);
	} catch (err) {
		logger.warn(`Failed to clear Live Mode state: ${errorText(err)}`, 'WebServer');
	}
}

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

/** Machine-local key (`maestro-bootstrap`): HTTPS for the web interface, and its port. */
export const WEB_HTTPS_KEY = 'webInterfaceHttps';

/** The machine-local store surface Live Mode uses (`maestro-bootstrap`, or a test double). */
export interface MachineLocalStore {
	get(key: 'remoteControlWasOn'): boolean | undefined;
	get(key: 'remoteControlNamedTunnel'): unknown;
	get(key: 'remoteControlStableLink'): unknown;
	get(key: 'webInterfaceHttps'): unknown;
	set(key: 'remoteControlWasOn', value: boolean): void;
	set(key: 'remoteControlNamedTunnel', value: NamedTunnelConfig | null): void;
	set(key: 'remoteControlStableLink', value: StableLinkConfig | null): void;
	set(key: 'webInterfaceHttps', value: WebHttpsConfig): void;
}

/** What changing HTTPS answers. */
export interface SetHttpsResult {
	success: boolean;
	error?: string;
	/** HTTPS after the call. */
	https: WebHttpsStatus;
}

/** What turning the stable link on or off, or replacing it, answers. */
export interface SetStableLinkResult {
	success: boolean;
	error?: string;
	/** The stable link after the call (never its write key), or null while it is off. */
	stableLink: StableLinkSummary | null;
}

/** What saving or clearing the named tunnel answers. */
export interface SetNamedTunnelResult {
	success: boolean;
	error?: string;
	/** The saved named tunnel after the call (never its token), or null. */
	namedTunnel: NamedTunnelSummary | null;
	/** Set when a running tunnel was restarted onto the new setting. */
	tunnel?: { success: boolean; url?: string; error?: string };
	status: LiveModeStatus;
}

/**
 * Which launch path asks to restore Remote Control. `persistent-web-link` is
 * main's own restore at startup. `auto-start` is the renderer's start-at-launch,
 * which counts only when "Turn on web interface at launch" was on when the
 * controller was created (once, at startup).
 */
export type RemoteControlRestoreRequest = 'persistent-web-link' | 'auto-start';

/** Options for a Live start. */
export interface LiveStartOptions {
	/**
	 * Set only by the launch paths. Turns Remote Control back on when it was on
	 * when Maestro last ran on this machine. A user, CLI, or web start leaves it
	 * unset, so turning Live on never opens a public tunnel as a side effect.
	 */
	restoreRemoteControl?: RemoteControlRestoreRequest;
}

/**
 * Record whether Remote Control is on, on this machine only. A write failure
 * only costs the tunnel its restart memory, so it is logged and not raised.
 */
function rememberRemoteControl(store: MachineLocalStore | undefined, on: boolean): void {
	if (!store) return;
	try {
		store.set(REMOTE_CONTROL_WAS_ON_KEY, on);
	} catch (err) {
		logger.warn(`Failed to remember Remote Control state: ${errorText(err)}`, LOG_CONTEXT);
	}
}

function isAddressInUse(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE';
}

export interface LiveModeControllerDeps {
	getWebServer: () => WebServer | null;
	setWebServer: (server: WebServer | null) => void;
	createWebServer: (options?: WebServerOptions) => WebServer;
	settingsStore: SettingsStoreInterface;
	/** Bring the loopback CLI server back up once the LAN server is gone. */
	ensureCliServer: () => Promise<boolean>;
	/** Publish `cli-server.json` for the server now running. */
	publishCliDiscovery: (port: number, token: string) => void;
	/**
	 * The Cloudflare tunnel (Remote Control). Live off stops it; Live on starts
	 * it only for a launch restore (`LiveStartOptions.restoreRemoteControl`).
	 */
	tunnel: {
		/** `named` is the user's own tunnel, or null for a quick tunnel. */
		start: (port: number, named?: NamedTunnelConfig | null) => Promise<TunnelResult>;
		stop: () => Promise<void>;
		getStatus: () => TunnelStatus;
		/**
		 * Called on every connect, including a supervised reconnect after a failed
		 * first attempt, which never returns through `start`. Returns an unsubscribe.
		 */
		onEstablished?: (listener: (url: string) => void) => () => void;
		/**
		 * Called when the tunnel changes without a call from here: it drops, its
		 * health changes, or the supervisor restarts it. Returns an unsubscribe.
		 */
		onStateChanged?: (listener: () => void) => () => void;
	};
	/**
	 * A store on this machine only (`maestro-bootstrap` in userData). Remote
	 * Control's restart memory lives here, never in `settingsStore`: settings
	 * can sit in a synced Storage Location, and a flag set on one machine must
	 * not open a public tunnel on another.
	 */
	machineLocalStore?: MachineLocalStore;
	/**
	 * End the access people were given on top of the link: Web Login sessions and
	 * paired voice devices. Each entry is run even when another one fails.
	 */
	accessRevokers?: Array<() => Promise<unknown>>;
	/** Tell every window the new state. */
	onStateChanged: (state: LiveModeStateEvent) => void;
	/**
	 * Tell every window (and web-desktop client) a setting the controller wrote
	 * itself: the settings file watcher ignores main's own writes, so without
	 * this the Remote Control modal would keep showing the old value.
	 */
	onSettingChanged?: (change: { key: string; value: unknown }) => void;
}

export interface LiveModeController {
	/** Current state, read from the running server. */
	getStatus(): LiveModeStatus;
	/**
	 * Turn Live on or off. A no-op when it is already in that state. Only the
	 * renderer's start-at-launch passes `options`.
	 */
	set(live: boolean, options?: LiveStartOptions): Promise<LiveModeSetResult>;
	/** Start (or keep) the LAN server. Rotates the token unless Persistent Web Link is on. */
	startServer(
		options?: LiveStartOptions
	): Promise<{ success: boolean; url?: string; error?: string }>;
	/** Stop the server and bring the loopback CLI server back. */
	stopServer(): Promise<{ success: boolean; error?: string }>;
	/** Mark every live session offline, stop the server, bring the CLI server back. */
	disableAll(): Promise<{ success: boolean; count: number; error?: string }>;
	/**
	 * Cut off everyone who has the web link: a new access token, every open
	 * connection destroyed, Web Login sessions and voice pairings ended. Live and
	 * Remote Control come back as they were, on the new link. The old link never
	 * works again: when a new token cannot be saved, Live stays off.
	 */
	disconnectAll(): Promise<{ success: boolean; error?: string }>;
	/** Start Remote Control (the Cloudflare tunnel). Refused while Live is off. */
	startRemoteControl(): Promise<RemoteControlSetResult>;
	/** Stop Remote Control. Live stays as it is. */
	stopRemoteControl(): Promise<RemoteControlSetResult>;
	/**
	 * The user's own Cloudflare tunnel saved on this machine (never its token),
	 * with the origin it must forward to while Live is on. Null: quick tunnel.
	 */
	getNamedTunnel(): NamedTunnelSummary | null;
	/**
	 * Save (or, with null, clear) the user's own Cloudflare tunnel on this
	 * machine. A running tunnel moves onto the new setting at once, so the
	 * address shown is never one the process is not serving.
	 */
	setNamedTunnel(input: { hostname: string; tunnel: string } | null): Promise<SetNamedTunnelResult>;
	/**
	 * The stable link through runmaestro.ai: the link to bookmark (never its
	 * write key), why it cannot forward yet, and how the last update to the relay
	 * went. Null while it is off.
	 */
	getStableLink(): StableLinkSummary | null;
	/**
	 * Turn the stable link on (keeps an existing link), off (runmaestro.ai
	 * forgets it), or replace it (the old link stops working). Off and rotate
	 * remove the old link from the relay first and stop if they cannot: saying
	 * the link is gone while it still forwards would be worse than an error.
	 */
	setStableLink(action: StableLinkAction): Promise<SetStableLinkResult>;
	/** HTTPS as saved, with its URL and certificate while it is being served. */
	getHttps(): WebHttpsStatus;
	/**
	 * Turn HTTPS on or off, or move it to another port. Saved on this machine;
	 * applied at once while Live is on, otherwise at the next Live start. A port
	 * that cannot be opened is an error, and the choice stays saved with it.
	 */
	setHttps(change: WebHttpsChange): Promise<SetHttpsResult>;
	/**
	 * Tell the stable link relay this Maestro is offline, so its page says so
	 * instead of forwarding to a dead tunnel. Not awaited: the quit path cannot
	 * wait on the network, and a lost update only leaves a dead forward behind.
	 */
	markStableLinkOffline(): void;
	/**
	 * At launch, turn Live back on when the user has a Persistent Web Link and
	 * Live was on when Maestro last ran (quit, crash, or update restart). A
	 * no-op otherwise, and when "start the web interface automatically" is on:
	 * the renderer makes that start. This is a launch path, so it also brings
	 * Remote Control back.
	 */
	restorePersistent(): Promise<{ restored: boolean; error?: string }>;
}

export function createLiveModeController(deps: LiveModeControllerDeps): LiveModeController {
	const { getWebServer, setWebServer, createWebServer, settingsStore } = deps;
	const queue = createKeyedWriteQueue();
	let revision = 0;
	let lastError: string | undefined;
	/** Why HTTPS is not served although it is on. */
	let httpsError: string | undefined;
	// The controller is created once, at startup, before any window exists.
	// Capture the auto-start setting now: the renderer's auto-start effect also
	// runs when the user turns the setting on mid-run, and that start is not a launch.
	const autoStartOnAtLaunch = settingsStore.get<boolean>('webInterfaceAutoStart', false) === true;
	// True until the first Live start of this process has run. Only that start
	// can restore Remote Control, and only when a launch path asked for it. Any
	// later start (a port change, `maestro-cli live on`, a window reload) never
	// restarts the tunnel on its own.
	let remoteControlRestorePending = true;

	function isLive(): boolean {
		const server = getWebServer();
		return !!server && server.isActive() && server.isLanAccessible();
	}

	/** The tunnel manager's view, with the server's token path on the public URL. */
	function readTunnel(): Pick<
		LiveModeStatus,
		'remoteControl' | 'remoteControlUrl' | 'remoteControlError' | 'remoteControlHealth'
	> {
		let tunnel: TunnelStatus;
		try {
			tunnel = deps.tunnel.getStatus();
		} catch {
			// A tunnel manager that cannot answer is not running a tunnel.
			return { remoteControl: false, remoteControlUrl: null };
		}
		const running = tunnel.isRunning && !!tunnel.url;
		return {
			remoteControl: running,
			remoteControlUrl: running ? withTokenPath(tunnel.url as string) : null,
			...(tunnel.error ? { remoteControlError: tunnel.error } : {}),
			...(tunnel.health ? { remoteControlHealth: tunnel.health } : {}),
		};
	}

	/**
	 * The tunnel manager is token-agnostic: it forwards a bare hostname. The URL
	 * a phone can open needs the server's token path appended.
	 */
	function withTokenPath(tunnelUrl: string): string {
		const serverUrl = getWebServer()?.getSecureUrl();
		if (!serverUrl) return tunnelUrl;
		try {
			const tokenPath = new URL(serverUrl).pathname;
			if (tokenPath && tokenPath !== '/' && !tunnelUrl.endsWith(tokenPath)) {
				return tunnelUrl + tokenPath;
			}
		} catch {
			// Malformed server URL - fall back to the bare tunnel URL.
		}
		return tunnelUrl;
	}

	/** The saved named tunnel on this machine, or null (quick tunnel). */
	function readNamedTunnel(): NamedTunnelConfig | null {
		const store = deps.machineLocalStore;
		if (!store) return null;
		try {
			return readNamedTunnelConfig(store.get(REMOTE_CONTROL_NAMED_TUNNEL_KEY));
		} catch (err) {
			logger.warn(`Failed to read the named tunnel: ${errorText(err)}`, LOG_CONTEXT);
			return null;
		}
	}

	/** The secret-free view of the saved named tunnel, with its service origin while Live is on. */
	function getNamedTunnel(): NamedTunnelSummary | null {
		const config = readNamedTunnel();
		if (!config) return null;
		let port: number | null = null;
		const server = getWebServer();
		if (server && isLive()) {
			try {
				const parsed = parseInt(new URL(server.getSecureUrl()).port, 10);
				port = isBindablePort(parsed) ? parsed : null;
			} catch {
				port = null;
			}
		}
		return summarizeNamedTunnel(config, port);
	}

	/** The access token the stable link carries, or null when there is none to give. */
	function stableLinkToken(): string | null {
		if (isLive()) return getWebServer()?.getSecurityToken() || null;
		if (!settingsStore.get<boolean>('persistentWebLink', false)) return null;
		const stored = settingsStore.get<string | null>('webAuthToken', null);
		return typeof stored === 'string' && /^[0-9a-f-]{36}$/i.test(stored) ? stored : null;
	}

	function getStableLink(): StableLinkSummary | null {
		const config = readStableLink(deps.machineLocalStore);
		if (!config) return null;
		const token = stableLinkToken();
		let blocker: StableLinkBlocker = null;
		if (readNamedTunnel()) blocker = 'named-tunnel';
		else if (!settingsStore.get<boolean>('persistentWebLink', false)) {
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

	/**
	 * A stable link needs the Persistent Web Link: without it the token, and so
	 * the link, changes at the next restart. Turn it on when it is off. While Live
	 * is on, the running LAN server's token is kept so the link in use stays
	 * valid; the loopback CLI server's token is never saved. Returns an error
	 * message, or null.
	 */
	function ensurePersistentWebLink(): string | null {
		if (settingsStore.get<boolean>('persistentWebLink', false)) return null;
		try {
			enablePersistentWebLink(
				settingsStore,
				isLive() ? getWebServer()?.getSecurityToken() || null : null
			);
		} catch (err) {
			const message = errorText(err);
			logger.error(
				`Failed to turn on the Persistent Web Link for the stable link: ${message}`,
				LOG_CONTEXT
			);
			return `Could not turn on the Persistent Web Link: ${message}`;
		}
		logger.info('Persistent Web Link turned on for the stable link', LOG_CONTEXT);
		try {
			deps.onSettingChanged?.({ key: 'persistentWebLink', value: true });
		} catch (error) {
			logger.warn(`Failed to announce the Persistent Web Link: ${errorText(error)}`, LOG_CONTEXT);
		}
		return null;
	}

	function readHttpsConfig(): WebHttpsConfig {
		return readWebHttpsConfig(deps.machineLocalStore?.get(WEB_HTTPS_KEY));
	}

	function getHttps(): WebHttpsStatus {
		const config = readHttpsConfig();
		const server = config.enabled && isLive() ? getWebServer() : null;
		const running = server?.getHttps() ?? null;
		return {
			...config,
			url: server && running ? toHttpsUrl(server.getSecureUrl(), running.port) : null,
			fingerprint: running?.fingerprint ?? null,
			certificatePath: running?.certificatePath ?? null,
			...(server && httpsError ? { error: httpsError } : {}),
		};
	}

	/** Make the running Live server match the saved HTTPS choice. Never throws. */
	async function applyHttps(): Promise<void> {
		httpsError = undefined;
		const server = isLive() ? getWebServer() : null;
		if (!server) return;
		const { enabled, port } = readHttpsConfig();
		try {
			if (enabled) await server.startHttps(port);
			else await server.stopHttps();
		} catch (error) {
			httpsError = isAddressInUse(error)
				? `Port ${port} is in use. Choose another HTTPS port.`
				: `HTTPS could not start on port ${port}: ${errorText(error)}`;
			logger.error(httpsError, LOG_CONTEXT);
			// A move to another port failed: stop serving the old one, which is no
			// longer the saved choice.
			await server.stopHttps();
		}
	}

	async function setHttps(change: WebHttpsChange): Promise<SetHttpsResult> {
		const store = deps.machineLocalStore;
		if (!store) {
			return {
				success: false,
				error: 'Live mode control is not ready yet. Retry once the app has finished starting.',
				https: getHttps(),
			};
		}
		if (change.port !== undefined && !isBindablePort(change.port)) {
			return {
				success: false,
				error: 'The HTTPS port must be a whole number from 1 to 65535.',
				https: getHttps(),
			};
		}
		// On the switch queue: the server must not be replaced halfway.
		return queue.enqueue(SWITCH_KEY, async () => {
			const current = readHttpsConfig();
			store.set(WEB_HTTPS_KEY, {
				enabled: change.enabled ?? current.enabled,
				port: change.port ?? current.port,
			});
			await applyHttps();
			broadcastState();
			const https = getHttps();
			return { success: !https.error, ...(https.error ? { error: https.error } : {}), https };
		});
	}

	function markStableLinkOffline(): void {
		void publishStableLink(deps.machineLocalStore, null);
	}

	function getStatus(): LiveModeStatus {
		const live = isLive();
		return {
			live,
			url: live ? (getWebServer()?.getSecureUrl() ?? null) : null,
			...readTunnel(),
			namedTunnel: getNamedTunnel(),
			stableLink: getStableLink(),
			https: getHttps(),
			revision,
			...(lastError ? { lastError } : {}),
		};
	}

	/** Run a switch body, then record its outcome and tell every window. Call only on the queue. */
	async function settle<T extends { success: boolean; error?: string }>(
		body: () => Promise<T>
	): Promise<T> {
		let result: T;
		try {
			result = await body();
		} catch (error) {
			// The bodies handle the failures they expect; anything else is a bug.
			void captureException(error);
			result = { success: false, error: errorText(error) } as T;
		}
		revision += 1;
		lastError = result.success ? undefined : (result.error ?? 'Live mode switch failed');
		broadcastState();
		return result;
	}

	/** Tell every window the current state. */
	function broadcastState(): void {
		const status = getStatus();
		try {
			deps.onStateChanged({
				live: status.live,
				url: status.url,
				remoteControl: status.remoteControl,
				remoteControlUrl: status.remoteControlUrl,
				...(status.remoteControlError ? { remoteControlError: status.remoteControlError } : {}),
				...(status.remoteControlHealth ? { remoteControlHealth: status.remoteControlHealth } : {}),
				namedTunnel: status.namedTunnel ?? null,
				stableLink: status.stableLink ?? null,
				...(status.https ? { https: status.https } : {}),
			});
		} catch (error) {
			logger.warn(`Failed to broadcast Live state: ${errorText(error)}`, LOG_CONTEXT);
		}
	}

	// A supervised reconnect can succeed after the first attempt failed, so it
	// never returns through startRemoteControlBody. Remember it here; stopping
	// the tunnel or Live still clears the memory. Push the new state too: after a
	// failed first attempt the LIVE pill shows off and would never see the tunnel.
	deps.tunnel.onEstablished?.((url) => {
		rememberRemoteControl(deps.machineLocalStore, true);
		// Every connect, reconnects included, gets a new quick-tunnel origin: tell
		// the stable link relay. A named tunnel has no relay origin, so the relay is
		// told this Maestro is offline there rather than left on a dead address.
		void publishStableLink(deps.machineLocalStore, relayOriginFromTunnelUrl(url));
		broadcastState();
	});

	// A tunnel that drops, goes unreachable, or is restarted by its health monitor
	// changes without any call from here; push that to every LIVE pill too.
	deps.tunnel.onStateChanged?.(broadcastState);

	// A publish settles after the tunnel call returned; push it to the Remote Control modal.
	setStableLinkChangeListener(broadcastState);

	/**
	 * Settle the one restore decision of this process. Every Live start calls
	 * this, so the first start of a run decides: when a launch path asked (for
	 * `auto-start`, only when auto-start was on at launch) and Remote Control was
	 * on when Maestro last ran on this machine, the tunnel starts again. Any other
	 * first start (the LIVE pill, `maestro-cli live on`) spends the decision
	 * without a tunnel. Queued, not awaited: cloudflared can take up to 30s and
	 * the Live start must not wait for it. A Live off queued in between makes the
	 * restore refuse, since the tunnel starts only while Live is on.
	 */
	function restoreRemoteControlOnce(options: LiveStartOptions | undefined): void {
		if (!remoteControlRestorePending) return;
		remoteControlRestorePending = false;
		const request = options?.restoreRemoteControl;
		if (!request) return;
		if (request === 'auto-start' && !autoStartOnAtLaunch) return;
		if (deps.machineLocalStore?.get(REMOTE_CONTROL_WAS_ON_KEY) !== true) return;
		if (readTunnel().remoteControl) return;

		logger.info('Restoring Remote Control (Cloudflare tunnel) at launch', LOG_CONTEXT);
		void runSwitch(startRemoteControlBody).then(
			(result) => {
				if (!result.success) {
					logger.error(`Failed to restore Remote Control at launch: ${result.error}`, LOG_CONTEXT);
				}
			},
			(error) => {
				logger.error(
					`Failed to restore Remote Control at launch: ${errorText(error)}`,
					LOG_CONTEXT
				);
			}
		);
	}

	/** A Live start body, then the once-per-run Remote Control restore decision. */
	async function startLiveBody(
		options: LiveStartOptions | undefined
	): Promise<{ success: boolean; url?: string; error?: string }> {
		const result = await startServerBody();
		if (result.success) {
			if (readHttpsConfig().enabled) await applyHttps();
			restoreRemoteControlOnce(options);
		}
		return result;
	}

	/**
	 * Stop the tunnel before anything else when Live goes off (it forwards to
	 * the server about to go away). Queued behind any launch restore, so that
	 * restore cannot connect after Live is off and save Remote Control as on
	 * again. A failure is logged: the server still has to go down.
	 */
	async function stopTunnelForLiveOff(): Promise<void> {
		try {
			await deps.tunnel.stop();
		} catch (error) {
			logger.error(`Failed to stop the tunnel before Live off: ${errorText(error)}`, LOG_CONTEXT);
		}
		markStableLinkOffline();
	}

	/**
	 * Record that the user turned Live Mode off, so launch leaves it off. Remote
	 * Control cannot outlive Live, so it is forgotten too.
	 */
	function forgetLive(): void {
		forgetLiveMode(settingsStore);
		rememberRemoteControl(deps.machineLocalStore, false);
	}

	/** Queue one switch behind every earlier one. */
	function runSwitch<T extends { success: boolean; error?: string }>(
		body: () => Promise<T>
	): Promise<T> {
		return queue.enqueue(SWITCH_KEY, () => settle(body));
	}

	async function startServerBody(): Promise<{ success: boolean; url?: string; error?: string }> {
		let webServer = getWebServer();

		// Rotate the security token on every Live toggle unless the user
		// opted into Persistent Web Link. After a stop the CLI-only server
		// (spun up by ensureCliServer) keeps the previous token - reusing it on
		// the next Live ON would silently leak the prior URL. Tear it down so
		// createWebServer() mints a fresh ephemeral token. The CLI-only server
		// is also bound to loopback, so it has to be replaced by a LAN server
		// either way; a persistent token survives the swap because the factory
		// reads it from settings.
		const persistentWebLink = settingsStore.get<boolean>('persistentWebLink', false);
		if (webServer && (!persistentWebLink || !webServer.isLanAccessible())) {
			try {
				await webServer.stop();
			} catch (err) {
				// Don't drop the reference - the old server may still be bound
				// to its port. Nulling it would leak a live server and the next
				// start() would either collide on a custom port or run a second
				// server in parallel on a random one.
				logger.error(
					`Failed to stop existing server before token rotation: ${errorText(err)}`,
					'WebServer'
				);
				return { success: false, error: errorText(err) };
			}
			setWebServer(null);
			webServer = null;
		}

		// The factory binds this port again for a Persistent Web Link; read it
		// first so a bind failure on it can fall back to a fresh port.
		const rememberedPort = webServer ? null : rememberedLivePort(settingsStore);

		try {
			if (!webServer) {
				logger.info('Creating LAN web server for Live Mode', 'WebServer');
				webServer = createWebServer({ lanAccess: true });
				setWebServer(webServer);
			}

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

				// Refresh the CLI discovery file so the CLI can reconnect after a
				// stop/start cycle. Non-fatal: the server is genuinely up - a
				// failure here would only break CLI IPC, so don't let it mask
				// the UI's success path.
				try {
					deps.publishCliDiscovery(port, token);
				} catch (err) {
					logger.error(`Failed to write CLI discovery file: ${errorText(err)}`, 'WebServer');
				}
				return { success: true, url };
			}

			// Already running - refresh the discovery file in case it's stale.
			rememberLiveMode(settingsStore, webServer.getPort());
			try {
				deps.publishCliDiscovery(webServer.getPort(), webServer.getSecurityToken());
			} catch (err) {
				logger.error(`Failed to refresh CLI discovery file: ${errorText(err)}`, 'WebServer');
			}
			return { success: true, url: webServer.getSecureUrl() };
		} catch (error) {
			logger.error(`Failed to start web server: ${errorText(error)}`, 'WebServer');
			// Never leave a failed, inactive WebServer stored (it blocks the CLI discovery watchdog
			// and kills direct Lite pairing until app restart). Tear it down and restore loopback CLI.
			if (webServer && !webServer.isActive()) {
				try {
					await webServer.stop();
				} catch (cleanupErr) {
					logger.warn(
						`Failed to clean up unstarted web server: ${errorText(cleanupErr)}`,
						LOG_CONTEXT
					);
					captureException(cleanupErr, { operation: 'live-mode:cleanup-failed-start' });
				}
				if (getWebServer() === webServer) {
					setWebServer(null);
				}
				await deps.ensureCliServer().catch((cliErr) => {
					logger.warn(`Failed to restore loopback CLI server: ${errorText(cliErr)}`, LOG_CONTEXT);
					captureException(cliErr, { operation: 'live-mode:restore-cli-after-start-failure' });
				});
			}
			return { success: false, error: errorText(error) };
		}
	}

	// The port-change restart stops and starts the server while Live stays on,
	// and the panel restarts Remote Control itself, so this leaves the tunnel and
	// its restart memory alone.
	async function stopServerBody(): Promise<{ success: boolean; error?: string }> {
		forgetLiveMode(settingsStore);
		const webServer = getWebServer();
		if (webServer) {
			try {
				logger.info('Stopping web server', 'WebServer');
				await webServer.stop();
				setWebServer(null); // Allow garbage collection, will recreate on next start
				deleteCliServerInfo();
				logger.info('Web server stopped and cleaned up', 'WebServer');
			} catch (error) {
				logger.error(`Failed to stop web server: ${errorText(error)}`, 'WebServer');
				return { success: false, error: errorText(error) };
			}
		}

		// Bring the CLI server back up on a fresh port + token, bound to
		// loopback. The LAN URL is closed but maestro-cli must stay reachable.
		await deps.ensureCliServer();
		return { success: true };
	}

	async function disableAllBody(): Promise<{ success: boolean; count: number; error?: string }> {
		await stopTunnelForLiveOff();
		forgetLive();
		const webServer = getWebServer();
		if (!webServer) {
			await deps.ensureCliServer();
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
		} catch (error) {
			logger.error(`Failed to stop web server during disableAll: ${errorText(error)}`, 'WebServer');
			return { success: false, count, error: errorText(error) };
		}

		// Bring the CLI server back up on a fresh port + token, bound to
		// loopback, so maestro-cli keeps working after Live Mode is disabled.
		await deps.ensureCliServer();
		return { success: true, count };
	}

	async function disconnectAllBody(): Promise<{ success: boolean; error?: string }> {
		const wasLive = isLive();
		const tunnelWasOn = readTunnel().remoteControl;
		const problems: string[] = [];

		// The new token comes first: whatever fails after this, no server started
		// from here on accepts the old link. A saved token counts even while the
		// Persistent Web Link is off, because turning it on would bring that one back.
		let tokenReplaced = true;
		try {
			if (settingsStore.get<string | null>('webAuthToken', null)) {
				settingsStore.set('webAuthToken', randomUUID());
			}
		} catch (error) {
			tokenReplaced = false;
			logger.error(`Failed to replace the web access token: ${errorText(error)}`, LOG_CONTEXT);
		}

		const revoked = await Promise.allSettled(
			(deps.accessRevokers ?? []).map(async (revoke) => revoke())
		);
		for (const result of revoked) {
			if (result.status === 'fulfilled') continue;
			void captureException(result.reason, { operation: 'live-mode:disconnect-all' });
			problems.push(`Some access could not be revoked: ${errorText(result.reason)}`);
		}

		const webServer = getWebServer();
		if (webServer) {
			await webServer.stop({ force: true });
			setWebServer(null);
			deleteCliServerInfo();
		}
		try {
			if (tunnelWasOn) await deps.tunnel.stop();
		} catch (error) {
			logger.error(`Failed to stop the tunnel: ${errorText(error)}`, LOG_CONTEXT);
		}

		if (!tokenReplaced) {
			markStableLinkOffline();
			forgetLive();
			await deps.ensureCliServer();
			return {
				success: false,
				error:
					'Everyone is disconnected and the web interface is off, but a new access token could not be saved. Do not turn it on again until settings can be saved: the old link would work.',
			};
		}

		if (!wasLive) {
			await deps.ensureCliServer();
		} else {
			const started = await startLiveBody(undefined);
			if (!started.success) {
				problems.push(`The web interface did not start again: ${started.error}`);
			} else if (tunnelWasOn) {
				const tunnel = await startRemoteControlBody();
				if (!tunnel.success) problems.push(`Remote Control did not start again: ${tunnel.error}`);
			}
		}
		logger.info('Disconnected everyone and replaced the web link', LOG_CONTEXT);
		return problems.length === 0
			? { success: true }
			: { success: false, error: `Everyone is disconnected. ${problems.join(' ')}` };
	}

	async function set(live: boolean, options?: LiveStartOptions): Promise<LiveModeSetResult> {
		// The check runs on the queue too, so a switch already in flight
		// finishes first and a second `on` sees it and does nothing.
		return queue.enqueue(SWITCH_KEY, async () => {
			if (isLive() === live) return { success: true, changed: false, status: getStatus() };
			// The pill's off path stops the tunnel first (disableAllBody), then
			// every live session goes offline and the server down.
			const switched = await settle(() => (live ? startLiveBody(options) : disableAllBody()));
			return {
				success: switched.success,
				changed: true,
				status: getStatus(),
				...(switched.error ? { error: switched.error } : {}),
			};
		});
	}

	async function startRemoteControlBody(): Promise<{
		success: boolean;
		url?: string;
		error?: string;
	}> {
		const server = getWebServer();
		if (!server || !isLive()) {
			return {
				success: false,
				error: 'Live mode is off. Turn it on before starting Remote Control.',
			};
		}
		const port = parseInt(new URL(server.getSecureUrl()).port, 10);
		const result = await deps.tunnel.start(port, readNamedTunnel());
		if (!result.success || !result.url) {
			return { success: false, error: result.error || 'Remote Control failed to start' };
		}
		rememberRemoteControl(deps.machineLocalStore, true);
		return { success: true, url: withTokenPath(result.url) };
	}

	/**
	 * Stop the tunnel, so the next launch leaves Remote Control off. 'Off' is
	 * saved before the stop and again after it, so a connect that lands while the
	 * stop waits for cloudflared to exit cannot be the last write.
	 */
	async function stopRemoteControlBody(): Promise<{ success: boolean; error?: string }> {
		rememberRemoteControl(deps.machineLocalStore, false);
		await deps.tunnel.stop();
		rememberRemoteControl(deps.machineLocalStore, false);
		markStableLinkOffline();
		return { success: true };
	}

	/** Run a Remote Control switch and answer with the status after it. */
	async function remoteControlSwitch(
		body: () => Promise<{ success: boolean; url?: string; error?: string }>
	): Promise<RemoteControlSetResult> {
		const result = await runSwitch(body);
		return { ...result, status: getStatus() };
	}

	async function setNamedTunnel(
		input: { hostname: string; tunnel: string } | null
	): Promise<SetNamedTunnelResult> {
		const store = deps.machineLocalStore;
		if (!store) {
			return {
				success: false,
				error: 'Live mode control is not ready yet. Retry once the app has finished starting.',
				namedTunnel: null,
				status: getStatus(),
			};
		}
		// On the switch queue: a tunnel restart must not interleave with a Live
		// switch or another Remote Control switch.
		return queue.enqueue(SWITCH_KEY, async () => {
			let config: NamedTunnelConfig | null = null;
			if (input) {
				const parsed = parseNamedTunnelInput(input);
				if ('error' in parsed) {
					return {
						success: false,
						error: parsed.error,
						namedTunnel: getNamedTunnel(),
						status: getStatus(),
					};
				}
				config = parsed.config;
			}

			store.set(REMOTE_CONTROL_NAMED_TUNNEL_KEY, config);
			logger.info(
				config
					? `Remote Control will use the named tunnel for ${config.hostname}`
					: 'Remote Control will use a quick tunnel',
				LOG_CONTEXT
			);

			let tunnelRunning = false;
			try {
				tunnelRunning = deps.tunnel.getStatus().isRunning;
			} catch {
				// A tunnel manager that cannot answer is not running a tunnel.
			}
			let restarted: { success: boolean; url?: string; error?: string } | undefined;
			if (tunnelRunning && isLive()) {
				restarted = await settle(startRemoteControlBody);
			} else {
				broadcastState();
			}
			return {
				success: true,
				namedTunnel: getNamedTunnel(),
				...(restarted ? { tunnel: restarted } : {}),
				status: getStatus(),
			};
		});
	}

	async function setStableLink(action: StableLinkAction): Promise<SetStableLinkResult> {
		const store = deps.machineLocalStore;
		if (!store) {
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
				stableLink: getStableLink(),
			};
		}
		return queue.enqueue(STABLE_LINK_QUEUE_KEY, async () => {
			// One path for the Remote Control modal and `maestro-cli live stable-link`: a link
			// that cannot survive a restart is not made at all.
			if (action !== 'off') {
				const persistError = ensurePersistentWebLink();
				if (persistError) {
					return { success: false, error: persistError, stableLink: getStableLink() };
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
						stableLink: getStableLink(),
					};
				}
			}

			if (action === 'off') {
				clearStableLink(store);
				logger.info('Stable link turned off', LOG_CONTEXT);
			} else if (action === 'rotate' || !existing) {
				createStableLink(store);
				logger.info(
					action === 'rotate' ? 'Stable link replaced' : 'Stable link turned on',
					LOG_CONTEXT
				);
			}

			if (action !== 'off') {
				let tunnel: TunnelStatus | null = null;
				try {
					tunnel = deps.tunnel.getStatus();
				} catch {
					// A tunnel manager that cannot answer is not running a tunnel.
				}
				// Not awaited: the relay may retry for a while. The panel follows the
				// result through live:stateChanged.
				if (tunnel?.isRunning) void publishStableLink(store, relayOriginFromTunnelUrl(tunnel.url));
			}
			broadcastState();
			return { success: true, stableLink: getStableLink() };
		});
	}

	async function restorePersistent(): Promise<{ restored: boolean; error?: string }> {
		// A stable link saved before it required the Persistent Web Link gets one now.
		if (readStableLink(deps.machineLocalStore)) ensurePersistentWebLink();
		if (!settingsStore.get<boolean>('persistentWebLink', false)) return { restored: false };
		if (!settingsStore.get<boolean>(LIVE_MODE_WAS_ON_KEY, false)) return { restored: false };
		// The renderer makes the auto-start (`live:set`), on this same queue.
		if (settingsStore.get<boolean>('webInterfaceAutoStart', false)) return { restored: false };
		return queue.enqueue(SWITCH_KEY, async () => {
			if (isLive()) return { restored: false };
			logger.info('Restoring Live Mode for the Persistent Web Link', 'WebServer');
			const result = await settle(() =>
				startLiveBody({ restoreRemoteControl: 'persistent-web-link' })
			);
			if (!result.success) {
				logger.error(`Failed to restore Live Mode at launch: ${result.error}`, 'WebServer');
				return { restored: false, ...(result.error ? { error: result.error } : {}) };
			}
			return { restored: true };
		});
	}

	return {
		getStatus,
		set,
		restorePersistent,
		startServer: (options) => runSwitch(() => startLiveBody(options)),
		stopServer: () => runSwitch(stopServerBody),
		disableAll: () => runSwitch(disableAllBody),
		disconnectAll: () => runSwitch(disconnectAllBody),
		startRemoteControl: () => remoteControlSwitch(startRemoteControlBody),
		stopRemoteControl: () => remoteControlSwitch(stopRemoteControlBody),
		getNamedTunnel,
		setNamedTunnel,
		getStableLink,
		setStableLink,
		getHttps,
		setHttps,
		markStableLinkOffline,
	};
}

let controller: LiveModeController | null = null;

/** Register the app's controller (called once from the IPC registration). */
export function setLiveModeController(next: LiveModeController | null): void {
	controller = next;
}

/** The app's controller, or `null` before the IPC handlers are registered. */
export function getLiveModeController(): LiveModeController | null {
	return controller;
}
