/**
 * @file dispatch-callback-registry.test.ts
 * @description Lifecycle tests for `dispatch --notify-on-complete`: the start
 * gate, fire-once guard, Auto Run parking, grace window, timeout and cancel.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
	DispatchCallbackRegistry,
	buildProcessSessionId,
	MAX_ARMED_CALLBACKS,
	CAPTURED_OUTPUT_MAX_CHARS,
	CLOSE_SPAWN_GRACE_MS,
	DEQUEUED_ITEM_START_GRACE_MS,
	UNSAVED_QUEUE_ITEM_GRACE_MS,
} from '../../../main/dispatch-callbacks/dispatch-callback-registry';
import type {
	DispatchCallbackFire,
	DispatchCallbackRegistration,
} from '../../../main/dispatch-callbacks/types';

const TARGET = 'agent-target';
const TAB = 'tab-1';
const KEY = buildProcessSessionId(TARGET, TAB);

interface Harness {
	registry: DispatchCallbackRegistry;
	fires: DispatchCallbackFire[];
	setNow: (ms: number) => void;
	/** `true` marks Auto Run as having started at the harness's current clock. */
	setAutoRun: (running: boolean) => void;
	/** Mark Auto Run as having started at an explicit timestamp. */
	setAutoRunSince: (since: number | undefined) => void;
	runTimers: () => void;
	/** Delays (ms) of the timers queued and not yet run, in queue order. */
	pendingDelays: () => number[];
	/** Queue item ids that have not started yet. */
	queued: Set<string>;
}

function makeHarness(opts: { graceMs?: number } = {}): Harness {
	let now = 1_000_000;
	let autoRunSince: number | undefined;
	const fires: DispatchCallbackFire[] = [];
	const queuedItems = new Set<string>();
	const pending: Array<{ id: number; fn: () => void; delayMs: number }> = [];
	let timerId = 0;

	const registry = new DispatchCallbackRegistry({
		now: () => now,
		generateId: (() => {
			let n = 0;
			return () => `cb_${++n}`;
		})(),
		autoRunRunningSince: () => autoRunSince,
		isItemQueued: (agentId, itemId) => agentId === TARGET && queuedItems.has(itemId),
		onFire: (fire) => fires.push(fire),
		graceMs: opts.graceMs ?? 3000,
		setTimeoutFn: ((fn: () => void, delayMs: number) => {
			const id = ++timerId;
			pending.push({ id, fn, delayMs });
			return id as unknown as ReturnType<typeof setTimeout>;
		}) as never,
		clearTimeoutFn: ((handle: number) => {
			const index = pending.findIndex((p) => p.id === handle);
			if (index >= 0) pending.splice(index, 1);
		}) as never,
	});

	return {
		registry,
		fires,
		setNow: (ms) => {
			now = ms;
		},
		setAutoRun: (running) => {
			autoRunSince = running ? now : undefined;
		},
		setAutoRunSince: (since) => {
			autoRunSince = since;
		},
		runTimers: () => {
			const queued = pending.splice(0, pending.length);
			for (const p of queued) p.fn();
		},
		pendingDelays: () => pending.map((p) => p.delayMs),
		queued: queuedItems,
	};
}

function register(
	registry: DispatchCallbackRegistry,
	overrides: Partial<DispatchCallbackRegistration> = {}
) {
	return registry.register({
		targetAgentId: TARGET,
		targetTabId: TAB,
		callerAgentId: 'agent-caller',
		timeoutMs: 60_000,
		prompt: 'do the thing',
		...overrides,
	});
}

