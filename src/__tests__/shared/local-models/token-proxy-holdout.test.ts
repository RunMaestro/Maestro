/**
 * The arithmetic of the holdout test: what a conversation costs, when there is a
 * verdict at all, and that the verdict reads the cost of a conversation rather
 * than of a request.
 */

import { describe, it, expect } from 'vitest';
import {
	compareProxyHoldout,
	describeHoldoutResult,
	describeHoldoutVerdict,
	holdoutUsageCost,
	PROXY_HOLDOUT_MIN_CONVERSATIONS,
	type ProxyHoldoutArm,
	type ProxyHoldoutConversation,
	type ProxyHoldoutUsage,
} from '../../../shared/local-models/token-proxy-holdout';
import { formatCost } from '../../../shared/formatters';
import { resolveModelPricing } from '../../../shared/modelPricing';

const OPUS = 'claude-opus-5-6';

/** `count` conversations whose uncached input spreads evenly 20% around `mean`. */
function sample(
	arm: ProxyHoldoutArm,
	mean: number,
	count = PROXY_HOLDOUT_MIN_CONVERSATIONS,
	requests = 10,
	model: string | null = OPUS
): ProxyHoldoutConversation[] {
	return Array.from({ length: count }, (_, i) => ({
		arm,
		usage: [
			{
				model,
				requests,
				inputTokens: mean * (0.8 + (0.4 * i) / Math.max(1, count - 1)),
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				cacheWrite1hTokens: 0,
				outputTokens: 0,
			},
		],
	}));
}

function compare(...conversations: ProxyHoldoutConversation[][]) {
	const all = conversations.flat();
	const enrolled = (arm: ProxyHoldoutArm) => all.filter((c) => c.arm === arm).length;
	return compareProxyHoldout({
		route: 'anthropic',
		mode: 'compress',
		enrolled: { compressed: enrolled('compressed'), 'held-out': enrolled('held-out') },
		conversations: all,
	});
}

describe('holdoutUsageCost', () => {
	const usage: ProxyHoldoutUsage = {
		model: null,
		requests: 1,
		inputTokens: 100,
		cacheReadTokens: 1_000,
		cacheWriteTokens: 1_000,
		cacheWrite1hTokens: 600,
		outputTokens: 10,
	};

	it('keeps the fixed ratios for a request that names no model', () => {
		const input = resolveModelPricing(null).INPUT_PER_MILLION / 1e6;
		expect(holdoutUsageCost('anthropic', usage)).toBeCloseTo((100 + 100 + 2_000 + 50) * input, 10);
		expect(holdoutUsageCost('openai', usage)).toBeCloseTo((100 + 100 + 60) * input, 10);
	});

	it('uses the rates of the model, each kind of cache write at its own', () => {
		const rates = resolveModelPricing(OPUS);
		expect(holdoutUsageCost('anthropic', { ...usage, model: OPUS })).toBeCloseTo(
			(100 * rates.INPUT_PER_MILLION +
				1_000 * rates.CACHE_READ_PER_MILLION +
				400 * rates.CACHE_CREATION_PER_MILLION +
				600 * rates.CACHE_CREATION_1H_PER_MILLION! +
				10 * rates.OUTPUT_PER_MILLION) /
				1e6,
			10
		);
	});

	it('does not take the cached tokens of OpenAI out of the input a second time', () => {
		const model = 'gpt-6.2-sol';
		const rates = resolveModelPricing(model);
		expect(rates.CACHE_READ_SUBSET_OF_INPUT).toBe(true);
		const read = { ...usage, model, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 0 };
		expect(holdoutUsageCost('openai', read)).toBeCloseTo(
			(100 * rates.INPUT_PER_MILLION + 1_000 * rates.CACHE_READ_PER_MILLION) / 1e6,
			10
		);
	});
});

describe('compareProxyHoldout', () => {
	it('gives no change until both arms are large enough, however far apart they are', () => {
		const result = compare(
			sample('compressed', 50, PROXY_HOLDOUT_MIN_CONVERSATIONS - 1),
			sample('held-out', 100)
		);

		expect(result).toMatchObject({ verdict: 'collecting', change: null });
		expect(describeHoldoutVerdict(result)).toBe(
			'Collecting: 199 shortened and 200 held-out conversations so far, 200 of each needed.'
		);
	});

	it('calls a clear difference by its direction', () => {
		const cheaper = compare(sample('compressed', 80), sample('held-out', 100));
		expect(cheaper.verdict).toBe('cheaper');
		expect(cheaper.change!.estimate).toBeCloseTo(-0.2);
		expect(cheaper.change!.low).toBeLessThan(-0.2);
		expect(cheaper.change!.high).toBeLessThan(0);
		expect(describeHoldoutVerdict(cheaper)).toMatch(/^Shortening pays: .*20\.0% less/);

		const dearer = compare(sample('compressed', 120), sample('held-out', 100));
		expect(dearer.verdict).toBe('dearer');
		expect(describeHoldoutVerdict(dearer)).toMatch(/^Shortening costs more than it saves/);
	});

	it('does not call a difference the spread can explain', () => {
		const result = compare(sample('compressed', 99.5), sample('held-out', 100));

		expect(result.verdict).toBe('no-clear-difference');
		expect(result.change!.low).toBeLessThan(0);
		expect(result.change!.high).toBeGreaterThan(0);
	});

	it('counts the extra requests of a shortened conversation against it', () => {
		// Each request is cheaper, and the work takes twice as many of them.
		const result = compare(
			sample('compressed', 160, PROXY_HOLDOUT_MIN_CONVERSATIONS, 20),
			sample('held-out', 100, PROXY_HOLDOUT_MIN_CONVERSATIONS, 10)
		);

		expect(result.arms.compressed.costPerRequestUsd).toBeLessThan(
			result.arms['held-out'].costPerRequestUsd!
		);
		expect(result.verdict).toBe('dearer');
	});

	it('stays finite for an arm with nothing in it, and for conversations that cost nothing', () => {
		expect(compare([], [])).toMatchObject({
			verdict: 'collecting',
			arms: { compressed: { meanCostUsd: null, costPerRequestUsd: null } },
		});
		expect(compare(sample('compressed', 0), sample('held-out', 0)).change).toBeNull();
	});
});

describe('describeHoldoutResult', () => {
	it('gives the answer first, then the sample of each arm', () => {
		const lines = describeHoldoutResult(
			compare(sample('compressed', 80_000, 1), sample('held-out', 100_000, 1))
		);

		expect(lines.map((line) => line.label)).toEqual(['Result', 'Shortened', 'Held out']);
		expect(lines[1].text).toContain('1 of 1 conversation compared');
		// The first of a spread is 20% below its mean: 64,000 input tokens.
		const cost = (64_000 * resolveModelPricing(OPUS).INPUT_PER_MILLION) / 1e6;
		expect(lines[1].text).toContain(
			`${formatCost(cost)} each at list price (10.0 requests at ${formatCost(cost / 10)})`
		);
	});

	it('says how many requests no model prices, and only when there are some', () => {
		const lines = describeHoldoutResult(
			compare(
				sample('compressed', 80_000, 1, 4, null),
				sample('compressed', 80_000, 1, 6),
				sample('held-out', 100_000, 1, 2, null)
			)
		);

		expect(lines.at(-1)).toEqual({
			label: 'No model',
			text: '6 of 12 compared requests, recorded without a model and priced by fixed ratios',
		});
	});
});
