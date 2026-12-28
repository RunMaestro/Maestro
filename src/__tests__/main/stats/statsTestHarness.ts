import * as os from 'os';
import * as path from 'path';
import { vi } from 'vitest';
import { withHealthyIntegrityCheck } from '../../helpers/sqlitePragmaMock';

export interface StatsDbMocksOptions {
	/** Wrap `MockDatabase.pragma` with `withHealthyIntegrityCheck`. Defaults to `false`. */
	healthyIntegrityCheck?: boolean;
}

export function createStatsDbMocks(options: StatsDbMocksOptions = {}) {
	const mockStatement = {
		run: vi.fn(() => ({ changes: 1 })),
		get: vi.fn(() => ({ count: 0, total_duration: 0 })),
		all: vi.fn(() => []),
	};

	const mockDb = {
		pragma: vi.fn(() => [{ user_version: 0 }]),
		prepare: vi.fn(() => mockStatement),
		close: vi.fn(),
		transaction: vi.fn((fn: () => void) => {
			return () => fn();
		}),
	};

	const mockUserDataPath = path.join(os.tmpdir(), 'maestro-test-stats-db');

	const mockFs = {
		existsSync: vi.fn(() => true),
		mkdirSync: vi.fn(),
		copyFileSync: vi.fn(),
		unlinkSync: vi.fn(),
		renameSync: vi.fn(),
		statSync: vi.fn(() => ({ size: 1024 })),
		readFileSync: vi.fn(() => '0'),
		writeFileSync: vi.fn(),
		readdirSync: vi.fn(() => [] as string[]),
	};

	const harness = {
		lastDbPath: null as string | null,
		mockStatement,
		mockDb,
		mockUserDataPath,
		mockFs,
		betterSqlite3Module: () => ({
			default: class MockDatabase {
				constructor(dbPath: string) {
					harness.lastDbPath = dbPath;
				}
				pragma = options.healthyIntegrityCheck
					? (() => {
							const wrapped = withHealthyIntegrityCheck(mockDb.pragma);
							return (sql: string, ...rest: unknown[]) => {
								const result = wrapped(sql, ...rest);
								if (sql !== 'quick_check(1)') return result;
								const answered =
									Array.isArray(result) &&
									result.some(
										(row) => typeof row === 'object' && row !== null && 'quick_check' in row
									);
								return answered ? result : [{ quick_check: 'ok' }];
							};
						})()
					: mockDb.pragma;
				prepare = mockDb.prepare;
				close = mockDb.close;
				transaction = mockDb.transaction;
			},
		}),
		electronModule: () => ({
			app: {
				getPath: vi.fn((name: string) => {
					if (name === 'userData') return mockUserDataPath;
					return os.tmpdir();
				}),
			},
		}),
		fsModule: () => ({
			existsSync: (...args: unknown[]) => mockFs.existsSync(...args),
			mkdirSync: (...args: unknown[]) => mockFs.mkdirSync(...args),
			copyFileSync: (...args: unknown[]) => mockFs.copyFileSync(...args),
			unlinkSync: (...args: unknown[]) => mockFs.unlinkSync(...args),
			renameSync: (...args: unknown[]) => mockFs.renameSync(...args),
			statSync: (...args: unknown[]) => mockFs.statSync(...args),
			readFileSync: (...args: unknown[]) => mockFs.readFileSync(...args),
			writeFileSync: (...args: unknown[]) => mockFs.writeFileSync(...args),
			readdirSync: (...args: unknown[]) => mockFs.readdirSync(...args),
		}),
		loggerModule: () => ({
			logger: {
				info: vi.fn(),
				warn: vi.fn(),
				error: vi.fn(),
				debug: vi.fn(),
			},
		}),
	};

	return harness;
}

export type StatsDbMocks = ReturnType<typeof createStatsDbMocks>;

export interface ResetStatsDbMocksOptions {
	userVersion?: number;
}

export function resetStatsDbMocks(
	mocks: StatsDbMocks,
	options: ResetStatsDbMocksOptions = {}
): void {
	const userVersion = options.userVersion ?? 0;
	vi.clearAllMocks();
	mocks.lastDbPath = null;
	mocks.mockDb.pragma.mockReturnValue([{ user_version: userVersion }]);
	mocks.mockDb.prepare.mockReturnValue(mocks.mockStatement);
	mocks.mockStatement.run.mockReturnValue({ changes: 1 });
	mocks.mockStatement.get.mockReturnValue({ count: 0, total_duration: 0 });
	mocks.mockStatement.all.mockReturnValue([]);
	mocks.mockFs.existsSync.mockReturnValue(true);
	mocks.mockFs.readdirSync.mockReturnValue([]);
}
