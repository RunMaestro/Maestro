/**
 * Tests for forwarding listeners.
 * These listeners simply forward process events to the renderer via IPC.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setupForwardingListeners } from '../forwarding-listeners';
import type { ProcessManager } from '../../process-manager';
import type { SafeSendFn } from '../../utils/safe-send';

describe('Forwarding Listeners', () => {
	let mockProcessManager: ProcessManager;
	let mockSafeSend: SafeSendFn;
	let eventHandlers: Map<string, (...args: unknown[]) => void>;

	let mockDeps: any;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		eventHandlers = new Map();

		mockSafeSend = vi.fn();
		mockDeps = {
			safeSend: mockSafeSend,
			getWebServer: () => null,
			patterns: {
				REGEX_AI_SUFFIX: /-ai-.+$/,
				REGEX_AI_TAB_ID: /-ai-(.+?)(?:-fp-\d+)?$/,
				REGEX_BATCH_SESSION: /-batch-\d+$/,
				REGEX_SYNOPSIS_SESSION: /-synopsis-\d+$/,
			},
		};

		mockProcessManager = {
			on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
				eventHandlers.set(event, handler);
			}),
			get: vi.fn(),
		} as unknown as ProcessManager;
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('should register all forwarding event listeners', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		expect(mockProcessManager.on).toHaveBeenCalledWith('slash-commands', expect.any(Function));
		expect(mockProcessManager.on).toHaveBeenCalledWith('thinking-chunk', expect.any(Function));
		expect(mockProcessManager.on).toHaveBeenCalledWith('tool-execution', expect.any(Function));
		expect(mockProcessManager.on).toHaveBeenCalledWith('stderr', expect.any(Function));
		expect(mockProcessManager.on).toHaveBeenCalledWith('query-complete', expect.any(Function));
		expect(mockProcessManager.on).toHaveBeenCalledWith('exit', expect.any(Function));
		expect(mockProcessManager.on).toHaveBeenCalledWith('steering-verdict', expect.any(Function));
		expect(mockProcessManager.on).toHaveBeenCalledWith('call-usage', expect.any(Function));
	});

	it('should forward call-usage to renderer at once, without the thinking coalesce window', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const usage = {
			inputTokens: 2,
			outputTokens: 300,
			cacheReadInputTokens: 160000,
			cacheCreationInputTokens: 1000,
		};
		eventHandlers.get('call-usage')?.('sess-1-ai-tab-1', usage);

		expect(mockSafeSend).toHaveBeenCalledWith('process:call-usage', 'sess-1-ai-tab-1', usage);
	});

	it('should forward steering verdicts to renderer', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const handler = eventHandlers.get('steering-verdict');
		const verdict = { type: 'steering', id: 's1', verdict: 'dropped' };

		handler?.('sess-1-ai-tab-1', verdict);

		expect(mockSafeSend).toHaveBeenCalledWith(
			'process:steering-verdict',
			'sess-1-ai-tab-1',
			verdict
		);
	});

	it('should forward slash-commands events to renderer', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const handler = eventHandlers.get('slash-commands');
		const testSessionId = 'test-session-123';
		const testCommands = ['/help', '/clear'];

		handler?.(testSessionId, testCommands);

		expect(mockSafeSend).toHaveBeenCalledWith(
			'process:slash-commands',
			testSessionId,
			testCommands
		);
	});

	it('should buffer thinking-chunk events and flush after the coalesce window', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const handler = eventHandlers.get('thinking-chunk');
		const testSessionId = 'test-session-123';

		handler?.(testSessionId, 'think');
		handler?.(testSessionId, 'ing...');

		// Nothing should have been sent yet - chunks are still buffered.
		expect(mockSafeSend).not.toHaveBeenCalled();

		// Advance past the flush interval; the buffered content should arrive
		// as a single coalesced send.
		vi.advanceTimersByTime(50);

		expect(mockSafeSend).toHaveBeenCalledTimes(1);
		expect(mockSafeSend).toHaveBeenCalledWith(
			'process:thinking-chunk',
			testSessionId,
			'thinking...'
		);
	});

	it('should flush thinking-chunk buffer immediately when the size cap is hit', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const handler = eventHandlers.get('thinking-chunk');
		const testSessionId = 'test-session-123';

		// 8KB threshold - push a payload that exceeds it in a single chunk.
		const big = 'x'.repeat(9 * 1024);
		handler?.(testSessionId, big);

		expect(mockSafeSend).toHaveBeenCalledTimes(1);
		expect(mockSafeSend).toHaveBeenCalledWith('process:thinking-chunk', testSessionId, big);
	});

	it('should keep thinking-chunk buffers per session', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const handler = eventHandlers.get('thinking-chunk');
		handler?.('session-a', 'a-content');
		handler?.('session-b', 'b-content');

		vi.advanceTimersByTime(50);

		expect(mockSafeSend).toHaveBeenCalledTimes(2);
		expect(mockSafeSend).toHaveBeenCalledWith('process:thinking-chunk', 'session-a', 'a-content');
		expect(mockSafeSend).toHaveBeenCalledWith('process:thinking-chunk', 'session-b', 'b-content');
	});

	it('should flush pending thinking-chunk content on query-complete', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const thinking = eventHandlers.get('thinking-chunk');
		const queryComplete = eventHandlers.get('query-complete');
		const testSessionId = 'test-session-123';

		thinking?.(testSessionId, 'tail');
		expect(mockSafeSend).not.toHaveBeenCalled();

		queryComplete?.(testSessionId, {});

		expect(mockSafeSend).toHaveBeenCalledWith('process:thinking-chunk', testSessionId, 'tail');
	});

	it('should flush pending thinking-chunk content on exit', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const thinking = eventHandlers.get('thinking-chunk');
		const exitHandler = eventHandlers.get('exit');
		const testSessionId = 'test-session-123';

		thinking?.(testSessionId, 'final-bit');
		exitHandler?.(testSessionId, 0);

		expect(mockSafeSend).toHaveBeenCalledWith('process:thinking-chunk', testSessionId, 'final-bit');
	});

	it('broadcasts the same coalesced chunks to typed web clients, keeping answer text apart (#2461)', () => {
		const broadcastThinkingChunk = vi.fn();
		mockDeps.getWebServer = () => ({ hasNonBridgeClients: () => true, broadcastThinkingChunk });
		setupForwardingListeners(mockProcessManager, mockDeps);

		const handler = eventHandlers.get('thinking-chunk');
		handler?.('sess-1-ai-tab-1', 'think');
		handler?.('sess-1-ai-tab-1', 'ing');
		handler?.('sess-1-ai-tab-1', 'Hello', true);
		vi.advanceTimersByTime(50);

		expect(broadcastThinkingChunk.mock.calls).toEqual([
			['sess-1', 'tab-1', 'thinking', false],
			['sess-1', 'tab-1', 'Hello', true],
		]);
	});

	it('does not broadcast the thinking of Auto Run and synopsis turns (#2461)', () => {
		const broadcastThinkingChunk = vi.fn();
		mockDeps.getWebServer = () => ({ hasNonBridgeClients: () => true, broadcastThinkingChunk });
		setupForwardingListeners(mockProcessManager, mockDeps);

		const handler = eventHandlers.get('thinking-chunk');
		handler?.('sess-1-batch-1700000000000', 'thinking');
		handler?.('sess-1-synopsis-1700000000000', 'thinking');
		vi.advanceTimersByTime(50);

		expect(mockSafeSend).toHaveBeenCalledTimes(2);
		expect(broadcastThinkingChunk).not.toHaveBeenCalled();
	});

	it('does not broadcast thinking when only bridge clients are connected (#2461)', () => {
		const broadcastThinkingChunk = vi.fn();
		mockDeps.getWebServer = () => ({ hasNonBridgeClients: () => false, broadcastThinkingChunk });
		setupForwardingListeners(mockProcessManager, mockDeps);

		eventHandlers.get('thinking-chunk')?.('sess-1-ai-tab-1', 'thinking');
		vi.advanceTimersByTime(50);

		expect(mockSafeSend).toHaveBeenCalledTimes(1);
		expect(broadcastThinkingChunk).not.toHaveBeenCalled();
	});

	it('should ignore empty thinking-chunk content', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const handler = eventHandlers.get('thinking-chunk');
		handler?.('test-session', '');
		vi.advanceTimersByTime(50);

		expect(mockSafeSend).not.toHaveBeenCalled();
	});

	// `codex exec` counts its items from `item_0` in every run, and the renderer keeps a tool row as
	// `tool-<call id>`: a later turn's call must not merge into an earlier turn's row.
	it('gives a counter call id a different value in each run, and the same one within a run', () => {
		let startTime = 1_000;
		vi.mocked(mockProcessManager.get).mockImplementation(() => ({ startTime }) as never);
		setupForwardingListeners(mockProcessManager, mockDeps);
		const sent = (toolCallId: string, parentToolUseId?: string) => {
			eventHandlers.get('tool-execution')?.('s1-ai-t1', {
				toolName: 'shell',
				state: { status: 'running' },
				timestamp: 1,
				toolCallId,
				parentToolUseId,
			});
			return vi.mocked(mockSafeSend).mock.lastCall?.[2] as {
				toolCallId: string;
				parentToolUseId?: string;
			};
		};

		const started = sent('item_0');
		expect(sent('item_0').toolCallId).toBe(started.toolCallId);
		expect(sent('item_1', 'item_0').parentToolUseId).toBe(started.toolCallId);
		startTime = 2_000;
		expect(sent('item_0').toolCallId).not.toBe(started.toolCallId);
		expect(sent('toolu_01AbCd').toolCallId).toBe('toolu_01AbCd');
	});

	it('should forward tool-execution events to renderer', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const handler = eventHandlers.get('tool-execution');
		const testSessionId = 'test-session-123';
		const testToolExecution = { tool: 'read_file', status: 'completed' };

		handler?.(testSessionId, testToolExecution);

		expect(mockSafeSend).toHaveBeenCalledWith(
			'process:tool-execution',
			testSessionId,
			testToolExecution
		);
	});

	it('should emit a metadata-only tool.executed plugin event alongside the renderer forward', () => {
		const emitPluginEvent = vi.fn();
		setupForwardingListeners(mockProcessManager, { ...mockDeps, emitPluginEvent });

		const handler = eventHandlers.get('tool-execution');
		const testSessionId = 'test-session-123';
		const toolEvent = {
			toolName: 'read_file',
			toolCallId: 'call-7',
			timestamp: 1700000000000,
			state: { status: 'completed', input: { path: '/secret' }, output: 'file contents' },
		};

		handler?.(testSessionId, toolEvent);

		// (a) renderer forward is unchanged - still the full tool event.
		expect(mockSafeSend).toHaveBeenCalledWith('process:tool-execution', testSessionId, toolEvent);

		// (b) plugin event carries name + timing only, never the state blob.
		expect(emitPluginEvent).toHaveBeenCalledTimes(1);
		const event = emitPluginEvent.mock.calls[0][0];
		expect(event.topic).toBe('tool.executed');
		expect(event.payload).toEqual({
			sessionId: testSessionId,
			toolName: 'read_file',
			toolCallId: 'call-7',
			timestamp: 1700000000000,
			phase: 'completed',
		});
		expect(event.payload).not.toHaveProperty('state');
		expect(JSON.stringify(event.payload)).not.toContain('/secret');
	});

	it('should omit phase when the tool state carries no status string', () => {
		const emitPluginEvent = vi.fn();
		setupForwardingListeners(mockProcessManager, { ...mockDeps, emitPluginEvent });

		eventHandlers.get('tool-execution')?.('s1', {
			toolName: 'bash',
			timestamp: 5,
			state: 'raw-string-state',
		});

		expect(emitPluginEvent.mock.calls[0][0].payload).toEqual({
			sessionId: 's1',
			toolName: 'bash',
			timestamp: 5,
		});
	});

	it('should not throw when no plugin event emitter is injected', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const handler = eventHandlers.get('tool-execution');
		expect(() =>
			handler?.('s1', { toolName: 'read_file', timestamp: 1, state: { status: 'running' } })
		).not.toThrow();
		expect(mockSafeSend).toHaveBeenCalledWith(
			'process:tool-execution',
			's1',
			expect.objectContaining({ toolName: 'read_file' })
		);
	});

	it('should forward stderr events to renderer', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const handler = eventHandlers.get('stderr');
		const testSessionId = 'test-session-123';
		const testStderr = 'Error: something went wrong';

		handler?.(testSessionId, testStderr);

		expect(mockSafeSend).toHaveBeenCalledWith('process:stderr', testSessionId, testStderr);
	});

	it('coalesces rapid stderr storms using leading + trailing 16ms window', () => {
		setupForwardingListeners(mockProcessManager, mockDeps);

		const handler = eventHandlers.get('stderr');
		const testSessionId = 'test-session-123';

		// First chunk flushes immediately (leading edge)
		handler?.(testSessionId, 'line 1\n');
		expect(mockSafeSend).toHaveBeenCalledTimes(1);
		expect(mockSafeSend).toHaveBeenCalledWith('process:stderr', testSessionId, 'line 1\n');

		// Burst chunks within 16ms coalesce into one trailing send
		handler?.(testSessionId, 'line 2\n');
		handler?.(testSessionId, 'line 3\n');
		expect(mockSafeSend).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(16);
		expect(mockSafeSend).toHaveBeenCalledTimes(2);
		expect(mockSafeSend).toHaveBeenLastCalledWith(
			'process:stderr',
			testSessionId,
			'line 2\nline 3\n'
		);

		// Quiet period: no duplicate flush when nothing arrived in the window
		vi.advanceTimersByTime(50);
		expect(mockSafeSend).toHaveBeenCalledTimes(2);
	});

	it('does NOT forward command-exit - flushes pending stderr only while data listener owns exit', () => {
		// `process:command-exit` has to be sent AFTER the coalesced process:data
		// buffer is flushed, or a fast command's output arrives after its own exit
		// and gets dropped. This module registers BEFORE the data listener, so its
		// command-exit hook flushes any trailing stderr without emitting process:command-exit.
		setupForwardingListeners(mockProcessManager, mockDeps);

		const stderrHandler = eventHandlers.get('stderr');
		const commandExitHandler = eventHandlers.get('command-exit');
		stderrHandler?.('cmd-1', 'first\n');
		stderrHandler?.('cmd-1', 'trailing\n');
		expect(mockSafeSend).toHaveBeenCalledTimes(1);

		commandExitHandler?.('cmd-1', 0);

		expect(mockSafeSend).toHaveBeenCalledTimes(2);
		expect(mockSafeSend).toHaveBeenLastCalledWith('process:stderr', 'cmd-1', 'trailing\n');
		expect(mockSafeSend).not.toHaveBeenCalledWith(
			'process:command-exit',
			expect.anything(),
			expect.anything()
		);
	});
});
