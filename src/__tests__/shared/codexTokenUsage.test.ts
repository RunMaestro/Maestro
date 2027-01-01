/**
 * Tests for CodexTokenCounts: the accumulator that keeps Codex's cumulative
 * `total_token_usage` from being summed into a quadratic overcount.
 */

import { describe, it, expect } from 'vitest';
import { CodexTokenCounts, splitCodexInput } from '../../shared/codexTokenUsage';

/** One `token_count` event's `info`, in the shape Codex writes it. */
function info(
	total: { input: number; cached: number; output: number; reasoning?: number },
	last?: { input: number; cached: number; output: number; reasoning?: number }
) {
	const shape = (u: { input: number; cached: number; output: number; reasoning?: number }) => ({
		input_tokens: u.input,
		cached_input_tokens: u.cached,
		output_tokens: u.output,
		reasoning_output_tokens: u.reasoning ?? 0,
	});
	return {
		total_token_usage: shape(total),
		...(last ? { last_token_usage: shape(last) } : {}),
	};
}

describe('splitCodexInput', () => {
	it.each([
		['takes the writes out and leaves the reads in', [100, 40, 50], [50, 40, 50]],
		[
			'leaves a record from a Codex that reports no writes as it is',
			[100, 40, undefined],
			[100, 40, 0],
		],
		['caps the writes at the input that was not read from the cache', [100, 40, 90], [40, 40, 60]],
		['never returns negative writes', [100, 140, 50], [100, 140, 0]],
	])('%s', (_name, [input, cached, writes], [inputTokens, cachedTokens, cacheWriteTokens]) => {
		expect(
			splitCodexInput({
				input_tokens: input,
				cached_input_tokens: cached,
				cache_write_input_tokens: writes,
			})
		).toEqual({ inputTokens, cachedTokens, cacheWriteTokens });
	});
});

