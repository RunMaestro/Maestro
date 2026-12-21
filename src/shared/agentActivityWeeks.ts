/**
 * Agent activity per ISO week: how long any agent was busy, and how many ran
 * at once.
 *
 * Input is a flat list of busy intervals (an agent turn, an Auto Run turn, a
 * Cue run), each tagged with the agent it ran on. Output, per local ISO week:
 *
 * - `busyMs`: wall-clock time with at least one agent busy. The union of every
 *   interval, so three agents working the same hour count one hour.
 * - `agentBusyMs`: each agent's own busy time, summed over agents. One agent's
 *   overlapping turns (two tabs) count once. `agentBusyMs / busyMs` is the
 *   time-weighted mean number of agents working while anything was.
 * - `peakConcurrentAgents`: the most agents busy at a single instant.
 *
 * Weeks start at local Monday midnight (see `startOfLocalIsoWeek`). Only the
 * week key leaves this module: no timestamps and no hours of day.
 *
 * Pure and import-free apart from `localDay`, so main, renderer and CLI share it.
 */

import { addLocalIsoWeeks, startOfLocalIsoWeek, toLocalIsoWeek } from './localDay';

/** One span of time an agent was working. */
export interface AgentBusyInterval {
	/** Which agent was busy. Intervals with the same key never count twice. */
	agentKey: string;
	startMs: number;
	endMs: number;
}

/** One local ISO week of agent activity. */
export interface AgentActivityWeek {
	/** ISO week key, `YYYY-Www`. */
	week: string;
	busyMs: number;
	agentBusyMs: number;
	peakConcurrentAgents: number;
}

type Span = [start: number, end: number];

/** Merge spans into disjoint, sorted spans. Touching spans join. */
function unionSpans(spans: Span[]): Span[] {
	const sorted = [...spans].sort((a, b) => a[0] - b[0]);
	const merged: Span[] = [];
	for (const span of sorted) {
		const last = merged[merged.length - 1];
		if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
		else merged.push([span[0], span[1]]);
	}
	return merged;
}

/** Index of the week whose [start, next start) holds `t`. `bounds` is ascending. */
function weekIndexOf(bounds: number[], t: number): number {
	let index = 0;
	while (index + 1 < bounds.length - 1 && t >= bounds[index + 1]) index++;
	return index;
}

/**
 * Summarize busy intervals into the last `weeks` local ISO weeks ending with
 * the week holding `now`, oldest first. Weeks with no activity are omitted.
 * Intervals are clipped to that window and to `now`; malformed ones (non-finite,
 * zero or negative length) are ignored.
 */
export function summarizeAgentActivityWeeks(
	intervals: Iterable<AgentBusyInterval>,
	now: number,
	weeks: number
): AgentActivityWeek[] {
	const weekCount = Math.max(1, Math.floor(weeks));
	const currentWeek = startOfLocalIsoWeek(now);
	// weekCount + 1 boundaries: the start of each week, then the end of the last.
	const bounds: number[] = [];
	for (let i = weekCount - 1; i >= -1; i--) bounds.push(addLocalIsoWeeks(currentWeek, -i));
	const windowStart = bounds[0];

	const byAgent = new Map<string, Span[]>();
	for (const interval of intervals) {
		const start = Math.max(interval.startMs, windowStart);
		const end = Math.min(interval.endMs, now);
		if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
		let spans = byAgent.get(interval.agentKey);
		if (!spans) {
			spans = [];
			byAgent.set(interval.agentKey, spans);
		}
		spans.push([start, end]);
	}

	const result = bounds.slice(0, -1).map((weekStart) => ({
		week: toLocalIsoWeek(weekStart),
		busyMs: 0,
		agentBusyMs: 0,
		peakConcurrentAgents: 0,
	}));

	// Each agent counts once at a time: union its spans, then cut them at week
	// boundaries. The cut also guarantees the sweep below has an event at every
	// boundary while anything is busy, so no swept segment crosses into the
	// next week.
	const events: Array<[time: number, delta: 1 | -1]> = [];
	for (const spans of byAgent.values()) {
		for (const [start, end] of unionSpans(spans)) {
			let pieceStart = start;
			while (pieceStart < end) {
				const index = weekIndexOf(bounds, pieceStart);
				const pieceEnd = Math.min(end, bounds[index + 1]);
				result[index].agentBusyMs += pieceEnd - pieceStart;
				events.push([pieceStart, 1], [pieceEnd, -1]);
				pieceStart = pieceEnd;
			}
		}
	}

	// Ends sort before starts at the same instant, so back-to-back turns on two
	// agents are not one moment of two-way concurrency.
	events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	let busy = 0;
	let since = 0;
	for (const [time, delta] of events) {
		if (busy > 0 && time > since) result[weekIndexOf(bounds, since)].busyMs += time - since;
		busy += delta;
		since = time;
		if (delta > 0) {
			const week = result[weekIndexOf(bounds, time)];
			week.peakConcurrentAgents = Math.max(week.peakConcurrentAgents, busy);
		}
	}

	return result.filter((week) => week.busyMs > 0);
}
