// Live commands - turn the web interface and its Cloudflare tunnel on and off
// in the running desktop app. Mirrors the LIVE panel in the Left Bar header and
// calls the same main-process Live Mode service it does.
//
// `live on` and `live off` replace the server this CLI is connected through
// (the loopback CLI server and the LAN server share one slot). The app answers
// first with `restarting: true` and then swaps the server, so these commands
// reconnect through the refreshed discovery file and poll `live_status` until
// the swap has landed.

import { readFileSync } from 'fs';
import { withMaestroClient } from '../services/maestro-client';
import { sendSimpleCommand, failCommand } from '../services/session-command';
import { formatSuccess } from '../output/formatter';
import { isQuiet } from '../output/verbosity';
import { resolveCliPath } from '../utils/parse';
import {
	TUNNEL_HEALTH_GRACE_MS,
	type LiveModeState,
	type NamedTunnelSummary,
	type TunnelHealth,
} from '../../shared/liveMode';
import { formatDurationCompact } from '../../shared/formatters';
import {
	describeStableLinkBlocker,
	isStableLinkAction,
	STABLE_LINK_ADDRESS_PENDING_TEXT,
	type StableLinkSummary,
} from '../../shared/stableLink';

/** How long to wait for the server swap before giving up. */
const SWAP_TIMEOUT_MS = 20_000;
/** Pause between status polls while the server swaps. */
const SWAP_POLL_MS = 250;
/** Head start for the old server to go down before the first poll. */
const SWAP_SETTLE_MS = 300;
/** cloudflared can take up to 30s to report a URL (tunnel-manager's own cap). */
const TUNNEL_TIMEOUT_MS = 45_000;

interface LiveOptions {
	json?: boolean;
}

interface LiveOnOptions extends LiveOptions {
	tunnel?: boolean;
}

interface LiveStatusResult extends Partial<LiveModeState> {
	success: boolean;
	error?: string;
	cloudflaredInstalled?: boolean;
}

interface LiveToggleResult extends LiveStatusResult {
	restarting?: boolean;
}

