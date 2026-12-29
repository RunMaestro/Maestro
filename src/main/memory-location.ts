/**
 * Which memory store one Memory Viewer request is about.
 *
 * The store lives under the account dir the agent actually runs as
 * (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`), not under `~/.claude` by assumption: an
 * agent on a second account writes its memories into that account, and a
 * viewer reading the default one shows a store the agent never loads.
 *
 * An agent switched away from Claude keeps using Claude's project memory
 * (`projectKnowledge.memoryDirectory`), so its viewer shows that store.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { MemoryTarget } from '../shared/agentMemory';
import { getProviderProfileConfig } from '../shared/providerProfiles';
import {
	providerOverridesFor,
	type ProviderOverridesHolder,
} from '../shared/maestro-lib/agents/providerOverrides';
import { resolveMemoryRepositoryRoot } from '../shared/maestro-lib/translation/memory';
import { readProjectKnowledge } from '../shared/maestro-lib/translation/knowledge-binding';
import type { ToolType } from '../shared/types';
import { parseCustomArgs } from '../shared/maestro-lib/launch/agent-args';
import { resolveHermesHome } from '../shared/maestro-lib/providers/hermes-home';
import {
	resolveQwenMemoryBaseDir,
	resolveQwenProjectMemoryDir,
	type QwenMemoryInput,
} from '../shared/maestro-lib/providers/qwen-memory';
import { resolveAgentAccountDir, resolveLiveAgentEnvValue } from './agents/provider-account-dirs';
import { memoryLayoutFor, resolveProviderMemoryLayout, type MemoryLayout } from './memory-manager';
import { isInitialized } from './stores/instances';
import { getAgentConfigsStore, getSessionsStore } from './stores/getters';
import { execGitReadOnly } from './utils/remote-git';

export async function resolveMemoryLayout(target: MemoryTarget): Promise<MemoryLayout> {
	const { projectPath, toolType, agentId } = target;

	const sessions = isInitialized()
		? (getSessionsStore().get('sessions', []) as Array<Record<string, unknown>>)
		: [];
	const session = agentId ? sessions.find((s) => s?.id === agentId) : undefined;
	if (session) {
		const sshConfig = session.sessionSshRemoteConfig as { enabled?: boolean } | undefined;
		if (sshConfig?.enabled || session.sshRemoteId) {
			// The store is on the remote host; reading the same path here would show
			// this machine's memories (or none) as if they were the agent's.
			throw new Error('This agent runs on an SSH remote, and its memory lives on that host');
		}
		const agentRoot = (session.projectRoot || session.cwd) as string | undefined;
		if (agentRoot && path.resolve(agentRoot) !== path.resolve(projectPath)) {
			throw new Error('Memory scope does not match the selected local agent');
		}
		// A tab can run another provider than the agent, so read what that provider has.
		const { projectKnowledge } = providerOverridesFor(
			session as unknown as ProviderOverridesHolder,
			toolType as ToolType
		);
		if (
			toolType !== 'claude-code' &&
			projectKnowledge?.memoryDirectory &&
			!projectKnowledge.remoteHost
		) {
			const shared = readProjectKnowledge(projectKnowledge)?.memoryDirectory;
			if (!shared) throw new Error('The shared project memory folder now leads somewhere else');
			return {
				...memoryLayoutFor('claude-code', { projectPath, accountDir: shared }),
				directoryPath: shared,
				boundKnowledge: true,
			};
		}
	}

	if (toolType === 'hermes') {
		return memoryLayoutFor('hermes', { projectPath, accountDir: resolveAgentHermesHome(session) });
	}

	if (toolType === 'qwen3-coder') {
		const input = resolveAgentQwenMemoryInput(session, projectPath);
		return {
			...memoryLayoutFor('qwen3-coder', {
				projectPath,
				accountDir: resolveQwenMemoryBaseDir(input),
			}),
			directoryPath: resolveQwenProjectMemoryDir(input),
		};
	}

	const config = getProviderProfileConfig(toolType);
	if (!config) throw new Error(`Memory viewer is not supported for agent "${toolType}"`);

	const accountDir =
		(agentId && resolveAgentAccountDir(agentId, { sessions })) ||
		path.join(os.homedir(), config.defaultSubdir);
	return resolveProviderMemoryLayout(toolType, { projectPath, accountDir, readCommonDirectory });
}

async function readCommonDirectory(cwd: string): Promise<string | undefined> {
	const result = await execGitReadOnly(['rev-parse', '--git-common-dir'], cwd);
	return result.exitCode === 0 ? result.stdout : undefined;
}

/** Claude keys a worktree's memory by its main checkout rather than by the worktree path. */
export function claudeMemoryProjectRoot(projectPath: string): Promise<string> {
	return resolveMemoryRepositoryRoot(projectPath, readCommonDirectory);
}

/**
 * The Hermes home a Hermes agent runs in, from the env layers and launch args
 * its spawn uses (the agent's custom args, else the provider-level ones, as in
 * `buildAgentArgs`). With no stored agent, Maestro's own environment decides.
 */
function resolveAgentHermesHome(session: Record<string, unknown> | undefined): string {
	const agent = {
		toolType: 'hermes',
		customEnvVars:
			session?.customEnvVars && typeof session.customEnvVars === 'object'
				? (session.customEnvVars as Record<string, string>)
				: undefined,
	};
	const sessionArgs = typeof session?.customArgs === 'string' ? session.customArgs : undefined;
	const providerArgs = isInitialized()
		? getAgentConfigsStore().get('configs', {}).hermes?.customArgs
		: undefined;
	return resolveHermesHome({
		hermesHome: resolveLiveAgentEnvValue(agent, 'HERMES_HOME'),
		dataDirSuffix: resolveLiveAgentEnvValue(agent, 'HERMES_DATA_DIR_SUFFIX'),
		localAppData: process.env.LOCALAPPDATA,
		args: parseCustomArgs(
			sessionArgs ?? (typeof providerArgs === 'string' ? providerArgs : undefined)
		),
		homeDir: os.homedir(),
		platform: process.platform,
		readActiveProfile: (root) => {
			try {
				return fs.readFileSync(path.join(root, 'active_profile'), 'utf8');
			} catch {
				return undefined;
			}
		},
	});
}

/**
 * What decides where a Qwen Code agent's project memory lives, from the env
 * layers its spawn uses. With no stored agent, Maestro's own environment decides.
 */
function resolveAgentQwenMemoryInput(
	session: Record<string, unknown> | undefined,
	projectPath: string
): QwenMemoryInput {
	const agent = {
		toolType: 'qwen3-coder',
		customEnvVars:
			session?.customEnvVars && typeof session.customEnvVars === 'object'
				? (session.customEnvVars as Record<string, string>)
				: undefined,
	};
	return {
		projectRoot: projectPath,
		memoryBaseDir: resolveLiveAgentEnvValue(agent, 'QWEN_CODE_MEMORY_BASE_DIR'),
		memoryLocal: resolveLiveAgentEnvValue(agent, 'QWEN_CODE_MEMORY_LOCAL'),
		runtimeDir: resolveLiveAgentEnvValue(agent, 'QWEN_RUNTIME_DIR'),
		qwenHome: resolveLiveAgentEnvValue(agent, 'QWEN_HOME'),
		homeDir: os.homedir(),
		platform: process.platform,
		exists: (p) => fs.existsSync(p),
	};
}
