/**
 * Stats Database Core Class
 *
 * Manages the SQLite database lifecycle: initialization, integrity checks,
 * corruption recovery, VACUUM scheduling, and connection management.
 *
 * CRUD operations are delegated to focused modules (query-events, auto-run,
 * session-lifecycle, aggregations, ...).
 */

import Database from 'better-sqlite3';
import * as crypto from 'crypto';
import * as path from 'path';
import * as fs from 'fs';
import { app } from 'electron';
import { logger } from '../utils/logger';
import { isSqliteCorruptionError } from '../../shared/sqliteErrors';
import type { AgentTurnDay } from '../../shared/refusalStats';
import type {
	QueryEvent,
	AutoRunSession,
	AutoRunTask,
	AutoRunTurnsByHour,
	SessionLifecycleEvent,
	AutoDriveEvent,
	RefusalEvent,
	RefusalOutcome,
	ResilienceEvent,
	WizardRun,
	LocalModelRun,
	ProxyCompressionEntry,
	ProxyRequest,
	ProxyRequestUsage,
	PianolaEvent,
	StatsTimeRange,
	StatsFilters,
	StatsAggregation,
} from '../../shared/stats-types';
import type {
	IntegrityCheckResult,
	BackupResult,
	CorruptionRecoveryResult,
	MigrationRecord,
	StatsInitializationResult,
} from './types';
import { LOG_CONTEXT, clearDatabaseStatements, getStmt } from './utils';
import { CREATE_META_TABLE_SQL, CREATE_QUERY_SOURCE_TIME_INDEX_SQL } from './schema';
import {
	runMigrations,
	getMigrationHistory,
	getCurrentVersion,
	getTargetVersion,
	hasPendingMigrations,
} from './migrations';
import { insertQueryEvent, getQueryEvents } from './query-events';
import { flushQueryEventsSync } from './query-events-buffer';
import {
	insertAutoRunSession,
	updateAutoRunSession,
	finishAutoRunSession,
	getAutoRunSessions,
	insertAutoRunTask,
	getAutoRunTasks,
	getAutoRunTurnsByHour,
} from './auto-run';
import {
	recordSessionCreated,
	recordSessionClosed,
	getSessionLifecycleEvents,
} from './session-lifecycle';
import { recordAutoDriveEvent, getAutoDriveEvents } from './auto-drive-events';
import {
	recordRefusalEvent,
	importRefusalEvents,
	setRefusalOutcome,
	getRefusalEvents,
	getRefusalsSince,
	getAgentTurnDays,
} from './refusal-events';
import { recordResilienceEvent, getResilienceEvents } from './resilience';
import { recordWizardRun, getWizardRuns } from './wizard-runs';
import {
	recordLocalModelRun,
	getLocalModelRuns,
	clearLocalModelRunsCache,
} from './local-model-runs';
import {
	recordProxyRequest,
	getProxyRequestUsage,
	getRecentProxyCompressions,
	clearProxyRequestsCache,
} from './proxy-requests';
import { findRecordedProxyConversation } from './proxy-holdout';
import {
	insertSystemOneDecision,
	getSystemOneDecisions,
	getSystemOneAgentSpend,
	pruneSystemOneDecisions,
	clearSystemOneDecisionsCache,
	type SystemOneAgentSpendRow,
	type SystemOneDecisionsRead,
} from './s1-decisions';
import type {
	SystemOneDecision,
	SystemOneLedgerEntry,
} from '../../shared/local-models/system-one-ledger';
import { recordPianolaEvent, getPianolaEvents } from './pianola-events';
import { getAggregatedStats, clearAggregationCache } from './aggregations';
import { getModelUsage } from './model-usage';
import type { ModelUsage, ModelUsageNames } from '../../shared/local-models/model-usage';
import {
	getQuerySourceTotals,
	getQuerySourceByDay,
	clearDelegationCache,
	type QuerySourceTotals,
	type QuerySourceDay,
} from './delegation';
import {
	insertImageAnnotation,
	countImageAnnotations,
	countImageAnnotationsSince,
} from './image-annotations';
import {
	incrementShortcutUsage,
	getShortcutUsageByDay,
	getShortcutUsageTotal,
	getShortcutUsageByShortcut,
} from './shortcut-usage';
import {
	recordTokenSpeedSample,
	getTokenSpeedSources,
	getTokenHourPeaks,
	raiseTokenHourPeaks,
	rememberThroughputRecord,
	clearTokenSpeedCache,
	type StoredTokenHourPeaks,
} from './token-speed';
import type { ThroughputRecord } from '../../shared/throughputLevels';
import type { TokenHourPeaks, TokenSpeedSample, TokenSpeedSource } from '../../shared/tokenSpeed';
import {
	getTokenTotalsByAgentType,
	getTranscriptTokenTotals,
	setTranscriptTokenTotals,
	type StoredTranscriptTokenTotals,
	getQueryBusyIntervals,
	incrementActivityCounter,
	getActivityCounts,
	clearConductorActivityCache,
} from './conductor-activity';
import type { AgentTypeTokenTotals } from '../../shared/leaderboardActivity';
import type { ActivityCounter, ActivityCounts } from '../../shared/activityCounters';
import type { AgentBusyInterval } from '../../shared/agentActivityWeeks';
import { recordWindowOpened, getMultiWindowUsage } from './multi-window-usage';
import type {
	ShortcutUsageDay,
	ShortcutUsageByShortcut,
	MultiWindowUsage,
} from '../../shared/stats-types';
import { captureException } from '../utils/sentry';

/**
 * Errno codes that mean a WAL/SHM sidecar could not be removed for an
 * environmental reason rather than a Maestro defect: the file is still held
 * open by another process (EBUSY - the usual Windows result when a second
 * instance or a worktree build has the database open), we lack permission to
 * unlink it (EPERM/EACCES/EROFS), or it vanished between the existsSync check
 * and the unlink (ENOENT). Removal is best-effort, so none of these deserve a
 * Sentry report (MAESTRO-TX).
 */
const EXPECTED_SIDECAR_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EROFS', 'ENOENT']);

/**
 * The least share of the file that must be free pages before `vacuumIfNeeded`
 * rewrites it. VACUUM copies the whole database on the main thread, about a
 * second for each 200 MB, and a large file alone is no reason to pay that.
 */
const VACUUM_MIN_FREE_SHARE = 0.25;

