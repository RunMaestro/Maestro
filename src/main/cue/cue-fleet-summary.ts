/**
 * Assembles the Cue fleet summary (`src/shared/cue/fleet-summary.ts`) from the
 * engine's live state and bounded SQL aggregates over `cue_events`.
 *
 * One implementation for both readers: the Dashboard tab (IPC
 * `cue:getFleetSummary`) and `maestro-cli cue fleet` (WebSocket
 * `get_cue_fleet`). Never ships raw run rows: every read is grouped in SQL and
 * bounded by its window.
 */

import type { CueGraphSession, CueRunStatus, CueSessionStatus } from '../../shared/cue/contracts';
import type { CueFailureStreak } from '../../shared/cue/failure-streak';
import type { CueBatteryStatus } from '../../shared/cue/battery-hold';
import {
	buildCueBatteryList,
	CUE_BATTERY_LIST_DAYS,
	type CueBatteryList,
} from '../../shared/cue/battery-list';
import {
	CUE_FLEET_OBSERVED_EDGE_DAYS,
	CUE_FLEET_PAST_HOURS,
	CUE_FLEET_SQL_BUCKET_MS,
	HEARTBEAT_EVENT,
	buildCueFleetHours,
	cueFleetWindow,
	cueRunKey,
	lastRunOf,
	projectCueFleetUpcoming,
	projectFireTimes,
	resolveCueFleetSubscriptions,
	sumCueFleetHours,
	type CueFleetAgent,
	type CueFleetRunGroup,
	type CueFleetSubscription,
	type CueFleetSummary,
} from '../../shared/cue/fleet-summary';
import { buildCueFleetChains } from '../../shared/cue/fleet-chains';
import { applyCueAttentionToFlows, buildCueFleetFlows } from '../../shared/cue/fleet-flows';
import { deriveCueAttention } from '../../shared/cue/fleet-attention';
import { pipelineKeyForSubscription } from '../../shared/cue/subscription-id';
import {
	getCueFleetRunBuckets,
	getCueFleetSubscriptionRuns,
	getCueObservedChainEdges,
	getCueObservedTriggers,
	getCueSubscriptionTriggerStats,
} from './cue-db';

const DAY_MS = 24 * 3_600_000;

/** How far ahead a flow's next fire is looked for: past a weekly schedule. */
const NEXT_FIRE_HORIZON_MS = 8 * DAY_MS;

/** The engine reads the summary needs; a narrow surface so tests can fake it. */
export interface CueFleetSources {
	isEnabled: () => boolean;
	getStatus: () => CueSessionStatus[];
	getGraphData: () => CueGraphSession[];
	getQueueStatus: () => Map<string, number>;
	getActiveRunCount: () => number;
	getRetentionDays: () => number;
	/** Every current failure streak, failing or not (the engine's `getFailureStreaks()`). */
	getFailureStreaks: () => CueFailureStreak[];
	/**
	 * The same streaks rebuilt from run history, for while Cue is off: stopping
	 * the engine clears its live streaks, but a run that failed still failed.
	 */
	getStoredFailureStreaks: () => CueFailureStreak[];
	/**
	 * Every agent in Maestro, Cue or not: the list the dispatcher resolves
	 * fan-out targets against. A target with no cue.yaml of its own appears in
	 * neither the status nor the graph, yet runs (and fails) the fan-out.
	 */
	getAgents: () => ReadonlyArray<{ id: string; name: string; projectRoot?: string }>;
	/** The engine's next fire for one subscription on its owner, or null when it has none. */
	getNextFireAt: (sessionId: string, subscriptionName: string) => number | null;
	/** What waits for power now (the engine's `getBatteryStatus()`). */
	getBatteryStatus: () => CueBatteryStatus;
	/** Whether the agent runs on another computer, so its work does not drain this one. */
	isAgentElsewhere: (sessionId: string) => boolean;
	/** Whether run history can be read (the engine's connection, or a read-only one while Cue is off). */
	isHistoryAvailable: () => boolean;
}

