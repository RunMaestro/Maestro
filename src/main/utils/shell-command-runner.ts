/**
 * Run one shell command string, on this machine or on an agent's SSH host.
 *
 * Shared by Cue's shell actions (`cue-shell-executor.ts`) and the goal-run
 * verify command (`goal-verify-runner.ts`). It owns the parts that are easy to
 * get wrong twice: an SSH agent whose remote cannot be resolved must fail
 * instead of running here, a timeout must not be mistaken for a natural exit,
 * and an SSH exit has to reach the reachability tracker.
 *
 * It holds no policy. The caller supplies the environment, decides how a
 * process is killed, and collects the output.
 */

import { spawn, type ChildProcess } from 'child_process';
import type { AgentSshRemoteConfig, SshRemoteConfig } from '../../shared/types';
import { noteSshExit } from '../ssh-reachability';
import {
	sshUnresolvedRemoteMessage,
	wrapSpawnWithSsh,
	type SshSpawnWrapResult,
} from './ssh-spawn-wrapper';
import type { SshRemoteSettingsStore } from './ssh-remote-resolver';

/** A command resolved to something `child_process.spawn` can start. */
export interface ShellSpawn {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	/** True for a local command, which the user's shell parses. */
	shell: boolean;
	/** Launch script written to ssh's stdin, when the caller asked for one. */
	stdinScript?: string;
	/** The host the command runs on; null when it runs here. */
	sshRemote: SshRemoteConfig | null;
}

export interface ResolveShellSpawnOptions {
	command: string;
	/** Working directory, on the host the command runs on. */
	cwd: string;
	/** Environment for a local run. Not called for an SSH run. */
	localEnv: () => Promise<NodeJS.ProcessEnv>;
	sshConfig?: AgentSshRemoteConfig;
	sshStore?: SshRemoteSettingsStore;
	/** Environment the local `ssh` process starts with. Default: this process's own. */
	sshClientEnv?: NodeJS.ProcessEnv;
	/** Environment exported on the remote host. */
	remoteEnv?: Record<string, string>;
	/**
	 * Launch over ssh's stdin instead of its command line, which is what lets a
	 * caller record the remote pid and stop the remote process later.
	 */
	sshViaStdin?: boolean;
	/** Arguments for the remote `bash`. Default: `-c <command>`. */
	remoteArgs?: string[];
}

export type ResolvedShellSpawn =
	| { ok: true; spawn: ShellSpawn }
	| { ok: false; message: string; /** Set when building the ssh command threw. */ error?: unknown };

/** Work out where and how a shell command runs. Never throws for SSH problems. */
export async function resolveShellSpawn(
	options: ResolveShellSpawnOptions
): Promise<ResolvedShellSpawn> {
	const { command, cwd, sshConfig, sshStore } = options;

	if (sshConfig?.enabled && sshStore) {
		// The command string goes over as `bash -c <cmd>` so the remote shell still
		// parses pipes, quotes and globs, mirroring local `shell: true`.
		let wrapped: SshSpawnWrapResult;
		try {
			wrapped = await wrapSpawnWithSsh(
				{
					command: 'bash',
					args: options.remoteArgs ?? ['-c', command],
					cwd,
					...(options.remoteEnv && { customEnvVars: options.remoteEnv }),
					...(options.sshViaStdin && { launchViaStdinScript: true }),
				},
				sshConfig,
				sshStore
			);
		} catch (error) {
			return {
				ok: false,
				message: `SSH wrap error: ${error instanceof Error ? error.message : String(error)}`,
				error,
			};
		}
		// A missing or disabled remote comes back unwrapped. Running it locally
		// would execute the user's command on this machine in a cwd that is a
		// REMOTE path, so fail instead.
		if (!wrapped.sshRemoteUsed) {
			return { ok: false, message: sshUnresolvedRemoteMessage(sshConfig) };
		}
		return {
			ok: true,
			spawn: {
				command: wrapped.command,
				args: wrapped.args,
				cwd: wrapped.cwd,
				env: { ...(options.sshClientEnv ?? process.env), ...(wrapped.customEnvVars || {}) },
				shell: false,
				stdinScript: wrapped.sshStdinScript,
				sshRemote: wrapped.sshRemoteUsed,
			},
		};
	}

	return {
		ok: true,
		spawn: {
			command,
			args: [],
			cwd,
			env: await options.localEnv(),
			shell: true,
			sshRemote: null,
		},
	};
}

export interface RunShellSpawnOptions {
	/** Kill the command after this long. 0 = no limit. */
	timeoutMs: number;
	/**
	 * Stop the process, for a timeout or a cancel. A returned handle (a pending
	 * SIGKILL) is disposed once the process is gone.
	 */
	kill: (child: ChildProcess) => { dispose(): void } | undefined | void;
	/** Called once the process is spawned, before any output. */
	onStart?: (child: ChildProcess) => void;
	/** Called just before a timeout kills the process. */
	onTimeout?: () => void;
	onOutput: (data: string, stream: 'stdout' | 'stderr') => void;
	/** Cancels the command. */
	signal?: AbortSignal;
	/** Start the command in its own process group (POSIX), so `kill` can reach all of it. */
	detached?: boolean;
	/**
	 * How long to wait, once the command itself is gone, for its output streams to
	 * close. A process it left running in the background holds them open, and
	 * without a limit the command never counts as finished. Default: no limit.
	 */
	streamGraceMs?: number;
}

