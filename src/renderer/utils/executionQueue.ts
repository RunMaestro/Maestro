/**
 * Helpers for the per-session AI execution queue, centralizing the rules for
 * user-paused items and connection-held items.
 *
 * A queued item with `paused: true` is held by the user: it stays in the queue
 * (preserving its position) but is invisible to dispatch. Auto-run, on-exit
 * dequeue, interrupt/kill re-dispatch, batch progression, and the manual
 * "process next" action all run the first *non-paused* item instead of blindly
 * taking index 0. A connection hold is an ordering barrier: later items cannot
 * overtake a prompt whose delivery state is still unknown. A consult hold
 * (`awaitingConsult`) is the same barrier scoped to one tab: that tab's turn is
 * not finished until the agents it consulted have replied.
 */

import type { LogEntry, QueuedItem, QueuedItemEditPatch, Session, SessionState } from '../types';
import { generateId } from './ids';
import {
	getBusyTabs,
	getTabDisplayName,
	markTabRunningQueuedItem,
	markTabRunningTurn,
	resolveQueuedItemTarget,
} from './tabHelpers';

/**
 * Apply an edit-modal patch to one queued item, returning the resulting queue.
 *
 * Both save paths route through here - the inline chat list edits the ACTIVE
 * agent (App.tsx) while the Execution Queue browser edits any agent by id
 * (useQueueHandlers) - so the two cannot drift on what an edit actually
 * writes. They already had: one of them dropped `turnSettings` on the floor,
 * silently discarding the model/effort the user had just picked.
 *
 * `turnSettings` is assigned, not merged. The modal always sends the complete
 * settings it was displaying, so clearing a picker back to "Default" has to
 * clear the stored field rather than leave the previous value behind.
 *
 * `crossAgent` is optional and carries the two `@mention` flags, re-derived by
 * the caller from the EDITED text. It is a parameter rather than something this
 * function works out for itself because deriving it needs `planCrossAgentMentions`,
 * which reads the session store - a dependency a pure queue utility must not take
 * on. Callers that can resolve a mention pass it; the rest omit it and leave the
 * item's existing flags alone.
 *
 * `slashCommand` is the same kind of caller-derived fact: the edited text is one
 * of the user's slash commands (`/commit`), so the item becomes that COMMAND,
 * exactly as the composer would have queued it. Left a message, the drain sends
 * the literal text and the provider refuses it as an unknown command.
 */
export function applyQueuedItemEdit(
	queue: QueuedItem[],
	itemId: string,
	patch: QueuedItemEditPatch,
	crossAgent?: { crossAgentMention: boolean; crossAgentOnly: boolean },
	slashCommand?: QueuedSlashCommand
): QueuedItem[] {
	return queue.map((item) => {
		if (item.id !== itemId) return item;
		const edited: QueuedItem = {
			...item,
			text: patch.text,
			images: patch.images,
			turnSettings: patch.turnSettings,
			...(crossAgent ?? {}),
		};
		return slashCommand ? toQueuedCommandItem(edited, slashCommand) : edited;
	});
}

/**
 * Turn a queued MESSAGE into the slash COMMAND its text names, as the composer
 * would have queued it: the text becomes `command` + `commandArgs`, and the
 * `@mention` flags go (a command consults nobody). Everything else on the item
 * (id, tab, images, turn settings) is kept.
 */
export function toQueuedCommandItem(
	item: QueuedItem,
	slashCommand: QueuedSlashCommand
): QueuedItem {
	return {
		...item,
		type: 'command',
		text: undefined,
		command: slashCommand.command,
		commandArgs: slashCommand.commandArgs,
		commandDescription: slashCommand.description,
		crossAgentMention: undefined,
		crossAgentOnly: undefined,
	};
}

/** A slash command a queued message's text resolves to (see `matchQueuedSlashCommand`). */
export interface QueuedSlashCommand {
	command: string;
	commandArgs: string;
	description?: string;
}

/**
 * A queued item is runnable when neither the user, the bridge, nor a pending
 * cross-agent consult holds it.
 */
export function isRunnableQueueItem(item: QueuedItem): boolean {
	return !item.paused && !item.waitingForConnection && !item.awaitingConsult;
}

/**
 * Whether a consult hold is still waiting on `tabId`'s behalf. A held turn has
 * not finished yet, so anything new for that tab - a typed message included -
 * must queue behind it rather than run ahead of the reply.
 */
export function hasConsultHoldForTab(queue: QueuedItem[], tabId: string | undefined): boolean {
	if (!tabId) return false;
	return queue.some((item) => !!item.awaitingConsult && item.tabId === tabId);
}

