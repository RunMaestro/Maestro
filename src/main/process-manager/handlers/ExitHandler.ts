// src/main/process-manager/handlers/ExitHandler.ts

import { EventEmitter } from 'events';
import { logger } from '../../utils/logger';
import { matchSshErrorPattern } from '../../parsers/error-patterns';
import { aggregateModelUsage } from '../../parsers/usage-aggregator';
import { cleanupTempFiles } from '../utils/imageUtils';
import { settleProvisionalAgentError } from '../utils/provisionalAgentError';
import { emitAgentErrorAfterOutput } from '../utils/agentErrorEmit';
import { emitParsedEvent } from '../utils/parsedEvent';
import { emitTurnRefusal } from '../utils/turnRefusal';
import { emitToolResultBlocks } from '../utils/toolResultBlocks';
import type { ManagedProcess, AgentError, TurnSettlement } from '../types';
import type { ParsedEvent } from '../../parsers/agent-output-parser';
import type { DataBufferManager } from './DataBufferManager';
import { MAX_BATCH_JSON_BUFFER_CHARS, type BatchJsonOverflowState } from './StdoutHandler';
import type { SshRemoteConfig } from '../../../shared/types';
import { captureException } from '../../utils/sentry';
import { getSshRemoteById } from '../../stores/getters';
import { noteSshExit } from '../../ssh-reachability';
import {
	describeSshUnreachable,
	isSshConnectionFailure,
	SSH_CONNECTION_FAILED_EXIT_CODE,
} from '../../../shared/sshConnection';
import {
	waitForCopilotShutdown,
	readCopilotFinalAnswer,
	readCopilotShutdownUsage,
	type CopilotShutdownWaitResult,
} from '../CopilotShutdownWaiter';
import { FALLBACK_CONTEXT_WINDOW } from '../../../shared/agentConstants';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { isSupersededGeneration } from '../generation';
import { redactAnswerTail, redactSecrets } from '../../../shared/agent-run/redact';
import { sumInputCacheWrites } from '../../../shared/usageStats';
import {
	resolveTurnOutcome,
	type TurnFacts,
} from '../../../shared/maestro-lib/streaming/turn-outcome';
import {
	agentNotInstalledMessage,
	classifyMissingBinary,
	type MissingBinaryEvidence,
} from '../../../shared/agentInstall';

interface ExitHandlerDependencies {
	processes: Map<string, ManagedProcess>;
	emitter: EventEmitter;
	bufferManager: DataBufferManager;
}

/**
 * Handles process exit events for child processes.
 * Processes final batch mode output, detects errors, and emits events.
 */
export class ExitHandler {
	private processes: Map<string, ManagedProcess>;
	private emitter: EventEmitter;
	private bufferManager: DataBufferManager;

	constructor(deps: ExitHandlerDependencies) {
		this.processes = deps.processes;
		this.emitter = deps.emitter;
		this.bufferManager = deps.bufferManager;
	}

