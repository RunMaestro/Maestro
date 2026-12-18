// src/shared/maestro-lib/codex/app-server-turn.ts

/**
 * Headless `codex app-server` turn driver for `maestro-lib` (`runAgentTurn`).
 *
 * Mirrors the desktop `CodexAppServerSpawner` protocol lifecycle over `startTurn`:
 * - Spawns one `codex app-server` child per turn (local or over SSH via an stdin
 *   launch script written ahead of the JSON-RPC frames).
 * - Performs `initialize` -> `initialized` -> `thread/start` | `thread/resume`
 *   (`excludeTurns: true`) -> sandbox echo verification -> `turn/start`
 *   (defaulting `summary` to `'auto'` when unset so reasoning is emitted).
 * - Translates notifications back into `codex exec --json` lines via
 *   `CodexAppServerEventTranslator` and feeds them through `CodexOutputParser`
 *   and `TurnCapture`, so downstream streaming, usage, session IDs, and outcome
 *   resolution work identically to `codex exec`.
 * - Answers server-to-client requests immediately via `answerCodexServerRequest`.
 * - Holds output until the turn is committed; if setup fails or `turn/start`
 *   returns a JSON-RPC error response, kills the server and delegates cleanly to
 *   the caller's `codex exec` fallback turn. Never retries after `turn/start` is
 *   in flight without a JSON-RPC error.
 * - Exposes live in-turn steering (`steer()`) via `steerCodexAppServerTurn`,
 *   emitting later verdicts (`absorbed` / `dropped`) before the turn settles.
 */

import type { AgentError } from '../../types';
import { STEERING_TURN_FINISHED_DETAIL, type SteeringResultFrame } from '../../chatSteering';
import { isWindows } from '../../platformDetection';
import { logger } from '../host';
import { armStdioCloseWatchdog } from '../control/stdio-close-watchdog';
import { signalRemoteAgent, type RemoteSignalMode } from '../control/ssh-remote-signal';
import type { RemoteAgentTarget } from '../control/turn-guard';
import { INTERACTIVE_STOP_GRACE_MS, stopProcess } from '../control/termination';
import type { ParsedEvent } from '../parsers/agent-output-parser';
import { createOutputParser } from '../parsers/parser-factory';
import {
	UnknownProviderError,
	type CompletedTurn,
	type RunningTurn,
} from '../run/run-to-completion';
import {
	DEFAULT_MAX_LINE_LENGTH,
	DEFAULT_STDERR_TAIL_LIMIT,
	startTurn,
	type TurnExit,
	type TurnHandle,
	type TurnProcessSpec,
} from '../run/start-turn';
import { TurnCapture } from '../run/turn-capture';
import {
	resolveTurnOutcome,
	type ResolveTurnOutcomeOptions,
	type TurnTerminal,
} from '../streaming/turn-outcome';
import { CodexAppServerEventTranslator, type CodexExecLine } from './event-translator';
import {
	codexThreadPolicyMismatch,
	codexThreadStartDaybreak,
	codexTurnCyberAccessProgram,
	type CodexAppServerInvocation,
} from './invocation';
import {
	isCodexNotification,
	isCodexResponse,
	isCodexServerRequest,
	type CodexAppServerMessage,
	type CodexAppServerProcessHandle,
	type CodexAppServerRequest,
} from './protocol';
import { CodexAppServerRpc, CodexRpcRequestError } from './rpc-client';
import { answerCodexServerRequest } from './server-requests';
import { steerCodexAppServerTurn } from './steering';

const LOG_CONTEXT = '[CodexAppServerTurn]';

/** How long a JSON-RPC request may go unanswered before the turn gives up on it. */
export const CODEX_APP_SERVER_REQUEST_TIMEOUT_MS = 60_000;

/** Cap on stderr buffered while holding output during setup. */
const SETUP_STDERR_LIMIT = 16 * 1024;

/** Aggregate byte cap on translated lines held during setup/starting before commit. */
export const CODEX_APP_SERVER_HELD_LINES_BYTE_LIMIT = 1024 * 1024;

/** Cap on raw provider error message text included in diagnostic warnings/errors. */
const DIAGNOSTIC_ERROR_PREVIEW_LIMIT = 500;

