/**
 * In-memory registry of armed dispatch callbacks.
 *
 * Pure and dependency-injected (clock, id generator, timers, Auto Run probe) in
 * the style of cue-completion-service.ts, so the whole lifecycle is testable
 * without Electron, a process manager, or a renderer.
 *
 * Correlation model: an entry is keyed by the composite process session id the
 * exit listener sees for the dispatched tab (`{agentId}-ai-{tabId}`) and only
 * fires for exits that happen AFTER the dispatched process actually started.
 * That start gate is what makes `--queue` safe: a queued prompt can sit behind
 * another turn for minutes, and that predecessor's exit must not fire us. A tab
 * can hold several queued messages, so an entry that knows its queue item only
 * arms on the spawn that carries that item's id (see bindQueuedItem).
 */

import type {
	DispatchCallbackEntry,
	DispatchCallbackFire,
	DispatchCallbackRegistration,
	DispatchCallbackStatus,
} from './types';
import { DISPATCH_OUTPUT_MAX_CHARS } from './dispatch-callback-prompt';

/** Cap on simultaneously armed callbacks - a cheap runaway guard. */
export const MAX_ARMED_CALLBACKS = 200;

/** Default give-up window (1 hour), matching the CLI default. */
export const DEFAULT_CALLBACK_TIMEOUT_MS = 60 * 60 * 1000;

/** Hard cap on --callback-timeout (24 hours). */
export const MAX_CALLBACK_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/**
 * How long to wait after a dispatched process exits before firing, when no Auto
 * Run is active yet. Covers the race where the dispatched turn's last act is to
 * start an Auto Run: the batch's `isRunning: true` broadcast lands a beat after
 * the turn's process exits, and firing immediately would wake the caller while
 * the real work is only starting.
 */
export const AUTORUN_GRACE_MS = 3000;

/**
 * How far back a `--new-tab` registration may look for an already-observed
 * spawn. The renderer can spawn the agent before the new-tab ack round-trips
 * back to the web server, so without this the entry would sit `pending` forever
 * and only ever fire on timeout.
 */
export const SPAWN_LOOKBACK_MS = 60_000;

/**
 * How long a tab-close notice waits for the dispatched turn to spawn before
 * the callback fires `cancelled`. A `--new-tab` dispatch hands its prompt to the
 * renderer before the tab turns busy, so a close notice can land while the
 * turn is about to start. If the spawn arrives inside this window, the turn
 * runs and its real exit fires the callback.
 */
export const CLOSE_SPAWN_GRACE_MS = 10_000;

/**
 * How long a queued message counts as waiting before `isItemQueued` has ever
 * reported it. That check reads the saved queue, and the renderer postpones a save
 * for as long as an agent keeps streaming, so "not in the queue" can also mean
 * "not saved yet". Bounded, so a message that was removed before any save cannot
 * hold its callback forever.
 */
export const UNSAVED_QUEUE_ITEM_GRACE_MS = 60 * 60 * 1000;

/**
 * How long a message counts as waiting after the saved queue last listed it. It
 * leaves the queue before its process starts, and a sweep in that gap would time
 * out a callback whose turn is about to run. Longer than one sweep interval, so
 * the sweep that first misses the item is always inside it.
 */
export const DEQUEUED_ITEM_START_GRACE_MS = 2 * 60 * 1000;

/**
 * How much of a dispatched turn's output to keep. Twice the rendered cap so
 * `truncateDispatchOutput` can still tell the caller the text was cut.
 */
export const CAPTURED_OUTPUT_MAX_CHARS = DISPATCH_OUTPUT_MAX_CHARS * 2;

function appendCapped(existing: string | undefined, text: string): string {
	const combined = (existing ?? '') + text;
	return combined.length > CAPTURED_OUTPUT_MAX_CHARS
		? combined.slice(-CAPTURED_OUTPUT_MAX_CHARS)
		: combined;
}

