/**
 * The bars of a `DayBarTimeline`: rows put on the local day they started, over
 * every day of the range, idle days included.
 */

import { localDaysBetween } from '../../../shared/daySeries';
import { toLocalYmd } from '../../../shared/localDay';
import type { StatsTimeRange } from '../../../shared/stats-types';
import { usageReadWindow } from '../../../shared/usageDashboardReads';
import type { DayBarEntry, DayBarSegment } from './DayBarTimeline';

interface DayBarsOptions<Row, Day> {
	timeRange: StatsTimeRange;
	/** Epoch ms that puts a row on its day. */
	at: (row: Row) => number;
	/** The counts of a day with no rows. */
	emptyDay: () => Day;
	/** Add one row to its day's counts. */
	add: (day: Day, row: Row) => void;
	/** The day's stack, bottom-up. */
	segments: (day: Day) => DayBarSegment[];
	now?: number;
}

/** One entry per day of the range. No rows at all is no bars. */
export function buildDayBars<Row, Day extends object>(
	rows: readonly Row[],
	{ timeRange, at, emptyDay, add, segments, now = Date.now() }: DayBarsOptions<Row, Day>
): Array<DayBarEntry & Day> {
	if (rows.length === 0) return [];
	const byDay = new Map<string, Day>();
	let earliest = Infinity;
	for (const row of rows) {
		const ms = at(row);
		earliest = Math.min(earliest, ms);
		const date = toLocalYmd(ms);
		const day = byDay.get(date) ?? emptyDay();
		add(day, row);
		byDay.set(date, day);
	}
	const window = usageReadWindow(timeRange, toLocalYmd(earliest), now);
	return localDaysBetween(window.startYmd, window.endYmd).map((date) => {
		const day = byDay.get(date) ?? emptyDay();
		return { date, ...day, segments: segments(day) };
	});
}
