// Pin the zone before any Date use: hour buckets and labels are LOCAL hours,
// and the DST cases below only mean something in a zone that observes DST.
const ORIGINAL_TZ = process.env.TZ;
process.env.TZ = 'America/Chicago';

import { afterAll, describe, expect, it } from 'vitest';
import type { CueGraphSession, CueSubscription } from '../../../shared/cue/contracts';
import {
	buildCueFleetHours,
	cueFleetSubscriptionKey,
	cueFleetWindow,
	HOUR_MS,
	projectCueFleetUpcoming,
	projectFireTimes,
	resolveCueFleetSubscriptions,
	startOfLocalHour,
	sumCueFleetHours,
	type CueFleetAgent,
	type CueFleetRunBucketRow,
	type CueFleetSubscription,
} from '../../../shared/cue/fleet-summary';

afterAll(() => {
	if (ORIGINAL_TZ === undefined) delete process.env.TZ;
	else process.env.TZ = ORIGINAL_TZ;
});

const MIN_MS = 60_000;

/** Local wall-clock time in the pinned zone. */
function local(month: number, day: number, hour: number, minute = 0, year = 2026): number {
	return new Date(year, month - 1, day, hour, minute).getTime();
}

const utc = (iso: string) => Date.parse(iso);

// Wednesday 2026-06-10, 14:20 local (CDT).
const NOW = local(6, 10, 14, 20);

function sub(name: string, extra: Partial<CueSubscription> = {}): CueSubscription {
	return {
		name,
		event: 'time.heartbeat',
		enabled: true,
		prompt: 'p',
		interval_minutes: 30,
		...extra,
	} as CueSubscription;
}

function session(
	sessionId: string,
	sessionName: string,
	subscriptions: CueSubscription[]
): CueGraphSession {
	return { sessionId, sessionName, toolType: 'claude-code', subscriptions };
}

function fleetSub(
	s: CueSubscription,
	ownerId = 'a',
	ownerName = 'Alpha',
	runsOn: string[] = [ownerId]
): CueFleetSubscription {
	return {
		key: cueFleetSubscriptionKey(ownerId, s),
		scope: ownerId,
		pipelineName: s.pipeline_name ?? s.name,
		ownerId,
		ownerName,
		runsOn,
		sub: s,
	};
}

function row(bucketStart: number, extra: Partial<CueFleetRunBucketRow> = {}): CueFleetRunBucketRow {
	return { bucketStart, heartbeat: false, runs: 1, runtimeMs: 1000, failed: 0, ...extra };
}

/** Alpha and Bravo share one cue.yaml; Charlie has its own. */
const AGENTS: CueFleetAgent[] = [
	{ id: 'a', name: 'Alpha', projectRoot: '/p/shared' },
	{ id: 'b', name: 'Bravo', projectRoot: '/p/shared' },
	{ id: 'c', name: 'Charlie', projectRoot: '/p/charlie' },
];

describe('startOfLocalHour', () => {
	it('floors to the local hour', () => {
		expect(startOfLocalHour(NOW)).toBe(local(6, 10, 14));
		expect(startOfLocalHour(local(6, 10, 14))).toBe(local(6, 10, 14));
	});

	it('floors inside the first pass of the repeated fall-back hour', () => {
		// 01:45 CDT
		expect(startOfLocalHour(utc('2026-11-01T06:45:00Z'))).toBe(utc('2026-11-01T06:00:00Z'));
	});

	it('floors inside the second pass of the repeated fall-back hour', () => {
		// 01:45 CST: the hour it falls in started at 01:00 CST, not an hour
		// before that at 01:00 CDT.
		expect(startOfLocalHour(utc('2026-11-01T07:45:00Z'))).toBe(utc('2026-11-01T07:00:00Z'));
	});
});

describe('cueFleetWindow', () => {
	it('covers 24 local hours ending with the current one', () => {
		expect(cueFleetWindow(NOW)).toEqual({
			startMs: local(6, 9, 15),
			endMs: local(6, 10, 15),
		});
	});

	it('takes a custom hour count', () => {
		expect(cueFleetWindow(NOW, 3)).toEqual({ startMs: local(6, 10, 12), endMs: local(6, 10, 15) });
	});

	it('spans 24 real hours across a DST change', () => {
		const w = cueFleetWindow(utc('2026-03-08T15:30:00Z'));
		expect(w.endMs - w.startMs).toBe(24 * HOUR_MS);
	});
});

