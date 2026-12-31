// Runs a goal run's verify command from the CLI, exactly as the desktop does:
// same runner, same working directory, same host, same environment. Used by
// headless goal runs, by the `goal-verify` command and by a Federation host.
// A hosted agent's command runs on its host, over the link `ask` uses.

import { constants, hostname } from 'os';
import type { HostedTurnRunner } from '../../main/utils/hosted-launch-guard';
import { buildRemoteAskerKey } from '../../shared/crossAgentTypes';
import { agentRunAskerTabId } from '../../shared/maestro-lib/client/agent-run';
import type { MaestroClient } from '../../shared/maestro-lib/client/types';
import type { SessionInfo } from '../../shared/types';
import type { GoalVerifyResult } from '../../shared/goalDriven/types';
import type { RuntimeGoalVerifyRequest } from '../../shared/maestro-lib/runtime/turns';
import { generateUUID } from '../../shared/uuid';
import { liftedPeerTarget, withPeerAgent } from './peer-resolver';
import { readAgentConfigValue, readSettings, readSshRemotes } from './storage';

/** Signals that end the CLI: Ctrl-C, a plain kill, a closed terminal. */
const STOP_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** Run one check. Resolves with `null` when `signal` ended it. */
export async function runGoalVerifyUntil(
	request: RuntimeGoalVerifyRequest & { runOnHost?: HostedTurnRunner },
	signal: AbortSignal
): Promise<GoalVerifyResult | null> {
	// Loaded on demand so the SSH chain stays out of CLI startup.
	const { cancelGoalVerify, runGoalVerify } = await import('../../main/utils/goal-verify-runner');
	if (signal.aborted) return null;
	const id = generateUUID();
	const cancel = () => void cancelGoalVerify(id);
	signal.addEventListener('abort', cancel, { once: true });
	try {
		return await runGoalVerify({ ...request, id });
	} finally {
		signal.removeEventListener('abort', cancel);
	}
}

/** Run a hosted agent's command on its host, as one agent run that `signal` stops there too. */
function hostShellRunner(
	client: MaestroClient,
	targetAgentId: string,
	askerAgentId: string
): HostedTurnRunner {
	return async ({ prompt, timeoutMs, signal, ...agentRun }) => {
		const askerKey = buildRemoteAskerKey({
			machine: hostname(),
			agentId: askerAgentId,
			tabId: agentRunAskerTabId(generateUUID()),
		});
		// The ask below then settles as stopped, so the link stays up until the host has heard.
		const stop = () => void client.consults.cancel?.({ askerKey });
		signal?.addEventListener('abort', stop, { once: true });
		try {
			const ran = await client.consults.ask({
				targetAgentId,
				question: prompt,
				askerKey,
				timeoutMs,
				agentRun,
			});
			if (ran.ok) return { status: 'completed', ...ran.value };
			if (signal?.aborted) return { status: 'stopped', started: true };
			return { status: 'failed', error: ran.error.message, started: false };
		} finally {
			signal?.removeEventListener('abort', stop);
		}
	};
}

/**
 * Run a verify command as `session` would. Resolves with `null` when a stop
 * signal, or `options.signal`, ended it.
 *
 * The command has its own process group, so Ctrl-C in the terminal does not
 * reach it. While it runs, a stop signal kills it instead of this process, and
 * the caller then ends normally; once it is done the default handling is back.
 */
export async function runSessionVerifyCommand(
	session: Pick<
		SessionInfo,
		'id' | 'toolType' | 'cwd' | 'customEnvVars' | 'sessionSshRemoteConfig' | 'liftedTo'
	>,
	command: string,
	options: { signal?: AbortSignal } = {}
): Promise<GoalVerifyResult | null> {
	const stop = new AbortController();
	const onStop = (signal: NodeJS.Signals) => {
		process.exitCode = 128 + constants.signals[signal];
		stop.abort();
	};
	const run = (runOnHost?: HostedTurnRunner) =>
		runGoalVerifyUntil(
			{
				command,
				toolType: session.toolType,
				cwd: session.cwd,
				customEnvVars: session.customEnvVars,
				providerEnvVars: readAgentConfigValue(session.toolType, 'customEnvVars') as
					| Record<string, string>
					| undefined,
				globalShellEnvVars: readSettings().shellEnvVars as Record<string, string> | undefined,
				sshConfig: session.sessionSshRemoteConfig,
				sshStore: { getSshRemotes: () => readSshRemotes() },
				runOnHost,
			},
			options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal
		);
	for (const signal of STOP_SIGNALS) process.on(signal, onStop);
	try {
		const host = liftedPeerTarget(session);
		if (!host) return await run();
		return await withPeerAgent(host, ({ agent, client }) =>
			run(hostShellRunner(client, agent.id, session.id))
		);
	} finally {
		for (const signal of STOP_SIGNALS) process.off(signal, onStop);
	}
}
