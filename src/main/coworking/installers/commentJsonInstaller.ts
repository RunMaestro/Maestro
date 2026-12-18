/**
 * Shared comment-json MCP installer factory for coworking agents that store
 * their MCP server registry in a JSON/JSONC file.
 *
 * Uses `comment-json` so existing user comments round-trip unchanged and writes
 * atomically via `atomicWriteFile` so a crash mid-write cannot truncate user config.
 */

import * as fs from 'fs';
import * as path from 'path';
const commentJson = require('comment-json');
import { atomicWriteFile } from '../../utils/atomic-json-store';
import { COWORKING_MCP_SERVER_NAME } from '../coworking-types';
import type { CoworkingMcpServerSpec } from '../coworking-types';
import type { AgentMcpInstaller } from './types';

export interface CommentJsonMcpInstallerConfig {
	agentId: string;
	configPath: () => string;
	/** Top-level property holding the map of MCP servers (e.g. 'mcpServers' or 'mcp'). */
	serversKey: string;
	/** Build the server entry stored under `[serversKey][serverName]`. */
	buildEntry: (spec: CoworkingMcpServerSpec) => Record<string, unknown>;
}

export function createCommentJsonMcpInstaller(
	config: CommentJsonMcpInstallerConfig
): AgentMcpInstaller {
	const { agentId, configPath, serversKey, buildEntry } = config;

	async function readConfig(): Promise<Record<string, unknown>> {
		try {
			const raw = await fs.promises.readFile(configPath(), 'utf8');
			return commentJson.parse(raw) as Record<string, unknown>;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
				return commentJson.parse('{}') as Record<string, unknown>;
			}
			throw err;
		}
	}

	async function writeConfig(data: unknown): Promise<void> {
		const targetPath = configPath();
		await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
		const out = commentJson.stringify(data, null, 2) + '\n';
		await atomicWriteFile(targetPath, out);
	}

	return {
		agentId,
		configPath,

		async isInstalled(serverName = COWORKING_MCP_SERVER_NAME) {
			const cfg = await readConfig();
			const servers = cfg?.[serversKey] as Record<string, unknown> | undefined;
			return !!servers && Object.prototype.hasOwnProperty.call(servers, serverName);
		},

		async install(spec: CoworkingMcpServerSpec, serverName = COWORKING_MCP_SERVER_NAME) {
			const cfg = await readConfig();
			if (!cfg[serversKey] || typeof cfg[serversKey] !== 'object') {
				cfg[serversKey] = commentJson.parse('{}');
			}
			const servers = cfg[serversKey] as Record<string, unknown>;
			servers[serverName] = buildEntry(spec);
			await writeConfig(cfg);
		},

		async uninstall(serverName = COWORKING_MCP_SERVER_NAME) {
			const cfg = await readConfig();
			const servers = cfg?.[serversKey] as Record<string, unknown> | undefined;
			if (!servers) return;
			if (!Object.prototype.hasOwnProperty.call(servers, serverName)) return;
			delete servers[serverName];
			if (Object.keys(servers).length === 0) {
				delete cfg[serversKey];
			}
			await writeConfig(cfg);
		},
	};
}