function isExpectedSidecarError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return typeof code === 'string' && EXPECTED_SIDECAR_ERROR_CODES.has(code);
}

/**
 * The one-shot notice for a damaged database that `initialize()` replaced.
 * Exported for tests.
 */
export function describeRecovery(
	recovery: CorruptionRecoveryResult,
	opened: boolean
): StatsInitializationResult {
	const kept = recovery.corruptedPath
		? ` The damaged file was kept at ${recovery.corruptedPath}.`
		: '';
	let userMessage: string;
	if (!opened) {
		userMessage =
			'The usage statistics database was damaged and could not be recreated, so usage is not being recorded this session.' +
			kept;
	} else if (recovery.restoredFromBackup) {
		const backupDay = recovery.backupPath?.match(/(\d{4}-\d{2}-\d{2})$/)?.[1];
		userMessage =
			`The usage statistics database was damaged and has been restored from ${backupDay ? `the backup of ${backupDay}` : 'a backup'}. Usage recorded after that backup is no longer shown.` +
			kept;
	} else {
		userMessage =
			'The usage statistics database was damaged and no usable backup was found, so a new one was started. Earlier Usage Dashboard history is no longer shown.' +
			kept;
	}
	return {
		success: opened,
		wasReset: true,
		backupPath: recovery.corruptedPath,
		error: recovery.error,
		userMessage,
	};
}

/**
 * StatsDB manages the SQLite database for usage statistics.
 */
export class StatsDB {
	private db: Database.Database | null = null;
	private dbPath: string;
	private initialized = false;
	/**
	 * True when main startup armed deferred initialization so `stats.db` is not
	 * opened before the primary window shell loads. Any early caller hitting
	 * `isReady()`, `database`, `getInitializationResult()`, `vacuum()`, or
	 * `checkIntegrity()` synchronously triggers `ensureInitialized()` on demand.
	 */
	private deferredInitPending = false;
	/** True when a deferred initialization attempt failed and should not retry on every call. */
	private deferredInitFailed = false;
	/** Optional error handler invoked once when deferred initialization fails. */
	private deferredInitOnError: ((error: unknown) => void) | null = null;
	/** Set when `initialize()` had to replace a damaged database; see getInitializationResult. */
	private initializationResult: StatsInitializationResult | null = null;
	/** Unref'd deferred maintenance timer for daily backup and weekly VACUUM. */
	private maintenanceTimer: ReturnType<typeof setTimeout> | null = null;

	constructor() {
		this.dbPath = path.join(app.getPath('userData'), 'stats.db');
	}

	// ============================================================================
	// Database Accessor
	// ============================================================================

	/**
	 * Get the underlying database handle, throwing if not initialized.
	 * Replaces the repeated `if (!this.db) throw` guard clauses.
	 */
	get database(): Database.Database {
		if (!this.initialized && this.deferredInitPending) {
			this.ensureInitialized();
		}
		if (!this.initialized || !this.db) throw new Error('Database not initialized');
		return this.db;
	}

	// ============================================================================
	// Lifecycle
	// ============================================================================

	/**
	 * Arm deferred initialization so `stats.db` is not opened synchronously
	 * before window creation. The database opens either when the deferred startup
	 * tick calls `ensureStatsInitialized()` or on demand when any caller accesses
	 * `isReady()`, `database`, `getInitializationResult()`, `vacuum()`, or
	 * `checkIntegrity()`.
	 */
	armDeferredInitialize(onError?: (error: unknown) => void): void {
		if (this.initialized && this.db) return;
		this.deferredInitPending = true;
		this.deferredInitFailed = false;
		this.deferredInitOnError = onError ?? null;
	}

	/**
	 * Ensure the database is initialized once. Safe to call repeatedly or from
	 * deferred startup and early IPC handlers alike. Returns true when ready,
	 * false if initialization failed.
	 */
	ensureInitialized(): boolean {
		if (this.initialized && this.db) {
			this.deferredInitPending = false;
			return true;
		}
		if (this.deferredInitFailed) {
			return false;
		}
		const onError = this.deferredInitOnError;
		this.deferredInitPending = false;
		this.deferredInitOnError = null;
		try {
			this.initialize();
			return true;
		} catch (error) {
			this.deferredInitFailed = true;
			onError?.(error);
			return false;
		}
	}

	/**
	 * Async wrapper around `ensureInitialized()` for deferred startup and
	 * async callers awaiting stats readiness.
	 */
	async ensureStatsInitialized(): Promise<boolean> {
		return this.ensureInitialized();
	}

	/**
	 * Initialize the database - create file, tables, and indexes.
	 *
	 * If the database is corrupted, this method will:
	 * 1. Backup the corrupted database file
	 * 2. Delete the corrupted file and any associated WAL/SHM files
	 * 3. Create a fresh database
	 */
	initialize(): void {
		this.deferredInitPending = false;
		this.deferredInitFailed = false;
		this.deferredInitOnError = null;
		if (this.initialized) {
			return;
		}

		try {
			const dir = path.dirname(this.dbPath);
			if (!fs.existsSync(dir)) {
				fs.mkdirSync(dir, { recursive: true });
			}

			const dbExists = fs.existsSync(this.dbPath);

			if (dbExists) {
				const db = this.openWithCorruptionHandling();
				if (!db) {
					throw new Error('Failed to open or recover database');
				}
				this.db = db;
			} else {
				this.db = new Database(this.dbPath);
			}

			// Enable WAL mode and tuned pragmas for lower latency and bounded memory
			this.db.pragma('journal_mode = WAL');
			this.db.pragma('synchronous = NORMAL');
			this.db.pragma('busy_timeout = 5000');
			this.db.pragma('temp_store = MEMORY');
			this.db.pragma('cache_size = -16000');

			// Create the _meta table for internal key-value storage
			this.db.prepare(CREATE_META_TABLE_SQL).run();

			// Run migrations
			runMigrations(this.db);

			this.initialized = true;
			logger.info(`Stats database initialized at ${this.dbPath}`, LOG_CONTEXT);

			// Defer upgraded-profile index creation, daily backup (incremental async
			// db.backup), and weekly VACUUM off synchronous startup so app launch
			// never blocks on full table index scans, DB copy, or vacuum I/O.
			this.scheduleDeferredMaintenance();
		} catch (error) {
			this.cancelDeferredMaintenance();
			// Close directly without flushing: the schema may be missing or half-migrated.
			const closing = this.db;
			if (closing) {
				try {
					closing.close();
				} catch {
					// Ignore close errors so the original initialization failure propagates
				}
				this.db = null;
			}
			this.initialized = false;
			this.clearStatementCaches(closing);
			logger.error(`Failed to initialize stats database: ${error}`, LOG_CONTEXT);
			throw error;
		}
	}

