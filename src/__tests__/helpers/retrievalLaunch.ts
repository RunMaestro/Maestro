/**
 * What a launch of a compressing agent is given for retrieval, for the opt-in
 * end-to-end suites: a stand-in for the app's WebSocket, and the binding, proof
 * file and MCP bridge arguments `handle-spawn.ts` makes.
 *
 * NOT re-exported from `./index`: it opens a socket and writes files. A suite
 * that uses it mocks `plugin-manager-singleton`, so that the bridge offers the
 * core tool alone.
 */

import { randomBytes } from 'crypto';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { WebSocketServer } from 'ws';
import { registerTokenProxyRecoveryLaunch } from '../../main/local-models/proxy/service';
import {
	createPluginRunProofFile,
	pluginToolRunIdentity,
	removePluginRunProofFile,
} from '../../main/plugins/plugin-tool-run-identity';
import {
	handlePluginsCallTool,
	handlePluginsListTools,
} from '../../main/web-server/handlers/messageHandlers/plugins';
import type {
	MessageHandlerContext,
	WebClient,
	WebClientMessage,
} from '../../main/web-server/handlers/messageHandlers/types';
import { TOKEN_PROXY_RETRIEVE_TOOL_NAME } from '../../shared/local-models/token-proxy-retrieve-tool';
import { writeCliServerInfoTo } from '../../shared/maestro-lib/client/discovery';
import {
	buildMcpInjection,
	MCP_CONFIG_BY_AGENT,
	MCP_SERVER_NAME,
} from '../../shared/plugins/mcp-agent-config';

/** The retrieve tool as Claude Code names a tool of the bridge's server. */
export const RETRIEVE_TOOL = `mcp__${MCP_SERVER_NAME}__${TOKEN_PROXY_RETRIEVE_TOOL_NAME}`;

/**
 * A stand-in for the app's CLI WebSocket: the discovery file and the socket
 * `maestro-cli mcp serve` dials, answering its two messages with the app's own
 * handlers. Anything else the client sends is recorded and left unanswered.
 */
export async function startBridgeHost(dataDir: string): Promise<{
	seen: string[];
	close: () => Promise<void>;
}> {
	const token = randomBytes(16).toString('hex');
	const seen: string[] = [];
	const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: `/${token}/ws` });
	await new Promise<void>((resolve, reject) => {
		wss.once('listening', resolve);
		wss.once('error', reject);
	});
	wss.on('connection', (socket) => {
		const client = { socket } as unknown as WebClient;
		const ctx = {
			send: (_client: WebClient, data: Record<string, unknown>) =>
				socket.send(JSON.stringify(data)),
		} as unknown as MessageHandlerContext;
		socket.on('message', (raw) => {
			const message = JSON.parse(String(raw)) as WebClientMessage;
			seen.push(message.type);
			if (message.type === 'plugins_list_tools') void handlePluginsListTools(ctx, client, message);
			if (message.type === 'plugins_call_tool') void handlePluginsCallTool(ctx, client, message);
		});
	});
	const { port } = wss.address() as AddressInfo;
	writeCliServerInfoTo(dataDir, { port, token, pid: process.pid, startedAt: Date.now() });
	return {
		seen,
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of wss.clients) socket.terminate();
				wss.close(() => resolve());
			}),
	};
}

/** Bind one launch to the running proxy and give it the bridge, as a spawn does. */
export async function bindRetrievalLaunch(options: {
	agentId: string;
	/** The agent's own proxy URL (`tokenProxyLaunchGatewayUrl`). */
	launchUrl: string;
	/** The built `maestro-cli.js`. */
	cliPath: string;
	/** The data directory `startBridgeHost` was given. */
	bridgeDataDir: string;
}): Promise<{ baseUrl: string; mcpArgs: string[]; release: () => void }> {
	const { agentId, launchUrl, cliPath, bridgeDataDir } = options;
	const bound = await registerTokenProxyRecoveryLaunch(agentId, launchUrl, {
		kind: 'mcp-retrieve-tool',
	});
	if (!bound) throw new Error('The launch could not be bound to the proxy.');
	const runToken = pluginToolRunIdentity.issue(agentId);
	const proofFile = createPluginRunProofFile(runToken);
	return {
		baseUrl: bound.gatewayUrl,
		mcpArgs: buildMcpInjection(
			MCP_CONFIG_BY_AGENT['claude-code'],
			{
				command: process.execPath,
				args: [cliPath, 'mcp', 'serve', '--tab', agentId],
				env: { MAESTRO_PLUGIN_RUN_TOKEN_FILE: proofFile, MAESTRO_USER_DATA: bridgeDataDir },
			},
			{ tmpDir: os.tmpdir(), join: path.join }
		).globalArgs,
		release: () => {
			bound.release();
			pluginToolRunIdentity.revoke(runToken);
			removePluginRunProofFile(proofFile);
		},
	};
}
