/**
 * Lifetime totals: one conversation counted once wherever it was seen, at its
 * larger reading, with Codex priced on fresh input and nothing from before the
 * first use of Maestro.
 */

import { describe, expect, it } from 'vitest';
import {
	collectLifetimeConversations,
	isLegacyCodexEntry,
	mergeObservedSessions,
	scannedConversationId,
	sumConversationTokens,
	summarizeLifetimeUsage,
	upgradeLegacyCodexEntry,
} from '../../../../main/stats/lifetime-usage/lifetime-summary';
import type {
	CachedSessionStats,
	ClaudeCounterDay,
	GlobalStatsCache,
	ObservedSessionStats,
} from '../../../../main/utils/statsCache';
import {
	GLOBAL_STATS_CACHE_VERSION,
	GLOBAL_STATS_DERIVATION_VERSIONS,
	isDerivationStale,
} from '../../../../main/utils/statsCache';
import { priceModelSplits, type ModelTokenSplit } from '../../../../shared/modelPricing';

const ID = '0b6a6c7e-1111-4222-8333-944455556666';
const OTHER = '1c7b7d8f-2222-4333-8444-a55566667777';
const THIRD = '2d8c8e90-3333-4444-8555-b66677778888';

function entry(over: Partial<CachedSessionStats> = {}): CachedSessionStats {
	return {
		messages: 2,
		inputTokens: 100,
		outputTokens: 10,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		cachedInputTokens: 0,
		sizeBytes: 1,
		costUsd: 1,
		fileMtimeMs: Date.UTC(2026, 5, 1),
		...over,
	};
}

function observed(over: Partial<ObservedSessionStats> = {}): ObservedSessionStats {
	return {
		provider: 'claude-code',
		sessionId: ID,
		origin: 'remote',
		remoteId: 'box',
		projectPath: '/work',
		accountKey: 'default',
		inputTokens: 100,
		outputTokens: 10,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: 1,
		lastActiveMs: Date.UTC(2026, 5, 1),
		observedAt: Date.UTC(2026, 5, 2),
		...over,
	};
}

function cache(over: Partial<GlobalStatsCache> = {}): GlobalStatsCache {
	return { version: 9, lastUpdated: 0, providers: {}, ...over };
}

/** 1M Sonnet 4.6 input: $3 at today's table. */
function sonnetSplit(inputTokens = 1_000_000): ModelTokenSplit {
	return {
		model: 'claude-sonnet-4-6',
		inputTokens,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		cacheCreation1hTokens: 0,
	};
}

function counterDay(inputTokens: number, sessions: number): ClaudeCounterDay {
	return { byModel: [sonnetSplit(inputTokens)], sessions };
}

describe('scannedConversationId', () => {
	it('reduces Claude and Codex keys to their session UUID, so a copy in another pool is one conversation', () => {
		expect(scannedConversationId('claude-code', `-Users-a/${ID}`)).toBe(
			scannedConversationId('claude-code', `-Users-b/${ID.toUpperCase()}`)
		);
		expect(scannedConversationId('codex', `2026/10/11/rollout-2026-10-11T10-00-00-${ID}`)).toBe(
			`codex\u0000${ID}`
		);
	});

	it('keeps a name that is not a session UUID scoped by its whole key', () => {
		expect(scannedConversationId('claude-code', '-Users-a/s0')).not.toBe(
			scannedConversationId('claude-code', '-Users-b/s0')
		);
	});
});

describe('sumConversationTokens', () => {
	it('totals only the named conversations, each once at its larger reading, per provider', () => {
		const totals = sumConversationTokens(
			cache({
				providers: {
					'claude-code': {
						sessions: {
							[`-Users-a/${ID}`]: entry({ costUsd: 2 }),
							[`-Users-a/${OTHER}`]: entry({ inputTokens: 9_000 }),
						},
					},
					codex: {
						sessions: {
							[`2026/10/11/rollout-2026-10-11T10-00-00-${THIRD}`]: entry({
								cacheReadTokens: 40,
								derivedVersion: 9,
							}),
						},
					},
				},
				// The same conversation, seen further along by the dashboard.
				observed: { seen: observed({ outputTokens: 25, costUsd: 3 }) },
			}),
			new Set([ID, THIRD])
		);

		expect(totals).toEqual([
			expect.objectContaining({
				agentType: 'claude-code',
				inputTokens: 100,
				outputTokens: 25,
				costUsd: 3,
			}),
			expect.objectContaining({ agentType: 'codex', inputTokens: 100, cacheReadTokens: 40 }),
		]);
	});
});

