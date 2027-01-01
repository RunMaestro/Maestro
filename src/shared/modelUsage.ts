/**
 * Per-model token/cost accumulation for the Cost & Tokens dashboard.
 *
 * Each agent's session storage already iterates its transcript to sum token
 * totals; three of them (claude, opencode, copilot) know the model id behind
 * every usage record and the other two lock a single model per session. This
 * accumulator lets every storage fold that per-model data into a uniform
 * {@link ModelTokenUsage}[] with one small helper, instead of each reinventing
 * the map + cost logic.
 *
 * Cost policy (approach: trust provider numbers, estimate only when forced):
 * - When a provider reports a real cost (opencode's per-message `cost`), pass it
 *   to {@link ModelUsageAccumulator.add} - the bucket is marked `costEstimated:
 *   false`.
 * - When no cost is reported (codex, copilot, factory, and claude which is itself
 *   rate-table priced), omit it - the bucket's cost is computed from
 *   `modelPricing` and marked `costEstimated: true`.
 *
 * No Electron imports, so the CLI can bundle this alongside `modelPricing`.
 */

import {
	CACHE_READ_INSIDE_INPUT_AGENTS,
	calculateModelCost,
	inputForPricing,
	normalizeModelId,
	priceModelSplits,
	resolveModelPricing,
	type ModelCost,
	type ModelTokenSplit,
	type TokenCounts,
} from './modelPricing';
import type { ModelTokenUsage, SessionTokenBreakdown } from './tokenUsage';
import type { UsageStats } from './types';

interface ModelBucket {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	/** The 1-hour share of `cacheCreationTokens`, as far as the records named it. */
	cacheCreation1hTokens: number;
	/** False once a record wrote to the cache without naming its 1-hour share. */
	splitComplete: boolean;
	/** Sum of provider-reported cost. Only meaningful when `hasReportedCost`. */
	reportedCostUsd: number;
	/** True once any contribution to this model carried a provider-reported cost. */
	hasReportedCost: boolean;
}

function emptyBucket(): ModelBucket {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		cacheCreation1hTokens: 0,
		splitComplete: true,
		reportedCostUsd: 0,
		hasReportedCost: false,
	};
}

/**
 * Accumulates token counts (and optional provider-reported cost) per normalized
 * model id, then finalizes to a {@link ModelTokenUsage}[] with cost either
 * summed from the reported figures or estimated from the rate table.
 */
export class ModelUsageAccumulator {
	private readonly buckets = new Map<string, ModelBucket>();

	/**
	 * `cacheReadsInsideInput`: the records count cache reads inside `inputTokens` for
	 * every model (Copilot), so a model billed with them beside it is priced on the rest.
	 */
	constructor(private readonly options: { cacheReadsInsideInput?: boolean } = {}) {}

	/**
	 * Add one usage record for `rawModel`. Pass `reportedCostUsd` only when the
	 * provider emits a real cost for this record; omit it to have the cost
	 * estimated from the rate table at finalize time.
	 */
	add(rawModel: string | undefined | null, tokens: TokenCounts, reportedCostUsd?: number): void {
		const model = normalizeModelId(rawModel ?? '');
		let bucket = this.buckets.get(model);
		if (!bucket) {
			bucket = emptyBucket();
			this.buckets.set(model, bucket);
		}
		bucket.inputTokens += tokens.inputTokens || 0;
		bucket.outputTokens += tokens.outputTokens || 0;
		bucket.cacheReadTokens += tokens.cacheReadTokens ?? 0;
		bucket.cacheCreationTokens += tokens.cacheCreationTokens ?? 0;
		bucket.cacheCreation1hTokens += tokens.cacheCreation1hTokens ?? 0;
		if ((tokens.cacheCreationTokens ?? 0) > 0 && tokens.cacheCreation1hTokens === undefined) {
			bucket.splitComplete = false;
		}
		if (typeof reportedCostUsd === 'number' && Number.isFinite(reportedCostUsd)) {
			bucket.reportedCostUsd += reportedCostUsd;
			bucket.hasReportedCost = true;
		}
	}

	/** Whether any usage has been recorded. */
	get isEmpty(): boolean {
		return this.buckets.size === 0;
	}

	/** Collapse to the dashboard shape, computing estimated cost where none was reported. */
	finalize(): ModelTokenUsage[] {
		const result: ModelTokenUsage[] = [];
		for (const [model, bucket] of this.buckets) {
			const tokens: TokenCounts = {
				inputTokens: bucket.inputTokens,
				outputTokens: bucket.outputTokens,
				cacheReadTokens: bucket.cacheReadTokens,
				cacheCreationTokens: bucket.cacheCreationTokens,
				cacheCreation1hTokens: bucket.cacheCreation1hTokens,
			};
			const costEstimated = !bucket.hasReportedCost;
			const priced = this.options.cacheReadsInsideInput
				? {
						...tokens,
						inputTokens: inputForPricing(
							bucket.inputTokens - bucket.cacheReadTokens,
							bucket.cacheReadTokens,
							resolveModelPricing(model)
						),
					}
				: tokens;
			result.push({
				model,
				inputTokens: bucket.inputTokens,
				outputTokens: bucket.outputTokens,
				cacheReadTokens: bucket.cacheReadTokens,
				cacheCreationTokens: bucket.cacheCreationTokens,
				...(bucket.splitComplete ? { cacheCreation1hTokens: bucket.cacheCreation1hTokens } : {}),
				costUsd: costEstimated
					? calculateModelCost(priced, model || undefined)
					: bucket.reportedCostUsd,
				costEstimated,
			});
		}
		return result;
	}
}

