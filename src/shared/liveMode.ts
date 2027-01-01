import type { StableLinkSummary } from './stableLink';
import type { WebHttpsStatus } from './webHttps';

/**
 * Live mode (the web interface switch) state, and the wire shape of the
 * `live_command` message - the CLI half of the Left Bar LIVE pill.
 *
 * Live state lives in main (`src/main/web-server/live-mode.ts`): the truth is
 * "a LAN server is running", which only main can see. The renderer, the
 * `live:*` IPC channels, and `maestro-cli live` all read and switch it there.
 *
 * Lives in `shared/` because all three processes need it: main answers, the
 * renderer draws the pill from it, and the CLI prints it.
 */

/** What `live status` (and every switch) reports. */
export interface LiveModeStatus {
	/** A LAN server is running: the web interface is open to other devices. */
	live: boolean;
	/** The tokenized LAN URL while Live is on, else `null`. */
	url: string | null;
	/** The Cloudflare tunnel (Remote Control) is running. */
	remoteControl: boolean;
	/** The tokenized public URL while Remote Control is running, else `null`. */
	remoteControlUrl: string | null;
	/** Why Remote Control is down, when the tunnel reported a failure. */
	remoteControlError?: string;
	/**
	 * Whether the running tunnel is reachable, or null while none is up.
	 * Optional so older pushes still parse.
	 */
	remoteControlHealth?: TunnelHealth | null;
	/** Increases after every finished switch, success or failure. */
	revision: number;
	/** The most recent switch failure, cleared by the next success. */
	lastError?: string;
	/**
	 * The user's own Cloudflare tunnel (fixed hostname), or null when Remote
	 * Control uses a quick tunnel. Optional so older pushes still parse.
	 */
	namedTunnel?: NamedTunnelSummary | null;
	/**
	 * The fixed link through runmaestro.ai, or null while it is off. Optional so
	 * older pushes still parse.
	 */
	stableLink?: StableLinkSummary | null;
	/** HTTPS beside the HTTP address. Optional so older pushes still parse. */
	https?: WebHttpsStatus;
}

/**
 * Reachability of the running Cloudflare tunnel. cloudflared can stay alive
 * with zero edge connections while its quick-tunnel hostname stops resolving,
 * so a live process is not proof of a working tunnel. Maestro probes both
 * sides and restarts the tunnel when it stays down.
 */
/** How long the tunnel must stay unreachable before Maestro restarts it. */
export const TUNNEL_HEALTH_GRACE_MS = 60000;

export interface TunnelHealth {
	/**
	 * `healthy`: the edge reports connections and the public URL answers.
	 * `down`: a probe says the tunnel is unreachable; it restarts if that lasts.
	 * `unknown`: no probe has answered yet, or this machine is offline.
	 */
	state: 'healthy' | 'down' | 'unknown';
	/** Edge connections cloudflared reports, or null when its metrics were unreadable. */
	connections: number | null;
	/** What the last probe found, in words. */
	detail: string | null;
	/**
	 * `healthy` on cloudflared's word only: the latest public URL check was
	 * inconclusive, and `detail` says why. Absent from older builds.
	 */
	unconfirmed?: boolean;
	/** Epoch ms of the last completed probe, or null before the first. */
	lastCheckedAt: number | null;
	/** Epoch ms when the current run of `down` probes began, or null. */
	downSince: number | null;
	/** Restarts Maestro made because the tunnel was alive but unreachable. */
	restarts: number;
	/** Epoch ms of the last such restart, or null. */
	lastRestartAt: number | null;
	/** Why the last such restart happened, or null. */
	lastRestartReason: string | null;
}

/**
 * What every window is told after a switch, so each LIVE pill and its Remote
 * Control row follow main, whichever surface made the switch.
 */
export type LiveModeStateEvent = Pick<
	LiveModeStatus,
	| 'live'
	| 'url'
	| 'remoteControl'
	| 'remoteControlUrl'
	| 'remoteControlError'
	| 'remoteControlHealth'
	| 'namedTunnel'
	| 'stableLink'
	| 'https'
>;

