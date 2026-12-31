/**
 * Cue daily rollup - the statistics that outlive the runs they came from.
 *
 * `cue_events` keeps one row per run and is pruned to the user's retention
 * setting: a heartbeat-heavy fleet writes ~15,000 rows a day, so keeping even a
 * slim row per run is not an option. Before a day's rows are deleted, they are
 * collapsed into two much smaller shapes that are never pruned:
 *
 * - {@link CueDailyStats} (`cue_daily_stats`): plain sums per day, trigger type,
 *   agent, subscription, pipeline and provider. Everything the dashboard groups
 *   by is a column, so a range read is one GROUP BY.
 * - {@link CueDailyProfile} (`cue_daily_profiles`): per day and trigger type
 *   only, the parts a sum cannot hold - the hourly split, the run-duration
 *   histogram and the slowest runs. No chart breaks these down further than the
 *   trigger-type filter, so storing them per subscription would only repeat them.
 *
 * What a rolled-up day loses: individual runs and their output, chains, and
 * exact percentiles (histogram durations are within 5%).
 *
 * Pure: `cue-db.ts` owns the SQL and calls in here.
 */

import { isCueRunSkipped } from '../../../shared/cue/contracts';
import { parseLocalYmd } from '../../../shared/localDay';
import type { CueSlowRun } from '../../../shared/cue-stats-types';
import { storedReportedInputTokens } from '../../../shared/modelUsage';
import type { CueStatsEventRecord } from '../cue-db';
import type { CueRunAttribution } from './cue-run-attribution';
import {
	addRunTotals,
	attributeCueEvents,
	classifyRun,
	computeDuration,
	emptyRunTotals,
	eventRunTotals,
	rankSlowestRuns,
	type CueEventAttribution,
	type CueRunTotals,
} from './cue-run-totals';

/** Slowest runs kept per day and trigger type. */
export const CUE_DAILY_SLOWEST_RUNS = 10;

/** What a sum is grouped by. Empty string means "not recorded", never null. */
export interface CueDailyStatsKey {
	/** Raw `cue_events.type`. */
	type: string;
	/** Maestro agent id. */
	sessionId: string;
	subscriptionName: string;
	pipelineId: string;
	/** Provider id, or '' when it could not be resolved when the day was rolled up. */
	agentType: string;
}

export interface CueDailyStats extends CueDailyStatsKey {
	totals: CueRunTotals;
}

/** Runs that started in one local hour. */
export interface CueHourStats {
	occurrences: number;
	successCount: number;
	failureCount: number;
	refusedCount: number;
	inputTokens: number;
	outputTokens: number;
}

/** A slow run as stored: a {@link CueSlowRun} that can still resolve its provider later. */
export interface CueDailySlowRun extends CueSlowRun {
	/** Maestro agent id. */
	sessionId: string;
}

export interface CueDailyProfile {
	type: string;
	/** Local hour (0-23) to its runs. Hours with no runs are absent. */
	hours: Map<number, CueHourStats>;
	/** Completed-run duration (ms) to how many runs took that long. */
	durations: Map<number, number>;
	/** Slowest first, at most {@link CUE_DAILY_SLOWEST_RUNS}. */
	slowest: CueDailySlowRun[];
}

/** JSON text of the three profile parts, one per column. */
export interface SerializedCueDailyProfile {
	hours: string;
	durations: string;
	slowest: string;
}

/** Start (ms) of a local hour on a local `YYYY-MM-DD` day. */
export function localHourStart(day: string, hour: number): number {
	const date = parseLocalYmd(day);
	if (!date) return 0;
	date.setHours(hour);
	return date.getTime();
}

/** Round to 2 significant digits, so a day's durations collapse into a few dozen buckets. */
export function histogramDuration(durationMs: number): number {
	return Number(durationMs.toPrecision(2));
}

/**
 * Bucket durations, except the shortest and the longest, which stay exact: the
 * dashboard shows the maximum, and merging days keeps every day's extremes.
 */
function buildDurationHistogram(durations: number[]): Map<number, number> {
	const histogram = new Map<number, number>();
	if (durations.length === 0) return histogram;
	let min = Infinity;
	let max = -Infinity;
	for (const duration of durations) {
		if (duration < min) min = duration;
		if (duration > max) max = duration;
	}
	for (const duration of durations) {
		// Clamped, or a bucket could round past the exact extreme beside it.
		const bucket =
			duration === min || duration === max
				? duration
				: Math.min(max, Math.max(min, histogramDuration(duration)));
		histogram.set(bucket, (histogram.get(bucket) ?? 0) + 1);
	}
	return histogram;
}