describe('DispatchCallbackRegistry', () => {
	let h: Harness;

	beforeEach(() => {
		h = makeHarness();
	});

	it('knows which caller tab still waits for a result', () => {
		register(h.registry, { callerTabId: 'caller-tab' });
		expect(h.registry.isCallerWaiting('agent-caller', 'caller-tab')).toBe(true);
		expect(h.registry.isCallerWaiting('agent-caller', 'other-tab')).toBe(false);
		h.registry.noteSpawn(KEY);
		h.registry.noteExit(KEY, 0);
		h.runTimers();
		expect(h.registry.isCallerWaiting('agent-caller', 'caller-tab')).toBe(false);
	});

	it('never adopts predecessor or unrelated spawns while a queue admission is held', () => {
		h.registry.noteSpawn(KEY);
		const entry = register(h.registry, {
			pendingAdmissionId: 'dispatch',
			armFromRecentSpawn: true,
		});
		h.registry.noteSpawn(KEY);
		h.registry.noteExit(KEY, 0);
		h.runTimers();
		expect(entry.state).toBe('pending');
		expect(h.fires).toHaveLength(0);
		expect(() => h.registry.releaseQueueAdmission(entry.callbackId, 'other')).toThrow(
			'DispatchCallbackAdmissionMismatch'
		);
		h.registry.releaseQueueAdmission(entry.callbackId, 'dispatch');
		h.registry.noteSpawn(KEY);
		h.registry.noteExit(KEY, 0);
		h.runTimers();
		expect(h.fires).toHaveLength(1);
	});

	it('does not fire for an exit that happened before the dispatched process started', () => {
		register(h.registry);
		// A predecessor turn (queued dispatch) exits while we are still pending.
		h.registry.noteExit(KEY, 0);
		h.runTimers();
		expect(h.fires).toHaveLength(0);
	});

	it('fires once on the dispatched run exit after the grace window', () => {
		register(h.registry);
		h.registry.noteSpawn(KEY);
		h.registry.noteExit(KEY, 0);
		expect(h.fires).toHaveLength(0); // still in grace
		h.runTimers();
		expect(h.fires).toHaveLength(1);
		expect(h.fires[0].status).toBe('completed');
		expect(h.fires[0].exitCode).toBe(0);
	});

	it('reports failed for a non-zero exit', () => {
		register(h.registry);
		h.registry.noteSpawn(KEY);
		h.registry.noteExit(KEY, 1);
		h.runTimers();
		expect(h.fires[0].status).toBe('failed');
	});

	it('ignores a second exit after firing (fire-once guard)', () => {
		register(h.registry);
		h.registry.noteSpawn(KEY);
		h.registry.noteExit(KEY, 0);
		h.runTimers();
		h.registry.noteSpawn(KEY);
		h.registry.noteExit(KEY, 0);
		h.runTimers();
		expect(h.fires).toHaveLength(1);
	});

	it('ignores exits from a different tab of the same agent', () => {
		register(h.registry);
		const otherTab = buildProcessSessionId(TARGET, 'tab-2');
		h.registry.noteSpawn(otherTab);
		h.registry.noteExit(otherTab, 0);
		h.runTimers();
		expect(h.fires).toHaveLength(0);
	});

	// The caller asked for the work, and Auto Drive answers the agent's question in
	// the middle of it: the callback belongs to the end of the exchange.
	describe('Auto Drive', () => {
		it('waits for the message Auto Drive sends, then fires once for both turns', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 0);
			h.registry.noteAutoDriveState(TARGET, TAB, true);
			h.runTimers();
			expect(h.fires).toHaveLength(0);

			h.setNow(1_000_000 + 60_000);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('completed');
			expect(h.fires[0].durationMs).toBe(60_000);
		});

		it('fires as soon as Auto Drive sends nothing', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 0);
			h.registry.noteAutoDriveState(TARGET, TAB, true);
			h.registry.noteAutoDriveState(TARGET, TAB, false);
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('completed');
		});

		it('never holds a failed exit, or another tab', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteAutoDriveState(TARGET, 'tab-2', true);
			h.registry.noteExit(KEY, 1);
			h.registry.noteAutoDriveState(TARGET, TAB, true);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('failed');
		});
	});

	// Agent Resilience holds a turn the provider refused for quota or availability
	// and resends it later. Before this the caller heard `failed` two seconds into
	// the outage, and nothing when the resend finished the work.
	describe('Agent Resilience retry', () => {
		it('parks a failed exit when the retry is scheduled during the grace window', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 1);
			h.registry.noteRetryState(TARGET, TAB, true);
			h.runTimers();
			expect(h.fires).toHaveLength(0);
		});

		it('parks a failed exit when the retry was reported before the exit', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteRetryState(TARGET, TAB, true);
			h.registry.noteExit(KEY, 1);
			h.runTimers();
			expect(h.fires).toHaveLength(0);
		});

		it('fires completed once the resend finishes, with the duration of the whole outage', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 1);
			h.registry.noteRetryState(TARGET, TAB, true);
			h.runTimers();

			h.setNow(1_000_000 + 30 * 60_000);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 0);
			h.registry.noteRetryState(TARGET, TAB, false);
			h.runTimers();

			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('completed');
			expect(h.fires[0].durationMs).toBe(30 * 60_000);
		});

		it('keeps waiting through a resend that is refused again', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 1);
			h.registry.noteRetryState(TARGET, TAB, true);
			// The resend spawns while the retry entry is still in flight, then fails.
			h.registry.noteSpawn(KEY);
			h.registry.noteRetryState(TARGET, TAB, true);
			h.registry.noteExit(KEY, 1);
			h.runTimers();
			expect(h.fires).toHaveLength(0);
		});

		it('fires failed when the retry is dropped without a resend', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 1);
			h.registry.noteRetryState(TARGET, TAB, true);
			h.runTimers();
			h.registry.noteRetryState(TARGET, TAB, false);
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('failed');
			expect(h.fires[0].exitCode).toBe(1);
		});

		it('never parks a clean exit', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteRetryState(TARGET, TAB, true);
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('completed');
		});

		it('ignores retry state for another tab', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 1);
			h.registry.noteRetryState(TARGET, 'tab-2', true);
			h.runTimers();
			expect(h.fires[0].status).toBe('failed');
		});

		it('still times out while parked on a retry', () => {
			register(h.registry, { timeoutMs: 60_000 });
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 1);
			h.registry.noteRetryState(TARGET, TAB, true);
			h.setNow(1_000_000 + 61_000);
			h.registry.sweepExpired();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('timeout');
		});
	});

	describe('output capture (#2066)', () => {
		it("hands the dispatched turn's output to the fire", () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteData(KEY, 'Working on it. ');
			h.registry.noteData(KEY, 'Final answer: 42');
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires[0].output).toBe('Working on it. Final answer: 42');
		});

		it('ignores output a predecessor turn emits while the entry is pending', () => {
			register(h.registry);
			h.registry.noteData(KEY, 'predecessor reply');
			h.registry.noteSpawn(KEY);
			h.registry.noteData(KEY, 'our reply');
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires[0].output).toBe('our reply');
		});

		it('ignores output from another tab of the same agent', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteData(buildProcessSessionId(TARGET, 'tab-2'), 'not ours');
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires[0].output).toBeUndefined();
		});

		it('keeps only the tail of a long reply, enough to report truncation', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteData(KEY, 'x'.repeat(CAPTURED_OUTPUT_MAX_CHARS));
			h.registry.noteData(KEY, 'the end');
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			const output = h.fires[0].output ?? '';
			expect(output).toHaveLength(CAPTURED_OUTPUT_MAX_CHARS);
			expect(output.endsWith('the end')).toBe(true);
		});

		it('adopts output a --new-tab process emitted before registration', () => {
			h.registry.noteSpawn(KEY);
			h.registry.noteData(KEY, 'early ');
			register(h.registry, { armFromRecentSpawn: true });
			h.registry.noteData(KEY, 'late');
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires[0].output).toBe('early late');
		});

		it('adopts output of a --new-tab turn that finished before registration', () => {
			h.registry.noteSpawn(KEY);
			h.registry.noteData(KEY, 'quick reply');
			h.registry.noteExit(KEY, 0);
			register(h.registry, { armFromRecentSpawn: true });
			h.runTimers();
			expect(h.fires[0].output).toBe('quick reply');
		});

		it("does not carry a previous turn's output into a new spawn", () => {
			h.registry.noteSpawn(KEY);
			h.registry.noteData(KEY, 'old turn');
			h.registry.noteSpawn(KEY);
			register(h.registry, { armFromRecentSpawn: true });
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires[0].output).toBeUndefined();
		});
	});

	describe('Auto Run finality', () => {
		it('parks instead of firing while an Auto Run is running, then fires once at the end', () => {
			register(h.registry);
			h.setAutoRun(true);
			h.registry.noteSpawn(KEY);

			// Three tasks, three process exits - none of them should wake the caller.
			for (let i = 0; i < 3; i++) {
				h.registry.noteExit(KEY, 0);
				h.runTimers();
			}
			expect(h.fires).toHaveLength(0);

			h.setAutoRun(false);
			h.registry.noteAutoRunFinal(TARGET, { tasksCompleted: 3, tasksTotal: 3 });
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].tasksCompleted).toBe(3);
			expect(h.fires[0].tasksTotal).toBe(3);
			expect(h.fires[0].awaitedAutoRun).toBe(true);
		});

		it('does not mark a plain exit as having awaited Auto Run', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].awaitedAutoRun).toBeUndefined();
		});

		it('parks when an Auto Run starts during the grace window', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 0);
			// The dispatched turn's last act was to start an Auto Run; its state
			// broadcast lands after the process exit.
			h.setAutoRun(true);
			h.runTimers();
			expect(h.fires).toHaveLength(0);

			h.registry.noteAutoRunFinal(TARGET, { tasksCompleted: 5, tasksTotal: 5 });
			expect(h.fires).toHaveLength(1);
		});

		it('does not park behind an Auto Run that was already running before the dispatch', () => {
			// Auto Run is agent-scoped with no tab dimension, so a batch running in
			// another tab of the same agent must not delay - or donate its task
			// counts to - a callback correlated to this tab's turn.
			h.setAutoRunSince(500_000); // started long before this dispatch
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('completed');
			expect(h.fires[0].tasksTotal).toBeUndefined();
		});

		it('ignores an Auto Run finality edge from another agent', () => {
			register(h.registry);
			h.setAutoRun(true);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 0);
			h.registry.noteAutoRunFinal('some-other-agent');
			expect(h.fires).toHaveLength(0);
		});
	});

	describe('--new-tab spawn lookback', () => {
		it('adopts a spawn observed just before registration', () => {
			h.registry.noteSpawn(KEY);
			register(h.registry, { armFromRecentSpawn: true });
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
		});

		it('replays an exit that landed before registration', () => {
			// A very short turn can spawn AND exit before the new-tab ack round-trips
			// back to the web server. Adopting only the spawn would leave the entry
			// armed until it reported a bogus timeout.
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 0);
			register(h.registry, { armFromRecentSpawn: true });
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('completed');
		});

		it('replays a failing pre-registration exit with its exit code', () => {
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 3);
			register(h.registry, { armFromRecentSpawn: true });
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('failed');
			expect(h.fires[0].exitCode).toBe(3);
		});

		it('does not replay an exit that predates the adopted spawn', () => {
			// The predecessor turn's exit, then our spawn: still running, nothing to
			// replay.
			h.registry.noteExit(KEY, 0);
			h.setNow(1_000_100);
			h.registry.noteSpawn(KEY);
			register(h.registry, { armFromRecentSpawn: true });
			h.runTimers();
			expect(h.fires).toHaveLength(0);
		});

		it('does not adopt a prior spawn for an existing tab', () => {
			h.registry.noteSpawn(KEY);
			register(h.registry);
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(0);
		});
	});

	describe('a message queued behind others on the same tab', () => {
		it('waits for its own turn and carries only that output', () => {
			const entry = register(h.registry);
			h.registry.bindQueuedItem(entry.callbackId, 'item-ours');

			h.registry.noteSpawn(KEY, 'item-ahead');
			h.registry.noteData(KEY, 'answer to the message ahead');
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(0);

			h.registry.noteSpawn(KEY, 'item-ours');
			h.registry.noteData(KEY, 'our answer');
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('completed');
			expect(h.fires[0].entry.output).toBe('our answer');
		});

		it('is not armed by a turn that runs no queued message', () => {
			const entry = register(h.registry);
			h.registry.bindQueuedItem(entry.callbackId, 'item-ours');
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(0);
		});

		it('drops what it took from a turn that started before the item id was known', () => {
			const entry = register(h.registry);
			h.registry.noteSpawn(KEY, 'item-ahead');
			h.registry.noteData(KEY, 'answer to the message ahead');
			h.registry.noteExit(KEY, 1);
			h.registry.bindQueuedItem(entry.callbackId, 'item-ours');
			h.runTimers();
			expect(h.fires).toHaveLength(0);

			h.registry.noteSpawn(KEY, 'item-ours');
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('completed');
			expect(h.fires[0].entry.output).toBeUndefined();
		});

		it('does not time out in line, and gets its full timeout once it starts', () => {
			const entry = register(h.registry, { timeoutMs: 60_000 });
			h.registry.bindQueuedItem(entry.callbackId, 'item-ours');
			h.queued.add('item-ours');

			h.setNow(1_000_000 + 5 * 60_000);
			h.registry.sweepExpired();
			expect(h.fires).toHaveLength(0);

			h.setNow(1_000_000 + 5 * 60_000 + 50_000);
			h.queued.delete('item-ours');
			h.registry.noteSpawn(KEY, 'item-ours');

			h.setNow(1_000_000 + 5 * 60_000 + 50_000 + 59_000);
			h.registry.sweepExpired();
			expect(h.fires).toHaveLength(0);

			h.setNow(1_000_000 + 5 * 60_000 + 50_000 + 60_001);
			h.registry.sweepExpired();
			expect(h.fires.map((f) => f.status)).toEqual(['timeout']);
		});

		it('does not take a queue that has not been saved yet for an empty one', () => {
			const entry = register(h.registry, { timeoutMs: 10_000 });
			h.registry.bindQueuedItem(entry.callbackId, 'item-ours');

			h.setNow(1_000_000 + UNSAVED_QUEUE_ITEM_GRACE_MS - 1);
			h.registry.sweepExpired();
			expect(h.fires).toHaveLength(0);

			// Never saved at all: the message was removed first.
			h.setNow(1_000_000 + UNSAVED_QUEUE_ITEM_GRACE_MS + 10_000);
			h.registry.sweepExpired();
			expect(h.fires.map((f) => f.status)).toEqual(['timeout']);
		});

		it('still times out when the message left the queue without starting', () => {
			const entry = register(h.registry, { timeoutMs: 60_000 });
			h.registry.bindQueuedItem(entry.callbackId, 'item-ours');
			h.queued.add('item-ours');
			h.setNow(1_000_000 + 30_000);
			h.registry.sweepExpired();
			h.queued.delete('item-ours');

			h.setNow(1_000_000 + 30_000 + DEQUEUED_ITEM_START_GRACE_MS + 60_001);
			h.registry.sweepExpired();
			expect(h.fires.map((f) => f.status)).toEqual(['timeout']);
		});

		it('survives the gap between leaving the queue and starting', () => {
			const entry = register(h.registry, { timeoutMs: 1_000 });
			h.registry.bindQueuedItem(entry.callbackId, 'item-ours');
			h.queued.add('item-ours');
			h.registry.sweepExpired();

			// Dequeued and saved, but its process has not started yet.
			h.queued.delete('item-ours');
			h.setNow(1_000_000 + 30_000);
			h.registry.sweepExpired();
			expect(h.fires).toHaveLength(0);

			h.registry.noteSpawn(KEY, 'item-ours');
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires.map((f) => f.status)).toEqual(['completed']);
		});
	});

	describe('expiry and cancellation', () => {
		it('fires a timeout callback once the deadline passes', () => {
			register(h.registry, { timeoutMs: 60_000 });
			h.setNow(1_000_000 + 60_001);
			h.registry.sweepExpired();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('timeout');

			// Sweeping again must not double-fire.
			h.registry.sweepExpired();
			expect(h.fires).toHaveLength(1);
		});

		it('cancel() stops a later exit from firing', () => {
			const entry = register(h.registry);
			expect(h.registry.cancel(entry.callbackId)).toBe(true);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(0);
			expect(h.registry.cancel(entry.callbackId)).toBe(false);
		});

		it('cancelForTab() drops every callback bound to a closed tab', () => {
			register(h.registry);
			expect(h.registry.cancelForTab(TARGET, TAB)).toBe(1);
			h.runTimers();
			expect(h.registry.list()).toHaveLength(0);
		});

		it('cancelForTab() wakes the caller with a cancelled status', () => {
			register(h.registry);
			expect(h.registry.cancelForTab(TARGET, TAB)).toBe(1);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('cancelled');

			// Terminal: a second close (or a later exit) must not double-fire.
			expect(h.registry.cancelForTab(TARGET, TAB)).toBe(0);
			h.registry.noteSpawn(KEY);
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
		});

		it('cancelForTab() leaves callbacks bound to other tabs armed', () => {
			register(h.registry);
			register(h.registry, { targetTabId: 'tab-2' });
			expect(h.registry.cancelForTab(TARGET, 'tab-2')).toBe(1);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.registry.hasArmedFor(TARGET, TAB)).toBe(true);
		});

		// #2377: a close notice for a tab whose turn is running (or about to run)
		// woke the caller with a false `cancelled (0s)` while the turn went on.
		it('cancelForTab() ignores a close notice while the turn is running', () => {
			register(h.registry);
			h.registry.noteSpawn(KEY);
			h.setNow(1_040_000);
			expect(h.registry.cancelForTab(TARGET, TAB)).toBe(0);
			h.runTimers();
			expect(h.fires).toHaveLength(0);

			h.setNow(1_100_000);
			h.registry.noteExit(KEY, 0);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('completed');
			expect(h.fires[0].durationMs).toBe(100_000);
		});

		it('cancelForTab() keeps a --new-tab callback whose spawn lands after the close notice', () => {
			register(h.registry, { armFromRecentSpawn: true });
			expect(h.registry.cancelForTab(TARGET, TAB)).toBe(1);
			expect(h.pendingDelays()).toEqual([CLOSE_SPAWN_GRACE_MS]);
			h.registry.noteSpawn(KEY);
			// The spawn clears the close timer before it can fire.
			expect(h.pendingDelays()).not.toContain(CLOSE_SPAWN_GRACE_MS);
			h.runTimers();
			expect(h.fires).toHaveLength(0);
			expect(h.registry.hasArmedFor(TARGET, TAB)).toBe(true);

			h.registry.noteExit(KEY, 1);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('failed');
		});

		it('cancelForTab() fires cancelled once when the closed tab never spawns', () => {
			register(h.registry);
			expect(h.registry.cancelForTab(TARGET, TAB)).toBe(1);
			// A repeated notice does not schedule a second cancel.
			expect(h.registry.cancelForTab(TARGET, TAB)).toBe(0);
			expect(h.fires).toHaveLength(0);
			// The cancel waits the full spawn grace window, not the next tick.
			expect(h.pendingDelays()).toEqual([CLOSE_SPAWN_GRACE_MS]);
			expect(CLOSE_SPAWN_GRACE_MS).toBe(10_000);
			h.runTimers();
			expect(h.fires).toHaveLength(1);
			expect(h.fires[0].status).toBe('cancelled');
		});

		it('cancel() stays silent while cancelForTab() notifies', () => {
			const entry = register(h.registry);
			expect(h.registry.cancel(entry.callbackId)).toBe(true);
			expect(h.fires).toHaveLength(0);
		});
	});

	it('hasArmedFor() reports an existing arming on the same tab', () => {
		expect(h.registry.hasArmedFor(TARGET, TAB)).toBe(false);
		register(h.registry);
		expect(h.registry.hasArmedFor(TARGET, TAB)).toBe(true);
		expect(h.registry.hasArmedFor(TARGET, 'tab-2')).toBe(false);
	});

	it('refuses to arm past the runaway cap', () => {
		for (let i = 0; i < MAX_ARMED_CALLBACKS; i++) {
			register(h.registry, { targetTabId: `tab-${i}` });
		}
		expect(() => register(h.registry, { targetTabId: 'overflow' })).toThrow(/Too many/);
	});

	it('clamps the timeout to the 24h hard cap', () => {
		const entry = register(h.registry, { timeoutMs: 999 * 60 * 60 * 1000 });
		expect(entry.timeoutMs).toBe(24 * 60 * 60 * 1000);
	});

	it('measures duration from the spawn, not from registration', () => {
		register(h.registry);
		h.setNow(1_010_000);
		h.registry.noteSpawn(KEY);
		h.setNow(1_015_000);
		h.registry.noteExit(KEY, 0);
		h.runTimers();
		expect(h.fires[0].durationMs).toBe(5000);
	});
});