/** What starting or stopping Remote Control answers. */
export interface RemoteControlSetResult {
	success: boolean;
	/** The tokenized public URL once the tunnel is up. */
	url?: string;
	error?: string;
	status: LiveModeStatus;
}

/** What `set(live)` answers: the status after the switch. */
export interface LiveModeSetResult {
	success: boolean;
	/** `false` when Live was already in the requested state (nothing ran). */
	changed: boolean;
	status: LiveModeStatus;
	error?: string;
}

export const LIVE_COMMAND = 'live_command';
export const LIVE_COMMAND_RESULT = 'live_command_result';

/**
 * The verbs a `live_command` can carry. Explicit sets only, no toggle.
 * `disconnect-all` cuts off everyone who has the web link and replaces the link.
 * `remote-on` / `remote-off` drive Remote Control (the Cloudflare tunnel); they
 * do not replace the server, so they answer after the switch, not before.
 * `tunnel-config-get` / `tunnel-config-set` read and save the user's own
 * Cloudflare tunnel (`namedTunnelConfig` on the message; null clears it).
 * `stable-link-get` / `stable-link-set` read and change the fixed link through
 * runmaestro.ai (`stableLinkAction` on the message).
 * `https-get` / `https-set` read and change HTTPS (`https` on the message: the
 * fields to change).
 */
export const LIVE_COMMAND_ACTIONS = [
	'status',
	'on',
	'off',
	'disconnect-all',
	'remote-on',
	'remote-off',
	'tunnel-config-get',
	'tunnel-config-set',
	'stable-link-get',
	'stable-link-set',
	'https-get',
	'https-set',
] as const;

export type LiveCommandAction = (typeof LIVE_COMMAND_ACTIONS)[number];

/** Narrow an unknown value to a Live command action. */
export function isLiveCommandAction(value: unknown): value is LiveCommandAction {
	return typeof value === 'string' && LIVE_COMMAND_ACTIONS.includes(value as LiveCommandAction);
}

/**
 * The reply to a `live_command`.
 *
 * A switch replaces the server the CLI's socket is on, so the handler answers
 * BEFORE it switches: `changed: true` carries `awaitRevision`, and the caller
 * reconnects and polls `status` until `status.revision` reaches it.
 */
export interface LiveCommandResult {
	success: boolean;
	error?: string;
	status?: LiveModeStatus;
	changed?: boolean;
	awaitRevision?: number;
	/** `tunnel-config-*`: the saved named tunnel (never its token), or null. */
	namedTunnel?: NamedTunnelSummary | null;
	/** `tunnel-config-set`: set when a running tunnel was restarted onto the new setting. */
	tunnel?: { success: boolean; url?: string; error?: string };
	/** `stable-link-*`: the stable link (never its write key), or null while it is off. */
	stableLink?: StableLinkSummary | null;
	/** `https-*`: HTTPS after the call. */
	https?: WebHttpsStatus;
}

// ============================================================================
// Named Cloudflare tunnel (fixed Remote Control address)
// ============================================================================

/**
 * The user's own Cloudflare tunnel, saved on THIS machine only. A quick tunnel
 * gets a new `*.trycloudflare.com` address on every start; a named tunnel keeps
 * the hostname the user routed to it, so the remote URL survives restarts.
 *
 * `tunnel` is either a connector token from the Cloudflare dashboard (a
 * remotely managed tunnel) or the name or UUID of a tunnel made with
 * `cloudflared tunnel create` (a locally managed one, credentials in
 * `~/.cloudflared`). The token is a secret: it never leaves the main process.
 */
export interface NamedTunnelConfig {
	hostname: string;
	tunnel: string;
}

/** How a named tunnel authenticates. */
export type NamedTunnelKind = 'token' | 'name';

/** What main tells the renderer and the CLI about a named tunnel: no secret. */
export interface NamedTunnelSummary {
	hostname: string;
	kind: NamedTunnelKind;
	/** The tunnel name or UUID for `kind: 'name'`; null for a token. */
	name: string | null;
	/**
	 * The origin the tunnel must forward to (`http://127.0.0.1:<port>`), or null
	 * while Live is off. A dashboard tunnel's Public Hostname service must match.
	 */
	service: string | null;
}

