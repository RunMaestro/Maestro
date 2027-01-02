/**
 * Coworking for ACP agents. The protocol carries the server when a session opens, so
 * nothing goes into any agent's own configuration. What is installed here is only the
 * user's choice, in a file of Maestro's own. The server itself is built fresh for each
 * session (`src/main/agents/acp-mcp-servers.ts`).
 */

import * as path from 'path';
import { getAppUserDataDir } from '../../utils/app-user-data';
import type { AgentMcpInstaller } from './types';
import { createCommentJsonMcpInstaller } from './commentJsonInstaller';

export const acpInstaller: AgentMcpInstaller = createCommentJsonMcpInstaller({
	agentId: 'acp',
	configPath: () => path.join(getAppUserDataDir(), 'acp-mcp-servers.json'),
	serversKey: 'mcpServers',
	buildEntry: () => ({ enabled: true }),
});
