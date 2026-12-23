/**
 * Search's time strip, the pure half: bin the hits by calendar day (or week, or
 * month when they span years), and map between a position on the strip and a
 * time. Bins are equal width on screen even when months differ in length, so
 * every mapping goes through the bin index, never through raw milliseconds.
 */

import type { RecallTimelinePoint } from '../../utils/recallSearch';
import { startOfLocalDay } from '../../../shared/localDay';

export type RecallTimelineUnit = 'day' | 'week' | 'month';

export interface RecallTimelineBin {
	/** Inclusive start (local midnight). */
	start: number;
	/** Exclusive end (the next bin's start). */
	end: number;
	user: number;
	agent: number;
	tab: number;
	total: number;
}

export interface RecallTimelineModel {
	unit: RecallTimelineUnit;
	bins: RecallTimelineBin[];
	/** The tallest bin's total, for scaling the bars. */
	max: number;
}

/** A window of time the user picked on the strip (epoch ms, both inclusive). */
export interface RecallTimeWindow {
	since: number;
	until: number;
}

/** The strip always spans at least this many days, so one busy day is not one wide bar. */
export const RECALL_TIMELINE_MIN_DAYS = 14;
/** Past this many days the strip bins by week; past the week limit, by month. */
const DAY_BIN_LIMIT = 120;
const WEEK_BIN_LIMIT = 7 * 120;

/** The boundary after `start` for one bin of `unit`, through the calendar (DST-safe). */
function nextBoundary(start: number, unit: RecallTimelineUnit): number {
	const d = new Date(start);
	if (unit === 'month') d.setMonth(d.getMonth() + 1, 1);
	else d.setDate(d.getDate() + (unit === 'week' ? 7 : 1));
	return d.getTime();
}

/**
 * Bin the points from the oldest one through today. Null when there is nothing
 * to draw.
 */
export function buildRecallTimeline(
	points: readonly RecallTimelinePoint[],
	now: number = Date.now()
): RecallTimelineModel | null {
	const stamped = points.filter((p) => p.timestamp > 0);
	if (stamped.length === 0) return null;
	let oldest = Infinity;
	let newest = -Infinity;
	for (const p of stamped) {
		if (p.timestamp < oldest) oldest = p.timestamp;
		if (p.timestamp > newest) newest = p.timestamp;
	}
	const last = startOfLocalDay(Math.max(now, newest));
	const floor = new Date(last);
	floor.setDate(floor.getDate() - (RECALL_TIMELINE_MIN_DAYS - 1));
	let start = Math.min(startOfLocalDay(oldest), floor.getTime());
	const spanDays = Math.round((last - start) / 86_400_000) + 1;
	const unit: RecallTimelineUnit =
		spanDays <= DAY_BIN_LIMIT ? 'day' : spanDays <= WEEK_BIN_LIMIT ? 'week' : 'month';
	if (unit === 'month') {
		const d = new Date(start);
		d.setDate(1);
		start = d.getTime();
	}

	const bins: RecallTimelineBin[] = [];
	for (let s = start; s <= last; s = nextBoundary(s, unit)) {
		bins.push({ start: s, end: nextBoundary(s, unit), user: 0, agent: 0, tab: 0, total: 0 });
	}
	for (const p of stamped) {
		const bin = bins[binIndexOf(bins, p.timestamp)];
		bin[p.kind]++;
		bin.total++;
	}
	let max = 0;
	for (const bin of bins) if (bin.total > max) max = bin.total;
	return { unit, bins, max };
}

/** Index of the bin holding `time`, clamped to the strip. */
function binIndexOf(bins: readonly RecallTimelineBin[], time: number): number {
	let lo = 0;
	let hi = bins.length - 1;
	if (time < bins[0].start) return 0;
	if (time >= bins[hi].end) return hi;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (bins[mid].start <= time) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

/** Where `time` sits on the strip, 0 (left edge) to 1 (right edge). */
export function timelineFraction(model: RecallTimelineModel, time: number): number {
	const { bins } = model;
	if (time <= bins[0].start) return 0;
	if (time >= bins[bins.length - 1].end) return 1;
	const index = binIndexOf(bins, time);
	const bin = bins[index];
	return (index + (time - bin.start) / (bin.end - bin.start)) / bins.length;
}

/**
 * The window between two positions on the strip, widened to whole bins: a
 * drag across part of a day takes the whole day.
 */
export function timelineWindowBetween(
	model: RecallTimelineModel,
	fromFraction: number,
	toFraction: number
): RecallTimeWindow {
	const { bins } = model;
	const lo = Math.min(fromFraction, toFraction);
	const hi = Math.max(fromFraction, toFraction);
	const first = Math.min(bins.length - 1, Math.floor(Math.max(0, lo) * bins.length));
	// A right edge exactly on a boundary belongs to the bin before it.
	const lastRaw = Math.ceil(Math.min(1, hi) * bins.length) - 1;
	const last = Math.max(first, Math.min(bins.length - 1, lastRaw));
	return { since: bins[first].start, until: bins[last].end - 1 };
}