/**
 * Remove `tabId`'s consult hold, for a turn that never started (its spawn
 * failed or collided). With no answer underway there is nothing to finish, and
 * a hold left behind would later deliver a continuation for a message the agent
 * never received. Returns the queue unchanged (same reference) when there is
 * no hold to drop.
 */
export function dropConsultHold(queue: QueuedItem[], tabId: string | undefined): QueuedItem[] {
	if (!tabId || !queue.some((item) => item.awaitingConsult && item.tabId === tabId)) return queue;
	return queue.filter((item) => !(item.awaitingConsult && item.tabId === tabId));
}

/**
 * Walk the queue in order and return the index of the first item that would
 * actually run, or -1. The ONE place the dispatch order is decided:
 *
 * - a connection hold is a barrier for the whole queue (delivery state unknown);
 * - a consult hold is a barrier for ITS TAB only: that tab's turn is not done
 *   until the reply lands, while other tabs carry on;
 * - a paused item is simply skipped.
 */
function firstRunnableQueueIndex(queue: QueuedItem[]): number {
	const consultBlockedTabs = new Set<string>();
	for (let index = 0; index < queue.length; index += 1) {
		const item = queue[index];
		if (item.waitingForConnection) return -1;
		if (item.awaitingConsult) {
			consultBlockedTabs.add(item.tabId);
			continue;
		}
		if (consultBlockedTabs.has(item.tabId)) continue;
		if (item.paused) continue;
		return index;
	}
	return -1;
}

/** Release bridge holds after main process ownership is known. */
export function releaseConnectionHeldQueueItems(queue: QueuedItem[]): QueuedItem[] {
	if (!queue.some((item) => item.waitingForConnection)) return queue;
	return queue.map(({ waitingForConnection: _waiting, ...item }) => item);
}

/** The first item that would actually run, or undefined if all are held/empty. */
export function nextRunnableQueueItem(queue: QueuedItem[]): QueuedItem | undefined {
	const index = firstRunnableQueueIndex(queue);
	return index >= 0 ? queue[index] : undefined;
}

/** Whether the queue has at least one item that would run (not all held). */
export function hasRunnableQueueItem(queue: QueuedItem[]): boolean {
	return nextRunnableQueueItem(queue) !== undefined;
}

/**
 * Remove the first runnable (non-paused) item from the queue, preserving the
 * order of everything else (including any paused items ahead of it). Returns
 * the dequeued item plus the remaining queue. When nothing is runnable, `item`
 * is null and `remaining` is the queue unchanged.
 */
export function takeNextRunnableQueueItem(queue: QueuedItem[]): {
	item: QueuedItem | null;
	remaining: QueuedItem[];
} {
	const index = firstRunnableQueueIndex(queue);
	if (index < 0) return { item: null, remaining: queue };
	return {
		item: queue[index],
		remaining: [...queue.slice(0, index), ...queue.slice(index + 1)],
	};
}

/**
 * Whether a message submitted right now would have work ahead of it in this
 * agent's order: a tab mid-turn (including a closed-but-still-thinking orphan),
 * or an item already waiting in the queue.
 *
 * This is the ORDERING question, deliberately separate from the fuller
 * queue-vs-dispatch decision in `useInputProcessing`, which also weighs
 * read-only parallelism and forced-parallel overrides. Those only matter to
 * something that spawns a local turn. A cross-agent mention-only message spawns
 * nothing, so the single thing that decides whether it waits is whether the user
 * put work in front of it.
 *
 * `autoRunActive` comes from the batch store rather than the session (Auto Run
 * runs in isolation and never marks the agent busy), so callers pass it in.
 */
export function hasWorkAheadOfNewMessage(
	session: Session,
	opts: { autoRunActive?: boolean } = {}
): boolean {
	if (opts.autoRunActive) return true;
	if (getBusyTabs(session, { includeOrphans: true }).length > 0) return true;
	return (session.executionQueue ?? []).some(
		(item) => item.waitingForConnection || !!item.awaitingConsult || isRunnableQueueItem(item)
	);
}

/**
 * Release the busy state a dequeue took, without re-queueing anything: the
 * inverse of {@link applyQueuedItemDispatch}'s state half.
 *
 * The agent only returns to idle when no OTHER tab is still working - a
 * multi-tab agent can have a turn running elsewhere, and blanking the session
 * state would strand its thinking pill.
 *
 * Used wherever a dequeued item ends without a process to close it out: a
 * dispatch that threw before spawning, and a cross-agent mention-only item,
 * which fires its consult and by design never spawns a local turn.
 */