interface TunnelStartResult {
	success: boolean;
	url?: string;
	error?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function readLiveStatus(): Promise<LiveStatusResult> {
	return sendSimpleCommand<LiveStatusResult>({ type: 'live_status' }, 'live_status_result');
}

/**
 * Poll until the app reports `live === expected`. A failed connect is normal
 * here: the discovery file is rewritten mid-swap and the old port goes away.
 */
async function waitForLive(expected: boolean): Promise<LiveStatusResult> {
	const deadline = Date.now() + SWAP_TIMEOUT_MS;
	let lastError: string | null = null;
	await sleep(SWAP_SETTLE_MS);
	while (Date.now() < deadline) {
		try {
			const status = await readLiveStatus();
			if (status.success && status.live === expected) return status;
			lastError = status.error ?? null;
		} catch (error) {
			lastError = errorMessage(error);
		}
		await sleep(SWAP_POLL_MS);
	}
	throw new Error(
		`The web interface did not ${expected ? 'start' : 'stop'} within ${SWAP_TIMEOUT_MS / 1000}s` +
			(lastError ? ` (${lastError})` : '') +
			'. Check `maestro-cli live status` and the System Log.'
	);
}

/** Add the next step to the tunnel errors an agent can act on. */
function tunnelErrorWithHint(error: string): string {
	if (/not installed/i.test(error)) {
		return `${error}. Install cloudflared (macOS: \`brew install cloudflared\`), then retry.`;
	}
	if (/live mode is off/i.test(error)) {
		return `${error} Run \`maestro-cli live on --tunnel\` to start both.`;
	}
	return error;
}

/** One line on whether the running tunnel is reachable, and any restarts Maestro made. */
export function describeTunnelHealth(health: TunnelHealth, now: number = Date.now()): string {
	const state =
		health.state === 'unknown' && health.lastCheckedAt === null
			? 'checking'
			: health.state === 'healthy' && health.unconfirmed
				? 'healthy, last check unconfirmed'
				: health.state;
	const parts = [health.detail ? `${state} (${health.detail})` : state];
	if (health.state === 'down' && health.downSince !== null) {
		parts.push(
			`down for ${formatDurationCompact(now - health.downSince)}, restarts after ${formatDurationCompact(TUNNEL_HEALTH_GRACE_MS)}`
		);
	}
	if (health.restarts > 0) {
		const last =
			health.lastRestartAt !== null
				? `, last ${formatDurationCompact(now - health.lastRestartAt)} ago`
				: '';
		parts.push(`restarted ${health.restarts}x while unreachable${last}`);
	}
	return parts.join('; ');
}

function toJson(status: LiveStatusResult): Record<string, unknown> {
	return {
		success: true,
		live: status.live ?? false,
		url: status.url ?? null,
		tunnel: {
			running: status.tunnel?.isRunning ?? false,
			url: status.tunnel?.url ?? null,
			error: status.tunnel?.error ?? null,
			health: status.tunnel?.health ?? null,
		},
		namedTunnel: status.namedTunnel ?? null,
		stableLink: status.stableLink ?? null,
		...(status.cloudflaredInstalled === undefined
			? {}
			: { cloudflaredInstalled: status.cloudflaredInstalled }),
	};
}

function printStatus(status: LiveStatusResult, options: LiveOptions, headline?: string): void {
	if (options.json) {
		console.log(JSON.stringify(toJson(status)));
		return;
	}
	if (headline && !isQuiet()) console.log(formatSuccess(headline));
	console.log(`Web interface: ${status.live ? 'on' : 'off'}`);
	if (status.live && status.url) console.log(`  Local:  ${status.url}`);
	const tunnel = status.tunnel;
	if (tunnel?.isRunning && tunnel.url) {
		console.log(`  Tunnel: ${tunnel.url}`);
		if (tunnel.health) console.log(`  Tunnel health: ${describeTunnelHealth(tunnel.health)}`);
	} else if (tunnel?.error) {
		console.log(`  Tunnel: error - ${tunnel.error}`);
	} else {
		console.log('  Tunnel: off');
	}
	if (status.namedTunnel) {
		console.log(`  Named tunnel: ${describeNamedTunnel(status.namedTunnel)}`);
	}
	if (status.stableLink) {
		console.log(
			`  Stable link: ${status.stableLink.url ?? 'on (turn the web interface on to see it)'}`
		);
	}
	if (status.cloudflaredInstalled === false) {
		console.log('  cloudflared is not installed, so the tunnel is unavailable.');
	}
}

/** `maestro-cli live status` */
export async function liveStatus(options: LiveOptions): Promise<void> {
	try {
		const status = await readLiveStatus();
		if (!status.success) throw new Error(status.error || 'Failed to read Live mode');
		printStatus(status, options);
	} catch (error) {
		failCommand(errorMessage(error), options.json);
	}
}

/** Start the tunnel against a Live server that is already up. */
async function startTunnelOrThrow(): Promise<void> {
	const result = await withMaestroClient((client) =>
		client.sendCommand<TunnelStartResult>(
			{ type: 'live_tunnel_start' },
			'live_tunnel_start_result',
			TUNNEL_TIMEOUT_MS
		)
	);
	if (!result.success) {
		throw new Error(tunnelErrorWithHint(result.error || 'Failed to start the tunnel'));
	}
}

/** `maestro-cli live on [--tunnel]` */
export async function liveOn(options: LiveOnOptions): Promise<void> {
	try {
		const start = await sendSimpleCommand<LiveToggleResult>(
			{ type: 'live_start' },
			'live_start_result'
		);
		if (!start.success) throw new Error(start.error || 'Failed to start Live mode');
		if (start.restarting) await waitForLive(true);

		if (options.tunnel) await startTunnelOrThrow();

		const status = await readLiveStatus();
		printStatus(
			status,
			options,
			options.tunnel ? 'Web interface and tunnel are on' : 'Web interface is on'
		);
	} catch (error) {
		failCommand(errorMessage(error), options.json);
	}
}

/** `maestro-cli live off` - stops the tunnel too, as the LIVE panel does. */
export async function liveOff(options: LiveOptions): Promise<void> {
	try {
		const stop = await sendSimpleCommand<LiveToggleResult>(
			{ type: 'live_stop' },
			'live_stop_result'
		);
		if (!stop.success) throw new Error(stop.error || 'Failed to stop Live mode');
		const status = stop.restarting ? await waitForLive(false) : await readLiveStatus();
		printStatus(status, options, 'Web interface is off');
	} catch (error) {
		failCommand(errorMessage(error), options.json);
	}
}

/** `maestro-cli live tunnel <on|off>` */
export async function liveTunnel(state: string, options: LiveOptions): Promise<void> {
	const normalized = state.trim().toLowerCase();
	if (normalized !== 'on' && normalized !== 'off') {
		failCommand(`Expected "on" or "off", got "${state}".`, options.json);
	}
	try {
		if (normalized === 'on') {
			await startTunnelOrThrow();
		} else {
			const stop = await sendSimpleCommand({ type: 'live_tunnel_stop' }, 'live_tunnel_stop_result');
			if (!stop.success) throw new Error(stop.error || 'Failed to stop the tunnel');
		}
		const status = await readLiveStatus();
		printStatus(status, options, normalized === 'on' ? 'Tunnel is on' : 'Tunnel is off');
	} catch (error) {
		failCommand(errorMessage(error), options.json);
	}
}

interface LiveTunnelConfigOptions extends LiveOptions {
	hostname?: string;
	token?: string;
	tokenFile?: string;
	name?: string;
	clear?: boolean;
}

interface NamedTunnelResult {
	success: boolean;
	error?: string;
	namedTunnel: NamedTunnelSummary | null;
	tunnel?: TunnelStartResult;
}

function describeNamedTunnel(summary: NamedTunnelSummary): string {
	const auth = summary.kind === 'token' ? 'dashboard token' : `tunnel "${summary.name}"`;
	return `https://${summary.hostname} (${auth})`;
}

function printNamedTunnel(
	result: NamedTunnelResult,
	options: LiveOptions,
	headline?: string
): void {
	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				namedTunnel: result.namedTunnel,
				...(result.tunnel ? { tunnel: result.tunnel } : {}),
			})
		);
		return;
	}
	if (headline && !isQuiet()) console.log(formatSuccess(headline));
	const summary = result.namedTunnel;
	if (!summary) {
		console.log('Remote Control uses a quick tunnel (a new trycloudflare.com address each start).');
		return;
	}
	console.log(`Named tunnel: ${describeNamedTunnel(summary)}`);
	if (summary.kind === 'token') {
		console.log(
			summary.service
				? `  In Cloudflare, point the public hostname's service at ${summary.service}`
				: '  Turn the web interface on to see the service address the public hostname must point at.'
		);
	}
	if (result.tunnel && !result.tunnel.success) {
		console.log(`  Tunnel restart failed: ${result.tunnel.error ?? 'unknown error'}`);
	} else if (result.tunnel?.url) {
		console.log(`  Tunnel: ${result.tunnel.url}`);
	}
}

