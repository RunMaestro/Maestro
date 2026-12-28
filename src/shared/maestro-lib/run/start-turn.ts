// src/shared/maestro-lib/run/start-turn.ts

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'node:string_decoder';

import type { AgentOutputParser, ParsedEvent } from '../parsers/agent-output-parser';
import { createOutputParser } from '../parsers/parser-factory';
import { BufferedLineReader } from '../streaming/buffered-line-reader';
import {
	markProcessGroupLeader,
	stopProcess,
	trackProcessTree,
	type StopHandle,
	type StopStage,
} from '../control/termination';
import type { AgentLaunchPlan } from '../launch/launch-plan';
import type { PromptDelivery } from '../launch/prompt-delivery';
import { logger } from '../host';
import { quoteCommandForCmdShell, windowsShellReason } from '../launch/windows-command';
import { escapeCmdArgs } from '../launch/windows-shell-escape';
import { isWindows } from '../../platformDetection';
import { ensureFolderTrust, folderTrustEnv } from '../launch/folder-trust';

/**
 * A sensible cap on one buffered stdout line, for a caller that wants one.
 * `startTurn` itself buffers without limit unless told otherwise.
 */
export const DEFAULT_MAX_LINE_LENGTH = 1024 * 1024;

/** How much stdout is kept for exit classification; providers only pattern-match it. */
export const DEFAULT_STDOUT_TAIL_LIMIT = 256 * 1024;

/**
 * A sensible cap on the stderr kept for exit classification, for a caller that
 * wants one. `startTurn` itself keeps all of it unless told otherwise.
 */
export const DEFAULT_STDERR_TAIL_LIMIT = 256 * 1024;

/** Exactly what to start: the last word after planning and any SSH or wrapper step. */
export interface TurnProcessSpec {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	/**
	 * Written to the child's stdin, which is then closed: a prompt the launch
	 * plan chose to deliver over stdin, or the script an SSH remote runs.
	 */
	stdin?: string;
	/** Private local artifact, created exclusively at the sink and removed after the reader closes. */
	promptArtifact?: Extract<PromptDelivery, { via: 'file' }>['artifact'];
	/**
	 * Run the command through a shell: `true` for the platform default, or the
	 * shell's path. Needed on Windows for a bare `.exe` name (PATH resolution),
	 * a `.cmd` / `.bat` shim, or a shebang script; `applyWindowsShellRules`
	 * sets it, with the command and args prepared for that shell.
	 */
	shell?: boolean | string;
	/**
	 * A bidirectional protocol process (`grokAcpProcessSpec`). Only its protocol driver
	 * may start it: open stdin, no prompt bytes, no output-only parser.
	 */
	transport?: 'acp-stdio';
}

export interface WindowsShellRulesOptions {
	/** Defaults to the real host. Injected by tests. */
	isWindowsHost?: boolean;
}

/**
 * Prepare a spec for a command Windows can only start through a shell, by the
 * same rules the desktop's ChildProcessSpawner applies: a `.cmd` / `.bat`
 * shim (Node refuses it without a shell, `spawn EINVAL`), a bare `.exe` name,
 * or a shebang script turns the cmd.exe shell on, every argument is escaped
 * with `escapeCmdArgs()`, and a command path with spaces is quoted.
 *
 * Returns the spec unchanged off Windows, for a command that starts directly,
 * and for a spec that already names its `shell`: that caller has prepared the
 * command line itself. So applying it twice changes nothing.
 *
 * It does not move the prompt. cmd.exe cannot carry a line break, a `%NAME%`
 * pair or `^` in an argument (`cmdShellArgProblem()`), so a prompt bound for a shell
 * launch belongs on stdin; `planSessionTurn` arranges that.
 */
export function applyWindowsShellRules(
	spec: TurnProcessSpec,
	options: WindowsShellRulesOptions = {}
): TurnProcessSpec {
	if (spec.shell !== undefined) return spec;
	if (!(options.isWindowsHost ?? isWindows())) return spec;
	if (windowsShellReason(spec.command).reason === null) return spec;
	return {
		...spec,
		command: quoteCommandForCmdShell(spec.command),
		args: escapeCmdArgs(spec.args),
		shell: true,
	};
}

/** A launch plan for this machine: the one kind that carries a full environment. */
export type LocalLaunchPlan = Extract<AgentLaunchPlan, { env: NodeJS.ProcessEnv }>;

/**
 * The process spec for a LOCAL launch plan, ready to start on this host: on
 * Windows a command that needs a shell gets one (`applyWindowsShellRules`). A
 * remote plan describes the remote invocation, so it goes through the SSH
 * wrapper first and the caller builds the spec from what that returns.
 */
