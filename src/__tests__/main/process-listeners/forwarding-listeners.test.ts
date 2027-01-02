import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupForwardingListeners } from '../../../main/process-listeners/forwarding-listeners';

// Parity R58: a thinking chunk that is also answer text (Claude streams its reply as thinking)
// reaches the window, and through the bridge a Federation client, with a third argument `true`;
// the 50 ms coalescing never joins answer text and reasoning into one batch.
describe('thinking-chunk forwarding', () => {
	let processManager: EventEmitter;
	let safeSend: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.useFakeTimers();
		processManager = new EventEmitter();
		safeSend = vi.fn();
		setupForwardingListeners(
			processManager as never,
			{
				safeSend,
				getWebServer: () => null,
				patterns: {
					REGEX_AI_SUFFIX: /-ai$/,
					REGEX_AI_TAB_ID: /-ai-(.+)$/,
					REGEX_BATCH_SESSION: /-batch-\d+$/,
					REGEX_SYNOPSIS_SESSION: /-synopsis-\d+$/,
				},
			} as never
		);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const chunks = () => safeSend.mock.calls.filter((call) => call[0] === 'process:thinking-chunk');

	it('flags answer batches and keeps them apart from reasoning (R58)', () => {
		processManager.emit('thinking-chunk', 's1', 'Let me look. ');
		processManager.emit('thinking-chunk', 's1', 'Partial ', true);
		processManager.emit('thinking-chunk', 's1', 'reply.', true);
		processManager.emit('thinking-chunk', 's1', ' Hmm.');
		vi.advanceTimersByTime(100);
		expect(chunks()).toEqual([
			['process:thinking-chunk', 's1', 'Let me look. '],
			['process:thinking-chunk', 's1', 'Partial reply.', true],
			['process:thinking-chunk', 's1', ' Hmm.'],
		]);
	});

	it('flags a retry notice and never joins it to the thought that follows', () => {
		processManager.emit('thinking-chunk', 's1', 'Reconnecting... 2/5', false, true);
		processManager.emit('thinking-chunk', 's1', 'Let me look.');
		vi.advanceTimersByTime(100);
		expect(chunks()).toEqual([
			['process:thinking-chunk', 's1', 'Reconnecting... 2/5', false, true],
			['process:thinking-chunk', 's1', 'Let me look.'],
		]);
	});
});

describe('served-model forwarding', () => {
	it('sends the model the provider reported to the window as it is', () => {
		const processManager = new EventEmitter();
		const safeSend = vi.fn();
		setupForwardingListeners(
			processManager as never,
			{
				safeSend,
				getWebServer: () => null,
				patterns: { REGEX_AI_SUFFIX: /-ai$/, REGEX_AI_TAB_ID: /-ai-(.+)$/ },
			} as never
		);
		processManager.emit('served-model', 'agent-1-ai-tab-1', 'gpt-6.1-sol');
		expect(safeSend).toHaveBeenCalledWith(
			'process:served-model',
			'agent-1-ai-tab-1',
			'gpt-6.1-sol'
		);
	});
});

describe('model-refusal forwarding', () => {
	it('sends the refusal to the window as it is', () => {
		const processManager = new EventEmitter();
		const safeSend = vi.fn();
		setupForwardingListeners(
			processManager as never,
			{
				safeSend,
				getWebServer: () => null,
				patterns: { REGEX_AI_SUFFIX: /-ai$/, REGEX_AI_TAB_ID: /-ai-(.+)$/ },
			} as never
		);
		const refusal = { model: 'claude-opus-5-5', category: 'cyber' };
		processManager.emit('model-refusal', 'agent-1-ai-tab-1', refusal);
		expect(safeSend).toHaveBeenCalledWith('process:model-refusal', 'agent-1-ai-tab-1', refusal);
	});
});

describe('stderr coalescing', () => {
	let processManager: EventEmitter;
	let safeSend: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.useFakeTimers();
		processManager = new EventEmitter();
		safeSend = vi.fn();
		setupForwardingListeners(
			processManager as never,
			{
				safeSend,
				getWebServer: () => null,
				patterns: {
					REGEX_AI_SUFFIX: /-ai$/,
					REGEX_AI_TAB_ID: /-ai-(.+)$/,
					REGEX_BATCH_SESSION: /-batch-\d+$/,
					REGEX_SYNOPSIS_SESSION: /-synopsis-\d+$/,
				},
			} as never
		);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const stderrCalls = () => safeSend.mock.calls.filter((call) => call[0] === 'process:stderr');

	it('flushes leading stderr chunk immediately, coalesces burst within 16ms, and flushes early at 64 KB', () => {
		processManager.emit('stderr', 's1', 'err1\n');
		processManager.emit('stderr', 's1', 'err2\n');
		processManager.emit('stderr', 's1', 'err3\n');
		// Leading edge sent immediately; follow-up burst chunks stay buffered until 16ms
		expect(stderrCalls()).toEqual([['process:stderr', 's1', 'err1\n']]);

		vi.advanceTimersByTime(16);
		expect(stderrCalls()).toEqual([
			['process:stderr', 's1', 'err1\n'],
			['process:stderr', 's1', 'err2\nerr3\n'],
		]);

		// Large burst >= 64 KB during an active window flushes immediately without waiting for timer
		processManager.emit('stderr', 's1', 'head\n');
		const big = 'x'.repeat(64 * 1024);
		processManager.emit('stderr', 's1', big);
		expect(stderrCalls()).toHaveLength(4);
		expect(stderrCalls()[2]).toEqual(['process:stderr', 's1', 'head\n']);
		expect(stderrCalls()[3][2]).toBe(big);
	});

	it('flushes buffered stderr immediately on command-exit and exit', () => {
		processManager.emit('stderr', 'cmd-1', 'warning: ');
		processManager.emit('stderr', 'cmd-1', 'bad ');
		processManager.emit('stderr', 'cmd-1', 'flag\n');
		expect(stderrCalls()).toEqual([['process:stderr', 'cmd-1', 'warning: ']]);

		processManager.emit('command-exit', 'cmd-1', 1);
		expect(stderrCalls()).toEqual([
			['process:stderr', 'cmd-1', 'warning: '],
			['process:stderr', 'cmd-1', 'bad flag\n'],
		]);

		processManager.emit('stderr', 'proc-2', 'fatal');
		processManager.emit('stderr', 'proc-2', ': tail');
		processManager.emit('exit', 'proc-2', 1);
		expect(stderrCalls()).toHaveLength(4);
		expect(stderrCalls()[2]).toEqual(['process:stderr', 'proc-2', 'fatal']);
		expect(stderrCalls()[3]).toEqual(['process:stderr', 'proc-2', ': tail']);

		// Advancing timers must not re-send already-flushed stderr
		vi.advanceTimersByTime(100);
		expect(stderrCalls()).toHaveLength(4);
	});
});
