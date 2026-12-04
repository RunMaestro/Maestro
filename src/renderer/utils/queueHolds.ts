/**
 * Why a queued item cannot run right now, and which item runs next.
 *
 * The ONE rule both queue drains use: the stuck-queue watchdog / runtime
 * recovery (`useQueueProcessing`) and the exit listener (`chooseNextQueuedItem`
 * plus its reducer). Kept pure, with live state injected, so the two cannot
 * drift: if they disagree, a tab is marked busy for a spawn that never happens,
 * or an item dequeues with nothing running it.
 *
 * A hold blocks its OWN tab's items. The drain walks the queue in order and
 * takes the first item whose tab is free, so tab B's message does not wait
 * behind tab A's retry countdown, and each tab's items still run in the order
 * they were queued (a held item blocks every later item of its tab).
 *
 * One hold is agent-wide on purpose: a pending retry on a PROVIDER WALL (an
 * overloaded or rate-limited provider, a spent plan quota, a link that is
 * down). Every tab of the agent talks to the same provider, account and link,
 * so dispatching another tab's item only rediscovers the wall. A failure local
 * to one tab (Claude Code did not start, a context compaction) is not a wall
 * and holds that tab alone.
 */

import type { QueuedItem, Session } from '../types';
import { getTabDisplayName } from './tabHelpers';

/** How far a tab's pending Agent Resilience retry holds the queue. */
export type RetryHoldScope = 'tab' | 'agent';

/** Pending retries of one agent: tab id to how far its retry holds the queue. */
export type QueueRetryHolds = ReadonlyMap<string, RetryHoldScope>;

/** Why one queued item waits. */
export type QueueHold =
	/** Its own tab has a retry counting down: dispatching would supersede it and lose its prompt. */
	| { kind: 'retry'; tabId: string }
	/** Another tab's retry is on a provider wall that holds the whole agent. */
	| { kind: 'agent-retry'; tabId: string }
	/** Its last dispatch collided with a process that still owned the tab; backing off. */
	| { kind: 'cooldown'; tabId: string }
	/** Its target tab is mid-turn. */
	| { kind: 'busy'; tabId: string };

export interface QueueHoldContext {
	retryHolds: QueueRetryHolds;
	/** Spawn-collision back-off (the drain poll only; a real exit proves the old owner gone). */
	isCoolingDown?: (item: QueuedItem) => boolean;
	/** Whether the item's resolved target tab is mid-turn. */
	isTargetBusy?: (item: QueuedItem) => boolean;
}

/** The tab whose pending retry holds the whole agent, if any. */
export function agentRetryWallTabId(retryHolds: QueueRetryHolds): string | undefined {
	for (const [tabId, scope] of retryHolds) if (scope === 'agent') return tabId;
	return undefined;
}

/** Why `item` waits, or null when nothing holds it. */
export function queueItemHold(item: QueuedItem, ctx: QueueHoldContext): QueueHold | null {
	const wallTabId = agentRetryWallTabId(ctx.retryHolds);
	if (wallTabId && wallTabId !== item.tabId) return { kind: 'agent-retry', tabId: wallTabId };
	if (ctx.retryHolds.has(item.tabId)) return { kind: 'retry', tabId: item.tabId };
	if (ctx.isCoolingDown?.(item)) return { kind: 'cooldown', tabId: item.tabId };
	if (ctx.isTargetBusy?.(item)) return { kind: 'busy', tabId: item.tabId };
	return null;
}

/** The hold predicate the queue walkers take (`nextQueueDrainItem`, `takeNextRunnableQueueItem`). */
export function queueItemHeld(ctx: QueueHoldContext): (item: QueuedItem) => boolean {
	return (item) => queueItemHold(item, ctx) !== null;
}

/**
 * What the queued cards of `tabId` say while another tab's provider-wall retry
 * holds the agent ("Waiting: auto-retry on Pop Up Orchestra Coordination").
 * Undefined when that tab is not held that way: its own retry and its own busy
 * turn already show on the tab.
 */
export function retryWallWaitText(
	session: Pick<Session, 'aiTabs' | 'orphanedThinkingTabs'>,
	tabId: string | undefined,
	wallTabId: string | undefined
): string | undefined {
	if (!tabId || !wallTabId || wallTabId === tabId) return undefined;
	const tab =
		session.aiTabs?.find((candidate) => candidate.id === wallTabId) ??
		session.orphanedThinkingTabs?.find((candidate) => candidate.id === wallTabId);
	const name = tab ? getTabDisplayName(tab) : 'another tab';
	return `Waiting: auto-retry on ${name}`;
}