export function turnProcessSpecFromPlan(
	plan: LocalLaunchPlan,
	options: WindowsShellRulesOptions = {}
): TurnProcessSpec {
	return applyWindowsShellRules(
		{
			command: plan.command,
			args: plan.args,
			cwd: plan.cwd,
			env: plan.env,
			stdin: plan.stdin,
			...(plan.prompt.via === 'file' ? { promptArtifact: { ...plan.prompt.artifact } } : {}),
		},
		options
	);
}

/**
 * What the caller hears while the turn runs. Every handler for a given chunk
 * has returned before the next chunk is read, and every handler has returned
 * before `done` resolves, so a caller that settles on `done` has seen it all.
 */
export interface TurnHandlers {
	/** The process was started. Fires once, before any output. */
	onStarted?(pid: number | undefined): void;
	/** Each stdout chunk as it arrived, before it is split into lines. */
	onStdout?(text: string): void;
	onStderr?(text: string): void;
	/** Original pipe bytes, before UTF-8 decoding. Opts that pipe out of setEncoding. */
	onStdoutBytes?(chunk: Uint8Array): void;
	onStderrBytes?(chunk: Uint8Array): void;
	/** Synchronous invalidation before signals reach the process. Must not throw or stop again. */
	onStopRequested?(): void;
	/** Each complete stdout line, including an unterminated last one at exit. */
	onLine?(line: string): void;
	/** Each line the provider's parser understood. */
	onEvent?(event: ParsedEvent, line: string): void;
	/**
	 * Output was discarded because no complete line arrived within
	 * `maxLineLength`. Dropping is silent data loss otherwise.
	 */
	onOversizedLine?(droppedBytes: number): void;
	/**
	 * The child's stdin failed. EPIPE is the common one: a prompt written to a
	 * process that has already gone. It is reported here and never thrown; the
	 * exit that follows says what happened to the turn.
	 */
	onStdinError?(error: Error): void;
}

export interface StartTurnOptions {
	/**
	 * The provider whose parser reads the stream. Each turn gets its OWN parser
	 * instance: parsers keep per-stream state, and two turns of one provider
	 * sharing an instance would read each other's. Omit for output that is not
	 * parsed.
	 */
	agentId?: string;
	/**
	 * The parser to read the stream with, for a caller that built it before
	 * starting (to fail fast on an unknown provider). Wins over `agentId`.
	 */
	parser?: AgentOutputParser;
	/** How long each stop stage gets before the next one runs. */
	stopGraceMs: number;
	/**
	 * Observe POSIX descendants throughout the turn so cancellation after the
	 * parent exits can still stop recorded tools holding its pipes. Not a strict
	 * containment guarantee: unobserved descendants and Windows need host support.
	 */
	trackDescendants?: boolean;
	/** Aborting this stops the turn, from `terminate`. */
	signal?: AbortSignal;
	/**
	 * What the child gets for stdin when there is nothing to write. `pipe`
	 * opens one and closes it at once; `ignore` gives it the null device, for a
	 * CLI that announces it is waiting on stdin before it notices the close.
	 */
	emptyStdin?: 'pipe' | 'ignore';
	/**
	 * Leave stdin open after writing (or with nothing written), for a process
	 * the caller keeps talking to through `TurnHandle.child.stdin`: an
	 * interactive agent that reads its prompts as they come.
	 */
	keepStdinOpen?: boolean;
	/**
	 * Longest partial line held before it is dropped, to bound memory against
	 * a stream that never ends a line. No limit when omitted.
	 */
	maxLineLength?: number;
	/**
	 * How much of stdout `TurnExit.stdoutText` keeps: the most recent
	 * characters. `0` keeps none, for a caller that reads the stream through
	 * its handlers and holds its own copy.
	 */
	stdoutTailLimit?: number;
	/**
	 * How much of stderr `TurnExit.stderrText` keeps: the most recent
	 * characters. No limit when omitted, because a caller may show the text as
	 * its error message. `0` keeps none.
	 */
	stderrTailLimit?: number;
	/**
	 * POSIX only: start the process as the leader of its own process group, so
	 * a stop also ends a tool the agent started just before it exited. Such a
	 * tool is reparented the moment the agent dies, so the descendant record
	 * cannot find it; the group can (#1689).
	 *
	 * The process also leaves the host's terminal session: Ctrl+C and a closed
	 * terminal no longer reach it. Turn this on only for a host with no
	 * terminal (the desktop app), or one that forwards those itself. Ignored on
	 * Windows, where `taskkill /t` already ends the whole tree.
	 */
	processGroup?: boolean;
	sessionId?: string;
	label?: string;
}

