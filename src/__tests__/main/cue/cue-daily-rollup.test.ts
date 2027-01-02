// @vitest-environment node
/**
 * The Cue daily rollup: what stays when a day of runs is pruned.
 *
 * - The pure builder (grouping, histogram, slowest runs, JSON round trip)
 * - `pruneCueEvents()` on real SQLite: totals are the same before and after,
 *   the cut is at local midnight, a second prune adds nothing, and runs whose
 *   tokens cannot be read yet are left alone
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'os';
import { canLoadNodeSqlite, nodeSqliteBetterSqlite3Mock } from '../../helpers/nodeSqlite';

vi.mock('better-sqlite3', () => nodeSqliteBetterSqlite3Mock());

vi.mock('electron', () => ({
	app: { getPath: vi.fn(() => os.tmpdir()) },
}));

import {
	closeCueDb,
	getCueAgentTurnDays,
	getCueDailyProfiles,
	getCueDailyStats,
	getCueEventsForStats,
	getCueRunTotals,
	getCueRunTotalsByDay,
	getCueStatsSince,
	initCueDb,
	pruneCueEvents,
	recordCueEvent,
	updateCueEventStatus,
	type CueStatsEventRecord,
} from '../../../main/cue/cue-db';
import {
	buildCueDailyRollup,
	CUE_DAILY_SLOWEST_RUNS,
	histogramDuration,
	localHourStart,
	mergeCueDailyProfiles,
	parseCueDailyProfile,
	serializeCueDailyProfile,
} from '../../../main/cue/stats/cue-daily-rollup';
import type { CueRunAttribution } from '../../../main/cue/stats/cue-run-attribution';

const DAY_MS = 24 * 60 * 60 * 1000;
const ORPHANED = 'orphaned-run';
/** Noon, so an offset of whole days never crosses a midnight by accident. */
const NOW = new Date(2026, 5, 20, 12, 0, 0).getTime();

const noAttribution: CueRunAttribution = {
	tokensByProvider: new Map(),
	agentTypeBySession: new Map(),
};

function makeEvent(overrides: Partial<CueStatsEventRecord> = {}): CueStatsEventRecord {
	const createdAt = overrides.createdAt ?? NOW;
	return {
		id: 'evt',
		type: 'time.heartbeat',
		triggerName: 'trigger',
		sessionId: 'agent-1',
		subscriptionName: 'sub',
		status: 'completed',
		createdAt,
		completedAt: createdAt + 1_000,
		payload: null,
		pipelineId: null,
		chainRootId: 'evt',
		parentEventId: null,
		providerSessionId: null,
		...overrides,
	} as CueStatsEventRecord;
}

