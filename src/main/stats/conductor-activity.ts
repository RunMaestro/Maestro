/**
 * Conductor activity reads and writes: lifetime tokens per provider, the busy
 * intervals the weekly activity summary is built from, and the lifetime
 * delegation counters (`activity_counters`, schema v16).
 *
 * The leaderboard submission is the first reader (see
 * `readLeaderboardActivityFields` in the leaderboard IPC handler). The pure
 * shaping lives in `src/shared/agentActivityWeeks.ts` and
 * `src/shared/activityCounters.ts`; this module only touches SQL.
 */

import type Database from 'better-sqlite3';
import {
	toActivityCounts,
	type ActivityCounter,
	type ActivityCounts,
} from '../../shared/activityCounters';
import type { AgentBusyInterval } from '../../shared/agentActivityWeeks';
import type { AgentTypeTokenTotals, ProviderTokenTotals } from '../../shared/leaderboardActivity';
import { StatementCache, perfMetrics } from './utils';

const stmtCache = new StatementCache();

/**
 * Same COALESCE-inside-SUM shape as the Usage Dashboard's per-agent pass in
 * `aggregations.ts`, so a NULL row (a turn from before token recording, or a
 * provider that reported nothing) adds nothing instead of nulling the group.
 */
const TOKEN_TOTALS_BY_AGENT_TYPE_SQL = `
  SELECT agent_type,
         SUM(COALESCE(input_tokens, 0)) AS input_tokens,
         SUM(COALESCE(output_tokens, 0)) AS output_tokens,
         SUM(COALESCE(cache_read_tokens, 0)) AS cache_read_tokens,
         SUM(COALESCE(cache_creation_tokens, 0)) AS cache_creation_tokens,
         SUM(COALESCE(cost_usd, 0)) AS cost_usd,
         SUM(
           CASE WHEN input_tokens IS NOT NULL
                  OR output_tokens IS NOT NULL
                  OR cache_read_tokens IS NOT NULL
                  OR cache_creation_tokens IS NOT NULL
                  OR cost_usd IS NOT NULL
                THEN 1 ELSE 0 END
         ) AS priced_turns
  FROM query_events
  GROUP BY agent_type
`;

/**
 * Lifetime token totals per provider over every recorded turn (typed and Auto
 * Run). `query_events` is never pruned, so this is the whole install. Not a
 * usage figure for Claude Code or Codex: older builds stored a resumed
 * conversation's running total as one turn (see `transcript-token-totals.ts`).
 */
export function getTokenTotalsByAgentType(db: Database.Database): AgentTypeTokenTotals[] {
	const perfStart = perfMetrics.start();
	const rows = stmtCache.get(db, TOKEN_TOTALS_BY_AGENT_TYPE_SQL).all() as Array<{
		agent_type: string;
		input_tokens: number;
		output_tokens: number;
		cache_read_tokens: number;
		cache_creation_tokens: number;
		cost_usd: number;
		priced_turns: number;
	}>;
	perfMetrics.end(perfStart, 'conductorActivity:tokenTotals', { rowCount: rows.length });
	return rows.map((row) => ({
		agentType: row.agent_type,
		inputTokens: row.input_tokens,
		outputTokens: row.output_tokens,
		cacheReadTokens: row.cache_read_tokens,
		cacheCreationTokens: row.cache_creation_tokens,
		costUsd: row.cost_usd,
		pricedTurns: row.priced_turns,
	}));
}

const TRANSCRIPT_TOKEN_TOTALS_KEY = 'transcript_token_totals';

/** Totals counted from transcripts, and when they were counted. */
export interface StoredTranscriptTokenTotals {
	countedAt: number;
	providers: ProviderTokenTotals[];
}

/** The last totals counted from transcripts (one `_meta` row), or null before the first count. */
export function getTranscriptTokenTotals(
	db: Database.Database
): StoredTranscriptTokenTotals | null {
	const row = stmtCache
		.get(db, 'SELECT value FROM _meta WHERE key = ?')
		.get(TRANSCRIPT_TOKEN_TOTALS_KEY) as { value: string } | undefined;
	return row ? (JSON.parse(row.value) as StoredTranscriptTokenTotals) : null;
}

/** Replace the stored totals with a fresh count. */
export function setTranscriptTokenTotals(
	db: Database.Database,
	totals: StoredTranscriptTokenTotals
): void {
	stmtCache
		.get(db, 'INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)')
		.run(TRANSCRIPT_TOKEN_TOTALS_KEY, JSON.stringify(totals));
}

/**
 * How far before the window a turn may start and still reach into it. The
 * `start_time` index can only bound the start, so a turn that began before the
 * window and ran into it needs this slack to be found. A day covers any real
 * turn; a longer one is clipped to its last day, which only understates.
 */
const MAX_TURN_REACH_MS = 24 * 60 * 60 * 1000;

const QUERY_BUSY_INTERVALS_SQL = `
  SELECT session_id, start_time, duration
  FROM query_events
  WHERE start_time >= ?
    AND start_time + duration > ?
    AND duration > 0
`;

/**
 * Every recorded turn (typed and Auto Run) that overlaps `[sinceMs, now)`, as
 * a busy interval on its agent.
 */
export function getQueryBusyIntervals(db: Database.Database, sinceMs: number): AgentBusyInterval[] {
	const perfStart = perfMetrics.start();
	const rows = stmtCache
		.get(db, QUERY_BUSY_INTERVALS_SQL)
		.all(sinceMs - MAX_TURN_REACH_MS, sinceMs) as Array<{
		session_id: string;
		start_time: number;
		duration: number;
	}>;
	perfMetrics.end(perfStart, 'conductorActivity:queryBusyIntervals', { rowCount: rows.length });
	return rows.map((row) => ({
		agentKey: row.session_id,
		startMs: row.start_time,
		endMs: row.start_time + row.duration,
	}));
}

const INCREMENT_ACTIVITY_COUNTER_SQL = `
  INSERT INTO activity_counters (counter, count, updated_at)
  VALUES (?, 1, ?)
  ON CONFLICT(counter) DO UPDATE SET
    count = count + 1,
    updated_at = excluded.updated_at
`;

/** Add one to a lifetime activity counter. */
export function incrementActivityCounter(
	db: Database.Database,
	counter: ActivityCounter,
	at: number = Date.now()
): void {
	stmtCache.get(db, INCREMENT_ACTIVITY_COUNTER_SQL).run(counter, at);
}

/** Every lifetime activity counter; one never bumped reads 0. */
export function getActivityCounts(db: Database.Database): ActivityCounts {
	const rows = stmtCache.get(db, 'SELECT counter, count FROM activity_counters').all() as Array<{
		counter: string;
		count: number;
	}>;
	return toActivityCounts(rows);
}

/** Clear the statement cache (call when the database is closed). */
export function clearConductorActivityCache(): void {
	stmtCache.clear();
}
