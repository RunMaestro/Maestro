/**
 * Main-process mirror of per-agent Auto Run state.
 *
 * Auto Run is renderer-owned state. Until now the only thing the main process
 * learned about it was `web:broadcastAutoRunState`, which forwards to the web
 * server and returns early when there is no web server - so with Live Mode off,
 * nothing in the main process could tell "the process exited and the agent is
 * done" from "the process exited and Auto Run is about to spawn task 4".
 *
 * This tracker is fed unconditionally from that same IPC handler, before the
 * web-server null check, and is the first-party signal main-process consumers
 * (dispatch callbacks today, Cue's agent.completed later) use for Auto Run
 * finality.
 *
 * Note on the running -> not-running edge: the renderer clears the state to
 * `null` when a batch ends (useBatchRunner's `broadcastAutoRunState(sessionId,
 * null)`), so `null` must be treated as "not running" and still produce the
 * edge. The web broadcaster's own transition detection only looks at the
 * non-null branch, which is why `autorun_complete` was unreliable there.
 */

import { captureException } from '../utils/sentry';

export interface AutoRunTrackedState {
	isRunning: boolean;
	totalTasks?: number;
	completedTasks?: number;
	totalTasksAcrossAllDocs?: number;
	completedTasksAcrossAllDocs?: number;
	/** The user asked the run to stop (Stop, or Abort on an error pause). */
	isStopping?: boolean;
}

export interface AutoRunFinalPayload {
	tasksCompleted?: number;
	tasksTotal?: number;
	/**
	 * True when the run ended because the user stopped or aborted it, not because
	 * it ran out of work. Read from the last state broadcast before the edge: the
	 * renderer keeps `isStopping` set from the Stop press until the run clears.
	 */
	stopped?: boolean;
}

type FinalListener = (agentId: string, payload: AutoRunFinalPayload) => void;
type StartListener = (agentId: string) => void;

export class AutoRunStateTracker {
	private states = new Map<string, AutoRunTrackedState>();
	/** agentId -> when the current running batch began. */
	private runningSince = new Map<string, number>();
	/** Claims that have not yet been promoted by a renderer state broadcast. */
	private provisionalStarts = new Set<string>();
	private listeners = new Set<FinalListener>();
	private startListeners = new Set<StartListener>();

	/**
	 * Record the latest Auto Run state for an agent. `null` means "no Auto Run"
	 * (batch finished or was cleared) and produces the finality edge when the
	 * agent was previously running.
	 */
	update(agentId: string, state: AutoRunTrackedState | null): void {
		const previous = this.states.get(agentId);
		const wasRunning = previous?.isRunning === true;
		const wasProvisional = this.provisionalStarts.delete(agentId);

		if (!state) {
			this.states.delete(agentId);
			this.runningSince.delete(agentId);
			if (wasRunning && !wasProvisional) this.emitFinal(agentId, previous);
			return;
		}

		this.states.set(agentId, state);
		if (state.isRunning) {
			if (!wasRunning) {
				this.runningSince.set(agentId, Date.now());
				this.emitStart(agentId);
			}
		} else {
			this.runningSince.delete(agentId);
		}
		if (wasRunning && !state.isRunning && !wasProvisional) this.emitFinal(agentId, state);
	}

	/** True while a batch is running for this agent. */
	isRunning(agentId: string): boolean {
		return this.states.get(agentId)?.isRunning === true;
	}

	/**
	 * Atomically reserve an agent for a new Auto Run.
	 *
	 * Every renderer shares this main-process tracker, so unlike a renderer-local
	 * store check this serializes near-simultaneous starts from desktop and browser
	 * clients. The first real state broadcast replaces the provisional state.
	 */
	tryClaimStart(agentId: string): boolean {
		if (this.isRunning(agentId)) return false;
		this.states.set(agentId, { isRunning: true });
		this.runningSince.set(agentId, Date.now());
		this.provisionalStarts.add(agentId);
		this.emitStart(agentId);
		return true;
	}

	/**
	 * Release a claim when preparation fails before the renderer publishes its
	 * first real running state. Once promoted, a stale rollback cannot clear the
	 * active batch.
	 */
	releaseStartClaim(agentId: string): boolean {
		if (!this.provisionalStarts.delete(agentId)) return false;
		this.states.delete(agentId);
		this.runningSince.delete(agentId);
		return true;
	}

	/**
	 * When the current batch started, or `undefined` when none is running.
	 * Consumers that correlate against a specific turn (dispatch callbacks) need
	 * this to tell "the batch my dispatch just started" from "a batch that was
	 * already running in some other tab of the same agent".
	 */
	getRunningSince(agentId: string): number | undefined {
		return this.runningSince.get(agentId);
	}

	getState(agentId: string): AutoRunTrackedState | undefined {
		return this.states.get(agentId);
	}

	/** Subscribe to the running -> not-running edge. Returns an unsubscribe fn. */
	onFinal(listener: FinalListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Subscribe to the not-running -> running edge: a renderer claimed the agent
	 * for a new run, or a running state arrived with no claim before it. Returns
	 * an unsubscribe fn.
	 */
	onStart(listener: StartListener): () => void {
		this.startListeners.add(listener);
		return () => this.startListeners.delete(listener);
	}

	/** Forget an agent entirely (agent deleted). Does not emit an edge. */
	clear(agentId: string): void {
		this.states.delete(agentId);
		this.runningSince.delete(agentId);
		this.provisionalStarts.delete(agentId);
	}

	private emitFinal(agentId: string, state: AutoRunTrackedState | undefined): void {
		const payload: AutoRunFinalPayload = {
			...(state?.completedTasksAcrossAllDocs !== undefined
				? { tasksCompleted: state.completedTasksAcrossAllDocs }
				: state?.completedTasks !== undefined
					? { tasksCompleted: state.completedTasks }
					: {}),
			...(state?.totalTasksAcrossAllDocs !== undefined
				? { tasksTotal: state.totalTasksAcrossAllDocs }
				: state?.totalTasks !== undefined
					? { tasksTotal: state.totalTasks }
					: {}),
			...(state?.isStopping ? { stopped: true } : {}),
		};
		for (const listener of this.listeners) {
			try {
				listener(agentId, payload);
			} catch (error) {
				// One bad listener must not break Auto Run state tracking for the
				// others, but the failure is a real bug - report it rather than
				// discarding it.
				void captureException(error instanceof Error ? error : new Error(String(error)), {
					extra: { area: 'autorun-state-tracker', hook: 'onFinal', agentId },
				});
			}
		}
	}

	private emitStart(agentId: string): void {
		for (const listener of this.startListeners) {
			try {
				listener(agentId);
			} catch (error) {
				void captureException(error instanceof Error ? error : new Error(String(error)), {
					extra: { area: 'autorun-state-tracker', hook: 'onStart', agentId },
				});
			}
		}
	}
}

let sharedTracker: AutoRunStateTracker | null = null;

/** Process-wide tracker. Created lazily so tests can use their own instance. */
export function getAutoRunStateTracker(): AutoRunStateTracker {
	if (!sharedTracker) sharedTracker = new AutoRunStateTracker();
	return sharedTracker;
}

/** Test-only reset. */
export function resetAutoRunStateTracker(): void {
	sharedTracker = null;
}
