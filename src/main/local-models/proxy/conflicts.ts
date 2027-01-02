/**
 * Find the settings that take an agent's traffic away from the Maestro proxy.
 *
 * Reads the provider settings files of the agents that point at the proxy, and
 * writes nothing. The rules, and what was measured to write them, are in
 * `src/shared/local-models/proxy-conflicts.ts`. A file that is absent or does
 * not parse holds no setting the provider could use, so it is no conflict.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { parse as parseToml } from 'smol-toml';
import { parseJsonWithBom } from '../../../shared/jsonUtils';
import { resolveAgentGateway } from '../../../shared/local-models/gateway';
import {
	claudeProxyOverride,
	codexProxyOverride,
	envProxyOverride,
	groupProxyConflicts,
	type ProxyConflict,
	type ProxyOverride,
} from '../../../shared/local-models/proxy-conflicts';
import { isMacOS, isWindows } from '../../../shared/platformDetection';
import { effectiveAgentCustomEnvVars } from '../../../shared/providerProfiles';
import {
	readAgentLevelEnvVars,
	resolveLiveAgentAccountDir,
} from '../../agents/provider-account-dirs';
import { logger } from '../../utils/logger';

const LOG_CONTEXT = '[TokenProxy]';

/** The settings file an administrator installs. It outranks every other layer. */
export function claudeManagedSettingsPath(): string {
	if (isMacOS()) return '/Library/Application Support/ClaudeCode/managed-settings.json';
	if (isWindows()) return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
	return '/etc/claude-code/managed-settings.json';
}

/** Parse each file once per call: many agents share one account and one project. */
function createSettingsReader() {
	const files = new Map<string, Promise<unknown>>();
	return (file: string, parse: (content: string) => unknown): Promise<unknown> => {
		const known = files.get(file);
		if (known) return known;
		const reading = fs
			.readFile(file, 'utf-8')
			.then(parse)
			.catch((error) => {
				const code = (error as NodeJS.ErrnoException)?.code;
				if (code !== 'ENOENT' && code !== 'ENOTDIR') {
					logger.debug(`Could not read ${file} while looking for a proxy conflict`, LOG_CONTEXT);
				}
				return null;
			});
		files.set(file, reading);
		return reading;
	};
}

/** `agents` are the stored records that point at the proxy on `port`. None is on an SSH remote. */
export async function findProxyConflicts(
	agents: ReadonlyArray<Record<string, unknown>>,
	port: number
): Promise<ProxyConflict[]> {
	const read = createSettingsReader();

	const overrideFor = async (agent: Record<string, unknown>): Promise<ProxyOverride | null> => {
		const toolType = String(agent.toolType);
		const customEnvVars = agent.customEnvVars as Record<string, string> | undefined;

		if (toolType === 'claude-code') {
			const accountDir = resolveLiveAgentAccountDir({ toolType, customEnvVars });
			const project = typeof agent.cwd === 'string' ? path.join(agent.cwd, '.claude') : null;
			const files = [
				...(accountDir ? [path.join(accountDir, 'settings.json')] : []),
				...(project
					? [path.join(project, 'settings.json'), path.join(project, 'settings.local.json')]
					: []),
				claudeManagedSettingsPath(),
			];
			const layers = await Promise.all(
				files.map(async (file) => ({ file, settings: await read(file, parseJsonWithBom) }))
			);
			const found = claudeProxyOverride(layers, port);
			if (found) return found;
		}
		if (toolType === 'codex') {
			const accountDir = resolveLiveAgentAccountDir({ toolType, customEnvVars });
			if (accountDir) {
				const file = path.join(accountDir, 'config.toml');
				const found = codexProxyOverride(file, await read(file, parseToml), port);
				if (found) return found;
			}
		}

		const gateway = resolveAgentGateway({
			toolType,
			gatewayUrl: String(agent.gatewayUrl),
			userEnvVars: effectiveAgentCustomEnvVars(customEnvVars, readAgentLevelEnvVars(toolType)),
		});
		return envProxyOverride(gateway, port);
	};

	const found = await Promise.all(
		agents.map(async (agent) => {
			const override = await overrideFor(agent);
			if (!override) return null;
			const id = String(agent.id);
			return { agent: { id, name: typeof agent.name === 'string' ? agent.name : id }, override };
		})
	);
	return groupProxyConflicts(found.filter((entry) => entry !== null));
}
