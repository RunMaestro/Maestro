/**
 * @file dispatch-callback-service.test.ts
 * @description End-to-end wiring: Auto Run finality in, queued wake-up turn out.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
	initDispatchCallbacks,
	getDispatchCallbackRegistry,
	disposeDispatchCallbacks,
	selectDispatchTargetOutput,
} from '../../../main/dispatch-callbacks/dispatch-callback-service';
import type { HistoryEntry } from '../../../shared/types';
import { buildProcessSessionId } from '../../../main/dispatch-callbacks/dispatch-callback-registry';
import {
	getAutoRunStateTracker,
	resetAutoRunStateTracker,
} from '../../../main/autorun/autorun-state-tracker';

const KEY = buildProcessSessionId('target', 'tab-1');

function armOne() {
	return getDispatchCallbackRegistry()!.register({
		targetAgentId: 'target',
		targetTabId: 'tab-1',
		callerAgentId: 'caller',
		timeoutMs: 60_000,
		prompt: 'go',
	});
}

describe('dispatch callback service', () => {
	let enqueue: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.useFakeTimers();
		resetAutoRunStateTracker();
		enqueue = vi.fn().mockResolvedValue({ success: true });
		initDispatchCallbacks({ enqueue });
	});

	afterEach(() => {
		disposeDispatchCallbacks();
		resetAutoRunStateTracker();
		vi.useRealTimers();
	});

	it('delivers the wake-up turn through the caller execution queue', async () => {
		armOne();
		getDispatchCallbackRegistry()!.noteSpawn(KEY);
		getDispatchCallbackRegistry()!.noteExit(KEY, 0);

		await vi.advanceTimersByTimeAsync(5000);
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));

		const [agentId, prompt, tabId] = enqueue.mock.calls[0];
		expect(agentId).toBe('caller');
		expect(tabId).toBeUndefined();
		expect(prompt).toContain('[Maestro dispatch callback]');
		expect(prompt).toContain('Tab handle: tab-1');
	});

	it('waits for the Auto Run finality edge instead of firing per task', async () => {
		armOne();
		const tracker = getAutoRunStateTracker();
		tracker.update('target', { isRunning: true, completedTasks: 0, totalTasks: 3 });

		getDispatchCallbackRegistry()!.noteSpawn(KEY);
		for (let i = 1; i <= 3; i++) {
			getDispatchCallbackRegistry()!.noteExit(KEY, 0);
			tracker.update('target', { isRunning: true, completedTasks: i, totalTasks: 3 });
			await vi.advanceTimersByTimeAsync(5000);
		}
		expect(enqueue).not.toHaveBeenCalled();

		tracker.update('target', null);
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
		expect(enqueue.mock.calls[0][1]).toContain('Tasks: 3/3');
	});

	it('routes to an explicit caller tab when one was requested', async () => {
		getDispatchCallbackRegistry()!.register({
			targetAgentId: 'target',
			targetTabId: 'tab-1',
			callerAgentId: 'caller',
			callerTabId: 'caller-tab-9',
			timeoutMs: 60_000,
			prompt: 'go',
		});
		getDispatchCallbackRegistry()!.noteSpawn(KEY);
		getDispatchCallbackRegistry()!.noteExit(KEY, 0);
		await vi.advanceTimersByTimeAsync(5000);
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
		expect(enqueue.mock.calls[0][2]).toBe('caller-tab-9');
	});

	it('inlines the target output when a history reader is wired', async () => {
		disposeDispatchCallbacks();
		initDispatchCallbacks({
			enqueue,
			getTargetOutput: async () => 'the review verdict',
		});
		armOne();
		getDispatchCallbackRegistry()!.noteSpawn(KEY);
		getDispatchCallbackRegistry()!.noteExit(KEY, 0);
		await vi.advanceTimersByTimeAsync(5000);
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
		expect(enqueue.mock.calls[0][1]).toContain('the review verdict');
	});

	it('never takes tab history for the result of a queued turn', async () => {
		disposeDispatchCallbacks();
		// A synopsis of the message before this one, saved after this turn began.
		const getTargetOutput = vi.fn(async () => 'the answer to another message');
		initDispatchCallbacks({ enqueue, getTargetOutput });
		const registry = getDispatchCallbackRegistry()!;
		const entry = armOne();
		registry.bindQueuedItem(entry.callbackId, 'item-ours');
		registry.noteSpawn(KEY, 'item-ours');
		registry.noteExit(KEY, 1);
		await vi.advanceTimersByTimeAsync(5000);
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
		expect(getTargetOutput).not.toHaveBeenCalled();
		expect(enqueue.mock.calls[0][1]).not.toContain('the answer to another message');
	});

	it('still reads the batch summary when a queued turn started an Auto Run', async () => {
		disposeDispatchCallbacks();
		const getTargetOutput = vi.fn(async () => 'batch summary: 3 tasks done');
		initDispatchCallbacks({ enqueue, getTargetOutput });
		const registry = getDispatchCallbackRegistry()!;
		const tracker = getAutoRunStateTracker();
		const entry = armOne();
		registry.bindQueuedItem(entry.callbackId, 'item-ours');
		await vi.advanceTimersByTimeAsync(20_000);
		const startedAt = Date.now();
		registry.noteSpawn(KEY, 'item-ours');
		tracker.update('target', { isRunning: true, completedTasks: 0, totalTasks: 3 });
		registry.noteExit(KEY, 0);
		await vi.advanceTimersByTimeAsync(5000);
		tracker.update('target', { isRunning: false, completedTasks: 3, totalTasks: 3 });
		await vi.advanceTimersByTimeAsync(5000);
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
		expect(getTargetOutput).toHaveBeenCalledWith(
			'target',
			startedAt,
			expect.objectContaining({ autoRun: true })
		);
		expect(enqueue.mock.calls[0][1]).toContain('batch summary: 3 tasks done');
	});

	it('reports no output for a queued message that never started', async () => {
		disposeDispatchCallbacks();
		const getTargetOutput = vi.fn(async () => 'the answer to another message');
		initDispatchCallbacks({ enqueue, getTargetOutput, isItemQueued: () => false });
		const registry = getDispatchCallbackRegistry()!;
		const entry = armOne();
		registry.bindQueuedItem(entry.callbackId, 'item-ours');

		await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
		expect(getTargetOutput).not.toHaveBeenCalled();
		expect(enqueue.mock.calls[0][1]).not.toContain('the answer to another message');
	});

	it('prefers the output the dispatched process emitted over the history reader (#2066)', async () => {
		disposeDispatchCallbacks();
		const getTargetOutput = vi.fn(async () => 'stale history entry');
		initDispatchCallbacks({ enqueue, getTargetOutput });
		armOne();
		getDispatchCallbackRegistry()!.noteSpawn(KEY);
		getDispatchCallbackRegistry()!.noteData(KEY, 'the live final reply');
		getDispatchCallbackRegistry()!.noteExit(KEY, 0);
		await vi.advanceTimersByTimeAsync(5000);
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
		expect(enqueue.mock.calls[0][1]).toContain('the live final reply');
		expect(enqueue.mock.calls[0][1]).not.toContain('no output captured');
		expect(getTargetOutput).not.toHaveBeenCalled();
	});

	it('uses the Auto Run batch summary over the launch reply it captured', async () => {
		disposeDispatchCallbacks();
		const getTargetOutput = vi.fn(async () => 'batch summary: 3 tasks done');
		initDispatchCallbacks({ enqueue, getTargetOutput });
		armOne();
		const tracker = getAutoRunStateTracker();
		getDispatchCallbackRegistry()!.noteSpawn(KEY);
		getDispatchCallbackRegistry()!.noteData(KEY, 'Starting Auto Run now.');
		tracker.update('target', { isRunning: true, completedTasks: 0, totalTasks: 3 });
		getDispatchCallbackRegistry()!.noteExit(KEY, 0);
		await vi.advanceTimersByTimeAsync(5000);
		expect(enqueue).not.toHaveBeenCalled();

		tracker.update('target', null);
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
		expect(enqueue.mock.calls[0][1]).toContain('batch summary: 3 tasks done');
		expect(enqueue.mock.calls[0][1]).not.toContain('Starting Auto Run now.');
	});

	it('falls back to the launch reply when an Auto Run left no History entry', async () => {
		disposeDispatchCallbacks();
		initDispatchCallbacks({ enqueue, getTargetOutput: async () => undefined });
		armOne();
		const tracker = getAutoRunStateTracker();
		getDispatchCallbackRegistry()!.noteSpawn(KEY);
		getDispatchCallbackRegistry()!.noteData(KEY, 'Starting Auto Run now.');
		tracker.update('target', { isRunning: true, completedTasks: 0, totalTasks: 1 });
		getDispatchCallbackRegistry()!.noteExit(KEY, 0);
		await vi.advanceTimersByTimeAsync(5000);

		tracker.update('target', null);
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
		expect(enqueue.mock.calls[0][1]).toContain('Starting Auto Run now.');
	});

	it('scopes the history fallback to the dispatched tab on timeout (#2220)', async () => {
		disposeDispatchCallbacks();
		const getTargetOutput = vi.fn(async () => undefined);
		initDispatchCallbacks({ enqueue, getTargetOutput });
		armOne();
		getDispatchCallbackRegistry()!.noteSpawn(KEY);
		await vi.advanceTimersByTimeAsync(61_000);
		getDispatchCallbackRegistry()!.sweepExpired();
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
		expect(getTargetOutput).toHaveBeenCalledWith('target', expect.any(Number), {
			tabId: 'tab-1',
			autoRun: false,
		});
		expect(enqueue.mock.calls[0][1]).toContain('Status: timeout');
	});

	it('still delivers when reading the target output throws', async () => {
		disposeDispatchCallbacks();
		initDispatchCallbacks({
			enqueue,
			getTargetOutput: async () => {
				throw new Error('history unavailable');
			},
		});
		armOne();
		getDispatchCallbackRegistry()!.noteSpawn(KEY);
		getDispatchCallbackRegistry()!.noteExit(KEY, 0);
		await vi.advanceTimersByTimeAsync(5000);
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
	});

	// Task 7b / Decision 4: `--callback-tab` names a specific caller tab, and the
	// caller is free to close it while the dispatch runs. Before this, the fired
	// wake was dropped with only a warn line - see V1-caller-tab.md.
	describe('caller tab closed before the callback fires', () => {
		function armWithCallerTab() {
			return getDispatchCallbackRegistry()!.register({
				targetAgentId: 'target',
				targetTabId: 'tab-1',
				callerAgentId: 'caller',
				callerTabId: 'closed-caller-tab',
				timeoutMs: 60_000,
				prompt: 'go',
			});
		}

		async function fireOnce() {
			getDispatchCallbackRegistry()!.noteSpawn(KEY);
			getDispatchCallbackRegistry()!.noteExit(KEY, 0);
			await vi.advanceTimersByTimeAsync(5000);
		}

		/** Settle the delivery chain, then assert the final call count. Guards the
		 *  negative cases, where `waitFor` alone would pass on the first call and
		 *  never see a stray retry land afterwards. */
		async function expectSettledCallCount(count: number) {
			await vi.waitFor(() => expect(enqueue).toHaveBeenCalled());
			await vi.advanceTimersByTimeAsync(1000);
			expect(enqueue).toHaveBeenCalledTimes(count);
		}

		it('falls back to agent-level delivery when the caller tab is gone', async () => {
			enqueue
				.mockResolvedValueOnce({
					success: false,
					error: 'Tab not found: closed-caller-tab',
					reason: 'tab-not-found',
				})
				.mockResolvedValueOnce({ success: true });

			armWithCallerTab();
			await fireOnce();
			await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2));

			// First attempt targets the requested tab, the retry drops the tab id so
			// the renderer resolves the caller's active tab - identical to how a
			// --notify-on-complete without --callback-tab is delivered.
			expect(enqueue.mock.calls[0][2]).toBe('closed-caller-tab');
			expect(enqueue.mock.calls[1][0]).toBe('caller');
			expect(enqueue.mock.calls[1][2]).toBeUndefined();
			// Same rendered wake, not a degraded one.
			expect(enqueue.mock.calls[1][1]).toBe(enqueue.mock.calls[0][1]);
			expect(enqueue.mock.calls[1][1]).toContain('[Maestro dispatch callback]');
		});

		it('does not throw when the agent-level fallback also fails', async () => {
			enqueue.mockResolvedValue({
				success: false,
				error: 'Tab not found: closed-caller-tab',
				reason: 'tab-not-found',
			});

			armWithCallerTab();
			await fireOnce();
			// Retries exactly once; never loops.
			await expectSettledCallCount(2);
		});

		it('does not retry for failures dropping the tab id cannot fix', async () => {
			enqueue.mockResolvedValue({
				success: false,
				error: 'Session not found',
				reason: 'session-not-found',
			});

			armWithCallerTab();
			await fireOnce();
			await expectSettledCallCount(1);
		});

		it('does not retry when an older renderer sends no reason', async () => {
			enqueue.mockResolvedValue({ success: false, error: 'Tab not found: closed-caller-tab' });

			armWithCallerTab();
			await fireOnce();
			await expectSettledCallCount(1);
		});

		it('never retries a delivery that had no caller tab to begin with', async () => {
			enqueue.mockResolvedValue({ success: false, error: 'boom', reason: 'tab-not-found' });

			armOne();
			await fireOnce();
			await expectSettledCallCount(1);
		});
	});

	it('does not throw when delivery fails', async () => {
		enqueue.mockResolvedValue({ success: false, error: 'session not found' });
		armOne();
		getDispatchCallbackRegistry()!.noteSpawn(KEY);
		getDispatchCallbackRegistry()!.noteExit(KEY, 0);
		await vi.advanceTimersByTimeAsync(5000);
		await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
	});

	it('disposes the registry', () => {
		expect(getDispatchCallbackRegistry()).not.toBeNull();
		disposeDispatchCallbacks();
		expect(getDispatchCallbackRegistry()).toBeNull();
	});
});

