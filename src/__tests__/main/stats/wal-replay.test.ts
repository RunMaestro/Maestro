/**
 * What a crash leaves behind: committed rows that are still only in `stats.db-wal`.
 * Real SQLite, a real writer, and a real kill, because the mocks of the other suites
 * cannot tell a replayed WAL from a deleted one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { canLoadNodeSqlite, nodeSqliteBetterSqlite3Mock } from '../../helpers/nodeSqlite';

let userData = '';
vi.mock('better-sqlite3', () => nodeSqliteBetterSqlite3Mock());
vi.mock('electron', () => ({ app: { getPath: () => userData } }));
vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));

import { StatsDB } from '../../../main/stats/stats-db';

/** Commits a row that no checkpoint has moved into the main file, then dies with no cleanup. */
const KILLED_WRITER = `
	const { DatabaseSync } = require('node:sqlite');
	const db = new DatabaseSync(process.argv[1]);
	db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
	db.exec("INSERT INTO _meta (key, value) VALUES ('written_before_the_crash', 'yes')");
	process.kill(process.pid, 'SIGKILL');
`;

describe.skipIf(!canLoadNodeSqlite())('stats.db after a crash', () => {
	beforeEach(() => {
		userData = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-wal-'));
	});
	afterEach(() => fs.rmSync(userData, { recursive: true, force: true }));

	it('keeps the rows a killed writer had committed', () => {
		const dbPath = path.join(userData, 'stats.db');
		const first = new StatsDB();
		first.initialize();
		first.close();

		spawnSync(process.execPath, ['-e', KILLED_WRITER, dbPath]);
		expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);

		const reopened = new StatsDB();
		reopened.initialize();
		try {
			expect(
				reopened.database
					.prepare("SELECT value FROM _meta WHERE key = 'written_before_the_crash'")
					.get()
			).toMatchObject({ value: 'yes' });
		} finally {
			reopened.close();
		}
	});
});