	private cancelDeferredMaintenance(): void {
		if (this.maintenanceTimer) {
			clearTimeout(this.maintenanceTimer);
			this.maintenanceTimer = null;
		}
	}

	private scheduleDeferredMaintenance(): void {
		this.cancelDeferredMaintenance();
		const timer = setTimeout(() => {
			if (this.maintenanceTimer === timer) {
				this.maintenanceTimer = null;
			}
			if (!this.initialized || !this.db) return;
			void this.runDeferredMaintenance();
		}, 10_000);
		if (typeof timer.unref === 'function') {
			timer.unref();
		}
		this.maintenanceTimer = timer;
	}

	private async runDeferredMaintenance(): Promise<void> {
		if (!this.initialized || !this.db) return;
		this.ensureDeferredIndexes();
		if (!this.initialized || !this.db) return;
		await this.createDailyBackupIfNeeded();
		if (!this.initialized || !this.db) return;
		this.vacuumIfNeededWeekly();
	}

	/**
	 * Build non-blocking performance indexes on upgraded profiles off the
	 * synchronous boot path (fresh databases already receive them via schema.ts).
	 */
	private ensureDeferredIndexes(): void {
		if (!this.initialized || !this.db) return;
		try {
			this.db.prepare(CREATE_QUERY_SOURCE_TIME_INDEX_SQL).run();
		} catch (error) {
			void captureException(error);
			logger.warn(`Failed to create deferred stats indexes: ${error}`, LOG_CONTEXT);
		}
	}

	private clearStatementCaches(db?: Database.Database | null): void {
		clearDatabaseStatements(db);
		// These keep their own statement caches rather than the per-database one.
		clearLocalModelRunsCache();
		clearProxyRequestsCache();
		clearSystemOneDecisionsCache();
		clearTokenSpeedCache();
		clearConductorActivityCache();
		clearAggregationCache();
		clearDelegationCache();
	}

	/**
	 * Close the database connection.
	 *
	 * Flushes the query-event write buffer first. Buffered events are persisted
	 * by a `before-quit` listener of their own, but listener order across modules
	 * is not guaranteed and the quit handler re-emits `before-quit`, so that flush
	 * could land *after* this close - writing against a dead connection, throwing,
	 * and losing the batch (MAESTRO-ZC). Flushing here means the last events of a
	 * session are written while the handle is unambiguously open, and the later
	 * listener finds an empty buffer and no-ops.
	 *
	 * Only the lifecycle close does this. The corruption-recovery paths close
	 * `this.db` directly, on purpose: flushing into a database we already believe
	 * is corrupt would just turn one fault into two.
	 */
	close(): void {
		this.cancelDeferredMaintenance();
		this.deferredInitPending = false;
		this.deferredInitFailed = false;
		this.deferredInitOnError = null;
		if (this.db) {
			flushQueryEventsSync();
			// Ensure short-lived sessions that exit before the deferred maintenance
			// timer fires still produce today's daily backup while the handle is open
			// (weekly VACUUM remains deferred).
			this.createDailyBackupSyncIfNeeded();

			const closing = this.db;
			closing.close();
			this.db = null;
			this.initialized = false;

			this.clearStatementCaches(closing);

			logger.info('Stats database closed', LOG_CONTEXT);
		}
	}

	/**
	 * Check if database is initialized and ready
	 */
	isReady(): boolean {
		if (!this.initialized && this.deferredInitPending) {
			this.ensureInitialized();
		}
		return this.initialized && this.db !== null;
	}

	/**
	 * Get the database file path
	 */
	getDbPath(): string {
		return this.dbPath;
	}

	/**
	 * Get the database file size in bytes.
	 */
	getDatabaseSize(): number {
		try {
			const stats = fs.statSync(this.dbPath);
			return stats.size;
		} catch {
			return 0;
		}
	}

	// ============================================================================
	// VACUUM
	// ============================================================================

	/**
	 * Run VACUUM on the database to reclaim unused space and optimize structure.
	 */
	vacuum(): { success: boolean; bytesFreed: number; error?: string } {
		if (!this.initialized && this.deferredInitPending) {
			this.ensureInitialized();
		}
		if (!this.db) {
			return { success: false, bytesFreed: 0, error: 'Database not initialized' };
		}

		try {
			const sizeBefore = this.getDatabaseSize();
			logger.info(
				`Starting VACUUM (current size: ${(sizeBefore / 1024 / 1024).toFixed(2)} MB)`,
				LOG_CONTEXT
			);

			this.db.prepare('VACUUM').run();

			const sizeAfter = this.getDatabaseSize();
			const bytesFreed = sizeBefore - sizeAfter;

			logger.info(
				`VACUUM completed: ${(sizeBefore / 1024 / 1024).toFixed(2)} MB -> ${(sizeAfter / 1024 / 1024).toFixed(2)} MB (freed ${(bytesFreed / 1024 / 1024).toFixed(2)} MB)`,
				LOG_CONTEXT
			);

			return { success: true, bytesFreed };
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			logger.error(`VACUUM failed: ${errorMessage}`, LOG_CONTEXT);
			return { success: false, bytesFreed: 0, error: errorMessage };
		}
	}

	/** The share of the database file that is free pages, from 0 to 1. */
	private getFreeShare(): number {
		if (!this.db) return 0;
		const pages = Number(this.db.pragma('page_count', { simple: true }));
		const free = Number(this.db.pragma('freelist_count', { simple: true }));
		return pages > 0 ? free / pages : 0;
	}

