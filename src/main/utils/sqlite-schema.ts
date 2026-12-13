/**
 * Shared SQLite schema migration helpers (strictly Electron-free for worker safety).
 */

import type Database from 'better-sqlite3';

export interface SqliteColumnSpec {
	name: string;
	definition: string;
}

/**
 * Idempotently add any missing columns to an existing SQLite table.
 * Returns the names of columns that were added (empty when the table does not
 * exist or already contains every column).
 */
export function ensureSqliteColumns(
	db: Database.Database,
	tableName: string,
	columns: readonly SqliteColumnSpec[]
): string[] {
	const existing = db.pragma(`table_info(${tableName})`) as Array<{ name: string }> | undefined;
	if (!Array.isArray(existing) || existing.length === 0) return [];
	const existingNames = new Set(existing.map((row) => row.name));
	const added: string[] = [];
	for (const column of columns) {
		if (!existingNames.has(column.name)) {
			db.prepare(`ALTER TABLE ${tableName} ADD COLUMN ${column.name} ${column.definition}`).run();
			added.push(column.name);
		}
	}
	return added;
}
