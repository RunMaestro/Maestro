/**
 * Tests for src/main/process-manager/handlers/ExitHandler.ts
 *
 * Covers the ExitHandler class, specifically:
 * - Processing remaining jsonBuffer in stream-json mode at exit
 * - Final data buffer flush before emitting exit event
 * - Emitting accumulated streamedText when no result was emitted
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

// ── Mocks ──────────────────────────────────────────────────────────────────

vi.mock('../../../../shared/maestro-lib/parsers/error-patterns', () => ({
	getErrorPatterns: vi.fn(() => ({})),
	matchErrorPattern: vi.fn(() => null),
	matchSshErrorPattern: vi.fn(() => null),
	stripJsonEventLines: vi.fn((text: string) => text),
	isClaudeLimitNotice: vi.fn(() => false),
}));

vi.mock('../../../../shared/maestro-lib/parsers/usage-aggregator', () => ({
	aggregateModelUsage: vi.fn(() => ({
		inputTokens: 100,
		outputTokens: 50,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		totalCostUsd: 0.01,
		contextWindow: 200000,
	})),
}));

vi.mock('../../../../main/process-manager/utils/imageUtils', () => ({
	cleanupTempFiles: vi.fn(),
}));

// SSH config resolution: real getters require initialized stores, which don't
// exist in unit tests. Mock so each test controls whether the remote resolves.
vi.mock('../../../../main/stores/getters', () => ({
	getSshRemoteById: vi.fn(() => null),
}));

const mockNoteSshExit = vi.fn();
vi.mock('../../../../main/ssh-reachability', () => ({
	noteSshExit: (...args: unknown[]) => mockNoteSshExit(...args),
}));

// For SSH-remote Copilot sessions the events file is read over SSH via
// remote-fs. Mock the two read paths the shutdown reconciliation uses.
// The Copilot shutdown wait is the one suspension point inside handleExit, so
// tests that need a replacement to appear mid-flight drive it from here. Spied
// rather than stubbed: the existing Copilot reconciliation tests exercise the
// real implementation, and only the re-spawn tests override it.
vi.mock('../../../../main/process-manager/CopilotShutdownWaiter', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../../main/process-manager/CopilotShutdownWaiter')>();
	return { ...actual, waitForCopilotShutdown: vi.fn(actual.waitForCopilotShutdown) };
});

vi.mock('../../../../main/utils/remote-fs', () => ({
	readFileRemote: vi.fn(),
	readFileTailRemote: vi.fn(),
}));

// ── Imports (after mocks) ──────────────────────────────────────────────────

import { ExitHandler } from '../../../../main/process-manager/handlers/ExitHandler';
import { StdoutHandler } from '../../../../main/process-manager/handlers/StdoutHandler';
import { ClaudeOutputParser } from '../../../../shared/maestro-lib/parsers/claude-output-parser';
import { CodexOutputParser } from '../../../../main/parsers/codex-output-parser';
import {
	nextSpawnGeneration,
	resetSpawnGenerationsForTest,
} from '../../../../main/process-manager/generation';
import { DataBufferManager } from '../../../../main/process-manager/handlers/DataBufferManager';
import { captureException } from '../../../../main/utils/sentry';
import { matchSshErrorPattern } from '../../../../shared/maestro-lib/parsers/error-patterns';
import { getSshRemoteById } from '../../../../main/stores/getters';
import { readFileRemote, readFileTailRemote } from '../../../../main/utils/remote-fs';
import { waitForCopilotShutdown } from '../../../../main/process-manager/CopilotShutdownWaiter';
import { cleanupTempFiles } from '../../../../main/process-manager/utils/imageUtils';
const { waitForCopilotShutdown: actualWaitForCopilotShutdown } = await vi.importActual<
	typeof import('../../../../main/process-manager/CopilotShutdownWaiter')
>('../../../../main/process-manager/CopilotShutdownWaiter');
import type {
	AgentError,
	ManagedProcess,
	TurnSettlement,
} from '../../../../main/process-manager/types';
import type { AgentOutputParser, ParsedEvent } from '../../../../main/parsers';

// ── Helpers ────────────────────────────────────────────────────────────────

function createMockProcess(overrides: Partial<ManagedProcess> = {}): ManagedProcess {
	return {
		sessionId: 'test-session',
		toolType: 'claude-code',
		cwd: '/tmp',
		pid: 1234,
		isTerminal: false,
		startTime: Date.now(),
		isStreamJsonMode: false,
		isBatchMode: false,
		jsonBuffer: '',
		stdoutBuffer: '',
		stderrBuffer: '',
		contextWindow: 200000,
		lastUsageTotals: undefined,
		usageIsCumulative: undefined,
		sessionIdEmitted: false,
		resultEmitted: false,
		errorEmitted: false,
		outputParser: undefined,
		sshRemoteId: undefined,
		sshRemoteHost: undefined,
		streamedText: '',
		...overrides,
	} as ManagedProcess;
}

function createMockOutputParser(overrides: Partial<AgentOutputParser> = {}): AgentOutputParser {
	return {
		agentId: 'claude-code',
		parseJsonLine: vi.fn(() => null),
		extractUsage: vi.fn(() => null),
		extractSessionId: vi.fn(() => null),
		extractSlashCommands: vi.fn(() => null),
		isResultMessage: vi.fn(() => false),
		detectErrorFromLine: vi.fn(() => null),
		detectErrorFromParsed: vi.fn(() => null),
		detectErrorFromExit: vi.fn(() => null),
		...overrides,
	} as unknown as AgentOutputParser;
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('ExitHandler', () => {
	let processes: Map<string, ManagedProcess>;
	let emitter: EventEmitter;
	let bufferManager: DataBufferManager;
	let exitHandler: ExitHandler;

	beforeEach(() => {
		vi.mocked(cleanupTempFiles).mockClear();
		processes = new Map();
		emitter = new EventEmitter();
		bufferManager = new DataBufferManager(processes, emitter);
		exitHandler = new ExitHandler({ processes, emitter, bufferManager });
		// Generations are module state and only ever count up, so they must be
		// reset between tests or a later test inherits a stale high-water mark.
		resetSpawnGenerationsForTest();
		// Default: no SSH remote resolves and no remote reads happen. Individual
		// SSH tests override these. Reset so per-test mock values don't leak.
		vi.mocked(getSshRemoteById)
			.mockReset()
			.mockReturnValue(null as never);
		vi.mocked(readFileRemote).mockReset();
		vi.mocked(readFileTailRemote).mockReset();
		// Restore the real shutdown wait; only the re-spawn tests replace it.
		vi.mocked(waitForCopilotShutdown).mockReset();
		vi.mocked(waitForCopilotShutdown).mockImplementation(actualWaitForCopilotShutdown);
	});

	describe('stream-json jsonBuffer processing at exit', () => {
		it.each([
			{ streamedText: '', resultEmitted: false },
			{ streamedText: 'The final answer.', resultEmitted: false },
			{ streamedText: 'The final answer.', resultEmitted: true },
		])(
			'emits a trailing warning without changing answer handling: %j',
			async ({ streamedText, resultEmitted }) => {
				const proc = createMockProcess({
					isStreamJsonMode: true,
					toolType: 'codex',
					jsonBuffer: JSON.stringify({
						type: 'item.completed',
						item: { type: 'error', message: 'Ignored setting' },
					}),
					outputParser: new CodexOutputParser(),
					streamedText,
					resultEmitted,
				});
				processes.set('test-session', proc);
				const stderrSpy = vi.fn();
				const dataSpy = vi.fn();
				const thinkingSpy = vi.fn();
				const errorSpy = vi.fn();
				emitter.on('stderr', stderrSpy);
				emitter.on('data', dataSpy);
				emitter.on('thinking-chunk', thinkingSpy);
				emitter.on('agent-error', errorSpy);

				await exitHandler.handleExit('test-session', 0);

				expect(stderrSpy).toHaveBeenCalledExactlyOnceWith(
					'test-session',
					'Codex warning: Ignored setting\n'
				);
				if (streamedText && !resultEmitted) {
					expect(dataSpy).toHaveBeenCalledExactlyOnceWith('test-session', streamedText);
				} else {
					expect(dataSpy).not.toHaveBeenCalled();
				}
				expect(thinkingSpy).not.toHaveBeenCalled();
				expect(errorSpy).not.toHaveBeenCalled();
				expect(proc.errorEmitted).toBe(false);
				expect(proc.resultEmitted).toBe(Boolean(streamedText));
				expect(proc.streamedText).toBe(streamedText);
				expect(proc.stderrBuffer).toBe('');
				expect(proc.stdoutBuffer).toBe('');
				expect(proc.jsonBuffer).toBe('');
			}
		);

		it('still reports a nonzero exit after displaying a trailing warning', async () => {
			const parser = new CodexOutputParser();
			const detectExitSpy = vi.spyOn(parser, 'detectErrorFromExit');
			const proc = createMockProcess({
				isStreamJsonMode: true,
				toolType: 'codex',
				jsonBuffer: JSON.stringify({
					type: 'item.completed',
					item: { type: 'error', message: 'Optional integration is unavailable' },
				}),
				stderrBuffer: 'Underlying process diagnostic',
				outputParser: parser,
			});
			processes.set('test-session', proc);
			const stderrSpy = vi.fn();
			const errorSpy = vi.fn();
			const dataSpy = vi.fn();
			emitter.on('stderr', stderrSpy);
			emitter.on('agent-error', errorSpy);
			emitter.on('data', dataSpy);

			await exitHandler.handleExit('test-session', 1);

			expect(stderrSpy).toHaveBeenCalledExactlyOnceWith(
				'test-session',
				'Codex warning: Optional integration is unavailable\n'
			);
			expect(detectExitSpy).toHaveBeenCalledWith(1, 'Underlying process diagnostic', '');
			expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
				'test-session',
				expect.objectContaining({ type: 'agent_crashed', message: 'Agent exited with code 1' })
			);
			expect(dataSpy).not.toHaveBeenCalled();
			expect(proc.errorEmitted).toBe(true);
			expect(proc.resultEmitted).toBe(false);
			expect(proc.stderrBuffer).toBe('Underlying process diagnostic');
		});

		it('should process remaining jsonBuffer content as a result message', async () => {
			const resultJson = '{"type":"result","result":"Auth Bug Fix","session_id":"abc"}';
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => ({
					type: 'result',
					text: 'Auth Bug Fix',
					sessionId: 'abc',
				})) as unknown as AgentOutputParser['parseJsonLine'],
				isResultMessage: vi.fn(() => true) as unknown as AgentOutputParser['isResultMessage'],
			});

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: resultJson,
				outputParser: mockParser,
			});
			processes.set('test-session', proc);

			const dataEvents: string[] = [];
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));

			await exitHandler.handleExit('test-session', 0);

			expect(mockParser.parseJsonLine).toHaveBeenCalledWith(resultJson);
			expect(mockParser.isResultMessage).toHaveBeenCalled();
			expect(dataEvents).toContain('Auth Bug Fix');
		});

		it('hands the flushed line on as a parsed event when something is subscribed', async () => {
			// The last line of a stream that ended without a newline never passes
			// through StdoutHandler, so this is the only place it can be handed on.
			const resultJson = '{"type":"result","result":"Auth Bug Fix","session_id":"abc"}';
			const event = { type: 'result', text: 'Auth Bug Fix', sessionId: 'abc' };
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => event) as unknown as AgentOutputParser['parseJsonLine'],
				isResultMessage: vi.fn(() => true) as unknown as AgentOutputParser['isResultMessage'],
			});
			processes.set(
				'test-session',
				createMockProcess({
					isStreamJsonMode: true,
					isBatchMode: true,
					jsonBuffer: resultJson,
					outputParser: mockParser,
				})
			);

			const order: string[] = [];
			const parsedEvents: unknown[][] = [];
			emitter.on('parsed-event', (...args: unknown[]) => {
				order.push('parsed-event');
				parsedEvents.push(args);
			});
			emitter.on('exit', () => order.push('exit'));

			await exitHandler.handleExit('test-session', 0);

			expect(parsedEvents).toEqual([['test-session', event]]);
			// Ahead of the exit, so the line belongs to the turn that printed it.
			expect(order).toEqual(['parsed-event', 'exit']);
		});

		it('does not emit a parsed event for the flushed line while nobody is subscribed', async () => {
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => ({
					type: 'result',
					text: 'Auth Bug Fix',
				})) as unknown as AgentOutputParser['parseJsonLine'],
				isResultMessage: vi.fn(() => true) as unknown as AgentOutputParser['isResultMessage'],
			});
			processes.set(
				'test-session',
				createMockProcess({
					isStreamJsonMode: true,
					isBatchMode: true,
					jsonBuffer: '{"type":"result","result":"Auth Bug Fix"}',
					outputParser: mockParser,
				})
			);
			const emitSpy = vi.spyOn(emitter, 'emit');

			await exitHandler.handleExit('test-session', 0);

			expect(emitSpy.mock.calls.filter((call) => call[0] === 'parsed-event')).toEqual([]);
			expect(emitSpy.mock.calls.some((call) => call[0] === 'exit')).toBe(true);
		});

		it('emits an error, not data, when the trailing envelope reports a failure', async () => {
			// A CLI that reports its failure in-band and then exits 0 used to settle
			// the turn with nothing at all: isResultMessage rejects the error event,
			// and detectErrorFromExit returns null on exit code 0.
			const errorJson = '{"event":"result","result":{"error":"quota exhausted"}}';
			const raw = JSON.parse(errorJson);
			const agentError = {
				type: 'rate_limited',
				message: 'quota exhausted',
				recoverable: true,
				agentId: 'antigravity',
				timestamp: 0,
			};
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => ({
					type: 'error',
					text: 'quota exhausted',
					raw,
				})) as unknown as AgentOutputParser['parseJsonLine'],
				isResultMessage: vi.fn(() => false) as unknown as AgentOutputParser['isResultMessage'],
				detectErrorFromParsed: vi.fn(
					() => agentError
				) as unknown as AgentOutputParser['detectErrorFromParsed'],
			});

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: errorJson,
				outputParser: mockParser,
			});
			processes.set('test-session', proc);

			const dataEvents: string[] = [];
			const errorEvents: unknown[] = [];
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));
			emitter.on('agent-error', (_sid: string, err: unknown) => errorEvents.push(err));

			await exitHandler.handleExit('test-session', 0);

			expect(mockParser.detectErrorFromParsed).toHaveBeenCalledWith(raw);
			expect(errorEvents).toHaveLength(1);
			expect(errorEvents[0]).toMatchObject({
				type: 'rate_limited',
				sessionId: 'test-session',
			});
			// The failure text must never reach the user as the agent's answer.
			expect(dataEvents).not.toContain('quota exhausted');
			expect(proc.errorEmitted).toBe(true);
		});

		it('suppresses that trailing failure envelope when the user interrupted the turn', async () => {
			// `interrupt()` sets `interrupted` before signalling, so anything the CLI
			// flushes on its way out is a consequence of the Stop, not a turn failure.
			// Raising it would show a red error and arm recovery for a turn the user
			// deliberately abandoned.
			const errorJson = '{"event":"result","result":{"error":"cancelled"}}';
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => ({
					type: 'error',
					text: 'cancelled',
					raw: JSON.parse(errorJson),
				})) as unknown as AgentOutputParser['parseJsonLine'],
				isResultMessage: vi.fn(() => false) as unknown as AgentOutputParser['isResultMessage'],
				detectErrorFromParsed: vi.fn(() => ({
					type: 'unknown',
					message: 'cancelled',
					recoverable: true,
					agentId: 'grok',
					timestamp: 0,
				})) as unknown as AgentOutputParser['detectErrorFromParsed'],
			});

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: errorJson,
				outputParser: mockParser,
				interrupted: true,
			});
			processes.set('test-session', proc);

			const errorEvents: unknown[] = [];
			emitter.on('agent-error', (_sid: string, err: unknown) => errorEvents.push(err));

			await exitHandler.handleExit('test-session', 0);

			expect(errorEvents).toHaveLength(0);
			expect(proc.errorEmitted).toBe(false);
		});

		it('captures the provider session id from a failed trailing envelope', async () => {
			// When the flushed line is the only event of the run, this is the sole
			// chance to record the id. Losing it means a retry of a RECOVERABLE error
			// starts a fresh conversation instead of resuming the failed one.
			const errorJson =
				'{"event":"result","result":{"conversation_id":"conv-42","error":"quota exhausted"}}';
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => ({
					type: 'error',
					text: 'quota exhausted',
					raw: JSON.parse(errorJson),
				})) as unknown as AgentOutputParser['parseJsonLine'],
				isResultMessage: vi.fn(() => false) as unknown as AgentOutputParser['isResultMessage'],
				extractSessionId: vi.fn(
					() => 'conv-42'
				) as unknown as AgentOutputParser['extractSessionId'],
				detectErrorFromParsed: vi.fn(() => ({
					type: 'rate_limited',
					message: 'quota exhausted',
					recoverable: true,
					agentId: 'antigravity',
					timestamp: 0,
				})) as unknown as AgentOutputParser['detectErrorFromParsed'],
			});

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: errorJson,
				outputParser: mockParser,
			});
			processes.set('test-session', proc);

			const sessionIdEvents: string[] = [];
			emitter.on('session-id', (_sid: string, agentSessionId: string) =>
				sessionIdEvents.push(agentSessionId)
			);

			await exitHandler.handleExit('test-session', 0);

			expect(sessionIdEvents).toEqual(['conv-42']);
			expect(proc.agentSessionId).toBe('conv-42');
		});

		it('captures the provider session id from a successful trailing envelope', async () => {
			const resultJson = '{"event":"result","result":{"conversation_id":"conv-7","response":"hi"}}';
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => ({
					type: 'result',
					text: 'hi',
					raw: JSON.parse(resultJson),
				})) as unknown as AgentOutputParser['parseJsonLine'],
				isResultMessage: vi.fn(() => true) as unknown as AgentOutputParser['isResultMessage'],
				extractSessionId: vi.fn(() => 'conv-7') as unknown as AgentOutputParser['extractSessionId'],
			});

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: resultJson,
				outputParser: mockParser,
			});
			processes.set('test-session', proc);

			const sessionIdEvents: string[] = [];
			emitter.on('session-id', (_sid: string, agentSessionId: string) =>
				sessionIdEvents.push(agentSessionId)
			);

			await exitHandler.handleExit('test-session', 0);

			expect(sessionIdEvents).toEqual(['conv-7']);
		});

		it('does not re-emit a session id already reported mid-stream', async () => {
			const errorJson =
				'{"event":"result","result":{"conversation_id":"conv-42","error":"quota exhausted"}}';
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => ({
					type: 'error',
					text: 'quota exhausted',
					raw: JSON.parse(errorJson),
				})) as unknown as AgentOutputParser['parseJsonLine'],
				isResultMessage: vi.fn(() => false) as unknown as AgentOutputParser['isResultMessage'],
				extractSessionId: vi.fn(
					() => 'conv-42'
				) as unknown as AgentOutputParser['extractSessionId'],
				detectErrorFromParsed: vi.fn(() => ({
					type: 'rate_limited',
					message: 'quota exhausted',
					recoverable: true,
					agentId: 'antigravity',
					timestamp: 0,
				})) as unknown as AgentOutputParser['detectErrorFromParsed'],
			});

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: errorJson,
				outputParser: mockParser,
			});
			proc.sessionIdEmitted = true;
			processes.set('test-session', proc);

			const sessionIdEvents: string[] = [];
			emitter.on('session-id', (_sid: string, agentSessionId: string) =>
				sessionIdEvents.push(agentSessionId)
			);

			await exitHandler.handleExit('test-session', 0);

			expect(sessionIdEvents).toEqual([]);
			// Still recorded on the process, matching emitSessionIdIfNeeded.
			expect(proc.agentSessionId).toBe('conv-42');
		});

		it('does not leak the raw envelope as data when classification throws', async () => {
			// The catch around this flush exists for ONE expected condition - a
			// malformed last line - and its fallback is to emit that line raw. If it
			// also wrapped classification, a defect in detectErrorFromParsed would be
			// swallowed and the failed envelope's JSON would be printed to the user as
			// though it were the agent's answer.
			const errorJson = '{"event":"result","result":{"error":"quota exhausted"}}';
			const boom = new Error('classifier blew up');
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => ({
					type: 'error',
					text: 'quota exhausted',
					raw: JSON.parse(errorJson),
				})) as unknown as AgentOutputParser['parseJsonLine'],
				isResultMessage: vi.fn(() => false) as unknown as AgentOutputParser['isResultMessage'],
				detectErrorFromParsed: vi.fn(() => {
					throw boom;
				}) as unknown as AgentOutputParser['detectErrorFromParsed'],
			});

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: errorJson,
				outputParser: mockParser,
			});
			processes.set('test-session', proc);

			const dataEvents: string[] = [];
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));

			await expect(exitHandler.handleExit('test-session', 0)).rejects.toThrow('classifier blew up');

			expect(dataEvents).not.toContain(errorJson);
		});

		it('still emits a malformed trailing line as raw data', async () => {
			const malformed = '{"event":"result","result":{ truncated';
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => {
					throw new SyntaxError('Unexpected end of JSON input');
				}) as unknown as AgentOutputParser['parseJsonLine'],
			});

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: malformed,
				outputParser: mockParser,
			});
			processes.set('test-session', proc);

			const dataEvents: string[] = [];
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));

			await exitHandler.handleExit('test-session', 0);

			expect(dataEvents).toContain(malformed);
		});

		it('does not double-report a trailing error already emitted from stdout', async () => {
			const errorJson = '{"event":"result","result":{"error":"quota exhausted"}}';
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => ({
					type: 'error',
					text: 'quota exhausted',
					raw: JSON.parse(errorJson),
				})) as unknown as AgentOutputParser['parseJsonLine'],
				isResultMessage: vi.fn(() => false) as unknown as AgentOutputParser['isResultMessage'],
				detectErrorFromParsed: vi.fn(() => ({
					type: 'rate_limited',
					message: 'quota exhausted',
					recoverable: true,
					agentId: 'antigravity',
					timestamp: 0,
				})) as unknown as AgentOutputParser['detectErrorFromParsed'],
			});

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: errorJson,
				outputParser: mockParser,
			});
			proc.errorEmitted = true;
			processes.set('test-session', proc);

			const errorEvents: unknown[] = [];
			emitter.on('agent-error', (_sid: string, err: unknown) => errorEvents.push(err));

			await exitHandler.handleExit('test-session', 0);

			expect(mockParser.detectErrorFromParsed).not.toHaveBeenCalled();
			expect(errorEvents).toHaveLength(0);
		});

		it('should not process jsonBuffer if already empty', async () => {
			const mockParser = createMockOutputParser();

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: '',
				outputParser: mockParser,
			});
			processes.set('test-session', proc);

			await exitHandler.handleExit('test-session', 0);

			expect(mockParser.parseJsonLine).not.toHaveBeenCalled();
		});

		it('should not process jsonBuffer if resultEmitted is already true', async () => {
			const resultJson = '{"type":"result","result":"Tab Name"}';
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => ({
					type: 'result',
					text: 'Tab Name',
				})) as unknown as AgentOutputParser['parseJsonLine'],
				isResultMessage: vi.fn(() => true) as unknown as AgentOutputParser['isResultMessage'],
			});

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: resultJson,
				outputParser: mockParser,
				resultEmitted: true, // Already emitted during stdout processing
			});
			processes.set('test-session', proc);

			const dataEvents: string[] = [];
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));

			await exitHandler.handleExit('test-session', 0);

			// parseJsonLine is called, but data should NOT be emitted again
			expect(dataEvents).not.toContain('Tab Name');
		});

		it('should emit raw line as data when JSON parsing fails', async () => {
			const invalidJson = 'not valid json at all';
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => {
					throw new Error('JSON parse error');
				}) as unknown as AgentOutputParser['parseJsonLine'],
			});

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: invalidJson,
				outputParser: mockParser,
			});
			processes.set('test-session', proc);

			const dataEvents: string[] = [];
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));

			await exitHandler.handleExit('test-session', 0);

			expect(dataEvents).toContain(invalidJson);
		});

		// Regression (MAESTRO-V9): in plain batch mode the whole jsonBuffer is
		// JSON.parse'd at exit. Agents that ignore the JSON output flag answer with
		// prose or a box-drawing TUI frame instead, which threw a SyntaxError that
		// we reported to Sentry on every occurrence - even though the raw-buffer
		// fallback below already recovers the output for the user.
		describe('batch mode exit with non-JSON output', () => {
			beforeEach(() => {
				vi.mocked(captureException).mockClear();
			});

			it.each([
				['plain prose', "Hello. I'm Claude, an AI assistant."],
				['a box-drawing TUI frame', '┌────────────┐\n│ review doc │\n└────────────┘'],
			])('emits %s as raw data without reporting to Sentry', async (_label, output) => {
				const proc = createMockProcess({
					isBatchMode: true,
					isStreamJsonMode: false,
					jsonBuffer: output,
				});
				processes.set('test-session', proc);

				const dataEvents: string[] = [];
				emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));

				await exitHandler.handleExit('test-session', 0);

				expect(dataEvents).toContain(output);
				expect(captureException).not.toHaveBeenCalled();
			});

			it('still reports a non-SyntaxError fault raised while handling valid JSON', async () => {
				// A genuine bug downstream of the parse (here: a throwing usage
				// aggregator) must keep reaching Sentry - only SyntaxError is expected.
				const { aggregateModelUsage } = await import('../../../../main/parsers/usage-aggregator');
				vi.mocked(aggregateModelUsage).mockImplementationOnce(() => {
					throw new TypeError('usage aggregation blew up');
				});

				const proc = createMockProcess({
					isBatchMode: true,
					isStreamJsonMode: false,
					jsonBuffer: '{"result":"done","total_cost_usd":0.01}',
				});
				processes.set('test-session', proc);

				await exitHandler.handleExit('test-session', 0);

				expect(captureException).toHaveBeenCalledWith(expect.any(TypeError));
			});
		});

		it('should use streamedText as fallback when result event has no text', async () => {
			const resultJson = '{"type":"result"}';
			const mockParser = createMockOutputParser({
				parseJsonLine: vi.fn(() => ({
					type: 'result',
					text: '', // Empty text
				})) as unknown as AgentOutputParser['parseJsonLine'],
				isResultMessage: vi.fn(() => true) as unknown as AgentOutputParser['isResultMessage'],
			});

			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				jsonBuffer: resultJson,
				outputParser: mockParser,
				streamedText: 'Accumulated streaming text',
			});
			processes.set('test-session', proc);

			const dataEvents: string[] = [];
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));

			await exitHandler.handleExit('test-session', 0);

			expect(dataEvents).toContain('Accumulated streaming text');
		});
	});

	describe('held in-turn error notice at exit', () => {
		const heldError: AgentError = {
			type: 'unknown',
			message: 'server_error',
			recoverable: true,
			agentId: 'claude-code',
			sessionId: 'test-session',
			timestamp: 1,
		};

		it('emits the held notice before the exit event', async () => {
			const proc = createMockProcess({
				isStreamJsonMode: true,
				outputParser: createMockOutputParser(),
				provisionalError: heldError,
			});
			processes.set('test-session', proc);

			const order: string[] = [];
			emitter.on('agent-error', (_sid: string, error: AgentError) =>
				order.push(`agent-error:${error.message}`)
			);
			emitter.on('exit', () => order.push('exit'));

			await exitHandler.handleExit('test-session', 0);

			expect(order).toEqual(['agent-error:server_error', 'exit']);
			expect(proc.errorEmitted).toBe(true);
			expect(proc.provisionalError).toBeUndefined();
		});

		// Output that reaches the renderer after an error reads as recovery and
		// deletes the error card, so the partial answer has to go out first.
		it('emits the partial answer before the held notice', async () => {
			const proc = createMockProcess({
				isStreamJsonMode: true,
				outputParser: createMockOutputParser(),
				provisionalError: heldError,
				streamedText: 'partial answer',
			});
			processes.set('test-session', proc);

			const order: string[] = [];
			emitter.on('data', (_sid: string, data: string) => order.push(`data:${data}`));
			emitter.on('agent-error', (_sid: string, error: AgentError) =>
				order.push(`agent-error:${error.message}`)
			);
			emitter.on('exit', () => order.push('exit'));

			await exitHandler.handleExit('test-session', 0);

			expect(order).toEqual(['data:partial answer', 'agent-error:server_error', 'exit']);
		});

		it('drops a held notice when the user interrupted the turn', async () => {
			const proc = createMockProcess({
				isStreamJsonMode: true,
				outputParser: createMockOutputParser(),
				interrupted: true,
				provisionalError: heldError,
			});
			processes.set('test-session', proc);

			const onAgentError = vi.fn();
			emitter.on('agent-error', onAgentError);

			await exitHandler.handleExit('test-session', 0);

			expect(onAgentError).not.toHaveBeenCalled();
			expect(proc.provisionalError).toBeUndefined();
		});

		it('skips detectErrorFromExit and the SSH error match entirely when the user interrupted the turn', async () => {
			// Regression test for the maestro-lib turn-contract migration:
			// previously `interrupted` only suppressed the held provisional-
			// error notice and the omp silent-exit override - detectErrorFromExit
			// and the SSH pattern match ran regardless, so a stopped turn could
			// still surface as a crash (e.g. opencode-output-parser flags exit
			// code 0 with empty stdout and non-empty stderr, a shape a stop can
			// produce). `interrupted` now suppresses the whole cascade.
			const detectErrorFromExit = vi.fn(() => ({
				type: 'agent_crashed' as const,
				message: 'would have been reported as a crash',
				recoverable: true,
				agentId: 'claude-code',
			}));
			const mockedMatchSsh = vi.mocked(matchSshErrorPattern);
			mockedMatchSsh.mockReturnValue({
				type: 'agent_crashed',
				message: 'would also have been reported as a crash',
				recoverable: true,
			});

			const proc = createMockProcess({
				interrupted: true,
				outputParser: createMockOutputParser({ detectErrorFromExit }),
				sshRemoteId: 'remote-1',
				stderrBuffer: 'bash: opencode: command not found',
			});
			processes.set('test-session', proc);

			const onAgentError = vi.fn();
			emitter.on('agent-error', onAgentError);

			await exitHandler.handleExit('test-session', 1);

			expect(detectErrorFromExit).not.toHaveBeenCalled();
			expect(mockedMatchSsh).not.toHaveBeenCalled();
			expect(onAgentError).not.toHaveBeenCalled();
			expect(proc.errorEmitted).toBe(false);

			mockedMatchSsh.mockReset();
		});

		it('does not emit a held notice after an error was already emitted', async () => {
			const proc = createMockProcess({
				isStreamJsonMode: true,
				outputParser: createMockOutputParser(),
				errorEmitted: true,
				provisionalError: heldError,
			});
			processes.set('test-session', proc);

			const onAgentError = vi.fn();
			emitter.on('agent-error', onAgentError);

			await exitHandler.handleExit('test-session', 0);

			expect(onAgentError).not.toHaveBeenCalled();
		});
	});

	describe('final data buffer flush', () => {
		it('should flush data buffer before emitting exit event', async () => {
			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				// Simulate data that was buffered during exit processing
				dataBuffer: 'buffered data',
			});
			processes.set('test-session', proc);

			const events: string[] = [];
			emitter.on('data', () => events.push('data'));
			emitter.on('exit', () => events.push('exit'));

			await exitHandler.handleExit('test-session', 0);

			// Data should come before exit
			const dataIdx = events.indexOf('data');
			const exitIdx = events.indexOf('exit');
			expect(dataIdx).toBeLessThan(exitIdx);
		});

		it('should emit exit event even with no buffered data', async () => {
			const proc = createMockProcess();
			processes.set('test-session', proc);

			const exitEvents: Array<{ sessionId: string; code: number }> = [];
			emitter.on('exit', (sid: string, code: number) => exitEvents.push({ sessionId: sid, code }));

			await exitHandler.handleExit('test-session', 0);

			expect(exitEvents).toEqual([{ sessionId: 'test-session', code: 0 }]);
		});
	});

	// Regression (issue #1044): handleExit can park mid-flight (Copilot's on-disk
	// shutdown reconciliation), long enough for the session to be re-spawned under
	// the same key. Emitting then would settle the successor's turn with the dead
	// process's exit code, and the trailing delete would orphan a live process.
	describe('session re-spawned while exit is being handled', () => {
		// A replacement is simulated the way one really appears: it claims the next
		// generation for the session id. Doing it through the counter (rather than
		// swapping the map inside a parser callback) is what the production code
		// actually keys on, and it stays valid no matter where the guard sits.
		// The ONLY window in which a replacement can appear is the await inside
		// handleExit (Copilot's on-disk shutdown reconciliation). These helpers
		// register a predecessor that will suspend there, and swap the successor in
		// while it is parked - which is what really happens in the field.
		let successor: ManagedProcess | null = null;

		const registerPredecessor = (overrides: Partial<ManagedProcess> = {}): ManagedProcess => {
			const proc = createMockProcess({
				toolType: 'copilot-cli',
				agentSessionId: 'copilot-session-1',
				...overrides,
			});
			proc.spawnGeneration = nextSpawnGeneration('test-session');
			processes.set('test-session', proc);
			return proc;
		};

		/** Claim the session id while handleExit is parked in the await. */
		const supersedeDuringShutdownWait = (): void => {
			vi.mocked(waitForCopilotShutdown).mockImplementation(async () => {
				successor = createMockProcess({ pid: 4321 });
				successor.spawnGeneration = nextSpawnGeneration('test-session');
				processes.set('test-session', successor);
				return { shutdown: false } as never;
			});
		};

		it('cleans only predecessor files after replacement during shutdown reconciliation, once', async () => {
			const predecessor = registerPredecessor({ tempFiles: ['/tmp/old-prompt.md'] });
			vi.mocked(waitForCopilotShutdown).mockImplementation(async () => {
				// kill() releases the key before the replacement registers its generation.
				processes.delete('test-session');
				successor = createMockProcess({ pid: 4321, tempFiles: ['/tmp/new-prompt.md'] });
				successor.spawnGeneration = nextSpawnGeneration('test-session');
				processes.set('test-session', successor);
				return 'timeout';
			});

			await exitHandler.handleExit('test-session', 143, predecessor);
			await exitHandler.handleExit('test-session', 143, predecessor);

			expect(cleanupTempFiles).toHaveBeenCalledExactlyOnceWith(['/tmp/old-prompt.md']);
			expect(predecessor.tempFiles).toBeUndefined();
			expect(successor!.tempFiles).toEqual(['/tmp/new-prompt.md']);
			expect(processes.get('test-session')).toBe(successor);
		});

		it('suppresses the exit event and leaves the successor tracked', async () => {
			registerPredecessor();
			supersedeDuringShutdownWait();

			const onExit = vi.fn();
			emitter.on('exit', onExit);

			await exitHandler.handleExit('test-session', 143);

			expect(onExit).not.toHaveBeenCalled();
			expect(processes.get('test-session')).toBe(successor);
		});

		// Suppressing only the final emit is not enough: everything downstream of
		// the await writes into shared per-session state, so the predecessor's
		// buffered bytes would surface inside the SUCCESSOR's reply and its duration
		// would be recorded against the successor's turn.
		it('does not flush its buffer or settle a query into the successor', async () => {
			registerPredecessor({ isBatchMode: true, querySource: 'user' });
			supersedeDuringShutdownWait();

			const onQueryComplete = vi.fn();
			emitter.on('query-complete', onQueryComplete);
			const flushSpy = vi.spyOn(bufferManager, 'flushDataBuffer');

			await exitHandler.handleExit('test-session', 143);

			expect(onQueryComplete).not.toHaveBeenCalled();
			// The one flush at the top of handleExit runs before the await, so no
			// replacement can exist yet and it is harmless. The FINAL flush - the one
			// that would push this process's bytes into the successor's stream - must
			// not happen.
			expect(flushSpy).toHaveBeenCalledTimes(1);
		});

		// The parser is reached only AFTER the guard, so a superseded process must
		// never produce agent-error / usage / result text for the live session.
		it('does not run parser side effects for a superseded process', async () => {
			const parser = createMockOutputParser({
				detectErrorFromExit: vi.fn(() => ({
					type: 'unknown',
					message: 'boom',
				})) as unknown as AgentOutputParser['detectErrorFromExit'],
			});
			registerPredecessor({
				isStreamJsonMode: true,
				isBatchMode: true,
				streamedText: 'predecessor output',
				outputParser: parser,
			});
			supersedeDuringShutdownWait();

			const onAgentError = vi.fn();
			const dataEvents: string[] = [];
			emitter.on('agent-error', onAgentError);
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));

			await exitHandler.handleExit('test-session', 143);

			expect(parser.detectErrorFromExit).not.toHaveBeenCalled();
			expect(onAgentError).not.toHaveBeenCalled();
			expect(dataEvents).not.toContain('predecessor output');
		});

		// The identity check can only answer while an entry exists. Once the
		// successor finishes and deletes its own entry, `get()` returns undefined
		// and a predecessor still draining would look current again - emitting a
		// second exit for a session that already settled.
		it('stays suppressed after the successor has finished and removed itself', async () => {
			registerPredecessor();
			vi.mocked(waitForCopilotShutdown).mockImplementation(async () => {
				// Successor claims the id, runs, and untracks itself - all while this
				// handler is parked. The map is empty again by the time we resume.
				nextSpawnGeneration('test-session');
				processes.delete('test-session');
				return { shutdown: false } as never;
			});

			const onExit = vi.fn();
			emitter.on('exit', onExit);

			await exitHandler.handleExit('test-session', 143);

			expect(onExit).not.toHaveBeenCalled();
		});
	});

	describe('streamedText fallback', () => {
		it('should emit streamedText when no result was emitted in stream-json mode', async () => {
			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				resultEmitted: false,
				streamedText: 'Partial response text',
			});
			processes.set('test-session', proc);

			const dataEvents: string[] = [];
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));

			await exitHandler.handleExit('test-session', 0);

			expect(dataEvents).toContain('Partial response text');
		});

		// The fallback text is batched for 50ms while the exit error is not, so
		// without a flush the error overtook it and the text then erased the error.
		it('emits the fallback text before an error detected from the exit code', async () => {
			const exitError: AgentError = {
				type: 'agent_crashed',
				message: 'Agent exited with code 3',
				recoverable: true,
				agentId: 'claude-code',
				timestamp: 1,
			};
			const proc = createMockProcess({
				isStreamJsonMode: true,
				resultEmitted: false,
				streamedText: 'Partial response text',
				outputParser: createMockOutputParser({
					detectErrorFromExit: vi.fn(() => exitError),
				}),
			});
			processes.set('test-session', proc);

			const order: string[] = [];
			emitter.on('data', (_sid: string, data: string) => order.push(`data:${data}`));
			emitter.on('agent-error', (_sid: string, error: AgentError) =>
				order.push(`agent-error:${error.message}`)
			);

			await exitHandler.handleExit('test-session', 3);

			expect(order).toEqual(['data:Partial response text', 'agent-error:Agent exited with code 3']);
		});

		it('should not emit streamedText when result was already emitted', async () => {
			const proc = createMockProcess({
				isStreamJsonMode: true,
				isBatchMode: true,
				resultEmitted: true,
				streamedText: 'Should not be emitted',
			});
			processes.set('test-session', proc);

			const dataEvents: string[] = [];
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));

			await exitHandler.handleExit('test-session', 0);

			expect(dataEvents).not.toContain('Should not be emitted');
		});
	});

	describe('process cleanup', () => {
		it('should remove process from map after exit', async () => {
			const proc = createMockProcess();
			processes.set('test-session', proc);

			await exitHandler.handleExit('test-session', 0);

			expect(processes.has('test-session')).toBe(false);
		});

		it('should release the session before exit listeners run', async () => {
			const proc = createMockProcess();
			processes.set('test-session', proc);

			let processAtExit: ManagedProcess | undefined;
			emitter.on('exit', () => {
				processAtExit = processes.get('test-session');
			});

			await exitHandler.handleExit('test-session', 0);

			expect(processAtExit).toBeUndefined();
		});

		it('should emit exit event for unknown sessions', async () => {
			const exitEvents: Array<{ sessionId: string; code: number }> = [];
			emitter.on('exit', (sid: string, code: number) => exitEvents.push({ sessionId: sid, code }));

			await exitHandler.handleExit('unknown-session', 1);

			expect(exitEvents).toEqual([{ sessionId: 'unknown-session', code: 1 }]);
		});

		it('should not delete a newer process registered under the same sessionId', async () => {
			const exitingProcess = createMockProcess({ pid: 11111, dataBuffer: 'old tail' });
			const replacementProcess = createMockProcess({ pid: 22222, dataBuffer: 'new output' });
			processes.set('test-session', replacementProcess);
			const dataEvents: string[] = [];
			const exitEvents: number[] = [];
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));
			emitter.on('exit', (_sid: string, code: number) => exitEvents.push(code));

			await exitHandler.handleExit('test-session', 0, exitingProcess);

			expect(processes.get('test-session')).toBe(replacementProcess);
			expect(replacementProcess.dataBuffer).toBe('new output');
			expect(dataEvents).toEqual(['old tail']);
			expect(exitEvents).toEqual([]);
		});
	});

	describe('provider CLI that could not be started', () => {
		function collectErrors(): AgentError[] {
			const errors: AgentError[] = [];
			emitter.on('agent-error', (_sid: string, err: AgentError) => errors.push(err));
			return errors;
		}

		it('reports a spawn ENOENT as agent_not_installed, not a crash', () => {
			processes.set('test-session', createMockProcess({ toolType: 'codex' }));
			const errors = collectErrors();

			const error = Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
			exitHandler.handleError('test-session', error);

			expect(errors).toHaveLength(1);
			expect(errors[0].type).toBe('agent_not_installed');
			expect(errors[0].message).toMatch(/^Codex CLI not installed/);
			expect(errors[0].message).toContain('npm install -g @openai/codex');
			expect(errors[0].agentId).toBe('codex');
		});

		it('keeps other spawn errors as agent_crashed', () => {
			processes.set('test-session', createMockProcess({ toolType: 'codex' }));
			const errors = collectErrors();

			const error = Object.assign(new Error('spawn codex EACCES'), { code: 'EACCES' });
			exitHandler.handleError('test-session', error);

			expect(errors).toHaveLength(1);
			expect(errors[0].type).toBe('agent_crashed');
		});

		it('reports exit 127 as agent_not_installed ahead of the parser fallback', async () => {
			const detectErrorFromExit = vi.fn(() => ({
				type: 'agent_crashed' as const,
				message: 'Agent exited with code 127',
				recoverable: true,
				agentId: 'codex',
				timestamp: Date.now(),
			}));
			processes.set(
				'test-session',
				createMockProcess({
					toolType: 'codex',
					command: 'codex',
					stderrBuffer: 'zsh: command not found: codex',
					outputParser: createMockOutputParser({ detectErrorFromExit }),
				})
			);
			const errors = collectErrors();

			await exitHandler.handleExit('test-session', 127);

			expect(errors).toHaveLength(1);
			expect(errors[0].type).toBe('agent_not_installed');
			expect(detectErrorFromExit).not.toHaveBeenCalled();
		});

		it('raises no not-installed error for a turn the user stopped', async () => {
			processes.set(
				'test-session',
				createMockProcess({
					toolType: 'codex',
					command: 'codex',
					stderrBuffer: 'zsh: command not found: codex',
					interrupted: true,
				})
			);
			const errors = collectErrors();

			await exitHandler.handleExit('test-session', 127);

			expect(errors.some((e) => e.type === 'agent_not_installed')).toBe(false);
		});

		it('emits the not-installed error after flushing buffered output', async () => {
			processes.set(
				'test-session',
				createMockProcess({
					toolType: 'codex',
					command: 'codex',
					stderrBuffer: 'zsh: command not found: codex',
				})
			);
			const order: string[] = [];
			vi.spyOn(bufferManager, 'flushDataBuffer').mockImplementation(() => {
				order.push('flush');
			});
			emitter.on('agent-error', () => order.push('error'));

			await exitHandler.handleExit('test-session', 127);

			expect(order.indexOf('flush')).toBeGreaterThanOrEqual(0);
			expect(order.indexOf('flush')).toBeLessThan(order.indexOf('error'));
		});

		it('does not blame the provider when a child command is missing', async () => {
			const detectErrorFromExit = vi.fn(() => null);
			processes.set(
				'test-session',
				createMockProcess({
					toolType: 'codex',
					command: 'codex',
					stderrBuffer: 'sh: 1: git: not found',
					outputParser: createMockOutputParser({ detectErrorFromExit }),
				})
			);
			const errors = collectErrors();

			await exitHandler.handleExit('test-session', 127);

			expect(errors.some((e) => e.type === 'agent_not_installed')).toBe(false);
		});

		it('reports the Windows "not recognized" wording as agent_not_installed', async () => {
			processes.set(
				'test-session',
				createMockProcess({
					toolType: 'codex',
					command: 'codex.cmd',
					stderrBuffer:
						"'codex' is not recognized as an internal or external command, operable program or batch file.",
				})
			);
			const errors = collectErrors();

			await exitHandler.handleExit('test-session', 9009);

			expect(errors).toHaveLength(1);
			expect(errors[0].type).toBe('agent_not_installed');
			expect(errors[0].message).toContain('npm install -g @openai/codex');
		});

		it('names the missing runtime when the shebang interpreter is not on PATH', async () => {
			processes.set(
				'test-session',
				createMockProcess({
					toolType: 'codex',
					command: 'codex',
					stderrBuffer: 'env: node: No such file or directory',
				})
			);
			const errors = collectErrors();

			await exitHandler.handleExit('test-session', 127);

			expect(errors).toHaveLength(1);
			expect(errors[0].type).toBe('agent_not_installed');
			expect(errors[0].message).toMatch(/Node\.js/);
		});

		it('leaves an SSH remote to the SSH error bank', async () => {
			vi.mocked(matchSshErrorPattern).mockReturnValue(null);
			processes.set(
				'test-session',
				createMockProcess({
					toolType: 'codex',
					sshRemoteId: 'remote-1',
					stderrBuffer: 'bash: codex: command not found',
				})
			);
			const errors = collectErrors();

			await exitHandler.handleExit('test-session', 127);

			expect(errors.some((e) => e.type === 'agent_not_installed')).toBe(false);
			vi.mocked(matchSshErrorPattern).mockReset();
		});

		it('does not classify an ordinary non-zero exit', async () => {
			const detectErrorFromExit = vi.fn(() => null);
			processes.set(
				'test-session',
				createMockProcess({
					toolType: 'codex',
					stderrBuffer: 'Error: something else went wrong',
					outputParser: createMockOutputParser({ detectErrorFromExit }),
				})
			);
			const errors = collectErrors();

			await exitHandler.handleExit('test-session', 1);

			expect(errors).toHaveLength(0);
			expect(detectErrorFromExit).toHaveBeenCalled();
		});
	});

	describe('SSH error pattern false-positive prevention', () => {
		it('should only check stderr for SSH patterns, not stdout', async () => {
			const mockedMatchSsh = vi.mocked(matchSshErrorPattern);
			mockedMatchSsh.mockReturnValue(null);

			const proc = createMockProcess({
				sshRemoteId: 'remote-1',
				// stdout contains JSONL with response text that mentions "command not found"
				stdoutBuffer:
					'{"type":"assistant","message":{"content":[{"text":"bash: opencode: command not found"}]}}\n',
				stderrBuffer: 'Warning: something harmless',
			});
			processes.set('test-session', proc);

			await exitHandler.handleExit('test-session', 1);

			// Should be called with stderr only, NOT the combined stdout+stderr
			expect(mockedMatchSsh).toHaveBeenCalledWith('Warning: something harmless');

			mockedMatchSsh.mockReset();
		});

		it('should NOT false-positive when agent response text contains SSH error keywords', async () => {
			const mockedMatchSsh = vi.mocked(matchSshErrorPattern);
			// Return null - no SSH error in stderr
			mockedMatchSsh.mockReturnValue(null);

			const proc = createMockProcess({
				sshRemoteId: 'remote-1',
				stdoutBuffer:
					'{"type":"result","result":"The pattern bash:.*opencode.*command not found matches shell errors"}\n',
				stderrBuffer: '',
			});
			processes.set('test-session', proc);

			const errors: unknown[] = [];
			emitter.on('agent-error', (...args: unknown[]) => errors.push(args));

			await exitHandler.handleExit('test-session', 1);

			// matchSshErrorPattern should receive empty stderr, not the stdout with response text
			expect(mockedMatchSsh).toHaveBeenCalledWith('');
			expect(errors).toHaveLength(0);

			mockedMatchSsh.mockReset();
		});

		it('should detect real SSH errors from stderr', async () => {
			const mockedMatchSsh = vi.mocked(matchSshErrorPattern);
			mockedMatchSsh.mockReturnValue({
				type: 'agent_crashed',
				message: 'OpenCode command not found.',
				recoverable: false,
			});

			const proc = createMockProcess({
				sshRemoteId: 'remote-1',
				stdoutBuffer: '',
				stderrBuffer: 'bash: opencode: command not found',
			});
			processes.set('test-session', proc);

			const errors: Array<[string, unknown]> = [];
			emitter.on('agent-error', (sid: string, err: unknown) => errors.push([sid, err]));

			await exitHandler.handleExit('test-session', 1);

			expect(mockedMatchSsh).toHaveBeenCalledWith('bash: opencode: command not found');
			expect(errors).toHaveLength(1);

			mockedMatchSsh.mockReset();
		});
	});

	describe('SSH connection failure with no matching pattern (exit 255)', () => {
		const tunnelStderr =
			'tailcat Ping: context deadline exceeded\nConnection closed by UNKNOWN port 65535\n';

		it('raises a network_error naming the remote instead of ending the turn silently', async () => {
			vi.mocked(matchSshErrorPattern).mockReturnValue(null);
			vi.mocked(getSshRemoteById).mockReturnValue({
				id: 'remote-1',
				name: 'pedtome',
				host: 'pedtome-tailcat',
			} as ReturnType<typeof getSshRemoteById>);

			processes.set(
				'test-session',
				createMockProcess({ sshRemoteId: 'remote-1', stdoutBuffer: '', stderrBuffer: tunnelStderr })
			);
			const errors: Array<[string, Record<string, unknown>]> = [];
			emitter.on('agent-error', (sid: string, err: Record<string, unknown>) =>
				errors.push([sid, err])
			);

			await exitHandler.handleExit('test-session', 255);

			expect(errors).toHaveLength(1);
			expect(errors[0][1]).toMatchObject({
				type: 'network_error',
				recoverable: true,
				sshRemoteId: 'remote-1',
				message:
					'Unable to connect to "pedtome" over SSH. tailcat Ping: context deadline exceeded; Connection closed by UNKNOWN port 65535',
			});
			expect(mockNoteSshExit).toHaveBeenCalledWith('remote-1', 255);

			vi.mocked(getSshRemoteById).mockReturnValue(undefined as never);
			vi.mocked(matchSshErrorPattern).mockReset();
		});

		it("routes the parser's generic exit-code crash to the SSH outage error", async () => {
			// Every provider parser falls back to agent_crashed "Agent exited with
			// code 255" for a bare non-zero exit. On an SSH run that fallback used to
			// win, so the outage dialog and the availability retry never fired.
			vi.mocked(matchSshErrorPattern).mockReturnValue(null);
			vi.mocked(getSshRemoteById).mockReturnValue({
				id: 'remote-1',
				name: 'pedtome',
				host: 'pedtome-tailcat',
			} as ReturnType<typeof getSshRemoteById>);
			const mockParser = createMockOutputParser({
				detectErrorFromExit: vi.fn(() => ({
					type: 'agent_crashed' as const,
					message: 'Agent exited with code 255',
					recoverable: true,
					agentId: 'claude-code',
					timestamp: Date.now(),
				})),
			});
			processes.set(
				'test-session',
				createMockProcess({
					sshRemoteId: 'remote-1',
					outputParser: mockParser,
					stdoutBuffer: '',
					stderrBuffer: 'kex_exchange_identification: Connection closed by remote host\n',
				})
			);
			const errors: Array<[string, Record<string, unknown>]> = [];
			emitter.on('agent-error', (sid: string, err: Record<string, unknown>) =>
				errors.push([sid, err])
			);

			await exitHandler.handleExit('test-session', 255);

			expect(errors).toHaveLength(1);
			expect(errors[0][1]).toMatchObject({
				type: 'network_error',
				recoverable: true,
				sshRemoteId: 'remote-1',
				message:
					'Unable to connect to "pedtome" over SSH. kex_exchange_identification: Connection closed by remote host',
			});

			vi.mocked(getSshRemoteById).mockReturnValue(undefined as never);
			vi.mocked(matchSshErrorPattern).mockReset();
		});

		it("keeps the parser's crash for a local run that exits 255", async () => {
			const mockParser = createMockOutputParser({
				detectErrorFromExit: vi.fn(() => ({
					type: 'agent_crashed' as const,
					message: 'Agent exited with code 255',
					recoverable: true,
					agentId: 'claude-code',
					timestamp: Date.now(),
				})),
			});
			processes.set(
				'test-session',
				createMockProcess({ outputParser: mockParser, stdoutBuffer: '', stderrBuffer: '' })
			);
			const errors: Array<[string, Record<string, unknown>]> = [];
			emitter.on('agent-error', (sid: string, err: Record<string, unknown>) =>
				errors.push([sid, err])
			);

			await exitHandler.handleExit('test-session', 255);

			expect(errors).toHaveLength(1);
			expect(errors[0][1]).toMatchObject({ type: 'agent_crashed' });
		});

		it("keeps the parser's crash for an SSH run that exits non-255", async () => {
			// ssh passes the remote command's own exit status through, so only 255
			// says the connection failed. Anything else is the agent's own crash.
			vi.mocked(matchSshErrorPattern).mockReturnValue(null);
			const mockParser = createMockOutputParser({
				detectErrorFromExit: vi.fn(() => ({
					type: 'agent_crashed' as const,
					message: 'Agent exited with code 1',
					recoverable: true,
					agentId: 'claude-code',
					timestamp: Date.now(),
				})),
			});
			processes.set(
				'test-session',
				createMockProcess({
					sshRemoteId: 'remote-1',
					outputParser: mockParser,
					stdoutBuffer: '',
					stderrBuffer: '',
				})
			);
			const errors: Array<[string, Record<string, unknown>]> = [];
			emitter.on('agent-error', (sid: string, err: Record<string, unknown>) =>
				errors.push([sid, err])
			);

			await exitHandler.handleExit('test-session', 1);

			expect(errors).toHaveLength(1);
			expect(errors[0][1]).toMatchObject({ type: 'agent_crashed', sshRemoteId: 'remote-1' });

			vi.mocked(matchSshErrorPattern).mockReset();
		});

		it('stays quiet, and tells the tracker nothing, when the user stopped the turn', async () => {
			vi.mocked(matchSshErrorPattern).mockReturnValue(null);
			mockNoteSshExit.mockClear();
			processes.set(
				'test-session',
				createMockProcess({
					sshRemoteId: 'remote-1',
					stdoutBuffer: '',
					stderrBuffer: 'Killed by signal 15.',
					interrupted: true,
				})
			);
			const errors: unknown[] = [];
			emitter.on('agent-error', (...args: unknown[]) => errors.push(args));

			await exitHandler.handleExit('test-session', 255);

			expect(errors).toHaveLength(0);
			expect(mockNoteSshExit).not.toHaveBeenCalled();
			vi.mocked(matchSshErrorPattern).mockReset();
		});
	});

	describe('Copilot post-exit shutdown wait', () => {
		it('blocks `exit` until events.jsonl shutdown marker is observed and overrides streamedText with the on-disk final answer', async () => {
			// Set up a real Copilot events.jsonl on a temp config dir. The
			// streamedText our parent captured is the stale planning narration;
			// the on-disk file has the real final answer plus the shutdown marker.
			const fs = await import('fs/promises');
			const os = await import('os');
			const path = await import('path');
			const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-exit-copilot-'));
			const agentSessionId = 'cp-exit-session';
			const eventsPath = path.join(configDir, 'session-state', agentSessionId, 'events.jsonl');
			await fs.mkdir(path.dirname(eventsPath), { recursive: true });
			await fs.writeFile(
				eventsPath,
				[
					JSON.stringify({ type: 'session.start', data: { sessionId: agentSessionId } }),
					JSON.stringify({
						type: 'assistant.message',
						data: { content: "I'll run this end-to-end.", toolRequests: [] },
					}),
					JSON.stringify({
						type: 'assistant.message',
						data: { content: 'Final: I did the thing.', toolRequests: [] },
					}),
					JSON.stringify({
						type: 'session.shutdown',
						data: {
							currentTokens: 42,
							modelMetrics: { 'claude-haiku-4.5': { usage: { cacheWriteTokens: 12 } } },
						},
					}),
				].join('\n') + '\n'
			);

			const prevConfigDir = process.env.COPILOT_CONFIG_DIR;
			process.env.COPILOT_CONFIG_DIR = configDir;

			try {
				const proc = createMockProcess({
					toolType: 'copilot-cli',
					isStreamJsonMode: true,
					isBatchMode: true,
					agentSessionId,
					streamedText: "I'll run this end-to-end.",
				});
				processes.set('test-session', proc);

				const dataEvents: string[] = [];
				const exitEvents: number[] = [];
				const usageEvents: unknown[] = [];
				emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));
				emitter.on('exit', (_sid: string, code: number) => exitEvents.push(code));
				emitter.on('usage', (_sid: string, usage: unknown) => usageEvents.push(usage));

				await exitHandler.handleExit('test-session', 0);

				expect(dataEvents).toContain('Final: I did the thing.');
				expect(dataEvents).not.toContain("I'll run this end-to-end.");
				expect(exitEvents).toEqual([0]);
				expect(usageEvents).toMatchObject([
					{ inputTokens: 30, cacheCreationInputTokens: 12, inputCacheWriteTokens: 12 },
				]);
				expect(processes.has('test-session')).toBe(false);
			} finally {
				if (prevConfigDir === undefined) {
					delete process.env.COPILOT_CONFIG_DIR;
				} else {
					process.env.COPILOT_CONFIG_DIR = prevConfigDir;
				}
				await fs.rm(configDir, { recursive: true, force: true });
			}
		});

		it('skips reconciliation when the SSH remote cannot be resolved (no leaking to local disk)', async () => {
			// The agent opted into SSH but the remote id no longer resolves. We must
			// NOT fall back to reading a local events.jsonl (which would never match);
			// the handler skips reconciliation and exits cleanly.
			vi.mocked(getSshRemoteById).mockReturnValue(null as never);

			const proc = createMockProcess({
				toolType: 'copilot-cli',
				isStreamJsonMode: true,
				isBatchMode: true,
				agentSessionId: 'cp-ssh-session',
				sshRemoteId: 'remote-1',
				streamedText: 'whatever the parent saw',
			});
			processes.set('test-session', proc);

			const exitEvents: number[] = [];
			emitter.on('exit', (_sid: string, code: number) => exitEvents.push(code));

			const start = Date.now();
			await exitHandler.handleExit('test-session', 0);
			const elapsed = Date.now() - start;

			expect(exitEvents).toEqual([0]);
			expect(elapsed).toBeLessThan(200); // no polling delay
			expect(readFileTailRemote).not.toHaveBeenCalled();
			expect(readFileRemote).not.toHaveBeenCalled();
		});

		it('reconciles over SSH when the remote resolves, overriding streamedText with the remote final answer', async () => {
			// The events file lives on the remote host; the readers must go over SSH.
			// Without this the remote context gauge stays stuck at 0% and the stale
			// parent narration is never replaced by the real final answer.
			vi.mocked(getSshRemoteById).mockReturnValue({
				id: 'remote-1',
				name: 'remote',
				host: 'remote.example',
				port: 22,
				username: 'pedram',
				privateKeyPath: '/tmp/key',
				enabled: true,
			} as never);

			// The waiter tails the remote file and sees the shutdown marker.
			vi.mocked(readFileTailRemote).mockResolvedValue({
				success: true,
				data:
					[
						JSON.stringify({ type: 'session.start', data: { sessionId: 'cp-ssh-session' } }),
						JSON.stringify({ type: 'session.shutdown', data: { currentTokens: 99 } }),
					].join('\n') + '\n',
			});
			// The final-answer / usage readers read the whole remote file.
			vi.mocked(readFileRemote).mockResolvedValue({
				success: true,
				data:
					[
						JSON.stringify({ type: 'session.start', data: { sessionId: 'cp-ssh-session' } }),
						JSON.stringify({
							type: 'assistant.message',
							data: { content: 'planning narration', toolRequests: [] },
						}),
						JSON.stringify({
							type: 'session.task_complete',
							data: { summary: 'Remote final answer.' },
						}),
						JSON.stringify({ type: 'session.shutdown', data: { currentTokens: 99 } }),
					].join('\n') + '\n',
			});

			const proc = createMockProcess({
				toolType: 'copilot-cli',
				isStreamJsonMode: true,
				isBatchMode: true,
				agentSessionId: 'cp-ssh-session',
				sshRemoteId: 'remote-1',
				streamedText: 'planning narration',
			});
			processes.set('test-session', proc);

			const dataEvents: string[] = [];
			const exitEvents: number[] = [];
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));
			emitter.on('exit', (_sid: string, code: number) => exitEvents.push(code));

			await exitHandler.handleExit('test-session', 0);

			expect(readFileTailRemote).toHaveBeenCalled();
			expect(dataEvents).toContain('Remote final answer.');
			expect(exitEvents).toEqual([0]);
			expect(processes.has('test-session')).toBe(false);
		});

		it('skips the wait when agentSessionId was never observed (Copilot crashed before session.start)', async () => {
			const proc = createMockProcess({
				toolType: 'copilot-cli',
				isStreamJsonMode: true,
				isBatchMode: true,
				agentSessionId: undefined,
				streamedText: '',
			});
			processes.set('test-session', proc);

			const exitEvents: number[] = [];
			emitter.on('exit', (_sid: string, code: number) => exitEvents.push(code));

			const start = Date.now();
			await exitHandler.handleExit('test-session', 1);
			const elapsed = Date.now() - start;

			expect(exitEvents).toEqual([1]);
			expect(elapsed).toBeLessThan(200);
		});
	});

	describe('omp silent-exit hardening', () => {
		function ompProc(overrides: Partial<ManagedProcess> = {}): ManagedProcess {
			return createMockProcess({
				toolType: 'omp',
				isStreamJsonMode: true,
				outputParser: createMockOutputParser({ agentId: 'omp' }),
				resultEmitted: false,
				errorEmitted: false,
				streamedText: '',
				...overrides,
			});
		}

		it('surfaces a recoverable agent_crashed error when omp exits clean with no result, error, or output', async () => {
			processes.set('sess-ai-tab1', ompProc());

			const errors: Array<{ type: string; recoverable: boolean; message: string }> = [];
			const exitEvents: number[] = [];
			emitter.on('agent-error', (_sid: string, err) => errors.push(err));
			emitter.on('exit', (_sid: string, code: number) => exitEvents.push(code));

			await exitHandler.handleExit('sess-ai-tab1', 0);

			expect(errors).toHaveLength(1);
			expect(errors[0].type).toBe('agent_crashed');
			expect(errors[0].recoverable).toBe(true);
			expect(errors[0].message).toContain('without producing a response');
			// The exit event still fires so the tab leaves the busy state.
			expect(exitEvents).toEqual([0]);
		});

		it('does not fire when the user interrupted the turn (null signal coerced to code 0)', async () => {
			processes.set('sess-ai-tab1', ompProc({ interrupted: true }));

			const errors: unknown[] = [];
			emitter.on('agent-error', (_sid: string, err) => errors.push(err));

			await exitHandler.handleExit('sess-ai-tab1', 0);

			expect(errors).toHaveLength(0);
		});

		it('does not fire when omp streamed text that the exit fallback flushes as the result', async () => {
			processes.set('sess-ai-tab1', ompProc({ streamedText: 'here is my answer' }));

			const errors: unknown[] = [];
			const dataEvents: string[] = [];
			emitter.on('agent-error', (_sid: string, err) => errors.push(err));
			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));

			await exitHandler.handleExit('sess-ai-tab1', 0);

			expect(errors).toHaveLength(0);
			expect(dataEvents).toContain('here is my answer');
		});

		it('does not fire for non-omp agents that exit clean with no output', async () => {
			processes.set('sess-ai-tab1', ompProc({ toolType: 'claude-code' }));

			const errors: unknown[] = [];
			emitter.on('agent-error', (_sid: string, err) => errors.push(err));

			await exitHandler.handleExit('sess-ai-tab1', 0);

			expect(errors).toHaveLength(0);
		});

		it('does not fire for background omp synopsis or tab-naming sessions', async () => {
			processes.set('sess-synopsis-123', ompProc());
			processes.set('tab-naming-abc', ompProc());

			const errors: unknown[] = [];
			emitter.on('agent-error', (_sid: string, err) => errors.push(err));

			await exitHandler.handleExit('sess-synopsis-123', 0);
			await exitHandler.handleExit('tab-naming-abc', 0);

			expect(errors).toHaveLength(0);
		});

		it('does not double-report when a non-zero exit already emitted an error', async () => {
			// detectErrorFromExit fires for non-zero codes; the guard must see
			// errorEmitted and stay quiet so only one error surfaces.
			const parser = createMockOutputParser({
				agentId: 'omp',
				detectErrorFromExit: vi.fn(() => ({
					type: 'agent_crashed',
					message: 'Oh My Pi exited with code 1',
					recoverable: true,
					agentId: 'omp',
					timestamp: Date.now(),
				})) as unknown as AgentOutputParser['detectErrorFromExit'],
			});
			processes.set('sess-ai-tab1', ompProc({ outputParser: parser }));

			const errors: Array<{ message: string }> = [];
			emitter.on('agent-error', (_sid: string, err) => errors.push(err));

			await exitHandler.handleExit('sess-ai-tab1', 1);

			expect(errors).toHaveLength(1);
			expect(errors[0].message).toContain('code 1');
		});
	});

	describe('exit event settlement argument', () => {
		it.each(['\n', ''])(
			'captures the final Claude result rather than an earlier failed investigation (delimiter: %j)',
			async (delimiter) => {
				const proc = createMockProcess({
					isStreamJsonMode: true,
					outputParser: new ClaudeOutputParser(),
				});
				processes.set('worker-ai-tab', proc);
				const stdout = new StdoutHandler({ processes, emitter, bufferManager });
				stdout.handleData(
					'worker-ai-tab',
					`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Build failed: investigating' }] } })}\n`
				);
				stdout.handleData(
					'worker-ai-tab',
					`${JSON.stringify({ type: 'result', subtype: 'success', result: 'Fixed the build. All checks pass.' })}${delimiter}`
				);
				const onExit = vi.fn();
				emitter.on('exit', onExit);
				await exitHandler.handleExit('worker-ai-tab', 0);
				expect(onExit.mock.calls[0][3]).toEqual({
					outcome: 'completed',
					answerCaptured: true,
					answerTail: 'Fixed the build. All checks pass.',
				});
			}
		);

		it('preserves full redacted native output without serializing it into the exit payload', async () => {
			const answer =
				'BEGIN-FULL\npassword=private-output-secret\n' + 'x'.repeat(20000) + 'END-FULL';
			const proc = createMockProcess({
				isStreamJsonMode: true,
				resultEmitted: true,
				streamedText: answer,
				outputParser: createMockOutputParser(),
			});
			processes.set('worker-ai-tab', proc);
			const onExit = vi.fn();
			emitter.on('exit', onExit);
			await exitHandler.handleExit('worker-ai-tab', 0);
			const settlement = onExit.mock.calls[0][3];
			expect(settlement.nativeAnswer).toContain('BEGIN-FULL');
			expect(settlement.nativeAnswer).toContain('END-FULL');
			expect(settlement.nativeAnswer).not.toContain('private-output-secret');
			expect(settlement.answerTail).toHaveLength(4000);
			expect(JSON.stringify(settlement)).not.toContain('BEGIN-FULL');
			expect(Object.keys(settlement)).not.toContain('nativeAnswer');
		});

		it('redacts a secret whose label falls just before the stored tail boundary', async () => {
			const secret = 'private-boundary-password';
			const proc = createMockProcess({
				isStreamJsonMode: true,
				resultEmitted: true,
				streamedText: `password=${secret}\n${' '.repeat(4000 - secret.length - 1)}`,
				outputParser: createMockOutputParser(),
			});
			processes.set('worker-ai-tab', proc);
			const onExit = vi.fn();
			emitter.on('exit', onExit);
			await exitHandler.handleExit('worker-ai-tab', 0);
			expect(onExit.mock.calls[0][3].answerTail).not.toContain(secret);
			expect(onExit.mock.calls[0][3].answerTail.length).toBeLessThanOrEqual(4000);
		});

		it('carries a bounded redacted final answer before the renderer transcript is available', async () => {
			const proc = createMockProcess({
				toolType: 'codex',
				isStreamJsonMode: true,
				resultEmitted: true,
				streamedText: `${'preliminary '.repeat(500)}token=super-secret-value\nTask failed: done-when`,
				outputParser: createMockOutputParser(),
			});
			processes.set('worker-ai-tab', proc);
			const onExit = vi.fn();
			emitter.on('exit', onExit);

			await exitHandler.handleExit('worker-ai-tab', 0);

			const settlement = onExit.mock.calls[0][3];
			expect(settlement.answerTail).toContain('Task failed: done-when');
			expect(settlement.answerTail).not.toContain('super-secret-value');
			expect(settlement.answerTail.length).toBeLessThanOrEqual(4000);
		});

		it('emits completed-with-warning when result was emitted but process exited with code 1', async () => {
			const mockParser = createMockOutputParser();
			const proc = createMockProcess({
				toolType: 'claude-code',
				isStreamJsonMode: true,
				resultEmitted: true,
				streamedText: 'Final answer text',
				outputParser: mockParser,
			});
			processes.set('test-session', proc);

			let receivedSettlement: TurnSettlement | undefined;
			emitter.on(
				'exit',
				(_sid: string, _code: number, _signal?: string, settlement?: TurnSettlement) => {
					receivedSettlement = settlement;
				}
			);

			await exitHandler.handleExit('test-session', 1);

			expect(receivedSettlement).toEqual({
				outcome: 'completed-with-warning',
				answerCaptured: true,
				answerTail: 'Final answer text',
			});
		});

		it('emits completed-with-warning when batch mode JSON result was parsed followed by exit 1', async () => {
			const batchResultJson = JSON.stringify({ result: 'Batch task finished' });
			const proc = createMockProcess({
				toolType: 'claude-code',
				isBatchMode: true,
				isStreamJsonMode: false,
				jsonBuffer: batchResultJson,
				outputParser: createMockOutputParser(),
			});
			processes.set('test-session', proc);

			let receivedSettlement: TurnSettlement | undefined;
			emitter.on(
				'exit',
				(_sid: string, _code: number, _signal?: string, settlement?: TurnSettlement) => {
					receivedSettlement = settlement;
				}
			);

			await exitHandler.handleExit('test-session', 1);

			expect(receivedSettlement).toEqual({
				outcome: 'completed-with-warning',
				answerCaptured: true,
				answerTail: 'Batch task finished',
			});
		});

		it('emits interrupted when process was marked as interrupted', async () => {
			const mockParser = createMockOutputParser();
			const proc = createMockProcess({
				toolType: 'claude-code',
				isStreamJsonMode: true,
				interrupted: true,
				streamedText: 'partial answer',
				outputParser: mockParser,
			});
			processes.set('test-session', proc);

			let receivedSettlement: TurnSettlement | undefined;
			emitter.on(
				'exit',
				(_sid: string, _code: number, _signal?: string, settlement?: TurnSettlement) => {
					receivedSettlement = settlement;
				}
			);

			await exitHandler.handleExit('test-session', 0);

			expect(receivedSettlement).toEqual({
				outcome: 'interrupted',
				answerCaptured: true,
			});
		});

		it('emits crashed when provider classifies an exit error', async () => {
			const mockParser = createMockOutputParser({
				detectErrorFromExit: vi.fn(() => ({
					type: 'rate_limited',
					message: 'Rate limit exceeded',
					recoverable: true,
					agentId: 'claude-code',
				})) as unknown as AgentOutputParser['detectErrorFromExit'],
			});
			const proc = createMockProcess({
				toolType: 'claude-code',
				isStreamJsonMode: true,
				outputParser: mockParser,
			});
			processes.set('test-session', proc);

			let receivedSettlement: TurnSettlement | undefined;
			emitter.on(
				'exit',
				(_sid: string, _code: number, _signal?: string, settlement?: TurnSettlement) => {
					receivedSettlement = settlement;
				}
			);

			await exitHandler.handleExit('test-session', 1);

			expect(receivedSettlement).toEqual({
				outcome: 'crashed',
				answerCaptured: false,
			});
		});

		it('emits crashed when errorEmitted was already set', async () => {
			const mockParser = createMockOutputParser();
			const proc = createMockProcess({
				toolType: 'claude-code',
				isStreamJsonMode: true,
				errorEmitted: true,
				streamedText: 'some partial output',
				outputParser: mockParser,
			});
			processes.set('test-session', proc);

			let receivedSettlement: TurnSettlement | undefined;
			emitter.on(
				'exit',
				(_sid: string, _code: number, _signal?: string, settlement?: TurnSettlement) => {
					receivedSettlement = settlement;
				}
			);

			await exitHandler.handleExit('test-session', 1);

			expect(receivedSettlement).toEqual({
				outcome: 'crashed',
				answerCaptured: true,
			});
		});

		it('emits crashed with answerCaptured false on handleError', () => {
			const proc = createMockProcess({ toolType: 'claude-code' });
			processes.set('test-session', proc);

			let receivedSettlement: TurnSettlement | undefined;
			let receivedCode: number | undefined;
			emitter.on(
				'exit',
				(_sid: string, code: number, _signal?: string, settlement?: TurnSettlement) => {
					receivedCode = code;
					receivedSettlement = settlement;
				}
			);

			exitHandler.handleError('test-session', new Error('spawn failed'));

			expect(receivedCode).toBe(1);
			expect(receivedSettlement).toEqual({
				outcome: 'crashed',
				answerCaptured: false,
			});
		});

		it('does not include settlement argument when no managed process exists', async () => {
			let receivedArgs: unknown[] = [];
			emitter.on('exit', (...args: unknown[]) => {
				receivedArgs = args;
			});

			await exitHandler.handleExit('unknown-session', 0);

			expect(receivedArgs).toEqual(['unknown-session', 0]);
			expect(receivedArgs[3]).toBeUndefined();
		});

		it('emits an output-limit error instead of raw truncated JSON when batch jsonBuffer overflows', async () => {
			const proc = createMockProcess({
				toolType: 'claude-code',
				isBatchMode: true,
				isStreamJsonMode: false,
				jsonBuffer: '{"result":"truncated raw json without closing brace',
			});
			Object.assign(proc, {
				jsonBufferOverflow: true,
				jsonBufferOverflowLimit: 32 * 1024 * 1024,
			});
			processes.set('test-session', proc);

			const dataEvents: string[] = [];
			const errors: Array<[string, Record<string, unknown>]> = [];
			let receivedSettlement: TurnSettlement | undefined;

			emitter.on('data', (_sid: string, data: string) => dataEvents.push(data));
			emitter.on('agent-error', (sid: string, err: Record<string, unknown>) =>
				errors.push([sid, err])
			);
			emitter.on(
				'exit',
				(_sid: string, _code: number, _signal?: string, settlement?: TurnSettlement) => {
					receivedSettlement = settlement;
				}
			);

			await exitHandler.handleExit('test-session', 0);

			expect(dataEvents).toEqual([]);
			expect(errors).toHaveLength(1);
			expect(errors[0][1]).toMatchObject({
				type: 'unknown',
				recoverable: true,
				agentId: 'claude-code',
				sessionId: 'test-session',
			});
			expect(String(errors[0][1].message)).toContain('32 MB');
			expect(receivedSettlement).toEqual({
				outcome: 'crashed',
				answerCaptured: false,
			});
		});
	});
});
