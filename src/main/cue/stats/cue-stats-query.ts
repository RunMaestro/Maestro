/**
 * Cue Stats Aggregation Query
 *
 * Builds the single payload consumed by the renderer-side Cue Dashboard.
 * Joins `cue_events` (with the Phase 01 lineage columns) to per-session token
 * totals from the token accessor, then rolls up by pipeline, agent,
 * subscription, chain, and time-bucket.
 *
 * Token attribution: each event is credited with the token totals of the
 * provider session it produced (`cue_events.provider_session_id`), resolved via
 * `getSessionTokenSummaries`. Grok uses only each event's stream usage: a native
 * session can be resumed, so its lifetime ledger cannot stand in for a turn.
 * Missing native scope or stream accounting remains partial/unknown. The rules
 * are in `cue-run-totals.ts`, shared with the daily rollup.
 *
 * Days past the history retention have no `cue_events` rows left. Their runs
 * come from the daily rollup (`cue-daily-rollup.ts`) and are added to the same
 * totals, groups, hours, percentiles and slowest runs. The chain forest needs
 * the runs themselves, so it covers the retained days only.
 *
 * Also the read side of the Cue/History split: `getCueHistoryEntries()` serves
 * Cue runs to the History panel straight from this table, so a chatty fleet no
 * longer evicts the user's own turns out of the per-agent JSONL file, and
 * `getCueHistoryBuckets()` / `getCueHistoryFingerprint()` serve the same runs
 * to the activity graph as counts rather than rows.
 */

import {
	getCueDailyProfiles,
	getCueDailyStats,
	getCueEventBucketCounts,
	getCueEventGroupCounts,
	getCueEventHistoryStamp,
	getCueEventsForHistory,
	getCueEventsForStats,
	getCueStatsSince,
} from '../cue-db';
import type { CueEventRecord, CueStatsEventRecord } from '../cue-db';
import { ORPHANED_RUN_MESSAGE } from '../cue-recovery-service';
import { getTimeRangeStart } from '../../stats/utils';
import { addLocalDays, parseLocalYmd, toLocalYmd } from '../../../shared/localDay';
import { computeWeightedPercentiles } from '../../../shared/percentiles';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { buildCueRunSummary, parseSubscriptionName } from '../../../shared/cue/cue-summary';
import { isCueRunSkipped, type CueEventType } from '../../../shared/cue/contracts';
import type { CueHistoryGroup, HistoryEntry } from '../../../shared/types';
import { getAgentTypesForSessions, type SessionTokenSummary } from './cue-token-accessor';
import { resolveCueEventAttribution } from './cue-run-attribution';
import { localHourStart, type CueDailyProfile, type CueDailyStats } from './cue-daily-rollup';
import {
	addRunTotals,
	classifyRun,
	computeDuration,
	emptyRunTotals,
	eventRunTotals,
	freezeRunTotals,
	rankSlowestRuns,
	type CueRunTotals,
} from './cue-run-totals';
import {
	CUE_SLOWEST_RUNS_LIMIT,
	type CueChain,
	type CueChainNode,
	type CueHourBucket,
	type CueSlowRun,
	type CueStatsAggregation,
	type CueStatsByGroup,
	type CueStatsSourceTotals,
	type CueStatsTimeRange,
	type CueTimeBucket,
	type CueTriggerTypeOption,
} from '../../../shared/cue-stats-types';
import { storedReportedInputTokens } from '../../../shared/modelUsage';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const UNATTRIBUTED_PIPELINE_KEY = '__unattributed__';
const UNATTRIBUTED_PIPELINE_LABEL = 'Unattributed';
const UNKNOWN_AGENT_KEY = '__unknown__';
const UNKNOWN_AGENT_LABEL = 'Unknown';
const PARTIAL_CHAIN_LABEL = '<partial chain>';

/** A rolled-up day's profile, tagged with the local day it describes. */
type CueDayProfile = CueDailyProfile & { day: string };

type ResolvedCueEvents = Awaited<ReturnType<typeof resolveCueEventAttribution>>;

/**
 * Align `ms` to the start of its hour (1h buckets) or day (1d buckets) in the
 * current process's local timezone, matching the convention used elsewhere in
 * the stats dashboard.
 */
function bucketStartFor(ms: number, bucketSizeMs: number): number {
	const d = new Date(ms);
	if (bucketSizeMs === DAY_MS) {
		d.setHours(0, 0, 0, 0);
	} else {
		d.setMinutes(0, 0, 0);
	}
	return d.getTime();
}

function bucketSizeFor(timeRange: CueStatsTimeRange): number {
	return timeRange === 'day' || timeRange === 'week' ? HOUR_MS : DAY_MS;
}

/**
 * Resolve an event to a `{ key, label }` describing its pipeline group.
 *
 * Order of resolution:
 *   1. The persisted `pipelineId` column on the row (Phase 01 lineage).
 *   2. A live `subscriptionName → pipelineName` lookup from the running cue
 *      engine - covers events that were recorded before lineage tracking was
 *      enabled, OR before `pipeline_name` was added to the project's cue
 *      config. Without this fallback, every old event lands in "Unattributed"
 *      even when the user has a fully-defined pipeline graph.
 *   3. The synthetic "Unattributed" bucket as a last resort.
 */
