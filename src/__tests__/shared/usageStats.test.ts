/**
 * Tests for the per-agent UsageStats helpers: token summing, cost resolution
 * (provider-reported vs rate-table estimate), and multi-session aggregation.
 */

import { describe, it, expect } from 'vitest';
import type { UsageStats } from '../../shared/types';
import type { SessionTokenTotals } from '../../shared/stats-types';
import {
	sumUsageTokens,
	hasUsage,
	resolveUsageCost,
	aggregateRangeUsage,
	aggregateUsage,
	providersWithoutUsage,
	resolveSessionRangeUsage,
	lifetimeTokenTotal,
} from '../../shared/usageStats';
import { calculateModelCost, resolveModelPricing } from '../../shared/modelPricing';

function usage(overrides: Partial<UsageStats> = {}): UsageStats {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		totalCostUsd: 0,
		contextWindow: 0,
		...overrides,
	};
}

describe('sumUsageTokens', () => {
	it('sums all four token buckets', () => {
		expect(
			sumUsageTokens(
				usage({
					inputTokens: 10,
					outputTokens: 20,
					cacheReadInputTokens: 30,
					cacheCreationInputTokens: 40,
				})
			)
		).toBe(100);
	});

	it('returns 0 for null/undefined', () => {
		expect(sumUsageTokens(null)).toBe(0);
		expect(sumUsageTokens(undefined)).toBe(0);
	});
});

describe('hasUsage', () => {
	it('is false when there are no tokens', () => {
		expect(hasUsage(usage())).toBe(false);
		expect(hasUsage(undefined)).toBe(false);
	});

	it('is true once any bucket is non-zero', () => {
		expect(hasUsage(usage({ outputTokens: 1 }))).toBe(true);
	});
});

describe('resolveUsageCost', () => {
	it('trusts a positive provider-reported cost', () => {
		const result = resolveUsageCost(
			usage({ inputTokens: 100, totalCostUsd: 0.42 }),
			'claude-opus-4-8'
		);
		expect(result).toEqual({ costUsd: 0.42, estimated: false });
	});

	it('estimates from the rate table when no cost is reported', () => {
		const u = usage({ inputTokens: 1000, outputTokens: 500 });
		const result = resolveUsageCost(u, 'claude-opus-4-8');
		expect(result.estimated).toBe(true);
		expect(result.costUsd).toBeCloseTo(
			calculateModelCost(
				{ inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheCreationTokens: 0 },
				'claude-opus-4-8'
			),
			10
		);
	});

	it('returns zero cost for missing usage', () => {
		expect(resolveUsageCost(undefined, 'claude-opus-4-8')).toEqual({
			costUsd: 0,
			estimated: false,
		});
	});
});

describe('resolveUsageCost for Copilot', () => {
	it("bills a Claude model's cache reads once: Copilot counts them inside the input", () => {
		const copilot = usage({ inputTokens: 100_000, cacheReadInputTokens: 90_000 });
		const claude = usage({ inputTokens: 10_000, cacheReadInputTokens: 90_000 });
		const billed = resolveUsageCost(copilot, 'claude-haiku-4.5', 'copilot-cli');
		expect(billed.estimated).toBe(true);
		expect(billed.costUsd).toBeCloseTo(
			resolveUsageCost(claude, 'claude-haiku-4.5', 'claude-code').costUsd,
			12
		);
	});
});

describe('aggregateUsage', () => {
	it('sums tokens and cost across sessions, skipping empty ones', () => {
		const agg = aggregateUsage([
			{
				usageStats: usage({ inputTokens: 100, outputTokens: 50, totalCostUsd: 1 }),
				model: 'claude-opus-4-8',
			},
			{ usageStats: usage(), model: 'claude-opus-4-8' }, // empty - skipped
			{
				usageStats: usage({ inputTokens: 200, outputTokens: 100, totalCostUsd: 2 }),
				model: 'claude-opus-4-8',
			},
		]);

		expect(agg.count).toBe(2);
		expect(agg.inputTokens).toBe(300);
		expect(agg.outputTokens).toBe(150);
		expect(agg.totalTokens).toBe(450);
		expect(agg.costUsd).toBe(3);
		expect(agg.costEstimated).toBe(false);
	});

	it('flags the aggregate estimated when any session cost was rate-table derived', () => {
		const agg = aggregateUsage([
			{ usageStats: usage({ inputTokens: 100, totalCostUsd: 1 }), model: 'claude-opus-4-8' },
			{ usageStats: usage({ inputTokens: 1000, outputTokens: 500 }), model: 'claude-opus-4-8' }, // no cost -> estimated
		]);

		expect(agg.count).toBe(2);
		expect(agg.costEstimated).toBe(true);
		expect(agg.costUsd).toBeGreaterThan(1);
	});

	it('returns an empty aggregate for no sessions', () => {
		const agg = aggregateUsage([]);
		expect(agg.count).toBe(0);
		expect(agg.totalTokens).toBe(0);
		expect(agg.costUsd).toBe(0);
		expect(agg.costEstimated).toBe(false);
	});
});

