// Pin the zone before any Date use: every rule here is LOCAL wall-clock time.
const ORIGINAL_TZ = process.env.TZ;
process.env.TZ = 'America/Chicago';

import { afterAll, describe, expect, it } from 'vitest';
import {
	calculateNextScheduledTime,
	calculatePreviousScheduledTime,
	getDayName,
} from '../../../shared/cue/schedule-math';

afterAll(() => {
	if (ORIGINAL_TZ === undefined) delete process.env.TZ;
	else process.env.TZ = ORIGINAL_TZ;
});

const HOUR_MS = 3_600_000;

/** Local wall-clock time in the pinned zone. */
function local(month: number, day: number, hour: number, minute = 0, year = 2026): number {
	return new Date(year, month - 1, day, hour, minute).getTime();
}

// Wednesday 2026-06-10, 14:20 local.
const NOW = local(6, 10, 14, 20);

describe('getDayName', () => {
	it('names the local weekday', () => {
		expect(getDayName(new Date(NOW))).toBe('wed');
		expect(getDayName(new Date(local(6, 14, 12)))).toBe('sun');
		expect(getDayName(new Date(local(6, 13, 23, 59)))).toBe('sat');
	});
});

describe('calculateNextScheduledTime', () => {
	it('returns the next slot later the same day', () => {
		expect(calculateNextScheduledTime(['09:00', '15:00'], undefined, NOW)).toBe(local(6, 10, 15));
	});

	it('rolls over to tomorrow once every slot today has passed', () => {
		expect(calculateNextScheduledTime(['09:00', '12:00'], undefined, NOW)).toBe(local(6, 11, 9));
	});

	it('is strictly after fromMs: a slot exactly at fromMs is not next', () => {
		expect(calculateNextScheduledTime(['15:00'], undefined, local(6, 10, 15))).toBe(
			local(6, 11, 15)
		);
	});

	it('honors the day filter', () => {
		expect(calculateNextScheduledTime(['09:00'], ['mon'], NOW)).toBe(local(6, 15, 9));
		expect(calculateNextScheduledTime(['09:00'], ['fri', 'mon'], NOW)).toBe(local(6, 12, 9));
	});

	it('finds the same weekday next week when today slot has passed', () => {
		expect(calculateNextScheduledTime(['09:00'], ['wed'], NOW)).toBe(local(6, 17, 9));
	});

	it('treats an empty day filter as every day', () => {
		expect(calculateNextScheduledTime(['16:30'], [], NOW)).toBe(local(6, 10, 16, 30));
	});

	it('returns null with no times or only unparseable ones', () => {
		expect(calculateNextScheduledTime([], undefined, NOW)).toBeNull();
		expect(
			calculateNextScheduledTime(['25:00', 'noon', '12:60', '-1:00'], undefined, NOW)
		).toBeNull();
	});

	it('skips unparseable entries and keeps the valid ones', () => {
		expect(calculateNextScheduledTime(['bogus', '18:05'], undefined, NOW)).toBe(
			local(6, 10, 18, 5)
		);
	});

	it('keeps a slot at its wall-clock time across spring-forward', () => {
		const before = local(3, 7, 9);
		const after = calculateNextScheduledTime(['09:00'], undefined, before)!;
		expect(new Date(after).getHours()).toBe(9);
		expect(new Date(after).getDate()).toBe(8);
		// The night lost an hour, so the gap is 23 real hours.
		expect(after - before).toBe(23 * HOUR_MS);
	});

	it('keeps a slot at its wall-clock time across fall-back', () => {
		const before = local(10, 31, 9);
		const after = calculateNextScheduledTime(['09:00'], undefined, before)!;
		expect(new Date(after).getHours()).toBe(9);
		expect(after - before).toBe(25 * HOUR_MS);
	});

	it('skips a slot the spring-forward gap removes, as the minute-matching trigger does', () => {
		// 2026-03-08: 02:00 jumps to 03:00 in Chicago, so 02:30 never shows on the clock.
		const next = calculateNextScheduledTime(['02:30'], undefined, local(3, 8, 0))!;
		expect(new Date(next).getDate()).toBe(9);
		expect(new Date(next).getHours()).toBe(2);
		expect(new Date(next).getMinutes()).toBe(30);
	});

	it('finds the week after a weekly slot the gap removes', () => {
		// Sundays at 02:30: March 8 has none, so from March 1 03:00 it is March 15.
		const next = calculateNextScheduledTime(['02:30'], ['sun'], local(3, 1, 3))!;
		expect(new Date(next).getMonth()).toBe(2);
		expect(new Date(next).getDate()).toBe(15);
		expect(new Date(next).getHours()).toBe(2);
		expect(new Date(next).getMinutes()).toBe(30);

		// And looking back from March 14, the last one was March 1.
		const previous = calculatePreviousScheduledTime(['02:30'], ['sun'], local(3, 14, 12))!;
		expect(new Date(previous).getDate()).toBe(1);
		expect(new Date(previous).getHours()).toBe(2);
	});
});

describe('calculatePreviousScheduledTime', () => {
	it('returns the latest slot at or before fromMs', () => {
		expect(calculatePreviousScheduledTime(['09:00', '15:00'], undefined, NOW)).toBe(
			local(6, 10, 9)
		);
		expect(calculatePreviousScheduledTime(['15:00'], undefined, local(6, 10, 15))).toBe(
			local(6, 10, 15)
		);
	});

	it('looks back to yesterday when today has no earlier slot', () => {
		expect(calculatePreviousScheduledTime(['18:00'], undefined, NOW)).toBe(local(6, 9, 18));
	});

	it('honors the day filter, including the same weekday last week', () => {
		expect(calculatePreviousScheduledTime(['15:00'], ['mon'], NOW)).toBe(local(6, 8, 15));
		expect(calculatePreviousScheduledTime(['18:00'], ['wed'], NOW)).toBe(local(6, 3, 18));
	});

	it('does not report a slot the spring-forward gap removed as missed', () => {
		// Without the check, 02:30 on 2026-03-08 becomes 03:30 and reads as a slot.
		const prev = calculatePreviousScheduledTime(['02:30'], undefined, local(3, 8, 5))!;
		expect(new Date(prev).getDate()).toBe(7);
		expect(new Date(prev).getHours()).toBe(2);
	});

	it('returns null with no times or only unparseable ones', () => {
		expect(calculatePreviousScheduledTime([], undefined, NOW)).toBeNull();
		expect(calculatePreviousScheduledTime(['24:00'], undefined, NOW)).toBeNull();
	});
});
