/**
 * Pure decision helper: should the next queued item dequeue when a tab exits?
 *
 * Rule:
 * - No item runnable (empty, or every item paused) → 'none'
 * - Session is in error state with an agentError → 'none'
 * - Every runnable item is held (see `queueItemHold`: a retry on its tab or a
 *   provider-wall retry on any tab, its tab still mid-turn) → 'wait'
 * - The first item NOT held is `forceParallel` OR `readOnlyMode` OR all *other*
 *   tabs are already idle → 'dequeue' (the caller proceeds to execute it).
 * - Otherwise (a write-mode item with another tab still busy) → 'wait' (the
 *   caller marks the exiting tab idle but keeps the queue intact so the queued
 *   item runs only after the conflicting tab finishes).
 *
 * Output is a single discriminated union so callers don't replicate the rule.
 */

import type { Session, QueuedItem } from '../../../../types';
import { nextRunnableQueueItem } from '../../../../utils/executionQueue';
import { isQueuedItemTargetBusy } from '../../../../utils/tabHelpers';
import {
	queueItemHeld,
	type QueueHoldContext,
	type QueueRetryHolds,
} from '../../../../utils/queueHolds';

export type QueueAction = 'dequeue' | 'wait' | 'none';

export interface QueueDecision {
	action: QueueAction;
	item: QueuedItem | null;
}

/**
 * The hold context of the exit path: the agent's pending retries, and whether an
 * item's target tab is still mid-turn. The exiting tab counts as idle - its
 * process just ended, and the reducer marks it idle in the same update - so an
 * item queued on it can run now. No collision back-off here: a real exit proves
 * the old owner of the tab's process key is gone.
 *
 * Exported so the onExit reducer walks the queue with the identical predicate
 * rather than re-deriving it: if the two disagree, a tab is marked busy for a
 * spawn that never happens (or an item dequeues with nothing running it).
 */
export function exitQueueHoldContext(
	session: Session,
	exitingTabId: string | undefined,
	retryHolds: QueueRetryHolds
): QueueHoldContext {
	return {
		retryHolds,
		isTargetBusy: (item) => item.tabId !== exitingTabId && isQueuedItemTargetBusy(session, item),
	};
}

export function chooseNextQueuedItem(
	session: Session,
	exitingTabId: string | undefined,
	/**
	 * This agent's pending Agent Resilience retries, by tab (see
	 * `retryStore.queueRetryHolds`). Injected rather than read here so this
	 * helper stays pure.
	 */
	retryHolds: QueueRetryHolds = new Map()
): QueueDecision {
	// Paused items are held by the user - skip them. If everything is held (or the
	// queue is empty), there's nothing to do.
	const firstItem = nextRunnableQueueItem(session.executionQueue);
	if (!firstItem) {
		return { action: 'none', item: null };
	}

	if (session.state === 'error' && session.agentError) {
		return { action: 'none', item: null };
	}

	// The first item whose tab is free. A hold blocks only its own tab's items
	// (or, for a provider-wall retry, the whole agent): see queueHolds.ts.
	const nextItem = nextRunnableQueueItem(
		session.executionQueue,
		queueItemHeld(exitQueueHoldContext(session, exitingTabId, retryHolds))
	);
	if (!nextItem) {
		return { action: 'wait', item: firstItem };
	}

	const otherTabsBusy = !!session.aiTabs?.some(
		(tab) => tab.id !== exitingTabId && tab.state === 'busy'
	);

	const isNextItemSafeToRun = nextItem.forceParallel || nextItem.readOnlyMode || !otherTabsBusy;

	if (!isNextItemSafeToRun) {
		return { action: 'wait', item: nextItem };
	}

	return { action: 'dequeue', item: nextItem };
}