describe('aggregateRangeUsage', () => {
	const totals = (over: Partial<SessionTokenTotals> = {}): SessionTokenTotals => ({
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: 0,
		pricedQueries: 1,
		...over,
	});

	it('sums every bucket across the sessions in the range', () => {
		const agg = aggregateRangeUsage({
			s1: totals({ inputTokens: 100, outputTokens: 50, costUsd: 1, pricedQueries: 3 }),
			s2: totals({ cacheReadTokens: 200, cacheCreationTokens: 25, costUsd: 2, pricedQueries: 4 }),
		});

		expect(agg.count).toBe(2);
		expect(agg.inputTokens).toBe(100);
		expect(agg.outputTokens).toBe(50);
		expect(agg.cacheReadInputTokens).toBe(200);
		expect(agg.cacheCreationInputTokens).toBe(25);
		expect(agg.totalTokens).toBe(375);
		expect(agg.costUsd).toBe(3);
		expect(agg.pricedQueries).toBe(7);
		expect(agg.costEstimated).toBe(false);
	});

	it('leaves cost at the reported total when no model resolver is supplied', () => {
		const agg = aggregateRangeUsage({
			s1: totals({ inputTokens: 1_000_000, outputTokens: 1_000_000, costUsd: 0 }),
		});

		expect(agg.totalTokens).toBe(2_000_000);
		expect(agg.costUsd).toBe(0);
		expect(agg.costEstimated).toBe(false);
	});

	it('estimates cost from the rate table only for sessions that reported none', () => {
		const agg = aggregateRangeUsage(
			{
				reported: totals({ inputTokens: 100, costUsd: 5 }),
				unpriced: totals({ inputTokens: 1_000_000, outputTokens: 500_000 }),
			},
			() => ({ customModel: 'claude-opus-4-8' })
		);

		expect(agg.costEstimated).toBe(true);
		expect(agg.costUsd).toBeGreaterThan(5);
	});

	it('returns an empty aggregate when the range holds nothing', () => {
		expect(aggregateRangeUsage(undefined).count).toBe(0);
		expect(aggregateRangeUsage({}).totalTokens).toBe(0);
		expect(aggregateRangeUsage({}).pricedQueries).toBe(0);
	});

	it('counts a Codex cache hit once in the token total (cache is inside input)', () => {
		// Codex reports cached tokens INSIDE input_tokens: 1M input of which 900K
		// were cache reads is 100K uncached + 900K cached, 1M tokens, not 1.9M.
		const agg = aggregateRangeUsage({
			codex: totals({ inputTokens: 1_000_000, cacheReadTokens: 900_000, agentType: 'codex' }),
		});

		expect(agg.inputTokens).toBe(100_000);
		expect(agg.cacheReadInputTokens).toBe(900_000);
		expect(agg.totalTokens).toBe(1_000_000);
	});

	it('leaves Anthropic-style input alone (cache is beside input)', () => {
		const agg = aggregateRangeUsage({
			claude: totals({ inputTokens: 100, cacheReadTokens: 900, agentType: 'claude-code' }),
		});

		expect(agg.inputTokens).toBe(100);
		expect(agg.totalTokens).toBe(1000);
	});

	it("prices a Codex session with no known model at Codex's default model rates, not Sonnet", () => {
		// The agent has no customModel (or was deleted): the resolver knows nothing.
		const agg = aggregateRangeUsage(
			{
				codex: totals({
					inputTokens: 1_000_000,
					cacheReadTokens: 900_000,
					outputTokens: 100_000,
					agentType: 'codex',
				}),
			},
			() => undefined
		);

		// gpt-6.2-sol: 100K uncached at $2/M + 900K cached at $0.10/M + 100K out at $10/M.
		expect(agg.costUsd).toBeCloseTo(0.2 + 0.09 + 1, 6);
		expect(agg.costEstimated).toBe(true);
	});

	it('prices an Antigravity session with no known model at Gemini rates', () => {
		const agg = aggregateRangeUsage(
			{
				agy: totals({
					inputTokens: 1_000_000,
					cacheReadTokens: 1_000_000,
					outputTokens: 1_000_000,
					agentType: 'antigravity',
				}),
			},
			() => undefined
		);

		// gemini-4-hydrogen, cache beside input: $1.50 in + $0.075 cache + $7.50 out.
		expect(agg.inputTokens).toBe(1_000_000);
		expect(agg.costUsd).toBeCloseTo(9.075, 6);
	});

	it('lets a known model beat the provider default', () => {
		const t = totals({ inputTokens: 1_000_000, agentType: 'antigravity' });
		const agg = aggregateRangeUsage({ agy: t }, () => ({
			toolType: 'antigravity',
			customModel: 'claude-sonnet-4-6',
		}));

		expect(agg.costUsd).toBeCloseTo(3, 6);
	});

	it("ignores the agent's model for rows a different provider recorded", () => {
		// An agent switched from Codex to Claude Code: its current Claude model
		// must not decide how its old Codex rows count cache reads.
		const agg = aggregateRangeUsage(
			{
				switched: totals({ inputTokens: 1_000_000, cacheReadTokens: 900_000, agentType: 'codex' }),
			},
			() => ({ toolType: 'claude-code', customModel: 'claude-opus-4-8' })
		);

		expect(agg.inputTokens).toBe(100_000);
		expect(agg.totalTokens).toBe(1_000_000);
	});

	it('normalizes each provider part of a switched agent on its own terms', () => {
		const codex = totals({
			inputTokens: 1_000_000,
			cacheReadTokens: 900_000,
			pricedQueries: 3,
			agentType: 'codex',
		});
		const claude = totals({
			inputTokens: 100,
			cacheReadTokens: 5_000,
			pricedQueries: 1,
			agentType: 'claude-code',
		});
		const agg = aggregateRangeUsage(
			{
				switched: totals({
					inputTokens: 1_000_100,
					cacheReadTokens: 905_000,
					pricedQueries: 4,
					agentType: 'codex',
					parts: [codex, claude],
				}),
			},
			() => ({ toolType: 'claude-code', customModel: 'claude-opus-4-8' })
		);

		// Codex: 100K uncached + 900K cached. Claude: 100 input + 5K cached.
		expect(agg.inputTokens).toBe(100_100);
		expect(agg.cacheReadInputTokens).toBe(905_000);
		expect(agg.totalTokens).toBe(1_005_100);
		expect(agg.pricedQueries).toBe(4);
		expect(agg.count).toBe(1);
	});
});

