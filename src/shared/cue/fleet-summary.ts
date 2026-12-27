/**
 * The Cue fleet summary: what the Dashboard tab and `maestro-cli cue fleet`
 * show about the whole fleet at once. When it runs (24 hours of real runs plus
 * the next 8 hours of scheduled fires), what triggers what (chains, and the
 * flows built from them), and what needs attention. The Dashboard draws no
 * flows; the CLI prints them and Needs Attention reads them.
 *
 * This module holds the types, the hour bucketing, the upcoming-fire
 * projection and the subscription resolution every part shares. Chains live in
 * `fleet-chains.ts`, flows in `fleet-flows.ts`, and the attention rules in `fleet-attention.ts`. All of it
 * is pure: the main process feeds it SQL aggregates and engine state, and the
 * CLI and the renderer only ever see the assembled {@link CueFleetSummary}.
 *
 * Hours are LOCAL hours. A bucket is one real hour (3 600 000 ms) and its label
 * is the local hour it starts at, so the fall-back day shows two "01" bars and
 * the spring-forward day skips "02", which is what the clock did.
 */

import type { CueBatteryStatus } from './battery-hold';
import type { CueGraphSession, CueSubscription } from './contracts';
import { pipelineKeyForSubscription } from './subscription-id';
import { calculateNextScheduledTime } from './schedule-math';
import type { CueFleetChains } from './fleet-chains';
import type { CueFleetFlows } from './fleet-flows';
import type { CueAttentionGroup } from './fleet-attention';
import { fanOutTargetIds } from './fan-out-targets';

export const HOUR_MS = 3_600_000;

/** Bars of real runs, ending with the current (partial) hour. */
export const CUE_FLEET_PAST_HOURS = 24;

/** Full hours of projected fires after the current one. */
export const CUE_FLEET_UPCOMING_HOURS = 8;

/**
 * Width of the buckets SQL groups runs into. Every real UTC offset is a
 * multiple of 15 minutes, so a 15-minute bucket never straddles a local hour
 * boundary and folding them into local hours is lossless.
 */
export const CUE_FLEET_SQL_BUCKET_MS = 15 * 60_000;

/** How far back chain edges are confirmed against recorded runs. */
export const CUE_FLEET_OBSERVED_EDGE_DAYS = 7;

/** The event type the chart hides by default: on a busy install it is nearly every run. */
export const HEARTBEAT_EVENT = 'time.heartbeat';

// ============================================================================
// Types
// ============================================================================

export interface CueFleetRunTally {
	runs: number;
	/** Wall-clock time of the runs that finished, summed. */
	runtimeMs: number;
	/** Runs that ended `failed` or `timeout`. */
	failed: number;
}

/** One SQL row: a 15-minute bucket of runs, split by heartbeat or not. */
export interface CueFleetRunBucketRow extends CueFleetRunTally {
	bucketStart: number;
	heartbeat: boolean;
}

export interface CueFleetHour {
	startMs: number;
	endMs: number;
	/** Local hour of day the bucket starts at, 0-23. */
	hour: number;
	work: CueFleetRunTally;
	heartbeat: CueFleetRunTally;
}

export interface CueFleetFireTally {
	fires: number;
	/** `fires` times each subscription's average runtime over the last 24 hours. */
	estRuntimeMs: number;
}

export interface CueFleetUpcomingHour {
	startMs: number;
	endMs: number;
	hour: number;
	work: CueFleetFireTally;
	heartbeat: CueFleetFireTally;
}

/** One subscription's projected fires inside one upcoming hour. */
export interface CueFleetUpcomingFire {
	/** Start of the hour bucket the fires land in. */
	hourStartMs: number;
	firstAtMs: number;
	fires: number;
	estRuntimeMs: number;
	heartbeat: boolean;
	subscriptionName: string;
	pipelineName: string;
	sessionId: string;
	sessionName: string;
}

/** Runs of one subscription on one agent inside a window, for "what ran in this hour". */
export interface CueFleetRunGroup extends CueFleetRunTally {
	sessionId: string;
	sessionName: string;
	subscriptionName: string;
	/** Empty when the subscription is no longer in any cue.yaml. */
	pipelineName: string;
	eventType: string;
	heartbeat: boolean;
	lastAtMs: number;
	/**
	 * The generated output phase of a two-phase run (named `<subscription>:output`),
	 * listed apart from a subscription the user named `x:output` on the same agent.
	 */
	outputPhase: boolean;
}

/** A recorded chain step: a run whose `parent_event_id` names another run. */
export interface CueFleetObservedEdge {
	parentSessionId: string;
	parentSubscription: string;
	childSessionId: string;
	childSubscription: string;
	runs: number;
	lastAtMs: number;
}

