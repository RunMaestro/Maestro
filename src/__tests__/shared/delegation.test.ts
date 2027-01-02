/**
 * Tests for the delegation model (src/shared/delegation.ts).
 *
 * The score drives a milestone track that persists what it unlocks, so the
 * boundary rules matter more than the arithmetic: a score that rounds UP to a
 * milestone must not unlock it, and a stored mark must never exceed a real one.
 */

import { describe, it, expect } from 'vitest';
import {
	DELEGATION_MILESTONES,
	delegatedMs,
	delegatedMsToReach,
	delegationDayPeaks,
	delegationPercent,
	delegationPercentByCount,
	emptyDelegationTotals,
	highestMilestoneReached,
	leaderboardDelegationFields,
	nextMilestone,
	normalizeUnlockedMilestone,
	sumDelegationDays,
	trackedCount,
	trackedMs,
	withLifetimeCueTime,
	type DelegationTotals,
} from '../../shared/delegation';

function totals(
	interactive: [number, number],
	autoRun: [number, number],
	cue: [number, number]
): DelegationTotals {
	return {
		interactive: { count: interactive[0], durationMs: interactive[1] },
		autoRun: { count: autoRun[0], durationMs: autoRun[1] },
		autoDrive: { count: 0, durationMs: 0, tokens: 0 },
		cue: { count: cue[0], durationMs: cue[1] },
	};
}

describe('delegation totals', () => {
	it('treats Auto Run and Cue together as delegated time', () => {
		const t = totals([10, 1000], [2, 3000], [1, 6000]);
		expect(delegatedMs(t)).toBe(9000);
		expect(trackedMs(t)).toBe(10000);
		expect(delegationPercent(t)).toBe(90);
	});

	it('reports zero rather than NaN when nothing is tracked', () => {
		expect(delegationPercent(emptyDelegationTotals())).toBe(0);
		expect(delegationPercentByCount(emptyDelegationTotals())).toBe(0);
		expect(trackedMs(emptyDelegationTotals())).toBe(0);
	});

	it('scores time and turn count separately', () => {
		// Many short interactive turns against a couple of long delegated ones:
		// the whole reason the headline score is time-based.
		const t = totals([100, 100_000], [2, 900_000], [0, 0]);
		expect(Math.round(delegationPercent(t))).toBe(90);
		expect(Math.round(delegationPercentByCount(t))).toBe(2);
		expect(trackedCount(t)).toBe(102);
	});

	it('counts Auto Drive as delegated, apart from Auto Run', () => {
		const t = {
			...totals([1, 1000], [1, 2000], [0, 0]),
			autoDrive: { count: 2, durationMs: 1000, tokens: 50 },
		};
		expect(delegatedMs(t)).toBe(3000);
		expect(trackedCount(t)).toBe(4);
		expect(delegationPercent(t)).toBe(75);
	});

	it('sums a per-day series back into one split', () => {
		const summed = sumDelegationDays([
			{
				date: '2026-01-01',
				interactive: { count: 1, durationMs: 100 },
				autoRun: { count: 2, durationMs: 200 },
				autoDrive: { count: 0, durationMs: 0 },
				cue: { count: 3, durationMs: 300 },
			},
			{
				date: '2026-01-02',
				interactive: { count: 4, durationMs: 400 },
				autoRun: { count: 0, durationMs: 0 },
				autoDrive: { count: 0, durationMs: 0 },
				cue: { count: 1, durationMs: 50 },
			},
		]);
		expect(summed.interactive).toEqual({ count: 5, durationMs: 500 });
		expect(summed.autoRun).toEqual({ count: 2, durationMs: 200 });
		expect(summed.cue).toEqual({ count: 4, durationMs: 350 });
	});
});

describe('milestones', () => {
	it('exposes the four marks in ascending order', () => {
		expect([...DELEGATION_MILESTONES]).toEqual([25, 50, 75, 100]);
	});

	it('does not unlock a milestone the raw score has not reached', () => {
		// 74.6% renders as "75%" but has not earned the 75 mark.
		expect(highestMilestoneReached(74.6)).toBe(50);
		expect(highestMilestoneReached(75)).toBe(75);
		expect(highestMilestoneReached(0)).toBe(0);
		expect(highestMilestoneReached(100)).toBe(100);
	});

	it('names the next mark, and nothing beyond 100', () => {
		expect(nextMilestone(0)).toBe(25);
		expect(nextMilestone(25)).toBe(50);
		expect(nextMilestone(99.9)).toBe(100);
		expect(nextMilestone(100)).toBeNull();
	});

	it('rounds a stored high-water mark down to a real milestone', () => {
		expect(normalizeUnlockedMilestone(75)).toBe(75);
		expect(normalizeUnlockedMilestone(80)).toBe(75);
		expect(normalizeUnlockedMilestone(120)).toBe(100);
		expect(normalizeUnlockedMilestone(-5)).toBe(0);
		expect(normalizeUnlockedMilestone('75')).toBe(0);
		expect(normalizeUnlockedMilestone(undefined)).toBe(0);
		expect(normalizeUnlockedMilestone(Number.NaN)).toBe(0);
	});
});

