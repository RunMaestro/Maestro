/**
 * The execution queue (gap L10): one active turn per tab, later messages held in order.
 *
 * The desktop spreads these rules over `useInputProcessing` (queue or run now),
 * `exitDequeue` (what runs when a turn ends), `useQueueProcessing` (the drain and its
 * watchdog), `useInterruptHandler` (Stop with items waiting) and `agentStore.processQueuedItem`
 * (what a failed dispatch does). The TUI needs the same answers, so the decisions are pure
 * functions here and `createExecutionQueue` is the one owner of the state they act on.
 *
 * What it keeps from the desktop, rule for rule:
 *
 * - A tab runs one turn at a time. A message for a busy tab waits.
 * - A write turn waits for every other tab's turn; a read-only turn (or a forced-parallel one)
 *   waits only for its own tab. A write turn may still start beside read-only work when
 *   nothing queued or running is a writer (`canWriteBypassQueue`).
 * - Order is strict from the head: the first runnable item decides. A blocked head blocks the
 *   items behind it, except items the user has paused, which are skipped in place.
 * - A pending retry on a tab holds that tab's queue (Agent Resilience). One on a provider wall
 *   holds the agent's other tabs too; one that never reached the provider lets them go on.
 * - An Auto Run holds its agent's working tree: a write turn waits for the run to end.
 * - A dispatch that fails never loses the prompt. The item keeps its place. A collision (the
 *   tab's previous process has not gone) stays runnable and is looked at again; any other
 *   failure comes back held, so a cause that will not clear cannot spin the queue.
 * - A collision is only transient while the old process is on its way out. Each one is counted
 *   and waited out with a doubling back-off, and the one that reaches
 *   `COLLISION_MAX_ATTEMPTS` holds the item with its error like any other failure
 *   (`noteSpawnCollision` and `SPAWN_COLLISION_MAX_ATTEMPTS` in the desktop).
 *
 * Where it departs, on purpose:
 *
 * - Stop does not start the next item by itself. The desktop dispatches the next item the
 *   moment the signal is sent, races the dying process, takes the collision, and relies on a
 *   second drain from the exit listener. Here the queue owns the process, so the next item
 *   starts when the interrupted turn has actually ended. The result is the same; the collision
 *   path is not part of Stop.
 * - Every trigger is an edge the queue sees (a turn ends, an item is submitted, resumed or
 *   removed), so the desktop's poll for a stalled queue is only needed after a collision, where
 *   it is the item's own recheck timer.
 * - No transcript or busy state lives here. The queue says what ran when; the runtime writes
 *   the records.
 */

import type { RetryHoldScope } from '../../retryClassification';
import { logger } from '../host';

/** What the queue reads of an item. The runtime's own item shape extends it. */
export interface QueueItem {
	id: string;
	/** The tab the turn runs on. */
	tabId: string;
	/** The turn will not write: it may run beside other tabs' turns. */
	readOnly?: boolean;
	/** The person asked for it to run beside other tabs' turns. */
	forceParallel?: boolean;
	/** Held by the person (or by a failed dispatch): kept in place, never dispatched. */
	paused?: boolean;
}

/** A turn the queue started. */
export interface QueuedTurnHandle {
	/** Settles when the turn has ended, however it ended. It should not reject; if it does, the turn is over. */
	done: Promise<unknown>;
	/** Stop the turn the way the Stop button does. */
	interrupt(): void;
}

/**
 * `start` throws this when the tab's previous process still owns the tab. It is a timing
 * collision, not a verdict on the item: the item stays runnable and is tried again, up to
 * `COLLISION_MAX_ATTEMPTS` times.
 */
export class TurnCollisionError extends Error {
	constructor(message = 'A turn is already running on this tab') {
		super(message);
		this.name = 'TurnCollisionError';
	}
}

export type QueueEvent<T extends QueueItem> =
	/** The item is waiting. `position` counts from the head of the queue. */
	| { type: 'queued'; item: T; position: number }
	/** The item's turn started. `direct` is true when it never waited. */
	| { type: 'started'; item: T; direct: boolean }
	| { type: 'ended'; item: T }
	/**
	 * `start` threw. `held` is true when the item came back paused: any failure but a collision,
	 * and the collision that reached the cap.
	 */
	| { type: 'dispatch-failed'; item: T; error: Error; held: boolean }
	| { type: 'removed'; item: T }
	/** A pause, a resume, or a merge into it changed the item. */
	| { type: 'updated'; item: T };

