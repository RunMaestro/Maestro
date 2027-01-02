/**
 * Tests for src/main/process-manager/handlers/StdoutHandler.ts
 *
 * Covers the StdoutHandler class and its internal normalizeUsageToDelta logic.
 * normalizeUsageToDelta is a private module-level function, so it is tested
 * indirectly through the StdoutHandler's stream-JSON processing paths.
 *
 * normalizeUsageToDelta behavior:
 * - First call: stores totals in lastUsageTotals, returns stats as-is
 * - Subsequent calls (cumulative): computes delta from previous totals
 * - If values decrease (not monotonic): sets usageIsCumulative = false, returns raw stats
 * - If usageIsCumulative is already false: returns raw stats, stores totals
 */

import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';
import { EventEmitter } from 'events';

// ── Mocks ──────────────────────────────────────────────────────────────────

vi.mock('../../../../main/process-manager/utils/codexLastCallUsage', () => ({
	readCodexLastCallUsage: vi.fn(() => null),
}));

vi.mock('../../../../main/process-manager/utils/bufferUtils', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../../main/process-manager/utils/bufferUtils')>();
	return {
		...actual,
		appendToBuffer: vi.fn((buf: string, data: string) => buf + data),
	};
});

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

vi.mock('../../../../shared/maestro-lib/parsers/error-patterns', () => ({
	getErrorPatterns: vi.fn(() => ({})),
	matchErrorPattern: vi.fn(() => null),
	matchSshErrorPattern: vi.fn(() => null),
	// The parser asks this of every assistant message. These tests feed ordinary
	// tool and thinking events, none of which are plan-limit notices, so `false`
	// is the answer that leaves the routing under test unchanged.
	isClaudeLimitNotice: vi.fn(() => false),
}));

// ── Imports (after mocks) ──────────────────────────────────────────────────

import {
	StdoutHandler,
	pushResolvedOmpContextWindow,
} from '../../../../main/process-manager/handlers/StdoutHandler';
import {
	getErrorPatterns,
	matchErrorPattern,
	matchSshErrorPattern,
} from '../../../../shared/maestro-lib/parsers/error-patterns';
import { ClaudeOutputParser } from '../../../../shared/maestro-lib/parsers/claude-output-parser';
import { CodexOutputParser } from '../../../../main/parsers/codex-output-parser';
import { readCodexLastCallUsage } from '../../../../main/process-manager/utils/codexLastCallUsage';
import { CopilotOutputParser } from '../../../../shared/maestro-lib/parsers/copilot-output-parser';
import { OmpOutputParser } from '../../../../shared/maestro-lib/parsers/omp-output-parser';
import { PiOutputParser } from '../../../../shared/maestro-lib/parsers/pi-output-parser';
import type { ManagedProcess } from '../../../../main/process-manager/types';
import { logger } from '../../../../main/utils/logger';
import { REFUSAL_LOG_CONTEXT } from '../../../../shared/modelRefusal';
import type { AgentOutputParser } from '../../../../main/parsers/agent-output-parser';
import {
	setOmpModelCatalog,
	computeOmpCatalogKey,
	__resetOmpModelCatalogForTests,
} from '../../../../main/agents/omp-model-catalog';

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

function createMockBufferManager() {
	return {
		emitDataBuffered: vi.fn(),
		flushDataBuffer: vi.fn(),
	};
}

function createTestContext(processOverrides: Partial<ManagedProcess> = {}) {
	const processes = new Map<string, ManagedProcess>();
	const emitter = new EventEmitter();
	const bufferManager = createMockBufferManager();
	const sessionId = 'test-session';
	const proc = createMockProcess({ sessionId, ...processOverrides });
	processes.set(sessionId, proc);

	const handler = new StdoutHandler({ processes, emitter, bufferManager: bufferManager as any });

	return { processes, emitter, bufferManager, handler, sessionId, proc };
}

function createStreamContext(processOverrides: Partial<ManagedProcess> = {}) {
	return createTestContext({ isStreamJsonMode: true, ...processOverrides });
}

function createClaudeContext(processOverrides: Partial<ManagedProcess> = {}) {
	return createStreamContext({
		toolType: 'claude-code',
		outputParser: new ClaudeOutputParser(),
		...processOverrides,
	});
}

function createCopilotContext(processOverrides: Partial<ManagedProcess> = {}) {
	return createStreamContext({
		toolType: 'copilot-cli',
		outputParser: new CopilotOutputParser(),
		...processOverrides,
	});
}

function createCodexContext(processOverrides: Partial<ManagedProcess> = {}) {
	return createStreamContext({
		toolType: 'codex',
		outputParser: new CodexOutputParser(),
		...processOverrides,
	});
}

function createOmpContext(processOverrides: Partial<ManagedProcess> = {}) {
	return createStreamContext({
		toolType: 'omp',
		outputParser: new OmpOutputParser(),
		...processOverrides,
	});
}

type StubUsage = {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
	cacheCreationTokens?: number;
	inputCacheWriteTokens?: number;
	costUsd?: number;
	contextWindow?: number;
	contextWindowReported?: boolean;
	reasoningTokens?: number;
	model?: string;
};

function createStubParser(
	overrides: {
		agentId?: string;
		usage?: StubUsage | null;
		parseObject?: (parsed: any) => any;
		parseJsonLine?: (line: string) => any;
		parseJsonObject?: (parsed: any) => any;
		extractUsage?: (event: any) => any;
		extractSessionId?: (event: any) => any;
		extractSlashCommands?: (event: any) => any;
		isResultMessage?: (event: any) => boolean;
		detectErrorFromLine?: (line: string) => any;
		detectErrorFromParsed?: (parsed: any) => any;
		detectErrorFromExit?: (code: number) => any;
	} = {}
) {
	const parseObj =
		overrides.parseObject ??
		((parsed: any) => ({
			type: parsed.type || 'message',
			text: parsed.text,
			isPartial: false,
		}));
	return {
		agentId: overrides.agentId ?? 'claude-code',
		parseJsonLine: vi.fn(
			overrides.parseJsonLine ??
				((line: string) => {
					try {
						return parseObj(JSON.parse(line));
					} catch {
						return null;
					}
				})
		),
		parseJsonObject: vi.fn(overrides.parseJsonObject ?? parseObj),
		extractUsage: vi.fn(overrides.extractUsage ?? (() => overrides.usage ?? null)),
		extractSessionId: vi.fn(overrides.extractSessionId ?? (() => null)),
		extractSlashCommands: vi.fn(overrides.extractSlashCommands ?? (() => null)),
		isResultMessage: vi.fn(overrides.isResultMessage ?? (() => false)),
		detectErrorFromLine: vi.fn(overrides.detectErrorFromLine ?? (() => null)),
		detectErrorFromParsed: vi.fn(overrides.detectErrorFromParsed ?? (() => null)),
		detectErrorFromExit: vi.fn(overrides.detectErrorFromExit ?? (() => null)),
	};
}

/**
 * Send a complete JSON line through stream-JSON mode.
 * Appends a newline so the handler parses it as a complete line.
 */
