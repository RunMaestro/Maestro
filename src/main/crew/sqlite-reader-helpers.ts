/**
 * Shared Electron-free read-only SQLite connection and isolated snapshot helpers
 * for Maestro Crew external database readers (`ledger.db`, `wave-telemetry.sqlite`,
 * `crew-hq.sqlite`, and Maestro `stats.db`).
 *
 * Security & Performance Invariants:
 * - Zero `electron` imports (shared by Electron main, `maestro-cli`, and Vitest).
 * - Enforces `PRAGMA trusted_schema = OFF`, `PRAGMA query_only = ON`,
 *   `PRAGMA temp_store = MEMORY`, and bounded `busy_timeout` on EVERY open.
 * - Routes every external SQLite read through FD-pinned private snapshots
 *   (`createSafeSqliteReadSnapshot` / `createSafeSqliteReadSnapshotAsync`) so
 *   source directories are never mutated and `-wal`/`-shm` sidecars are never
 *   created or unlinked in the source directory (CodeRabbit I2).
 * - Uses non-blocking (`timeout: 0`) lock probes on rollback-journal sources so
 *   the Electron main thread never stalls for 1,500ms synchronously.
 */

import Database from 'better-sqlite3';
import { SQLITE_BUSY_TIMEOUT_MS } from '../../shared/crew/constants';
import {
	createSafeSqliteReadSnapshot,
	createSafeSqliteReadSnapshotAsync,
	isSqliteLockedOrBusy,
	type PathSafetyFailureReason,
} from './path-safety';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OpenReadOnlySqliteOptions {
	/** Bounded SQLite busy timeout in ms (defaults to `SQLITE_BUSY_TIMEOUT_MS`). */
	timeoutMs?: number;
	/**
	 * Set to `true` ONLY when `dbPath` is an isolated private temp snapshot in `os.tmpdir()`.
	 * Enables one-shot WAL recovery on the disposable copy if `readonly: true` hits
	 * `SQLITE_READONLY_RECOVERY` (e.g., `-wal` present without a usable `-shm`), then
	 * immediately re-opens strictly `{ readonly: true, fileMustExist: true }`.
	 */
	isPrivateSnapshot?: boolean;
}

export interface SafeReadOnlySqliteOptions {
	allowedRoot?: string;
	maxBytes?: number;
	platform?: NodeJS.Platform;
	timeoutMs?: number;
	/** When `false`, skips the non-blocking rollback-journal exclusive-lock probe. Default `true`. */
	probeLock?: boolean;
}

export interface SafeReadOnlySqliteAsyncOptions extends SafeReadOnlySqliteOptions {
	maxRetries?: number;
	retryBackoffMs?: number;
}

export type SafeReadOnlySqliteFailureReason = 'missing' | 'busy' | 'unsafe_path' | 'error';

export type SafeReadOnlySqliteResult<T> =
	| { ok: true; value: T }
	| { ok: false; reason: SafeReadOnlySqliteFailureReason; detail: string };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isReadonlyRecoveryError(err: unknown): boolean {
	const code = (err as { code?: unknown } | null)?.code;
	if (typeof code === 'string' && code === 'SQLITE_READONLY_RECOVERY') {
		return true;
	}
	const message = err instanceof Error ? err.message : String(err);
	return /SQLITE_READONLY_RECOVERY|readonly database/i.test(message);
}

function mapSnapshotFailureReason(
	reason: PathSafetyFailureReason | 'busy'
): SafeReadOnlySqliteFailureReason {
	if (reason === 'missing') return 'missing';
	if (reason === 'busy') return 'busy';
	if (reason === 'io_error' || reason === 'invalid_json') return 'error';
	return 'unsafe_path';
}

/**
 * Apply hardened read-only PRAGMAs on an open external SQLite connection.
 * Runs `PRAGMA trusted_schema = OFF` first so untrusted schema triggers/views/virtual tables
 * cannot execute privileged functions during subsequent metadata or query operations.
 */
export function applyReadOnlySqlitePragmas(
	db: Database.Database,
	busyTimeoutMs: number = SQLITE_BUSY_TIMEOUT_MS
): void {
	db.pragma('trusted_schema = OFF');
	db.pragma('query_only = ON');
	db.pragma('temp_store = MEMORY');
	const clampedBusy = Math.max(0, Math.min(Math.floor(busyTimeoutMs), SQLITE_BUSY_TIMEOUT_MS));
	db.pragma(`busy_timeout = ${clampedBusy}`);
}

/**
 * Non-blocking (`timeout: 0`) read-only lock probe for rollback-journal sources (and
 * macOS `/dev/fd/<fd>` devfs descriptors). Immediately surfaces `SQLITE_BUSY` without
 * stalling the main-process event loop for `SQLITE_BUSY_TIMEOUT_MS` (1,500ms).
 */
export function probeRollbackExclusiveLock(targetPath: string): void {
	const probe = new Database(targetPath, {
		readonly: true,
		fileMustExist: true,
		timeout: 0,
	});
	try {
		probe.pragma('trusted_schema = OFF');
		probe.pragma('query_only = ON');
		probe.pragma('user_version', { simple: true });
	} finally {
		probe.close();
	}
}

/**
 * Open a strictly read-only `better-sqlite3` connection with `PRAGMA trusted_schema = OFF`,
 * `PRAGMA query_only = ON`, `PRAGMA temp_store = MEMORY`, and bounded `busy_timeout`.
 *
 * When `isPrivateSnapshot` is `true` and the private temp copy encounters
 * `SQLITE_READONLY_RECOVERY` (e.g., an active `-wal` without a valid `-shm`), performs
 * one-shot WAL recovery strictly on the disposable temp copy, closes it, and re-opens
 * `{ readonly: true, fileMustExist: true }` so the returned handle is always strictly read-only.
 */
