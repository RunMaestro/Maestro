/**
 * Lifetime totals: one conversation counted once wherever it was seen, at its
 * larger reading, with Codex priced on fresh input and nothing from before the
 * first use of Maestro.
 */

import { describe, expect, it } from 'vitest';
import {
	collectLifetimeConversations,
	scannedConversationId,
	summarizeLifetimeUsage,
	upgradeLegacyCodexEntry,
} from '../../../../main/stats/lifetime-usage/lifetime-summary';
import type {
	CachedSessionStats,
	GlobalStatsCache,
	ObservedSessionStats,
} from '../../../../main/utils/statsCache';

const ID = '0b6a6c7e-1111-4222-8333-944455556666';
const OTHER = '1c7b7d8f-2222-4333-8444-a55566667777';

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
	return { version: 8, lastUpdated: 0, providers: {}, ...over };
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
