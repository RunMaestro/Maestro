/**
 * Computer History viewer - pure model (no React, no IPC).
 *
 * Turns what the service returns (a flat event list, per-window activity
 * buckets, digests) into what the viewer draws: the story (15-minute windows
 * under their 6-hour blocks, each with its digest), visits (a run of events
 * in one app and window), histogram bars sized to the strip's width, and the
 * range presets.
 */

import type { ActivityBucket, DigestWithBody } from '../../../shared/computer-history/reader';
import type { StoredEvent, StoredEventKind } from '../../../shared/computer-history/types';
import { ROLLUP_MS, SEGMENT_MS, rollupBlockStartMs } from '../../../shared/computer-history/paths';
import { DURATION_MS } from '../../../shared/duration';
import {
	addLocalDays,
	parseLocalYmd,
	startOfLocalDay,
	startOfNextLocalDay,
	toLocalYmd,
} from '../../../shared/localDay';

// ---------------------------------------------------------------------------
// Ranges
// ---------------------------------------------------------------------------

export type RangeId = '1h' | 'today' | '24h' | '7d' | '30d';

export const RANGE_OPTIONS: ReadonlyArray<{ value: RangeId; label: string; title: string }> = [
	{ value: '1h', label: '1h', title: 'The last hour' },
	{ value: 'today', label: 'Today', title: 'Since local midnight' },
	{ value: '24h', label: '24h', title: 'The last 24 hours' },
	{ value: '7d', label: '7d', title: 'The last 7 days' },
	{ value: '30d', label: '30d', title: 'The last 30 days' },
];

/** Start of a preset range, ms. Every preset ends now. */
export function rangeStartMs(range: RangeId, nowMs: number): number {
	switch (range) {
		case '1h':
			return nowMs - DURATION_MS.hour;
		case 'today': {
			const d = new Date(nowMs);
			d.setHours(0, 0, 0, 0);
			return d.getTime();
		}
		case '24h':
			return nowMs - DURATION_MS.day;
		case '7d':
			return nowMs - 7 * DURATION_MS.day;
		case '30d':
			return nowMs - 30 * DURATION_MS.day;
	}
}

/** Ranges the Overview offers: it tells whole days, so the rolling hours are left out. */
export type OverviewRangeId = 'today' | '7d' | '30d';

const OVERVIEW_DAYS: Record<OverviewRangeId, number> = { today: 1, '7d': 7, '30d': 30 };

export const OVERVIEW_RANGE_OPTIONS = RANGE_OPTIONS.filter(
	(o): o is { value: OverviewRangeId; label: string; title: string } => o.value in OVERVIEW_DAYS
);

/** The Overview's range for the range the viewer is on: a rolling one shows today. */
export function overviewRangeId(range: RangeId): OverviewRangeId {
	return range === '7d' || range === '30d' ? range : 'today';
}

/** Local midnight an Overview range starts at; today is its last day. */
export function overviewSinceMs(range: OverviewRangeId, nowMs: number): number {
	return parseLocalYmd(addLocalDays(toLocalYmd(nowMs), 1 - OVERVIEW_DAYS[range]))!.getTime();
}

/** The narrowest range that reaches back to `ms`, for a jump to a past day. */
export function rangeReaching(ms: number, nowMs: number): OverviewRangeId {
	if (ms >= rangeStartMs('today', nowMs)) return 'today';
	return ms >= rangeStartMs('7d', nowMs) ? '7d' : '30d';
}

// ---------------------------------------------------------------------------
// Kind filters
// ---------------------------------------------------------------------------

export type KindFilterId = 'typed' | 'selected' | 'screen' | 'navigation';

export const KIND_FILTERS: ReadonlyArray<{
	id: KindFilterId;
	label: string;
	title: string;
	kinds: readonly StoredEventKind[];
}> = [
	{
		id: 'typed',
		label: 'Typed',
		title: 'Text you typed into fields',
		kinds: ['text.committed'],
	},
	{
		id: 'selected',
		label: 'Selected',
		title: 'Text you selected',
		kinds: ['selection.changed'],
	},
	{
		id: 'screen',
		label: 'Screen text',
		title: 'Snapshots of the text visible in the window',
		kinds: ['content.snapshot'],
	},
	{
		id: 'navigation',
		label: 'Apps & windows',
		title: 'App switches and window changes',
		kinds: ['app.activated', 'window.changed'],
	},
];

/** Stored kinds for a set of active filters, or undefined when all are on. */
export function kindsForFilters(active: ReadonlySet<KindFilterId>): StoredEventKind[] | undefined {
	if (active.size === KIND_FILTERS.length) return undefined;
	return KIND_FILTERS.filter((f) => active.has(f.id)).flatMap((f) => f.kinds);
}

