// Live mode commands - the CLI half of the Left Bar LIVE pill (the web
// interface switch) and its Remote Control row (the Cloudflare tunnel).
// `live on|off` and `live tunnel on|off` reach the same main-process switch the
// pill does, over the CLI-only `live_command` message; `live status` reads it
// back.
//
// A switch replaces the server this CLI is connected to, so the app answers
// first and switches after. The CLI then reconnects (the discovery file names
// the new server) and polls `status` until the switch has finished. Any other
// maestro-cli call in flight at that moment drops, as it does for the pill.
//
// `live disconnect-all` cuts off everyone who has the web link, the Remote Control modal's
// "Disconnect Everyone". It replaces the server too, so it works the same way.
//
// `live tunnel-config` reads, saves, or clears the user's own Cloudflare
// tunnel (a fixed Remote Control address), the Remote Control modal's "Your Domain" form.
//
// `live stable-link` reads or changes the one fixed Remote Control address
// through runmaestro.ai, the Remote Control modal's "Stable Link" row.
//
// `live https` reads or changes HTTPS on the network address, the Remote Control modal's
// "HTTPS" row.

import { readFileSync } from 'fs';
import { withMaestroClient } from '../services/maestro-client';
import { failCommand, failFromError } from '../services/session-command';
import { formatSuccess } from '../output/formatter';
import { resolveCliPath } from '../utils/parse';
import {
	LIVE_COMMAND,
	LIVE_COMMAND_RESULT,
	TUNNEL_HEALTH_GRACE_MS,
	type LiveCommandAction,
	type LiveCommandResult,
	type LiveModeStatus,
	type NamedTunnelSummary,
	type TunnelHealth,
} from '../../shared/liveMode';
import { formatDurationCompact } from '../../shared/formatters';
import {
	httpsCertificateUrl,
	isBindablePort,
	type WebHttpsChange,
	type WebHttpsStatus,
} from '../../shared/webHttps';
import {
	describeStableLinkBlocker,
	isStableLinkAction,
	STABLE_LINK_ADDRESS_PENDING_TEXT,
} from '../../shared/stableLink';

export interface LiveOptions {
	json?: boolean;
	/**
	 * Accepted and intentionally ignored on `on` / `off`: a Live switch moves no
	 * view, so there is nothing for the flag to suppress. See
	 * `ALREADY_QUIET_VERBS` in `shared/focusPlacement.ts`.
	 */
	background?: boolean;
}

export interface LiveOnOptions extends LiveOptions {
	/** Also start Remote Control once Live is on. */
	tunnel?: boolean;
}

/** How long a switch may take: a Windows tunnel kill plus a failed start's retries. */
export const LIVE_SWITCH_TIMEOUT_MS = 20_000;
/** Pause between status reads while a switch finishes. */
export const LIVE_POLL_INTERVAL_MS = 250;
/** cloudflared takes up to 30s to report a URL (tunnel-manager's own cap). */
export const REMOTE_CONTROL_TIMEOUT_MS = 45_000;

async function sendLiveCommand(
	action: LiveCommandAction,
	timeoutMs?: number,
	extra: Record<string, unknown> = {}
): Promise<LiveCommandResult> {
	return withMaestroClient((client) =>
		client.sendCommand<LiveCommandResult & { type: string }>(
			{ type: LIVE_COMMAND, action, ...extra },
			LIVE_COMMAND_RESULT,
			timeoutMs
		)
	);
}

/** Add the next step to the Remote Control failures an agent can act on. */
function remoteControlErrorWithHint(error: string): string {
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read status until the switch the app promised has finished. While it runs
 * the old server goes away and the discovery file is briefly missing, so a
 * failed connect means "not yet", not "the app quit".
 */
async function awaitSwitch(
	revision: number,
	timeoutMs = LIVE_SWITCH_TIMEOUT_MS
): Promise<LiveModeStatus> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	while (Date.now() < deadline) {
		await sleep(LIVE_POLL_INTERVAL_MS);
		try {
			const reply = await sendLiveCommand('status');
			if (reply.success && reply.status && reply.status.revision >= revision) return reply.status;
		} catch (error) {
			lastError = error;
		}
	}
	const detail = lastError instanceof Error ? ` (last error: ${lastError.message})` : '';
	throw new Error(
		`Live mode did not finish switching within ${timeoutMs / 1000}s${detail}. Check it with \`maestro-cli live status\`.`
	);
}

