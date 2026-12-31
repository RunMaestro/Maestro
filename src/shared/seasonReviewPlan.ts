/**
 * Casts the Season in Review film from a year's stats.
 *
 * `planSeasonReview()` decides everything that differs between two people: who
 * sits in which chair, which persona closes the film, and which scene fills
 * each slot of the score. It draws nothing, so the player, the tests and
 * `maestro-cli season-review` share one answer. The drawing lives in
 * `src/renderer/components/SeasonReview/film/`.
 *
 * Two rules hold for every scene here: it only shows a figure the stats
 * support, and it never compares the user with anyone else.
 */

import { getAgentDisplayName } from './agentMetadata';
import { formatHourOfDay } from './formatters';
import { parseLocalYmd } from './localDay';
import type { SeasonReviewStats } from './seasonReview';

// ---------- the score ----------

/** Where the exposition ends and the coda starts, in film seconds. */
const JOIN = 85.45;
/** The same point in the source recording. */
const CODA_SOURCE = 421.55;
/** Film time of a moment in the source recording's coda. */
export const codaTime = (source: number): number => JOIN + (source - CODA_SOURCE);

/**
 * The 100 s score: the exposition of Beethoven's Fifth, first movement, then the
 * coda's last 14.5 s. Each slot is a stretch of music with one character. The
 * times belong to the bundled recording (`assets/season/fifth.mp3`): another
 * recording needs them measured again.
 */
export const SEASON_SLOTS = {
	/** The motif twice; the lights slam on. */
	overture: [0, 7.1],
	/** Quiet build. */
	arrivals: [7.1, 12.4],
	/** Curtain up on the tutti at 13.97, fermata at 17.3. */
	headline: [12.4, 18.41],
	/** Fortissimo motif, rests, the climb. */
	ensemble: [18.41, 33.24],
	/** The first big tutti. */
	loud: [33.24, 42.78],
	/** Closing chords, the horn call. */
	solo: [42.78, 46.6],
	/** The second theme. */
	quiet: [46.6, 60.0],
	/** Crescendo. */
	build: [60.0, 71.0],
	/** Closing fortissimo, the last two chords at 83.7 and 84.2. */
	climax: [71.0, JOIN],
	/** The coda's held breath. */
	hush: [JOIN, codaTime(426.25)],
	/** The final chords. */
	encore: [codaTime(426.25), codaTime(432.31)],
} as const satisfies Record<string, readonly [number, number]>;

export type SeasonSlot = keyof typeof SEASON_SLOTS;

export const SEASON_CUES = {
	curtainUp: 13.97,
	crowd: codaTime(428.81),
	close: codaTime(432.31),
	card: codaTime(432.975),
} as const;

/** Length of the film, seconds. */
export const SEASON_FILM_SECONDS = JOIN + 14.75;

// ---------- the parts ----------

export type SeasonChair = 'violin' | 'cello' | 'trumpet' | 'bass';

/** Chairs go by rank, so any provider can take any chair. */
const CHAIRS: ReadonlyArray<{ chair: SeasonChair; role: string }> = [
	{ chair: 'violin', role: 'CONCERTMASTER' },
	{ chair: 'cello', role: 'PRINCIPAL CELLO' },
	{ chair: 'trumpet', role: 'FIRST TRUMPET' },
	{ chair: 'bass', role: 'DOUBLE BASS' },
];
/** A provider needs this share of the season for a chair. */
const MIN_CHAIR_SHARE = 0.005;

export interface SeasonPlayer {
	id: string;
	name: string;
	turns: number;
	/** 0-1 of the season's turns. */
	share: number;
	shareLabel: string;
	chair: SeasonChair;
	role: string;
}

export interface SeasonPersona {
	id: string;
	title: string;
	lines: [string, string];
}

/** One figure with its words. `value` is a number to count up to, or ready text. */
export interface SeasonFigure {
	key: string;
	label: string;
	value: number | string;
	unit: string;
	/** A smaller line under it. */
	note?: string;
}

