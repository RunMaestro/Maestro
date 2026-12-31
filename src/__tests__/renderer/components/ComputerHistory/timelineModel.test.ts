import { describe, expect, it } from 'vitest';
import {
	KIND_FILTERS,
	VISIT_GAP_MS,
	buildHistogram,
	buildStory,
	chooseBarStepMs,
	eventKey,
	groupIntoVisits,
	isTitleRedundant,
	kindsForFilters,
	limitStory,
	overviewRangeId,
	overviewSinceMs,
	rangeReaching,
	rangeStartMs,
	spanLabel,
	sumStoryApps,
	summarizeWindowPlaces,
	urlHostLabel,
	type KindFilterId,
} from '../../../../renderer/components/ComputerHistory/timelineModel';
import type { ActivityBucket, DigestWithBody } from '../../../../shared/computer-history/reader';
import { ROLLUP_MS, SEGMENT_MS } from '../../../../shared/computer-history/paths';
import type { StoredEvent } from '../../../../shared/computer-history/types';

const T0 = Date.parse('2026-10-03T14:15:00.000Z');
const slack = { id: 'com.tinyspeck.slackmacgap', name: 'Slack', pid: 1 };
const chrome = { id: 'com.google.chrome', name: 'Chrome', pid: 2 };

function ev(seq: number, offsetMs: number, partial: Partial<StoredEvent> = {}): StoredEvent {
	return {
		v: 1,
		seq,
		ts: new Date(T0 + offsetMs).toISOString(),
		kind: 'text.committed',
		app: slack,
		window: { title: 'general' },
		text: `t${seq}`,
		...partial,
	};
}

describe('groupIntoVisits', () => {
	it('groups by app and window, newest first, folding activations into the header', () => {
		const visits = groupIntoVisits([
			ev(0, 0, { kind: 'app.activated', text: undefined }),
			ev(1, 1000),
			ev(2, 2000, { kind: 'window.changed', text: undefined }),
			ev(3, 3000, {
				app: chrome,
				kind: 'app.activated',
				window: { title: 'Docs', url: 'https://docs.example.com/a' },
			}),
			ev(4, 4000, { app: chrome, kind: 'selection.changed', window: { title: 'Docs' } }),
			ev(5, 5000, {
				app: chrome,
				kind: 'window.changed',
				window: { title: 'Mail' },
				text: undefined,
			}),
		]);
		expect(visits.map((v) => `${v.appName}:${v.title}`)).toEqual([
			'Chrome:Mail',
			'Chrome:Docs',
			'Slack:general',
		]);
		const [, docs, general] = visits;
		expect(general.rows.map((r) => r.seq)).toEqual([1]);
		expect(general.eventCount).toBe(3);
		expect(docs.url).toBe('https://docs.example.com/a');
		expect(docs.rows.map((r) => r.kind)).toEqual(['selection.changed']);
	});

	it('splits a long pause in the same window and accepts unsorted input', () => {
		const visits = groupIntoVisits([ev(1, VISIT_GAP_MS + 5000), ev(0, 0)]);
		expect(visits).toHaveLength(2);
		expect(visits[0].startMs).toBe(T0 + VISIT_GAP_MS + 5000);
	});

	it('event keys are unique per event', () => {
		expect(eventKey(ev(0, 0))).not.toBe(eventKey(ev(1, 0)));
	});
});

