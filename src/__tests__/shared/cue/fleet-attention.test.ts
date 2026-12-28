// Pin the zone before any Date use: scheduled slots are LOCAL wall-clock times.
const ORIGINAL_TZ = process.env.TZ;
process.env.TZ = 'America/Chicago';

import { afterAll, describe, expect, it } from 'vitest';
import type { CueSubscription } from '../../../shared/cue/contracts';
import type { CueFailureStreak } from '../../../shared/cue/failure-streak';
import {
	CUE_ATTENTION_LABELS,
	deriveCueAttention,
	type CueAttentionInput,
} from '../../../shared/cue/fleet-attention';
import { buildCueFleetChains } from '../../../shared/cue/fleet-chains';
import { buildCueFleetFlows } from '../../../shared/cue/fleet-flows';
import {
	cueFleetSubscriptionKey,
	cueRunKey,
	type CueFleetAgent,
	type CueFleetSubscription,
} from '../../../shared/cue/fleet-summary';

afterAll(() => {
	if (ORIGINAL_TZ === undefined) delete process.env.TZ;
	else process.env.TZ = ORIGINAL_TZ;
});

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;

function local(month: number, day: number, hour: number, minute = 0, year = 2026): number {
	return new Date(year, month - 1, day, hour, minute).getTime();
}

// Wednesday 2026-06-10, 14:20 local.
const NOW = local(6, 10, 14, 20);

const AGENTS: CueFleetAgent[] = [
	{ id: 'a', name: 'Alpha' },
	{ id: 'b', name: 'Bravo' },
];

function sub(name: string, extra: Partial<CueSubscription> = {}): CueSubscription {
	return {
		name,
		event: 'time.heartbeat',
		enabled: true,
		prompt: 'p',
		interval_minutes: 30,
		pipeline_name: 'Nightly Digest',
		...extra,
	} as CueSubscription;
}

function fs(s: CueSubscription, ownerId = 'a', runsOn: string[] = [ownerId]): CueFleetSubscription {
	return {
		key: cueFleetSubscriptionKey(ownerId, s),
		pipelineName: s.pipeline_name ?? s.name,
		ownerId,
		ownerName: AGENTS.find((a) => a.id === ownerId)?.name ?? ownerId,
		runsOn,
		sub: s,
	};
}

function input(extra: Partial<CueAttentionInput> = {}): CueAttentionInput {
	return {
		nowMs: NOW,
		fleetSubs: [],
		agents: AGENTS,
		liveAgentIds: new Set(['a', 'b']),
		lastRuns: new Map(),
		streaks: [],
		retentionDays: 30,
		...extra,
	};
}

const runs = (entries: Array<[string, string, number]>) =>
	new Map(entries.map(([sessionId, name, at]) => [cueRunKey(sessionId, name), at]));

const kinds = (groups: ReturnType<typeof deriveCueAttention>) => groups.map((g) => g.kind);

