/**
 * @vitest-environment node
 *
 * The net savings query on a real SQLite engine and the table the real migrations
 * build: which rows are measured, and which are said not to be.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { runMigrations } from '../../../main/stats/migrations';
import { getProxyNetSavings } from '../../../main/stats/proxy-net-savings';
import {
	clearProxyRequestsCache,
	getProxyRequestUsage,
	recordProxyRequest,
} from '../../../main/stats/proxy-requests';
import { canLoadNodeSqlite, nodeSqliteBetterSqlite3Mock } from '../../helpers/nodeSqlite';
import { currentProxyRow, type ProxyRow } from '../../helpers/proxyTelemetryFixtures';

const START = 10_000_000;

describe.skipIf(!canLoadNodeSqlite())('the net savings in the stats database', () => {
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
				conversationKey: 'one',
				providerModel: 'claude-opus-5-6',
				startedAt: START,
				originalTokens: 5_000,
				sentTokens: 5_000,
				newBlocks: undefined,
				providerInputTokens: 0,
				providerCacheReadTokens: 0,
				providerCacheWriteTokens: 0,
				providerOutputTokens: 0,
				...overrides,
			})
		);
	}

	const shortened: Partial<ProxyRow> = {
		sentTokens: 4_000,
		newBlocks: [
			{ hash: 'a', originalTokens: 900, compressedTokens: 100, compressors: ['log'] },
			{ hash: 'b', originalTokens: 300, compressedTokens: 100, compressors: ['log'] },
		],
	};

	it('finds the rewrite of a conversation that began just before the range', () => {
		record({ startedAt: START - 60_000, providerCacheWriteTokens: 100_000 });
		record({ ...shortened, providerCacheReadTokens: 60_000, providerCacheWriteTokens: 41_000 });

		expect(getProxyNetSavings(db, START)).toMatchObject({
			measuredRequests: 1,
			unpricedRequests: 0,
			rewrites: 1,
			rewriteTokens: 40_000,
			notMeasured: { requests: 0, tokensNotSent: 0 },
		});
	});

	it('reads new text from the blocks of a request that follows none', () => {
		record({ ...shortened, sentTokens: 3_000, providerCacheWriteTokens: 10_000 });

		const net = getProxyNetSavings(db, START);

		// 1,000 of the 2,000 tokens left out are in new blocks: $8 to write, $0.20 to read.
		expect(net.firstSendUsd).toBeCloseTo(0.008, 10);
		expect(net.laterReadsUsd).toBeCloseTo(0.0002, 10);
	});

	it('counts a shortened request without a conversation or a usage as not measured', () => {
		record({ ...shortened, conversationKey: undefined });
		record({ ...shortened, providerInputTokens: undefined });
		// Nothing was left out of this one, so there is nothing to measure.
		record({ conversationKey: undefined });
		// A local model answered this one.
		record({ ...shortened, conversationKey: undefined, routedTo: 'ollama:small' });

		expect(getProxyNetSavings(db, START)).toMatchObject({
			netUsd: null,
			measuredRequests: 0,
			notMeasured: { requests: 2, tokensNotSent: 2_000 },
		});
	});

	it('is part of the one usage answer the app and the CLI read', () => {
		record({ ...shortened, providerCacheWriteTokens: 10_000 });

		expect(getProxyRequestUsage(db, 'all').netSavings).toEqual(getProxyNetSavings(db, 0));
	});
});
