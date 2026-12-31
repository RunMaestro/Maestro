/**
 * The execution queue: the desktop's queue rules, driven with turns the test ends by hand.
 */
import { describe, it, expect } from 'vitest';

import {
	COLLISION_MAX_ATTEMPTS,
	DEFAULT_COLLISION_RECHECK_MS,
	HAND_OVER_MAX_MS,
	TurnCollisionError,
	chooseNext,
	collisionBackoffMs,
	createExecutionQueue,
	decideSubmit,
	findQueueMergeTarget,
	handOverItem,
	joinMergedQueueText,
	moveQueueEntry,
	type QueueEvent,
	type QueueItem,
	type QueuedTurnHandle,
} from '../../../../shared/maestro-lib/turns/queue';

interface Item extends QueueItem {
	text: string;
}

const item = (id: string, tabId: string, extra: Partial<Item> = {}): Item => ({
	id,
	tabId,
	text: id,
	...extra,
});

interface Turn {
	item: Item;
	end(): void;
	interrupted: boolean;
}

/** A queue whose turns last until the test ends them. `failures` scripts `start` per item id. */
function harness(
	options: { retryHeld?: Set<string>; holdsTree?: { on: boolean }; clock?: { now: number } } = {}
) {
	const turns: Turn[] = [];
	const events: QueueEvent<Item>[] = [];
	const failures = new Map<string, Error[]>();
	const timers: Array<() => void> = [];
	/** The wait each recheck was scheduled with, in the order they were scheduled. */
	const delays: number[] = [];
	const startOrder: string[] = [];

	const queue = createExecutionQueue<Item>({
		start: async (queued) => {
			const scripted = failures.get(queued.id)?.shift();
			if (scripted) throw scripted;
			startOrder.push(queued.id);
			let end!: () => void;
			const done = new Promise<void>((resolve) => {
				end = resolve;
			});
			const turn: Turn = { item: queued, end, interrupted: false };
			turns.push(turn);
			const handle: QueuedTurnHandle = {
				done,
				interrupt: () => {
					turn.interrupted = true;
					// A stopped turn ends on its own, a moment later in real life.
					end();
				},
			};
			return handle;
		},
		isRetryHeld: (tabId) => options.retryHeld?.has(tabId) ?? false,
		holdsTree: () => options.holdsTree?.on ?? false,
		...(options.clock ? { now: () => options.clock!.now } : {}),
		onEvent: (event) => events.push(event),
		schedule: (run, ms) => {
			delays.push(ms);
			timers.push(run);
			return () => {
				const index = timers.indexOf(run);
				if (index !== -1) timers.splice(index, 1);
			};
		},
	});

	const turnFor = (id: string): Turn => {
		const turn = turns.find((t) => t.item.id === id);
		if (!turn) throw new Error(`no turn started for ${id}`);
		return turn;
	};
	/** Let queued microtasks (the async `start`, the `done` handlers) run. */
	const flush = async (): Promise<void> => {
		for (let i = 0; i < 10; i += 1) await Promise.resolve();
	};
	return { queue, turns, events, failures, timers, delays, startOrder, turnFor, flush };
}

describe('decideSubmit', () => {
	const view = (
		busy: Array<{ tabId: string; readOnly?: boolean }> = [],
		queued: Item[] = [],
		retryHeld: string[] = []
	) => ({ busy, queued, isRetryHeld: (tabId: string) => retryHeld.includes(tabId) });

	it('runs on an idle agent', () => {
		expect(decideSubmit(item('a', 't1'), view())).toBe('run');
	});

	it('queues a held (paused) message even on an idle agent, forced parallel or not', () => {
		expect(decideSubmit({ ...item('a', 't1'), paused: true }, view())).toBe('queue');
		expect(
			decideSubmit(
				{ ...item('a', 't1'), paused: true, forceParallel: true, readOnly: true },
				view()
			)
		).toBe('queue');
	});

	it('starts nothing while the host hands its directory over, and runs the head once that clears', () => {
		const forced = item('a', 't1', { forceParallel: true, readOnly: true });
		expect(decideSubmit(forced, { ...view(), holdsAll: true })).toBe('queue');
		expect(chooseNext({ ...view([], [forced]), holdsAll: true })).toEqual({
			action: 'wait',
			item: forced,
		});
		expect(chooseNext(view([], [forced]))).toEqual({ action: 'dispatch', item: forced });
	});

	it('queues behind a busy tab, forced parallel or not', () => {
		expect(decideSubmit(item('a', 't1'), view([{ tabId: 't1' }]))).toBe('queue');
		expect(decideSubmit(item('a', 't1', { forceParallel: true }), view([{ tabId: 't1' }]))).toBe(
			'queue'
		);
	});

	it('queues a write behind another tab, but lets a read-only turn run beside it', () => {
		expect(decideSubmit(item('a', 't2'), view([{ tabId: 't1' }]))).toBe('queue');
		expect(decideSubmit(item('a', 't2', { readOnly: true }), view([{ tabId: 't1' }]))).toBe('run');
	});

	it('lets a write run beside read-only work only when everything is read-only', () => {
		const readOnlyBusy = [{ tabId: 't1', readOnly: true }];
		expect(decideSubmit(item('a', 't2'), view(readOnlyBusy))).toBe('run');
		expect(
			decideSubmit(item('a', 't2'), view(readOnlyBusy, [item('q', 't3', { readOnly: false })]))
		).toBe('queue');
		expect(decideSubmit(item('a', 't2'), view([{ tabId: 't1', readOnly: false }]))).toBe('queue');
	});

	it('queues behind runnable queued work, but not behind a paused item', () => {
		expect(decideSubmit(item('a', 't2'), view([], [item('q', 't1')]))).toBe('queue');
		expect(decideSubmit(item('a', 't2'), view([], [item('q', 't1', { paused: true })]))).toBe(
			'run'
		);
		expect(
			decideSubmit(item('a', 't2', { forceParallel: true }), view([], [item('q', 't1')]))
		).toBe('run');
	});

	it('queues while the tab has a retry counting down, even when forced parallel', () => {
		expect(decideSubmit(item('a', 't1'), view([], [], ['t1']))).toBe('queue');
		expect(decideSubmit(item('a', 't1', { forceParallel: true }), view([], [], ['t1']))).toBe(
			'queue'
		);
	});
});

