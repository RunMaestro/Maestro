// @vitest-environment node
/**
 * Real-SQLite tests for the Cue fleet summary reads: the 15-minute run buckets
 * behind the "When it runs" chart (`getCueFleetRunBuckets()`), the per-agent,
 * per-subscription run groups behind "what ran in this hour" and the runtime
 * estimate (`getCueFleetSubscriptionRuns()`), and the recorded chain steps that
 * confirm "what triggers what" (`getCueObservedChainEdges()`).
 *
 * All three share one "is this row a run" predicate: a status this build writes
 * for a run, minus queue cleanups that discarded work.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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
	getCueFleetRunBuckets,
	getCueFleetSubscriptionRuns,
	getCueObservedChainEdges,
	getCueObservedTriggers,
	getCueSubscriptionTriggerStats,
	isCueHistoryReadable,
} from '../../../main/cue/cue-db';
// After the helpers import: the hoisted mock factory above reads it.
import Database from 'better-sqlite3';

const MIN = 60_000;
const BUCKET_MS = 15 * MIN;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** On an epoch hour, so it is also on a 15-minute bucket boundary. */
const BASE_MS = 472_223 * HOUR;

interface SeedRun {
	id: string;
	at: number;
	type?: string;
	sessionId?: string;
	subscriptionName?: string;
	/** Status the row is written with. */
	status?: string;
	/** Status the row ends in; omitted leaves it as written (still running). */
	finalStatus?: string;
	/** How long after `at` the row is finished. */
	durationMs?: number;
	payload?: string;
	parentEventId?: string;
}

function seed(run: SeedRun): void {
	vi.setSystemTime(run.at);
	recordCueEvent({
		id: run.id,
		type: run.type ?? 'time.scheduled',
		triggerName: 'trigger',
		sessionId: run.sessionId ?? 'alpha',
		subscriptionName: run.subscriptionName ?? 'Nightly Digest',
		status: run.status ?? 'running',
		payload: run.payload,
		parentEventId: run.parentEventId,
	});
	if (run.finalStatus) {
		vi.setSystemTime(run.at + (run.durationMs ?? 0));
		updateCueEventStatus(run.id, run.finalStatus);
	}
}

const DROPPED_PAYLOAD = JSON.stringify({ droppedFromQueue: true });

/**
 * Run `read`, capture the SQL it prepares, and return SQLite's plan for it on
 * the same connection with `params` bound. Reads the real query, so the test
 * cannot drift from it.
 */
function planOf(read: () => void, params: unknown[]): string {
	const prepare = vi.spyOn(Database.prototype, 'prepare');
	read();
	const call = prepare.mock.calls.findIndex(([sql]) => /FROM cue_events/.test(String(sql)));
	expect(call).toBeGreaterThanOrEqual(0);
	const sql = String(prepare.mock.calls[call][0]);
	const db = prepare.mock.contexts[call] as InstanceType<typeof Database>;
	prepare.mockRestore();
	const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
	return rows.map((r) => r.detail).join('\n');
}