describe('deriveCueAttention', () => {
	it('is empty when all is well', () => {
		const beat = fs(sub('beat'));
		expect(
			deriveCueAttention(
				input({ fleetSubs: [beat], lastRuns: runs([['a', 'beat', NOW - 10 * MIN_MS]]) })
			)
		).toEqual([]);
		expect(deriveCueAttention(input())).toEqual([]);
	});

	describe('failing', () => {
		it('lists each streak with its pipeline and description', () => {
			const streak: CueFailureStreak = {
				sessionId: 'a',
				sessionName: 'Alpha',
				subscriptionName: 'beat',
				consecutiveFailures: 3,
				firstFailedAt: '2026-06-10T15:00:00.000Z',
				lastFailedAt: '2026-06-10T18:00:00.000Z',
				lastStatus: 'failed',
				lastError: 'exit 1',
				alertThreshold: 3,
				failing: true,
			};
			const groups = deriveCueAttention(
				input({
					fleetSubs: [fs(sub('beat'))],
					lastRuns: runs([['a', 'beat', NOW - 5 * MIN_MS]]),
					streaks: [streak],
				})
			);
			expect(groups).toEqual([
				{
					kind: 'failing',
					label: CUE_ATTENTION_LABELS.failing,
					severity: 'error',
					items: [
						{
							key: 'a\u0000beat',
							sessionId: 'a',
							sessionName: 'Alpha',
							subscriptionName: 'beat',
							pipelineName: 'Nightly Digest',
							detail: '3 failed runs in a row - last error: exit 1',
							lastRunMs: Date.parse('2026-06-10T18:00:00.000Z'),
						},
					],
				},
			]);
		});
	});

	describe('last run failed', () => {
		const streakOf = (consecutiveFailures: number): CueFailureStreak => ({
			sessionId: 'a',
			sessionName: 'Alpha',
			subscriptionName: 'beat',
			consecutiveFailures,
			firstFailedAt: '2026-06-10T15:00:00.000Z',
			lastFailedAt: '2026-06-10T18:00:00.000Z',
			lastStatus: 'failed',
			alertThreshold: 3,
			failing: consecutiveFailures >= 3,
		});
		const lastRuns = runs([['a', 'beat', NOW - 5 * MIN_MS]]);

		it('lists an open streak under its alert threshold as a warning', () => {
			const groups = deriveCueAttention(
				input({ fleetSubs: [fs(sub('beat'))], lastRuns, streaks: [streakOf(2)] })
			);
			expect(groups).toEqual([
				expect.objectContaining({
					kind: 'failed-last-run',
					label: CUE_ATTENTION_LABELS['failed-last-run'],
					severity: 'warning',
					items: [
						expect.objectContaining({
							sessionId: 'a',
							subscriptionName: 'beat',
							detail: '2 failed runs in a row',
						}),
					],
				}),
			]);
		});

		it('ignores a closed streak: the newest run worked', () => {
			expect(
				deriveCueAttention(
					input({ fleetSubs: [fs(sub('beat'))], lastRuns, streaks: [streakOf(0)] })
				)
			).toEqual([]);
		});
	});

	describe('no trigger reaches it', () => {
		const listener = (name: string, source: string, extra: Partial<CueSubscription> = {}) =>
			fs(
				sub(name, {
					event: 'agent.completed',
					interval_minutes: undefined,
					source_session: 'Alpha',
					source_sub: source,
					pipeline_name: 'Stray',
					...extra,
				})
			);
		const flowsOf = (fleetSubs: CueFleetSubscription[]) =>
			buildCueFleetFlows({
				nowMs: NOW,
				fleetSubs,
				agents: AGENTS,
				chains: buildCueFleetChains(fleetSubs, AGENTS),
				lastRuns: new Map(),
				lastStatuses: new Map(),
				streaks: [],
			}).flows;

		it('lists every enabled step of an orphan row once, and leaves an off one to switched off', () => {
			const stray = listener('stray', 'gone');
			const next = listener('next', 'stray');
			const parked = listener('parked', 'nowhere', { enabled: false });
			const fleetSubs = [stray, next, parked];
			const groups = deriveCueAttention(input({ fleetSubs, flows: flowsOf(fleetSubs) }));
			// Not "waiting for its first event" as well: no event can come.
			expect(kinds(groups)).toEqual(['unreachable', 'switched-off']);
			expect(groups[0]).toMatchObject({ severity: 'warning', label: 'no trigger reaches it' });
			expect(groups[0].items).toEqual([
				expect.objectContaining({
					key: stray.key,
					subscriptionName: 'stray',
					detail: 'Source is missing: waits on "gone", which nothing here runs',
				}),
				expect.objectContaining({
					key: next.key,
					subscriptionName: 'next',
					detail: 'runs after "stray", which no trigger reaches',
				}),
			]);
			expect(groups[1].items.map((item) => item.key)).toEqual([parked.key]);
		});

		it('lists nothing a trigger reaches', () => {
			const root = fs(sub('root', { event: 'cli.trigger', interval_minutes: undefined }));
			const after = listener('after', 'root');
			const fleetSubs = [root, after];
			const groups = deriveCueAttention(
				input({
					fleetSubs,
					flows: flowsOf(fleetSubs),
					lastRuns: runs([
						['a', 'root', NOW - MIN_MS],
						['a', 'after', NOW - MIN_MS],
					]),
				})
			);
			expect(groups).toEqual([]);
		});
	});

	describe('overdue', () => {
		it('flags a heartbeat that missed two beats plus slack', () => {
			const last = NOW - 70 * MIN_MS;
			const groups = deriveCueAttention(
				input({ fleetSubs: [fs(sub('beat'))], lastRuns: runs([['a', 'beat', last]]) })
			);
			expect(kinds(groups)).toEqual(['overdue']);
			expect(groups[0].severity).toBe('warning');
			expect(groups[0].items[0]).toMatchObject({
				subscriptionName: 'beat',
				detail: 'every 30m',
				lastRunMs: last,
				dueAtMs: last + 30 * MIN_MS,
			});
		});

		it('does not flag a heartbeat still inside two beats plus slack', () => {
			const groups = deriveCueAttention(
				input({ fleetSubs: [fs(sub('beat'))], lastRuns: runs([['a', 'beat', NOW - 64 * MIN_MS]]) })
			);
			expect(groups).toEqual([]);
		});

		it('flags a scheduled subscription that missed its last slot', () => {
			const daily = fs(
				sub('daily', {
					event: 'time.scheduled',
					interval_minutes: undefined,
					schedule_times: ['09:00'],
					schedule_days: ['mon', 'wed'],
				})
			);
			const last = local(6, 8, 9); // Monday
			const groups = deriveCueAttention(
				input({ fleetSubs: [daily], lastRuns: runs([['a', 'daily', last]]) })
			);
			expect(kinds(groups)).toEqual(['overdue']);
			expect(groups[0].items[0]).toMatchObject({
				detail: 'at 09:00 (mon, wed)',
				lastRunMs: last,
				dueAtMs: local(6, 10, 9),
			});
		});

		it('counts a run up to a minute early as covering the slot', () => {
			const daily = fs(
				sub('daily', {
					event: 'time.scheduled',
					interval_minutes: undefined,
					schedule_times: ['09:00'],
				})
			);
			const early = local(6, 10, 8, 59) + 30_000;
			expect(
				deriveCueAttention(input({ fleetSubs: [daily], lastRuns: runs([['a', 'daily', early]]) }))
			).toEqual([]);
		});

		it('does not flag a slot still inside its slack', () => {
			// 14:10 today passed 10 minutes ago; the slack is 15.
			const daily = fs(
				sub('daily', {
					event: 'time.scheduled',
					interval_minutes: undefined,
					schedule_times: ['14:10'],
				})
			);
			expect(
				deriveCueAttention(
					input({ fleetSubs: [daily], lastRuns: runs([['a', 'daily', local(6, 9, 14, 10)]]) })
				)
			).toEqual([]);
		});

		it('takes the newest run across every agent a fan-out runs on', () => {
			const fan = fs(sub('fan'), 'a', ['a', 'b']);
			const groups = deriveCueAttention(
				input({
					fleetSubs: [fan],
					lastRuns: runs([
						['a', 'fan', NOW - 5 * HOUR_MS],
						['b', 'fan', NOW - 10 * MIN_MS],
					]),
				})
			);
			expect(groups).toEqual([]);
		});

		it('never flags an agent the engine has not loaded', () => {
			const groups = deriveCueAttention(
				input({
					fleetSubs: [fs(sub('beat'))],
					lastRuns: runs([['a', 'beat', NOW - 10 * HOUR_MS]]),
					liveAgentIds: new Set(),
				})
			);
			expect(groups).toEqual([]);
		});
	});

	describe('never fired', () => {
		it('flags an enabled subscription on a live owner with no run', () => {
			const groups = deriveCueAttention(input({ fleetSubs: [fs(sub('beat'))], retentionDays: 14 }));
			expect(groups).toEqual([
				{
					kind: 'never-fired',
					label: CUE_ATTENTION_LABELS['never-fired'],
					severity: 'warning',
					items: [
						{
							key: 'a\u0000Nightly Digest\u0000beat',
							sessionId: 'a',
							sessionName: 'Alpha',
							subscriptionName: 'beat',
							pipelineName: 'Nightly Digest',
							detail: 'every 30m, no run in the last 14 days',
						},
					],
				},
			]);
		});

		it('keeps a scheduled trigger that never ran in the warning group', () => {
			const daily = fs(
				sub('daily', {
					event: 'time.scheduled',
					interval_minutes: undefined,
					schedule_times: ['09:00'],
				})
			);
			const [group] = deriveCueAttention(input({ fleetSubs: [daily] }));
			expect(group.kind).toBe('never-fired');
			expect(group.severity).toBe('warning');
		});

		it.each(['file.changed', 'webhook', 'github.pull_request', 'task.pending', 'agent.completed'])(
			'puts a silent %s trigger in the neutral waiting group, not never fired',
			(event) => {
				const listener = fs(
					sub('listen', { event, interval_minutes: undefined } as Partial<CueSubscription>)
				);
				const groups = deriveCueAttention(input({ fleetSubs: [listener] }));
				expect(kinds(groups)).toEqual(['awaiting-event']);
				expect(groups[0].severity).toBe('muted');
				expect(groups[0].label).toBe('waiting for its first event');
				expect(groups[0].items[0].detail).toBe(`${event}, no event in the last 30 days`);
			}
		);

		it('only counts live owners', () => {
			const groups = deriveCueAttention(
				input({ fleetSubs: [fs(sub('beat'), 'b')], liveAgentIds: new Set(['a']) })
			);
			expect(groups).toEqual([]);
		});

		it('never lists a future one-shot', () => {
			const once = fs(
				sub('once', {
					event: 'time.once',
					interval_minutes: undefined,
					fire_at: new Date(NOW + 3 * HOUR_MS).toISOString(),
				})
			);
			expect(deriveCueAttention(input({ fleetSubs: [once] }))).toEqual([]);
		});
	});

	describe('spent one-shot', () => {
		const once = (fireAtMs: number, extra: Partial<CueSubscription> = {}) =>
			fs(
				sub('once', {
					event: 'time.once',
					interval_minutes: undefined,
					fire_at: new Date(fireAtMs).toISOString(),
					...extra,
				})
			);

		it('flags a one-shot that already fired', () => {
			const fireAt = NOW - HOUR_MS;
			const groups = deriveCueAttention(
				input({ fleetSubs: [once(fireAt)], lastRuns: runs([['a', 'once', fireAt + 1000]]) })
			);
			expect(groups).toEqual([
				{
					kind: 'spent-once',
					label: CUE_ATTENTION_LABELS['spent-once'],
					severity: 'muted',
					items: [
						expect.objectContaining({
							detail: 'fired, still in cue.yaml',
							lastRunMs: fireAt + 1000,
							dueAtMs: fireAt,
						}),
					],
				},
			]);
		});

		it('leaves an unfired one-shot alone while inside its grace window', () => {
			expect(deriveCueAttention(input({ fleetSubs: [once(NOW - HOUR_MS)] }))).toEqual([]);
			expect(
				deriveCueAttention(input({ fleetSubs: [once(NOW - 20 * MIN_MS, { grace_minutes: 30 })] }))
			).toEqual([]);
		});

		it('flags an unfired one-shot past its grace window as missed', () => {
			const groups = deriveCueAttention(
				input({ fleetSubs: [once(NOW - 40 * MIN_MS, { grace_minutes: 30 })] })
			);
			expect(kinds(groups)).toEqual(['spent-once']);
			expect(groups[0].items[0]).toMatchObject({
				detail: 'missed, never fired',
				dueAtMs: NOW - 40 * MIN_MS,
			});
			expect(groups[0].items[0].lastRunMs).toBeUndefined();
			// Default grace is 6 hours.
			expect(kinds(deriveCueAttention(input({ fleetSubs: [once(NOW - 7 * HOUR_MS)] })))).toEqual([
				'spent-once',
			]);
		});

		it('ignores a one-shot with no usable time', () => {
			const bad = fs(
				sub('once', { event: 'time.once', interval_minutes: undefined, fire_at: 'soon' })
			);
			expect(deriveCueAttention(input({ fleetSubs: [bad] }))).toEqual([]);
		});
	});

	describe('switched off', () => {
		it('lists a disabled subscription, live or not, with its last run', () => {
			const off = fs(sub('beat', { enabled: false }), 'b');
			const groups = deriveCueAttention(
				input({
					fleetSubs: [off],
					lastRuns: runs([['b', 'beat', NOW - 3 * HOUR_MS]]),
					liveAgentIds: new Set(),
				})
			);
			expect(groups).toEqual([
				{
					kind: 'switched-off',
					label: CUE_ATTENTION_LABELS['switched-off'],
					severity: 'muted',
					items: [
						expect.objectContaining({
							sessionId: 'b',
							detail: 'time.heartbeat',
							lastRunMs: NOW - 3 * HOUR_MS,
						}),
					],
				},
			]);
		});

		it('takes precedence over the one-shot rules', () => {
			const off = fs(
				sub('once', {
					enabled: false,
					event: 'time.once',
					interval_minutes: undefined,
					fire_at: new Date(NOW - 10 * HOUR_MS).toISOString(),
				})
			);
			expect(kinds(deriveCueAttention(input({ fleetSubs: [off] })))).toEqual(['switched-off']);
		});
	});

	describe('not the owner', () => {
		it('lists an agent sharing a cue.yaml it does not own', () => {
			const agents: CueFleetAgent[] = [
				{ id: 'a', name: 'Alpha' },
				{ id: 'b', name: 'Bravo', ownershipWarning: 'shares cue.yaml owned by Alpha' },
			];
			expect(deriveCueAttention(input({ agents }))).toEqual([
				{
					kind: 'not-owner',
					label: CUE_ATTENTION_LABELS['not-owner'],
					severity: 'warning',
					items: [
						{
							key: 'b',
							sessionId: 'b',
							sessionName: 'Bravo',
							detail: 'shares cue.yaml owned by Alpha',
						},
					],
				},
			]);
		});
	});

	it('returns every non-empty group in a fixed order', () => {
		const agents: CueFleetAgent[] = [
			{ id: 'a', name: 'Alpha' },
			{ id: 'b', name: 'Bravo', ownershipWarning: 'not owner' },
		];
		const groups = deriveCueAttention(
			input({
				agents,
				fleetSubs: [
					fs(
						sub('spent', {
							event: 'time.once',
							fire_at: new Date(NOW - 10 * HOUR_MS).toISOString(),
						})
					),
					fs(sub('off', { enabled: false })),
					fs(sub('never')),
					fs(sub('watch', { event: 'file.changed', interval_minutes: undefined })),
					fs(sub('late')),
				],
				lastRuns: runs([['a', 'late', NOW - 5 * HOUR_MS]]),
				streaks: [
					{
						sessionId: 'a',
						sessionName: 'Alpha',
						subscriptionName: 'late',
						consecutiveFailures: 1,
						firstFailedAt: '2026-06-10T10:00:00.000Z',
						lastFailedAt: '2026-06-10T10:00:00.000Z',
						lastStatus: 'timeout',
						alertThreshold: 1,
						failing: true,
					},
				],
			})
		);
		expect(kinds(groups)).toEqual([
			'failing',
			'overdue',
			'never-fired',
			'not-owner',
			'switched-off',
			'spent-once',
			'awaiting-event',
		]);
		expect(groups.map((g) => g.severity)).toEqual([
			'error',
			'warning',
			'warning',
			'warning',
			'muted',
			'muted',
			'muted',
		]);
		expect(groups[0].items[0].detail).toBe('1 failed run in a row');
	});
});