export interface ShellCommandOutcome {
	ended: 'exit' | 'timeout' | 'cancelled' | 'error';
	exitCode: number | null;
	/** Signal that ended the process, when one did. */
	exitSignal: NodeJS.Signals | null;
	/** Set when `ended` is `error`: the process could not start or reported an error. */
	error?: unknown;
	/** `spawn` when `spawn()` itself threw, `process` for a later `error` event. */
	errorPhase?: 'spawn' | 'process';
	/** True once the operating system had started the process, however it then ended. */
	started: boolean;
	/** True when the command ended while something it started still held its output open. */
	leftProcessesRunning: boolean;
}

/** Start a resolved command and wait for it. Never rejects. */
export function runShellSpawn(
	target: ShellSpawn,
	options: RunShellSpawnOptions
): Promise<ShellCommandOutcome> {
	const { timeoutMs, signal, streamGraceMs } = options;
	const nothing = {
		exitCode: null,
		exitSignal: null,
		started: false,
		leftProcessesRunning: false,
	};

	if (signal?.aborted) return Promise.resolve({ ...nothing, ended: 'cancelled' });

	return new Promise((resolve) => {
		let child: ChildProcess;
		try {
			child = spawn(target.command, target.args, {
				cwd: target.cwd,
				env: target.env,
				// Local: the user's shell resolves PATH and handles quoting, pipes and
				// globs. SSH: the remote bash already parses the command, and the
				// outer spawn just invokes `ssh`.
				shell: target.shell,
				stdio: [target.stdinScript === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
				...(options.detached && { detached: true }),
				// The app has no console, so Windows would open one for every command.
				windowsHide: true,
			});
		} catch (error) {
			resolve({ ...nothing, ended: 'error', error, errorPhase: 'spawn' });
			return;
		}

		let settled = false;
		// A flag rather than swapped listeners. Swapping races with a queued
		// 'close' event: Node timers fire in the timers phase before the I/O phase,
		// so a child that exits naturally at nearly the same instant as the timeout
		// can have its 'close' event re-routed to the new handler, falsely
		// reporting a timeout.
		let killedFor: 'timeout' | 'cancelled' | undefined;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		let stopHandle: { dispose(): void } | undefined;
		let started = false;
		let graceTimer: ReturnType<typeof setTimeout> | undefined;

		const finish = (outcome: ShellCommandOutcome) => {
			if (settled) return;
			settled = true;
			if (timeoutTimer) clearTimeout(timeoutTimer);
			stopHandle?.dispose();
			if (graceTimer) clearTimeout(graceTimer);
			signal?.removeEventListener('abort', onAbort);
			resolve(outcome);
		};

		const finishExit = (
			exitCode: number | null,
			exitSignal: NodeJS.Signals | null,
			leftProcessesRunning = false
		) => {
			if (settled) return;
			// Our own kill says nothing about the host.
			if (target.sshRemote && !killedFor) noteSshExit(target.sshRemote.id, exitCode);
			finish({ ended: killedFor ?? 'exit', exitCode, exitSignal, started, leftProcessesRunning });
		};

		const stop = (reason: 'timeout' | 'cancelled') => {
			if (settled || killedFor) return;
			killedFor = reason;
			if (reason === 'timeout') options.onTimeout?.();
			stopHandle = options.kill(child) ?? undefined;
		};
		const onAbort = () => stop('cancelled');

		child.once('spawn', () => {
			started = true;
		});
		options.onStart?.(child);

		child.stdout?.setEncoding('utf8');
		child.stdout?.on('data', (data: string) => options.onOutput(data, 'stdout'));
		child.stderr?.setEncoding('utf8');
		child.stderr?.on('data', (data: string) => options.onOutput(data, 'stderr'));

		child.on('close', (code, exitSignal) => finishExit(code, exitSignal ?? null));
		if (streamGraceMs !== undefined) {
			child.on('exit', (code, exitSignal) => {
				// The command is done; only its output is still open. It cannot time out now.
				if (timeoutTimer) clearTimeout(timeoutTimer);
				graceTimer = setTimeout(() => {
					child.stdout?.destroy();
					child.stderr?.destroy();
					finishExit(code, exitSignal, true);
				}, streamGraceMs);
			});
		}
		child.on('error', (error) => {
			// While being killed the process may emit 'error' before 'close'. Let
			// 'close' settle it, so the run reports why it was killed.
			if (killedFor) return;
			finish({ ...nothing, started, ended: 'error', error, errorPhase: 'process' });
		});

		if (target.stdinScript !== undefined) {
			// EPIPE when ssh fails to connect; the exit code reports that.
			child.stdin?.on('error', () => {});
			child.stdin?.end(target.stdinScript);
		}

		signal?.addEventListener('abort', onAbort, { once: true });
		if (timeoutMs > 0) timeoutTimer = setTimeout(() => stop('timeout'), timeoutMs);
	});
}