function sendJsonLine(handler: StdoutHandler, sessionId: string, obj: Record<string, unknown>) {
	handler.handleData(sessionId, JSON.stringify(obj) + '\n');
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('StdoutHandler', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	// ── handleData dispatch routing ────────────────────────────────────────

	describe('handleData routing', () => {
		it('should silently return when sessionId is not found in processes map', () => {
			const { handler, bufferManager } = createTestContext();
			handler.handleData('nonexistent-session', 'some output');
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
		});

		it('should emit via bufferManager in plain text mode', () => {
			const { handler, bufferManager, sessionId } = createTestContext({
				isStreamJsonMode: false,
				isBatchMode: false,
			});

			handler.handleData(sessionId, 'Hello, world!');
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'Hello, world!');
		});

		it('should strip leaked terminal mode sequences in plain text mode', () => {
			const { handler, bufferManager, sessionId } = createTestContext({
				isStreamJsonMode: false,
				isBatchMode: false,
			});

			handler.handleData(sessionId, '\x1b[?1h\x1b=Hello, remote world!');
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(
				sessionId,
				'Hello, remote world!'
			);
		});

		it('should accumulate to jsonBuffer in batch mode', () => {
			const { handler, bufferManager, sessionId, proc } = createTestContext({
				isBatchMode: true,
				isStreamJsonMode: false,
			});

			handler.handleData(sessionId, '{"partial":');
			handler.handleData(sessionId, '"data"}');

			expect(proc.jsonBuffer).toBe('{"partial":"data"}');
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
		});

		it('should process complete lines in stream JSON mode', () => {
			const { handler, bufferManager, sessionId, proc } = createTestContext({
				isStreamJsonMode: true,
			});

			// Send non-JSON text as a complete line -- it should fall through
			// to the catch block and be emitted via bufferManager
			handler.handleData(sessionId, 'plain text output\n');
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'plain text output');
		});

		it('should strip terminal mode sequences before parsing stream JSON lines', () => {
			const { handler, bufferManager, sessionId } = createTestContext({
				isStreamJsonMode: true,
				outputParser: undefined,
			});

			handler.handleData(
				sessionId,
				'\x1b[?1h\x1b={"type":"result","result":"Recovered remote output"}\n'
			);

			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(
				sessionId,
				'Recovered remote output'
			);
		});

		it('should buffer incomplete lines in stream JSON mode until newline arrives', () => {
			const { handler, bufferManager, sessionId, proc } = createTestContext({
				isStreamJsonMode: true,
			});

			// Send partial line (no newline)
			handler.handleData(sessionId, '{"incomplete":');
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();

			// jsonBuffer should hold the partial data
			expect(proc.jsonBuffer).toBe('{"incomplete":');
		});

		it('should skip empty lines in stream JSON mode', () => {
			const { handler, bufferManager, sessionId } = createTestContext({
				isStreamJsonMode: true,
			});

			handler.handleData(sessionId, '\n\n\n');
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
		});

		it('should process concatenated Copilot JSON objects without newlines', () => {
			const { handler, bufferManager, emitter, sessionId, proc } = createCopilotContext();
			const sessionIdSpy = vi.fn();
			emitter.on('session-id', sessionIdSpy);

			const payload = [
				JSON.stringify({
					type: 'assistant.message',
					data: { content: 'Working on it...', phase: 'commentary' },
				}),
				JSON.stringify({
					type: 'assistant.message',
					data: { content: 'Final answer', phase: 'final_answer' },
				}),
				JSON.stringify({ type: 'result', sessionId: 'copilot-session-123', exitCode: 0 }),
			].join(' ');

			handler.handleData(sessionId, payload);

			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'Final answer');
			expect(sessionIdSpy).toHaveBeenCalledWith(sessionId, 'copilot-session-123');
			expect(proc.jsonBuffer).toBe('');
		});

		it('should buffer partial Copilot JSON objects across chunks', () => {
			const { handler, bufferManager, emitter, sessionId, proc } = createCopilotContext();
			const sessionIdSpy = vi.fn();
			emitter.on('session-id', sessionIdSpy);

			const chunkOne = JSON.stringify({
				type: 'assistant.message',
				data: { content: 'Working on it...', phase: 'commentary' },
			});
			const chunkTwo = [
				JSON.stringify({
					type: 'assistant.message',
					data: { content: 'Final answer', phase: 'final_answer' },
				}),
				JSON.stringify({ type: 'result', sessionId: 'copilot-session-456', exitCode: 0 }),
			].join('');

			handler.handleData(sessionId, chunkOne.slice(0, 25));
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
			expect(proc.jsonBuffer).toBe(chunkOne.slice(0, 25));

			handler.handleData(sessionId, chunkOne.slice(25) + chunkTwo);

			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'Final answer');
			expect(sessionIdSpy).toHaveBeenCalledWith(sessionId, 'copilot-session-456');
			expect(proc.jsonBuffer).toBe('');
		});

		it('should drop oversized incomplete Copilot JSON buffers', () => {
			const { handler, bufferManager, sessionId, proc } = createCopilotContext();

			// Seed stale tool IDs to verify they get cleared on corruption
			proc.emittedToolCallIds = new Set(['stale_call_1']);

			const oversizedPayload =
				'{"type":"assistant.message","data":{"content":"' + 'x'.repeat(1024 * 1024 + 64);

			handler.handleData(sessionId, oversizedPayload);

			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
			expect(proc.jsonBuffer).toBe('');
			expect(proc.jsonBufferCorrupted).toBe(true);
			expect(proc.emittedToolCallIds?.size).toBe(0);
			expect(logger.warn).toHaveBeenCalledWith(
				'[ProcessManager] Dropping oversized Copilot JSON buffer remainder',
				'ProcessManager',
				expect.objectContaining({
					sessionId,
					bufferLength: oversizedPayload.length,
					maxBufferLength: 1024 * 1024,
				})
			);
		});

		it('should resync after corrupted buffer on the next valid JSON object', () => {
			const { handler, bufferManager, emitter, sessionId, proc } = createCopilotContext();
			const sessionIdSpy = vi.fn();
			emitter.on('session-id', sessionIdSpy);

			// Force corrupted state with stale tool IDs
			proc.jsonBufferCorrupted = true;
			proc.emittedToolCallIds = new Set(['stale_call_2']);

			// Send trailing garbage from old object, then a clean new object
			const payload =
				'leftover junk from old object"}' +
				JSON.stringify({
					type: 'assistant.message',
					data: { content: 'Recovered', phase: 'final_answer' },
				});

			handler.handleData(sessionId, payload);

			expect(proc.jsonBufferCorrupted).toBe(false);
			expect(proc.emittedToolCallIds?.size).toBe(0);
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'Recovered');
			expect(proc.jsonBuffer).toBe('');
		});

		it('should discard Copilot preamble noise once JSON output begins', () => {
			const { handler, bufferManager, sessionId, proc } = createCopilotContext();

			handler.handleData(
				sessionId,
				'Authenticating...\n' +
					JSON.stringify({
						type: 'assistant.message',
						data: { content: 'Final answer', phase: 'final_answer' },
					})
			);

			expect(bufferManager.emitDataBuffered).toHaveBeenNthCalledWith(
				1,
				sessionId,
				'Authenticating...'
			);
			expect(bufferManager.emitDataBuffered).toHaveBeenNthCalledWith(2, sessionId, 'Final answer');
			expect(proc.jsonBuffer).toBe('');
		});

		it('should emit non-JSON Copilot output immediately when no JSON payload follows', () => {
			const { handler, bufferManager, sessionId, proc } = createCopilotContext();

			handler.handleData(sessionId, 'Authenticating...');

			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'Authenticating...');
			expect(proc.jsonBuffer).toBe('');
		});

		it('should capture Copilot content-bearing assistant.messages as streamedText without ever flushing in-flight', () => {
			// Regression: Copilot CLI in batch mode emits `assistant.message`
			// events with non-empty content and no `phase` field for BOTH
			// intermediate narration ("I'll delegate this to...") and the
			// real final answer. Stdout signals are not trustworthy for
			// "session done":
			//   - assistant.turn_end fires after every LLM turn,
			//   - session.shutdown is never emitted to stdout in batch mode.
			// StdoutHandler must therefore capture the latest such message
			// as streamedText and NEVER flush during the run. The
			// authoritative end-of-session signal lives in the on-disk
			// events.jsonl; ExitHandler is responsible for awaiting it and
			// flushing.
			const { handler, bufferManager, sessionId, proc } = createCopilotContext();

			handler.handleData(sessionId, JSON.stringify({ type: 'assistant.turn_start' }));

			// First (intermediate) assistant.message - narration before delegation.
			handler.handleData(
				sessionId,
				JSON.stringify({
					type: 'assistant.message',
					data: { content: "I'll delegate this to the coding agent.", toolRequests: [] },
				})
			);

			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
			expect(proc.streamedText).toBe("I'll delegate this to the coding agent.");
			expect(proc.resultEmitted).toBe(false);

			// turn_end is NOT a session-end marker for Copilot batch.
			handler.handleData(sessionId, JSON.stringify({ type: 'assistant.turn_end' }));
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
			expect(proc.resultEmitted).toBe(false);

			// Subsequent turn carries the actual final answer.
			handler.handleData(sessionId, JSON.stringify({ type: 'assistant.turn_start' }));
			handler.handleData(
				sessionId,
				JSON.stringify({
					type: 'assistant.message',
					data: { content: 'Subagent finished. Here is the final answer.', toolRequests: [] },
				})
			);
			handler.handleData(sessionId, JSON.stringify({ type: 'assistant.turn_end' }));

			// Latest content-bearing message wins; still no in-flight flush.
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
			expect(proc.streamedText).toBe('Subagent finished. Here is the final answer.');
			expect(proc.resultEmitted).toBe(false);
		});

		it('should record Copilot agentSessionId on the managed process for ExitHandler to consume', () => {
			// ExitHandler reads `agentSessionId` to locate Copilot's on-disk
			// events.jsonl for its post-exit shutdown wait. The session id
			// only ever appears in `session.start`, so we have to stash it
			// onto the managed process the first time we see it.
			const { handler, sessionId, proc } = createCopilotContext();

			handler.handleData(
				sessionId,
				JSON.stringify({ type: 'session.start', data: { sessionId: 'cp-session-abc' } })
			);

			expect(proc.agentSessionId).toBe('cp-session-abc');
			expect(proc.sessionIdEmitted).toBe(true);
		});

		it('should still emit Copilot session IDs from result events with non-zero exit codes', () => {
			const { handler, emitter, sessionId } = createCopilotContext();
			const sessionIdSpy = vi.fn();
			const errorSpy = vi.fn();
			emitter.on('session-id', sessionIdSpy);
			emitter.on('agent-error', errorSpy);

			handler.handleData(
				sessionId,
				JSON.stringify({ type: 'result', sessionId: 'copilot-session-error', exitCode: 1 })
			);

			// Session ID should still be extracted from bare exit-code result events
			expect(sessionIdSpy).toHaveBeenCalledWith(sessionId, 'copilot-session-error');
			// Bare exit codes without error text should NOT trigger an inline error -
			// the richer detectErrorFromExit() runs at process exit with stderr context
			expect(errorSpy).not.toHaveBeenCalled();
		});

		it('should dedupe Copilot tool starts emitted from tool.execution_start and final toolUseBlocks', () => {
			const { handler, emitter, sessionId } = createCopilotContext();
			const toolSpy = vi.fn();
			emitter.on('tool-execution', toolSpy);

			handler.handleData(
				sessionId,
				JSON.stringify({
					type: 'tool.execution_start',
					data: { toolCallId: 'call_123', toolName: 'view', arguments: { path: '/tmp/project' } },
				})
			);

			handler.handleData(
				sessionId,
				JSON.stringify({
					type: 'assistant.message',
					data: {
						content: 'Done',
						phase: 'final_answer',
						toolRequests: [
							{ toolCallId: 'call_123', name: 'view', arguments: { path: '/tmp/project' } },
						],
					},
				})
			);

			expect(toolSpy).toHaveBeenCalledTimes(1);
			expect(toolSpy).toHaveBeenCalledWith(
				sessionId,
				expect.objectContaining({
					toolName: 'view',
					state: { status: 'running', input: { path: '/tmp/project' } },
				})
			);
		});

		it('should forward parentToolUseId on claude subagent tool events', () => {
			const { handler, emitter, sessionId } = createClaudeContext();
			const toolSpy = vi.fn();
			emitter.on('tool-execution', toolSpy);

			// Subagent tool_use start
			sendJsonLine(handler, sessionId, {
				type: 'assistant',
				parent_tool_use_id: 'toolu_task_1',
				message: {
					role: 'assistant',
					content: [{ type: 'tool_use', id: 'toolu_child', name: 'Grep', input: { pattern: 'x' } }],
				},
			});

			// Subagent tool_result
			sendJsonLine(handler, sessionId, {
				type: 'user',
				parent_tool_use_id: 'toolu_task_1',
				message: {
					role: 'user',
					content: [{ type: 'tool_result', tool_use_id: 'toolu_child', content: 'no matches' }],
				},
			});

			expect(toolSpy).toHaveBeenCalledTimes(2);
			expect(toolSpy.mock.calls[0][1]).toMatchObject({
				toolName: 'Grep',
				toolCallId: 'toolu_child',
				parentToolUseId: 'toolu_task_1',
			});
			expect(toolSpy.mock.calls[1][1]).toMatchObject({
				toolCallId: 'toolu_child',
				parentToolUseId: 'toolu_task_1',
			});
		});

		it('should emit a terminal event for every parallel tool_result in one message', () => {
			const { handler, emitter, sessionId } = createClaudeContext();
			const toolSpy = vi.fn();
			emitter.on('tool-execution', toolSpy);

			// Two parallel tool_use starts.
			sendJsonLine(handler, sessionId, {
				type: 'assistant',
				message: {
					role: 'assistant',
					content: [
						{ type: 'tool_use', id: 'toolu_a', name: 'Read', input: {} },
						{ type: 'tool_use', id: 'toolu_b', name: 'Grep', input: { pattern: 'x' } },
					],
				},
			});

			// Both results bundled into a single user message.
			sendJsonLine(handler, sessionId, {
				type: 'user',
				message: {
					role: 'user',
					content: [
						{ type: 'tool_result', tool_use_id: 'toolu_a', content: 'a-out' },
						{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'b-out' },
					],
				},
			});

			// 2 running + 2 completed = 4 emissions; neither parallel call is left running.
			const completed = toolSpy.mock.calls
				.map((c) => c[1])
				.filter((e) => e.state?.status === 'completed')
				.map((e) => e.toolCallId)
				.sort();
			expect(completed).toEqual(['toolu_a', 'toolu_b']);
		});

		it('should omit parentToolUseId for main-transcript claude tool events', () => {
			const { handler, emitter, sessionId } = createClaudeContext();
			const toolSpy = vi.fn();
			emitter.on('tool-execution', toolSpy);

			sendJsonLine(handler, sessionId, {
				type: 'assistant',
				message: {
					role: 'assistant',
					content: [{ type: 'tool_use', id: 'toolu_main', name: 'Read', input: {} }],
				},
			});

			expect(toolSpy).toHaveBeenCalledTimes(1);
			expect(toolSpy.mock.calls[0][1].parentToolUseId).toBeUndefined();
		});

		it('keeps OMP answer deltas out of thinking while preserving reasoning and the final answer', () => {
			const { handler, emitter, sessionId, proc, bufferManager } = createOmpContext();
			const thinking = vi.fn();
			emitter.on('thinking-chunk', thinking);
			sendJsonLine(handler, sessionId, {
				type: 'message_update',
				assistantMessageEvent: { type: 'thinking_delta', delta: 'Checking the project.' },
			});
			sendJsonLine(handler, sessionId, {
				type: 'message_update',
				assistantMessageEvent: { type: 'text_delta', delta: 'Hello!' },
			});
			sendJsonLine(handler, sessionId, {
				type: 'agent_end',
				messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Hello!' }] }],
			});
			expect(thinking.mock.calls).toEqual([[sessionId, 'Checking the project.']]);
			expect(proc.streamedText).toBe('Hello!');
			expect(bufferManager.emitDataBuffered.mock.calls).toEqual([[sessionId, 'Hello!']]);
		});

		it('streams labeled Codex commentary to thinking, as answer text the final answer replaces', () => {
			// The app-server transport labels Codex's progress narration `commentary`. Before
			// this, a normal turn never showed it: it only fed the fallback answer.
			const { handler, emitter, sessionId, proc, bufferManager } = createCodexContext();
			const thinking = vi.fn();
			emitter.on('thinking-chunk', thinking);
			sendJsonLine(handler, sessionId, {
				type: 'item.completed',
				item: { id: 'r1', type: 'reasoning', text: '**Checking the scanner**' },
			});
			sendJsonLine(handler, sessionId, {
				type: 'item.completed',
				item: {
					id: 'm1',
					type: 'agent_message',
					text: 'The cause is confirmed: Windows paths use backslashes.',
					phase: 'commentary',
				},
			});
			sendJsonLine(handler, sessionId, {
				type: 'item.completed',
				item: { id: 'm2', type: 'agent_message', text: 'Fixed.', phase: 'final_answer' },
			});
			sendJsonLine(handler, sessionId, {
				type: 'turn.completed',
				usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 },
			});

			// The reasoning chunk carries the parser's own separator; what matters here is
			// that the commentary arrives as a thinking chunk flagged as answer text.
			expect(thinking.mock.calls.map(([, text, answer]) => [String(text).trim(), answer])).toEqual([
				['**Checking the scanner**', undefined],
				['The cause is confirmed: Windows paths use backslashes.', true],
			]);
			// The reply is the final answer alone, never the narration glued to it.
			expect(bufferManager.emitDataBuffered.mock.calls).toEqual([[sessionId, 'Fixed.']]);
			expect(proc.streamedText).toBe('Fixed.');
		});

		it('keeps unlabeled Codex messages (codex exec) out of thinking, as before', () => {
			const { handler, emitter, sessionId, bufferManager } = createCodexContext();
			const thinking = vi.fn();
			emitter.on('thinking-chunk', thinking);
			sendJsonLine(handler, sessionId, {
				type: 'item.completed',
				item: { id: 'm1', type: 'agent_message', text: 'I will list the folder.' },
			});
			sendJsonLine(handler, sessionId, {
				type: 'item.completed',
				item: { id: 'm2', type: 'agent_message', text: 'done' },
			});
			sendJsonLine(handler, sessionId, {
				type: 'turn.completed',
				usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 },
			});

			expect(thinking).not.toHaveBeenCalled();
			expect(bufferManager.emitDataBuffered.mock.calls).toEqual([[sessionId, 'done']]);
		});

		it.each([
			[
				'summaries',
				{
					type: 'assistant.reasoning',
					data: { content: 'Analyzing the codebase before making edits...' },
				},
			],
			[
				'deltas',
				{ type: 'assistant.reasoning_delta', data: { deltaContent: 'Live reasoning chunk...' } },
			],
		])(
			'should not emit Copilot reasoning %s as thinking chunks or final text',
			(_kind, payload) => {
				const { handler, emitter, sessionId, proc } = createCopilotContext();
				const thinkingSpy = vi.fn();
				emitter.on('thinking-chunk', thinkingSpy);

				handler.handleData(sessionId, JSON.stringify(payload));

				expect(thinkingSpy).not.toHaveBeenCalled();
				expect(proc.streamedText).toBe('');
			}
		);

		it('should keep failed Copilot tool executions as tool events instead of agent errors', () => {
			const { handler, emitter, sessionId } = createCopilotContext();
			const toolSpy = vi.fn();
			const errorSpy = vi.fn();
			emitter.on('tool-execution', toolSpy);
			emitter.on('agent-error', errorSpy);

			const errorMsg =
				'Invalid shell ID: $SHELL_2. Please supply a valid shell ID to read output from. <no active shell sessions>';
			handler.handleData(
				sessionId,
				JSON.stringify({
					type: 'tool.execution_complete',
					data: { toolCallId: 'call_456', toolName: 'read_bash', success: false, error: errorMsg },
				})
			);

			expect(errorSpy).not.toHaveBeenCalled();
			expect(toolSpy).toHaveBeenCalledWith(
				sessionId,
				expect.objectContaining({ state: { status: 'failed', output: errorMsg } })
			);
		});
	});

	// ── Legacy message handling (no outputParser) ──────────────────────────

	describe('legacy message handling (no outputParser)', () => {
		const createLegacyContext = (overrides: Partial<ManagedProcess> = {}) =>
			createStreamContext({ outputParser: undefined, ...overrides });

		it('should emit result data for type=result messages', () => {
			const { handler, bufferManager, sessionId, proc } = createLegacyContext();

			sendJsonLine(handler, sessionId, { type: 'result', result: 'Here is the answer.' });

			expect(proc.resultEmitted).toBe(true);
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'Here is the answer.');
		});

		it('should only emit result once (first result wins)', () => {
			const { handler, bufferManager, sessionId } = createLegacyContext();

			sendJsonLine(handler, sessionId, { type: 'result', result: 'First answer.' });
			sendJsonLine(handler, sessionId, { type: 'result', result: 'Second answer.' });

			const resultCalls = (bufferManager.emitDataBuffered as any).mock.calls.filter(
				(call: any[]) => call[1] === 'First answer.' || call[1] === 'Second answer.'
			);
			expect(resultCalls).toHaveLength(1);
			expect(resultCalls[0][1]).toBe('First answer.');
		});

		it('does not mark resultEmitted for an omp agent_end whose final message has empty text', () => {
			// Regression: an omp turn that reaches agent_end but whose final assistant
			// message carries no text must NOT be recorded as a real result. Emitting an
			// empty result would flip resultEmitted with nothing shown, silently
			// defeating the ExitHandler omp silent-exit guard (which keys off
			// !resultEmitted) - the reported "done after a second, nothing happened" turn.
			const { handler, bufferManager, sessionId, proc } = createOmpContext();

			sendJsonLine(handler, sessionId, {
				type: 'agent_end',
				messages: [
					{ role: 'user', content: [{ type: 'text', text: 'hi' }] },
					{ role: 'assistant', content: [{ type: 'text', text: '' }] },
				],
			});

			expect(proc.resultEmitted).toBe(false);
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
		});

		it('marks resultEmitted and emits text for an omp agent_end with a real final answer', () => {
			const { handler, bufferManager, sessionId, proc } = createOmpContext();

			sendJsonLine(handler, sessionId, {
				type: 'agent_end',
				messages: [
					{ role: 'user', content: [{ type: 'text', text: 'hi' }] },
					{ role: 'assistant', content: [{ type: 'text', text: 'the answer' }] },
				],
			});

			expect(proc.resultEmitted).toBe(true);
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'the answer');
		});

		it('should extract session_id and emit session-id event', () => {
			const { handler, emitter, sessionId, proc } = createLegacyContext();
			const sessionIdSpy = vi.fn();
			emitter.on('session-id', sessionIdSpy);

			sendJsonLine(handler, sessionId, { session_id: 'agent-session-xyz' });

			expect(proc.sessionIdEmitted).toBe(true);
			expect(sessionIdSpy).toHaveBeenCalledWith(sessionId, 'agent-session-xyz');
		});

		it('should only emit session-id once', () => {
			const { handler, emitter, sessionId } = createLegacyContext();
			const sessionIdSpy = vi.fn();
			emitter.on('session-id', sessionIdSpy);

			sendJsonLine(handler, sessionId, { session_id: 'first-id' });
			sendJsonLine(handler, sessionId, { session_id: 'second-id' });

			expect(sessionIdSpy).toHaveBeenCalledTimes(1);
			expect(sessionIdSpy).toHaveBeenCalledWith(sessionId, 'first-id');
		});

		it('should emit slash-commands for system init messages', () => {
			const { handler, emitter, sessionId } = createLegacyContext();
			const slashSpy = vi.fn();
			emitter.on('slash-commands', slashSpy);

			sendJsonLine(handler, sessionId, {
				type: 'system',
				subtype: 'init',
				slash_commands: ['/help', '/compact'],
			});

			expect(slashSpy).toHaveBeenCalledWith(sessionId, ['/help', '/compact']);
		});

		it.each([
			['error messages', { type: 'error', error: 'Something went wrong' }],
			['messages with error field', { error: 'auth failed' }],
		])('should skip %s in legacy mode', (_label, payload) => {
			const { handler, bufferManager, sessionId } = createLegacyContext();
			sendJsonLine(handler, sessionId, payload);
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
		});

		it.each([
			[
				'modelUsage',
				{
					modelUsage: { 'claude-3-sonnet': { inputTokens: 1000, outputTokens: 500 } },
					total_cost_usd: 0.05,
				},
				{
					inputTokens: 100,
					outputTokens: 50,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					totalCostUsd: 0.01,
					contextWindow: 200000,
				},
			],
			['usage field', { usage: { input_tokens: 500, output_tokens: 200 } }, undefined],
			['total_cost_usd only', { total_cost_usd: 0.03 }, undefined],
		])('should emit usage stats for messages with %s', (_label, payload, expected) => {
			const { handler, emitter, sessionId } = createLegacyContext();
			const usageSpy = vi.fn();
			emitter.on('usage', usageSpy);

			sendJsonLine(handler, sessionId, payload);

			expect(usageSpy).toHaveBeenCalledTimes(1);
			if (expected) {
				expect(usageSpy).toHaveBeenCalledWith(sessionId, expected);
			}
		});

		it('should handle combined result and session_id in one message', () => {
			const { handler, emitter, bufferManager, sessionId, proc } = createLegacyContext();
			const sessionIdSpy = vi.fn();
			emitter.on('session-id', sessionIdSpy);

			sendJsonLine(handler, sessionId, {
				type: 'result',
				result: 'The answer is 42.',
				session_id: 'sess-combined',
			});

			expect(proc.resultEmitted).toBe(true);
			expect(proc.sessionIdEmitted).toBe(true);
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'The answer is 42.');
			expect(sessionIdSpy).toHaveBeenCalledWith(sessionId, 'sess-combined');
		});
	});

	describe('codex multi-message turn handling', () => {
		it('should emit only the final Codex result at turn completion', () => {
			const parser = createStubParser({
				agentId: 'codex',
				parseObject: (parsed: any) => {
					if (parsed.type === 'agent') return { type: 'result', text: parsed.text };
					if (parsed.type === 'done') {
						return {
							type: 'usage',
							usage: {
								inputTokens: 100,
								outputTokens: 50,
								cacheReadTokens: 0,
								cacheCreationTokens: 0,
								contextWindow: 400000,
							},
						};
					}
					return { type: 'system' };
				},
				extractUsage: (event: any) => event.usage || null,
				isResultMessage: (event: any) => event.type === 'result' && !!event.text,
			});

			const { handler, bufferManager, sessionId, proc } = createStreamContext({
				toolType: 'codex',
				outputParser: parser as any,
			});

			sendJsonLine(handler, sessionId, {
				type: 'agent',
				text: "I'm checking the project directory now.",
			});
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
			expect(proc.resultEmitted).toBe(false);

			sendJsonLine(handler, sessionId, {
				type: 'agent',
				text: '{"confidence":55,"ready":false,"message":"README.md"}',
			});
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
			expect(proc.resultEmitted).toBe(false);

			sendJsonLine(handler, sessionId, { type: 'done' });

			expect(proc.resultEmitted).toBe(true);
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledTimes(1);
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(
				sessionId,
				'{"confidence":55,"ready":false,"message":"README.md"}'
			);
		});
	});

	describe('Claude cyber refusal notice', () => {
		// The recorded shape of a refused turn (local transcripts, 2026-12-15).
		const refusal = {
			type: 'assistant',
			session_id: 'claude-session',
			message: {
				id: 'msg_refused',
				model: 'claude-opus-5-5',
				role: 'assistant',
				content: [{ type: 'text', text: '' }],
				stop_reason: 'refusal',
				stop_details: {
					type: 'refusal',
					category: 'cyber',
					explanation: 'Cyber safeguards flagged this message.',
					cyber_verification: { type: 'inactive' },
				},
			},
		};

		const refusedResult = {
			type: 'result',
			subtype: 'success',
			is_error: true,
			stop_reason: 'refusal',
			session_id: 'claude-session',
			result: 'API Error: refused',
		};

		it('words a refusal that stands once, when the turn ends', () => {
			const { handler, emitter, sessionId } = createClaudeContext();
			const stderrSpy = vi.fn();
			emitter.on('stderr', stderrSpy);

			sendJsonLine(handler, sessionId, refusal);
			sendJsonLine(handler, sessionId, refusal);
			expect(stderrSpy).not.toHaveBeenCalled();
			sendJsonLine(handler, sessionId, refusedResult);

			expect(stderrSpy).toHaveBeenCalledTimes(1);
			const text = stderrSpy.mock.calls[0][1] as string;
			expect(text).toMatch(/cyber safeguards refused the request/);
			expect(text).toMatch(/did not report an active Cyber Verification Program grant/);
		});

		it('reports the refused turn when it ends, ahead of any error it also ends on', () => {
			const { handler, emitter, sessionId } = createClaudeContext();
			const heard: string[] = [];
			const refusalSpy = vi.fn(() => heard.push('refusal'));
			emitter.on('model-refusal', refusalSpy);
			emitter.on('agent-error', () => heard.push('error'));

			sendJsonLine(handler, sessionId, refusal);
			expect(refusalSpy).not.toHaveBeenCalled();
			sendJsonLine(handler, sessionId, refusedResult);

			expect(refusalSpy).toHaveBeenCalledTimes(1);
			expect(refusalSpy).toHaveBeenCalledWith(
				sessionId,
				expect.objectContaining({ model: 'claude-opus-5-5', category: 'cyber' })
			);
			expect(heard[0]).toBe('refusal');
			// Findable in the System Logs under one context, side-stepped or not.
			expect(logger.info).toHaveBeenCalledWith(
				'Model refused the turn',
				REFUSAL_LOG_CONTEXT,
				expect.objectContaining({ sessionId, model: 'claude-opus-5-5', category: 'cyber' })
			);
		});

		it('puts a refusal the fallback answered on record, and tells the chat nothing', () => {
			const { handler, emitter, sessionId } = createClaudeContext();
			const chat = vi.fn();
			const record = vi.fn();
			emitter.on('model-refusal', chat);
			emitter.on('stderr', chat);
			emitter.on('turn-refused', record);

			sendJsonLine(handler, sessionId, refusal);
			sendJsonLine(handler, sessionId, {
				type: 'assistant',
				message: {
					id: 'msg_fallback',
					model: 'claude-sonnet-5-5',
					stop_reason: 'end_turn',
					content: [{ type: 'text', text: 'Sure.' }],
				},
			});
			sendJsonLine(handler, sessionId, { type: 'result', result: 'Sure.' });

			expect(chat).not.toHaveBeenCalled();
			expect(record).toHaveBeenCalledTimes(1);
			expect(record).toHaveBeenCalledWith(
				sessionId,
				'claude-code',
				expect.objectContaining({ recovered: true }),
				expect.any(Number)
			);
		});

		it('reports nothing for a turn the user stopped, and still puts it on record', () => {
			const { handler, emitter, sessionId } = createClaudeContext({ interrupted: true });
			const refusalSpy = vi.fn();
			const record = vi.fn();
			emitter.on('model-refusal', refusalSpy);
			emitter.on('stderr', refusalSpy);
			emitter.on('turn-refused', record);

			sendJsonLine(handler, sessionId, refusal);
			sendJsonLine(handler, sessionId, refusedResult);

			expect(refusalSpy).not.toHaveBeenCalled();
			expect(record).toHaveBeenCalledTimes(1);
			expect(logger.info).not.toHaveBeenCalledWith(
				'Model refused the turn',
				expect.anything(),
				expect.anything()
			);
		});
	});

	describe('Codex nonfatal item warnings', () => {
		const warning = {
			type: 'item.completed',
			item: {
				id: 'warning_1',
				type: 'error',
				message: 'Model does not support reasoning summaries; continuing without them.',
			},
		};

		it('emits a completed warning on stderr without a thinking subscriber', () => {
			const { handler, bufferManager, emitter, sessionId, proc } = createCodexContext();
			const stderrSpy = vi.fn();
			const errorSpy = vi.fn();
			emitter.on('stderr', stderrSpy);
			emitter.on('agent-error', errorSpy);
			const emitSpy = vi.spyOn(emitter, 'emit');

			// Show Thinking is a renderer preference. Diagnostics must not depend
			// on a listener for that optional channel being installed.
			expect(emitter.listenerCount('thinking-chunk')).toBe(0);
			sendJsonLine(handler, sessionId, { ...warning, type: 'item.started' });
			expect(stderrSpy).not.toHaveBeenCalled();

			sendJsonLine(handler, sessionId, warning);

			expect(stderrSpy).toHaveBeenCalledTimes(1);
			expect(stderrSpy).toHaveBeenCalledWith(sessionId, `Codex warning: ${warning.item.message}\n`);
			expect(emitSpy).not.toHaveBeenCalledWith(
				'thinking-chunk',
				expect.anything(),
				expect.anything()
			);
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
			expect(errorSpy).not.toHaveBeenCalled();
			expect(proc.streamedText).toBe('');
			expect(proc.errorEmitted).toBe(false);
			expect(proc.resultEmitted).toBe(false);
		});

		it('delimits consecutive warning messages before stderr chunks are batched', () => {
			const { handler, emitter, sessionId } = createCodexContext();
			const stderrChunks: string[] = [];
			emitter.on('stderr', (_sessionId: string, text: string) => stderrChunks.push(text));

			for (const message of ['First notice', 'Second notice']) {
				sendJsonLine(handler, sessionId, {
					type: 'item.completed',
					item: { type: 'error', message },
				});
			}

			expect(stderrChunks.join('')).toBe(
				'Codex warning: First notice\nCodex warning: Second notice\n'
			);
		});

		it('keeps warnings separate from reasoning and the final answer through turn completion', () => {
			const { handler, bufferManager, emitter, sessionId, proc } = createCodexContext();
			const stderrSpy = vi.fn();
			const thinkingSpy = vi.fn();
			const errorSpy = vi.fn();
			emitter.on('stderr', stderrSpy);
			emitter.on('thinking-chunk', thinkingSpy);
			emitter.on('agent-error', errorSpy);

			sendJsonLine(handler, sessionId, warning);
			sendJsonLine(handler, sessionId, {
				type: 'item.completed',
				item: { id: 'reasoning_1', type: 'reasoning', text: 'Checking the requested file.' },
			});
			expect(thinkingSpy).toHaveBeenCalledTimes(1);
			expect(thinkingSpy).toHaveBeenCalledWith(sessionId, 'Checking the requested file.');
			expect(proc.streamedText).toBe('');

			sendJsonLine(handler, sessionId, {
				type: 'item.completed',
				item: { id: 'answer_1', type: 'agent_message', text: 'The file is valid.' },
			});
			sendJsonLine(handler, sessionId, {
				...warning,
				item: { ...warning.item, id: 'warning_2' },
			});
			expect(proc.streamedText).toBe('The file is valid.');
			expect(proc.resultEmitted).toBe(false);
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();

			sendJsonLine(handler, sessionId, {
				type: 'turn.completed',
				usage: { input_tokens: 100, output_tokens: 50 },
			});

			expect(stderrSpy).toHaveBeenCalledTimes(2);
			expect(thinkingSpy).toHaveBeenCalledTimes(1);
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledTimes(1);
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'The file is valid.');
			expect(errorSpy).not.toHaveBeenCalled();
			expect(proc.errorEmitted).toBe(false);
			expect(proc.resultEmitted).toBe(true);
		});

		it('marks a reconnect notice as a retry notice, not as model output', () => {
			const { handler, emitter, sessionId, proc } = createCodexContext();
			const thinkingSpy = vi.fn();
			const errorSpy = vi.fn();
			emitter.on('thinking-chunk', thinkingSpy);
			emitter.on('agent-error', errorSpy);

			sendJsonLine(handler, sessionId, { type: 'error', message: 'Reconnecting... 2/5' });

			expect(thinkingSpy.mock.calls).toEqual([[sessionId, 'Reconnecting... 2/5', false, true]]);
			expect(proc.streamedText).toBe('');
			expect(errorSpy).not.toHaveBeenCalled();
		});

		it('does not turn a warning-only completed turn into an assistant answer', () => {
			const { handler, bufferManager, emitter, sessionId, proc } = createCodexContext();
			const stderrSpy = vi.fn();
			const thinkingSpy = vi.fn();
			const errorSpy = vi.fn();
			emitter.on('stderr', stderrSpy);
			emitter.on('thinking-chunk', thinkingSpy);
			emitter.on('agent-error', errorSpy);

			sendJsonLine(handler, sessionId, warning);
			sendJsonLine(handler, sessionId, { type: 'turn.completed' });

			expect(stderrSpy).toHaveBeenCalledWith(sessionId, `Codex warning: ${warning.item.message}\n`);
			expect(thinkingSpy).not.toHaveBeenCalled();
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
			expect(errorSpy).not.toHaveBeenCalled();
			expect(proc.streamedText).toBe('');
			expect(proc.errorEmitted).toBe(false);
			expect(proc.resultEmitted).toBe(false);
		});

		it.each([
			{ type: 'error', message: 'The request could not be completed.' },
			{ type: 'turn.failed', error: { message: 'The request could not be completed.' } },
		])('still emits a terminal $type after a nonfatal warning', (terminalError) => {
			const { handler, bufferManager, emitter, sessionId, proc } = createCodexContext();
			const stderrSpy = vi.fn();
			const errorSpy = vi.fn();
			emitter.on('stderr', stderrSpy);
			emitter.on('agent-error', errorSpy);

			sendJsonLine(handler, sessionId, warning);
			expect(proc.errorEmitted).toBe(false);
			expect(errorSpy).not.toHaveBeenCalled();

			sendJsonLine(handler, sessionId, terminalError);

			expect(stderrSpy).toHaveBeenCalledTimes(1);
			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(errorSpy).toHaveBeenCalledWith(
				sessionId,
				expect.objectContaining({
					agentId: 'codex',
					message: 'The request could not be completed.',
					sessionId,
				})
			);
			expect(proc.errorEmitted).toBe(true);
			expect(proc.resultEmitted).toBe(false);
			expect(proc.streamedText).toBe('');
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
		});
	});

	// ── normalizeUsageToDelta (tested via outputParser path) ───────────────

	describe('per-call usage (Claude Code)', () => {
		const assistantCall = (content: unknown[]) => ({
			type: 'assistant',
			session_id: 'claude-session',
			message: {
				id: 'msg_1',
				model: 'claude-opus-5',
				role: 'assistant',
				content,
				usage: {
					input_tokens: 2,
					output_tokens: 300,
					cache_read_input_tokens: 160000,
					cache_creation_input_tokens: 1000,
				},
			},
		});

		it('emits call-usage once per API call, ahead of the thinking chunk, and never as usage', () => {
			const { handler, emitter, sessionId } = createClaudeContext();
			const order: string[] = [];
			const callUsageSpy = vi.fn(() => order.push('call-usage'));
			const usageSpy = vi.fn();
			emitter.on('call-usage', callUsageSpy);
			emitter.on('usage', usageSpy);
			emitter.on('thinking-chunk', () => order.push('thinking-chunk'));

			// One call written as two rows (a text block, then a tool call), each
			// repeating the call's usage.
			sendJsonLine(handler, sessionId, assistantCall([{ type: 'text', text: 'Reading it.' }]));
			sendJsonLine(
				handler,
				sessionId,
				assistantCall([{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }])
			);

			expect(callUsageSpy).toHaveBeenCalledTimes(1);
			expect(callUsageSpy).toHaveBeenCalledWith(sessionId, {
				inputTokens: 2,
				outputTokens: 300,
				cacheReadInputTokens: 160000,
				cacheCreationInputTokens: 1000,
			});
			expect(order[0]).toBe('call-usage');
			expect(usageSpy).not.toHaveBeenCalled();
		});
	});

	describe('served model', () => {
		it('emits the model the provider names at init, and nothing when it names none', () => {
			const { handler, emitter, sessionId } = createTestContext({
				isStreamJsonMode: true,
				toolType: 'claude-code',
				outputParser: new ClaudeOutputParser(),
			});
			const servedSpy = vi.fn();
			emitter.on('served-model', servedSpy);

			sendJsonLine(handler, sessionId, {
				type: 'system',
				subtype: 'init',
				session_id: 'claude-session',
				model: 'claude-opus-5',
			});
			sendJsonLine(handler, sessionId, {
				type: 'system',
				subtype: 'init',
				session_id: 'claude-session',
			});

			expect(servedSpy).toHaveBeenCalledTimes(1);
			expect(servedSpy).toHaveBeenCalledWith(sessionId, 'claude-opus-5');
		});
	});

	describe('chat steering verdicts (maestro-p stdout)', () => {
		function steeringContext() {
			const ctx = createClaudeContext();
			const verdictSpy = vi.fn();
			ctx.emitter.on('steering-verdict', verdictSpy);
			return { ...ctx, verdictSpy };
		}

		it('forwards a steering frame and keeps it out of the transcript', () => {
			const { handler, sessionId, verdictSpy, bufferManager } = steeringContext();

			sendJsonLine(handler, sessionId, { type: 'steering', id: 's1', verdict: 'dropped' });

			expect(verdictSpy).toHaveBeenCalledWith(sessionId, {
				type: 'steering',
				id: 's1',
				verdict: 'dropped',
			});
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
		});

		it('drops a malformed steering frame instead of forwarding it', () => {
			const { handler, sessionId, verdictSpy } = steeringContext();

			sendJsonLine(handler, sessionId, { type: 'steering', id: 's1', verdict: 'exploded' });

			expect(verdictSpy).not.toHaveBeenCalled();
		});
	});

	describe('a resumed session claude copied to another account (maestro-p stdout)', () => {
		it('records copied_from_session_id before announcing the copy id', () => {
			const { handler, sessionId, emitter, proc } = createClaudeContext();
			const seen: Array<{ id: string; copiedFrom: string | undefined }> = [];
			emitter.on('session-id', (_sid: string, id: string) => {
				seen.push({ id, copiedFrom: proc.sessionCopiedFrom });
			});

			sendJsonLine(handler, sessionId, {
				type: 'system',
				subtype: 'init',
				session_id: 'copy-id',
				model: null,
				cwd: '/work',
				copied_from_session_id: 'resumed-id',
			});

			expect(seen).toEqual([{ id: 'copy-id', copiedFrom: 'resumed-id' }]);
		});

		it('leaves it unset for an ordinary init', () => {
			const { handler, sessionId, proc } = createClaudeContext();
			sendJsonLine(handler, sessionId, {
				type: 'system',
				subtype: 'init',
				session_id: 'same-id',
				model: null,
				cwd: '/work',
			});
			expect(proc.sessionCopiedFrom).toBeUndefined();
		});
	});

	describe('in-turn API error notices (Claude Code)', () => {
		// Captured live: Claude Code emitted this mid-turn, retried the call itself,
		// and kept working. Raising it at once put the tab into the blocking error
		// state and queued the next message behind a process that was still busy.
		const noticeText =
			'API Error: Connection lost mid-response. The response above may be incomplete.';
		const connectionLost = {
			type: 'assistant',
			error: 'server_error',
			is_api_error_message: true,
			message: {
				model: '<synthetic>',
				role: 'assistant',
				content: [
					{
						type: 'text',
						text: noticeText,
					},
				],
			},
			session_id: 'claude-session',
		};

		const modelToolUse = {
			type: 'assistant',
			message: {
				model: 'claude-opus-5',
				role: 'assistant',
				content: [{ type: 'tool_use', id: 'toolu_1', name: 'Edit', input: {} }],
			},
			session_id: 'claude-session',
		};

		function claudeContext() {
			const ctx = createClaudeContext();
			const errorSpy = vi.fn();
			ctx.emitter.on('agent-error', errorSpy);
			return { ...ctx, errorSpy };
		}

		it('holds the notice instead of raising an agent error', () => {
			const { handler, sessionId, proc, errorSpy } = claudeContext();

			sendJsonLine(handler, sessionId, connectionLost);

			expect(errorSpy).not.toHaveBeenCalled();
			expect(proc.errorEmitted).toBe(false);
			expect(proc.provisionalError?.message).toBe(noticeText);
		});

		it('drops the notice when the model keeps working', () => {
			const { handler, sessionId, proc, errorSpy } = claudeContext();

			sendJsonLine(handler, sessionId, connectionLost);
			sendJsonLine(handler, sessionId, modelToolUse);

			expect(errorSpy).not.toHaveBeenCalled();
			expect(proc.provisionalError).toBeUndefined();
			expect(proc.errorEmitted).toBe(false);
		});

		it('keeps holding across control-plane lines that say nothing about recovery', () => {
			const { handler, sessionId, proc, errorSpy } = claudeContext();

			sendJsonLine(handler, sessionId, connectionLost);
			sendJsonLine(handler, sessionId, { type: 'system', subtype: 'api_retry', attempt: 1 });

			expect(errorSpy).not.toHaveBeenCalled();
			expect(proc.provisionalError?.message).toBe(noticeText);
		});

		// The renderer reads output that arrives after an error as recovery and
		// deletes the error card, so the result has to land first.
		it('emits the notice once, after the result, when the turn ends on it', () => {
			const { handler, sessionId, proc, errorSpy, bufferManager } = claudeContext();

			sendJsonLine(handler, sessionId, connectionLost);
			sendJsonLine(handler, sessionId, {
				type: 'result',
				subtype: 'success',
				is_error: true,
				result: 'API Error: Connection lost mid-response.',
				session_id: 'claude-session',
			});

			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(errorSpy).toHaveBeenCalledWith(
				sessionId,
				expect.objectContaining({ message: noticeText, sessionId })
			);
			expect(proc.errorEmitted).toBe(true);
			expect(proc.provisionalError).toBeUndefined();
			expect(bufferManager.emitDataBuffered.mock.invocationCallOrder[0]).toBeLessThan(
				errorSpy.mock.invocationCallOrder[0]
			);
			expect(bufferManager.flushDataBuffer.mock.invocationCallOrder[0]).toBeLessThan(
				errorSpy.mock.invocationCallOrder[0]
			);
		});

		// Captured live from `claude --print` when the transcript outgrew the
		// context window. The notice's tag is the bare `invalid_request`, so the
		// turn ended on an `unknown` error reading "invalid_request".
		it('raises a full context window as token exhaustion, not as its bare tag', async () => {
			// This file stubs the pattern table out; the classification under test
			// needs the real one.
			const real = await vi.importActual<
				typeof import('../../../../shared/maestro-lib/parsers/error-patterns')
			>('../../../../shared/maestro-lib/parsers/error-patterns');
			vi.mocked(getErrorPatterns).mockImplementation(real.getErrorPatterns);
			vi.mocked(matchErrorPattern).mockImplementation(real.matchErrorPattern);
			onTestFinished(() => {
				vi.mocked(getErrorPatterns).mockImplementation(() => ({}));
				vi.mocked(matchErrorPattern).mockImplementation(() => null);
			});
			const { handler, sessionId, errorSpy } = claudeContext();

			sendJsonLine(handler, sessionId, {
				type: 'assistant',
				error: 'invalid_request',
				is_api_error_message: true,
				message: {
					model: '<synthetic>',
					role: 'assistant',
					stop_reason: 'stop_sequence',
					content: [{ type: 'text', text: 'Prompt is too long' }],
				},
				session_id: 'claude-session',
			});
			sendJsonLine(handler, sessionId, {
				type: 'result',
				subtype: 'success',
				is_error: true,
				terminal_reason: 'blocking_limit',
				result: 'Prompt is too long',
				session_id: 'claude-session',
			});

			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(errorSpy).toHaveBeenCalledWith(
				sessionId,
				expect.objectContaining({ type: 'token_exhaustion', sessionId })
			);
		});

		it('does not raise a held notice from a result flushed after the user pressed Stop', () => {
			const { handler, sessionId, proc, errorSpy } = claudeContext();

			sendJsonLine(handler, sessionId, connectionLost);
			// `interrupt()` sets this before signalling, while the notice is still held.
			proc.interrupted = true;
			sendJsonLine(handler, sessionId, {
				type: 'result',
				subtype: 'success',
				is_error: true,
				result: 'API Error: Connection lost mid-response.',
				session_id: 'claude-session',
			});

			expect(errorSpy).not.toHaveBeenCalled();
			expect(proc.errorEmitted).toBe(false);
		});

		// maestro-p's idle watchdog ends a turn with this envelope (exit 3). The
		// assistant text before it is the turn's last output; emitted after the
		// error, it read as recovery and erased the error card, so a timed-out
		// turn looked like it had simply finished.
		it('emits a failed result envelope after the partial answer it ends', () => {
			const { handler, sessionId, proc, errorSpy, bufferManager } = claudeContext();
			proc.streamedText = 'Checking the Wayback Machine for each.';

			sendJsonLine(handler, sessionId, {
				type: 'result',
				subtype: 'error_during_execution',
				session_id: 'claude-session',
				is_error: true,
				error: 'timeout',
			});

			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(
				sessionId,
				'Checking the Wayback Machine for each.',
				proc
			);
			expect(bufferManager.emitDataBuffered.mock.invocationCallOrder[0]).toBeLessThan(
				bufferManager.flushDataBuffer.mock.invocationCallOrder[0]
			);
			expect(bufferManager.flushDataBuffer.mock.invocationCallOrder[0]).toBeLessThan(
				errorSpy.mock.invocationCallOrder[0]
			);
			expect(proc.resultEmitted).toBe(true);
			expect(proc.errorEmitted).toBe(true);
		});

		it('flushes pending output before a mid-stream error without ending the answer', () => {
			const { handler, sessionId, proc, errorSpy, bufferManager } = claudeContext();
			proc.streamedText = 'partial';

			sendJsonLine(handler, sessionId, { type: 'error', message: 'Invalid API key' });

			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
			expect(bufferManager.flushDataBuffer.mock.invocationCallOrder[0]).toBeLessThan(
				errorSpy.mock.invocationCallOrder[0]
			);
			expect(proc.resultEmitted).toBe(false);
		});

		it('emits an ordinary error at once and clears any held notice', () => {
			const { handler, sessionId, proc, errorSpy } = claudeContext();

			sendJsonLine(handler, sessionId, connectionLost);
			sendJsonLine(handler, sessionId, { type: 'error', message: 'Invalid API key' });

			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(errorSpy).toHaveBeenCalledWith(
				sessionId,
				expect.objectContaining({ message: 'Invalid API key' })
			);
			expect(proc.provisionalError).toBeUndefined();
		});
	});

	describe('normalizeUsageToDelta (via outputParser stream-JSON path)', () => {
		/**
		 * These tests exercise the normalizeUsageToDelta function indirectly
		 * through the StdoutHandler's handleParsedEvent -> buildUsageStats ->
		 * normalizeUsageToDelta pipeline. We create a minimal outputParser mock
		 * that returns usage data, allowing us to observe the normalized result
		 * via the 'usage' event emitter.
		 */
		const runUsageSequence = (
			toolType: ManagedProcess['toolType'],
			sequence: Array<StubUsage | null>,
			overrides: Partial<ManagedProcess> = {}
		) => {
			let callCount = 0;
			const parser = createStubParser({
				agentId: toolType,
				extractUsage: () => sequence[callCount++] ?? null,
			});
			const ctx = createStreamContext({
				toolType,
				outputParser: parser as unknown as AgentOutputParser,
				...overrides,
			});
			const usageSpy = vi.fn();
			ctx.emitter.on('usage', usageSpy);
			sequence.forEach((_, idx) =>
				sendJsonLine(ctx.handler, ctx.sessionId, { type: 'message', text: `turn ${idx + 1}` })
			);
			return { ...ctx, usageSpy, calls: () => usageSpy.mock.calls.map((c) => c[1]) };
		};

		const ompCatalogUsage: StubUsage = {
			inputTokens: 1000,
			outputTokens: 500,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			costUsd: 0.05,
			contextWindow: 0,
			model: 'claude-opus-4-8',
		};

		it('should pass through usage stats on first call (no previous totals)', () => {
			const { usageSpy, calls, proc } = runUsageSequence('claude-code', [
				{
					inputTokens: 1000,
					outputTokens: 500,
					cacheReadTokens: 200,
					cacheCreationTokens: 100,
					costUsd: 0.05,
					contextWindow: 200000,
				},
			]);

			expect(usageSpy).toHaveBeenCalledTimes(1);
			expect(calls()[0]).toMatchObject({
				inputTokens: 1000,
				outputTokens: 500,
				cacheReadInputTokens: 200,
				cacheCreationInputTokens: 100,
				totalCostUsd: 0.05,
				contextWindow: 200000,
			});
			expect(proc.lastUsageTotals).toEqual({
				inputTokens: 1000,
				outputTokens: 500,
				cacheReadInputTokens: 200,
				cacheCreationInputTokens: 100,
				reasoningTokens: 0,
			});
		});

		it('reports the cache writes each turn took out of its input', () => {
			const total = (turns: number): StubUsage => ({
				inputTokens: 700 * turns,
				outputTokens: 50 * turns,
				cacheCreationTokens: 300 * turns,
				inputCacheWriteTokens: 300 * turns,
			});
			const { calls } = runUsageSequence('codex', [total(1), total(3)]);

			expect(calls().map((usage) => usage.inputCacheWriteTokens)).toEqual([300, 600]);
		});

		it('should compute delta on second cumulative call (monotonically increasing)', () => {
			const { usageSpy, calls, proc } = runUsageSequence('claude-code', [
				{
					inputTokens: 1000,
					outputTokens: 500,
					cacheReadTokens: 200,
					cacheCreationTokens: 100,
					costUsd: 0.05,
					contextWindow: 200000,
				},
				{
					inputTokens: 1800,
					outputTokens: 900,
					cacheReadTokens: 350,
					cacheCreationTokens: 180,
					costUsd: 0.09,
					contextWindow: 200000,
				},
			]);

			expect(usageSpy).toHaveBeenCalledTimes(2);
			expect(calls()[0]).toMatchObject({ inputTokens: 1000, outputTokens: 500 });
			const delta = calls()[1];
			expect(delta).toMatchObject({
				inputTokens: 800,
				outputTokens: 400,
				cacheReadInputTokens: 150,
				cacheCreationInputTokens: 80,
				totalCostUsd: 0.09,
				contextWindow: 200000,
			});
			// Claude Code is NOT a combined-context provider: no absolute snapshot is attached.
			expect(delta.absoluteUsage).toBeUndefined();
			expect(proc.usageIsCumulative).toBe(true);
		});

		it('never presents the running Codex total as context occupancy', () => {
			const { calls } = runUsageSequence('codex', [
				{
					inputTokens: 1000,
					outputTokens: 500,
					cacheReadTokens: 200,
					cacheCreationTokens: 100,
					costUsd: 0.05,
					contextWindow: 200000,
				},
				{
					inputTokens: 1800,
					outputTokens: 900,
					cacheReadTokens: 350,
					cacheCreationTokens: 180,
					inputCacheWriteTokens: 180,
					costUsd: 0.09,
					contextWindow: 200000,
				},
			]);

			expect(calls()[0].absoluteUsage).toBeUndefined();
			const delta = calls()[1];
			// Top-level fields are the per-turn delta, and the total itself is spend:
			// each call resends the conversation.
			expect(delta.inputTokens).toBe(800);
			expect(delta.absoluteUsage).toBeUndefined();
		});

		describe('Codex last-call snapshot', () => {
			const lastCall = {
				inputTokens: 16_694,
				outputTokens: 5,
				cacheReadInputTokens: 16_520,
				cacheCreationInputTokens: 0,
				reasoningTokens: 0,
			};

			function runTurn(extra: Record<string, unknown>) {
				const { handler, emitter, sessionId } = createTestContext({
					isStreamJsonMode: true,
					toolType: 'codex',
					outputParser: new CodexOutputParser(),
					...extra,
				});
				const usageSpy = vi.fn();
				emitter.on('usage', usageSpy);
				sendJsonLine(handler, sessionId, { type: 'thread.started', thread_id: 'thread-1' });
				sendJsonLine(handler, sessionId, {
					type: 'turn.completed',
					usage: { input_tokens: 66_412, cached_input_tokens: 52_000, output_tokens: 260 },
				});
				return usageSpy.mock.calls[0][1];
			}

			beforeEach(() => {
				vi.mocked(readCodexLastCallUsage).mockReset().mockReturnValue(lastCall);
			});

			it('rides along with the turn total, read for this thread and account', () => {
				const usage = runTurn({ codexHome: '/accounts/work' });
				expect(readCodexLastCallUsage).toHaveBeenCalledWith('thread-1', '/accounts/work');
				expect(usage).toMatchObject({ inputTokens: 66_412, absoluteUsage: lastCall });
			});

			it('is left out for an SSH agent, whose log is on the other host', () => {
				const usage = runTurn({ sshRemoteId: 'remote-1' });
				expect(readCodexLastCallUsage).not.toHaveBeenCalled();
				expect(usage.absoluteUsage).toBeUndefined();
			});

			it('is left out when the log cannot say', () => {
				vi.mocked(readCodexLastCallUsage).mockReturnValue(null);
				expect(runTurn({}).absoluteUsage).toBeUndefined();
			});
		});

		it.each([
			[
				'sets contextWindowResolved when a non-omp parser flags a provider-reported window',
				true,
				true,
			],
			['does not set contextWindowResolved for an unflagged usage payload', undefined, undefined],
		])('%s', (_label, contextWindowReported, expectedResolved) => {
			const { calls } = runUsageSequence(
				'codex',
				[
					{
						inputTokens: 1000,
						outputTokens: 500,
						costUsd: 0.05,
						contextWindow: 400000,
						...(contextWindowReported !== undefined ? { contextWindowReported } : {}),
					},
				],
				{ contextWindow: 200000 }
			);

			expect(calls()[0].contextWindow).toBe(400000);
			expect(calls()[0].contextWindowResolved).toBe(expectedResolved);
		});

		it('resolves the omp model window from the local catalog and flags it authoritative', () => {
			__resetOmpModelCatalogForTests();
			const catalogKey = computeOmpCatalogKey('/usr/local/bin/omp', undefined);
			setOmpModelCatalog([{ id: 'claude-opus-4-8', contextWindow: 1_000_000 }], catalogKey);

			const { calls } = runUsageSequence('omp', [ompCatalogUsage], {
				contextWindow: 200000,
				ompModelCatalogKey: catalogKey,
			});

			expect(calls()[0].contextWindow).toBe(1_000_000);
			expect(calls()[0].contextWindowResolved).toBe(true);
		});

		it('pushes a corrected window once when a late catalog prime lands', () => {
			__resetOmpModelCatalogForTests();
			const catalogKey = computeOmpCatalogKey('/usr/local/bin/omp', undefined);

			const { usageSpy, calls, emitter, processes, sessionId, proc } = runUsageSequence(
				'omp',
				[ompCatalogUsage],
				{ contextWindow: 200000, ompModelCatalogKey: catalogKey }
			);

			expect(usageSpy).toHaveBeenCalledTimes(1);
			expect(calls()[0].contextWindow).toBe(200000);
			expect(calls()[0].contextWindowResolved).toBeUndefined();
			expect(proc.pendingOmpUsagePush?.model).toBe('claude-opus-4-8');

			// Late prime lands: the corrected window is pushed without a second turn.
			setOmpModelCatalog([{ id: 'claude-opus-4-8', contextWindow: 1_000_000 }], catalogKey);
			expect(pushResolvedOmpContextWindow(processes, emitter, sessionId, catalogKey)).toBe(true);

			expect(usageSpy).toHaveBeenCalledTimes(2);
			expect(calls()[1]).toMatchObject({
				contextWindow: 1_000_000,
				contextWindowResolved: true,
				inputTokens: 0,
				outputTokens: 0,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				inputCacheWriteTokens: 0,
				totalCostUsd: 0,
				reasoningTokens: 0,
				contextWindowCorrectionOnly: true,
				contextWindowModel: 'claude-opus-4-8',
			});

			// Pending payload is cleared, so a repeat call cannot double-emit.
			expect(proc.pendingOmpUsagePush).toBeUndefined();
			expect(pushResolvedOmpContextWindow(processes, emitter, sessionId, catalogKey)).toBe(false);
			expect(usageSpy).toHaveBeenCalledTimes(2);
		});

		it.each([
			[
				'does not resolve a mismatched-identity catalog (different binary/env)',
				'/opt/other/omp',
				undefined,
			],
			[
				'keeps the configured window for an SSH omp process (local catalog not trusted remotely)',
				'/usr/local/bin/omp',
				'remote-1',
			],
		])('%s', (_label, primedBinary, sshRemoteId) => {
			__resetOmpModelCatalogForTests();
			setOmpModelCatalog(
				[{ id: 'claude-opus-4-8', contextWindow: 1_000_000 }],
				computeOmpCatalogKey(primedBinary, undefined)
			);

			const { calls } = runUsageSequence('omp', [ompCatalogUsage], {
				contextWindow: 200000,
				sshRemoteId,
				ompModelCatalogKey: computeOmpCatalogKey('/usr/local/bin/omp', undefined),
			});

			expect(calls()[0].contextWindow).toBe(200000);
			expect(calls()[0].contextWindowResolved).toBeUndefined();
		});

		it('should detect non-monotonic decrease and switch to raw mode', () => {
			const { usageSpy, calls, proc } = runUsageSequence('claude-code', [
				{
					inputTokens: 1000,
					outputTokens: 500,
					cacheReadTokens: 200,
					cacheCreationTokens: 100,
					costUsd: 0.05,
					contextWindow: 200000,
				},
				{
					inputTokens: 300,
					outputTokens: 150,
					cacheReadTokens: 50,
					cacheCreationTokens: 20,
					costUsd: 0.02,
					contextWindow: 200000,
				},
			]);

			expect(usageSpy).toHaveBeenCalledTimes(2);
			expect(calls()[0].inputTokens).toBe(1000);
			expect(calls()[1]).toMatchObject({
				inputTokens: 300,
				outputTokens: 150,
				cacheReadInputTokens: 50,
				cacheCreationInputTokens: 20,
			});
			expect(proc.usageIsCumulative).toBe(false);
		});

		it('should continue returning raw stats once usageIsCumulative is false', () => {
			const { usageSpy, calls, proc } = runUsageSequence('claude-code', [
				{
					inputTokens: 1000,
					outputTokens: 500,
					cacheReadTokens: 200,
					cacheCreationTokens: 100,
					costUsd: 0.05,
					contextWindow: 200000,
				},
				{
					inputTokens: 300,
					outputTokens: 150,
					cacheReadTokens: 50,
					cacheCreationTokens: 20,
					costUsd: 0.02,
					contextWindow: 200000,
				},
				{
					inputTokens: 800,
					outputTokens: 400,
					cacheReadTokens: 100,
					cacheCreationTokens: 50,
					costUsd: 0.04,
					contextWindow: 200000,
				},
			]);

			expect(usageSpy).toHaveBeenCalledTimes(3);
			expect(calls()[2]).toMatchObject({
				inputTokens: 800,
				outputTokens: 400,
				cacheReadInputTokens: 100,
				cacheCreationInputTokens: 50,
			});
			expect(proc.usageIsCumulative).toBe(false);
		});

		it('should handle multiple consecutive cumulative turns correctly', () => {
			const { calls, proc } = runUsageSequence('claude-code', [
				{
					inputTokens: 500,
					outputTokens: 200,
					cacheReadTokens: 100,
					cacheCreationTokens: 50,
					costUsd: 0.03,
					contextWindow: 200000,
				},
				{
					inputTokens: 1200,
					outputTokens: 600,
					cacheReadTokens: 300,
					cacheCreationTokens: 120,
					costUsd: 0.07,
					contextWindow: 200000,
				},
				{
					inputTokens: 2000,
					outputTokens: 1000,
					cacheReadTokens: 500,
					cacheCreationTokens: 200,
					costUsd: 0.12,
					contextWindow: 200000,
				},
			]);

			expect(calls()[0].inputTokens).toBe(500);
			expect(calls()[1]).toMatchObject({ inputTokens: 700, outputTokens: 400 });
			expect(calls()[2]).toMatchObject({
				inputTokens: 800,
				outputTokens: 400,
				cacheReadInputTokens: 200,
				cacheCreationInputTokens: 80,
			});
			expect(proc.usageIsCumulative).toBe(true);
		});

		it('should handle zero deltas correctly (same cumulative values)', () => {
			const turn = {
				inputTokens: 1000,
				outputTokens: 500,
				cacheReadTokens: 200,
				cacheCreationTokens: 100,
				costUsd: 0.05,
				contextWindow: 200000,
			};
			const { usageSpy, calls, proc } = runUsageSequence('claude-code', [turn, turn]);

			expect(usageSpy).toHaveBeenCalledTimes(2);
			expect(calls()[1]).toMatchObject({
				inputTokens: 0,
				outputTokens: 0,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
			});
			expect(proc.usageIsCumulative).toBe(true);
		});

		it('should handle reasoningTokens in cumulative delta calculations', () => {
			const { usageSpy, calls } = runUsageSequence('codex', [
				{
					inputTokens: 500,
					outputTokens: 200,
					cacheReadTokens: 0,
					cacheCreationTokens: 0,
					costUsd: 0.03,
					contextWindow: 200000,
					reasoningTokens: 100,
				},
				{
					inputTokens: 1000,
					outputTokens: 400,
					cacheReadTokens: 0,
					cacheCreationTokens: 0,
					costUsd: 0.06,
					contextWindow: 200000,
					reasoningTokens: 250,
				},
			]);

			expect(usageSpy).toHaveBeenCalledTimes(2);
			expect(calls()[1]).toMatchObject({
				inputTokens: 500,
				outputTokens: 200,
				reasoningTokens: 150,
			});
		});

		it('should detect decrease in reasoningTokens as non-monotonic', () => {
			const { usageSpy, calls, proc } = runUsageSequence('codex', [
				{
					inputTokens: 500,
					outputTokens: 200,
					cacheReadTokens: 0,
					cacheCreationTokens: 0,
					costUsd: 0.03,
					contextWindow: 200000,
					reasoningTokens: 300,
				},
				{
					inputTokens: 1000,
					outputTokens: 400,
					cacheReadTokens: 50,
					cacheCreationTokens: 20,
					costUsd: 0.06,
					contextWindow: 200000,
					reasoningTokens: 100,
				},
			]);

			expect(usageSpy).toHaveBeenCalledTimes(2);
			expect(calls()[1]).toMatchObject({
				inputTokens: 1000,
				outputTokens: 400,
				reasoningTokens: 100,
			});
			expect(proc.usageIsCumulative).toBe(false);
		});

		it('should NOT normalize usage for non-claude-code/codex toolTypes', () => {
			const { usageSpy, calls, proc } = runUsageSequence('opencode', [
				{
					inputTokens: 500,
					outputTokens: 200,
					cacheReadTokens: 0,
					cacheCreationTokens: 0,
					costUsd: 0.03,
					contextWindow: 200000,
				},
				{
					inputTokens: 1200,
					outputTokens: 600,
					cacheReadTokens: 0,
					cacheCreationTokens: 0,
					costUsd: 0.07,
					contextWindow: 200000,
				},
			]);

			expect(usageSpy).toHaveBeenCalledTimes(2);
			expect(calls()[1]).toMatchObject({ inputTokens: 1200, outputTokens: 600 });
			expect(proc.lastUsageTotals).toBeUndefined();
		});

		it('should normalize usage for codex toolType (not just claude-code)', () => {
			const { usageSpy, calls, proc } = runUsageSequence('codex', [
				{
					inputTokens: 500,
					outputTokens: 200,
					cacheReadTokens: 0,
					cacheCreationTokens: 0,
					costUsd: 0.03,
					contextWindow: 200000,
				},
				{
					inputTokens: 1200,
					outputTokens: 600,
					cacheReadTokens: 0,
					cacheCreationTokens: 0,
					costUsd: 0.07,
					contextWindow: 200000,
				},
			]);

			expect(usageSpy).toHaveBeenCalledTimes(2);
			expect(calls()[1]).toMatchObject({ inputTokens: 700, outputTokens: 400 });
			expect(proc.usageIsCumulative).toBe(true);
		});

		it('should not emit usage when extractUsage returns null', () => {
			const { usageSpy } = runUsageSequence('claude-code', [null]);
			expect(usageSpy).not.toHaveBeenCalled();
		});
	});

	// ── buildUsageStats (indirectly tested via defaults) ───────────────────

	describe('buildUsageStats defaults', () => {
		it.each([
			[
				'should default optional fields to 0 when not provided by parser',
				{ inputTokens: 100, outputTokens: 50 },
				128000,
				{
					inputTokens: 100,
					outputTokens: 50,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					totalCostUsd: 0,
					contextWindow: 128000,
				},
			],
			[
				'should use parser-reported contextWindow over managedProcess default',
				{ inputTokens: 100, outputTokens: 50, contextWindow: 1000000 },
				200000,
				{ contextWindow: 1000000 },
			],
			[
				'should fall back to 200000 when neither parser nor process has contextWindow',
				{ inputTokens: 100, outputTokens: 50 },
				undefined,
				{ contextWindow: 200000 },
			],
		])('%s', (_label, usage, processContextWindow, expected) => {
			const parser = createStubParser({ agentId: 'opencode', usage });
			const { handler, emitter, sessionId } = createStreamContext({
				toolType: 'opencode',
				outputParser: parser as any,
				contextWindow: processContextWindow,
			});
			const usageSpy = vi.fn();
			emitter.on('usage', usageSpy);

			sendJsonLine(handler, sessionId, { type: 'message', text: 'hi' });

			expect(usageSpy).toHaveBeenCalledTimes(1);
			expect(usageSpy.mock.calls[0][1]).toMatchObject(expected);
		});
	});

	// ── Stream JSON mode: multi-line handling ──────────────────────────────

	describe('stream JSON mode line splitting', () => {
		it('should process multiple complete JSON lines in a single chunk', () => {
			const { handler, emitter, bufferManager, sessionId, proc } = createStreamContext({
				outputParser: undefined,
			});

			const sessionIdSpy = vi.fn();
			emitter.on('session-id', sessionIdSpy);

			const chunk =
				JSON.stringify({ session_id: 'abc' }) +
				'\n' +
				JSON.stringify({ type: 'result', result: 'done' }) +
				'\n';

			handler.handleData(sessionId, chunk);

			expect(proc.sessionIdEmitted).toBe(true);
			expect(proc.resultEmitted).toBe(true);
			expect(sessionIdSpy).toHaveBeenCalledWith(sessionId, 'abc');
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'done');
		});

		it('should reassemble split JSON lines across multiple chunks', () => {
			const { handler, bufferManager, sessionId, proc } = createStreamContext({
				outputParser: undefined,
			});

			const fullJson = JSON.stringify({ type: 'result', result: 'split-result' });
			const half1 = fullJson.substring(0, Math.floor(fullJson.length / 2));
			const half2 = fullJson.substring(Math.floor(fullJson.length / 2));

			handler.handleData(sessionId, half1);
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();

			handler.handleData(sessionId, half2 + '\n');
			expect(proc.resultEmitted).toBe(true);
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'split-result');
		});
	});

	// ── Edge cases ─────────────────────────────────────────────────────────

	describe('edge cases', () => {
		it('should emit non-JSON lines via bufferManager in stream JSON mode', () => {
			const { handler, bufferManager, sessionId } = createStreamContext({
				outputParser: undefined,
			});

			handler.handleData(sessionId, 'This is not JSON\n');
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, 'This is not JSON');
		});

		it('should append to stdoutBuffer for each processed line in stream JSON mode', () => {
			const { handler, sessionId, proc } = createStreamContext({
				outputParser: undefined,
				stdoutBuffer: '',
			});

			sendJsonLine(handler, sessionId, { session_id: 'x' });

			expect(proc.stdoutBuffer).toContain('session_id');
		});

		it.each([
			['empty result string', { type: 'result', result: '' }],
			['no result field', { type: 'result' }],
		])('should handle result with %s gracefully', (_label, payload) => {
			const { handler, bufferManager, sessionId, proc } = createStreamContext({
				outputParser: undefined,
			});

			sendJsonLine(handler, sessionId, payload);

			expect(proc.resultEmitted).toBe(false);
			expect(bufferManager.emitDataBuffered).not.toHaveBeenCalled();
		});
	});

	// ── OpenCode multi-step result handling ────────────────────────────────

	describe('opencode multi-step result handling', () => {
		/**
		 * OpenCode emits multiple steps: step_start -> text -> tool_use -> step_finish(tool-calls) -> repeat.
		 * Fix for #512: reset resultEmitted on each new step_start for opencode.
		 */
		function createOpenCodeParser() {
			return createStubParser({
				agentId: 'opencode',
				parseObject: (parsed: any) => {
					if (parsed.type === 'step_start') return { type: 'init', sessionId: parsed.sessionID };
					if (parsed.type === 'text')
						return { type: 'result', text: parsed.part?.text, sessionId: parsed.sessionID };
					if (parsed.type === 'tool_use')
						return { type: 'tool_use', toolName: parsed.part?.tool, sessionId: parsed.sessionID };
					if (parsed.type === 'step_finish') return { type: 'system', sessionId: parsed.sessionID };
					return { type: 'system' };
				},
				extractSessionId: (event: any) => event.sessionId || null,
				isResultMessage: (event: any) => event.type === 'result',
			});
		}

		it('should emit the final text result (last step) not just the first', () => {
			const { handler, bufferManager, sessionId } = createStreamContext({
				toolType: 'opencode',
				outputParser: createOpenCodeParser() as any,
			});

			// Step 1: tool call with no text before it
			sendJsonLine(handler, sessionId, { type: 'step_start', sessionID: 'ses_abc' });
			sendJsonLine(handler, sessionId, {
				type: 'tool_use',
				sessionID: 'ses_abc',
				part: { tool: 'glob' },
			});
			sendJsonLine(handler, sessionId, {
				type: 'step_finish',
				sessionID: 'ses_abc',
				part: { reason: 'tool-calls' },
			});

			// Step 2: intermediate thinking text + more tool calls
			sendJsonLine(handler, sessionId, { type: 'step_start', sessionID: 'ses_abc' });
			sendJsonLine(handler, sessionId, {
				type: 'text',
				sessionID: 'ses_abc',
				part: { text: 'Intermediate thinking...' },
			});
			sendJsonLine(handler, sessionId, {
				type: 'tool_use',
				sessionID: 'ses_abc',
				part: { tool: 'glob' },
			});
			sendJsonLine(handler, sessionId, {
				type: 'step_finish',
				sessionID: 'ses_abc',
				part: { reason: 'tool-calls' },
			});

			// Step 3: final answer
			sendJsonLine(handler, sessionId, { type: 'step_start', sessionID: 'ses_abc' });
			sendJsonLine(handler, sessionId, {
				type: 'text',
				sessionID: 'ses_abc',
				part: { text: 'Final summary answer.' },
			});
			sendJsonLine(handler, sessionId, {
				type: 'step_finish',
				sessionID: 'ses_abc',
				part: { reason: 'stop' },
			});

			const emittedTexts = (bufferManager.emitDataBuffered as any).mock.calls.map(
				(call: any[]) => call[1]
			);

			expect(emittedTexts).toContain('Intermediate thinking...');
			expect(emittedTexts).toContain('Final summary answer.');
		});

		it('should reset resultEmitted on each new step_start for opencode', () => {
			const { handler, proc, sessionId } = createStreamContext({
				toolType: 'opencode',
				outputParser: createOpenCodeParser() as any,
			});

			sendJsonLine(handler, sessionId, { type: 'step_start', sessionID: 'ses_abc' });
			expect(proc.resultEmitted).toBe(false);

			sendJsonLine(handler, sessionId, {
				type: 'text',
				sessionID: 'ses_abc',
				part: { text: 'Step 1 text.' },
			});
			expect(proc.resultEmitted).toBe(true);

			sendJsonLine(handler, sessionId, { type: 'step_start', sessionID: 'ses_abc' });
			expect(proc.resultEmitted).toBe(false);
		});

		it('should NOT reset resultEmitted on step_start for non-opencode agents', () => {
			const parser = createStubParser({
				agentId: 'claude-code',
				parseObject: (parsed: any) => {
					if (parsed.type === 'step_start') return { type: 'init', sessionId: 'x' };
					if (parsed.type === 'text') return { type: 'result', text: parsed.text };
					return { type: 'system' };
				},
				isResultMessage: (event: any) => event.type === 'result',
			});

			const { handler, proc, sessionId } = createStreamContext({
				toolType: 'claude-code',
				outputParser: parser as any,
			});

			sendJsonLine(handler, sessionId, { type: 'step_start' });
			sendJsonLine(handler, sessionId, { type: 'text', text: 'First result.' });
			expect(proc.resultEmitted).toBe(true);

			sendJsonLine(handler, sessionId, { type: 'step_start' });
			expect(proc.resultEmitted).toBe(true);
		});
	});
});