function pipelineGroupKey(
	event: Pick<CueStatsEventRecord, 'pipelineId' | 'subscriptionName'>,
	subscriptionToPipeline?: Map<string, string>
): { key: string; label: string } {
	if (event.pipelineId) return { key: event.pipelineId, label: event.pipelineId };
	const fallback = subscriptionToPipeline?.get(event.subscriptionName);
	if (fallback) return { key: fallback, label: fallback };
	return { key: UNATTRIBUTED_PIPELINE_KEY, label: UNATTRIBUTED_PIPELINE_LABEL };
}

function agentGroupKey(agentType: string | null): { key: string; label: string } {
	if (!agentType) return { key: UNKNOWN_AGENT_KEY, label: UNKNOWN_AGENT_LABEL };
	return { key: agentType, label: getAgentDisplayName(agentType) };
}

/**
 * Friendly labels for the dotted `event.type` strings persisted on
 * `cue_events`. Unknown types fall through with the raw key - a defensive
 * default so a future trigger introduced upstream is still visible (just
 * unstyled) instead of silently bucketed as "Unknown".
 */
const TRIGGER_TYPE_LABELS: Record<string, string> = {
	'app.startup': 'App Startup',
	'time.heartbeat': 'Heartbeat',
	'time.scheduled': 'Scheduled',
	'file.changed': 'File Change',
	'agent.completed': 'Agent Completion',
	'github.pull_request': 'GitHub PR',
	'github.issue': 'GitHub Issue',
	'task.pending': 'Task Pending',
	'cli.trigger': 'CLI Trigger',
	'time.once': 'One-Time',
	'github.label': 'GitHub Label',
	'presence.return': 'User Returned',
	'presence.leave': 'User Left',
	'power.battery': 'Switched to Battery',
	'power.ac': 'Plugged In',
	'system.wake': 'Computer Woke',
	'agent.idle': 'Agent Idle',
	'webhook.received': 'Webhook',
};

function triggerTypeGroupKey(eventType: string): { key: string; label: string } {
	const label = TRIGGER_TYPE_LABELS[eventType] ?? eventType;
	return { key: eventType, label };
}

/**
 * Count every trigger type in the window, ignoring the exclusion filter. This
 * is the universe the renderer's filter row draws from - a trigger that has
 * been filtered out still needs a chip, and a count on that chip, or the user
 * has no way to bring it back.
 */
function buildTriggerTypeOptions(
	events: CueStatsEventRecord[],
	rolledUp: CueDailyStats[]
): CueTriggerTypeOption[] {
	const counts = new Map<string, number>();
	for (const event of events) {
		counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
	}
	for (const { type, totals } of rolledUp) {
		counts.set(type, (counts.get(type) ?? 0) + totals.occurrences);
	}
	const options: CueTriggerTypeOption[] = Array.from(counts.entries()).map(
		([key, occurrences]) => ({
			...triggerTypeGroupKey(key),
			occurrences,
		})
	);
	options.sort((a, b) => {
		if (b.occurrences !== a.occurrences) return b.occurrences - a.occurrences;
		return a.label.localeCompare(b.label);
	});
	return options;
}

interface GroupAccumulator {
	key: string;
	label: string;
	totals: CueRunTotals;
	/**
	 * Sort hint for the "Unattributed"/"Unknown" buckets - they sort last
	 * regardless of label.
	 */
	sortLast: boolean;
}

function freezeGroups(groups: Map<string, GroupAccumulator>): CueStatsByGroup[] {
	const arr = Array.from(groups.values());
	arr.sort((a, b) => {
		if (a.sortLast !== b.sortLast) return a.sortLast ? 1 : -1;
		// Highest occurrences first within each tier.
		if (b.totals.occurrences !== a.totals.occurrences) {
			return b.totals.occurrences - a.totals.occurrences;
		}
		return a.label.localeCompare(b.label);
	});
	return arr.map((g) => ({
		key: g.key,
		label: g.label,
		totals: freezeRunTotals(g.totals),
	}));
}

function ensureGroup(
	groups: Map<string, GroupAccumulator>,
	key: string,
	label: string,
	sortLast: boolean
): GroupAccumulator {
	let g = groups.get(key);
	if (!g) {
		g = { key, label, totals: emptyRunTotals(), sortLast };
		groups.set(key, g);
	}
	return g;
}

/** The bucket after `bucketStartMs`, stepping by local calendar hour or day (DST-safe). */
function nextBucketStart(bucketStartMs: number, bucketSizeMs: number): number {
	if (bucketSizeMs === DAY_MS) {
		return (
			parseLocalYmd(addLocalDays(toLocalYmd(bucketStartMs), 1))?.getTime() ?? bucketStartMs + DAY_MS
		);
	}
	return bucketStartMs + HOUR_MS;
}