/** The year (or the week) as notes on a staff. */
export interface SeasonStaff {
	title: string;
	year: string;
	labels: string[];
	/** null is a rest: a month before the first turn, or still to come. */
	values: Array<number | null>;
	high: number;
	low: number | null;
	captions: Array<{ key: string; text: string; from: number; to: number; strong: boolean }>;
}

export interface SeasonClimax {
	/** Auto Run had the podium, or the user did. */
	kind: 'auto-run' | 'nightly';
	first: SeasonFigure;
	/** A second, smaller figure beside the first. */
	aside?: { key: string; value: number; unit: string };
	second: SeasonFigure & { decimals?: number };
	/** Cells drawn under the second figure, in days. 0 draws none. */
	days: number;
}

export interface SeasonReviewPlan {
	/** Varies the staging (where walkers start, which way a room pans) per user and year. */
	seed: number;
	year: number;
	/** How the film addresses the user: their name, or "you" / "Maestro". */
	billing: { conductedBy: string; address: string };
	arrivals: SeasonFigure[];
	headline: SeasonFigure[];
	cast: SeasonPlayer[];
	loud: { day: SeasonFigure; second: SeasonFigure };
	solo: SeasonFigure & { aside: string };
	staff: SeasonStaff;
	tools: SeasonFigure[];
	climax: SeasonClimax;
	persona: SeasonPersona;
}

const MONTHS = [
	'January',
	'February',
	'March',
	'April',
	'May',
	'June',
	'July',
	'August',
	'September',
	'October',
	'November',
	'December',
];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const PERSONAS: ReadonlyArray<SeasonPersona & { when: (s: SeasonReviewStats) => boolean }> = [
	{
		id: 'impresario',
		title: 'Impresario',
		lines: ['You do not play an instrument.', 'You run the hall.'],
		when: (s) => s.agents >= 100 && s.projects >= 50,
	},
	{
		id: 'marathoner',
		title: 'Marathoner',
		lines: ['You set the tempo,', 'then let it run.'],
		when: (s) => s.autoRun.longestHours >= 24,
	},
	{
		id: 'debutant',
		title: 'Debutant',
		lines: ['Every great house', 'started with an opening night.'],
		when: (s) => s.turns < 200,
	},
	{
		id: 'polyglot',
		title: 'Polyglot',
		lines: ['Every section of the orchestra,', 'one podium.'],
		when: (s) => Object.keys(s.providers).length >= 3,
	},
	{
		id: 'nocturnist',
		title: 'Nocturnist',
		lines: ['The house goes dark.', 'You keep playing.'],
		when: (s) => s.nightTurns / s.turns >= 0.3,
	},
	{
		id: 'virtuoso',
		title: 'Virtuoso',
		lines: ['No wasted motion.', 'The hands know the way.'],
		when: (s) => s.shortcuts >= 10_000,
	},
	{
		id: 'resident',
		title: 'Resident',
		lines: ['Curtain up,', 'night after night.'],
		when: (s) => s.activeDays >= 200,
	},
	{
		id: 'duettist',
		title: 'Duettist',
		lines: ['Two instruments,', 'one hand on the baton.'],
		when: (s) => Object.keys(s.providers).length === 2,
	},
	{
		id: 'soloist',
		title: 'Soloist',
		lines: ['One instrument,', 'played with intent.'],
		when: () => true,
	},
];

// ---------- helpers ----------

/** Deterministic 0-1 noise, the same function the film's drawing uses. */
export function seasonHash(n: number): number {
	const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
	return x - Math.floor(x);
}

const count = (n: number): string => Math.round(n).toLocaleString('en-US');
const plural = (n: number, one: string, many = `${one}s`): string => (n === 1 ? one : many);
const dayLabel = (ymd: string): string => {
	const date = parseLocalYmd(ymd);
	return date ? `${MONTHS[date.getMonth()].slice(0, 3)} ${date.getDate()}` : ymd;
};