describe('an Auto Run holding the working tree', () => {
	const held = (busy: Array<{ tabId: string; readOnly?: boolean }> = [], queued: Item[] = []) => ({
		busy,
		queued,
		holdsTree: true,
	});

	it('queues a write, even on an idle agent, but lets a read-only or forced-parallel turn run', () => {
		expect(decideSubmit(item('a', 't1'), held())).toBe('queue');
		expect(decideSubmit(item('a', 't1', { readOnly: true }), held())).toBe('run');
		expect(decideSubmit(item('a', 't1', { forceParallel: true }), held())).toBe('run');
	});

	it('keeps a write at the head waiting until the hold clears', () => {
		const head = item('a', 't1');
		expect(chooseNext(held([], [head]))).toEqual({ action: 'wait', item: head });
		expect(chooseNext({ busy: [], queued: [head] })).toEqual({ action: 'dispatch', item: head });
	});

	it('still dispatches a read-only head', () => {
		const head = item('a', 't1', { readOnly: true });
		expect(chooseNext(held([], [head]))).toEqual({ action: 'dispatch', item: head });
	});
});

describe("a failed turn's automatic retry (retryScope)", () => {
	const view = (queued: Item[], holds: Record<string, 'tab' | 'agent'>, busy: string[] = []) => ({
		busy: busy.map((tabId) => ({ tabId })),
		queued,
		retryScope: (tabId: string) => holds[tabId],
	});
	const queued = [item('failed', 't1'), item('behind', 't1'), item('other', 't2')];

	it('holds every tab at a provider wall', () => {
		const wall = { t1: 'agent', t2: 'agent' } as const;
		expect(chooseNext(view(queued, wall), 't1').action).toBe('wait');
		expect(chooseNext(view(queued, wall)).action).toBe('wait');
		expect(decideSubmit(item('new', 't2'), view([], wall))).toBe('queue');
	});

	it('lets the other tabs go on when the turn never reached the provider', () => {
		const own = { t1: 'tab' } as const;
		expect(chooseNext(view(queued, own), 't1')).toEqual({ action: 'dispatch', item: queued[2] });
		expect(decideSubmit(item('new', 't2'), view(queued.slice(0, 2), own))).toBe('run');
		expect(decideSubmit(item('new', 't1'), view([], own))).toBe('queue');
		expect(chooseNext(view(queued.slice(0, 2), own))).toEqual({ action: 'none' });
	});

	it('never reads the held message as a hand-over', () => {
		expect(handOverItem(view(queued.slice(0, 1), { t1: 'agent' }))).toBeUndefined();
		expect(handOverItem(view(queued.slice(0, 1), { t1: 'tab' }))).toBeUndefined();
	});
});

describe('chooseNext', () => {
	const view = (
		busy: Array<{ tabId: string; readOnly?: boolean }>,
		queued: Item[],
		retryHeld: string[] = []
	) => ({ busy, queued, isRetryHeld: (tabId: string) => retryHeld.includes(tabId) });

	it('has nothing to do for an empty or fully held queue', () => {
		expect(chooseNext(view([], []))).toEqual({ action: 'none' });
		expect(chooseNext(view([], [item('a', 't1', { paused: true })]))).toEqual({ action: 'none' });
	});

	it('skips a held item and dispatches the first runnable one', () => {
		const queued = [item('a', 't1', { paused: true }), item('b', 't1')];
		expect(chooseNext(view([], queued))).toEqual({ action: 'dispatch', item: queued[1] });
	});

	it('waits for a write item while another tab is busy, and runs read-only or forced items', () => {
		const busy = [{ tabId: 't1' }];
		expect(chooseNext(view(busy, [item('a', 't2')])).action).toBe('wait');
		expect(chooseNext(view(busy, [item('a', 't2', { readOnly: true })])).action).toBe('dispatch');
		expect(chooseNext(view(busy, [item('a', 't2', { forceParallel: true })])).action).toBe(
			'dispatch'
		);
	});

	it('holds the queue for the exiting tab and for the head tab while a retry counts down', () => {
		expect(chooseNext(view([], [item('a', 't2')], ['t1']), 't1').action).toBe('wait');
		expect(chooseNext(view([], [item('a', 't2')], ['t2']), 't1').action).toBe('wait');
		expect(chooseNext(view([], [item('a', 't2')], ['t3']), 't1').action).toBe('dispatch');
	});

	it('does not let a runnable item overtake a blocked head', () => {
		const queued = [item('write', 't2'), item('ro', 't3', { readOnly: true })];
		expect(chooseNext(view([{ tabId: 't1' }], queued))).toEqual({
			action: 'wait',
			item: queued[0],
		});
	});
});