/**
 * Every bucket from the first to the last, zero-filled, so idle hours and
 * days take their place on the time axis instead of being squeezed out.
 * `windowStartMs` is 0 for `all`, in which case the series starts at the
 * first run's bucket, `firstRunMs` (and is empty when there are no runs).
 */
function emptyBuckets(
	firstRunMs: number | null,
	windowStartMs: number,
	windowEndMs: number,
	bucketSizeMs: number
): Map<number, CueTimeBucket> {
	const buckets = new Map<number, CueTimeBucket>();
	let firstMs = windowStartMs;
	if (firstMs <= 0) {
		if (firstRunMs == null) return buckets;
		firstMs = firstRunMs;
	}
	const last = bucketStartFor(windowEndMs, bucketSizeMs);
	for (
		let start = bucketStartFor(firstMs, bucketSizeMs);
		start <= last;
		start = nextBucketStart(start, bucketSizeMs)
	) {
		buckets.set(start, emptyBucket(start));
	}
	return buckets;
}

function emptyBucket(bucketStartMs: number): CueTimeBucket {
	return {
		bucketStartMs,
		occurrences: 0,
		successCount: 0,
		failureCount: 0,
		refusedCount: 0,
		inputTokens: 0,
		outputTokens: 0,
	};
}

/**
 * When the first run started, retained or rolled up; null with no runs. A loop
 * rather than `Math.min(...)`, which overflows the stack on a busy history.
 */
function firstRunStart(events: CueStatsEventRecord[], profiles: CueDayProfile[]): number | null {
	let first = Infinity;
	for (const event of events) first = Math.min(first, event.createdAt);
	for (const { day, hours } of profiles) {
		for (const hour of hours.keys()) first = Math.min(first, localHourStart(day, hour));
	}
	return Number.isFinite(first) ? first : null;
}

function buildTimeSeries(
	events: CueStatsEventRecord[],
	profiles: CueDayProfile[],
	tokensByEvent: Map<string, SessionTokenSummary>,
	bucketSizeMs: number,
	windowStartMs: number,
	windowEndMs: number
): CueTimeBucket[] {
	const buckets = emptyBuckets(
		firstRunStart(events, profiles),
		windowStartMs,
		windowEndMs,
		bucketSizeMs
	);
	const bucketAt = (ms: number): CueTimeBucket => {
		const bucketStartMs = bucketStartFor(ms, bucketSizeMs);
		let bucket = buckets.get(bucketStartMs);
		if (!bucket) {
			// A run outside the filled window (a clock change) still counts.
			bucket = emptyBucket(bucketStartMs);
			buckets.set(bucketStartMs, bucket);
		}
		return bucket;
	};
	for (const event of events) {
		const bucket = bucketAt(event.createdAt);
		bucket.occurrences += 1;
		const { isSuccess, isFailure, isRefused } = classifyRun(event);
		if (isSuccess) bucket.successCount += 1;
		if (isFailure) bucket.failureCount += 1;
		if (isRefused) bucket.refusedCount += 1;
		const tokens = tokensByEvent.get(event.id) ?? null;
		if (tokens) {
			bucket.inputTokens += storedReportedInputTokens(tokens.agentType, tokens);
			bucket.outputTokens += tokens.outputTokens;
		}
	}
	for (const { day, hours } of profiles) {
		for (const [hour, stats] of hours) {
			const bucket = bucketAt(localHourStart(day, hour));
			bucket.occurrences += stats.occurrences;
			bucket.successCount += stats.successCount;
			bucket.failureCount += stats.failureCount;
			bucket.refusedCount += stats.refusedCount;
			bucket.inputTokens += stats.inputTokens;
			bucket.outputTokens += stats.outputTokens;
		}
	}
	return Array.from(buckets.values()).sort((a, b) => a.bucketStartMs - b.bucketStartMs);
}