	/**
	 * Conditionally vacuum the database: only when it exceeds a size threshold
	 * AND enough of it is free pages (`VACUUM_MIN_FREE_SHARE`) to give back.
	 *
	 * @param thresholdBytes - Size threshold in bytes (default: 100MB)
	 */
	vacuumIfNeeded(thresholdBytes: number = 100 * 1024 * 1024): {
		vacuumed: boolean;
		databaseSize: number;
		result?: { success: boolean; bytesFreed: number; error?: string };
	} {
		const databaseSize = this.getDatabaseSize();

		if (databaseSize < thresholdBytes) {
			logger.debug(
				`Database size (${(databaseSize / 1024 / 1024).toFixed(2)} MB) below vacuum threshold (${(thresholdBytes / 1024 / 1024).toFixed(2)} MB), skipping VACUUM`,
				LOG_CONTEXT
			);
			return { vacuumed: false, databaseSize };
		}

		const freeShare = this.getFreeShare();
		const freePercent = (freeShare * 100).toFixed(1);
		if (freeShare < VACUUM_MIN_FREE_SHARE) {
			logger.debug(`Only ${freePercent}% of the database is free, skipping VACUUM`, LOG_CONTEXT);
			return { vacuumed: false, databaseSize };
		}

		logger.info(
			`Database size (${(databaseSize / 1024 / 1024).toFixed(2)} MB) exceeds vacuum threshold (${(thresholdBytes / 1024 / 1024).toFixed(2)} MB) with ${freePercent}% free, running VACUUM`,
			LOG_CONTEXT
		);

		const result = this.vacuum();
		return { vacuumed: true, databaseSize, result };
	}

	/**
	 * Run VACUUM only if it hasn't been run in the last 7 days.
	 *
	 * Stores the last vacuum timestamp in the database's _meta table
	 * instead of an external file.
	 *
	 * @param intervalMs - Minimum time between vacuums (default: 7 days)
	 */
	private vacuumIfNeededWeekly(intervalMs: number = 7 * 24 * 60 * 60 * 1000): void {
		try {
			// Read last vacuum timestamp from _meta table
			const row = this.database
				.prepare("SELECT value FROM _meta WHERE key = 'last_vacuum_at'")
				.get() as { value: string } | undefined;

			const lastVacuum = row ? parseInt(row.value, 10) || 0 : 0;
			const now = Date.now();
			const timeSinceLastVacuum = now - lastVacuum;

			if (timeSinceLastVacuum < intervalMs) {
				const daysRemaining = ((intervalMs - timeSinceLastVacuum) / (24 * 60 * 60 * 1000)).toFixed(
					1
				);
				logger.debug(
					`Skipping VACUUM (last run ${((now - lastVacuum) / (24 * 60 * 60 * 1000)).toFixed(1)} days ago, next in ${daysRemaining} days)`,
					LOG_CONTEXT
				);
				return;
			}

			// Run VACUUM if database is large enough
			const result = this.vacuumIfNeeded();

			if (result.vacuumed) {
				// Update timestamp in _meta table
				this.database
					.prepare("INSERT OR REPLACE INTO _meta (key, value) VALUES ('last_vacuum_at', ?)")
					.run(String(now));
				logger.info('Updated VACUUM timestamp in _meta table', LOG_CONTEXT);
			}
		} catch (error) {
			void captureException(error);
			// Non-fatal - log and continue
			logger.warn(`Failed to check/update VACUUM schedule: ${error}`, LOG_CONTEXT);
		}
	}

	// ============================================================================
	// Integrity & Corruption Handling
	// ============================================================================

	/**
	 * Check the integrity of the database using SQLite's PRAGMA integrity_check.
	 */
	checkIntegrity(): IntegrityCheckResult {
		if (!this.initialized && this.deferredInitPending) {
			this.ensureInitialized();
		}
		if (!this.db) {
			return { ok: false, errors: ['Database not initialized'] };
		}

		try {
			const result = this.db.pragma('integrity_check') as Array<{ integrity_check: string }>;

			if (result.length === 1 && result[0].integrity_check === 'ok') {
				return { ok: true, errors: [] };
			}

			const errors = result.map((row) => row.integrity_check);
			return { ok: false, errors };
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			return { ok: false, errors: [errorMessage] };
		}
	}

	/**
	 * Checkpoint WAL to flush pending writes into the main database file,
	 * then copy the database file to the destination path.
	 *
	 * Plain fs.copyFileSync on a WAL-mode database can produce an incomplete
	 * copy because committed data may still reside in the -wal file.
	 * PRAGMA wal_checkpoint(TRUNCATE) forces all WAL content into the main
	 * file and resets the WAL, making the .db file self-contained.
	 */
	private safeBackupCopy(destPath: string): void {
		if (this.db) {
			this.db.pragma('wal_checkpoint(TRUNCATE)');
		}
		fs.copyFileSync(this.dbPath, destPath);
	}

	/**
	 * Create a backup of the current database file.
	 */
	backupDatabase(): BackupResult {
		try {
			if (!fs.existsSync(this.dbPath)) {
				return { success: false, error: 'Database file does not exist' };
			}

			const timestamp = Date.now();
			const backupPath = `${this.dbPath}.backup.${timestamp}`;

			this.safeBackupCopy(backupPath);

			logger.info(`Created database backup at ${backupPath}`, LOG_CONTEXT);
			return { success: true, backupPath };
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			logger.error(`Failed to create database backup: ${errorMessage}`, LOG_CONTEXT);
			return { success: false, error: errorMessage };
		}
	}

	// ============================================================================
	// Daily Backup System
	// ============================================================================

	private cleanupTempBackup(tmpPath: string): void {
		try {
			fs.unlinkSync(tmpPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
				logger.warn(`Failed to clean up temporary daily backup ${tmpPath}: ${error}`, LOG_CONTEXT);
			}
		}
	}

	/**
	 * Synchronous daily backup fallback used during `close()` when the deferred
	 * maintenance timer has not yet produced today's backup.
	 */
	private createDailyBackupSyncIfNeeded(): void {
		try {
			if (!this.initialized || !this.db || !fs.existsSync(this.dbPath)) {
				return;
			}

			const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
			const dailyBackupPath = `${this.dbPath}.daily.${today}`;

			if (fs.existsSync(dailyBackupPath)) {
				return;
			}

			this.safeBackupCopy(dailyBackupPath);
			logger.info(`Created daily backup: ${dailyBackupPath}`, LOG_CONTEXT);

			this.rotateOldBackups(7);
		} catch (error) {
			void captureException(error);
			logger.warn(`Failed to create daily backup: ${error}`, LOG_CONTEXT);
		}
	}