describe('createExecutionQueue ordering', () => {
	it('starts an idle send directly and runs later sends for the same tab one at a time, in order', async () => {
		const h = harness();
		expect(h.queue.submit(item('a', 't1'))).toEqual({ queued: false });
		expect(h.queue.submit(item('b', 't1'))).toEqual({ queued: true });
		expect(h.queue.submit(item('c', 't1'))).toEqual({ queued: true });
		await h.flush();
		expect(h.startOrder).toEqual(['a']);
		expect(h.queue.items().map((i) => i.id)).toEqual(['b', 'c']);
		expect(h.queue.isTabBusy('t1')).toBe(true);

		h.turnFor('a').end();
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'b']);
		expect(h.queue.items().map((i) => i.id)).toEqual(['c']);

		h.turnFor('b').end();
		await h.flush();
		h.turnFor('c').end();
		await h.queue.settled();
		expect(h.startOrder).toEqual(['a', 'b', 'c']);
		expect(h.queue.items()).toEqual([]);
		expect(h.queue.busyTabIds()).toEqual([]);
	});

	it('reports queued, started, and ended events with positions and the direct flag', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't1'));
		await h.flush();
		h.turnFor('a').end();
		await h.flush();
		h.turnFor('b').end();
		await h.queue.settled();
		expect(h.events.map((e) => `${e.type}:${e.item.id}`)).toEqual([
			// `started` is announced once the process exists, so it follows the synchronous `queued`.
			'queued:b',
			'started:a',
			'ended:a',
			'started:b',
			'ended:b',
		]);
		const queued = h.events.find((e) => e.type === 'queued');
		expect(queued).toMatchObject({ position: 0 });
		expect(h.events.find((e) => e.type === 'started' && e.item.id === 'a')).toMatchObject({
			direct: true,
		});
		expect(h.events.find((e) => e.type === 'started' && e.item.id === 'b')).toMatchObject({
			direct: false,
		});
	});

	it('holds a write item for another tab, and starts it when that tab ends', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't2'));
		await h.flush();
		expect(h.startOrder).toEqual(['a']);
		h.turnFor('a').end();
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'b']);
	});

	it('runs read-only turns on different tabs at once, and a write beside only read-only work', async () => {
		const h = harness();
		h.queue.submit(item('r1', 't1', { readOnly: true }));
		h.queue.submit(item('r2', 't2', { readOnly: true }));
		h.queue.submit(item('w', 't3'));
		await h.flush();
		expect(h.startOrder).toEqual(['r1', 'r2', 'w']);
		expect(h.queue.items()).toEqual([]);
	});

	it('runs a read-only turn beside a write turn on another tab', async () => {
		const h = harness();
		h.queue.submit(item('w', 't1'));
		h.queue.submit(item('r', 't2', { readOnly: true }));
		await h.flush();
		expect(h.startOrder).toEqual(['w', 'r']);
	});

	it('starts every dispatchable item in one drain, and holds a write behind a blocked head', async () => {
		const h = harness();
		h.queue.submit(item('w1', 't1'));
		h.queue.submit(item('w2', 't2'));
		h.queue.submit(item('r1', 't3', { readOnly: true }));
		h.queue.submit(item('r2', 't4', { readOnly: true }));
		h.queue.submit(item('w3', 't5'));
		await h.flush();
		// w2 waits for w1; the read-only items queue behind it (work ahead) rather than overtaking.
		expect(h.startOrder).toEqual(['w1']);
		expect(h.queue.items().map((i) => i.id)).toEqual(['w2', 'r1', 'r2', 'w3']);
		h.turnFor('w1').end();
		await h.flush();
		// w2 runs; r1 and r2 may run beside it; w3 is a write and waits for w2.
		expect(h.startOrder).toEqual(['w1', 'w2', 'r1', 'r2']);
		expect(h.queue.items().map((i) => i.id)).toEqual(['w3']);
		h.turnFor('w2').end();
		await h.flush();
		expect(h.startOrder).toEqual(['w1', 'w2', 'r1', 'r2']);
		h.turnFor('r1').end();
		h.turnFor('r2').end();
		await h.flush();
		expect(h.startOrder).toEqual(['w1', 'w2', 'r1', 'r2', 'w3']);
	});

	it('skips a paused item in place and runs it after resume, without reordering', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't1'));
		h.queue.submit(item('c', 't1'));
		await h.flush();
		expect(h.queue.setPaused('b', true)).toBe(true);
		h.turnFor('a').end();
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'c']);
		expect(h.queue.items().map((i) => i.id)).toEqual(['b']);
		expect(h.queue.setPaused('b', false)).toBe(true);
		h.turnFor('c').end();
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'c', 'b']);
		expect(h.queue.setPaused('nope', true)).toBe(false);
	});

	it('removes a waiting item and lets the item behind it run', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't2'));
		h.queue.submit(item('c', 't3'));
		await h.flush();
		expect(h.queue.remove('b')).toBe(true);
		expect(h.queue.remove('a')).toBe(false);
		h.turnFor('a').end();
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'c']);
	});

	it('puts a steer the agent never took back at the head, and runs it once its tab is free (M4)', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't1'));
		h.queue.submit(item('c', 't1'));
		await h.flush();
		// `b` left the queue to be steered into `a`'s turn, and comes back ahead of `c`.
		expect(h.queue.remove('b')).toBe(true);
		h.events.length = 0;
		h.queue.returnToFront(item('b', 't1'));
		expect(h.queue.items().map((i) => i.id)).toEqual(['b', 'c']);
		expect(h.events).toEqual([{ type: 'queued', item: item('b', 't1'), position: 0 }]);
		h.turnFor('a').end();
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'b']);
		// A paused one comes back paused, and waits.
		h.queue.returnToFront(item('d', 't1', { paused: true }));
		h.turnFor('b').end();
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'b', 'c']);
		expect(h.queue.items().map((i) => i.id)).toEqual(['d']);
	});

	it('merges a waiting item into the waiting item above it on the same tab', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't1', { text: 'first\n' }));
		h.queue.submit(item('x', 't2'));
		h.queue.submit(item('c', 't1', { text: '\nsecond' }));
		await h.flush();
		h.events.length = 0;
		const combine = (upper: Item, lower: Item): Item => ({
			...upper,
			text: joinMergedQueueText(upper.text, lower.text),
		});
		// `c` skips `x` (another tab) and folds into `b`, which keeps its id and place.
		expect(h.queue.merge('c', combine)).toBe('b');
		expect(h.queue.items().map((i) => [i.id, i.text])).toEqual([
			['b', 'first\n\nsecond'],
			['x', 'x'],
		]);
		expect(h.events.map((event) => [event.type, event.item.id])).toEqual([
			['removed', 'c'],
			['updated', 'b'],
		]);
		// `b` has nothing waiting above it: `a` is running, not waiting.
		expect(h.queue.merge('b', combine)).toBeNull();
		expect(h.queue.merge('nope', combine)).toBeNull();
	});

	it('rewrites a waiting item in place, keeping its id and place', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't1'));
		h.queue.submit(item('c', 't1'));
		await h.flush();
		h.events.length = 0;
		// `change` cannot move the item to another id.
		expect(h.queue.update('b', (i) => ({ ...i, id: 'other', text: 'rewritten' }))).toBe(true);
		expect(h.queue.items().map((i) => [i.id, i.text])).toEqual([
			['b', 'rewritten'],
			['c', 'c'],
		]);
		expect(h.events.map((event) => [event.type, event.item.id])).toEqual([['updated', 'b']]);
		// `a` is running, not waiting.
		expect(h.queue.update('a', (i) => i)).toBe(false);
		expect(h.queue.update('nope', (i) => i)).toBe(false);
	});

	it('moves a waiting item, counting only its tab when asked, and leaves a starting one', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't1'));
		h.queue.submit(item('x', 't2'));
		h.queue.submit(item('c', 't1'));
		await h.flush();
		h.events.length = 0;
		// Whole queue: c to the front.
		expect(h.queue.move('c', 0)).toBe(true);
		expect(h.queue.items().map((i) => i.id)).toEqual(['c', 'b', 'x']);
		// Tab scope: t1's waiting items are [c, b]; b to the first of them, x stays put.
		expect(h.queue.move('b', 0, 't1')).toBe(true);
		expect(h.queue.items().map((i) => i.id)).toEqual(['b', 'c', 'x']);
		expect(h.events.map((event) => [event.type, event.item.id])).toEqual([
			['updated', 'c'],
			['updated', 'b'],
		]);
		// Already there is a move that took, and changes nothing.
		expect(h.queue.move('b', 0, 't1')).toBe(true);
		// Out of range, running, or gone.
		expect(h.queue.move('b', 2, 't1')).toBe(false);
		expect(h.queue.move('a', 0)).toBe(false);
		expect(h.queue.move('nope', 0)).toBe(false);
	});

	it('sends a waiting item now beside another tab, never over its own', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't2'));
		h.queue.submit(item('c', 't1'));
		await h.flush();
		expect(h.startOrder).toEqual(['a']);
		// c's own tab is mid-turn.
		expect(h.queue.sendNow('c')).toBe(false);
		// b runs beside a, forced parallel.
		expect(h.queue.sendNow('b')).toBe(true);
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'b']);
		expect(h.turnFor('b').item.forceParallel).toBe(true);
		expect(h.queue.items().map((i) => i.id)).toEqual(['c']);
		expect(h.queue.sendNow('nope')).toBe(false);
	});

	it('sends a waiting item on an idle agent without forcing it parallel', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't1', { paused: true }));
		await h.flush();
		h.turnFor('a').end();
		await h.flush();
		// Held, so the queue left it waiting on an idle agent.
		expect(h.startOrder).toEqual(['a']);
		expect(h.queue.sendNow('b')).toBe(true);
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'b']);
		expect(h.turnFor('b').item.forceParallel).toBeUndefined();
	});

	it('holds a tab behind a retry until drain() is called after it clears', async () => {
		const retryHeld = new Set(['t1']);
		const h = harness({ retryHeld });
		expect(h.queue.submit(item('a', 't1'))).toEqual({ queued: true });
		await h.flush();
		expect(h.startOrder).toEqual([]);
		retryHeld.clear();
		h.queue.drain();
		await h.flush();
		expect(h.startOrder).toEqual(['a']);
	});
});

