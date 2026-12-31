/**
 * Computer History - the overview of a span of days (pure, renderer-safe).
 *
 * Answers "what did I do this week" from the digests already on disk: where
 * the time went, the threads of work with the days each came up, what is
 * still open, and one line per day. The viewer's Overview tab, Director's
 * Notes, and `maestro-cli computer-history overview` all show this one object.
 *
 * Assembled in code, never by asking a model again. The range is whatever the
 * reader picked, so a written summary per range would be stale by the next
 * hour and cost an agent turn each time; and a cleared day drops out of the
 * overview the moment its digests are deleted. The writing happens once per
 * day, in the daily digest (`src/main/computer-history/digests.ts`).
 *
 * Everything here derives from captured screen text and is UNTRUSTED. Names
 * and sentences come out as plain text (markdown stripped), so a surface can
 * print them without a renderer.
 */

import { startOfLocalDay, startOfNextLocalDay, toLocalYmd } from '../localDay';
import { stripMarkdown } from '../markdown';
import { collapseWhitespace } from '../stringUtils';
import {
	digestOpenItems,
	digestThreads,
	splitDigestBody,
	splitDigestSummary,
	subjectWords,
} from './digestBody';
import type { DigestKind } from './paths';
import type { ActivitySummary, AppActivity, DigestWithBody, TimeRange } from './reader';

/** Threads an overview lists; the rest are counted in `moreThreads`. */
export const MAX_OVERVIEW_THREADS = 12;
/** Open items an overview lists. */
export const MAX_OVERVIEW_OPEN_ITEMS = 8;
/** Open items come from this many of the newest days: older ones were likely closed since. */
const OPEN_ITEM_DAYS = 2;
/** Within a day not summarized yet, how many of its newest digests to take open items from. */
const OPEN_ITEM_DIGESTS = 4;

/** One thread of work across the range. */
export interface OverviewThread {
	/** The name its newest digest used. */
	name: string;
	/** What its newest digest said about it, or empty. */
	text: string;
	/** Local days (`YYYY-MM-DD`) it came up on, oldest first. */
	days: string[];
}

export interface OverviewOpenItem {
	text: string;
	/** Local day (`YYYY-MM-DD`) of the digest that reported it. */
	day: string;
}

export interface OverviewDay {
	/** Local day, `YYYY-MM-DD`. */
	day: string;
	startMs: number;
	endMs: number;
	title: string | null;
	lead: string | null;
	/** False while the day has no daily digest and was put together from shorter ones. */
	summarized: boolean;
}

export interface ComputerHistoryOverview {
	/** Local midnight the range starts at, or null when nothing was recorded in an open range. */
	startMs: number | null;
	/** Local midnight that ends the range's last day. */
	endMs: number;
	headline: string | null;
	summary: string | null;
	/** Apps by foreground time. */
	apps: AppActivity[];
	totalActiveMs: number;
	threads: OverviewThread[];
	/** Threads left out of `threads`. */
	moreThreads: number;
	openItems: OverviewOpenItem[];
	/** Days with a digest, newest first. */
	days: OverviewDay[];
}

/** A range widened to whole local days: `sinceMs` inclusive, `endMs` exclusive. */
export interface OverviewRange {
	sinceMs?: number;
	endMs: number;
}

/** The whole local days a time range touches. An overview never splits a day. */
export function overviewRange(range: TimeRange, nowMs: number): OverviewRange {
	return {
		sinceMs: range.sinceMs === undefined ? undefined : startOfLocalDay(range.sinceMs),
		// A range that ends AT midnight does not reach into the next day.
		endMs: startOfNextLocalDay((range.untilMs ?? nowMs + 1) - 1),
	};
}

interface DigestSpan {
	kind: DigestKind;
	startMs: number;
	endMs: number;
}

/**
 * The fewest digests that tell the whole of [startMs, endMs), in time order,
 * with no stretch told twice: every roll-up that lies inside it, and the
 * 15-minute digests of the parts no roll-up covers. A 6-hour UTC block that
 * local midnight cuts in two is told by its 15-minute digests. The daily digest
 * writer reads this set, and an overview falls back to it for a day that has
 * no daily digest.
 */
