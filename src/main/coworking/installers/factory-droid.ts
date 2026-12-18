/**
 * Factory Droid installer - writes a Maestro MCP server entry (default `maestro-coworking`) into
 * `~/.factory/mcp.json`. Droid's stdio MCP shape uses `type: "stdio"` plus
 * the standard `command / args / env` triple.
 */

import * as os from 'os';
import * as path from 'path';
import type { AgentMcpInstaller } from './types';
import { createCommentJsonMcpInstaller } from './commentJsonInstaller';

export const factoryDroidInstaller: AgentMcpInstaller = createCommentJsonMcpInstaller({
	agentId: 'factory-droid',
	configPath: () => path.join(os.homedir(), '.factory', 'mcp.json'),
	serversKey: 'mcpServers',
	buildEntry: (spec) => ({
		type: 'stdio',
		command: spec.command,
		args: spec.args,
		env: spec.env,
	}),
});