	/**
	 * Handle process exit event.
	 *
	 * Async because some agents need post-exit reconciliation against
	 * on-disk session state before the renderer is told the agent is
	 * done (currently: Copilot CLI - see `awaitCopilotShutdown`).
	 * Callers fire-and-forget, so errors are caught internally.
	 */
	async handleExit(
		sessionId: string,
		code: number,
		exitingProcess?: ManagedProcess,
		signal?: NodeJS.Signals | null,
		stdinError?: Error
	): Promise<void> {
		const managedProcess = exitingProcess ?? this.processes.get(sessionId);
		if (!managedProcess) {
			this.emitter.emit('exit', sessionId, code);
			return;
		}

		const { isBatchMode, isStreamJsonMode, outputParser, toolType } = managedProcess;

		// Flush any remaining buffered data before exit
		this.bufferManager.flushDataBuffer(sessionId, managedProcess);

		logger.debug('[ProcessManager] Child process exit event', 'ProcessManager', {
			sessionId,
			code,
			isBatchMode,
			isStreamJsonMode,
			jsonBufferLength: managedProcess.jsonBuffer?.length || 0,
			jsonBufferPreview: managedProcess.jsonBuffer?.substring(0, 200),
		});

		// Debug: Log exit details for synopsis sessions
		if (sessionId.includes('-synopsis-')) {
			logger.info('[ProcessManager] Synopsis session exit', 'ProcessManager', {
				sessionId,
				exitCode: code,
				resultEmitted: managedProcess.resultEmitted,
				streamedTextLength: managedProcess.streamedText?.length || 0,
				streamedTextPreview: managedProcess.streamedText?.substring(0, 200) || '(empty)',
				stdoutBufferLength:
					managedProcess.stdoutRingBuffer?.length ?? managedProcess.stdoutBuffer?.length ?? 0,
				stderrBufferLength: managedProcess.stderrBuffer?.length || 0,
				stderrPreview: managedProcess.stderrBuffer?.substring(0, 200) || '(empty)',
			});
		}

		// Copilot CLI: wait for the on-disk shutdown marker before emitting
		// `exit`. Copilot can keep working in subagent processes after our
		// parent process closes, and `session.shutdown` is only ever
		// written to `events.jsonl` - never to stdout in batch mode. If
		// we emit `exit` immediately, the renderer flips to idle while
		// Copilot is still doing real work; the user has to manually poke
		// the tab to discover work is ongoing. When the shutdown marker
		// is found, we also re-derive the authoritative final answer from
		// disk so the rendered text matches what Copilot truly finished
		// with (not the stale planning narration our parent saw last).
		await this.awaitCopilotShutdown(sessionId, managedProcess);

		// The main guard. `awaitCopilotShutdown` is the only suspension point in
		// this method, so it is the only place a replacement can claim the session
		// id mid-flight, and this is the earliest point the question can be asked
		// for everything downstream. (That method has awaits of its OWN and emits
		// from inside them, so it carries a second check at its emit site - this
		// one runs after it has already returned.) Every step below emits
		// into shared per-session state (batch-mode result text, the stream-json
		// remainder, the streamedText fallback, usage, agent-error, query-complete,
		// the final flush, exit), so a guard placed any lower silently lets some of
		// this process's output land in the successor's turn.
		if (this.isSuperseded(sessionId, managedProcess)) {
			if (managedProcess.tempFiles) {
				cleanupTempFiles(managedProcess.tempFiles);
				managedProcess.tempFiles = undefined;
			}
			logger.warn(
				'[ProcessManager] Session re-spawned during exit handling, suppressing all exit side effects',
				'ProcessManager',
				{ sessionId, code }
			);
			return;
		}

		// An in-turn error notice still held at exit had nothing after it, so the
		// turn ended on it. Emit it first: ahead of the exit event it explains, and
		// ahead of detectErrorFromExit below, which would report a vaguer failure.
		// A notice still undecided when the user pressed Stop is dropped instead:
		// the turn ended on the stop, not on the notice, and raising it would show a
		// red error for a turn the user deliberately abandoned (see `interrupted`).
		if (managedProcess.interrupted) {
			managedProcess.provisionalError = undefined;
		}
		settleProvisionalAgentError(this.emitter, this.bufferManager, sessionId, managedProcess, {
			flushStreamedText: isStreamJsonMode,
		});

		// Handle regular batch mode (not stream-json)
		const batchOverflow = managedProcess as ManagedProcess & BatchJsonOverflowState;
		if (
			isBatchMode &&
			!isStreamJsonMode &&
			(managedProcess.jsonBuffer || batchOverflow.jsonBufferOverflow)
		) {
			this.handleBatchModeExit(sessionId, managedProcess);
		}

		// Handle stream-json mode: process any remaining jsonBuffer content
		// The jsonBuffer may contain the last line if it didn't end with \n.
		// Without this, short-lived processes (tab-naming, batch ops) can lose
		// their result message if it's the last line without a trailing newline.
		if (isStreamJsonMode && managedProcess.jsonBuffer?.trim() && outputParser) {
			const remainingLine = managedProcess.jsonBuffer.trim();
			managedProcess.jsonBuffer = '';
			logger.debug('[ProcessManager] Processing remaining jsonBuffer at exit', 'ProcessManager', {
				sessionId,
				remainingLineLength: remainingLine.length,
				remainingLinePreview: remainingLine.substring(0, 200),
			});
			// Scoped to the parse alone. A malformed last line is an expected,
			// recoverable condition with a defined fallback (emit it raw), but
			// classifying and dispatching the event below is not - widening this
			// catch around that work would swallow a real defect AND emit the failed
			// envelope's JSON to the user as if it were the answer.
			let event: ParsedEvent | null = null;
			try {
				event = outputParser.parseJsonLine(remainingLine);
			} catch {
				this.bufferManager.emitDataBuffered(sessionId, remainingLine, managedProcess);
			}

			// Capture the provider's session id BEFORE dispatching, and for a failed
			// envelope as much as a successful one. When the flushed line is the first
			// event to carry one - a short-lived run whose whole output is this single
			// trailing envelope - this is the only chance to record it. Without it the
			// tab has no id to resume from, so recovery from a *recoverable* error
			// silently opens a fresh conversation and drops the context the retry was
			// supposed to continue. StdoutHandler does this for mid-stream lines; the
			// flush is the same event arriving without a trailing newline.
			if (event) {
				// The flushed line never went through StdoutHandler, so this is where
				// it is handed on as a parsed event, like every line before it.
				emitParsedEvent(this.emitter, sessionId, event);
				// Ahead of the error detection below, as in StdoutHandler.
				const turn = outputParser.extractRefusal?.(event.raw ?? event);
				if (turn) {
					emitTurnRefusal(this.emitter, sessionId, managedProcess, turn, { turnEnded: true });
				}
				const reportedModel = event.reportedModel || event.usage?.model;
				if (reportedModel) this.emitter.emit('model-reported', sessionId, reportedModel);
				const eventSessionId = outputParser.extractSessionId(event);
				if (eventSessionId) {
					managedProcess.agentSessionId = eventSessionId;
					if (!managedProcess.sessionIdEmitted) {
						managedProcess.sessionIdEmitted = true;
						this.emitter.emit('session-id', sessionId, eventSessionId);
					}
				}
			}

			// A terminal envelope that reports a FAILURE has to leave through the
			// error path, not the result path. Emitting its text as data would render
			// a provider failure as the agent's answer, and dropping it silently is
			// worse still: `detectErrorFromExit` below returns null on exit code 0, so
			// a CLI that reports the failure in-band and then exits clean would settle
			// the turn with no answer and no error at all - the tab just stops, and no
			// retry or recovery handling ever fires.
			// `interrupted` (the user pressed Stop) suppresses this the same way it
			// does in StdoutHandler: a terminal envelope flushed on the way out of a
			// deliberate stop is not a turn failure. Detection runs on every flushed
			// envelope, as StdoutHandler runs it on every line, because a failure is
			// not always typed `error`: Claude Code's failed turn ends on a `result`
			// flagged `is_error: true`, which would otherwise render as the answer.
			// A nonfatal `warning` is display-only and never reaches detection.
			const flushedError =
				event &&
				event.type !== 'warning' &&
				!managedProcess.errorEmitted &&
				!managedProcess.interrupted
					? outputParser.detectErrorFromParsed((event.raw as unknown) ?? event)
					: null;
			if (event?.type === 'warning') {
				// Match StdoutHandler when the last diagnostic has no trailing newline.
				// This is display-only: do not add it to stderrBuffer or the answer.
				if (event.text) this.emitter.emit('stderr', sessionId, `${event.text}\n`);
			} else if (event?.type === 'error' || flushedError) {
				const agentError = flushedError;
				if (agentError) {
					// Settle the tools a failed result leaves running (Antigravity's),
					// ahead of the error, as StdoutHandler does for a line with its
					// newline. Not after a Stop: there is no error then, and the Stop
					// already removed the tab's tool rows.
					if (event) emitToolResultBlocks(this.emitter, sessionId, managedProcess, event);
					agentError.sessionId = sessionId;
					if (managedProcess.sshRemoteId) {
						agentError.sshRemoteId = managedProcess.sshRemoteId;
					}
					emitAgentErrorAfterOutput(
						this.emitter,
						this.bufferManager,
						sessionId,
						managedProcess,
						agentError,
						{ flushStreamedText: true }
					);
				}
			} else if (event && outputParser.isResultMessage(event) && !managedProcess.resultEmitted) {
				managedProcess.resultEmitted = true;
				const resultText = event.text || managedProcess.streamedText || '';
				if (resultText) {
					// Record the answer so the exit settlement knows one was captured
					managedProcess.streamedText = resultText;
					this.bufferManager.emitDataBuffered(sessionId, resultText, managedProcess);
				}
			}
		}

		// A refused turn that was stopped or crashed before its result still refused.
		const cutOffRefusal = outputParser?.endRefusal?.();
		if (cutOffRefusal) {
			emitTurnRefusal(this.emitter, sessionId, managedProcess, cutOffRefusal, {
				turnEnded: false,
			});
		}

		// Handle stream-json mode: emit accumulated streamed text if no result was emitted
		// Some agents (like Factory Droid) don't send explicit "done" events, they just exit
		if (isStreamJsonMode && !managedProcess.resultEmitted && managedProcess.streamedText) {
			managedProcess.resultEmitted = true;
			logger.debug(
				'[ProcessManager] Emitting streamed text at exit (no result event)',
				'ProcessManager',
				{
					sessionId,
					streamedTextLength: managedProcess.streamedText.length,
				}
			);
			this.bufferManager.emitDataBuffered(sessionId, managedProcess.streamedText, managedProcess);
		}

		// A CLI that never started is not a crash. Classified ahead of the parser,
		// whose fallback for an unrecognized non-zero exit is the bare
		// "Agent exited with code N" that gives the user nothing to act on. A
		// stopped turn is never classified, so a Stop cannot surface as an error.
		if (!managedProcess.errorEmitted && !managedProcess.interrupted && code !== 0) {
			const notInstalled = this.notInstalledError(sessionId, managedProcess, {
				exitCode: code,
				stderr: managedProcess.stderrBuffer || '',
				command: managedProcess.command,
			});
			if (notInstalled) {
				logger.info('[ProcessManager] Agent CLI could not be started', 'ProcessManager', {
					sessionId,
					toolType,
					exitCode: code,
					command: managedProcess.command,
				});
				emitAgentErrorAfterOutput(
					this.emitter,
					this.bufferManager,
					sessionId,
					managedProcess,
					notInstalled
				);
			}
		}

		// Turn-completion classification, routed through maestro-lib's shared
		// resolveTurnOutcome (Plans/maestro-lib-turn-contract.md, section 1)
		// instead of the three independent checks this block used to run
		// (detectErrorFromExit, then an SSH-pattern fallback, then omp's
		// silent-exit override). Skipped entirely once managedProcess.interrupted
		// is true or an error was already emitted upstream (the terminal-envelope-
		// flush branch above, or the not-installed check just before this) -
		// matching the original per-check errorEmitted guards, plus a stricter
		// rule approved for this migration: a user-requested stop skips this whole
		// cascade (detectErrorFromExit and the SSH match included, not just the
		// omp override), so a stopped turn can never surface as a crash.
		let settlement: TurnSettlement | undefined;

		// Tell the reachability tracker how ssh ended. A Stop kills the local ssh
		// client, which then exits 255 too, so a stopped turn proves nothing.
		if (managedProcess.sshRemoteId && !managedProcess.interrupted) {
			noteSshExit(managedProcess.sshRemoteId, code);
		}

		if (managedProcess.interrupted) {
			settlement = {
				outcome: 'interrupted',
				answerCaptured: Boolean(managedProcess.streamedText?.trim()),
			};
		} else if (managedProcess.errorEmitted) {
			settlement = {
				outcome: 'crashed',
				answerCaptured: Boolean(managedProcess.streamedText?.trim()),
			};
		} else {
			// SSH transport-error matching only runs when the provider's own
			// exit heuristic found nothing - matches the original precedence
			// (detectErrorFromExit checked first, SSH gated on `!errorEmitted`).
			// Only stderr is checked, never stdout: stdout carries structured
			// JSONL agent output whose text (e.g. an assistant message quoting
			// a shell command) can false-positive match an SSH error pattern
			// like "command not found". Real SSH transport errors appear on
			// stderr (shell init failures, connection drops, missing binaries).
			// `outputParser` can be undefined (e.g. a spawn that failed before
			// a parser was resolved) - the original code ran the SSH check
			// independently of whether a parser exists, so `providerError`
			// stays `null` (nothing found) rather than gating this whole block
			// on `outputParser`.
			let sshExplicitError: AgentError | undefined;
			const parserError = outputParser
				? outputParser.detectErrorFromExit(
						code,
						managedProcess.stderrBuffer || '',
						managedProcess.stdoutBuffer || managedProcess.streamedText || ''
					)
				: null;
			// ssh that lost its host exits 255, and every parser's last resort calls
			// a bare non-zero exit a crash ("Agent exited with code 255"). Letting
			// that win would skip the SSH checks below, so the outage dialog and the
			// availability retry, which both key on a network_error carrying
			// sshRemoteId, never fire and every queued message burns as a crash.
			const isSshTransportCrash =
				parserError?.type === 'agent_crashed' &&
				Boolean(managedProcess.sshRemoteId) &&
				isSshConnectionFailure(code);
			const providerError = isSshTransportCrash ? null : parserError;

			if (providerError === null && managedProcess.sshRemoteId) {
				const stderrToCheck = managedProcess.stderrBuffer || '';
				if (code !== 0 || stderrToCheck) {
					logger.info('[ProcessManager] Checking for SSH errors at exit', 'ProcessManager', {
						sessionId,
						exitCode: code,
						sshRemoteId: managedProcess.sshRemoteId,
						stderrLength: stderrToCheck.length,
						stderrPreview: stderrToCheck.substring(0, 300),
					});

					const sshError = matchSshErrorPattern(stderrToCheck);
					if (sshError) {
						sshExplicitError = {
							type: sshError.type,
							message: sshError.message,
							recoverable: sshError.recoverable,
							agentId: toolType,
							sessionId,
							sshRemoteId: managedProcess.sshRemoteId,
							timestamp: Date.now(),
							raw: { exitCode: code, stderr: stderrToCheck },
						};
						logger.info('[ProcessManager] SSH error detected at exit', 'ProcessManager', {
							sessionId,
							exitCode: code,
							errorType: sshError.type,
							errorMessage: sshError.message,
							stderrPreview: stderrToCheck.substring(0, 500),
						});
					} else if (code === SSH_CONNECTION_FAILED_EXIT_CODE) {
						// ssh itself failed and said so in words no pattern knows: a tunnel
						// (`tailcat Ping: context deadline exceeded`, `Connection closed by
						// UNKNOWN port 65535`) or a host that dropped mid-handshake. Without
						// this the turn just ended, with no error on the tab at all.
						const remote = getSshRemoteById(managedProcess.sshRemoteId);
						sshExplicitError = {
							type: 'network_error',
							message: describeSshUnreachable(
								remote ?? { name: '', host: managedProcess.sshRemoteId },
								stderrToCheck
							),
							recoverable: true,
							agentId: toolType,
							sessionId,
							sshRemoteId: managedProcess.sshRemoteId,
							timestamp: Date.now(),
							raw: { exitCode: code, stderr: stderrToCheck },
						};
						logger.info('[ProcessManager] SSH connection failure at exit', 'ProcessManager', {
							sessionId,
							sshRemoteId: managedProcess.sshRemoteId,
							stderrPreview: stderrToCheck.substring(0, 500),
						});
					} else if (code !== 0) {
						logger.warn(
							'[ProcessManager] SSH command failed without matching error pattern',
							'ProcessManager',
							{
								sessionId,
								exitCode: code,
								sshRemoteId: managedProcess.sshRemoteId,
								stderrPreview: stderrToCheck.substring(0, 500),
							}
						);
					}
				}
			}

			const facts: TurnFacts = {
				exitCode: code,
				// The close event's signal. `code` arrives here as `code || 0`, so a
				// process killed from outside would otherwise look like a clean exit
				// and its partial text like a finished answer. A stop Maestro asked
				// for never gets this far: it sets `interrupted` (see above).
				signal: signal ?? null,
				interrupted: false, // already gated above; resolver's rule 1 is moot here
				stderrText: managedProcess.stderrBuffer || '',
				stdoutText: managedProcess.stdoutBuffer || managedProcess.streamedText || '',
				explicitError: sshExplicitError,
				stdinError,
				capturedAnswerText: managedProcess.streamedText || undefined,
				resultMessageSeen: Boolean(managedProcess.resultEmitted),
			};

			// generalizeEmptyAnswerRule stays false: broadening the omp-only
			// "clean exit with nothing captured is a crash" rule to every
			// provider is a real, unreviewed behavior change (Open Question 2
			// in the turn contract) and is explicitly out of scope here.
			// `providerError` is reused rather than letting the resolver call
			// `detectErrorFromExit` a second time - it's already computed above
			// to decide whether the SSH fallback should even run.
			const result = resolveTurnOutcome(
				facts,
				{ detectErrorFromExit: () => providerError },
				{ providerId: toolType, sessionId },
				{ generalizeEmptyAnswerRule: false }
			);

			settlement = {
				outcome: result.outcome,
				answerCaptured: Boolean(managedProcess.streamedText?.trim()),
			};

			if (result.outcome === 'crashed') {
				let agentError = result.error;

				// resolveTurnOutcome flags omp's silent-clean-exit case as
				// `crashed` with no `error` payload (the message is provider-
				// specific, not something a generic resolver should author).
				// isStreamJsonMode is re-checked here because it isn't part of
				// TurnFacts - the original omp override required it too.
				if (!agentError && toolType === 'omp' && isStreamJsonMode) {
					agentError = {
						type: 'agent_crashed',
						message:
							'Oh My Pi exited without producing a response. The agent process ended early (for example right after startup) before sending any output. Please send your message again.',
						recoverable: true,
						agentId: toolType,
						sessionId,
						sshRemoteId: managedProcess.sshRemoteId,
						timestamp: Date.now(),
						raw: { exitCode: code },
					};
					logger.warn(
						'[ProcessManager] omp exited with no result, error, or output - surfacing recoverable error',
						'ProcessManager',
						{ sessionId, exitCode: code }
					);
				} else if (!agentError && signal) {
					// Killed by a signal nobody in Maestro sent. Whatever streamed before
					// it is a truncated answer, so the turn fails visibly instead of
					// settling as a finished one. Recoverable: sending again starts a
					// fresh process.
					agentError = {
						type: 'agent_crashed',
						message: `${getAgentDisplayName(toolType)} was terminated by ${signal} before it finished. Please send your message again.`,
						recoverable: true,
						agentId: toolType,
						sessionId,
						sshRemoteId: managedProcess.sshRemoteId,
						timestamp: Date.now(),
						raw: { exitCode: code, stderr: managedProcess.stderrBuffer || undefined },
					};
					logger.warn('[ProcessManager] Agent killed by an unrequested signal', 'ProcessManager', {
						sessionId,
						signal,
						answerCaptured: settlement.answerCaptured,
					});
				} else if (agentError) {
					logger.debug('[ProcessManager] Error detected from exit', 'ProcessManager', {
						sessionId,
						exitCode: code,
						errorType: agentError.type,
						errorMessage: agentError.message,
					});
				}

				if (agentError) {
					agentError.sessionId = sessionId;
					if (managedProcess.sshRemoteId) {
						agentError.sshRemoteId = managedProcess.sshRemoteId;
					}
					agentError.raw = { ...agentError.raw, command: managedProcess.command };
					emitAgentErrorAfterOutput(
						this.emitter,
						this.bufferManager,
						sessionId,
						managedProcess,
						agentError
					);
				}
			}
		}

		// Remove temporary CLI attachments, including Windows prompt files.
		if (managedProcess.tempFiles && managedProcess.tempFiles.length > 0) {
			cleanupTempFiles(managedProcess.tempFiles);
			managedProcess.tempFiles = undefined;
		}

		// Emit query-complete for batch mode processes. Listeners flush buffered data
		// and thinking text and send WakaTime heartbeats. No stats row is written from
		// it: the renderer records each turn, with its tokens and cost, and a second
		// writer here double-counted every Auto Run turn.
		if (isBatchMode && managedProcess.querySource) {
			const duration = Date.now() - managedProcess.startTime;
			this.emitter.emit('query-complete', sessionId, {
				sessionId,
				agentType: toolType,
				source: managedProcess.querySource,
				startTime: managedProcess.startTime,
				duration,
				projectPath: managedProcess.projectPath,
				tabId: managedProcess.tabId,
			});
			logger.debug('[ProcessManager] Query complete event emitted', 'ProcessManager', {
				sessionId,
				duration,
				source: managedProcess.querySource,
			});
		}

		// Final flush: ensure any data buffered during exit processing
		// (e.g., from jsonBuffer remainder or streamedText fallback) is emitted
		// before the exit event, so listeners see all data before exit fires.
		this.bufferManager.flushDataBuffer(sessionId, managedProcess);

		// Re-checked immediately before settling the turn: `flushDataBuffer` above
		// is async-adjacent enough that a replacement can still land between the
		// two points.
		if (this.isSuperseded(sessionId, managedProcess)) {
			logger.warn(
				'[ProcessManager] Session re-spawned during exit handling, suppressing exit event',
				'ProcessManager',
				{ sessionId, code }
			);
			return;
		}

		// Release ownership BEFORE notifying listeners. A replay handler can spawn
		// the next process synchronously from `exit`, and it must find the key free
		// rather than racing this one's teardown. Only OUR entry is deleted:
		// deleting unconditionally would untrack a successor that already claimed
		// the key, leaving a process the user cannot stop.
		if (this.processes.get(sessionId) === managedProcess) {
			this.processes.delete(sessionId);
		}
		// A call still open when the process exits (Claude's last assistant
		// message is closed only by the next mark) is finished here.
		for (const sample of managedProcess.callTimer?.finish() ?? []) {
			this.emitter.emit('token-speed', sessionId, managedProcess.toolType, sample);
		}
		if (
			settlement &&
			(settlement.outcome === 'completed' || settlement.outcome === 'completed-with-warning') &&
			managedProcess.streamedText?.trim()
		) {
			// The renderer can persist its transcript after this event. Consumers
			// that decide dependency readiness must see the final answer, never an
			// earlier partial snapshot that happened to look stable for two polls.
			settlement.answerTail = redactAnswerTail(managedProcess.streamedText);
			Object.defineProperty(settlement, 'nativeAnswer', {
				value: redactSecrets(managedProcess.streamedText),
				enumerable: false,
			});
		}
		this.emitter.emit('exit', sessionId, code, undefined, settlement);
	}