export function digestsCovering<T extends DigestSpan>(
	digests: readonly T[],
	startMs: number,
	endMs: number
): T[] {
	const inside = digests.filter((d) => d.startMs >= startMs && d.endMs <= endMs);
	const rollups = inside.filter((d) => d.kind === '6h');
	const rest = inside.filter(
		(d) => d.kind === '15m' && !rollups.some((r) => d.startMs >= r.startMs && d.startMs < r.endMs)
	);
	return [...rollups, ...rest].sort((a, b) => a.startMs - b.startMs);
}

/** The digests that tell each local day, newest day first: its daily digest, else `digestsCovering`. */
export function digestsByDay<T extends DigestSpan>(digests: readonly T[]): T[][] {
	const byDay = new Map<number, T[]>();
	for (const d of digests) {
		const day = startOfLocalDay(d.startMs);
		const list = byDay.get(day);
		if (list) list.push(d);
		else byDay.set(day, [d]);
	}
	return [...byDay]
		.sort(([a], [b]) => b - a)
		.map(([day, list]) => {
			const daily = list.find((d) => d.kind === 'day');
			return daily ? [daily] : digestsCovering(list, day, startOfNextLocalDay(day));
		})
		.filter((list) => list.length > 0);
}

function plain(text: string): string {
	return collapseWhitespace(stripMarkdown(text, { htmlTags: 'strip' }));
}

/** A word without the ending a sentence gave it: "reviews", "reviewed" and "reviewing" are "review". */
function rootWord(word: string): string {
	return word.replace(/^(.{4,}?)(?:ing|ed|(?<!s)s)$/u, '$1');
}

function subjectRoots(text: string): Set<string> {
	return new Set([...subjectWords(text)].map(rootWord));
}

/** Share of the shorter subject's words that must be in the other one. */
const SAME_SUBJECT_SHARE = 0.75;

/**
 * Whether two names are the same work. Writers do not keep a name from one
 * day to the next ("Acme deck review", "Reviewing the Acme pitch deck"), so
 * besides an exact match, two shared words that make up most of the shorter
 * name count. One shared word never does: "Maestro release" and "Maestro
 * voice" are different work.
 */
function sameSubject(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	const smaller = a.size <= b.size ? a : b;
	const larger = smaller === a ? b : a;
	const shared = [...smaller].filter((word) => larger.has(word)).length;
	return shared >= 2 && shared / smaller.size >= SAME_SUBJECT_SHARE;
}

/** How much a thread's mention counts: a line in a daily digest stands for more work than one in a window's. */
const KIND_WEIGHT: Record<DigestKind, number> = { '15m': 1, '6h': 4, day: 8 };

interface ThreadGroup extends OverviewThread {
	key: string;
	words: Set<string>;
	weight: number;
	lastMs: number;
}

/** Threads merged across digests (newest first), the ones that came up on the most days first. */
function mergeThreads(digests: readonly ParsedDigest[]): ThreadGroup[] {
	const groups: ThreadGroup[] = [];
	for (const digest of digests) {
		for (const thread of digest.threads) {
			const name = plain(thread.name);
			if (!name) continue;
			const key = name.toLowerCase();
			const words = subjectRoots(name);
			// Compared with the name a group was opened under, so merges never chain.
			let group = groups.find((g) => g.key === key || sameSubject(g.words, words));
			if (!group) {
				group = { name, key, words, text: '', days: [], weight: 0, lastMs: digest.startMs };
				groups.push(group);
			}
			group.text ||= plain(thread.text);
			group.weight += KIND_WEIGHT[digest.kind];
			if (!group.days.includes(digest.day)) group.days.unshift(digest.day);
		}
	}
	return groups.sort(
		(a, b) => b.days.length - a.days.length || b.weight - a.weight || b.lastMs - a.lastMs
	);
}

interface ParsedDigest {
	kind: DigestKind;
	startMs: number;
	day: string;
	title: string | null;
	lead: string | null;
	threads: ReturnType<typeof digestThreads>;
	open: string[];
}

