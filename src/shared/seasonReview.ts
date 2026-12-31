/**
 * Season in Review: the year's numbers the film is made from.
 *
 * Pure and CLI-safe. The main process gathers the rows
 * (`getSeasonReview` in `src/main/stats/usage-dashboard-reads.ts`), this module
 * shapes them, `seasonReviewPlan.ts` casts the film from the result, and both
 * the player and `maestro-cli stats-season` read the same object.
 *
 * No token or cost figure is here on purpose: the film shows neither.
 */

import { longestDayStreak } from './daySeries';
import { toLocalYmd } from './localDay';
import type { AutoRunSession, QueryEvent, ShortcutUsageDay } from './stats-types';

// When it is offered lives with the other feature gates, which the CLI entry can
// load without this module.
export {
	SEASON_REVIEW_CLOSED_MESSAGE,
	isSeasonReviewOpen,
	seasonReviewYear,
} from './encoreFeatureDefaults';

/** A film needs a season behind it. Below this the player says so instead. */
const MIN_FILM_TURNS = 25;
const MIN_FILM_DAYS = 3;

export interface SeasonReviewStats {
	/** The calendar year under review, also when it is watched in January. */
	year: number;
	/** The local day the numbers run to, `YYYY-MM-DD`: today, or December 31. */
	throughDay: string;
	/** The leaderboard display name, when the user has set one. */
	name: string | null;
	turns: number;
	/** Hours agents spent on those turns, summed over all agents. */
	agentHours: number;
	activeDays: number;
	/** Longest run of consecutive active days inside the year. */
	longestStreak: number;
	/** Agents that took at least one turn. */
	agents: number;
	/** Distinct project folders, worktree checkouts left out. */
	projects: number;
	/** The first active day of the year, `YYYY-MM-DD`. */
	firstDay: string | null;
	busiestDay: { date: string; turns: number } | null;
	/** Turns per provider id. */
	providers: Record<string, number>;
	/** Turns per month, January first. */
	months: number[];
	/** Turns per weekday, Sunday first. */
	weekdays: number[];
	/** The hour of the day (0-23) with the most turns. */
	peakHour: { hour: number; turns: number } | null;
	/** Turns started from 10 PM to 5 AM. */
	nightTurns: number;
	/** Turns started on a Saturday or Sunday. */
	weekendTurns: number;
	autoRun: { runs: number; tasks: number; longestHours: number };
	shortcuts: number;
	imageAnnotations: number;
	worktreeAgents: number;
	remoteAgents: number;
}

/** Local epoch-ms bounds of a calendar year, end exclusive. */
export function calendarYearBounds(year: number): { start: number; end: number } {
	return { start: new Date(year, 0, 1).getTime(), end: new Date(year + 1, 0, 1).getTime() };
}

/** Whether the year holds enough to make a film of. */
export function hasSeasonFilm(stats: SeasonReviewStats): boolean {
	return stats.turns >= MIN_FILM_TURNS && stats.activeDays >= MIN_FILM_DAYS;
}

export interface SeasonReviewInput {
	year: number;
	now: number;
	name?: string | null;
	/** Rows of any span: whatever falls outside the year is left out. */
	queryEvents: Iterable<
		Pick<
			QueryEvent,
			| 'sessionId'
			| 'agentType'
			| 'startTime'
			| 'duration'
			| 'projectPath'
			| 'isRemote'
			| 'isWorktree'
		>
	>;
	autoRunSessions: Iterable<Pick<AutoRunSession, 'startTime' | 'duration' | 'tasksCompleted'>>;
	shortcutUsageByDay: Iterable<ShortcutUsageDay>;
	/** Already counted inside the year. */
	imageAnnotations: number;
}

const MS_PER_HOUR = 3_600_000;

export function buildSeasonReviewStats(input: SeasonReviewInput): SeasonReviewStats {
	const { year, now } = input;
	const { start, end } = calendarYearBounds(year);
	const inYear = (time: number) => time >= start && time < end;

	const byDay = new Map<string, number>();
	const byHour = new Array<number>(24).fill(0);
	const months = new Array<number>(12).fill(0);
	const weekdays = new Array<number>(7).fill(0);
	const providers: Record<string, number> = {};
	const agents = new Set<string>();
	const worktreeAgents = new Set<string>();
	const remoteAgents = new Set<string>();
	const projects = new Set<string>();
	let turns = 0;
	let durationMs = 0;

	for (const event of input.queryEvents) {
		if (!inYear(event.startTime) || event.agentType === 'terminal') continue;
		const at = new Date(event.startTime);
		const day = toLocalYmd(at);
		turns++;
		durationMs += Math.max(0, event.duration || 0);
		byDay.set(day, (byDay.get(day) ?? 0) + 1);
		byHour[at.getHours()]++;
		months[at.getMonth()]++;
		weekdays[at.getDay()]++;
		providers[event.agentType] = (providers[event.agentType] ?? 0) + 1;
		agents.add(event.sessionId);
		if (event.isRemote) remoteAgents.add(event.sessionId);
		if (event.isWorktree) worktreeAgents.add(event.sessionId);
		else if (event.projectPath) projects.add(event.projectPath);
	}

	const activeDays = [...byDay.keys()].sort();
	let busiestDay: SeasonReviewStats['busiestDay'] = null;
	for (const date of activeDays) {
		const count = byDay.get(date) ?? 0;
		if (!busiestDay || count > busiestDay.turns) busiestDay = { date, turns: count };
	}
	const peak = byHour.indexOf(Math.max(...byHour));

	const autoRun = { runs: 0, tasks: 0, longestHours: 0 };
	for (const run of input.autoRunSessions) {
		if (!inYear(run.startTime)) continue;
		autoRun.runs++;
		autoRun.tasks += run.tasksCompleted ?? 0;
		autoRun.longestHours = Math.max(autoRun.longestHours, (run.duration || 0) / MS_PER_HOUR);
	}

	let shortcuts = 0;
	for (const day of input.shortcutUsageByDay) {
		if (day.date.startsWith(`${year}-`)) shortcuts += day.count;
	}

	return {
		year,
		throughDay: toLocalYmd(Math.min(now, end - 1)),
		name: input.name?.trim() || null,
		turns,
		agentHours: durationMs / MS_PER_HOUR,
		activeDays: activeDays.length,
		longestStreak: longestDayStreak(activeDays),
		agents: agents.size,
		projects: projects.size,
		firstDay: activeDays[0] ?? null,
		busiestDay,
		providers,
		months,
		weekdays,
		peakHour: turns > 0 ? { hour: peak, turns: byHour[peak] } : null,
		nightTurns: byHour.reduce(
			(sum, count, hour) => (hour >= 22 || hour < 5 ? sum + count : sum),
			0
		),
		weekendTurns: weekdays[0] + weekdays[6],
		autoRun,
		shortcuts,
		imageAnnotations: input.imageAnnotations,
		worktreeAgents: worktreeAgents.size,
		remoteAgents: remoteAgents.size,
	};
}
