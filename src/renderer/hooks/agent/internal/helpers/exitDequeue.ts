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

import type { AITab, Session, QueuedItem } from '../../../../types';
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

/** `session` as it reads once the exiting tab's turn is over: that tab idle. */
function withExitedTabIdle(session: Session, exitingTabId: string | undefined): Session {
	if (!exitingTabId) return session;
	const idle = <T extends AITab>(tabs: T[] | undefined): T[] | undefined =>
		tabs?.map((tab) =>
			tab.id === exitingTabId && tab.state === 'busy' ? { ...tab, state: 'idle' as const } : tab
		);
	return {
		...session,
		aiTabs: idle(session.aiTabs) ?? session.aiTabs,
		orphanedThinkingTabs: idle(session.orphanedThinkingTabs),
	};
}

/**
 * The hold context of the exit path: the agent's pending retries, and whether an
 * item's target tab is still mid-turn. The exiting tab counts as idle - its
 * process just ended, and the reducer marks it idle in the same update - so an
 * item that resolves onto it (queued on it, or on a tab that is gone and falls
 * back to the active tab) can run now. No collision back-off here: a real exit
 * proves the old owner of the tab's process key is gone.
 *
 * Exported so the onExit reducer walks the queue with the identical predicate
 * rather than re-deriving it: if the two disagree, a tab is marked busy for a
 * spawn that never happens (or an item dequeues with nothing running it).
 */
export function exitQueueHoldContext(
	session: Session,
	exitingTabId: string | undefined,
	retryHolds: QueueRetryHolds,
	heldForQuit = false
): QueueHoldContext {
	const afterExit = withExitedTabIdle(session, exitingTabId);
	return {
		retryHolds,
		heldForQuit,
		isTargetBusy: (item) => isQueuedItemTargetBusy(afterExit, item),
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
	retryHolds: QueueRetryHolds = new Map(),
	/** A deferred quit holds the whole queue (`isQueueHeldForQuit`). Injected like the retries. */
	heldForQuit = false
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
		queueItemHeld(exitQueueHoldContext(session, exitingTabId, retryHolds, heldForQuit))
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
