/** `maestro-cli leaderboard-standing`: the bridge call, both output forms, and the refusal exit. */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));
vi.mock('../../../cli/services/session-command', () => ({ exitIfMaestroNotRunning: vi.fn() }));

import { formatLeaderboardStanding, leaderboardStanding } from '../../../cli/commands/leaderboard';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import type { LeaderboardStanding } from '../../../shared/leaderboardStanding';

const HOUR = 3_600_000;

const standing: LeaderboardStanding = {
	displayName: 'Me',
	cumulativeTimeMs: 70 * HOUR,
	rank: 30,
	total: 200,
	ahead: {
		rank: 29,
		displayName: 'Ada',
		badgeLevel: 4,
		badgeName: 'Associate Conductor',
		cumulativeTimeMs: 80 * HOUR,
		gapMs: 10 * HOUR,
	},
	behind: {
		rank: 31,
		displayName: 'Bo',
		badgeLevel: 3,
		badgeName: 'Assistant Conductor',
		cumulativeTimeMs: 65 * HOUR,
		gapMs: 5 * HOUR,
	},
	longestRun: { rank: 17, total: 180 },
	movement: { previousRank: 33, places: 3, since: new Date(2026, 11, 12, 9).getTime() },
};

describe('leaderboard-standing', () => {
	const sendCommand = vi.fn();
	let logSpy: MockInstance;
	let errorSpy: MockInstance;
	let exitSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
			throw new Error(`exit ${code}`);
		}) as never);
		sendCommand.mockReset().mockResolvedValue({
			type: 'leaderboard_standing',
			data: { success: true, standing },
		});
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({ sendCommand } as never)
		);
	});

	afterEach(() => vi.restoreAllMocks());

	it('asks the desktop for the standing and prints it as JSON', async () => {
		await leaderboardStanding({ json: true });

		expect(sendCommand).toHaveBeenCalledWith(
			{ type: 'get_leaderboard_standing' },
			'leaderboard_standing',
			expect.any(Number)
		);
		expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(standing);
	});

	it('names the rank, both neighbors and the time between them', () => {
		const text = formatLeaderboardStanding(standing);
		expect(text).toContain('Rank:      #30 of 200');
		expect(text).toContain('Ahead:     #29 Ada (Associate Conductor), 3d 8h 0m, 10h 0m ahead');
		expect(text).toContain('Behind:    #31 Bo (Assistant Conductor), 2d 17h 0m, 5h 0m behind');
	});

	it('reports the movement since the last visit and the longest-run rank', () => {
		const text = formatLeaderboardStanding(standing);
		expect(text).toContain('Movement:  up 3 places since 2026-12-12 (was #33)');
		expect(text).toContain('Longest run rank: #17 of 180');

		const fell = formatLeaderboardStanding({
			...standing,
			movement: { ...standing.movement!, previousRank: 29, places: -1 },
		});
		expect(fell).toContain('Movement:  down 1 place since 2026-12-12 (was #29)');

		const first = formatLeaderboardStanding({ ...standing, movement: null, longestRun: null });
		expect(first).not.toContain('Movement:');
		expect(first).not.toContain('Longest run rank');
	});

	it('tells first and last place apart from a neighbor it could not read', () => {
		const first = formatLeaderboardStanding({ ...standing, rank: 1, ahead: null });
		expect(first).toContain('Ahead:     nobody (first place)');

		const last = formatLeaderboardStanding({ ...standing, rank: 200, behind: null });
		expect(last).toContain('Behind:    nobody (last place)');

		const unread = formatLeaderboardStanding({ ...standing, ahead: null, behind: null });
		expect(unread).toContain('Ahead:     unknown');
		expect(unread).toContain('Behind:    unknown');
	});

	it('exits 1 with the reason when this install is not registered', async () => {
		sendCommand.mockResolvedValue({
			type: 'leaderboard_standing',
			data: { success: false, reason: 'not-registered', error: 'Not registered' },
		});

		await expect(leaderboardStanding({ json: true })).rejects.toThrow('exit 1');

		expect(exitSpy).toHaveBeenCalledWith(1);
		expect(JSON.parse(String(errorSpy.mock.calls[0][0]))).toEqual({
			error: 'Not registered',
			reason: 'not-registered',
		});
		expect(logSpy).not.toHaveBeenCalled();
	});
});