function buildProfile(
	type: string,
	events: CueStatsEventRecord[],
	attribution: CueEventAttribution
): CueDailyProfile {
	const hours = new Map<number, CueHourStats>();
	const durations: number[] = [];
	for (const event of events) {
		const { isSuccess, isFailure, isRefused } = classifyRun(event);
		const tokens = attribution.tokensByEvent.get(event.id);
		addHour(hours, new Date(event.createdAt).getHours(), {
			occurrences: 1,
			successCount: isSuccess ? 1 : 0,
			failureCount: isFailure ? 1 : 0,
			refusedCount: isRefused ? 1 : 0,
			inputTokens: storedReportedInputTokens(tokens?.agentType, tokens),
			outputTokens: tokens?.outputTokens ?? 0,
		});
		const durationMs = computeDuration(event);
		if (durationMs != null) durations.push(durationMs);
	}
	return {
		type,
		hours,
		durations: buildDurationHistogram(durations),
		slowest: rankSlowestRuns(events, CUE_DAILY_SLOWEST_RUNS).map(({ event, durationMs }) => {
			const tokens = attribution.tokensByEvent.get(event.id);
			return {
				eventId: event.id,
				sessionId: event.sessionId,
				subscriptionName: event.subscriptionName,
				pipelineId: event.pipelineId ?? null,
				agentType: attribution.agentTypeByEvent.get(event.id) ?? null,
				status: event.status,
				refusal: event.refusal ?? null,
				startedAtMs: event.createdAt,
				durationMs,
				tokens: tokens
					? storedReportedInputTokens(tokens.agentType, tokens) + tokens.outputTokens
					: 0,
			};
		}),
	};
}

function addHour(hours: Map<number, CueHourStats>, hour: number, stats: CueHourStats): void {
	const current = hours.get(hour);
	if (!current) {
		hours.set(hour, { ...stats });
		return;
	}
	current.occurrences += stats.occurrences;
	current.successCount += stats.successCount;
	current.failureCount += stats.failureCount;
	current.refusedCount += stats.refusedCount;
	current.inputTokens += stats.inputTokens;
	current.outputTokens += stats.outputTokens;
}

/**
 * Collapse ONE local day of runs. The caller guarantees `events` share a day.
 * An event a gate or the injection screen skipped is not a run, so no total
 * counts it, exactly as the live statistics leave it out.
 */
export function buildCueDailyRollup(
	dayEvents: CueStatsEventRecord[],
	resolved: CueRunAttribution
): { stats: CueDailyStats[]; profiles: CueDailyProfile[] } {
	const events = dayEvents.filter((event) => !isCueRunSkipped(event.status));
	const attribution = attributeCueEvents(events, resolved);
	const stats = new Map<string, CueDailyStats>();
	const eventsByType = new Map<string, CueStatsEventRecord[]>();
	for (const event of events) {
		const key: CueDailyStatsKey = {
			type: event.type,
			sessionId: event.sessionId,
			subscriptionName: event.subscriptionName,
			pipelineId: event.pipelineId ?? '',
			agentType: attribution.agentTypeByEvent.get(event.id) ?? '',
		};
		const id = JSON.stringify(Object.values(key));
		let group = stats.get(id);
		if (!group) {
			group = { ...key, totals: emptyRunTotals() };
			stats.set(id, group);
		}
		addRunTotals(
			group.totals,
			eventRunTotals(event, attribution.tokensByEvent.get(event.id) ?? null)
		);

		const sameType = eventsByType.get(event.type);
		if (sameType) sameType.push(event);
		else eventsByType.set(event.type, [event]);
	}
	return {
		stats: Array.from(stats.values()),
		profiles: Array.from(eventsByType, ([type, typeEvents]) =>
			buildProfile(type, typeEvents, attribution)
		),
	};
}

/**
 * Two profiles of the same day and trigger type as one. Needed when runs land
 * in a day that was already rolled up (the clock or the time zone moved back).
 */
export function mergeCueDailyProfiles(a: CueDailyProfile, b: CueDailyProfile): CueDailyProfile {
	const hours = new Map<number, CueHourStats>();
	const durations = new Map<number, number>();
	for (const profile of [a, b]) {
		for (const [hour, stats] of profile.hours) addHour(hours, hour, stats);
		for (const [duration, count] of profile.durations) {
			durations.set(duration, (durations.get(duration) ?? 0) + count);
		}
	}
	return {
		type: a.type,
		hours,
		durations,
		slowest: [...a.slowest, ...b.slowest]
			.sort((x, y) => y.durationMs - x.durationMs)
			.slice(0, CUE_DAILY_SLOWEST_RUNS),
	};
}

/** Hours and durations are stored as bare number arrays: there is one profile per day, forever. */
export function serializeCueDailyProfile(profile: CueDailyProfile): SerializedCueDailyProfile {
	return {
		hours: JSON.stringify(
			Array.from(profile.hours, ([hour, s]) => [
				hour,
				s.occurrences,
				s.successCount,
				s.failureCount,
				s.inputTokens,
				s.outputTokens,
				s.refusedCount,
			])
		),
		durations: JSON.stringify(Array.from(profile.durations)),
		slowest: JSON.stringify(profile.slowest),
	};
}

export function parseCueDailyProfile(
	type: string,
	serialized: SerializedCueDailyProfile
): CueDailyProfile {
	const hours = JSON.parse(serialized.hours) as number[][];
	return {
		type,
		hours: new Map(
			hours.map(
				([
					hour,
					occurrences,
					successCount,
					failureCount,
					inputTokens,
					outputTokens,
					// Days rolled up before refusals were counted have no seventh number.
					refusedCount = 0,
				]) =>
					[
						hour,
						{
							occurrences,
							successCount,
							failureCount,
							refusedCount,
							inputTokens,
							outputTokens,
						},
					] as const
			)
		),
		durations: new Map(JSON.parse(serialized.durations) as Array<[number, number]>),
		slowest: JSON.parse(serialized.slowest) as CueDailySlowRun[],
	};
}
