import { describe, it, expect } from 'vitest';
import {
	agentRetryWallTabId,
	queueItemHold,
	queueItemHeld,
	type QueueRetryHolds,
} from '../../../renderer/utils/queueHolds';
import type { QueuedItem } from '../../../renderer/types';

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

	it('a deferred quit holds every tab, whatever else holds it', () => {
		const ctx = { retryHolds: new Map([['tab-a', 'tab' as const]]), heldForQuit: true };
		expect(queueItemHold(item('a1', 'tab-a'), ctx)).toEqual({ kind: 'quit', tabId: 'tab-a' });
		expect(queueItemHold(item('b1', 'tab-b'), ctx)).toEqual({ kind: 'quit', tabId: 'tab-b' });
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
