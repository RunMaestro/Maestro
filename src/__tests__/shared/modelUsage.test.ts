/**
 * Tests for the Cost & Tokens per-model accumulator: model-id normalization and
 * bucket merging, the reported-vs-estimated cost policy, and the Claude
 * rate-table mapping helper.
 */

import { describe, it, expect } from 'vitest';
import {
	ModelUsageAccumulator,
	claudeModelUsage,
	repriceableSplits,
	reportedInputTokens,
	storedReportedInputTokens,
	withCurrentPrices,
} from '../../shared/modelUsage';
import type { ModelTokenUsage, SessionTokenBreakdown } from '../../shared/tokenUsage';
import { calculateModelCost, type ModelCost } from '../../shared/modelPricing';

describe('ModelUsageAccumulator', () => {
	it('starts empty and reports isEmpty', () => {
		const acc = new ModelUsageAccumulator();
		expect(acc.isEmpty).toBe(true);
		expect(acc.finalize()).toEqual([]);
	});

	it('is no longer empty once a record is added', () => {
		const acc = new ModelUsageAccumulator();
		acc.add('claude-opus-4-8', { inputTokens: 1, outputTokens: 0 });
		expect(acc.isEmpty).toBe(false);
	});

	it('sums all four token fields for the same model across records', () => {
		const acc = new ModelUsageAccumulator();
		acc.add('claude-opus-4-8', {
			inputTokens: 100,
			outputTokens: 10,
			cacheReadTokens: 5,
			cacheCreationTokens: 2,
		});
		acc.add('claude-opus-4-8', {
			inputTokens: 200,
			outputTokens: 20,
			cacheReadTokens: 5,
			cacheCreationTokens: 3,
		});

		const [bucket] = acc.finalize();
		expect(bucket).toMatchObject({
			model: 'claude-opus-4-8',
			inputTokens: 300,
			outputTokens: 30,
			cacheReadTokens: 10,
			cacheCreationTokens: 5,
		});
	});

	it('prices cache reads once when the records count them inside the input', () => {
		const record = { inputTokens: 100_000, outputTokens: 500, cacheReadTokens: 90_000 };
		const cost = (model: string) => {
			const acc = new ModelUsageAccumulator({ cacheReadsInsideInput: true });
			acc.add(model, record);
			const [bucket] = acc.finalize();
			// The tokens stay as reported; only the price knows better.
			expect(bucket).toMatchObject({ inputTokens: 100_000, cacheReadTokens: 90_000 });
			return bucket.costUsd;
		};
		// Anthropic bills reads beside the input, OpenAI as a part of it.
		expect(cost('claude-haiku-4.5')).toBeCloseTo(
			calculateModelCost({ ...record, inputTokens: 10_000 }, 'claude-haiku-4.5'),
			12
		);
		expect(cost('gpt-5-mini')).toBeCloseTo(calculateModelCost(record, 'gpt-5-mini'), 12);
	});

	it('merges records whose raw model id normalizes to the same value', () => {
		const acc = new ModelUsageAccumulator();
		// [1m] marker and an 8-digit date suffix both normalize away.
		acc.add('claude-opus-4-8[1m]', { inputTokens: 100, outputTokens: 0 });
		acc.add('claude-opus-4-8-20260101', { inputTokens: 50, outputTokens: 0 });

		const finalized = acc.finalize();
		expect(finalized).toHaveLength(1);
		expect(finalized[0].model).toBe('claude-opus-4-8');
		expect(finalized[0].inputTokens).toBe(150);
	});

	it('keeps distinct models in separate buckets', () => {
		const acc = new ModelUsageAccumulator();
		acc.add('claude-opus-4-8', { inputTokens: 1_000_000, outputTokens: 0 });
		acc.add('claude-fable-5', { inputTokens: 0, outputTokens: 1_000_000 });

		const finalized = acc.finalize();
		expect(finalized).toHaveLength(2);
		expect(finalized.map((m) => m.model).sort()).toEqual(['claude-fable-5', 'claude-opus-4-8']);
	});

	it('buckets a null/undefined model id under the empty-string key', () => {
		const acc = new ModelUsageAccumulator();
		acc.add(undefined, { inputTokens: 10, outputTokens: 0 });
		acc.add(null, { inputTokens: 5, outputTokens: 0 });

		const finalized = acc.finalize();
		expect(finalized).toHaveLength(1);
		expect(finalized[0].model).toBe('');
		expect(finalized[0].inputTokens).toBe(15);
	});

	it('estimates cost from the rate table when no cost is reported', () => {
		const acc = new ModelUsageAccumulator();
		acc.add('claude-opus-4-8', { inputTokens: 1_000_000, outputTokens: 0 });

		const [bucket] = acc.finalize();
		expect(bucket.costEstimated).toBe(true);
		expect(bucket.costUsd).toBeCloseTo(
			calculateModelCost({ inputTokens: 1_000_000, outputTokens: 0 }, 'claude-opus-4-8'),
			10
		);
	});

	it('trusts a provider-reported cost and marks the bucket not estimated', () => {
		const acc = new ModelUsageAccumulator();
		acc.add('some-model', { inputTokens: 1_000_000, outputTokens: 0 }, 0.42);

		const [bucket] = acc.finalize();
		expect(bucket.costEstimated).toBe(false);
		expect(bucket.costUsd).toBeCloseTo(0.42, 10);
	});

	it('sums multiple reported costs for the same model', () => {
		const acc = new ModelUsageAccumulator();
		acc.add('m', { inputTokens: 1, outputTokens: 0 }, 0.1);
		acc.add('m', { inputTokens: 1, outputTokens: 0 }, 0.25);

		const [bucket] = acc.finalize();
		expect(bucket.costEstimated).toBe(false);
		expect(bucket.costUsd).toBeCloseTo(0.35, 10);
	});

	it('marks a bucket as reported once any contributing record carried a cost', () => {
		const acc = new ModelUsageAccumulator();
		acc.add('m', { inputTokens: 1_000_000, outputTokens: 0 }); // no cost
		acc.add('m', { inputTokens: 0, outputTokens: 0 }, 1.0); // reported

		const [bucket] = acc.finalize();
		expect(bucket.costEstimated).toBe(false);
		expect(bucket.costUsd).toBeCloseTo(1.0, 10);
	});

	it('ignores a non-finite reported cost and falls back to estimation', () => {
		const acc = new ModelUsageAccumulator();
		acc.add('claude-opus-4-8', { inputTokens: 1_000_000, outputTokens: 0 }, NaN);

		const [bucket] = acc.finalize();
		expect(bucket.costEstimated).toBe(true);
		expect(bucket.costUsd).toBeGreaterThan(0);
	});
});