// ── Performance: single JSON.parse per NDJSON line ──────────────────────

describe('StdoutHandler - parsed-event', () => {
	const assistantText = {
		type: 'assistant',
		message: {
			id: 'msg_1',
			model: 'claude-opus-5',
			role: 'assistant',
			content: [{ type: 'text', text: 'Hello.' }],
		},
		session_id: 'claude-session',
	};

	const toolUse = {
		type: 'assistant',
		message: {
			id: 'msg_1',
			model: 'claude-opus-5',
			role: 'assistant',
			content: [{ type: 'tool_use', id: 'toolu_1', name: 'Edit', input: {} }],
		},
		session_id: 'claude-session',
	};

	// The in-turn notice the error branch holds: an assistant line with content.
	const heldNotice = {
		type: 'assistant',
		error: 'server_error',
		is_api_error_message: true,
		message: {
			model: '<synthetic>',
			role: 'assistant',
			content: [{ type: 'text', text: 'API Error: Connection lost mid-response.' }],
		},
		session_id: 'claude-session',
	};

	/** Everything emitted under one event name, as argument lists. */
	function emitsOf(calls: unknown[][], name: string): unknown[][] {
		return calls.filter((call) => call[0] === name).map((call) => call.slice(1));
	}

	it('emits nothing while nobody is subscribed', () => {
		const { handler, sessionId, emitter } = createClaudeContext();
		const emitSpy = vi.spyOn(emitter, 'emit');

		sendJsonLine(handler, sessionId, assistantText);
		sendJsonLine(handler, sessionId, toolUse);

		expect(emitsOf(emitSpy.mock.calls, 'parsed-event')).toEqual([]);
		// The lines were handled all the same.
		expect(emitsOf(emitSpy.mock.calls, 'tool-execution')).toHaveLength(1);
	});

	it('emits each line once, with the event the parser built, while something is subscribed', () => {
		const { handler, sessionId, emitter } = createClaudeContext();
		const seen: Array<{ sessionId: string; raw: unknown; type: string }> = [];
		emitter.on('parsed-event', (id: string, event: { raw: unknown; type: string }) => {
			seen.push({ sessionId: id, raw: event.raw, type: event.type });
		});

		sendJsonLine(handler, sessionId, assistantText);
		sendJsonLine(handler, sessionId, toolUse);

		expect(seen).toHaveLength(2);
		expect(seen.map((entry) => entry.sessionId)).toEqual([sessionId, sessionId]);
		expect(seen[0].raw).toEqual(assistantText);
		expect(seen[1].raw).toEqual(toolUse);
	});

	it('stops emitting when the last subscriber leaves', () => {
		const { handler, sessionId, emitter } = createClaudeContext();
		const listener = vi.fn();
		emitter.on('parsed-event', listener);
		sendJsonLine(handler, sessionId, assistantText);
		emitter.off('parsed-event', listener);
		const emitSpy = vi.spyOn(emitter, 'emit');
		sendJsonLine(handler, sessionId, toolUse);

		expect(listener).toHaveBeenCalledTimes(1);
		expect(emitsOf(emitSpy.mock.calls, 'parsed-event')).toEqual([]);
	});

	it('emits ahead of the early return for a tool call it has already shown', () => {
		const toolEvent = {
			type: 'tool_use' as const,
			toolName: 'run',
			toolCallId: 'call-1',
			toolState: { status: 'running' },
		};
		const mockParser = createStubParser({
			agentId: 'opencode',
			parseJsonLine: () => toolEvent,
			parseJsonObject: (parsed: unknown) => ({ ...toolEvent, raw: parsed }),
		});
		const { handler, sessionId, emitter } = createStreamContext({
			toolType: 'opencode',
			outputParser: mockParser as any,
		});
		const parsedEvents = vi.fn();
		const toolExecutions = vi.fn();
		emitter.on('parsed-event', parsedEvents);
		emitter.on('tool-execution', toolExecutions);

		sendJsonLine(handler, sessionId, { n: 1 });
		sendJsonLine(handler, sessionId, { n: 2 });

		// The repeat is not shown a second time, and is still handed on.
		expect(toolExecutions).toHaveBeenCalledTimes(1);
		expect(parsedEvents).toHaveBeenCalledTimes(2);
	});

	it('emits a line the error branch holds back, which never reaches the event handler', () => {
		const { handler, sessionId, emitter, proc } = createClaudeContext();
		const seen: unknown[] = [];
		emitter.on('parsed-event', (_id: string, event: { raw: unknown }) => seen.push(event.raw));

		sendJsonLine(handler, sessionId, heldNotice);

		expect(proc.provisionalError).toBeDefined();
		expect(seen).toEqual([heldNotice]);
	});

	it('emits a failed result once, with the usage it carries', () => {
		const failedResult = {
			type: 'result',
			subtype: 'error_during_execution',
			is_error: true,
			result: 'API Error: 500 Internal server error',
			session_id: 'claude-session',
			modelUsage: {
				'claude-opus-5': {
					inputTokens: 10,
					outputTokens: 5,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					contextWindow: 200000,
				},
			},
			total_cost_usd: 0.01,
		};
		const { handler, sessionId, emitter, proc } = createClaudeContext();
		const errors = vi.fn();
		const seen: Array<{ raw: unknown; usage?: unknown }> = [];
		emitter.on('agent-error', errors);
		emitter.on('parsed-event', (_id: string, event: { raw: unknown; usage?: unknown }) =>
			seen.push(event)
		);

		sendJsonLine(handler, sessionId, failedResult);

		// The line left through the error branch, and was still handed on once.
		expect(errors).toHaveBeenCalledTimes(1);
		expect(proc.errorEmitted).toBe(true);
		expect(seen).toHaveLength(1);
		expect(seen[0].raw).toEqual(failedResult);
		expect(seen[0].usage).toBeDefined();
	});

	it('emits nothing for a line that is not JSON', () => {
		const { handler, sessionId, emitter } = createClaudeContext();
		const listener = vi.fn();
		emitter.on('parsed-event', listener);

		handler.handleData(sessionId, 'Loading shell profile...\n');

		expect(listener).not.toHaveBeenCalled();
	});

	it('goes on handling the line when a subscriber throws', () => {
		const { handler, sessionId, emitter } = createClaudeContext();
		emitter.on('parsed-event', () => {
			throw new Error('subscriber failed');
		});
		const toolExecutions = vi.fn();
		emitter.on('tool-execution', toolExecutions);

		expect(() => sendJsonLine(handler, sessionId, toolUse)).not.toThrow();

		expect(toolExecutions).toHaveBeenCalledTimes(1);
		expect(logger.warn).toHaveBeenCalledWith(
			expect.stringContaining('parsed-event listener threw'),
			'ProcessManager',
			expect.objectContaining({ sessionId })
		);
	});
});