describe('resolveSessionRangeUsage', () => {
	const base: SessionTokenTotals = {
		inputTokens: 1_000_000,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: 0,
		pricedQueries: 1,
	};

	it('trusts a reported cost over the rate table', () => {
		const resolved = resolveSessionRangeUsage(
			{ ...base, costUsd: 7 },
			{ customModel: 'claude-opus-4-8' }
		);
		expect(resolved).toEqual(expect.objectContaining({ costUsd: 7, estimated: false }));
	});

	it('reports provider cost only when estimation is off', () => {
		const resolved = resolveSessionRangeUsage(
			base,
			{ customModel: 'claude-opus-4-8' },
			{ estimate: false }
		);
		expect(resolved).toEqual(expect.objectContaining({ costUsd: 0, estimated: false }));
	});

	it('falls back to the default tier with no model and no provider', () => {
		const resolved = resolveSessionRangeUsage(base, undefined);
		expect(resolved.costUsd).toBeCloseTo(resolveModelPricing(undefined).INPUT_PER_MILLION, 6);
		expect(resolved.estimated).toBe(true);
	});

	it('estimates an unknown charge (null) instead of reading it as a reported $0', () => {
		const resolved = resolveSessionRangeUsage({ ...base, costUsd: null }, undefined);
		expect(resolved.costUsd).toBeCloseTo(resolveModelPricing(undefined).INPUT_PER_MILLION, 6);
		expect(resolved.estimated).toBe(true);
	});

	it('adds no figure for an unknown charge when estimation is off', () => {
		const resolved = resolveSessionRangeUsage({ ...base, costUsd: null }, undefined, {
			estimate: false,
		});
		expect(resolved).toEqual(expect.objectContaining({ costUsd: 0, estimated: false }));
	});
});

