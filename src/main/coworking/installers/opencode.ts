/**
 * OpenCode installer - writes a Maestro MCP server entry (default `maestro-coworking`) into
 * `~/.config/opencode/opencode.json` (XDG-style location). OpenCode's stdio
 * MCP shape uses `type: "local"` and a single combined `command` array.
 */

import * as os from 'os';
import * as path from 'path';
import type { AgentMcpInstaller } from './types';
import { createCommentJsonMcpInstaller } from './commentJsonInstaller';

function configPath(): string {
	const xdg = process.env.XDG_CONFIG_HOME;
	const dir =
		xdg && xdg.trim().length > 0
			? path.join(xdg, 'opencode')
			: path.join(os.homedir(), '.config', 'opencode');
	return path.join(dir, 'opencode.json');
}

export const opencodeInstaller: AgentMcpInstaller = createCommentJsonMcpInstaller({
	agentId: 'opencode',
	configPath,
	serversKey: 'mcp',
	buildEntry: (spec) => ({
		type: 'local',
		command: [spec.command, ...spec.args],
		environment: spec.env,
		enabled: true,
	}),
});
