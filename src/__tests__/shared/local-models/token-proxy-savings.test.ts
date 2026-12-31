/**
 * The arithmetic of the proxy's net savings: what a token that was not sent is
 * worth, when a cache rewrite is charged to shortening, and what is never guessed.
 */

import { describe, it, expect } from 'vitest';
import {
	sumProxyNetSavings,
	type ProxySavingsRequest,
} from '../../../shared/local-models/token-proxy-savings';
import { resolveModelPricing } from '../../../shared/modelPricing';

const OPUS = 'claude-opus-5-6';
const price = resolveModelPricing(OPUS);
const READ = price.CACHE_READ_PER_MILLION / 1e6;
const WRITE_1H = price.CACHE_CREATION_1H_PER_MILLION! / 1e6;
const WRITE_5M = price.CACHE_CREATION_PER_MILLION / 1e6;
const MINUTE = 60_000;
const NONE = { requests: 0, tokensNotSent: 0 };

function request(overrides: Partial<ProxySavingsRequest> = {}): ProxySavingsRequest {
	return {
		conversationKey: 'one',
		route: 'anthropic',
		model: OPUS,
		startedAt: 0,
		inputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		cacheWrite1hTokens: null,
		outputTokens: 0,
		tokensNotSent: 0,
		tokensInNewBlocks: 0,
		counted: true,
		...overrides,
	};
}

/** 100,000 tokens in the cache, nothing left out. */
const opening = request({ cacheWriteTokens: 100_000 });

/** One minute later 1,000 tokens are left out, and the cache is read only up to 60,000. */
const rewriting = request({
	startedAt: MINUTE,
	cacheReadTokens: 60_000,
	cacheWriteTokens: 41_000,
	tokensNotSent: 1_000,
	tokensInNewBlocks: 1_000,
});

