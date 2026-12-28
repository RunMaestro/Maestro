/** The bridge from an agent this CLI runs to the plugin tools of the desktop app. */

import { pluginBridgeServerSpec, type McpServerSpec } from '../../shared/plugins/mcp-agent-config';

/** Its server, when the host admitted this run to its plugin tools. */
export function hostPluginBridge(run: {
	pluginRunProofFile?: string;
	mcpCliScriptPath?: string;
}): McpServerSpec | undefined {
	if (!run.pluginRunProofFile || !run.mcpCliScriptPath) return undefined;
	return pluginBridgeServerSpec({
		execPath: process.execPath,
		cliScriptPath: run.mcpCliScriptPath,
		runProofFile: run.pluginRunProofFile,
		hostEnv: process.env,
	});
}