describe('createExecutionQueue dispatch failure', () => {
	it('keeps a failed direct send in the queue, held, in its place', async () => {
		const h = harness();
		h.failures.set('a', [new Error('spawn ENOENT')]);
		h.queue.submit(item('a', 't1'));
		await h.flush();
		expect(h.startOrder).toEqual([]);
		expect(h.queue.isTabBusy('t1')).toBe(false);
		expect(h.queue.items()).toEqual([expect.objectContaining({ id: 'a', paused: true })]);
		const failed = h.events.find((e) => e.type === 'dispatch-failed');
		expect(failed).toMatchObject({
			held: true,
			error: expect.objectContaining({ message: 'spawn ENOENT' }),
		});
	});

	it('does not spin on a held failure and does not reorder the queue around it', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		await h.flush();
		h.queue.submit(item('b', 't1'));
		h.queue.submit(item('c', 't1'));
		h.failures.set('b', [new Error('boom')]);
		h.turnFor('a').end();
		await h.flush();
		// b failed and is held at its place; c, behind it, runs.
		expect(h.startOrder).toEqual(['a', 'c']);
		expect(h.queue.items()).toEqual([expect.objectContaining({ id: 'b', paused: true })]);
		expect(h.events.filter((e) => e.type === 'dispatch-failed')).toHaveLength(1);
		h.turnFor('c').end();
		await h.flush();
		// Releasing the hold sends it, exactly once.
		h.queue.setPaused('b', false);
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'c', 'b']);
		expect(h.queue.items()).toEqual([]);
	});

	it('keeps the failed item ahead of items that were behind it when a held item sits in front', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		await h.flush();
		h.queue.submit(item('held', 't2', { paused: true }));
		h.queue.submit(item('b', 't1'));
		h.failures.set('b', [new Error('boom')]);
		h.turnFor('a').end();
		await h.flush();
		expect(h.queue.items().map((i) => i.id)).toEqual(['held', 'b']);
	});

	it('leaves a collision runnable, does not retry in a loop, and tries again on the recheck', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		await h.flush();
		h.queue.submit(item('b', 't1'));
		h.failures.set('b', [new TurnCollisionError()]);
		h.turnFor('a').end();
		await h.flush();
		expect(h.startOrder).toEqual(['a']);
		expect(h.queue.items()).toEqual([expect.objectContaining({ id: 'b' })]);
		expect(h.queue.items()[0].paused).toBeUndefined();
		expect(h.events.find((e) => e.type === 'dispatch-failed')).toMatchObject({ held: false });
		expect(h.timers).toHaveLength(1);

		h.timers.splice(0)[0]();
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'b']);
		expect(h.queue.items()).toEqual([]);
	});

	it('keeps rechecking while the collision persists, one timer at a time', async () => {
		const h = harness();
		h.failures.set('a', [new TurnCollisionError(), new TurnCollisionError()]);
		h.queue.submit(item('a', 't1'));
		await h.flush();
		expect(h.timers).toHaveLength(1);
		h.timers.splice(0)[0]();
		await h.flush();
		expect(h.timers).toHaveLength(1);
		h.timers.splice(0)[0]();
		await h.flush();
		expect(h.startOrder).toEqual(['a']);
	});

	it('backs off between collisions with the desktop’s numbers', () => {
		// `SPAWN_COLLISION_BASE_DELAY_MS` and `SPAWN_COLLISION_MAX_ATTEMPTS` in the renderer's
		// `executionQueue.ts`, which a node test cannot import.
		expect(DEFAULT_COLLISION_RECHECK_MS).toBe(1000);
		expect(COLLISION_MAX_ATTEMPTS).toBe(6);
		expect([1, 2, 3, 4, 5].map((count) => collisionBackoffMs(count))).toEqual([
			1000, 2000, 4000, 8000, 16000,
		]);
	});

	it('holds an item whose collision never clears, after a doubling back-off', async () => {
		const h = harness();
		// More collisions than the cap: without one, every recheck would retry for ever.
		h.failures.set(
			'a',
			Array.from({ length: COLLISION_MAX_ATTEMPTS + 4 }, () => new TurnCollisionError())
		);
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't2'));
		await h.flush();

		for (let fired = 0; fired < COLLISION_MAX_ATTEMPTS + 4 && h.timers.length > 0; fired += 1) {
			expect(h.timers).toHaveLength(1);
			h.timers.splice(0)[0]();
			await h.flush();
		}

		// Five waits, each double the last, then the sixth collision holds the item.
		expect(h.delays).toEqual([1000, 2000, 4000, 8000, 16000]);
		const failed = h.events.filter((e) => e.type === 'dispatch-failed');
		expect(failed).toHaveLength(COLLISION_MAX_ATTEMPTS);
		expect(failed.map((e) => e.type === 'dispatch-failed' && e.held)).toEqual([
			false,
			false,
			false,
			false,
			false,
			true,
		]);
		const last = failed[failed.length - 1];
		if (last.type !== 'dispatch-failed') throw new Error('unreachable');
		expect(last.error).toBeInstanceOf(TurnCollisionError);
		expect(last.error.message).toBe(
			'A turn is already running on this tab. The message is held in the queue.'
		);
		// Held in place, no timer left, and the item behind it runs.
		expect(h.timers).toHaveLength(0);
		expect(h.queue.items()).toEqual([expect.objectContaining({ id: 'a', paused: true })]);
		expect(h.startOrder).toEqual(['b']);

		// Releasing the hold starts the count again: it sends once the tab is free.
		h.failures.set('a', []);
		h.queue.setPaused('a', false);
		h.turnFor('b').end();
		await h.flush();
		expect(h.startOrder).toEqual(['b', 'a']);
	});

	it('waits out the back-off on a queue change, but not on a turn that ends', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		await h.flush();
		h.queue.submit(item('b', 't1'));
		h.queue.submit(item('c', 't2'));
		h.failures.set('b', [new TurnCollisionError(), new TurnCollisionError()]);
		h.turnFor('a').end();
		await h.flush();
		expect(h.events.filter((e) => e.type === 'dispatch-failed')).toHaveLength(1);

		// Edges that prove nothing about the old process leave the head alone.
		h.queue.drain();
		h.queue.submit(item('d', 't2'));
		h.queue.remove('d');
		await h.flush();
		expect(h.events.filter((e) => e.type === 'dispatch-failed')).toHaveLength(1);
		expect(h.startOrder).toEqual(['a']);
		expect(h.timers).toHaveLength(1);

		// The recheck retries it; that collision doubles the wait and replaces the timer.
		h.timers.splice(0)[0]();
		await h.flush();
		expect(h.events.filter((e) => e.type === 'dispatch-failed')).toHaveLength(2);
		expect(h.delays).toEqual([1000, 2000]);
		expect(h.timers).toHaveLength(1);

		h.timers.splice(0)[0]();
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'b']);
		// A started item leaves no count behind.
		expect(h.timers).toHaveLength(0);
	});

	it('retries at once when a turn ends, and cancels the recheck of an item that is removed', async () => {
		const h = harness();
		h.queue.submit(item('r', 't9', { readOnly: true }));
		await h.flush();
		h.failures.set('a', [new TurnCollisionError()]);
		h.queue.submit(item('a', 't1', { readOnly: true }));
		await h.flush();
		expect(h.timers).toHaveLength(1);

		// A turn ending is the edge that says a process has gone: no wait.
		h.turnFor('r').end();
		await h.flush();
		expect(h.startOrder).toEqual(['r', 'a']);
		expect(h.timers).toHaveLength(0);

		h.failures.set('b', [new TurnCollisionError()]);
		h.queue.submit(item('b', 't2', { readOnly: true }));
		await h.flush();
		expect(h.timers).toHaveLength(1);
		expect(h.queue.remove('b')).toBe(true);
		expect(h.timers).toHaveLength(0);
	});

	it('survives a throwing event listener', async () => {
		const queue = createExecutionQueue<Item>({
			start: async () => ({ done: Promise.resolve(), interrupt: () => undefined }),
			onEvent: () => {
				throw new Error('listener bug');
			},
		});
		queue.submit(item('a', 't1'));
		await queue.settled();
		expect(queue.busyTabIds()).toEqual([]);
	});
});