function buildChains(
	events: CueStatsEventRecord[],
	tokensByEvent: Map<string, SessionTokenSummary>,
	agentTypeByEvent: Map<string, string | null>
): CueChain[] {
	const byRoot = new Map<string, CueStatsEventRecord[]>();
	for (const event of events) {
		if (!event.chainRootId) continue;
		let bucket = byRoot.get(event.chainRootId);
		if (!bucket) {
			bucket = [];
			byRoot.set(event.chainRootId, bucket);
		}
		bucket.push(event);
	}

	const chains: CueChain[] = [];
	for (const [rootId, chainEvents] of byRoot.entries()) {
		const sorted = [...chainEvents].sort((a, b) => a.createdAt - b.createdAt);
		const rootEvent = sorted.find((e) => e.id === rootId) ?? null;

		const nodes: CueChainNode[] = [];
		const totals = emptyRunTotals();

		if (!rootEvent) {
			// Synthetic placeholder so consumers always have a root anchor.
			nodes.push({
				eventId: rootId,
				parentEventId: null,
				subscriptionName: PARTIAL_CHAIN_LABEL,
				pipelineId: null,
				agentType: null,
				status: 'unknown',
				refusal: null,
				startedAtMs: sorted[0]?.createdAt ?? 0,
				durationMs: null,
				inputTokens: 0,
				outputTokens: 0,
				costUsd: null,
			});
		}

		for (const event of sorted) {
			const tokens = tokensByEvent.get(event.id) ?? null;
			const agentType = agentTypeByEvent.get(event.id) ?? null;

			nodes.push({
				eventId: event.id,
				parentEventId: event.parentEventId ?? null,
				subscriptionName: event.subscriptionName,
				pipelineId: event.pipelineId ?? null,
				agentType,
				status: event.status,
				refusal: event.refusal ?? null,
				startedAtMs: event.createdAt,
				durationMs: computeDuration(event),
				inputTokens: storedReportedInputTokens(tokens?.agentType, tokens),
				outputTokens: tokens?.outputTokens ?? 0,
				costUsd: tokens?.costUsd ?? null,
			});

			addRunTotals(totals, eventRunTotals(event, tokens));
		}

		chains.push({
			rootId,
			rootSubscriptionName: rootEvent ? rootEvent.subscriptionName : PARTIAL_CHAIN_LABEL,
			nodes,
			totals: freezeRunTotals(totals),
		});
	}

	chains.sort((a, b) => {
		const aStart = a.nodes[0]?.startedAtMs ?? 0;
		const bStart = b.nodes[0]?.startedAtMs ?? 0;
		return bStart - aStart;
	});
	return chains;
}

/**
 * Bucket events into a 24-entry hour-of-day distribution using the host's
 * local timezone (matches how the rest of the stats dashboard treats day
 * boundaries). Always returns 24 entries - hours with zero occurrences
 * keep their slot so the renderer can draw a continuous 24-bar strip.
 */
function buildHourOfDay(events: CueStatsEventRecord[], profiles: CueDayProfile[]): CueHourBucket[] {
	const buckets: CueHourBucket[] = Array.from({ length: 24 }, (_, hour) => ({
		hour,
		occurrences: 0,
		successCount: 0,
		failureCount: 0,
		refusedCount: 0,
	}));
	for (const event of events) {
		const hour = new Date(event.createdAt).getHours();
		const bucket = buckets[hour];
		if (!bucket) continue;
		bucket.occurrences += 1;
		const { isSuccess, isFailure, isRefused } = classifyRun(event);
		if (isSuccess) bucket.successCount += 1;
		if (isFailure) bucket.failureCount += 1;
		if (isRefused) bucket.refusedCount += 1;
	}
	for (const { hours } of profiles) {
		for (const [hour, stats] of hours) {
			const bucket = buckets[hour];
			if (!bucket) continue;
			bucket.occurrences += stats.occurrences;
			bucket.successCount += stats.successCount;
			bucket.failureCount += stats.failureCount;
			bucket.refusedCount += stats.refusedCount;
		}
	}
	return buckets;
}

/**
 * The slowest finished runs, slowest first (see {@link rankSlowestRuns}). A
 * rolled-up day only kept its own slowest few per trigger type, so a day with
 * many slow runs can be missing some of them once it is past the retention.
 */
function buildSlowestRuns(
	events: CueStatsEventRecord[],
	profiles: CueDayProfile[],
	{ tokensByEvent, agentTypeByEvent, agentTypeBySession }: ResolvedCueEvents,
	limit: number
): CueSlowRun[] {
	const runs: CueSlowRun[] = rankSlowestRuns(events, limit).map(({ event, durationMs }) => {
		const tokens = tokensByEvent.get(event.id) ?? null;
		return {
			eventId: event.id,
			subscriptionName: event.subscriptionName,
			pipelineId: event.pipelineId ?? null,
			agentType: agentTypeByEvent.get(event.id) ?? null,
			status: event.status,
			startedAtMs: event.createdAt,
			durationMs,
			tokens: tokens
				? storedReportedInputTokens(tokens.agentType, tokens) + tokens.outputTokens
				: 0,
		};
	});
	for (const { slowest } of profiles) {
		for (const { sessionId, ...run } of slowest) {
			runs.push({ ...run, agentType: run.agentType ?? agentTypeBySession.get(sessionId) ?? null });
		}
	}
	return runs.sort((a, b) => b.durationMs - a.durationMs).slice(0, limit);
}

/**
 * Completed-run durations with how many runs took each: exact for retained
 * runs, histogram buckets for rolled-up days.
 */
function collectDurations(
	events: CueStatsEventRecord[],
	profiles: CueDayProfile[]
): Map<number, number> {
	const durations = new Map<number, number>();
	const add = (durationMs: number, runs: number) =>
		durations.set(durationMs, (durations.get(durationMs) ?? 0) + runs);
	for (const event of events) {
		const durationMs = computeDuration(event);
		if (durationMs != null) add(durationMs, 1);
	}
	for (const profile of profiles) {
		for (const [durationMs, runs] of profile.durations) add(durationMs, runs);
	}
	return durations;
}

