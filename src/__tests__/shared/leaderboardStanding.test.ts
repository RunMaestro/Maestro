/**
 * Placing a conductor in a window of the public leaderboard: the rank the site's
 * `sync` reports counts banned entries the list leaves out, so the user is found
 * in the window, and a neighbor is only named when the window really shows it.
 */
import { describe, expect, it } from 'vitest';
import type { LeaderboardEntry } from '../../shared/ipcContractTypes';
import {
	LEADERBOARD_STANDING_SPAN,
	STANDING_VISIT_GAP_MS,
	advanceStandingVisits,
	leaderboardStandingWindow,
	locateLeaderboardStanding,
	parseStandingVisits,
	readLeaderboardCredentials,
	readLeaderboardRank,
	standingMovement,
} from '../../shared/leaderboardStanding';

const HOUR = 3_600_000;

function entry(rank: number, displayName: string, hours: number): LeaderboardEntry {
	return {
		rank,
		displayName,
		badgeLevel: 3,
		badgeName: 'Assistant Conductor',
		cumulativeTimeMs: hours * HOUR,
		totalRuns: 10,
	};
}

/** Ranks 4 to 8 of a 50-row list. */
const WINDOW = [
	entry(4, 'Ada', 90),
	entry(5, 'Bram', 80),
	entry(6, 'Me', 70),
	entry(7, 'Cleo', 65),
	entry(8, 'Dov', 40),
];

describe('readLeaderboardCredentials', () => {
	it('reads a finished registration', () => {
		expect(
			readLeaderboardCredentials({ email: 'a@b.c', authToken: 't', emailConfirmed: true })
		).toEqual({ email: 'a@b.c', authToken: 't' });
	});

	it.each([
		['nothing stored', null],
		['an unconfirmed email', { email: 'a@b.c', authToken: 't', emailConfirmed: false }],
		['no token yet', { email: 'a@b.c', emailConfirmed: true }],
		['an empty email', { email: '', authToken: 't', emailConfirmed: true }],
		['a value that is not a record', 'a@b.c'],
	])('is null for %s', (_name, registration) => {
		expect(readLeaderboardCredentials(registration)).toBeNull();
	});
});

describe('leaderboardStandingWindow', () => {
	it('reaches the span on each side of the rank', () => {
		expect(leaderboardStandingWindow(40)).toEqual({
			offset: 40 - LEADERBOARD_STANDING_SPAN - 1,
			limit: LEADERBOARD_STANDING_SPAN * 2 + 1,
		});
	});

	it('starts at the top of the list for a high rank', () => {
		expect(leaderboardStandingWindow(1).offset).toBe(0);
		expect(leaderboardStandingWindow(LEADERBOARD_STANDING_SPAN).offset).toBe(0);
	});
});