describe('filters and ranges', () => {
	it('all kind filters on means no kind filter', () => {
		const all = new Set(KIND_FILTERS.map((f) => f.id));
		expect(kindsForFilters(all)).toBeUndefined();
		expect(kindsForFilters(new Set<KindFilterId>(['typed', 'navigation']))).toEqual([
			'text.committed',
			'app.activated',
			'window.changed',
		]);
	});

	it('presets end now; today starts at local midnight', () => {
		const now = T0;
		expect(rangeStartMs('1h', now)).toBe(now - 3_600_000);
		const midnight = new Date(now);
		midnight.setHours(0, 0, 0, 0);
		expect(rangeStartMs('today', now)).toBe(midnight.getTime());
		expect(rangeStartMs('30d', now)).toBe(now - 30 * 86_400_000);
	});

	it('the overview shows whole local days, a rolling range as today', () => {
		expect(overviewRangeId('1h')).toBe('today');
		expect(overviewRangeId('30d')).toBe('30d');
		const now = new Date(2026, 9, 10, 15).getTime();
		expect(overviewSinceMs('today', now)).toBe(new Date(2026, 9, 10).getTime());
		expect(overviewSinceMs('7d', now)).toBe(new Date(2026, 9, 4).getTime());
	});

	it('a jump to any day of an overview lands on a range that reaches it', () => {
		const now = new Date(2026, 9, 31, 0, 5).getTime();
		for (const range of ['today', '7d', '30d'] as const) {
			const oldest = overviewSinceMs(range, now);
			expect(rangeStartMs(rangeReaching(oldest, now), now)).toBeLessThanOrEqual(oldest);
		}
	});

	it('a whole day is named without its midnights', () => {
		const start = new Date(2026, 9, 6).getTime();
		const now = new Date(2026, 9, 10, 15).getTime();
		const whole = spanLabel(start, new Date(2026, 9, 7).getTime(), now);
		expect(whole).not.toContain(' - ');
		expect(spanLabel(start, start + 900_000, now)).toMatch(new RegExp(`^${whole} .+ - .+`));
	});

	it('urlHostLabel never throws', () => {
		expect(urlHostLabel('https://a.example.com/x?y')).toBe('a.example.com');
		expect(urlHostLabel('not a url')).toBeUndefined();
		expect(urlHostLabel(undefined)).toBeUndefined();
	});
});

describe('histogram', () => {
	it('picks the narrowest step that keeps bars wide enough', () => {
		expect(chooseBarStepMs(3_600_000, 800)).toBe(15 * 60_000);
		expect(chooseBarStepMs(30 * 86_400_000, 400)).toBe(12 * 3_600_000);
		expect(chooseBarStepMs(365 * 86_400_000, 100)).toBe(86_400_000);
	});

	it('folds buckets into bars weighted by time, falling back to counts', () => {
		const step = 3_600_000;
		const since = T0;
		const bars = buildHistogram(
			[
				{ startMs: T0, events: 3, apps: { a: 2, b: 1 }, activeMs: { a: 60_000, b: 30_000 } },
				// An old index line: no foreground time recorded.
				{ startMs: T0 + 15 * 60_000, events: 2, apps: { a: 2 }, activeMs: { a: 0 } },
			],
			step,
			since,
			since + 2 * step
		);
		// Bars align to LOCAL hours, so the two buckets may share a bar or not
		// depending on the time zone; totals are the same either way.
		const sum = (pick: (b: (typeof bars)[number]) => number) =>
			bars.reduce((n, b) => n + pick(b), 0);
		expect(sum((b) => b.events)).toBe(5);
		expect(sum((b) => b.byApp.a ?? 0)).toBe(60_000 + 2000);
		expect(sum((b) => b.byApp.b ?? 0)).toBe(30_000);
		expect(bars.find((b) => b.byApp.b)!.timed).toBe(true);
		expect(bars.length).toBeGreaterThanOrEqual(2);
	});
});

describe('isTitleRedundant', () => {
	it('is true for a missing title or one that only repeats the app name', () => {
		expect(isTitleRedundant('Messages', undefined)).toBe(true);
		expect(isTitleRedundant('Messages', ' messages ')).toBe(true);
		expect(isTitleRedundant('Messages', '+1 555 0100')).toBe(false);
	});
});