describe('createExecutionQueue interrupt', () => {
	it('stops the running turn, then starts the next queued item after it has ended', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't1'));
		h.queue.submit(item('c', 't1'));
		await h.flush();
		h.queue.interrupt();
		await h.flush();
		expect(h.turnFor('a').interrupted).toBe(true);
		expect(h.startOrder).toEqual(['a', 'b']);
		expect(h.queue.items().map((i) => i.id)).toEqual(['c']);
		expect(h.turnFor('b').interrupted).toBe(false);
	});

	it('does not dispatch the next item while the interrupted turn is still ending', async () => {
		const turns: Array<{ end: () => void; item: Item; interrupts: number }> = [];
		const queue = createExecutionQueue<Item>({
			start: async (queued) => {
				let end!: () => void;
				const done = new Promise<void>((resolve) => {
					end = resolve;
				});
				const turn = { end, item: queued, interrupts: 0 };
				turns.push(turn);
				// The process takes its time to die: interrupt alone does not end the turn.
				return { done, interrupt: () => (turn.interrupts += 1) };
			},
		});
		queue.submit(item('a', 't1'));
		queue.submit(item('b', 't1'));
		for (let i = 0; i < 10; i += 1) await Promise.resolve();
		queue.interrupt();
		for (let i = 0; i < 10; i += 1) await Promise.resolve();
		expect(turns.map((t) => t.item.id)).toEqual(['a']);
		expect(turns[0].interrupts).toBe(1);
		turns[0].end();
		for (let i = 0; i < 10; i += 1) await Promise.resolve();
		expect(turns.map((t) => t.item.id)).toEqual(['a', 'b']);
	});

	describe("a tab's next message that waits only for the tab (U2: the hand-over)", () => {
		it('Stop ends it as it starts, and the message behind it runs after', async () => {
			// The tab's History synopsis holds its session: the tab runs nothing, its message waits.
			const held = new Set(['t1']);
			const h = harness({ retryHeld: held });
			h.queue.submit(item('next', 't1'));
			h.queue.submit(item('after', 't1'));
			await h.flush();
			expect(h.startOrder).toEqual([]);

			expect(h.queue.interruptNext('t1')).toBe('next');
			held.delete('t1');
			h.queue.drain();
			await h.flush();

			expect(h.turnFor('next').interrupted).toBe(true);
			expect(h.startOrder).toEqual(['next', 'after']);
			expect(h.turnFor('after').interrupted).toBe(false);
		});

		it('names no message behind a held head, nor one behind another tab (CodeRabbit on #2166)', async () => {
			const tree = { on: true };
			const h = harness({ holdsTree: tree });
			h.queue.submit(item('write', 't1'));
			h.queue.submit(item('read', 't1', { readOnly: true }));
			await h.flush();
			expect(h.queue.interruptNext('t1')).toBeUndefined();

			const two = harness({ retryHeld: new Set(['t1', 't2']) });
			two.queue.submit(item('first', 't1'));
			two.queue.submit(item('second', 't2'));
			await two.flush();
			expect(two.queue.interruptNext('t2')).toBeUndefined();
			expect(two.queue.interruptNext('t1')).toBe('first');
		});

		it("names no write an Auto Run's working-tree hold keeps (CodeRabbit on #2166)", async () => {
			const h = harness({ holdsTree: { on: true } });
			h.queue.submit(item('write', 't1'));
			await h.flush();
			expect(h.startOrder).toEqual([]);
			expect(h.queue.interruptNext('t1')).toBeUndefined();
		});

		it('names nothing while the tab or another tab runs a turn, or when only held messages wait', async () => {
			const h = harness();
			h.queue.submit(item('a', 't1'));
			h.queue.submit(item('b', 't2'));
			await h.flush();
			// t1 runs a turn: Stop is `interrupt`, and t2's message waits behind another tab's turn.
			expect(h.queue.interruptNext('t1')).toBeUndefined();
			expect(h.queue.interruptNext('t2')).toBeUndefined();

			const idle = harness({ retryHeld: new Set(['t1']) });
			idle.queue.submit(item('held', 't1', { paused: true }));
			await idle.flush();
			expect(idle.queue.interruptNext('t1')).toBeUndefined();
		});
	});

	describe('U5: a Stop never ends a turn that starts after the gap it was pressed in', () => {
		it('a message an Auto Run holds is left alone, and runs whole when the run ends', async () => {
			const tree = { on: true };
			const h = harness({ holdsTree: tree });
			h.queue.submit(item('later', 't1'));
			await h.flush();
			// Stop on the idle tab (or `maestro-cli interrupt`): a local Stop leaves it queued.
			expect(h.queue.interruptNext('t1')).toBeUndefined();
			expect(h.queue.handOver()).toBeUndefined();
			tree.on = false;
			h.queue.drain();
			await h.flush();
			expect(h.startOrder).toEqual(['later']);
			expect(h.turnFor('later').interrupted).toBe(false);
		});

		it('a Stop armed in the hand-over is let go once the message waits for something else', async () => {
			const held = new Set(['t1']);
			const tree = { on: false };
			const h = harness({ retryHeld: held, holdsTree: tree });
			h.queue.submit(item('next', 't1'));
			await h.flush();
			expect(h.queue.interruptNext('t1')).toBe('next');
			// An Auto Run takes the tree before the synopsis lets go: the gap is over.
			tree.on = true;
			held.delete('t1');
			h.queue.drain();
			await h.flush();
			expect(h.queue.handOver()).toBeUndefined();
			// Hours later the run ends and the message starts: whole, not stopped.
			tree.on = false;
			h.queue.drain();
			await h.flush();
			expect(h.startOrder).toEqual(['next']);
			expect(h.turnFor('next').interrupted).toBe(false);
		});

		it('a Stop armed in the hand-over is let go by a short Auto Run, when its start looks again (U9)', async () => {
			const held = new Set(['t1']);
			const tree = { on: false };
			const h = harness({ retryHeld: held, holdsTree: tree });
			h.queue.submit(item('next', 't1'));
			await h.flush();
			expect(h.queue.interruptNext('t1')).toBe('next');
			// The run starts holding the tree, and the host looks again (`onRunStarted`): the client
			// is told the message is no hand-over any more.
			const before = h.events.length;
			tree.on = true;
			h.queue.drain();
			expect(h.queue.handOver()).toBeUndefined();
			expect(h.events.slice(before)).toEqual([
				expect.objectContaining({ type: 'updated', item: expect.objectContaining({ id: 'next' }) }),
			]);
			// A run so short the synopsis still holds the tab when it ends.
			tree.on = false;
			h.queue.drain();
			held.delete('t1');
			h.queue.drain();
			await h.flush();
			expect(h.startOrder).toEqual(['next']);
			expect(h.turnFor('next').interrupted).toBe(false);
		});

		it('a Stop armed in the hand-over is let go when the message is held, then resumed', async () => {
			const held = new Set(['t1']);
			const h = harness({ retryHeld: held });
			h.queue.submit(item('next', 't1'));
			await h.flush();
			expect(h.queue.interruptNext('t1')).toBe('next');
			h.queue.setPaused('next', true);
			held.delete('t1');
			h.queue.setPaused('next', false);
			await h.flush();
			expect(h.startOrder).toEqual(['next']);
			expect(h.turnFor('next').interrupted).toBe(false);
		});

		it('past HAND_OVER_MAX_MS the message is no hand-over, and a Stop armed before does nothing', async () => {
			const clock = { now: 1_000 };
			const held = new Set(['t1']);
			const h = harness({ retryHeld: held, clock });
			h.queue.submit(item('next', 't1'));
			await h.flush();
			expect(h.queue.handOver()).toEqual({ itemId: 'next', tabId: 't1', since: 1_000 });
			expect(h.queue.interruptNext('t1')).toBe('next');

			clock.now = 1_000 + HAND_OVER_MAX_MS;
			expect(h.queue.handOver()).toBeUndefined();
			expect(h.queue.interruptNext('t1')).toBeUndefined();
			held.delete('t1');
			h.queue.drain();
			await h.flush();
			expect(h.turnFor('next').interrupted).toBe(false);
		});

		it('a Stop armed in the hand-over is let go when a forced or read-only send starts first (CodeRabbit on #2166)', async () => {
			const held = new Set(['t1']);
			const h = harness({ retryHeld: held });
			h.queue.submit(item('next', 't1', { readOnly: true }));
			await h.flush();
			expect(h.queue.interruptNext('t1')).toBe('next');
			// A forced send on another tab starts at once, before the hand-over's message; while it
			// is still starting, the hold lifts and the read-only message starts beside it.
			h.queue.submit(item('peek', 't2', { forceParallel: true }));
			held.delete('t1');
			h.queue.drain();
			await h.flush();
			expect(h.startOrder).toEqual(['peek', 'next']);
			expect(h.turnFor('next').interrupted).toBe(false);
		});

		it('tells the listener when the hand-over begins, with no event of its own', async () => {
			const held = new Set<string>();
			const h = harness({ retryHeld: held });
			h.queue.submit(item('first', 't1'));
			h.queue.submit(item('next', 't1'));
			await h.flush();
			expect(h.queue.handOver()).toBeUndefined();
			// The turn ends and a synopsis holds the tab: the message now waits for the tab alone.
			held.add('t1');
			h.events.length = 0;
			h.turnFor('first').end();
			await h.flush();
			expect(h.queue.handOver()?.itemId).toBe('next');
			expect(h.events.map((event) => event.type)).toEqual(['ended', 'updated']);
		});
	});

	it('interrupts only the named tab', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1', { readOnly: true }));
		h.queue.submit(item('b', 't2', { readOnly: true }));
		await h.flush();
		h.queue.interrupt('t2');
		await h.flush();
		expect(h.turnFor('a').interrupted).toBe(false);
		expect(h.turnFor('b').interrupted).toBe(true);
		expect(h.queue.busyTabIds()).toEqual(['t1']);
	});

	it('stops a turn the moment it starts when Stop arrived while it was still starting', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		// `start` has not resolved yet: the tab is reserved but there is no process to signal.
		expect(h.queue.isTabBusy('t1')).toBe(true);
		h.queue.interrupt();
		await h.flush();
		expect(h.turnFor('a').interrupted).toBe(true);
	});

	// CodeRabbit on #2167: a headless host asks which item holds a tab, not only whether one does,
	// so a turn still starting is never taken for the one the tab record names.
	it('names the item running or starting on a tab', async () => {
		const h = harness();
		expect(h.queue.busyItemId('t1')).toBeUndefined();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't1'));
		// Starting: the tab is reserved before `start` resolved.
		expect(h.queue.busyItemId('t1')).toBe('a');
		await h.flush();
		expect(h.queue.busyItemId('t1')).toBe('a');
		h.turnFor('a').end();
		await h.flush();
		expect(h.queue.busyItemId('t1')).toBe('b');
		h.turnFor('b').end();
		await h.queue.settled();
		expect(h.queue.busyItemId('t1')).toBeUndefined();
	});

	it('does not drop or reorder items waiting behind an interrupt', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't1'));
		h.queue.submit(item('c', 't1'));
		h.queue.submit(item('d', 't1'));
		await h.flush();
		h.queue.interrupt();
		await h.flush();
		h.queue.interrupt();
		await h.flush();
		expect(h.startOrder).toEqual(['a', 'b', 'c']);
		expect(h.queue.items().map((i) => i.id)).toEqual(['d']);
	});
});