describe('claudeModelUsage', () => {
	it('maps the rate-table split to token usage, flagging every bucket estimated', () => {
		const byModel: ModelCost[] = [
			{
				model: 'claude-opus-4-8[1m]',
				inputTokens: 100,
				outputTokens: 20,
				cacheReadTokens: 5,
				cacheCreationTokens: 3,
				cacheCreation1hTokens: 1,
				costUsd: 1.23,
			},
		];

		const usage = claudeModelUsage(byModel);
		expect(usage).toEqual([
			{
				model: 'claude-opus-4-8', // normalized ([1m] stripped)
				inputTokens: 100,
				outputTokens: 20,
				cacheReadTokens: 5,
				cacheCreationTokens: 3,
				cacheCreation1hTokens: 1,
				costUsd: 1.23,
				costEstimated: true,
			},
		]);
	});

	it('returns an empty array for an empty split', () => {
		expect(claudeModelUsage([])).toEqual([]);
	});
});

describe('the 1-hour cache-write split', () => {
	it('names the 1-hour share only when every record that wrote to the cache named it', () => {
		const acc = new ModelUsageAccumulator();
		acc.add('claude-opus-4-8', {
			inputTokens: 10,
			outputTokens: 1,
			cacheCreationTokens: 4,
			cacheCreation1hTokens: 3,
		});
		acc.add('claude-opus-4-8', {
			inputTokens: 10,
			outputTokens: 1,
			cacheCreationTokens: 2,
			cacheCreation1hTokens: 1,
		});
		acc.add('claude-sonnet-4-6', {
			inputTokens: 10,
			outputTokens: 1,
			cacheCreationTokens: 4,
			cacheCreation1hTokens: 3,
		});
		acc.add('claude-sonnet-4-6', { inputTokens: 10, outputTokens: 1, cacheCreationTokens: 2 });
		const [opus, sonnet] = acc.finalize();
		expect(opus.cacheCreation1hTokens).toBe(4);
		// One record could not tell, so the bucket cannot be priced again.
		expect(sonnet).not.toHaveProperty('cacheCreation1hTokens');
	});
});

