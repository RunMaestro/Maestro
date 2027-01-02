/**
 * @vitest-environment node
 *
 * The holdout test's queries on a real SQLite engine and the table the real
 * migrations build: which rows count for a conversation, and what never mixes.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { runMigrations } from '../../../main/stats/migrations';
import { findRecordedProxyConversation, getProxyHoldout } from '../../../main/stats/proxy-holdout';
import { clearProxyRequestsCache, recordProxyRequest } from '../../../main/stats/proxy-requests';
import { resolveModelPricing } from '../../../shared/modelPricing';
import { canLoadNodeSqlite, nodeSqliteBetterSqlite3Mock } from '../../helpers/nodeSqlite';
import { currentProxyRow, type ProxyRow } from '../../helpers/proxyTelemetryFixtures';

describe.skipIf(!canLoadNodeSqlite())('the holdout test in the stats database', () => {
	let db: Database.Database;

	beforeEach(() => {
		clearProxyRequestsCache();
		const Shim = nodeSqliteBetterSqlite3Mock().default;
		db = new Shim(':memory:') as unknown as Database.Database;
		runMigrations(db);
	});

	function record(overrides: Partial<ProxyRow>): void {
		recordProxyRequest(
			db,
			currentProxyRow({
				route: 'anthropic',
				mode: 'compress',
				effectiveMode: 'compress',
				conversationKey: 'one',
				holdoutArm: 'compressed',
				holdoutTouched: false,
				providerInputTokens: 100,
				providerCacheReadTokens: 0,
				providerCacheWriteTokens: 0,
				providerOutputTokens: 0,
				...overrides,
			})
		);
	}

	it('counts a conversation from its first request with something to shorten', () => {
		record({ startedAt: 1, providerInputTokens: 9_000 });
		record({ startedAt: 2, holdoutTouched: true });
		record({ startedAt: 3 });
		// No usage in the answer: it cannot be compared.
		record({ startedAt: 4, providerInputTokens: undefined });

		const [result] = getProxyHoldout(db, 0);

		expect(result.arms.compressed).toMatchObject({
			enrolled: 1,
			conversations: 1,
			requests: 2,
			unpricedRequests: 2,
		});
		// 200 input tokens and none of the 9,000 before them, at the $3 of an unknown model.
		expect(result.arms.compressed.meanCostUsd).toBeCloseTo(200 * 3e-6, 10);
	});

	it('prices each request by the model that answered it, and counts the ones that name none', () => {
		record({
			startedAt: 1,
			holdoutTouched: true,
			providerModel: 'claude-opus-5-6',
			providerInputTokens: 0,
			providerCacheWriteTokens: 1_000,
			providerCacheWrite1hTokens: 400,
		});
		record({ startedAt: 2, providerModel: 'claude-haiku-4-5' });
		record({ startedAt: 3 });

		const [result] = getProxyHoldout(db, 0);

		const opus = resolveModelPricing('claude-opus-5-6');
		const write = 600 * opus.CACHE_CREATION_PER_MILLION + 400 * opus.CACHE_CREATION_1H_PER_MILLION!;
		const input = 100 * resolveModelPricing('claude-haiku-4-5').INPUT_PER_MILLION + 100 * 3;
		expect(result.arms.compressed).toMatchObject({
			conversations: 1,
			requests: 3,
			unpricedRequests: 1,
		});
		expect(result.arms.compressed.meanCostUsd).toBeCloseTo((write + input) / 1e6, 10);
	});

	it('takes a cache write the answer did not split as a 1-hour one', () => {
		record({
			holdoutTouched: true,
			providerModel: 'claude-opus-5-6',
			providerInputTokens: 0,
			providerCacheWriteTokens: 1_000,
		});

		const [result] = getProxyHoldout(db, 0);

		const rate = resolveModelPricing('claude-opus-5-6').CACHE_CREATION_1H_PER_MILLION!;
		expect(result.arms.compressed.meanCostUsd).toBeCloseTo((1_000 * rate) / 1e6, 10);
	});

	it('counts a conversation with nothing to shorten as enrolled only', () => {
		record({ conversationKey: 'plain', holdoutArm: 'held-out', startedAt: 1 });

		const [result] = getProxyHoldout(db, 0);

		expect(result.arms['held-out']).toMatchObject({ enrolled: 1, conversations: 0 });
		expect(result.verdict).toBe('collecting');
	});

	it('never adds two modes or two routes together', () => {
		record({ conversationKey: 'a', holdoutTouched: true });
		record({ conversationKey: 'b', holdoutTouched: true, effectiveMode: 'compress-early' });
		record({ conversationKey: 'c', holdoutTouched: true, route: 'openai' });

		const results = getProxyHoldout(db, 0);

		expect(results.map(({ route, mode }) => `${route} ${mode}`).sort()).toEqual([
			'anthropic compress',
			'anthropic compress-early',
			'openai compress',
		]);
		for (const { arms } of results) expect(arms.compressed.conversations).toBe(1);
	});

	it('leaves out rows before the range and rows outside the test', () => {
		record({ startedAt: 1, holdoutTouched: true });
		record({
			conversationKey: 'outside',
			startedAt: 20,
			holdoutArm: undefined,
			holdoutTouched: undefined,
		});

		expect(getProxyHoldout(db, 10)).toEqual([]);
	});

	it('knows a conversation it has carried, with its arm or without one', () => {
		record({ conversationKey: 'in', holdoutArm: 'held-out' });
		record({ conversationKey: 'out', holdoutArm: undefined, holdoutTouched: undefined });

		expect(findRecordedProxyConversation(db, 'in')).toEqual({ seen: true, arm: 'held-out' });
		expect(findRecordedProxyConversation(db, 'out')).toEqual({ seen: true, arm: null });
		expect(findRecordedProxyConversation(db, 'new')).toEqual({ seen: false, arm: null });
	});
});