export function openReadOnlySqliteConnection(
	dbPath: string,
	options: OpenReadOnlySqliteOptions = {}
): Database.Database {
	const timeoutMs = Math.max(
		0,
		Math.min(Math.floor(options.timeoutMs ?? SQLITE_BUSY_TIMEOUT_MS), SQLITE_BUSY_TIMEOUT_MS)
	);

	const openStrictReadOnly = (): Database.Database => {
		const handle = new Database(dbPath, {
			readonly: true,
			fileMustExist: true,
			timeout: timeoutMs,
		});
		try {
			applyReadOnlySqlitePragmas(handle, timeoutMs);
			if (options.isPrivateSnapshot) {
				// Trigger schema/WAL validation while still inside recovery fallback guard.
				handle.pragma('user_version', { simple: true });
			}
			return handle;
		} catch (err) {
			try {
				if (handle.open) handle.close();
			} catch {
				// Best-effort close on failed setup
			}
			throw err;
		}
	};

	try {
		return openStrictReadOnly();
	} catch (err) {
		if (!options.isPrivateSnapshot || !isReadonlyRecoveryError(err)) {
			throw err;
		}

		// One-shot WAL recovery strictly on the disposable private snapshot copy in os.tmpdir().
		const recoveryHandle = new Database(dbPath, {
			readonly: false,
			fileMustExist: true,
			timeout: timeoutMs,
		});
		try {
			recoveryHandle.pragma('trusted_schema = OFF');
			recoveryHandle.pragma('temp_store = MEMORY');
			recoveryHandle.pragma(`busy_timeout = ${timeoutMs}`);
			recoveryHandle.pragma('user_version', { simple: true });
		} finally {
			try {
				if (recoveryHandle.open) recoveryHandle.close();
			} catch {
				// Best-effort close after temp-copy recovery
			}
		}

		return openStrictReadOnly();
	}
}

/**
 * Snapshot an external SQLite database via FD-pinned `O_NOFOLLOW` copy, open the private
 * snapshot strictly read-only with hardened PRAGMAs (`trusted_schema = OFF`, `query_only = ON`),
 * run `fn(db)`, and close + clean up the ephemeral temp directory in `finally`.
 */
export function withSafeReadOnlySqlite<T>(
	dbPath: string,
	options: SafeReadOnlySqliteOptions,
	fn: (db: Database.Database) => T
): SafeReadOnlySqliteResult<T> {
	const snapshot = createSafeSqliteReadSnapshot(dbPath, {
		allowedRoot: options.allowedRoot,
		maxBytes: options.maxBytes,
		platform: options.platform,
		probeExclusiveLock: options.probeLock === false ? undefined : probeRollbackExclusiveLock,
	});
	if (!snapshot.ok) {
		return {
			ok: false,
			reason: mapSnapshotFailureReason(snapshot.reason),
			detail: snapshot.detail,
		};
	}

	let db: Database.Database | null = null;
	try {
		db = openReadOnlySqliteConnection(snapshot.snapshotDbPath, {
			timeoutMs: options.timeoutMs,
			isPrivateSnapshot: true,
		});
		const value = fn(db);
		return { ok: true, value };
	} catch (err) {
		if (isSqliteLockedOrBusy(err)) {
			return {
				ok: false,
				reason: 'busy',
				detail: err instanceof Error ? err.message : 'SQLite database is busy or locked',
			};
		}
		return {
			ok: false,
			reason: 'error',
			detail: err instanceof Error ? err.message : String(err),
		};
	} finally {
		if (db) {
			try {
				if (db.open) db.close();
			} catch {
				// Best-effort close
			}
		}
		snapshot.cleanup();
	}
}

/**
 * Non-blocking async variant of {@link withSafeReadOnlySqlite}. Uses `fs.promises` chunked
 * copies and non-blocking retry backoff so large external SQLite reads never stall the
 * Electron main event loop.
 */
export async function withSafeReadOnlySqliteAsync<T>(
	dbPath: string,
	options: SafeReadOnlySqliteAsyncOptions,
	fn: (db: Database.Database) => T | Promise<T>
): Promise<SafeReadOnlySqliteResult<T>> {
	const snapshot = await createSafeSqliteReadSnapshotAsync(dbPath, {
		allowedRoot: options.allowedRoot,
		maxBytes: options.maxBytes,
		platform: options.platform,
		maxRetries: options.maxRetries,
		retryBackoffMs: options.retryBackoffMs,
		probeExclusiveLock: options.probeLock === false ? undefined : probeRollbackExclusiveLock,
	});
	if (!snapshot.ok) {
		return {
			ok: false,
			reason: mapSnapshotFailureReason(snapshot.reason),
			detail: snapshot.detail,
		};
	}

	let db: Database.Database | null = null;
	try {
		db = openReadOnlySqliteConnection(snapshot.snapshotDbPath, {
			timeoutMs: options.timeoutMs,
			isPrivateSnapshot: true,
		});
		const value = await fn(db);
		return { ok: true, value };
	} catch (err) {
		if (isSqliteLockedOrBusy(err)) {
			return {
				ok: false,
				reason: 'busy',
				detail: err instanceof Error ? err.message : 'SQLite database is busy or locked',
			};
		}
		return {
			ok: false,
			reason: 'error',
			detail: err instanceof Error ? err.message : String(err),
		};
	} finally {
		if (db) {
			try {
				if (db.open) db.close();
			} catch {
				// Best-effort close
			}
		}
		await snapshot.cleanupAsync();
	}
}
