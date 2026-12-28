/**
 * Where a registered conductor stands on the runmaestro.ai leaderboard: their
 * rank, and the conductor directly ahead and directly behind with the time
 * between them. One shape for About Maestro's standing strip and
 * `maestro-cli leaderboard-standing`.
 *
 * The site answers two questions separately. `sync` gives the user's own total
 * and a rank; the public list gives the rows around a rank. The two count
 * differently (`sync` counts banned entries, the list leaves them out), so the
 * user is FOUND in a window of the list rather than assumed to sit at the rank
 * `sync` reported.
 */

import type { LeaderboardEntry } from './ipcContractTypes';

/** How many ranks the window reaches on each side of the rank `sync` reported. */
export const LEADERBOARD_STANDING_SPAN = 10;

export interface LeaderboardNeighbor {
	rank: number;
	displayName: string;
	badgeLevel: number;
	badgeName: string;
	cumulativeTimeMs: number;
	/** The time between this conductor and the user. Never negative. */
	gapMs: number;
}

/** The user's place on the total-time board, and the rows on either side. */
export interface LeaderboardPlacement {
	displayName: string;
	cumulativeTimeMs: number;
	rank: number;
	total: number;
	/** Null at rank 1, and when the list around the user could not be read. */
	ahead: LeaderboardNeighbor | null;
	/** Null in last place, and when the list around the user could not be read. */
	behind: LeaderboardNeighbor | null;
}

/** A rank on a board: the user's place among `total` conductors. */
export interface LeaderboardRank {
	rank: number;
	total: number;
}

/** How the rank changed since the user's last visit. */
export interface LeaderboardMovement {
	previousRank: number;
	/** Places gained: positive is up the board, negative is down, 0 is no change. */
	places: number;
	/** When the previous rank was last seen (ms since epoch). */
	since: number;
}

export interface LeaderboardStanding extends LeaderboardPlacement {
	/** The user's rank on the longest-run board. Null with no run recorded there. */
	longestRun: LeaderboardRank | null;
	/** Null on a first visit, and when the list around the user could not be read. */
	movement: LeaderboardMovement | null;
}

export type LeaderboardStandingFailure =
	| 'not-registered'
	| 'not-found'
	| 'invalid-token'
	| 'email-not-confirmed'
	| 'unavailable';

export type LeaderboardStandingResponse =
	| { success: true; standing: LeaderboardStanding }
	| { success: false; reason: LeaderboardStandingFailure; error: string };

/** What `sync` reports about the user. */
export interface LeaderboardSelf {
	displayName: string;
	cumulativeTimeMs: number;
	rank: number;
	total: number;
}

export interface LeaderboardCredentials {
	email: string;
	authToken: string;
}

/**
 * The credentials of a finished registration, from the stored
 * `leaderboardRegistration` setting. Null until the email is confirmed and the
 * token has arrived: before that there is nothing to ask the site about.
 */
export function readLeaderboardCredentials(registration: unknown): LeaderboardCredentials | null {
	if (!registration || typeof registration !== 'object') return null;
	const { email, authToken, emailConfirmed } = registration as Record<string, unknown>;
	if (emailConfirmed !== true) return null;
	if (typeof email !== 'string' || email === '') return null;
	if (typeof authToken !== 'string' || authToken === '') return null;
	return { email, authToken };
}

/** The slice of the public list to read around the rank `sync` reported. */
export function leaderboardStandingWindow(rank: number): { offset: number; limit: number } {
	const first = Math.max(1, Math.floor(rank) - LEADERBOARD_STANDING_SPAN);
	return { offset: first - 1, limit: LEADERBOARD_STANDING_SPAN * 2 + 1 };
}

function neighbor(row: LeaderboardEntry, ownTimeMs: number): LeaderboardNeighbor {
	return {
		rank: row.rank,
		displayName: row.displayName,
		badgeLevel: row.badgeLevel,
		badgeName: row.badgeName,
		cumulativeTimeMs: row.cumulativeTimeMs,
		gapMs: Math.abs(row.cumulativeTimeMs - ownTimeMs),
	};
}

/**
 * The user's own row. Two conductors can share a display name, so among the
 * rows with the user's name the one nearest their own total is theirs.
 */
function findOwnRow(self: LeaderboardSelf, rows: readonly LeaderboardEntry[]): number {
	let best = -1;
	for (let index = 0; index < rows.length; index++) {
		if (rows[index].displayName !== self.displayName) continue;
		const distance = Math.abs(rows[index].cumulativeTimeMs - self.cumulativeTimeMs);
		if (best === -1 || distance < Math.abs(rows[best].cumulativeTimeMs - self.cumulativeTimeMs)) {
			best = index;
		}
	}
	return best;
}

/**
 * Place the user in a window of the public list.
 *
 * - Their row is in the window: the list's own rank and total, and the rows on
 *   either side.
 * - Their row is not on the list (an entry waiting for approval): the place
 *   their total would take, when the window shows both sides of it.
 * - The window does not show where they belong: the rank `sync` reported, with
 *   no neighbors. A wrong neighbor is worse than none.
 */
