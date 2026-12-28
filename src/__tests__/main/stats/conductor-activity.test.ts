/**
 * @vitest-environment node
 *
 * Real-SQL tests for the conductor activity reads and the lifetime activity
 * counters (stats schema v16) behind the leaderboard's internal-ranking fields.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { canLoadNodeSqlite, openNodeSqliteDb } from '../../helpers/nodeSqlite';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { runMigrations } from '../../../main/stats/migrations';
import { CREATE_META_TABLE_SQL } from '../../../main/stats/schema';
import {
	clearConductorActivityCache,
	getActivityCounts,
	getQueryBusyIntervals,
	getTokenTotalsByAgentType,
	getTranscriptTokenTotals,
	incrementActivityCounter,
	setTranscriptTokenTotals,
} from '../../../main/stats/conductor-activity';

const T0 = new Date(2026, 11, 16, 9, 0).getTime();

function insertTurn(
	db: Database.Database,
	id: string,
	row: {
		sessionId?: string;
		agentType?: string;
		start: number;
		duration: number;
		tokens?: [input: number, output: number, cacheRead: number, cacheWrite: number, cost: number];
	}
): void {
	const [input, output, cacheRead, cacheWrite, cost] = row.tokens ?? [null, null, null, null, null];
	db.prepare(
		`INSERT INTO query_events (id, session_id, agent_type, source, start_time, duration,
		   input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd)
		 VALUES (?, ?, ?, 'user', ?, ?, ?, ?, ?, ?, ?)`
	).run(
		id,
		row.sessionId ?? 'agent-1',
		row.agentType ?? 'claude-code',
		row.start,
		row.duration,
		input,
		output,
		cacheRead,
		cacheWrite,
		cost
	);
}

describe.skipIf(!canLoadNodeSqlite())('conductor activity (real SQLite)', () => {
	let db: Database.Database;

	beforeEach(() => {
		clearConductorActivityCache();
		db = openNodeSqliteDb<Database.Database>();
		db.prepare(CREATE_META_TABLE_SQL).run();
		runMigrations(db);
	});

	it('sums lifetime tokens per provider, treating NULL rows as nothing', () => {
		insertTurn(db, 'a', { start: T0, duration: 1_000, tokens: [100, 50, 1_000, 200, 0.5] });
		insertTurn(db, 'b', { start: T0, duration: 1_000, tokens: [10, 5, 0, 0, 0.25] });
		insertTurn(db, 'c', { start: T0, duration: 1_000 });
		insertTurn(db, 'd', {
			agentType: 'codex',
			start: T0,
			duration: 1_000,
			tokens: [7, 3, 0, 0, 0.01],
		});

		const rows = getTokenTotalsByAgentType(db).sort((x, y) =>
			x.agentType.localeCompare(y.agentType)
		);
		expect(rows).toEqual([
			{
				agentType: 'claude-code',
				inputTokens: 110,
				outputTokens: 55,
				cacheReadTokens: 1_000,
				cacheCreationTokens: 200,
				costUsd: 0.75,
				pricedTurns: 2,
			},
			{
				agentType: 'codex',
				inputTokens: 7,
				outputTokens: 3,
				cacheReadTokens: 0,
				cacheCreationTokens: 0,
				costUsd: 0.01,
				pricedTurns: 1,
			},
		]);
	});

	it('returns turns that overlap the window, including one that started before it', () => {
		const HOUR = 60 * 60 * 1000;
		insertTurn(db, 'before', { start: T0 - 3 * HOUR, duration: HOUR });
		insertTurn(db, 'reaches-in', { sessionId: 'agent-2', start: T0 - HOUR, duration: 2 * HOUR });
		insertTurn(db, 'inside', { start: T0 + HOUR, duration: 1_000 });
		insertTurn(db, 'empty', { start: T0 + HOUR, duration: 0 });

		const intervals = getQueryBusyIntervals(db, T0).sort((a, b) => a.startMs - b.startMs);
		expect(intervals).toEqual([
			{ agentKey: 'agent-2', startMs: T0 - HOUR, endMs: T0 + HOUR },
			{ agentKey: 'agent-1', startMs: T0 + HOUR, endMs: T0 + HOUR + 1_000 },
		]);
	});

	it('replaces the totals counted from transcripts, null before the first count', () => {
		const providers = [
			{
				agentType: 'codex',
				inputTokens: 1,
				outputTokens: 2,
				cacheReadTokens: 3,
				cacheCreationTokens: 0,
				costUsd: 0.5,
			},
		];
		expect(getTranscriptTokenTotals(db)).toBeNull();

		setTranscriptTokenTotals(db, { countedAt: T0, providers });
		setTranscriptTokenTotals(db, { countedAt: T0 + 1, providers });

		expect(getTranscriptTokenTotals(db)).toEqual({ countedAt: T0 + 1, providers });
	});

	it('counts each activity and reads every counter, zero when never bumped', () => {
		expect(getActivityCounts(db)).toEqual({
			consults: 0,
			dispatches: 0,
			groupChatRounds: 0,
			cueRuns: 0,
		});

		incrementActivityCounter(db, 'consults', T0);
		incrementActivityCounter(db, 'consults', T0 + 1);
		incrementActivityCounter(db, 'cueRuns', T0);

		expect(getActivityCounts(db)).toEqual({
			consults: 2,
			dispatches: 0,
			groupChatRounds: 0,
			cueRuns: 1,
		});
	});
});