// ---------------------------------------------------------------------------
// Visits
// ---------------------------------------------------------------------------

/** A run of consecutive events in one app and window. */
export interface Visit {
	key: string;
	appId: string;
	appName: string;
	title?: string;
	url?: string;
	startMs: number;
	endMs: number;
	/** Events worth a row (typed, selected, screen text, other windows), in time order. */
	rows: StoredEvent[];
	/** Every event in the visit (for counts). */
	eventCount: number;
}

/** A pause longer than this splits a visit even when the app is unchanged. */
export const VISIT_GAP_MS = 10 * 60_000;

/** Stable identity for an event (dedupes pages that overlap at a boundary). */
export function eventKey(e: StoredEvent): string {
	return `${e.ts}|${e.seq}|${e.app?.id ?? ''}|${e.kind}`;
}

/**
 * Group events (any order) into visits, NEWEST FIRST. A new visit starts on
 * an app change, an app activation, a different window title, or a gap over
 * VISIT_GAP_MS. App activations and a window change that only names the
 * visit's own window are folded into the visit header, not repeated as rows.
 */
export function groupIntoVisits(events: readonly StoredEvent[]): Visit[] {
	const sorted = [...events].sort(
		(a, b) => Date.parse(a.ts) - Date.parse(b.ts) || (a.seq ?? 0) - (b.seq ?? 0)
	);
	const visits: Visit[] = [];
	let cur: Visit | null = null;
	for (const e of sorted) {
		const ms = Date.parse(e.ts);
		const appId = e.app?.id ?? '';
		const title = e.window?.title;
		const startsNew =
			!cur ||
			appId !== cur.appId ||
			e.kind === 'app.activated' ||
			(title !== undefined && cur.title !== undefined && title !== cur.title) ||
			ms - cur.endMs > VISIT_GAP_MS;
		if (startsNew) {
			cur = {
				key: eventKey(e),
				appId,
				appName: e.app?.name || appId || 'Unknown app',
				title,
				url: e.window?.url,
				startMs: ms,
				endMs: ms,
				rows: [],
				eventCount: 0,
			};
			visits.push(cur);
		}
		const visit = cur!;
		visit.eventCount += 1;
		visit.endMs = Math.max(visit.endMs, ms);
		if (visit.title === undefined && title !== undefined) visit.title = title;
		if (visit.url === undefined && e.window?.url) visit.url = e.window.url;
		if (e.kind === 'app.activated') continue;
		if (e.kind === 'window.changed' && (title === undefined || title === visit.title)) continue;
		visit.rows.push(e);
	}
	return visits.reverse();
}

/**
 * Whether a window title only repeats the app's name ("Messages" in
 * Messages), so a header can show the app once.
 */
