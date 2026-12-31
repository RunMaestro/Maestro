// Moved into maestro-lib: the SSH spawn wrapper builds its commands with it.
// Re-exported so existing imports keep resolving unchanged.
export * from '../../shared/maestro-lib/launch/ssh-command-builder';

import type { SshRemoteConfig } from '../../shared/types';
import type { SshCommandResult } from '../../shared/maestro-lib/launch/ssh-command-builder';
import { execFileNoThrow, type ExecOptions, type ExecResult } from './execFile';
import { noteSshExit } from '../ssh-reachability';
import { runInSshHostSlot } from './ssh-host-limiter';

/**
 * Run a command `buildSshCommand()` built, and report how ssh exited to the
 * reachability tracker (`src/main/ssh-reachability.ts`).
 *
 * Use this instead of `execFileNoThrow(sshCommand.command, sshCommand.args)`
 * for every one-shot remote command, so a host that went down is noticed by
 * whichever background job reaches it first (git polls, agent detection, model
 * discovery) and the user gets one dialog about it rather than silence.
 *
 * It lives here rather than beside `buildSshCommand()` in maestro-lib because
 * the tracker is main-process state, which src/shared must not import.
 *
 * The command waits for one of the host's slots (`ssh-host-limiter.ts`) first.
 * `options.timeout` starts when it gets one, so time spent in the queue is not
 * mistaken for a slow host.
 */
export async function execSshCommand(
	config: SshRemoteConfig,
	sshCommand: SshCommandResult,
	options?: ExecOptions
): Promise<ExecResult> {
	const result = await runInSshHostSlot(config, () =>
		options
			? execFileNoThrow(sshCommand.command, sshCommand.args, undefined, options)
			: execFileNoThrow(sshCommand.command, sshCommand.args)
	);
	noteSshExit(config, result.exitCode);
	return result;
}

/**
 * {@link execSshCommand} for a probe that must answer within `timeoutMs`: a
 * slower one is killed, which gives its slot and its server session back, and
 * this throws `timeoutMessage`.
 */
export async function execSshProbe(
	config: SshRemoteConfig,
	sshCommand: SshCommandResult,
	timeoutMs: number,
	timeoutMessage: string
): Promise<ExecResult> {
	const result = await execSshCommand(config, sshCommand, { timeout: timeoutMs });
	if (result.timedOut) throw new Error(timeoutMessage);
	return result;
}
