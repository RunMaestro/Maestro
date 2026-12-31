/**
 * Runs a goal run's verify command, for the desktop and the CLI alike.
 *
 * The command runs where the agent runs: in its working directory, on its SSH
 * host when it has one, with the environment its turns get. What the result
 * MEANS (repeat failures, prompt text, History) is
 * `src/shared/goalDriven/goalVerification.ts`; this file only produces it.
 */

import { createHash, randomUUID } from 'crypto';
import type { ChildProcess } from 'child_process';
import type { GoalVerifyResult, GoalVerifyRunRequest } from '../../shared/goalDriven/types';
import {
	GOAL_VERIFY_TIMEOUT_MS,
	goalVerifyFailureKey,
	goalVerifyOutputTail,
	normalizeGoalVerifyLines,
} from '../../shared/goalDriven/goalVerification';
import { isWindows } from '../../shared/platformDetection';
import { effectiveAgentCustomEnvVars } from '../../shared/providerProfiles';
import {
	SSH_CONNECTION_FAILED_EXIT_CODE,
	describeSshUnreachable,
	isSshConnectionFailure,
} from '../../shared/sshConnection';
import { buildChildProcessEnv } from '../process-manager/utils/envBuilder';
import { unusableCwdReason } from '../process-manager/utils/spawnCwd';
import { getShellPath } from '../runtime/getShellPath';
import type { HostedTurnRunner } from './hosted-launch-guard';
import { logger } from './logger';
import { killProcessTreeNow } from './processTree';
import {
	resolveShellSpawn,
	runShellSpawn,
	type ShellCommandOutcome,
	type ShellSpawn,
} from './shell-command-runner';
import { newRemotePidFilePath, signalRemoteAgent, withRemotePidRecord } from './ssh-remote-signal';
import type { SshRemoteSettingsStore } from './ssh-remote-resolver';
import {
	REMOTE_EXIT_255_STAND_IN,
	WINDOWS_NOT_RUN_EXIT,
	printedMarker,
	remoteSupervisorArgs,
	windowsJobSpawn,
} from './supervised-command';

const LOG_CONTEXT = '[GoalVerify]';

/** Output kept while the command runs. At twice this, the oldest part is dropped. */
const MAX_RETAINED_OUTPUT_CHARS = 1_000_000;

/** Distinct lines a comparison covers. It bounds memory for a command that never stops printing. */
const MAX_COMPARED_LINES = 500_000;

/**
 * Add the lines that identify a failure to `lines`, as hashes. One rule for any
 * amount of output: a set, so neither the order nor a repeat count matters.
 */
function collectComparedLines(lines: Set<string>, output: string): void {
	for (const line of normalizeGoalVerifyLines(output)) {
		const hash = createHash('sha256').update(line).digest('base64');
		if (lines.size >= MAX_COMPARED_LINES && !lines.has(hash)) {
			// What does not fit may be the part that changed, so match nothing.
			lines.add(randomUUID());
			return;
		}
		lines.add(hash);
	}
}

/**
 * Where to cut output that has grown too long: after the last line break in its
 * first part, or at a fixed length when that part is one long line. It depends
 * on the text alone, never on how the output was split into chunks.
 */
const cutPoint = (output: string): number =>
	output.lastIndexOf('\n', MAX_RETAINED_OUTPUT_CHARS - 1) + 1 || MAX_RETAINED_OUTPUT_CHARS;

/** Wait for output streams a finished command left open in a background process. */
const STREAM_GRACE_MS = 2000;

export interface GoalVerifyRequest extends GoalVerifyRunRequest {
	/** The provider's environment from its settings, used when the agent sets none. */
	providerEnvVars?: Record<string, string>;
	/** The user's global environment variables from Settings. */
	globalShellEnvVars?: Record<string, string>;
	sshStore: SshRemoteSettingsStore;
	/** Set for a hosted agent: runs the command on the agent's host, where its files are. */
	runOnHost?: HostedTurnRunner;
	/** Test seam; every caller uses the shared limit. */
	timeoutMs?: number;
}

const HOST_ANSWER_GRACE_MS = 30_000;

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