describe('buildCueFleetHours', () => {
	it('builds 24 one-hour bars, the last holding now', () => {
		const hours = buildCueFleetHours([], NOW);
		expect(hours).toHaveLength(24);
		expect(hours[0].startMs).toBe(local(6, 9, 15));
		expect(hours[0].hour).toBe(15);
		const last = hours[23];
		expect(last.startMs).toBe(local(6, 10, 14));
		expect(last.hour).toBe(14);
		expect(NOW).toBeGreaterThanOrEqual(last.startMs);
		expect(NOW).toBeLessThan(last.endMs);
		for (const h of hours) {
			expect(h.endMs - h.startMs).toBe(HOUR_MS);
			expect(h.work).toEqual({ runs: 0, runtimeMs: 0, failed: 0 });
			expect(h.heartbeat).toEqual({ runs: 0, runtimeMs: 0, failed: 0 });
		}
	});

	it('folds the four 15-minute buckets of an hour into one bar', () => {
		const start = local(6, 10, 9);
		const rows = [0, 15, 30, 45].map((m) =>
			row(start + m * MIN_MS, { runs: 2, runtimeMs: 500, failed: m === 30 ? 1 : 0 })
		);
		const hours = buildCueFleetHours(rows, NOW);
		const nine = hours.find((h) => h.startMs === start)!;
		expect(nine.work).toEqual({ runs: 8, runtimeMs: 2000, failed: 1 });
		expect(nine.heartbeat.runs).toBe(0);
	});

	it('splits heartbeat runs from work runs', () => {
		const start = local(6, 10, 11);
		const hours = buildCueFleetHours(
			[
				row(start, { runs: 3, runtimeMs: 300 }),
				row(start + 15 * MIN_MS, { heartbeat: true, runs: 12, runtimeMs: 1200, failed: 2 }),
			],
			NOW
		);
		const eleven = hours.find((h) => h.startMs === start)!;
		expect(eleven.work).toEqual({ runs: 3, runtimeMs: 300, failed: 0 });
		expect(eleven.heartbeat).toEqual({ runs: 12, runtimeMs: 1200, failed: 2 });
	});

	it('drops rows outside the window', () => {
		const { startMs, endMs } = cueFleetWindow(NOW);
		const hours = buildCueFleetHours(
			[row(startMs - 15 * MIN_MS), row(endMs), row(startMs, { runs: 5 })],
			NOW
		);
		expect(sumCueFleetHours(hours).work.runs).toBe(5);
		expect(hours[0].work.runs).toBe(5);
	});

	it('spring-forward: one bar per real hour, local labels skip 02', () => {
		// 2026-03-08 10:30 CDT. 02:00 CST jumped to 03:00 CDT at 08:00Z.
		const nowMs = utc('2026-03-08T15:30:00Z');
		const hours = buildCueFleetHours([], nowMs);
		expect(hours).toHaveLength(24);
		expect(hours.map((h) => h.hour)).toEqual([
			10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 3, 4, 5, 6, 7, 8, 9, 10,
		]);
		for (const h of hours) expect(h.endMs - h.startMs).toBe(HOUR_MS);
		for (let i = 1; i < hours.length; i++) expect(hours[i].startMs).toBe(hours[i - 1].endMs);
		expect(hours[23].startMs).toBe(utc('2026-03-08T15:00:00Z'));
	});

	it('spring-forward: buckets either side of the jump land in adjacent bars', () => {
		const nowMs = utc('2026-03-08T15:30:00Z');
		const hours = buildCueFleetHours(
			[
				row(utc('2026-03-08T07:45:00Z'), { runs: 1 }), // 01:45 CST
				row(utc('2026-03-08T08:00:00Z'), { runs: 2 }), // 03:00 CDT
			],
			nowMs
		);
		const one = hours.findIndex((h) => h.hour === 1);
		expect(hours[one].work.runs).toBe(1);
		expect(hours[one + 1].hour).toBe(3);
		expect(hours[one + 1].work.runs).toBe(2);
	});

	it('fall-back: one bar per real hour, local label 01 appears twice', () => {
		// 2026-11-01 10:30 CST. 02:00 CDT fell back to 01:00 CST at 07:00Z.
		const nowMs = utc('2026-11-01T16:30:00Z');
		const hours = buildCueFleetHours(
			[
				row(utc('2026-11-01T06:15:00Z'), { runs: 4 }), // 01:15 CDT
				row(utc('2026-11-01T07:15:00Z'), { runs: 7 }), // 01:15 CST
			],
			nowMs
		);
		expect(hours).toHaveLength(24);
		expect(hours.map((h) => h.hour)).toEqual([
			12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
		]);
		for (const h of hours) expect(h.endMs - h.startMs).toBe(HOUR_MS);
		const ones = hours.filter((h) => h.hour === 1);
		expect(ones.map((h) => h.startMs)).toEqual([
			utc('2026-11-01T06:00:00Z'),
			utc('2026-11-01T07:00:00Z'),
		]);
		expect(ones.map((h) => h.work.runs)).toEqual([4, 7]);
	});

	it('fall-back: the current bar holds now during the repeated hour', () => {
		// 01:30 CST, the second pass through 01:xx.
		const nowMs = utc('2026-11-01T07:30:00Z');
		const hours = buildCueFleetHours([row(utc('2026-11-01T07:15:00Z'), { runs: 3 })], nowMs);
		const last = hours[hours.length - 1];
		expect(nowMs).toBeGreaterThanOrEqual(last.startMs);
		expect(nowMs).toBeLessThan(last.endMs);
		expect(last.work.runs).toBe(3);
	});
});