describe('sumProxyNetSavings', () => {
	it('values a token as a cache write the first time and as a cache read after that', () => {
		const net = sumProxyNetSavings(
			[
				opening,
				request({
					startedAt: MINUTE,
					cacheReadTokens: 100_000,
					cacheWriteTokens: 2_000,
					tokensNotSent: 1_000,
					tokensInNewBlocks: 1_000,
				}),
				request({
					startedAt: 2 * MINUTE,
					cacheReadTokens: 102_000,
					cacheWriteTokens: 500,
					tokensNotSent: 1_000,
				}),
			],
			NONE
		);

		expect(net.firstSendUsd).toBeCloseTo(1_000 * WRITE_1H, 10);
		expect(net.laterReadsUsd).toBeCloseTo(1_000 * READ, 10);
		expect(net).toMatchObject({ rewrites: 0, rewriteCostUsd: 0, measuredRequests: 3 });
		expect(net.netUsd).toBeCloseTo(1_000 * (WRITE_1H + READ), 10);
		expect(net.spendUsd).toBeCloseTo(102_500 * WRITE_1H + 202_000 * READ, 10);
	});

	it('shows a loss as a loss when the rewrite costs more than the text was worth', () => {
		const net = sumProxyNetSavings([opening, rewriting], NONE);

		expect(net).toMatchObject({ rewrites: 1, rewriteTokens: 40_000 });
		expect(net.rewriteCostUsd).toBeCloseTo(40_000 * (WRITE_1H - READ), 10);
		// One cache read saved, and 39,000 other tokens written in place of read.
		expect(net.netUsd).toBeCloseTo(1_000 * READ - 39_000 * (WRITE_1H - READ), 10);
		expect(net.netUsd).toBeLessThan(0);
	});

	it('does not charge a cache that was no longer there', () => {
		const later = (startedAt: number) => ({ ...rewriting, startedAt });
		const shortLived = { ...opening, cacheWrite1hTokens: 0 };

		expect(sumProxyNetSavings([opening, later(59 * MINUTE)], NONE).rewrites).toBe(1);
		expect(sumProxyNetSavings([opening, later(60 * MINUTE)], NONE).rewrites).toBe(0);
		expect(sumProxyNetSavings([shortLived, later(4 * MINUTE)], NONE).rewrites).toBe(1);
		expect(sumProxyNetSavings([shortLived, later(5 * MINUTE)], NONE).rewrites).toBe(0);
	});

	it('does not charge a change of model, a compaction, or a request that shortened nothing new', () => {
		const otherModel = { ...rewriting, model: 'claude-haiku-4-5' };
		const compacted = { ...rewriting, cacheReadTokens: 20_000, cacheWriteTokens: 5_000 };
		const alreadyShort = { ...opening, tokensNotSent: 1_000, tokensInNewBlocks: 1_000 };

		expect(sumProxyNetSavings([opening, otherModel], NONE).rewrites).toBe(0);
		expect(sumProxyNetSavings([opening, compacted], NONE).rewrites).toBe(0);
		expect(sumProxyNetSavings([alreadyShort, rewriting], NONE).rewrites).toBe(0);
	});

	it('does not charge a request that lost the head of the prompt too', () => {
		const nothingRead = { ...rewriting, cacheReadTokens: 0, cacheWriteTokens: 101_000 };

		expect(sumProxyNetSavings([opening, nothingRead], NONE).rewrites).toBe(0);
	});

	it('charges text shortened before in another conversation, which is new to this one', () => {
		const net = sumProxyNetSavings([opening, { ...rewriting, tokensInNewBlocks: 0 }], NONE);

		expect(net.rewrites).toBe(1);
		expect(net.laterReadsUsd).toBe(0);
	});

	it('compares a request with its own thread, not with a subagent that ran in between', () => {
		const subagent = request({ startedAt: 1, cacheReadTokens: 10_000, cacheWriteTokens: 5_000 });
		const intact = { ...rewriting, cacheReadTokens: 100_000, cacheWriteTokens: 1_000 };
		const largerSubagent = { ...subagent, cacheWriteTokens: 140_000 };

		expect(sumProxyNetSavings([opening, subagent, rewriting], NONE).rewriteTokens).toBe(40_000);
		expect(sumProxyNetSavings([opening, largerSubagent, intact], NONE).rewrites).toBe(0);
	});

	it('never takes a side request, which writes no cache, for the turn before', () => {
		const cut = { tokensNotSent: 12_000, tokensInNewBlocks: 12_000 };
		const main = request({ cacheWriteTokens: 317_000 });
		const side = request({ startedAt: 1, inputTokens: 12_000, cacheReadTokens: 317_000 });
		const next = request({
			...cut,
			startedAt: MINUTE,
			cacheReadTokens: 317_000,
			cacheWriteTokens: 4_000,
		});
		// As long as the first side request before the cut, and it reads less than that one.
		const laterSide = request({
			...cut,
			startedAt: MINUTE + 1,
			inputTokens: 10_000,
			cacheReadTokens: 307_000,
		});

		const net = sumProxyNetSavings([main, side, next, laterSide], NONE);

		expect(net).toMatchObject({ rewrites: 0, measuredRequests: 4 });
	});

	it('lets a side request renew the cache it read', () => {
		const main = { ...opening, cacheWrite1hTokens: 0 };
		const side = request({ startedAt: 4 * MINUTE, cacheReadTokens: 100_000 });
		const later = { ...rewriting, startedAt: 8 * MINUTE };

		expect(sumProxyNetSavings([main, side, later], NONE).rewrites).toBe(1);
		expect(sumProxyNetSavings([main, later], NONE).rewrites).toBe(0);
	});

	it('never carries a cache from one conversation into the next', () => {
		const net = sumProxyNetSavings([opening, { ...rewriting, conversationKey: 'two' }], NONE);

		expect(net.rewrites).toBe(0);
	});

	it('prices a request without a model by the fixed ratios and counts it', () => {
		const net = sumProxyNetSavings(
			[
				{ ...opening, model: null },
				{ ...rewriting, model: null },
			],
			NONE
		);

		const input = resolveModelPricing(null).INPUT_PER_MILLION / 1e6;
		expect(net).toMatchObject({ unpricedRequests: 2, rewrites: 1 });
		expect(net.rewriteCostUsd).toBeCloseTo(40_000 * (2 - 0.1) * input, 10);
	});

	it('uses the 5-minute price for a write that was one', () => {
		const net = sumProxyNetSavings([{ ...rewriting, cacheWrite1hTokens: 0 }], NONE);

		expect(net.firstSendUsd).toBeCloseTo(1_000 * WRITE_5M, 10);
	});

	it('reads the whole prompt as cached where the provider names no write, less its rounding', () => {
		const model = 'gpt-6.2-sol';
		const first = request({ route: 'openai', model, inputTokens: 50_000 });
		const second = (cacheReadTokens: number) => ({
			...first,
			startedAt: MINUTE,
			inputTokens: 52_000 - cacheReadTokens,
			cacheReadTokens,
			tokensNotSent: 1_000,
			tokensInNewBlocks: 1_000,
		});
		const { INPUT_PER_MILLION, CACHE_READ_PER_MILLION } = resolveModelPricing(model);

		expect(sumProxyNetSavings([first, second(49_920)], NONE).rewrites).toBe(0);
		const net = sumProxyNetSavings([first, second(20_000)], NONE);
		expect(net.rewriteCostUsd).toBeCloseTo(
			(30_000 * (INPUT_PER_MILLION - CACHE_READ_PER_MILLION)) / 1e6,
			10
		);
		expect(net.firstSendUsd).toBeCloseTo((1_000 * INPUT_PER_MILLION) / 1e6, 10);
	});

	it('takes a request before the range as a predecessor and never counts it', () => {
		const net = sumProxyNetSavings([{ ...opening, counted: false }, rewriting], NONE);

		expect(net).toMatchObject({ measuredRequests: 1, rewrites: 1 });
	});

	it('states no net when nothing was measured, and passes on what was not', () => {
		const notMeasured = { requests: 7, tokensNotSent: 9_000 };

		expect(sumProxyNetSavings([], notMeasured)).toMatchObject({ netUsd: null, notMeasured });
	});
});