/**
 * Map the rate-table `byModel` split from `computeClaudeUsageCost` straight to
 * {@link ModelTokenUsage}[]. Claude's cost is itself rate-table priced, so every
 * bucket is flagged `costEstimated: true`.
 */
export function claudeModelUsage(byModel: ModelCost[]): ModelTokenUsage[] {
	return byModel.map((m) => ({
		model: normalizeModelId(m.model),
		inputTokens: m.inputTokens,
		outputTokens: m.outputTokens,
		cacheReadTokens: m.cacheReadTokens,
		cacheCreationTokens: m.cacheCreationTokens,
		cacheCreation1hTokens: m.cacheCreation1hTokens,
		costUsd: m.costUsd,
		costEstimated: true,
	}));
}

/**
 * Input tokens as the provider reported them, for a figure that shows or adds
 * input and output only. Cache writes a provider counts inside its input are
 * stored beside it (`splitCodexInput`, `splitCopilotInput`), so they are added
 * back. The record says how many there are: a total can span providers after an
 * agent switches. A sum that also adds the cache writes takes `inputTokens` as
 * stored.
 */
export function reportedInputTokens(
	usage: Pick<Partial<UsageStats>, 'inputTokens' | 'inputCacheWriteTokens'> | null | undefined
): number {
	return (usage?.inputTokens || 0) + (usage?.inputCacheWriteTokens || 0);
}

/**
 * {@link reportedInputTokens} for a stored session or a Cue run. A Cue run read
 * from its own usage names the writes taken out of its input. Any other reading
 * belongs to one provider, and that decides whether its cache writes were inside
 * the input ({@link CACHE_READ_INSIDE_INPUT_AGENTS}).
 */
export function storedReportedInputTokens(
	agentType: string | null | undefined,
	tokens:
		| { inputTokens?: number; cacheCreationTokens?: number; inputCacheWriteTokens?: number }
		| null
		| undefined
): number {
	if (tokens?.inputCacheWriteTokens !== undefined) return reportedInputTokens(tokens);
	const inputTokens = tokens?.inputTokens || 0;
	if (!agentType || !CACHE_READ_INSIDE_INPUT_AGENTS.has(agentType)) return inputTokens;
	return inputTokens + (tokens?.cacheCreationTokens || 0);
}

/**
 * The split a bucket's rate-table cost can be derived from again, or null when it
 * cannot: a provider-reported or canonical cost, or a split that does not name
 * its 1-hour cache writes (`cacheCreation1hTokens` absent). `freshInput`: the
 * bucket's input had its cache reads taken out (a dashboard breakdown of an
 * agent in {@link CACHE_READ_INSIDE_INPUT_AGENTS}), so they are put back for a
 * model whose rates expect them there.
 */
export function repriceableSplit(m: ModelTokenUsage, freshInput: boolean): ModelTokenSplit | null {
	if (!m.costEstimated || m.accounting || m.cacheCreation1hTokens === undefined) return null;
	const model = m.rawModel || m.model;
	return {
		model,
		inputTokens: freshInput
			? inputForPricing(m.inputTokens, m.cacheReadTokens, resolveModelPricing(model))
			: m.inputTokens,
		outputTokens: m.outputTokens,
		cacheReadTokens: m.cacheReadTokens,
		cacheCreationTokens: m.cacheCreationTokens,
		cacheCreation1hTokens: m.cacheCreation1hTokens,
	};
}

/**
 * Every bucket's split, or undefined unless EVERY bucket can be priced again: a
 * record priced partly from a split and partly from a frozen cost would lose the
 * frozen part when the split governs.
 */
export function repriceableSplits(
	byModel: readonly ModelTokenUsage[] | undefined,
	freshInput: boolean
): ModelTokenSplit[] | undefined {
	if (!byModel || byModel.length === 0) return undefined;
	const splits: ModelTokenSplit[] = [];
	for (const m of byModel) {
		const split = repriceableSplit(m, freshInput);
		if (!split) return undefined;
		splits.push(split);
	}
	return splits;
}

/**
 * A breakdown with every rate-table cost derived at TODAY's prices. A cost is
 * frozen when a transcript is parsed and every cache serves it as it was, so a
 * correction to the table (df754368f7) never reached a cached or a remote
 * reading; this prices each bucket that keeps a complete split again and sums
 * the session from them. A bucket that cannot be priced again keeps its cost,
 * and a session with canonical accounting is returned as it is.
 */
export function withCurrentPrices(breakdown: SessionTokenBreakdown): SessionTokenBreakdown {
	if (breakdown.accounting) return breakdown;
	const freshInput = CACHE_READ_INSIDE_INPUT_AGENTS.has(breakdown.agentType);
	let changed = false;
	const byModel = breakdown.byModel.map((m) => {
		const split = repriceableSplit(m, freshInput);
		if (!split) return m;
		const costUsd = priceModelSplits([split]);
		if (Math.abs(costUsd - m.costUsd) < 1e-9) return m;
		changed = true;
		return { ...m, costUsd };
	});
	if (!changed) return breakdown;
	return { ...breakdown, byModel, costUsd: byModel.reduce((sum, m) => sum + m.costUsd, 0) };
}