function durationWords(hours: number): string {
	if (hours < 1) {
		const minutes = Math.max(1, Math.round(hours * 60));
		return `${minutes} ${plural(minutes, 'minute')}`;
	}
	const whole = Math.round(hours);
	const days = Math.floor(whole / 24);
	const rest = whole % 24;
	const restWords = `${rest} ${plural(rest, 'hour')}`;
	if (days === 0) return restWords;
	const dayWords = `${days} ${plural(days, 'day')}`;
	return rest === 0 ? dayWords : `${dayWords} and ${restWords}`;
}

function shareLabel(share: number): string {
	if (share >= 1) return 'every turn of your season';
	const percent = share * 100;
	// 99.7 must not read as all of it, nor 0.4 as none.
	const text = percent < 1 ? percent.toFixed(1) : percent > 99 ? '99' : String(Math.round(percent));
	return `${text}% of your season`;
}

function castPlayers(stats: SeasonReviewStats): SeasonPlayer[] {
	return Object.entries(stats.providers)
		.map(([id, turns]) => ({ id, turns, share: turns / stats.turns }))
		.filter((p) => p.share >= MIN_CHAIR_SHARE)
		.sort((a, b) => b.turns - a.turns || a.id.localeCompare(b.id))
		.slice(0, CHAIRS.length)
		.map((p, i) => ({
			...p,
			...CHAIRS[i],
			name: getAgentDisplayName(p.id),
			shareLabel: shareLabel(p.share),
		}));
}

/** Months from the first turn to the last day counted, and which of them ran in full. */
function playedMonths(stats: SeasonReviewStats): { all: number[]; full: number[] } {
	const first = stats.firstDay ? parseLocalYmd(stats.firstDay) : null;
	const last = parseLocalYmd(stats.throughDay);
	if (!first || !last) return { all: [], full: [] };
	const lastDayOfMonth = new Date(last.getFullYear(), last.getMonth() + 1, 0).getDate();
	const all: number[] = [];
	const full: number[] = [];
	for (let month = first.getMonth(); month <= last.getMonth(); month++) {
		all.push(month);
		const cutShort =
			(month === first.getMonth() && first.getDate() > 7) ||
			(month === last.getMonth() && last.getDate() < lastDayOfMonth);
		if (!cutShort) full.push(month);
	}
	return { all, full };
}

function monthStaff(stats: SeasonReviewStats): SeasonStaff | null {
	const { all, full } = playedMonths(stats);
	const active = all.filter((m) => stats.months[m] > 0);
	if (active.length < 3) return null;
	const at = (m: number) => stats.months[m];
	const high = active.reduce((best, m) => (at(m) > at(best) ? m : best));
	// A month still running, or one joined halfway, is not a quiet month.
	const quietCandidates = full.filter((m) => m !== high && at(m) > 0);
	const low = quietCandidates.length
		? quietCandidates.reduce((best, m) => (at(m) < at(best) ? m : best))
		: null;

	let rise: number | null = null;
	const ratio = (m: number) => at(m) / at(m - 1);
	for (const m of full) {
		if (!full.includes(m - 1) || at(m - 1) === 0 || at(m) <= at(m - 1)) continue;
		if (rise === null || ratio(m) > ratio(rise)) rise = m;
	}

	const turnsIn = (m: number) => `${MONTHS[m]}: ${count(at(m))} ${plural(at(m), 'turn')}`;
	const captions: SeasonStaff['captions'] = [];
	if (low !== null) {
		captions.push({
			key: 'quietest month',
			text: `${turnsIn(low)}. Even conductors rest.`,
			from: 4,
			to: 8,
			strong: false,
		});
	}
	const percent = rise === null ? 0 : Math.round((ratio(rise) - 1) * 100);
	const riseText =
		rise !== null && percent >= 5
			? percent <= 900
				? `${turnsIn(rise)}, up ${percent}% on ${MONTHS[rise - 1]}.`
				: `${turnsIn(rise)}, up from ${count(at(rise - 1))} in ${MONTHS[rise - 1]}.`
			: `${turnsIn(high)}, your loudest month.`;
	captions.push({
		key: 'biggest rise',
		text: riseText,
		from: low === null ? 4 : 8.3,
		to: 99,
		strong: true,
	});

	return {
		title: 'YOUR YEAR',
		year: String(stats.year),
		labels: MONTHS.map((m) => m[0]),
		values: stats.months.map((v, m) => (all.includes(m) ? v : null)),
		high,
		low,
		captions,
	};
}