export function applyQueuedItemRelease(session: Session, tabId: string | undefined): Session {
	const releaseTab = <T extends { id: string; state?: string; thinkingStartTime?: number }>(
		tab: T
	): T => (tab.id === tabId ? { ...tab, state: 'idle', thinkingStartTime: undefined } : tab);

	const aiTabs = session.aiTabs.map(releaseTab);
	const orphans = session.orphanedThinkingTabs?.map(releaseTab);
	const stillWorking =
		aiTabs.some((tab) => tab.state === 'busy') || !!orphans?.some((tab) => tab.state === 'busy');

	return {
		...session,
		aiTabs,
		...(orphans && { orphanedThinkingTabs: orphans }),
		...(stillWorking
			? {}
			: {
					state: 'idle' as SessionState,
					busySource: undefined,
					thinkingStartTime: undefined,
				}),
	};
}

/**
 * The state transition for a dequeued item whose dispatch THREW before the
 * agent process ever spawned: the exact inverse of
 * {@link applyQueuedItemDispatch}.
 *
 * This is the one place that decides what happens to a prompt that was taken
 * out of the queue and then failed to send, because the alternative - each
 * dispatch site writing its own recovery - is what lost a user's work. Five of
 * the eight sites had no recovery at all (the process-exit drain and the batch
 * drain rejected into nothing; Stop and force-kill logged and moved on), so a
 * spawn collision silently destroyed the message: the queue no longer held it,
 * the transcript showed a card for it, and no model had ever seen it.
 *
 * Three things happen together, and they only make sense together:
 *
 * 1. **The tab is released.** Dispatch marked it busy; nothing is running.
 * 2. **The card is removed.** The user-visible entry is appended BEFORE the
 *    spawn, so a failed dispatch leaves a card for a prompt that was never
 *    delivered. Matching is by `queuedItemId`, not by text, so an identical
 *    message the user genuinely sent earlier is untouched.
 * 3. **The item goes back to the head of the queue** - so it keeps its place
 *    ahead of everything queued behind it - unless it is already there. The
 *    idempotence matters: `retryStore.holdFailedItemInQueue` parks the failed
 *    turn in the queue for the life of an outage, and a second copy would
 *    double-send the prompt when the outage cleared.
 *
 * `hold` decides whether the item comes back runnable. A spawn collision (the
 * tab's previous process has not exited yet) is transient and self-correcting,
 * so the item stays runnable and the next drain trigger sends it a moment
 * later (bounded by {@link noteSpawnCollision}, since an old process that never
 * releases its key would otherwise collide forever). Any OTHER failure would
 * fail again the same way on the next tick, so
 * the item comes back `paused`: still there, still editable, still one click
 * from Force Send, but not spinning the queue against a wall.
 */
export function applyQueuedItemDispatchFailure(
	session: Session,
	item: QueuedItem,
	opts: { hold: boolean }
): Session {
	const released = applyQueuedItemRelease(session, item.tabId);

	const stripCard = <T extends { id: string; logs: LogEntry[] }>(tab: T): T =>
		tab.logs.some((log) => log.queuedItemId === item.id)
			? { ...tab, logs: tab.logs.filter((log) => log.queuedItemId !== item.id) }
			: tab;

	const aiTabs = released.aiTabs.map(stripCard);
	const orphans = released.orphanedThinkingTabs?.map(stripCard);

	// A message that @mentions another agent placed a consult hold when it
	// dispatched. Its turn never started, so that hold has nothing to finish -
	// and the restored item places a fresh one when it dispatches again.
	const queue = item.crossAgentMention
		? dropConsultHold(released.executionQueue ?? [], item.tabId)
		: (released.executionQueue ?? []);
	const restored: QueuedItem = opts.hold ? { ...item, paused: true } : item;
	const executionQueue = queue.some((i) => i.id === item.id)
		? queue.map((i) => (i.id === item.id ? restored : i))
		: [restored, ...queue];

	return {
		...released,
		aiTabs,
		...(orphans && { orphanedThinkingTabs: orphans }),
		executionQueue,
	};
}

/**
 * How many spawn collisions a queued item may hit before it is treated as a
 * real failure (held, with an error frame) instead of a transient one.
 */
export const SPAWN_COLLISION_MAX_ATTEMPTS = 6;

/** First back-off after a collision; doubles per attempt (1s, 2s, 4s, ...). */
export const SPAWN_COLLISION_BASE_DELAY_MS = 1000;

