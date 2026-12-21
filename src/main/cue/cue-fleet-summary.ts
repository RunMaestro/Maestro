/**
 * Assembles the Cue fleet summary (`src/shared/cue/fleet-summary.ts`) from the
 * engine's live state and bounded SQL aggregates over `cue_events`.
 *
 * One implementation for both readers: the Dashboard tab (IPC
 * `cue:getFleetSummary`) and `maestro-cli cue fleet` (WebSocket
 * `get_cue_fleet`). Never ships raw run rows: every read is grouped in SQL and
 * bounded by its window.
 */

import type { CueGraphSession, CueSessionStatus } from '../../shared/cue/contracts';
import type { CueFailureStreak } from '../../shared/cue/failure-streak';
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
	resolveCueFleetSubscriptions,
	sumCueFleetHours,
	type CueFleetAgent,
	type CueFleetRunGroup,
	type CueFleetSummary,
} from '../../shared/cue/fleet-summary';
import { buildCueFleetChains } from '../../shared/cue/fleet-chains';
import { deriveCueAttention } from '../../shared/cue/fleet-attention';
import { pipelineKeyForSubscription } from '../../shared/cue/subscription-id';
import {
	getCueFleetRunBuckets,
	getCueFleetSubscriptionRuns,
	getCueObservedChainEdges,
	getCueSubscriptionTriggerStats,
} from './cue-db';

const DAY_MS = 24 * 3_600_000;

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
}

function fleetAgents(statuses: readonly CueSessionStatus[], graph: readonly CueGraphSession[]) {
	const agents: CueFleetAgent[] = statuses.map((s) => ({
		id: s.sessionId,
		name: s.sessionName,
		...(s.projectRoot ? { projectRoot: s.projectRoot } : {}),
		...(s.ownershipWarning ? { ownershipWarning: s.ownershipWarning } : {}),
	}));
	for (const gs of graph) {
		if (!agents.some((a) => a.id === gs.sessionId)) {
			agents.push({ id: gs.sessionId, name: gs.sessionName });
		}
	}
	return agents;
}

export function getCueFleetSummary(
	sources: CueFleetSources,
	nowMs: number = Date.now()
): CueFleetSummary {
	const statuses = sources.getStatus();
	const graph = sources.getGraphData();
	const agents = fleetAgents(statuses, graph);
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
		if (row.finished > 0) {
			avgRuntime.set(cueRunKey(row.sessionId, row.subscriptionName), row.runtimeMs / row.finished);
		}
	}

	const lastRuns = new Map<string, number>();
	for (const stat of getCueSubscriptionTriggerStats()) {
		lastRuns.set(cueRunKey(stat.sessionId, stat.subscriptionName), stat.lastTriggered);
	}

	const { upcoming, fires } = projectCueFleetUpcoming(
		engineEnabled
			? fleetSubs
					.filter((fs) => liveAgentIds.has(fs.ownerId))
					.map((fs) => ({
						fleetSub: fs,
						sessionName: fs.ownerName,
						lastRunMs: lastRunOf(fs, lastRuns),
						avgRuntimeMs: avgRuntime.get(cueRunKey(fs.ownerId, fs.sub.name)),
					}))
			: [],
		nowMs
	);

	// Read the streaks directly rather than each agent's `failingSubscriptions`:
	// that list only keeps subscriptions in the agent's OWN cue.yaml, so a
	// fan-out target failing a subscription declared in the source agent's file
	// never shows there. Matched against the resolved fleet subscriptions, whose
	// `runsOn` includes fan-out targets, so a deleted or switched-off
	// subscription still drops out.
	const failing = sources
		.getFailureStreaks()
		.filter(
			(streak) =>
				streak.failing &&
				fleetSubs.some(
					(fs) =>
						fs.sub.enabled !== false &&
						fs.sub.name === streak.subscriptionName &&
						fs.runsOn.includes(streak.sessionId)
				)
		);
	const queueStatus = sources.getQueueStatus();
	let queued = 0;
	for (const count of queueStatus.values()) queued += count;

	return {
		generatedAtMs: nowMs,
		engineEnabled,
		retentionDays: sources.getRetentionDays(),
		pipelineCount: new Set(fleetSubs.map((fs) => fs.pipelineName)).size,
		agentCount: new Set(fleetSubs.flatMap((fs) => [fs.ownerId, ...fs.runsOn])).size,
		queued,
		running: sources.getActiveRunCount(),
		hours,
		totals: sumCueFleetHours(hours),
		upcoming,
		upcomingFires: fires,
		chains: buildCueFleetChains(
			fleetSubs,
			agents,
			getCueObservedChainEdges(nowMs - CUE_FLEET_OBSERVED_EDGE_DAYS * DAY_MS)
		),
		attention: deriveCueAttention({
			nowMs,
			fleetSubs,
			agents,
			liveAgentIds,
			lastRuns,
			failing,
			retentionDays: sources.getRetentionDays(),
		}),
	};
}

/**
 * What ran in `[startMs, endMs)`, one row per agent and subscription, with the
 * pipeline and agent names resolved. "Click an hour" on the chart.
 */
export function getCueFleetHourRuns(
	sources: Pick<CueFleetSources, 'getStatus' | 'getGraphData'>,
	options: { startMs: number; endMs: number; includeHeartbeats: boolean }
): CueFleetRunGroup[] {
	const graph = sources.getGraphData();
	const agents = fleetAgents(sources.getStatus(), graph);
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
		pipelineName: pipelineOf.get(cueRunKey(row.sessionId, row.subscriptionName)) ?? '',
		eventType: row.eventType,
		heartbeat: row.eventType === HEARTBEAT_EVENT,
		runs: row.runs,
		runtimeMs: row.runtimeMs,
		failed: row.failed,
		lastAtMs: row.lastAtMs,
	}));
}