/**
 * `maestro-cli live tunnel-config` - show, set, or clear the user's own
 * Cloudflare tunnel (a fixed Remote Control address). Mirrors the LIVE panel's
 * "Your own domain" form.
 */
export async function liveTunnelConfig(options: LiveTunnelConfigOptions): Promise<void> {
	try {
		const sources = [options.token, options.tokenFile, options.name].filter(
			(value) => value !== undefined
		);
		const writing = options.clear || options.hostname !== undefined || sources.length > 0;

		if (!writing) {
			const result = await sendSimpleCommand<NamedTunnelResult>(
				{ type: 'live_tunnel_config_get' },
				'live_tunnel_config_get_result'
			);
			if (!result.success) throw new Error(result.error || 'Failed to read the named tunnel');
			printNamedTunnel(result, options);
			return;
		}

		let config: { hostname: string; tunnel: string } | null = null;
		if (!options.clear) {
			if (!options.hostname) throw new Error("Pass --hostname with the tunnel's public hostname.");
			if (sources.length !== 1) {
				throw new Error('Pass exactly one of --token, --token-file, or --name.');
			}
			const tunnel = options.tokenFile
				? readFileSync(resolveCliPath(options.tokenFile), 'utf8').trim()
				: (options.token ?? options.name ?? '').trim();
			config = { hostname: options.hostname, tunnel };
		} else if (options.hostname !== undefined || sources.length > 0) {
			throw new Error('--clear takes no other options.');
		}

		const result = await withMaestroClient((client) =>
			client.sendCommand<NamedTunnelResult>(
				{ type: 'live_tunnel_config_set', config },
				'live_tunnel_config_set_result',
				TUNNEL_TIMEOUT_MS
			)
		);
		if (!result.success) throw new Error(result.error || 'Failed to save the named tunnel');
		printNamedTunnel(
			result,
			options,
			config ? 'Named tunnel saved' : 'Named tunnel removed; Remote Control uses a quick tunnel'
		);
	} catch (error) {
		failCommand(errorMessage(error), options.json);
	}
}

