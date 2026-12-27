/**
 * "Needs attention": the Cue subscriptions and agents a person should look at,
 * in the order they matter. Every rule reads configuration and recorded runs;
 * none of them guesses at what a prompt or a script does.
 *
 * - failing: a failure streak at or past its alert threshold.
 * - last run failed: an open failure streak still under that threshold. The
 *   same streaks mark a step failed in the flows (`fleet-flows.ts`), so a step
 *   `cue fleet` prints as FAIL is always here or under failing.
 * - overdue: a time trigger that has fired before but missed its last slot.
 * - never fired: a heartbeat or scheduled trigger, enabled and live, with no
 *   run in the history the database keeps. Its clock has come round, so the
 *   silence is a fault. A one-shot is never in this group: a future one is not
 *   due yet, and a past one is spent.
 * - no trigger reaches it: an enabled step in one of the flows' orphan rows. Read
 *   from those rows, never worked out again here.
 * - waiting for an event: the same silence on an event trigger (file, webhook,
 *   GitHub, task, chain, CLI). Not a fault: the event may simply not have
 *   happened. Shown muted, after the problems.
 * - not the owner: an agent sharing a cue.yaml it does not own. The engine
 *   ignores that file's unowned subscriptions on it.
 * - switched off: `enabled: false` in cue.yaml.
 * - spent one-shot: a `time.once` whose time has passed. It will not fire again.
 *
 * Groups with no items are left out, so an empty list is the all-good state.
 */

import type { CueFailureStreak } from './failure-streak';
import { describeFailureStreak } from './failure-streak';
import { calculatePreviousScheduledTime } from './schedule-math';
import { describeIntervalMinutes, DEFAULT_GRACE_MINUTES } from './scheduled-tasks';
import { lastRunOf, type CueFleetAgent, type CueFleetSubscription } from './fleet-summary';
import type { CueFlow, CueFlowStep } from './fleet-flows';

export type CueAttentionKind =
	| 'failing'
	| 'failed-last-run'
	| 'overdue'
	| 'never-fired'
	| 'unreachable'
	| 'not-owner'
	| 'switched-off'
	| 'spent-once'
	| 'awaiting-event';

export type CueAttentionSeverity = 'error' | 'warning' | 'muted';

export interface CueAttentionItem {
	/** Stable within its group. */
	key: string;
	sessionId: string;
	sessionName: string;
	subscriptionName?: string;
	pipelineName?: string;
	detail: string;
	/** Newest recorded run, when there is one. */
	lastRunMs?: number;
	/** When it was due (overdue) or meant to fire (spent one-shot). */
	dueAtMs?: number;
}

export interface CueAttentionGroup {
	kind: CueAttentionKind;
	label: string;
	severity: CueAttentionSeverity;
	items: CueAttentionItem[];
}

export const CUE_ATTENTION_LABELS: Record<CueAttentionKind, string> = {
	failing: 'failing',
	'failed-last-run': 'last run failed, under its alert threshold',
	overdue: 'overdue: missed its own schedule',
	'never-fired': 'enabled, never fired',
	unreachable: 'no trigger reaches it',
	'not-owner': 'shared cue.yaml, not the owner',
	'switched-off': 'switched off',
	'spent-once': 'one-shot already spent',
	'awaiting-event': 'waiting for its first event',
};

const SEVERITY: Record<CueAttentionKind, CueAttentionSeverity> = {
	failing: 'error',
	'failed-last-run': 'warning',
	overdue: 'warning',
	'never-fired': 'warning',
	unreachable: 'warning',
	'not-owner': 'warning',
	'switched-off': 'muted',
	'spent-once': 'muted',
	'awaiting-event': 'muted',
};

const ORDER: CueAttentionKind[] = [
	'failing',
	'failed-last-run',
	'overdue',
	'never-fired',
	'unreachable',
	'not-owner',
	'switched-off',
	'spent-once',
	'awaiting-event',
];

/** Triggers driven by a clock: silence from one of these means it is broken. */
const CLOCK_EVENTS = new Set(['time.heartbeat', 'time.scheduled']);

