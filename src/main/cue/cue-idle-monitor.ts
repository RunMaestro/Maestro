/**
 * Cue Idle Monitor - has an agent run out of work?
 *
 * Feeds the `agent.idle` trigger source. An agent is idle when nothing runs on
 * it and nothing waits to run: no turn in any AI tab, no Auto Run, no CLI
 * playbook, no queued message, and no active or queued Cue run. The monitor
 * reads that list from an installed provider (`src/main/index.ts` wires it), so
 * this module stays free of Electron and process-manager imports.
 *
 * It samples instead of listening. The sources of work live in five places with
 * no shared "agent changed" event, and the trigger waits at least a minute
 * anyway, so a few seconds of delay costs nothing. Only agents that a
 * subscription watches are sampled; with none, there is no timer.
 *
 * THE LOOP GUARD. An idle trigger that prompts its own agent makes the agent
 * busy and then idle again. If that second idle counted, the trigger would fire
 * forever. So work is split in two:
 *
 *  - Work that an idle trigger started does not count. A Cue run says so itself
 *    (its chain began at an `agent.idle` event). A chat turn, a queued message
 *    or an Auto Run carries no origin, so one that first appears while the
 *    agent handles an idle fire, or within {@link IDLE_FIRE_GRACE_MS} of it, is
 *    treated as started by it.
 *  - Everything else counts. When the last work ends and some of it counted, a
 *    new idle PERIOD begins. A subscription fires at most once per period.
 *
 * Work that does not count still makes the agent busy: a longer subscription on
 * the same agent waits for it to end, then fires for the period already open.
 */

import { captureException } from '../utils/sentry';

/** How often watched agents are sampled. */
export const IDLE_SAMPLE_MS = 5_000;

/**
 * How long after an idle fire, or after the last sighting of a run it started,
 * new chat, queue or Auto Run work still counts as started by it. Covers a run
 * that only delivers a message (`maestro-cli send`) and ends before the turn it
 * asked for begins.
 */
export const IDLE_FIRE_GRACE_MS = 15_000;

/** One thing an agent is doing, or has waiting. */
export interface AgentWorkItem {
	/** Identifies this piece of work for as long as it lasts. */
	key: string;
	/**
	 * Whether an idle trigger started it. `undefined` when the work carries no
	 * origin, and the monitor has to judge by when it appeared.
	 */
	fromIdleTrigger?: boolean;
}

export type AgentWorkProvider = (agentId: string) => AgentWorkItem[];

/** The idle period an agent is in, or `null` when it is not in one. */
export interface AgentIdlePeriod {
	/** Unique per period, so a subscription can tell a new one from the last. */
	id: number;
	/** When the last work ended (ms since epoch). */
	since: number;
}

export interface AgentIdleSnapshot {
	/** Whether anything runs or waits right now, counted or not. */
	working: boolean;
	period: AgentIdlePeriod | null;
}

export type AgentIdleListener = (snapshot: AgentIdleSnapshot) => void;

interface AgentState {
	/** Work seen in the last sample, and whether each item counts. */
	work: Map<string, boolean>;
	/** Counted work was seen since the current period (if any) began. */
	sawCountedWork: boolean;
	period: AgentIdlePeriod | null;
	/** Last moment an idle fire was being handled on this agent. */
	idleFireAt: number | null;
	sampledAt: number;
}

export class CueIdleMonitor {
	private readonly states = new Map<string, AgentState>();
	private readonly listeners = new Map<string, Set<AgentIdleListener>>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private nextPeriodId = 1;

	constructor(private readonly getWork: AgentWorkProvider) {}

	/**
	 * Watch one agent. The listener hears every sample, not only changes, so it
	 * can compare the open period with its own threshold without a timer.
	 */
	subscribe(agentId: string, listener: AgentIdleListener): () => void {
		let forAgent = this.listeners.get(agentId);
		if (!forAgent) {
			forAgent = new Set();
			this.listeners.set(agentId, forAgent);
			// A cue.yaml reload drops and re-adds the watch in one pass, and must
			// keep the open period. After a real gap the old state says nothing
			// about now: work may have come and gone unseen.
			const state = this.states.get(agentId);
			if (state && Date.now() - state.sampledAt > IDLE_SAMPLE_MS * 2) this.states.delete(agentId);
		}
		forAgent.add(listener);
		this.sample(agentId);
		this.timer ??= setInterval(() => this.sampleAll(), IDLE_SAMPLE_MS);

		return () => {
			forAgent.delete(listener);
			if (forAgent.size === 0 && this.listeners.get(agentId) === forAgent) {
				this.listeners.delete(agentId);
			}
			if (this.listeners.size === 0 && this.timer) {
				clearInterval(this.timer);
				this.timer = null;
			}
		};
	}

	getSnapshot(agentId: string): AgentIdleSnapshot {
		const state = this.states.get(agentId);
		return { working: (state?.work.size ?? 0) > 0, period: state?.period ?? null };
	}

	/** An idle trigger is about to start work on, or send work to, this agent. */
	noteIdleFire(agentId: string): void {
		const state = this.states.get(agentId);
		if (state) state.idleFireAt = Date.now();
	}

	private sampleAll(): void {
		for (const [agentId, listeners] of [...this.listeners]) {
			try {
				this.sample(agentId);
				const snapshot = this.getSnapshot(agentId);
				for (const listener of [...listeners]) listener(snapshot);
			} catch (error) {
				// One agent must not stop the others from being sampled.
				void captureException(error instanceof Error ? error : new Error(String(error)), {
					operation: 'cue.idleMonitor.sample',
					agentId,
				});
			}
		}
	}

	private sample(agentId: string): void {
		const now = Date.now();
		const items = this.getWork(agentId);
		let state = this.states.get(agentId);
		if (!state) {
			state = {
				work: new Map(),
				sawCountedWork: false,
				period: null,
				idleFireAt: null,
				sampledAt: now,
			};
			this.states.set(agentId, state);
		}

		if (items.some((item) => item.fromIdleTrigger === true)) state.idleFireAt = now;
		const handlingIdleFire =
			state.idleFireAt !== null && now - state.idleFireAt <= IDLE_FIRE_GRACE_MS;

		const work = new Map<string, boolean>();
		for (const { key, fromIdleTrigger } of items) {
			const counts =
				fromIdleTrigger !== undefined
					? !fromIdleTrigger
					: // Judged once, when it appears: a long turn an idle fire started
						// must not begin to count when the grace runs out.
						(state.work.get(key) ?? !handlingIdleFire);
			work.set(key, counts);
			if (counts) state.sawCountedWork = true;
		}
		state.work = work;
		state.sampledAt = now;

		if (state.sawCountedWork) {
			state.period = null;
			if (work.size === 0) {
				state.sawCountedWork = false;
				state.period = { id: this.nextPeriodId++, since: now };
			}
		}
	}
}

let monitor: CueIdleMonitor | null = null;

/** Install the process-wide monitor. Without one, `agent.idle` never fires. */
export function installCueIdleMonitor(getWork: AgentWorkProvider): CueIdleMonitor {
	monitor = new CueIdleMonitor(getWork);
	return monitor;
}

export function getCueIdleMonitor(): CueIdleMonitor | null {
	return monitor;
}

/** Test-only reset. */
export function resetCueIdleMonitorForTests(): void {
	monitor = null;
}
