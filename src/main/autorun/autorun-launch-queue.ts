/**
 * Per-agent queue of document Auto Runs waiting behind the agent's current run
 * (`maestro-cli auto-run --queue`).
 *
 * The queue lives in the main process, beside the Auto Run state tracker that
 * every renderer feeds, so it works the same whichever client owns the run and
 * survives a renderer reload. It is persisted to disk so an app restart does
 * not lose a stack of queued runs.
 *
 * Advancing:
 * - When a run ends on its own (tracker final edge, not stopped), the next
 *   queued run launches after a short settle delay. The settle lets the
 *   finished run's async tail (STATUS.json watcher release, completion
 *   callbacks) clear before a new run on the same agent claims the same
 *   per-agent slots.
 * - When the user stops or aborts the run, the queue is HELD: a Stop means
 *   stop, not "skip to the next one". `resume()` releases it.
 * - When the desktop refuses a queued launch, or accepts it and the run never
 *   claims the agent, the run goes back to the head of the queue and the queue
 *   is held. A queued run is never dropped without the user removing it.
 * - After an app restart there may be no run left to finish; `resume()` starts
 *   the next run on an idle agent.
 */

import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { atomicWriteJson } from '../utils/atomic-json-store';
import { captureException } from '../utils/sentry';
import type { AutoRunFinalPayload, AutoRunStateTracker } from './autorun-state-tracker';
import type {
	AutoRunQueueHoldReason,
	AutoRunQueueSnapshot,
	ConfigureAutoRunConfig,
	QueuedAutoRun,
} from '../../shared/autoRunQueue';

/** Time between a run ending and the next queued run launching. */
export const AUTO_RUN_QUEUE_SETTLE_MS = 1500;
/** How long an accepted launch may take to claim the agent before it counts as failed. */
export const AUTO_RUN_QUEUE_START_TIMEOUT_MS = 60_000;

export type AutoRunLaunchFn = (
	agentId: string,
	config: ConfigureAutoRunConfig
) => Promise<{ success: boolean; error?: string }>;

export interface AutoRunQueueNotice {
	agentId: string;
	title: string;
	message: string;
	color: 'green' | 'yellow' | 'orange' | 'red' | 'theme';
}

export interface AutoRunLaunchQueueDeps {
	tracker: Pick<AutoRunStateTracker, 'isRunning' | 'onFinal' | 'onStart'>;
	launch: AutoRunLaunchFn;
	/** Tell the user something they did not ask about (held queue, failed launch). */
	notify?: (notice: AutoRunQueueNotice) => void;
	/** JSON file the queue persists to. Omit for an in-memory queue (tests). */
	storePath?: string;
	settleMs?: number;
	startTimeoutMs?: number;
	logger?: { info: (msg: string) => void; warn: (msg: string) => void };
}

interface AgentQueue {
	items: QueuedAutoRun[];
	held: boolean;
	holdReason?: AutoRunQueueHoldReason;
	lastError?: string;
}

interface PersistedQueues {
	version: 1;
	agents: Record<string, AgentQueue>;
}

export type EnqueueResult =
	| { started: true }
	| { started: false; queued: true; item: QueuedAutoRun; position: number }
	| { started: false; queued: false; error: string };

export type ResumeResult = { started: boolean; reason?: 'empty' | 'running' };

export class AutoRunLaunchQueue {
	private queues = new Map<string, AgentQueue>();
	/** Launches the desktop accepted that have not yet claimed the agent. */
	private launching = new Map<string, { item: QueuedAutoRun; timer: NodeJS.Timeout }>();
	private settleTimers = new Map<string, NodeJS.Timeout>();
	private unsubscribers: Array<() => void> = [];
	private writeChain: Promise<void> = Promise.resolve();
	private readonly settleMs: number;
	private readonly startTimeoutMs: number;