describe('createExecutionQueue lifecycle', () => {
	it('settled() resolves at once on an idle queue and after the last turn otherwise', async () => {
		const h = harness();
		await h.queue.settled();
		h.queue.submit(item('a', 't1'));
		let settled = false;
		void h.queue.settled().then(() => {
			settled = true;
		});
		await h.flush();
		expect(settled).toBe(false);
		h.turnFor('a').end();
		await h.queue.settled();
		expect(settled).toBe(true);
	});

	it('stops dispatching after dispose, and refuses new sends', async () => {
		const h = harness();
		h.queue.submit(item('a', 't1'));
		h.queue.submit(item('b', 't1'));
		await h.flush();
		h.queue.dispose();
		h.turnFor('a').end();
		await h.flush();
		expect(h.startOrder).toEqual(['a']);
		expect(() => h.queue.submit(item('c', 't1'))).toThrow(/disposed/);
	});

	it('treats a turn whose done rejects as ended', async () => {
		const queue = createExecutionQueue<Item>({
			start: async () => ({
				done: Promise.reject(new Error('stream broke')),
				interrupt: () => undefined,
			}),
		});
		queue.submit(item('a', 't1'));
		await queue.settled();
		expect(queue.busyTabIds()).toEqual([]);
	});
});

describe('createExecutionQueue with an Auto Run holding the tree', () => {
	it('queues a write while the hold is on, and starts it when the hold clears and the queue drains', async () => {
		const hold = { on: true };
		const h = harness({ holdsTree: hold });

		expect(h.queue.submit(item('a', 't1')).queued).toBe(true);
		await h.flush();
		expect(h.startOrder).toEqual([]);

		// Clearing the hold changes nothing by itself: the owner looks at the queue again.
		hold.on = false;
		expect(h.startOrder).toEqual([]);
		h.queue.drain();
		await h.flush();
		expect(h.startOrder).toEqual(['a']);
	});

	it('runs a read-only turn at once beside the hold', async () => {
		const h = harness({ holdsTree: { on: true } });
		expect(h.queue.submit(item('r', 't1', { readOnly: true })).queued).toBe(false);
		await h.flush();
		expect(h.startOrder).toEqual(['r']);
	});

	it('keeps the hold on Send Now for a write, and sends a read-only item past it', async () => {
		const h = harness({ holdsTree: { on: true } });
		h.queue.submit(item('w', 't1'));
		h.queue.submit(item('r', 't2', { readOnly: true, paused: true }));
		await h.flush();
		expect(h.startOrder).toEqual([]);
		// No turn is busy, but the Auto Run holds the tree: a write waits.
		expect(h.queue.sendNow('w')).toBe(false);
		await h.flush();
		expect(h.startOrder).toEqual([]);
		// A held read-only item only reads, so the hold does not keep it.
		expect(h.queue.sendNow('r')).toBe(true);
		await h.flush();
		expect(h.startOrder).toEqual(['r']);
		expect(h.queue.items().map((i) => i.id)).toEqual(['w']);
	});
});

