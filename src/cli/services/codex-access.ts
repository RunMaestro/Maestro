// A Codex agent's model access, read from the agent's own account
// (`$CODEX_HOME/models_cache.json` and config.toml), for the CLI verbs that
// report or change what a model runs under.

import os from 'os';
import { readAgentConfig, readSettings } from './storage';
import { resolveAgentAccountDir } from '../../shared/agentAccountDir';
import { describeCodexModelIssue, type CodexAccountAccess } from '../../shared/codexCyberAccess';
import { readCodexAccountAccess } from '../../main/agents/codex-model-access';
import type { SessionInfo } from '../../shared/types';

/** Null for another provider, or an SSH agent: that account is on the remote host. */
export function readAgentCodexAccess(agent: SessionInfo): CodexAccountAccess | null {
	if (agent.toolType !== 'codex' || agent.sessionSshRemoteConfig?.enabled) return null;
	const codexHome = resolveAgentAccountDir(
		{ toolType: 'codex', customEnvVars: agent.customEnvVars },
		{
			agentLevelEnvVars: readAgentConfig('codex').customEnvVars as
				| Record<string, string>
				| undefined,
			globalShellEnvVars: readSettings().shellEnvVars as Record<string, string> | undefined,
			env: process.env,
			homeDir: os.homedir(),
		}
	);
	return codexHome ? readCodexAccountAccess(codexHome) : null;
}

/**
 * Why the agent's model cannot run under its Cyber Access setting, or null.
 * `tab` carries one tab's overrides, which win over the agent's own values.
 */
export function describeAgentCodexModelIssue(
	agent: SessionInfo,
	access: CodexAccountAccess | null,
	tab?: { model?: string | null; cyberAccessProgram?: SessionInfo['cyberAccessProgram'] | null }
): string | null {
	const agentDefault = readAgentConfig('codex').model;
	return describeCodexModelIssue(
		access,
		tab?.model || agent.customModel || (typeof agentDefault === 'string' ? agentDefault : ''),
		tab?.cyberAccessProgram ?? agent.cyberAccessProgram ?? null
	);
}
