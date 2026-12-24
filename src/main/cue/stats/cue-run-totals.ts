/**
 * Cue run totals - what one Cue run contributes to a statistic, and how
 * contributions add up.
 *
 * Shared by the dashboard aggregation (`cue-stats-query.ts`), which counts the
 * detail rows still in `cue_events`, and by the daily rollup
 * (`cue-daily-rollup.ts`), which counts the same rows just before they are
 * pruned. Both must apply the same rules or a figure would change on the day
 * its rows age out.
 *
 * Pure: no database, Electron or engine imports.
 */

import type { CueStatsTotals } from '../../../shared/cue-stats-types';
import type { CueStatsEventRecord } from '../cue-db';
import type { SessionTokenSummary } from './cue-token-accessor';

/**
 * Statuses that mean the run reached a terminal failure mode. `running` is
 * intentionally excluded - in-flight events count as occurrences only.
 */
const FAILURE_STATUSES = new Set(['failed', 'timeout', 'stopped']);
const SUCCESS_STATUSES = new Set(['completed']);

/** Sums over a set of runs, before they are frozen into {@link CueStatsTotals}. */
export interface CueRunTotals {
	occurrences: number;
	successCount: number;
	failureCount: number;
	totalDurationMs: number;
	timedRunCount: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheCreationTokens: number;
	costSum: number;
	/** Runs whose cost was reported (a reported zero included). */
	knownCostRuns: number;
	/** Runs with no reported cost. Kept so an unknown cost never reads as free. */
	unknownCostRuns: number;
}

export function emptyRunTotals(): CueRunTotals {
	return {
		occurrences: 0,
		successCount: 0,
		failureCount: 0,
		totalDurationMs: 0,
		timedRunCount: 0,
		totalInputTokens: 0,
		totalOutputTokens: 0,
		totalCacheReadTokens: 0,
		totalCacheCreationTokens: 0,
		costSum: 0,
		knownCostRuns: 0,
		unknownCostRuns: 0,
	};
}

/** Add `source` into `target`, in place. */
export function addRunTotals(target: CueRunTotals, source: CueRunTotals): void {
	target.occurrences += source.occurrences;
	target.successCount += source.successCount;
	target.failureCount += source.failureCount;
	target.totalDurationMs += source.totalDurationMs;
	target.timedRunCount += source.timedRunCount;
	target.totalInputTokens += source.totalInputTokens;
	target.totalOutputTokens += source.totalOutputTokens;
	target.totalCacheReadTokens += source.totalCacheReadTokens;
	target.totalCacheCreationTokens += source.totalCacheCreationTokens;
	target.costSum += source.costSum;
	target.knownCostRuns += source.knownCostRuns;
	target.unknownCostRuns += source.unknownCostRuns;
}

export function freezeRunTotals(t: CueRunTotals): CueStatsTotals {
	return {
		occurrences: t.occurrences,
		successCount: t.successCount,
		failureCount: t.failureCount,
		totalDurationMs: t.totalDurationMs,
		timedRunCount: t.timedRunCount,
		totalInputTokens: t.totalInputTokens,
		totalOutputTokens: t.totalOutputTokens,
		totalCacheReadTokens: t.totalCacheReadTokens,
		totalCacheCreationTokens: t.totalCacheCreationTokens,
		totalCostUsd: t.knownCostRuns > 0 ? t.costSum : null,
	};
}

export function classifyStatus(status: string): { isSuccess: boolean; isFailure: boolean } {
	return {
		isSuccess: SUCCESS_STATUSES.has(status),
		isFailure: FAILURE_STATUSES.has(status),
	};
}

/**
 * Wall time from creation to completion, or null when unknown. Used as-is for
 * the Slowest Runs ranking, which shows every terminal status.
 */
export function finishedSpan(event: CueStatsEventRecord): number | null {
	if (event.completedAt == null || event.orphaned) return null;
	const dur = event.completedAt - event.createdAt;
	return dur >= 0 ? dur : null;
}

/**
 * Run time that counts toward duration totals, averages and percentiles:
 * COMPLETED runs only. A failed or stopped run's span is real but is not the
 * time the job takes, and a run the engine-start sweep settled ends when the
 * next engine started (hours of downtime), so neither belongs in "how long do
 * runs take".
 */
export function computeDuration(event: CueStatsEventRecord): number | null {
	if (!SUCCESS_STATUSES.has(event.status)) return null;
	return finishedSpan(event);
}

/** What one run adds to every total it is counted in. */
export function eventRunTotals(
	event: CueStatsEventRecord,
	tokens: SessionTokenSummary | null
): CueRunTotals {
	const { isSuccess, isFailure } = classifyStatus(event.status);
	const durationMs = computeDuration(event);
	const costUsd = tokens?.costUsd ?? null;
	return {
		occurrences: 1,
		successCount: isSuccess ? 1 : 0,
		failureCount: isFailure ? 1 : 0,
		totalDurationMs: durationMs ?? 0,
		timedRunCount: durationMs == null ? 0 : 1,
		totalInputTokens: tokens?.inputTokens ?? 0,
		totalOutputTokens: tokens?.outputTokens ?? 0,
		totalCacheReadTokens: tokens?.cacheReadTokens ?? 0,
		totalCacheCreationTokens: tokens?.cacheCreationTokens ?? 0,
		costSum: costUsd ?? 0,
		knownCostRuns: costUsd == null ? 0 : 1,
		unknownCostRuns: costUsd == null ? 1 : 0,
	};
}

/**
 * Token totals for an event, looked up by the run's provider session id (the
 * key the on-disk session files use). Events with no recorded provider session
 * id - command/shell runs, or rows written before provider-id capture landed -
 * contribute no tokens.
 */
export function tokensForEvent(
	event: CueStatsEventRecord,
	tokensByProvider: Map<string, SessionTokenSummary>
): SessionTokenSummary | null {
	if (!event.providerSessionId) return null;
	return tokensByProvider.get(event.providerSessionId) ?? null;
}

/** One finished run and how long it took, for the Slowest Runs ranking. */
export interface RankedCueRun {
	event: CueStatsEventRecord;
	durationMs: number;
}

/**
 * The slowest finished runs, slowest first. Every terminal status is ranked
 * (a run that timed out after 20 minutes IS slow); runs the engine-start sweep
 * settled are not, because their span is downtime.
 */
export function rankSlowestRuns(events: CueStatsEventRecord[], limit: number): RankedCueRun[] {
	const ranked: RankedCueRun[] = [];
	for (const event of events) {
		if (event.status === 'running') continue;
		const durationMs = finishedSpan(event);
		if (durationMs == null) continue;
		ranked.push({ event, durationMs });
	}
	ranked.sort((a, b) => b.durationMs - a.durationMs);
	return ranked.slice(0, limit);
}