	/**
	 * True when a newer spawn has taken over this session id, so this process's
	 * remaining work must not touch shared per-session state.
	 *
	 * Generation first: it stays meaningful after the successor deletes its own
	 * map entry, which is exactly when an identity check silently starts passing
	 * again. The map comparison is kept as a fallback for processes registered
	 * without a generation.
	 */
	private isSuperseded(sessionId: string, managedProcess: ManagedProcess): boolean {
		if (isSupersededGeneration(sessionId, managedProcess.spawnGeneration)) return true;
		const current = this.processes.get(sessionId);
		return current !== undefined && current !== managedProcess;
	}

	/**
	 * For Copilot CLI batch sessions, block emitting `exit` until the
	 * authoritative `session.shutdown` event has been written to the
	 * on-disk events.jsonl, or activity has clearly stopped. On success
	 * also override `streamedText` with the disk-derived final answer
	 * so the downstream flush emits Copilot's real conclusion, not the
	 * possibly-stale text our parent process captured before it died.
	 *
	 * No-op for non-Copilot agents. For SSH-remote Copilot sessions the
	 * events file lives on the remote host, so the reads below go over SSH
	 * (resolved from `sshRemoteId`); without this the remote context gauge
	 * would stay stuck at 0% since `currentTokens` never appears on stdout.
	 */
	private async awaitCopilotShutdown(
		sessionId: string,
		managedProcess: ManagedProcess
	): Promise<void> {
		if (managedProcess.toolType !== 'copilot-cli') return;
		if (managedProcess.skipCopilotShutdownWait) return;
		const agentSessionId = managedProcess.agentSessionId;
		if (!agentSessionId) return;

		// Resolve the full SSH config for remote sessions. If the agent was
		// configured for SSH but the remote can't be resolved, skip rather than
		// reading a non-existent local file (which would never match).
		let sshRemote: SshRemoteConfig | null = null;
		if (managedProcess.sshRemoteId) {
			sshRemote = getSshRemoteById(managedProcess.sshRemoteId) ?? null;
			if (!sshRemote) {
				logger.warn(
					'[ProcessManager] Copilot SSH remote unresolved; skipping disk reconciliation',
					'ProcessManager',
					{ sessionId, agentSessionId, sshRemoteId: managedProcess.sshRemoteId }
				);
				return;
			}
		}

		let result: CopilotShutdownWaitResult;
		try {
			result = await waitForCopilotShutdown(agentSessionId, { sshRemote });
		} catch (err) {
			logger.warn('[ProcessManager] Copilot shutdown wait threw', 'ProcessManager', {
				sessionId,
				agentSessionId,
				error: String(err),
			});
			return;
		}

		logger.info('[ProcessManager] Copilot shutdown wait completed', 'ProcessManager', {
			sessionId,
			agentSessionId,
			result,
		});

		if (result !== 'observed') return;

		try {
			const finalAnswer = await readCopilotFinalAnswer(agentSessionId, undefined, sshRemote);
			if (finalAnswer && finalAnswer.content) {
				managedProcess.streamedText = finalAnswer.content;
			}
		} catch (err) {
			logger.warn('[ProcessManager] Failed to read Copilot final answer', 'ProcessManager', {
				sessionId,
				agentSessionId,
				error: String(err),
			});
		}

		// Disk-derived usage snapshot. Copilot writes per-turn token counts and
		// the live `currentTokens` context-window state ONLY into the on-disk
		// `session.shutdown` event in batch mode; the stdout stream never
		// carries them, so the streaming usage path emits nothing and the
		// context gauge stays at 0% for every tab. Read it now and emit a
		// `usage` event with the same shape the parser would have produced if
		// session.shutdown had appeared on stdout. See the docstring on
		// `readCopilotShutdownUsage` for the field-mapping rationale.
		try {
			const usage = await readCopilotShutdownUsage(agentSessionId, undefined, sshRemote);
			if (usage) {
				const contextWindow =
					managedProcess.contextWindow && managedProcess.contextWindow > 0
						? managedProcess.contextWindow
						: FALLBACK_CONTEXT_WINDOW;
				// This method has its own awaits (the shutdown wait plus two disk
				// reads), so a replacement can claim the session id before we get
				// here - and `usage` is keyed by sessionId alone, so it would land on
				// the live successor and misreport its context gauge with the dead
				// turn's token counts. handleExit's guard runs only after this method
				// RETURNS, so it cannot cover this emit.
				if (this.isSuperseded(sessionId, managedProcess)) {
					logger.warn(
						'[ProcessManager] Session re-spawned during Copilot reconciliation, dropping usage',
						'ProcessManager',
						{ sessionId, agentSessionId }
					);
					return;
				}
				this.emitter.emit('usage', sessionId, {
					inputTokens: usage.inputTokens,
					outputTokens: usage.outputTokens,
					cacheReadInputTokens: usage.cacheReadInputTokens,
					cacheCreationInputTokens: usage.cacheCreationInputTokens,
					...sumInputCacheWrites(usage),
					totalCostUsd: 0,
					contextWindow,
					reasoningTokens: usage.reasoningTokens,
				});
			}
		} catch (err) {
			logger.warn('[ProcessManager] Failed to read Copilot disk-derived usage', 'ProcessManager', {
				sessionId,
				agentSessionId,
				error: String(err),
			});
		}
	}