	constructor(private readonly deps: AutoRunLaunchQueueDeps) {
		this.settleMs = deps.settleMs ?? AUTO_RUN_QUEUE_SETTLE_MS;
		this.startTimeoutMs = deps.startTimeoutMs ?? AUTO_RUN_QUEUE_START_TIMEOUT_MS;
		this.load();
		this.unsubscribers.push(
			deps.tracker.onFinal((agentId, payload) => this.handleFinal(agentId, payload)),
			deps.tracker.onStart((agentId) => this.handleStart(agentId))
		);
	}

	/**
	 * Launch `config` now when the agent is idle with nothing queued ahead of
	 * it, otherwise add it to the back of the agent's queue.
	 */
	async enqueue(agentId: string, config: ConfigureAutoRunConfig): Promise<EnqueueResult> {
		const queue = this.queues.get(agentId);
		const nothingAhead = !queue || queue.items.length === 0;
		if (nothingAhead && !this.isBusy(agentId)) {
			const item = this.createItem(agentId, config);
			const outcome = await this.launchItem(agentId, item);
			// The caller is waiting on this answer, so an immediate launch that fails
			// is reported to it instead of being parked in the queue.
			return outcome.success
				? { started: true }
				: { started: false, queued: false, error: outcome.error };
		}

		const target = this.ensureQueue(agentId);
		const item = this.createItem(agentId, config);
		target.items.push(item);
		this.persist();
		this.deps.logger?.info(
			`[AutoRunQueue] Queued run ${item.id} for ${agentId} at position ${target.items.length}`
		);
		// Items restored after a restart can be waiting on an idle agent; a new
		// arrival is as good a moment as any to start the head.
		if (!target.held && !this.isBusy(agentId)) void this.pump(agentId);
		return { started: false, queued: true, item, position: target.items.length };
	}

	snapshot(agentId: string): AutoRunQueueSnapshot {
		const queue = this.queues.get(agentId);
		return {
			agentId,
			running: this.isBusy(agentId),
			held: queue?.held ?? false,
			...(queue?.holdReason ? { holdReason: queue.holdReason } : {}),
			...(queue?.lastError ? { lastError: queue.lastError } : {}),
			items: queue ? [...queue.items] : [],
		};
	}

	/** Every agent with at least one queued run. */
	snapshots(): AutoRunQueueSnapshot[] {
		return [...this.queues.entries()]
			.filter(([, queue]) => queue.items.length > 0)
			.map(([agentId]) => this.snapshot(agentId));
	}

	/** Remove one queued run by ID (or unique ID prefix). */
	remove(agentId: string, itemId: string): QueuedAutoRun | null {
		const queue = this.queues.get(agentId);
		if (!queue) return null;
		const matches = queue.items.filter((item) => item.id === itemId || item.id.startsWith(itemId));
		const exact = queue.items.find((item) => item.id === itemId);
		const target = exact ?? (matches.length === 1 ? matches[0] : null);
		if (!target) return null;
		queue.items = queue.items.filter((item) => item !== target);
		this.dropIfEmpty(agentId);
		this.persist();
		return target;
	}

	/** Remove every queued run for the agent. Returns how many were removed. */
	clear(agentId: string): number {
		const count = this.queues.get(agentId)?.items.length ?? 0;
		this.queues.delete(agentId);
		this.cancelSettle(agentId);
		this.persist();
		return count;
	}

	/** Release a held queue and start the next run if the agent is idle. */
	async resume(agentId: string): Promise<ResumeResult> {
		const queue = this.queues.get(agentId);
		if (!queue || queue.items.length === 0) return { started: false, reason: 'empty' };
		queue.held = false;
		delete queue.holdReason;
		delete queue.lastError;
		this.persist();
		if (this.isBusy(agentId)) return { started: false, reason: 'running' };
		return { started: await this.pump(agentId) };
	}

	/** Agent deleted: drop its queue without launching anything. */
	forget(agentId: string): void {
		this.cancelSettle(agentId);
		const launching = this.launching.get(agentId);
		if (launching) clearTimeout(launching.timer);
		this.launching.delete(agentId);
		if (this.queues.delete(agentId)) this.persist();
	}