export interface ExecutionQueueOptions<T extends QueueItem> {
	/** Start the item's turn. Throw (reject) when it cannot start; see `TurnCollisionError`. */
	start(item: T): Promise<QueuedTurnHandle>;
	/** Does this tab have a retry counting down? A tab in a retry holds its queue. */
	isRetryHeld?(tabId: string): boolean;
	/**
	 * The automatic retry of a failed turn that holds this tab, and how far it holds the queue:
	 * `agent` for a provider wall (this tab's retry, or another tab's that holds every tab), `tab`
	 * when only this tab waits. It holds as `isRetryHeld` does; besides, a `tab` hold lets the other
	 * tabs' messages pass it, and a message it holds is never a hand-over.
	 */
	retryScope?(tabId: string): RetryHoldScope | undefined;
	/**
	 * An Auto Run holds the agent's working tree (AE17): a turn that would write waits until it
	 * ends, and a read-only or forced-parallel one still runs. The owner calls `drain()` when the
	 * hold clears.
	 */
	holdsTree?(): boolean;
	/**
	 * Nothing starts at all, whatever its mode: the host is handing its data directory to the
	 * desktop, which runs what waits here. The owner calls `drain()` when the hold clears.
	 */
	holdsAll?(): boolean;
	onEvent?(event: QueueEvent<T>): void;
	/**
	 * How long to wait before trying again after an item's first collision. Each further
	 * collision of the same item doubles it. Default 1000.
	 */
	recheckMs?: number;
	/** Test seam for the recheck timer. Returns its canceller. */
	schedule?(run: () => void, ms: number): () => void;
	/** Test seam for the clock the hand-over reads (`handOver()`). Default `Date.now`. */
	now?(): number;
}

/** A turn that is running, as the decisions see it. */
export interface BusyTurn {
	tabId: string;
	readOnly?: boolean;
}

export interface QueueView<T extends QueueItem> {
	/** Turns running or starting. */
	busy: readonly BusyTurn[];
	/** Items waiting, in order, held ones included. */
	queued: readonly T[];
	isRetryHeld?(tabId: string): boolean;
	/** `ExecutionQueueOptions.retryScope`. */
	retryScope?(tabId: string): RetryHoldScope | undefined;
	/** An Auto Run holds the working tree. */
	holdsTree?: boolean;
	/** `ExecutionQueueOptions.holdsAll`. */
	holdsAll?: boolean;
}

/** Does something hold this tab: a retry, or its own hold (a synopsis on its session)? */
function tabHeld<T extends QueueItem>(tabId: string, view: QueueView<T>): boolean {
	return view.retryScope?.(tabId) !== undefined || view.isRetryHeld?.(tabId) === true;
}

/** The first item that would run, skipping held ones and those only their own tab's retry holds. */
function headOf<T extends QueueItem>(view: QueueView<T>): T | undefined {
	return view.queued.find((item) => isRunnable(item) && view.retryScope?.(item.tabId) !== 'tab');
}

/** A turn the working-tree hold keeps back: it would write, and nobody forced it past the run. */
function blockedByTreeHold(item: QueueItem, view: { holdsTree?: boolean }): boolean {
	return view.holdsTree === true && !item.readOnly && !item.forceParallel;
}

/**
 * The longest a waiting message counts as a hand-over (`handOverItem()`): the tab's own hold (a
 * History synopsis, its last process exiting) normally ends in seconds. Past it the message is
 * drawn queued, and a Stop armed for it is let go, so a hold that never ends cannot keep a tab
 * reading busy or kill a turn that starts much later.
 */
export const HAND_OVER_MAX_MS = 30_000;

/** The first back-off after a collision; it doubles per collision of the same item (1 s, 2 s, 4 s, ...). */
export const DEFAULT_COLLISION_RECHECK_MS = 1000;

