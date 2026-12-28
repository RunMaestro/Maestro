import { describe, expect, it } from 'vitest';
import {
	buildFleetChartBars,
	hourLabel,
} from '../../../../../renderer/components/CueModal/fleet/fleetChartModel';
import type {
	CueFleetFireTally,
	CueFleetHour,
	CueFleetRunTally,
	CueFleetUpcomingHour,
} from '../../../../../shared/cue/fleet-summary';

const HOUR_MS = 3_600_000;
// Start of the first past hour. Labels come from `hour`, not from this.
const START = 1_780_000_000_000 - (1_780_000_000_000 % HOUR_MS);

const run = (runs: number, runtimeMs: number, failed = 0): CueFleetRunTally => ({
	runs,
	runtimeMs,
	failed,
});
const fire = (fires: number, estRuntimeMs: number): CueFleetFireTally => ({ fires, estRuntimeMs });

/** 24 past hours starting at local hour 15; hour i has i+1 work runs and 10 heartbeat runs. */
function pastHours(): CueFleetHour[] {
	return Array.from({ length: 24 }, (_, i) => ({
		startMs: START + i * HOUR_MS,
		endMs: START + (i + 1) * HOUR_MS,
		hour: (15 + i) % 24,
		work: run(i + 1, (i + 1) * 1000, i === 5 ? 2 : 0),
		heartbeat: run(10, 100, i === 5 ? 1 : 0),
	}));
}

/** The rest of the current hour, then 8 full hours. */
function upcomingHours(): CueFleetUpcomingHour[] {
	const currentStart = START + 23 * HOUR_MS;
	return Array.from({ length: 9 }, (_, i) => ({
		startMs: currentStart + i * HOUR_MS,
		endMs: currentStart + (i + 1) * HOUR_MS,
		hour: (14 + i) % 24,
		work: i === 0 ? fire(3, 3000) : fire(i, i * 500),
		heartbeat: fire(2, 20),
	}));
}

const summary = () => ({ hours: pastHours(), upcoming: upcomingHours() });

describe('hourLabel', () => {
	it('pads to two digits', () => {
		expect(hourLabel(0)).toBe('00');
		expect(hourLabel(7)).toBe('07');
		expect(hourLabel(23)).toBe('23');
	});
});

describe('buildFleetChartBars', () => {
	it('draws 24 past bars then 8 future bars', () => {
		const { bars } = buildFleetChartBars(summary(), 'runs', false);
		expect(bars).toHaveLength(32);
		expect(bars.slice(0, 24).every((b) => b.kind === 'past')).toBe(true);
		expect(bars.slice(24).every((b) => b.kind === 'future')).toBe(true);
		expect(bars[0].key).toBe(`past-${START}`);
		expect(bars[24].key).toBe(`future-${START + 24 * HOUR_MS}`);
		expect(bars[24].hour).toBe(15);
		expect(bars[31].hour).toBe(22);
	});

	it('marks only the last past bar as current', () => {
		const { bars } = buildFleetChartBars(summary(), 'runs', false);
		expect(bars.filter((b) => b.current).map((b) => b.key)).toEqual([
			`past-${START + 23 * HOUR_MS}`,
		]);
	});

	it('caps the current hour with the rest of its projected fires, and only it', () => {
		const { bars } = buildFleetChartBars(summary(), 'runs', false);
		expect(bars[23].value).toBe(24);
		expect(bars[23].pending).toBe(3);
		expect(bars.filter((b, i) => i !== 23).every((b) => b.pending === 0)).toBe(true);
	});

	it('leaves heartbeats out by default and adds them when asked', () => {
		const without = buildFleetChartBars(summary(), 'runs', false).bars;
		const withBeats = buildFleetChartBars(summary(), 'runs', true).bars;
		expect(without[0].value).toBe(1);
		expect(withBeats[0].value).toBe(11);
		expect(without[23].pending).toBe(3);
		expect(withBeats[23].pending).toBe(5);
		expect(without[5].failed).toBe(2);
		expect(withBeats[5].failed).toBe(3);
		expect(without[25].value).toBe(2);
		expect(withBeats[25].value).toBe(4);
	});

	it('switches to runtime: real runtime for past bars, estimates for future ones', () => {
		const { bars } = buildFleetChartBars(summary(), 'runtime', false);
		expect(bars[0].value).toBe(1000);
		expect(bars[23].value).toBe(24_000);
		expect(bars[23].pending).toBe(3000);
		expect(bars[24].value).toBe(500);
		const withBeats = buildFleetChartBars(summary(), 'runtime', true).bars;
		expect(withBeats[0].value).toBe(1100);
		expect(withBeats[23].pending).toBe(3020);
		expect(withBeats[24].value).toBe(520);
	});

	it('gives future bars no failures, no pending and no label', () => {
		const { bars } = buildFleetChartBars(summary(), 'runs', true);
		for (const bar of bars.slice(24)) {
			expect(bar).toMatchObject({ failed: 0, pending: 0, current: false, label: null });
		}
	});

	it('labels every third bar counting back from the current one', () => {
		const { bars } = buildFleetChartBars(summary(), 'runs', false);
		const labelled = bars
			.map((b, i) => [i, b.label] as const)
			.filter(([, label]) => label !== null);
		expect(labelled.map(([i]) => i)).toEqual([2, 5, 8, 11, 14, 17, 20, 23]);
		expect(bars[23].label).toBe('14');
		expect(bars[2].label).toBe('17');
		expect(bars[11].label).toBe('02');
	});

	it('reports the tallest bar including its pending cap', () => {
		const s = summary();
		expect(buildFleetChartBars(s, 'runs', false).max).toBe(24 + 3);
		s.upcoming[0].work = fire(50, 0);
		expect(buildFleetChartBars(s, 'runs', false).max).toBe(74);
		s.upcoming[4].work = fire(99, 0);
		expect(buildFleetChartBars(s, 'runs', false).max).toBe(99);
	});

	it('draws no pending cap and no future bars without upcoming data', () => {
		const { bars, max } = buildFleetChartBars({ hours: pastHours(), upcoming: [] }, 'runs', false);
		expect(bars).toHaveLength(24);
		expect(bars.every((b) => b.pending === 0)).toBe(true);
		expect(max).toBe(24);
	});

	it('is empty with no data', () => {
		expect(buildFleetChartBars({ hours: [], upcoming: [] }, 'runs', true)).toEqual({
			bars: [],
			max: 0,
		});
	});
});