describe('sumCueFleetHours', () => {
	it('sums work and heartbeat separately', () => {
		const hours = buildCueFleetHours(
			[
				row(local(6, 10, 1), { runs: 2, runtimeMs: 10, failed: 1 }),
				row(local(6, 10, 5), { runs: 3, runtimeMs: 20 }),
				row(local(6, 10, 5, 15), { heartbeat: true, runs: 9, runtimeMs: 90, failed: 4 }),
			],
			NOW
		);
		expect(sumCueFleetHours(hours)).toEqual({
			work: { runs: 5, runtimeMs: 30, failed: 1 },
			heartbeat: { runs: 9, runtimeMs: 90, failed: 4 },
		});
	});

	it('is all zeros for no hours', () => {
		expect(sumCueFleetHours([])).toEqual({
			work: { runs: 0, runtimeMs: 0, failed: 0 },
			heartbeat: { runs: 0, runtimeMs: 0, failed: 0 },
		});
	});
});

describe('resolveCueFleetSubscriptions', () => {
	it('counts a subscription listed under several agents once, under its agent_id', () => {
		const s = sub('digest', { pipeline_name: 'Nightly Digest', agent_id: 'b' });
		const result = resolveCueFleetSubscriptions(
			[session('a', 'Alpha', [s]), session('b', 'Bravo', [s])],
			AGENTS
		);
		expect(result).toHaveLength(1);
		expect(result[0]).toMatchObject({
			key: '/p/shared\u0000Nightly Digest\u0000digest',
			pipelineName: 'Nightly Digest',
			ownerId: 'b',
			ownerName: 'Bravo',
			runsOn: ['b'],
		});
	});

	it('gives an unowned subscription to the first listing agent not flagged as a non-owner', () => {
		const s = sub('sweep', { pipeline_name: 'Inbox Sweep' });
		const agents: CueFleetAgent[] = [
			{
				id: 'a',
				name: 'Alpha',
				projectRoot: '/p/shared',
				ownershipWarning: 'shares Bravo cue.yaml',
			},
			{ id: 'b', name: 'Bravo', projectRoot: '/p/shared' },
		];
		const result = resolveCueFleetSubscriptions(
			[session('a', 'Alpha', [s]), session('b', 'Bravo', [s])],
			agents
		);
		expect(result).toHaveLength(1);
		expect(result[0].ownerId).toBe('b');
	});

	it('keeps same-named subscriptions from two projects apart, one per owner', () => {
		// Alpha (shared cue.yaml) and Charlie (its own) declare the same names.
		const s = sub('sweep', { pipeline_name: 'Pipeline 1' });
		const result = resolveCueFleetSubscriptions(
			[session('a', 'Alpha', [s]), session('c', 'Charlie', [{ ...s }])],
			AGENTS
		);
		expect(result.map((r) => r.ownerId)).toEqual(['a', 'c']);
		expect(new Set(result.map((r) => r.key)).size).toBe(2);
	});

	it('treats an agent with no known project root as its own cue.yaml', () => {
		const s = sub('sweep', { pipeline_name: 'Pipeline 1' });
		const result = resolveCueFleetSubscriptions(
			[session('x', 'Xray', [s]), session('y', 'Yankee', [{ ...s }])],
			[
				{ id: 'x', name: 'Xray' },
				{ id: 'y', name: 'Yankee' },
			]
		);
		expect(result.map((r) => r.ownerId)).toEqual(['x', 'y']);
	});

	it('drops an unowned subscription only flagged agents list', () => {
		const agents: CueFleetAgent[] = [{ id: 'a', name: 'Alpha', ownershipWarning: 'not owner' }];
		expect(resolveCueFleetSubscriptions([session('a', 'Alpha', [sub('sweep')])], agents)).toEqual(
			[]
		);
	});

	it('resolves fan-out targets by name or id into runsOn', () => {
		const byName = sub('fan', { pipeline_name: 'Inbox Sweep', fan_out: ['Bravo', 'Charlie'] });
		// The dispatcher walks `fan_out` by index: `fan_out_ids[i]` first, then
		// the name. A stale id falls back to the name; extra ids are ignored.
		const byId = sub('fan2', {
			pipeline_name: 'Inbox Sweep',
			fan_out: ['Old Name', 'Bravo'],
			fan_out_ids: ['c', 'zz', 'a'],
		});
		const result = resolveCueFleetSubscriptions([session('a', 'Alpha', [byName, byId])], AGENTS);
		expect(result.find((r) => r.sub.name === 'fan')!.runsOn).toEqual(['b', 'c']);
		expect(result.find((r) => r.sub.name === 'fan2')!.runsOn).toEqual(['c', 'b']);
	});

	it('runs a fan-out on nothing when no target resolves, as the dispatcher does', () => {
		const s = sub('fan', { fan_out: ['Nobody'] });
		const [r] = resolveCueFleetSubscriptions([session('a', 'Alpha', [s])], AGENTS);
		expect(r.runsOn).toEqual([]);
		expect(r.ownerId).toBe('a');
	});

	it('records the declaring cue.yaml as the scope', () => {
		const [r] = resolveCueFleetSubscriptions([session('a', 'Alpha', [sub('beat')])], AGENTS);
		expect(r.scope).toBe('/p/shared');
	});

	it('derives the pipeline from the subscription name when pipeline_name is unset', () => {
		const [r] = resolveCueFleetSubscriptions(
			[session('a', 'Alpha', [sub('Nightly Digest-chain-2')])],
			AGENTS
		);
		expect(r.pipelineName).toBe('Nightly Digest');
		expect(r.key).toBe('/p/shared\u0000Nightly Digest\u0000Nightly Digest-chain-2');
	});

	it('names the owner from the graph, then the raw id, when the agent list lacks it', () => {
		const fromGraph = sub('x', { agent_id: 'g' });
		const fromId = sub('y', { agent_id: 'ghost' });
		const result = resolveCueFleetSubscriptions(
			[session('g', 'Golf', [fromGraph, fromId])],
			AGENTS
		);
		expect(result.find((r) => r.sub.name === 'x')!.ownerName).toBe('Golf');
		expect(result.find((r) => r.sub.name === 'y')!.ownerName).toBe('ghost');
	});

	it('keeps same-named subscriptions in different pipelines apart', () => {
		const result = resolveCueFleetSubscriptions(
			[
				session('a', 'Alpha', [
					sub('run', { pipeline_name: 'Nightly Digest' }),
					sub('run', { pipeline_name: 'Inbox Sweep' }),
				]),
			],
			AGENTS
		);
		expect(result.map((r) => r.key).sort()).toEqual([
			'/p/shared\u0000Inbox Sweep\u0000run',
			'/p/shared\u0000Nightly Digest\u0000run',
		]);
	});
});

