/**
 * Regression tests for removing the stale WAL/SHM sidecars of a BACKUP (MAESTRO-TX).
 *
 * Recovery removes them before it validates a backup, so a leftover cannot fail a
 * good one. It is best-effort: a failed unlink must not stop the recovery, and must
 * not page us when another process holds the file (EBUSY, the normal Windows
 * result). The live database keeps its WAL: see `wal-replay.test.ts`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';
import * as os from 'os';

const mockDb = {
	pragma: vi.fn(() => [{ user_version: 0 }]),
	prepare: vi.fn(() => ({ run: vi.fn(), get: vi.fn(), all: vi.fn(() => []) })),
	close: vi.fn(),
	transaction: vi.fn((fn: () => void) => () => fn()),
};

vi.mock('better-sqlite3', () => ({
	default: class MockDatabase {
		pragma = mockDb.pragma;
		prepare = mockDb.prepare;
		close = mockDb.close;
		transaction = mockDb.transaction;
	},
}));

const mockUserDataPath = path.join(os.tmpdir(), 'maestro-test-stale-wal');
vi.mock('electron', () => ({
	app: { getPath: vi.fn(() => mockUserDataPath) },
}));

const mockFsExistsSync = vi.fn(() => true);
const mockFsUnlinkSync = vi.fn();

vi.mock('fs', async () =>
	(await import('../../helpers/mockFs')).createMockFsSync({
		existsSync: (...args: unknown[]) => mockFsExistsSync(...args),
		unlinkSync: (...args: unknown[]) => mockFsUnlinkSync(...args),
		statSync: vi.fn(() => ({ size: 1024 })),
		readFileSync: vi.fn(() => String(Date.now())),
		readdirSync: vi.fn(() => ['stats.db.daily.2026-01-02']),
	})
);

const mockCaptureException = vi.fn();
vi.mock('../../../main/utils/sentry', () => ({
	captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

vi.mock('../../../main/stats/migrations', () => ({
	runMigrations: vi.fn(),
	getMigrationHistory: vi.fn(() => []),
	getCurrentVersion: vi.fn(() => 1),
	getTargetVersion: vi.fn(() => 1),
	hasPendingMigrations: vi.fn(() => false),
}));

import { StatsDB } from '../../../main/stats/stats-db';

function errnoError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: sidecar unlink failed`), { code });
}

const CORRUPT = Object.assign(new Error('database disk image is malformed'), {
	code: 'SQLITE_CORRUPT',
});

/** Start on a damaged database, with a backup whose sidecars fail to unlink with `code`. */
function recoverWithSidecarError(code: string): StatsDB {
	mockDb.pragma.mockImplementationOnce(() => {
		throw CORRUPT;
	});
	mockFsUnlinkSync.mockImplementation((file: unknown) => {
		if (/daily.*-(wal|shm)$/.test(String(file))) throw errnoError(code);
	});
	const db = new StatsDB();
	db.initialize();
	return db;
}

const reportedCodes = () =>
	mockCaptureException.mock.calls.map(([error]) => (error as NodeJS.ErrnoException).code);

describe('stale WAL/SHM sidecars of a backup', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockFsExistsSync.mockReturnValue(true);
		mockDb.pragma.mockReturnValue([{ integrity_check: 'ok' }] as never);
	});

	it.each(['EBUSY', 'EPERM', 'EACCES', 'EROFS', 'ENOENT'])(
		'does not report %s to Sentry - the sidecar is held or protected, not corrupt',
		(code) => {
			expect(recoverWithSidecarError(code).isReady()).toBe(true);
			expect(mockFsUnlinkSync.mock.calls.some(([f]) => /daily.*-wal$/.test(String(f)))).toBe(true);
			expect(reportedCodes()).toEqual(['SQLITE_CORRUPT']);
		}
	);

	it('still reports an unexpected sidecar failure to Sentry', () => {
		recoverWithSidecarError('EIO');
		expect(reportedCodes()).toEqual(['SQLITE_CORRUPT', 'EIO']);
	});
});
