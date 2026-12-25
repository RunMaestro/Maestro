/**
 * A shell command a host runs for one of its agents: a chat command (`!npm test`) and a Cue shell
 * command, asked for by the machine that shows the agent. Both host kinds run one through here.
 *
 * It is the host's own process, on a pipe (as a command over `ssh -T` was), so it goes on while the
 * machine that asked sleeps or its link is down.
 */

import { spawn, type ChildProcess } from 'child_process';
import * as os from 'os';
import { BoundedRingBuffer } from '../../boundedRingBuffer';
import { expandTilde } from '../../pathUtils';
import { isWindows } from '../../platformDetection';
import { QUERY_SOURCE_ENV_VAR, type QuerySource } from '../../querySource';
import { liftedSendRefusal } from '../agents/lift-pointer';
import { sshRecordOf } from '../agents/rules';
import type { AgentRunShell } from '../client/agent-run';
import type { ClientResult, ConsultAnswer } from '../client/types';
import { killQuiet } from '../control/process-tree';
import {
	BACKGROUND_STOP_GRACE_MS,
	markProcessGroupLeader,
	stopProcess,
} from '../control/termination';
import { unusableCwdReason } from '../launch/cwd';
import { buildPtyTerminalEnv, filterServerProcessEnv, isServerModeActive } from '../launch/env';
import type { AgentRecord } from '../store/records';
import type { RegisteredTurn } from './processes';
import { fail, ok } from './result';

/** After a stop, how long the output of a process that has exited may keep the run open. */
const CLOSE_AFTER_STOP_MS = 1_000;

export interface ShellProcessOptions {
	command: string;
	cwd: string;
	/** `bash`: `bash -c`, as Cue's shell mode runs over SSH. `login`: the person's own login shell. */
	shell: 'bash' | 'login';
	/** The host's own shell variables, from its settings. */
	hostEnv?: Record<string, string>;
	/** What the machine that asked adds. Wins over `hostEnv`. */
	env?: Record<string, string>;
	querySource?: QuerySource;
	onOutput(text: string, stream: 'stdout' | 'stderr'): void;
}

export interface ShellProcessEnd {
	/** Null when a signal ended it, or it never started (`error`). */
	exitCode: number | null;
	/** Why it could not be started. */
	error?: string;
}

export interface ShellProcess {
	child: ChildProcess;
	/** The command line as it was spawned, for a process list. */
	file: string;
	args: string[];
	/** Settles once the command and its output have ended. Never rejects. */
	done: Promise<ShellProcessEnd>;
	/** What the process registry stops it with. */
	turn: RegisteredTurn;
	/** End it and everything it started at once (the card's Stop). */
	kill(): void;
}

/** The environment of a shell command: the host's terminal environment, then the asker's variables. */
function shellProcessEnv(options: ShellProcessOptions): NodeJS.ProcessEnv {
	const own = buildPtyTerminalEnv(options.hostEnv);
	const env = isServerModeActive() ? filterServerProcessEnv(own) : own;
	for (const key of Object.keys(options.hostEnv ?? {})) env[key] = own[key];
	return {
		...env,
		...options.env,
		...(options.querySource ? { [QUERY_SOURCE_ENV_VAR]: options.querySource } : {}),
	};
}

function shellInvocation(options: ShellProcessOptions): {
	file: string;
	args: string[];
	shell?: boolean;
} {
	if (options.shell === 'bash') return { file: 'bash', args: ['-c', options.command] };
	if (isWindows()) return { file: options.command, args: [], shell: true };
	const file = process.env.SHELL || os.userInfo().shell || '/bin/sh';
	return { file, args: ['-lc', options.command] };
}

