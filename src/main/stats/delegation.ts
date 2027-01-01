/**
 * Delegation queries - the `query_events` half of the interactive vs
 * autonomous split.
 *
 * `bySource` in the main aggregation counts turns but not their duration, and
 * the dashboard used to estimate the per-source time by prorating the global
 * total by turn count. That understates delegation badly: an Auto Run turn runs
 * far longer than a typed one, so a day that was mostly unattended reported as
 * mostly interactive. These queries sum the real durations instead.
 *
 * The Cue half lives in `cue-db.ts`; the IPC handler merges the two.
 */

import type Database from 'better-sqlite3';
import type { StatsTimeRange } from '../../shared/stats-types';
import type { AutoDriveSlice, DelegationSlice } from '../../shared/delegation';
import { toLocalYmd } from '../../shared/localDay';
import { getStmt, getTimeRangeStart, perfMetrics } from './utils';

/** Interactive, Auto Run, and Auto Drive turn counts + real summed durations for a window. */
export interface QuerySourceTotals {
	interactive: DelegationSlice;
	autoRun: DelegationSlice;
	autoDrive: AutoDriveSlice;
}

/** One local-time day of the interactive / Auto Run / Auto Drive split. */
export interface QuerySourceDay {
	date: string;
	interactive: DelegationSlice;
	autoRun: DelegationSlice;
	autoDrive: DelegationSlice;
}

const TOTAL_CHANGES_SQL = 'SELECT total_changes() AS n';

const QUERY_SOURCE_TOTALS_SQL = `
      SELECT source,
             auto_drive as autoDrive,
             COUNT(*) as count,
             COALESCE(SUM(duration), 0) as duration,
             SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)
               + COALESCE(cache_read_tokens, 0) + COALESCE(cache_creation_tokens, 0)) as tokens
      FROM query_events
      WHERE start_time >= ?
      GROUP BY source, auto_drive
    `;

const QUERY_SOURCE_BY_DAY_SQL = `
      SELECT date(start_time / 1000, 'unixepoch', 'localtime') as date,
             source,
             auto_drive as autoDrive,
             COUNT(*) as count,
             COALESCE(SUM(duration), 0) as duration
      FROM query_events
      WHERE start_time >= ?
      GROUP BY date(start_time / 1000, 'unixepoch', 'localtime'), source, auto_drive
      ORDER BY date ASC
    `;

interface DelegationMemo {
	db: Database.Database;
	key: string;
	totalsByRange: Map<StatsTimeRange, QuerySourceTotals>;
	byDayByRange: Map<StatsTimeRange, QuerySourceDay[]>;
}

let memo: DelegationMemo | null = null;

/**
 * Drop memoized delegation results. Called when the stats database is closed;
 * results also invalidate automatically on any DB write or local day rollover.
 */
export function clearDelegationCache(): void {
	memo = null;
}

function delegationMemoKey(db: Database.Database, now: number): string | null {
	if (typeof db.pragma !== 'function') return null;
	const changesStmt = getStmt(db, TOTAL_CHANGES_SQL);
	if (typeof changesStmt.get !== 'function') return null;
	const changes = (changesStmt.get() as { n: number } | undefined)?.n;
	const dataVersion = db.pragma('data_version', { simple: true });
	return `${String(changes)}:${String(dataVersion)}:${toLocalYmd(now)}`;
}

function getOrResetMemo(db: Database.Database, key: string): DelegationMemo {
	if (!memo || memo.db !== db || memo.key !== key) {
		memo = {
			db,
			key,
			totalsByRange: new Map(),
			byDayByRange: new Map(),
		};
	}
	return memo;
}

function emptySlices(): QuerySourceTotals {
	return {
		interactive: { count: 0, durationMs: 0 },
		autoRun: { count: 0, durationMs: 0 },
		autoDrive: { count: 0, durationMs: 0, tokens: 0 },
	};
}

interface SourceRow {
	source: string;
	autoDrive: number | null;
	count: number;
	duration: number;
}

/**
 * The slice a row belongs to. Anything that isn't the literal 'auto' is a turn a
 * human waited on. Rows are written by our own recorder, so this only guards
 * against a value from a future build, which should read as interactive rather
 * than silently inflating the delegated share.
 */
function sliceKeyOf(row: SourceRow): 'interactive' | 'autoRun' | 'autoDrive' {
	if (row.source !== 'auto') return 'interactive';
	return row.autoDrive === 1 ? 'autoDrive' : 'autoRun';
}

/**
 * Turn counts and summed durations grouped by source, for the given range.
 *
 * `range` defaults to every retained row, which is what the lifetime
 * delegation score is computed from.
 */
export function getQuerySourceTotals(
	db: Database.Database,
	range: StatsTimeRange = 'all',
	now: number = Date.now()
): QuerySourceTotals {
	const key = delegationMemoKey(db, now);
	const currentMemo = key !== null ? getOrResetMemo(db, key) : null;
	const cached = currentMemo?.totalsByRange.get(range);
	if (cached) return cached;

	const perfStart = perfMetrics.start();
	const startTime = getTimeRangeStart(range, now);
	const rows = getStmt(db, QUERY_SOURCE_TOTALS_SQL).all(startTime) as Array<
		SourceRow & { tokens: number }
	>;

	const totals = emptySlices();
	for (const row of rows) {
		const key = sliceKeyOf(row);
		totals[key].count += row.count;
		totals[key].durationMs += row.duration;
		if (key === 'autoDrive') totals.autoDrive.tokens += row.tokens;
	}
	currentMemo?.totalsByRange.set(range, totals);
	perfMetrics.end(perfStart, 'delegation:querySourceTotals');
	return totals;
}

/**
 * Per-local-day interactive / Auto Run / Auto Drive split for the given range. Days with no
 * queries are omitted; the renderer zero-fills so the axis stays calendar-true.
 */
export function getQuerySourceByDay(
	db: Database.Database,
	range: StatsTimeRange = 'all',
	now: number = Date.now()
): QuerySourceDay[] {
	const key = delegationMemoKey(db, now);
	const currentMemo = key !== null ? getOrResetMemo(db, key) : null;
	const cached = currentMemo?.byDayByRange.get(range);
	if (cached) return cached;

	const perfStart = perfMetrics.start();
	const startTime = getTimeRangeStart(range, now);
	const rows = getStmt(db, QUERY_SOURCE_BY_DAY_SQL).all(startTime) as Array<
		SourceRow & { date: string }
	>;

	const byDate = new Map<string, QuerySourceDay>();
	for (const row of rows) {
		let day = byDate.get(row.date);
		if (!day) {
			day = {
				date: row.date,
				interactive: { count: 0, durationMs: 0 },
				autoRun: { count: 0, durationMs: 0 },
				autoDrive: { count: 0, durationMs: 0 },
			};
			byDate.set(row.date, day);
		}
		const slice = day[sliceKeyOf(row)];
		slice.count += row.count;
		slice.durationMs += row.duration;
	}

	const result = Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
	currentMemo?.byDayByRange.set(range, result);
	perfMetrics.end(perfStart, 'delegation:querySourceByDay', { dayCount: byDate.size });
	return result;
}
