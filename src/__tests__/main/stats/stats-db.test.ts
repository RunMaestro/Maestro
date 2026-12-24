/**
 * Tests for StatsDB core class, initialization, and singleton.
 *
 * Note: better-sqlite3 is a native module compiled for Electron's Node version.
 * Direct testing with the native module in vitest is not possible without
 * electron-rebuild for the vitest runtime. These tests use mocked database
 * operations to verify the logic without requiring the actual native module.
 *
 * For full integration testing of the SQLite database, use the Electron test
 * environment (e2e tests) where the native module is properly loaded.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { createStatsDbMocks, resetStatsDbMocks } from './statsTestHarness';

const mocks = createStatsDbMocks({ healthyIntegrityCheck: true });
const { mockDb, mockStatement, mockFs, mockUserDataPath } = mocks;

vi.mock('better-sqlite3', () => mocks.betterSqlite3Module());
vi.mock('electron', () => mocks.electronModule());
vi.mock('fs', () => mocks.fsModule());
vi.mock('../../../main/utils/logger', () => mocks.loggerModule());

// Spy on the query-event write buffer so `close()`'s flush is observable.
// Everything else in the module stays real - only the flush entry point is
// swapped, so the rest of the stats module keeps working through `index.ts`.
const mockFlushQueryEventsSync = vi.fn();
vi.mock('../../../main/stats/query-events-buffer', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/stats/query-events-buffer')>()),
	flushQueryEventsSync: () => mockFlushQueryEventsSync(),
}));

// Import types only - we'll test the type definitions
import type {
	QueryEvent,
	AutoRunSession,
	AutoRunTask,
	SessionLifecycleEvent,
	StatsTimeRange,
	StatsFilters,
	StatsAggregation,
} from '../../../shared/stats-types';

describe('StatsDB class (mocked)', () => {
	beforeEach(() => {
		resetStatsDbMocks(mocks);
	});

	afterEach(() => {
		vi.resetModules();
	});

	describe('module exports', () => {
		it('should export StatsDB class', async () => {
			const { StatsDB } = await import('../../../main/stats');
			expect(StatsDB).toBeDefined();
			expect(typeof StatsDB).toBe('function');
		});

		it('should export singleton functions', async () => {
			const { getStatsDB, initializeStatsDB, closeStatsDB } = await import('../../../main/stats');
			expect(getStatsDB).toBeDefined();
			expect(initializeStatsDB).toBeDefined();
			expect(closeStatsDB).toBeDefined();
		});
	});

	describe('StatsDB instantiation', () => {
		it('should create instance without initialization', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			expect(db).toBeDefined();
			expect(db.isReady()).toBe(false);
		});

		it('should return database path', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			expect(db.getDbPath()).toContain('stats.db');
		});
	});

	describe('initialization', () => {
		it('should initialize database and set isReady to true', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			db.initialize();

			expect(db.isReady()).toBe(true);
		});

		it('should enable WAL mode', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			db.initialize();

			expect(mockDb.pragma).toHaveBeenCalledWith('journal_mode = WAL');
		});

		it('should run v1 migration for fresh database', async () => {
			mockDb.pragma.mockImplementation((sql: string) => {
				if (sql === 'user_version') return [{ user_version: 0 }];
				return undefined;
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			// Should set user_version to 1
			expect(mockDb.pragma).toHaveBeenCalledWith('user_version = 1');
		});

		it('should skip migration for already migrated database', async () => {
			mockDb.pragma.mockImplementation((sql: string) => {
				if (sql === 'user_version') return [{ user_version: 1 }];
				return undefined;
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			// Should NOT set user_version (no migration needed)
			expect(mockDb.pragma).not.toHaveBeenCalledWith('user_version = 1');
		});

		it('should create _migrations table on initialization', async () => {
			mockDb.pragma.mockImplementation((sql: string) => {
				if (sql === 'user_version') return [{ user_version: 0 }];
				return undefined;
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			// Should have prepared the CREATE TABLE IF NOT EXISTS _migrations statement
			expect(mockDb.prepare).toHaveBeenCalledWith(
				expect.stringContaining('CREATE TABLE IF NOT EXISTS _migrations')
			);
		});

		it('should record successful migration in _migrations table', async () => {
			mockDb.pragma.mockImplementation((sql: string) => {
				if (sql === 'user_version') return [{ user_version: 0 }];
				return undefined;
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			// Should have inserted a success record into _migrations
			expect(mockDb.prepare).toHaveBeenCalledWith(
				expect.stringContaining('INSERT OR REPLACE INTO _migrations')
			);
		});

		it('should use transaction for migration atomicity', async () => {
			mockDb.pragma.mockImplementation((sql: string) => {
				if (sql === 'user_version') return [{ user_version: 0 }];
				return undefined;
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			// Should have used transaction
			expect(mockDb.transaction).toHaveBeenCalled();
		});
	});

	describe('migration system API', () => {
		beforeEach(() => {
			resetStatsDbMocks(mocks);
			mockDb.pragma.mockImplementation((sql: string) => {
				if (sql === 'user_version') return [{ user_version: 1 }];
				return undefined;
			});
			mockStatement.get.mockReturnValue(null);
		});

		afterEach(() => {
			vi.resetModules();
		});

		it('should return current version via getCurrentVersion()', async () => {
			mockDb.pragma.mockImplementation((sql: string) => {
				if (sql === 'user_version') return [{ user_version: 1 }];
				return undefined;
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			expect(db.getCurrentVersion()).toBe(1);
		});

		it('should return target version via getTargetVersion()', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			// Migrations v1-v26: initial schema, is_remote column, session_lifecycle
			// table, compound indexes, is_worktree column, image_annotations table,
			// shortcut_usage_daily table, multi_window_usage_daily table,
			// query_events token/cost columns, resilience_events table,
			// wizard_runs table, query_events user_name column, wizard_runs.active_ms,
			// shortcut_usage_by_id table + idx_query_start_session (v14),
			// auto_run_sessions kind column (v15), token_speed_hourly table (v16),
			// local_model_runs table, proxy_requests table, proxy_requests routed_to
			// column, s1_decisions table, s1_decisions tab_id and cached columns, the
			// local_model_runs rebuild with the query_events Run on and routed tier
			// columns, the proxy_requests provider usage columns, the proxy_requests
			// telemetry columns (effective mode, block counts, provider reportedness),
			// the activity_counters table (v25), and the auto_drive_events table (v26).
			expect(db.getTargetVersion()).toBe(26);
		});

		it('should return false from hasPendingMigrations() when up to date', async () => {
			mockDb.pragma.mockImplementation((sql: string) => {
				if (sql === 'user_version') return [{ user_version: 26 }];
				return undefined;
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			expect(db.hasPendingMigrations()).toBe(false);
		});

		it('should correctly identify pending migrations based on version difference', async () => {
			// This test verifies the hasPendingMigrations() logic
			// by checking current version < target version

			// Simulate a database that's already at the target version
			let currentVersion = 26;
			mockDb.pragma.mockImplementation((sql: string) => {
				if (sql === 'user_version') return [{ user_version: currentVersion }];
				// Handle version updates from migration
				if (sql.startsWith('user_version = ')) {
					currentVersion = parseInt(sql.replace('user_version = ', ''));
				}
				return undefined;
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			// At target version, no pending migrations
			expect(db.getCurrentVersion()).toBe(26);
			expect(db.getTargetVersion()).toBe(26);
			expect(db.hasPendingMigrations()).toBe(false);
		});

		it('should return empty array from getMigrationHistory() when no _migrations table', async () => {
			mockStatement.get.mockReturnValue(null); // No table exists

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			const history = db.getMigrationHistory();
			expect(history).toEqual([]);
		});

		it('should return migration records from getMigrationHistory()', async () => {
			const mockMigrationRows = [
				{
					version: 1,
					description: 'Initial schema',
					applied_at: 1704067200000,
					status: 'success' as const,
					error_message: null,
				},
			];

			mockStatement.get.mockReturnValue({ name: '_migrations' }); // Table exists
			mockStatement.all.mockReturnValue(mockMigrationRows);

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			const history = db.getMigrationHistory();
			expect(history).toHaveLength(1);
			expect(history[0]).toEqual({
				version: 1,
				description: 'Initial schema',
				appliedAt: 1704067200000,
				status: 'success',
				errorMessage: undefined,
			});
		});

		it('should include errorMessage in migration history for failed migrations', async () => {
			const mockMigrationRows = [
				{
					version: 2,
					description: 'Add new column',
					applied_at: 1704067200000,
					status: 'failed' as const,
					error_message: 'SQLITE_ERROR: duplicate column name',
				},
			];

			mockStatement.get.mockReturnValue({ name: '_migrations' });
			mockStatement.all.mockReturnValue(mockMigrationRows);

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			const history = db.getMigrationHistory();
			expect(history[0].status).toBe('failed');
			expect(history[0].errorMessage).toBe('SQLITE_ERROR: duplicate column name');
		});
	});

	describe('error handling', () => {
		it('should throw when calling insertQueryEvent before initialization', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			expect(() =>
				db.insertQueryEvent({
					sessionId: 'test',
					agentType: 'claude-code',
					source: 'user',
					startTime: Date.now(),
					duration: 1000,
				})
			).toThrow('Database not initialized');
		});

		it('should throw when calling getQueryEvents before initialization', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			expect(() => db.getQueryEvents('day')).toThrow('Database not initialized');
		});

		it('should throw when calling getAggregatedStats before initialization', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			expect(() => db.getAggregatedStats('week')).toThrow('Database not initialized');
		});
	});

	describe('query events', () => {
		it('should insert a query event and return an id', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			const eventId = db.insertQueryEvent({
				sessionId: 'session-1',
				agentType: 'claude-code',
				source: 'user',
				startTime: Date.now(),
				duration: 5000,
				projectPath: '/test/project',
				tabId: 'tab-1',
			});

			expect(eventId).toBeDefined();
			expect(typeof eventId).toBe('string');
			expect(mockStatement.run).toHaveBeenCalled();
		});

		it('should retrieve query events within time range', async () => {
			mockStatement.all.mockReturnValue([
				{
					id: 'event-1',
					session_id: 'session-1',
					agent_type: 'claude-code',
					source: 'user',
					start_time: Date.now(),
					duration: 5000,
					project_path: '/test',
					tab_id: 'tab-1',
				},
			]);

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			const events = db.getQueryEvents('day');

			expect(events).toHaveLength(1);
			expect(events[0].sessionId).toBe('session-1');
			expect(events[0].agentType).toBe('claude-code');
		});
	});

	describe('close', () => {
		it('should close the database connection', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			db.close();

			expect(mockDb.close).toHaveBeenCalled();
			expect(db.isReady()).toBe(false);
		});

		// MAESTRO-ZC: the buffer has its own `before-quit` flush listener, but
		// listener order across modules is not guaranteed and the quit handler
		// re-emits `before-quit`, so that flush could land after this close and
		// write against a dead connection. Flushing here is what makes the last
		// events of a session survive.
		it('flushes buffered query events BEFORE closing the connection', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();
			// initialize() closes probe connections of its own, so start the
			// ordering window at the point we actually care about.
			mockDb.close.mockClear();
			mockFlushQueryEventsSync.mockClear();

			db.close();

			expect(mockFlushQueryEventsSync).toHaveBeenCalledTimes(1);
			expect(mockDb.close).toHaveBeenCalledTimes(1);
			expect(mockFlushQueryEventsSync.mock.invocationCallOrder[0]).toBeLessThan(
				mockDb.close.mock.invocationCallOrder[0]
			);
		});

		it('does not flush into a database it already believes is corrupt', async () => {
			// The corruption-recovery paths close `this.db` directly rather than
			// going through close(), so recovery must not trigger a write.
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();
			mockDb.close.mockClear();
			mockFlushQueryEventsSync.mockClear();

			db.restoreFromBackup('/path/to/backup');

			expect(mockDb.close).toHaveBeenCalledTimes(1);
			expect(mockFlushQueryEventsSync).not.toHaveBeenCalled();
		});
	});

	describe('initialization result (database reset notice)', () => {
		it('is null when the database opens cleanly', async () => {
			mockDb.pragma.mockImplementation(((name: string) =>
				name === 'integrity_check'
					? [{ integrity_check: 'ok' }]
					: [{ user_version: 0 }]) as unknown as () => Array<{ user_version: number }>);
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			expect(db.getInitializationResult()).toBeNull();
		});

		it('reports a damaged database that was replaced by a fresh one, once', async () => {
			// The pragma mock fails full integrity_check, and there are no
			// daily backups, so initialize() moves the file aside and starts over.
			mockDb.pragma.mockImplementation(((name: string) =>
				name === 'integrity_check'
					? [{ integrity_check: 'database disk image is malformed' }]
					: [{ user_version: 0 }]) as unknown as () => Array<{ user_version: number }>);
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			const result = db.getInitializationResult();
			expect(result).toMatchObject({ success: true, wasReset: true });
			expect(result?.backupPath).toMatch(/stats\.db\.corrupted\.\d+$/);
			expect(result?.userMessage).toContain('no usable backup was found');
			expect(result?.userMessage).toContain(result!.backupPath!);

			db.clearInitializationResult();
			expect(db.getInitializationResult()).toBeNull();
		});
	});

	describe('describeRecovery', () => {
		it('names the backup day a restore came from', async () => {
			const { describeRecovery } = await import('../../../main/stats/stats-db');

			const result = describeRecovery(
				{
					recovered: true,
					restoredFromBackup: true,
					backupPath: '/data/stats.db.daily.2026-11-12',
					corruptedPath: '/data/stats.db.corrupted.1',
				},
				true
			);

			expect(result.success).toBe(true);
			expect(result.wasReset).toBe(true);
			expect(result.backupPath).toBe('/data/stats.db.corrupted.1');
			expect(result.userMessage).toContain('the backup of 2026-11-12');
			expect(result.userMessage).toContain('/data/stats.db.corrupted.1');
		});

		it('says recording is off when no database could be opened', async () => {
			const { describeRecovery } = await import('../../../main/stats/stats-db');

			const result = describeRecovery({ recovered: false, error: 'EACCES' }, false);

			expect(result).toMatchObject({ success: false, wasReset: true, error: 'EACCES' });
			expect(result.userMessage).toContain('not being recorded');
			expect(result.userMessage).not.toContain('kept at');
		});
	});
});

/**
 * Database file creation verification tests
 *
 * These tests verify that the database file is created at the correct path
 * in the user's application data directory on first launch.
 */
