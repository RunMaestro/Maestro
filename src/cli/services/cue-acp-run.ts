// Runs the turn of a Cue subscription whose agent speaks only ACP, for the engine that runs
// without the desktop. The desktop runs the same turn through its process manager
// (`runAcpBackgroundTurn()`), and `buildCueAcpTurn()` builds it for both.

import type {
	AcpBackgroundRun,
	AcpBackgroundRunResult,
} from '../../main/agents/acp-background-run';
import { ACP_SSH_MESSAGE, acpTimeoutMessage } from '../../shared/maestro-lib/harness/acp/failure';
import { spawnAgent } from './agent-spawner';
import { readAgentConfig, readSessions } from './storage';

export async function runCueAcpTurn(run: AcpBackgroundRun): Promise<AcpBackgroundRunResult> {
	if (run.sshRemoteConfig?.enabled) {
		return { status: 'failed', error: ACP_SSH_MESSAGE, started: false };
	}
	const agent = readSessions().find(({ id }) => id === run.ownerAgentId);

	const deadline = new AbortController();
	const timer = run.timeoutMs > 0 ? setTimeout(() => deadline.abort(), run.timeoutMs) : undefined;
	const signal = run.signal ? AbortSignal.any([run.signal, deadline.signal]) : deadline.signal;
	let started = false;
	try {
		const result = await spawnAgent('acp', run.cwd, run.prompt ?? '', undefined, {
			sessionCustomPath: run.command,
			acpPresetId: agent?.acpPresetId,
			customArgs: agent?.customArgs,
			customEnvVars: run.customEnvVars,
			// `run.customEnvVars` already holds the provider's variables, without the refused ones.
			agentConfigValues: { ...readAgentConfig('acp'), customEnvVars: undefined },
			customModel: run.modelId,
			customEffort: run.effort,
			permissionMode: run.permissionMode,
			additionalDirectories: run.additionalDirectories,
			nativeSessionId: run.sessionId,
			querySource: 'cue',
			signal,
			onProcessStarted: (pid) => {
				started ||= pid !== undefined;
			},
		});
		if (result.success) {
			return {
				status: 'completed',
				answer: result.response ?? '',
				agentSessionId: result.agentSessionId,
				usage: result.usageStats,
			};
		}
		if (run.signal?.aborted) return { status: 'stopped', started };
		if (deadline.signal.aborted) {
			return { status: 'timeout', error: acpTimeoutMessage(run.timeoutMs), started };
		}
		return { status: 'failed', error: result.error ?? 'The ACP agent gave no answer.', started };
	} finally {
		clearTimeout(timer);
	}
}
