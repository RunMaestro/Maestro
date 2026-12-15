/**
 * The standing read behind About Maestro's strip and `maestro-cli
 * leaderboard-standing`: an unregistered install sends nothing, a registered one
 * asks `sync` and then the slice of the public list around its rank, and only a
 * complete answer is kept.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const mocks = vi.hoisted(() => ({ recordStandingVisit: vi.fn() }));
vi.mock('../../../main/leaderboard/standing-visits', () => ({
	recordStandingVisit: mocks.recordStandingVisit,
}));
vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));

const mockFetch = vi.fn();

import {
	clearLeaderboardStandingCache,
	readLeaderboardStanding,
} from '../../../main/leaderboard/standing';

const HOUR = 3_600_000;
const REGISTRATION = { email: 'me@example.com', authToken: 'token', emailConfirmed: true };
const USER_AGENT = 'Maestro/1.2.3';

function json(body: unknown, status = 200) {
	return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

function syncBody(rank: number, total: number) {
	return {
		success: true,
		found: true,
		data: {
			displayName: 'Me',
			badgeLevel: 3,
			badgeName: 'Assistant Conductor',
			cumulativeTimeMs: 70 * HOUR,
			totalRuns: 10,
			longestRunMs: null,
			longestRunDate: null,
			keyboardLevel: null,
			coveragePercent: null,
			ranking: { cumulative: { rank, total }, longestRun: { rank: 17, total: 180 } },
		},
	};
}

function row(rank: number, displayName: string, hours: number) {
	return {
		rank,
		displayName,
		badgeLevel: 3,
		badgeName: 'Assistant Conductor',
		cumulativeTimeMs: hours * HOUR,
		totalRuns: 10,
	};
}

const LIST = {
	entries: [row(29, 'Ada', 80), row(30, 'Me', 70), row(31, 'Bo', 65)],
	total: 200,
};

describe('readLeaderboardStanding', () => {
	beforeEach(() => {
		mockFetch.mockReset();
		mocks.recordStandingVisit.mockReset().mockResolvedValue(null);
		vi.stubGlobal('fetch', mockFetch);
		clearLeaderboardStandingCache();
	});

	afterEach(() => vi.unstubAllGlobals());

	it('sends nothing for an install that has not finished registering', async () => {
		const result = await readLeaderboardStanding({
			registration: { ...REGISTRATION, emailConfirmed: false },
			userAgent: USER_AGENT,
		});
		expect(result).toMatchObject({ success: false, reason: 'not-registered' });
		expect(mockFetch).not.toHaveBeenCalled();
	});

	it('asks sync, then the list around the rank it reported', async () => {
		mockFetch.mockResolvedValueOnce(json(syncBody(30, 200))).mockResolvedValueOnce(json(LIST));

		const result = await readLeaderboardStanding({
			registration: REGISTRATION,
			userAgent: USER_AGENT,
		});

		expect(mockFetch).toHaveBeenCalledTimes(2);
		const [syncUrl, syncInit] = mockFetch.mock.calls[0];
		expect(syncUrl).toBe('https://runmaestro.ai/api/m4estr0/sync');
		expect(JSON.parse(syncInit.body)).toEqual({ email: 'me@example.com', authToken: 'token' });
		const [listUrl, listInit] = mockFetch.mock.calls[1];
		expect(listUrl).toBe('https://runmaestro.ai/api/leaderboard?limit=21&offset=19');
		// The list is public: the credentials go to sync only.
		expect(listInit.body).toBeUndefined();
		expect(listInit.headers['User-Agent']).toBe(USER_AGENT);

		expect(result).toMatchObject({ success: true, standing: { rank: 30, total: 200 } });
		if (!result.success) throw new Error('expected a standing');
		expect(result.standing.ahead).toMatchObject({ displayName: 'Ada', gapMs: 10 * HOUR });
		expect(result.standing.behind).toMatchObject({ displayName: 'Bo', gapMs: 5 * HOUR });
		expect(result.standing.longestRun).toEqual({ rank: 17, total: 180 });
	});

	it('records the visit against the rank from the list and reports the movement', async () => {
		// sync says 32 (two banned entries above); the list has the user at 30.
		mockFetch.mockResolvedValueOnce(json(syncBody(32, 202))).mockResolvedValueOnce(json(LIST));
		const movement = { previousRank: 33, places: 3, since: 1_700_000_000_000 };
		mocks.recordStandingVisit.mockResolvedValue(movement);

		const result = await readLeaderboardStanding({
			registration: REGISTRATION,
			userAgent: USER_AGENT,
		});

		expect(mocks.recordStandingVisit).toHaveBeenCalledWith('me@example.com', 30);
		expect(result).toMatchObject({ success: true, standing: { rank: 30, movement } });
	});

	it('still answers when the visit cannot be recorded', async () => {
		mockFetch.mockResolvedValueOnce(json(syncBody(30, 200))).mockResolvedValueOnce(json(LIST));
		mocks.recordStandingVisit.mockRejectedValue(new Error('EROFS'));

		const result = await readLeaderboardStanding({
			registration: REGISTRATION,
			userAgent: USER_AGENT,
		});

		expect(result).toMatchObject({ success: true, standing: { rank: 30, movement: null } });
	});

	it('keeps a complete answer, so a second read sends nothing', async () => {
		mockFetch.mockResolvedValueOnce(json(syncBody(30, 200))).mockResolvedValueOnce(json(LIST));
		const request = { registration: REGISTRATION, userAgent: USER_AGENT };

		const first = await readLeaderboardStanding(request);
		const second = await readLeaderboardStanding(request);

		expect(second).toEqual(first);
		expect(mockFetch).toHaveBeenCalledTimes(2);
	});

	it('reports the rank alone when the list cannot be read, and asks again next time', async () => {
		mockFetch
			.mockResolvedValueOnce(json(syncBody(30, 200)))
			.mockResolvedValueOnce(json({ error: 'Internal server error' }, 500))
			.mockResolvedValueOnce(json(syncBody(30, 200)))
			.mockResolvedValueOnce(json(LIST));
		const request = { registration: REGISTRATION, userAgent: USER_AGENT };

		const first = await readLeaderboardStanding(request);
		expect(first).toMatchObject({
			success: true,
			standing: { rank: 30, total: 200, ahead: null, behind: null, movement: null },
		});
		// A rank that did not come from the list is not a sighting worth keeping.
		expect(mocks.recordStandingVisit).not.toHaveBeenCalled();

		const second = await readLeaderboardStanding(request);
		expect(mockFetch).toHaveBeenCalledTimes(4);
		expect(second).toMatchObject({ success: true, standing: { ahead: { displayName: 'Ada' } } });
	});

	it.each([
		[401, 'invalid-token'],
		[403, 'email-not-confirmed'],
		[500, 'unavailable'],
	])('maps a sync refusal with status %i to %s', async (status, reason) => {
		mockFetch.mockResolvedValueOnce(json({ success: false, error: 'refused' }, status));

		const result = await readLeaderboardStanding({
			registration: REGISTRATION,
			userAgent: USER_AGENT,
		});

		expect(result).toEqual({ success: false, reason, error: 'refused' });
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	it('says so when the server has no entry for the registration', async () => {
		mockFetch.mockResolvedValueOnce(json({ success: true, found: false }));

		const result = await readLeaderboardStanding({
			registration: REGISTRATION,
			userAgent: USER_AGENT,
		});

		expect(result).toMatchObject({ success: false, reason: 'not-found' });
	});

	it('answers unavailable rather than rejecting when the site cannot be reached', async () => {
		mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'));

		const result = await readLeaderboardStanding({
			registration: REGISTRATION,
			userAgent: USER_AGENT,
		});

		expect(result).toEqual({ success: false, reason: 'unavailable', error: 'fetch failed' });
	});
});
