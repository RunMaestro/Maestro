/**
 * What an `acp` session may use beside its working directory: the directories the user
 * granted, and the MCP servers Maestro supplies. Both go in the request that opens the
 * session, so nothing is written into the agent's own configuration.
 */

import type { McpServer } from '@agentclientprotocol/sdk';
import { getAcpPreset } from '../../../acp/presets';
import { dirsWithAnyAccess } from '../../../additionalDirectories';
import type { McpServerSpec } from '../../../plugins/mcp-agent-config';
import type { AdditionalDirectory } from '../../../types';
import { AcpSetupError, type AcpAgentSupport } from './client';

/** The directories the user granted, as ACP names them: a plain list of paths. */
export function acpDirectoryRoots(grants: AdditionalDirectory[] | undefined): string[] {
	return dirsWithAnyAccess(grants).map((grant) => grant.path.trim());
}

/**
 * The same list for a turn that is about to run, or a refusal when the agent cannot keep to
 * the grants. ACP opens a directory whole, so "read only" would be a promise nobody keeps.
 */
export function assertAcpDirectoryRoots(
	grants: AdditionalDirectory[] | undefined,
	supported: boolean
): string[] {
	const active = dirsWithAnyAccess(grants);
	if (active.length === 0) return [];
	if (!supported) {
		throw new AcpSetupError('directories-unsupported', 'no support for additional directories');
	}
	const readOnly = active.filter((grant) => !grant.write);
	if (readOnly.length > 0) {
		const names = readOnly.map((grant) => `"${grant.path.trim()}"`).join(', ');
		throw new AcpSetupError('directory-read-only', names);
	}
	return acpDirectoryRoots(active);
}

/** True when two lists open the same directories. Their order means nothing. */
export function sameAcpDirectoryRoots(a: readonly string[], b: readonly string[]): boolean {
	const [left, right] = [new Set(a), new Set(b)];
	return left.size === right.size && [...left].every((path) => right.has(path));
}

/** The MCP servers the host gives one session, and how to end the access they were given. */
export interface AcpMcpGrant {
	servers: McpServer[];
	/** Names of servers the agent would get on this computer, and cannot reach where it runs. */
	unreachable?: readonly string[];
	/** Safe to call more than once. */
	dispose(): void;
}

export function acpStdioMcpServer(name: string, spec: McpServerSpec): McpServer {
	const env = Object.entries(spec.env ?? {}).map(([key, value]) => ({ name: key, value }));
	return { name, command: spec.command, args: [...spec.args], env };
}

/** The servers this agent can connect to. Every ACP agent must support stdio. */
export function reachableAcpMcpServers(
	servers: readonly McpServer[],
	support: Pick<AcpAgentSupport, 'mcpHttp' | 'mcpSse'>
): McpServer[] {
	return servers.filter((server) => {
		if (!('type' in server)) return true;
		return server.type === 'http' ? support.mcpHttp : support.mcpSse;
	});
}

/**
 * Told when an agent opened its session only without Maestro's servers. It names them and
 * nothing else: the agent's own error can repeat the tokens and environment it was sent.
 */
export function acpMcpRefusedNotice(servers: readonly McpServer[], presetId?: unknown): string {
	const refused = quotedNames(servers.map((server) => server.name));
	return `${agentName(presetId)} refused the MCP servers Maestro gave it (${refused}), so it runs without their tools.`;
}

/** Told when an agent runs on a remote. The servers start a command that is only here. */
export function acpMcpLocalOnlyNotice(names: readonly string[], presetId?: unknown): string {
	return `${agentName(presetId)} runs on an SSH remote, so it does not get the MCP servers that run on this computer (${quotedNames(names)}).`;
}

function agentName(presetId: unknown): string {
	return getAcpPreset(presetId)?.label ?? 'The ACP agent';
}

function quotedNames(names: readonly string[]): string {
	return names.map((name) => `"${name}"`).join(', ');
}