function buildCoverageWarnings(summaries: Map<string, SessionTokenSummary>): string[] {
	const partial = new Set<string>();
	const unsupported = new Set<string>();
	for (const summary of summaries.values()) {
		if (summary.coverage === 'partial') partial.add(summary.agentType);
		else if (summary.coverage === 'unsupported') unsupported.add(summary.agentType);
	}
	const warnings: string[] = [];
	for (const agent of partial) {
		warnings.push(`${getAgentDisplayName(agent)} sessions report partial token coverage`);
	}
	for (const agent of unsupported) {
		warnings.push(`${getAgentDisplayName(agent)} sessions have no token data`);
	}
	return warnings.sort();
}

/**
 * Optional resolver hooks for {@link getCueStatsAggregation}. Currently the
 * caller may supply a `subscriptionName → pipelineName` map drawn from the
 * live cue engine; the query uses it to attribute legacy / untagged events
 * to their actual pipeline instead of dropping them in "Unattributed".
 */
export interface CueStatsAggregationOptions {
	subscriptionToPipeline?: Map<string, string>;
	/**
	 * Raw `cue_events.type` values to drop before aggregating. Every rollup in
	 * the payload except `triggerTypeOptions` honors this, so hiding a
	 * high-volume trigger (a heartbeat firing every minute) rescales the whole
	 * tab instead of just its own bar.
	 */
	excludeTriggerTypes?: string[];
}

/**
 * Compute the full Cue stats payload for the given time range.
 *
 * Reads `cue_events` and the daily rollup for the window, resolves token summaries per unique
 * session via the Phase 02 accessor, then assembles totals + per-pipeline +
 * per-agent + per-subscription rollups, the chain forest, and the time
 * series. Caller (the IPC handler) is responsible for gating on Encore flags.
 */
export async function getCueStatsAggregation(
	timeRange: CueStatsTimeRange,
	options: CueStatsAggregationOptions = {}
): Promise<CueStatsAggregation> {
	const windowEndMs = Date.now();
	const windowStartMs = getTimeRangeStart(timeRange);
	const bucketSizeMs = bucketSizeFor(timeRange);

	// All reads happen before the first await: the prune moves whole days from
	// one source to the other, and must not do so between them.
	// A `gated` row is an event a subscription's gate skipped, not a run: it
	// spent no agent time and no tokens. Counting it as an occurrence would
	// bury the real runs under the events the gate exists to filter out. A
	// run the injection screen blocked spent none either, and its duration is
	// the classifier's, so it stays out of these run statistics too. The daily
	// rollup leaves both out the same way (`buildCueDailyRollup()`).
	const allEvents = getCueEventsForStats(windowStartMs, ORPHANED_RUN_MESSAGE).filter(
		(event) => !isCueRunSkipped(event.status)
	);
	const allRolledUp = getCueDailyStats(windowStartMs);
	const allProfiles = getCueDailyProfiles(windowStartMs);
	const statsSince = getCueStatsSince();
	const excluded = new Set(options.excludeTriggerTypes ?? []);
	// Options are counted from the unfiltered set - see buildTriggerTypeOptions.
	const triggerTypeOptions = buildTriggerTypeOptions(allEvents, allRolledUp);
	const included = <T extends { type: string }>(items: T[]): T[] =>
		excluded.size === 0 ? items : items.filter((item) => !excluded.has(item.type));
	const events = included(allEvents);
	const rolledUp = included(allRolledUp);
	const profiles = included(allProfiles);

	// Token attribution joins on the provider session id each run produced
	// (the key the on-disk session files use); agent-type labelling joins on
	// the Maestro agent id (what `session_lifecycle` stores, available even for
	// runs that never recorded a provider session id).
	const { tokensByEvent, agentTypeByEvent, agentTypeBySession } = await resolveCueEventAttribution(
		events,
		{ sinceMs: windowStartMs }
	);
	// Rolled-up runs carry the provider found when their day was pruned. Only the
	// ones that had none are worth another look.
	const unresolved = rolledUp.filter((row) => !row.agentType).map((row) => row.sessionId);
	if (unresolved.length > 0) {
		const missing = Array.from(new Set(unresolved)).filter((id) => !agentTypeBySession.has(id));
		for (const [id, agentType] of getAgentTypesForSessions(missing)) {
			agentTypeBySession.set(id, agentType);
		}
	}

	const totals = emptyRunTotals();
	const byPipeline = new Map<string, GroupAccumulator>();
	const byAgent = new Map<string, GroupAccumulator>();
	const bySubscription = new Map<string, GroupAccumulator>();
	const byTriggerType = new Map<string, GroupAccumulator>();

	/** Count one run, or one rolled-up set of runs, in the totals and in every group. */
	const count = (
		source: Pick<CueStatsEventRecord, 'type' | 'sessionId' | 'subscriptionName' | 'pipelineId'>,
		agentType: string | null,
		contribution: CueRunTotals
	): void => {
		addRunTotals(totals, contribution);

		const pipeline = pipelineGroupKey(source, options.subscriptionToPipeline);
		// `sortLast` flags the synthetic "Unattributed" bucket so it always
		// renders below real pipelines, regardless of resolution path.
		const isUnattributed = pipeline.key === UNATTRIBUTED_PIPELINE_KEY;
		addRunTotals(
			ensureGroup(byPipeline, pipeline.key, pipeline.label, isUnattributed).totals,
			contribution
		);

		const agentGroup = agentGroupKey(agentType);
		addRunTotals(
			ensureGroup(byAgent, agentGroup.key, agentGroup.label, !agentType).totals,
			contribution
		);

		addRunTotals(
			ensureGroup(bySubscription, source.subscriptionName, source.subscriptionName, false).totals,
			contribution
		);

		const trigger = triggerTypeGroupKey(source.type);
		addRunTotals(
			ensureGroup(byTriggerType, trigger.key, trigger.label, false).totals,
			contribution
		);
	};

	for (const event of events) {
		count(
			event,
			agentTypeByEvent.get(event.id) ?? null,
			eventRunTotals(event, tokensByEvent.get(event.id) ?? null)
		);
	}
	for (const row of rolledUp) {
		count(row, row.agentType || (agentTypeBySession.get(row.sessionId) ?? null), row.totals);
	}

	const chains = buildChains(events, tokensByEvent, agentTypeByEvent);
	const timeSeries = buildTimeSeries(
		events,
		profiles,
		tokensByEvent,
		bucketSizeMs,
		windowStartMs,
		windowEndMs
	);
	const slowestRuns = buildSlowestRuns(
		events,
		profiles,
		{ tokensByEvent, agentTypeByEvent, agentTypeBySession },
		CUE_SLOWEST_RUNS_LIMIT
	);
	const byHourOfDay = buildHourOfDay(events, profiles);
	const coverageWarnings = buildCoverageWarnings(tokensByEvent);

	return {
		timeRange,
		windowStartMs,
		windowEndMs,
		statsSince,
		totals: freezeRunTotals(totals),
		durationPercentiles: computeWeightedPercentiles(collectDurations(events, profiles)),
		slowestRuns,
		byPipeline: freezeGroups(byPipeline),
		byAgent: freezeGroups(byAgent),
		bySubscription: freezeGroups(bySubscription),
		byTriggerType: freezeGroups(byTriggerType),
		triggerTypeOptions,
		excludedTriggerTypes: Array.from(excluded),
		byHourOfDay,
		chains,
		timeSeries,
		bucketSizeMs,
		coverageWarnings,
	};
}