describe('Database file creation on first launch', () => {
	beforeEach(() => {
		resetStatsDbMocks(mocks);
	});

	afterEach(() => {
		vi.resetModules();
	});

	describe('database path computation', () => {
		it('should compute database path using electron app.getPath("userData")', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			const dbPath = db.getDbPath();

			// Verify the path is in the userData directory
			expect(dbPath).toContain(mockUserDataPath);
			expect(dbPath).toContain('stats.db');
		});

		it('should create database file at userData/stats.db path', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			// Verify better-sqlite3 was called with the correct path
			expect(mocks.lastDbPath).toBe(path.join(mockUserDataPath, 'stats.db'));
		});

		it('should use platform-appropriate userData path', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			// The path should be absolute and contain stats.db
			const dbPath = db.getDbPath();
			expect(path.isAbsolute(dbPath)).toBe(true);
			expect(path.basename(dbPath)).toBe('stats.db');
		});
	});

	describe('directory creation', () => {
		it('should create userData directory if it does not exist', async () => {
			// Simulate directory not existing
			mockFs.existsSync.mockReturnValue(false);

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			// Verify mkdirSync was called with recursive option
			expect(mockFs.mkdirSync).toHaveBeenCalledWith(mockUserDataPath, { recursive: true });
		});

		it('should not create directory if it already exists', async () => {
			// Simulate directory already existing
			mockFs.existsSync.mockReturnValue(true);

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			// Verify mkdirSync was NOT called
			expect(mockFs.mkdirSync).not.toHaveBeenCalled();
		});
	});

	describe('database initialization', () => {
		it('should open database connection on initialize', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			expect(db.isReady()).toBe(false);
			db.initialize();
			expect(db.isReady()).toBe(true);
		});

		it('should only initialize once (idempotent)', async () => {
			mockDb.pragma.mockClear();

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			db.initialize();
			const firstCallCount = mockDb.pragma.mock.calls.length;

			db.initialize(); // Second call should be a no-op
			const secondCallCount = mockDb.pragma.mock.calls.length;

			expect(secondCallCount).toBe(firstCallCount);
		});

		it('should create all three tables on fresh database', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			// Verify prepare was called with CREATE TABLE statements
			const prepareCalls = mockDb.prepare.mock.calls.map((call) => call[0]);

			// Check for query_events table
			expect(
				prepareCalls.some((sql: string) => sql.includes('CREATE TABLE IF NOT EXISTS query_events'))
			).toBe(true);

			// Check for auto_run_sessions table
			expect(
				prepareCalls.some((sql: string) =>
					sql.includes('CREATE TABLE IF NOT EXISTS auto_run_sessions')
				)
			).toBe(true);

			// Check for auto_run_tasks table
			expect(
				prepareCalls.some((sql: string) =>
					sql.includes('CREATE TABLE IF NOT EXISTS auto_run_tasks')
				)
			).toBe(true);
		});

		it('should create all required indexes', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			const prepareCalls = mockDb.prepare.mock.calls.map((call) => call[0]);

			// Verify all 7 indexes are created
			const expectedIndexes = [
				'idx_query_start_time',
				'idx_query_agent_type',
				'idx_query_source',
				'idx_query_session',
				'idx_auto_session_start',
				'idx_task_auto_session',
				'idx_task_start',
			];

			for (const indexName of expectedIndexes) {
				expect(prepareCalls.some((sql: string) => sql.includes(indexName))).toBe(true);
			}
		});

		it('should close handle and refuse database access when a migration throws, then allow clean retry', async () => {
			mockFs.existsSync.mockReturnValue(false);
			mockDb.prepare.mockImplementation((sql: string) => {
				if (sql.includes('CREATE TABLE IF NOT EXISTS query_events')) {
					throw new Error('migration v1 boom');
				}
				return mockStatement;
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			expect(() => db.initialize()).toThrow('migration v1 boom');
			expect(mockDb.close).toHaveBeenCalledTimes(1);
			expect(mockFlushQueryEventsSync).not.toHaveBeenCalled();
			expect(db.isReady()).toBe(false);
			expect(() => db.database).toThrow('Database not initialized');

			// A later initialize() can retry cleanly once the failure condition is cleared
			mockDb.prepare.mockReturnValue(mockStatement);
			expect(() => db.initialize()).not.toThrow();
			expect(db.isReady()).toBe(true);
			expect(() => db.database).not.toThrow();
		});

		it('should close handle and refuse database access when WAL setup or meta table creation throws', async () => {
			mockFs.existsSync.mockReturnValue(false);
			mockDb.pragma.mockImplementation((pragmaStr: string) => {
				if (pragmaStr === 'journal_mode = WAL') {
					throw new Error('wal boom');
				}
				return [{ user_version: 0 }];
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			expect(() => db.initialize()).toThrow('wal boom');
			expect(mockDb.close).toHaveBeenCalledTimes(1);
			expect(mockFlushQueryEventsSync).not.toHaveBeenCalled();
			expect(db.isReady()).toBe(false);
			expect(() => db.database).toThrow('Database not initialized');

			// Meta table failure on retry also cleans up
			mockDb.pragma.mockReturnValue([{ user_version: 0 }]);
			mockDb.prepare.mockImplementation((sql: string) => {
				if (sql.includes('CREATE TABLE IF NOT EXISTS _meta')) {
					throw new Error('meta boom');
				}
				return mockStatement;
			});

			expect(() => db.initialize()).toThrow('meta boom');
			expect(mockDb.close).toHaveBeenCalledTimes(2);
			expect(mockFlushQueryEventsSync).not.toHaveBeenCalled();
			expect(db.isReady()).toBe(false);
			expect(() => db.database).toThrow('Database not initialized');
		});
	});

	describe('singleton pattern', () => {
		it('should return same instance from getStatsDB', async () => {
			const { getStatsDB, closeStatsDB } = await import('../../../main/stats');

			const instance1 = getStatsDB();
			const instance2 = getStatsDB();

			expect(instance1).toBe(instance2);

			// Cleanup
			closeStatsDB();
		});

		it('should initialize database via initializeStatsDB', async () => {
			const { initializeStatsDB, getStatsDB, closeStatsDB } = await import('../../../main/stats');

			initializeStatsDB();
			const db = getStatsDB();

			expect(db.isReady()).toBe(true);

			// Cleanup
			closeStatsDB();
		});

		it('should close database and reset singleton via closeStatsDB', async () => {
			const { initializeStatsDB, getStatsDB, closeStatsDB } = await import('../../../main/stats');

			initializeStatsDB();
			const dbBefore = getStatsDB();
			expect(dbBefore.isReady()).toBe(true);

			closeStatsDB();

			// After close, a new instance should be returned
			const dbAfter = getStatsDB();
			expect(dbAfter).not.toBe(dbBefore);
			expect(dbAfter.isReady()).toBe(false);
		});
	});
});

