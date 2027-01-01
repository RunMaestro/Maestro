/**
 * Running a goal run's verify command on the machine that owns the agent, with the environment the
 * agent's own turns get: for a goal run of this host, and for another machine that asks for one
 * check (`AgentRunShell.goalVerify`).
 */

import type { GoalVerifyResult } from '../../goalDriven/types';
import { asRecord } from '../../typeGuards';
import type { AgentSshRemoteConfig, ToolType } from '../../types';
import type { ClientResult, ConsultAnswer } from '../client/types';
import type { MaestroPaths } from '../paths/resolve';
import { readAgentConfigsStore, readSettingsStore } from '../store/read-stores';
import { stringMap } from '../turns/records';
import { fail, ok } from './result';
import { createSshRemoteStore } from './ssh-store';
import type { RuntimeGoalVerifyRequest } from './turns';

export interface GoalVerifyAgent {
	toolType: ToolType;
	cwd: string;
	customEnvVars?: Record<string, string>;
	sessionSshRemoteConfig?: AgentSshRemoteConfig;
}

/** What the runner needs to check `command` as `agent`, read from this host's data directory. */
export function goalVerifyRequest(
	paths: MaestroPaths,
	agent: GoalVerifyAgent,
	command: string
): RuntimeGoalVerifyRequest {
	const settings = readSettingsStore(paths.settingsFile);
	const configs = readAgentConfigsStore(paths.agentConfigsFile);
	const providers = configs.status === 'ok' ? asRecord(configs.data.configs) : undefined;
	return {
		command,
		toolType: agent.toolType,
		cwd: agent.cwd,
		customEnvVars: agent.customEnvVars,
		providerEnvVars: stringMap(asRecord(providers?.[agent.toolType])?.customEnvVars),
		globalShellEnvVars:
			settings.status === 'ok' ? stringMap(settings.data.shellEnvVars) : undefined,
		sshConfig: agent.sessionSshRemoteConfig,
		sshStore: createSshRemoteStore(paths),
	};
}

/** A check's result as the answer to the machine that asked. Null: it was stopped. */
export function goalVerifyAnswer(
	result: GoalVerifyResult | null,
	agentName?: string
): ClientResult<ConsultAnswer> {
	const method = 'consults.ask' as const;
	if (!result) return fail(method, 'rejected', 'The run was stopped.');
	if (result.status === 'spawn-error') {
		return fail(method, 'invalid', result.error ?? 'The command could not start.');
	}
	return ok({
		answer: '',
		...(agentName ? { agentName } : {}),
		shell: {
			exitCode: result.exitCode,
			stdout: result.output,
			stderr: '',
			...(result.status === 'timeout' ? { timedOut: true as const } : {}),
		},
	});
}
