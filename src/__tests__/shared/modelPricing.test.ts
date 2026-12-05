/**
 * Tests for per-model pricing: resolution (exact / suffix / family / default),
 * model-aware cost, and per-model bucketing of Claude session JSONL.
 */

import { describe, it, expect } from 'vitest';
import {
	resolveModelPricing,
	normalizeModelId,
	calculateModelCost,
	computeClaudeUsageCost,
	createClaudeUsageAccumulator,
	DEFAULT_MODEL_PRICING,
	MODEL_PRICING,
	resolveAgentPricing,
	billableInputTokens,
} from '../../shared/modelPricing';

describe('resolveModelPricing', () => {
	it('resolves exact current-gen models to their tier', () => {
		expect(resolveModelPricing('claude-fable-5').INPUT_PER_MILLION).toBe(10);
		expect(resolveModelPricing('claude-fable-5').OUTPUT_PER_MILLION).toBe(50);
		expect(resolveModelPricing('claude-opus-4-8').INPUT_PER_MILLION).toBe(5);
		expect(resolveModelPricing('claude-opus-4-8').OUTPUT_PER_MILLION).toBe(25);
		expect(resolveModelPricing('claude-sonnet-4-6').INPUT_PER_MILLION).toBe(3);
		expect(resolveModelPricing('claude-haiku-4-5').INPUT_PER_MILLION).toBe(1);
	});

	it('prices legacy Opus (4.1/4.0) at the old $15/$75 tier, not current Opus', () => {
		expect(resolveModelPricing('claude-opus-4-1').INPUT_PER_MILLION).toBe(15);
		expect(resolveModelPricing('claude-opus-4-0').OUTPUT_PER_MILLION).toBe(75);
	});

	it('derives cache prices from the input rate (read 0.1x, creation 1.25x)', () => {
		const fable = resolveModelPricing('claude-fable-5');
		expect(fable.CACHE_READ_PER_MILLION).toBeCloseTo(1, 10); // 10 * 0.1
		expect(fable.CACHE_CREATION_PER_MILLION).toBeCloseTo(12.5, 10); // 10 * 1.25
	});

	it('strips the [1m] extended-context marker', () => {
		expect(resolveModelPricing('claude-opus-4-8[1m]')).toBe(resolveModelPricing('claude-opus-4-8'));
	});

	it('strips a trailing date snapshot suffix', () => {
		expect(resolveModelPricing('claude-haiku-4-5-20251001')).toBe(
			resolveModelPricing('claude-haiku-4-5')
		);
	});

	it('is case-insensitive', () => {
		expect(resolveModelPricing('Claude-Opus-4-8')).toBe(resolveModelPricing('claude-opus-4-8'));
	});

	it('falls back to the family tier for unknown versioned IDs', () => {
		// A future opus version not in the table should still price at the opus tier.
		expect(resolveModelPricing('claude-opus-4-9').INPUT_PER_MILLION).toBe(5);
		expect(resolveModelPricing('claude-fable-6').INPUT_PER_MILLION).toBe(10);
		expect(resolveModelPricing('claude-haiku-9-0').INPUT_PER_MILLION).toBe(1);
	});

	it('falls back to the default tier for unknown, family-less, or empty input', () => {
		// gpt-4o is outside the GPT-5 family the OpenAI table covers, so it still
		// takes the default rather than being priced off a family it isn't in.
		expect(resolveModelPricing('gpt-4o')).toBe(DEFAULT_MODEL_PRICING);
		expect(resolveModelPricing(undefined)).toBe(DEFAULT_MODEL_PRICING);
		expect(resolveModelPricing(null)).toBe(DEFAULT_MODEL_PRICING);
		expect(resolveModelPricing('')).toBe(DEFAULT_MODEL_PRICING);
	});

	it('default tier matches the historical flat Sonnet rates', () => {
		expect(DEFAULT_MODEL_PRICING.INPUT_PER_MILLION).toBe(3);
		expect(DEFAULT_MODEL_PRICING.OUTPUT_PER_MILLION).toBe(15);
		expect(DEFAULT_MODEL_PRICING.CACHE_READ_PER_MILLION).toBe(0.3);
		expect(DEFAULT_MODEL_PRICING.CACHE_CREATION_PER_MILLION).toBe(3.75);
	});
});

