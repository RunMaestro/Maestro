// @vitest-environment node
/**
 * Real-SQLite tests for the completed-run totals behind the delegation split
 * (`getCueRunTotals()` / `getCueRunTotalsByDay()`). They run on every leaderboard
 * and Usage Dashboard read, so their plan matters as much as their result: on a
 * 199k-row field database a table walk cost 927 ms of main-thread time, and the
 * covering index brings it to 9 ms.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'os';
import { canLoadNodeSqlite, nodeSqliteBetterSqlite3Mock } from '../../helpers/nodeSqlite';

vi.mock('better-sqlite3', () => nodeSqliteBetterSqlite3Mock());

vi.mock('electron', () => ({
	app: { getPath: vi.fn(() => os.tmpdir()) },
}));

import {
	initCueDb,
	closeCueDb,
	recordCueEvent,
	updateCueEventStatus,
	getCueRunTotals,
	getCueRunTotalsByDay,
	getCueRunIntervals,
	getCueTypicalRuntime,
	getCuePipelineFirstRunDays,
} from '../../../main/cue/cue-db';
// After the helpers import: the hoisted mock factory above reads it.
import Database from 'better-sqlite3';

const BASE_MS = 1_700_000_000_000;

function seedRun(id: string, createdAt: number, status: 'completed' | 'failed', ms: number): void {
	vi.setSystemTime(createdAt);
	recordCueEvent({
		id,
		type: 'time.heartbeat',
		triggerName: 'trigger',
		sessionId: 'agent-1',
		subscriptionName: 'sub',
		status: 'running',
	});
	vi.setSystemTime(createdAt + ms);
	updateCueEventStatus(id, status);
}

/**
 * Run `read`, capture the SQL it prepares, and return SQLite's plan for it on
 * the same connection. Reads the real query, so the test cannot drift from it.
 */
async function planOf(read: () => unknown, params: number[] = [0]): Promise<string> {
	const prepare = vi.spyOn(Database.prototype, 'prepare');
	await read();
	const call = prepare.mock.calls.findIndex(([sql]) => /FROM cue_events/.test(String(sql)));
	expect(call).toBeGreaterThanOrEqual(0);
	const sql = String(prepare.mock.calls[call][0]);
	const db = prepare.mock.contexts[call] as InstanceType<typeof Database>;
	prepare.mockRestore();
	const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
	return rows.map((r) => r.detail).join('\n');
}