describe('buildProcessSessionId', () => {
	it('matches the exit listener composite id shape', () => {
		expect(buildProcessSessionId('abc', 'xyz')).toBe('abc-ai-xyz');
	});
});

describe('dispose', () => {
	it('drops entries and pending timers', () => {
		const h = makeHarness();
		register(h.registry);
		h.registry.dispose();
		expect(h.registry.list()).toHaveLength(0);
		vi.clearAllMocks();
	});
});

describe('lifecycle hooks', () => {
	const registration: DispatchCallbackRegistration = {
		targetAgentId: TARGET,
		targetTabId: TAB,
		callerAgentId: 'caller',
		timeoutMs: 60_000,
		prompt: 'go',
		autoRunId: 'autorun-1',
	};

	it('reports an armed entry to onRegister before a replayed exit can fire it', () => {
		const order: string[] = [];
		let now = 1_000;
		const registry = new DispatchCallbackRegistry({
			now: () => now,
			onRegister: (entry) => order.push(`register:${entry.state}`),
			onFire: () => order.push('fire'),
			graceMs: 0,
			setTimeoutFn: ((fn: () => void) => {
				fn();
				return 0 as unknown as ReturnType<typeof setTimeout>;
			}) as never,
		});
		// A --new-tab turn that spawned and exited before the registration landed.
		registry.noteSpawn(KEY);
		now += 10;
		registry.noteExit(KEY, 0);
		registry.register({ ...registration, armFromRecentSpawn: true });
		expect(order).toEqual(['register:armed', 'fire']);
	});

	it('reports a silent cancel() to onCancel, but not cancelForTab', () => {
		const cancelled: string[] = [];
		const registry = new DispatchCallbackRegistry({
			onFire: () => {},
			onCancel: (entry) => cancelled.push(entry.callbackId),
		});
		const first = registry.register(registration);
		expect(registry.cancel(first.callbackId)).toBe(true);
		expect(cancelled).toEqual([first.callbackId]);

		registry.register({ ...registration, targetTabId: 'tab-2' });
		registry.cancelForTab(TARGET, 'tab-2');
		expect(cancelled).toEqual([first.callbackId]);
	});

	it('keeps autoRunId on the entry it fires', () => {
		const fires: DispatchCallbackFire[] = [];
		const timers: Array<() => void> = [];
		const registry = new DispatchCallbackRegistry({
			onFire: (fire) => fires.push(fire),
			setTimeoutFn: ((fn: () => void) => {
				timers.push(fn);
				return 0 as unknown as ReturnType<typeof setTimeout>;
			}) as never,
		});
		registry.register(registration);
		registry.cancelForTab(TARGET, TAB);
		// A pending entry is cancelled once the tab-close spawn grace runs out.
		timers.splice(0).forEach((fn) => fn());
		expect(fires[0].entry.autoRunId).toBe('autorun-1');
		expect(fires[0].status).toBe('cancelled');
	});
});

