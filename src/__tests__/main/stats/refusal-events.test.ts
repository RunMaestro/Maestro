/**
 * Tests for `refusal_events`: an old database gets the table, a row survives a
 * round trip, a repeated id keeps its later outcome, and a range leaves older
 * rows out.
 */

import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	getAgentTurnDays,
	getRefusalEvents,
	getRefusalsSince,
	importRefusalEvents,
	recordRefusalEvent,
	setRefusalOutcome,
} from '../../../main/stats/refusal-events';
import { runMigrations } from '../../../main/stats/migrations';
import {
	INSERT_QUERY_EVENT_SQL,
	bindQueryEvent,
} from '../../../shared/maestro-lib/stats/query-event-insert';
import { modelDeclinedEvent } from '../../../shared/maestro-lib/stats/refusal-event-insert';
import type { RefusalEvent } from '../../../shared/stats-types';
import { canLoadNodeSqlite, nodeSqliteBetterSqlite3Mock } from '../../helpers/nodeSqlite';

const DAY_MS = 86_400_000;
const NOW = new Date(2026, 10, 14, 12).getTime();

const event = (id: string, overrides: Partial<RefusalEvent> = {}): RefusalEvent => ({
	id,
	reason: 'model-declined',
	outcome: 'standing',
	sessionId: 'agent-1',
	agentType: 'claude-code',
	surface: 'chat',
	turnStartedAt: NOW,
	...overrides,
});

describe('modelDeclinedEvent', () => {
	it("keeps no text of the turn, the provider's explanation included", () => {
		const row = modelDeclinedEvent(
			{
				refusal: { eventId: 'e1', model: 'm', category: 'cyber', explanation: 'SECRET' },
				recovered: true,
			},
			{
				sessionId: 'agent-1',
				agentType: 'claude-code',
				surface: 'cue',
				runId: 'run-1',
				turnStartedAt: NOW,
			}
		);
		expect(row).toMatchObject({ id: 'e1', outcome: 'recovered', surface: 'cue', runId: 'run-1' });
		expect(JSON.stringify(row)).not.toContain('SECRET');
	});
});

describe.skipIf(!canLoadNodeSqlite())('refusal_events', () => {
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

	it('adds the table to a version 26 database and keeps the rows it had', () => {
		db.prepare(INSERT_QUERY_EVENT_SQL).run(
			...bindQueryEvent('q1', {
				sessionId: 'agent-1',
				agentType: 'claude-code',
				source: 'user',
				startTime: NOW,
				duration: 5,
			})
		);
		db.exec('DROP TABLE refusal_events');
		db.exec("DELETE FROM _meta WHERE key = 'refusals_since'");
		db.exec('DELETE FROM _migrations WHERE version = 27');
		db.pragma('user_version = 26');

		runMigrations(db);

		expect(getRefusalEvents(db, 'all')).toEqual([]);
		expect(getRefusalsSince(db)).toBe(NOW);
		expect(getAgentTurnDays(db, 0)).toEqual([
			{ date: '2026-11-14', sessionId: 'agent-1', count: 1 },
		]);
	});

	it('reads back every reason and outcome in the range, newest first', () => {
		const rows = [
			event('recovered', { outcome: 'recovered', model: 'm', category: 'cyber', messageId: 'x' }),
			event('stepped', { outcome: 'side-stepped', turnStartedAt: NOW - 1 }),
			event('failed', { outcome: 'side-step-failed', turnStartedAt: NOW - 2 }),
			event('cue', { surface: 'cue', runId: 'run-1', turnStartedAt: NOW - 3 }),
			event('tool', { reason: 'permission-refused', turnStartedAt: NOW - 4 }),
		];
		const old = event('old', { turnStartedAt: NOW - 40 * DAY_MS });
		for (const row of [old, ...rows]) expect(recordRefusalEvent(db, row)).toBe(true);

		expect(getRefusalEvents(db, 'week')).toMatchObject(rows);
		expect(getRefusalEvents(db, 'all')).toHaveLength(6);
	});

	it('imports a message once, however often it is offered, and never over a live row', () => {
		recordRefusalEvent(db, event('live', { messageId: 'm1', outcome: 'side-stepped' }));
		const found = [
			event('import-m1', { messageId: 'm1' }),
			event('import-m2', { messageId: 'm2' }),
			event('copy-of-m2', { messageId: 'm2' }),
		];
		expect(importRefusalEvents(db, found)).toBe(1);
		expect(importRefusalEvents(db, found)).toBe(0);
		expect(
			getRefusalEvents(db, 'all')
				.map((row) => [row.id, row.outcome])
				.sort()
		).toEqual([
			['import-m2', 'standing'],
			['live', 'side-stepped'],
		]);
	});

	it('keeps the outcome given later when the same refusal is written again', () => {
		recordRefusalEvent(db, event('r1'));
		expect(setRefusalOutcome(db, 'r1', 'side-stepped')).toBe(true);
		expect(recordRefusalEvent(db, event('r1'))).toBe(false);
		expect(getRefusalEvents(db, 'all')).toMatchObject([{ id: 'r1', outcome: 'side-stepped' }]);
		expect(setRefusalOutcome(db, 'gone', 'side-stepped')).toBe(false);
	});
});
