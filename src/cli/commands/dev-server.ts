// Dev server commands - automatically detect, start, expose, inspect, and
// stop project dev servers proxied through Maestro's web server and tunnel.

import { withMaestroClient } from '../services/maestro-client';
import { resolveAgentId } from '../services/storage';
import { sendSimpleCommand, failCommand } from '../services/session-command';
import { resolveCliPath } from '../utils/parse';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import type { DetectedDevCommand, DevServerEntry } from '../../shared/devServer';
import type { LiveModeState } from '../../shared/liveMode';

const SWAP_TIMEOUT_MS = 20_000;
const SWAP_POLL_MS = 250;
const SWAP_SETTLE_MS = 300;
const TUNNEL_TIMEOUT_MS = 45_000;
const DEV_SERVER_START_TIMEOUT_MS = 30_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface LiveStatusReply extends Partial<LiveModeState> {
	success: boolean;
	error?: string;
}

interface LiveToggleReply extends LiveStatusReply {
	restarting?: boolean;
}

async function ensureLiveAndTunnel(): Promise<{ ok: boolean; error?: string }> {
	const status = await sendSimpleCommand<LiveStatusReply>(
		{ type: 'live_status' },
		'live_status_result'
	);
	if (!status.success) {
		return { ok: false, error: status.error ?? 'Failed to read Live Mode status' };
	}

	if (!status.live) {
		const startRes = await sendSimpleCommand<LiveToggleReply>(
			{ type: 'live_start' },
			'live_start_result'
		);
		if (!startRes.success) {
			return { ok: false, error: startRes.error ?? 'Failed to start Live Mode' };
		}
		if (startRes.restarting) {
			const deadline = Date.now() + SWAP_TIMEOUT_MS;
			await sleep(SWAP_SETTLE_MS);
			let liveReady = false;
			while (Date.now() < deadline) {
				try {
					const next = await sendSimpleCommand<LiveStatusReply>(
						{ type: 'live_status' },
						'live_status_result'
					);
					if (next.success && next.live) {
						liveReady = true;
						break;
					}
				} catch {
					// Server is mid-swap; keep polling.
				}
				await sleep(SWAP_POLL_MS);
			}
			if (!liveReady) {
				return { ok: false, error: 'Timed out waiting for Live Mode web server to start' };
			}
		}
	}

	const refreshed = await sendSimpleCommand<LiveStatusReply>(
		{ type: 'live_status' },
		'live_status_result'
	);
	if (!refreshed.tunnel?.isRunning) {
		const tunnelRes = await withMaestroClient((client) =>
			client.sendCommand<{ type: string; success: boolean; url?: string; error?: string }>(
				{ type: 'live_tunnel_start' },
				'live_tunnel_start_result',
				TUNNEL_TIMEOUT_MS
			)
		);
		if (!tunnelRes.success) {
			return { ok: false, error: tunnelRes.error ?? 'Failed to start Cloudflare tunnel' };
		}
	}

	return { ok: true };
}

function resolveOptionalAgentId(agent?: string): string | undefined {
	if (!agent) return undefined;
	return resolveAgentId(agent);
}

function printServerEntry(server: DevServerEntry): void {
	const portText = server.port ? `:${server.port}` : '(port pending)';
	console.log(`${server.id}  [${server.status}]  ${server.label}  ${portText} (${server.kind})`);
	if (server.localUrl) console.log(`  Local:   ${server.localUrl}`);
	if (server.lanUrl) console.log(`  LAN:     ${server.lanUrl}`);
	if (server.tunnelUrl) console.log(`  Tunnel:  ${server.tunnelUrl}`);
	if (!server.tunnelUrl && server.proxyPath) {
		console.log(
			`  Proxy:   ${server.proxyPath} (turn on \`maestro-cli live on --tunnel\` for public HTTPS)`
		);
	}
	if (server.error) console.log(`  Error:   ${server.error}`);
}