	dispose(): void {
		for (const unsubscribe of this.unsubscribers) unsubscribe();
		this.unsubscribers = [];
		for (const timer of this.settleTimers.values()) clearTimeout(timer);
		this.settleTimers.clear();
		for (const { timer } of this.launching.values()) clearTimeout(timer);
		this.launching.clear();
	}

	/** Resolves once every pending disk write has landed (tests, shutdown). */
	flush(): Promise<void> {
		return this.writeChain;
	}

	private isBusy(agentId: string): boolean {
		return (
			this.deps.tracker.isRunning(agentId) ||
			this.launching.has(agentId) ||
			this.settleTimers.has(agentId)
		);
	}

	private handleFinal(agentId: string, payload: AutoRunFinalPayload): void {
		const queue = this.queues.get(agentId);
		if (!queue || queue.items.length === 0) return;
		if (payload.stopped) {
			this.hold(agentId, 'stopped');
			const count = queue.items.length;
			this.deps.notify?.({
				agentId,
				title: 'Auto Run Queue Held',
				message: `Auto Run was stopped, so ${count} queued run${count === 1 ? '' : 's'} will not start on ${count === 1 ? 'its' : 'their'} own. Resume with: maestro-cli auto-run-queue --resume -a ${agentId}`,
				color: 'yellow',
			});
			return;
		}
		if (queue.held) return;
		this.cancelSettle(agentId);
		const timer = setTimeout(() => {
			this.settleTimers.delete(agentId);
			void this.pump(agentId);
		}, this.settleMs);
		timer.unref?.();
		this.settleTimers.set(agentId, timer);
	}

	private handleStart(agentId: string): void {
		const launching = this.launching.get(agentId);
		if (!launching) return;
		clearTimeout(launching.timer);
		this.launching.delete(agentId);
	}

	/** Launch the head of a not-held queue on an idle agent. True when it started. */
	private async pump(agentId: string): Promise<boolean> {
		const queue = this.queues.get(agentId);
		if (!queue || queue.held || queue.items.length === 0 || this.isBusy(agentId)) return false;
		const item = queue.items.shift() as QueuedAutoRun;
		this.dropIfEmpty(agentId);
		this.persist();
		const outcome = await this.launchItem(agentId, item);
		if (!outcome.success) this.requeueHeld(agentId, item, outcome.error);
		return outcome.success;
	}

	private async launchItem(
		agentId: string,
		item: QueuedAutoRun
	): Promise<{ success: true } | { success: false; error: string }> {
		// Reserve the agent before the round-trip so a second enqueue in the
		// meantime queues behind this run instead of racing it.
		const timer = setTimeout(() => this.handleStartTimeout(agentId, item), this.startTimeoutMs);
		timer.unref?.();
		this.launching.set(agentId, { item, timer });

		let result: { success: boolean; error?: string };
		try {
			result = await this.deps.launch(agentId, { ...item.config, launch: true });
		} catch (error) {
			void captureException(error instanceof Error ? error : new Error(String(error)), {
				extra: { area: 'autorun-launch-queue', agentId, itemId: item.id },
			});
			result = { success: false, error: error instanceof Error ? error.message : String(error) };
		}

		if (result.success) {
			this.deps.logger?.info(`[AutoRunQueue] Launched run ${item.id} for ${agentId}`);
			return { success: true };
		}
		// Only clear our own reservation: the start edge may already have cleared
		// it, and a later launch may own the slot by now.
		if (this.launching.get(agentId)?.item === item) {
			clearTimeout(timer);
			this.launching.delete(agentId);
		}
		const error = result.error || 'The desktop did not start the Auto Run';
		this.deps.logger?.warn(`[AutoRunQueue] Launch of ${item.id} for ${agentId} failed: ${error}`);
		return { success: false, error };
	}

	/** The desktop accepted the launch but the run never claimed the agent. */
	private handleStartTimeout(agentId: string, item: QueuedAutoRun): void {
		if (this.launching.get(agentId)?.item !== item) return;
		this.launching.delete(agentId);
		this.requeueHeld(
			agentId,
			item,
			'The desktop accepted the queued run, but it never started (Auto Run may be disabled, or another window owns this agent)'
		);
	}