type TurnPhase = 'setup' | 'starting' | 'committed' | 'ended';

function softStopStage(): 'interrupt' | 'terminate' {
	return isWindows() ? 'terminate' : 'interrupt';
}

function truncatePreview(text: string, limit = DIAGNOSTIC_ERROR_PREVIEW_LIMIT): string {
	return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

/** Bounded diagnostic fields for logging a Codex app-server error without dumping huge payloads. */
function formatCodexErrorForLog(error: unknown): {
	errorName?: string;
	rpcCode?: number;
	error: string;
} {
	if (error instanceof CodexRpcRequestError) {
		return {
			errorName: error.name,
			rpcCode: error.code,
			error: truncatePreview(`${error.method} failed: ${error.message}`),
		};
	}
	if (error instanceof Error) {
		return {
			errorName: error.name,
			error: truncatePreview(`${error.name}: ${error.message}`),
		};
	}
	return { error: truncatePreview(String(error)) };
}

/** A started fallback `codex exec` turn and its guarded stop controls. */
export interface CodexAppServerFallbackTurn {
	running: RunningTurn;
	interrupt(): void;
	terminate(): void;
	terminateNow(): void;
}

export interface CodexAppServerTurnOptions {
	sessionId: string;
	invocation: CodexAppServerInvocation;
	prompt: string;
	/** Remote launch script written ahead of JSON-RPC frames for SSH turns. */
	sshStdinScript?: string;
	/** Remote agent PID target so Stop / kill / fallback signals the remote server. */
	remote?: RemoteAgentTarget;
	/** Starts the `codex exec` turn when app-server setup fails or refuses `turn/start`. */
	fallback: () => CodexAppServerFallbackTurn;
	stopGraceMs?: number;
	requestTimeoutMs?: number;
	exitGraceMs?: number;
	/** Aggregate byte budget for lines held before the turn commits. Default: 1 MiB. */
	heldLinesByteLimit?: number;
	clientVersion?: string;
	signal?: AbortSignal;
	outcome?: ResolveTurnOutcomeOptions;
	/** Test seam replacing `startTurn` to control process I/O and chunk boundaries deterministically. */
	startTurnImpl?: typeof startTurn;
}

export interface CodexAppServerTurnHandlers {
	onEvent?: (event: ParsedEvent, line: string) => void;
	onSteeringVerdict?: (verdict: SteeringResultFrame) => void;
}

export interface CodexAppServerRunningTurn extends RunningTurn {
	interrupt(): void;
	terminate(): void;
	terminateNow(): void;
	stopRequested(): boolean;
	steer(text: string, id: string): Promise<SteeringResultFrame>;
}

/**
 * Start a Codex turn on `codex app-server` with automatic `codex exec` fallback
 * on setup failure or `turn/start` JSON-RPC error.
 */
export function startCodexAppServerTurn(
	spec: TurnProcessSpec,
	options: CodexAppServerTurnOptions,
	handlers: CodexAppServerTurnHandlers = {}
): CodexAppServerRunningTurn {
	const parser = createOutputParser('codex');
	if (!parser) throw new UnknownProviderError('codex');

	const stopGraceMs = options.stopGraceMs ?? INTERACTIVE_STOP_GRACE_MS;
	const requestTimeoutMs = options.requestTimeoutMs ?? CODEX_APP_SERVER_REQUEST_TIMEOUT_MS;
	const exitGraceMs = options.exitGraceMs ?? stopGraceMs;
	const heldLinesByteLimit = options.heldLinesByteLimit ?? CODEX_APP_SERVER_HELD_LINES_BYTE_LIMIT;
	const clientVersion = options.clientVersion ?? '0.0.0';
	const launchTurn = options.startTurnImpl ?? startTurn;

	const translator = new CodexAppServerEventTranslator();
	const capture = new TurnCapture('codex', parser);

	let phase: TurnPhase = 'setup';
	let cancelled = false;
	let ending = false;
	let settled = false;
	let turnEnded = false;
	let heldLines: CodexExecLine[] = [];
	let heldBytes = 0;
	let heldStderr = '';
	let stderrText = '';
	let droppedOutputBytes = 0;
	let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;
	let fallbackTurn: CodexAppServerFallbackTurn | undefined;
	const turnEndListeners = new Set<() => void>();
	/** Steers whose `turn/steer` RPC is still awaiting a reply or transport close. */
	const inFlightSteerRpcs = new Set<object>();
	/** Steers whose matching echo arrived during `turn/steer` and whose `absorbed` verdict was scheduled via `setTimeout(settle, 0)` by `steerCodexAppServerTurn`. */
	const deferredAbsorbedSteers = new Set<object>();
	const steerDrainWaiters = new Set<() => void>();

	const notifyIfSteersDrained = (): void => {
		if (inFlightSteerRpcs.size > 0 || deferredAbsorbedSteers.size > 0) return;
		const waiters = [...steerDrainWaiters];
		steerDrainWaiters.clear();
		for (const resolve of waiters) resolve();
	};

	const afterSteersDrain = (finish: () => void): void => {
		if (inFlightSteerRpcs.size === 0 && deferredAbsorbedSteers.size === 0) {
			finish();
			return;
		}
		void new Promise<void>((resolve) => {
			steerDrainWaiters.add(resolve);
		}).then(finish);
	};

	let resolveCompleted!: (completed: CompletedTurn) => void;
	const completed = new Promise<CompletedTurn>((resolve) => {
		resolveCompleted = resolve;
	});

	const turnRef: { current?: TurnHandle } = {};
	const writeLine = (line: string): void => {
		const stdin = turnRef.current?.child.stdin;
		if (!stdin || stdin.destroyed || stdin.writableEnded) {
			throw new Error('app-server stdin is closed');
		}
		stdin.write(line + '\n');
	};
	const rpc = new CodexAppServerRpc(writeLine);

	const holding = (): boolean => phase === 'setup' || phase === 'starting';

	const childRunning = (): boolean => {
		const child = turnRef.current?.child;
		if (!child) return false;
		return child.exitCode === null && (child.signalCode === null || child.signalCode === undefined);
	};

	// Coalesce concurrent remote `terminate` attempts while one is in flight, allow retries
	// if a cleanup SSH fails (non-zero or spawn error), and suppress further calls once confirmed.
	let remoteTerminateState: 'idle' | 'in-flight' | 'confirmed' = 'idle';
	const signalRemote = (mode: RemoteSignalMode): void => {
		if (!options.remote) return;
		if (mode === 'terminate') {
			if (remoteTerminateState !== 'idle') return;
			remoteTerminateState = 'in-flight';
			const started = signalRemoteAgent(options.remote, mode, (exitCode) => {
				remoteTerminateState = exitCode === 0 ? 'confirmed' : 'idle';
			});
			if (!started) {
				remoteTerminateState = 'idle';
			}
			return;
		}
		signalRemoteAgent(options.remote, mode);
	};

	const clearExitGrace = (): void => {
		if (exitGraceTimer) {
			clearTimeout(exitGraceTimer);
			exitGraceTimer = undefined;
		}
	};

	const onAbort = (): void => {
		terminate();
	};

	const detachAbort = (): void => {
		options.signal?.removeEventListener('abort', onAbort);
	};

	const notifyTurnEnded = (): void => {
		if (turnEnded) return;
		turnEnded = true;
		const listeners = [...turnEndListeners];
		turnEndListeners.clear();
		for (const listener of listeners) {
			try {
				listener();
			} catch (error) {
				logger.debug('onTurnEnd listener threw', LOG_CONTEXT, {
					sessionId: options.sessionId,
					error: String(error),
				});
			}
		}
	};

	const onTurnEnd = (listener: () => void): (() => void) => {
		if (turnEnded) {
			listener();
			return () => {};
		}
		turnEndListeners.add(listener);
		return () => {
			turnEndListeners.delete(listener);
		};
	};

	const processHandle: CodexAppServerProcessHandle = {
		get threadId() {
			return translator.threadId;
		},
		get activeTurnId() {
			return translator.activeTurnId;
		},
		sendRequest: <T = unknown>(
			method: string,
			params?: unknown,
			reqOptions?: { timeoutMs?: number }
		) => rpc.request<T>(method, params, reqOptions),
		onUserMessage: (listener) => translator.onUserMessage(listener),
		onTurnEnd,
	};

	const appendStderr = (text: string): void => {
		stderrText = (stderrText + text).slice(-DEFAULT_STDERR_TAIL_LIMIT);
	};

	const emitLines = (lines: CodexExecLine[]): void => {
		for (const obj of lines) {
			const serialized = JSON.stringify(obj);
			const parsed = parser.parseJsonLine(serialized);
			if (parsed) {
				capture.handleEvent(parsed);
				handlers.onEvent?.(parsed, serialized);
			}
		}
	};

	const holdLines = (lines: CodexExecLine[]): void => {
		for (const line of lines) {
			const bytes = Buffer.byteLength(JSON.stringify(line), 'utf8');
			if (heldBytes + bytes > heldLinesByteLimit) {
				const overflow = new Error(
					`Codex app-server exceeded pre-commit output limit (${heldLinesByteLimit} bytes)`
				);
				heldLines = [];
				heldBytes = 0;
				if (phase === 'setup') {
					// Preserve `heldStderr` so `fallBack()` logs any setup diagnostic before clearing it.
					if (!cancelled) fallBack(overflow);
				} else {
					handleRunError(overflow, { commitHeld: false });
				}
				return;
			}
			heldLines.push(line);
			heldBytes += bytes;
		}
	};

	const forward = (lines: CodexExecLine[]): void => {
		if (lines.length === 0) return;
		if (holding()) {
			holdLines(lines);
			return;
		}
		if (settled) return;
		emitLines(lines);
	};

	const commit = (): void => {
		phase = 'committed';
		const lines = heldLines;
		const stderr = heldStderr;
		heldLines = [];
		heldBytes = 0;
		heldStderr = '';
		if (stderr) appendStderr(stderr);
		forward(lines);
	};

	const flushIfStarting = (): void => {
		if (phase === 'starting') commit();
	};

	const armExitGrace = (from: 'interrupt' | 'terminate'): void => {
		if (exitGraceTimer) return;
		exitGraceTimer = setTimeout(() => {
			exitGraceTimer = undefined;
			if (!childRunning() || !turnRef.current) return;
			signalRemote('terminate');
			stopProcess(
				{ child: turnRef.current.child },
				{
					from,
					graceMs: stopGraceMs,
					sessionId: options.sessionId,
					label: 'codex-app-server',
				}
			);
		}, exitGraceMs);
		exitGraceTimer.unref?.();
	};

	const releaseChild = (): void => {
		try {
			turnRef.current?.child.stdin?.end();
		} catch {
			/* already closed */
		}
		armExitGrace('terminate');
	};

	const sendTurnInterrupt = (): boolean => {
		const threadId = translator.threadId;
		const turnId = translator.activeTurnId;
		if (!threadId || !turnId || phase !== 'committed' || rpc.isClosed) return false;
		rpc
			.request('turn/interrupt', { threadId, turnId }, { timeoutMs: exitGraceMs })
			.catch((error) => {
				logger.debug('turn/interrupt failed', LOG_CONTEXT, {
					sessionId: options.sessionId,
					error: String(error),
				});
			});
		return true;
	};

	const settleOutcome = (
		exit: TurnExit,
		explicitError?: AgentError,
		terminal?: TurnTerminal
	): void => {
		if (settled) return;
		settled = true;
		turnEndListeners.clear();
		detachAbort();
		const { outcome, error } = resolveTurnOutcome(
			{
				exitCode: exit.exitCode,
				signal: exit.signal,
				interrupted: exit.interrupted,
				stderrText: exit.stderrText,
				stdoutText: exit.stdoutText,
				explicitError: explicitError ?? capture.inBandError,
				stdinError: exit.stdinError,
				capturedAnswerText: capture.answerText,
				resultMessageSeen: capture.resultMessageSeen,
				...(terminal ? { terminal } : {}),
			},
			parser,
			{ providerId: 'codex', sessionId: options.sessionId },
			options.outcome
		);
		resolveCompleted({
			outcome,
			answerText: capture.answerText,
			sessionId: capture.sessionId,
			usage: capture.usage,
			error,
			exit,
		});
	};

	const endTurn = (): void => {
		if (ending || settled) return;
		ending = true;
		phase = 'ended';
		notifyTurnEnded();
		const failed = translator.outcome === 'failed';
		const interrupted = cancelled || translator.outcome === 'interrupted';
		const exitSnapshot: TurnExit = {
			exitCode: failed ? 1 : 0,
			signal: null,
			interrupted,
			stdoutText: '',
			stderrText,
			droppedOutputBytes,
		};
		releaseChild();
		// Wait for any in-flight steer (e.g. an absorbed echo deferred via setTimeout(settle, 0)
		// when turn/steer response, userMessage, and turn/completed arrive in the same chunk)
		// so its verdict reaches the caller before `completed` resolves.
		afterSteersDrain(() => settleOutcome(exitSnapshot));
	};

	const fallBack = (error: unknown): void => {
		if (!holding() || settled || ending) return;
		logger.warn('Codex app-server setup failed; falling back to codex exec', LOG_CONTEXT, {
			sessionId: options.sessionId,
			...formatCodexErrorForLog(error),
			stderr: heldStderr.slice(-2000) || undefined,
		});
		phase = 'ended';
		heldLines = [];
		heldBytes = 0;
		heldStderr = '';
		rpc.close('falling back to codex exec');
		clearExitGrace();
		if (childRunning() && turnRef.current) {
			signalRemote('terminate');
			stopProcess(
				{ child: turnRef.current.child },
				{
					from: 'terminate',
					graceMs: stopGraceMs,
					sessionId: options.sessionId,
					label: 'codex-app-server-fallback',
				}
			);
		}
		notifyTurnEnded();
		try {
			const fb = options.fallback();
			fallbackTurn = fb;
			void fb.running.completed.then((result) => {
				if (settled) return;
				settled = true;
				detachAbort();
				resolveCompleted(result);
			});
			return;
		} catch (fallbackError) {
			const msg = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
			settleOutcome(
				{
					exitCode: 1,
					signal: null,
					interrupted: false,
					stdoutText: '',
					stderrText,
					droppedOutputBytes,
				},
				{
					type: 'agent_crashed',
					message: `Codex app-server fallback failed: ${msg}`,
					recoverable: true,
					agentId: 'codex',
					sessionId: options.sessionId,
					timestamp: Date.now(),
				}
			);
		}
	};

	const handleRunError = (error: unknown, runErrorOptions: { commitHeld?: boolean } = {}): void => {
		if (settled || ending || cancelled || fallbackTurn) return;
		const diagnostic = formatCodexErrorForLog(error);
		logger.warn('Codex app-server turn failed', LOG_CONTEXT, {
			sessionId: options.sessionId,
			...diagnostic,
		});
		if (runErrorOptions.commitHeld !== false) {
			flushIfStarting();
		} else {
			heldLines = [];
			heldBytes = 0;
			heldStderr = '';
		}
		ending = true;
		phase = 'ended';
		// Do NOT call notifyTurnEnded() here: on a protocol/transport failure without
		// `turn/completed`, an already-delivered steer may have been taken by Codex and
		// must stay paused as unconfirmed rather than being marked `dropped`.
		rpc.close('app-server turn failed');
		const exitSnapshot: TurnExit = {
			exitCode: 1,
			signal: null,
			interrupted: false,
			stdoutText: '',
			stderrText,
			droppedOutputBytes,
		};
		const agentError: AgentError = {
			type: 'agent_crashed',
			message: `Codex app-server error: ${truncatePreview(error instanceof Error ? error.message : String(error))}`,
			recoverable: true,
			agentId: 'codex',
			sessionId: options.sessionId,
			timestamp: Date.now(),
		};
		releaseChild();
		afterSteersDrain(() =>
			settleOutcome(exitSnapshot, agentError, {
				status: 'failed',
				kind: 'protocol',
				dispatchState: 'unknown',
				reason: diagnostic.error,
			})
		);
	};

	const answerServerRequest = (request: CodexAppServerRequest): void => {
		const answer = answerCodexServerRequest(request, {
			grantApprovals: options.invocation.sandbox === 'danger-full-access',
		});
		try {
			rpc.respond(request.id, answer);
		} catch (error) {
			logger.debug('Could not answer Codex server request', LOG_CONTEXT, {
				sessionId: options.sessionId,
				method: request.method,
				error: String(error),
			});
		}
	};

	const handleLine = (line: string): void => {
		if (fallbackTurn || settled || ending) return;
		const trimmed = line.trim();
		if (!trimmed) return;
		let message: CodexAppServerMessage;
		try {
			message = JSON.parse(trimmed) as CodexAppServerMessage;
		} catch {
			logger.debug('Ignoring non-JSON Codex app-server stdout line', LOG_CONTEXT, {
				sessionId: options.sessionId,
				preview: trimmed.slice(0, 200),
			});
			return;
		}
		if (!message || typeof message !== 'object') return;

		if (isCodexServerRequest(message)) {
			answerServerRequest(message);
			return;
		}
		if (isCodexResponse(message)) {
			rpc.handleResponse(message);
			return;
		}
		if (!isCodexNotification(message)) return;

		const lines = translator.translate(message);
		if (phase === 'starting' && (translator.activeTurnId !== null || translator.outcome !== null)) {
			commit();
		}
		forward(lines);
		if (translator.outcome && phase !== 'ended') endTurn();
	};

	const handleStderr = (text: string): void => {
		if (fallbackTurn || settled || ending) return;
		if (holding()) {
			heldStderr = (heldStderr + text).slice(-SETUP_STDERR_LIMIT);
			return;
		}
		appendStderr(text);
	};

	const handleChildExit = (exit: TurnExit): void => {
		clearExitGrace();
		// Do NOT call notifyTurnEnded() here: an unsolicited process exit or SSH
		// disconnect has no confirmed `turn/completed`, so any already-delivered steer
		// without an echo must remain unconfirmed (paused) rather than marked `dropped`.
		// Closing RPC settles any still-in-flight `turn/steer` call as `unknown`.
		rpc.close('app-server exited');
		if (settled || ending || fallbackTurn) return;

		if (phase === 'setup' && !cancelled) {
			fallBack(exit.spawnError ?? new Error(`app-server exited (code ${exit.exitCode})`));
			return;
		}

		const wasStarting = phase === 'starting';
		flushIfStarting();
		ending = true;
		phase = 'ended';
		const finalStderr = stderrText || exit.stderrText;
		const spawnFailure: AgentError | undefined = exit.spawnError
			? {
					type: 'agent_crashed',
					message: `Failed to start ${spec.command}: ${exit.spawnError.message}`,
					recoverable: false,
					agentId: 'codex',
					sessionId: options.sessionId,
					timestamp: Date.now(),
				}
			: undefined;
		// An unsolicited exit after turn/start was dispatched with no `turn/completed`
		// notification must not be upgraded to `completed`, even on exit code 0.
		const missingTerminal: TurnTerminal | undefined =
			!cancelled && !exit.interrupted && !exit.spawnError && !translator.outcome
				? {
						status: 'incomplete',
						kind: 'missing-terminal',
						dispatchState: wasStarting ? 'unknown' : 'dispatched',
						reason: 'Codex app-server exited before turn/completed',
					}
				: undefined;
		const missingTerminalError: AgentError | undefined =
			missingTerminal && !capture.inBandError
				? (parser.detectErrorFromExit(exit.exitCode ?? 1, finalStderr, '') ?? {
						type: 'agent_crashed',
						message: 'Codex app-server exited before completing the turn.',
						recoverable: true,
						agentId: 'codex',
						sessionId: options.sessionId,
						timestamp: Date.now(),
					})
				: undefined;
		const exitSnapshot: TurnExit = {
			exitCode: cancelled ? 0 : (exit.exitCode ?? 1),
			signal: cancelled ? null : exit.signal,
			interrupted: cancelled || exit.interrupted,
			stdoutText: '',
			stderrText: finalStderr,
			droppedOutputBytes: Math.max(droppedOutputBytes, exit.droppedOutputBytes),
			spawnError: exit.spawnError,
			stdinError: exit.stdinError,
		};
		// When an SSH turn disconnects cleanly before `turn/completed`, `close` cancels the
		// stdio watchdog before `onForceClose` runs. Because SSH runs with RequestTTY=no,
		// the remote Codex process can outlive the local ssh client; stop it before settling.
		if (missingTerminal) {
			signalRemote('terminate');
		}
		afterSteersDrain(() =>
			settleOutcome(exitSnapshot, spawnFailure ?? missingTerminalError, missingTerminal)
		);
	};

	const runProtocol = async (): Promise<void> => {
		const { invocation } = options;
		const request = <T>(method: string, params?: unknown) =>
			rpc.request<T>(method, params, { timeoutMs: requestTimeoutMs });

		// Setup: any failure falls back cleanly to `codex exec`.
		try {
			await request('initialize', {
				clientInfo: { name: 'maestro', version: clientVersion },
				capabilities: { experimentalApi: true },
			});
			if (cancelled || fallbackTurn) return;
			rpc.notify('initialized');

			const threadParams = {
				cwd: invocation.cwd,
				approvalPolicy: 'never',
				...(invocation.sandbox ? { sandbox: invocation.sandbox } : {}),
				...(invocation.model ? { model: invocation.model } : {}),
			};
			const threadMethod = invocation.resumeId ? 'thread/resume' : 'thread/start';
			const threadResult = await request(
				threadMethod,
				invocation.resumeId
					? { ...threadParams, threadId: invocation.resumeId, excludeTurns: true }
					: { ...threadParams, ...codexThreadStartDaybreak(invocation) }
			);
			if (cancelled || phase !== 'setup') return;
			holdLines(translator.translateResponse(threadMethod, threadResult));
			if (phase !== 'setup') return;
			if (!translator.threadId) {
				throw new Error(`${threadMethod} returned no thread id`);
			}
			const mismatch = codexThreadPolicyMismatch(invocation, threadResult);
			if (mismatch) throw new Error(`${threadMethod}: ${mismatch}`);
		} catch (error) {
			if (!cancelled) fallBack(error);
			return;
		}

		// Starting: the prompt is going out. Only a JSON-RPC error response falls back.
		phase = 'starting';
		let turnResult: unknown;
		try {
			turnResult = await request('turn/start', {
				threadId: translator.threadId,
				input: [{ type: 'text', text: options.prompt }],
				...(invocation.effort ? { effort: invocation.effort } : {}),
				summary: invocation.summary ?? 'auto',
				...codexTurnCyberAccessProgram(invocation),
			});
		} catch (error) {
			if (error instanceof CodexRpcRequestError && phase === 'starting' && !cancelled) {
				fallBack(error);
				return;
			}
			throw error;
		}
		if (phase === 'starting') commit();
		translator.translateResponse('turn/start', turnResult);
	};

	const interrupt = (): void => {
		if (fallbackTurn) {
			fallbackTurn.interrupt();
			return;
		}
		cancelled = true;
		const sent = sendTurnInterrupt();
		if (!sent && childRunning() && turnRef.current) {
			signalRemote('terminate');
			stopProcess(
				{ child: turnRef.current.child },
				{
					from: softStopStage(),
					graceMs: stopGraceMs,
					sessionId: options.sessionId,
					label: 'interrupt',
				}
			);
			return;
		}
		armExitGrace(softStopStage());
	};

	const terminate = (): void => {
		if (fallbackTurn) {
			fallbackTurn.terminate();
			return;
		}
		cancelled = true;
		sendTurnInterrupt();
		clearExitGrace();
		signalRemote('terminate');
		if (!turnRef.current) return;
		stopProcess(
			{ child: turnRef.current.child },
			{
				from: 'terminate',
				graceMs: stopGraceMs,
				sessionId: options.sessionId,
				label: 'terminate',
			}
		);
	};

	const terminateNow = (): void => {
		if (fallbackTurn) {
			fallbackTurn.terminateNow();
			return;
		}
		cancelled = true;
		sendTurnInterrupt();
		clearExitGrace();
		signalRemote('terminate');
		if (!turnRef.current) return;
		stopProcess(
			{ child: turnRef.current.child },
			{
				from: 'terminate',
				upTo: 'terminate',
				graceMs: stopGraceMs,
				immediate: true,
				includeDescendants: false,
				sessionId: options.sessionId,
				label: 'terminateNow',
			}
		);
	};

	// Never let `startTurn` close stdin via `spec.stdin`: the JSON-RPC stream owns it.
	const { stdin: _unusedStdin, ...spawnSpec } = spec;
	const turn = launchTurn(
		spawnSpec,
		{
			onLine: handleLine,
			onStderr: handleStderr,
			onOversizedLine: (bytes) => {
				droppedOutputBytes += bytes;
			},
			onStdinError: (error) =>
				logger.debug('Codex app-server stdin error', LOG_CONTEXT, {
					sessionId: options.sessionId,
					error: String(error),
				}),
		},
		{
			keepStdinOpen: true,
			maxLineLength: DEFAULT_MAX_LINE_LENGTH,
			stdoutTailLimit: 0,
			stderrTailLimit: DEFAULT_STDERR_TAIL_LIMIT,
			stopGraceMs,
			sessionId: options.sessionId,
			label: 'codex-app-server',
		}
	);
	turnRef.current = turn;
	armStdioCloseWatchdog(turn.child, {
		graceMs: stopGraceMs,
		onForceClose: () => {
			logger.warn('Codex app-server stdio still open after exit, forcing close', LOG_CONTEXT, {
				sessionId: options.sessionId,
				pid: turn.child.pid,
			});
			// For SSH the open stdio usually means the remote Codex server is still running
			// behind an SSH ControlMaster; stop it before the turn settles.
			signalRemote('terminate');
		},
	});

	if (options.sshStdinScript) {
		try {
			turn.child.stdin?.write(options.sshStdinScript);
		} catch (error) {
			logger.debug('Could not write Codex app-server SSH launch script', LOG_CONTEXT, {
				sessionId: options.sessionId,
				error: String(error),
			});
		}
	}

	if (options.signal) {
		if (options.signal.aborted) {
			terminate();
		} else {
			options.signal.addEventListener('abort', onAbort, { once: true });
		}
	}

	void turn.done.then(handleChildExit);
	void runProtocol().catch(handleRunError);

	const steer = async (text: string, id: string): Promise<SteeringResultFrame> => {
		if (fallbackTurn || settled || ending) {
			return {
				type: 'steering',
				id,
				verdict: 'refused',
				refusal: 'not-running',
				detail: STEERING_TURN_FINISHED_DETAIL,
			};
		}
		const token = {};
		inFlightSteerRpcs.add(token);
		let verdictDelivered = false;
		let frame: SteeringResultFrame;
		try {
			frame = await steerCodexAppServerTurn(
				processHandle,
				{ id, text },
				(verdict) => {
					verdictDelivered = true;
					try {
						handlers.onSteeringVerdict?.(verdict);
					} finally {
						inFlightSteerRpcs.delete(token);
						deferredAbsorbedSteers.delete(token);
						notifyIfSteersDrained();
					}
				},
				{
					// Defer settlement only when `steerCodexAppServerTurn` itself scheduled a
					// next-tick verdict (using its own `claimedItems` set as the single source
					// of echo ownership). Already-delivered steers with no scheduled verdict do
					// not block settlement on transport loss so runtime pauses them unconfirmed.
					onVerdictScheduled: () => {
						if (!verdictDelivered) deferredAbsorbedSteers.add(token);
					},
				}
			);
		} catch (error) {
			inFlightSteerRpcs.delete(token);
			deferredAbsorbedSteers.delete(token);
			notifyIfSteersDrained();
			throw error;
		}
		inFlightSteerRpcs.delete(token);
		notifyIfSteersDrained();
		return frame;
	};

	return {
		handle: turn,
		completed,
		answerSoFar: () => (fallbackTurn ? fallbackTurn.running.answerSoFar() : capture.answerText),
		interrupt,
		terminate,
		terminateNow,
		stopRequested: () =>
			fallbackTurn
				? fallbackTurn.running.handle.stopRequested()
				: cancelled || turn.stopRequested(),
		steer,
	};
}
