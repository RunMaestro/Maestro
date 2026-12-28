/**
 * The lifetime ledger keeps what the Usage Dashboard counts: a conversation on
 * another computer stays counted after the computer goes away, and a local one
 * the scan already holds is not kept twice.
 */

import { describe, expect, it } from 'vitest';
import {
	mergeObservedSessions,
	summarizeLifetimeUsage,
} from '../../../../main/stats/lifetime-usage/lifetime-summary';
import type { GlobalStatsCache, ObservedSessionStats } from '../../../../main/utils/statsCache';

const ID = '0b6a6c7e-1111-4222-8333-944455556666';

function observed(over: Partial<ObservedSessionStats> = {}): ObservedSessionStats {
	return {
		provider: 'claude-code',
		sessionId: ID,
		origin: 'remote',
		remoteId: 'box',
		projectPath: '/srv/app',
		accountKey: 'default',
		inputTokens: 100,
		outputTokens: 10,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: 2,
		lastActiveMs: 1_000,
		observedAt: 2_000,
		...over,
	};
}

function cache(): GlobalStatsCache {
	return {
		version: 8,
		lastUpdated: 0,
		providers: {
			'claude-code': {
				sessions: {
					[`-Users-a/${ID}`]: {
						messages: 2,
						inputTokens: 100,
						outputTokens: 10,
						cacheReadTokens: 0,
						cacheCreationTokens: 0,
						cachedInputTokens: 0,
						sizeBytes: 1,
						costUsd: 2,
						fileMtimeMs: 1_000,
					},
				},
			},
		},
	};
}

describe('mergeObservedSessions', () => {
	it('skips a local reading the scan already holds in full', () => {
		const ledger = cache();
		expect(
			mergeObservedSessions(ledger, [observed({ origin: 'local', remoteId: undefined })])
		).toBe(false);
		expect(ledger.observed ?? {}).toEqual({});
	});

	it('keeps a remote conversation, and only ever raises its numbers', () => {
		const ledger: GlobalStatsCache = { version: 8, lastUpdated: 0, providers: {} };
		expect(mergeObservedSessions(ledger, [observed()])).toBe(true);
		// A later, smaller reading (a trimmed transcript) changes nothing.
		expect(mergeObservedSessions(ledger, [observed({ costUsd: 1, inputTokens: 50 })])).toBe(false);
		expect(mergeObservedSessions(ledger, [observed({ costUsd: 5, lastActiveMs: 3_000 })])).toBe(
			true
		);

		const kept = Object.values(ledger.observed!);
		expect(kept).toHaveLength(1);
		expect(kept[0]).toMatchObject({ costUsd: 5, inputTokens: 100, lastActiveMs: 3_000 });
		expect(summarizeLifetimeUsage(ledger, { isComplete: true }).totalCostUsd).toBeCloseTo(5, 10);
	});

	it('counts a conversation seen on two computers once', () => {
		const ledger: GlobalStatsCache = { version: 8, lastUpdated: 0, providers: {} };
		mergeObservedSessions(ledger, [observed(), observed({ remoteId: 'other', costUsd: 3 })]);
		const stats = summarizeLifetimeUsage(ledger, { isComplete: true });
		expect(stats.totalSessions).toBe(1);
		expect(stats.totalCostUsd).toBeCloseTo(3, 10);
	});
});
