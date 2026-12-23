import { projectTabProvider, resolveTurnProvider } from './providerTabSessions';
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
 * not finished until the agents it consulted have replied. Pending admission
 * likewise blocks its tab, independently of the user's pause flag.
 */

import type {
	AITab,
	LogEntry,
	QueuedItem,
	QueuedItemEditPatch,
	QueuedTranslationHold,
	Session,
	SessionState,
	ToolType,
} from '../types';
import { generateId } from './ids';
import { isAutoModel } from '../../shared/autoModel';
import {
	STEERING_TOO_LONG_DETAIL,
	readsAsTuiCommand,
	steeringTextTooLong,
} from '../../shared/chatSteering';
import { queuedItemRunsReadOnly } from '../../shared/queuedTurnSettings';
import { supportsNativeSteering } from '../../shared/maestro-lib/providers/native-control';
import {
	findQueueMergeTarget,
	joinMergedQueueImages,
	joinMergedQueueText,
	moveQueueEntry,
} from '../../shared/maestro-lib/turns/queue';
import { isSessionRemote } from './sessionHelpers';
import { hostRunView } from './hostedSession';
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
 * The model router's answer (`turnSettings.route`, on an item queued on the
 * Auto model) is an answer about the item's TEXT. When the text changed it is
 * dropped, so the edited message is routed for what it now says when it is
 * dispatched, and never launched on a decision made about other words. It is
 * dropped too when the edit took the item off Auto: an answer means nothing on
 * a named model.
 *
 * `crossAgent` is optional and carries the `@mention` fields, re-derived by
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
	crossAgent?: Pick<QueuedItem, 'crossAgentOnly' | 'mentionRouting'> & {
		crossAgentMention: boolean;
	},
	slashCommand?: QueuedSlashCommand
): QueuedItem[] {
	return queue.map((item) => {
		// An item still waiting on admission is not the user's to edit yet.
		if (item.id !== itemId || item.pendingAdmissionId) return item;
		let turnSettings = patch.turnSettings;
		if (turnSettings?.route && (item.text !== patch.text || !isAutoModel(turnSettings.model))) {
			const { route: _staleRoute, ...withoutRoute } = turnSettings;
			turnSettings = withoutRoute;
		}
		const edited: QueuedItem = {
			...item,
			text: patch.text,
			images: patch.images,
			turnSettings,
			...(crossAgent ?? {}),
		};
		// The words are the user's now, so the message no longer reads as Auto Drive's.
		delete edited.autoDrive;
		if (!slashCommand) {
			if (edited.type !== 'command') return edited;
			// A command edited into ordinary text is a message again: the drain reads `command`
			// before `text`, so a stale command would run in place of what the user typed.
			return {
				...edited,
				type: 'message',
				command: undefined,
				commandArgs: undefined,
				commandDescription: undefined,
			};
		}
		return toQueuedCommandItem(edited, slashCommand);
	});
}

/**
 * Turn a queued MESSAGE into the slash COMMAND its text names, as the composer
 * would have queued it: the text becomes `command` + `commandArgs`, and the
 * `@mention` flags and their routing go (a command consults nobody). Everything
 * else on the item (id, tab, images, turn settings) is kept.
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
		mentionRouting: undefined,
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
	return (
		!item.hostQueued &&
		!item.paused &&
		!item.waitingForConnection &&
		!item.awaitingConsult &&
		!item.pendingAdmissionId
	);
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
 * - consult and admission holds are barriers for their tab only;
 * - a paused item, and a hosted agent's host queue item (`hostQueued`), is simply skipped;
 * - an item `isHeld` names (a retry, a busy tab, a collision back-off: see
 *   `queueItemHold` in `queueHolds.ts`) is a barrier for its tab only, so one
 *   tab's hold never freezes another tab's work and each tab keeps its order.
 */
function firstRunnableQueueIndex(
	queue: QueuedItem[],
	includeAdmission = false,
	isHeld?: (item: QueuedItem) => boolean
): number {
	const blockedTabs = new Set<string>();
	for (let index = 0; index < queue.length; index += 1) {
		const item = queue[index];
		if (item.waitingForConnection) return -1;
		if (
			item.awaitingConsult ||
			(item.pendingAdmissionId && (!includeAdmission || item.paused || item.admissionRelease))
		) {
			blockedTabs.add(item.tabId);
			continue;
		}
		if (blockedTabs.has(item.tabId)) continue;
		// A hosted agent's host runs its own queue: the card is only a view of it.
		if (item.paused || item.hostQueued) continue;
		if (isHeld?.(item)) {
			blockedTabs.add(item.tabId);
			continue;
		}
		return index;
	}
	return -1;
}

/** Release bridge holds after main process ownership is known. */
export function releaseConnectionHeldQueueItems(queue: QueuedItem[]): QueuedItem[] {
	if (!queue.some((item) => item.waitingForConnection)) return queue;
	return queue.map(({ waitingForConnection: _waiting, ...item }) => item);
}