describe('buildCueDailyRollup', () => {
	it('groups by type, agent, subscription, pipeline and provider', () => {
		const { stats, profiles } = buildCueDailyRollup(
			[
				makeEvent({ id: 'a' }),
				makeEvent({ id: 'b', status: 'failed' }),
				makeEvent({ id: 'c', pipelineId: 'pipe' }),
				makeEvent({ id: 'd', type: 'file.changed' }),
			],
			{ ...noAttribution, agentTypeBySession: new Map([['agent-1', 'codex']]) }
		);
		expect(stats).toHaveLength(3);
		expect(stats[0]).toMatchObject({ type: 'time.heartbeat', pipelineId: '', agentType: 'codex' });
		// Only the completed run is timed.
		expect(stats[0].totals).toMatchObject({
			occurrences: 2,
			successCount: 1,
			failureCount: 1,
			timedRunCount: 1,
			totalDurationMs: 1_000,
		});
		expect(profiles.map((p) => p.type)).toEqual(['time.heartbeat', 'file.changed']);
	});

	it("credits a run's own stream usage and the provider it names, as the dashboard does", () => {
		const usage = (providerId?: string) =>
			JSON.stringify({
				inputTokens: 100,
				outputTokens: 20,
				...(providerId && {
					accounting: { providerId, scope: 'turn', cost: { status: 'unknown' } },
				}),
			});
		const { stats } = buildCueDailyRollup(
			[
				makeEvent({ id: 'named', providerSessionId: 'p-1', streamUsageJson: usage('grok') }),
				makeEvent({ id: 'legacy', streamUsageJson: usage() }),
			],
			{ ...noAttribution, agentTypeBySession: new Map([['agent-1', 'claude-code']]) }
		);
		expect(stats.map((row) => [row.agentType, row.totals.totalInputTokens])).toEqual([
			['grok', 100],
			['claude-code', 100],
		]);
	});

	it('leaves out the events a gate or the injection screen stopped, which are not runs', () => {
		const { stats, profiles } = buildCueDailyRollup(
			[
				makeEvent({ id: 'ran' }),
				makeEvent({ id: 'gated', status: 'gated' }),
				makeEvent({ id: 'blocked', status: 'blocked-injection' }),
			],
			noAttribution
		);
		expect(stats).toHaveLength(1);
		expect(stats[0].totals.occurrences).toBe(1);
		expect(profiles).toHaveLength(1);
		expect(buildCueDailyRollup([makeEvent({ status: 'gated' })], noAttribution)).toEqual({
			stats: [],
			profiles: [],
		});
	});

	const split = { inputTokens: 700, inputCacheWriteTokens: 300 };
	it.each([
		['codex', split, 1000],
		['copilot-cli', split, 1000],
		// Saved before Copilot's writes were taken out of its input.
		['copilot-cli', { inputTokens: 1000 }, 1000],
		['claude-code', { inputTokens: 700 }, 700],
	])('keeps the input a %s run reported in every figure of the day', (agentType, usage, input) => {
		const streamUsageJson = JSON.stringify({
			...usage,
			outputTokens: 50,
			cacheCreationInputTokens: 300,
		});
		const { stats, profiles } = buildCueDailyRollup(
			[makeEvent({ id: 'run', streamUsageJson, completedAt: NOW + 1_000 })],
			{ ...noAttribution, agentTypeBySession: new Map([['agent-1', agentType]]) }
		);

		expect(stats[0].totals.totalInputTokens).toBe(input);
		expect(Array.from(profiles[0].hours.values())[0].inputTokens).toBe(input);
		expect(profiles[0].slowest[0].tokens).toBe(input + 50);
	});

	it('keeps the shortest and longest duration exact and buckets the rest', () => {
		const durations = [1_234, 45_678, 45_712, 98_765];
		const [profile] = buildCueDailyRollup(
			durations.map((ms, i) => makeEvent({ id: `r${i}`, completedAt: NOW + ms })),
			noAttribution
		).profiles;
		expect(Array.from(profile.durations)).toEqual([
			[1_234, 1],
			[46_000, 2],
			[98_765, 1],
		]);
	});

	it('keeps only the slowest runs, slowest first', () => {
		const [profile] = buildCueDailyRollup(
			Array.from({ length: CUE_DAILY_SLOWEST_RUNS + 5 }, (_, i) =>
				makeEvent({ id: `r${i}`, completedAt: NOW + (i + 1) * 1_000 })
			),
			noAttribution
		).profiles;
		expect(profile.slowest).toHaveLength(CUE_DAILY_SLOWEST_RUNS);
		expect(profile.slowest[0]).toMatchObject({ eventId: `r${CUE_DAILY_SLOWEST_RUNS + 4}` });
	});

	it('survives the JSON round trip, and merging two halves of a day adds them', () => {
		const [profile] = buildCueDailyRollup([makeEvent()], noAttribution).profiles;
		const restored = parseCueDailyProfile(profile.type, serializeCueDailyProfile(profile));
		expect(restored).toEqual(profile);

		const merged = mergeCueDailyProfiles(profile, restored);
		expect(merged.hours.get(12)).toMatchObject({ occurrences: 2, successCount: 2 });
		expect(merged.durations.get(1_000)).toBe(2);
		expect(merged.slowest).toHaveLength(2);
	});

	it('rounds a duration to two significant digits', () => {
		expect(histogramDuration(0)).toBe(0);
		expect(histogramDuration(94)).toBe(94);
		expect(histogramDuration(1_849)).toBe(1_800);
	});

	it('places an hour on its local day', () => {
		expect(localHourStart('2026-06-20', 12)).toBe(NOW);
	});
});