/**
 * How many collisions an item may hit before it is treated as a real failure and held. An old
 * process that never lets go of the tab would otherwise be retried for ever.
 */
export const COLLISION_MAX_ATTEMPTS = 6;

/** Appended to the collision's message when the item is held, as the desktop's error frame says it. */
export const COLLISION_HELD_NOTE = 'The message is held in the queue.';

/** The wait after an item's `count`th collision. */
export function collisionBackoffMs(
	count: number,
	baseMs: number = DEFAULT_COLLISION_RECHECK_MS
): number {
	return baseMs * 2 ** (count - 1);
}

/** An item that dispatch may take: the person has not paused it. */
export function isRunnable(item: QueueItem): boolean {
	return !item.paused;
}

/**
 * The item a "merge into the message above" folds `itemId` into: the nearest EARLIER item for
 * the same tab, since that is the card drawn directly above it in the tab's queue. Null when
 * there is none, or when either side cannot merge (`isMergeable`). The desktop's queued card,
 * its Execution Queue, and a headless host's queue all use this rule.
 */
export function findQueueMergeTarget<T extends Pick<QueueItem, 'id' | 'tabId'>>(
	queue: readonly T[],
	itemId: string,
	isMergeable: (item: T) => boolean = () => true
): T | null {
	const index = queue.findIndex((candidate) => candidate.id === itemId);
	if (index <= 0) return null;
	const item = queue[index];
	if (!isMergeable(item)) return null;
	for (let i = index - 1; i >= 0; i--) {
		if (queue[i].tabId !== item.tabId) continue;
		return isMergeable(queue[i]) ? queue[i] : null;
	}
	return null;
}

/**
 * `queue` with one item moved, the queued card's drag (Array.splice semantics: take it out at
 * `fromIndex`, put it back at `toIndex`). With `inScope`, both indices address only the items it
 * accepts (one tab's cards, as the tab's list draws them): those are reordered among themselves
 * and written back into the slots they held, so every other item keeps its absolute place.
 * Out-of-range and no-op moves return `queue` itself (same reference). The desktop queue, its
 * Execution Queue, and a headless host's queue all move by this rule.
 */
export function moveQueueEntry<T>(
	queue: readonly T[],
	fromIndex: number,
	toIndex: number,
	inScope?: (item: T) => boolean
): readonly T[] {
	const slots: number[] = [];
	queue.forEach((item, index) => {
		if (!inScope || inScope(item)) slots.push(index);
	});
	const len = slots.length;
	if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= len || toIndex < 0 || toIndex >= len) {
		return queue;
	}
	const scoped = slots.map((slot) => queue[slot]);
	const [moved] = scoped.splice(fromIndex, 1);
	scoped.splice(toIndex, 0, moved);
	const next = [...queue];
	slots.forEach((slot, index) => {
		next[slot] = scoped[index];
	});
	return next;
}

/**
 * The text of two merged messages: exactly one blank line between them, so the second reads as
 * its own paragraph. Trailing whitespace of the first and leading blank lines of the second are
 * dropped (the second's own indentation is kept); an empty side is left out.
 */
export function joinMergedQueueText(upper: string | undefined, lower: string | undefined): string {
	return [upper?.replace(/\s+$/, ''), lower?.replace(/^(\s*\n)+/, '')]
		.filter((text) => text && text.trim())
		.join('\n\n');
}

/**
 * The images of two merged messages: the upper message's, then the lower's, in attachment order.
 * `undefined` when neither carries any, so a merged text-only message stays text-only.
 */
export function joinMergedQueueImages(
	upper: readonly string[] | undefined,
	lower: readonly string[] | undefined
): string[] | undefined {
	const images = [...(upper ?? []), ...(lower ?? [])];
	return images.length > 0 ? images : undefined;
}

/**
 * A write turn may start beside running work only when all of that work, and everything
 * waiting, is read-only: no two writers share a working directory.
 */
function canWriteBypassQueue<T extends QueueItem>(item: T, view: QueueView<T>): boolean {
	if (item.readOnly) return false;
	if (view.busy.length === 0) return false;
	return view.busy.every((turn) => turn.readOnly === true) && view.queued.every((q) => q.readOnly);
}