/**
 * Just the three figures the Overview's source chart shows for Cue: runs, run
 * time (completed runs, as in the full aggregation) and tokens. Skips every
 * rollup, the chain forest and the agent-type lookup the full payload builds.
 */
export async function getCueStatsSourceTotals(
	timeRange: CueStatsTimeRange
): Promise<CueStatsSourceTotals> {
	const windowStartMs = getTimeRangeStart(timeRange);
	// Skipped events are not runs, exactly as in the full aggregation.
	const events = getCueEventsForStats(windowStartMs, ORPHANED_RUN_MESSAGE).filter(
		(event) => !isCueRunSkipped(event.status)
	);
	const rolledUp = getCueDailyStats(windowStartMs);
	const statsSince = getCueStatsSince();
	const { tokensByEvent } = await resolveCueEventAttribution(events, { sinceMs: windowStartMs });

	const totals = emptyRunTotals();
	for (const event of events) {
		addRunTotals(totals, eventRunTotals(event, tokensByEvent.get(event.id) ?? null));
	}
	for (const row of rolledUp) addRunTotals(totals, row.totals);
	return {
		occurrences: totals.occurrences,
		totalDurationMs: totals.totalDurationMs,
		tokens: totals.totalInputTokens + totals.totalOutputTokens,
		statsSince,
	};
}

/**
 * Agent metadata that lives on the Session, not on the `cue_events` row. The
 * DB knows which agent ran a Cue job but not where that agent points or what
 * it is called today, so the caller supplies both.
 */
export interface CueHistoryQuery {
	/** Maestro agent id (`cue_events.session_id`). */
	sessionId: string;
	/** Inclusive lower bound on `created_at`, in ms. Unbounded when omitted. */
	since?: number;
	/** Exclusive upper bound on `created_at`, in ms. Unbounded when omitted. */
	until?: number;
	/** Row cap, newest first. */
	limit?: number;
	/** Agent display name, for the row's trigger/agent label. */
	sessionName?: string;
	/** Agent project root, used as the entry's `projectPath`. */
	projectPath?: string;
}