describe('locateLeaderboardStanding', () => {
	it('names the rows on either side of the user with the time between them', () => {
		const standing = locateLeaderboardStanding(
			{ displayName: 'Me', cumulativeTimeMs: 70 * HOUR, rank: 6, total: 50 },
			WINDOW,
			50
		);
		expect(standing).toMatchObject({ rank: 6, total: 50, cumulativeTimeMs: 70 * HOUR });
		expect(standing.ahead).toMatchObject({ rank: 5, displayName: 'Bram', gapMs: 10 * HOUR });
		expect(standing.behind).toMatchObject({ rank: 7, displayName: 'Cleo', gapMs: 5 * HOUR });
	});

	it('takes the rank from the list when sync counted banned entries above the user', () => {
		// sync said 9 (three banned entries above); the public list has the user at 6.
		const standing = locateLeaderboardStanding(
			{ displayName: 'Me', cumulativeTimeMs: 70 * HOUR, rank: 9, total: 53 },
			WINDOW,
			50
		);
		expect(standing.rank).toBe(6);
		expect(standing.total).toBe(50);
		expect(standing.ahead?.displayName).toBe('Bram');
	});

	it('picks the row nearest the user among conductors who share a name', () => {
		const rows = [entry(1, 'Me', 300), entry(2, 'Ada', 200), entry(3, 'Me', 70), entry(4, 'Bo', 5)];
		const standing = locateLeaderboardStanding(
			{ displayName: 'Me', cumulativeTimeMs: 70 * HOUR, rank: 3, total: 4 },
			rows,
			4
		);
		expect(standing.rank).toBe(3);
		expect(standing.ahead?.displayName).toBe('Ada');
		expect(standing.behind?.displayName).toBe('Bo');
	});

	it('has nobody ahead in first place and nobody behind in last', () => {
		const rows = [entry(1, 'Me', 90), entry(2, 'Ada', 80)];
		const first = locateLeaderboardStanding(
			{ displayName: 'Me', cumulativeTimeMs: 90 * HOUR, rank: 1, total: 2 },
			rows,
			2
		);
		expect(first.ahead).toBeNull();
		expect(first.behind?.displayName).toBe('Ada');

		const last = locateLeaderboardStanding(
			{ displayName: 'Ada', cumulativeTimeMs: 80 * HOUR, rank: 2, total: 2 },
			rows,
			2
		);
		expect(last).toMatchObject({ rank: 2, total: 2, behind: null });
		expect(last.ahead?.displayName).toBe('Me');
	});

	it('does not invent a neighbor past the edge of the window', () => {
		// The user is the first row of a window that starts at rank 4.
		const standing = locateLeaderboardStanding(
			{ displayName: 'Ada', cumulativeTimeMs: 90 * HOUR, rank: 4, total: 50 },
			WINDOW,
			50
		);
		expect(standing.rank).toBe(4);
		expect(standing.ahead).toBeNull();
		expect(standing.behind?.displayName).toBe('Bram');
	});

	it('places an entry that is not on the list by its total', () => {
		const standing = locateLeaderboardStanding(
			{ displayName: 'Pending', cumulativeTimeMs: 68 * HOUR, rank: 7, total: 50 },
			WINDOW,
			50
		);
		expect(standing).toMatchObject({ displayName: 'Pending', rank: 7, total: 51 });
		expect(standing.ahead).toMatchObject({ displayName: 'Me', gapMs: 2 * HOUR });
		expect(standing.behind).toMatchObject({ displayName: 'Cleo', gapMs: 3 * HOUR });
	});

	it('puts an unlisted entry last only when the window reaches the end of the list', () => {
		const self = { displayName: 'Pending', cumulativeTimeMs: HOUR, rank: 9, total: 8 };
		const atEnd = locateLeaderboardStanding(self, WINDOW, 8);
		expect(atEnd).toMatchObject({ rank: 9, total: 9, behind: null });
		expect(atEnd.ahead?.displayName).toBe('Dov');

		const cut = locateLeaderboardStanding({ ...self, total: 50 }, WINDOW, 50);
		expect(cut).toMatchObject({ rank: 9, total: 50, ahead: null, behind: null });
	});

	it('puts an unlisted entry first only when the window starts at rank 1', () => {
		const self = { displayName: 'Pending', cumulativeTimeMs: 500 * HOUR, rank: 1, total: 2 };
		const top = locateLeaderboardStanding(self, [entry(1, 'Ada', 90), entry(2, 'Bo', 5)], 2);
		expect(top).toMatchObject({ rank: 1, total: 3, ahead: null });
		expect(top.behind?.displayName).toBe('Ada');

		const cut = locateLeaderboardStanding({ ...self, rank: 4, total: 50 }, WINDOW, 50);
		expect(cut).toMatchObject({ rank: 4, ahead: null, behind: null });
	});

	it('keeps the rank sync reported when the list could not be read', () => {
		expect(
			locateLeaderboardStanding(
				{ displayName: 'Me', cumulativeTimeMs: 70 * HOUR, rank: 6, total: 50 },
				[],
				0
			)
		).toEqual({
			displayName: 'Me',
			cumulativeTimeMs: 70 * HOUR,
			rank: 6,
			total: 50,
			ahead: null,
			behind: null,
		});
	});

	it('reads rows in rank order whatever order they arrive in', () => {
		const standing = locateLeaderboardStanding(
			{ displayName: 'Me', cumulativeTimeMs: 70 * HOUR, rank: 6, total: 50 },
			[...WINDOW].reverse(),
			50
		);
		expect(standing.ahead?.displayName).toBe('Bram');
		expect(standing.behind?.displayName).toBe('Cleo');
	});
});