describe.skipIf(!canLoadNodeSqlite())('Cue run totals (real SQLite)', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(BASE_MS);
		closeCueDb();
		initCueDb(undefined, ':memory:');
	});

	it('reports the first day each named pipeline ran, and omits one that never did', () => {
		const run = (
			id: string,
			pipelineId: string | null,
			createdAt: number,
			sessionId = 'agent-1'
		) => {
			vi.setSystemTime(createdAt);
			recordCueEvent({
				id,
				type: 'time.heartbeat',
				triggerName: 'trigger',
				sessionId,
				subscriptionName: 'sub',
				status: 'running',
				pipelineId,
			});
		};
		run('late', 'Digest', BASE_MS + 5 * 86_400_000);
		run('early', 'Digest', BASE_MS);
		run('other', 'Not asked', BASE_MS);
		const on = (subscription: string, ...sessionIds: string[]) => ({ subscription, sessionIds });
		const dayOf = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);

		expect(
			getCuePipelineFirstRunDays(
				new Map([
					['Digest', [on('digest-1', 'agent-1')]],
					['Never ran', [on('never-1', 'agent-1')]],
				])
			)
		).toEqual(new Map([['Digest', dayOf(BASE_MS)]]));

		// Recorded with usage stats off: no pipeline, so the subscription decides,
		// and only on its own agents, whoever else the query names.
		run('unnamed', null, BASE_MS - 3 * 86_400_000);
		run('elsewhere', null, BASE_MS - 9 * 86_400_000, 'agent-2');
		expect(
			getCuePipelineFirstRunDays(
				new Map([
					['Digest', [on('sub', 'agent-1')]],
					['Fan out', [on('other-sub', 'agent-2')]],
				])
			)
		).toEqual(new Map([['Digest', dayOf(BASE_MS - 3 * 86_400_000)]]));
	});

	afterEach(() => {
		closeCueDb();
		vi.useRealTimers();
	});

	it('counts only completed runs since the cutoff', () => {
		seedRun('old', BASE_MS - 60_000, 'completed', 1_000);
		seedRun('a', BASE_MS, 'completed', 2_000);
		seedRun('b', BASE_MS + 10_000, 'completed', 3_000);
		seedRun('failed', BASE_MS + 20_000, 'failed', 50_000);

		expect(getCueRunTotals(BASE_MS)).toEqual({ count: 2, durationMs: 5_000 });
		expect(getCueRunTotalsByDay(BASE_MS)).toEqual([
			{ date: expect.any(String), count: 2, durationMs: 5_000 },
		]);
	});

	it('returns every finished run overlapping the window as a busy interval', async () => {
		seedRun('long-ago', BASE_MS - 3 * 24 * 60 * 60_000, 'completed', 1_000);
		seedRun('reaches-in', BASE_MS - 5_000, 'completed', 10_000);
		seedRun('ended-before', BASE_MS - 10_000, 'completed', 5_000);
		seedRun('failed', BASE_MS + 20_000, 'failed', 50_000);
		vi.setSystemTime(BASE_MS + 30_000);
		recordCueEvent({
			id: 'in-flight',
			type: 'time.heartbeat',
			triggerName: 'trigger',
			sessionId: 'agent-2',
			subscriptionName: 'sub',
			status: 'running',
		});

		const intervals = (await getCueRunIntervals(BASE_MS)).sort((a, b) => a.startMs - b.startMs);
		expect(intervals).toEqual([
			{ agentKey: 'agent-1', startMs: BASE_MS - 5_000, endMs: BASE_MS + 5_000 },
			{ agentKey: 'agent-1', startMs: BASE_MS + 20_000, endMs: BASE_MS + 70_000 },
		]);
	});

	it('takes the usual run time from completed runs of that subscription only', () => {
		seedRun('one', BASE_MS, 'completed', 10_000);
		expect(getCueTypicalRuntime('agent-1', 'sub')).toBeNull();

		seedRun('two', BASE_MS + 100_000, 'completed', 20_000);
		seedRun('three', BASE_MS + 200_000, 'completed', 90_000);
		seedRun('broke', BASE_MS + 300_000, 'failed', 1);

		expect(getCueTypicalRuntime('agent-1', 'sub')).toEqual({ medianMs: 20_000, runs: 3 });
		expect(getCueTypicalRuntime('agent-1', 'other')).toBeNull();
		expect(getCueTypicalRuntime('agent-2', 'sub')).toBeNull();
	});

	it('returns each run once when the window spans many slices, without holding the thread', async () => {
		const HOUR = 60 * 60_000;
		// Slices start a day before the window and are six hours long, so these sit
		// on a slice edge, just before one, and days apart.
		const starts = [0, 6 * HOUR - 1, 6 * HOUR, 60 * HOUR].map((offset) => BASE_MS + offset);
		starts.forEach((start, index) => seedRun(`run-${index}`, start, 'completed', 1_000));
		vi.setSystemTime(BASE_MS + 72 * HOUR);

		let otherWorkRan = false;
		setImmediate(() => {
			otherWorkRan = true;
		});
		const intervals = await getCueRunIntervals(BASE_MS);

		expect(intervals.map((run) => run.startMs)).toEqual(starts);
		expect(otherWorkRan).toBe(true);
	});

	it('reads the totals from the covering index, never the table rows', async () => {
		const plan = await planOf(() => getCueRunTotals(0));
		expect(plan).toContain('USING COVERING INDEX idx_cue_events_run_totals');
	});

	it('reads the busy intervals from their covering index', async () => {
		const plan = await planOf(() => getCueRunIntervals(BASE_MS), [0, 0, 0]);
		expect(plan).toContain('USING COVERING INDEX idx_cue_events_run_intervals');
	});

	it('reads the per-day totals from the covering index too', async () => {
		const plan = await planOf(() => getCueRunTotalsByDay(0));
		expect(plan).toContain('USING COVERING INDEX idx_cue_events_run_totals');
	});
});