/**
 * Cue runs for one agent, shaped as {@link HistoryEntry} so the History read
 * path can merge them with the JSONL entries without a second row renderer.
 *
 * The filtering rule and the field mapping both mirror what the removed JSONL
 * writer used to put in the agent's history file, so a row reads identically
 * now that it is served from SQLite:
 *
 * - `summary` is the stored excerpt, falling back to the trigger-label summary
 *   for a run kept because it FAILED silently (the excerpt is NULL there by
 *   definition).
 * - `cueTriggerName` is the subscription name, matching the JSONL writer.
 *   `trigger_name` holds the raw watcher/poller label, which for file and
 *   GitHub triggers is not what the panel labelled the row with.
 * - A row still marked `running` is painted as a failure, the same rule the
 *   Cue activity log applies when it rehydrates (`recordToRunResult()` in
 *   cue-engine.ts): the overwhelming majority are runs orphaned by a crash,
 *   and a third behavior here would only make the two views disagree.
 */
export function getCueHistoryEntries(query: CueHistoryQuery): HistoryEntry[] {
	const events = getCueEventsForHistory({
		sessionId: query.sessionId,
		since: query.since,
		until: query.until,
		limit: query.limit,
	});
	return events.map((event) => cueEventToHistoryEntry(event, query));
}

function cueEventToHistoryEntry(event: CueEventRecord, query: CueHistoryQuery): HistoryEntry {
	const payload = parseEventPayload(event.payload);
	const excerpt = event.outputExcerpt?.trim() ? event.outputExcerpt : null;
	const sourceSession = payload.sourceSession;

	return {
		id: event.id,
		type: 'CUE',
		timestamp: event.createdAt,
		summary:
			excerpt ??
			buildCueRunSummary({
				subscriptionName: event.subscriptionName,
				sessionName: query.sessionName ?? event.sessionId,
				event: {
					id: event.id,
					type: event.type as CueEventType,
					timestamp: new Date(event.createdAt).toISOString(),
					triggerName: event.triggerName,
					payload,
				},
			}),
		fullResponse: event.fullOutput ?? undefined,
		projectPath: query.projectPath ?? '',
		sessionId: event.sessionId,
		sessionName: query.sessionName,
		success: event.status === 'completed',
		elapsedTimeMs:
			event.completedAt != null ? Math.max(0, event.completedAt - event.createdAt) : undefined,
		cueTriggerName: event.subscriptionName,
		cueEventType: event.type,
		cueSourceSession: sourceSession != null ? String(sourceSession) : undefined,
	};
}

/**
 * Cue runs for one agent, collapsed to one {@link CueHistoryGroup} per
 * pipeline-level trigger. The grouped variant of {@link getCueHistoryEntries}:
 * same window, same noise filter, same row shape for the run it surfaces.
 *
 * Why this exists: a high-frequency trigger produces hundreds of near-identical
 * History rows (1,382 for `Pedsidian-Command-Bus` in one week on this machine),
 * and scrolling past the same sentence that many times is what made the panel
 * unreadable. One row per trigger restores it, with the runs one expand away.
 *
 * Grouping is two-stage by design. SQL does the expensive half - thousands of
 * rows down to one per `(pipeline_id, subscription_name)` pair, over the
 * indexed filter columns. This function does the cheap half: folding the
 * `<base>-chain-N` / `<base>-fanin` steps of one pipeline onto their shared
 * pipeline label, using `parseSubscriptionName()` - the canonical owner of that
 * stripping rule, and the same one `buildCueRunSummary()` labels rows with. A
 * SQL re-implementation of its regex would be a second copy free to drift.
 *
 * (The task brief named `triggerGroupKey()` for this. That helper keys a live
 * `CueSubscription` OBJECT by its trigger CONFIG - event type, schedule, watch
 * globs - none of which `cue_events` stores, and it performs no name-suffix
 * stripping at all, so it cannot collapse chain steps. `parseSubscriptionName()`
 * is the helper that implements the rule the brief describes.)
 *
 * `limit` caps GROUPS, not runs: every run in the window is counted before the
 * cap applies, so a group's count never lies about how much it is hiding.
 * Newest last-run first, matching the ungrouped order.
 */
export function getCueHistoryGroups(query: CueHistoryQuery): CueHistoryGroup[] {
	const rows = getCueEventGroupCounts({
		sessionId: query.sessionId,
		since: query.since,
		until: query.until,
	});

	const groups = new Map<string, CueHistoryGroup>();
	for (const row of rows) {
		const label = cueHistoryGroupLabel(row.pipelineId, row.subscriptionName);
		const existing = groups.get(label);
		if (!existing) {
			groups.set(label, {
				key: label,
				label,
				runCount: row.runCount,
				failureCount: row.failureCount,
				lastRunAtMs: row.latest.createdAt,
				latestEntry: cueEventToHistoryEntry(row.latest, query),
			});
			continue;
		}
		existing.runCount += row.runCount;
		existing.failureCount += row.failureCount;
		// Two chain steps of one pipeline: the group's preview body and time
		// come from whichever step ran most recently.
		if (row.latest.createdAt > existing.lastRunAtMs) {
			existing.lastRunAtMs = row.latest.createdAt;
			existing.latestEntry = cueEventToHistoryEntry(row.latest, query);
		}
	}

	const ordered = Array.from(groups.values()).sort((a, b) => b.lastRunAtMs - a.lastRunAtMs);
	return query.limit !== undefined ? ordered.slice(0, query.limit) : ordered;
}

