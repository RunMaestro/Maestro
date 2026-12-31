/**
 * Runs a goal run's verify command, for the desktop and the CLI alike.
 *
 * The command runs where the agent runs: in its working directory, on its SSH
 * host when it has one, with the environment its turns get. What the result
 * MEANS (repeat failures, prompt text, History) is
 * `src/shared/goalDriven/goalVerification.ts`; this file only produces it.
 */

import { createHash } from 'crypto';
import type { ChildProcess } from 'child_process';
import type { GoalVerifyResult, GoalVerifyRunRequest } from '../../shared/goalDriven/types';
import {
	GOAL_VERIFY_TIMEOUT_MS,
	goalVerifyFailureKey,
	goalVerifyOutputTail,
} from '../../shared/goalDriven/goalVerification';
import { isWindows } from '../../shared/platformDetection';
import { effectiveAgentCustomEnvVars } from '../../shared/providerProfiles';
import { describeSshUnreachable, isSshConnectionFailure } from '../../shared/sshConnection';
import { tailLines } from '../../shared/stringUtils';
import { buildChildProcessEnv } from '../process-manager/utils/envBuilder';
import { unusableCwdReason } from '../process-manager/utils/spawnCwd';
import { getShellPath } from '../runtime/getShellPath';
import { logger } from './logger';
import { killProcessTreeNow } from './processTree';
import { resolveShellSpawn, runShellSpawn } from './shell-command-runner';
import { newRemotePidFilePath, signalRemoteAgent, withRemotePidRecord } from './ssh-remote-signal';
import type { SshRemoteSettingsStore } from './ssh-remote-resolver';

const LOG_CONTEXT = '[GoalVerify]';

/** Output kept while the command runs. Older output is dropped first. */
const MAX_RETAINED_OUTPUT_CHARS = 1_000_000;

/**
 * Lines compared once output was dropped. Where the cut falls is chance, so
 * comparing everything that was kept would make the same failure look new.
 */
const COMPARED_LINES_WHEN_CUT = 200;

/** Wait for output streams a finished command left open in a background process. */
const STREAM_GRACE_MS = 2000;

export interface GoalVerifyRequest extends GoalVerifyRunRequest {
	/** The provider's environment from its settings, used when the agent sets none. */
	providerEnvVars?: Record<string, string>;
	/** The user's global environment variables from Settings. */
	globalShellEnvVars?: Record<string, string>;
	sshStore: SshRemoteSettingsStore;
	/** Test seam; every caller uses the shared limit. */
	timeoutMs?: number;
}

/** Checks in progress, so a Stop or an app quit can reach them. */
const active = new Map<string, AbortController>();

/** Stop one check. Returns false when no check has that id. */
export function cancelGoalVerify(id: string): boolean {
	const controller = active.get(id);
	controller?.abort();
	return controller !== undefined;
}

/** Stop every check. The local kill is synchronous, so it is safe during quit. */
export function cancelAllGoalVerify(): void {
	for (const controller of active.values()) controller.abort();
}

/**
 * Run the verify command once. Resolves with its result, or `null` when it was
 * cancelled. Never rejects for a command that fails or cannot start: that is a
 * failed check, not an error.
 */
export async function runGoalVerify(request: GoalVerifyRequest): Promise<GoalVerifyResult | null> {
	// Registered before the first await, so a cancel that follows straight after
	// the request always finds it.
	const controller = new AbortController();
	active.set(request.id, controller);
	try {
		return await execute(request, controller.signal);
	} finally {
		active.delete(request.id);
	}
}

