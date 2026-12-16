/** The copy of About Maestro's standing strip, for each shape a standing takes. */
import { describe, expect, it } from 'vitest';
import {
	leaderboardStandingCells,
	longestRunRankLabel,
	movementMark,
} from '../../../../renderer/components/About/leaderboardStandingCells';
import type { LeaderboardStanding } from '../../../../shared/leaderboardStanding';
import { formatCount } from '../../../../shared/formatters';

const HOUR = 3_600_000;

const standing: LeaderboardStanding = {
	displayName: 'Me',
	cumulativeTimeMs: 70 * HOUR,
	rank: 1030,
	total: 2400,
	ahead: {
		rank: 1029,
		displayName: 'Ada',
		badgeLevel: 4,
		badgeName: 'Associate Conductor',
		cumulativeTimeMs: 80 * HOUR,
		gapMs: 10 * HOUR,
	},
	behind: {
		rank: 1031,
		displayName: 'Bo',
		badgeLevel: 3,
		badgeName: 'Assistant Conductor',
		cumulativeTimeMs: 70 * HOUR,
		gapMs: 0,
	},
	longestRun: { rank: 17, total: 180 },
	movement: null,
};

describe('leaderboardStandingCells', () => {
	it('names each neighbor, its rank and the time between', () => {
		const cells = leaderboardStandingCells(standing);
		expect(cells.ahead).toMatchObject({
			label: `Ahead · #${formatCount(1029)}`,
			primary: 'Ada',
			secondary: 'by 10h 0m',
		});
		expect(cells.ahead.title).toBe('Ada, Associate Conductor, 3d 8h 0m');
		expect(cells.own).toMatchObject({
			label: 'Your Rank',
			primary: `#${formatCount(1030)}`,
			secondary: `of ${formatCount(2400)}`,
		});
	});

	it('calls an equal total a tie rather than a zero gap', () => {
		expect(leaderboardStandingCells(standing).behind.secondary).toBe('tied');
	});

	it('says nobody is ahead in first place and nobody behind in last', () => {
		const first = leaderboardStandingCells({ ...standing, rank: 1, ahead: null });
		expect(first.ahead).toMatchObject({ primary: 'Nobody', secondary: 'Top of the bill' });

		const last = leaderboardStandingCells({ ...standing, rank: 2400, behind: null });
		expect(last.behind).toMatchObject({ primary: 'Nobody', secondary: 'Bottom of the bill' });
	});

	it('does not claim an end of the list for a neighbor that could not be read', () => {
		const cells = leaderboardStandingCells({ ...standing, ahead: null, behind: null });
		expect(cells.ahead).toMatchObject({ primary: '-', secondary: 'Not available' });
		expect(cells.behind).toMatchObject({ primary: '-', secondary: 'Not available' });
	});

	it('marks the movement since the last visit beside the total', () => {
		const since = new Date(2026, 11, 12, 9).getTime();
		const up = leaderboardStandingCells({
			...standing,
			movement: { previousRank: 1033, places: 3, since },
		});
		expect(up.own.secondary).toBe(`of ${formatCount(2400)} · ▲3`);
		expect(up.own.title).toContain(
			`Up 3 places since your last visit (Dec 12, 2026), from #${formatCount(1033)}`
		);

		const down = leaderboardStandingCells({
			...standing,
			movement: { previousRank: 1029, places: -1, since },
		});
		expect(down.own.secondary).toBe(`of ${formatCount(2400)} · ▼1`);
		expect(down.own.title).toContain('Down 1 place since your last visit');
	});

	it('shows no mark for a rank that did not move', () => {
		expect(movementMark({ previousRank: 5, places: 0, since: 0 })).toBe('');
		expect(movementMark(null)).toBe('');
	});
});

describe('longestRunRankLabel', () => {
	it('adds the rank to the Longest Run tile, with the board size on hover', () => {
		expect(longestRunRankLabel({ rank: 17, total: 180 })).toEqual({
			suffix: ' · #17',
			title: '#17 of 180 on the Longest Run leaderboard',
		});
	});

	it('adds nothing without a rank', () => {
		expect(longestRunRankLabel(null)).toEqual({ suffix: '' });
		expect(longestRunRankLabel(undefined)).toEqual({ suffix: '' });
	});
});