/** A heartbeat is late once it misses two beats plus this much slack. */
export const HEARTBEAT_OVERDUE_SLACK_MS = 5 * 60_000;

/** A scheduled slot counts as missed only this long after it passed. */
export const SCHEDULED_OVERDUE_SLACK_MS = 15 * 60_000;

export interface CueAttentionInput {
	nowMs: number;
	fleetSubs: readonly CueFleetSubscription[];
	agents: readonly CueFleetAgent[];
	/**
	 * Agents the engine has loaded. The time rules only apply to these: with
	 * Cue off nothing is due, so nothing can be late.
	 */
	liveAgentIds: ReadonlySet<string>;
	/** Newest run per `cueRunKey(sessionId, subscriptionName)`. */
	lastRuns: ReadonlyMap<string, number>;
	/**
	 * False when run history could not be read. The rules that judge by the
	 * last run (never fired, waiting, overdue) then have nothing to judge by and
	 * are skipped: an empty `lastRuns` would otherwise call everything silent.
	 * Defaults to true.
	 */
	historyAvailable?: boolean;
	/**
	 * Open failure streaks (the newest run failed) on enabled subscriptions the
	 * agents still run. At or past the threshold (`failing`) they are failing;
	 * under it, last run failed. The flows read the same list for their failed steps.
	 */
	streaks: readonly CueFailureStreak[];
	/** The flows. The enabled steps of its `orphan` rows are unreachable. */
	flows?: readonly CueFlow[];
	retentionDays: number;
}

function describeTimeTrigger(fleetSub: CueFleetSubscription): string {
	const { sub } = fleetSub;
	if (sub.event === 'time.heartbeat' && sub.interval_minutes) {
		return `every ${describeIntervalMinutes(sub.interval_minutes)}`;
	}
	if (sub.event === 'time.scheduled' && sub.schedule_times?.length) {
		const days = sub.schedule_days?.length ? ` (${sub.schedule_days.join(', ')})` : '';
		return `at ${sub.schedule_times.join(', ')}${days}`;
	}
	return sub.event;
}

/** When the subscription was last due, if it is a time trigger that can be late. */
function lastDueAt(fleetSub: CueFleetSubscription, nowMs: number, lastRunMs: number) {
	const { sub } = fleetSub;
	if (sub.event === 'time.heartbeat' && sub.interval_minutes && sub.interval_minutes > 0) {
		const intervalMs = sub.interval_minutes * 60_000;
		const due = lastRunMs + intervalMs;
		return nowMs - lastRunMs > 2 * intervalMs + HEARTBEAT_OVERDUE_SLACK_MS ? due : null;
	}
	if (sub.event === 'time.scheduled' && sub.schedule_times?.length) {
		const slot = calculatePreviousScheduledTime(
			sub.schedule_times,
			sub.schedule_days,
			nowMs - SCHEDULED_OVERDUE_SLACK_MS
		);
		// A run a minute early still covers the slot (clock skew, timer jitter).
		return slot !== null && lastRunMs < slot - 60_000 ? slot : null;
	}
	return null;
}