export async function devServerList(options: { agent?: string; json?: boolean }): Promise<void> {
	try {
		const sessionId = resolveOptionalAgentId(options.agent);
		const result = await sendSimpleCommand<{
			type: string;
			success: boolean;
			servers?: DevServerEntry[];
			error?: string;
		}>({ type: 'dev_server_list', sessionId }, 'dev_server_list_result');

		if (!result.success) {
			failCommand(result.error ?? 'Failed to list dev servers', options.json);
		}

		const servers = result.servers ?? [];
		if (options.json) {
			console.log(JSON.stringify({ success: true, servers }, null, 2));
			return;
		}
		if (servers.length === 0) {
			console.log('No active dev servers. Run `maestro-cli dev-server start` or `expose <port>`.');
			return;
		}
		for (const srv of servers) {
			printServerEntry(srv);
		}
	} catch (error) {
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
}

export async function devServerDetect(options: {
	agent?: string;
	cwd?: string;
	json?: boolean;
}): Promise<void> {
	try {
		const sessionId = resolveOptionalAgentId(options.agent);
		const cwd = options.cwd ? resolveCliPath(options.cwd) : !sessionId ? process.cwd() : undefined;

		const result = await sendSimpleCommand<{
			type: string;
			success: boolean;
			cwd?: string;
			detected?: DetectedDevCommand | null;
			error?: string;
		}>({ type: 'dev_server_detect', sessionId, cwd }, 'dev_server_detect_result');

		if (!result.success) {
			failCommand(result.error ?? 'Detection failed', options.json);
		}

		if (options.json) {
			console.log(
				JSON.stringify(
					{ success: true, cwd: result.cwd, detected: result.detected ?? null },
					null,
					2
				)
			);
			return;
		}

		if (!result.detected) {
			console.log(`No dev server auto-detected in ${result.cwd}`);
			return;
		}
		console.log(`Detected: ${result.detected.label}`);
		console.log(`  Framework: ${result.detected.framework}`);
		console.log(`  Command:   ${result.detected.command ?? '(built-in static HTTP server)'}`);
		console.log(`  Source:    ${result.detected.source}`);
		if (result.detected.defaultPort) {
			console.log(`  Port:      ${result.detected.defaultPort}`);
		}
	} catch (error) {
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
}

export async function devServerStart(options: {
	agent?: string;
	cwd?: string;
	command?: string;
	port?: string;
	label?: string;
	restart?: boolean;
	tunnel?: boolean;
	open?: boolean;
	background?: boolean;
	focus?: boolean;
	json?: boolean;
}): Promise<void> {
	try {
		const sessionId = resolveOptionalAgentId(options.agent);
		const cwd = options.cwd ? resolveCliPath(options.cwd) : !sessionId ? process.cwd() : undefined;
		const port = options.port !== undefined ? Number(options.port) : undefined;
		if (
			options.port !== undefined &&
			(!Number.isInteger(port) || (port ?? 0) < 1 || (port ?? 0) > 65535)
		) {
			failCommand(`Invalid port: ${options.port}`, options.json);
		}

		if (options.tunnel) {
			const tunnelReady = await ensureLiveAndTunnel();
			if (!tunnelReady.ok) {
				failCommand(tunnelReady.error ?? 'Failed to start tunnel', options.json);
			}
		}

		const result = await withMaestroClient((client) =>
			client.sendCommand<{
				type: string;
				success: boolean;
				server?: DevServerEntry;
				detected?: DetectedDevCommand | null;
				error?: string;
			}>(
				{
					type: 'dev_server_start',
					sessionId,
					cwd,
					command: options.command,
					port,
					label: options.label,
					restart: options.restart === true,
				},
				'dev_server_start_result',
				DEV_SERVER_START_TIMEOUT_MS
			)
		);

		if (!result.success || !result.server) {
			failCommand(result.error ?? 'Failed to start dev server', options.json);
		}

		const server = result.server!;

		// Optionally open the running server in a Maestro Browser Tab.
		if (options.open && server.localUrl && sessionId) {
			const background = resolveBackgroundFlag(options, 'open-browser');
			await withMaestroClient((client) =>
				client.sendCommand(
					{
						type: 'open_browser_tab',
						sessionId,
						url: server.localUrl,
						background,
					},
					'open_browser_tab_result'
				)
			);
		}

		if (options.json) {
			console.log(
				JSON.stringify({ success: true, server, detected: result.detected ?? null }, null, 2)
			);
			return;
		}

		printServerEntry(server);
	} catch (error) {
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
}

export async function devServerExpose(
	portArg: string,
	options: {
		agent?: string;
		label?: string;
		tunnel?: boolean;
		json?: boolean;
	}
): Promise<void> {
	try {
		const port = Number(portArg);
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			failCommand(`Invalid port: ${portArg}`, options.json);
		}

		const sessionId = resolveOptionalAgentId(options.agent);

		if (options.tunnel) {
			const tunnelReady = await ensureLiveAndTunnel();
			if (!tunnelReady.ok) {
				failCommand(tunnelReady.error ?? 'Failed to start tunnel', options.json);
			}
		}

		const result = await sendSimpleCommand<{
			type: string;
			success: boolean;
			server?: DevServerEntry;
			error?: string;
		}>(
			{
				type: 'dev_server_expose',
				port,
				sessionId,
				label: options.label,
			},
			'dev_server_expose_result'
		);

		if (!result.success || !result.server) {
			failCommand(result.error ?? 'Failed to expose port', options.json);
		}

		if (options.json) {
			console.log(JSON.stringify({ success: true, server: result.server }, null, 2));
			return;
		}
		printServerEntry(result.server!);
	} catch (error) {
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
}

export async function devServerStop(
	idOrPort: string | undefined,
	options: { all?: boolean; json?: boolean }
): Promise<void> {
	try {
		if (!options.all && !idOrPort) {
			failCommand('Specify a server id or port, or pass --all', options.json);
		}

		const result = await sendSimpleCommand<{
			type: string;
			success: boolean;
			error?: string;
		}>(
			{
				type: 'dev_server_stop',
				id: idOrPort,
				all: options.all === true,
			},
			'dev_server_stop_result'
		);

		if (!result.success) {
			failCommand(result.error ?? 'Failed to stop dev server', options.json);
		}

		if (options.json) {
			console.log(
				JSON.stringify({ success: true, id: idOrPort ?? null, all: options.all === true })
			);
			return;
		}
		console.log(options.all ? 'Stopped all dev servers.' : `Stopped dev server ${idOrPort}.`);
	} catch (error) {
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
}

export async function devServerLogs(
	idOrPort: string,
	options: { tail?: string; json?: boolean }
): Promise<void> {
	try {
		const tail = options.tail ? Number(options.tail) : 50;
		const result = await sendSimpleCommand<{
			type: string;
			success: boolean;
			logs?: string[];
			error?: string;
		}>({ type: 'dev_server_logs', id: idOrPort, tail }, 'dev_server_logs_result');

		if (!result.success) {
			failCommand(result.error ?? 'Failed to read dev server logs', options.json);
		}

		const logs = result.logs ?? [];
		if (options.json) {
			console.log(JSON.stringify({ success: true, id: idOrPort, logs }, null, 2));
			return;
		}
		if (logs.length === 0) {
			console.log('(no logs captured)');
			return;
		}
		for (const line of logs) {
			console.log(line);
		}
	} catch (error) {
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
}
