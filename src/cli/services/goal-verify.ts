// Runs a goal run's verify command from the CLI, exactly as the desktop does:
// same runner, same working directory, same host, same environment. Used by
// headless goal runs and by the `goal-verify` command.

import { constants } from 'os';
import type { SessionInfo } from '../../shared/types';
import type { GoalVerifyResult } from '../../shared/goalDriven/types';
import { generateUUID } from '../../shared/uuid';
import { readAgentConfigValue, readSettings, readSshRemotes } from './storage';

/** Signals that end the CLI: Ctrl-C, a plain kill, a closed terminal. */
const STOP_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * Run a verify command as `session` would. Resolves with `null` when a stop
 * signal ended it.
 *
 * The command has its own process group, so Ctrl-C in the terminal does not
 * reach it. While it runs, a stop signal kills it instead of this process, and
 * the caller then ends normally; once it is done the default handling is back.
 */
export async function runSessionVerifyCommand(
	session: Pick<SessionInfo, 'toolType' | 'cwd' | 'customEnvVars' | 'sessionSshRemoteConfig'>,
	command: string
): Promise<GoalVerifyResult | null> {
	// Loaded on demand so the SSH chain stays out of CLI startup.
	const { cancelGoalVerify, runGoalVerify } = await import('../../main/utils/goal-verify-runner');
	const id = generateUUID();
	const onStop = (signal: NodeJS.Signals) => {
		process.exitCode = 128 + constants.signals[signal];
		cancelGoalVerify(id);
	};
	for (const signal of STOP_SIGNALS) process.on(signal, onStop);
	try {
		return await runGoalVerify({
			id,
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
		});
	} finally {
		for (const signal of STOP_SIGNALS) process.off(signal, onStop);
	}
}