/**
 * Spawn collisions per queued item id. Module state on purpose: it is timing
 * bookkeeping for a retry in flight, not part of the item, so it must not be
 * persisted with the queue or survive a restart (a restart frees every key).
 */
const spawnCollisions = new Map<string, { count: number; retryAt: number }>();

/**
 * Record that dispatching `itemId` was refused because its tab's previous
 * process still owns the process key, and return how many times that has now
 * happened.
 *
 * {@link applyQueuedItemDispatchFailure} treats a collision as transient and
 * returns the item runnable, which is right when the old process is a moment
 * from exiting (Stop dispatches the next item before the interrupted child is
 * gone). It is wrong when the old entry never clears: the refused dispatch
 * restores the very queue state that triggers the next drain, so the queue
 * re-dispatched into the same refusal on every render, about 14 times a second,
 * and the tab sat on "Thinking... 0m 0s" forever. Counting bounds that: the
 * drain waits out a doubling back-off, and after
 * {@link SPAWN_COLLISION_MAX_ATTEMPTS} the caller holds the item instead.
 */
export function noteSpawnCollision(itemId: string, now: number = Date.now()): number {
	const count = (spawnCollisions.get(itemId)?.count ?? 0) + 1;
	const delay = SPAWN_COLLISION_BASE_DELAY_MS * 2 ** (count - 1);
	spawnCollisions.set(itemId, { count, retryAt: now + delay });
	return count;
}

/**
 * Milliseconds until a collided item may be dispatched again by the drain
 * poll, or 0 when it is free to go. Only the poll honours this: a real process
 * exit, Stop, and Force Send are edges that prove (or override) the old owner
 * being gone, so they dispatch regardless.
 */
export function spawnCollisionCooldownMs(itemId: string, now: number = Date.now()): number {
	const entry = spawnCollisions.get(itemId);
	return entry ? Math.max(0, entry.retryAt - now) : 0;
}

/** Forget an item's collisions: it dispatched, or it was held for the user. */
export function clearSpawnCollision(itemId: string): void {
	spawnCollisions.delete(itemId);
}

/** Test-only: drop all collision bookkeeping. */
export function resetSpawnCollisionsForTest(): void {
	spawnCollisions.clear();
}

/**
 * Move a queued item to a new position and return the resulting queue.
 *
 * `fromIndex`/`toIndex` follow Array.splice semantics (remove at fromIndex,
 * insert at toIndex). When `tabId` is given, the indices address only that tab's
 * items as shown in the filtered inline chat list: those items are reordered
 * among themselves and written back to their original slots, so queued items
 * belonging to other tabs keep their absolute positions. Without `tabId` the
 * whole queue is reordered. Out-of-range or no-op moves return the queue
 * unchanged (same reference).
 */
export function reorderQueueItem(
	queue: QueuedItem[],
	fromIndex: number,
	toIndex: number,
	tabId?: string
): QueuedItem[] {
	if (!tabId) {
		const len = queue.length;
		if (
			fromIndex === toIndex ||
			fromIndex < 0 ||
			fromIndex >= len ||
			toIndex < 0 ||
			toIndex >= len
		) {
			return queue;
		}
		const next = [...queue];
		const [removed] = next.splice(fromIndex, 1);
		next.splice(toIndex, 0, removed);
		return next;
	}

	// Tab-scoped reorder: collect this tab's items and the slots they occupy.
	const slots: number[] = [];
	const items: QueuedItem[] = [];
	queue.forEach((item, i) => {
		if (item.tabId === tabId) {
			slots.push(i);
			items.push(item);
		}
	});
	const len = items.length;
	if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= len || toIndex < 0 || toIndex >= len) {
		return queue;
	}
	const reordered = [...items];
	const [removed] = reordered.splice(fromIndex, 1);
	reordered.splice(toIndex, 0, removed);
	const next = [...queue];
	slots.forEach((pos, idx) => {
		next[pos] = reordered[idx];
	});
	return next;
}

/**
 * The label to show for a queued item's target tab.
 *
 * `item.tabName` is a SNAPSHOT frozen when the item was queued, so an item
 * queued into a brand-new tab keeps reading "New" forever - including after
 * auto-naming gave that tab a real title, and even next to a LATER item on the
 * same tab that does carry the name. The queue is exactly where the user decides
 * what to reorder, so two entries for one tab must not look like two tabs.
 *
 * Resolution mirrors {@link resolveQueuedItemTarget}: the live tab first, then a
 * closed-but-still-draining orphan, and only then the snapshot - which by that
 * point is the last thing we ever knew about a tab that is gone.
 */
