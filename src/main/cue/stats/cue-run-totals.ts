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
import type { UsageStats } from '../../../shared/types';
import { canonicalJson } from '../../../shared/canonicalJson';
import { storedReportedInputTokens } from '../../../shared/modelUsage';
import { usageCostUsd } from '../../../shared/maestro-lib/streaming/usage-totals';
import type { CueRunAttribution } from './cue-run-attribution';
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
	refusedCount: number;
	/** Runs whose provider opened a session, so a model was asked something. */
	agentRunCount: number;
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
		refusedCount: 0,
		agentRunCount: 0,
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
	target.refusedCount += source.refusedCount;
	target.agentRunCount += source.agentRunCount;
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
		refusedCount: t.refusedCount,
		totalDurationMs: t.totalDurationMs,
		timedRunCount: t.timedRunCount,
		totalInputTokens: t.totalInputTokens,
		totalOutputTokens: t.totalOutputTokens,
		totalCacheReadTokens: t.totalCacheReadTokens,
		totalCacheCreationTokens: t.totalCacheCreationTokens,
		totalCostUsd: t.knownCostRuns > 0 && t.unknownCostRuns === 0 ? t.costSum : null,
	};
}

/**
 * Which count a run belongs to. A run a refusal ended is refused, whatever its
 * status: a provider can refuse and still exit cleanly, and that run is neither
 * a success nor a failure of the job. A run in none of the three (still
 * running, or `paused_policy` / `blocked_policy`) counts as a run and nothing
 * more, so the success rate does not see it.
 */
export function classifyRun(run: Pick<CueStatsEventRecord, 'status' | 'refusal'>): {
	isSuccess: boolean;
	isFailure: boolean;
	isRefused: boolean;
} {
	const isRefused = !!run.refusal;
	return {
		isSuccess: !isRefused && SUCCESS_STATUSES.has(run.status),
		isFailure: !isRefused && FAILURE_STATUSES.has(run.status),
		isRefused,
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
	const { isSuccess, isFailure, isRefused } = classifyRun(event);
	const durationMs = computeDuration(event);
	const costUsd = tokens?.costUsd ?? null;
	return {
		occurrences: 1,
		successCount: isSuccess ? 1 : 0,
		failureCount: isFailure ? 1 : 0,
		refusedCount: isRefused ? 1 : 0,
		agentRunCount: event.providerSessionId ? 1 : 0,
		totalDurationMs: durationMs ?? 0,
		timedRunCount: durationMs == null ? 0 : 1,
		totalInputTokens: storedReportedInputTokens(tokens?.agentType, tokens),
		totalOutputTokens: tokens?.outputTokens ?? 0,
		totalCacheReadTokens: tokens?.cacheReadTokens ?? 0,
		totalCacheCreationTokens: tokens?.cacheCreationTokens ?? 0,
		costSum: costUsd ?? 0,
		knownCostRuns: costUsd == null ? 0 : 1,
		unknownCostRuns: costUsd == null ? 1 : 0,
	};
}

/** Join key shared with Cue's event consumer; native IDs are not globally unique. */
export function sessionTokenLookupKey(maestroSessionId: string, providerSessionId: string): string {
	return canonicalJson([maestroSessionId, providerSessionId]);
}

/**
 * Project the event's own delta-normalized stream usage. This is the only Grok
 * event source and the legacy fallback for remote/missing native histories.
 * Preserve accounting detail, while the numeric cost admits only exact facts
 * (or legacy figures from an identified non-Grok provider).
 */
function streamUsageFallback(
	event: CueStatsEventRecord,
	usage: Partial<UsageStats>,
	agentType = 'unknown'
): SessionTokenSummary | null {
	if (!event.streamUsageJson || Array.isArray(usage)) return null;
	const accounting = usage.accounting;
	// Persisted native lifetime/child snapshots are never event deltas. The
	// producer normally supplies normalized turn or fresh-process totals.
	if (accounting?.scope === 'native-session' || accounting?.scope === 'child') return null;
	const counts = [
		usage.inputTokens,
		usage.outputTokens,
		usage.cacheReadInputTokens,
		usage.cacheCreationInputTokens,
		usage.inputCacheWriteTokens,
	];
	if (counts.some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0))) return null;
	// Legacy Cue conversion used `costUsd || 0` and discarded accounting.
	// No legacy zero proves measured free usage. Grok and unidentified legacy
	// figures cannot prove a complete cost at all.
	//
	// `parsedUsageToStats` stamps a default accounting (cost `partial` when the
	// provider reported one) on EVERY provider's usage, not just Grok's. So a
	// non-Grok `partial` cost is the same reported figure the legacy row carried
	// and is admitted on the same terms; dropping it would blank the spend of
	// every Claude Code, OpenCode or Factory run that falls back to stream usage.
	const costStatus = accounting?.cost?.status;
	const legacyCost =
		agentType === 'grok' || agentType === 'unknown' || usage.totalCostUsd === 0
			? undefined
			: usage.totalCostUsd;
	const cost =
		costStatus === 'exact'
			? usageCostUsd(accounting!.cost!)
			: costStatus === undefined || costStatus === 'partial'
				? legacyCost
				: undefined;
	return {
		sessionId: event.providerSessionId ?? event.id,
		agentType,
		inputTokens: usage.inputTokens ?? 0,
		outputTokens: usage.outputTokens ?? 0,
		cacheReadTokens: usage.cacheReadInputTokens ?? 0,
		cacheCreationTokens: usage.cacheCreationInputTokens ?? 0,
		inputCacheWriteTokens: usage.inputCacheWriteTokens ?? 0,
		costUsd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null,
		...(accounting ? { accounting } : {}),
		windowStartMs: event.createdAt,
		windowEndMs: event.completedAt ?? event.createdAt,
		coverage: 'partial',
	};
}