describe('projectFireTimes', () => {
	describe('time.heartbeat', () => {
		const beat = sub('beat', { interval_minutes: 30 });

		it('takes its phase from the last run', () => {
			const fires = projectFireTimes(beat, NOW, NOW + HOUR_MS, NOW - 10 * MIN_MS);
			expect(fires).toEqual([NOW + 20 * MIN_MS, NOW + 50 * MIN_MS]);
		});

		it('assumes one interval from now when it has never run', () => {
			const fires = projectFireTimes(beat, NOW, NOW + HOUR_MS);
			expect(fires).toEqual([NOW + 30 * MIN_MS, NOW + 60 * MIN_MS]);
		});

		it('keeps the last-run phase when several beats were missed', () => {
			const fires = projectFireTimes(beat, NOW, NOW + HOUR_MS, NOW - 95 * MIN_MS);
			expect(fires).toEqual([NOW + 25 * MIN_MS, NOW + 55 * MIN_MS]);
		});

		it('never returns a fire at fromMs itself', () => {
			const fires = projectFireTimes(beat, NOW, NOW + HOUR_MS, NOW - 60 * MIN_MS);
			expect(fires).toEqual([NOW + 30 * MIN_MS, NOW + 60 * MIN_MS]);
		});

		it('includes a fire exactly at untilMs', () => {
			expect(projectFireTimes(beat, NOW, NOW + 30 * MIN_MS)).toEqual([NOW + 30 * MIN_MS]);
		});

		it('projects nothing without a positive interval', () => {
			expect(projectFireTimes(sub('b', { interval_minutes: 0 }), NOW, NOW + HOUR_MS)).toEqual([]);
			expect(
				projectFireTimes(sub('b', { interval_minutes: undefined }), NOW, NOW + HOUR_MS)
			).toEqual([]);
		});

		it('caps a very fast heartbeat', () => {
			const fast = sub('fast', { interval_minutes: 1 });
			expect(projectFireTimes(fast, NOW, NOW + 48 * HOUR_MS)).toHaveLength(1000);
		});
	});

	describe('time.scheduled', () => {
		it('lists every slot in the window', () => {
			const s = sub('sched', { event: 'time.scheduled', schedule_times: ['09:00', '15:00'] });
			expect(projectFireTimes(s, NOW, local(6, 11, 15))).toEqual([
				local(6, 10, 15),
				local(6, 11, 9),
				local(6, 11, 15),
			]);
		});

		it('honors the days filter', () => {
			const s = sub('sched', {
				event: 'time.scheduled',
				schedule_times: ['09:00'],
				schedule_days: ['fri'],
			});
			expect(projectFireTimes(s, NOW, local(6, 20, 0))).toEqual([local(6, 12, 9), local(6, 19, 9)]);
		});

		it('projects nothing without times', () => {
			expect(
				projectFireTimes(sub('s', { event: 'time.scheduled' }), NOW, NOW + 48 * HOUR_MS)
			).toEqual([]);
		});
	});

	describe('time.once', () => {
		const once = (fireAt: string) => sub('once', { event: 'time.once', fire_at: fireAt });
		const at = new Date(NOW + 2 * HOUR_MS).toISOString();

		it('fires once inside the window', () => {
			expect(projectFireTimes(once(at), NOW, NOW + 3 * HOUR_MS)).toEqual([NOW + 2 * HOUR_MS]);
		});

		it('projects nothing when the time is past or beyond the window', () => {
			expect(projectFireTimes(once(at), NOW, NOW + HOUR_MS)).toEqual([]);
			expect(projectFireTimes(once(at), NOW + 3 * HOUR_MS, NOW + 9 * HOUR_MS)).toEqual([]);
			expect(projectFireTimes(once(at), NOW + 2 * HOUR_MS, NOW + 9 * HOUR_MS)).toEqual([]);
		});

		it('projects nothing for a missing or unparseable time', () => {
			expect(projectFireTimes(sub('o', { event: 'time.once' }), NOW, NOW + HOUR_MS)).toEqual([]);
			expect(projectFireTimes(once('not a date'), NOW, NOW + HOUR_MS)).toEqual([]);
		});
	});

	it('projects nothing for a disabled subscription or an event trigger', () => {
		expect(projectFireTimes(sub('b', { enabled: false }), NOW, NOW + HOUR_MS)).toEqual([]);
		expect(
			projectFireTimes(sub('w', { event: 'file.changed', watch: '**/*.md' }), NOW, NOW + HOUR_MS)
		).toEqual([]);
	});
});