/**
 * Run a new message now, or queue it? The composer's rule (`useInputProcessing`), minus the
 * bridge-connection hold, which the TUI does not have. The Auto Run hold arrives as `holdsTree`.
 */
export function decideSubmit<T extends QueueItem>(item: T, view: QueueView<T>): 'run' | 'queue' {
	// Queue Held: a message submitted paused waits, even on an idle tab, until someone resumes it.
	if (item.paused || view.holdsAll) return 'queue';
	// A retry counting down holds the tab even though the tab reads idle: sending now burns
	// against the same wall. This outranks force-parallel, which only skips tab serialization.
	if (tabHeld(item.tabId, view)) return 'queue';
	if (blockedByTreeHold(item, view)) return 'queue';
	const tabBusy = view.busy.some((turn) => turn.tabId === item.tabId);
	if (tabBusy) return 'queue';
	if (item.forceParallel) return 'run';
	if (headOf(view)) return 'queue';
	if (item.readOnly) return 'run';
	if (view.busy.length === 0) return 'run';
	return canWriteBypassQueue(item, view) ? 'run' : 'queue';
}

export type NextDecision<T extends QueueItem> =
	| { action: 'dispatch'; item: T }
	| { action: 'wait'; item: T }
	| { action: 'none' };

/**
 * What runs next, after a turn ends (`exitingTabId`) or anything else changed the queue
 * (`chooseNextQueuedItem` in the desktop). Strict from the head: the first runnable item is
 * the only candidate.
 */
export function chooseNext<T extends QueueItem>(
	view: QueueView<T>,
	exitingTabId?: string
): NextDecision<T> {
	const head = headOf(view);
	if (!head) return { action: 'none' };
	if (view.holdsAll) return { action: 'wait', item: head };
	// The exiting tab's retry means the provider is refusing work now; the head's own tab may
	// be in a different retry, and dispatching there would discard its prompt. A retry that never
	// reached the provider says nothing about the other tabs.
	if (exitingTabId && tabHeld(exitingTabId, view) && view.retryScope?.(exitingTabId) !== 'tab') {
		return { action: 'wait', item: head };
	}
	if (tabHeld(head.tabId, view)) return { action: 'wait', item: head };
	if (blockedByTreeHold(head, view)) return { action: 'wait', item: head };
	if (view.busy.some((turn) => turn.tabId === head.tabId)) return { action: 'wait', item: head };
	const othersBusy = view.busy.length > 0;
	if (head.forceParallel || head.readOnly || !othersBusy) return { action: 'dispatch', item: head };
	return { action: 'wait', item: head };
}

/**
 * The waiting message that waits for its own tab alone, the hand-over: the queue's next runnable
 * message while no turn of the agent runs or starts and no Auto Run holds the tree for it. Only
 * its tab's own hold keeps it (a History synopsis holds the session, the tab's last process is
 * still exiting), so it starts the moment that ends, as a local tab's next message starts in the
 * moment its turn ends. A message behind another one, or behind a turn of another tab, is not
 * one: it waits for that. Nor is one a retry holds: it waits for the provider. Undefined when no
 * message waits that way.
 */
export function handOverItem<T extends QueueItem>(view: QueueView<T>): T | undefined {
	if (view.busy.length > 0 || view.holdsAll) return undefined;
	const head = headOf(view);
	if (!head || blockedByTreeHold(head, view) || view.retryScope?.(head.tabId)) return undefined;
	return head;
}

/** The hand-over as the queue tracks it: its message, and since when it waits that way. */
export interface HandOver {
	itemId: string;
	tabId: string;
	since: number;
}

