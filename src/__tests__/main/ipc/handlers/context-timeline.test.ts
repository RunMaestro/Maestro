/**
 * Tests for the Context Timeline IPC handlers (finding S1).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

import { registerContextTimelineHandlers } from '../../../../main/ipc/handlers/context-timeline';
import {
	appendUsageCapture,
	getUsageCaptures,
	removeTabCaptures,
	MAX_CAPTURES_PER_SESSION,
	MAX_TRACKED_SESSIONS,
	__resetUsageCaptureLogForTests,
} from '../../../../main/process-listeners/context-timeline-log';
import type { UsageStats } from '../../../../shared/types';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const usage = (overrides: Partial<UsageStats> = {}): UsageStats => ({
	inputTokens: 100,
	outputTokens: 50,
	cacheReadInputTokens: 0,
	cacheCreationInputTokens: 0,
	totalCostUsd: 0,
	contextWindow: 200000,
	...overrides,
});

describe('Context Timeline IPC Handlers', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;

	beforeEach(() => {
		vi.clearAllMocks();
		__resetUsageCaptureLogForTests();
		ipc.clear();
		registerContextTimelineHandlers();
	});

	it('registers both channels', () => {
		expect(handlers.has('contextTimeline:getCaptures')).toBe(true);
		expect(handlers.has('contextTimeline:clearCaptures')).toBe(true);
	});

	it('returns the captures and the trimmed flag for an agent', async () => {
		appendUsageCapture('agent-1', usage({ inputTokens: 1 }));
		appendUsageCapture('agent-1-ai-tab1', usage({ inputTokens: 2 }));

		const result = (await handlers.get('contextTimeline:getCaptures')!(null, 'agent-1')) as {
			success: boolean;
			captures: Array<{ usageStats: UsageStats }>;
			trimmed: boolean;
		};

		expect(result.success).toBe(true);
		expect(result.trimmed).toBe(false);
		expect(result.captures.map((c) => c.usageStats.inputTokens)).toEqual([1, 2]);
	});

	it('keeps no captures for runs the timeline never shows', () => {
		const seqs = [
			appendUsageCapture('agent-1-batch-1797000000001', usage()),
			appendUsageCapture('agent-1-synopsis-1797000000002', usage()),
			appendUsageCapture('group-chat-chat-1-moderator-1797000000003', usage()),
		];

		// Every event still gets its own seq for the live dedup key.
		expect(new Set(seqs).size).toBe(3);
		expect(getUsageCaptures('agent-1').captures).toEqual([]);
		expect(getUsageCaptures('group-chat-chat-1').captures).toEqual([]);
	});

	it('keeps interactive turns after a long looping Auto Run (one batch id per task)', () => {
		appendUsageCapture('agent-1-ai-tab1', usage({ inputTokens: 7 }));
		for (let task = 0; task < 2500; task++) {
			appendUsageCapture(`agent-1-batch-${1797000000000 + task}`, usage());
		}

		const { captures, trimmed } = getUsageCaptures('agent-1');
		expect(trimmed).toBe(false);
		expect(captures.map((c) => c.usageStats.inputTokens)).toEqual([7]);
	});

	it('returns an empty result for a null session id', async () => {
		const result = (await handlers.get('contextTimeline:getCaptures')!(null, null)) as {
			success: boolean;
			captures: unknown[];
		};
		expect(result.success).toBe(true);
		expect(result.captures).toEqual([]);
	});

	it('does not read anything off the IPC event (web-desktop bridge has no sender)', async () => {
		appendUsageCapture('agent-1', usage());
		const hostileEvent = new Proxy(
			{},
			{
				get() {
					throw new Error('handler must not touch the IPC event');
				},
			}
		);
		await expect(
			handlers.get('contextTimeline:getCaptures')!(hostileEvent, 'agent-1')
		).resolves.toMatchObject({ success: true });
	});

	it('clears the captures for an agent', async () => {
		appendUsageCapture('agent-1', usage());
		appendUsageCapture('agent-2', usage());

		const result = (await handlers.get('contextTimeline:clearCaptures')!(null, 'agent-1')) as {
			success: boolean;
		};

		expect(result.success).toBe(true);
		expect(getUsageCaptures('agent-1').captures).toHaveLength(0);
		expect(getUsageCaptures('agent-2').captures).toHaveLength(1);
	});

	it('skips group-chat sessions, caps tracked sessions with LRU eviction, and amortizes per-session trim', () => {
		// Group-chat sessions are never stored in the agent timeline log.
		const seq = appendUsageCapture('group-chat-123-participant-a', usage({ inputTokens: 99 }));
		expect(seq).toBeGreaterThan(0);
		expect(getUsageCaptures('group-chat-123').captures).toHaveLength(0);

		// Per-session amortized trim still enforces exact cap and trimmed flag on read.
		for (let i = 0; i < MAX_CAPTURES_PER_SESSION + 50; i++) {
			appendUsageCapture('agent-big', usage({ inputTokens: i }));
		}
		const big = getUsageCaptures('agent-big');
		expect(big.trimmed).toBe(true);
		expect(big.captures).toHaveLength(MAX_CAPTURES_PER_SESSION);
		expect(big.captures[0].usageStats.inputTokens).toBe(50);
		expect(big.captures[big.captures.length - 1].usageStats.inputTokens).toBe(
			MAX_CAPTURES_PER_SESSION + 49
		);

		// LRU cap evicts the oldest untouched key once MAX_TRACKED_SESSIONS is exceeded,
		// and records truncation so queries for the evicted session report `trimmed: true`.
		__resetUsageCaptureLogForTests();
		appendUsageCapture('session-keep-warm', usage({ inputTokens: 1 }));
		appendUsageCapture('session-evict-me', usage({ inputTokens: 2 }));
		appendUsageCapture('agent-partial-ai-tab1', usage({ inputTokens: 4 }));
		appendUsageCapture('agent-partial-ai-tab2', usage({ inputTokens: 5 }));
		// Touch session-keep-warm and agent-partial-ai-tab2 so session-evict-me and tab1 are oldest.
		appendUsageCapture('session-keep-warm', usage({ inputTokens: 3 }));
		appendUsageCapture('agent-partial-ai-tab2', usage({ inputTokens: 6 }));
		for (let i = 0; i < MAX_TRACKED_SESSIONS - 2; i++) {
			appendUsageCapture(`session-fill-${i}`, usage({ inputTokens: i }));
		}
		const evicted = getUsageCaptures('session-evict-me');
		expect(evicted.captures).toHaveLength(0);
		expect(evicted.trimmed).toBe(true);

		// A base session with one evicted tab and one surviving tab still reports trimmed: true.
		const partial = getUsageCaptures('agent-partial');
		expect(partial.captures).toHaveLength(2);
		expect(partial.trimmed).toBe(true);

		// Non-evicted sessions remain trimmed: false.
		const warm = getUsageCaptures('session-keep-warm');
		expect(warm.captures).toHaveLength(2);
		expect(warm.trimmed).toBe(false);
	});

	it('removeTabCaptures drops only the closed tab and preserves sibling tabs', () => {
		appendUsageCapture('agent-1-ai-tab1', usage({ inputTokens: 10 }));
		appendUsageCapture('agent-1-ai-tab1-fp-1', usage({ inputTokens: 11 }));
		appendUsageCapture('agent-1-ai-tab2', usage({ inputTokens: 20 }));

		removeTabCaptures('agent-1', 'tab1');

		const remaining = getUsageCaptures('agent-1').captures;
		expect(remaining.map((c) => c.usageStats.inputTokens)).toEqual([20]);
	});
});