/**
 * The first item that would actually run, or undefined if all are held/empty.
 * `isHeld` skips an item and every later item of its tab (see
 * {@link firstRunnableQueueIndex}).
 */
export function nextRunnableQueueItem(
	queue: QueuedItem[],
	isHeld?: (item: QueuedItem) => boolean
): QueuedItem | undefined {
	const index = firstRunnableQueueIndex(queue, false, isHeld);
	return index >= 0 ? queue[index] : undefined;
}

/** Candidate for the owning queue consumer only. This projection is a hint to
 * the host, never a renderer release: ordinary dequeue/force/resume keep their
 * existing admission barrier. The row stays intact through native admission.
 * `isHeld` as {@link nextRunnableQueueItem}. */
export function nextQueueDrainItem(
	queue: QueuedItem[],
	isHeld?: (item: QueuedItem) => boolean
): QueuedItem | undefined {
	const index = firstRunnableQueueIndex(queue, true, isHeld);
	return index >= 0 ? queue[index] : undefined;
}

/** Whether the queue has at least one item that would run (not all held). */
export function hasRunnableQueueItem(queue: QueuedItem[]): boolean {
	return nextRunnableQueueItem(queue) !== undefined;
}

/**
 * Remove the first runnable (non-paused, not `isHeld`) item from the queue,
 * preserving the order of everything else (including any held items ahead of
 * it). Returns the dequeued item plus the remaining queue. When nothing is
 * runnable, `item` is null and `remaining` is the queue unchanged.
 */