export interface ExecutionQueue<T extends QueueItem> {
	/** Run the item now or queue it, by `decideSubmit`. The turn starts asynchronously. */
	submit(item: T): { queued: boolean };
	/** The items waiting, in order. An item being started is not waiting. */
	items(): readonly T[];
	/** Every item whose turn has not started, in order: the waiting ones and those being started. */
	unstarted(): ReadonlyArray<{ item: T; starting: boolean }>;
	isTabBusy(tabId: string): boolean;
	/** The id of the item whose turn runs or starts on a tab now, or undefined when none does. */
	busyItemId(tabId: string): string | undefined;
	/** Tabs with a turn running or starting. */
	busyTabIds(): string[];
	/** Stop the running turn of a tab, or of every tab. Queued items start as the turns end. */
	interrupt(tabId?: string): void;
	/**
	 * Stop a tab's next message as it starts: the Stop of a tab that runs no turn while that
	 * message waits for the tab alone (no turn of the agent runs; a synopsis still holds the tab's
	 * session, or its last process is still exiting). A local tab already runs that message in the
	 * same moment, and Stop ends it; this one starts as it would and is stopped at once, so its
	 * transcript reads the same, and the messages behind it run as they would. Returns its id, or
	 * undefined when the tab's next message is no hand-over (`handOver()`): the tab runs a turn,
	 * another tab does, an Auto Run holds the tree, another message starts first, or the hand-over
	 * ran past `HAND_OVER_MAX_MS`. The mark is let go when the message stops being the hand-over,
	 * so a Stop never ends a turn that starts after the gap it was pressed in.
	 */
	interruptNext(tabId: string): string | undefined;
	/** The hand-over now (`handOverItem()`), or undefined: none, or it ran past `HAND_OVER_MAX_MS`. */
	handOver(): HandOver | undefined;
	/** Hold or release an item. Returns false when no waiting item has that id. */
	setPaused(id: string, paused: boolean): boolean;
	/** Take a waiting item out. Returns false when it is not waiting (it may already be running). */
	remove(id: string): boolean;
	/**
	 * Put an item that left the queue back at its head: a steer the agent never took. The head,
	 * because the person asked for it sooner than anything behind it. It runs when its tab is free,
	 * unless it comes back paused.
	 */
	returnToFront(item: T): void;
	/**
	 * Fold a waiting item into the waiting item above it on the same tab (`findQueueMergeTarget`):
	 * the queued card's Merge. `combine` builds the upper item that remains (it keeps its id and
	 * place); the lower one leaves the queue. Returns the upper item's id, or null when there is
	 * no waiting item above it to merge into.
	 */
	merge(id: string, combine: (upper: T, lower: T) => T): string | null;
	/**
	 * Rewrite a waiting item in place (the queued card's Edit). `change` builds the new item; it
	 * keeps its id and place. Returns false when no waiting item has that id.
	 */
	update(id: string, change: (item: T) => T): boolean;
	/**
	 * Move a waiting item to `toIndex` (the queued card's drag, `moveQueueEntry`). With `tabId`,
	 * the index counts only that tab's waiting items. Returns false when no waiting item has that
	 * id, or the index is out of range.
	 */
	move(id: string, toIndex: number, tabId?: string): boolean;
	/**
	 * Run a waiting item now instead of in its turn (the queued card's Force Send). Never over a
	 * turn on its own tab; beside another tab's turn it runs `forceParallel`. Never past an Auto
	 * Run's working-tree hold either, unless the item only reads or is already `forceParallel`.
	 * Returns false when no waiting item has that id, its tab is busy, or the tree hold keeps it.
	 */
	sendNow(id: string): boolean;
	/** Look at the queue again, for a hold that cleared (a retry that landed). */
	drain(): void;
	/** Resolves when no turn is running or starting. Items may still wait, held or blocked. */
	settled(): Promise<void>;
	/** Stop looking: no more dispatches, no recheck timer. Running turns are left to end. */
	dispose(): void;
}

interface Entry<T extends QueueItem> {
	item: T;
	state: 'queued' | 'starting';
	/** Stop was requested while `start` was still pending. */
	interruptRequested?: boolean;
	/**
	 * Stop was pressed in the hand-over (`interruptNext()`): the turn ends as it starts, if it
	 * starts as the same hand-over within `HAND_OVER_MAX_MS`. Let go when it stops being one.
	 */
	stopAtStart?: boolean;
}

interface ActiveTurn<T extends QueueItem> {
	item: T;
	handle: QueuedTurnHandle;
}

function asError(value: unknown): Error {
	return value instanceof Error ? value : new Error(String(value));
}