	/**
	 * Handle batch mode exit - parse accumulated JSON
	 */
	private handleBatchModeExit(sessionId: string, managedProcess: ManagedProcess): void {
		const overflowState = managedProcess as ManagedProcess & BatchJsonOverflowState;
		if (overflowState.jsonBufferOverflow) {
			const limitBytes = overflowState.jsonBufferOverflowLimit ?? MAX_BATCH_JSON_BUFFER_CHARS;
			const limitMb = Math.round(limitBytes / (1024 * 1024));
			logger.error(
				'[ProcessManager] Batch JSON response exceeded output limit; rejecting truncated reply',
				'ProcessManager',
				{
					sessionId,
					toolType: managedProcess.toolType,
					limitBytes,
					bufferedLength: managedProcess.jsonBuffer?.length ?? 0,
				}
			);
			const agentError: AgentError = {
				type: 'unknown',
				message: `${getAgentDisplayName(managedProcess.toolType)} output exceeded the ${limitMb} MB batch response limit and was truncated. Try narrowing the request or asking for a shorter response.`,
				recoverable: true,
				agentId: managedProcess.toolType,
				sessionId,
				...(managedProcess.sshRemoteId ? { sshRemoteId: managedProcess.sshRemoteId } : {}),
				timestamp: Date.now(),
				raw: {
					stderr: `Batch JSON output exceeded ${limitBytes} byte limit`,
				},
			};
			emitAgentErrorAfterOutput(
				this.emitter,
				this.bufferManager,
				sessionId,
				managedProcess,
				agentError
			);
			return;
		}

		try {
			const jsonResponse = JSON.parse(managedProcess.jsonBuffer!);

			// Emit the result text (only once per process)
			if (jsonResponse.result && !managedProcess.resultEmitted) {
				managedProcess.resultEmitted = true;
				// Record the answer so the exit settlement knows one was captured
				managedProcess.streamedText = jsonResponse.result;
				this.emitter.emit('data', sessionId, jsonResponse.result);
			}

			// Emit session_id if present (only once per process)
			if (jsonResponse.session_id && !managedProcess.sessionIdEmitted) {
				managedProcess.sessionIdEmitted = true;
				this.emitter.emit('session-id', sessionId, jsonResponse.session_id);
			}

			// Extract and emit usage statistics
			if (
				jsonResponse.modelUsage ||
				jsonResponse.usage ||
				jsonResponse.total_cost_usd !== undefined
			) {
				const usageStats = aggregateModelUsage(
					jsonResponse.modelUsage,
					jsonResponse.usage || {},
					jsonResponse.total_cost_usd || 0
				);
				this.emitter.emit('usage', sessionId, usageStats);
			}
		} catch (error) {
			// A SyntaxError here just means the agent didn't answer with JSON: in
			// batch mode some agents fall back to plain prose ("Hello. I'm ...") or
			// emit a TUI frame with box-drawing characters when they can't honor
			// the JSON output flag. That's an expected shape we already recover
			// from by emitting the raw buffer below, so it isn't worth a Sentry
			// report. Anything else thrown out of the block above (a real fault in
			// aggregateModelUsage or an emit handler) still gets captured. (MAESTRO-V9)
			if (!(error instanceof SyntaxError)) {
				void captureException(error);
			}
			logger.warn('[ProcessManager] Failed to parse JSON response', 'ProcessManager', {
				sessionId,
				error: String(error),
			});
			// Emit raw buffer as fallback
			this.emitter.emit('data', sessionId, managedProcess.jsonBuffer!);
		}
	}