export function takeNextRunnableQueueItem(
	queue: QueuedItem[],
	isHeld?: (item: QueuedItem) => boolean
): {
	item: QueuedItem | null;
	remaining: QueuedItem[];
} {
	const index = firstRunnableQueueIndex(queue, false, isHeld);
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
		(item) =>
			item.waitingForConnection ||
			!!item.awaitingConsult ||
			!!item.pendingAdmissionId ||
			isRunnableQueueItem(item)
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

/** A failed attempt restores the same queue ID as a newer incarnation. */
export function recoverQueuedItem(item: QueuedItem, existing?: QueuedItem): QueuedItem {
	return {
		...item,
		dispatchRecoveryGeneration: Math.max(
			(item.dispatchRecoveryGeneration ?? 0) + 1,
			existing?.dispatchRecoveryGeneration ?? 0
		),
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
 * 1. **The tab is released** - unless the failure was a collision (below).
 *    Dispatch marked it busy; nothing is running.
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
 * `collision` is a spawn the main process refused because a process still
 * owns the tab's key ("Agent process already running"). That is transient and
 * self-correcting, so the item comes back runnable and the exit listener sends
 * it once the old process is gone. The tab is NOT released: something IS
 * it once the old process is gone, bounded by {@link noteSpawnCollision} since
 * an old process that never releases its key would otherwise collide forever
 * (the caller passes `collision: false` past the cap). The tab is NOT released:
 * something IS running on it, and only the exit handler removes that process
 * entry, so its exit always arrives to settle the tab. Releasing it painted a
 * live turn as "Ready" and told the queue the tab was free - the same rule the
 * composer path follows (`useInputProcessing`). Any OTHER failure would fail
 * again the same way on the next tick, so the item comes back `paused`: still
 * there, still editable, still one click from Force Send, but not spinning the
 * queue against a wall.
 *
 * `translationHold` says the failure was a context translation that needs the
 * user's review. The restored item carries it (the card's Review Translation
 * button, `queue list`); any other failure clears a hold an earlier attempt left.
 *
 * `waitForConnection` is a dispatch the web-desktop bridge refused locally while
 * it reconnects (`isBridgeNotSentError`): the host never received it. The tab is
 * released (nothing runs) and the item comes back `waitingForConnection`, not
 * paused: the reconnect reconcile releases it and the queue drains it then.
 */
export function applyQueuedItemDispatchFailure(
	session: Session,
	item: QueuedItem,
	opts: {
		collision: boolean;
		translationHold?: QueuedTranslationHold;
		waitForConnection?: boolean;
	}
): Session {
	const released = stripQueuedItemCard(
		opts.collision ? session : applyQueuedItemRelease(session, item.tabId),
		item.id
	);

	// A message that @mentions another agent placed a consult hold when it
	// dispatched. Its turn never started, so that hold has nothing to finish -
	// and the restored item places a fresh one when it dispatches again.
	const queue = item.crossAgentMention
		? dropConsultHold(released.executionQueue ?? [], item.tabId)
		: (released.executionQueue ?? []);
	const existing = queue.find((queued) => queued.id === item.id);
	const held = withTranslationHold(item, opts.translationHold);
	const restored = recoverQueuedItem(
		opts.collision
			? held
			: opts.waitForConnection
				? { ...held, waitingForConnection: true }
				: { ...held, paused: true },
		existing
	);
	const executionQueue = existing
		? queue.map((i) => (i.id === item.id ? restored : i))
		: [restored, ...queue];

	return { ...released, executionQueue };
}

/** `item` with `hold` as its translation hold, or with none. */
function withTranslationHold(item: QueuedItem, hold?: QueuedTranslationHold): QueuedItem {
	const { translationHold: _previous, ...rest } = item;
	return hold ? { ...rest, translationHold: hold } : rest;
}

/**
 * The queue once a context translation to `provider` committed for `tabIds`: the
 * messages that translation held run again. The review was the user's go-ahead,
 * so each comes back un-paused and the queue drains it.
 */
export function releaseTranslationHolds(
	queue: QueuedItem[],
	tabIds: ReadonlySet<string>,
	provider: ToolType
): QueuedItem[] {
	if (!queue.some((item) => item.translationHold && tabIds.has(item.tabId))) return queue;
	return queue.map((item) =>
		item.translationHold?.provider === provider && tabIds.has(item.tabId)
			? { ...withTranslationHold(item), paused: false }
			: item
	);
}

/**
 * A dequeued item `processQueuedItem` refused because the tab it names is gone.
 *
 * The dispatcher resolved that dead tabId onto the agent's ACTIVE tab (the
 * fallback in `resolveQueuedItemTarget`) and marked THAT tab running, card
 * included, before `processQueuedItem` declined to run it there. Release that
 * tab (`ownerTabId`, see `queuedItemOwnerTabId`) and take its card back.
 * Forcing only the agent idle left that tab pulsing forever over a message no
 * model saw, and read "Ready" while another tab was still mid-turn. The caller
 * passes `undefined` when a live turn owns the tab (a read-only or
 * forced-parallel item can land beside one): then only the card goes. The item
 * is not re-queued: it would resolve onto the same wrong tab again.
 */
export function applyQueuedItemAbort(
	session: Session,
	item: QueuedItem,
	ownerTabId: string | undefined
): Session {
	return stripQueuedItemCard(
		ownerTabId ? applyQueuedItemRelease(session, ownerTabId) : session,
		item.id
	);
}

/**
 * The tab a dequeue marked running for `item`: the one holding its card, found
 * by `queuedItemId` because the active tab can change between the dequeue and
 * the dispatch. A command item writes no card, so it falls back to resolving
 * the target again.
 */
export function queuedItemOwnerTabId(session: Session, item: QueuedItem): string | undefined {
	const holdsCard = (tab: { logs: LogEntry[] }) =>
		tab.logs.some((log) => log.queuedItemId === item.id);
	return (
		session.aiTabs.find(holdsCard)?.id ??
		session.orphanedThinkingTabs?.find(holdsCard)?.id ??
		resolveQueuedItemTarget(session, item)?.tabId
	);
}

/**
 * Remove the transcript card a dispatch wrote for `itemId`, wherever it landed.
 * Matched by `queuedItemId`, never by text, so an identical message the user
 * genuinely sent earlier is untouched.
 */
function stripQueuedItemCard(session: Session, itemId: string): Session {
	const stripCard = <T extends { id: string; logs: LogEntry[] }>(tab: T): T =>
		tab.logs.some((log) => log.queuedItemId === itemId)
			? { ...tab, logs: tab.logs.filter((log) => log.queuedItemId !== itemId) }
			: tab;
	const orphans = session.orphanedThinkingTabs?.map(stripCard);
	return {
		...session,
		aiTabs: session.aiTabs.map(stripCard),
		...(orphans && { orphanedThinkingTabs: orphans }),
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
 * unchanged (same reference). Pending admission holds cannot move or be crossed
 * by work on their tab: reordering must not let that work bypass the hold.
 */
export function reorderQueueItem(
	queue: QueuedItem[],
	fromIndex: number,
	toIndex: number,
	tabId?: string
): QueuedItem[] {
	const inScope = tabId ? (item: QueuedItem) => item.tabId === tabId : undefined;
	const scoped = inScope ? queue.filter(inScope) : queue;
	const moved = scoped[fromIndex];
	if (!moved || toIndex < 0 || toIndex >= scoped.length) return queue;
	// A pending admission hold neither moves nor is crossed by work on its tab.
	const crossed = scoped.slice(Math.min(fromIndex, toIndex), Math.max(fromIndex, toIndex) + 1);
	if (crossed.some((item) => item.pendingAdmissionId && item.tabId === moved.tabId)) return queue;
	return moveQueueEntry(queue, fromIndex, toIndex, inScope) as QueuedItem[];
}

/**
 * Whether a queued item can take part in a merge. Only plain messages qualify:
 * a command has no prompt body to join, a leading-`@mention` message is
 * answered by another agent rather than this one, and a consult hold is a turn
 * already underway.
 */
function isMergeableQueueItem(item: QueuedItem): boolean {
	return (
		item.type === 'message' &&
		!item.crossAgentOnly &&
		!item.awaitingConsult &&
		!item.pendingAdmissionId
	);
}

/**
 * The item a "merge into the message above" would fold `itemId` into: the
 * nearest EARLIER item for the same tab, since that is the card drawn directly
 * above it in the tab's queue. Null when there is none, or when either side is
 * not a plain message (see {@link isMergeableQueueItem}). The rule itself is
 * `findQueueMergeTarget`, which a headless host's queue uses too.
 */
export function findQueuedMergeTarget(queue: QueuedItem[], itemId: string): QueuedItem | null {
	return findQueueMergeTarget(queue, itemId, isMergeableQueueItem);
}

/**
 * Fold queued message `itemId` into the message above it (see
 * {@link findQueuedMergeTarget}) and return the resulting queue. The target
 * keeps its id, place, hold state, and frozen model/effort, since it is the
 * turn that runs first; the merged item's text is appended after a blank line
 * and its images after the target's. A mention in either message survives, as
 * dispatch re-plans the consult from the merged text. Returns null when the item
 * cannot be merged.
 */
export function mergeQueuedItemIntoPrevious(
	queue: QueuedItem[],
	itemId: string
): { queue: QueuedItem[]; targetId: string } | null {
	const target = findQueuedMergeTarget(queue, itemId);
	const item = queue.find((i) => i.id === itemId);
	if (!target || !item) return null;
	const text = joinMergedQueueText(target.text, item.text);
	const images = joinMergedQueueImages(target.images, item.images);
	const merged: QueuedItem = {
		...target,
		// Combining queued data cannot promote automatic/unknown work to a human turn.
		querySource: target.querySource === 'user' ? item.querySource : target.querySource,
		text,
		images,
		crossAgentMention: target.crossAgentMention || item.crossAgentMention || undefined,
		mentionRouting: target.mentionRouting ?? item.mentionRouting,
	};
	// One of the user's messages in the mix makes the whole of it the user's.
	if (!item.autoDrive) delete merged.autoDrive;
	return {
		queue: queue.filter((i) => i.id !== itemId).map((i) => (i.id === target.id ? merged : i)),
		targetId: target.id,
	};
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
	// No id for a message that is not in the queue yet (the composer's Send menu).
	item: Pick<QueuedItem, 'tabId'> & Partial<Pick<QueuedItem, 'id'>>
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
	| 'pending-admission'
	| 'no-target-tab'
	| 'target-tab-busy'
	| 'needs-forced-parallel'
	| 'awaiting-consult'
	| 'translation-review';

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
 *
 * An item held for a context translation review (`translationHold`) is not: every send of it
 * passes the same translation gate, so a forced send fails exactly as the held one did. Sending
 * it WITHOUT the translated context would start the tab over on the new provider, which is
 * Switch Without Conversion, not Force Send. Review Translation is its way out.
 */
export function getForceSendEligibility(
	session: Session,
	item: Pick<
		QueuedItem,
		'id' | 'tabId' | 'awaitingConsult' | 'pendingAdmissionId' | 'translationHold'
	>,
	opts: { forcedParallelEnabled: boolean }
): ForceSendEligibility {
	const busy = getQueueBusyContext(session, item);
	const requiresParallel = busy.otherBusyTabs.length > 0;
	// A consult hold has nothing to send yet: its text is the reply, which has not
	// arrived. Forcing it would hand the agent an empty continuation.
	const blockedReason: ForceSendBlockedReason | undefined = item.pendingAdmissionId
		? 'pending-admission'
		: item.awaitingConsult
			? 'awaiting-consult'
			: item.translationHold
				? 'translation-review'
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
 * "Force Send" there reads as a control that refuses to work. A message held for
 * a translation review has its own control on the card (Review Translation), and
 * a Force Send beside it could only fail the same way. Only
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
		eligibility.blockedReason !== 'awaiting-consult' &&
		eligibility.blockedReason !== 'pending-admission' &&
		eligibility.blockedReason !== 'translation-review'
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
		case 'pending-admission':
			return 'Waiting for supervision admission';
		case 'target-tab-busy':
			return 'This tab is already working - the message runs when the current turn finishes';
		case 'needs-forced-parallel':
			return 'Another tab in this agent is working. Forced Parallel Execution is off - click to turn it on in Settings.';
		case 'no-target-tab':
			return 'This message has no tab left to run on';
		case 'awaiting-consult':
			return 'Waiting for the consulted agent to reply - this runs as soon as it does';
		case 'translation-review':
			return 'This message waits on a context translation review - Review Translation sends it';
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

/** Why a queued message cannot be steered into the running turn right now. */
export type SteerBlockedReason =
	| 'pending-admission'
	| 'no-target-tab'
	| 'tab-not-working'
	| 'not-claude'
	| 'provider-mismatch'
	| 'grok-no-input-op'
	| 'codex-exec'
	| 'api-token-source'
	| 'nothing-to-type'
	| 'has-images'
	| 'awaiting-consult'
	| 'cross-agent-mention'
	| 'has-agent-context'
	| 'too-long'
	| 'paused'
	| 'waiting-for-connection'
	| 'native-local-only'
	| 'maestro-p-outdated'
	| 'steer-in-flight'
	| 'tui-command-prefix'
	| 'read-only'
	| 'dispatch-callback';

export interface SteerEligibility {
	canSteer: boolean;
	blockedReason?: SteerBlockedReason;
}

function findQueueTargetTab(session: Session, tabId: string): AITab | undefined {
	return (
		session.aiTabs?.find((tab) => tab.id === tabId) ??
		session.orphanedThinkingTabs?.find((tab) => tab.id === tabId)
	);
}

/**
 * Whether `item` would run read-only if dispatched now. Mirrors the dispatch rule
 * in agentStore.processQueuedItem: the item's own flag, or the target tab's
 * current read-only setting.
 */
function queuedItemWantsReadOnly(
	session: Session,
	tabId: string,
	item: Pick<QueuedItem, 'readOnlyMode' | 'turnReadOnly'>
): boolean {
	return queuedItemRunsReadOnly(item, findQueueTargetTab(session, tabId));
}

/**
 * Whether the turn running on `tabId` is KNOWN to be read-only, read from the
 * user entry that started it (stamped `readOnly` at send). Unknown counts as not
 * read-only: the cost is a Steer button that is not offered, never a message run
 * with more access than the user gave it.
 */
function runningTurnIsReadOnly(session: Session, tabId: string): boolean {
	const logs = findQueueTargetTab(session, tabId)?.logs ?? [];
	for (let i = logs.length - 1; i >= 0; i -= 1) {
		if (logs[i].source === 'user') return logs[i].readOnly === true;
	}
	return false;
}

/**
 * Whether the agent's SSH remote runs a maestro-p too old to relay a steer, as
 * the most recent spawn recorded it. Read only while the agent runs on that remote:
 * a hosted agent (judged through `hostRunView`, which drops the SSH fields) or one
 * moved back to this machine keeps a stale record until its next spawn rewrites it,
 * and that record says nothing about where its turns run now.
 */
export function remoteMaestroPCannotSteer(
	session: Pick<Session, 'claudeInteractive' | 'sshRemoteId' | 'sessionSshRemoteConfig'>
): boolean {
	return (
		session.claudeInteractive?.steeringUnavailable === 'maestro-p-outdated' &&
		isSessionRemote(session)
	);
}

/**
 * Whether a queued message can be STEERED into the turn already running on its
 * tab, rather than waiting for that turn to finish.
 *
 * The inverse of {@link getForceSendEligibility} on the one condition that
 * matters: Force Send needs the target tab IDLE (a tab runs one turn at a time),
 * while steering needs it BUSY, because there has to be a turn in flight to steer.
 * The two are mutually exclusive by construction, which is what lets a queued card
 * offer exactly one of them.
 *
 * Only a Claude turn on the INTERACTIVE token source can be steered, and that is a
 * hard physical limit rather than a policy: `claude --print` closes stdin and holds
 * no writable PTY for the length of the turn, so there is nothing to type into.
 * See src/shared/chatSteering.ts. The one other steerable provider is a Codex agent
 * opted into the app-server transport (`turn/steer`); see
 * docs/agent-guides/CODEX-APP-SERVER.md.
 *
 * A Grok turn is never steerable, on either of its routes: the native headless
 * route has no input channel into a running turn, and the negotiated ACP route
 * advertises no in-progress input operation (`GROK_ACP_PORT_SUPPORT.steering` and
 * `grokSteeringAvailability()` in src/shared/maestro-lib/grok/route.ts, which main
 * answers every Grok steer from). Checked first so every Grok agent names the
 * provider gap, the one that holds wherever it runs.
 *
 * Where the agent runs does not change the answer: a Claude TUI turn on an SSH
 * remote steers through the remote's own maestro-p (see `sendRemoteSteeringRequest`
 * in src/main/process-manager/steering-client.ts), so local, SSH and hosted agents
 * get the same reasons. The remote facts that can stop it are recorded by the
 * spawn (`claudeInteractive.steeringUnavailable`) or are the transport's own
 * limit (`native-local-only`).
 *
 * `dynamic` mode is the interesting case and the reason this reads
 * `session.claudeInteractive.mode` rather than the configured token mode. A dynamic
 * agent starts interactive and falls back to API when usage crosses the limit
 * threshold, so the CONFIGURED value cannot say which shape the turn in flight
 * actually has - only the RESOLVED value can, and the spawner writes it there after
 * every spawn. Two limits on that, both deliberate rather than overlooked: it is
 * recorded per AGENT, so with two tabs spawned in different modes it describes the
 * most recent spawn; and it is absent until an agent has spawned at least once.
 *
 * Neither is worth guessing around, because this predicate decides whether to SHOW
 * a control, and the truth is established at the moment it is used: maestro-p opens
 * a steering channel only for an interactive turn, so a steer against a turn
 * that is really on API finds nothing listening and comes back `refused` with
 * `not-running`, leaving the message queued. Being wrong here costs a button that
 * declines with a reason; being wrong the other way hides a working feature.
 */
export function getSteerEligibility(
	agent: Session,
	item: Pick<
		QueuedItem,
		| 'tabId'
		| 'turnSettings'
		| 'text'
		| 'images'
		| 'awaitingConsult'
		| 'crossAgentMention'
		| 'agentContext'
		| 'agentNotes'
		| 'paused'
		| 'waitingForConnection'
		| 'pendingAdmissionId'
		| 'readOnlyMode'
		| 'dispatchCallback'
		| 'hostQueued'
	> &
		Partial<Pick<QueuedItem, 'id'>>
): SteerEligibility {
	// A hosted agent's message waits on its host, which runs the turn on its own machine: it is
	// judged as the host judges it, not as an SSH agent's.
	let session = item.hostQueued ? hostRunView(agent) : agent;
	if (item.pendingAdmissionId) return { canSteer: false, blockedReason: 'pending-admission' };
	const target = resolveQueuedItemTarget(session, item);
	if (!target) {
		return { canSteer: false, blockedReason: 'no-target-tab' };
	}
	// A dispatch callback is another agent reporting back. Steering TYPES text
	// into the running turn as if the user wrote it, so the report (and the
	// untrusted output fenced inside it) would land mid-thread in a turn about
	// something else. It waits and runs as its own turn when the tab is idle,
	// which is the delivery dispatch callbacks were built around.
	if (item.dispatchCallback) return { canSteer: false, blockedReason: 'dispatch-callback' };
	// Busy-ness comes from the SAME helper Force Send reads, so the two controls
	// cannot disagree about whether a tab is mid-turn - which would let a card offer
	// both, or neither.
	if (!getQueueBusyContext(session, item).targetTabBusy) {
		return { canSteer: false, blockedReason: 'tab-not-working' };
	}
	const runningTab = findQueueTargetTab(session, target.tabId);
	const provider = resolveTurnProvider(runningTab, session);
	if (item.turnSettings?.provider && item.turnSettings.provider !== provider)
		return { canSteer: false, blockedReason: 'provider-mismatch' };
	const runningClaudeMode = session.claudeInteractive?.mode;
	session = projectTabProvider(session, runningTab, resolveTurnProvider(runningTab, session)).agent;
	if (session.toolType === 'grok') {
		// Same answer main gives (refused, `this turn is not steerable - ...`), so the
		// control is never offered for a steer the active transport would refuse. A
		// port that grows a steering operation must change this in the same change.
		return { canSteer: false, blockedReason: 'grok-no-input-op' };
	}
	const claudeTuiActive =
		session.toolType === 'claude-code' && session.claudeInteractive?.mode === 'interactive';
	const nativeSteering =
		!claudeTuiActive &&
		session.harnessControlMode === 'native' &&
		supportsNativeSteering(session.toolType);
	if (nativeSteering) {
		// LOCKED (parity F2): native control never starts a turn over SSH (handle-spawn
		// refuses the spawn: "Native ACP control is currently local-only"), so there is
		// no remote turn for its adapter's in-turn channel to reach. Named as the
		// transport's limit, which the agent settings can change, not as a mode rule.
		if (isSessionRemote(session)) return { canSteer: false, blockedReason: 'native-local-only' };
	} else if (session.toolType === 'codex') {
		if (runningTab?.turnCodexTransport !== 'app-server') {
			return { canSteer: false, blockedReason: 'codex-exec' };
		}
	} else if (session.toolType !== 'claude-code') {
		return { canSteer: false, blockedReason: 'not-claude' };
	} else if (runningClaudeMode !== 'interactive') {
		return { canSteer: false, blockedReason: 'api-token-source' };
	} else if (remoteMaestroPCannotSteer(session)) {
		// A Claude TUI steers wherever it runs: on an SSH remote the spawn names a
		// socket there and main relays the steer through the remote's own maestro-p.
		// The one remote fact that stops it is a maestro-p too old to relay, which the
		// spawn records, so the control declines before anyone clicks.
		return { canSteer: false, blockedReason: 'maestro-p-outdated' };
	}
	// Steering TYPES text into the composer, so an item with nothing to type has
	// nothing to steer with.
	if (!item.text?.trim()) return { canSteer: false, blockedReason: 'nothing-to-type' };
	// A paused item is held on purpose: by the user, or by the steer path itself
	// after an unconfirmed delivery (where steering it again types it twice). The
	// card's play button is the way out, not Steer.
	if (item.paused) return { canSteer: false, blockedReason: 'paused' };
	// Steering a Claude turn TYPES into its TUI, where a leading `/` opens the
	// slash-command menu (Enter would run `/clear` or `/compact` mid-turn) and a
	// leading `!` switches the editor to bash mode. Neither is the message the user
	// queued, so it waits and dispatches normally. Codex receives `turn/steer` as
	// plain input, so it is unaffected.
	if (session.toolType === 'claude-code' && !nativeSteering && readsAsTuiCommand(item.text)) {
		return { canSteer: false, blockedReason: 'tui-command-prefix' };
	}
	if (item.waitingForConnection) {
		return { canSteer: false, blockedReason: 'waiting-for-connection' };
	}
	// Steering types into a process spawned with the permissions of the turn
	// ALREADY running; nothing re-applies the queued message's own. A read-only
	// message dispatched normally spawns read-only, so steering it into a turn
	// that started with full access would run it with access the user took away.
	// Allowed only when the running turn is known to be read-only too.
	if (
		queuedItemWantsReadOnly(session, target.tabId, item) &&
		!runningTurnIsReadOnly(session, target.tabId)
	) {
		return { canSteer: false, blockedReason: 'read-only' };
	}
	// An item carrying images cannot be steered without LOSING them. Images reach a
	// maestro-p turn as `@/path` mentions translated from a stream-json envelope on
	// stdin (see stream-json-input.ts), and stdin is long closed by the time a turn is
	// running - there is no way to attach a file to a turn already in flight. Typing
	// the text alone would silently discard what the user attached, so the item stays
	// queued and sends intact when the turn ends.
	if (item.images?.length) return { canSteer: false, blockedReason: 'has-images' };
	// The three below are items whose dispatch does MORE than send their text, so
	// typing the text into the running turn would quietly drop the rest. A consult
	// hold has nothing to type yet: its text is a placeholder until the reply lands.
	if (item.awaitingConsult) return { canSteer: false, blockedReason: 'awaiting-consult' };
	// A queued `@mention` fires its consult when processQueuedItem dispatches it.
	// Steering bypasses that path, so the mention would reach claude as plain text
	// and the mentioned agent would never be asked.
	if (item.crossAgentMention) return { canSteer: false, blockedReason: 'cross-agent-mention' };
	// A released hold carries the consult's replies in agentContext, which only the
	// spawn prepends. Typing the visible text alone would lose the replies.
	if (item.agentContext || item.agentNotes) {
		return { canSteer: false, blockedReason: 'has-agent-context' };
	}
	// Over the per-frame cap maestro-p accepts; it would be refused, so it waits and
	// sends normally instead. Same predicate as the client and server.
	if (steeringTextTooLong(item.text)) return { canSteer: false, blockedReason: 'too-long' };
	return { canSteer: true };
}

/**
 * Whether a Steer control should be RENDERED at all, given its eligibility.
 *
 * Same split as {@link shouldOfferForceSend}, for the same reason: a blocked
 * reason the user cannot act on from a queued card hides the control rather than
 * dimming it. A tab that is not working has no turn to steer (and will start this
 * very message shortly), a non-Claude agent can never steer, a Codex agent on
 * `codex exec` cannot be reached mid-turn, and an API-source turn has no PTY. A
 * dimmed button whose tooltip amounts to "not right now" is a dead control.
 *
 * `has-images` is the one exception, and it stays visible (dimmed): it is the
 * only reason that leaves a card looking exactly like a steerable one, so a
 * hidden button reads as a bug, and it has a remedy on the card itself (Edit, to
 * drop the image). It is checked after every agent- and turn-level reason in
 * {@link getSteerEligibility}, so the dimmed button appears only where removing
 * the image is all that stands between the user and a steer.
 */
export function shouldOfferSteer(eligibility: SteerEligibility | null | undefined): boolean {
	if (!eligibility) return false;
	return eligibility.canSteer || eligibility.blockedReason === 'has-images';
}

/**
 * The tooltip a Steer control shows, given its eligibility. Lives with the
 * decision, like {@link getForceSendTitle}, so a dimmed button always says why.
 */
export function getSteerTitle(eligibility: SteerEligibility): string {
	return eligibility.canSteer
		? 'Send this into the turn that is running now, so the agent can change course mid-task'
		: describeSteerBlocked(eligibility.blockedReason);
}

/**
 * Why a steer was declined, as a sentence for the user. A Record rather than a
 * switch so a new {@link SteerBlockedReason} fails to compile until it is worded.
 *
 * Also the tooltip of a dimmed Steer button (see {@link getSteerTitle}). A
 * keyboard steer has no control to hide, so it has to say why nothing happened.
 */
const STEER_BLOCKED_DETAILS: Record<SteerBlockedReason, string> = {
	'pending-admission': 'The message is waiting for supervision admission.',
	'no-target-tab': 'The tab this message was queued on is gone.',
	'tab-not-working': 'No turn is running on this tab, so there is nothing to steer.',
	'not-claude': 'This provider cannot take a message while a turn is running.',
	'provider-mismatch':
		'This message was queued for another provider and must wait for its own turn.',
	'grok-no-input-op':
		'Grok offers no way to add a message to a running turn, on either of its transports.',
	'codex-exec':
		'This Codex turn has no confirmed app-server transport. Image turns and other exec fallbacks must finish before queued messages run.',
	'api-token-source':
		'This turn is running on the API token source, which takes no input until it ends.',
	'nothing-to-type': 'The message has no text to steer with.',
	'has-images':
		'Images cannot be attached to a turn that is already running. Remove the image to steer the text alone.',
	'awaiting-consult': 'The message is waiting on a consult reply.',
	'cross-agent-mention': 'An @mention only reaches the other agent on a normal send.',
	'has-agent-context': 'The message carries consult replies that only a normal send delivers.',
	'too-long': `${STEERING_TOO_LONG_DETAIL[0].toUpperCase()}${STEERING_TOO_LONG_DETAIL.slice(1)}.`,
	paused: 'The message is paused. Resume it from its queued card.',
	'waiting-for-connection': 'The message is waiting for the agent to reconnect.',
	'native-local-only':
		'Native control runs only on this machine, so it cannot run this agent over SSH. Select the current transport in the agent settings to run and steer it.',
	'maestro-p-outdated': 'Update maestro-p on this remote to steer.',
	'steer-in-flight': 'A steer for this message is already waiting for an answer.',
	'tui-command-prefix':
		'A message that starts with / or !, or is only exit or quit, would run as a command in the running turn.',
	'read-only': 'The message is read-only and the running turn is not.',
	'dispatch-callback':
		'A dispatch result runs as its own turn once this tab is idle, never inside the running one.',
};

const STEER_BLOCKED_FALLBACK = 'The running turn cannot take this message right now.';

/**
 * The sentence for one blocked reason. Takes a string because the reason crosses
 * a process boundary as one (`QueueSteerResult.blockedReason`).
 */
export function describeSteerBlocked(reason: string | undefined): string {
	return reason && Object.prototype.hasOwnProperty.call(STEER_BLOCKED_DETAILS, reason)
		? STEER_BLOCKED_DETAILS[reason as SteerBlockedReason]
		: STEER_BLOCKED_FALLBACK;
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
export function applyQueuedItemDispatch(
	session: Session,
	item: QueuedItem,
	appendUserLog = true
): Session {
	if (!session.executionQueue?.some((i) => i.id === item.id)) return session;
	const target = resolveQueuedItemTarget(session, item);
	if (!target) return session;

	const markRunning = appendUserLog ? markTabRunningQueuedItem : markTabRunningTurn;
	const aiTabs = session.aiTabs.map((tab) =>
		tab.id === target.tabId ? markRunning(tab, item, session) : tab
	);
	const orphans =
		target.location === 'orphan' && session.orphanedThinkingTabs
			? session.orphanedThinkingTabs.map((tab) =>
					tab.id === target.tabId ? markRunning(tab, item, session) : tab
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
 * busy and, when `noteText` is given, note in the transcript that the prompt
 * went back out. The auto-retry passes no note: its outage card already shows
 * every attempt, and a note per resend is the wall of frames that card replaced.
 *
 * Distinct from {@link applyQueuedItemDispatch} in two ways, both because the
 * item is not in the queue: nothing is dequeued, and no user bubble is appended
 * (the original send already wrote one - see {@link markTabRunningTurn}).
 *
 * Blocks rather than dispatching when:
 *  - the tab is gone (nothing to run on). The queue's fallback onto the ACTIVE
 *    tab does not apply: `processQueuedItem` refuses an item whose own tab is
 *    gone, so marking the active tab here left it busy with nothing behind it;
 *  - the tab is already mid-turn - a second spawn on one tab key makes the main
 *    process KILL the live one, so a replay must never race a running turn.
 *    `opts.targetBusyIsOurs` waives this when the caller itself marked the tab
 *    busy for this same turn and no process holds it (a context compaction
 *    keeps the tab busy across the summary, so the turn never reads idle);
 *  - the user has already re-sent this exact prompt, which is queued and will
 *    drain on its own.
 */
export function applyReplayDispatch(
	session: Session,
	item: QueuedItem,
	noteText?: string,
	opts: { targetBusyIsOurs?: boolean } = {}
): ReplayDispatchResult {
	const duplicate = findQueuedDuplicate(session, item);
	if (duplicate) return { session, blocked: 'already-queued' };

	const target = resolveQueuedItemTarget(session, item);
	if (!target || (item.tabId && target.tabId !== item.tabId)) {
		return { session, blocked: 'no-target-tab' };
	}

	const targetTab =
		session.aiTabs.find((t) => t.id === target.tabId) ??
		session.orphanedThinkingTabs?.find((t) => t.id === target.tabId);
	if (targetTab?.state === 'busy' && !opts.targetBusyIsOurs) {
		return { session, blocked: 'target-tab-busy' };
	}

	const note: LogEntry | undefined = noteText
		? { id: generateId(), timestamp: Date.now(), source: 'system', text: noteText }
		: undefined;
	const running = applyResendRunning(
		session,
		item,
		note ? (tab) => ({ ...tab, logs: [...tab.logs, note] }) : undefined
	);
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