describe('findQueueMergeTarget', () => {
	const queue = [item('a', 't1'), item('b', 't2'), item('c', 't1'), item('d', 't2')];

	it('is the nearest earlier item for the same tab', () => {
		expect(findQueueMergeTarget(queue, 'c')?.id).toBe('a');
		expect(findQueueMergeTarget(queue, 'd')?.id).toBe('b');
		expect(findQueueMergeTarget(queue, 'a')).toBeNull();
		expect(findQueueMergeTarget(queue, 'missing')).toBeNull();
	});

	it('is null when either side cannot merge', () => {
		expect(findQueueMergeTarget(queue, 'c', (i) => i.id !== 'a')).toBeNull();
		expect(findQueueMergeTarget(queue, 'c', (i) => i.id !== 'c')).toBeNull();
	});
});

describe('joinMergedQueueText', () => {
	it('leaves exactly one blank line between the two texts', () => {
		expect(joinMergedQueueText('one  \n\n', '\n\n  two')).toBe('one\n\n  two');
		expect(joinMergedQueueText('one', '   ')).toBe('one');
		expect(joinMergedQueueText(undefined, 'two')).toBe('two');
	});
});

describe('moveQueueEntry', () => {
	const ids = (list: readonly Item[]) => list.map((i) => i.id);
	const queue = [item('a', 't1'), item('x', 't2'), item('b', 't1'), item('c', 't1')];

	it('moves by splice over the whole queue', () => {
		expect(ids(moveQueueEntry(queue, 3, 0))).toEqual(['c', 'a', 'x', 'b']);
		expect(ids(moveQueueEntry(queue, 0, 2))).toEqual(['x', 'b', 'a', 'c']);
	});

	it('moves within a scope and keeps every other item in its slot', () => {
		const t1 = (i: Item) => i.tabId === 't1';
		// t1's items are [a, b, c]; c to the first of them.
		expect(ids(moveQueueEntry(queue, 2, 0, t1))).toEqual(['c', 'x', 'a', 'b']);
	});

	it('returns the same queue for a no-op or an out-of-range move', () => {
		expect(moveQueueEntry(queue, 1, 1)).toBe(queue);
		expect(moveQueueEntry(queue, -1, 0)).toBe(queue);
		expect(moveQueueEntry(queue, 0, 4)).toBe(queue);
		expect(moveQueueEntry(queue, 0, 3, (i) => i.tabId === 't1')).toBe(queue);
	});
});