export function locateLeaderboardStanding(
	self: LeaderboardSelf,
	entries: readonly LeaderboardEntry[],
	listTotal: number
): LeaderboardPlacement {
	const rows = [...entries].sort((a, b) => a.rank - b.rank);
	const base = { displayName: self.displayName, cumulativeTimeMs: self.cumulativeTimeMs };
	const unplaced: LeaderboardPlacement = {
		...base,
		rank: self.rank,
		total: Math.max(self.total, self.rank),
		ahead: null,
		behind: null,
	};
	if (rows.length === 0) return unplaced;

	const own = findOwnRow(self, rows);
	if (own !== -1) {
		const row = rows[own];
		return {
			displayName: row.displayName,
			cumulativeTimeMs: row.cumulativeTimeMs,
			rank: row.rank,
			total: Math.max(listTotal, rows[rows.length - 1].rank),
			ahead: own > 0 ? neighbor(rows[own - 1], row.cumulativeTimeMs) : null,
			behind: own < rows.length - 1 ? neighbor(rows[own + 1], row.cumulativeTimeMs) : null,
		};
	}

	// Not on the list. A tie goes to the listed conductor, as it would on the site.
	const total = Math.max(listTotal, rows[rows.length - 1].rank) + 1;
	const firstBehind = rows.findIndex((row) => row.cumulativeTimeMs < self.cumulativeTimeMs);
	if (firstBehind === -1) {
		const last = rows[rows.length - 1];
		if (last.rank < listTotal) return unplaced;
		return {
			...base,
			rank: last.rank + 1,
			total,
			ahead: neighbor(last, self.cumulativeTimeMs),
			behind: null,
		};
	}
	if (firstBehind === 0) {
		if (rows[0].rank !== 1) return unplaced;
		return {
			...base,
			rank: 1,
			total,
			ahead: null,
			behind: neighbor(rows[0], self.cumulativeTimeMs),
		};
	}
	return {
		...base,
		rank: rows[firstBehind].rank,
		total,
		ahead: neighbor(rows[firstBehind - 1], self.cumulativeTimeMs),
		behind: neighbor(rows[firstBehind], self.cumulativeTimeMs),
	};
}

/** A rank the site reported, when it is one: a positive whole number of a total. */
export function readLeaderboardRank(value: unknown): LeaderboardRank | null {
	if (!value || typeof value !== 'object') return null;
	const { rank, total } = value as Record<string, unknown>;
	if (typeof rank !== 'number' || !Number.isInteger(rank) || rank < 1) return null;
	return { rank, total: typeof total === 'number' && total >= rank ? total : rank };
}

// ============================================================================
// Movement since the last visit
// ============================================================================

/**
 * Reads this far apart are separate visits. Reads closer together are one visit,
 * so closing and reopening About does not wipe the movement it just showed.
 */
export const STANDING_VISIT_GAP_MS = 60 * 60_000;

export interface StandingSighting {
	rank: number;
	at: number;
}

/** The ranks the app has seen, kept on this machine. The site keeps no history. */
export interface StandingVisits {
	/** Whose ranks these are. A different registration starts over. */
	account: string;
	/** The rank at the end of the previous visit. Null during the first visit. */
	baseline: StandingSighting | null;
	/** The newest read of the current visit. */
	latest: StandingSighting;
}

/** Record a read of `rank` at `now`, opening a new visit after a long enough gap. */
export function advanceStandingVisits(
	visits: StandingVisits | null,
	account: string,
	rank: number,
	now: number
): StandingVisits {
	const latest = { rank, at: now };
	if (!visits || visits.account !== account) return { account, baseline: null, latest };
	const newVisit = now - visits.latest.at >= STANDING_VISIT_GAP_MS;
	return { account, baseline: newVisit ? visits.latest : visits.baseline, latest };
}

/** The movement `visits` shows: its newest rank against the previous visit's. */
export function standingMovement(visits: StandingVisits): LeaderboardMovement | null {
	if (!visits.baseline) return null;
	return {
		previousRank: visits.baseline.rank,
		places: visits.baseline.rank - visits.latest.rank,
		since: visits.baseline.at,
	};
}

/** Stored visits, when the value has their shape. */
export function parseStandingVisits(value: unknown): StandingVisits | null {
	if (!value || typeof value !== 'object') return null;
	const { account, baseline, latest } = value as Record<string, unknown>;
	const sighting = (raw: unknown): StandingSighting | null => {
		if (!raw || typeof raw !== 'object') return null;
		const { rank, at } = raw as Record<string, unknown>;
		return typeof rank === 'number' && typeof at === 'number' ? { rank, at } : null;
	};
	const newest = sighting(latest);
	if (typeof account !== 'string' || !newest) return null;
	return { account, baseline: sighting(baseline), latest: newest };
}