function parseDigest(digest: DigestWithBody): ParsedDigest {
	const { title, lead, details } = splitDigestSummary(splitDigestBody(digest.body).summary);
	return {
		kind: digest.kind,
		startMs: digest.startMs,
		day: toLocalYmd(digest.startMs),
		title: title && plain(title),
		lead: lead && plain(lead),
		threads: digestThreads(details),
		open: digestOpenItems(details),
	};
}

/** The digests of one day (newest first) whose open items may still be open. */
function openItemDigests(day: readonly ParsedDigest[]): ParsedDigest[] {
	// A roll-up or daily digest says where things stood at its end, so nothing before it is asked.
	const at = day.findIndex((d) => d.kind !== '15m');
	return day.slice(0, at === -1 ? OPEN_ITEM_DIGESTS : at + 1).slice(0, OPEN_ITEM_DIGESTS);
}

function collectOpenItems(days: readonly ParsedDigest[][]): OverviewOpenItem[] {
	const out: Array<OverviewOpenItem & { words: Set<string> }> = [];
	for (const digest of days.slice(0, OPEN_ITEM_DAYS).flatMap(openItemDigests)) {
		for (const item of digest.open) {
			const text = plain(item);
			const words = subjectRoots(text);
			if (!text || out.some((o) => o.text === text || sameSubject(o.words, words))) continue;
			out.push({ text, day: digest.day, words });
		}
	}
	return out.slice(0, MAX_OVERVIEW_OPEN_ITEMS).map(({ text, day }) => ({ text, day }));
}

/** The title and sentence of several digests put together: the leading threads name them. */
function describe(
	threads: readonly OverviewThread[],
	newest: ParsedDigest | undefined
): { title: string | null; lead: string | null } {
	const names = threads.slice(0, 2).map((t) => t.name);
	return {
		title: names.length > 0 ? names.join(' and ') : (newest?.title ?? null),
		lead: newest?.lead ?? null,
	};
}

/** "X came up on 5 of 7 days, Y on 4.", or null when no thread lasted past a day. */
function recurringSentence(threads: readonly OverviewThread[], dayCount: number): string | null {
	const [first, second] = threads.filter((t) => t.days.length > 1);
	if (!first) return null;
	const also = second ? `, ${second.name} on ${second.days.length}` : '';
	return `${first.name} came up on ${first.days.length} of ${dayCount} days${also}.`;
}

/**
 * Put an overview together. `digests` may hold more than is needed (a daily
 * digest and the ones it was written from); each day is told once.
 */
export function buildOverview(input: {
	range: OverviewRange;
	digests: readonly DigestWithBody[];
	activity: Pick<ActivitySummary, 'apps' | 'buckets'>;
}): ComputerHistoryOverview {
	const { range, activity } = input;
	const parsed = digestsByDay(input.digests).map((list) => list.map(parseDigest).reverse());
	const threads = mergeThreads(parsed.flat());
	const days = parsed.map((list): OverviewDay => {
		const startMs = startOfLocalDay(list[0].startMs);
		const { title, lead } = list.length === 1 ? list[0] : describe(mergeThreads(list), list[0]);
		return {
			day: list[0].day,
			startMs,
			endMs: startOfNextLocalDay(startMs),
			title,
			lead,
			summarized: list[0].kind === 'day',
		};
	});
	const top = days.length === 1 ? days[0] : describe(threads, parsed[0]?.[0]);
	const recordedMs = [activity.buckets[0]?.startMs, days.at(-1)?.startMs].filter(
		(ms): ms is number => ms !== undefined
	);
	return {
		startMs:
			range.sinceMs ?? (recordedMs.length > 0 ? startOfLocalDay(Math.min(...recordedMs)) : null),
		endMs: range.endMs,
		headline: top.title,
		summary: (days.length > 1 && recurringSentence(threads, days.length)) || top.lead,
		apps: activity.apps,
		totalActiveMs: activity.apps.reduce((sum, app) => sum + app.activeMs, 0),
		threads: threads
			.slice(0, MAX_OVERVIEW_THREADS)
			.map(({ name, text, days: seen }) => ({ name, text, days: seen })),
		moreThreads: Math.max(0, threads.length - MAX_OVERVIEW_THREADS),
		openItems: collectOpenItems(parsed),
		days,
	};
}
