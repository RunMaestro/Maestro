/**
 * Stats Database Utilities
 *
 * Shared helper functions and constants used across the stats module.
 */

import type Database from 'better-sqlite3';
import { logger } from '../utils/logger';
import { PerformanceMetrics } from '../../shared/performance-metrics';
import type { StatsTimeRange } from '../../shared/stats-types';
import { toLocalYmd } from '../../shared/localDay';
import { getTimeRangeStart } from '../../shared/statsTimeRange';
import { isEncoreFeatureEnabled } from '../../shared/encoreFeatureDefaults';

export const LOG_CONTEXT = '[StatsDB]';

/**
 * Performance metrics logger for StatsDB operations.
 *
 * Disabled by default - enable via setPerformanceLoggingEnabled(true).
 * Logs at debug level through the main process logger.
 */
export const perfMetrics = new PerformanceMetrics(
	'StatsDB',
	(message, context) => logger.debug(message, context ?? LOG_CONTEXT),
	false // Disabled by default - enable for debugging
);

// Defined in the library so the headless runtime writes ids and paths the same way.
export { generateId, normalizePath } from '../../shared/maestro-lib/stats/utils';

/**
 * Convert a Unix timestamp (ms) to a YYYY-MM-DD bucket using the local
 * timezone. Shared by every per-day rolled-up counter (shortcut usage,
 * multi-window usage) so the bucket boundary is identical across them.
 * Re-exported from `src/shared/localDay.ts`, its canonical home.
 */
export { toLocalYmd } from '../../shared/localDay';

/**
 * Convert a StatsTimeRange to its YYYY-MM-DD lower bound for the daily-bucket
 * tables. The all-time range resolves to '0000-01-01' so the SELECT picks up
 * every row.
 */
export function rangeStartYmd(range: StatsTimeRange): string {
	if (range === 'all') {
		return '0000-01-01';
	}
	return toLocalYmd(getTimeRangeStart(range));
}

/** Minimal view of the settings store the stats gate needs. */
export interface StatsSettingsStore {
	get: (key: string) => unknown;
}

/**
 * Whether usage-statistics collection is enabled. This is the single
 * telemetry/analytics gate for every stats writer (IPC handlers and the
 * main-process multi-window telemetry): nothing is recorded when the user has
 * turned the Usage & Stats Encore Feature off, or `statsCollectionEnabled` off.
 * Defaults to enabled when the settings are unset or no store is provided.
 */
export function isStatsCollectionEnabled(settingsStore?: StatsSettingsStore): boolean {
	if (!settingsStore) return true; // Default to enabled if no settings store
	if (!isEncoreFeatureEnabled(settingsStore, 'usageStats')) return false;
	// Default to true if not explicitly set to false
	return settingsStore.get('statsCollectionEnabled') !== false;
}

/**
 * Get timestamp for start of time range.
 * Re-exported from `src/shared/statsTimeRange.ts`, its canonical home.
 */
export { getTimeRangeStart } from '../../shared/statsTimeRange';

/**
 * Cache for prepared SQL statements.
 *
 * Eliminates repeated `db.prepare()` overhead for frequently executed queries.
 * Each cache instance should be cleared when the database connection is closed.
 */
export class StatementCache {
	private cache = new Map<string, Database.Statement>();

	get(db: Database.Database, sql: string): Database.Statement {
		let stmt = this.cache.get(sql);
		if (!stmt) {
			stmt = db.prepare(sql);
			this.cache.set(sql, stmt);
		}
		return stmt;
	}

	clear(): void {
		this.cache.clear();
	}
}

const dbStatementCaches = new WeakMap<Database.Database, StatementCache>();

/**
 * Retrieve (or prepare and cache) a SQL statement bound to a specific database
 * connection. Keyed by `Database` via `WeakMap` so distinct connections never
 * share stale prepared statements.
 */
export function getStmt(db: Database.Database, sql: string): Database.Statement {
	let cache = dbStatementCaches.get(db);
	if (!cache) {
		cache = new StatementCache();
		dbStatementCaches.set(db, cache);
	}
	return cache.get(db, sql);
}

/**
 * Clear all cached prepared statements associated with a database connection.
 */
export function clearDatabaseStatements(db: Database.Database | null | undefined): void {
	if (!db) return;
	dbStatementCaches.get(db)?.clear();
	dbStatementCaches.delete(db);
}

/**
 * Run a time-range query (`WHERE <ts_col> >= ?`) using the per-DB statement
 * cache and map each raw SQLite row to its domain type.
 */
export function queryRangeRows<TRow, TOut>(
	db: Database.Database,
	sql: string,
	range: StatsTimeRange,
	mapRow: (row: TRow) => TOut
): TOut[] {
	const startTime = getTimeRangeStart(range);
	const rows = getStmt(db, sql).all(startTime) as TRow[];
	return rows.map(mapRow);
}
