import { describe, it, expect } from 'vitest';
import { chooseNextQueuedItem as chooseNext } from '../../../../../../renderer/hooks/agent/internal/helpers/exitDequeue';
import type { QueueRetryHolds } from '../../../../../../renderer/utils/queueHolds';
import type { QueuedItem, AITab, Session } from '../../../../../../renderer/types';

function item(overrides: Partial<QueuedItem> = {}): QueuedItem {
	return {
		id: 'q1',
		timestamp: 1700000000000,
		tabId: 'tab-1',
		type: 'message',
		text: 'hello',
		...overrides,
	};
}

function tab(overrides: Partial<AITab> = {}): AITab {
	return {
		id: 'tab-1',
		state: 'idle',
		agentSessionId: null,
		name: null,
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt: 0,
		...overrides,
	} as AITab;
}

type MinSession = Pick<Session, 'executionQueue' | 'state' | 'agentError' | 'aiTabs'>;

/** The decision for a minimal session (the fields the rule reads, plus an id). */
function chooseNextQueuedItem(session: MinSession, exitingTabId: string, holds?: QueueRetryHolds) {
	return chooseNext({ id: 'session-1', ...session } as Session, exitingTabId, holds);
}

describe('chooseNextQueuedItem', () => {
	it('leaves the next item queued while a deferred quit holds the queues', () => {
		const session = {
			id: 'session-1',
			executionQueue: [item()],
			state: 'busy',
			aiTabs: [tab({ state: 'busy' })],
		} as unknown as Session;
		expect(chooseNext(session, 'tab-1', new Map()).action).toBe('dequeue');
		expect(chooseNext(session, 'tab-1', new Map(), true).action).toBe('wait');
	});

	it('returns "none" when the queue is empty', () => {
		const session: MinSession = {
			executionQueue: [],
			state: 'idle',
			agentError: undefined,
			aiTabs: [tab()],
		};
		expect(chooseNextQueuedItem(session, 'tab-1')).toEqual({ action: 'none', item: null });
	});

	it('returns "none" when session is in error state with an agentError', () => {
		const session: MinSession = {
			executionQueue: [item()],
			state: 'error',
			agentError: {
				type: 'auth_expired',
				timestamp: 0,
				message: 'x',
				agentId: 'claude-code',
			} as any,
			aiTabs: [tab()],
		};
		expect(chooseNextQueuedItem(session, 'tab-1').action).toBe('none');
	});

	it('returns "dequeue" when no other tabs are busy', () => {
		const session: MinSession = {
			executionQueue: [item()],
			state: 'idle',
			agentError: undefined,
			aiTabs: [tab({ id: 'tab-1' }), tab({ id: 'tab-2', state: 'idle' })],
		};
		const decision = chooseNextQueuedItem(session, 'tab-1');
		expect(decision.action).toBe('dequeue');
		expect(decision.item?.id).toBe('q1');
	});

	it('returns "wait" when another tab is busy and item is not forceParallel/readOnly', () => {
		const session: MinSession = {
			executionQueue: [item()],
			state: 'idle',
			agentError: undefined,
			aiTabs: [tab({ id: 'tab-1' }), tab({ id: 'tab-2', state: 'busy' })],
		};
		const decision = chooseNextQueuedItem(session, 'tab-1');
		expect(decision.action).toBe('wait');
		expect(decision.item?.id).toBe('q1');
	});

	it('returns "dequeue" for forceParallel item even when other tabs are busy', () => {
		const session: MinSession = {
			executionQueue: [item({ forceParallel: true })],
			state: 'idle',
			agentError: undefined,
			aiTabs: [tab({ id: 'tab-1' }), tab({ id: 'tab-2', state: 'busy' })],
		};
		expect(chooseNextQueuedItem(session, 'tab-1').action).toBe('dequeue');
	});

	it('returns "dequeue" for readOnlyMode item even when other tabs are busy', () => {
		const session: MinSession = {
			executionQueue: [item({ readOnlyMode: true })],
			state: 'idle',
			agentError: undefined,
			aiTabs: [tab({ id: 'tab-1' }), tab({ id: 'tab-2', state: 'busy' })],
		};
		expect(chooseNextQueuedItem(session, 'tab-1').action).toBe('dequeue');
	});

	it('ignores the exiting tab when computing otherTabsBusy', () => {
		const session: MinSession = {
			executionQueue: [item()],
			state: 'idle',
			agentError: undefined,
			aiTabs: [tab({ id: 'tab-1', state: 'busy' })],
		};
		// Even though tab-1 is "busy", it's the exiting tab - the queue can dequeue.
		expect(chooseNextQueuedItem(session, 'tab-1').action).toBe('dequeue');
	});

	it('only returns the head of the queue, never later items', () => {
		const session: MinSession = {
			executionQueue: [item({ id: 'q1' }), item({ id: 'q2' })],
			state: 'idle',
			agentError: undefined,
			aiTabs: [tab()],
		};
		expect(chooseNextQueuedItem(session, 'tab-1').item?.id).toBe('q1');
	});

	it('skips a paused head item and dequeues the first runnable one', () => {
		const session: MinSession = {
			executionQueue: [item({ id: 'q1', paused: true }), item({ id: 'q2' })],
			state: 'idle',
			agentError: undefined,
			aiTabs: [tab()],
		};
		const decision = chooseNextQueuedItem(session, 'tab-1');
		expect(decision.action).toBe('dequeue');
		expect(decision.item?.id).toBe('q2');
	});

	it('returns "none" when every queued item is paused', () => {
		const session: MinSession = {
			executionQueue: [item({ id: 'q1', paused: true }), item({ id: 'q2', paused: true })],
			state: 'idle',
			agentError: undefined,
			aiTabs: [tab()],
		};
		expect(chooseNextQueuedItem(session, 'tab-1')).toEqual({ action: 'none', item: null });
	});

	// Agent Resilience: the provider just refused this turn and a retry is
	// counting down. Draining the queue into it fails every queued item against
	// the same wall, and each dispatch cancels the previous item's scheduled
	// retry - so a queue of N messages silently loses the first N-1 prompts.
	describe('with an Agent Resilience retry pending', () => {
		function idleSessionWithQueue(): MinSession {
			return {
				executionQueue: [item({ id: 'q1' }), item({ id: 'q2' })],
				state: 'idle',
				agentError: undefined,
				aiTabs: [tab()],
			};
		}

		/** tab-1 is mid-outage on a provider wall, which holds the whole agent. */
		const allPending: QueueRetryHolds = new Map([['tab-1', 'agent']]);
		/** No tab has a retry counting down. */
		const nonePending: QueueRetryHolds = new Map();

		it('holds the queue instead of dequeuing', () => {
			const decision = chooseNextQueuedItem(idleSessionWithQueue(), 'tab-1', allPending);
			expect(decision.action).toBe('wait');
			// The item is reported but NOT consumed - it stays queued, in order.
			expect(decision.item?.id).toBe('q1');
		});

		it('dequeues normally once no retry is pending', () => {
			expect(chooseNextQueuedItem(idleSessionWithQueue(), 'tab-1', nonePending).action).toBe(
				'dequeue'
			);
			// Defaulting the parameter must not change existing callers.
			expect(chooseNextQueuedItem(idleSessionWithQueue(), 'tab-1').action).toBe('dequeue');
		});

		it('holds a forceParallel item too - the wall applies to every item', () => {
			const session: MinSession = {
				executionQueue: [item({ id: 'q1', forceParallel: true })],
				state: 'idle',
				agentError: undefined,
				aiTabs: [tab()],
			};
			expect(chooseNextQueuedItem(session, 'tab-1', allPending).action).toBe('wait');
		});

		it('still reports "none" for an empty queue', () => {
			const session: MinSession = {
				executionQueue: [],
				state: 'idle',
				agentError: undefined,
				aiTabs: [tab()],
			};
			expect(chooseNextQueuedItem(session, 'tab-1', allPending)).toEqual({
				action: 'none',
				item: null,
			});
		});
	});

	// A hold blocks only its own tab's items: the 2026-11-28 report had a user's
	// message on an outage-free tab waiting forever behind a Cue heartbeat queued on
	// a tab whose ready_timeout retry was counting down.
	describe('per-tab holds', () => {
		function threeTabSession(queue: QueuedItem[], tabs?: AITab[]): MinSession {
			return {
				executionQueue: queue,
				state: 'idle',
				agentError: undefined,
				aiTabs: tabs ?? [tab({ id: 'tab-a' }), tab({ id: 'tab-b' }), tab({ id: 'tab-c' })],
			};
		}

		it("dequeues another tab's item past heads held by tab-local retries", () => {
			const session = threeTabSession([
				item({ id: 'a1', tabId: 'tab-a' }),
				item({ id: 'b1', tabId: 'tab-b' }),
				item({ id: 'c1', tabId: 'tab-c' }),
			]);
			const holds: QueueRetryHolds = new Map([
				['tab-a', 'tab'],
				['tab-b', 'tab'],
			]);
			const decision = chooseNextQueuedItem(session, 'tab-c', holds);
			expect(decision).toEqual({ action: 'dequeue', item: expect.objectContaining({ id: 'c1' }) });
		});

		it("keeps a held tab's order: its later items never jump its held head", () => {
			const session = threeTabSession([
				item({ id: 'a1', tabId: 'tab-a' }),
				item({ id: 'a2', tabId: 'tab-a' }),
				item({ id: 'b1', tabId: 'tab-b' }),
			]);
			const decision = chooseNextQueuedItem(session, 'tab-b', new Map([['tab-a', 'tab']]));
			expect(decision.item?.id).toBe('b1');
		});

		it("an exiting tab's local retry no longer holds other tabs", () => {
			const session = threeTabSession([item({ id: 'b1', tabId: 'tab-b' })]);
			const decision = chooseNextQueuedItem(session, 'tab-a', new Map([['tab-a', 'tab']]));
			expect(decision).toEqual({ action: 'dequeue', item: expect.objectContaining({ id: 'b1' }) });
		});

		it('a provider-wall retry on any tab holds every tab', () => {
			const session = threeTabSession([
				item({ id: 'a1', tabId: 'tab-a' }),
				item({ id: 'c1', tabId: 'tab-c' }),
			]);
			const decision = chooseNextQueuedItem(session, 'tab-c', new Map([['tab-a', 'agent']]));
			expect(decision).toEqual({ action: 'wait', item: expect.objectContaining({ id: 'a1' }) });
		});

		it("skips an item whose target tab is mid-turn and runs another tab's", () => {
			const session = threeTabSession(
				[
					item({ id: 'b1', tabId: 'tab-b', readOnlyMode: true }),
					item({ id: 'c1', tabId: 'tab-c', readOnlyMode: true }),
				],
				[tab({ id: 'tab-a' }), tab({ id: 'tab-b', state: 'busy' }), tab({ id: 'tab-c' })]
			);
			const decision = chooseNextQueuedItem(session, 'tab-a');
			expect(decision).toEqual({ action: 'dequeue', item: expect.objectContaining({ id: 'c1' }) });
		});
	});
});
