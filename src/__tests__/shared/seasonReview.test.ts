import { describe, it, expect } from 'vitest';
import {
	buildSeasonReviewStats,
	calendarYearBounds,
	hasSeasonFilm,
	isSeasonReviewOpen,
	seasonReviewYear,
	type SeasonReviewInput,
} from '../../shared/seasonReview';

const at = (...parts: [number, number, number, number?]) => new Date(...parts).getTime();

describe('the season window', () => {
	it('opens on December 1 and closes after January 15, local time', () => {
		expect(isSeasonReviewOpen(at(2026, 10, 30, 23))).toBe(false);
		expect(isSeasonReviewOpen(at(2026, 11, 1))).toBe(true);
		expect(isSeasonReviewOpen(at(2027, 0, 15, 23))).toBe(true);
		expect(isSeasonReviewOpen(at(2027, 0, 16))).toBe(false);
	});

	it('reviews its own year in December and the year before in January', () => {
		expect(seasonReviewYear(at(2026, 11, 31, 23))).toBe(2026);
		expect(seasonReviewYear(at(2027, 0, 1))).toBe(2026);
		expect(seasonReviewYear(at(2027, 5, 1))).toBeNull();
	});
});

describe('buildSeasonReviewStats', () => {
	const turn = (
		startTime: number,
		over: Partial<SeasonReviewInput['queryEvents'] extends Iterable<infer E> ? E : never> = {}
	) => ({
		sessionId: 'a',
		agentType: 'claude-code',
		startTime,
		duration: 1_800_000,
		projectPath: '/work/one',
		isRemote: false,
		isWorktree: false,
		...over,
	});
	const build = (over: Partial<SeasonReviewInput>) =>
		buildSeasonReviewStats({
			year: 2026,
			now: at(2027, 0, 10),
			queryEvents: [],
			autoRunSessions: [],
			shortcutUsageByDay: [],
			imageAnnotations: 0,
			...over,
		});

	it('counts the calendar year only, also when watched in January', () => {
		const { end } = calendarYearBounds(2026);
		const stats = build({
			queryEvents: [turn(at(2025, 11, 31, 23)), turn(at(2026, 0, 1)), turn(end - 1), turn(end)],
			autoRunSessions: [
				{ startTime: at(2026, 5, 1), duration: 7_200_000, tasksCompleted: 4 },
				{ startTime: end, duration: 90_000_000, tasksCompleted: 9 },
			],
			shortcutUsageByDay: [
				{ date: '2026-12-31', count: 5 },
				{ date: '2027-01-01', count: 50 },
			],
		});
		expect(stats).toMatchObject({
			turns: 2,
			agentHours: 1,
			firstDay: '2026-01-01',
			throughDay: '2026-12-31',
			autoRun: { runs: 1, tasks: 4, longestHours: 2 },
			shortcuts: 5,
		});
	});

	it('does not count a worktree checkout as a project of its own', () => {
		const stats = build({
			queryEvents: [
				turn(at(2026, 2, 1)),
				turn(at(2026, 2, 2), { sessionId: 'b', projectPath: '/work/one-fix', isWorktree: true }),
				turn(at(2026, 2, 3), { sessionId: 'c', isRemote: true }),
			],
		});
		expect(stats).toMatchObject({
			agents: 3,
			projects: 1,
			worktreeAgents: 1,
			remoteAgents: 1,
			activeDays: 3,
			longestStreak: 3,
		});
	});

	it('leaves terminal turns out', () => {
		const stats = build({ queryEvents: [turn(at(2026, 2, 1), { agentType: 'terminal' })] });
		expect(stats).toMatchObject({ turns: 0, agents: 0, busiestDay: null, peakHour: null });
	});

	it('asks for 25 turns on 3 days before there is a film', () => {
		const turns = (count: number, days: number) =>
			build({
				queryEvents: Array.from({ length: count }, (_, i) => turn(at(2026, 11, 1 + (i % days), 9))),
			});
		expect(hasSeasonFilm(turns(25, 3))).toBe(true);
		expect(hasSeasonFilm(turns(24, 3))).toBe(false);
		expect(hasSeasonFilm(turns(200, 2))).toBe(false);
	});
});
