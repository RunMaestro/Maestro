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

import os from 'os';
import path from 'path';
import { MEMORY_INDEX_FILE, type MemoryTarget } from '../shared/agentMemory';
import { canonicalJson } from '../shared/canonicalJson';
import { readLiftedTo } from '../shared/maestro-lib/agents/lift-pointer';
import { readLeftOnHost } from '../shared/maestro-lib/agents/lift-return-record';
import { getProviderProfileConfig } from '../shared/providerProfiles';
import {
	discoverClaudeMemoryPath,
	resolveMemoryRepositoryRoot,
} from '../shared/maestro-lib/translation/memory';
import { assertTranslationTarget } from '../shared/maestro-lib/translation/resource-projections';
import { resolveAgentAccountDir } from './agents/provider-account-dirs';
import { memoryLayoutFor, type MemoryLayout } from './memory-manager';
import { isInitialized } from './stores/instances';
import { getLiveSessions, getSessionsStore } from './stores/getters';
import { execGitReadOnly } from './utils/remote-git';

function memorySessions() {
	return isInitialized()
		? (getSessionsStore().get('sessions', []) as Array<Record<string, unknown>>)
		: [];
}

/** Synchronous application inputs shared by layout resolution and draft authorization. */
function memoryLocationInputs(target: MemoryTarget, sessions = memorySessions()) {
	const { projectPath, toolType, agentId } = target;
	const session = agentId ? sessions.find((s) => s?.id === agentId) : undefined;
	if (session) {
		if (session.toolType && session.toolType !== toolType)
			throw new Error('Memory provider does not match the selected local agent');
		if (readLiftedTo(session.liftedTo) || readLeftOnHost({ leftOnHost: session.leftOnHost }))
			throw new Error('This agent is owned by another host');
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
		if (managed) return { kind: 'managed' as const, directory: managed };
	}

	const config = getProviderProfileConfig(toolType);
	if (!config) throw new Error(`Memory viewer is not supported for agent "${toolType}"`);

	const directory =
		(agentId && resolveAgentAccountDir(agentId, { sessions })) ||
		path.join(os.homedir(), config.defaultSubdir);
	return { kind: 'account' as const, directory };
}

export function memoryLocationIdentity(agentId: string): string {
	const sessions = isInitialized() ? getLiveSessions() : [];
	const session = sessions.find((candidate) => candidate?.id === agentId);
	const projectPath = session?.projectRoot || session?.cwd;
	if (typeof session?.toolType !== 'string' || typeof projectPath !== 'string')
		throw new Error('MemoryCommandPreflightDenied');
	return canonicalJson([
		session.toolType,
		projectPath,
		memoryLocationInputs({ agentId, toolType: session.toolType, projectPath }, sessions),
	]);
}

export async function resolveMemoryLayout(target: MemoryTarget): Promise<MemoryLayout> {
	const { projectPath, toolType } = target;
	const { kind, directory } = memoryLocationInputs(target);
	if (kind === 'managed') {
		await assertTranslationTarget(path.join(directory, 'memory', MEMORY_INDEX_FILE), projectPath);
		return {
			...memoryLayoutFor('claude-code', { projectPath, accountDir: directory }),
			directoryPath: path.join(directory, 'memory'),
			boundKnowledge: true,
		};
	}
	const accountDir = directory;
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
		accountDir,
		directoryPath: await discoverClaudeMemoryPath(projectPath, accountDir, memoryProjectRoot),
	};
}