describe('projectCueFleetUpcoming', () => {
	const input = (
		s: CueSubscription,
		extra: { lastRunMs?: number; avgRuntimeMs?: number } = {}
	) => ({
		fleetSub: fleetSub(s),
		sessionName: 'Alpha',
		...extra,
	});

	it('lays out the rest of the current hour plus 8 full hours', () => {
		const { upcoming, fires } = projectCueFleetUpcoming([], NOW);
		expect(upcoming).toHaveLength(9);
		expect(upcoming[0].startMs).toBe(local(6, 10, 14));
		expect(upcoming[0].hour).toBe(14);
		expect(upcoming[8].startMs).toBe(local(6, 10, 22));
		expect(upcoming[8].endMs).toBe(local(6, 10, 23));
		expect(fires).toEqual([]);
	});

	it('buckets a heartbeat by hour from its last-run phase, as heartbeat', () => {
		const beat = sub('beat', { pipeline_name: 'Inbox Sweep', interval_minutes: 30 });
		const { upcoming, fires } = projectCueFleetUpcoming(
			[input(beat, { lastRunMs: local(6, 10, 14, 10), avgRuntimeMs: 2000 })],
			NOW
		);
		// 14:40, then :10 and :40 of every hour through 22:40.
		expect(upcoming[0].heartbeat).toEqual({ fires: 1, estRuntimeMs: 2000 });
		for (let i = 1; i <= 8; i++) {
			expect(upcoming[i].heartbeat).toEqual({ fires: 2, estRuntimeMs: 4000 });
			expect(upcoming[i].work.fires).toBe(0);
		}
		expect(fires).toHaveLength(9);
		expect(fires[0]).toMatchObject({
			hourStartMs: local(6, 10, 14),
			firstAtMs: local(6, 10, 14, 40),
			fires: 1,
			heartbeat: true,
			subscriptionName: 'beat',
			pipelineName: 'Inbox Sweep',
			sessionId: 'a',
			sessionName: 'Alpha',
		});
		expect(fires[1]).toMatchObject({
			firstAtMs: local(6, 10, 15, 10),
			fires: 2,
			estRuntimeMs: 4000,
		});
	});

	it('phases a never-run heartbeat from now', () => {
		const beat = sub('beat', { interval_minutes: 60 });
		const { fires } = projectCueFleetUpcoming([input(beat)], NOW);
		expect(fires[0].firstAtMs).toBe(local(6, 10, 15, 20));
	});

	it('buckets scheduled and once fires as work, and drops what falls outside', () => {
		const sched = sub('Nightly Digest', {
			event: 'time.scheduled',
			schedule_times: ['16:00', '23:00'],
		});
		const inside = sub('once-in', {
			event: 'time.once',
			fire_at: new Date(local(6, 10, 21, 30)).toISOString(),
		});
		const atEnd = sub('once-end', {
			event: 'time.once',
			fire_at: new Date(local(6, 10, 23)).toISOString(),
		});
		const past = sub('once-past', {
			event: 'time.once',
			fire_at: new Date(local(6, 10, 13)).toISOString(),
		});
		const { upcoming, fires } = projectCueFleetUpcoming(
			[input(sched, { avgRuntimeMs: 500 }), input(inside), input(atEnd), input(past)],
			NOW
		);
		expect(upcoming[2].work).toEqual({ fires: 1, estRuntimeMs: 500 });
		expect(upcoming[7].work).toEqual({ fires: 1, estRuntimeMs: 0 });
		expect(fires.map((f) => f.subscriptionName)).toEqual(['Nightly Digest', 'once-in']);
		expect(fires.every((f) => !f.heartbeat)).toBe(true);
	});

	it('sorts fires by time, then subscription name', () => {
		const at = new Date(local(6, 10, 16)).toISOString();
		const { fires } = projectCueFleetUpcoming(
			[
				input(sub('zulu', { event: 'time.once', fire_at: at })),
				input(sub('alpha', { event: 'time.once', fire_at: at })),
				input(
					sub('early', { event: 'time.once', fire_at: new Date(local(6, 10, 15)).toISOString() })
				),
			],
			NOW
		);
		expect(fires.map((f) => f.subscriptionName)).toEqual(['early', 'alpha', 'zulu']);
	});

	it('honors a custom hour count', () => {
		const { upcoming } = projectCueFleetUpcoming([], NOW, 2);
		expect(upcoming).toHaveLength(3);
	});
});