describe('normalizeModelId', () => {
	it('lowercases and strips [1m] + date suffix', () => {
		expect(normalizeModelId('Claude-Opus-4-8[1m]')).toBe('claude-opus-4-8');
		expect(normalizeModelId('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5');
	});
});

describe('calculateModelCost', () => {
	it('prices the same tokens differently per model', () => {
		const tokens = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
		expect(calculateModelCost(tokens, 'claude-fable-5')).toBeCloseTo(60, 10); // 10 + 50
		expect(calculateModelCost(tokens, 'claude-opus-4-8')).toBeCloseTo(30, 10); // 5 + 25
		expect(calculateModelCost(tokens, 'claude-sonnet-4-6')).toBeCloseTo(18, 10); // 3 + 15
		expect(calculateModelCost(tokens, 'claude-haiku-4-5')).toBeCloseTo(6, 10); // 1 + 5
	});

	it('Fable costs more than 3x the flat default for the same usage', () => {
		const tokens = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
		const fable = calculateModelCost(tokens, 'claude-fable-5');
		const flat = calculateModelCost(tokens); // default Sonnet
		expect(fable / flat).toBeGreaterThan(3);
	});

	it('unknown model uses the default tier', () => {
		const tokens = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
		expect(calculateModelCost(tokens, 'mystery-model')).toBeCloseTo(18, 10);
	});
});

describe('computeClaudeUsageCost', () => {
	function assistantLine(model: string | null, usage: Record<string, number>): string {
		const message: Record<string, unknown> = { usage };
		if (model !== null) message.model = model;
		return JSON.stringify({ type: 'assistant', message });
	}

	it('buckets tokens by model and prices each bucket separately', () => {
		const content = [
			assistantLine('claude-opus-4-8', { input_tokens: 1_000_000 }),
			assistantLine('claude-fable-5', { output_tokens: 1_000_000 }),
		].join('\n');

		const result = computeClaudeUsageCost(content);
		expect(result.inputTokens).toBe(1_000_000);
		expect(result.outputTokens).toBe(1_000_000);
		// Opus 1M input ($5) + Fable 1M output ($50) = $55 (NOT a single flat rate).
		expect(result.costUsd).toBeCloseTo(55, 10);
	});

	it('sums grand totals across all token types', () => {
		const content = [
			assistantLine('claude-sonnet-4-6', {
				input_tokens: 100,
				output_tokens: 200,
				cache_read_input_tokens: 300,
				cache_creation_input_tokens: 400,
			}),
		].join('\n');

		const result = computeClaudeUsageCost(content);
		expect(result.inputTokens).toBe(100);
		expect(result.outputTokens).toBe(200);
		expect(result.cacheReadTokens).toBe(300);
		expect(result.cacheCreationTokens).toBe(400);
	});

	it('ignores malformed lines, non-usage lines, and synthetic-model usage falls back to default', () => {
		const content = [
			'not valid json at all',
			JSON.stringify({ type: 'user', message: { content: 'hello' } }),
			assistantLine('<synthetic>', { input_tokens: 1_000_000 }), // unknown -> default $3
			'',
		].join('\n');

		const result = computeClaudeUsageCost(content);
		expect(result.inputTokens).toBe(1_000_000);
		expect(result.costUsd).toBeCloseTo(3, 10); // default Sonnet input rate
	});

	it('prices usage with a missing model field at the default tier', () => {
		const content = assistantLine(null, { input_tokens: 1_000_000 });
		const result = computeClaudeUsageCost(content);
		expect(result.costUsd).toBeCloseTo(3, 10);
	});

	it('returns zeros for content with no usage', () => {
		const content = JSON.stringify({ type: 'user', message: { content: 'hi' } });
		const result = computeClaudeUsageCost(content);
		expect(result).toEqual({
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			costUsd: 0,
			byModel: [],
		});
	});

	it('exposes the per-model split the grand totals were summed from', () => {
		const content = [
			assistantLine('claude-opus-4-8', { input_tokens: 1_000_000 }),
			assistantLine('claude-fable-5', { output_tokens: 1_000_000 }),
		].join('\n');

		const result = computeClaudeUsageCost(content);
		expect(result.byModel).toHaveLength(2);
		const opus = result.byModel.find((m) => m.model === 'claude-opus-4-8');
		const fable = result.byModel.find((m) => m.model === 'claude-fable-5');
		expect(opus).toMatchObject({ inputTokens: 1_000_000, outputTokens: 0 });
		expect(opus?.costUsd).toBeCloseTo(5, 10); // 1M Opus input
		expect(fable).toMatchObject({ inputTokens: 0, outputTokens: 1_000_000 });
		expect(fable?.costUsd).toBeCloseTo(50, 10); // 1M Fable output
		// Per-model costs sum to the grand total.
		const summed = result.byModel.reduce((acc, m) => acc + m.costUsd, 0);
		expect(summed).toBeCloseTo(result.costUsd, 10);
	});

	it('tolerates usage/model at the entry top level (not nested under message)', () => {
		const content = [
			JSON.stringify({
				type: 'result',
				model: 'claude-fable-5',
				usage: { input_tokens: 1_000_000 },
			}),
		].join('\n');

		const result = computeClaudeUsageCost(content);
		expect(result.inputTokens).toBe(1_000_000);
		expect(result.costUsd).toBeCloseTo(10, 10); // Fable input rate, top-level shape
	});

	it('aggregates repeated turns of the same model', () => {
		const content = [
			assistantLine('claude-opus-4-8', { input_tokens: 500_000 }),
			assistantLine('claude-opus-4-8', { input_tokens: 500_000 }),
		].join('\n');

		const result = computeClaudeUsageCost(content);
		expect(result.inputTokens).toBe(1_000_000);
		expect(result.costUsd).toBeCloseTo(5, 10); // 1M Opus input
	});

	it('counts one API response once even though Claude Code writes a line per content block', () => {
		// Thinking, text, and tool_use blocks of ONE response each get their own
		// line, and every line repeats the response's usage.
		const block = (id: string, requestId: string) =>
			JSON.stringify({
				type: 'assistant',
				requestId,
				message: {
					id,
					model: 'claude-opus-4-8',
					usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
				},
			});
		const content = [
			block('msg_a', 'req_a'),
			block('msg_a', 'req_a'),
			block('msg_a', 'req_a'),
			block('msg_b', 'req_b'),
		].join('\n');

		const result = computeClaudeUsageCost(content);
		expect(result.inputTokens).toBe(2_000_000);
		expect(result.outputTokens).toBe(2_000_000);
		// Two responses at Opus rates: 2 x ($5 input + $25 output).
		expect(result.costUsd).toBeCloseTo(60, 10);
		expect(result.byModel[0]).toMatchObject({ inputTokens: 2_000_000 });
	});

	it('keeps responses that share a message id but came from different requests', () => {
		const line = (requestId: string) =>
			JSON.stringify({
				type: 'assistant',
				requestId,
				message: { id: 'msg_a', model: 'claude-opus-4-8', usage: { input_tokens: 1_000_000 } },
			});
		const result = computeClaudeUsageCost([line('req_1'), line('req_2')].join('\n'));
		expect(result.inputTokens).toBe(2_000_000);
	});
});

describe('createClaudeUsageAccumulator', () => {
	const line = (id: string, model: string, inputTokens: number) =>
		JSON.stringify({
			type: 'assistant',
			requestId: `req_${id}`,
			message: { id, model, usage: { input_tokens: inputTokens, output_tokens: 1000 } },
		});

	it('prices several documents the same as their joined text', () => {
		const docs = [
			[
				line('msg_a', 'claude-opus-4-8', 1_000_000),
				line('msg_a', 'claude-opus-4-8', 1_000_000),
			].join('\n'),
			line('msg_b', 'claude-haiku-4-5', 2_000_000),
			line('msg_c', 'claude-opus-4-8', 500_000),
		];
		const usage = createClaudeUsageAccumulator();
		for (const doc of docs) usage.add(doc);
		expect(usage.finish()).toEqual(computeClaudeUsageCost(docs.join('\n')));
	});

	it('counts a response repeated in a later document once', () => {
		const usage = createClaudeUsageAccumulator();
		usage.add(line('msg_a', 'claude-opus-4-8', 1_000_000));
		usage.add(line('msg_a', 'claude-opus-4-8', 1_000_000));
		expect(usage.finish().inputTokens).toBe(1_000_000);
	});

	it('reports zeros when nothing was added', () => {
		expect(createClaudeUsageAccumulator().finish()).toEqual(computeClaudeUsageCost(''));
	});

	it('prices a document fed line by line the same as the document', () => {
		const doc = [
			line('msg_a', 'claude-opus-4-8', 1_000_000),
			line('msg_a', 'claude-opus-4-8', 1_000_000),
			'not json',
			line('msg_b', 'claude-haiku-4-5', 2_000_000),
		].join('\n');
		const usage = createClaudeUsageAccumulator();
		for (const docLine of doc.split('\n')) usage.addLine(docLine);
		expect(usage.finish()).toEqual(computeClaudeUsageCost(doc));
	});
});

describe('OpenAI (Codex) pricing', () => {
	it('resolves gpt slugs to the OpenAI tier instead of the Anthropic default', () => {
		expect(resolveModelPricing('gpt-5-codex').INPUT_PER_MILLION).toBe(1.25);
		expect(resolveModelPricing('gpt-5-codex').OUTPUT_PER_MILLION).toBe(10);
		// Point releases Codex discovers at runtime inherit the family rate.
		expect(resolveModelPricing('gpt-5.4').INPUT_PER_MILLION).toBe(1.25);
		expect(resolveModelPricing('gpt-5.6-sol').OUTPUT_PER_MILLION).toBe(10);
		expect(resolveModelPricing('gpt-5.4-mini').INPUT_PER_MILLION).toBe(0.25);
		expect(resolveModelPricing('gpt-5-nano').INPUT_PER_MILLION).toBe(0.05);
	});

	it('never prices a gpt model at the Sonnet default', () => {
		expect(resolveModelPricing('gpt-5.4')).not.toBe(DEFAULT_MODEL_PRICING);
	});

	it('bills cached tokens once, as the cheap half of input', () => {
		// OpenAI reports cached tokens INSIDE input_tokens, so a 1M-input turn that
		// was 80% cache costs 200k at the input rate + 800k at the cache rate.
		const cost = calculateModelCost(
			{ inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 800_000 },
			'gpt-5-codex'
		);
		expect(cost).toBeCloseTo(0.2 * 1.25 + 0.8 * 0.125, 10);
	});

	it('a cache hit is cheaper than a cache miss', () => {
		const miss = calculateModelCost({ inputTokens: 1_000_000, outputTokens: 0 }, 'gpt-5-codex');
		const hit = calculateModelCost(
			{ inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000 },
			'gpt-5-codex'
		);
		expect(hit).toBeLessThan(miss);
	});

	it('leaves Anthropic cache reads additive', () => {
		// Claude reports cache reads BESIDE input_tokens, so both are billed.
		const cost = calculateModelCost(
			{ inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000 },
			'claude-sonnet-4-6'
		);
		expect(cost).toBeCloseTo(3 + 0.3, 10);
	});
});

describe('MODEL_PRICING table', () => {
	it('covers the current generation of models', () => {
		for (const id of [
			'claude-fable-5',
			'claude-opus-4-8',
			'claude-opus-4-7',
			'claude-opus-4-6',
			'claude-sonnet-4-6',
			'claude-haiku-4-5',
		]) {
			expect(MODEL_PRICING[id]).toBeDefined();
		}
	});
});

describe('1-hour cache writes', () => {
	it('bills 1-hour writes at 2x input and the rest at 1.25x', () => {
		const cost = calculateModelCost(
			{
				inputTokens: 0,
				outputTokens: 0,
				cacheCreationTokens: 1_000_000,
				cacheCreation1hTokens: 400_000,
			},
			'claude-opus-4-8'
		);
		// 600K at $6.25/M (5m) + 400K at $10/M (1h).
		expect(cost).toBeCloseTo(3.75 + 4, 10);
	});

	it('never bills more 1-hour tokens than were written', () => {
		const clamped = calculateModelCost(
			{ inputTokens: 0, outputTokens: 0, cacheCreationTokens: 100, cacheCreation1hTokens: 999 },
			'claude-sonnet-4-6'
		);
		const allOneHour = calculateModelCost(
			{ inputTokens: 0, outputTokens: 0, cacheCreationTokens: 100, cacheCreation1hTokens: 100 },
			'claude-sonnet-4-6'
		);
		expect(clamped).toBe(allOneHour);
	});

	it("prices a Claude transcript's ephemeral_1h writes at the 1-hour rate", () => {
		// Claude Code reports the TTL split under usage.cache_creation.
		const line = JSON.stringify({
			type: 'assistant',
			message: {
				id: 'msg_1',
				model: 'claude-opus-4-8',
				usage: {
					input_tokens: 0,
					output_tokens: 0,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 1_000_000,
					cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 },
				},
			},
		});
		expect(computeClaudeUsageCost(line).costUsd).toBeCloseTo(10, 10);
	});

	it('prices a transcript line without the split at the 5-minute rate', () => {
		const line = JSON.stringify({
			type: 'assistant',
			message: {
				model: 'claude-opus-4-8',
				usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 },
			},
		});
		expect(computeClaudeUsageCost(line).costUsd).toBeCloseTo(6.25, 10);
	});
});

