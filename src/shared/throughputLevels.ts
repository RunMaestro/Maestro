/**
 * Throughput levels: a named scale for how many output tokens per second the
 * whole fleet of agents produces, measured over a user's best clock hour.
 *
 * Why this measure and not another:
 * - OUTPUT, because input is mostly cache reads and runs hundreds of times
 *   higher without any more work being done.
 * - ALL AGENTS TOGETHER, because a per-model rate mostly ranks the vendor's
 *   hardware. Fleet output grows when agents run in parallel.
 * - TOKENS PER WALL-CLOCK HOUR (divided by 3,600 seconds), not per second of
 *   call time. A mis-timed call can inflate a per-call rate many times over, but
 *   it cannot add tokens to an hour.
 *
 * The rungs are ensemble sizes. One agent streaming nonstop produces about 80
 * output tokens per second, so a rung is that rate times the players: Quartet
 * is 4 x 80. The best hour sets the level; the best day (averaged over 24
 * hours) is the sustained figure beside it.
 *
 * No Electron or Node imports: main, the renderer and the CLI all read this.
 */

import { startOfLocalDay } from './localDay';

const SECONDS_PER_HOUR = 3_600;
const SECONDS_PER_DAY = 24 * SECONDS_PER_HOUR;

export interface ThroughputLevel {
	name: string;
	/** Output tokens per second at which the level is reached. */
	minTps: number;
	/** What the rate amounts to, in the user's terms. */
	description: string;
}

/** The scale, ascending. */
export const THROUGHPUT_LEVELS: readonly ThroughputLevel[] = [
	{ name: 'Humming', minTps: 5, description: 'about human reading speed' },
	{ name: 'Rehearsal', minTps: 25, description: 'one agent, on and off' },
	{ name: 'Solo', minTps: 80, description: 'one agent streaming nonstop' },
	{ name: 'Duet', minTps: 160, description: '2 agents streaming nonstop' },
	{ name: 'Quartet', minTps: 320, description: '4 agents streaming nonstop' },
	{ name: 'Octet', minTps: 640, description: '8 agents streaming nonstop' },
	{ name: 'Chamber Orchestra', minTps: 2_000, description: '25 agents streaming nonstop' },
	{ name: 'Symphony', minTps: 6_400, description: '80 agents streaming nonstop' },
	{
		name: 'Symphony of a Thousand',
		minTps: 80_000,
		description: '1,000 agents streaming nonstop',
	},
];

/** The highest level `tps` reaches, or null below the first. */
export function throughputLevelFor(tps: number): ThroughputLevel | null {
	let reached: ThroughputLevel | null = null;
	for (const level of THROUGHPUT_LEVELS) {
		if (tps >= level.minTps) reached = level;
	}
	return reached;
}

/** The first level above `tps`, or null at the top of the scale. */
export function nextThroughputLevel(tps: number): ThroughputLevel | null {
	return THROUGHPUT_LEVELS.find((level) => tps < level.minTps) ?? null;
}

/**
 * How full each level's segment is for a rate, 0-1, one entry per level. The
 * segment after the reached level fills on a log scale, because the rungs are
 * multiples of each other: halfway between 640 and 2,000 is about 1,130.
 */
export function throughputSegmentFills(tps: number): number[] {
	return THROUGHPUT_LEVELS.map((level, i) => {
		if (tps >= level.minTps) return 1;
		// The scale has no rung below the first, so it fills up from 1 tok/s.
		const floor = i === 0 ? 1 : THROUGHPUT_LEVELS[i - 1].minTps;
		if (tps <= floor) return 0;
		return Math.log(tps / floor) / Math.log(level.minTps / floor);
	});
}

/** One clock hour or calendar day, across every agent. */
export interface ThroughputMark {
	/** Local start of the hour or day (ms since epoch). */
	startMs: number;
	outputTokens: number;
	/** Output tokens divided by the whole hour or day, idle time included. */
	outputTps: number;
	/** Name of the level this rate reaches, or null below the first. */
	level: string | null;
}

/** The best hour and the best day. Null when no output was measured. */
export interface ThroughputRecord {
	bestHour: ThroughputMark | null;
	bestDay: ThroughputMark | null;
}

export function emptyThroughputRecord(): ThroughputRecord {
	return { bestHour: null, bestDay: null };
}

function mark(startMs: number, outputTokens: number, seconds: number): ThroughputMark {
	const outputTps = outputTokens / seconds;
	return {
		startMs,
		outputTokens,
		outputTps,
		level: throughputLevelFor(outputTps)?.name ?? null,
	};
}

/** Start of the slot with the most tokens; the earliest one wins a tie. */
function busiest(slots: ReadonlyMap<number, number>): [number, number] | null {
	let best: [number, number] | null = null;
	for (const [startMs, tokens] of slots) {
		if (tokens <= 0) continue;
		if (!best || tokens > best[1] || (tokens === best[1] && startMs < best[0])) {
			best = [startMs, tokens];
		}
	}
	return best;
}

/** Find the best hour and day in output tokens keyed by local hour start. */
export function measureThroughput(outputByHour: ReadonlyMap<number, number>): ThroughputRecord {
	const outputByDay = new Map<number, number>();
	for (const [hourMs, tokens] of outputByHour) {
		const day = startOfLocalDay(hourMs);
		outputByDay.set(day, (outputByDay.get(day) ?? 0) + tokens);
	}
	const hour = busiest(outputByHour);
	const day = busiest(outputByDay);
	return {
		bestHour: hour && mark(hour[0], hour[1], SECONDS_PER_HOUR),
		bestDay: day && mark(day[0], day[1], SECONDS_PER_DAY),
	};
}

function better(a: ThroughputMark | null, b: ThroughputMark | null): ThroughputMark | null {
	if (!a || !b) return a ?? b;
	return b.outputTokens > a.outputTokens ? b : a;
}

/** The better hour and the better day of two records. */
export function mergeThroughputRecords(a: ThroughputRecord, b: ThroughputRecord): ThroughputRecord {
	return {
		bestHour: better(a.bestHour, b.bestHour),
		bestDay: better(a.bestDay, b.bestDay),
	};
}

/** Only what was measured: rates and level names are derived again on read. */
export function serializeThroughputRecord(record: ThroughputRecord): string {
	const keep = (m: ThroughputMark | null) =>
		m && { startMs: m.startMs, outputTokens: m.outputTokens };
	return JSON.stringify({ bestHour: keep(record.bestHour), bestDay: keep(record.bestDay) });
}

/** Read a stored record; anything malformed counts as no record. */
export function parseThroughputRecord(stored: string | null | undefined): ThroughputRecord {
	if (!stored) return emptyThroughputRecord();
	let raw: unknown;
	try {
		raw = JSON.parse(stored);
	} catch {
		return emptyThroughputRecord();
	}
	const read = (value: unknown, seconds: number): ThroughputMark | null => {
		const m = value as Partial<ThroughputMark> | null | undefined;
		return m && Number.isFinite(m.startMs) && Number.isFinite(m.outputTokens) && m.outputTokens! > 0
			? mark(m.startMs!, m.outputTokens!, seconds)
			: null;
	};
	const record = raw as Partial<Record<keyof ThroughputRecord, unknown>> | null;
	return {
		bestHour: read(record?.bestHour, SECONDS_PER_HOUR),
		bestDay: read(record?.bestDay, SECONDS_PER_DAY),
	};
}