describe.skipIf(!canLoadNodeSqlite())('Cue fleet reads (real SQLite)', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(BASE_MS);
		closeCueDb();
		initCueDb(undefined, ':memory:');
	});

	afterEach(() => {
		closeCueDb();
		vi.useRealTimers();
	});

	describe('getCueFleetRunBuckets', () => {
		const window = { sinceMs: BASE_MS - DAY, untilMs: BASE_MS + HOUR, bucketMs: BUCKET_MS };

		it('groups runs into epoch-aligned buckets, split into heartbeats and work', () => {
			seed({ id: 'w1', at: BASE_MS + 1 * MIN, finalStatus: 'completed', durationMs: 2_000 });
			seed({ id: 'w2', at: BASE_MS + 5 * MIN, finalStatus: 'failed', durationMs: 3_000 });
			seed({
				id: 'hb1',
				at: BASE_MS + 10 * MIN,
				type: 'time.heartbeat',
				subscriptionName: 'Inbox Sweep',
				finalStatus: 'completed',
				durationMs: 1_000,
			});
			seed({ id: 'w3', at: BASE_MS + 20 * MIN, finalStatus: 'completed', durationMs: 4_000 });

			expect(getCueFleetRunBuckets(window)).toEqual([
				{ bucketStart: BASE_MS, heartbeat: false, runs: 2, runtimeMs: 5_000, failed: 1 },
				{ bucketStart: BASE_MS, heartbeat: true, runs: 1, runtimeMs: 1_000, failed: 0 },
				{
					bucketStart: BASE_MS + BUCKET_MS,
					heartbeat: false,
					runs: 1,
					runtimeMs: 4_000,
					failed: 0,
				},
			]);
		});

		it('returns buckets oldest first', () => {
			seed({ id: 'late', at: BASE_MS + 40 * MIN, finalStatus: 'completed', durationMs: 1 });
			seed({ id: 'early', at: BASE_MS - 3 * HOUR, finalStatus: 'completed', durationMs: 1 });

			expect(getCueFleetRunBuckets(window).map((b) => b.bucketStart)).toEqual([
				BASE_MS - 3 * HOUR,
				BASE_MS + 30 * MIN,
			]);
		});

		it('honors the bucket width it is given', () => {
			seed({ id: 'a', at: BASE_MS + 1 * MIN, finalStatus: 'completed' });
			seed({ id: 'b', at: BASE_MS + 50 * MIN, finalStatus: 'completed' });

			expect(getCueFleetRunBuckets({ ...window, bucketMs: HOUR })).toEqual([
				{ bucketStart: BASE_MS, heartbeat: false, runs: 2, runtimeMs: 0, failed: 0 },
			]);
		});

		it('includes sinceMs and excludes untilMs', () => {
			seed({ id: 'before', at: BASE_MS - 1, finalStatus: 'completed' });
			seed({ id: 'at-since', at: BASE_MS, finalStatus: 'completed' });
			seed({ id: 'just-inside', at: BASE_MS + HOUR - 1, finalStatus: 'completed' });
			seed({ id: 'at-until', at: BASE_MS + HOUR, finalStatus: 'completed' });

			const rows = getCueFleetRunBuckets({
				sinceMs: BASE_MS,
				untilMs: BASE_MS + HOUR,
				bucketMs: HOUR,
			});
			expect(rows).toEqual([
				{ bucketStart: BASE_MS, heartbeat: false, runs: 2, runtimeMs: 0, failed: 0 },
			]);
		});

		it('counts a run still in flight with no runtime', () => {
			seed({ id: 'running', at: BASE_MS + 2 * MIN });
			seed({ id: 'done', at: BASE_MS + 3 * MIN, finalStatus: 'completed', durationMs: 7_000 });

			expect(getCueFleetRunBuckets(window)).toEqual([
				{ bucketStart: BASE_MS, heartbeat: false, runs: 2, runtimeMs: 7_000, failed: 0 },
			]);
		});

		it('never adds a negative runtime when completed_at is before created_at', () => {
			seed({ id: 'skewed', at: BASE_MS + 5 * MIN, finalStatus: 'completed', durationMs: -30_000 });
			seed({ id: 'ok', at: BASE_MS + 6 * MIN, finalStatus: 'completed', durationMs: 2_000 });

			expect(getCueFleetRunBuckets(window)).toEqual([
				{ bucketStart: BASE_MS, heartbeat: false, runs: 2, runtimeMs: 2_000, failed: 0 },
			]);
		});

		it('counts failed and timeout as failed, stopped as a run that did not fail', () => {
			seed({ id: 'f', at: BASE_MS + 1 * MIN, finalStatus: 'failed', durationMs: 1_000 });
			seed({ id: 't', at: BASE_MS + 2 * MIN, finalStatus: 'timeout', durationMs: 1_000 });
			seed({ id: 's', at: BASE_MS + 3 * MIN, finalStatus: 'stopped', durationMs: 1_000 });
			seed({ id: 'c', at: BASE_MS + 4 * MIN, finalStatus: 'completed', durationMs: 1_000 });

			expect(getCueFleetRunBuckets(window)).toEqual([
				{ bucketStart: BASE_MS, heartbeat: false, runs: 4, runtimeMs: 4_000, failed: 2 },
			]);
		});

		it('leaves out unknown statuses and rows dropped from the queue', () => {
			seed({ id: 'run', at: BASE_MS + 1 * MIN, finalStatus: 'completed', durationMs: 1_000 });
			// A status a newer build might write: not something this build can describe.
			seed({ id: 'future', at: BASE_MS + 2 * MIN, status: 'deferred-v2' });
			seed({ id: 'queued', at: BASE_MS + 3 * MIN, status: 'queued' });
			// Queue cleanup: written as a timeout, but nothing ran.
			seed({
				id: 'dropped',
				at: BASE_MS + 4 * MIN,
				status: 'timeout',
				payload: DROPPED_PAYLOAD,
			});
			// A real timeout with an unrelated payload still counts, and fails.
			seed({
				id: 'real-timeout',
				at: BASE_MS + 5 * MIN,
				payload: JSON.stringify({ droppedFromQueue: false, note: 'x' }),
				finalStatus: 'timeout',
				durationMs: 1_000,
			});
			// A non-JSON payload must not break the dropped check.
			seed({
				id: 'junk-payload',
				at: BASE_MS + 6 * MIN,
				payload: 'not json',
				finalStatus: 'timeout',
				durationMs: 1_000,
			});

			expect(getCueFleetRunBuckets(window)).toEqual([
				{ bucketStart: BASE_MS, heartbeat: false, runs: 3, runtimeMs: 3_000, failed: 2 },
			]);
		});

		it('returns [] when nothing ran in the window', () => {
			seed({ id: 'old', at: BASE_MS - 2 * DAY, finalStatus: 'completed' });
			expect(getCueFleetRunBuckets(window)).toEqual([]);
		});

		it('returns [] when the database is not open', () => {
			closeCueDb();
			expect(getCueFleetRunBuckets(window)).toEqual([]);
		});

		it('searches by the window rather than walking the table', () => {
			const plan = planOf(() => getCueFleetRunBuckets(window), [0, 1]);
			expect(plan).toMatch(/SEARCH cue_events USING (COVERING )?INDEX/);
		});
	});

	describe('getCueFleetSubscriptionRuns', () => {
		const window = { sinceMs: BASE_MS - DAY, untilMs: BASE_MS + HOUR, includeHeartbeats: true };

		it('groups runs per agent and subscription with runtime, finished, failed and newest run', () => {
			seed({ id: 'a1', at: BASE_MS + 1 * MIN, finalStatus: 'completed', durationMs: 2_000 });
			seed({ id: 'a2', at: BASE_MS + 2 * MIN, finalStatus: 'failed', durationMs: 4_000 });
			seed({ id: 'a3', at: BASE_MS + 3 * MIN });
			// Same subscription name on another agent is its own group.
			seed({
				id: 'b1',
				at: BASE_MS + 4 * MIN,
				sessionId: 'bravo',
				finalStatus: 'completed',
				durationMs: 1_000,
			});

			expect(getCueFleetSubscriptionRuns(window)).toEqual([
				{
					sessionId: 'alpha',
					subscriptionName: 'Nightly Digest',
					eventType: 'time.scheduled',
					runs: 3,
					runtimeMs: 6_000,
					finished: 2,
					failed: 1,
					lastAtMs: BASE_MS + 3 * MIN,
					outputPhase: false,
				},
				{
					sessionId: 'bravo',
					subscriptionName: 'Nightly Digest',
					eventType: 'time.scheduled',
					runs: 1,
					runtimeMs: 1_000,
					finished: 1,
					failed: 0,
					lastAtMs: BASE_MS + 4 * MIN,
					outputPhase: false,
				},
			]);
		});

		it('keeps a generated output phase apart from a subscription the user named `x:output`', () => {
			// Generated: carries the run manager's marker.
			seed({
				id: 'gen',
				at: BASE_MS + 1 * MIN,
				subscriptionName: 'report:output',
				payload: JSON.stringify({ outputPromptPhase: true }),
				finalStatus: 'completed',
			});
			// The user's own subscription of that name: no marker.
			seed({
				id: 'own1',
				at: BASE_MS + 2 * MIN,
				subscriptionName: 'report:output',
				finalStatus: 'completed',
			});
			seed({
				id: 'own2',
				at: BASE_MS + 3 * MIN,
				subscriptionName: 'report:output',
				finalStatus: 'completed',
			});

			const rows = getCueFleetSubscriptionRuns(window);
			expect(rows).toHaveLength(2);
			expect(rows).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						subscriptionName: 'report:output',
						outputPhase: true,
						runs: 1,
					}),
					expect.objectContaining({
						subscriptionName: 'report:output',
						outputPhase: false,
						runs: 2,
					}),
				])
			);
		});

		it('orders by run count, then by newest run, and honors the limit', () => {
			// Inbox Sweep: 1 run, newest. Nightly Digest: 2 runs. Weekly Report: 1 run, oldest.
			seed({ id: 'n1', at: BASE_MS + 1 * MIN, finalStatus: 'completed' });
			seed({ id: 'n2', at: BASE_MS + 2 * MIN, finalStatus: 'completed' });
			seed({
				id: 'w1',
				at: BASE_MS + 3 * MIN,
				subscriptionName: 'Weekly Report',
				finalStatus: 'completed',
			});
			seed({
				id: 'i1',
				at: BASE_MS + 9 * MIN,
				subscriptionName: 'Inbox Sweep',
				finalStatus: 'completed',
			});

			const names = (rows: Array<{ subscriptionName: string }>) =>
				rows.map((r) => r.subscriptionName);
			expect(names(getCueFleetSubscriptionRuns(window))).toEqual([
				'Nightly Digest',
				'Inbox Sweep',
				'Weekly Report',
			]);
			expect(names(getCueFleetSubscriptionRuns({ ...window, limit: 2 }))).toEqual([
				'Nightly Digest',
				'Inbox Sweep',
			]);
		});

		it('leaves heartbeat runs out when includeHeartbeats is false', () => {
			seed({ id: 'work', at: BASE_MS + 1 * MIN, finalStatus: 'completed' });
			seed({
				id: 'hb',
				at: BASE_MS + 2 * MIN,
				type: 'time.heartbeat',
				subscriptionName: 'Inbox Sweep',
				finalStatus: 'completed',
			});

			const withHeartbeats = getCueFleetSubscriptionRuns(window);
			expect(withHeartbeats.map((r) => [r.subscriptionName, r.eventType])).toEqual(
				expect.arrayContaining([
					['Nightly Digest', 'time.scheduled'],
					['Inbox Sweep', 'time.heartbeat'],
				])
			);
			expect(withHeartbeats).toHaveLength(2);

			const withoutHeartbeats = getCueFleetSubscriptionRuns({
				...window,
				includeHeartbeats: false,
			});
			expect(withoutHeartbeats.map((r) => r.subscriptionName)).toEqual(['Nightly Digest']);
		});

		it('includes sinceMs, excludes untilMs, and drops rows that are not runs', () => {
			seed({ id: 'before', at: BASE_MS - 1, finalStatus: 'completed' });
			seed({ id: 'at-since', at: BASE_MS, finalStatus: 'completed' });
			seed({ id: 'at-until', at: BASE_MS + HOUR, finalStatus: 'completed' });
			seed({ id: 'future', at: BASE_MS + 1 * MIN, status: 'deferred-v2' });
			seed({
				id: 'dropped',
				at: BASE_MS + 2 * MIN,
				status: 'timeout',
				payload: DROPPED_PAYLOAD,
			});

			const rows = getCueFleetSubscriptionRuns({
				sinceMs: BASE_MS,
				untilMs: BASE_MS + HOUR,
				includeHeartbeats: true,
			});
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({ runs: 1, lastAtMs: BASE_MS, failed: 0 });
		});

		it('does not count a skewed completion as finished or as negative runtime', () => {
			seed({ id: 'skewed', at: BASE_MS + 5 * MIN, finalStatus: 'completed', durationMs: -30_000 });

			expect(getCueFleetSubscriptionRuns(window)[0]).toMatchObject({
				runs: 1,
				runtimeMs: 0,
				finished: 0,
			});
		});

		it('returns [] when the database is not open', () => {
			closeCueDb();
			expect(getCueFleetSubscriptionRuns(window)).toEqual([]);
		});

		it('searches by the window rather than walking the table', () => {
			const plan = planOf(() => getCueFleetSubscriptionRuns(window), [0, 1, 500]);
			expect(plan).toMatch(/SEARCH cue_events USING (COVERING )?INDEX/);
		});
	});

	describe('getCueObservedTriggers', () => {
		it('names each caller once per subscription it started, inside the window', () => {
			const by = (subscriptionName?: string) =>
				JSON.stringify({
					manual: true,
					startedByCue: {
						runId: 'r',
						...(subscriptionName && { sessionId: 'alpha', subscriptionName }),
					},
				});
			const started = { type: 'cli.trigger', sessionId: 'bravo', subscriptionName: 'Report' };
			seed({ ...started, id: 'old', at: BASE_MS - DAY, payload: by('Old caller') });
			seed({ ...started, id: 'one', at: BASE_MS, payload: by('Collect') });
			seed({ ...started, id: 'two', at: BASE_MS + MIN, payload: by('Collect') });
			// The run had ended before the engine could name it.
			seed({ ...started, id: 'nameless', at: BASE_MS + MIN, payload: by() });
			seed({ ...started, id: 'person', at: BASE_MS + MIN, payload: '{"manual":true}' });
			seed({ ...started, id: 'broken', at: BASE_MS + MIN, payload: '{"startedByCue":' });

			expect(getCueObservedTriggers(BASE_MS)).toEqual([
				{
					callerSessionId: 'alpha',
					callerSubscription: 'Collect',
					startedSessionId: 'bravo',
					startedSubscription: 'Report',
				},
			]);
		});
	});

	describe('getCueObservedChainEdges', () => {
		it('joins each child run to its parent run and groups by both subscriptions', () => {
			seed({ id: 'p1', at: BASE_MS, finalStatus: 'completed', durationMs: 1_000 });
			seed({
				id: 'c1',
				at: BASE_MS + 1 * MIN,
				type: 'agent.completed',
				sessionId: 'bravo',
				subscriptionName: 'Inbox Sweep',
				parentEventId: 'p1',
				finalStatus: 'completed',
			});
			seed({ id: 'p2', at: BASE_MS + 10 * MIN, finalStatus: 'completed' });
			seed({
				id: 'c2',
				at: BASE_MS + 11 * MIN,
				type: 'agent.completed',
				sessionId: 'bravo',
				subscriptionName: 'Inbox Sweep',
				parentEventId: 'p2',
			});

			expect(getCueObservedChainEdges(BASE_MS)).toEqual([
				{
					parentSessionId: 'alpha',
					parentSubscription: 'Nightly Digest',
					childSessionId: 'bravo',
					childSubscription: 'Inbox Sweep',
					runs: 2,
					lastAtMs: BASE_MS + 11 * MIN,
				},
			]);
		});

		it('bounds the child side by sinceMs, but not the parent side', () => {
			// Parent before the bound, child at it: counted.
			seed({ id: 'old-parent', at: BASE_MS - 1 * MIN, finalStatus: 'completed' });
			seed({
				id: 'child-at-since',
				at: BASE_MS,
				sessionId: 'bravo',
				subscriptionName: 'Inbox Sweep',
				parentEventId: 'old-parent',
			});
			// Child before the bound: not counted.
			seed({ id: 'older-parent', at: BASE_MS - 8 * DAY, finalStatus: 'completed' });
			seed({
				id: 'child-too-old',
				at: BASE_MS - 8 * DAY + 1 * MIN,
				sessionId: 'bravo',
				subscriptionName: 'Inbox Sweep',
				parentEventId: 'older-parent',
			});

			expect(getCueObservedChainEdges(BASE_MS)).toEqual([
				expect.objectContaining({ runs: 1, lastAtMs: BASE_MS }),
			]);
		});

		it('ignores runs with no parent and runs whose parent row is gone', () => {
			seed({ id: 'root', at: BASE_MS + 1 * MIN, finalStatus: 'completed' });
			seed({
				id: 'orphan',
				at: BASE_MS + 2 * MIN,
				sessionId: 'bravo',
				subscriptionName: 'Inbox Sweep',
				parentEventId: 'pruned-parent',
			});

			expect(getCueObservedChainEdges(BASE_MS)).toEqual([]);
		});

		it('keeps distinct parent and child pairs apart', () => {
			seed({ id: 'p', at: BASE_MS, finalStatus: 'completed' });
			seed({
				id: 'to-bravo',
				at: BASE_MS + 1 * MIN,
				sessionId: 'bravo',
				subscriptionName: 'Inbox Sweep',
				parentEventId: 'p',
			});
			seed({
				id: 'to-alpha',
				at: BASE_MS + 2 * MIN,
				sessionId: 'alpha',
				subscriptionName: 'Inbox Sweep',
				parentEventId: 'p',
			});

			const edges = getCueObservedChainEdges(BASE_MS).sort((a, b) =>
				a.childSessionId.localeCompare(b.childSessionId)
			);
			expect(edges.map((e) => [e.childSessionId, e.runs])).toEqual([
				['alpha', 1],
				['bravo', 1],
			]);
		});

		it('leaves out a dropped queue item and a two-phase run output row', () => {
			seed({ id: 'p', at: BASE_MS, finalStatus: 'completed' });
			// A cleanup discarded the queued child: it never ran.
			seed({
				id: 'dropped',
				at: BASE_MS + 1 * MIN,
				sessionId: 'bravo',
				subscriptionName: 'Inbox Sweep',
				status: 'timeout',
				payload: DROPPED_PAYLOAD,
				parentEventId: 'p',
			});
			// The parent's own output phase: same agent, `<name>:output`.
			seed({
				id: 'p-output',
				at: BASE_MS + 2 * MIN,
				subscriptionName: 'Nightly Digest:output',
				payload: JSON.stringify({ outputPromptPhase: true }),
				parentEventId: 'p',
				finalStatus: 'completed',
			});
			seed({
				id: 'real',
				at: BASE_MS + 3 * MIN,
				sessionId: 'bravo',
				subscriptionName: 'Inbox Sweep',
				parentEventId: 'p',
				finalStatus: 'failed',
			});

			expect(getCueObservedChainEdges(BASE_MS)).toEqual([
				expect.objectContaining({
					parentSubscription: 'Nightly Digest',
					childSessionId: 'bravo',
					childSubscription: 'Inbox Sweep',
					runs: 1,
				}),
			]);
		});

		it('keeps a follow-up the user named `<name>:output`: only the marker makes an output phase', () => {
			seed({ id: 'p', at: BASE_MS, finalStatus: 'completed' });
			seed({
				id: 'follow',
				at: BASE_MS + 1 * MIN,
				subscriptionName: 'Nightly Digest:output',
				parentEventId: 'p',
				finalStatus: 'completed',
			});
			seed({
				id: 'broken',
				at: BASE_MS + 2 * MIN,
				subscriptionName: 'Nightly Digest:output',
				payload: '{not json',
				parentEventId: 'p',
				finalStatus: 'completed',
			});

			expect(getCueObservedChainEdges(BASE_MS)).toEqual([
				expect.objectContaining({
					parentSubscription: 'Nightly Digest',
					childSubscription: 'Nightly Digest:output',
					runs: 2,
				}),
			]);
		});

		it('returns [] when the database is not open', () => {
			closeCueDb();
			expect(getCueObservedChainEdges(0)).toEqual([]);
		});
	});
});

