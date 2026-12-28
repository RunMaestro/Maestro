/**
 * Claude Code's own usage counters: a model's lifetime split spread over its days
 * by their input plus output, copies of one history never summed, and only the
 * excess over the conversations already counted kept as an estimate.
 */

import { describe, expect, it } from 'vitest';
import {
	claudeCounterFileDays,
	estimateFromClaudeCounters,
	mergeClaudeCounterDays,
} from '../../../../main/stats/lifetime-usage/claude-usage-counters';
import type { CachedSessionStats, ClaudeCounterDay } from '../../../../main/utils/statsCache';

function counterFile(over: Record<string, unknown> = {}) {
	return {
		version: 2,
		lastComputedDate: '2026-02-16',
		modelUsage: {
			'claude-opus-4-5-20251101': {
				inputTokens: 1_000,
				outputTokens: 4_000,
				cacheReadInputTokens: 100_000,
				cacheCreationInputTokens: 10_000,
				costUSD: 0,
			},
		},
		dailyModelTokens: [
			{ date: '2025-12-03', tokensByModel: { 'claude-opus-4-5-20251101': 1 } },
			{ date: '2025-12-04', tokensByModel: { 'claude-opus-4-5-20251101': 3 } },
		],
		dailyActivity: [{ date: '2025-12-04', messageCount: 50, sessionCount: 7 }],
		...over,
	};
}

function day(inputTokens: number, sessions = 0): ClaudeCounterDay {
	return {
		byModel: [
			{
				model: 'claude-sonnet-4-6',
				inputTokens,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheCreationTokens: 0,
				cacheCreation1hTokens: 0,
			},
		],
		sessions,
	};
}

function session(inputTokens: number, at: Date): { entry: CachedSessionStats; costUsd: number } {
	return {
		entry: {
			messages: 1,
			inputTokens,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			cachedInputTokens: 0,
			sizeBytes: 1,
			fileMtimeMs: at.getTime(),
		},
		costUsd: (inputTokens / 1_000_000) * 3,
	};
}

describe('claudeCounterFileDays', () => {
	it("spreads each model's lifetime split over its days by their input plus output", () => {
		const { days, undatedModels } = claudeCounterFileDays(counterFile());
		expect(undatedModels).toEqual([]);
		expect(days['2025-12-03']).toEqual({
			sessions: 0,
			byModel: [
				{
					model: 'claude-opus-4-5-20251101',
					inputTokens: 250,
					outputTokens: 1_000,
					cacheReadTokens: 25_000,
					cacheCreationTokens: 2_500,
					// The file names no 1-hour writes.
					cacheCreation1hTokens: 0,
				},
			],
		});
		expect(days['2025-12-04']).toMatchObject({
			sessions: 7,
			byModel: [expect.objectContaining({ inputTokens: 750, cacheReadTokens: 75_000 })],
		});
	});

	it('leaves out a model it cannot place on any day, and names it', () => {
		const file = counterFile();
		(file.modelUsage as Record<string, unknown>)['claude-haiku-4-5'] = {
			inputTokens: 5,
			outputTokens: 5,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
		};
		expect(claudeCounterFileDays(file).undatedModels).toEqual(['claude-haiku-4-5']);
	});

	it('reads nothing from a file of another shape', () => {
		expect(claudeCounterFileDays({ version: 9, dailyModelTokens: 'x' }).days).toEqual({});
		expect(claudeCounterFileDays(null).days).toEqual({});
	});
});

describe('mergeClaudeCounterDays', () => {
	it('keeps the larger reading of each day, never the sum of two copies', () => {
		const kept: Record<string, ClaudeCounterDay> = { a: day(100, 3), b: day(500, 1) };
		const changed = mergeClaudeCounterDays(kept, { a: day(200, 2), b: day(400, 4), c: day(7) });
		expect(changed).toBe(true);
		expect(kept.a).toEqual(day(200, 3));
		expect(kept.b).toEqual(day(500, 4));
		expect(kept.c).toEqual(day(7));
		expect(mergeClaudeCounterDays(kept, { a: day(200, 3) })).toBe(false);
	});
});

describe('estimateFromClaudeCounters', () => {
	it('adds, per month, only what the counters hold above the conversations of the same days', () => {
		const estimate = estimateFromClaudeCounters(
			{ '2026-01-10': day(1_000_000, 2), '2026-02-10': day(2_000_000, 3) },
			[
				// Before the first counted day and after the last: not held against them,
				// though their months are counted months.
				session(1_500_000, new Date(2026, 0, 5)),
				session(9_000_000, new Date(2025, 11, 20)),
				session(9_000_000, new Date(2026, 1, 11)),
			]
		);
		expect(estimate).toEqual({
			sessions: 5,
			inputTokens: 3_000_000,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			costUsd: expect.closeTo(9, 10),
		});
	});

	it('holds a month at the larger of the two, field by field', () => {
		const estimate = estimateFromClaudeCounters({ '2026-01-10': day(1_000_000, 2) }, [
			session(1_500_000, new Date(2026, 0, 10, 12)),
		]);
		expect(estimate).toMatchObject({ sessions: 1, inputTokens: 0, costUsd: 0 });
	});

	it('leaves out the days before the first use, and is null when none is left', () => {
		const firstUsedMs = new Date(2026, 1, 1).getTime();
		expect(
			estimateFromClaudeCounters({ '2026-01-10': day(1_000_000, 2) }, [], firstUsedMs)
		).toBeNull();
		expect(
			estimateFromClaudeCounters(
				{ '2026-01-10': day(1_000_000, 2), '2026-02-10': day(1_000_000, 1) },
				[],
				firstUsedMs
			)
		).toMatchObject({ sessions: 1, inputTokens: 1_000_000 });
	});
});