export interface DispatchCallbackRegistryDeps {
	now?: () => number;
	generateId?: () => string;
	/**
	 * When an Auto Run batch started for this agent, or `undefined` when none is
	 * running. Fed by the main-process AutoRunStateTracker (Phase 2). When absent,
	 * callbacks behave as single-run only.
	 *
	 * The timestamp (not just a boolean) is what keeps the parking tab-safe: Auto
	 * Run is agent-scoped with no tab dimension, so a batch that was already
	 * running in another tab when our dispatch started is by definition unrelated
	 * to it and must not delay - or contribute its task counts to - our callback.
	 */
	autoRunRunningSince?: (agentId: string) => number | undefined;
	/**
	 * Whether this message is still waiting in the agent's execution queue. While
	 * it is, its callback cannot expire: the timeout bounds the run, not the wait
	 * for a turn. When absent, the timeout counts from the dispatch.
	 */
	isItemQueued?: (agentId: string, queueItemId: string) => boolean;
	/** Invoked exactly once per entry when it fires. */
	onFire: (fire: DispatchCallbackFire) => void;
	graceMs?: number;
	setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
	logger?: { info: (msg: string) => void; warn: (msg: string) => void };
}

/** Build the composite process session id for an AI tab. */
export function buildProcessSessionId(agentId: string, tabId: string): string {
	return `${agentId}-ai-${tabId}`;
}

let idCounter = 0;

function defaultGenerateId(): string {
	idCounter += 1;
	return `cb_${Date.now().toString(36)}${idCounter.toString(36).padStart(3, '0')}`;
}

export class DispatchCallbackRegistry {
	private entries = new Map<string, DispatchCallbackEntry>();
	private graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/** callbackId -> pending tab-close timer (see CLOSE_SPAWN_GRACE_MS). */
	private closeTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/** processSessionId -> last observed spawn time (see SPAWN_LOOKBACK_MS). */
	private recentSpawns = new Map<string, number>();
	/** processSessionId -> last observed exit (see SPAWN_LOOKBACK_MS). */
	private recentExits = new Map<string, { at: number; exitCode: number | null }>();
	/**
	 * processSessionId -> output since its last spawn, kept only while that spawn
	 * is inside SPAWN_LOOKBACK_MS. Lets a late `--new-tab` registration adopt
	 * output its process already emitted.
	 */
	private recentOutput = new Map<string, string>();
	private readonly now: () => number;
	private readonly generateId: () => string;
	private readonly graceMs: number;
	private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	private readonly clearTimeoutFn: (handle: ReturnType<typeof setTimeout>) => void;
	private readonly deps: DispatchCallbackRegistryDeps;

	constructor(deps: DispatchCallbackRegistryDeps) {
		this.deps = deps;
		this.now = deps.now ?? (() => Date.now());
		this.generateId = deps.generateId ?? defaultGenerateId;
		this.graceMs = deps.graceMs ?? AUTORUN_GRACE_MS;
		this.setTimeoutFn = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
		this.clearTimeoutFn = deps.clearTimeoutFn ?? ((h) => clearTimeout(h));
	}

	/**
	 * Arm a callback for a dispatch that has just been delivered.
	 * Throws when the armed-entry cap is hit, so the caller reports a real error
	 * rather than silently dropping the promise to wake up.
	 */
	register(registration: DispatchCallbackRegistration): DispatchCallbackEntry {
		if (this.countActive() >= MAX_ARMED_CALLBACKS) {
			throw new Error(
				`Too many armed dispatch callbacks (${MAX_ARMED_CALLBACKS}). Cancel some before arming more.`
			);
		}
		const now = this.now();
		// A non-finite timeout would propagate NaN into `expiresAt`, and `NaN >
		// now` is always false - the entry would never expire, defeating the
		// runaway guard MAX_CALLBACK_TIMEOUT_MS exists for.
		const requestedTimeoutMs = Number.isFinite(registration.timeoutMs)
			? registration.timeoutMs
			: DEFAULT_CALLBACK_TIMEOUT_MS;
		const timeoutMs = Math.min(Math.max(requestedTimeoutMs, 1000), MAX_CALLBACK_TIMEOUT_MS);
		const entry: DispatchCallbackEntry = {
			...registration,
			timeoutMs,
			callbackId: this.generateId(),
			processSessionId: buildProcessSessionId(registration.targetAgentId, registration.targetTabId),
			createdAt: now,
			expiresAt: now + timeoutMs,
			state: 'pending',
		};

		// --new-tab only: the renderer may already have spawned the agent before
		// this registration landed. The tab id is brand new, so a recent spawn
		// against it can only be our dispatch.
		let replayExit: { at: number; exitCode: number | null } | undefined;
		if (registration.armFromRecentSpawn) {
			const spawnedAt = this.recentSpawns.get(entry.processSessionId);
			if (spawnedAt !== undefined && now - spawnedAt <= SPAWN_LOOKBACK_MS) {
				entry.state = 'armed';
				entry.startedAt = spawnedAt;
				const earlyOutput = this.recentOutput.get(entry.processSessionId);
				if (earlyOutput) entry.output = earlyOutput;
				// A short turn can spawn AND exit before the new-tab ack round-trips
				// back here. Adopting only the spawn would leave the entry armed
				// forever, reporting a bogus `timeout` instead of the real result.
				const exit = this.recentExits.get(entry.processSessionId);
				if (exit && exit.at >= spawnedAt) replayExit = exit;
			}
		}

		this.entries.set(entry.callbackId, entry);
		this.deps.logger?.info(
			`[DispatchCallback] armed ${entry.callbackId} target=${entry.processSessionId} caller=${entry.callerAgentId}`
		);
		if (replayExit) {
			this.deps.logger?.info(
				`[DispatchCallback] ${entry.callbackId} replaying exit observed before registration`
			);
			this.noteExit(entry.processSessionId, replayExit.exitCode);
		}
		return entry;
	}