function fleetAgents(
	statuses: readonly CueSessionStatus[],
	graph: readonly CueGraphSession[],
	all: ReadonlyArray<{ id: string; name: string; projectRoot?: string }>
) {
	const agents: CueFleetAgent[] = statuses.map((s) => ({
		id: s.sessionId,
		name: s.sessionName,
		...(s.projectRoot ? { projectRoot: s.projectRoot } : {}),
		...(s.ownershipWarning ? { ownershipWarning: s.ownershipWarning } : {}),
	}));
	const known = new Set(agents.map((a) => a.id));
	for (const gs of graph) {
		if (known.has(gs.sessionId)) continue;
		known.add(gs.sessionId);
		agents.push({ id: gs.sessionId, name: gs.sessionName });
	}
	for (const a of all) {
		if (known.has(a.id)) continue;
		known.add(a.id);
		agents.push({
			id: a.id,
			name: a.name,
			...(a.projectRoot ? { projectRoot: a.projectRoot } : {}),
		});
	}
	return agents;
}

/** A two-phase run's output row is the same run: it belongs to the subscription without the suffix. */
const OUTPUT_PHASE_SUFFIX = ':output';
function baseSubscriptionName(name: string): string {
	return name.endsWith(OUTPUT_PHASE_SUFFIX) ? name.slice(0, -OUTPUT_PHASE_SUFFIX.length) : name;
}