describe('selectDispatchTargetOutput (#2220)', () => {
	const entry = (over: Partial<HistoryEntry>): HistoryEntry =>
		({
			id: Math.random().toString(36),
			type: 'USER',
			timestamp: 2000,
			summary: 'summary',
			projectPath: '/p',
			...over,
		}) as HistoryEntry;

	it('ignores a newer turn from another tab of the same agent', () => {
		const entries = [
			entry({ tabId: 'tab-1', timestamp: 2000, fullResponse: 'dispatched result' }),
			entry({ tabId: 'tab-other', timestamp: 3000, fullResponse: 'unrelated answer' }),
		];
		expect(selectDispatchTargetOutput(entries, 1000, { tabId: 'tab-1', autoRun: false })).toBe(
			'dispatched result'
		);
	});

	it('returns undefined when only other tabs (or untagged entries) wrote history', () => {
		const entries = [
			entry({ tabId: 'tab-other', fullResponse: 'unrelated answer' }),
			entry({ fullResponse: 'untagged entry' }),
		];
		expect(
			selectDispatchTargetOutput(entries, 1000, { tabId: 'tab-1', autoRun: false })
		).toBeUndefined();
	});

	it('skips entries written before the dispatch was armed', () => {
		const entries = [entry({ tabId: 'tab-1', timestamp: 500, fullResponse: 'previous turn' })];
		expect(
			selectDispatchTargetOutput(entries, 1000, { tabId: 'tab-1', autoRun: false })
		).toBeUndefined();
	});

	it('takes the Auto Run batch summary, not another tab turn, for an awaited Auto Run', () => {
		const entries = [
			entry({ type: 'AUTO', timestamp: 2000, summary: 'batch summary: 3 tasks done' }),
			entry({ tabId: 'tab-other', timestamp: 3000, fullResponse: 'unrelated answer' }),
		];
		expect(selectDispatchTargetOutput(entries, 1000, { tabId: 'tab-1', autoRun: true })).toBe(
			'batch summary: 3 tasks done'
		);
	});
});