describe('CodexTokenCounts', () => {
	it('starts empty', () => {
		const counts = new CodexTokenCounts();
		expect(counts.isEmpty).toBe(true);
		expect(counts.inputTokens).toBe(0);
	});

	it('sums last_token_usage rather than the cumulative total', () => {
		const counts = new CodexTokenCounts();
		// Three turns of 100 input each. Summing total_token_usage would give 600.
		counts.addTokenCountEvent(
			info({ input: 100, cached: 50, output: 10 }, { input: 100, cached: 50, output: 10 })
		);
		counts.addTokenCountEvent(
			info({ input: 200, cached: 120, output: 20 }, { input: 100, cached: 70, output: 10 })
		);
		counts.addTokenCountEvent(
			info({ input: 300, cached: 190, output: 30 }, { input: 100, cached: 70, output: 10 })
		);
		expect(counts.inputTokens).toBe(300);
		expect(counts.outputTokens).toBe(30);
		expect(counts.cachedTokens).toBe(190);
		expect(counts.isEmpty).toBe(false);
	});

	it('falls back to the cumulative delta when last_token_usage is absent', () => {
		const counts = new CodexTokenCounts();
		counts.addTokenCountEvent(info({ input: 100, cached: 50, output: 10 }));
		counts.addTokenCountEvent(info({ input: 250, cached: 120, output: 25 }));
		expect(counts.inputTokens).toBe(250);
		expect(counts.outputTokens).toBe(25);
		expect(counts.cachedTokens).toBe(120);
	});

	it('treats a total that moves backwards as a restarted counter', () => {
		const counts = new CodexTokenCounts();
		counts.addTokenCountEvent(info({ input: 500, cached: 400, output: 50 }));
		// Resume: Codex starts a fresh running total rather than continuing.
		counts.addTokenCountEvent(info({ input: 80, cached: 60, output: 5 }));
		counts.addTokenCountEvent(info({ input: 160, cached: 130, output: 12 }));
		expect(counts.inputTokens).toBe(500 + 160);
		expect(counts.outputTokens).toBe(50 + 12);
	});

	it('counts reasoning tokens once, as the subset of output Codex reports them as', () => {
		// Real rollouts: total_tokens === input_tokens + output_tokens even when
		// reasoning_output_tokens > 0, so reasoning is already inside output.
		const counts = new CodexTokenCounts();
		counts.addTokenCountEvent(
			info(
				{ input: 10, cached: 0, output: 4, reasoning: 3 },
				{ input: 10, cached: 0, output: 4, reasoning: 3 }
			)
		);
		expect(counts.outputTokens).toBe(4);

		const turns = new CodexTokenCounts();
		turns.addTurn({ input_tokens: 10, output_tokens: 4, reasoning_output_tokens: 3 });
		expect(turns.outputTokens).toBe(4);
	});

	it('keeps reasoning out of the output delta when last_token_usage is absent', () => {
		const counts = new CodexTokenCounts();
		counts.addTokenCountEvent(info({ input: 100, cached: 0, output: 10, reasoning: 6 }));
		counts.addTokenCountEvent(info({ input: 250, cached: 0, output: 25, reasoning: 15 }));
		expect(counts.outputTokens).toBe(25);
	});

	it('skips a repeated token_count whose total did not change (a rate-limit update)', () => {
		const counts = new CodexTokenCounts();
		const turn = info(
			{ input: 100, cached: 50, output: 10, reasoning: 4 },
			{ input: 100, cached: 50, output: 10, reasoning: 4 }
		);
		counts.addTokenCountEvent(turn);
		// Codex writes the event again with the same totals and the same
		// last_token_usage when only its rate limits change.
		counts.addTokenCountEvent(structuredClone(turn));
		counts.addTokenCountEvent(
			info(
				{ input: 220, cached: 120, output: 22, reasoning: 9 },
				{ input: 120, cached: 70, output: 12, reasoning: 5 }
			)
		);
		expect(counts.inputTokens).toBe(220);
		expect(counts.outputTokens).toBe(22);
		expect(counts.cachedTokens).toBe(120);
	});

	it('sums turn.completed usage, which is already per-turn', () => {
		const counts = new CodexTokenCounts();
		counts.addTurn({ input_tokens: 100, output_tokens: 10, cached_input_tokens: 40 });
		counts.addTurn({ input_tokens: 120, output_tokens: 12, cached_input_tokens: 90 });
		expect(counts.inputTokens).toBe(220);
		expect(counts.outputTokens).toBe(22);
		expect(counts.cachedTokens).toBe(130);
	});

	it('ignores null info and null usage', () => {
		const counts = new CodexTokenCounts();
		counts.addTokenCountEvent(null);
		counts.addTokenCountEvent({ total_token_usage: null, last_token_usage: null });
		counts.addTurn(undefined);
		expect(counts.isEmpty).toBe(true);
	});

	it('keeps the cumulative baseline current across a mixed event stream', () => {
		const counts = new CodexTokenCounts();
		// Turn 1 reports both shapes, turn 2 only the cumulative one.
		counts.addTokenCountEvent(
			info({ input: 100, cached: 50, output: 10 }, { input: 100, cached: 50, output: 10 })
		);
		counts.addTokenCountEvent(info({ input: 250, cached: 120, output: 25 }));
		expect(counts.inputTokens).toBe(250);
		expect(counts.cachedTokens).toBe(120);
	});

	describe('cache writes', () => {
		const usage = (input: number, cached: number, writes: number) => ({
			input_tokens: input,
			cached_input_tokens: cached,
			cache_write_input_tokens: writes,
			output_tokens: 10,
		});
		const FIRST = usage(100, 0, 90);
		const SECOND = usage(400, 90, 250);

		it.each([
			[
				'turn.completed',
				(c: CodexTokenCounts) =>
					[usage(100, 0, 90), usage(300, 90, 160)].forEach((u) => c.addTurn(u)),
			],
			[
				'last_token_usage',
				(c: CodexTokenCounts) => {
					c.addTokenCountEvent({ total_token_usage: FIRST, last_token_usage: FIRST });
					c.addTokenCountEvent({
						total_token_usage: SECOND,
						last_token_usage: usage(300, 90, 160),
					});
				},
			],
			[
				'the growth of total_token_usage',
				(c: CodexTokenCounts) => {
					c.addTokenCountEvent({ total_token_usage: FIRST });
					c.addTokenCountEvent({ total_token_usage: SECOND });
				},
			],
		])('counts them beside the input, from %s', (_source, add) => {
			const counts = new CodexTokenCounts();
			add(counts);
			expect(counts.cacheWriteTokens).toBe(250);
			expect(counts.cachedTokens).toBe(90);
			expect(counts.inputTokens).toBe(150);
		});

		it('counts an event whose total moved only in its writes', () => {
			const counts = new CodexTokenCounts();
			counts.addTokenCountEvent({ total_token_usage: usage(100, 0, 0) });
			counts.addTokenCountEvent({ total_token_usage: usage(100, 0, 60) });
			expect(counts.cacheWriteTokens).toBe(60);
			expect(counts.inputTokens).toBe(40);
		});
	});
});
