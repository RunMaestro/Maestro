import { describe, it, expect } from 'vitest';
import {
	THROUGHPUT_LEVELS,
	emptyThroughputRecord,
	measureThroughput,
	mergeThroughputRecords,
	nextThroughputLevel,
	parseThroughputRecord,
	serializeThroughputRecord,
	throughputLevelFor,
	throughputSegmentFills,
} from '../../shared/throughputLevels';

const DAY1 = new Date(2026, 10, 10, 9, 0, 0).getTime();
const HOUR = 3_600_000;

describe('throughput scale', () => {
	it('ascends', () => {
		const rates = THROUGHPUT_LEVELS.map((l) => l.minTps);
		expect(rates).toEqual([...rates].sort((a, b) => a - b));
	});

	it('reaches a level exactly at its rate and names the next one', () => {
		expect(throughputLevelFor(4.9)).toBeNull();
		expect(throughputLevelFor(639.9)?.name).toBe('Quartet');
		expect(throughputLevelFor(640)?.name).toBe('Octet');
		expect(nextThroughputLevel(0)?.name).toBe('Humming');
		expect(nextThroughputLevel(640)?.name).toBe('Chamber Orchestra');
		expect(nextThroughputLevel(1_000_000)).toBeNull();
	});

	it('fills reached segments and part of the next, on a log scale', () => {
		const fills = throughputSegmentFills(Math.sqrt(160 * 320));
		expect(fills.slice(0, 4)).toEqual([1, 1, 1, 1]);
		expect(fills[4]).toBeCloseTo(0.5);
		expect(fills.slice(5)).toEqual([0, 0, 0, 0]);
		expect(throughputSegmentFills(0).every((f) => f === 0)).toBe(true);
	});
});

describe('throughput record', () => {
	it('finds the best hour and the best day independently', () => {
		const day2 = new Date(2026, 10, 11, 9, 0, 0).getTime();
		const record = measureThroughput(
			new Map([
				[DAY1, 360_000],
				[day2, 300_000],
				[day2 + HOUR, 300_000],
			])
		);
		expect(record.bestHour).toMatchObject({ startMs: DAY1, outputTps: 100, level: 'Solo' });
		expect(record.bestDay).toMatchObject({
			startMs: new Date(2026, 10, 11).getTime(),
			outputTokens: 600_000,
			level: 'Humming',
		});
	});

	it('is empty when nothing produced output', () => {
		expect(measureThroughput(new Map())).toEqual(emptyThroughputRecord());
		expect(measureThroughput(new Map([[DAY1, 0]]))).toEqual(emptyThroughputRecord());
	});

	it('merges the better half of each record and survives storage', () => {
		const a = measureThroughput(new Map([[DAY1, 500]]));
		const b = measureThroughput(new Map([[DAY1 + 48 * HOUR, 900]]));
		expect(mergeThroughputRecords(a, b)).toEqual(b);
		expect(mergeThroughputRecords(emptyThroughputRecord(), a)).toEqual(a);
		expect(parseThroughputRecord(serializeThroughputRecord(a))).toEqual(a);
	});

	it('treats a missing or malformed stored record as none', () => {
		for (const stored of [undefined, '', '{', 'null', '{"bestHour":{"startMs":"x"}}']) {
			expect(parseThroughputRecord(stored)).toEqual(emptyThroughputRecord());
		}
	});
});
