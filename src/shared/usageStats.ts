/**
 * Helpers for the per-agent {@link UsageStats} that accumulates live during a
 * run and persists to `maestro-sessions.json`. This is the in-hand, per-Maestro-
 * agent token/cost number the dashboard surfaces (agent cards, agent detail)
 * read - distinct from the transcript-derived Cost & Tokens accessor, which is
 * the full-history, per-account/model ground truth.
 *
 * Centralized so every surface sums the same four token buckets and resolves
 * cost the same way (provider-reported `totalCostUsd` when present, rate-table
 * estimate otherwise). No Electron imports.
 *
 * {@link aggregateRangeUsage} at the bottom answers the same question over a
 * TIME RANGE instead, off the stats DB's per-session totals. A lifetime counter
 * cannot move when a range selector does, so a surface under one must use it.
 */

import type { UsageStats } from './types';
import type { SessionTokenTotals } from './stats-types';
import {
	billableInputTokens,
	calculateModelCost,
	calculateWithPricing,
	resolveAgentPricing,
} from './modelPricing';

/** Sum of the four token buckets (input + output + cache read + cache creation). */
export function sumUsageTokens(usage?: UsageStats | null): number {
	if (!usage) return 0;
	return (
		(usage.inputTokens || 0) +
		(usage.outputTokens || 0) +
		(usage.cacheReadInputTokens || 0) +
		(usage.cacheCreationInputTokens || 0)
	);
}

/** True when a usage record carries any tokens at all. */
export function hasUsage(usage?: UsageStats | null): boolean {
	return sumUsageTokens(usage) > 0;
}

/**
 * Resolve a usage record's cost: the provider-reported `totalCostUsd` when it's
 * present and non-zero, otherwise a rate-table estimate for `model`. Returns
 * `{ costUsd, estimated }` so callers can flag estimates in the UI.
 */
export function resolveUsageCost(
	usage?: UsageStats | null,
	model?: string | null
): { costUsd: number; estimated: boolean } {
	if (!usage) return { costUsd: 0, estimated: false };
	if (typeof usage.totalCostUsd === 'number' && usage.totalCostUsd > 0) {
		return { costUsd: usage.totalCostUsd, estimated: false };
	}
	const costUsd = calculateModelCost(
		{
			inputTokens: usage.inputTokens || 0,
			outputTokens: usage.outputTokens || 0,
			cacheReadTokens: usage.cacheReadInputTokens || 0,
			cacheCreationTokens: usage.cacheCreationInputTokens || 0,
		},
		model
	);
	return { costUsd, estimated: costUsd > 0 };
}

/** Aggregate token/cost totals across many usage records. */
export interface UsageAggregate {
	inputTokens: number;
	outputTokens: number;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
	totalTokens: number;
	costUsd: number;
	/** True when any part of `costUsd` was rate-table estimated. */
	costEstimated: boolean;
	/** Number of records that carried usage. */
	count: number;
}

function emptyAggregate(): UsageAggregate {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		totalTokens: 0,
		costUsd: 0,
		costEstimated: false,
		count: 0,
	};
}

/**
 * Sum usage across a set of `{ usageStats, model }` records (e.g. the loaded
 * sessions). Records without usage are skipped; cost is resolved per record so a
 * mix of reported and estimated costs is handled correctly.
 */
export function aggregateUsage(
	records: ReadonlyArray<{ usageStats?: UsageStats | null; model?: string | null }>
): UsageAggregate {
	const agg = emptyAggregate();
	for (const { usageStats, model } of records) {
		if (!hasUsage(usageStats)) continue;
		const u = usageStats as UsageStats;
		agg.inputTokens += u.inputTokens || 0;
		agg.outputTokens += u.outputTokens || 0;
		agg.cacheReadInputTokens += u.cacheReadInputTokens || 0;
		agg.cacheCreationInputTokens += u.cacheCreationInputTokens || 0;
		const { costUsd, estimated } = resolveUsageCost(u, model);
		agg.costUsd += costUsd;
		if (estimated && costUsd > 0) agg.costEstimated = true;
		agg.count++;
	}
	agg.totalTokens =
		agg.inputTokens + agg.outputTokens + agg.cacheReadInputTokens + agg.cacheCreationInputTokens;
	return agg;
}

/**
 * Range-scoped token/cost totals, summed from the aggregation's per-session
 * token map rather than from the agents' lifetime `usageStats`.
 */
export interface RangeUsageAggregate extends UsageAggregate {
	/** Turns inside the range that actually carried usage data. */
	pricedQueries: number;
}

/** One session's range totals, normalized for display and priced. */
export interface ResolvedSessionUsage {
	/**
	 * Input billed at the full rate, in Anthropic's sense: cache reads are NOT
	 * inside it. A provider that reports cache reads inside input (Codex) has
	 * them taken out here, so `input + cache` never counts a cache hit twice.
	 */
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	/** Sum of the four buckets above. */
	totalTokens: number;
	/**
	 * Provider-reported cost when present, else the rate-table estimate, else 0
	 * (an unknown charge with `estimate: false` adds no figure to a sum).
	 */
	costUsd: number;
	/** True when `costUsd` came from the rate table rather than the provider. */
	estimated: boolean;
}