describe('story', () => {
	// A 6-hour block start (UTC-aligned, like the roll-up scheduler's).
	const BLOCK = Date.parse('2026-10-03T12:00:00.000Z');
	const w = (i: number) => BLOCK + i * SEGMENT_MS;
	function bucket(startMs: number, apps: Record<string, [number, number]>): ActivityBucket {
		const counts: Record<string, number> = {};
		const active: Record<string, number> = {};
		for (const [id, [events, ms]] of Object.entries(apps)) {
			counts[id] = events;
			active[id] = ms;
		}
		return {
			startMs,
			events: Object.values(counts).reduce((a, b) => a + b, 0),
			apps: counts,
			activeMs: active,
		};
	}
	function digest(kind: '15m' | '6h', startMs: number): DigestWithBody {
		return {
			kind,
			file: `digests/${kind}-${startMs}.md`,
			startMs,
			endMs: startMs + (kind === '6h' ? ROLLUP_MS : SEGMENT_MS),
			body: `**${kind} at ${startMs}**`,
		};
	}
	const buckets = [
		bucket(w(0), { [slack.id]: [3, 60_000] }),
		bucket(w(1), { [slack.id]: [1, 30_000], [chrome.id]: [5, 400_000] }),
		// The next block.
		bucket(BLOCK + ROLLUP_MS, { [chrome.id]: [2, 10_000] }),
	];
	const range = { sinceMs: BLOCK - ROLLUP_MS, untilMs: BLOCK + 2 * ROLLUP_MS };

	it('groups windows under their blocks, newest first, with digests attached', () => {
		const story = buildStory({
			...range,
			buckets,
			digests: [digest('15m', w(1)), digest('6h', BLOCK)],
		});
		expect(story.map((b) => b.startMs)).toEqual([BLOCK + ROLLUP_MS, BLOCK]);
		const [, block] = story;
		expect(block.rollup?.kind).toBe('6h');
		expect(block.windows.map((x) => x.startMs)).toEqual([w(1), w(0)]);
		expect(block.windows[0].digest?.startMs).toBe(w(1));
		expect(block.windows[1].digest).toBeUndefined();
		// Apps heaviest first by foreground time; block time sums its windows.
		expect(block.windows[0].apps.map((a) => a.id)).toEqual([chrome.id, slack.id]);
		expect(block.activeMs).toBe(490_000);
	});

	it('keeps only windows where a selected app was active', () => {
		const story = buildStory({ ...range, buckets, digests: [], apps: new Set([slack.id]) });
		expect(story).toHaveLength(1);
		expect(story[0].windows.map((x) => x.startMs)).toEqual([w(1), w(0)]);
	});

	it('keeps only windows overlapping a focused span', () => {
		const story = buildStory({ buckets, digests: [], sinceMs: w(1), untilMs: w(2) });
		expect(story.flatMap((b) => b.windows.map((x) => x.startMs))).toEqual([w(1)]);
	});

	it('while searching, keeps matched windows and a matched roll-up on its own', () => {
		const story = buildStory({
			...range,
			buckets,
			digests: [digest('15m', w(0)), digest('6h', BLOCK + ROLLUP_MS)],
			matchesOnly: true,
		});
		expect(story.map((b) => [b.startMs, b.windows.map((x) => x.startMs)])).toEqual([
			[BLOCK + ROLLUP_MS, []],
			[BLOCK, [w(0)]],
		]);
		expect(story[0].rollup).toBeDefined();
	});

	it('limits to the newest windows and counts the rest', () => {
		const story = buildStory({ ...range, buckets, digests: [] });
		const { blocks, hidden } = limitStory(story, 2);
		expect(blocks.flatMap((b) => b.windows.map((x) => x.startMs))).toEqual([
			BLOCK + ROLLUP_MS,
			w(1),
		]);
		expect(hidden).toBe(1);
	});

	it('sums apps across windows', () => {
		const story = buildStory({ ...range, buckets, digests: [] });
		expect(sumStoryApps(story[1].windows)).toEqual([
			{ id: chrome.id, activeMs: 400_000, events: 5 },
			{ id: slack.id, activeMs: 90_000, events: 4 },
		]);
	});
});

describe('summarizeWindowPlaces', () => {
	it('lists distinct windows and hosts oldest first, skipping titles that repeat the app', () => {
		const places = summarizeWindowPlaces([
			ev(2, 2000, {
				kind: 'window.changed',
				app: chrome,
				window: { title: 'Docs', url: 'https://a.example/x' },
			}),
			ev(1, 1000, { kind: 'app.activated', app: slack, window: { title: 'general' } }),
			ev(3, 3000, {
				kind: 'window.changed',
				app: chrome,
				window: { title: 'Docs', url: 'https://a.example/y' },
			}),
			ev(4, 4000, { kind: 'window.changed', app: chrome, window: { title: 'Chrome' } }),
		]);
		expect(places.windows).toEqual([
			{ appName: 'Slack', title: 'general' },
			{ appName: 'Chrome', title: 'Docs' },
		]);
		expect(places.hosts).toEqual(['a.example']);
	});
});
