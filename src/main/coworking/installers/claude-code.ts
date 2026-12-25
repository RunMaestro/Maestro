/**
 * Claude Code installer - writes a Maestro MCP server entry (default `maestro-coworking`) into the
 * user-level `~/.claude.json`. Uses `comment-json` so existing user comments
 * round-trip unchanged.
 */

import * as os from 'os';
import * as path from 'path';
import type { AgentMcpInstaller } from './types';
import { createCommentJsonMcpInstaller } from './commentJsonInstaller';

export const claudeCodeInstaller: AgentMcpInstaller = createCommentJsonMcpInstaller({
	agentId: 'claude-code',
	configPath: () => path.join(os.homedir(), '.claude.json'),
	serversKey: 'mcpServers',
	buildEntry: (spec) => ({
		command: spec.command,
		args: spec.args,
		env: spec.env,
	}),
});
