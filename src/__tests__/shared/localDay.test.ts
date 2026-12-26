import { describe, it, expect } from 'vitest';
import {
	addLocalDays,
	addLocalIsoWeeks,
	parseLocalYmd,
	startOfLocalDay,
	startOfLocalIsoWeek,
	toLocalIsoWeek,
	toLocalYmd,
	firstWholeLocalDay,
} from '../../shared/localDay';

describe('localDay', () => {
	it('starts a whole-day count on the day itself at midnight, else on the next', () => {
		const midnight = new Date(2026, 1, 28).getTime();
		expect(firstWholeLocalDay(midnight)).toBe('2026-02-28');
		expect(firstWholeLocalDay(midnight + 1)).toBe('2026-03-01');
	});

	it('keys a timestamp or Date by the LOCAL calendar day', () => {
		const lateEvening = new Date(2026, 9, 16, 23, 30);
		expect(toLocalYmd(lateEvening)).toBe('2026-10-16');
		expect(toLocalYmd(lateEvening.getTime())).toBe('2026-10-16');
	});

	it('finds local midnight of the day a timestamp falls on', () => {
		const earlyMorning = new Date(2026, 9, 31, 1, 53);
		const midnight = new Date(2026, 9, 31).getTime();
		expect(startOfLocalDay(earlyMorning)).toBe(midnight);
		expect(startOfLocalDay(earlyMorning.getTime())).toBe(midnight);
	});

	it('parses to local midnight and rejects malformed input', () => {
		expect(parseLocalYmd('2026-10-16')?.getTime()).toBe(new Date(2026, 9, 16).getTime());
		expect(parseLocalYmd('nope')).toBeNull();
	});

	it('shifts across month and year boundaries', () => {
		expect(addLocalDays('2026-10-31', 1)).toBe('2026-11-01');
		expect(addLocalDays('2027-01-01', -1)).toBe('2026-12-31');
		expect(addLocalDays('bad', 3)).toBe('bad');
	});

	it('keys ISO weeks by their week-year, which is the year of the Thursday', () => {
		expect(toLocalIsoWeek(new Date(2026, 11, 19, 22, 0))).toBe('2026-W51');
		// Monday 2024-12-30 belongs to 2025-W01.
		expect(toLocalIsoWeek(new Date(2024, 11, 30))).toBe('2025-W01');
		// 2026 has 53 weeks: Sunday 2027-01-03 is still in 2026-W53.
		expect(toLocalIsoWeek(new Date(2027, 0, 3, 23, 59))).toBe('2026-W53');
		expect(toLocalIsoWeek(new Date(2027, 0, 4))).toBe('2027-W01');
		// Friday 2027-01-01 belongs to the previous week-year.
		expect(toLocalIsoWeek(new Date(2027, 0, 1))).toBe('2026-W53');
	});

	it('finds the local Monday that starts the week, and steps whole weeks', () => {
		const sunday = new Date(2026, 11, 20, 23, 0);
		const monday = new Date(2026, 11, 14).getTime();
		expect(startOfLocalIsoWeek(sunday)).toBe(monday);
		expect(startOfLocalIsoWeek(monday)).toBe(monday);
		expect(addLocalIsoWeeks(monday, 1)).toBe(new Date(2026, 11, 21).getTime());
		expect(addLocalIsoWeeks(monday, -2)).toBe(new Date(2026, 10, 30).getTime());
		// Across a DST change the boundary stays at local midnight.
		expect(new Date(addLocalIsoWeeks(new Date(2026, 2, 2).getTime(), 2)).getHours()).toBe(0);
	});
});