export function deriveCueAttention(input: CueAttentionInput): CueAttentionGroup[] {
	const groups = new Map<CueAttentionKind, CueAttentionItem[]>(ORDER.map((k) => [k, []]));
	const push = (kind: CueAttentionKind, item: CueAttentionItem) => groups.get(kind)!.push(item);
	const agentName = (id: string) => input.agents.find((a) => a.id === id)?.name ?? id;
	const historyKnown = input.historyAvailable !== false;
	const pipelineOf = new Map<string, string>();
	for (const fs of input.fleetSubs) {
		for (const id of fs.runsOn) pipelineOf.set(`${id}\u0000${fs.sub.name}`, fs.pipelineName);
		pipelineOf.set(`${fs.ownerId}\u0000${fs.sub.name}`, fs.pipelineName);
	}

	for (const streak of input.streaks) {
		if (streak.consecutiveFailures <= 0) continue;
		push(streak.failing ? 'failing' : 'failed-last-run', {
			key: `${streak.sessionId}\u0000${streak.subscriptionName}`,
			sessionId: streak.sessionId,
			sessionName: streak.sessionName,
			subscriptionName: streak.subscriptionName,
			pipelineName: pipelineOf.get(`${streak.sessionId}\u0000${streak.subscriptionName}`),
			detail: describeFailureStreak(streak),
			lastRunMs: Date.parse(streak.lastFailedAt) || undefined,
		});
	}

	// Whatever the flows could not reach from a trigger. A step that is off is
	// left to "switched off" below, so nothing is counted twice.
	const byKey = new Map(input.fleetSubs.map((fs) => [fs.key, fs]));
	const unreachable = new Set<string>();
	const pushUnreachable = (step: CueFlowStep, detail: string) => {
		const fleetSub = byKey.get(step.key);
		if (!fleetSub || !step.enabled || unreachable.has(step.key)) return;
		unreachable.add(step.key);
		push('unreachable', {
			key: step.key,
			sessionId: fleetSub.ownerId,
			sessionName: fleetSub.ownerName,
			subscriptionName: step.subscriptionName,
			pipelineName: step.pipelineName,
			detail,
			lastRunMs: step.lastRunMs,
		});
		for (const child of step.children) {
			pushUnreachable(child, `runs after "${step.label}", which no trigger reaches`);
		}
	};
	for (const flow of input.flows ?? []) {
		if (flow.kind !== 'orphan') continue;
		const reason = flow.triggerDetail ? `${flow.trigger}: ${flow.triggerDetail}` : flow.trigger;
		for (const step of flow.steps) pushUnreachable(step, reason);
	}

	for (const fleetSub of input.fleetSubs) {
		const { sub } = fleetSub;
		const base = {
			key: fleetSub.key,
			sessionId: fleetSub.ownerId,
			sessionName: fleetSub.ownerName,
			subscriptionName: sub.name,
			pipelineName: fleetSub.pipelineName,
		};
		const lastRunMs = lastRunOf(fleetSub, input.lastRuns);

		if (sub.enabled === false) {
			push('switched-off', { ...base, detail: sub.event, lastRunMs });
			continue;
		}
		// Already listed above; no trigger means no event to wait for either.
		if (unreachable.has(fleetSub.key)) continue;

		if (sub.event === 'time.once') {
			const fireAt = sub.fire_at ? Date.parse(sub.fire_at) : NaN;
			if (!Number.isFinite(fireAt) || fireAt > input.nowMs) continue;
			const graceMs = (sub.grace_minutes ?? DEFAULT_GRACE_MINUTES) * 60_000;
			// Inside the grace window and not run yet, the engine still fires it.
			if (lastRunMs === undefined && input.nowMs - fireAt <= graceMs) continue;
			push('spent-once', {
				...base,
				detail: !historyKnown
					? 'its time has passed'
					: lastRunMs !== undefined
						? 'fired, still in cue.yaml'
						: 'missed, never fired',
				lastRunMs,
				dueAtMs: fireAt,
			});
			continue;
		}

		if (!historyKnown || !input.liveAgentIds.has(fleetSub.ownerId)) continue;

		if (lastRunMs === undefined) {
			const clock = CLOCK_EVENTS.has(sub.event);
			push(clock ? 'never-fired' : 'awaiting-event', {
				...base,
				detail: `${describeTimeTrigger(fleetSub)}, no ${clock ? 'run' : 'event'} in the last ${input.retentionDays} days`,
			});
			continue;
		}

		const dueAtMs = lastDueAt(fleetSub, input.nowMs, lastRunMs);
		if (dueAtMs !== null) {
			push('overdue', { ...base, detail: describeTimeTrigger(fleetSub), lastRunMs, dueAtMs });
		}
	}

	for (const agent of input.agents) {
		if (!agent.ownershipWarning) continue;
		push('not-owner', {
			key: agent.id,
			sessionId: agent.id,
			sessionName: agentName(agent.id),
			detail: agent.ownershipWarning,
		});
	}

	return ORDER.filter((kind) => groups.get(kind)!.length > 0).map((kind) => ({
		kind,
		label: CUE_ATTENTION_LABELS[kind],
		severity: SEVERITY[kind],
		items: groups.get(kind)!,
	}));
}