describe('Gemini pricing', () => {
	it('resolves gemini slugs by size class instead of the Sonnet default', () => {
		expect(resolveModelPricing('gemini-4-hydrogen-low').INPUT_PER_MILLION).toBe(2);
		expect(resolveModelPricing('gemini-3.8-flash').INPUT_PER_MILLION).toBe(0.75);
	});

	it('reports cache reads beside input and charges nothing to write them', () => {
		const pro = resolveModelPricing('gemini-4-hydrogen');
		expect(pro.CACHE_READ_SUBSET_OF_INPUT).toBeFalsy();
		expect(pro.CACHE_CREATION_PER_MILLION).toBe(0);
		expect(pro.CACHE_READ_PER_MILLION).toBeCloseTo(0.2, 10);
	});
});

describe('resolveAgentPricing', () => {
	it('uses the model when it is known, whatever the provider', () => {
		expect(resolveAgentPricing('claude-sonnet-4-6', 'antigravity')).toBe(
			resolveModelPricing('claude-sonnet-4-6')
		);
	});

	it('falls back to the provider default when the model is unknown', () => {
		expect(resolveAgentPricing(undefined, 'codex')).toBe(resolveModelPricing('gpt-5'));
		expect(resolveAgentPricing('some-new-model', 'codex')).toBe(resolveModelPricing('gpt-5'));
		expect(resolveAgentPricing(undefined, 'antigravity')).toBe(
			resolveModelPricing('gemini-4-hydrogen')
		);
	});

	it('takes the default tier for a provider with no default of its own', () => {
		expect(resolveAgentPricing(undefined, 'claude-code')).toBe(DEFAULT_MODEL_PRICING);
		expect(resolveAgentPricing(undefined, undefined)).toBe(DEFAULT_MODEL_PRICING);
	});
});

describe('billableInputTokens', () => {
	it('takes cache reads out of input only for providers that report them inside', () => {
		const tokens = { inputTokens: 1000, cacheReadTokens: 900 };
		expect(billableInputTokens(tokens, resolveModelPricing('gpt-5'))).toBe(100);
		expect(billableInputTokens(tokens, resolveModelPricing('claude-opus-4-8'))).toBe(1000);
	});

	it('never goes negative', () => {
		expect(
			billableInputTokens({ inputTokens: 10, cacheReadTokens: 50 }, resolveModelPricing('gpt-5'))
		).toBe(0);
	});
});
