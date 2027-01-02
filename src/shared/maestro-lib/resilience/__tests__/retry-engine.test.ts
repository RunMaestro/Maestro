/**
 * The retry engine on a host made of plain objects. The desktop's binding is
 * covered by the `retryStore` suites; this proves the engine needs no desktop.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentError } from '../../../types';
import type { RetryRecords } from '../outage';
import { createRetryEngine, type RetryHost, type RetryItem as Item } from '../retry-engine';

type RetryItem = Item & { turnSettings?: object };

const OVERLOADED: AgentError = {
	type: 'rate_limited',
	message: 'API Error: 529 Overloaded',
	recoverable: true,
	agentId: 'claude-code',
	timestamp: 1,
};
const MESSAGE: RetryItem = { id: 'q1', tabId: 't1', type: 'message', text: 'Build it' };

function plainHost() {
	let records: RetryRecords<object> = { retries: {}, outages: {} };
	let queue: readonly RetryItem[] = [];
	const without = <T>(map: Record<string, T>, key: string, value: T | null) => {
		const { [key]: _old, ...rest } = map;
		return value === null ? rest : { ...rest, [key]: value };
	};
	const send = vi.fn(async () => true);
	const recordOutcome = vi.fn();
	const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	let ids = 0;
	const host: RetryHost<RetryItem, null> = {
		records: {
			read: () => records,
			setEntry: (key, entry) =>
				void (records = { ...records, retries: without(records.retries, key, entry) }),
			patchOutage: (id, patch) => {
				const next = patch && { ...records.outages[id], ...patch };
				records = { ...records, outages: without(records.outages, id, next) };
			},
		},
		agents: {
			switches: () => ({}),
			provider: () => 'claude-code',
			providerSignature: () => 'same',
			shareAccount: () => false,
			onChange: () => undefined,
			resendHold: () => null,
		},
		queue: {
			read: () => queue,
			update: (_agent, change) => void (queue = change(queue)),
			recovered: (item) => ({ ...item }),
		},
		tabs: {
			settle: vi.fn(),
			markRepairing: vi.fn(),
			clearError: vi.fn(),
			surfaceError: vi.fn(),
			markCardStopped: vi.fn(),
			dropRecoveredNotices: vi.fn(),
		},
		turns: {
			deps: () => null,
			onCurrentModel: (_agent, _tab, item) => item,
			begin: () => undefined,
			send,
			startedAt: () => undefined,
			isRunning: async () => false,
		},
		compaction: {
			blocker: () => null,
			isPossible: () => false,
			command: () => undefined,
			record: () => null,
			settle: vi.fn(),
			run: async () => ({ success: false }),
		},
		refusal: {
			decide: () => ({ kind: 'ignore', reason: 'not in this test' }),
			modelProblem: async () => undefined,
			remove: async () => ({ ok: false, error: 'not in this test' }),
			restore: vi.fn(),
			noteStands: vi.fn(),
			recordOutcome: vi.fn(),
		},
		raiseError: vi.fn(),
		notify: vi.fn(),
		recordOutcome,
		now: () => Date.now(),
		newId: () => `outage-${++ids}`,
		log,
	};
	return { host, send, recordOutcome, queue: () => queue, records: () => records };
}

describe('createRetryEngine', () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	it('sends a failed message again and records the recovery', async () => {
		const plain = plainHost();
		const engine = createRetryEngine(plain.host);
		engine.noteDispatch('a1', MESSAGE, null);

		expect(engine.scheduleRetryForError('a1', 't1', OVERLOADED)).toBe(true);
		expect(engine.hasPendingRetry('a1', 't1')).toBe(true);
		expect(plain.send).not.toHaveBeenCalled();

		await vi.runOnlyPendingTimersAsync();
		expect(plain.send).toHaveBeenCalledTimes(1);
		expect(plain.send).toHaveBeenCalledWith(
			'a1',
			expect.objectContaining({ text: 'Build it', tabId: 't1' }),
			null,
			expect.any(Function)
		);

		engine.noteRetryProgress('a1', 't1');
		expect(engine.hasPendingRetry('a1', 't1')).toBe(false);
		expect(plain.recordOutcome).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: 'a1', tabId: 't1' }),
			expect.objectContaining({ outcome: 'recovered' })
		);
	});

	it('keeps an early retry waiting while the host holds sends, but lets Try Now through', async () => {
		const plain = plainHost();
		plain.host.agents.resendHold = (_agent, byUser) => (byUser ? null : { waitMs: 1000 });
		const engine = createRetryEngine(plain.host);
		engine.noteDispatch('a1', MESSAGE, null);
		engine.scheduleRetryForError('a1', 't1', OVERLOADED);

		engine.retryEarly('a1', 't1');
		await vi.advanceTimersByTimeAsync(5000);
		expect(plain.send).not.toHaveBeenCalled();
		expect(engine.hasPendingRetry('a1', 't1')).toBe(true);

		engine.retryNow('a1', 't1');
		await vi.advanceTimersByTimeAsync(0);
		expect(plain.send).toHaveBeenCalledTimes(1);
	});

	it('sends nothing once the person cancels', async () => {
		const plain = plainHost();
		const engine = createRetryEngine(plain.host);
		engine.noteDispatch('a1', MESSAGE, null);
		engine.scheduleRetryForError('a1', 't1', OVERLOADED);
		engine.cancelRetry('a1', 't1');

		await vi.runAllTimersAsync();
		expect(plain.send).not.toHaveBeenCalled();
		expect(plain.records().retries).toEqual({});
		expect(plain.queue()).toEqual([]);
	});
});