export interface CueFleetSummary {
	generatedAtMs: number;
	/** False when the engine is off: nothing in `upcoming` will fire. */
	engineEnabled: boolean;
	/**
	 * False when run history could not be read (no database file yet, or it
	 * would not open). Every run count, the chart, last runs and the history
	 * rules in `attention` are then unknown, not zero: a reader must say so
	 * instead of drawing empty bars.
	 */
	historyAvailable: boolean;
	/** Days of run history the database keeps; older runs are pruned. */
	retentionDays: number;
	pipelineCount: number;
	agentCount: number;
	queued: number;
	running: number;
	/** Oldest first; the last entry is the current, partial hour. */
	hours: CueFleetHour[];
	/** Sums of `hours`. */
	totals: { work: CueFleetRunTally; heartbeat: CueFleetRunTally };
	/**
	 * Index 0 is the REST of the current hour (drawn on top of its bar), then
	 * {@link CUE_FLEET_UPCOMING_HOURS} full hours.
	 */
	upcoming: CueFleetUpcomingHour[];
	upcomingFires: CueFleetUpcomingFire[];
	chains: CueFleetChains;
	/** Every pipeline from its trigger down: read by Needs Attention, printed by `cue fleet`. */
	flows: CueFleetFlows;
	attention: CueAttentionGroup[];
	/** What waits for power now. */
	battery: CueBatteryStatus;
}

/** `maestro-cli cue fleet` request: the summary, plus one hour's runs when asked. */
export interface CueFleetRequest {
	/** Start of a local hour to list the runs of. */
	hourStartMs?: number;
	includeHeartbeats?: boolean;
}

export interface CueFleetResponse {
	summary: CueFleetSummary;
	hourRuns?: CueFleetRunGroup[];
}

// ============================================================================
// Hours
// ============================================================================

/**
 * Start (ms) of the local hour `ms` falls in. Subtracts the local minutes
 * rather than calling `setMinutes(0)`: in the hour a fall-back repeats, the
 * setter resolves the ambiguous wall time to its FIRST pass, an hour early.
 */
export function startOfLocalHour(ms: number): number {
	const d = new Date(ms);
	return ms - (d.getMinutes() * 60_000 + d.getSeconds() * 1000 + d.getMilliseconds());
}

/** `[start, end)` of the past-runs window: `hours` local hours ending with the current one. */
export function cueFleetWindow(
	nowMs: number,
	hours: number = CUE_FLEET_PAST_HOURS
): { startMs: number; endMs: number } {
	const currentHour = startOfLocalHour(nowMs);
	return { startMs: currentHour - (hours - 1) * HOUR_MS, endMs: currentHour + HOUR_MS };
}

function emptyRunTally(): CueFleetRunTally {
	return { runs: 0, runtimeMs: 0, failed: 0 };
}

function addRunTally(into: CueFleetRunTally, from: CueFleetRunTally): void {
	into.runs += from.runs;
	into.runtimeMs += from.runtimeMs;
	into.failed += from.failed;
}

function hourSlots(startMs: number, count: number) {
	return Array.from({ length: count }, (_, i) => {
		const slotStart = startMs + i * HOUR_MS;
		return { startMs: slotStart, endMs: slotStart + HOUR_MS, hour: new Date(slotStart).getHours() };
	});
}

/** Fold the 15-minute SQL buckets into `hours` local-hour bars ending with the current hour. */
export function buildCueFleetHours(
	rows: readonly CueFleetRunBucketRow[],
	nowMs: number,
	hours: number = CUE_FLEET_PAST_HOURS
): CueFleetHour[] {
	const { startMs } = cueFleetWindow(nowMs, hours);
	const result: CueFleetHour[] = hourSlots(startMs, hours).map((slot) => ({
		...slot,
		work: emptyRunTally(),
		heartbeat: emptyRunTally(),
	}));
	for (const row of rows) {
		const index = Math.floor((row.bucketStart - startMs) / HOUR_MS);
		if (index < 0 || index >= result.length) continue;
		addRunTally(row.heartbeat ? result[index].heartbeat : result[index].work, row);
	}
	return result;
}

export function sumCueFleetHours(hours: readonly CueFleetHour[]): CueFleetSummary['totals'] {
	const totals = { work: emptyRunTally(), heartbeat: emptyRunTally() };
	for (const hour of hours) {
		addRunTally(totals.work, hour.work);
		addRunTally(totals.heartbeat, hour.heartbeat);
	}
	return totals;
}

// ============================================================================
// Subscriptions
// ============================================================================

/**
 * One subscription as the fleet sees it: counted once, under the agent that
 * owns it, with every agent it runs on. The graph lists a fan-out subscription
 * under its owner AND each target, and a legacy unowned one under every agent
 * that shares the cue.yaml, so the raw graph would count them several times.
 */