/** What is known about the turn once its process is gone. */
export interface TurnExit {
	/** Null when a signal ended the process, or when it never started. */
	exitCode: number | null;
	/** The signal that ended the process, as the OS reported it. */
	signal: NodeJS.Signals | null;
	/** A stop was requested through the handle or the abort signal. */
	interrupted: boolean;
	/** All of stderr, or its tail when `stderrTailLimit` is set. */
	stderrText: string;
	/** A bounded tail of stdout. */
	stdoutText: string;
	/** Bytes discarded because no complete line arrived within `maxLineLength`. */
	droppedOutputBytes: number;
	/** Set when the process could not be started. */
	spawnError?: Error;
	/**
	 * Set when writing the prompt to stdin failed, most often EPIPE from a
	 * process that closed its end before reading it. The agent never got the
	 * whole prompt, so the turn is not a success whatever its exit code says.
	 */
	stdinError?: Error;
}

export interface TurnHandle {
	readonly pid: number | undefined;
	/**
	 * The process itself, for a caller that tracks its runs by handle (a process
	 * registry). Stop it through this object's methods, not through the child.
	 */
	readonly child: ChildProcess;
	/** The parser reading this turn's stream, if any. */
	readonly parser: AgentOutputParser | null;
	/** Stop the way a user does: interrupt, then terminate, then kill the tree. */
	interrupt(): void;
	/** Stop without the interrupt stage: a timeout, a closed tab, an aborted run. */
	terminate(): void;
	/**
	 * Stop at once, for a host that is about to exit. Runs every stage with no
	 * grace period; `blocking` also waits for `taskkill` on Windows.
	 */
	terminateNow(options?: { blocking?: boolean }): void;
	stopRequested(): boolean;
	readonly done: Promise<TurnExit>;
}

/** `current + chunk`, cut to its last `limit` characters. No cut when `limit` is undefined. */
function appendBoundedTail(current: string, chunk: string, limit: number | undefined): string {
	if (limit === 0) return '';
	const combined = current + chunk;
	if (limit === undefined || combined.length <= limit) return combined;
	return combined.slice(combined.length - limit);
}

/** Only the native spawn call can establish this synchronous nonstart proof.
 * Exceptions after spawn remain uncertain even if no handle reaches the caller. */
export class TurnNotStartedError extends Error {
	readonly cause: unknown;
	constructor(error: unknown) {
		super(error instanceof Error ? error.message : String(error));
		this.name = 'TurnNotStartedError';
		this.cause = error;
	}
}

/**
 * Start one agent turn and stream it.
 *
 * This is the part every launcher used to write for itself: start the process,
 * deliver the prompt, decode and frame stdout, parse each line, stop on
 * request, and report how the process ended. It decides nothing about whether
 * the turn SUCCEEDED; the caller resolves that from `TurnExit` with its own
 * policy (`resolveTurnOutcome`), and keeps its own timeouts.
 *
 * Throws when the process cannot even be created (a bad option). A command
 * that does not exist is reported through `done` as `spawnError`, since the OS
 * only says so after `spawn` has returned.
 */