describe('StdoutHandler - single JSON parse per line', () => {
	it('parses JSON exactly once per NDJSON line (output parser path)', () => {
		const originalParse = JSON.parse;
		let parseCount = 0;
		JSON.parse = vi.fn((...args: Parameters<typeof JSON.parse>) => {
			parseCount++;
			return originalParse.apply(JSON, args);
		});

		try {
			const mockParser = createStubParser({
				parseJsonLine: () => ({ type: 'text' as const, text: 'hello', isPartial: true, raw: {} }),
				parseJsonObject: (parsed: unknown) => ({
					type: 'text' as const,
					text: 'hello',
					isPartial: true,
					raw: parsed,
				}),
			});

			const { handler, sessionId } = createStreamContext({
				toolType: 'claude-code',
				outputParser: mockParser as any,
			});

			const jsonLine = JSON.stringify({ type: 'assistant', content: 'hi' });
			parseCount = 0;

			handler.handleData(sessionId, jsonLine + '\n');

			expect(parseCount).toBe(1);
			expect(mockParser.parseJsonObject).toHaveBeenCalledTimes(1);
			expect(mockParser.parseJsonLine).not.toHaveBeenCalled();
			expect(mockParser.detectErrorFromParsed).toHaveBeenCalledTimes(1);
			expect(mockParser.detectErrorFromLine).not.toHaveBeenCalled();
		} finally {
			JSON.parse = originalParse;
		}
	});

	it('falls back to detectErrorFromLine for non-JSON lines', () => {
		const mockParser = createStubParser({
			parseJsonLine: () => null,
			parseJsonObject: () => null,
		});
		const { handler, sessionId } = createStreamContext({
			toolType: 'claude-code',
			outputParser: mockParser as any,
		});

		handler.handleData(sessionId, 'Error streaming: 400 {"type":"error"}\n');

		expect(mockParser.detectErrorFromLine).toHaveBeenCalledTimes(1);
		expect(mockParser.detectErrorFromParsed).not.toHaveBeenCalled();
	});

	describe('Grok thinking-chunk vs streamedText routing', () => {
		it('streams assistant text as it arrives and does not repeat it at end', async () => {
			const { GrokOutputParser } =
				await import('../../../../shared/maestro-lib/parsers/grok-output-parser');
			const parser = new GrokOutputParser();
			const { handler, emitter, sessionId, proc, bufferManager } = createTestContext({
				isStreamJsonMode: true,
				toolType: 'grok',
				outputParser: parser,
			});
			const thinkingSpy = vi.fn();
			emitter.on('thinking-chunk', thinkingSpy);

			handler.handleData(sessionId, '{"type":"thought","data":"planning..."}\n');
			handler.handleData(sessionId, '{"type":"text","data":"{\\"confidence\\":40"}\n');
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledWith(sessionId, '{"confidence":40');
			handler.handleData(
				sessionId,
				'{"type":"text","data":",\\"ready\\":false,\\"message\\":\\"hi\\"}"}\n'
			);
			handler.handleData(
				sessionId,
				'{"type":"end","stopReason":"EndTurn","sessionId":"sess-1","requestId":"req-1"}\n'
			);

			// Only reasoning deltas hit thinking-chunk (not assistant JSON fragments)
			expect(thinkingSpy).toHaveBeenCalledTimes(1);
			expect(thinkingSpy).toHaveBeenCalledWith(sessionId, 'planning...');
			// Assistant text remains available for diagnostics, but each delta is emitted once.
			expect(proc.streamedText).toBe('{"confidence":40,"ready":false,"message":"hi"}');
			expect(bufferManager.emitDataBuffered).toHaveBeenCalledTimes(2);
			expect(bufferManager.emitDataBuffered).toHaveBeenNthCalledWith(
				2,
				sessionId,
				',"ready":false,"message":"hi"}'
			);
		});

		it('emits only reasoningText as Antigravity thinking: the answer stays out of the thinking block', async () => {
			const { AntigravityOutputParser } =
				await import('../../../../shared/maestro-lib/parsers/antigravity-output-parser');
			const parser = new AntigravityOutputParser({
				readThinking: () => 'Uppercasing keeps the order.',
				readToolResult: () => '',
			});
			const { handler, emitter, sessionId, proc } = createTestContext({
				isStreamJsonMode: true,
				toolType: 'antigravity',
				outputParser: parser,
			});
			const thinkingSpy = vi.fn();
			emitter.on('thinking-chunk', thinkingSpy);

			handler.handleData(
				sessionId,
				'{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":5,"state":"ACTIVE","step_type":"agent_response","text_delta":"Yes, "}}\n'
			);

			// The answer delta used to be copied into thinking too, so a sticky
			// thinking block printed every agy answer a second time.
			expect(thinkingSpy.mock.calls.map((call) => call[1])).toEqual([
				'Uppercasing keeps the order.\n\n',
			]);
			expect(proc.streamedText).toBe('Yes, ');
		});

		it('still emits thinking-chunk for Factory Droid assistant partials without isReasoning', async () => {
			const { FactoryDroidOutputParser } =
				await import('../../../../shared/maestro-lib/parsers/factory-droid-output-parser');
			const parser = new FactoryDroidOutputParser();
			const { handler, emitter, sessionId, proc } = createTestContext({
				isStreamJsonMode: true,
				toolType: 'factory-droid',
				outputParser: parser,
			});
			const thinkingSpy = vi.fn();
			emitter.on('thinking-chunk', thinkingSpy);

			handler.handleData(
				sessionId,
				JSON.stringify({ type: 'message', role: 'assistant', text: 'Hello from droid' }) + '\n'
			);

			// Factory Droid has no isReasoning split; keep live thinking-panel partials
			// Flagged as answer text too (R58).
			expect(thinkingSpy).toHaveBeenCalledWith(sessionId, 'Hello from droid', true);
			expect(proc.streamedText).toBe('Hello from droid');
		});
	});

	describe('user-interrupted turns suppress in-band errors', () => {
		// A CLI that flushes a terminal envelope on its way out of a deliberate
		// Stop must not paint that as a turn failure. Grok is the concrete case:
		// headless, it ends a cancelled turn with `stopReason: "cancelled"`, which
		// the parser (correctly) classifies as a turn that died early.
		it('does not emit agent-error for a cancelled grok end after interrupt', async () => {
			const { GrokOutputParser } =
				await import('../../../../shared/maestro-lib/parsers/grok-output-parser');
			const { handler, emitter, sessionId, proc } = createTestContext({
				isStreamJsonMode: true,
				toolType: 'grok',
				outputParser: new GrokOutputParser(),
				interrupted: true,
			});
			const errorSpy = vi.fn();
			emitter.on('agent-error', errorSpy);

			handler.handleData(
				sessionId,
				'{"type":"end","stopReason":"cancelled","sessionId":"sess-1"}\n'
			);

			expect(errorSpy).not.toHaveBeenCalled();
			expect(proc.errorEmitted).toBe(false);
		});

		// The SSH branch is a separate emit 70 lines below the parser one, and it
		// was outside this rule: tearing down a remote process is exactly what
		// writes an SSH pattern to stdout, so a stopped turn surfaced as a crash
		// and armed recovery. `matchSshErrorPattern` is mocked in this file, so
		// each case sets its own return value and resets it, per the SSH tests
		// further down - `clearAllMocks` in `beforeEach` clears calls, not
		// implementations.
		const SSH_LINE = 'ssh: connect to host build-box port 22: Connection refused\n';
		const sshFailure = {
			type: 'agent_crashed' as const,
			message: 'SSH connection refused.',
			recoverable: false,
		};

		it.each([
			['does not emit agent-error for an SSH pattern on stdout after interrupt', true, 0],
			[
				'still emits agent-error for an SSH pattern on stdout when the user did not stop it',
				false,
				1,
			],
		])('%s', (_label, interrupted, expectedCalls) => {
			const mockedMatchSsh = vi.mocked(matchSshErrorPattern);
			mockedMatchSsh.mockReturnValue(sshFailure);
			onTestFinished(() => mockedMatchSsh.mockReset());

			const { handler, emitter, sessionId, proc } = createStreamContext({
				sshRemoteId: 'remote-1',
				...(interrupted ? { interrupted: true } : {}),
			});
			const errorSpy = vi.fn();
			emitter.on('agent-error', errorSpy);

			handler.handleData(sessionId, SSH_LINE);

			expect(errorSpy).toHaveBeenCalledTimes(expectedCalls);
			expect(proc.errorEmitted).toBe(expectedCalls > 0);
		});

		it('still emits agent-error for a cancelled grok end when the user did not stop it', async () => {
			const { GrokOutputParser } =
				await import('../../../../shared/maestro-lib/parsers/grok-output-parser');
			const { handler, emitter, sessionId } = createTestContext({
				isStreamJsonMode: true,
				toolType: 'grok',
				outputParser: new GrokOutputParser(),
			});
			const errorSpy = vi.fn();
			emitter.on('agent-error', errorSpy);

			handler.handleData(
				sessionId,
				'{"type":"end","stopReason":"cancelled","sessionId":"sess-1"}\n'
			);

			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(errorSpy.mock.calls[0][1]).toMatchObject({
				message: expect.stringContaining('cancelled'),
			});
		});

		// Grok reports its session id ONLY on `end`. When that end is the one that
		// died early, the error branch is the last place the id passes through -
		// dropping it makes recovery resume into a brand-new conversation.
		it('still captures the provider session id from a failing terminal envelope', async () => {
			const { GrokOutputParser } =
				await import('../../../../shared/maestro-lib/parsers/grok-output-parser');
			const { handler, emitter, sessionId, proc } = createTestContext({
				isStreamJsonMode: true,
				toolType: 'grok',
				outputParser: new GrokOutputParser(),
			});
			const sessionIdSpy = vi.fn();
			emitter.on('session-id', sessionIdSpy);

			handler.handleData(
				sessionId,
				'{"type":"end","stopReason":"cancelled","sessionId":"grok-sess-9"}\n'
			);

			expect(sessionIdSpy).toHaveBeenCalledWith(sessionId, 'grok-sess-9');
			expect(proc.agentSessionId).toBe('grok-sess-9');
		});
	});

	// The real Grok ACP capture feeding the desktop's normalized-event
	// path; synthetic lineage following the pinned _x.ai subagent variants, never
	// native evidence.
	describe('Grok ACP subagents through handleNormalizedEvent (synthetic)', () => {
		type ToolEvent = {
			toolName: string;
			toolCallId?: string;
			parentToolUseId?: string;
			state: Record<string, any>;
		};
		async function grokCapture() {
			const { GrokOutputParser } =
				await import('../../../../shared/maestro-lib/parsers/grok-output-parser');
			const { GrokAcpEventAdapter } =
				await import('../../../../shared/maestro-lib/grok/acp-events');
			const { subagentToolCallId } =
				await import('../../../../shared/maestro-lib/turns/turn-events');
			const ctx = createTestContext({ toolType: 'grok', outputParser: new GrokOutputParser() });
			const adapter = new GrokAcpEventAdapter({
				sessionId: 'native',
				turnId: 'capture',
				promptId: 'prompt',
			});
			const tools: ToolEvent[] = [];
			ctx.emitter.on('tool-execution', (_id: string, event: ToolEvent) => tools.push(event));
			const thinking = vi.fn();
			const usage = vi.fn();
			ctx.emitter.on('thinking-chunk', thinking);
			ctx.emitter.on('usage', usage);
			const feed = (events: ReturnType<typeof adapter.settle>) => {
				for (const event of events)
					ctx.handler.handleNormalizedEvent(ctx.sessionId, ctx.proc, event);
				return events;
			};
			const send = (
				channel: string,
				update: Record<string, unknown>,
				method = '_x.ai/session/update'
			) =>
				feed(
					adapter.notification(
						{ jsonrpc: '2.0', method, params: { sessionId: channel, update } },
						{ replay: false, turnId: 'capture' }
					)
				);
			const spawn = (child: string, parent = 'native', extra: Record<string, unknown> = {}) =>
				send(parent, {
					sessionUpdate: 'subagent_spawned',
					parent_session_id: parent,
					parent_prompt_id: 'prompt',
					child_session_id: child,
					...extra,
				});
			const finish = (child: string, status: string, extra: Record<string, unknown> = {}) =>
				send('native', {
					sessionUpdate: 'subagent_finished',
					child_session_id: child,
					status,
					...extra,
				});
			const tool = (channel: string, id: string, status: string) =>
				send(
					channel,
					{
						sessionUpdate: status === 'pending' ? 'tool_call' : 'tool_call_update',
						toolCallId: id,
						title: 'Bash',
						status,
					},
					'session/update'
				);
			const entries = (child: string) =>
				tools.filter((t) => t.toolCallId === subagentToolCallId(child));
			return {
				...ctx,
				adapter,
				tools,
				thinking,
				usage,
				feed,
				send,
				spawn,
				finish,
				tool,
				entries,
				subagentToolCallId,
			};
		}

		it('nests each child tool under its own child entry when children overlap', async () => {
			const g = await grokCapture();
			g.spawn('child-a', 'native', { model: 'grok-child-a', persona: 'reviewer' });
			g.spawn('child-b');
			g.tool('native', 'call_1', 'pending');
			g.tool('child-a', 'call_1', 'pending');
			g.tool('child-b', 'call_1', 'pending');
			g.tool('child-b', 'call_1', 'completed');
			g.tool('child-a', 'call_1', 'failed');
			g.send(
				'child-a',
				{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'child prose' } },
				'session/update'
			);
			g.send(
				'child-b',
				{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'child thought' } },
				'session/update'
			);
			g.finish('child-a', 'failed', { error: 'A broke' });
			g.finish('child-b', 'completed', { output: 'B result' });

			const nested = g.tools.filter((t) => t.toolName === 'Bash');
			expect(nested.map((t) => [t.toolCallId, t.parentToolUseId, t.state.status])).toEqual([
				['call_1', undefined, 'running'],
				[`grok-child-tool:["child-a","call_1"]`, g.subagentToolCallId('child-a'), 'running'],
				[`grok-child-tool:["child-b","call_1"]`, g.subagentToolCallId('child-b'), 'running'],
				[`grok-child-tool:["child-b","call_1"]`, g.subagentToolCallId('child-b'), 'completed'],
				[`grok-child-tool:["child-a","call_1"]`, g.subagentToolCallId('child-a'), 'failed'],
			]);
			// One entry per lifecycle report, nested under nothing (no spawning call was reported).
			expect(g.entries('child-a').map((t) => t.state.status)).toEqual(['running', 'failed']);
			expect(g.entries('child-b').map((t) => t.state.status)).toEqual(['running', 'completed']);
			for (const t of g.tools.filter((x) => x.toolName === 'Subagent')) {
				expect(t.parentToolUseId).toBeUndefined();
				expect(t.state.unavailable).toEqual(expect.arrayContaining(['parentToolCallId', 'cost']));
				expect(t.state).not.toHaveProperty('cost');
			}
			expect(g.entries('child-a').at(-1)?.state).toMatchObject({
				output: 'A broke',
				input: { model: 'grok-child-a', behavior: { persona: 'reviewer' } },
			});
			expect(g.entries('child-b').at(-1)?.state.output).toBe('B result');
			expect(g.entries('child-b').some((t) => t.state.output === 'A broke')).toBe(false);
			// Child prose and thought are neither the answer nor the parent's thinking.
			expect(g.thinking).not.toHaveBeenCalled();
			expect(g.bufferManager.emitDataBuffered).not.toHaveBeenCalled();
			expect(g.proc.streamedText).toBe('');
			expect(g.usage).not.toHaveBeenCalled();
		});

		it('leaves no child entry running once the parent turn is cancelled', async () => {
			const g = await grokCapture();
			g.spawn('done');
			g.spawn('open');
			g.spawn('grandchild', 'open');
			g.finish('done', 'completed', { output: 'ok' });
			g.send('open', {
				sessionUpdate: 'response_completed',
				message_id: 'child-response',
				usage: { input_tokens: 10, output_tokens: 1 },
			});
			expect(g.usage).not.toHaveBeenCalled();
			g.feed(
				g.adapter.settle({ stopReason: 'cancelled' }, { status: 'cancelled', origin: 'user' })
			);

			const last = (child: string) => g.entries(child).at(-1);
			expect(last('open')?.state).toMatchObject({
				status: 'failed',
				outcome: 'unknown',
				lifecycle: 'closed-with-parent',
			});
			expect(last('open')?.state.unavailable).toContain('nativeStatus');
			expect(last('grandchild')).toMatchObject({
				parentToolUseId: g.subagentToolCallId('open'),
				state: { status: 'failed', lifecycle: 'closed-with-parent' },
			});
			expect(g.entries('done').map((t) => t.state.status)).toEqual(['running', 'completed']);
			const finals = new Map(g.tools.map((t) => [t.toolCallId, t.state.status]));
			expect([...finals.values()]).not.toContain('running');

			// After settlement the capture owns no child: nothing more reaches the desktop.
			const count = g.tools.length;
			g.tool('open', 'call_late', 'pending');
			g.finish('open', 'completed');
			g.spawn('late');
			expect(g.tools).toHaveLength(count);
		});
	});

	describe('Claude thinking-chunk routing', () => {
		// Regression: claude-code was lumped into the isReasoning gate meant for
		// Grok/Codex/OpenCode. Claude's ordinary assistant text arrives as partials
		// with isReasoning undefined, so the gate dropped every thinking-chunk on a
		// normal (non-extended-thinking) turn and the inline thinking display stopped
		// streaming (the busy-state ThinkingStatusPill is a separate concern).
		it('emits thinking-chunk for ordinary assistant text partials (isReasoning undefined)', () => {
			const { handler, emitter, sessionId, proc } = createClaudeContext();
			const thinkingSpy = vi.fn();
			emitter.on('thinking-chunk', thinkingSpy);

			sendJsonLine(handler, sessionId, {
				type: 'assistant',
				session_id: 'sess-1',
				message: { role: 'assistant', content: [{ type: 'text', text: 'Here is my answer' }] },
			});

			expect(thinkingSpy).toHaveBeenCalledTimes(1);
			expect(thinkingSpy).toHaveBeenCalledWith(sessionId, 'Here is my answer', true);
			expect(proc.streamedText).toBe('Here is my answer');
		});

		it('emits thinking-chunk for extended-thinking blocks and keeps them out of streamedText', () => {
			const { handler, emitter, sessionId, proc } = createClaudeContext();
			const thinkingSpy = vi.fn();
			emitter.on('thinking-chunk', thinkingSpy);

			sendJsonLine(handler, sessionId, {
				type: 'assistant',
				session_id: 'sess-1',
				message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Let me reason' }] },
			});

			expect(thinkingSpy).toHaveBeenCalledWith(sessionId, 'Let me reason');
			expect(proc.streamedText).toBe('');
		});
	});

	describe('auth_expired recovery guidance by agentId', () => {
		beforeEach(() => {
			vi.clearAllMocks();
		});

		function mockAuthParser(agentId: string, message: string) {
			return createStubParser({
				agentId,
				parseJsonLine: () => null,
				parseJsonObject: () => null,
				detectErrorFromParsed: () => ({
					type: 'auth_expired' as const,
					message,
					recoverable: true,
					agentId,
					timestamp: Date.now(),
					raw: {},
				}),
			});
		}

		describe.each([
			{
				label: 'local',
				sshRemoteId: undefined,
				sshRemoteHost: undefined,
				header: 'Authentication failed.',
			},
			{
				label: 'named SSH remote',
				sshRemoteId: 'remote-1',
				sshRemoteHost: 'build-box',
				header: 'Authentication failed on remote host "build-box".',
			},
			{
				label: 'SSH remote without a display host',
				sshRemoteId: 'remote-2',
				sshRemoteHost: undefined,
				header: 'Authentication failed on the remote host.',
			},
		])('Grok on $label', ({ sshRemoteId, sshRemoteHost, header }) => {
			// These are only Maestro's overrides, never the full inherited environment.
			// Even an empty/root-only map cannot establish provider-login credentials.
			it.each<[string, ManagedProcess['maestroEnvVars']]>([
				['missing credential context', undefined],
				['empty overrides', {}],
				['account root only', { GROK_HOME: '/synthetic/grok-account' }],
				['blank API-key override', { XAI_API_KEY: ' ' }],
				['API-key fallback', { XAI_API_KEY: 'synthetic-api-key' }],
				['legacy API-key fallback', { GROK_CODE_XAI_API_KEY: 'synthetic-legacy-key' }],
				['inline credentials', { GROK_AUTH: '{"apiKey":"synthetic-inline-key"}' }],
				['model gateway', { GROK_MODELS_BASE_URL: 'https://model.invalid/synthetic-model-key' }],
				[
					'chat gateway',
					{ GROK_CLI_CHAT_PROXY_BASE_URL: 'https://chat.invalid/?key=synthetic-chat-key' },
				],
				['xAI gateway', { GROK_XAI_API_BASE_URL: 'https://user:synthetic-pass@api.invalid' }],
			])('keeps login conditional with %s', (_label, maestroEnvVars) => {
				const mockParser = mockAuthParser(
					'grok',
					'Not authenticated. Please run "grok login" to authenticate.'
				);
				const { handler, sessionId, emitter, proc } = createStreamContext({
					toolType: 'grok',
					outputParser: mockParser as any,
					maestroEnvVars,
					sshRemoteId,
					sshRemoteHost,
				});
				const errorSpy = vi.fn();
				emitter.on('agent-error', errorSpy);

				sendJsonLine(handler, sessionId, { type: 'error', message: 'not authenticated' });

				expect(errorSpy).toHaveBeenCalledTimes(1);
				const [emittedSessionId, emitted] = errorSpy.mock.calls[0];
				expect(emittedSessionId).toBe(sessionId);
				expect(emitted).toMatchObject({
					type: 'auth_expired',
					agentId: 'grok',
					sessionId,
					recoverable: true,
				});
				expect(emitted.sshRemoteId).toBe(sshRemoteId);
				expect(emitted.message).toBe(
					`${header} Check the active Grok credentials on the host running the agent. Sign in only if this account uses provider login; API keys, gateway credentials and inline overrides must be corrected at their source.`
				);
				expect(emitted.message).not.toMatch(/grok login|claude|SSH into/);
				expect(proc.errorEmitted).toBe(true);
				const disclosure = JSON.stringify([
					errorSpy.mock.calls,
					vi.mocked(logger.error).mock.calls,
					vi.mocked(logger.warn).mock.calls,
					vi.mocked(logger.info).mock.calls,
					vi.mocked(logger.debug).mock.calls,
				]);
				for (const value of Object.values(maestroEnvVars ?? {})) {
					if (!value.trim()) continue;
					expect(disclosure).not.toContain(value);
					expect(disclosure).not.toContain(JSON.stringify(value).slice(1, -1));
				}
			});
		});

		it.each([
			{
				label: 'preserves claude-code login guidance locally',
				agentId: 'claude-code' as const,
				sshRemoteId: undefined,
				sshRemoteHost: undefined,
				message: 'Authentication failed. Run claude /login to re-authenticate.',
				expected: 'Authentication failed. Run claude /login to re-authenticate.',
			},
			{
				label: 'preserves codex login guidance locally',
				agentId: 'codex' as const,
				sshRemoteId: undefined,
				sshRemoteHost: undefined,
				message: 'Authentication failed. Run codex login to re-authenticate.',
				expected: 'Authentication failed. Run codex login to re-authenticate.',
			},
			{
				label: 'preserves codex login guidance and remote identity on SSH',
				agentId: 'codex' as const,
				sshRemoteId: 'remote-1',
				sshRemoteHost: 'build-box',
				message: 'Authentication failed.',
				expected:
					'Authentication failed on remote host "build-box". SSH into the remote and run "codex login --device-auth" to re-authenticate.',
			},
			{
				label: 'uses the claude login command even when the pattern message is generic',
				agentId: 'claude-code' as const,
				sshRemoteId: 'remote-1',
				sshRemoteHost: 'build-box',
				message: 'Authentication failed. Please log in again.',
				expected:
					'Authentication failed on remote host "build-box". SSH into the remote and run "claude /login" to re-authenticate.',
			},
			{
				label: 'omits a login command for agents without a known CLI login',
				agentId: 'hermes' as const,
				sshRemoteId: 'remote-1',
				sshRemoteHost: 'build-box',
				message: 'Authentication required. Please configure your credentials.',
				expected:
					'Authentication failed on remote host "build-box". SSH into the remote to re-authenticate.',
			},
			{
				label: 'names the TUI slash command for agents whose login is not a one-liner',
				agentId: 'factory-droid' as const,
				sshRemoteId: 'remote-1',
				sshRemoteHost: 'build-box',
				message: 'Authentication failed.',
				expected:
					'Authentication failed on remote host "build-box". SSH into the remote and run "droid" then type "/login" to re-authenticate.',
			},
		])('$label', ({ agentId, sshRemoteId, sshRemoteHost, message, expected }) => {
			const { handler, sessionId, emitter } = createStreamContext({
				toolType: agentId,
				outputParser: mockAuthParser(agentId, message) as any,
				sshRemoteId,
				sshRemoteHost,
			});
			const errorSpy = vi.fn();
			emitter.on('agent-error', errorSpy);

			sendJsonLine(handler, sessionId, { type: 'error', message: 'authentication failed' });

			expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
				sessionId,
				expect.objectContaining({ type: 'auth_expired', agentId, sessionId, message: expected })
			);
			expect(errorSpy.mock.calls[0][1].sshRemoteId).toBe(sshRemoteId);
		});
	});

	describe('SSH error pattern false-positive prevention', () => {
		const sshCmdNotFound = {
			type: 'agent_crashed' as const,
			message: 'OpenCode command not found.',
			recoverable: false,
		};

		it('should NOT check SSH patterns on valid JSON lines (prevents false positives from response text)', () => {
			const mockedMatchSsh = vi.mocked(matchSshErrorPattern);
			mockedMatchSsh.mockReturnValue(sshCmdNotFound);
			onTestFinished(() => mockedMatchSsh.mockReset());

			const mockParser = createStubParser({
				parseJsonLine: () => null,
				parseJsonObject: () => ({ type: 'text', text: 'response with opencode command not found' }),
			});
			const { handler, sessionId, emitter } = createStreamContext({
				toolType: 'claude-code',
				outputParser: mockParser as any,
				sshRemoteId: 'remote-1',
			});

			const errors: unknown[] = [];
			emitter.on('agent-error', (...args: unknown[]) => errors.push(args));

			sendJsonLine(handler, sessionId, {
				type: 'assistant',
				message: { content: [{ text: 'bash: opencode: command not found' }] },
			});

			expect(mockedMatchSsh).not.toHaveBeenCalled();
			expect(errors).toHaveLength(0);
		});

		it('should check SSH patterns on non-JSON lines for SSH sessions', () => {
			const mockedMatchSsh = vi.mocked(matchSshErrorPattern);
			mockedMatchSsh.mockReturnValue(sshCmdNotFound);
			onTestFinished(() => mockedMatchSsh.mockReset());

			const mockParser = createStubParser({
				parseJsonLine: () => null,
				parseJsonObject: () => null,
			});
			const { handler, sessionId, emitter } = createStreamContext({
				toolType: 'claude-code',
				outputParser: mockParser as any,
				sshRemoteId: 'remote-1',
			});

			const errors: Array<[string, unknown]> = [];
			emitter.on('agent-error', (sid: string, err: unknown) => errors.push([sid, err]));

			handler.handleData(sessionId, 'bash: opencode: command not found\n');

			expect(mockedMatchSsh).toHaveBeenCalledWith('bash: opencode: command not found');
			expect(errors).toHaveLength(1);
		});
	});
});