function printStatus(status: LiveModeStatus): void {
	console.log(`Live: ${status.live ? 'on' : 'off'}`);
	if (status.url) console.log(`  URL: ${status.url}`);
	if (status.https?.enabled) {
		console.log(`  HTTPS: ${status.https.url ?? status.https.error ?? 'starts with Live mode'}`);
	}
	if (status.remoteControl && status.remoteControlUrl) {
		console.log(`  Remote Control: ${status.remoteControlUrl}`);
		if (status.remoteControlHealth) {
			console.log(`  Tunnel health: ${describeTunnelHealth(status.remoteControlHealth)}`);
		}
	} else {
		console.log(
			`  Remote Control: ${status.remoteControlError ? `error - ${status.remoteControlError}` : 'off'}`
		);
	}
	if (status.namedTunnel) {
		console.log(`  Named tunnel: ${describeNamedTunnel(status.namedTunnel)}`);
	}
	if (status.stableLink) {
		console.log(
			`  Stable link: ${status.stableLink.url ?? 'on (turn the web interface on to see it)'}`
		);
	}
	if (status.lastError) console.log(`  Last error: ${status.lastError}`);
}

function describeNamedTunnel(summary: NamedTunnelSummary): string {
	const auth = summary.kind === 'token' ? 'dashboard token' : `tunnel "${summary.name}"`;
	return `https://${summary.hostname} (${auth})`;
}

function statusJson(status: LiveModeStatus, extra: Record<string, unknown> = {}) {
	return JSON.stringify({ success: true, ...extra, ...status });
}

export async function liveStatus(options: LiveOptions): Promise<void> {
	let reply: LiveCommandResult;
	try {
		reply = await sendLiveCommand('status');
	} catch (error) {
		failFromError(error, options.json);
	}
	if (!reply.success || !reply.status) {
		failCommand(reply.error || 'Could not read Live mode', options.json);
	}
	if (options.json) {
		console.log(statusJson(reply.status));
		return;
	}
	printStatus(reply.status);
}

async function liveSet(live: boolean, options: LiveOnOptions): Promise<void> {
	const json = options.json;
	const word = live ? 'on' : 'off';

	// Only the bridge calls sit inside the try blocks, so a failCommand exit
	// below is never caught and reported a second time.
	let reply: LiveCommandResult;
	try {
		reply = await sendLiveCommand(word);
	} catch (error) {
		failFromError(error, json);
	}
	if (!reply.success || !reply.status) {
		failCommand(reply.error || `Could not turn Live mode ${word}`, json);
	}

	let status = reply.status;
	const changed = reply.changed === true;
	if (changed) {
		try {
			status = await awaitSwitch(reply.awaitRevision ?? status.revision + 1);
		} catch (error) {
			failFromError(error, json);
		}
		if (status.live !== live) {
			failCommand(status.lastError || `Live mode did not turn ${word}`, json);
		}
	}

	if (live && options.tunnel) {
		status = await startRemoteControlOrFail(json);
	}

	if (json) {
		console.log(statusJson(status, { changed }));
		return;
	}
	console.log(formatSuccess(changed ? `Live mode is ${word}` : `Live mode was already ${word}`));
	printStatus(status);
}

/** Start Remote Control against a Live server that is already up. */
async function startRemoteControlOrFail(json: boolean | undefined): Promise<LiveModeStatus> {
	let reply: LiveCommandResult;
	try {
		reply = await sendLiveCommand('remote-on', REMOTE_CONTROL_TIMEOUT_MS);
	} catch (error) {
		failFromError(error, json);
	}
	if (!reply.success || !reply.status) {
		failCommand(remoteControlErrorWithHint(reply.error || 'Remote Control failed to start'), json);
	}
	return reply.status;
}

export async function liveOn(options: LiveOnOptions): Promise<void> {
	await liveSet(true, options);
}

export async function liveOff(options: LiveOptions): Promise<void> {
	await liveSet(false, options);
}

/**
 * `maestro-cli live disconnect-all` - cut off everyone who has the web link and
 * replace the link. Mirrors the Remote Control modal's "Disconnect Everyone".
 */