/** Use event usage for Grok, never a native lifetime snapshot or another owner. */
function tokensForEvent(
	event: CueStatsEventRecord,
	tokensByProvider: Map<string, SessionTokenSummary>,
	agentType: string | null,
	usage: Partial<UsageStats>,
	allowNative: boolean
): SessionTokenSummary {
	const provider = agentType ?? 'unknown';
	const candidate =
		allowNative && provider !== 'grok' && event.providerSessionId
			? (tokensByProvider.get(sessionTokenLookupKey(event.sessionId, event.providerSessionId)) ??
				null)
			: null;
	const onDisk = candidate?.agentType === provider ? candidate : null;
	if (onDisk && (onDisk.inputTokens > 0 || onDisk.outputTokens > 0)) return onDisk;
	return (
		streamUsageFallback(event, usage, provider) ??
		onDisk ?? {
			sessionId: event.providerSessionId ?? event.id,
			agentType: provider,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			costUsd: null,
			windowStartMs: event.createdAt,
			windowEndMs: event.completedAt ?? event.createdAt,
			coverage: 'partial',
		}
	);
}
/** Who ran an event, and where its tokens may be read from. */
interface CueEventIdentity {
	agentType: string | null;
	/** The event's own parsed stream usage; empty when it recorded none. */
	usage: Partial<UsageStats>;
	/** The provider's own transcript may be used for this event. */
	allowNative: boolean;
}

function parseStreamUsage(json: string | null | undefined): Partial<UsageStats> {
	if (!json) return {};
	try {
		const parsed: unknown = JSON.parse(json);
		return parsed && typeof parsed === 'object' ? (parsed as Partial<UsageStats>) : {};
	} catch {
		return {};
	}
}

/**
 * A provider the run's own stream usage names wins over the lifecycle table.
 * Such a run, and every Grok run, is credited from its own stream usage only;
 * the native transcript stays the fallback for identified non-Grok runs.
 */
export function identifyCueEvent(
	event: CueStatsEventRecord,
	agentTypeBySession: Map<string, string>
): CueEventIdentity {
	const usage = parseStreamUsage(event.streamUsageJson);
	// Retain observed identity even if the usage itself is malformed. A bad
	// count or missing native ID must not re-enable a different provider's pool.
	const observed = usage.accounting?.providerId;
	const provider = typeof observed === 'string' && observed.trim() ? observed.trim() : null;
	const agentType = provider ?? agentTypeBySession.get(event.sessionId) ?? null;
	// New receipts are event-scoped. They carry no historical account/host
	// witness for a native read, even when usage is absent. Preserve only the
	// old identified non-Grok lookup path; never infer scope from settings.
	return { agentType, usage, allowNative: !provider && !!agentType && agentType !== 'grok' };
}

/** Each event's provider and tokens, both keyed by event id. */
export interface CueEventAttribution {
	tokensByEvent: Map<string, SessionTokenSummary>;
	agentTypeByEvent: Map<string, string | null>;
}

/** Credit events from what was resolved for their agents and provider sessions. */
export function attributeCueEvents(
	events: CueStatsEventRecord[],
	{ tokensByProvider, agentTypeBySession }: CueRunAttribution
): CueEventAttribution {
	const tokensByEvent = new Map<string, SessionTokenSummary>();
	const agentTypeByEvent = new Map<string, string | null>();
	for (const event of events) {
		const { agentType, usage, allowNative } = identifyCueEvent(event, agentTypeBySession);
		agentTypeByEvent.set(event.id, agentType);
		tokensByEvent.set(
			event.id,
			tokensForEvent(event, tokensByProvider, agentType, usage, allowNative)
		);
	}
	return { tokensByEvent, agentTypeByEvent };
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
