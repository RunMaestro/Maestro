/**
 * The MCP servers Maestro gives an `acp` session: the bridge to the tools of the user's
 * plugins, and Coworking when the user installed it for ACP agents. Both are the same
 * servers other providers find in a configuration file or a flag. An `acp` agent gets them
 * in the request that opens its session.
 *
 * Both reach the app over a local socket, so an agent on an SSH remote gets their names only.
 */

import type { CallerRunIdentity } from '../../shared/agentDelegation';
import {
	acpStdioMcpServer,
	type AcpMcpGrant,
} from '../../shared/maestro-lib/harness/acp/workspace';
import { MCP_SERVER_NAME, pluginBridgeServerSpec } from '../../shared/plugins/mcp-agent-config';
import { redactedErrorFields } from '../../shared/processErrors';
import { installedServerSpec } from '../coworking/coworking-installer';
import {
	COWORKING_MCP_SERVER_NAME,
	COWORKING_SESSION_ID_ENV_VAR,
} from '../coworking/coworking-types';
import { resolveMaestroCliScriptPath } from '../cue/cue-cli-executor';
import {
	getActivePluginManager,
	isPluginsFeatureEnabled,
} from '../plugins/plugin-manager-singleton';
import {
	createPluginRunProofFile,
	PLUGIN_TOOL_RUN_LIMITS,
	pluginToolRunIdentity,
	removePluginRunProofFile,
} from '../plugins/plugin-tool-run-identity';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';

const LOG_CONTEXT = 'AcpMcpServers';

export interface AcpMcpRun {
	agentId: string;
	/** The agent runs on an SSH remote, where a command of this computer means nothing. */
	onRemote?: boolean;
	/** False for an agent that is not saved yet. The plugin host knows no such caller. */
	agentExists: boolean;
	coworkingEnabled: boolean;
	unattended: boolean;
	/**
	 * Set for a process that stays open between turns. Its plugin proof has no time limit
	 * and ends with {@link AcpMcpGrant.dispose}.
	 */
	processBinding?: CallerRunIdentity;
}

export async function openAcpMcpServers(run: AcpMcpRun): Promise<AcpMcpGrant> {
	if (run.onRemote) {
		const unreachable = [
			run.agentExists && hasPluginTools() && MCP_SERVER_NAME,
			run.coworkingEnabled && (await coworkingServer(run.agentId)) && COWORKING_MCP_SERVER_NAME,
		].filter((name) => typeof name === 'string');
		return { servers: [], unreachable, dispose: () => {} };
	}
	const coworking = run.coworkingEnabled ? await coworkingServer(run.agentId) : undefined;
	const plugins = run.agentExists ? openPluginBridge(run) : undefined;
	return {
		servers: [plugins?.server, coworking].filter((server) => server !== undefined),
		dispose: () => plugins?.dispose(),
	};
}

async function coworkingServer(agentId: string) {
	try {
		const spec = await installedServerSpec('acp');
		if (!spec) return undefined;
		return acpStdioMcpServer(COWORKING_MCP_SERVER_NAME, {
			...spec,
			// The agent may not pass its own environment on to the servers it starts.
			env: { ...spec.env, [COWORKING_SESSION_ID_ENV_VAR]: agentId },
		});
	} catch (error) {
		// Coworking is an extra: an unreadable setting must not stop every turn.
		logger.warn('Could not prepare the Coworking server', LOG_CONTEXT, redactedErrorFields(error));
		void captureException(error instanceof Error ? error : new Error(String(error)), {
			operation: 'acp:coworkingServer',
		});
		return undefined;
	}
}

function hasPluginTools(): boolean {
	return (
		isPluginsFeatureEnabled() &&
		(getActivePluginManager()?.getContributions().tools.length ?? 0) > 0
	);
}

function openPluginBridge(run: AcpMcpRun) {
	if (!hasPluginTools()) return undefined;

	const { agentId, unattended, processBinding } = run;
	const token = processBinding
		? pluginToolRunIdentity.issueBoundRun(processBinding, {
				signal: new AbortController().signal,
				unattended,
				assertActive: () => {},
			})
		: pluginToolRunIdentity.issue(agentId, undefined, undefined, unattended);
	let proofFile: string;
	try {
		proofFile = createPluginRunProofFile(
			token,
			processBinding ? PLUGIN_TOOL_RUN_LIMITS.maxTtlMs : undefined
		);
	} catch (error) {
		pluginToolRunIdentity.revoke(token);
		throw error;
	}
	return {
		server: acpStdioMcpServer(
			MCP_SERVER_NAME,
			pluginBridgeServerSpec({
				execPath: process.execPath,
				cliScriptPath: resolveMaestroCliScriptPath(),
				runProofFile: proofFile,
				hostEnv: process.env,
				tabId: agentId,
			})
		),
		dispose: () => {
			pluginToolRunIdentity.revoke(token);
			try {
				removePluginRunProofFile(proofFile);
			} catch (error) {
				// The proof in it is worth nothing any more.
				logger.warn('Could not remove a proof file', LOG_CONTEXT, redactedErrorFields(error));
			}
		},
	};
}
