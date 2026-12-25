/**
 * Tests for `auto_drive_events`: the row survives a round trip through the
 * migrated schema, a repeated id is one row, and a range leaves older rows out.
 */

import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAutoDriveEvents, recordAutoDriveEvent } from '../../../main/stats/auto-drive-events';
import { runMigrations } from '../../../main/stats/migrations';
import type { AutoDriveEvent } from '../../../shared/stats-types';
import { canLoadNodeSqlite, nodeSqliteBetterSqlite3Mock } from '../../helpers/nodeSqlite';

const DAY_MS = 86_400_000;
const NOW = new Date(2026, 10, 14, 12).getTime();

const event = (id: string, overrides: Partial<AutoDriveEvent> = {}): AutoDriveEvent => ({
	id,
	sessionId: 'agent-1',
	agentType: 'claude-code',
	outcome: 'sent',
	decidedAt: NOW,
	...overrides,
});

describe.skipIf(!canLoadNodeSqlite())('auto_drive_events', () => {
	let db: Database.Database;

	beforeEach(() => {
		vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
		const Shim = nodeSqliteBetterSqlite3Mock().default;
		db = new Shim(':memory:') as unknown as Database.Database;
		runMigrations(db);
	});

	afterEach(() => {
		db.close();
		vi.useRealTimers();
	});

	it('reads back what was recorded in the range, newest first', () => {
		const old = event('old', { decidedAt: NOW - 40 * DAY_MS });
		const left = event('left', { outcome: 'left', decidedAt: NOW - DAY_MS });
		for (const each of [old, left, event('sent')]) recordAutoDriveEvent(db, each);
		recordAutoDriveEvent(db, event('sent'));

		expect(getAutoDriveEvents(db, 'week')).toEqual([event('sent'), left]);
		expect(getAutoDriveEvents(db, 'all')).toEqual([event('sent'), left, old]);
	});
});