export async function liveDisconnectAll(options: LiveOptions): Promise<void> {
	const json = options.json;
	let status: LiveModeStatus;
	try {
		const reply = await sendLiveCommand('disconnect-all');
		if (!reply.success || !reply.status) {
			throw new Error(reply.error || 'Could not disconnect everyone');
		}
		// The switch also starts Remote Control again when it was on.
		status = await awaitSwitch(
			reply.awaitRevision ?? reply.status.revision + 1,
			LIVE_SWITCH_TIMEOUT_MS + REMOTE_CONTROL_TIMEOUT_MS
		);
	} catch (error) {
		failFromError(error, json);
	}
	if (status.lastError) failCommand(status.lastError, json);

	if (json) {
		console.log(statusJson(status));
		return;
	}
	console.log(formatSuccess('Everyone is disconnected, and the old web link no longer works'));
	printStatus(status);
}

/** `maestro-cli live tunnel on|off` - Remote Control, the Cloudflare tunnel. */
export async function liveTunnel(state: string, options: LiveOptions): Promise<void> {
	const json = options.json;
	const word = state.trim().toLowerCase();
	if (word !== 'on' && word !== 'off') {
		failCommand(`Expected "on" or "off", got "${state}".`, json);
	}

	let status: LiveModeStatus;
	if (word === 'on') {
		status = await startRemoteControlOrFail(json);
	} else {
		let reply: LiveCommandResult;
		try {
			reply = await sendLiveCommand('remote-off');
		} catch (error) {
			failFromError(error, json);
		}
		if (!reply.success || !reply.status) {
			failCommand(reply.error || 'Remote Control failed to stop', json);
		}
		status = reply.status;
	}

	if (json) {
		console.log(statusJson(status));
		return;
	}
	console.log(formatSuccess(`Remote Control is ${word}`));
	printStatus(status);
}

export interface LiveTunnelConfigOptions extends LiveOptions {
	hostname?: string;
	token?: string;
	tokenFile?: string;
	name?: string;
	clear?: boolean;
}

function printNamedTunnel(reply: LiveCommandResult, json: boolean | undefined, headline?: string) {
	const summary = reply.namedTunnel ?? null;
	if (json) {
		console.log(
			JSON.stringify({
				success: true,
				namedTunnel: summary,
				...(reply.tunnel ? { tunnel: reply.tunnel } : {}),
			})
		);
		return;
	}
	if (headline) console.log(formatSuccess(headline));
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
	if (reply.tunnel && !reply.tunnel.success) {
		console.log(`  Tunnel restart failed: ${reply.tunnel.error ?? 'unknown error'}`);
	} else if (reply.tunnel?.url) {
		console.log(`  Tunnel: ${reply.tunnel.url}`);
	}
}

/**
 * `maestro-cli live tunnel-config` - show, set, or clear the user's own
 * Cloudflare tunnel (a fixed Remote Control address). Mirrors the Remote Control modal's
 * "Your Domain" form; both reach the Live mode controller.
 */
export async function liveTunnelConfig(options: LiveTunnelConfigOptions): Promise<void> {
	const json = options.json;
	const sources = [options.token, options.tokenFile, options.name].filter(
		(value) => value !== undefined
	);
	const writing = options.clear || options.hostname !== undefined || sources.length > 0;

	if (!writing) {
		let reply: LiveCommandResult;
		try {
			reply = await sendLiveCommand('tunnel-config-get');
		} catch (error) {
			failFromError(error, json);
		}
		if (!reply.success) failCommand(reply.error || 'Failed to read the named tunnel', json);
		printNamedTunnel(reply, json);
		return;
	}

	let config: { hostname: string; tunnel: string } | null = null;
	if (options.clear) {
		if (options.hostname !== undefined || sources.length > 0) {
			failCommand('--clear takes no other options.', json);
		}
	} else {
		if (!options.hostname) failCommand("Pass --hostname with the tunnel's public hostname.", json);
		if (sources.length !== 1) {
			failCommand('Pass exactly one of --token, --token-file, or --name.', json);
		}
		let tunnel: string;
		try {
			tunnel = options.tokenFile
				? readFileSync(resolveCliPath(options.tokenFile), 'utf8').trim()
				: (options.token ?? options.name ?? '').trim();
		} catch (error) {
			failFromError(error, json);
		}
		config = { hostname: options.hostname, tunnel };
	}

	// A save restarts a running tunnel, which waits for cloudflared to connect.
	let reply: LiveCommandResult;
	try {
		reply = await sendLiveCommand('tunnel-config-set', REMOTE_CONTROL_TIMEOUT_MS, {
			namedTunnelConfig: config,
		});
	} catch (error) {
		failFromError(error, json);
	}
	if (!reply.success) failCommand(reply.error || 'Failed to save the named tunnel', json);
	printNamedTunnel(
		reply,
		json,
		config ? 'Named tunnel saved' : 'Named tunnel removed; Remote Control uses a quick tunnel'
	);
}