describe('token speed timed off the live stream', () => {
	function collectSpeed(emitter: EventEmitter) {
		const samples: Array<{ agentType: string; durationMs: number; outputTokens: number }> = [];
		emitter.on('token-speed', (_sessionId: string, agentType: string, sample) => {
			samples.push({ agentType, durationMs: sample.durationMs, outputTokens: sample.outputTokens });
		});
		return samples;
	}

	function withFrozenClock(fn: () => void) {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date(2026, 10, 15, 10, 0, 0));
			fn();
		} finally {
			vi.useRealTimers();
		}
	}

	it('times a stream-measured provider (pi) call from turn start to message_end', () => {
		withFrozenClock(() => {
			const { handler, emitter, sessionId } = createStreamContext({
				toolType: 'pi',
				outputParser: new PiOutputParser(),
			});
			const samples = collectSpeed(emitter);
			sendJsonLine(handler, sessionId, { type: 'turn_start' });
			vi.advanceTimersByTime(3_000);
			sendJsonLine(handler, sessionId, {
				type: 'message_end',
				message: { role: 'assistant', usage: { input: 500, output: 90 } },
			});
			expect(samples).toEqual([{ agentType: 'pi', durationMs: 3_000, outputTokens: 90 }]);
		});
	});

	it('leaves a LOCAL Claude Code process to its transcript (no double count)', () => {
		const { handler, emitter, sessionId } = createClaudeContext();
		const samples = collectSpeed(emitter);
		sendJsonLine(handler, sessionId, { type: 'system', subtype: 'init', session_id: 's' });
		sendJsonLine(handler, sessionId, {
			type: 'assistant',
			message: { id: 'm1', model: 'claude', usage: { input_tokens: 5, output_tokens: 5 } },
		});
		expect(samples).toEqual([]);
	});

	it('times Claude Code from the stream when it runs on an SSH host', () => {
		withFrozenClock(() => {
			const { handler, emitter, sessionId } = createClaudeContext({ sshRemoteId: 'remote-1' });
			const samples = collectSpeed(emitter);
			sendJsonLine(handler, sessionId, { type: 'system', subtype: 'init', session_id: 's' });
			vi.advanceTimersByTime(2_000);
			sendJsonLine(handler, sessionId, {
				type: 'assistant',
				message: { id: 'm1', model: 'claude', usage: { input_tokens: 5, output_tokens: 40 } },
			});
			sendJsonLine(handler, sessionId, { type: 'user', message: { content: [] } });
			expect(samples).toEqual([{ agentType: 'claude-code', durationMs: 2_000, outputTokens: 40 }]);
		});
	});
});