describe('why a dispatch failed', () => {
	const armed = () => {
		const h = makeHarness();
		h.registry.register({
			targetAgentId: TARGET,
			targetTabId: TAB,
			callerAgentId: 'agent-caller',
			timeoutMs: 60_000,
			prompt: 'do the thing',
		});
		h.registry.noteSpawn(KEY);
		return h;
	};

	it('fails a turn stopped in Maestro even though the agent exited 0', () => {
		const h = armed();
		h.registry.noteExit(KEY, 0, { stopped: true });
		h.runTimers();
		expect(h.fires).toHaveLength(1);
		expect(h.fires[0]).toMatchObject({
			status: 'failed',
			exitCode: 0,
			failureReason: 'The turn was stopped in Maestro before it finished.',
		});
	});

	it('carries the error the turn raised before it exited', () => {
		const h = armed();
		h.registry.noteError(KEY, 'Rate limit reached');
		h.registry.noteExit(KEY, 1);
		h.runTimers();
		expect(h.fires[0]).toMatchObject({ status: 'failed', failureReason: 'Rate limit reached' });
	});

	it('does not carry an error over from an earlier turn of the tab', () => {
		const h = makeHarness();
		h.registry.noteError(KEY, 'old trouble');
		h.registry.register({
			targetAgentId: TARGET,
			targetTabId: TAB,
			callerAgentId: 'agent-caller',
			timeoutMs: 60_000,
			prompt: 'do the thing',
		});
		h.registry.noteSpawn(KEY);
		h.registry.noteExit(KEY, 1);
		h.runTimers();
		expect(h.fires[0].failureReason).not.toContain('old trouble');
	});

	it('gives no reason for a turn that completed after an error it recovered from', () => {
		const h = armed();
		h.registry.noteError(KEY, 'Connection lost, retrying');
		h.registry.noteExit(KEY, 0);
		h.runTimers();
		expect(h.fires[0].status).toBe('completed');
		expect(h.fires[0].failureReason).toBeUndefined();
	});
});