export function resolveQueuedItemTabName(
	session: Session,
	item: Pick<QueuedItem, 'tabId' | 'tabName'>
): string | undefined {
	if (item.tabId) {
		const tab =
			session.aiTabs?.find((t) => t.id === item.tabId) ??
			session.orphanedThinkingTabs?.find((t) => t.id === item.tabId);
		if (tab) return getTabDisplayName(tab);
	}
	return item.tabName;
}

// ============================================================================
// Force Send - dispatching one specific queued item out of turn
// ============================================================================

/** Minimal identity of a tab that is mid-turn, for Force Send copy. */
export interface BusyTabSummary {
	id: string;
	displayName: string;
}

export interface QueueBusyContext {
	/**
	 * The tab the item would actually run on (resolveQueuedItemTarget): its own tab,
	 * a closed-but-draining orphan, or the active tab when its tab is gone.
	 */
	targetTabId: string | undefined;
	/** The item's own target tab is already running a turn. */
	targetTabBusy: boolean;
	/** Other tabs in the same agent that are mid-turn right now. */
	otherBusyTabs: BusyTabSummary[];
	/**
	 * The tab of the queue's next runnable item. A provider retry pending there
	 * freezes the whole queue (queueIsHeldByRetry in exitDequeue).
	 */
	queueHeadTabId: string | undefined;
	/**
	 * The item's own tab is held by an earlier consult: its turn is waiting on a
	 * reply, so every message queued behind it stays put regardless of other tabs.
	 */
	targetTabConsultHeld: boolean;
	/**
	 * An item ahead of this one in the queue holds a connection barrier, so nothing
	 * behind it dispatches until that barrier clears (see firstRunnableQueueIndex).
	 */
	precedingConnectionHold: boolean;
}

/**
 * Busy-state snapshot for one queued item: whether its own tab is mid-turn, and
 * which OTHER tabs of the same agent are. Both Force Send surfaces (the inline
 * chat list and the Execution Queue browser) derive eligibility from this, so
 * they cannot drift on what "safe to send right now" means.
 */
export function getQueueBusyContext(
	session: Session,
	item: Pick<QueuedItem, 'id' | 'tabId'>
): QueueBusyContext {
	// A closed tab that is still working lives in orphanedThinkingTabs. It still
	// blocks write-mode dispatch, so it counts as busy here too.
	const tabs = [...(session.aiTabs ?? []), ...(session.orphanedThinkingTabs ?? [])];
	// Resolve the way dispatch does: an item whose tab closed runs on the active
	// tab, so that tab is its target, never an "other" tab it waits on.
	const targetTabId = resolveQueuedItemTarget(session, item)?.tabId;
	const targetTab = tabs.find((t) => t.id === targetTabId);
	const queue = session.executionQueue ?? [];
	const position = queue.findIndex((queued) => queued.id === item.id);
	// A consult hold only blocks items queued behind it (firstRunnableQueueIndex), so
	// an item ahead of its tab's hold is not held by it.
	const holdScope = position >= 0 ? queue.slice(0, position) : queue;
	return {
		targetTabId,
		targetTabBusy: targetTab?.state === 'busy',
		// Keyed on the STORED tabId: firstRunnableQueueIndex matches holds by it.
		targetTabConsultHeld: hasConsultHoldForTab(holdScope, item.tabId),
		precedingConnectionHold:
			position > 0 && queue.slice(0, position).some((queued) => queued.waitingForConnection),
		otherBusyTabs: tabs
			.filter((t) => t.id !== targetTabId && t.state === 'busy')
			.map((t) => ({ id: t.id, displayName: getTabDisplayName(t) })),
		queueHeadTabId: nextRunnableQueueItem(queue)?.tabId,
	};
}

/** Why a queued item cannot be force sent right now. */
export type ForceSendBlockedReason =
	| 'no-target-tab'
	| 'target-tab-busy'
	| 'needs-forced-parallel'
	| 'awaiting-consult';

export interface ForceSendEligibility extends QueueBusyContext {
	/** Sending now means running alongside another tab's in-flight turn. */
	requiresParallel: boolean;
	canForce: boolean;
	blockedReason?: ForceSendBlockedReason;
}

/**
 * Whether a queued item can be dispatched out of turn, and what that would mean.
 *
 * A tab runs at most one turn at a time, so an item whose own tab is busy can
 * never be forced. Sending while a *different* tab of the same agent is working
 * breaks the sequential-per-agent rule that keeps two turns off the same files,
 * so that case stays gated behind the Forced Parallel Execution setting. Every
 * other case (jumping the queue order, releasing a held item) is always allowed.
 */