export interface CueFleetSubscription {
	/** {@link cueFleetSubscriptionKey}: scope, pipeline and name. */
	key: string;
	pipelineName: string;
	ownerId: string;
	ownerName: string;
	/**
	 * Agents a fire runs on: the fan-out targets the dispatcher resolves, else
	 * the owner. Empty when a fan-out names no agent that exists: the dispatcher
	 * then runs nothing.
	 */
	runsOn: string[];
	sub: CueSubscription;
}

export interface CueFleetAgent {
	id: string;
	name: string;
	/** The folder holding the agent's cue.yaml. Agents that share it share its subscriptions. */
	projectRoot?: string;
	/** Set on an agent that shares a cue.yaml it does not own. */
	ownershipWarning?: string;
}

/**
 * One declared subscription: the cue.yaml it lives in (`scope`, a project root),
 * its pipeline and its name. The scope is part of the key because two projects
 * can each declare a "Pipeline 1" with a same-named subscription; without it
 * the second would vanish from the view.
 */
export function cueFleetSubscriptionKey(
	scope: string,
	sub: Pick<CueSubscription, 'name' | 'pipeline_name'>
): string {
	return `${scope}\u0000${pipelineKeyForSubscription(sub)}\u0000${sub.name}`;
}

/** Resolve a list of agent names or ids to ids. Unknown entries are dropped. */
export function resolveAgentIds(
	refs: readonly string[] | undefined,
	agents: readonly CueFleetAgent[]
): string[] {
	if (!refs) return [];
	const ids: string[] = [];
	for (const ref of refs) {
		const agent = agents.find((a) => a.id === ref) ?? agents.find((a) => a.name === ref);
		if (agent && !ids.includes(agent.id)) ids.push(agent.id);
	}
	return ids;
}

/**
 * Collapse the graph into one {@link CueFleetSubscription} per subscription.
 *
 * A shared cue.yaml lists each subscription under every agent in its project
 * root; those listings collapse to one entry. Same-named subscriptions in
 * different project roots stay apart. An agent with no known project root is
 * its own scope.
 *
 * Owner: `agent_id` when set, else the first agent in the same project root
 * that lists it and is not flagged as a non-owner of the shared cue.yaml (the
 * engine skips unowned subscriptions on those agents, so they never run them).
 */
export function resolveCueFleetSubscriptions(
	graphSessions: readonly CueGraphSession[],
	agents: readonly CueFleetAgent[]
): CueFleetSubscription[] {
	const flagged = new Set(agents.filter((a) => a.ownershipWarning).map((a) => a.id));
	const scopeOf = (sessionId: string) =>
		agents.find((a) => a.id === sessionId)?.projectRoot ?? sessionId;
	const byKey = new Map<string, CueFleetSubscription>();
	for (const gs of graphSessions) {
		for (const sub of gs.subscriptions) {
			const scope = scopeOf(gs.sessionId);
			const key = cueFleetSubscriptionKey(scope, sub);
			if (byKey.has(key)) continue;
			let ownerId: string | undefined = sub.agent_id;
			if (!ownerId) {
				const listing = graphSessions.find(
					(candidate) =>
						scopeOf(candidate.sessionId) === scope &&
						!flagged.has(candidate.sessionId) &&
						candidate.subscriptions.some((s) => cueFleetSubscriptionKey(scope, s) === key)
				);
				if (!listing) continue;
				ownerId = listing.sessionId;
			}
			const ownerName =
				agents.find((a) => a.id === ownerId)?.name ??
				graphSessions.find((candidate) => candidate.sessionId === ownerId)?.sessionName ??
				ownerId;
			byKey.set(key, {
				key,
				pipelineName: pipelineKeyForSubscription(sub),
				ownerId,
				ownerName,
				runsOn: sub.fan_out?.length ? fanOutTargetIds(sub, agents) : [ownerId],
				sub,
			});
		}
	}
	return Array.from(byKey.values());
}

/** `sessionId \0 subscriptionName`: how `cue_events` rows are keyed. */
export function cueRunKey(sessionId: string, subscriptionName: string): string {
	return `${sessionId}\u0000${subscriptionName}`;
}

/** Newest run of a subscription on any agent it runs on, from a per-agent map. */
export function lastRunOf(
	fleetSub: Pick<CueFleetSubscription, 'runsOn' | 'ownerId' | 'sub'>,
	lastRuns: ReadonlyMap<string, number>
): number | undefined {
	let last: number | undefined;
	for (const sessionId of new Set([...fleetSub.runsOn, fleetSub.ownerId])) {
		const at = lastRuns.get(cueRunKey(sessionId, fleetSub.sub.name));
		if (at !== undefined && (last === undefined || at > last)) last = at;
	}
	return last;
}

// ============================================================================
// Upcoming fires
// ============================================================================

