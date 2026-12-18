/**
 * Real SQLite for tests, without the native `better-sqlite3` binary.
 *
 * `better-sqlite3` ships a binding compiled against Electron's
 * NODE_MODULE_VERSION, so `new Database()` throws under vitest's plain-Node
 * runtime. Every Cue DB test so far worked around that by mocking SQL away
 * entirely (see `cue-db.test.ts`'s statement recorder and the in-memory mirror
 * in `cue-integration-test-helpers.ts`), which means no test has ever run a
 * real WHERE clause against the real schema.
 *
 * Node 22+ bundles SQLite as `node:sqlite`. This shim maps the three
 * better-sqlite3 methods `cue-db.ts` uses (`pragma`, `prepare`, `close`), plus
 * `transaction` for the stores that batch their writes, onto it, so a test can
 * do:
 *
 *   vi.mock('better-sqlite3', () => nodeSqliteBetterSqlite3Mock());
 *
 * and then drive `initCueDb(undefined, ':memory:')` and the real query
 * functions against a real database.
 *
 * Use it when the SQL itself is what's under test (filter predicates,
 * ordering, GROUP BY). For call-shape assertions the statement recorder in
 * `cue-db.test.ts` is still the lighter tool.
 */

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/**
 * Whether `node:sqlite` is available in this runtime. Guard a suite with
 * `describe.skipIf(!canLoadNodeSqlite())` so an older Node degrades to a skip
 * instead of a module-resolution crash.
 */
export function canLoadNodeSqlite(): boolean {
	try {
		const probe = new DatabaseSync(':memory:');
		probe.close();
		return true;
	} catch {
		return false;
	}
}

/**
 * The subset of the better-sqlite3 `Database` surface that Maestro's stores
 * call, backed by `node:sqlite`.
 */
class NodeSqliteDatabaseShim {
	private readonly db: DatabaseSync;

	/**
	 * Honors the better-sqlite3 options whose behavior a caller can depend on:
	 * `readonly` (a read-only open of a WAL store is observably different, it
	 * can create sidecar files it cannot remove), `fileMustExist`, and
	 * `timeout` as the busy timeout.
	 */
	constructor(
		filename: string,
		options: { readonly?: boolean; fileMustExist?: boolean; timeout?: number } = {}
	) {
		const inMemory = filename === '' || filename === ':memory:';
		if (options.fileMustExist && !inMemory && !existsSync(filename)) {
			throw Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN' });
		}
		this.db = new DatabaseSync(filename, { readOnly: options.readonly === true });
		try {
			if (options.timeout !== undefined) this.db.exec(`PRAGMA busy_timeout = ${options.timeout}`);
			if (!options.readonly && !inMemory) {
				// Avoid per-commit NTFS FlushFileBuffers stalls in unit tests; production uses real better-sqlite3.
				// Ignore errors here (e.g. corrupt/non-SQLite files) so the caller's own query + finally/close runs cleanly.
				try {
					this.db.exec('PRAGMA synchronous = OFF');
				} catch {
					// Handled by caller's query
				}
			}
		} catch (err) {
			this.db.close();
			throw err;
		}
	}

	/**
	 * better-sqlite3 folds both pragma forms into one method. A setter
	 * (`journal_mode = WAL`) returns nothing useful; a getter
	 * (`table_info(cue_events)`) returns one row per column, which is what the
	 * additive-column migration reads.
	 */
	pragma(source: string, options: { simple?: boolean } = {}): unknown {
		if (source.includes('=')) {
			// Test-only durability override: constructor sets `PRAGMA synchronous = OFF`
			// so Windows NTFS test suites avoid per-commit FlushFileBuffers stalls without
			// weakening production SQLite durability settings.
			if (/^\s*synchronous\s*=/i.test(source)) return [];
			this.db.exec(`PRAGMA ${source}`);
			return [];
		}
		const rows = this.db.prepare(`PRAGMA ${source}`).all();
		return options.simple ? Object.values(rows[0] ?? {})[0] : rows;
	}

	exec(sql: string): void {
		this.db.exec(sql);
	}

	prepare(sql: string): ReturnType<DatabaseSync['prepare']> {
		return this.db.prepare(sql);
	}

	/**
	 * better-sqlite3's `transaction(fn)` returns a function that runs `fn`
	 * between BEGIN and COMMIT and rolls back when it throws. Nesting (which
	 * better-sqlite3 turns into savepoints) is not modeled; no caller here nests.
	 */
	transaction<Args extends unknown[], Result>(
		fn: (...args: Args) => Result
	): (...args: Args) => Result {
		return (...args: Args) => {
			this.db.exec('BEGIN');
			try {
				const result = fn(...args);
				this.db.exec('COMMIT');
				return result;
			} catch (error) {
				this.db.exec('ROLLBACK');
				throw error;
			}
		};
	}

	function(name: string, fn: () => number): this {
		this.db.function(name, fn);
		return this;
	}

	close(): void {
		this.db.close();
	}
}

/**
 * Module shape for `vi.mock('better-sqlite3', () => nodeSqliteBetterSqlite3Mock())`.
 */
export function nodeSqliteBetterSqlite3Mock(): { default: typeof NodeSqliteDatabaseShim } {
	return { default: NodeSqliteDatabaseShim };
}

/**
 * An in-memory database for code that takes a better-sqlite3 handle as an
 * argument (the stats modules), e.g. `runMigrations(openNodeSqliteDb())`.
 */
export function openNodeSqliteDb<T = unknown>(filename = ':memory:'): T {
	return new NodeSqliteDatabaseShim(filename) as unknown as T;
}