describe('readLeaderboardRank', () => {
	it('reads a rank of a total', () => {
		expect(readLeaderboardRank({ rank: 17, total: 180 })).toEqual({ rank: 17, total: 180 });
	});

	it('never reports a total below the rank', () => {
		expect(readLeaderboardRank({ rank: 17, total: 3 })).toEqual({ rank: 17, total: 17 });
		expect(readLeaderboardRank({ rank: 17 })).toEqual({ rank: 17, total: 17 });
	});

	it.each([
		['no board', null],
		['a null rank', { rank: null, total: 180 }],
		['rank 0', { rank: 0, total: 180 }],
		['a fraction', { rank: 1.5, total: 180 }],
	])('is null for %s', (_name, value) => {
		expect(readLeaderboardRank(value)).toBeNull();
	});
});

describe('movement since the last visit', () => {
	const T0 = 1_700_000_000_000;

	it('has nothing to compare during the first visit', () => {
		const visits = advanceStandingVisits(null, 'me', 18, T0);
		expect(visits).toEqual({ account: 'me', baseline: null, latest: { rank: 18, at: T0 } });
		expect(standingMovement(visits)).toBeNull();
	});

	it('compares a new visit with the rank the previous one ended on', () => {
		const first = advanceStandingVisits(null, 'me', 18, T0);
		const second = advanceStandingVisits(first, 'me', 15, T0 + STANDING_VISIT_GAP_MS);
		expect(standingMovement(second)).toEqual({ previousRank: 18, places: 3, since: T0 });
	});

	it('keeps the same comparison for every read of one visit', () => {
		const first = advanceStandingVisits(null, 'me', 18, T0);
		const second = advanceStandingVisits(first, 'me', 15, T0 + STANDING_VISIT_GAP_MS);
		// Closing About and opening it again a few minutes later is the same visit.
		const again = advanceStandingVisits(second, 'me', 15, second.latest.at + 5 * 60_000);
		expect(standingMovement(again)).toEqual({ previousRank: 18, places: 3, since: T0 });
		// Reads that keep coming keep the visit open, however long it lasts.
		const later = advanceStandingVisits(again, 'me', 14, again.latest.at + 59 * 60_000);
		expect(standingMovement(later)).toMatchObject({ previousRank: 18, places: 4 });
	});

	it('reports a fall as negative places', () => {
		const first = advanceStandingVisits(null, 'me', 15, T0);
		const second = advanceStandingVisits(first, 'me', 17, T0 + STANDING_VISIT_GAP_MS);
		expect(standingMovement(second)?.places).toBe(-2);
	});

	it('starts over for a different registration', () => {
		const first = advanceStandingVisits(null, 'me', 18, T0);
		const other = advanceStandingVisits(first, 'someone-else', 40, T0 + STANDING_VISIT_GAP_MS);
		expect(other.baseline).toBeNull();
	});

	it('reads back what it stores and drops what is not its shape', () => {
		const first = advanceStandingVisits(null, 'me', 18, T0);
		const second = advanceStandingVisits(first, 'me', 15, T0 + STANDING_VISIT_GAP_MS);
		expect(parseStandingVisits(JSON.parse(JSON.stringify(second)))).toEqual(second);
		expect(parseStandingVisits(JSON.parse(JSON.stringify(first)))).toEqual(first);
		expect(parseStandingVisits({ account: 'me', latest: { rank: '18' } })).toBeNull();
		expect(parseStandingVisits(null)).toBeNull();
	});
});