export function getCueFleetSummary(
	sources: CueFleetSources,
	nowMs: number = Date.now()
): CueFleetSummary {
	const statuses = sources.getStatus();
	const graph = sources.getGraphData();
	const agents = fleetAgents(statuses, graph, sources.getAgents());
	const historyAvailable = sources.isHistoryAvailable();
	const fleetSubs = resolveCueFleetSubscriptions(graph, agents);
	const engineEnabled = sources.isEnabled();
	const liveAgentIds = new Set(statuses.filter((s) => s.enabled).map((s) => s.sessionId));

	// Runs, last 24 local hours.
	const window = cueFleetWindow(nowMs, CUE_FLEET_PAST_HOURS);
	const hours = buildCueFleetHours(
		getCueFleetRunBuckets({
			sinceMs: window.startMs,
			untilMs: window.endMs,
			bucketMs: CUE_FLEET_SQL_BUCKET_MS,
		}),
		nowMs
	);

	// Average runtime per agent and subscription over the last day, for the estimate.
	const avgRuntime = new Map<string, number>();
	for (const row of getCueFleetSubscriptionRuns({
		sinceMs: nowMs - DAY_MS,
		untilMs: nowMs + 1,
		includeHeartbeats: true,
	})) {
		// A generated output phase is keyed `x:output`, which would be read as
		// the estimate of a subscription the user named `x:output`.
		if (row.finished > 0 && !row.outputPhase) {
			avgRuntime.set(cueRunKey(row.sessionId, row.subscriptionName), row.runtimeMs / row.finished);
		}
	}
	// One fire costs a run on every agent it lands on, the same agent time the
	// past bars add up. A fan-out records its runs under each target, never the
	// owner, so the owner alone would estimate nothing.
	const estimatePerFire = (fs: CueFleetSubscription): number | undefined => {
		let total: number | undefined;
		for (const sessionId of fs.runsOn) {
			const avg = avgRuntime.get(cueRunKey(sessionId, fs.sub.name));
			if (avg !== undefined) total = (total ?? 0) + avg;
		}
		return total;
	};

	const lastRuns = new Map<string, number>();
	const lastStatuses = new Map<string, CueRunStatus>();
	for (const stat of getCueSubscriptionTriggerStats()) {
		const key = cueRunKey(stat.sessionId, stat.subscriptionName);
		lastRuns.set(key, stat.lastTriggered);
		lastStatuses.set(key, stat.lastStatus);
	}

	const { upcoming, fires } = projectCueFleetUpcoming(
		engineEnabled
			? fleetSubs
					.filter((fs) => liveAgentIds.has(fs.ownerId))
					.map((fs) => ({
						fleetSub: fs,
						sessionName: fs.ownerName,
						lastRunMs: lastRunOf(fs, lastRuns),
						nextFireMs: sources.getNextFireAt(fs.ownerId, fs.sub.name) ?? undefined,
						avgRuntimeMs: estimatePerFire(fs),
					}))
			: [],
		nowMs
	);

	// Stopping the engine clears its live streaks; history still has them.
	const streaks = engineEnabled ? sources.getFailureStreaks() : sources.getStoredFailureStreaks();
	// Read the streaks directly rather than each agent's `failingSubscriptions`:
	// that list only keeps subscriptions in the agent's OWN cue.yaml, so a
	// fan-out target failing a subscription declared in the source agent's file
	// never shows there. Matched against the resolved fleet subscriptions, whose
	// `runsOn` includes fan-out targets, so a deleted or switched-off
	// subscription still drops out. Open streaks only (a closed one is a
	// subscription whose newest run worked), at the alert threshold or under
	// it: the flows and Needs Attention both read this one list.
	const openStreaks = streaks.filter(
		(streak) =>
			streak.consecutiveFailures > 0 &&
			fleetSubs.some(
				(fs) =>
					fs.sub.enabled !== false &&
					fs.sub.name === streak.subscriptionName &&
					fs.runsOn.includes(streak.sessionId)
			)
	);
	// The next fire of a time trigger, as the When It Runs chart projects it but
	// without its 8-hour horizon, so a weekly schedule still says when.
	const nextFireOf = (fs: CueFleetSubscription): number | undefined => {
		if (!engineEnabled || !liveAgentIds.has(fs.ownerId)) return undefined;
		// A one-shot has one date, however far ahead: no horizon to project to.
		if (fs.sub.event === 'time.once') {
			const fireAt = fs.sub.fire_at ? Date.parse(fs.sub.fire_at) : NaN;
			return Number.isFinite(fireAt) && fireAt > nowMs ? fireAt : undefined;
		}
		return projectFireTimes(
			fs.sub,
			nowMs,
			nowMs + NEXT_FIRE_HORIZON_MS,
			lastRunOf(fs, lastRuns),
			sources.getNextFireAt(fs.ownerId, fs.sub.name) ?? undefined
		)[0];
	};

	const queueStatus = sources.getQueueStatus();
	let queued = 0;
	for (const count of queueStatus.values()) queued += count;

	const chains = buildCueFleetChains(
		fleetSubs,
		agents,
		getCueObservedChainEdges(nowMs - CUE_FLEET_OBSERVED_EDGE_DAYS * DAY_MS)
	);
	const flows = buildCueFleetFlows({
		nowMs,
		fleetSubs,
		agents,
		chains,
		lastRuns,
		lastStatuses,
		historyAvailable,
		streaks: openStreaks,
		nextFireAt: nextFireOf,
	});
	// Needs Attention reads the flows' orphan rows and the same streaks, then
	// hands its verdict back to the rows: one answer for the Dashboard and the CLI.
	const attention = deriveCueAttention({
		nowMs,
		fleetSubs,
		agents,
		liveAgentIds,
		lastRuns,
		historyAvailable,
		streaks: openStreaks,
		flows: flows.flows,
		retentionDays: sources.getRetentionDays(),
	});

	return {
		generatedAtMs: nowMs,
		engineEnabled,
		historyAvailable,
		retentionDays: sources.getRetentionDays(),
		pipelineCount: new Set(fleetSubs.map((fs) => fs.pipelineName)).size,
		agentCount: new Set(fleetSubs.flatMap((fs) => [fs.ownerId, ...fs.runsOn])).size,
		queued,
		running: sources.getActiveRunCount(),
		hours,
		totals: sumCueFleetHours(hours),
		upcoming,
		upcomingFires: fires,
		chains,
		flows: applyCueAttentionToFlows(flows, attention),
		attention,
		battery: sources.getBatteryStatus(),
	};
}

/** Subscriptions a week of run time is read for: far more than any fleet has. */
const BATTERY_LIST_RUN_LIMIT = 5000;