async function execute(
	request: GoalVerifyRequest,
	signal: AbortSignal
): Promise<GoalVerifyResult | null> {
	const { id, command, cwd, globalShellEnvVars, sshConfig, sshStore } = request;
	// What the agent's own turns get: its variables replace the provider's set.
	const customEnvVars = effectiveAgentCustomEnvVars(request.customEnvVars, request.providerEnvVars);
	const startTime = Date.now();
	let output = '';
	let outputWasCut = false;

	const toResult = (
		outcome: Pick<GoalVerifyResult, 'status' | 'exitCode' | 'error'>
	): GoalVerifyResult => {
		const compared = outputWasCut ? tailLines(output, COMPARED_LINES_WHEN_CUT).content : output;
		const result: GoalVerifyResult = {
			command,
			...outcome,
			durationMs: Date.now() - startTime,
			output: goalVerifyOutputTail(output),
			fingerprint:
				outcome.status === 'passed'
					? ''
					: createHash('sha256').update(goalVerifyFailureKey(outcome, compared)).digest('hex'),
		};
		logger.info(`Verify command ${result.status}`, LOG_CONTEXT, {
			id,
			exitCode: result.exitCode,
			durationMs: result.durationMs,
		});
		return result;
	};
	const couldNotRun = (error: string) => toResult({ status: 'spawn-error', exitCode: null, error });

	const isRemote = sshConfig?.enabled === true;
	if (!isRemote) {
		// Node reports a missing cwd as "spawn /bin/sh ENOENT", which blames the shell.
		const cwdProblem = unusableCwdReason(cwd);
		if (cwdProblem) return couldNotRun(cwdProblem);
	}

	const resolved = await resolveShellSpawn({
		command,
		cwd,
		localEnv: async () => {
			// Warms the login-shell PATH that buildChildProcessEnv() reads from its
			// cache. A failed probe leaves the expanded PATH, which it falls back to.
			await getShellPath().catch(() => undefined);
			return buildChildProcessEnv(customEnvVars, false, globalShellEnvVars);
		},
		sshConfig,
		sshStore,
		remoteEnv: { ...globalShellEnvVars, ...customEnvVars },
		sshViaStdin: true,
	});
	if (signal.aborted) return null;
	if (!resolved.ok) return couldNotRun(resolved.message);

	const target = resolved.spawn;
	const pidFile = target.stdinScript === undefined ? undefined : newRemotePidFilePath();
	if (pidFile && target.stdinScript !== undefined) {
		target.stdinScript = withRemotePidRecord(target.stdinScript, pidFile);
	}

	// A test suite ignores a polite SIGTERM through npm's process chain often
	// enough that Stop has to be certain: the whole tree goes at once.
	const kill = (child: ChildProcess) => {
		if (pidFile) {
			// Killing the ssh client leaves the remote command running.
			signalRemoteAgent(
				{ sshCommand: target.command, sshArgs: target.args, pidFile, sessionId: id },
				'terminate'
			);
		}
		if (child.pid) killProcessTreeNow(child.pid, { sessionId: id, label: 'goal verify' });
	};

	let pid: number | undefined;
	const outcome = await runShellSpawn(target, {
		timeoutMs: request.timeoutMs ?? GOAL_VERIFY_TIMEOUT_MS,
		signal,
		kill,
		// Its own process group, so a kill also reaches a grandchild whose parent
		// has already gone. Windows has no groups; taskkill walks the tree.
		detached: !isWindows(),
		streamGraceMs: STREAM_GRACE_MS,
		onStart: (child) => {
			pid = child.pid;
		},
		onOutput: (data) => {
			output += data;
			if (output.length > MAX_RETAINED_OUTPUT_CHARS) {
				output = output.slice(-MAX_RETAINED_OUTPUT_CHARS);
				outputWasCut = true;
			}
		},
	});

	// A check that starts a server and forgets it would leave one per iteration.
	if (outcome.leftProcessesRunning && pid && !isWindows()) {
		killProcessTreeNow(pid, { sessionId: id, label: 'goal verify leftovers' });
	}

	switch (outcome.ended) {
		case 'cancelled':
			return null;
		case 'timeout':
			return toResult({ status: 'timeout', exitCode: null });
		case 'error':
			return couldNotRun(
				outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
			);
		case 'exit':
			if (outcome.exitCode === 0) return toResult({ status: 'passed', exitCode: 0 });
			if (target.sshRemote && isSshConnectionFailure(outcome.exitCode ?? '')) {
				return couldNotRun(describeSshUnreachable(target.sshRemote, output));
			}
			return toResult({
				status: 'failed',
				exitCode: outcome.exitCode,
				...(outcome.exitCode === null && {
					error: `ended by signal ${outcome.exitSignal ?? 'unknown'}`,
				}),
			});
	}
}