describe('summarizeLifetimeUsage', () => {
	it('counts one conversation once across pools and the dashboard, at the larger reading', () => {
		const stats = summarizeLifetimeUsage(
			cache({
				providers: {
					'claude-code': {
						sessions: {
							[`-Users-a/${ID}`]: entry({ costUsd: 2 }),
							[`-Users-b/${ID}`]: entry({ costUsd: 3, archived: true }),
							[`-Users-a/${OTHER}`]: entry({ costUsd: 4 }),
						},
					},
				},
				observed: {
					seen: observed({ origin: 'local', costUsd: 5, inputTokens: 500 }),
				},
			}),
			{ isComplete: true }
		);

		expect(stats.totalSessions).toBe(2);
		expect(stats.totalCostUsd).toBeCloseTo(9, 10);
		expect(stats.totalInputTokens).toBe(600);
	});

	it('adds conversations kept from other computers under their own source', () => {
		const stats = summarizeLifetimeUsage(
			cache({
				providers: {
					'claude-code': { sessions: { [`-Users-a/${OTHER}`]: entry({ costUsd: 4 }) } },
				},
				observed: { seen: observed({ costUsd: 6 }) },
			}),
			{ isComplete: true }
		);

		expect(stats.totalSessions).toBe(2);
		expect(stats.totalCostUsd).toBeCloseTo(10, 10);
		expect(stats.bySource).toEqual({
			local: { sessions: 1, costUsd: 4 },
			remote: { sessions: 1, costUsd: 6 },
		});
	});

	it('folds the cost adjustment into the total cost only, with no source of its own', () => {
		const counted = cache({
			providers: { 'claude-code': { sessions: { [`-Users-a/${OTHER}`]: entry({ costUsd: 4 }) } } },
		});
		const without = summarizeLifetimeUsage(counted, { isComplete: true });
		const stats = summarizeLifetimeUsage(counted, { isComplete: true, costAdjustmentUsd: 50_000 });

		expect(stats.totalCostUsd).toBeCloseTo(50_004, 10);
		// The by-source breakdown is the counted one: the adjustment is not a source.
		expect(stats.bySource).toEqual({ local: { sessions: 1, costUsd: 4 } });
		expect(stats.bySource).toEqual(without.bySource);
		// Sessions, tokens and the per-provider breakdown are the counted ones.
		expect(stats.totalSessions).toBe(without.totalSessions);
		expect(stats.totalInputTokens).toBe(without.totalInputTokens);
		expect(stats.totalOutputTokens).toBe(without.totalOutputTokens);
		expect(stats.byProvider).toEqual(without.byProvider);
	});

	it('reports a lone cost adjustment in the total, with no by-source breakdown', () => {
		const stats = summarizeLifetimeUsage(cache(), { isComplete: true, costAdjustmentUsd: 50_000 });
		expect(stats.totalCostUsd).toBe(50_000);
		expect(stats.hasCostData).toBe(true);
		expect(stats.bySource).toBeUndefined();
	});

	it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
		'ignores a cost adjustment of %s',
		(costAdjustmentUsd) => {
			const stats = summarizeLifetimeUsage(cache(), { isComplete: true, costAdjustmentUsd });
			expect(stats.totalCostUsd).toBe(0);
			expect(stats.bySource).toBeUndefined();
		}
	);

	it('prices a Codex entry from before per-model pricing, on fresh input', () => {
		const legacy = entry({
			inputTokens: 1_000_000,
			cachedInputTokens: 400_000,
			costUsd: undefined,
		});
		const upgraded = upgradeLegacyCodexEntry(legacy);
		expect(upgraded.inputTokens).toBe(600_000);
		expect(upgraded.cacheReadTokens).toBe(400_000);
		expect(upgraded.costUsd).toBeGreaterThan(0);

		const stats = summarizeLifetimeUsage(
			cache({ version: 7, providers: { codex: { sessions: { [`k/${ID}`]: legacy } } } }),
			{ isComplete: true }
		);
		expect(stats.byProvider.codex).toMatchObject({ inputTokens: 600_000, hasCostData: true });
		expect(stats.byProvider.codex.costUsd).toBeCloseTo(upgraded.costUsd!, 10);
		expect(stats.totalCacheReadTokens).toBe(400_000);
	});

	describe('Codex cache writes', () => {
		// A conversation of 1M tokens, 600K of them cache writes: `writes` is 0 in a
		// reading from before they were split out of the input.
		const reading = (inputTokens: number, writes: number) => {
			const byModel: ModelTokenSplit[] = [
				{
					model: 'gpt-6-sol',
					inputTokens,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheCreationTokens: writes,
					cacheCreation1hTokens: 0,
				},
			];
			return {
				inputTokens,
				outputTokens: 0,
				cacheCreationTokens: writes,
				byModel,
				costUsd: priceModelSplits(byModel),
			};
		};
		const BEFORE = reading(1_000_000, 0);
		const AFTER = reading(400_000, 600_000);
		const scanAndSighting = (
			scanned: Partial<CachedSessionStats>,
			seen: Partial<ObservedSessionStats>
		) =>
			summarizeLifetimeUsage(
				cache({
					providers: { codex: { sessions: { [`k/${ID}`]: entry(scanned) } } },
					observed: { x: observed({ provider: 'codex', ...seen }) },
				}),
				{ isComplete: true }
			);
		const expectCountedOnce = (stats: ReturnType<typeof summarizeLifetimeUsage>) => {
			expect(stats.totalInputTokens).toBe(400_000);
			expect(stats.totalCacheCreationTokens).toBe(600_000);
			expect(stats.totalCostUsd).toBeCloseTo(AFTER.costUsd, 9);
		};

		it('are counted once when a scan and a sighting are from different versions', () => {
			expectCountedOnce(scanAndSighting(AFTER, BEFORE));
			expectCountedOnce(scanAndSighting(BEFORE, AFTER));
		});

		it('are counted once when two sightings are from different versions', () => {
			for (const sightings of [
				[BEFORE, AFTER],
				[AFTER, BEFORE],
			]) {
				const ledger = cache();
				for (const seen of sightings) {
					mergeObservedSessions(ledger, [observed({ provider: 'codex', ...seen })]);
				}
				expectCountedOnce(summarizeLifetimeUsage(ledger, { isComplete: true }));
			}
		});

		it('are priced by the newer reading when the older one has no split', () => {
			expectCountedOnce(scanAndSighting(AFTER, { ...BEFORE, byModel: undefined, costUsd: 99 }));
		});

		it('do not make an archived reading from the version before look like a pre-v8 one', () => {
			const archived = entry({
				inputTokens: 700_000,
				cacheReadTokens: 300_000,
				archived: true,
				derivedVersion: 9,
			});
			const current = GLOBAL_STATS_DERIVATION_VERSIONS.codex;
			// With its transcript it is read again; without one its cache reads must stay.
			expect(isDerivationStale(archived, GLOBAL_STATS_CACHE_VERSION, current)).toBe(true);
			expect(isLegacyCodexEntry(archived, GLOBAL_STATS_CACHE_VERSION)).toBe(false);
		});
	});

	describe('Copilot cache tokens', () => {
		// 100K tokens sent: 10K fresh, 60K read from the cache, 30K written to it.
		const tokens = { outputTokens: 0, cacheReadTokens: 60_000, cacheCreationTokens: 30_000 };
		const copilot = (over: Partial<ObservedSessionStats>) =>
			observed({ provider: 'copilot-cli', ...tokens, ...over });
		const BEFORE = { inputTokens: 100_000, costUsd: 0.15 };
		const AFTER = { inputTokens: 10_000, costUsd: 0.05, freshInput: true as const };
		const totals = (ledger: GlobalStatsCache) => {
			const stats = summarizeLifetimeUsage(ledger, { isComplete: true });
			return [
				stats.totalInputTokens,
				stats.totalCacheReadTokens,
				stats.totalCacheCreationTokens,
				stats.totalCostUsd,
			];
		};

		it('are counted once in a reading saved with them inside the input', () => {
			// Its model is unknown, so the saved cost stands until it is seen again.
			expect(totals(cache({ observed: { x: copilot(BEFORE) } }))).toEqual([
				10_000, 60_000, 30_000, 0.15,
			]);
			expect(totals(cache({ observed: { x: copilot(AFTER) } }))).toEqual([
				10_000, 60_000, 30_000, 0.05,
			]);
		});

		it('take the cost of the new reading once the conversation is seen again', () => {
			const ledger = cache();
			mergeObservedSessions(ledger, [copilot(BEFORE)]);
			expect(mergeObservedSessions(ledger, [copilot(AFTER)])).toBe(true);
			expect(totals(ledger)).toEqual([10_000, 60_000, 30_000, 0.05]);
			// Saved as corrected: the same sighting again is nothing new.
			expect(mergeObservedSessions(ledger, [copilot(AFTER)])).toBe(false);
			expect(totals(ledger)).toEqual([10_000, 60_000, 30_000, 0.05]);
		});

		it('keep the larger cost when the new reading holds less than the saved one', () => {
			const ledger = cache();
			mergeObservedSessions(ledger, [copilot(BEFORE)]);
			const partial = copilot({ ...AFTER, cacheReadTokens: 100, costUsd: 0.01 });
			mergeObservedSessions(ledger, [partial]);
			expect(totals(ledger)).toEqual([10_000, 60_000, 30_000, 0.15]);
			// It stays marked, through any number of these, until a reading holds it all.
			expect(mergeObservedSessions(ledger, [partial])).toBe(false);
			expect(mergeObservedSessions(ledger, [copilot(AFTER)])).toBe(true);
			expect(totals(ledger)).toEqual([10_000, 60_000, 30_000, 0.05]);
			// Corrected once: from here on the larger cost stands again.
			mergeObservedSessions(ledger, [partial]);
			expect(totals(ledger)).toEqual([10_000, 60_000, 30_000, 0.05]);
		});

		it('are priced by the corrected split when the saved reading has one', () => {
			const split = (model: string, inputTokens: number): ModelTokenSplit => ({
				model,
				inputTokens,
				outputTokens: 0,
				cacheReadTokens: 60_000,
				cacheCreationTokens: 0,
				cacheCreation1hTokens: 0,
			});
			const costOf = (model: string) =>
				totals(
					cache({
						observed: {
							x: copilot({
								inputTokens: 70_000,
								cacheCreationTokens: 0,
								byModel: [split(model, 70_000)],
								costUsd: 99,
							}),
						},
					})
				)[3];
			// Anthropic bills the reads beside the input, OpenAI as a part of it.
			expect(costOf('claude-haiku-4.5')).toBeCloseTo(
				priceModelSplits([split('claude-haiku-4.5', 10_000)]),
				12
			);
			expect(costOf('gpt-5-mini')).toBeCloseTo(priceModelSplits([split('gpt-5-mini', 70_000)]), 12);
		});
	});

	it('leaves out conversations last active before the first use, and reports the date', () => {
		const firstUsedMs = Date.UTC(2025, 10, 22);
		const stats = summarizeLifetimeUsage(
			cache({
				providers: {
					'claude-code': {
						sessions: {
							[`-Users-a/${ID}`]: entry({ fileMtimeMs: firstUsedMs - 1, backfilled: true }),
							[`-Users-a/${OTHER}`]: entry({ fileMtimeMs: firstUsedMs + 1 }),
						},
					},
				},
			}),
			{ isComplete: false, firstUsedMs }
		);

		expect(stats.totalSessions).toBe(1);
		expect(stats.firstUsedMs).toBe(firstUsedMs);
		expect(stats.isComplete).toBe(false);
	});

	it('reports agents not counted only when there are some', () => {
		const empty = { notCounted: [], lastKnown: [], pending: [] };
		expect(summarizeLifetimeUsage(cache(), { isComplete: true, uncounted: empty }).uncounted).toBe(
			undefined
		);
		const some = { notCounted: ['Remote A'], lastKnown: [], pending: [] };
		expect(
			summarizeLifetimeUsage(cache(), { isComplete: true, uncounted: some }).uncounted
		).toEqual(some);
	});

	it("prices an entry by its split at today's table, not the cost stored when it was parsed", () => {
		const stats = summarizeLifetimeUsage(
			cache({
				providers: {
					'claude-code': {
						sessions: {
							[`-Users-a/${ID}`]: entry({
								inputTokens: 1_000_000,
								costUsd: 5,
								byModel: [sonnetSplit()],
							}),
							// No split: the price it was parsed at stands.
							[`-Users-a/${OTHER}`]: entry({ costUsd: 4, archived: true }),
						},
					},
				},
			}),
			{ isComplete: true }
		);
		expect(stats.totalCostUsd).toBeCloseTo(7, 10);
	});

	it('keeps the larger tokens of two readings and prices them, never a cost an old price made larger', () => {
		const stats = summarizeLifetimeUsage(
			cache({
				providers: {
					'claude-code': {
						sessions: {
							[`-Users-a/${ID}`]: entry({ inputTokens: 1_000_000, byModel: [sonnetSplit()] }),
						},
					},
				},
				// The same conversation seen by the dashboard, priced by an older table.
				observed: {
					seen: observed({ origin: 'local', inputTokens: 1_000_000, outputTokens: 0, costUsd: 9 }),
				},
			}),
			{ isComplete: true }
		);
		expect(stats.totalSessions).toBe(1);
		expect(stats.totalCostUsd).toBeCloseTo(3, 10);
	});

	it("adds the Claude usage Claude Code's counters hold above the conversations, as an estimate", () => {
		const firstUsedMs = new Date(2026, 0, 5).getTime();
		const stats = summarizeLifetimeUsage(
			cache({
				providers: {
					'claude-code': {
						sessions: {
							// February: the conversations hold $3 of the counters' $6.
							[`-Users-a/${ID}`]: entry({
								inputTokens: 1_000_000,
								outputTokens: 0,
								byModel: [sonnetSplit()],
								fileMtimeMs: new Date(2026, 1, 8).getTime(),
							}),
							// After the last day the counters cover: never held against them.
							[`-Users-a/${OTHER}`]: entry({
								inputTokens: 0,
								outputTokens: 0,
								costUsd: 50,
								fileMtimeMs: new Date(2026, 1, 20).getTime(),
							}),
						},
					},
				},
				// January on another computer: not what this computer's counters count.
				observed: {
					seen: observed({
						sessionId: THIRD,
						costUsd: 100,
						lastActiveMs: new Date(2026, 0, 20).getTime(),
					}),
				},
				claudeCounters: {
					// Before the first use: left out.
					'2026-01-01': counterDay(10_000_000, 9),
					'2026-01-10': counterDay(1_000_000, 2),
					'2026-02-10': counterDay(2_000_000, 3),
				},
			}),
			{ isComplete: true, firstUsedMs }
		);

		// January: $3 and 2 sessions, nothing held here. February: $6 - $3, 3 - 1 sessions.
		expect(stats.bySource?.estimated?.costUsd).toBeCloseTo(6, 10);
		expect(stats.bySource?.estimated?.sessions).toBe(4);
		expect(stats.byProvider['claude-code'].costUsd).toBeCloseTo(3 + 50 + 100 + 6, 10);
		expect(stats.totalCostUsd).toBeCloseTo(159, 10);
		expect(stats.totalInputTokens).toBe(1_000_000 + 100 + 2_000_000);
	});

	it('counts no estimate when the conversations hold every month the counters cover', () => {
		const stats = summarizeLifetimeUsage(
			cache({
				providers: {
					'claude-code': {
						sessions: {
							[`-Users-a/${ID}`]: entry({
								inputTokens: 1_000_000,
								byModel: [sonnetSplit()],
								fileMtimeMs: new Date(2026, 1, 10, 12).getTime(),
							}),
						},
					},
				},
				claudeCounters: { '2026-02-10': counterDay(500_000, 1) },
			}),
			{ isComplete: true }
		);
		expect(stats.bySource?.estimated).toBeUndefined();
		expect(stats.totalCostUsd).toBeCloseTo(3, 10);
	});

	it('marks a recovered session as recovered, and a transcript on disk outranks it', () => {
		const counted = collectLifetimeConversations(
			cache({
				providers: {
					'claude-code': {
						sessions: {
							[`-Users-a/${ID}`]: entry({ backfilled: true }),
							[`-Users-b/${ID}`]: entry(),
							[`-Users-a/${OTHER}`]: entry({ backfilled: true }),
						},
					},
				},
			})
		);
		expect(counted.get(`claude-code\u0000${ID}`)?.source).toBe('local');
		expect(counted.get(`claude-code\u0000${OTHER}`)?.source).toBe('recovered');
	});
});

