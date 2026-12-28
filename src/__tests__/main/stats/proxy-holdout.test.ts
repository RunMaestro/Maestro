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
			meanCost: 200,
		});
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