export function getForceSendEligibility(
	session: Session,
	item: Pick<QueuedItem, 'id' | 'tabId' | 'awaitingConsult'>,
	opts: { forcedParallelEnabled: boolean }
): ForceSendEligibility {
	const busy = getQueueBusyContext(session, item);
	const requiresParallel = busy.otherBusyTabs.length > 0;
	// A consult hold has nothing to send yet: its text is the reply, which has not
	// arrived. Forcing it would hand the agent an empty continuation.
	const blockedReason: ForceSendBlockedReason | undefined = item.awaitingConsult
		? 'awaiting-consult'
		: !resolveQueuedItemTarget(session, item)
			? 'no-target-tab'
			: busy.targetTabBusy
				? 'target-tab-busy'
				: requiresParallel && !opts.forcedParallelEnabled
					? 'needs-forced-parallel'
					: undefined;
	return { ...busy, requiresParallel, canForce: !blockedReason, blockedReason };
}

/**
 * Whether a Force Send control should be RENDERED at all, given its eligibility.
 *
 * Separate from {@link ForceSendEligibility.canForce}, which decides whether the
 * control is enabled. Two of the three blocked reasons are dead ends the user
 * cannot act on from the card: an item with no tab left to run on could never be
 * sent, and an item whose own tab is already mid-turn is simply waiting its turn
 * - a tab runs one turn at a time, so the wait resolves itself and offering
 * "Force Send" there reads as a control that refuses to work. Only
 * `needs-forced-parallel` stays visible (dimmed), because clicking it opens
 * ForcedParallelRequiredModal, which links straight to the setting that unlocks it.
 *
 * Both Force Send surfaces (the inline QUEUED card and the Execution Queue
 * browser) call this, so they cannot drift on when the button exists.
 */
export function shouldOfferForceSend(
	eligibility: ForceSendEligibility | null | undefined
): boolean {
	if (!eligibility) return false;
	return (
		eligibility.blockedReason !== 'no-target-tab' &&
		eligibility.blockedReason !== 'target-tab-busy' &&
		eligibility.blockedReason !== 'awaiting-consult'
	);
}

/**
 * The tooltip a Force Send control shows, given its eligibility.
 *
 * Both surfaces that offer Force Send - the Execution Queue modal and the
 * inline QUEUED card in the AI chat - must say the same thing about the same
 * state, so the copy lives with the decision rather than beside each button. A
 * blocked button whose tooltip does not explain the block is just a dead
 * control, which is the failure this whole path is fixing.
 */
export function getForceSendTitle(eligibility: ForceSendEligibility): string {
	const otherBusyCount = eligibility.otherBusyTabs.length;
	switch (eligibility.blockedReason) {
		case 'target-tab-busy':
			return 'This tab is already working - the message runs when the current turn finishes';
		case 'needs-forced-parallel':
			return 'Another tab in this agent is working. Forced Parallel Execution is off - click to turn it on in Settings.';
		case 'no-target-tab':
			return 'This message has no tab left to run on';
		case 'awaiting-consult':
			return 'Waiting for the consulted agent to reply - this runs as soon as it does';
		default:
			return eligibility.requiresParallel
				? `Send now, running in parallel with ${otherBusyCount} other working tab${otherBusyCount === 1 ? '' : 's'}`
				: 'Send this message now, ahead of the rest of the queue';
	}
}

/** Badge text for a queued item held back by another tab's turn. */
export const WAITING_FOR_OTHER_TAB_LABEL = 'WAITING FOR OTHER TAB';

/**
 * The tooltip for a queued item that waits ONLY because a different tab of the
 * same agent is mid-turn, or null when that is not why it waits.
 *
 * Write-mode messages run one at a time per agent, across tabs. The item's own
 * tab can read idle while the message still sits in the queue, and without a
 * reason on the card that reads as a stuck queue - or as inconsistent, since a
 * read-only or force-sent turn on another tab does run alongside (#2398). The
 * card names the tab it is waiting on.
 *
 * Returns null when another reason already explains the wait (held, waiting for
 * the connection or a consult, an earlier item waits for the connection, or its
 * tab is held by an earlier consult), when
 * the item was force-sent (it waits only for its own tab), when its own tab
 * is the busy one (the ordinary case), and when a provider retry holds it.
 *
 * `isRetryPending` reports whether a tab has an Agent Resilience retry pending.
 * Callers pass a REACTIVE reader (useRetryPendingTabPredicate) so the badge
 * updates when a retry is scheduled or settles.
 */