	/**
	 * Tie a callback to the queue item its prompt became. The item id is only known
	 * once the renderer has queued the prompt, so another turn of the tab may have
	 * started in between and armed the entry: that turn is not ours, so the entry
	 * goes back to waiting for its own item.
	 */
	bindQueuedItem(callbackId: string, queueItemId: string): void {
		const entry = this.entries.get(callbackId);
		if (!entry || this.isTerminal(entry)) return;
		this.clearTimers(callbackId);
		entry.queueItemId = queueItemId;
		entry.waitingUntil = this.now() + UNSAVED_QUEUE_ITEM_GRACE_MS;
		entry.state = 'pending';
		entry.startedAt = undefined;
		entry.exitCode = undefined;
		entry.durationMs = undefined;
		entry.output = undefined;
	}

	/**
	 * A process started. Flips the matching pending entry to `armed` so the next
	 * exit of that tab is recognised as ours. `queueItemId` names the queued
	 * message this turn runs, when it runs one.
	 */
	noteSpawn(processSessionId: string, queueItemId?: string): void {
		const now = this.now();
		this.recentSpawns.set(processSessionId, now);
		this.recentOutput.delete(processSessionId);
		this.prunePendingSpawns(now);
		for (const entry of this.entries.values()) {
			if (entry.processSessionId !== processSessionId) continue;
			if (entry.state !== 'pending') continue;
			if (entry.queueItemId !== undefined) {
				// Another message of this tab started; ours is still in line.
				if (entry.queueItemId !== queueItemId) continue;
				entry.expiresAt = now + entry.timeoutMs;
			}
			// The turn started after all, so a tab-close notice that raced it is void.
			this.clearTimers(entry.callbackId);
			entry.state = 'armed';
			entry.startedAt = now;
		}
	}

	/**
	 * A process emitted display text. Captured for {{DISPATCH_OUTPUT}} on armed
	 * entries only: a `pending` entry's tab is still running a predecessor turn
	 * whose text is not ours.
	 */
	noteData(processSessionId: string, text: string): void {
		if (!text) return;
		if (this.recentSpawns.has(processSessionId)) {
			this.recentOutput.set(
				processSessionId,
				appendCapped(this.recentOutput.get(processSessionId), text)
			);
		}
		for (const entry of this.entries.values()) {
			if (entry.processSessionId !== processSessionId) continue;
			if (entry.state !== 'armed') continue;
			entry.output = appendCapped(entry.output, text);
		}
	}

	/** Keep the spawn/exit lookback maps from growing without bound. */
	private prunePendingSpawns(now: number): void {
		for (const [key, at] of this.recentSpawns) {
			if (now - at > SPAWN_LOOKBACK_MS) {
				this.recentSpawns.delete(key);
				this.recentOutput.delete(key);
			}
		}
		for (const [key, exit] of this.recentExits) {
			if (now - exit.at > SPAWN_LOOKBACK_MS) this.recentExits.delete(key);
		}
	}

	/**
	 * Whether an Auto Run batch that this dispatch itself could have started is
	 * running on the target agent. Auto Run state is agent-scoped (no tab
	 * dimension), so a batch already running before our turn started belongs to
	 * some other tab and must not park us.
	 */
	private shouldAwaitAutoRun(entry: DispatchCallbackEntry): boolean {
		const runningSince = this.deps.autoRunRunningSince?.(entry.targetAgentId);
		if (runningSince === undefined) return false;
		return runningSince >= (entry.startedAt ?? entry.createdAt);
	}

