/**
 * Which memory store one Memory Viewer request is about.
 *
 * The store lives under the account dir the agent actually runs as
 * (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`), not under `~/.claude` by assumption: an
 * agent on a second account writes its memories into that account, and a
 * viewer reading the default one shows a store the agent never loads.
 *
 * An agent whose project knowledge is managed by provider translation reads
 * that managed directory instead, whatever its provider.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MEMORY_INDEX_FILE, type MemoryTarget } from '../shared/agentMemory';
import { getProviderProfileConfig } from '../shared/providerProfiles';
import {
	discoverClaudeMemoryPath,
	resolveMemoryRepositoryRoot,
} from '../shared/maestro-lib/translation/memory';
import { assertTranslationTarget } from '../shared/maestro-lib/translation/resource-projections';
import { parseCustomArgs } from '../shared/maestro-lib/launch/agent-args';
import { resolveHermesHome } from '../shared/maestro-lib/providers/hermes-home';
import {
	resolveQwenMemoryBaseDir,
	resolveQwenProjectMemoryDir,
	type QwenMemoryInput,
} from '../shared/maestro-lib/providers/qwen-memory';
import { resolveAgentAccountDir, resolveLiveAgentEnvValue } from './agents/provider-account-dirs';
import { memoryLayoutFor, type MemoryLayout } from './memory-manager';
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
		const managed = session.providerTranslationKnowledgeDirectory as string | undefined;
		if (managed) {
			await assertTranslationTarget(path.join(managed, 'memory', MEMORY_INDEX_FILE), projectPath);
			return {
				...memoryLayoutFor('claude-code', { projectPath, accountDir: managed }),
				directoryPath: path.join(managed, 'memory'),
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
	const layout = memoryLayoutFor(toolType, { projectPath, accountDir });
	if (toolType !== 'claude-code') return layout;

	// Claude honors `autoMemoryDirectory`, and keys a worktree's memory by its
	// main checkout rather than by the worktree path.
	const memoryProjectRoot = await resolveMemoryRepositoryRoot(projectPath, async (cwd) => {
		const result = await execGitReadOnly(['rev-parse', '--git-common-dir'], cwd);
		return result.exitCode === 0 ? result.stdout : undefined;
	});
	return {
		...layout,
		directoryPath: await discoverClaudeMemoryPath(projectPath, accountDir, memoryProjectRoot),
	};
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