describe('mergeObservedSessions', () => {
	it('prices a sighting again from its split, even when an old price stored more', () => {
		const ledger = cache({
			observed: {
				[`claude-code\u0000${ID}`]: observed({
					inputTokens: 1_000_000,
					outputTokens: 0,
					costUsd: 9,
				}),
			},
		});

		const changed = mergeObservedSessions(ledger, [
			observed({
				inputTokens: 1_000_000,
				outputTokens: 0,
				costUsd: 3,
				byModel: [sonnetSplit()],
				observedAt: Date.UTC(2026, 5, 3),
			}),
		]);

		expect(changed).toBe(true);
		const kept = ledger.observed![`claude-code\u0000${ID}`];
		expect(kept.costUsd).toBeCloseTo(3, 10);
		expect(kept.byModel).toEqual([sonnetSplit()]);
	});

	it('keeps the larger cost when no split covers the larger reading', () => {
		const ledger = cache({
			observed: {
				[`claude-code\u0000${ID}`]: observed({ inputTokens: 2_000_000, costUsd: 9 }),
			},
		});
		mergeObservedSessions(ledger, [
			observed({ inputTokens: 1_000_000, costUsd: 3, byModel: [sonnetSplit()] }),
		]);
		const kept = ledger.observed![`claude-code\u0000${ID}`];
		expect(kept.inputTokens).toBe(2_000_000);
		expect(kept.costUsd).toBe(9);
		expect(kept.byModel).toBeUndefined();
	});
});