/**
 * What every subscription does on battery, and why. Shares the fleet's view of
 * who owns a subscription, which agents it runs on and what it chains to.
 */
export function getCueBatteryList(
	sources: Pick<
		CueFleetSources,
		'getStatus' | 'getGraphData' | 'getAgents' | 'getBatteryStatus' | 'isAgentElsewhere'
	>,
	nowMs: number = Date.now()
): CueBatteryList {
	const graph = sources.getGraphData();
	const agents = fleetAgents(sources.getStatus(), graph, sources.getAgents());
	const sinceMs = nowMs - CUE_BATTERY_LIST_DAYS * DAY_MS;
	const runs = new Map<string, { runs: number; runtimeMs: number }>();
	for (const row of getCueFleetSubscriptionRuns({
		sinceMs,
		untilMs: nowMs + 1,
		includeHeartbeats: true,
		limit: BATTERY_LIST_RUN_LIMIT,
	})) {
		// The output phase is the same run's second half: its time counts, a run does not.
		const name = row.outputPhase
			? baseSubscriptionName(row.subscriptionName)
			: row.subscriptionName;
		const key = cueRunKey(row.sessionId, name);
		const total = runs.get(key) ?? { runs: 0, runtimeMs: 0 };
		runs.set(key, {
			runs: total.runs + (row.outputPhase ? 0 : row.runs),
			runtimeMs: total.runtimeMs + row.runtimeMs,
		});
	}
	return buildCueBatteryList({
		fleetSubs: resolveCueFleetSubscriptions(graph, agents),
		agents,
		status: sources.getBatteryStatus(),
		isAgentElsewhere: sources.isAgentElsewhere,
		runs,
		triggers: getCueObservedTriggers(sinceMs),
	});
}

/**
 * What ran in `[startMs, endMs)`, one row per agent and subscription, with the
 * pipeline and agent names resolved. "Click an hour" on the chart.
 */
export function getCueFleetHourRuns(
	sources: Pick<CueFleetSources, 'getStatus' | 'getGraphData' | 'getAgents'>,
	options: { startMs: number; endMs: number; includeHeartbeats: boolean }
): CueFleetRunGroup[] {
	const graph = sources.getGraphData();
	const agents = fleetAgents(sources.getStatus(), graph, sources.getAgents());
	// Keyed by every agent that lists a subscription (a legacy unowned one is
	// listed under each agent sharing the cue.yaml) and by every fan-out
	// target, which records its runs under its own id but lists nothing.
	const pipelineOf = new Map<string, string>();
	for (const fs of resolveCueFleetSubscriptions(graph, agents)) {
		for (const sessionId of fs.runsOn) {
			pipelineOf.set(cueRunKey(sessionId, fs.sub.name), fs.pipelineName);
		}
	}
	for (const gs of graph) {
		for (const sub of gs.subscriptions) {
			pipelineOf.set(cueRunKey(gs.sessionId, sub.name), pipelineKeyForSubscription(sub));
		}
	}
	return getCueFleetSubscriptionRuns({
		sinceMs: options.startMs,
		untilMs: options.endMs,
		includeHeartbeats: options.includeHeartbeats,
		limit: 200,
	}).map((row) => ({
		sessionId: row.sessionId,
		sessionName: agents.find((a) => a.id === row.sessionId)?.name ?? row.sessionId,
		subscriptionName: row.subscriptionName,
		// A generated output row belongs to the subscription that ran it; any
		// other row to the subscription of its own name.
		pipelineName:
			pipelineOf.get(
				cueRunKey(
					row.sessionId,
					row.outputPhase ? baseSubscriptionName(row.subscriptionName) : row.subscriptionName
				)
			) ?? '',
		outputPhase: row.outputPhase,
		eventType: row.eventType,
		heartbeat: row.eventType === HEARTBEAT_EVENT,
		runs: row.runs,
		runtimeMs: row.runtimeMs,
		failed: row.failed,
		lastAtMs: row.lastAtMs,
	}));
}