/**
 * Pipeline-level label for a group of runs: the recorded pipeline name when
 * the runs carry lineage, else the subscription name with its `-chain-N` /
 * `-fanin` suffix stripped. Falls back to the raw name for the degenerate case
 * where stripping leaves nothing (a subscription literally named `-fanin`),
 * because an empty label would silently merge unrelated triggers.
 */
function cueHistoryGroupLabel(pipelineId: string | null, subscriptionName: string): string {
	const pipeline = pipelineId?.trim();
	if (pipeline) return pipeline;
	const base = parseSubscriptionName(subscriptionName).base.trim();
	return base || subscriptionName;
}

/** One collapsed group's window, for {@link getCueHistoryGroupRuns}. */
export interface CueHistoryGroupRunsQuery extends CueHistoryQuery {
	/**
	 * The group to open, as {@link getCueHistoryGroups} keyed it - the pipeline
	 * name, or the subscription name with its chain suffix stripped.
	 */
	groupKey: string;
}

/**
 * The individual runs behind ONE collapsed group - what the History panel's
 * expander shows so a grouped row never hides a run from the user.
 *
 * `limit` caps RUNS here (unlike {@link getCueHistoryGroups}, where it caps
 * groups), and the cap applies newest-first, so expanding a 1,382-run group
 * opens on the runs the user most likely came for.
 *
 * Why the group filter runs in TypeScript rather than SQL: the group key is
 * produced by {@link cueHistoryGroupLabel}, which strips `-chain-N` / `-fanin`
 * with `parseSubscriptionName()`. Reversing that rule into a `WHERE` clause
 * would be a second copy of the regex free to drift from the one the grouped
 * read used, and a filter that disagreed with the rollup would show a group
 * whose expander is missing runs it counted. The cost is bounded by what the
 * UNGROUPED read of the same agent and window already costs, which the panel
 * pays whenever `groupCueEntries` is off.
 */
export function getCueHistoryGroupRuns(query: CueHistoryGroupRunsQuery): HistoryEntry[] {
	const events = getCueEventsForHistory({
		sessionId: query.sessionId,
		since: query.since,
		until: query.until,
	});

	const runs: HistoryEntry[] = [];
	for (const event of events) {
		if (cueHistoryGroupLabel(event.pipelineId ?? null, event.subscriptionName) !== query.groupKey)
			continue;
		runs.push(cueEventToHistoryEntry(event, query));
		if (query.limit !== undefined && runs.length >= query.limit) break;
	}
	return runs;
}

/** Window for {@link getCueHistoryBuckets} / {@link getCueHistoryFingerprint}. */
export interface CueHistoryBucketQuery {
	/**
	 * Maestro agent id (`cue_events.session_id`). Omit for every agent - the
	 * fleet-wide graph Director's Notes draws.
	 */
	sessionId?: string;
	/** Inclusive lower bound on `created_at`, in ms. Unbounded when omitted. */
	since?: number;
	/** Exclusive upper bound on `created_at`, in ms. Unbounded when omitted. */
	until?: number;
}

/**
 * One minute of Cue runs, in the shape the activity-graph aggregator folds in
 * (see `buildBucketAggregate`'s `cueCounts` option).
 */
export interface CueHistoryBucket {
	/** Start of the minute, unix ms. */
	timestamp: number;
	count: number;
}

/**
 * Counts of the Cue runs worth showing, grouped by minute, for the activity
 * graph's CUE series. Scoped to one agent, or to every agent when
 * `query.sessionId` is omitted.
 *
 * The graph draws bars, so it asks the database for numbers rather than
 * reusing {@link getCueHistoryEntries}: an all-time graph would otherwise pull
 * every run's stored output through memory just to increment a counter.
 */
export function getCueHistoryBuckets(query: CueHistoryBucketQuery): CueHistoryBucket[] {
	return getCueEventBucketCounts(query).map((bucket) => ({
		timestamp: bucket.bucketStart,
		count: bucket.count,
	}));
}

/**
 * Fingerprint of one agent's Cue history, for the activity-graph cache. Omit
 * `sessionId` for the fleet-wide fingerprint Director's Notes keys on.
 *
 * That cache invalidates on the history JSONL file's mtime + size, which stops
 * moving for Cue once the runs live only in `cue_events` - so the Cue half of
 * the key has to come from the database or the graph freezes its CUE bars at
 * whatever it first computed.
 */
export function getCueHistoryFingerprint(sessionId?: string): string {
	const stamp = getCueEventHistoryStamp(sessionId);
	return `${stamp.count}-${stamp.maxCreatedAt}-${stamp.maxCompletedAt}`;
}

/** Tolerant payload parse - a corrupt row must not break the History list. */
function parseEventPayload(payload: string | null | undefined): Record<string, unknown> {
	if (!payload) return {};
	try {
		const parsed = JSON.parse(payload);
		return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}
