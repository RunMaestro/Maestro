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
import type { AgentTypeTokenTotals } from './leaderboardActivity';
import {
	billableInputTokens,
	calculateWithPricing,
	canEstimateCost,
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

/**
 * `inputCacheWriteTokens` added up over usage records, as a field to spread into
 * the sum. Empty when no record has it, so other providers' records stay as they are.
 */
export function sumInputCacheWrites(
	...usages: Array<Pick<UsageStats, 'inputCacheWriteTokens'> | null | undefined>
): Pick<UsageStats, 'inputCacheWriteTokens'> {
	const total = usages.reduce((sum, usage) => sum + (usage?.inputCacheWriteTokens || 0), 0);
	return total > 0 ? { inputCacheWriteTokens: total } : {};
}

/** True when a usage record carries any tokens at all. */
export function hasUsage(usage?: UsageStats | null): boolean {
	return sumUsageTokens(usage) > 0;
}

/**
 * Resolve a usage record's cost: the provider-reported `totalCostUsd` when it's
 * present and non-zero, otherwise a rate-table estimate for `model` as
 * `agentType` counts its tokens. Returns `{ costUsd, estimated }` so callers can
 * flag estimates in the UI. An agent whose model has no known price gets no estimate.
 */
export function resolveUsageCost(
	usage?: UsageStats | null,
	model?: string | null,
	agentType?: string | null
): { costUsd: number; estimated: boolean } {
	if (!usage) return { costUsd: 0, estimated: false };
	if (typeof usage.totalCostUsd === 'number' && usage.totalCostUsd > 0) {
		return { costUsd: usage.totalCostUsd, estimated: false };
	}
	if (!canEstimateCost(model, agentType)) return { costUsd: 0, estimated: false };
	const costUsd = calculateWithPricing(
		{
			inputTokens: usage.inputTokens || 0,
			outputTokens: usage.outputTokens || 0,
			cacheReadTokens: usage.cacheReadInputTokens || 0,
			cacheCreationTokens: usage.cacheCreationInputTokens || 0,
		},
		resolveAgentPricing(model, agentType)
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
	/** False when no session had a cost figure, so `costUsd` is not a reading. */
	costReported: boolean;
	/** False when no session had token counts, so the token totals are not a reading. */
	tokensReported: boolean;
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
	/** False when `costUsd` is 0 because nobody gave a figure and none could be estimated. */
	costReported: boolean;
	/** False when an ACP agent sent no token counts, so the zeros above are not a reading. */
	tokensReported: boolean;
}

/**
 * The agent a session's stats rows belong to, as far as pricing them needs:
 * the model it is configured with and the provider that model runs on. A
 * `Session` satisfies it as is.
 */
export interface AgentModelRef {
	toolType?: string | null;
	customModel?: string | null;
}

/**
 * The agent's model, but only for rows its CURRENT provider recorded. An agent
 * switched from Codex to Claude Code keeps its Codex turns, and pricing those
 * with the Claude model reads Codex's cache-inside-input counts as
 * cache-beside-input, counting every Codex cache hit twice. A ref with no
 * provider applies everywhere.
 */
function modelForRows(
	agent: AgentModelRef | null | undefined,
	recordedAgentType: string | undefined
): string | null | undefined {
	if (!agent) return undefined;
	if (agent.toolType && recordedAgentType && agent.toolType !== recordedAgentType) {
		return undefined;
	}
	return agent.customModel;
}

/**
 * Normalize and price one `SessionTokenTotals` entry. The single place that
 * decides what a session's range tokens mean, so the Overview cards, the
 * footer, the agent drill-down, the group rollup and the share card cannot
 * disagree.
 *
 * Pricing resolves from the agent's model when it belongs to the provider that
 * recorded the rows, else from that provider (`totals.agentType`), else the
 * default tier: see `resolveAgentPricing`. A session with `parts` (turns from
 * several providers) is resolved per part and summed. `estimate: false`
 * reports provider cost only.
 */
export function resolveSessionRangeUsage(
	totals: SessionTokenTotals,
	agent?: AgentModelRef | null,
	options: { estimate?: boolean } = {}
): ResolvedSessionUsage {
	if (totals.parts && totals.parts.length > 0) {
		const sum: ResolvedSessionUsage = {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			totalTokens: 0,
			costUsd: 0,
			estimated: false,
			costReported: false,
			tokensReported: false,
		};
		for (const part of totals.parts) {
			const r = resolveSessionRangeUsage({ ...part, parts: undefined }, agent, options);
			sum.inputTokens += r.inputTokens;
			sum.outputTokens += r.outputTokens;
			sum.cacheReadTokens += r.cacheReadTokens;
			sum.cacheCreationTokens += r.cacheCreationTokens;
			sum.totalTokens += r.totalTokens;
			sum.costUsd += r.costUsd;
			if (r.estimated) sum.estimated = true;
			if (r.costReported) sum.costReported = true;
			if (r.tokensReported) sum.tokensReported = true;
		}
		return sum;
	}
	const model = modelForRows(agent, totals.agentType);
	const estimate = options.estimate !== false && canEstimateCost(model, totals.agentType);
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
	const totalTokens =
		inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheCreationTokens;
	return {
		inputTokens,
		outputTokens: totals.outputTokens,
		cacheReadTokens: totals.cacheReadTokens,
		cacheCreationTokens: totals.cacheCreationTokens,
		totalTokens,
		costUsd,
		estimated: !reported && costUsd > 0,
		costReported: totals.costUsd !== null || costUsd > 0,
		tokensReported: totalTokens > 0 || totals.agentType !== 'acp',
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
 * `agentForSession` is optional and only affects COST. The stats DB stores the
 * provider-REPORTED cost per turn and nothing else, so a provider that prices
 * nothing itself leaves the column at zero; pass an agent resolver and those
 * sessions fall back to a rate-table estimate (the agent's model when it runs
 * the provider that recorded the rows, else that provider's default tier), with `costEstimated`
 * set so the UI can mark it `~`. Omit it and the total is reported cost only.
 * Tokens are normalized either way (see {@link resolveSessionRangeUsage}).
 */
export function aggregateRangeUsage(
	bySessionTokens: Readonly<Record<string, SessionTokenTotals>> | undefined,
	agentForSession?: (sessionId: string) => AgentModelRef | null | undefined
): RangeUsageAggregate {
	const agg: RangeUsageAggregate = {
		...emptyAggregate(),
		pricedQueries: 0,
		costReported: false,
		tokensReported: false,
	};
	for (const [sessionId, totals] of Object.entries(bySessionTokens ?? {})) {
		const usage = resolveSessionRangeUsage(totals, agentForSession?.(sessionId), {
			estimate: !!agentForSession,
		});
		agg.inputTokens += usage.inputTokens;
		agg.outputTokens += usage.outputTokens;
		agg.cacheReadInputTokens += usage.cacheReadTokens;
		agg.cacheCreationInputTokens += usage.cacheCreationTokens;
		agg.pricedQueries += totals.pricedQueries;
		agg.costUsd += usage.costUsd;
		if (usage.estimated) agg.costEstimated = true;
		if (usage.costReported) agg.costReported = true;
		if (usage.tokensReported) agg.tokensReported = true;
		agg.count++;
	}
	agg.totalTokens =
		agg.inputTokens + agg.outputTokens + agg.cacheReadInputTokens + agg.cacheCreationInputTokens;
	return agg;
}

/**
 * Every token Maestro has recorded, from the stats DB's lifetime per-provider
 * totals (`stats.getTokenTotalsByAgentType()`, the same rows the leaderboard
 * submits). Normalized per provider exactly as the Usage Dashboard does, so a
 * Codex cache hit counts once. This is the share card's "Total Tokens".
 */
export function lifetimeTokenTotal(rows: readonly AgentTypeTokenTotals[]): number {
	let total = 0;
	for (const row of rows) {
		total += resolveSessionRangeUsage(
			{
				inputTokens: row.inputTokens,
				outputTokens: row.outputTokens,
				cacheReadTokens: row.cacheReadTokens,
				cacheCreationTokens: row.cacheCreationTokens,
				costUsd: row.costUsd,
				pricedQueries: row.pricedTurns,
				agentType: row.agentType,
			},
			undefined,
			{ estimate: false }
		).totalTokens;
	}
	return total;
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
		for (const part of totals.parts ?? [totals]) {
			if (part.agentType && part.pricedQueries > 0) priced.add(part.agentType);
		}
	}
	// A payload without provider attribution cannot answer; naming every
	// provider as unpriced would be a confident wrong answer.
	if (entries.length > 0 && priced.size === 0) return [];
	return Object.entries(byAgent ?? {})
		.filter(([agentType, { count }]) => count > 0 && !priced.has(agentType))
		.sort(([, a], [, b]) => b.count - a.count)
		.map(([agentType]) => agentType);
}