	/**
	 * Create a daily backup if one hasn't been created today.
	 * Uses better-sqlite3's incremental async `db.backup()` staged to a unique
	 * sibling `.tmp` file and atomically renamed on completion so an interrupted
	 * backup never leaves a partial file at the dated path. Falls back to
	 * `safeBackupCopy()` when `db.backup` is unavailable (e.g. mocked handles).
	 * Automatically rotates old backups to keep only the last 7 days.
	 */
	private async createDailyBackupIfNeeded(): Promise<void> {
		try {
			const db = this.db;
			if (!this.initialized || !db || !fs.existsSync(this.dbPath)) {
				return;
			}

			const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
			const dailyBackupPath = `${this.dbPath}.daily.${today}`;

			// Check if today's backup already exists
			if (fs.existsSync(dailyBackupPath)) {
				logger.debug(`Daily backup already exists for ${today}`, LOG_CONTEXT);
				return;
			}

			if (typeof db.backup === 'function') {
				const tmpBackupPath = `${dailyBackupPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
				try {
					await db.backup(tmpBackupPath);
					if (fs.existsSync(dailyBackupPath)) {
						// Another path (such as close()) already created today's backup
						this.cleanupTempBackup(tmpBackupPath);
						return;
					}
					fs.renameSync(tmpBackupPath, dailyBackupPath);
				} catch (backupError) {
					this.cleanupTempBackup(tmpBackupPath);
					throw backupError;
				}
			} else {
				// Fallback when db.backup is unavailable (e.g. mocked DB handles)
				this.safeBackupCopy(dailyBackupPath);
			}
			logger.info(`Created daily backup: ${dailyBackupPath}`, LOG_CONTEXT);

			// Rotate old backups (keep last 7 days)
			this.rotateOldBackups(7);
		} catch (error) {
			void captureException(error);
			logger.warn(`Failed to create daily backup: ${error}`, LOG_CONTEXT);
		}
	}

	/**
	 * Remove daily backups older than the specified number of days.
	 */
	private rotateOldBackups(keepDays: number): void {
		try {
			const dir = path.dirname(this.dbPath);
			const baseName = path.basename(this.dbPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			const files = fs.readdirSync(dir);

			const cutoffDate = new Date();
			cutoffDate.setDate(cutoffDate.getDate() - keepDays);
			const cutoffStr = cutoffDate.toISOString().split('T')[0];

			let removedCount = 0;
			for (const file of files) {
				// Match daily backup pattern: stats.db.daily.YYYY-MM-DD
				const dailyMatch = file.match(new RegExp(`^${baseName}\\.daily\\.(\\d{4}-\\d{2}-\\d{2})$`));
				if (dailyMatch) {
					const backupDate = dailyMatch[1];
					if (backupDate < cutoffStr) {
						const fullPath = path.join(dir, file);
						fs.unlinkSync(fullPath);
						removedCount++;
						logger.debug(`Removed old daily backup: ${file}`, LOG_CONTEXT);
					}
				}
			}

			if (removedCount > 0) {
				logger.info(`Rotated ${removedCount} old daily backup(s)`, LOG_CONTEXT);
			}
		} catch (error) {
			void captureException(error);
			logger.warn(`Failed to rotate old backups: ${error}`, LOG_CONTEXT);
		}
	}

	/**
	 * Get available daily backups sorted by date (newest first).
	 */
	getAvailableBackups(): Array<{ path: string; date: string; size: number }> {
		try {
			const dir = path.dirname(this.dbPath);
			const baseName = path.basename(this.dbPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			const files = fs.readdirSync(dir);
			const backups: Array<{ path: string; date: string; size: number }> = [];

			for (const file of files) {
				// Match daily backup pattern
				const dailyMatch = file.match(new RegExp(`^${baseName}\\.daily\\.(\\d{4}-\\d{2}-\\d{2})$`));
				if (dailyMatch) {
					const fullPath = path.join(dir, file);
					const stats = fs.statSync(fullPath);
					backups.push({
						path: fullPath,
						date: dailyMatch[1],
						size: stats.size,
					});
				}

				// Also include timestamp-based backups (legacy format)
				const timestampMatch = file.match(new RegExp(`^${baseName}\\.backup\\.(\\d+)$`));
				if (timestampMatch) {
					const fullPath = path.join(dir, file);
					const stats = fs.statSync(fullPath);
					const timestamp = parseInt(timestampMatch[1], 10);
					const date = new Date(timestamp).toISOString().split('T')[0];
					backups.push({
						path: fullPath,
						date: date,
						size: stats.size,
					});
				}
			}

			// Sort by date descending (newest first)
			return backups.sort((a, b) => b.date.localeCompare(a.date));
		} catch (error) {
			void captureException(error);
			logger.warn(`Failed to list backups: ${error}`, LOG_CONTEXT);
			return [];
		}
	}

	/**
	 * Restore database from a backup file.
	 * Returns true if restoration was successful.
	 */
	restoreFromBackup(backupPath: string): boolean {
		try {
			if (!fs.existsSync(backupPath)) {
				logger.error(`Backup file does not exist: ${backupPath}`, LOG_CONTEXT);
				return false;
			}

			// Close current database if open
			this.cancelDeferredMaintenance();
			if (this.db) {
				try {
					this.db.close();
				} catch {
					// Ignore errors closing database
				}
				this.db = null;
				this.initialized = false;
			}

			// Remove WAL and SHM files if they exist
			const walPath = `${this.dbPath}-wal`;
			const shmPath = `${this.dbPath}-shm`;
			if (fs.existsSync(walPath)) fs.unlinkSync(walPath);
			if (fs.existsSync(shmPath)) fs.unlinkSync(shmPath);

			// Remove current database if it exists
			if (fs.existsSync(this.dbPath)) {
				fs.unlinkSync(this.dbPath);
			}

			// Copy backup to main database path
			fs.copyFileSync(backupPath, this.dbPath);
			logger.info(`Restored database from backup: ${backupPath}`, LOG_CONTEXT);

			return true;
		} catch (error) {
			void captureException(error);
			logger.error(`Failed to restore from backup: ${error}`, LOG_CONTEXT);
			return false;
		}
	}

	/**
	 * Handle a corrupted database by attempting to restore from the latest backup.
	 * If no backup is available, creates a fresh database.
	 */
	private recoverFromCorruption(): CorruptionRecoveryResult {
		logger.warn('Attempting to recover from database corruption...', LOG_CONTEXT);
		let corruptedPath: string | undefined;

		try {
			// Close current database if open
			this.cancelDeferredMaintenance();
			if (this.db) {
				try {
					this.db.close();
				} catch {
					// Ignore errors closing corrupted database
				}
				this.db = null;
				this.initialized = false;
			}

			// First, backup the corrupted database for forensics
			if (fs.existsSync(this.dbPath)) {
				const timestamp = Date.now();
				const corruptedBackupPath = `${this.dbPath}.corrupted.${timestamp}`;
				try {
					fs.renameSync(this.dbPath, corruptedBackupPath);
					corruptedPath = corruptedBackupPath;
					logger.warn(`Corrupted database moved to: ${corruptedBackupPath}`, LOG_CONTEXT);
				} catch {
					logger.error('Failed to backup corrupted database', LOG_CONTEXT);
					fs.unlinkSync(this.dbPath);
				}
			}

			// Delete WAL and SHM files
			const walPath = `${this.dbPath}-wal`;
			const shmPath = `${this.dbPath}-shm`;
			if (fs.existsSync(walPath)) fs.unlinkSync(walPath);
			if (fs.existsSync(shmPath)) fs.unlinkSync(shmPath);

			// Try to restore from the latest backup
			const backups = this.getAvailableBackups();
			for (const backup of backups) {
				logger.info(
					`Attempting to restore from backup: ${backup.path} (${backup.date})`,
					LOG_CONTEXT
				);

				// Remove stale WAL/SHM sidecar files from backup before validating.
				// These leftovers from previous sessions can cause false integrity failures.
				this.removeStaleWalFiles(backup.path);

				// Try to validate the backup before restoring
				try {
					const testDb = new Database(backup.path, { readonly: true });
					const result = testDb.pragma('integrity_check') as Array<{ integrity_check: string }>;
					testDb.close();

					if (result.length === 1 && result[0].integrity_check === 'ok') {
						// Backup is valid, restore it
						if (this.restoreFromBackup(backup.path)) {
							logger.info(
								`Successfully restored database from backup: ${backup.date}`,
								LOG_CONTEXT
							);
							return {
								recovered: true,
								backupPath: backup.path,
								restoredFromBackup: true,
								corruptedPath,
							};
						}
					} else {
						logger.warn(
							`Backup ${backup.date} failed integrity check, trying next...`,
							LOG_CONTEXT
						);
					}
				} catch (error) {
					void captureException(error);
					logger.warn(`Backup ${backup.date} is unreadable: ${error}, trying next...`, LOG_CONTEXT);
				}
			}

			// No valid backup found, will create fresh database
			logger.warn('No valid backup found, will create fresh database', LOG_CONTEXT);
			return {
				recovered: true,
				restoredFromBackup: false,
				corruptedPath,
			};
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			logger.error(`Failed to recover from database corruption: ${errorMessage}`, LOG_CONTEXT);
			return {
				recovered: false,
				error: errorMessage,
				corruptedPath,
			};
		}
	}

	/**
	 * Remove stale WAL and SHM sidecar files of a BACKUP, which is a complete file
	 * on its own. Never for the live database, whose WAL can hold committed rows.
	 */
	private removeStaleWalFiles(dbFilePath: string): void {
		const walPath = `${dbFilePath}-wal`;
		const shmPath = `${dbFilePath}-shm`;
		try {
			if (fs.existsSync(walPath)) {
				fs.unlinkSync(walPath);
				logger.debug(`Removed stale WAL file: ${walPath}`, LOG_CONTEXT);
			}
			if (fs.existsSync(shmPath)) {
				fs.unlinkSync(shmPath);
				logger.debug(`Removed stale SHM file: ${shmPath}`, LOG_CONTEXT);
			}
		} catch (error) {
			// Best-effort cleanup: the sidecars are only removed to avoid a false
			// corruption verdict, and SQLite recovers from a live WAL on its own.
			// The listed codes all mean "another process still holds these files"
			// or "we may not touch them" - environmental, never a Maestro bug.
			// EBUSY in particular is the normal Windows result when a second
			// instance (or a worktree build) has the database open (MAESTRO-TX).
			if (!isExpectedSidecarError(error)) {
				void captureException(error);
			}
			logger.warn(`Failed to remove stale WAL/SHM files for ${dbFilePath}: ${error}`, LOG_CONTEXT);
		}
	}

	/**
	 * Attempt to open and validate a database, handling corruption if detected.
	 *
	 * A WAL left by a crash stays where it is: it can hold rows that were committed
	 * and never checkpointed, and SQLite replays it on open (a torn tail is skipped
	 * by its checksums).
	 */
	private openWithCorruptionHandling(): Database.Database | null {
		let db: Database.Database | null = null;
		try {
			db = new Database(this.dbPath);

			const result = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
			if (result.length === 1 && result[0].integrity_check === 'ok') {
				return db;
			}

			const errors = result.map((row) => row.integrity_check);
			logger.error(`Database integrity check failed: ${errors.join(', ')}`, LOG_CONTEXT);

			db.close();
		} catch (error) {
			db?.close();
			// Only SQLite saying the file is damaged justifies moving it aside. A
			// native addon built for the wrong runtime (NODE_MODULE_VERSION
			// mismatch), a lock, or a permission error throws from the same
			// constructor against a perfectly healthy file; "recovering" from
			// those renamed the user's whole history to stats.db.corrupted.* and
			// left the Usage Dashboard empty. Leave the file alone and fail init.
			if (!isSqliteCorruptionError(error)) throw error;
			void captureException(error);
			logger.error(`Failed to open database: ${error}`, LOG_CONTEXT);
		}

		const recoveryResult = this.recoverFromCorruption();
		if (!recoveryResult.recovered) {
			logger.error('Database corruption recovery failed, creating fresh database', LOG_CONTEXT);
		}

		// Always ensure a valid database exists after recovery attempt
		try {
			if (!fs.existsSync(this.dbPath)) {
				// No file exists (recovery may not have restored a backup) - create fresh
				const db = new Database(this.dbPath);
				logger.info('Fresh database created after corruption recovery', LOG_CONTEXT);
				this.initializationResult = describeRecovery(recoveryResult, true);
				return db;
			}
			const db = new Database(this.dbPath);
			logger.info('Database opened after corruption recovery', LOG_CONTEXT);
			this.initializationResult = describeRecovery(recoveryResult, true);
			return db;
		} catch (error) {
			void captureException(error);
			logger.error(`Failed to create database after recovery: ${error}`, LOG_CONTEXT);
			this.initializationResult = describeRecovery(recoveryResult, false);
			return null;
		}
	}

	// ============================================================================
	// Migration Queries (delegated)
	// ============================================================================

	getMigrationHistory(): MigrationRecord[] {
		return getMigrationHistory(this.database);
	}

	getCurrentVersion(): number {
		return getCurrentVersion(this.database);
	}

	getTargetVersion(): number {
		return getTargetVersion();
	}

	hasPendingMigrations(): boolean {
		return hasPendingMigrations(this.database);
	}

	// ============================================================================
	// Query Events (delegated)
	// ============================================================================

	insertQueryEvent(event: Omit<QueryEvent, 'id'>): string {
		return insertQueryEvent(this.database, event);
	}

	getQueryEvents(range: StatsTimeRange, filters?: StatsFilters): QueryEvent[] {
		return getQueryEvents(this.database, range, filters);
	}

	// ============================================================================
	// Auto Run (delegated)
	// ============================================================================

	insertAutoRunSession(session: Omit<AutoRunSession, 'id'>): string {
		return insertAutoRunSession(this.database, session);
	}

	updateAutoRunSession(id: string, updates: Partial<AutoRunSession>): boolean {
		return updateAutoRunSession(this.database, id, updates);
	}

	getAutoRunSessions(range: StatsTimeRange): AutoRunSession[] {
		return getAutoRunSessions(this.database, range);
	}

	insertAutoRunTask(task: Omit<AutoRunTask, 'id'>): string {
		return insertAutoRunTask(this.database, task);
	}

	getAutoRunTasks(autoRunSessionId: string): AutoRunTask[] {
		return getAutoRunTasks(this.database, autoRunSessionId);
	}

	finishAutoRunSession(
		id: string,
		duration: number,
		tasksCompleted: number,
		tasksTotal?: number
	): boolean {
		return finishAutoRunSession(this.database, id, duration, tasksCompleted, tasksTotal);
	}

	getAutoRunTurnsByHour(range: StatsTimeRange): AutoRunTurnsByHour[] {
		return getAutoRunTurnsByHour(this.database, range);
	}

	// ============================================================================
	// Resilience Events (delegated)
	// ============================================================================

	recordResilienceEvent(event: ResilienceEvent): string {
		return recordResilienceEvent(this.database, event);
	}

	getResilienceEvents(range: StatsTimeRange): ResilienceEvent[] {
		return getResilienceEvents(this.database, range);
	}

	// ============================================================================
	// Auto Drive Events (delegated)
	// ============================================================================

	recordAutoDriveEvent(event: AutoDriveEvent): string {
		return recordAutoDriveEvent(this.database, event);
	}

	getAutoDriveEvents(range: StatsTimeRange): AutoDriveEvent[] {
		return getAutoDriveEvents(this.database, range);
	}

	// ============================================================================
	// Refusal Events (delegated)
	// ============================================================================

	recordRefusalEvent(event: RefusalEvent): boolean {
		return recordRefusalEvent(this.database, event);
	}

	importRefusalEvents(events: readonly RefusalEvent[]): number {
		return importRefusalEvents(this.database, events);
	}

	setRefusalOutcome(id: string, outcome: RefusalOutcome): boolean {
		return setRefusalOutcome(this.database, id, outcome);
	}

	getRefusalEvents(range: StatsTimeRange): RefusalEvent[] {
		return getRefusalEvents(this.database, range);
	}

	getRefusalsSince(): number | null {
		return getRefusalsSince(this.database);
	}

	getAgentTurnDays(since: number): AgentTurnDay[] {
		return getAgentTurnDays(this.database, since);
	}

	// ============================================================================
	// Wizard Runs (delegated)
	// ============================================================================

	recordWizardRun(run: WizardRun): string {
		return recordWizardRun(this.database, run);
	}

	getWizardRuns(range: StatsTimeRange): WizardRun[] {
		return getWizardRuns(this.database, range);
	}

	// ============================================================================
	// Local Model Runs (delegated)
	// ============================================================================

	recordLocalModelRun(run: Omit<LocalModelRun, 'id'>): string {
		return recordLocalModelRun(this.database, run);
	}

	getLocalModelRuns(range: StatsTimeRange): LocalModelRun[] {
		return getLocalModelRuns(this.database, range);
	}

	// ============================================================================
	// Token Proxy Requests (delegated)
	// ============================================================================

	recordProxyRequest(request: Omit<ProxyRequest, 'id'>): string {
		return recordProxyRequest(this.database, request);
	}

	getProxyRequestUsage(range: StatsTimeRange): ProxyRequestUsage {
		return getProxyRequestUsage(this.database, range);
	}

	findRecordedProxyConversation(
		conversationKey: string
	): ReturnType<typeof findRecordedProxyConversation> {
		return findRecordedProxyConversation(this.database, conversationKey);
	}

	getRecentProxyCompressions(limit: number): ProxyCompressionEntry[] {
		return getRecentProxyCompressions(this.database, limit);
	}

	// ============================================================================
	// Model Usage (delegated)
	// ============================================================================

	getModelUsage(range: StatsTimeRange, names?: ModelUsageNames): ModelUsage {
		return getModelUsage(this.database, range, names);
	}

	// ============================================================================
	// System One Decisions (delegated)
	// ============================================================================

	recordSystemOneDecision(decision: SystemOneDecision): string {
		return insertSystemOneDecision(this.database, decision);
	}

	getSystemOneDecisions(read: SystemOneDecisionsRead): {
		entries: SystemOneLedgerEntry[];
		total: number;
	} {
		return getSystemOneDecisions(this.database, read);
	}

	getSystemOneAgentSpend(since: number): SystemOneAgentSpendRow[] {
		return getSystemOneAgentSpend(this.database, since);
	}

	pruneSystemOneDecisions(cutoffMs: number): number {
		return pruneSystemOneDecisions(this.database, cutoffMs);
	}

	// ============================================================================
	// Session Lifecycle (delegated)
	// ============================================================================

	recordSessionCreated(event: Omit<SessionLifecycleEvent, 'id' | 'closedAt' | 'duration'>): string {
		return recordSessionCreated(this.database, event);
	}

	recordSessionClosed(sessionId: string, closedAt: number): boolean {
		return recordSessionClosed(this.database, sessionId, closedAt);
	}

	getSessionLifecycleEvents(range: StatsTimeRange): SessionLifecycleEvent[] {
		return getSessionLifecycleEvents(this.database, range);
	}

	// ============================================================================
	// Pianola Events (delegated)
	// ============================================================================

	recordPianolaEvent(event: PianolaEvent): string {
		return recordPianolaEvent(this.database, event);
	}

	getPianolaEvents(range: StatsTimeRange): PianolaEvent[] {
		return getPianolaEvents(this.database, range);
	}

	// ============================================================================
	// Aggregations (delegated)
	// ============================================================================

	getAggregatedStats(range: StatsTimeRange): StatsAggregation {
		return getAggregatedStats(this.database, range);
	}

	/**
	 * Interactive vs Auto Run turn counts and REAL summed durations. The Cue
	 * half of the delegation split lives in the Cue DB; the IPC handler merges
	 * them.
	 */
	getQuerySourceTotals(range: StatsTimeRange = 'all'): QuerySourceTotals {
		return getQuerySourceTotals(this.database, range);
	}

	/** The same split, bucketed by local-time day. */
	getQuerySourceByDay(range: StatsTimeRange = 'all'): QuerySourceDay[] {
		return getQuerySourceByDay(this.database, range);
	}

	// ============================================================================
	// Image Annotations (delegated)
	// ============================================================================

	insertImageAnnotation(createdAt: number): string {
		return insertImageAnnotation(this.database, createdAt);
	}

	countImageAnnotations(range: StatsTimeRange): number {
		return countImageAnnotations(this.database, range);
	}

	countImageAnnotationsSince(startTime: number): number {
		return countImageAnnotationsSince(this.database, startTime);
	}

	// ============================================================================
	// Shortcut Usage (delegated)
	// ============================================================================

	incrementShortcutUsage(firedAt: number, shortcutId?: string): string {
		return incrementShortcutUsage(this.database, firedAt, shortcutId);
	}

	getShortcutUsageByDay(range: StatsTimeRange): ShortcutUsageDay[] {
		return getShortcutUsageByDay(this.database, range);
	}

	getShortcutUsageTotal(range: StatsTimeRange): number {
		return getShortcutUsageTotal(this.database, range);
	}

	getShortcutUsageByShortcut(range: StatsTimeRange): ShortcutUsageByShortcut[] {
		return getShortcutUsageByShortcut(this.database, range);
	}

	// ============================================================================
	// Token speed timed off the live stream (delegated)
	// ============================================================================

	recordTokenSpeedSample(agentType: string, sample: TokenSpeedSample): void {
		recordTokenSpeedSample(this.database, agentType, sample);
	}

	getTokenSpeedSources(sinceMs?: number): TokenSpeedSource[] {
		return getTokenSpeedSources(this.database, sinceMs);
	}

	rememberThroughputRecord(measured: ThroughputRecord): ThroughputRecord {
		return rememberThroughputRecord(this.database, measured);
	}

	// ============================================================================
	// Multi-Window Usage (delegated)
	// ============================================================================

	recordWindowOpened(openedAt: number, concurrentWindowCount: number): string {
		return recordWindowOpened(this.database, openedAt, concurrentWindowCount);
	}

	getMultiWindowUsage(range: StatsTimeRange): MultiWindowUsage {
		return getMultiWindowUsage(this.database, range);
	}

	// ============================================================================
	// Conductor Activity (delegated)
	// ============================================================================

	/** The busiest token hours on record, and when a scan last checked them. */
	getTokenHourPeaks(): StoredTokenHourPeaks {
		return getTokenHourPeaks(this.database);
	}

	/** Raise the busiest token hours on record; they never go down. */
	raiseTokenHourPeaks(peaks: TokenHourPeaks, at?: number): void {
		raiseTokenHourPeaks(this.database, peaks, at);
	}

	/** Lifetime token and cost totals per provider, over every recorded turn. */
	getTokenTotalsByAgentType(): AgentTypeTokenTotals[] {
		return getTokenTotalsByAgentType(this.database);
	}

	/** The last token totals counted from transcripts, or null before the first count. */
	getTranscriptTokenTotals(): StoredTranscriptTokenTotals | null {
		return getTranscriptTokenTotals(this.database);
	}

	/** Replace the token totals counted from transcripts. */
	setTranscriptTokenTotals(totals: StoredTranscriptTokenTotals): void {
		setTranscriptTokenTotals(this.database, totals);
	}

	/** Recorded turns overlapping `[sinceMs, now)`, as busy intervals per agent. */
	getQueryBusyIntervals(sinceMs: number): AgentBusyInterval[] {
		return getQueryBusyIntervals(this.database, sinceMs);
	}

	/** Add one to a lifetime activity counter (`activity_counters`). */
	incrementActivityCounter(counter: ActivityCounter, at?: number): void {
		incrementActivityCounter(this.database, counter, at);
	}

	/** Every lifetime activity counter. */
	getActivityCounts(): ActivityCounts {
		return getActivityCounts(this.database);
	}

	// ============================================================================
	// Initialization Result
	// ============================================================================

	/**
	 * What the last `initialize()` had to do to a damaged database, for the
	 * one-shot warning toast. Null when the database opened cleanly (or the
	 * notice was already shown and cleared).
	 */
	getInitializationResult(): StatsInitializationResult | null {
		if (!this.initialized && this.deferredInitPending) {
			this.ensureInitialized();
		}
		return this.initializationResult;
	}

	/** Forget the initialization result once the user has been told. */
	clearInitializationResult(): void {
		this.initializationResult = null;
	}

	/**
	 * The earliest time any event was recorded (ms): a query, an agent created, an
	 * Auto Run. Null when the database holds none. Indexed MIN reads, so cheap.
	 */
	getEarliestActivityMs(): number | null {
		const row = getStmt(
			this.database,
			`SELECT MIN(t) AS earliest FROM (
					SELECT MIN(start_time) AS t FROM query_events
					UNION ALL SELECT MIN(created_at) FROM session_lifecycle
					UNION ALL SELECT MIN(start_time) FROM auto_run_sessions
				) WHERE t > 0`
		).get() as { earliest: number | null } | undefined;
		return typeof row?.earliest === 'number' ? row.earliest : null;
	}
}

/**
 * Ensure a `StatsDB` instance has completed initialization.
 */
export async function ensureStatsInitialized(db: StatsDB): Promise<boolean> {
	return db.ensureStatsInitialized();
}
