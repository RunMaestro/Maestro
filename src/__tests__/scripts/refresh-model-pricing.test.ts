/**
 * Tests for scripts/refresh-model-pricing.mjs: how the LiteLLM feed becomes the
 * committed price snapshot, and every way a bad feed is kept out of it.
 */
import { describe, expect, it } from 'vitest';
import {
	ANCHOR_MODELS,
	MAX_PRICE_CHANGE_FACTOR,
	extractPrices,
	mergeSnapshot,
} from '../../../scripts/refresh-model-pricing.mjs';

const perToken = (perMillion: number) => perMillion / 1_000_000;

function chat(provider: string, input: number, output: number, extra: Record<string, number> = {}) {
	return {
		litellm_provider: provider,
		mode: 'chat',
		input_cost_per_token: perToken(input),
		output_cost_per_token: perToken(output),
		...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, perToken(v)])),
	};
}

/** The smallest feed that passes the anchor check. */
function feedWithAnchors(extra: Record<string, unknown> = {}) {
	return {
		'claude-opus-4-8': chat('anthropic', 5, 25, {
			cache_read_input_token_cost: 0.5,
			cache_creation_input_token_cost: 6.25,
			cache_creation_input_token_cost_above_1hr: 10,
		}),
		'claude-sonnet-4-6': chat('anthropic', 3, 15),
		'gpt-5': chat('openai', 1.25, 10, { cache_read_input_token_cost: 0.125 }),
		'gemini/gemini-3.8-flash': chat('gemini', 0.75, 3.75),
		...extra,
	};
}

describe('extractPrices', () => {
	it('converts per-token prices to per-million and keeps every cache rate', () => {
		const { models } = extractPrices(feedWithAnchors());
		expect(models['claude-opus-4-8']).toEqual({
			provider: 'anthropic',
			input: 5,
			output: 25,
			cacheRead: 0.5,
			cacheWrite: 6.25,
			cacheWrite1h: 10,
		});
	});

	it("strips the provider's key prefix and maps gemini to google", () => {
		const { models } = extractPrices(
			feedWithAnchors({ 'xai/grok-4.5': chat('xai', 2, 6, { cache_read_input_token_cost: 0.3 }) })
		);
		expect(models['gemini-3.8-flash'].provider).toBe('google');
		expect(models['grok-4.5']).toEqual({ provider: 'xai', input: 2, output: 6, cacheRead: 0.3 });
	});

	it('keeps only chat models of the providers Maestro runs', () => {
		const { models } = extractPrices(
			feedWithAnchors({
				'azure/gpt-6.1-sol': chat('azure', 2, 10), // resold, not first party
				'vertex_ai/claude-fable-5-2': chat('vertex_ai-anthropic_models', 8, 40),
				'gpt-4o': chat('openai', 2.5, 10), // a line Codex does not ship
				'gemini/gemini-3.8-flash-tts': chat('gemini', 0.5, 9),
				'dall-e-3': { litellm_provider: 'openai', mode: 'image_generation' },
				'gpt-5-2025-08-07': chat('openai', 1.25, 10), // dated duplicate
			})
		);
		expect(Object.keys(models).sort()).toEqual([...ANCHOR_MODELS].sort());
	});

	it('skips an entry with a bad number and reports why, keeping the rest', () => {
		const { models, skipped } = extractPrices(
			feedWithAnchors({
				'claude-broken': { ...chat('anthropic', 1, 5), input_cost_per_token: 'free' },
				'claude-huge': chat('anthropic', 5000, 5),
				'claude-negative': chat('anthropic', -1, 5),
				'claude-cache-above-input': chat('anthropic', 1, 5, { cache_read_input_token_cost: 2 }),
			})
		);
		expect(models['claude-broken']).toBeUndefined();
		expect(models['claude-huge']).toBeUndefined();
		expect(models['claude-negative']).toBeUndefined();
		expect(models['claude-cache-above-input']).toBeUndefined();
		expect(skipped).toHaveLength(4);
		expect(models['claude-opus-4-8']).toBeDefined();
	});

	it('skips a model priced per request rather than per token', () => {
		const { models } = extractPrices(
			feedWithAnchors({ 'gpt-5-search': { litellm_provider: 'openai', mode: 'chat' } })
		);
		expect(models['gpt-5-search']).toBeUndefined();
	});

	it('rejects the whole feed when an anchor model is missing (schema drift)', () => {
		const feed = feedWithAnchors();
		delete (feed as Record<string, unknown>)['gpt-5'];
		expect(() => extractPrices(feed)).toThrow(/schema drift.*gpt-5/);
	});

	it('rejects the whole feed when the per-token field is renamed', () => {
		const renamed = Object.fromEntries(
			Object.entries(feedWithAnchors()).map(([k, v]) => {
				const { input_cost_per_token, ...rest } = v as Record<string, unknown>;
				return [k, { ...rest, input_price: input_cost_per_token }];
			})
		);
		expect(() => extractPrices(renamed)).toThrow(/schema drift/);
	});

	it('rejects a feed that is not an object', () => {
		expect(() => extractPrices([])).toThrow();
		expect(() => extractPrices(null)).toThrow();
	});
});

describe('mergeSnapshot', () => {
	const opus = { provider: 'anthropic', input: 5, output: 25 };

	it('reports added and changed models', () => {
		const result = mergeSnapshot(
			{ 'claude-opus-4-8': opus },
			{ 'claude-opus-4-8': { ...opus, output: 20 }, 'claude-new': opus }
		);
		expect(result.added).toEqual(['claude-new']);
		expect(result.changed).toEqual(['claude-opus-4-8: output 25 -> 20']);
		expect(result.models['claude-opus-4-8'].output).toBe(20);
	});

	it('keeps a model that left the feed, since old stats rows still name it', () => {
		const result = mergeSnapshot(
			{ 'claude-opus-4-8': opus, 'claude-old': opus },
			{ 'claude-opus-4-8': opus }
		);
		expect(result.models['claude-old']).toEqual(opus);
		expect(result.retained).toEqual(['claude-old']);
	});

	it(`holds back a known model whose price moved more than ${MAX_PRICE_CHANGE_FACTOR}x`, () => {
		const result = mergeSnapshot(
			{ 'claude-opus-4-8': opus },
			{ 'claude-opus-4-8': { ...opus, input: 5000 / 1000 / 100 } }
		);
		expect(result.models['claude-opus-4-8']).toEqual(opus);
		expect(result.heldBack).toHaveLength(1);
		expect(result.changed).toEqual([]);
	});

	it('rejects a feed that lost more than half the snapshot (schema drift)', () => {
		const previous = Object.fromEntries(
			Array.from({ length: 10 }, (_, i) => [`claude-${i}`, opus])
		);
		expect(() => mergeSnapshot(previous, { 'claude-0': opus })).toThrow(/schema drift/);
	});

	it('sorts the snapshot by model id so a refresh diff is stable', () => {
		const result = mergeSnapshot({}, { 'gpt-5': opus, 'claude-a': opus });
		expect(Object.keys(result.models)).toEqual(['claude-a', 'gpt-5']);
	});
});