export interface CueFleetUpcomingInput {
	fleetSub: CueFleetSubscription;
	/** Display name of the owner. */
	sessionName: string;
	lastRunMs?: number;
	/**
	 * The engine's own next fire for this subscription, when it has one. For a
	 * heartbeat this is the truth: its timer keeps the phase it started with,
	 * and a manual run does not re-arm it, so the last run is only a fallback.
	 */
	nextFireMs?: number;
	/** Average runtime over the last 24 hours, for the runtime view. */
	avgRuntimeMs?: number;
}

/** Hard stop on projected fires per subscription: a 1-minute heartbeat over 9 hours is 540. */
const MAX_FIRES_PER_SUBSCRIPTION = 1000;

/**
 * Every fire time of one subscription in `(fromMs, untilMs]`, as the engine
 * would fire it. Only the time triggers have a schedule to project; a file
 * watcher, a webhook or a chain fires when something happens.
 */
export function projectFireTimes(
	sub: CueSubscription,
	fromMs: number,
	untilMs: number,
	lastRunMs?: number,
	nextFireMs?: number
): number[] {
	if (sub.enabled === false) return [];
	const fires: number[] = [];
	if (sub.event === 'time.heartbeat') {
		const intervalMs = (sub.interval_minutes ?? 0) * 60_000;
		if (intervalMs <= 0) return [];
		// The engine's next fire carries the timer's real phase. Without it, the
		// last run is the best guess (wrong after a manual run, which does not
		// move the timer). Never run: it fires on start, so one interval out.
		let next =
			nextFireMs !== undefined
				? nextFireMs
				: lastRunMs !== undefined
					? lastRunMs + intervalMs
					: fromMs + intervalMs;
		if (next <= fromMs) next += Math.ceil((fromMs - next) / intervalMs + 1e-9) * intervalMs;
		while (next <= untilMs && fires.length < MAX_FIRES_PER_SUBSCRIPTION) {
			if (next > fromMs) fires.push(next);
			next += intervalMs;
		}
		return fires;
	}
	if (sub.event === 'time.scheduled') {
		let cursor = fromMs;
		while (fires.length < MAX_FIRES_PER_SUBSCRIPTION) {
			const next = calculateNextScheduledTime(sub.schedule_times ?? [], sub.schedule_days, cursor);
			if (next === null || next > untilMs) break;
			fires.push(next);
			cursor = next;
		}
		return fires;
	}
	if (sub.event === 'time.once' && sub.fire_at) {
		const at = Date.parse(sub.fire_at);
		if (Number.isFinite(at) && at > fromMs && at <= untilMs) fires.push(at);
	}
	return fires;
}

/**
 * Project the next fires of every time-triggered subscription into hour
 * buckets: the rest of the current hour, then `hours` full hours.
 */
export function projectCueFleetUpcoming(
	inputs: readonly CueFleetUpcomingInput[],
	nowMs: number,
	hours: number = CUE_FLEET_UPCOMING_HOURS
): { upcoming: CueFleetUpcomingHour[]; fires: CueFleetUpcomingFire[] } {
	const firstStart = startOfLocalHour(nowMs);
	const upcoming: CueFleetUpcomingHour[] = hourSlots(firstStart, hours + 1).map((slot) => ({
		...slot,
		work: { fires: 0, estRuntimeMs: 0 },
		heartbeat: { fires: 0, estRuntimeMs: 0 },
	}));
	const untilMs = firstStart + (hours + 1) * HOUR_MS;
	const fires: CueFleetUpcomingFire[] = [];

	for (const input of inputs) {
		const { sub } = input.fleetSub;
		const times = projectFireTimes(sub, nowMs, untilMs - 1, input.lastRunMs, input.nextFireMs);
		if (times.length === 0) continue;
		const heartbeat = sub.event === HEARTBEAT_EVENT;
		const perHour = new Map<number, CueFleetUpcomingFire>();
		for (const at of times) {
			const index = Math.floor((at - firstStart) / HOUR_MS);
			const slot = upcoming[index];
			if (!slot) continue;
			const est = input.avgRuntimeMs ?? 0;
			const tally = heartbeat ? slot.heartbeat : slot.work;
			tally.fires += 1;
			tally.estRuntimeMs += est;
			const entry = perHour.get(index);
			if (entry) {
				entry.fires += 1;
				entry.estRuntimeMs += est;
			} else {
				perHour.set(index, {
					hourStartMs: slot.startMs,
					firstAtMs: at,
					fires: 1,
					estRuntimeMs: est,
					heartbeat,
					subscriptionName: sub.name,
					pipelineName: input.fleetSub.pipelineName,
					sessionId: input.fleetSub.ownerId,
					sessionName: input.sessionName,
				});
			}
		}
		fires.push(...perHour.values());
	}
	fires.sort(
		(a, b) => a.firstAtMs - b.firstAtMs || a.subscriptionName.localeCompare(b.subscriptionName)
	);
	return { upcoming, fires };
}