/** The fallback for a short season: the year folded into one week. */
function weekStaff(stats: SeasonReviewStats): SeasonStaff {
	const high = stats.weekdays.indexOf(Math.max(...stats.weekdays));
	const turnsOn = stats.weekdays[high];
	const share = Math.round((turnsOn / stats.turns) * 100);
	return {
		title: 'YOUR WEEK',
		year: String(stats.year),
		labels: WEEKDAYS.map((d) => d.slice(0, 3).toUpperCase()),
		values: stats.weekdays.map((v) => (v > 0 ? v : null)),
		high,
		low: null,
		captions: [
			{
				key: 'loudest weekday',
				text: `${WEEKDAYS[high]}s were the loudest: ${count(turnsOn)} ${plural(turnsOn, 'turn')}.`,
				from: 4,
				to: 8,
				strong: true,
			},
			{
				key: 'weekday share',
				text: `${share}% of your season fell on a ${WEEKDAYS[high]}.`,
				from: 8.3,
				to: 99,
				strong: false,
			},
		],
	};
}

// ---------- the plan ----------

/** Cast the film. The caller has checked `hasSeasonFilm(stats)`. */
export function planSeasonReview(stats: SeasonReviewStats): SeasonReviewPlan {
	const seed = [...`${stats.name ?? ''}${stats.turns}${stats.year}`].reduce(
		(hash, ch) => (hash * 31 + (ch.codePointAt(0) ?? 0)) % 100_003,
		7
	);
	const roll = (k: number) => seasonHash(seed * 0.618 + k * 7.31);
	const hour = stats.peakHour ?? { hour: 9, turns: 0 };
	const busiest = stats.busiestDay ?? { date: stats.throughDay, turns: stats.turns };

	// Figures below are handed out once: a number seen in one act is not repeated in the next.
	const used = new Set<string>();

	// ----- climax -----
	const { autoRun } = stats;
	const streak: SeasonFigure = {
		key: 'longest streak',
		label: 'NIGHT AFTER NIGHT',
		value: stats.longestStreak,
		unit: 'days in a row',
	};
	const perDay = Math.round(stats.turns / Math.max(1, stats.activeDays));
	let climax: SeasonClimax;
	if (autoRun.tasks > 0 && autoRun.longestHours > 0) {
		const long = autoRun.longestHours >= 1;
		climax = {
			kind: 'auto-run',
			first: {
				key: 'autorun tasks',
				label: 'THE ORCHESTRA PLAYED ON',
				value: autoRun.tasks,
				unit: `Auto Run ${plural(autoRun.tasks, 'task')}, with no one at the podium`,
			},
			aside: { key: 'autorun runs', value: autoRun.runs, unit: plural(autoRun.runs, 'run') },
			second: {
				key: 'longest run',
				label: 'YOUR LONGEST SOLO',
				value: long
					? Math.round(autoRun.longestHours * 10) / 10
					: Math.max(1, Math.round(autoRun.longestHours * 60)),
				unit: long ? 'hours' : 'min',
				note: `${durationWords(autoRun.longestHours)}, start to finish`,
				decimals: long ? 1 : 0,
			},
			days: autoRun.longestHours >= 24 ? autoRun.longestHours / 24 : 0,
		};
	} else {
		const streaked = stats.longestStreak >= 3;
		if (streaked) used.add('longest streak');
		used.add('turns a day');
		climax = {
			kind: 'nightly',
			first: {
				key: 'turns a day',
				label: 'YOUR TEMPO',
				value: perDay,
				unit: `${plural(perDay, 'turn')} on every day you conducted`,
			},
			second: streaked
				? { ...streak, note: 'your longest run without a dark day' }
				: {
						key: 'days conducted',
						label: 'NIGHT AFTER NIGHT',
						value: stats.activeDays,
						unit: 'days',
						note: 'with you on the podium',
					},
			days: streaked ? stats.longestStreak : stats.activeDays,
		};
	}

	// ----- fortissimo: the loudest day, then the loudest month -----
	const { all: monthsPlayed } = playedMonths(stats);
	const activeMonths = monthsPlayed.filter((m) => stats.months[m] > 0);
	const highMonth = stats.months.indexOf(Math.max(...stats.months));
	const minutesPerTurn = 1440 / busiest.turns;
	const day: SeasonFigure = {
		key: 'busiest day',
		label: dayLabel(busiest.date),
		value: busiest.turns,
		unit: `${plural(busiest.turns, 'turn')} in one day`,
		// "One every 180 minutes" is not a boast.
		note:
			minutesPerTurn <= 20
				? `one every ${minutesPerTurn.toFixed(1)} minutes, around the clock`
				: undefined,
	};
	let second: SeasonFigure;
	if (activeMonths.length >= 2) {
		const average = stats.turns / monthsPlayed.length;
		const above = Math.round((stats.months[highMonth] / average) * 100 - 100);
		second = {
			key: 'loudest month',
			label: MONTHS[highMonth],
			value: stats.months[highMonth],
			unit: `${plural(stats.months[highMonth], 'turn')} in one month`,
			note: above >= 5 ? `${above}% above your monthly average` : undefined,
		};
	} else {
		used.add('peak hour');
		second = {
			key: 'loudest hour',
			label: formatHourOfDay(hour.hour),
			value: hour.turns,
			unit: `${plural(hour.turns, 'turn')} at your loudest hour`,
		};
	}

	// ----- solo: one short, personal detail -----
	const solos: Array<SeasonFigure & { aside: string }> = [];
	if (stats.shortcuts >= 100) {
		solos.push({
			key: 'shortcuts',
			label: 'MEANWHILE, BACKSTAGE',
			value: stats.shortcuts,
			unit: 'keyboard shortcuts pressed',
			aside: 'Your hands never left the keys.',
		});
	}
	const lateStart = stats.firstDay !== null && stats.firstDay > `${stats.year}-01-20`;
	if (lateStart && stats.firstDay) {
		solos.push({
			key: 'opening night',
			label: 'OPENING NIGHT',
			value: dayLabel(stats.firstDay),
			unit: 'your first turn of the season',
			aside: 'The house has been open ever since.',
		});
	}
	if (!used.has('peak hour')) {
		solos.push({
			key: 'peak hour',
			label: 'THE HOUSE LIGHTS',
			value: formatHourOfDay(hour.hour),
			unit: 'your busiest hour of the day',
			aside:
				hour.hour >= 21 || hour.hour < 5
					? 'The ghost light was yours.'
					: hour.hour < 9
						? 'First to the stage door.'
						: 'Right on cue.',
		});
	}
	if (solos.length === 0) {
		used.add('turns a day');
		solos.push({
			key: 'first day',
			label: 'OPENING NIGHT',
			value: dayLabel(stats.firstDay ?? stats.throughDay),
			unit: 'your first turn of the season',
			aside: 'The house has been open ever since.',
		});
	}
	// A keyboard season tells its own story; otherwise any of them may take the stage.
	const solo =
		stats.shortcuts >= 5000 ? solos[0] : solos[Math.floor(roll(21) * solos.length) % solos.length];
	used.add(solo.key);

	// ----- the toolkit: what they reached for, then how they worked -----
	const { worktreeAgents, remoteAgents, imageAnnotations, nightTurns, weekendTurns } = stats;
	const reached: SeasonFigure[] = [
		{
			key: 'worktree agents',
			label: plural(worktreeAgents, 'worktree agent'),
			value: worktreeAgents,
			unit: 'on a branch of their own',
		},
		{
			key: 'remote agents',
			label: plural(remoteAgents, 'remote agent'),
			value: remoteAgents,
			unit: 'playing on other machines',
		},
		{
			key: 'image annotations',
			label: plural(imageAnnotations, 'image annotation'),
			value: imageAnnotations,
			unit: 'marked up and sent to an agent',
		},
	].filter((tool) => tool.value > 0);
	const habits: SeasonFigure[] = [
		{
			key: 'night turns',
			label: `${plural(nightTurns, 'turn')} after dark`,
			value: nightTurns,
			unit: 'between 10 PM and 5 AM',
		},
		{
			key: 'weekend turns',
			label: `weekend ${plural(weekendTurns, 'turn')}`,
			value: weekendTurns,
			unit: 'Saturdays and Sundays',
		},
		{
			key: 'longest streak',
			label: 'days in a row',
			value: stats.longestStreak >= 3 ? stats.longestStreak : 0,
			unit: 'your longest run of shows',
		},
		{
			key: 'turns a day',
			label: `${plural(perDay, 'turn')} a day`,
			value: perDay,
			unit: 'on the days you conducted',
		},
		{
			key: 'peak hour',
			label: `${plural(hour.turns, 'turn')} at ${formatHourOfDay(hour.hour)}`,
			value: hour.turns,
			unit: 'your busiest hour of the day',
		},
	]
		.filter((habit) => habit.value > 0 && !used.has(habit.key))
		.map((habit, i) => ({ habit, order: roll(31 + i) }))
		.sort((a, b) => a.order - b.order)
		.map(({ habit }) => habit);
	// Always at least one, so a week-old season still has something on the bench.
	const chairs = Object.values(stats.providers).filter((turns) => turns > 0).length;
	const weekdaysPlayed = stats.weekdays.filter((turns) => turns > 0).length;
	const basics: SeasonFigure[] = [
		{
			key: 'providers',
			label: `${plural(chairs, 'chair')} filled`,
			value: chairs,
			unit: 'one for each provider you conducted',
		},
		{
			key: 'weekdays played',
			label: `${plural(weekdaysPlayed, 'day')} of the week`,
			value: weekdaysPlayed,
			unit: 'with the lights on',
		},
	];
	const chosen = [...reached, ...habits];
	const tools = (chosen.length >= 2 ? chosen : [...chosen, ...basics]).slice(0, 3);

	const persona = PERSONAS.find((p) => p.when(stats)) ?? PERSONAS[PERSONAS.length - 1];

	return {
		seed,
		year: stats.year,
		billing: { conductedBy: stats.name ?? 'you', address: stats.name ?? 'Maestro' },
		arrivals: [
			{
				key: 'agents',
				label: '',
				value: stats.agents,
				unit: `${plural(stats.agents, 'agent')} walked in`,
			},
			{
				key: 'projects',
				label: '',
				value: stats.projects,
				unit: `${plural(stats.projects, 'project')} on the bill`,
			},
		].filter((figure) => figure.value > 0),
		headline: [
			{ key: 'turns', label: '', value: stats.turns, unit: 'turns conducted' },
			{
				key: 'agent-hours',
				label: '',
				value: Math.max(1, Math.round(stats.agentHours)),
				unit: plural(Math.max(1, Math.round(stats.agentHours)), 'agent-hour'),
			},
			{ key: 'days', label: '', value: stats.activeDays, unit: 'days on the podium' },
		],
		cast: castPlayers(stats),
		loud: { day, second },
		solo,
		staff: monthStaff(stats) ?? weekStaff(stats),
		tools,
		climax,
		persona: { id: persona.id, title: persona.title, lines: persona.lines },
	};
}