describe('delegatedMsToReach', () => {
	it('accounts for the target growing the denominator too', () => {
		// 1h interactive, 0 delegated. Reaching 50% needs another 1h delegated,
		// not 30 minutes - the added time counts on both sides of the ratio.
		const t = totals([1, 3_600_000], [0, 0], [0, 0]);
		expect(delegatedMsToReach(t, 50)).toBe(3_600_000);
		expect(delegatedMsToReach(t, 25)).toBe(1_200_000);
	});

	it('returns zero once the target is already met', () => {
		const t = totals([1, 1000], [1, 9000], [0, 0]);
		expect(delegatedMsToReach(t, 50)).toBe(0);
		expect(delegatedMsToReach(t, 75)).toBe(0);
	});

	it('reports 100% as unreachable while interactive time is on record', () => {
		const t = totals([1, 1000], [1, 9000], [0, 0]);
		expect(delegatedMsToReach(t, 100)).toBe(Infinity);
		expect(delegatedMsToReach(totals([0, 0], [1, 9000], [0, 0]), 100)).toBe(0);
	});
});

describe('withLifetimeCueTime', () => {
	// `cue_events` keeps a week; `query_events` is never pruned. Without this the
	// lifetime score weighs 7 days of Cue against the whole install, and gets
	// WORSE the longer Maestro has been running - backwards for a score meant to
	// reward delegating more.
	it('restores Cue time the retention prune deleted', () => {
		const t = totals([100, 1_000_000], [5, 500_000], [3, 50_000]);
		const fixed = withLifetimeCueTime(t, 900_000);
		expect(fixed.cue.durationMs).toBe(900_000);
		// Only the duration moves - there is no lifetime run count to restore.
		expect(fixed.cue.count).toBe(3);
		expect(fixed.interactive).toEqual(t.interactive);
		expect(fixed.autoRun).toEqual(t.autoRun);
	});

	it('keeps the live table when it already holds more', () => {
		// The accumulator floors each run to whole minutes, so a young install
		// full of sub-minute Cue runs can legitimately have more on disk.
		const t = totals([1, 1000], [0, 0], [40, 90_000]);
		expect(withLifetimeCueTime(t, 60_000)).toBe(t);
	});

	it('ignores an absent or unusable accumulator', () => {
		const t = totals([1, 1000], [0, 0], [1, 5000]);
		expect(withLifetimeCueTime(t, undefined)).toBe(t);
		expect(withLifetimeCueTime(t, Number.NaN)).toBe(t);
		expect(withLifetimeCueTime(t, 0)).toBe(t);
	});

	it('raises the score rather than letting it decay', () => {
		// Real shape from a live install: 8 months of turns, 7 days of Cue rows.
		const pruned = totals(
			[14659, 1186 * 3_600_000],
			[2524, 327 * 3_600_000],
			[23761, 51 * 3_600_000]
		);
		expect(Math.round(delegationPercent(pruned))).toBe(24);
		const whole = withLifetimeCueTime(pruned, 203 * 3_600_000);
		expect(Math.round(delegationPercent(whole))).toBe(31);
	});
});

describe('leaderboardDelegationFields', () => {
	it('sends interactive and delegated time, with the lifetime Cue accumulator applied', () => {
		const t = totals([100, 1_000_000], [5, 500_000], [3, 50_000]);
		expect(leaderboardDelegationFields(t, 900_000)).toEqual({
			interactiveTimeMs: 1_000_000,
			delegatedTimeMs: 1_400_000,
		});
	});

	it('matches the Overview Delegation Score for a one-install user', () => {
		const t = totals([10, 300_000], [2, 600_000], [4, 20_000]);
		const fields = leaderboardDelegationFields(t, 100_000)!;
		const siteShare =
			(fields.delegatedTimeMs / (fields.delegatedTimeMs + fields.interactiveTimeMs)) * 100;
		expect(siteShare).toBeCloseTo(delegationPercent(withLifetimeCueTime(t, 100_000)));
	});

	it('keeps the live Cue table when it holds more than the accumulator', () => {
		const t = totals([1, 1000], [0, 0], [40, 90_000]);
		expect(leaderboardDelegationFields(t, 60_000)).toEqual({
			interactiveTimeMs: 1000,
			delegatedTimeMs: 90_000,
		});
	});

	it('returns null when nothing is tracked', () => {
		expect(leaderboardDelegationFields(emptyDelegationTotals(), undefined)).toBeNull();
		expect(leaderboardDelegationFields(emptyDelegationTotals(), 0)).toBeNull();
	});

	it('sends one side at zero when only the other has time', () => {
		expect(leaderboardDelegationFields(totals([3, 4000], [0, 0], [0, 0]), undefined)).toEqual({
			interactiveTimeMs: 4000,
			delegatedTimeMs: 0,
		});
	});

	it('returns null rather than send a non-finite or negative value', () => {
		expect(leaderboardDelegationFields(totals([1, NaN], [1, 1000], [0, 0]), undefined)).toBeNull();
		expect(
			leaderboardDelegationFields(totals([1, 1000], [1, Infinity], [0, 0]), undefined)
		).toBeNull();
		expect(leaderboardDelegationFields(totals([1, -5], [1, 1000], [0, 0]), undefined)).toBeNull();
	});
});

describe('delegationDayPeaks', () => {
	const day = (date: string, autoRun: [number, number], cue: [number, number]) => ({
		date,
		interactive: { count: 99, durationMs: 99_000 },
		autoRun: { count: autoRun[0], durationMs: autoRun[1] },
		autoDrive: { count: 0, durationMs: 0 },
		cue: { count: cue[0], durationMs: cue[1] },
	});

	it('takes the most delegated time and the most delegations, each from its own day', () => {
		expect(
			delegationDayPeaks([
				day('2026-12-01', [2, 9_000], [1, 1_000]),
				day('2026-12-02', [1, 500], [40, 2_000]),
			])
		).toEqual({ maxDelegatedMsPerDay: 10_000, maxDelegationsPerDay: 41 });
	});

	it('is zero with no days', () => {
		expect(delegationDayPeaks([])).toEqual({ maxDelegatedMsPerDay: 0, maxDelegationsPerDay: 0 });
	});
});
