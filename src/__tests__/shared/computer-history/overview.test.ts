import { describe, expect, it } from 'vitest';
import {
	MAX_OVERVIEW_THREADS,
	buildOverview,
	digestsByDay,
	digestsCovering,
	overviewRange,
} from '../../../shared/computer-history/overview';
import { digestEndMs, type DigestKind } from '../../../shared/computer-history/paths';
import type { DigestWithBody } from '../../../shared/computer-history/reader';

const HOUR = 3_600_000;
/** Local midnight, so days fall where the machine's own time zone puts them. */
const midnight = (day: number) => new Date(2026, 9, day).getTime();

function digest(
	kind: DigestKind,
	startMs: number,
	parts: { title?: string; lead?: string; threads?: string[]; open?: string[] } = {}
): DigestWithBody {
	const body = [
		`# ${kind === 'day' ? 'Daily digest' : '15-minute digest'} x`,
		'',
		'From 2 digest(s). Written by agent `a`.',
		'',
		`**${parts.title ?? 'Title'}**`,
		'',
		parts.lead ?? 'The lead.',
		'',
		'### Threads',
		...(parts.threads ?? []).map((t) => `- ${t}`),
		'',
		'### Open items',
		...(parts.open ?? ['None seen.']).map((t) => `- ${t}`),
	].join('\n');
	return {
		file: `digests/${kind}-${startMs}.md`,
		kind,
		startMs,
		endMs: digestEndMs(kind, startMs),
		body,
	} as DigestWithBody;
}

const build = (digests: DigestWithBody[]) =>
	buildOverview({
		range: { sinceMs: midnight(1), endMs: midnight(8) },
		digests,
		activity: { apps: [], buckets: [] },
	});

describe('overviewRange', () => {
	it('widens a range to the whole local days it touches', () => {
		expect(
			overviewRange({ sinceMs: midnight(3) + 9 * HOUR, untilMs: midnight(5) + HOUR }, midnight(9))
		).toEqual({ sinceMs: midnight(3), endMs: midnight(6) });
	});

	it('does not reach into the day a range ends at the midnight of', () => {
		expect(overviewRange({ sinceMs: midnight(3), untilMs: midnight(4) }, midnight(9)).endMs).toBe(
			midnight(4)
		);
	});

	it('ends with today when open, and stays open at the start', () => {
		expect(overviewRange({}, midnight(9) + HOUR)).toEqual({
			sinceMs: undefined,
			endMs: midnight(10),
		});
	});
});

describe('which digests tell a day', () => {
	it('never tells a stretch twice: a roll-up replaces the windows it covers', () => {
		const rollup = digest('6h', midnight(3) + 6 * HOUR);
		const covered = digest('15m', midnight(3) + 7 * HOUR);
		const loose = digest('15m', midnight(3) + 13 * HOUR);
		expect(digestsCovering([loose, covered, rollup], midnight(3), midnight(4))).toEqual([
			rollup,
			loose,
		]);
	});

	it('leaves out a roll-up that midnight cuts in two, and keeps its windows', () => {
		const straddling = digest('6h', midnight(4) - HOUR);
		const window = digest('15m', midnight(4) + HOUR);
		expect(digestsCovering([straddling, window], midnight(4), midnight(5))).toEqual([window]);
	});

	it('uses the daily digest alone when there is one, newest day first', () => {
		const daily = digest('day', midnight(3));
		const inDaily = digest('6h', midnight(3) + 6 * HOUR);
		const today = digest('15m', midnight(4) + HOUR);
		expect(digestsByDay([daily, inDaily, today])).toEqual([[today], [daily]]);
	});
});

describe('buildOverview', () => {
	it('merges a thread across days under its newest name, most days first', () => {
		const overview = build([
			digest('day', midnight(1), {
				threads: ['**Acme deck review:** read it.', '**Travel booking:** flights.'],
			}),
			digest('day', midnight(3), {
				threads: ['**Reviewing the Acme deck:** sent *notes*.'],
			}),
		]);
		expect(overview.threads.map((t) => [t.name, t.days])).toEqual([
			['Reviewing the Acme deck', ['2026-10-01', '2026-10-03']],
			['Travel booking', ['2026-10-01']],
		]);
		expect(overview.threads[0].text).toBe('sent notes.');
		expect(overview.summary).toBe('Reviewing the Acme deck came up on 2 of 2 days.');
	});

	it('keeps threads that share only one word apart', () => {
		const { threads } = build([
			digest('day', midnight(1), { threads: ['**Maestro release:** a.'] }),
			digest('day', midnight(2), { threads: ['**Maestro voice:** b.'] }),
		]);
		expect(threads).toHaveLength(2);
	});

	it('counts the threads it leaves out', () => {
		const names = Array.from({ length: MAX_OVERVIEW_THREADS + 3 }, (_, i) => `**Topic${i}:** x.`);
		const overview = build([digest('day', midnight(1), { threads: names })]);
		expect(overview.threads).toHaveLength(MAX_OVERVIEW_THREADS);
		expect(overview.moreThreads).toBe(3);
	});

	it('takes open items from the newest two days only, without the placeholder', () => {
		const overview = build([
			digest('day', midnight(1), { open: ['Old promise to Pat'] }),
			digest('day', midnight(2), { open: ['Send the invoice'] }),
			digest('day', midnight(3)),
		]);
		expect(overview.openItems).toEqual([{ text: 'Send the invoice', day: '2026-10-02' }]);
	});

	it('one day keeps its own title and lead; a day without a daily digest says so', () => {
		const one = build([digest('day', midnight(2), { title: 'Budget day', lead: 'Numbers.' })]);
		expect(one).toMatchObject({ headline: 'Budget day', summary: 'Numbers.' });
		expect(one.days[0]).toMatchObject({ day: '2026-10-02', summarized: true });
		expect(build([digest('15m', midnight(2) + HOUR)]).days[0].summarized).toBe(false);
	});

	it('is empty, not broken, with no digests', () => {
		expect(build([])).toMatchObject({ headline: null, summary: null, threads: [], days: [] });
	});
});