function printStableLink(reply: LiveCommandResult, json: boolean | undefined, headline?: string) {
	const summary = reply.stableLink ?? null;
	if (json) {
		console.log(JSON.stringify({ success: true, stableLink: summary }));
		return;
	}
	if (headline) console.log(formatSuccess(headline));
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
		console.log(
			last.ok
				? `  runmaestro.ai forwards to: ${last.origin ?? 'offline'}`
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
 * Remote Control modal's "Stable Link" toggle and its "New link" button.
 */
export async function liveStableLink(
	action: string | undefined,
	options: LiveOptions
): Promise<void> {
	const json = options.json;
	let reply: LiveCommandResult;

	if (action === undefined) {
		try {
			reply = await sendLiveCommand('stable-link-get');
		} catch (error) {
			failFromError(error, json);
		}
		if (!reply.success) failCommand(reply.error || 'Failed to read the stable link', json);
		printStableLink(reply, json);
		return;
	}

	const word = action.trim().toLowerCase();
	if (!isStableLinkAction(word)) {
		failCommand(`Expected "on", "off", or "rotate", got "${action}".`, json);
	}
	// Off and rotate wait for runmaestro.ai to forget the old link.
	try {
		reply = await sendLiveCommand('stable-link-set', REMOTE_CONTROL_TIMEOUT_MS, {
			stableLinkAction: word,
		});
	} catch (error) {
		failFromError(error, json);
	}
	if (!reply.success) failCommand(reply.error || 'Failed to change the stable link', json);
	printStableLink(
		reply,
		json,
		word === 'off'
			? 'Stable link is off; runmaestro.ai forgot it'
			: word === 'rotate'
				? 'New stable link made; the old one no longer works'
				: 'Stable link is on'
	);
}

function printHttps(https: WebHttpsStatus, json: boolean | undefined, headline?: string) {
	if (json) {
		console.log(JSON.stringify({ success: true, https }));
		return;
	}
	if (headline) console.log(formatSuccess(headline));
	if (!https.enabled) {
		console.log('HTTPS: off. Run `maestro-cli live https on` to turn it on.');
		return;
	}
	if (!https.url) {
		console.log(
			`HTTPS: on, port ${https.port}. ${https.error ?? 'It starts when Live mode is on (`maestro-cli live on`).'}`
		);
		return;
	}
	console.log(`HTTPS: ${https.url}`);
	console.log(`  Certificate (self-signed): ${https.certificatePath}`);
	console.log(`  Download it on another device: ${httpsCertificateUrl(https.url)}`);
	console.log(`  SHA-256: ${https.fingerprint}`);
}

export interface LiveHttpsOptions extends LiveOptions {
	port?: string;
}

/**
 * `maestro-cli live https [on|off] [--port <n>]` - HTTPS on the network address,
 * with a certificate this machine signs itself. No argument reads the current
 * state; `--port` alone moves it. Mirrors the Remote Control modal's "HTTPS" row.
 */
export async function liveHttps(
	state: string | undefined,
	options: LiveHttpsOptions
): Promise<void> {
	const json = options.json;
	const word = state?.trim().toLowerCase();
	if (word !== undefined && word !== 'on' && word !== 'off') {
		failCommand(`Expected "on" or "off", got "${state}".`, json);
	}
	const port = options.port === undefined ? undefined : Number(options.port);
	if (port !== undefined && !isBindablePort(port)) {
		failCommand('--port must be a whole number from 1 to 65535.', json);
	}

	const change: WebHttpsChange = {
		...(word ? { enabled: word === 'on' } : {}),
		...(port !== undefined ? { port } : {}),
	};
	const changing = Object.keys(change).length > 0;
	let reply: LiveCommandResult;
	try {
		reply = changing
			? await sendLiveCommand('https-set', LIVE_SWITCH_TIMEOUT_MS, { https: change })
			: await sendLiveCommand('https-get');
	} catch (error) {
		failFromError(error, json);
	}
	if (!reply.success || !reply.https) {
		failCommand(reply.error || 'Failed to change HTTPS', json);
	}
	printHttps(
		reply.https,
		json,
		changing ? (word ? `HTTPS is ${word}` : `HTTPS port is ${reply.https.port}`) : undefined
	);
}
