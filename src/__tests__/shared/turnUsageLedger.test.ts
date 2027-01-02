/**
 * Tests for the per-turn token ledger.
 *
 * The bug this module exists to prevent is silent and expensive: writing an
 * agent's running lifetime usage into a per-turn row inflates every cost figure
 * downstream. These cases pin the properties that keep the recorded value a
 * true delta - accumulate within a turn, isolate between concurrent turns, and
 * report nothing rather than zero when a provider is silent.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
	recordTurnUsage,
	drainTurnUsage,
	turnUsageStatsFields,
	usageStatsToTurnFields,
	getTurnUsageLedgerSize,
	resetTurnUsageLedgerForTests,
} from '../../shared/turnUsageLedger';
import type { UsageCost, UsageStats } from '../../shared/types';

function usage(overrides: Partial<UsageStats> = {}): UsageStats {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		totalCostUsd: 0,
		contextWindow: 200000,
		...overrides,
	};
}

describe('turnUsageLedger', () => {
	beforeEach(() => {
		resetTurnUsageLedgerForTests();
	});

	it('accumulates multiple usage events within one turn', () => {
		recordTurnUsage('s1-ai-tab1', usage({ inputTokens: 100, outputTokens: 20, totalCostUsd: 0.1 }));
		recordTurnUsage('s1-ai-tab1', usage({ inputTokens: 50, outputTokens: 30, totalCostUsd: 0.05 }));

		const drained = drainTurnUsage('s1-ai-tab1');

		expect(drained).toEqual({
			inputTokens: 150,
			outputTokens: 50,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			costUsd: expect.closeTo(0.15) as unknown as number,
			events: 2,
		});
	});

	it('maps cache fields onto the stats column names', () => {
		recordTurnUsage(
			's1-ai-tab1',
			usage({ cacheReadInputTokens: 900, cacheCreationInputTokens: 400 })
		);

		const drained = drainTurnUsage('s1-ai-tab1');

		expect(drained?.cacheReadTokens).toBe(900);
		expect(drained?.cacheCreationTokens).toBe(400);
	});

	it('keeps concurrent turns on the same agent separate', () => {
		// A forced-parallel turn is a different process on the same tab. Keying
		// by the agent id instead of the raw process id would hand one turn's
		// tokens to whichever finished first.
		recordTurnUsage('s1-ai-tab1', usage({ outputTokens: 10 }));
		recordTurnUsage('s1-ai-tab1-fp-1700000000', usage({ outputTokens: 999 }));

		expect(drainTurnUsage('s1-ai-tab1')?.outputTokens).toBe(10);
		expect(drainTurnUsage('s1-ai-tab1-fp-1700000000')?.outputTokens).toBe(999);
	});

	it('drains once - a second drain reports nothing', () => {
		// Draining has to clear, or the next turn on the same tab would inherit
		// this turn's tokens and double-count them.
		recordTurnUsage('s1-ai-tab1', usage({ outputTokens: 10 }));

		expect(drainTurnUsage('s1-ai-tab1')).not.toBeNull();
		expect(drainTurnUsage('s1-ai-tab1')).toBeNull();
	});

	it('starts a fresh total after a drain', () => {
		recordTurnUsage('s1-ai-tab1', usage({ outputTokens: 10 }));
		drainTurnUsage('s1-ai-tab1');
		recordTurnUsage('s1-ai-tab1', usage({ outputTokens: 7 }));

		expect(drainTurnUsage('s1-ai-tab1')?.outputTokens).toBe(7);
	});

	it('reports null for a turn that never produced a usage event', () => {
		expect(drainTurnUsage('never-seen')).toBeNull();
	});

	it('bounds the ledger so undrained turns cannot leak forever', () => {
		for (let i = 0; i < 600; i++) {
			recordTurnUsage(`orphan-${i}`, usage({ outputTokens: 1 }));
		}

		expect(getTurnUsageLedgerSize()).toBeLessThanOrEqual(500);
		// The oldest insertions are the ones evicted.
		expect(drainTurnUsage('orphan-0')).toBeNull();
		expect(drainTurnUsage('orphan-599')).not.toBeNull();
	});

	describe('turnUsageStatsFields', () => {
		it('returns an empty object for a turn with no usage, leaving columns NULL', () => {
			expect(turnUsageStatsFields(null)).toEqual({});
		});

		it('shapes a drained turn into recordQuery fields', () => {
			recordTurnUsage(
				's1-ai-tab1',
				usage({
					inputTokens: 5,
					outputTokens: 6,
					cacheReadInputTokens: 7,
					cacheCreationInputTokens: 8,
					totalCostUsd: 0.09,
				})
			);

			expect(turnUsageStatsFields(drainTurnUsage('s1-ai-tab1'))).toEqual({
				inputTokens: 5,
				outputTokens: 6,
				cacheReadTokens: 7,
				cacheCreationTokens: 8,
				costUsd: 0.09,
			});
		});

		it('reports a genuine zero-token turn as zeros, not as absent', () => {
			// A provider that reported usage of zero is different from one that
			// reported nothing; only the latter should leave the columns NULL.
			recordTurnUsage('s1-ai-tab1', usage());

			expect(turnUsageStatsFields(drainTurnUsage('s1-ai-tab1'))).toEqual({
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheCreationTokens: 0,
				costUsd: 0,
			});
		});
	});

	describe('usageStatsToTurnFields', () => {
		it('returns an empty object when the Auto Run task reported no usage', () => {
			expect(usageStatsToTurnFields(undefined)).toEqual({});
		});

		it('converts a per-task UsageStats to the same field names', () => {
			expect(
				usageStatsToTurnFields(
					usage({
						inputTokens: 11,
						outputTokens: 22,
						cacheReadInputTokens: 33,
						cacheCreationInputTokens: 44,
						totalCostUsd: 0.55,
					})
				)
			).toEqual({
				inputTokens: 11,
				outputTokens: 22,
				cacheReadTokens: 33,
				cacheCreationTokens: 44,
				costUsd: 0.55,
			});
		});

		// A Grok turn whose accounting says the charge is not
		// known reaches the row as NULL. `totalCostUsd` is then only a display 0,
		// and writing it would count the turn as free on the dashboard.
		const grokTurn = (cost: UsageCost, totalCostUsd: number): UsageStats =>
			usage({
				inputTokens: 10,
				outputTokens: 5,
				totalCostUsd,
				accounting: {
					source: 'runtime-stream',
					providerId: 'grok',
					route: 'native-headless',
					scope: 'turn',
					reporting: 'delta',
					cacheReadCounting: 'beside-input',
					cacheCreationCounting: 'beside-input',
					completeness: cost.status === 'exact' ? 'complete' : 'partial',
					cost,
					childInclusion: 'excluded',
					childCompleteness: 'complete',
				},
			});
		const tokens = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0 };

		it('keeps the figure of a priced Grok turn', () => {
			expect(usageStatsToTurnFields(grokTurn({ status: 'exact', costUsd: 0.25 }, 0.25))).toEqual({
				...tokens,
				costUsd: 0.25,
			});
		});

		it('keeps an exact zero a zero (the provider said the turn was free)', () => {
			expect(usageStatsToTurnFields(grokTurn({ status: 'exact', costUsd: 0 }, 0))).toEqual({
				...tokens,
				costUsd: 0,
			});
		});

		it('omits costUsd for an unknown Grok charge, so the row stores NULL and not $0', () => {
			const fields = usageStatsToTurnFields(grokTurn({ status: 'unknown' }, 0));
			expect(fields).toEqual(tokens);
			expect('costUsd' in fields).toBe(false);
		});

		it('omits costUsd for a partial charge that carries no figure, and keeps a partial figure', () => {
			const none = usageStatsToTurnFields(grokTurn({ status: 'partial' }, 0));
			expect(none).toEqual(tokens);
			expect('costUsd' in none).toBe(false);
			expect(
				usageStatsToTurnFields(grokTurn({ status: 'partial', costUsd: 0.001 }, 0.001))
			).toEqual({ ...tokens, costUsd: 0.001 });
		});
	});

	describe('an agent that sends no token counts', () => {
		const report = (reported: boolean, over: Partial<UsageStats> = {}) =>
			usage({
				...over,
				accounting: {
					source: 'runtime-stream',
					scope: 'response',
					reporting: 'delta',
					cacheReadCounting: 'unknown',
					cacheCreationCounting: 'unknown',
					completeness: 'unknown',
					childInclusion: 'unknown',
					childCompleteness: 'unknown',
					cost: { status: 'unknown' },
					...(reported ? {} : { tokensReported: false as const }),
				},
			});

		it('leaves every column empty, so the row does not say zero', () => {
			recordTurnUsage('s1-ai-tab1', report(false));
			recordTurnUsage('s1-ai-tab1', report(false));
			expect(turnUsageStatsFields(drainTurnUsage('s1-ai-tab1'))).toEqual({});
			expect(usageStatsToTurnFields(report(false))).toEqual({});
		});

		it.each([
			['before', [false, true]],
			['after', [true, false]],
		])('keeps the counts when a report without them comes %s', (_when, order) => {
			for (const reported of order) {
				recordTurnUsage('s1-ai-tab1', report(reported, { inputTokens: reported ? 7 : 0 }));
			}
			expect(turnUsageStatsFields(drainTurnUsage('s1-ai-tab1'))).toMatchObject({ inputTokens: 7 });
		});
	});
});