export function getWaitingForOtherTabTitle(
	item: Pick<
		QueuedItem,
		| 'tabId'
		| 'paused'
		| 'waitingForConnection'
		| 'awaitingConsult'
		| 'forceParallel'
		| 'readOnlyMode'
	>,
	busy: QueueBusyContext | null | undefined,
	isRetryPending: (tabId: string) => boolean
): string | null {
	if (!busy || busy.targetTabBusy || busy.otherBusyTabs.length === 0) return null;
	// A pending retry is the reason, not another tab: on the item's own tab it waits
	// out that outage (the failed turn parked there included), and on the queue
	// head's tab it freezes the whole queue (queueIsHeldByRetry in exitDequeue).
	if (
		[item.tabId, busy.targetTabId, busy.queueHeadTabId].some(
			(tabId) => !!tabId && isRetryPending(tabId)
		)
	) {
		return null;
	}
	// Read-only messages run beside a working write tab, so another tab never holds them.
	if (item.readOnlyMode) return null;
	// An earlier connection barrier holds the whole queue, whatever the other tabs do.
	if (busy.precedingConnectionHold) return null;
	if (item.paused || item.waitingForConnection || item.awaitingConsult || item.forceParallel) {
		return null;
	}
	// A follow-up queued behind an earlier consult hold has no awaitingConsult flag of
	// its own, but the hold still blocks it, so another tab is not the reason.
	if (busy.targetTabConsultHeld) return null;
	const [first, ...rest] = busy.otherBusyTabs;
	const names =
		rest.length === 0
			? `"${first.displayName}"`
			: rest.length === 1
				? `"${first.displayName}" and "${rest[0].displayName}"`
				: `"${first.displayName}" and ${rest.length} other tabs`;
	const verb = rest.length === 0 ? 'is' : 'are';
	return `${names} ${verb} working. Messages run one at a time per agent, so this one starts when that turn ends. Read-only and force-sent messages can run in parallel.`;
}

/**
 * State transition for dispatching ONE specific queued item now: drop it from the
 * queue, mark its target tab busy (which appends the user-visible log entry), and
 * put the agent in the busy/ai state. Returns the session untouched when the item
 * is already gone or has no tab left to run on.
 *
 * The target is resolved orphan-aware, so an item queued on a since-closed tab
 * still lands on that tab's background transcript rather than the active one.
 */
export function applyQueuedItemDispatch(session: Session, item: QueuedItem): Session {
	if (!session.executionQueue?.some((i) => i.id === item.id)) return session;
	const target = resolveQueuedItemTarget(session, item);
	if (!target) return session;

	const aiTabs = session.aiTabs.map((tab) =>
		tab.id === target.tabId ? markTabRunningQueuedItem(tab, item, session) : tab
	);
	const orphans =
		target.location === 'orphan' && session.orphanedThinkingTabs
			? session.orphanedThinkingTabs.map((tab) =>
					tab.id === target.tabId ? markTabRunningQueuedItem(tab, item, session) : tab
				)
			: session.orphanedThinkingTabs;

	return {
		...session,
		state: 'busy' as SessionState,
		busySource: 'ai',
		thinkingStartTime: Date.now(),
		currentCycleTokens: 0,
		currentCycleBytes: 0,
		executionQueue: session.executionQueue.filter((i) => i.id !== item.id),
		aiTabs,
		...(orphans !== session.orphanedThinkingTabs && { orphanedThinkingTabs: orphans }),
	};
}

// ============================================================================
// Replaying a turn the provider refused - not a queue dispatch
// ============================================================================

/**
 * Is this queued item the same ask as `item`?
 *
 * Used to stop a re-authentication replay from running a prompt the user has
 * ALREADY re-sent by hand. Both copies exist for one reason: the failed turn was
 * invisible, so the user resent it while the resume had the same prompt
 * snapshotted. Running both spends two full turns on one question and lands two
 * sets of edits in the repo.
 *
 * Compared on what the user actually typed - target tab, kind, text/command, and
 * attachment count - NOT on `id`, which is freshly generated per send and would
 * make every duplicate look distinct. The user's own copy is the one that wins:
 * it is visible, it is theirs, and the queue already owns its ordering.
 */
export function isSameQueuedPrompt(a: QueuedItem, b: QueuedItem): boolean {
	if (a.tabId !== b.tabId) return false;
	if (a.type !== b.type) return false;
	if ((a.text ?? '').trim() !== (b.text ?? '').trim()) return false;
	if ((a.command ?? '') !== (b.command ?? '')) return false;
	if ((a.commandArgs ?? '') !== (b.commandArgs ?? '')) return false;
	return (a.images?.length ?? 0) === (b.images?.length ?? 0);
}