interface StableLinkResult {
	success: boolean;
	error?: string;
	stableLink: StableLinkSummary | null;
}

function printStableLink(result: StableLinkResult, options: LiveOptions, headline?: string): void {
	if (options.json) {
		console.log(JSON.stringify({ success: true, stableLink: result.stableLink }));
		return;
	}
	if (headline && !isQuiet()) console.log(formatSuccess(headline));
	const summary = result.stableLink;
	if (!summary) {
		console.log(
			'Stable link: off. Run `maestro-cli live stable-link on` to get one fixed address.'
		);
		return;
	}
	console.log(`Stable link: ${summary.url ?? 'on (turn the web interface on to see the link)'}`);
	const blocker = describeStableLinkBlocker(summary.blocker);
	if (blocker) console.log(`  ${blocker}`);
	const last = summary.lastPublish;
	if (summary.addressPending) {
		console.log(`  ${STABLE_LINK_ADDRESS_PENDING_TEXT}`);
	} else if (last) {
		const where = last.origin ?? 'offline';
		console.log(
			last.ok
				? `  runmaestro.ai forwards to: ${where}`
				: `  Last update to runmaestro.ai failed: ${last.error ?? 'unknown error'}`
		);
	} else {
		console.log('  runmaestro.ai is updated when the tunnel next connects.');
	}
	console.log('  Anyone with this link can control Maestro. Share it like a password.');
}

/**
 * `maestro-cli live stable-link [on|off|rotate]` - one fixed Remote Control
 * address through runmaestro.ai. No action reads the current state. Mirrors the
 * LIVE panel's "Stable link" toggle and its "New link" button.
 */
export async function liveStableLink(
	action: string | undefined,
	options: LiveOptions
): Promise<void> {
	try {
		if (action === undefined) {
			const result = await sendSimpleCommand<StableLinkResult>(
				{ type: 'live_stable_link_get' },
				'live_stable_link_get_result'
			);
			if (!result.success) throw new Error(result.error || 'Failed to read the stable link');
			printStableLink(result, options);
			return;
		}
		const normalized = action.trim().toLowerCase();
		if (!isStableLinkAction(normalized)) {
			throw new Error(`Expected "on", "off", or "rotate", got "${action}".`);
		}
		const result = await withMaestroClient((client) =>
			client.sendCommand<StableLinkResult>(
				{ type: 'live_stable_link_set', action: normalized },
				'live_stable_link_set_result',
				TUNNEL_TIMEOUT_MS
			)
		);
		if (!result.success) throw new Error(result.error || 'Failed to change the stable link');
		const headline =
			normalized === 'off'
				? 'Stable link is off; runmaestro.ai forgot it'
				: normalized === 'rotate'
					? 'New stable link made; the old one no longer works'
					: 'Stable link is on';
		printStableLink(result, options, headline);
	} catch (error) {
		failCommand(errorMessage(error), options.json);
	}
}