export function startTurn(
	spec: TurnProcessSpec,
	handlers: TurnHandlers,
	options: StartTurnOptions
): TurnHandle {
	// A routed ACP process started as a one-shot turn would get a closed stdin and an
	// output-only parser: a parallel run that silently drops its interactions.
	if (
		spec.transport === 'acp-stdio' &&
		(!options.keepStdinOpen ||
			spec.stdin !== undefined ||
			spec.promptArtifact ||
			options.parser ||
			options.agentId)
	) {
		throw new Error('An ACP process can only be started by its protocol driver.');
	}
	const artifact = spec.promptArtifact;
	let artifactFd: number | undefined;
	const removeArtifact = (): void => {
		if (!artifact || artifactFd === undefined) return;
		try {
			const ownedArtifact = fs.fstatSync(artifactFd);
			const current = fs.lstatSync(artifact.path);
			if (current.dev !== ownedArtifact.dev || current.ino !== ownedArtifact.ino) {
				logger.warn('Prompt artifact changed ownership; cleanup skipped.', 'startTurn');
				return;
			}
			fs.unlinkSync(artifact.path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				// OS errors include the private path. Never forward them to logs.
				logger.warn('Could not remove an owned prompt artifact.', 'startTurn');
			}
		} finally {
			try {
				fs.closeSync(artifactFd);
			} catch {
				logger.warn('Could not close an owned prompt artifact.', 'startTurn');
			}
			artifactFd = undefined;
		}
	};
	// Every local agent spawn passes here, so this is where every provider gets
	// its folder trusted: a trust file (Qwen Code, Antigravity) or an env var
	// (Gemini CLI, Copilot CLI). See folder-trust.ts.
	const trustNames = [options.agentId, options.label];
	const env: NodeJS.ProcessEnv = {
		...spec.env,
		...folderTrustEnv(trustNames, spec.command, spec.args),
	};
	ensureFolderTrust({
		names: trustNames,
		command: spec.command,
		args: spec.args,
		cwd: spec.cwd,
		env,
	});
	const hasStdin = spec.stdin !== undefined && spec.stdin !== '';
	const stdinMode = hasStdin ? 'pipe' : (options.emptyStdin ?? 'pipe');

	const processGroup = options.processGroup === true && !isWindows();

	// Construct the parser before owning a file or child, so a constructor
	// failure cannot leave either without a settlement handler.
	const parser = options.parser ?? (options.agentId ? createOutputParser(options.agentId) : null);
	let child: ChildProcess;
	try {
		if (artifact) {
			if (
				artifact.owner !== 'local' ||
				!path.isAbsolute(artifact.path) ||
				artifact.path.includes('\0') ||
				artifact.encoding !== 'utf8' ||
				artifact.mode !== 0o600 ||
				artifact.flag !== 'wx' ||
				artifact.cleanup !== 'turn' ||
				typeof artifact.content !== 'string' ||
				spec.stdin !== undefined
			) {
				throw new Error('Prompt-file delivery requires an exclusive local artifact without stdin.');
			}
			if (options.signal?.aborted)
				throw new Error('Prompt-file launch was cancelled before spawn.');
			try {
				// Register ownership immediately after exclusive creation. Retain
				// the descriptor until cleanup can compare its inode with the path;
				// a failed write, collision or replacement must not delete another file.
				artifactFd = fs.openSync(artifact.path, artifact.flag, artifact.mode);
				fs.writeFileSync(artifactFd, artifact.content, artifact.encoding);
			} catch {
				throw new Error('Could not prepare the private prompt artifact.');
			}
		}
		if (artifact && options.signal?.aborted) {
			throw new Error('Prompt-file launch was cancelled before spawn.');
		}
		try {
			child = spawn(spec.command, spec.args, {
				cwd: spec.cwd,
				env,
				shell: spec.shell ?? false,
				stdio: [stdinMode, 'pipe', 'pipe'],
				// On POSIX `detached` makes the child a session and group leader. It is
				// not unref'd: the host still waits for it and reads its pipes. Left
				// out entirely otherwise, so an ordinary spawn is unchanged.
				...(processGroup ? { detached: true } : {}),
			});
		} catch (error) {
			throw new TurnNotStartedError(error);
		}
	} catch (error) {
		removeArtifact();
		throw error;
	}
	if (processGroup && child.pid) markProcessGroupLeader(child);
	const finishTracking = options.trackDescendants ? trackProcessTree(child) : undefined;

	const tailLimit = options.stdoutTailLimit ?? DEFAULT_STDOUT_TAIL_LIMIT;

	let droppedOutputBytes = 0;
	const lineReader = new BufferedLineReader({
		maxBufferLength: options.maxLineLength,
		onOversized: (dropped) => {
			droppedOutputBytes += dropped;
			handlers.onOversizedLine?.(dropped);
		},
	});

	let stdoutText = '';
	let stderrText = '';
	let stdinError: Error | undefined;
	let stopWasRequested = false;
	let settled = false;
	let stopLadder: StopHandle | undefined;

	const stop = (from: StopStage, extra: { immediate?: boolean; blocking?: boolean } = {}): void => {
		if (settled) return;
		stopLadder = stopProcess(
			{ child },
			{
				from,
				graceMs: options.stopGraceMs,
				onStopRequested: () => {
					stopWasRequested = true;
					handlers.onStopRequested?.();
				},
				sessionId: options.sessionId,
				label: options.label,
				...extra,
			}
		);
	};

	const readLine = (line: string): void => {
		handlers.onLine?.(line);
		if (!parser || !handlers.onEvent) return;
		const event = parser.parseJsonLine(line);
		if (event) handlers.onEvent(event, line);
	};

	// A caller that takes only the raw stream (desktop chat, which frames it
	// itself) has no use for lines, so none are buffered for it.
	const framesLines = Boolean(handlers.onLine || handlers.onEvent);

	const onAbort = (): void => stop('terminate');

	const done = new Promise<TurnExit>((resolve) => {
		const settle = (exit: Pick<TurnExit, 'exitCode' | 'signal' | 'spawnError'>): void => {
			if (settled) return;
			settled = true;
			options.signal?.removeEventListener('abort', onAbort);
			// The ladder ends itself when the process exits. This covers a turn
			// that settles with no exit to hear: a process that never started.
			stopLadder?.dispose();
			const turnExit: TurnExit = {
				...exit,
				interrupted: stopWasRequested,
				stderrText,
				stdoutText,
				droppedOutputBytes,
				...(stdinError ? { stdinError } : {}),
			};
			const release = (): void => {
				removeArtifact();
				resolve(turnExit);
			};
			// Preserve normal stream draining, then join any pending ownership
			// observation/sweep before settling exactly once.
			if (finishTracking) void finishTracking().then(release);
			else release();
		};

		// Decode on the stream, not per chunk: a multibyte character split across
		// two reads would otherwise decode to replacement characters on both
		// sides of the boundary.
		const stdoutDecoder = handlers.onStdoutBytes ? new StringDecoder('utf8') : undefined;
		const stderrDecoder = handlers.onStderrBytes ? new StringDecoder('utf8') : undefined;
		if (!stdoutDecoder) child.stdout?.setEncoding('utf8');
		if (!stderrDecoder) child.stderr?.setEncoding('utf8');

		const readStdout = (text: string): void => {
			stdoutText = appendBoundedTail(stdoutText, text, tailLimit);
			handlers.onStdout?.(text);
			if (framesLines) for (const line of lineReader.push(text)) readLine(line);
		};

		const readStderr = (text: string): void => {
			stderrText = appendBoundedTail(stderrText, text, options.stderrTailLimit);
			handlers.onStderr?.(text);
		};
		child.stdout?.on('data', (chunk: Buffer | string) => {
			if (stdoutDecoder) {
				handlers.onStdoutBytes!(chunk as Buffer);
				const text = stdoutDecoder.write(chunk as Buffer);
				if (text) readStdout(text);
			} else readStdout(chunk as string);
		});
		child.stderr?.on('data', (chunk: Buffer | string) => {
			if (stderrDecoder) {
				handlers.onStderrBytes!(chunk as Buffer);
				const text = stderrDecoder.write(chunk as Buffer);
				if (text) readStderr(text);
			} else readStderr(chunk as string);
		});

		// `close`, not `exit`: it fires once the streams have ended, so every
		// line the process wrote has been read by the time the turn settles.
		child.on('close', (exitCode, signal) => {
			const stdoutEnd = stdoutDecoder?.end();
			const stderrEnd = stderrDecoder?.end();
			if (stdoutEnd) readStdout(stdoutEnd);
			if (stderrEnd) readStderr(stderrEnd);
			// The last line may have no trailing newline.
			const trailing = lineReader.flush();
			if (trailing) readLine(trailing);
			// Node reports each as a value or null. Anything else is "none".
			settle({ exitCode: exitCode ?? null, signal: signal ?? null });
		});

		child.on('error', (error) => {
			// A failed signal can emit `error` on a process that did start. Keep
			// ownership and drain its pipes; only a spawn failure releases here.
			if ((options.trackDescendants || artifact) && child.pid !== undefined) {
				stop('terminate');
				return;
			}
			settle({ exitCode: null, signal: null, spawnError: error });
		});
	});

	handlers.onStarted?.(child.pid);

	// A stream error with no listener is an uncaught exception, and it would
	// take the host down with it. The process closing its end of the pipe
	// before the prompt is written (EPIPE) is an ordinary way for a turn to
	// fail, and the exit that follows reports it.
	child.stdin?.on('error', (error) => handlers.onStdinError?.(error));

	// Only the prompt's own write counts against the turn. A later write by a
	// caller that keeps stdin open is that caller's to report.
	if (hasStdin) {
		child.stdin?.write(spec.stdin, (error) => {
			if (error) stdinError ??= error;
		});
	}
	if (!options.keepStdinOpen) child.stdin?.end();

	if (options.signal) {
		if (options.signal.aborted) onAbort();
		else options.signal.addEventListener('abort', onAbort, { once: true });
	}

	return {
		pid: child.pid,
		child,
		parser,
		interrupt: () => stop('interrupt'),
		terminate: () => stop('terminate'),
		terminateNow: ({ blocking = false } = {}) => stop('terminate', { immediate: true, blocking }),
		stopRequested: () => stopWasRequested,
		done,
	};
}