describe.skipIf(!canLoadNodeSqlite())('Cue history while Cue is off (real SQLite file)', () => {
	let dir: string;
	let dbPath: string;

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(BASE_MS);
		closeCueDb();
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-history-'));
		dbPath = path.join(dir, 'cue.db');
	});

	afterEach(() => {
		closeCueDb();
		vi.useRealTimers();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('still reads the history on disk after the engine closes its connection', () => {
		initCueDb(undefined, dbPath);
		seed({ id: 'p', at: BASE_MS, finalStatus: 'completed', durationMs: 2_000 });
		seed({
			id: 'c',
			at: BASE_MS + 1 * MIN,
			sessionId: 'bravo',
			subscriptionName: 'Inbox Sweep',
			parentEventId: 'p',
			finalStatus: 'completed',
		});
		closeCueDb();

		expect(isCueHistoryReadable()).toBe(true);
		const window = { sinceMs: BASE_MS - HOUR, untilMs: BASE_MS + HOUR };
		expect(
			getCueFleetRunBuckets({ ...window, bucketMs: BUCKET_MS }).reduce((n, b) => n + b.runs, 0)
		).toBe(2);
		expect(
			getCueFleetSubscriptionRuns({ ...window, includeHeartbeats: true }).map((r) => r.runs)
		).toEqual([1, 1]);
		expect(getCueObservedChainEdges(BASE_MS - HOUR)).toHaveLength(1);
		expect(getCueSubscriptionTriggerStats()).toHaveLength(2);
	});

	it('hands the file back to the engine when Cue comes back on', () => {
		initCueDb(undefined, dbPath);
		seed({ id: 'first', at: BASE_MS, finalStatus: 'completed' });
		closeCueDb();
		expect(getCueSubscriptionTriggerStats()).toHaveLength(1);

		// Reopening for writes must not trip over the read-only stand-in.
		initCueDb(undefined, dbPath);
		seed({ id: 'second', at: BASE_MS + MIN, sessionId: 'bravo', finalStatus: 'completed' });
		expect(getCueSubscriptionTriggerStats()).toHaveLength(2);
	});

	it('says history is unavailable when there is no database file, instead of reading it as empty', () => {
		initCueDb(undefined, dbPath);
		closeCueDb();
		fs.rmSync(dbPath, { force: true });
		fs.rmSync(`${dbPath}-wal`, { force: true });
		fs.rmSync(`${dbPath}-shm`, { force: true });

		expect(isCueHistoryReadable()).toBe(false);
		expect(getCueSubscriptionTriggerStats()).toEqual([]);
		// Never created as a side effect of the read.
		expect(fs.existsSync(dbPath)).toBe(false);
	});
});