describe.skipIf(!canLoadNodeSqlite())('pruneCueEvents (real SQLite)', () => {
	function seedRun(
		id: string,
		createdAt: number,
		ms: number,
		status = 'completed',
		providerSessionId?: string,
		completion?: Parameters<typeof updateCueEventStatus>[3]
	): void {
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
		updateCueEventStatus(id, status, providerSessionId, completion);
		vi.setSystemTime(NOW);
	}

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		closeCueDb();
		initCueDb(undefined, ':memory:');
	});

	afterEach(() => {
		closeCueDb();
		vi.useRealTimers();
	});

	it('moves old days into the rollup without changing any total', async () => {
		seedRun('old-1', NOW - 10 * DAY_MS, 5_000);
		seedRun('old-2', NOW - 9 * DAY_MS, 7_000);
		seedRun('old-3', NOW - 9 * DAY_MS, 9_000, 'failed');
		seedRun('new', NOW - 1 * DAY_MS, 3_000);
		const totals = getCueRunTotals(0);
		const byDay = getCueRunTotalsByDay(0);
		const since = getCueStatsSince();

		await pruneCueEvents(7 * DAY_MS, { orphanedMessage: ORPHANED });

		expect(getCueEventsForStats(0, ORPHANED).map((e) => e.id)).toEqual(['new']);
		expect(getCueDailyStats(0).reduce((sum, row) => sum + row.totals.occurrences, 0)).toBe(3);
		expect(getCueDailyProfiles(0)).toHaveLength(2);
		expect(getCueRunTotals(0)).toEqual(totals);
		expect(getCueRunTotalsByDay(0)).toEqual(byDay);
		expect(getCueStatsSince()).toBe(since);
		expect(since).toBe('2026-06-10');
	});

	it('keeps refused runs and agent turns apart through the prune', async () => {
		seedRun('refused', NOW - 9 * DAY_MS, 5_000, 'failed', 'p-1', {
			refusal: 'model-declined',
		});
		seedRun('failed', NOW - 9 * DAY_MS, 5_000, 'failed', 'p-2');
		// A shell command: no model was asked.
		seedRun('command', NOW - 9 * DAY_MS, 5_000);
		const before = getCueAgentTurnDays(0);

		await pruneCueEvents(7 * DAY_MS, { orphanedMessage: ORPHANED });

		const sum = (key: 'occurrences' | 'successCount' | 'failureCount' | 'refusedCount') =>
			getCueDailyStats(0).reduce((total, row) => total + row.totals[key], 0);
		expect(sum('occurrences')).toBe(3);
		expect(sum('successCount')).toBe(1);
		expect(sum('failureCount')).toBe(1);
		expect(sum('refusedCount')).toBe(1);
		expect(
			getCueDailyProfiles(0)[0].slowest.find((run) => run.eventId === 'refused')
		).toMatchObject({ refusal: 'model-declined' });
		expect(before).toEqual([{ date: '2026-06-11', sessionId: 'agent-1', count: 2 }]);
		expect(getCueAgentTurnDays(0)).toEqual(before);
	});

	it('adds nothing when it runs again', async () => {
		seedRun('old', NOW - 10 * DAY_MS, 5_000);
		await pruneCueEvents(7 * DAY_MS, { orphanedMessage: ORPHANED });
		const totals = getCueRunTotals(0);
		await pruneCueEvents(7 * DAY_MS, { orphanedMessage: ORPHANED });
		expect(getCueRunTotals(0)).toEqual(totals);
	});

	it('cuts at local midnight, so a day is never split between the two tables', async () => {
		// Both are on the cutoff day; one is older than exactly 7 x 24 hours.
		seedRun('morning', NOW - 7 * DAY_MS - 3 * 60 * 60 * 1000, 1_000);
		seedRun('evening', NOW - 7 * DAY_MS + 3 * 60 * 60 * 1000, 1_000);
		await pruneCueEvents(7 * DAY_MS, { orphanedMessage: ORPHANED });
		expect(getCueEventsForStats(0, ORPHANED)).toHaveLength(2);
		expect(getCueDailyStats(0)).toEqual([]);
	});

	it('stores the provider the resolver found', async () => {
		seedRun('old', NOW - 10 * DAY_MS, 5_000);
		const resolveAttribution = vi.fn(async () => ({
			...noAttribution,
			agentTypeBySession: new Map([['agent-1', 'claude-code']]),
		}));
		await pruneCueEvents(7 * DAY_MS, { orphanedMessage: ORPHANED, resolveAttribution });
		expect(resolveAttribution).toHaveBeenCalledWith([
			expect.objectContaining({ sessionId: 'agent-1' }),
		]);
		expect(getCueDailyStats(0)[0].agentType).toBe('claude-code');
	});

	it('prunes nothing when the resolver fails', async () => {
		seedRun('old', NOW - 10 * DAY_MS, 5_000);
		await expect(
			pruneCueEvents(7 * DAY_MS, {
				orphanedMessage: ORPHANED,
				resolveAttribution: () => Promise.reject(new Error('stats not ready')),
			})
		).rejects.toThrow('stats not ready');
		expect(getCueEventsForStats(0, ORPHANED)).toHaveLength(1);
		expect(getCueDailyStats(0)).toEqual([]);
	});
});