/** {@link runGoalVerify} for a caller that holds a signal instead of an id. */
export async function runGoalVerifyUntil(
	request: Omit<GoalVerifyRequest, 'id'>,
	signal: AbortSignal
): Promise<GoalVerifyResult | null> {
	if (signal.aborted) return null;
	const id = randomUUID();
	const cancel = () => void cancelGoalVerify(id);
	signal.addEventListener('abort', cancel, { once: true });
	try {
		return await runGoalVerify({ ...request, id });
	} finally {
		signal.removeEventListener('abort', cancel);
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
	// Output that is dropped still counts in the comparison.
	const comparedLines = new Set<string>();
	// Printed by a wrapper to say what an exit code alone cannot.
	const marker = `maestro-verify-${randomUUID()}`;

	const toResult = (
		outcome: Pick<GoalVerifyResult, 'status' | 'exitCode' | 'error'>
	): GoalVerifyResult => {
		const fingerprint = () => {
			const hash = createHash('sha256').update(goalVerifyFailureKey(outcome, ''));
			// A timeout is compared by being one, whatever it printed.
			if (outcome.status !== 'timeout') {
				collectComparedLines(comparedLines, output);
				for (const line of [...comparedLines].sort()) hash.update(line);
			}
			return hash.digest('hex');
		};
		const result: GoalVerifyResult = {
			command,
			...outcome,
			durationMs: Date.now() - startTime,
			output: goalVerifyOutputTail(output),
			fingerprint: outcome.status === 'passed' ? '' : fingerprint(),
		};
		logger.info(`Verify command ${result.status}`, LOG_CONTEXT, {
			id,
			exitCode: result.exitCode,
			durationMs: result.durationMs,
		});
		return result;
	};
	const couldNotRun = (error: string) => toResult({ status: 'spawn-error', exitCode: null, error });

	const timeoutMs = request.timeoutMs ?? GOAL_VERIFY_TIMEOUT_MS;
	if (request.runOnHost) {
		const ran = await request.runOnHost({
			prompt: command,
			permissionMode: 'full',
			// The host adds the agent's directory and environment: this record may lack some.
			shell: { goalVerify: true },
			// The host's own limit ends the check, so its answer has to have time to come back.
			timeoutMs: timeoutMs + HOST_ANSWER_GRACE_MS,
			signal,
		});
		if (signal.aborted || ran.status === 'stopped') return null;
		if (ran.status !== 'completed') return couldNotRun(ran.error);
		if (!ran.shell) return couldNotRun('The host did not say how the command ended.');
		const { exitCode, stdout, stderr, timedOut } = ran.shell;
		output = [stdout.trimEnd(), stderr].filter(Boolean).join('\n');
		if (timedOut) return toResult({ status: 'timeout', exitCode: null });
		return toResult({ status: exitCode === 0 ? 'passed' : 'failed', exitCode });
	}

	// Never this process's own directory in place of one the agent does not have.
	if (!cwd) return couldNotRun('The agent has no working directory to run in.');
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
		remoteArgs: remoteSupervisorArgs(command, marker),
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
	const run = (spawn: ShellSpawn) =>
		runShellSpawn(spawn, {
			timeoutMs,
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
				while (output.length > 2 * MAX_RETAINED_OUTPUT_CHARS) {
					const cut = cutPoint(output);
					collectComparedLines(comparedLines, output.slice(0, cut));
					output = output.slice(cut);
				}
			},
		});

	let outcome: ShellCommandOutcome;
	if (isWindows() && !target.sshRemote) {
		outcome = await run(windowsJobSpawn(target, command, marker));
		// No job object here: run it without one rather than not at all.
		if (
			outcome.ended === 'error' ||
			(outcome.exitCode === WINDOWS_NOT_RUN_EXIT && printedMarker(output, marker))
		) {
			logger.warn('Verify command runs without a job object', LOG_CONTEXT, { id });
			output = '';
			comparedLines.clear();
			outcome = await run(target);
		}
	} else {
		outcome = await run(target);
	}

	// A check that starts a server and forgets it would leave one per iteration.
	// Windows and SSH commands clean up after themselves (supervised-command.ts).
	if (outcome.ended === 'exit' && pid && !isWindows() && !target.sshRemote) {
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
			if (
				target.sshRemote &&
				outcome.exitCode === REMOTE_EXIT_255_STAND_IN &&
				printedMarker(output, marker)
			) {
				output = output.replace(marker, '').trimEnd();
				return toResult({ status: 'failed', exitCode: SSH_CONNECTION_FAILED_EXIT_CODE });
			}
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