export function startShellProcess(options: ShellProcessOptions): ShellProcess {
	const { file, args, shell } = shellInvocation(options);
	// Its own process group, so what it leaves in the background can be ended after it has exited.
	const leadsGroup = !isWindows();
	const child = spawn(file, args, {
		cwd: options.cwd,
		env: shellProcessEnv(options),
		stdio: ['ignore', 'pipe', 'pipe'],
		windowsHide: true,
		...(leadsGroup ? { detached: true } : {}),
		...(shell ? { shell } : {}),
	});
	if (leadsGroup && child.pid) markProcessGroupLeader(child);
	for (const stream of ['stdout', 'stderr'] as const) {
		child[stream]?.setEncoding('utf8');
		child[stream]?.on('data', (text: string) => options.onOutput(text, stream));
	}

	let stopping = false;
	let exited: ShellProcessEnd | undefined;
	let settle: (end: ShellProcessEnd) => void = () => {};
	const done = new Promise<ShellProcessEnd>((resolve) => {
		settle = resolve;
		child.on('error', (error) => {
			// A signal that could not be sent is an `error` too; only a failed start has no pid.
			if (child.pid === undefined) resolve({ exitCode: null, error: error.message });
		});
		child.once('exit', (exitCode) => {
			exited = { exitCode };
			if (stopping) settleWithoutClose(exited);
		});
		child.once('close', (exitCode) => resolve({ exitCode }));
	});
	/** Something it started may hold its pipes open; a stopped run does not wait for that. */
	function settleWithoutClose(end: ShellProcessEnd): void {
		setTimeout(() => {
			settle(end);
			child.stdout?.destroy();
			child.stderr?.destroy();
		}, CLOSE_AFTER_STOP_MS).unref();
	}
	const stop = (from: 'terminate' | 'kill', immediate = false): void => {
		const first = !stopping;
		stopping = true;
		if (exited) {
			// The shell is gone and what it left in the background (`server &`) keeps the run open.
			// `stopProcess()` leaves a child that ended before the stop alone, so end its group here.
			// Windows has no group to signal: there the run ends and the leftover goes on.
			if (!first) return;
			if (leadsGroup && child.pid) killQuiet(-child.pid, 'SIGKILL');
			settleWithoutClose(exited);
			return;
		}
		stopProcess(
			{ child },
			{ from, graceMs: BACKGROUND_STOP_GRACE_MS, immediate, label: 'shell command' }
		);
	};
	return {
		child,
		file,
		args,
		done,
		turn: {
			done,
			interrupt: () => stop('terminate'),
			terminate: () => stop('terminate'),
			terminateNow: () => stop('kill', true),
		},
		kill: () => stop('kill'),
	};
}

/** What a shell command reads of the agent it runs for. */
type ShellAgent = Pick<AgentRecord, 'name' | 'cwd' | 'liftedTo'> & {
	sessionSshRemoteConfig?: unknown;
};

/** Why this host cannot run a shell command for `agent`, or undefined when it can. */
export function shellRunRefusal(agent: ShellAgent): string | undefined {
	const moved = liftedSendRefusal(agent);
	if (moved) return moved;
	return sshRecordOf(agent.sessionSshRemoteConfig)?.enabled === true
		? `${agent.name || 'The agent'} runs over SSH from its host, which cannot run a shell command there for another machine.`
		: undefined;
}

/** One `agent-run` ask that is a shell command (`AgentRunRequest.shell`). */
export interface ShellAsk {
	command: string;
	shell: AgentRunShell;
	querySource?: QuerySource;
}

/**
 * Run a shell command another machine asked for, to its end. `signal` stops it; when it aborts for
 * the ask's timeout (`TimeoutError`), the output so far is still the answer.
 */
export async function runShellAsk(
	ask: ShellAsk,
	agent: ShellAgent,
	signal: AbortSignal,
	onStarted: (running: ShellProcess, output: Record<'stdout' | 'stderr', BoundedRingBuffer>) => void
): Promise<ClientResult<ConsultAnswer>> {
	const method = 'consults.ask' as const;
	const refused = shellRunRefusal(agent);
	if (refused) return fail(method, 'invalid', refused);
	const cwd = expandTilde(ask.shell.cwd ?? agent.cwd ?? '');
	// Never the host process's own directory in place of one the agent does not have.
	if (!cwd) return fail(method, 'invalid', 'The agent has no working directory to run in.');
	const unusable = unusableCwdReason(cwd);
	if (unusable) return fail(method, 'invalid', unusable);
	if (signal.aborted) return fail(method, 'rejected', 'The run was stopped before it started.');

	const output = { stdout: new BoundedRingBuffer(), stderr: new BoundedRingBuffer() };
	const running = startShellProcess({
		command: ask.command,
		cwd,
		shell: 'bash',
		env: ask.shell.env,
		querySource: ask.querySource,
		onOutput: (text, stream) => output[stream].append(text),
	});
	const stop = (): void => running.turn.terminate();
	signal.addEventListener('abort', stop, { once: true });
	onStarted(running, output);
	const { exitCode, error } = await running.done;
	signal.removeEventListener('abort', stop);

	if (error) return fail(method, 'invalid', `Could not start the shell: ${error}`);
	const timedOut = signal.aborted && (signal.reason as Error | undefined)?.name === 'TimeoutError';
	if (signal.aborted && !timedOut) return fail(method, 'rejected', 'The run was stopped.');
	return ok({
		answer: '',
		...(agent.name ? { agentName: agent.name } : {}),
		shell: {
			exitCode,
			stdout: output.stdout.toString(),
			stderr: output.stderr.toString(),
			...(timedOut ? { timedOut: true as const } : {}),
		},
	});
}