export function createExecutionQueue<T extends QueueItem>(
	options: ExecutionQueueOptions<T>
): ExecutionQueue<T> {
	const entries: Entry<T>[] = [];
	const active = new Map<string, ActiveTurn<T>>();
	const starting = new Map<string, Entry<T>>();
	const settledWaiters: Array<() => void> = [];
	const schedule =
		options.schedule ??
		((run: () => void, ms: number) => {
			const timer = setTimeout(run, ms);
			timer.unref?.();
			return () => clearTimeout(timer);
		});
	/**
	 * Collisions per waiting item: how many, and the recheck that is counting down. Timing
	 * bookkeeping for a retry in flight, so it lives beside the item, not on it.
	 */
	const collisions = new Map<string, { count: number; cancel?: () => void }>();
	let disposed = false;
	const now = options.now ?? Date.now;
	/** The hand-over (`handOverItem()`) and since when, kept up by `refreshHandOver()`. */
	let handOver: HandOver | undefined;

	// A throwing listener must not break a dispatch half way: the item would be left starting.
	const emit = (event: QueueEvent<T>): void => {
		try {
			options.onEvent?.(event);
		} catch (error) {
			logger.warn(`A queue listener threw: ${asError(error).message}`, 'ExecutionQueue');
		}
	};

	const waiting = (): T[] => entries.filter((e) => e.state === 'queued').map((e) => e.item);

	const busyTurns = (): BusyTurn[] => [
		...[...active.values()].map(({ item }) => ({ tabId: item.tabId, readOnly: item.readOnly })),
		...[...starting.values()].map(({ item }) => ({ tabId: item.tabId, readOnly: item.readOnly })),
	];

	const view = (): QueueView<T> => ({
		busy: busyTurns(),
		queued: waiting(),
		isRetryHeld: options.isRetryHeld,
		retryScope: options.retryScope,
		holdsTree: options.holdsTree?.() ?? false,
		holdsAll: options.holdsAll?.() ?? false,
	});

	const notifyIfSettled = (): void => {
		if (active.size > 0 || starting.size > 0) return;
		for (const resolve of settledWaiters.splice(0)) resolve();
	};

	/** Forget an item's collisions: it started, was held, or was removed. */
	const clearCollisions = (id: string): void => {
		collisions.get(id)?.cancel?.();
		collisions.delete(id);
	};

	/** Is `itemId` the hand-over, inside its time limit? */
	const isLiveHandOver = (itemId: string): boolean =>
		handOver?.itemId === itemId && now() - handOver.since < HAND_OVER_MAX_MS;

	/**
	 * Look at the hand-over again, after anything that can change it. A message that stops being it
	 * (it started, another one goes first, it was held or removed, a turn or the tree hold came in)
	 * loses a Stop armed for it. A change tells the listener as the item's `updated` when no event of
	 * its own does (the turn before it ended, a hold changed), so a client draws the tab as it is.
	 */
	const refreshHandOver = (): void => {
		const entry = handOver && entries.find((e) => e.item.id === handOver?.itemId);
		// A start in flight is still the hand-over: a collision puts it back in its place.
		if (entry?.state === 'starting') return;
		const next = handOverItem(view());
		if (next?.id === handOver?.itemId) return;
		if (entry) entry.stopAtStart = false;
		handOver = next ? { itemId: next.id, tabId: next.tabId, since: now() } : undefined;
		const told = next ?? entry?.item;
		if (told && !disposed) emit({ type: 'updated', item: told });
	};

	/** Is the item waiting out a collision? Only an edge that proves the old process gone skips it. */
	const coolingDown = (id: string): boolean => collisions.get(id)?.cancel !== undefined;

	/** Count a collision and start its back-off. Returns how many the item has now had. */
	const noteCollision = (id: string): number => {
		const previous = collisions.get(id);
		previous?.cancel?.();
		const count = (previous?.count ?? 0) + 1;
		const record: { count: number; cancel?: () => void } = { count };
		collisions.set(id, record);
		if (count < COLLISION_MAX_ATTEMPTS && !disposed) {
			record.cancel = schedule(
				() => {
					record.cancel = undefined;
					drain();
				},
				collisionBackoffMs(count, options.recheckMs)
			);
		}
		return count;
	};

	const dispatch = async (entry: Entry<T>, direct: boolean): Promise<void> => {
		const { item } = entry;
		entry.state = 'starting';
		starting.set(item.tabId, entry);
		// Another message starting first ends the gap of a hand-over still waiting: a Stop armed for
		// it is let go (a forced or read-only send, CodeRabbit on #2166). Its own start keeps it.
		refreshHandOver();

		let handle: QueuedTurnHandle;
		try {
			handle = await options.start(item);
		} catch (cause) {
			let error = asError(cause);
			const collided = error instanceof TurnCollisionError;
			// A collision is transient until it has happened too often: an old process that never
			// goes away is a cause that will not clear, like any other.
			const collision = collided && noteCollision(item.id) < COLLISION_MAX_ATTEMPTS;
			starting.delete(item.tabId);
			entry.state = 'queued';
			// A collision stays runnable; anything else would fail the same way next tick.
			if (!collision) {
				clearCollisions(item.id);
				entry.item = { ...item, paused: true };
				// The last collision reads like the ones before it, so say what changed.
				if (collided) error = new TurnCollisionError(`${error.message}. ${COLLISION_HELD_NOTE}`);
			}
			emit({ type: 'dispatch-failed', item: entry.item, error, held: !collision });
			if (collision) {
				// Draining now would pick the same head and collide again, in a loop. The item's
				// recheck retries it, or a turn that ends first. Back in its place, it is still the
				// hand-over, unless the queue changed while it was starting.
				refreshHandOver();
				notifyIfSettled();
			} else {
				notifyIfSettled();
				drain();
			}
			return;
		}

		clearCollisions(item.id);
		starting.delete(item.tabId);
		const index = entries.indexOf(entry);
		if (index !== -1) entries.splice(index, 1);
		active.set(item.tabId, { item, handle });
		const stopAtStart = entry.stopAtStart === true && isLiveHandOver(item.id);
		emit({ type: 'started', item, direct });
		refreshHandOver();
		if (entry.interruptRequested || stopAtStart) handle.interrupt();

		void Promise.resolve(handle.done)
			.catch(() => undefined)
			.then(() => {
				active.delete(item.tabId);
				emit({ type: 'ended', item });
				drain(item.tabId);
				notifyIfSettled();
			});
	};

	function drain(exitingTabId?: string): void {
		if (disposed) return;
		for (;;) {
			const decision = chooseNext(view(), exitingTabId);
			if (decision.action !== 'dispatch') break;
			const entry = entries.find((e) => e.item === decision.item);
			if (!entry) break;
			// The head collided a moment ago and its back-off has not run out. A turn that just
			// ended is the old process going, so that edge retries at once; any other waits for
			// the recheck, or it would dispatch into the same refusal on every change to the queue.
			if (exitingTabId === undefined && coolingDown(entry.item.id)) break;
			void dispatch(entry, false);
		}
		refreshHandOver();
	}

	return {
		submit(item) {
			if (disposed) throw new Error('The execution queue was disposed');
			const entry: Entry<T> = { item, state: 'queued' };
			const decision = decideSubmit(item, view());
			entries.push(entry);
			if (decision === 'run') {
				void dispatch(entry, true);
				return { queued: false };
			}
			emit({ type: 'queued', item, position: waiting().length - 1 });
			// A queued item can be runnable already (its blockers ended while it was decided).
			drain();
			return { queued: true };
		},

		items: waiting,

		unstarted: () =>
			entries.map((entry) => ({ item: entry.item, starting: entry.state === 'starting' })),

		isTabBusy(tabId) {
			return active.has(tabId) || starting.has(tabId);
		},

		busyItemId(tabId) {
			return active.get(tabId)?.item.id ?? starting.get(tabId)?.item.id;
		},

		busyTabIds() {
			return busyTurns().map((turn) => turn.tabId);
		},

		interrupt(tabId) {
			for (const [id, turn] of active) {
				if (tabId === undefined || id === tabId) turn.handle.interrupt();
			}
			for (const [id, entry] of starting) {
				if (tabId === undefined || id === tabId) entry.interruptRequested = true;
			}
		},

		interruptNext(tabId) {
			refreshHandOver();
			// Only the hand-over: the message that starts the moment this tab's own hold ends. One
			// that waits for anything else (another message, another tab's turn, the tree hold) is
			// left alone, as a local Stop leaves a queued message alone (U5).
			const id = handOver?.tabId === tabId ? handOver.itemId : undefined;
			const entry = id && isLiveHandOver(id) ? entries.find((e) => e.item.id === id) : undefined;
			if (!entry || entry.state !== 'queued') return undefined;
			entry.stopAtStart = true;
			return entry.item.id;
		},

		handOver() {
			return handOver && isLiveHandOver(handOver.itemId) ? { ...handOver } : undefined;
		},

		setPaused(id, paused) {
			const entry = entries.find((e) => e.state === 'queued' && e.item.id === id);
			if (!entry) return false;
			if (Boolean(entry.item.paused) === paused) return true;
			entry.item = { ...entry.item, paused };
			emit({ type: 'updated', item: entry.item });
			if (!paused) drain();
			else refreshHandOver();
			return true;
		},

		remove(id) {
			const index = entries.findIndex((e) => e.state === 'queued' && e.item.id === id);
			if (index === -1) return false;
			const [entry] = entries.splice(index, 1);
			clearCollisions(entry.item.id);
			emit({ type: 'removed', item: entry.item });
			// A removed head can unblock what is behind it.
			drain();
			return true;
		},

		returnToFront(item) {
			if (disposed) return;
			entries.unshift({ item, state: 'queued' });
			emit({ type: 'queued', item, position: 0 });
			drain();
		},

		merge(id, combine) {
			const upper = findQueueMergeTarget(waiting(), id);
			const lowerIndex = entries.findIndex((e) => e.state === 'queued' && e.item.id === id);
			const upperEntry = upper && entries.find((e) => e.state === 'queued' && e.item === upper);
			if (!upperEntry || lowerIndex === -1) return null;
			const [lowerEntry] = entries.splice(lowerIndex, 1);
			clearCollisions(lowerEntry.item.id);
			upperEntry.item = { ...combine(upperEntry.item, lowerEntry.item), id: upperEntry.item.id };
			emit({ type: 'removed', item: lowerEntry.item });
			emit({ type: 'updated', item: upperEntry.item });
			refreshHandOver();
			return upperEntry.item.id;
		},

		update(id, change) {
			const entry = entries.find((e) => e.state === 'queued' && e.item.id === id);
			if (!entry) return false;
			entry.item = { ...change(entry.item), id: entry.item.id };
			emit({ type: 'updated', item: entry.item });
			refreshHandOver();
			return true;
		},

		move(id, toIndex, tabId) {
			// Only waiting entries move; one being started keeps its slot.
			const inScope = (entry: Entry<T>) =>
				entry.state === 'queued' && (tabId === undefined || entry.item.tabId === tabId);
			const scoped = entries.filter(inScope);
			const fromIndex = scoped.findIndex((entry) => entry.item.id === id);
			if (fromIndex === -1 || toIndex < 0 || toIndex >= scoped.length) return false;
			const next = moveQueueEntry(entries, fromIndex, toIndex, inScope);
			if (next === entries) return true;
			entries.splice(0, entries.length, ...next);
			const moved = entries.find((entry) => entry.item.id === id);
			if (moved) emit({ type: 'updated', item: moved.item });
			// A new head can be runnable where the old one was held.
			drain();
			return true;
		},

		sendNow(id) {
			if (disposed) return false;
			const entry = entries.find((e) => e.state === 'queued' && e.item.id === id);
			if (!entry) return false;
			if (active.has(entry.item.tabId) || starting.has(entry.item.tabId)) return false;
			if (options.holdsAll?.() || blockedByTreeHold(entry.item, view())) return false;
			if (busyTurns().length > 0) entry.item = { ...entry.item, forceParallel: true };
			void dispatch(entry, true);
			return true;
		},

		drain() {
			drain();
		},

		settled() {
			if (active.size === 0 && starting.size === 0) return Promise.resolve();
			return new Promise<void>((resolve) => settledWaiters.push(resolve));
		},

		dispose() {
			disposed = true;
			for (const id of [...collisions.keys()]) clearCollisions(id);
		},
	};
}