function bucket(over: Partial<ModelTokenUsage> = {}): ModelTokenUsage {
	return {
		model: 'claude-opus-4-8',
		inputTokens: 1000,
		outputTokens: 200,
		cacheReadTokens: 5000,
		cacheCreationTokens: 300,
		cacheCreation1hTokens: 100,
		costUsd: 999,
		costEstimated: true,
		...over,
	};
}

function breakdown(byModel: ModelTokenUsage[], agentType = 'claude-code'): SessionTokenBreakdown {
	return {
		sessionId: 's1',
		agentType,
		projectPath: '/p',
		accountKey: 'default',
		timestampMs: 0,
		byModel,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: byModel.reduce((sum, m) => sum + m.costUsd, 0),
		costEstimated: true,
		coverage: 'full',
	};
}

describe('withCurrentPrices', () => {
	it('prices a frozen rate-table cost again from its split and sums the session', () => {
		const stale = bucket();
		const kept = bucket({
			model: 'claude-sonnet-4-6',
			cacheCreation1hTokens: undefined,
			costUsd: 7,
		});
		const result = withCurrentPrices(breakdown([stale, kept]));
		const current = calculateModelCost(stale, 'claude-opus-4-8');
		expect(result.byModel[0].costUsd).toBeCloseTo(current, 9);
		// No complete split: the cost stays as it was priced.
		expect(result.byModel[1].costUsd).toBe(7);
		expect(result.costUsd).toBeCloseTo(current + 7, 9);
	});

	it('leaves a provider-reported cost and a breakdown already at current prices alone', () => {
		const reported = breakdown([bucket({ costEstimated: false })]);
		expect(withCurrentPrices(reported)).toBe(reported);
		const fresh = bucket();
		fresh.costUsd = calculateModelCost(fresh, 'claude-opus-4-8');
		const current = breakdown([fresh]);
		expect(withCurrentPrices(current)).toBe(current);
	});

	it("puts a Codex bucket's cache reads back into its input before pricing", () => {
		const codex = bucket({
			model: 'gpt-5.5',
			inputTokens: 400,
			cacheReadTokens: 600,
			cacheCreationTokens: 0,
			cacheCreation1hTokens: 0,
		});
		const result = withCurrentPrices(breakdown([codex], 'codex'));
		expect(result.byModel[0].costUsd).toBeCloseTo(
			calculateModelCost({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 600 }, 'gpt-5.5'),
			9
		);
	});
});

describe('repriceableSplits', () => {
	it('is all or nothing, so a split never drops a frozen cost beside it', () => {
		expect(repriceableSplits([bucket()], false)).toHaveLength(1);
		expect(
			repriceableSplits([bucket(), bucket({ cacheCreation1hTokens: undefined })], false)
		).toBeUndefined();
		expect(repriceableSplits([], false)).toBeUndefined();
	});
});

describe('reportedInputTokens', () => {
	it('puts back the cache writes the record says were taken out of its input', () => {
		expect(reportedInputTokens({ inputTokens: 700, inputCacheWriteTokens: 300 })).toBe(1000);
	});

	it('returns the stored input for a record without them', () => {
		const usage = { inputTokens: 700, cacheCreationInputTokens: 300 };
		expect(reportedInputTokens(usage)).toBe(700);
	});

	it('is 0 without usage', () => {
		expect(reportedInputTokens(undefined)).toBe(0);
	});
});

describe('storedReportedInputTokens', () => {
	it.each([
		['codex', 1000],
		['copilot-cli', 1000],
		['claude-code', 700],
		['opencode', 700],
		[undefined, 700],
		[null, 700],
	])('reads the stored tokens of %s', (agentType, expected) => {
		expect(
			storedReportedInputTokens(agentType, { inputTokens: 700, cacheCreationTokens: 300 })
		).toBe(expected);
	});

	it('is 0 without tokens', () => {
		expect(storedReportedInputTokens('codex', undefined)).toBe(0);
	});
});