describe('StdoutHandler.handleParsedJsonEvent and RingStringBuffer', () => {
	it('dispatches already-parsed JSON objects without calling JSON.parse and materializes stdoutBuffer lazily', () => {
		const { handler, emitter, sessionId, proc } = createStreamContext({
			outputParser: new ClaudeOutputParser(),
			stdoutBuffer: '',
		});
		const sessionIds: string[] = [];
		emitter.on('session-id', (_sid: string, agentSessionId: string) => {
			sessionIds.push(agentSessionId);
		});

		const parseSpy = vi.spyOn(JSON, 'parse');
		handler.handleParsedJsonEvent(sessionId, {
			type: 'system',
			subtype: 'init',
			session_id: 'native-sdk-session-1',
		});

		expect(parseSpy).not.toHaveBeenCalled();
		expect(sessionIds).toEqual(['native-sdk-session-1']);
		expect(proc.stdoutBuffer).toContain('native-sdk-session-1');
		parseSpy.mockRestore();
	});

	it('bounds RingStringBuffer tail length strictly by byte budget and handles reset cleanly', async () => {
		const { RingStringBuffer, appendManagedStdoutJson } =
			await import('../../../../main/process-manager/utils/bufferUtils');
		const ring = new RingStringBuffer(16);
		for (let i = 0; i < 100; i++) {
			ring.append(`line-${String(i).padStart(3, '0')}\n`);
		}
		const tail = ring.toString();
		expect(tail.length).toBe(16);
		expect(tail.endsWith('line-099\n')).toBe(true);

		ring.reset('abc');
		expect(ring.toString()).toBe('abc');
		ring.clear();
		expect(ring.toString()).toBe('');

		// Serializing >128 small JSON events must retain every event that fits in maxSize
		// (never truncating by an arbitrary event-count cap) and strictly cap oversized payloads.
		const smallProc = { stdoutBuffer: '' } as unknown as ManagedProcess;
		for (let i = 0; i < 200; i++) {
			appendManagedStdoutJson(smallProc, { i }, 10_000);
		}
		const smallLines = smallProc.stdoutBuffer!.trim().split('\n');
		expect(smallLines).toHaveLength(200);
		expect(smallLines[0]).toBe('{"i":0}');
		expect(smallLines[199]).toBe('{"i":199}');

		const boundedProc = { stdoutBuffer: '' } as unknown as ManagedProcess;
		appendManagedStdoutJson(boundedProc, { payload: 'x'.repeat(2_000) }, 64);
		expect(boundedProc.stdoutRingBuffer!.length).toBe(64);
		expect(boundedProc.stdoutBuffer!.length).toBe(64);
		expect(boundedProc.stdoutBuffer!.endsWith('}\n')).toBe(true);
	});

	it('skips universal workbench observation when observer isEnabled returns false', async () => {
		const { setUniversalWorkbenchObserver } =
			await import('../../../../main/process-manager/handlers/StdoutHandler');
		const emit = vi.fn();
		let enabled = false;
		setUniversalWorkbenchObserver({
			isEnabled: () => enabled,
			isWarmAcpSession: () => false,
			emit,
		});
		try {
			const { handler, sessionId } = createStreamContext({
				toolType: 'claude-code',
				outputParser: new ClaudeOutputParser(),
				cwd: '/tmp/project',
			});
			sendJsonLine(handler, sessionId, {
				type: 'assistant',
				message: {
					content: [
						{
							type: 'tool_use',
							id: 'tu-1',
							name: 'Bash',
							input: { command: 'echo hi' },
						},
					],
				},
			});
			expect(emit).not.toHaveBeenCalled();

			enabled = true;
			sendJsonLine(handler, sessionId, {
				type: 'assistant',
				message: {
					content: [
						{
							type: 'tool_use',
							id: 'tu-2',
							name: 'Bash',
							input: { command: 'echo hi 2' },
						},
					],
				},
			});
			expect(emit).toHaveBeenCalledTimes(1);
		} finally {
			setUniversalWorkbenchObserver(null);
		}
	});

	it('bounds isBatchMode jsonBuffer at 32 MB, sets jsonBufferOverflow, and joins chunks lazily on read', () => {
		const { handler, sessionId, proc } = createStreamContext({
			isStreamJsonMode: false,
			isBatchMode: true,
			jsonBuffer: '',
		});
		const fourMb = 'a'.repeat(4 * 1024 * 1024);
		for (let i = 0; i < 10; i++) {
			handler.handleData(sessionId, fourMb);
		}
		const joined = proc.jsonBuffer!;
		expect(joined.length).toBe(32 * 1024 * 1024);
		const overflow = proc as ManagedProcess & {
			jsonBufferOverflow?: boolean;
			jsonBufferOverflowLimit?: number;
		};
		expect(overflow.jsonBufferOverflow).toBe(true);
		expect(overflow.jsonBufferOverflowLimit).toBe(32 * 1024 * 1024);
	});
});