describe('providersWithoutUsage', () => {
	const priced = (agentType: string): SessionTokenTotals => ({
		inputTokens: 1,
		outputTokens: 1,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: 0,
		pricedQueries: 1,
		agentType,
	});

	it('names providers that ran but reported no tokens, busiest first', () => {
		expect(
			providersWithoutUsage(
				{
					'claude-code': { count: 10 },
					grok: { count: 2 },
					'copilot-cli': { count: 5 },
				},
				{ a: priced('claude-code') }
			)
		).toEqual(['copilot-cli', 'grok']);
	});

	it('ignores providers with no queries in range', () => {
		expect(providersWithoutUsage({ grok: { count: 0 } }, { a: priced('claude-code') })).toEqual([]);
	});

	it('counts every provider part of a switched agent as priced', () => {
		const switched = { ...priced('codex'), parts: [priced('codex'), priced('claude-code')] };
		expect(
			providersWithoutUsage({ codex: { count: 4 }, 'claude-code': { count: 2 } }, { a: switched })
		).toEqual([]);
	});

	it('answers nothing when the payload carries no provider attribution', () => {
		const unattributed = { ...priced('x'), agentType: undefined };
		expect(providersWithoutUsage({ grok: { count: 3 } }, { a: unattributed })).toEqual([]);
	});
});

describe('lifetimeTokenTotal', () => {
	const row = (over: Record<string, unknown>) => ({
		agentType: 'claude-code',
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: 0,
		pricedTurns: 1,
		...over,
	});

	it('sums every bucket, counting a Codex cache hit once', () => {
		const total = lifetimeTokenTotal([
			row({ inputTokens: 10, outputTokens: 20, cacheReadTokens: 300, cacheCreationTokens: 40 }),
			row({ agentType: 'codex', inputTokens: 1_000, cacheReadTokens: 900, outputTokens: 5 }),
		]);

		// Claude 370 + Codex (100 uncached + 900 cached + 5 out).
		expect(total).toBe(370 + 1_005);
	});

	it('is 0 with nothing recorded', () => {
		expect(lifetimeTokenTotal([])).toBe(0);
	});
});

describe('an ACP agent', () => {
	const rows = (over: Partial<SessionTokenTotals> = {}): SessionTokenTotals => ({
		inputTokens: 1_000_000,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: null,
		pricedQueries: 1,
		agentType: 'acp',
		...over,
	});
	const agent = { toolType: 'acp', customModel: 'house-model-7' };

	it('gets no invented price for a model nobody knows', () => {
		expect(resolveSessionRangeUsage(rows(), agent)).toMatchObject({
			costUsd: 0,
			estimated: false,
			costReported: false,
			tokensReported: true,
		});
		const lifetime = usage({ inputTokens: 1_000_000 });
		expect(resolveUsageCost(lifetime, 'house-model-7', 'acp')).toEqual({
			costUsd: 0,
			estimated: false,
		});
		expect(resolveUsageCost(lifetime, 'house-model-7', 'codex').estimated).toBe(true);
	});

	it('is priced by a model with a known price, with its cached input counted once', () => {
		const pricing = resolveModelPricing('gpt-6.2-sol');
		const read = resolveSessionRangeUsage(rows({ cacheReadTokens: 1_000_000 }), {
			toolType: 'acp',
			customModel: 'gpt-6.2-sol',
		});
		expect(read.inputTokens).toBe(1_000_000);
		expect(read.costUsd).toBeCloseTo(pricing.INPUT_PER_MILLION + pricing.CACHE_READ_PER_MILLION);
		expect(read).toMatchObject({ estimated: true, costReported: true });
	});

	it('tells a reported zero from no figure', () => {
		expect(resolveSessionRangeUsage(rows({ costUsd: 0 }), agent).costReported).toBe(true);
		const costOnly = rows({ inputTokens: 0, costUsd: 0.5 });
		expect(resolveSessionRangeUsage(costOnly, agent).tokensReported).toBe(false);
		expect(aggregateRangeUsage({ a: rows(), b: costOnly })).toMatchObject({
			costReported: true,
			tokensReported: true,
		});
		expect(aggregateRangeUsage({ a: rows() })).toMatchObject({ costReported: false });
	});
});