	/**
	 * A process exited. Fires (after the Auto Run grace window) or parks the
	 * entry until the Auto Run batch finishes.
	 */
	noteExit(processSessionId: string, exitCode: number | null): void {
		const observedAt = this.now();
		this.recentExits.set(processSessionId, { at: observedAt, exitCode });
		this.prunePendingSpawns(observedAt);
		for (const entry of [...this.entries.values()]) {
			if (entry.processSessionId !== processSessionId) continue;
			if (entry.state !== 'armed') continue;
			entry.exitCode = exitCode;
			entry.durationMs = this.now() - (entry.startedAt ?? entry.createdAt);

			if (this.shouldAwaitAutoRun(entry)) {
				entry.state = 'awaiting-autorun';
				this.deps.logger?.info(
					`[DispatchCallback] ${entry.callbackId} parked - Auto Run still running on ${entry.targetAgentId}`
				);
				continue;
			}

			entry.state = 'grace';
			const handle = this.setTimeoutFn(() => {
				this.graceTimers.delete(entry.callbackId);
				const current = this.entries.get(entry.callbackId);
				if (!current || current.state !== 'grace') return;
				// An Auto Run started during the grace window: park instead of firing.
				if (this.shouldAwaitAutoRun(current)) {
					current.state = 'awaiting-autorun';
					return;
				}
				this.fire(current, current.exitCode === 0 ? 'completed' : 'failed');
			}, this.graceMs);
			this.graceTimers.set(entry.callbackId, handle);
		}
	}

	/**
	 * The agent's Auto Run batch reached its running -> not-running edge. Fires
	 * every entry parked on that agent, exactly once each.
	 */
	noteAutoRunFinal(
		agentId: string,
		progress?: { tasksCompleted?: number; tasksTotal?: number }
	): void {
		for (const entry of [...this.entries.values()]) {
			if (entry.targetAgentId !== agentId) continue;
			if (entry.state !== 'awaiting-autorun') continue;
			this.fire(entry, entry.exitCode === 0 ? 'completed' : 'failed', progress, true);
		}
	}

	/**
	 * Fire `timeout` callbacks for everything past its deadline. An entry whose
	 * message is still queued has its deadline moved along instead.
	 */
	sweepExpired(): void {
		const now = this.now();
		for (const entry of [...this.entries.values()]) {
			if (this.isTerminal(entry)) continue;
			if (this.isWaitingInQueue(entry)) {
				entry.expiresAt = now + entry.timeoutMs;
				continue;
			}
			if (entry.expiresAt > now) continue;
			this.deps.logger?.warn(
				`[DispatchCallback] ${entry.callbackId} timed out after ${entry.timeoutMs}ms`
			);
			this.fire(entry, 'timeout');
		}
	}

	private isWaitingInQueue(entry: DispatchCallbackEntry): boolean {
		if (entry.state !== 'pending' || entry.queueItemId === undefined) return false;
		if (!this.deps.isItemQueued) return false;
		if (this.deps.isItemQueued(entry.targetAgentId, entry.queueItemId)) {
			entry.waitingUntil = this.now() + DEQUEUED_ITEM_START_GRACE_MS;
			return true;
		}
		return entry.waitingUntil !== undefined && this.now() < entry.waitingUntil;
	}

	/** Cancel a single callback by id. Returns false when unknown/terminal. */
	cancel(callbackId: string): boolean {
		const entry = this.entries.get(callbackId);
		if (!entry || this.isTerminal(entry)) return false;
		this.clearTimers(callbackId);
		entry.state = 'cancelled';
		this.entries.delete(callbackId);
		return true;
	}