	/**
	 * An `agent_not_installed` error when the evidence says the agent's CLI could
	 * not be started at all, or null when it ran (and failed some other way).
	 *
	 * Local agents only. Over SSH the binary lives on the remote host, where a
	 * missing CLI is already reported by the SSH error bank - and the install
	 * command named here would be for the wrong machine. Terminal shells are not
	 * agents, so a 127 from a command typed into one is the user's business.
	 */
	private notInstalledError(
		sessionId: string,
		managedProcess: ManagedProcess,
		evidence: MissingBinaryEvidence
	): AgentError | null {
		if (managedProcess.sshRemoteId || managedProcess.isTerminal) return null;
		if (managedProcess.toolType === 'terminal') return null;
		const missingBinary = classifyMissingBinary(evidence);
		if (!missingBinary) return null;
		return {
			type: 'agent_not_installed',
			message: agentNotInstalledMessage(
				managedProcess.toolType,
				missingBinary.reason,
				process.platform,
				missingBinary.runtime
			),
			recoverable: true,
			agentId: managedProcess.toolType,
			sessionId,
			timestamp: Date.now(),
			raw: {
				exitCode: evidence.exitCode ?? undefined,
				stderr: evidence.stderr,
			},
		};
	}

	/**
	 * Handle process error event (spawn failures, etc.)
	 */
	handleError(sessionId: string, error: Error): void {
		const managedProcess = this.processes.get(sessionId);

		logger.error('[ProcessManager] Child process error', 'ProcessManager', {
			sessionId,
			error: error.message,
		});

		// Emit agent error for process spawn failures. ENOENT means the binary is
		// not there at all, which the user fixes by installing it - not by
		// restarting an agent that can never start.
		const notInstalled = managedProcess
			? this.notInstalledError(sessionId, managedProcess, {
					errorCode: (error as NodeJS.ErrnoException).code,
					stderr: error.message,
					command: managedProcess.command,
				})
			: null;
		if (managedProcess && !managedProcess.errorEmitted && notInstalled) {
			managedProcess.errorEmitted = true;
			this.emitter.emit('agent-error', sessionId, notInstalled);
		} else if (managedProcess && !managedProcess.errorEmitted) {
			managedProcess.errorEmitted = true;
			const agentError: AgentError = {
				type: 'agent_crashed',
				message: `Agent process error: ${error.message}`,
				recoverable: true,
				agentId: managedProcess.toolType,
				sessionId,
				sshRemoteId: managedProcess.sshRemoteId,
				timestamp: Date.now(),
				raw: {
					stderr: error.message,
				},
			};
			this.emitter.emit('agent-error', sessionId, agentError);
		}

		// Remove temporary CLI attachments on process errors as well.
		if (managedProcess?.tempFiles && managedProcess.tempFiles.length > 0) {
			cleanupTempFiles(managedProcess.tempFiles);
			managedProcess.tempFiles = undefined;
		}

		this.emitter.emit('data', sessionId, `[error] ${error.message}`);
		this.emitter.emit('exit', sessionId, 1, undefined, {
			outcome: 'crashed',
			answerCaptured: false,
		});
		this.processes.delete(sessionId);
	}
}