/** The queued item that already carries this prompt, if the user re-sent it. */
export function findQueuedDuplicate(
	session: Pick<Session, 'executionQueue'>,
	item: QueuedItem
): QueuedItem | undefined {
	return session.executionQueue?.find((queued) => isSameQueuedPrompt(queued, item));
}

/** Why a replay was not dispatched. See {@link applyReplayDispatch}. */
export type ReplayBlockedReason = 'no-target-tab' | 'target-tab-busy' | 'already-queued';

export interface ReplayDispatchResult {
	/** The session to commit. Unchanged from the input when `blocked` is set. */
	session: Session;
	/** Set when nothing was dispatched - the caller must not spawn. */
	blocked?: ReplayBlockedReason;
}

/**
 * State transition for REPLAYING a turn that already failed: mark its target tab
 * busy and note in the transcript that the prompt went back out.
 *
 * Distinct from {@link applyQueuedItemDispatch} in two ways, both because the
 * item is not in the queue: nothing is dequeued, and no user bubble is appended
 * (the original send already wrote one - see {@link markTabRunningTurn}).
 *
 * Blocks rather than dispatching when:
 *  - the tab is gone (nothing to run on);
 *  - the tab is already mid-turn - a second spawn on one tab key makes the main
 *    process KILL the live one, so a replay must never race a running turn;
 *  - the user has already re-sent this exact prompt, which is queued and will
 *    drain on its own.
 */
export function applyReplayDispatch(
	session: Session,
	item: QueuedItem,
	noteText: string
): ReplayDispatchResult {
	const duplicate = findQueuedDuplicate(session, item);
	if (duplicate) return { session, blocked: 'already-queued' };

	const target = resolveQueuedItemTarget(session, item);
	if (!target) return { session, blocked: 'no-target-tab' };

	const targetTab =
		session.aiTabs.find((t) => t.id === target.tabId) ??
		session.orphanedThinkingTabs?.find((t) => t.id === target.tabId);
	if (targetTab?.state === 'busy') return { session, blocked: 'target-tab-busy' };

	const note: LogEntry = {
		id: generateId(),
		timestamp: Date.now(),
		source: 'system',
		text: noteText,
	};
	const running = applyResendRunning(session, item, (tab) => ({
		...tab,
		logs: [...tab.logs, note],
	}));
	return running ? { session: running } : { session, blocked: 'no-target-tab' };
}

/**
 * Put the agent and the target tab of a turn that is being SENT AGAIN into the
 * running state. Returns null when the item has no tab left to run on.
 *
 * Nothing is dequeued and no user bubble is appended: the original send already
 * wrote one (see {@link markTabRunningTurn}). Shared by the two resend paths, the
 * re-authentication replay ({@link applyReplayDispatch}) and Agent Resilience's
 * auto-retry (`retryStore.fireRetry`). `processQueuedItem` marks nothing busy -
 * its callers do - so a resend that skips this runs as a GHOST TURN: the provider
 * is working while the tab reads idle, the Thinking pill never lists it, and the
 * last thing on screen is whatever the failed attempt printed before it died.
 *
 * `decorateTab` runs on the target tab after it is marked running, for a caller
 * that also writes to the transcript.
 */
export function applyResendRunning(
	session: Session,
	item: QueuedItem,
	decorateTab: (tab: Session['aiTabs'][number]) => Session['aiTabs'][number] = (tab) => tab
): Session | null {
	const target = resolveQueuedItemTarget(session, item);
	if (!target) return null;

	const markRunning = (tab: Session['aiTabs'][number]) =>
		decorateTab(markTabRunningTurn(tab, item, session));

	const aiTabs = session.aiTabs.map((tab) => (tab.id === target.tabId ? markRunning(tab) : tab));
	const orphans =
		target.location === 'orphan' && session.orphanedThinkingTabs
			? session.orphanedThinkingTabs.map((tab) =>
					tab.id === target.tabId ? markRunning(tab) : tab
				)
			: session.orphanedThinkingTabs;

	return {
		...session,
		state: 'busy' as SessionState,
		busySource: 'ai',
		thinkingStartTime: Date.now(),
		currentCycleTokens: 0,
		currentCycleBytes: 0,
		aiTabs,
		...(orphans !== session.orphanedThinkingTabs && { orphanedThinkingTabs: orphans }),
	};
}