	/**
	 * Cancel everything targeting a tab that just went away, waking each caller
	 * with a `cancelled` status. Without this a closed target tab leaves an entry
	 * armed until its timeout, so the caller hears about it up to an hour later as
	 * a bogus `timeout`.
	 *
	 * Deliberately louder than plain `cancel()`, which stays silent: that path is
	 * used for dispatches the caller already knows failed (it got `success: false`
	 * back from the CLI), while a target tab closed mid-flight is invisible to the
	 * caller.
	 *
	 * The notice alone does not prove the turn is gone (#2377):
	 * - `armed`: the tab's process spawned and has not exited, so the turn is
	 *   still running. The notice is ignored and the real exit fires the callback.
	 * - `pending`: the turn has not spawned yet, but it may be about to. The
	 *   entry fires `cancelled` only if no spawn arrives within
	 *   CLOSE_SPAWN_GRACE_MS.
	 *
	 * Returns how many entries were cancelled or scheduled to cancel.
	 */
	cancelForTab(agentId: string, tabId: string): number {
		const key = buildProcessSessionId(agentId, tabId);
		let cancelled = 0;
		for (const entry of [...this.entries.values()]) {
			if (entry.processSessionId !== key) continue;
			if (this.isTerminal(entry)) continue;
			if (entry.state === 'armed') {
				this.deps.logger?.warn(
					`[DispatchCallback] ${entry.callbackId} kept - target tab ${tabId} reported closed while its turn is still running`
				);
				continue;
			}
			if (entry.state === 'pending') {
				if (this.closeTimers.has(entry.callbackId)) continue;
				this.deps.logger?.info(
					`[DispatchCallback] ${entry.callbackId} target tab ${tabId} closed before its turn started - cancelling unless it spawns`
				);
				const handle = this.setTimeoutFn(() => {
					this.closeTimers.delete(entry.callbackId);
					const current = this.entries.get(entry.callbackId);
					if (!current || current.state !== 'pending') return;
					this.deps.logger?.info(
						`[DispatchCallback] ${entry.callbackId} cancelled - target tab ${tabId} closed`
					);
					this.fire(current, 'cancelled');
				}, CLOSE_SPAWN_GRACE_MS);
				this.closeTimers.set(entry.callbackId, handle);
				cancelled += 1;
				continue;
			}
			this.deps.logger?.info(
				`[DispatchCallback] ${entry.callbackId} cancelled - target tab ${tabId} closed`
			);
			this.fire(entry, 'cancelled');
			cancelled += 1;
		}
		return cancelled;
	}

	/** True when a non-terminal callback already targets this exact tab. */
	hasArmedFor(agentId: string, tabId: string): boolean {
		const key = buildProcessSessionId(agentId, tabId);
		for (const entry of this.entries.values()) {
			if (entry.processSessionId === key && !this.isTerminal(entry)) return true;
		}
		return false;
	}

	/** Snapshot of live entries (for `dispatch callbacks list`). */
	list(): DispatchCallbackEntry[] {
		return [...this.entries.values()].filter((e) => !this.isTerminal(e));
	}

	get(callbackId: string): DispatchCallbackEntry | undefined {
		return this.entries.get(callbackId);
	}

	/** Drop every timer and entry (app shutdown / tests). */
	dispose(): void {
		for (const handle of this.graceTimers.values()) this.clearTimeoutFn(handle);
		this.graceTimers.clear();
		for (const handle of this.closeTimers.values()) this.clearTimeoutFn(handle);
		this.closeTimers.clear();
		this.entries.clear();
		this.recentSpawns.clear();
		this.recentExits.clear();
		this.recentOutput.clear();
	}

	private countActive(): number {
		let count = 0;
		for (const entry of this.entries.values()) if (!this.isTerminal(entry)) count += 1;
		return count;
	}

	private isTerminal(entry: DispatchCallbackEntry): boolean {
		return entry.state === 'fired' || entry.state === 'cancelled';
	}

	/**
	 * Single-transition guard. Everything funnels through here, so a second
	 * completion (or a timeout racing a real exit) is a no-op.
	 */
	private fire(
		entry: DispatchCallbackEntry,
		status: DispatchCallbackStatus,
		progress?: { tasksCompleted?: number; tasksTotal?: number },
		awaitedAutoRun = false
	): void {
		if (this.isTerminal(entry)) return;
		this.clearTimers(entry.callbackId);
		entry.state = 'fired';
		this.entries.delete(entry.callbackId);
		const fire: DispatchCallbackFire = {
			entry,
			status,
			exitCode: entry.exitCode ?? null,
			durationMs: entry.durationMs ?? this.now() - entry.createdAt,
			...(entry.output ? { output: entry.output } : {}),
			...(awaitedAutoRun ? { awaitedAutoRun: true } : {}),
			...(progress?.tasksCompleted !== undefined
				? { tasksCompleted: progress.tasksCompleted }
				: {}),
			...(progress?.tasksTotal !== undefined ? { tasksTotal: progress.tasksTotal } : {}),
		};
		this.deps.onFire(fire);
	}

	private clearTimers(callbackId: string): void {
		for (const timers of [this.graceTimers, this.closeTimers]) {
			const handle = timers.get(callbackId);
			if (handle === undefined) continue;
			this.clearTimeoutFn(handle);
			timers.delete(callbackId);
		}
	}
}