export function isTitleRedundant(appName: string, title: string | undefined): boolean {
	return !title || title.trim().toLowerCase() === appName.trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Story (15-minute windows under 6-hour blocks)
// ---------------------------------------------------------------------------

/** One app's share of a window or block. */
export interface StoryApp {
	id: string;
	/** Foreground ms (0 for windows indexed before time was tracked). */
	activeMs: number;
	events: number;
}

/** One 15-minute window with activity. */
export interface StoryWindow {
	startMs: number;
	endMs: number;
	events: number;
	activeMs: number;
	/** Heaviest first: foreground time, then events. */
	apps: StoryApp[];
	digest?: DigestWithBody;
}

/** One 6-hour block (the roll-up's span), newest window first. */
export interface StoryBlock {
	startMs: number;
	endMs: number;
	activeMs: number;
	windows: StoryWindow[];
	rollup?: DigestWithBody;
}

export interface StoryInput {
	buckets: readonly ActivityBucket[];
	/** 15-minute digests and roll-ups, any order. */
	digests: readonly DigestWithBody[];
	sinceMs: number;
	untilMs: number;
	/** App ids to keep (a window shows when any of them was active); empty keeps all. */
	apps?: ReadonlySet<string>;
	/** Searching: keep only windows and blocks whose digest matched. */
	matchesOnly?: boolean;
}

function sortApps(apps: Map<string, StoryApp>): StoryApp[] {
	return [...apps.values()].sort(
		(a, b) => b.activeMs - a.activeMs || b.events - a.events || a.id.localeCompare(b.id)
	);
}

/** A window's apps from its bucket, heaviest first. */
function windowApps(bucket: ActivityBucket): StoryApp[] {
	const apps = new Map<string, StoryApp>();
	for (const [id, events] of Object.entries(bucket.apps)) {
		apps.set(id, { id, events, activeMs: bucket.activeMs[id] ?? 0 });
	}
	return sortApps(apps);
}

/** Apps summed across windows, heaviest first. */
export function sumStoryApps(windows: readonly StoryWindow[]): StoryApp[] {
	const apps = new Map<string, StoryApp>();
	for (const w of windows) {
		for (const a of w.apps) {
			const cur = apps.get(a.id) ?? { id: a.id, activeMs: 0, events: 0 };
			cur.activeMs += a.activeMs;
			cur.events += a.events;
			apps.set(a.id, cur);
		}
	}
	return sortApps(apps);
}

/**
 * Fold activity buckets and digests into blocks, NEWEST FIRST, each holding
 * its windows newest first. A window is kept when it overlaps the range and,
 * with an app filter, when one of those apps was active in it. While
 * searching, a window is kept only when its digest matched, and a block when
 * its roll-up matched or a window in it did.
 */
export function buildStory(input: StoryInput): StoryBlock[] {
	const { sinceMs, untilMs, apps, matchesOnly } = input;
	const windowDigests = new Map<number, DigestWithBody>();
	const rollups = new Map<number, DigestWithBody>();
	for (const d of input.digests) {
		// A daily digest belongs to the Overview: the story is told by window and block.
		if (d.kind === '6h') rollups.set(d.startMs, d);
		else if (d.kind === '15m') windowDigests.set(d.startMs, d);
	}
	const blocks = new Map<number, StoryBlock>();
	const blockFor = (startMs: number): StoryBlock => {
		let block = blocks.get(startMs);
		if (!block) {
			block = { startMs, endMs: startMs + ROLLUP_MS, activeMs: 0, windows: [] };
			const rollup = rollups.get(startMs);
			if (rollup) block.rollup = rollup;
			blocks.set(startMs, block);
		}
		return block;
	};
	for (const bucket of input.buckets) {
		const endMs = bucket.startMs + SEGMENT_MS;
		if (endMs <= sinceMs || bucket.startMs >= untilMs) continue;
		if (apps && apps.size > 0 && !Object.keys(bucket.apps).some((id) => apps.has(id))) continue;
		const digest = windowDigests.get(bucket.startMs);
		if (matchesOnly && !digest) continue;
		const windowAppList = windowApps(bucket);
		const window: StoryWindow = {
			startMs: bucket.startMs,
			endMs,
			events: bucket.events,
			activeMs: windowAppList.reduce((sum, a) => sum + a.activeMs, 0),
			apps: windowAppList,
		};
		if (digest) window.digest = digest;
		const block = blockFor(rollupBlockStartMs(bucket.startMs));
		block.windows.push(window);
		block.activeMs += window.activeMs;
	}
	// A matching roll-up stands on its own while searching (its windows may not match).
	if (matchesOnly && !(apps && apps.size > 0)) {
		for (const startMs of rollups.keys()) {
			if (startMs + ROLLUP_MS > sinceMs && startMs < untilMs) blockFor(startMs);
		}
	}
	const out = [...blocks.values()].sort((a, b) => b.startMs - a.startMs);
	for (const block of out) block.windows.sort((a, b) => b.startMs - a.startMs);
	return out;
}

/**
 * The newest `limit` windows of a story, with the blocks that hold them (a
 * block keeps its roll-up even when only some of its windows fit). A block
 * with no windows (a search hit on its roll-up alone) costs nothing.
 */
export function limitStory(
	blocks: readonly StoryBlock[],
	limit: number
): { blocks: StoryBlock[]; hidden: number } {
	const out: StoryBlock[] = [];
	let left = limit;
	let hidden = 0;
	for (const block of blocks) {
		if (left <= 0) {
			hidden += block.windows.length;
			continue;
		}
		const windows = block.windows.slice(0, left);
		hidden += block.windows.length - windows.length;
		left -= windows.length;
		out.push(windows.length === block.windows.length ? block : { ...block, windows });
	}
	return { blocks: out, hidden };
}

/** What a window's app and window-change events say about it. */
export interface WindowPlaces {
	/** Distinct app + title pairs, in the order first seen. */
	windows: Array<{ appName: string; title: string }>;
	/** Distinct URL hosts, in the order first seen. */
	hosts: string[];
}

/** Distinct windows and sites in a list of events (any order), oldest first. */
export function summarizeWindowPlaces(events: readonly StoredEvent[]): WindowPlaces {
	const sorted = [...events].sort(
		(a, b) => Date.parse(a.ts) - Date.parse(b.ts) || (a.seq ?? 0) - (b.seq ?? 0)
	);
	const seenWindows = new Set<string>();
	const seenHosts = new Set<string>();
	const out: WindowPlaces = { windows: [], hosts: [] };
	for (const e of sorted) {
		const appName = e.app?.name || e.app?.id || 'Unknown app';
		const title = e.window?.title?.trim();
		if (title && !isTitleRedundant(appName, title)) {
			const key = `${appName}\u0000${title}`;
			if (!seenWindows.has(key)) {
				seenWindows.add(key);
				out.windows.push({ appName, title });
			}
		}
		const host = urlHostLabel(e.window?.url);
		if (host && !seenHosts.has(host)) {
			seenHosts.add(host);
			out.hosts.push(host);
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/** "Today", "Yesterday", or "Sat, Oct 3" (local). */
export function dayLabel(ms: number, nowMs: number): string {
	const day = new Date(ms);
	day.setHours(0, 0, 0, 0);
	const today = new Date(nowMs);
	today.setHours(0, 0, 0, 0);
	const diffDays = Math.round((today.getTime() - day.getTime()) / DURATION_MS.day);
	if (diffDays === 0) return 'Today';
	if (diffDays === 1) return 'Yesterday';
	return day.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

/** A span as a label: a whole local day by its name alone, anything else with its times. */
export function spanLabel(startMs: number, endMs: number, nowMs: number): string {
	const day = dayLabel(startMs, nowMs);
	const wholeDay = startMs === startOfLocalDay(startMs) && endMs === startOfNextLocalDay(startMs);
	return wholeDay ? day : `${day} ${clockLabel(startMs)} - ${clockLabel(endMs)}`;
}

/** Local day key, for inserting day separators. */
export function localDayKey(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** "10:42" local clock time. */
export function clockLabel(ms: number): string {
	return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

/** Host of a URL for display, or undefined. Never a link: the URL is untrusted. */
export function urlHostLabel(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		return new URL(url).hostname || undefined;
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// Histogram
// ---------------------------------------------------------------------------

/** Bar widths the strip can use, smallest first. */
const BAR_STEPS_MS = [
	SEGMENT_MS,
	30 * 60_000,
	DURATION_MS.hour,
	2 * DURATION_MS.hour,
	3 * DURATION_MS.hour,
	6 * DURATION_MS.hour,
	12 * DURATION_MS.hour,
	DURATION_MS.day,
];

/** Narrowest bar step that keeps every bar at least `minBarPx` wide. */
export function chooseBarStepMs(spanMs: number, widthPx: number, minBarPx = 4): number {
	const maxBars = Math.max(1, Math.floor(widthPx / minBarPx));
	return BAR_STEPS_MS.find((step) => spanMs / step <= maxBars) ?? BAR_STEPS_MS.at(-1)!;
}

export interface HistogramBar {
	startMs: number;
	endMs: number;
	events: number;
	/** Per-app weight (foreground ms, or events when no time was recorded). */
	byApp: Record<string, number>;
	total: number;
	/** True when the weights are foreground ms (false: event counts scaled). */
	timed: boolean;
}

/**
 * Fold 15-minute buckets into bars of `stepMs`, aligned to LOCAL time (so a
 * 1-day bar is a calendar day here, not a UTC day). Weight is foreground
 * time, falling back to event count for buckets recorded before time was
 * indexed, so old history still draws.
 */
export function buildHistogram(
	buckets: readonly ActivityBucket[],
	stepMs: number,
	sinceMs: number,
	untilMs: number
): HistogramBar[] {
	const tzOffsetMs = new Date(sinceMs).getTimezoneOffset() * 60_000;
	const align = (ms: number) => Math.floor((ms - tzOffsetMs) / stepMs) * stepMs + tzOffsetMs;
	const bars = new Map<number, HistogramBar>();
	for (let t = align(sinceMs); t < untilMs; t += stepMs) {
		bars.set(t, { startMs: t, endMs: t + stepMs, events: 0, byApp: {}, total: 0, timed: false });
	}
	for (const b of buckets) {
		const bar = bars.get(align(b.startMs));
		if (!bar) continue;
		bar.events += b.events;
		const timed = Object.values(b.activeMs).some((ms) => ms > 0);
		if (timed) bar.timed = true;
		for (const [id, n] of Object.entries(b.apps)) {
			const w = timed ? (b.activeMs[id] ?? 0) : n * 1000;
			bar.byApp[id] = (bar.byApp[id] ?? 0) + w;
			bar.total += w;
		}
	}
	return [...bars.values()];
}