const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const TUNNEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Normalize what the user typed as the tunnel's public hostname: drop a scheme,
 * a path, and a trailing dot; lowercase. Returns null when it is not a
 * hostname, or when it is a quick-tunnel address (those change every start).
 */
export function normalizeTunnelHostname(input: string): string | null {
	let value = input.trim().toLowerCase();
	value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
	value = value.split(/[/?#]/, 1)[0] ?? '';
	value = value.replace(/\.$/, '');
	if (!HOSTNAME_PATTERN.test(value)) return null;
	if (value === 'trycloudflare.com' || value.endsWith('.trycloudflare.com')) return null;
	return value;
}

/**
 * Whether `value` is a Cloudflare connector token: base64 of a JSON object
 * carrying the account tag (`a`), tunnel ID (`t`), and secret (`s`).
 */
export function isTunnelToken(value: string): boolean {
	const trimmed = value.trim();
	if (trimmed.length < 40 || !/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) return false;
	try {
		const decoded = JSON.parse(atob(trimmed.replace(/-/g, '+').replace(/_/g, '/')));
		return (
			!!decoded &&
			typeof decoded === 'object' &&
			typeof decoded.a === 'string' &&
			typeof decoded.t === 'string' &&
			typeof decoded.s === 'string'
		);
	} catch {
		return false;
	}
}

/** Which kind of tunnel reference `value` is, or null when it is neither. */
export function namedTunnelKind(value: string): NamedTunnelKind | null {
	const trimmed = value.trim();
	if (isTunnelToken(trimmed)) return 'token';
	if (TUNNEL_NAME_PATTERN.test(trimmed)) return 'name';
	return null;
}

/**
 * Validate and normalize a named tunnel the user entered. Returns the config to
 * save, or an error that says what to fix.
 */
export function parseNamedTunnelInput(input: {
	hostname: string;
	tunnel: string;
}): { config: NamedTunnelConfig } | { error: string } {
	const hostname = normalizeTunnelHostname(input.hostname ?? '');
	if (!hostname) {
		return {
			error:
				'Enter the public hostname routed to the tunnel, such as maestro.example.com (a trycloudflare.com address cannot be kept).',
		};
	}
	const tunnel = (input.tunnel ?? '').trim();
	// Every connector token is base64 JSON, so it starts `eyJ`. One that fails to
	// parse was cut short in the paste; it is not a tunnel name.
	if (tunnel.startsWith('eyJ') && tunnel.length > 40 && !isTunnelToken(tunnel)) {
		return {
			error: 'That tunnel token is incomplete. Copy the whole token again from Cloudflare.',
		};
	}
	if (!namedTunnelKind(tunnel)) {
		return {
			error:
				'Enter the tunnel token from the Cloudflare dashboard, or the name or UUID of a tunnel made with `cloudflared tunnel create`.',
		};
	}
	return { config: { hostname, tunnel } };
}

/** Read a saved value back, or null when it is missing or malformed. */
export function readNamedTunnelConfig(value: unknown): NamedTunnelConfig | null {
	if (!value || typeof value !== 'object') return null;
	const { hostname, tunnel } = value as Partial<NamedTunnelConfig>;
	if (typeof hostname !== 'string' || typeof tunnel !== 'string') return null;
	const parsed = parseNamedTunnelInput({ hostname, tunnel });
	return 'config' in parsed ? parsed.config : null;
}

/** The origin a named tunnel forwards to for a Live server on `port`. */
export function namedTunnelService(port: number): string {
	return `http://127.0.0.1:${port}`;
}

/** The secret-free view of a saved named tunnel. */
export function summarizeNamedTunnel(
	config: NamedTunnelConfig,
	port: number | null
): NamedTunnelSummary {
	const kind = namedTunnelKind(config.tunnel) ?? 'name';
	return {
		hostname: config.hostname,
		kind,
		name: kind === 'name' ? config.tunnel.trim() : null,
		service: port === null ? null : namedTunnelService(port),
	};
}