	private requeueHeld(agentId: string, item: QueuedAutoRun, error: string): void {
		const queue = this.ensureQueue(agentId);
		queue.items.unshift(item);
		this.hold(agentId, 'launch-failed', error);
		this.deps.notify?.({
			agentId,
			title: 'Queued Auto Run Did Not Start',
			message: `${error}. The queue is held. Fix the cause, then run: maestro-cli auto-run-queue --resume -a ${agentId}`,
			color: 'red',
		});
	}

	private hold(agentId: string, reason: AutoRunQueueHoldReason, error?: string): void {
		const queue = this.ensureQueue(agentId);
		queue.held = true;
		queue.holdReason = reason;
		if (error) queue.lastError = error;
		else delete queue.lastError;
		this.cancelSettle(agentId);
		this.persist();
	}

	private cancelSettle(agentId: string): void {
		const timer = this.settleTimers.get(agentId);
		if (timer) clearTimeout(timer);
		this.settleTimers.delete(agentId);
	}

	private ensureQueue(agentId: string): AgentQueue {
		let queue = this.queues.get(agentId);
		if (!queue) {
			queue = { items: [], held: false };
			this.queues.set(agentId, queue);
		}
		return queue;
	}

	/** An empty queue carries no state worth keeping, hold included. */
	private dropIfEmpty(agentId: string): void {
		if (this.queues.get(agentId)?.items.length === 0) this.queues.delete(agentId);
	}

	private createItem(agentId: string, config: ConfigureAutoRunConfig): QueuedAutoRun {
		const taken = new Set(this.queues.get(agentId)?.items.map((item) => item.id));
		let id = randomUUID().slice(0, 8);
		while (taken.has(id)) id = randomUUID().slice(0, 8);
		return { id, queuedAt: Date.now(), config: { ...config, launch: true } };
	}

	private load(): void {
		const { storePath } = this.deps;
		if (!storePath || !fs.existsSync(storePath)) return;
		try {
			const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8')) as PersistedQueues;
			for (const [agentId, queue] of Object.entries(parsed?.agents ?? {})) {
				if (!Array.isArray(queue?.items) || queue.items.length === 0) continue;
				this.queues.set(agentId, {
					items: queue.items,
					held: queue.held === true,
					...(queue.holdReason ? { holdReason: queue.holdReason } : {}),
					...(queue.lastError ? { lastError: queue.lastError } : {}),
				});
			}
		} catch (error) {
			// A corrupt queue file must not take Auto Run down with it. Report it
			// and start empty; the next write replaces the file.
			void captureException(error instanceof Error ? error : new Error(String(error)), {
				extra: { area: 'autorun-launch-queue', op: 'load', storePath },
			});
		}
	}

	private persist(): void {
		const { storePath } = this.deps;
		if (!storePath) return;
		// Cloned now: the write runs later, and the live queues keep changing.
		const data: PersistedQueues = structuredClone({
			version: 1,
			agents: Object.fromEntries(this.queues),
		});
		this.writeChain = this.writeChain
			.then(() => atomicWriteJson(storePath, data))
			.catch((error) => {
				void captureException(error instanceof Error ? error : new Error(String(error)), {
					extra: { area: 'autorun-launch-queue', op: 'persist', storePath },
				});
			});
	}
}

let sharedQueue: AutoRunLaunchQueue | null = null;

/** Wire the process-wide queue. Replaces (and disposes) any earlier one. */
export function initAutoRunLaunchQueue(deps: AutoRunLaunchQueueDeps): AutoRunLaunchQueue {
	sharedQueue?.dispose();
	sharedQueue = new AutoRunLaunchQueue(deps);
	return sharedQueue;
}

/** The live queue, or null before main wires it. */
export function getAutoRunLaunchQueue(): AutoRunLaunchQueue | null {
	return sharedQueue;
}

/** Test-only reset. */
export function resetAutoRunLaunchQueue(): void {
	sharedQueue?.dispose();
	sharedQueue = null;
}