/**
 * Daily backup system tests
 */
describe('Daily backup system', () => {
	beforeEach(() => {
		vi.resetModules();
		resetStatsDbMocks(mocks);
		// Return quick_check/integrity_check: 'ok' so initialize() doesn't trigger corruption recovery
		mockDb.pragma.mockImplementation((pragmaStr: string) => {
			if (pragmaStr === 'quick_check(1)') return [{ quick_check: 'ok' }];
			if (pragmaStr === 'integrity_check') return [{ integrity_check: 'ok' }];
			return [{ user_version: 3 }];
		});
		mockStatement.get.mockReturnValue({ value: '0' }); // Old vacuum timestamp
	});

	afterEach(() => {
		vi.resetModules();
	});

	describe('getAvailableBackups', () => {
		it('should return empty array when no backups exist', async () => {
			mockFs.readdirSync.mockReturnValue([]);

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			const backups = db.getAvailableBackups();
			expect(backups).toEqual([]);
		});

		it('should detect daily backup files (stats.db.daily.YYYY-MM-DD)', async () => {
			mockFs.readdirSync.mockReturnValue([
				'stats.db.daily.2026-02-01',
				'stats.db.daily.2026-02-02',
				'stats.db.daily.2026-02-03',
			]);

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			const backups = db.getAvailableBackups();
			expect(backups).toHaveLength(3);
			expect(backups[0].date).toBe('2026-02-03'); // Newest first
			expect(backups[1].date).toBe('2026-02-02');
			expect(backups[2].date).toBe('2026-02-01');
		});

		it('should detect legacy timestamp backup files (stats.db.backup.TIMESTAMP)', async () => {
			// Timestamp for 2026-02-03
			const timestamp = new Date('2026-02-03').getTime();
			mockFs.readdirSync.mockReturnValue([`stats.db.backup.${timestamp}`]);

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			const backups = db.getAvailableBackups();
			expect(backups).toHaveLength(1);
			expect(backups[0].date).toBe('2026-02-03');
		});

		it('should sort backups by date descending (newest first)', async () => {
			mockFs.readdirSync.mockReturnValue([
				'stats.db.daily.2026-01-15',
				'stats.db.daily.2026-02-01',
				'stats.db.daily.2026-01-20',
			]);

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			const backups = db.getAvailableBackups();
			expect(backups[0].date).toBe('2026-02-01');
			expect(backups[1].date).toBe('2026-01-20');
			expect(backups[2].date).toBe('2026-01-15');
		});
	});

	describe('restoreFromBackup', () => {
		it('should return false when backup file does not exist', async () => {
			mockFs.existsSync.mockImplementation((p: unknown) => {
				if (typeof p === 'string' && p.includes('nonexistent')) return false;
				return true;
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			const result = db.restoreFromBackup('/path/to/nonexistent/backup');
			expect(result).toBe(false);
		});

		it('should close database before restoring', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			db.restoreFromBackup('/path/to/backup');

			expect(mockDb.close).toHaveBeenCalled();
		});

		it('should copy backup file to main database path', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			db.restoreFromBackup('/path/to/backup.db');

			expect(mockFs.copyFileSync).toHaveBeenCalledWith(
				'/path/to/backup.db',
				expect.stringContaining('stats.db')
			);
		});

		it('should remove WAL and SHM files before restoring', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			db.restoreFromBackup('/path/to/backup.db');

			// Should attempt to unlink WAL and SHM files
			expect(mockFs.unlinkSync).toHaveBeenCalled();
		});
	});

	describe('daily backup creation on initialize', () => {
		it('should defer daily backup off synchronous initialize and run it on timer', async () => {
			vi.useFakeTimers();
			try {
				const today = new Date().toISOString().split('T')[0];
				// existsSync returns false for today's daily backup so createDailyBackupIfNeeded proceeds
				mockFs.existsSync.mockImplementation((p: unknown) => {
					if (typeof p === 'string' && p.includes(`daily.${today}`)) return false;
					return true;
				});

				const { StatsDB } = await import('../../../main/stats');
				const db = new StatsDB();
				db.initialize();

				// Synchronous startup must not block on backup copy
				expect(mockFs.copyFileSync).not.toHaveBeenCalled();

				await vi.advanceTimersByTimeAsync(10_000);

				// Deferred maintenance timer should have run the backup
				expect(mockFs.copyFileSync).toHaveBeenCalled();
				db.close();
			} finally {
				vi.useRealTimers();
			}
		});

		it('should skip backup creation if today backup already exists', async () => {
			vi.useFakeTimers();
			try {
				const today = new Date().toISOString().split('T')[0];
				mockFs.existsSync.mockImplementation((p: unknown) => {
					if (typeof p === 'string' && p.includes(`daily.${today}`)) return true;
					return true;
				});

				const { StatsDB } = await import('../../../main/stats');
				const db = new StatsDB();
				db.initialize();
				await vi.advanceTimersByTimeAsync(10_000);

				// copyFileSync should not be called for daily backup (might be called for other reasons)
				const dailyBackupCalls = mockFs.copyFileSync.mock.calls.filter(
					(call) => typeof call[1] === 'string' && call[1].includes('daily')
				);
				expect(dailyBackupCalls).toHaveLength(0);
				db.close();
			} finally {
				vi.useRealTimers();
			}
		});

		it('should create today missing daily backup during close if closed before timer fires without running VACUUM', async () => {
			vi.useFakeTimers();
			try {
				const today = new Date().toISOString().split('T')[0];
				const events: string[] = [];
				let dailyCreated = false;
				mockFs.existsSync.mockImplementation((p: unknown) => {
					if (typeof p === 'string' && p.includes(`daily.${today}`)) return dailyCreated;
					return true;
				});
				mockFs.copyFileSync.mockImplementation((_src: unknown, dest: unknown) => {
					if (typeof dest === 'string' && dest.includes(`daily.${today}`)) {
						dailyCreated = true;
						events.push('backup');
					}
				});
				mockDb.close.mockImplementation(() => {
					events.push('close');
				});

				const { StatsDB } = await import('../../../main/stats');
				const db = new StatsDB();
				db.initialize();
				expect(mockFs.copyFileSync).not.toHaveBeenCalled();

				db.close();

				expect(events).toEqual(['backup', 'close']);
				expect(mockDb.prepare).not.toHaveBeenCalledWith('VACUUM');

				// Deferred timer was cancelled, so advancing past 10s must not run again.
				mockFs.copyFileSync.mockClear();
				await vi.advanceTimersByTimeAsync(10_000);
				expect(mockFs.copyFileSync).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});

		it('stages incremental db.backup() to a unique sibling .tmp path and renames atomically after resolve', async () => {
			vi.useFakeTimers();
			try {
				const today = new Date().toISOString().split('T')[0];
				mockFs.existsSync.mockImplementation((p: unknown) => {
					if (typeof p === 'string' && p.includes(`daily.${today}`)) return false;
					return true;
				});

				let resolveBackup!: () => void;
				const mockBackup = vi.fn(
					() =>
						new Promise<void>((resolve) => {
							resolveBackup = resolve;
						})
				);

				const { StatsDB } = await import('../../../main/stats');
				const db = new StatsDB();
				db.initialize();
				(db.database as unknown as { backup: (dest: string) => Promise<void> }).backup = mockBackup;

				await vi.advanceTimersByTimeAsync(10_000);

				expect(mockBackup).toHaveBeenCalledTimes(1);
				const tmpPath = mockBackup.mock.calls[0][0] as string;
				expect(tmpPath).toMatch(new RegExp(`\\.daily\\.${today}\\.\\d+\\.[0-9a-f]{12}\\.tmp$`));
				// Must NOT rename until db.backup() resolves
				expect(mockFs.renameSync).not.toHaveBeenCalled();

				resolveBackup();
				await Promise.resolve();
				await Promise.resolve();

				expect(mockFs.renameSync).toHaveBeenCalledWith(
					tmpPath,
					expect.stringMatching(new RegExp(`stats\\.db\\.daily\\.${today}$`))
				);
				db.close();
			} finally {
				vi.useRealTimers();
			}
		});

		it('cleans up sibling .tmp file and skips rename when db.backup() fails', async () => {
			vi.useFakeTimers();
			try {
				const today = new Date().toISOString().split('T')[0];
				mockFs.existsSync.mockImplementation((p: unknown) => {
					if (typeof p === 'string' && p.includes(`daily.${today}`)) return false;
					return true;
				});

				const mockBackup = vi.fn(async () => {
					throw new Error('disk full');
				});

				const { StatsDB } = await import('../../../main/stats');
				const db = new StatsDB();
				db.initialize();
				(db.database as unknown as { backup: (dest: string) => Promise<void> }).backup = mockBackup;

				await vi.advanceTimersByTimeAsync(10_000);
				await Promise.resolve();

				expect(mockBackup).toHaveBeenCalledTimes(1);
				const tmpPath = mockBackup.mock.calls[0][0] as string;
				expect(mockFs.renameSync).not.toHaveBeenCalled();
				expect(mockFs.unlinkSync).toHaveBeenCalledWith(tmpPath);
				db.close();
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe('stale WAL/SHM file cleanup', () => {
		it('should remove stale WAL/SHM files before integrity check on initialization', async () => {
			// Track which files are checked/removed
			const unlinkCalls: string[] = [];
			mockFs.unlinkSync.mockImplementation((p: unknown) => {
				if (typeof p === 'string') unlinkCalls.push(p);
			});

			// existsSync returns true for WAL/SHM files
			mockFs.existsSync.mockImplementation((p: unknown) => {
				if (typeof p === 'string' && (p.endsWith('-wal') || p.endsWith('-shm'))) return true;
				return true;
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			// Should have removed WAL and SHM files
			const walRemoved = unlinkCalls.some((p) => p.endsWith('-wal'));
			const shmRemoved = unlinkCalls.some((p) => p.endsWith('-shm'));
			expect(walRemoved).toBe(true);
			expect(shmRemoved).toBe(true);
		});

		it('should not fail if WAL/SHM files do not exist', async () => {
			mockFs.existsSync.mockImplementation((p: unknown) => {
				if (typeof p === 'string' && (p.endsWith('-wal') || p.endsWith('-shm'))) return false;
				return true;
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();

			expect(() => db.initialize()).not.toThrow();
		});
	});

	describe('WAL checkpoint before backup', () => {
		it('should checkpoint WAL before creating fallback daily backup when db.backup is unavailable', async () => {
			vi.useFakeTimers();
			try {
				const today = new Date().toISOString().split('T')[0];
				mockFs.existsSync.mockImplementation((p: unknown) => {
					if (typeof p === 'string' && p.includes(`daily.${today}`)) return false;
					return true;
				});

				const { StatsDB } = await import('../../../main/stats');
				const db = new StatsDB();
				db.initialize();
				await vi.advanceTimersByTimeAsync(10_000);

				// Should have called wal_checkpoint(TRUNCATE) before copyFileSync
				expect(mockDb.pragma).toHaveBeenCalledWith('wal_checkpoint(TRUNCATE)');
				db.close();
			} finally {
				vi.useRealTimers();
			}
		});

		it('should checkpoint WAL before creating manual backup', async () => {
			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			mockDb.pragma.mockClear();
			db.backupDatabase();

			expect(mockDb.pragma).toHaveBeenCalledWith('wal_checkpoint(TRUNCATE)');
		});

		it('should call checkpoint before copyFileSync (correct ordering)', async () => {
			const callOrder: string[] = [];
			mockDb.pragma.mockImplementation((pragmaStr: string) => {
				if (pragmaStr === 'wal_checkpoint(TRUNCATE)') {
					callOrder.push('checkpoint');
				}
				if (pragmaStr === 'quick_check(1)') return [{ quick_check: 'ok' }];
				if (pragmaStr === 'integrity_check') return [{ integrity_check: 'ok' }];
				return [{ user_version: 3 }];
			});
			mockFs.copyFileSync.mockImplementation(() => {
				callOrder.push('copy');
			});

			const { StatsDB } = await import('../../../main/stats');
			const db = new StatsDB();
			db.initialize();

			mockDb.pragma.mockClear();
			mockFs.copyFileSync.mockClear();
			callOrder.length = 0;

			db.backupDatabase();

			expect(callOrder).toEqual(['checkpoint', 'copy']);
		});

		it('runs full PRAGMA integrity_check on open and defers upgraded-profile idx_query_source_time build', async () => {
			vi.useFakeTimers();
			try {
				mockDb.pragma.mockImplementation((pragmaStr: string) => {
					if (pragmaStr === 'integrity_check') return [{ integrity_check: 'ok' }];
					return [{ user_version: 17 }];
				});

				const { StatsDB } = await import('../../../main/stats');
				const db = new StatsDB();
				db.initialize();

				// Full integrity_check runs on open (not quick_check(1)) so corruption
				// that quick_check misses is recovered during openWithCorruptionHandling.
				expect(mockDb.pragma).toHaveBeenCalledWith('integrity_check');
				expect(mockDb.pragma).not.toHaveBeenCalledWith('quick_check(1)');
				expect(mockDb.pragma).toHaveBeenCalledWith('synchronous = NORMAL');
				expect(mockDb.pragma).toHaveBeenCalledWith('busy_timeout = 5000');
				expect(mockDb.pragma).toHaveBeenCalledWith('temp_store = MEMORY');
				expect(mockDb.pragma).toHaveBeenCalledWith('cache_size = -16000');

				// Upgraded profiles must NOT build idx_query_source_time synchronously during initialize().
				expect(mockDb.prepare).not.toHaveBeenCalledWith(
					expect.stringContaining('idx_query_source_time')
				);

				// Deferred maintenance builds idx_query_source_time off the boot path.
				await vi.advanceTimersByTimeAsync(10_000);
				expect(mockDb.prepare).toHaveBeenCalledWith(
					expect.stringContaining('idx_query_source_time')
				);
				db.close();
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe('deferred initialization (armDeferredInitialize + ensureStatsInitialized)', () => {
		it('does not open SQLite when armed and initializes once via ensureStatsInitialized', async () => {
			const { StatsDB, ensureStatsInitialized } = await import('../../../main/stats/stats-db');
			const db = new StatsDB();
			db.armDeferredInitialize();

			expect(mockDb.pragma).not.toHaveBeenCalled();

			const readyFirst = await ensureStatsInitialized(db);
			const readySecond = await db.ensureStatsInitialized();

			expect(readyFirst).toBe(true);
			expect(readySecond).toBe(true);
			expect(db.isReady()).toBe(true);
			expect(mockDb.pragma).toHaveBeenCalledWith('journal_mode = WAL');
			db.close();
		});

		it('transparently initializes on demand when an early caller hits isReady, database, or getInitializationResult', async () => {
			const { StatsDB } = await import('../../../main/stats/stats-db');

			const db1 = new StatsDB();
			db1.armDeferredInitialize();
			expect(db1.isReady()).toBe(true);
			expect(db1.database).toBeDefined();
			db1.close();

			const db2 = new StatsDB();
			db2.armDeferredInitialize();
			expect(db2.database).toBeDefined();
			expect(db2.isReady()).toBe(true);
			db2.close();

			const db3 = new StatsDB();
			db3.armDeferredInitialize();
			expect(db3.getInitializationResult()).toBeNull();
			expect(db3.isReady()).toBe(true);
			db3.close();
		});

		it('invokes onError once and stays unready without retrying when deferred init fails', async () => {
			const { StatsDB } = await import('../../../main/stats/stats-db');
			const db = new StatsDB();
			const onError = vi.fn();
			mockDb.pragma.mockImplementationOnce(() => {
				throw new Error('SQLITE_CANTOPEN');
			});

			db.armDeferredInitialize(onError);
			expect(db.isReady()).toBe(false);
			expect(onError).toHaveBeenCalledTimes(1);
			// Subsequent checks do not retry or re-invoke onError.
			expect(await db.ensureStatsInitialized()).toBe(false);
			expect(db.isReady()).toBe(false);
			expect(onError).toHaveBeenCalledTimes(1);
			expect(() => db.database).toThrow('Database not initialized');
		});

		it('disarms deferred initialization cleanly when close() runs before first access', async () => {
			const { StatsDB } = await import('../../../main/stats/stats-db');
			const db = new StatsDB();
			db.armDeferredInitialize();

			db.close();

			expect(mockDb.pragma).not.toHaveBeenCalled();
			expect(db.isReady()).toBe(false);
			expect(() => db.database).toThrow('Database not initialized');
		});
	});
});

/**
 * Auto Run session and task recording tests
 */
