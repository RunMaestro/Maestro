import { describe, it, expect } from 'vitest';
import {
	agentRetryWallTabId,
	queueItemHold,
	queueItemHeld,
	retryWallWaitText,
	type QueueRetryHolds,
} from '../../../renderer/utils/queueHolds';
import type { QueuedItem } from '../../../renderer/types';
import { createMockAITab } from '../../helpers/mockTab';

function item(id: string, tabId: string): QueuedItem {
	return { id, timestamp: 0, tabId, type: 'message', text: id };
}

describe('queueItemHold', () => {
	it('holds an item on a tab whose own retry counts down, and no other tab', () => {
		const retryHolds: QueueRetryHolds = new Map([['tab-a', 'tab']]);
		expect(queueItemHold(item('a1', 'tab-a'), { retryHolds })).toEqual({
			kind: 'retry',
			tabId: 'tab-a',
		});
		expect(queueItemHold(item('b1', 'tab-b'), { retryHolds })).toBeNull();
	});

	it('a provider-wall retry holds every other tab, naming the wall tab', () => {
		const retryHolds: QueueRetryHolds = new Map([
			['tab-local', 'tab'],
			['tab-wall', 'agent'],
		]);
		expect(agentRetryWallTabId(retryHolds)).toBe('tab-wall');
		expect(queueItemHold(item('b1', 'tab-b'), { retryHolds })).toEqual({
			kind: 'agent-retry',
			tabId: 'tab-wall',
		});
		// The wall tab's own item waits on its own retry.
		expect(queueItemHold(item('w1', 'tab-wall'), { retryHolds })).toEqual({
			kind: 'retry',
			tabId: 'tab-wall',
		});
	});

	it('reads collision back-off and a busy target per item', () => {
		const ctx = {
			retryHolds: new Map(),
			isCoolingDown: (candidate: QueuedItem) => candidate.id === 'cooling',
			isTargetBusy: (candidate: QueuedItem) => candidate.tabId === 'tab-busy',
		};
		expect(queueItemHold(item('cooling', 'tab-a'), ctx)).toEqual({
			kind: 'cooldown',
			tabId: 'tab-a',
		});
		expect(queueItemHold(item('x', 'tab-busy'), ctx)).toEqual({ kind: 'busy', tabId: 'tab-busy' });
		expect(queueItemHeld(ctx)(item('free', 'tab-a'))).toBe(false);
	});
});

describe('retryWallWaitText', () => {
	const session = {
		aiTabs: [
			createMockAITab({ id: 'tab-wall', name: 'Pop Up Orchestra Coordination' }),
			createMockAITab({ id: 'tab-user', name: 'Health Issues Support' }),
		],
		orphanedThinkingTabs: undefined,
	};

	it("names the tab whose retry holds another tab's queued cards", () => {
		expect(retryWallWaitText(session, 'tab-user', 'tab-wall')).toBe(
			'Waiting: auto-retry on Pop Up Orchestra Coordination'
		);
	});

	it('says nothing on the wall tab itself, or with no wall', () => {
		expect(retryWallWaitText(session, 'tab-wall', 'tab-wall')).toBeUndefined();
		expect(retryWallWaitText(session, 'tab-user', undefined)).toBeUndefined();
	});

	it('falls back to "another tab" when the wall tab is gone', () => {
		expect(retryWallWaitText(session, 'tab-user', 'tab-closed')).toBe(
			'Waiting: auto-retry on another tab'
		);
	});
});