/**
 * Normalize and price one `SessionTokenTotals` entry. The single place that
 * decides what a session's range tokens mean, so the Overview cards, the
 * footer, the agent drill-down and the group rollup cannot disagree.
 *
 * Pricing resolves from `model` when known, else from the provider recorded on
 * the stats rows (`totals.agentType`), else the default tier: see
 * `resolveAgentPricing`. `estimate: false` reports provider cost only.
 */
export function resolveSessionRangeUsage(
	totals: SessionTokenTotals,
	model?: string | null,
	{ estimate = true }: { estimate?: boolean } = {}
): ResolvedSessionUsage {
	const pricing = resolveAgentPricing(model, totals.agentType);
	const raw = {
		inputTokens: totals.inputTokens,
		outputTokens: totals.outputTokens,
		cacheReadTokens: totals.cacheReadTokens,
		cacheCreationTokens: totals.cacheCreationTokens,
	};
	const inputTokens = billableInputTokens(raw, pricing);
	// An unknown charge (null) is not a reported $0: it falls to the estimate,
	// or adds nothing when `estimate` is off.
	const reportedCost = totals.costUsd ?? 0;
	const reported = reportedCost > 0;
	const costUsd = reported ? reportedCost : estimate ? calculateWithPricing(raw, pricing) : 0;
	return {
		inputTokens,
		outputTokens: totals.outputTokens,
		cacheReadTokens: totals.cacheReadTokens,
		cacheCreationTokens: totals.cacheCreationTokens,
		totalTokens:
			inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheCreationTokens,
		costUsd,
		estimated: !reported && costUsd > 0,
	};
}

/**
 * Sum `StatsAggregation.bySessionTokens` into one total.
 *
 * This is the RANGE-scoped answer to "how many tokens did I burn", and it is a
 * different question from {@link aggregateUsage}: that one sums each agent's
 * persisted lifetime counter, which by construction cannot move when the
 * dashboard's range selector changes. Any surface that sits under a range
 * selector must read this instead.
 *
 * `modelForSession` is optional and only affects COST. The stats DB stores the
 * provider-REPORTED cost per turn and nothing else, so a provider that prices
 * nothing itself leaves the column at zero; pass a model resolver and those
 * sessions fall back to a rate-table estimate (the session's model when the
 * resolver knows it, else its provider's default tier), with `costEstimated`
 * set so the UI can mark it `~`. Omit it and the total is reported cost only.
 * Tokens are normalized either way (see {@link resolveSessionRangeUsage}).
 */
export function aggregateRangeUsage(
	bySessionTokens: Readonly<Record<string, SessionTokenTotals>> | undefined,
	modelForSession?: (sessionId: string) => string | null | undefined
): RangeUsageAggregate {
	const agg: RangeUsageAggregate = { ...emptyAggregate(), pricedQueries: 0 };
	for (const [sessionId, totals] of Object.entries(bySessionTokens ?? {})) {
		const usage = resolveSessionRangeUsage(totals, modelForSession?.(sessionId), {
			estimate: !!modelForSession,
		});
		agg.inputTokens += usage.inputTokens;
		agg.outputTokens += usage.outputTokens;
		agg.cacheReadInputTokens += usage.cacheReadTokens;
		agg.cacheCreationInputTokens += usage.cacheCreationTokens;
		agg.pricedQueries += totals.pricedQueries;
		agg.costUsd += usage.costUsd;
		if (usage.estimated) agg.costEstimated = true;
		agg.count++;
	}
	agg.totalTokens =
		agg.inputTokens + agg.outputTokens + agg.cacheReadInputTokens + agg.cacheCreationInputTokens;
	return agg;
}

/**
 * Providers that ran queries in the range but reported no token usage for any
 * of them (Grok reports none at all; rows written before token recording also
 * land here). Named on the Cost card so the unpriced remainder has a cause.
 * Sorted by query count, busiest first.
 */
export function providersWithoutUsage(
	byAgent: Readonly<Record<string, { count: number }>> | undefined,
	bySessionTokens: Readonly<Record<string, SessionTokenTotals>> | undefined
): string[] {
	const priced = new Set<string>();
	const entries = Object.values(bySessionTokens ?? {});
	for (const totals of entries) {
		if (totals.agentType && totals.pricedQueries > 0) priced.add(totals.agentType);
	}
	// A payload without provider attribution cannot answer; naming every
	// provider as unpriced would be a confident wrong answer.
	if (entries.length > 0 && priced.size === 0) return [];
	return Object.entries(byAgent ?? {})
		.filter(([agentType, { count }]) => count > 0 && !priced.has(agentType))
		.sort(([, a], [, b]) => b.count - a.count)
		.map(([agentType]) => agentType);
}
