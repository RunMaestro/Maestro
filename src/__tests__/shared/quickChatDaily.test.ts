/**
 * The daily tab's date math and the rollover rule, against a fixed zone so the
 * DST cases mean the same thing on every machine and CI leg.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseQuickChatTabChoice, resolveQuickChatSettings } from '../../shared/quickChat';
import {
	QUICK_CHAT_DAILY_IDLE_ROLLOVER_MS,
	decideDailyRollover,
	isPastQuickChatDailyTab,
	parseQuickChatDailyTabDay,
	quickChatDailyTabName,
	quickChatDailyTabNameForDay,
	quickChatYesterday,
} from '../../shared/quickChatDaily';

const ZONE = 'America/Chicago';
let originalTz: string | undefined;

beforeAll(() => {
	originalTz = process.env.TZ;
	process.env.TZ = ZONE;
});

afterAll(() => {
	if (originalTz === undefined) delete process.env.TZ;
	else process.env.TZ = originalTz;
});

/** A local wall-clock time in {@link ZONE}. */
const at = (y: number, m: number, d: number, h = 0, min = 0) =>
	new Date(y, m - 1, d, h, min).getTime();
const MIN = 60 * 1000;

describe('daily tab names', () => {
	it('names the tab after the local day, zero-padded', () => {
		expect(quickChatDailyTabName(at(2026, 3, 7, 9))).toBe('Quick Chat 2026-03-07');
		// 23:59 local is still that day, even though UTC has moved on.
		expect(quickChatDailyTabName(at(2026, 12, 9, 23, 59))).toBe('Quick Chat 2026-12-09');
	});

	it('reads the day back out of a daily name and nothing else', () => {
		expect(parseQuickChatDailyTabDay('Quick Chat 2026-12-09')).toBe('2026-12-09');
		expect(parseQuickChatDailyTabDay('Quick Chat')).toBeNull();
		expect(parseQuickChatDailyTabDay('Quick Chat 2026-12-09 notes')).toBeNull();
		expect(parseQuickChatDailyTabDay('Fix the cache bug')).toBeNull();
		expect(parseQuickChatDailyTabDay(null)).toBeNull();
	});
});

describe('isPastQuickChatDailyTab', () => {
	const now = at(2026, 12, 9, 10);
	const daily = (day: string, quickChat = true) => ({ name: `Quick Chat ${day}`, quickChat });

	it("is true only for Quick Chat's own tab of a day before yesterday", () => {
		expect(isPastQuickChatDailyTab(daily('2026-12-07'), now)).toBe(true);
		expect(isPastQuickChatDailyTab(daily('2026-12-08'), now)).toBe(false);
		expect(isPastQuickChatDailyTab(daily('2026-12-09'), now)).toBe(false);
		expect(isPastQuickChatDailyTab(daily('2026-12-07', false), now)).toBe(false);
		expect(isPastQuickChatDailyTab({ name: 'API work', quickChat: true }, now)).toBe(false);
	});
});

describe('decideDailyRollover', () => {
	const base = { busy: false, answeredDay: null };

	it('stays on the same day', () => {
		expect(
			decideDailyRollover({
				...base,
				tabName: 'Quick Chat 2026-12-09',
				lastActivityAt: at(2026, 12, 9, 8),
				now: at(2026, 12, 9, 22),
			})
		).toBe('stay');
	});

	it('stays in a tab that is not a daily tab', () => {
		expect(
			decideDailyRollover({
				...base,
				tabName: 'API work',
				lastActivityAt: at(2026, 12, 8, 8),
				now: at(2026, 12, 9, 22),
			})
		).toBe('stay');
	});

	it("rolls to today's tab when yesterday's has been quiet an hour or more", () => {
		const now = at(2026, 12, 10, 9);
		expect(
			decideDailyRollover({
				...base,
				tabName: 'Quick Chat 2026-12-09',
				lastActivityAt: now - QUICK_CHAT_DAILY_IDLE_ROLLOVER_MS,
				now,
			})
		).toBe('roll');
		expect(
			decideDailyRollover({ ...base, tabName: 'Quick Chat 2026-12-09', lastActivityAt: null, now })
		).toBe('roll');
	});

	it("asks when yesterday's conversation was active in the last hour", () => {
		const now = at(2026, 12, 10, 0, 20);
		expect(
			decideDailyRollover({
				...base,
				tabName: 'Quick Chat 2026-12-09',
				lastActivityAt: at(2026, 12, 9, 23, 50),
				now,
			})
		).toBe('ask');
	});

	it('asks while a reply is still running, however old the last message', () => {
		expect(
			decideDailyRollover({
				...base,
				busy: true,
				tabName: 'Quick Chat 2026-12-09',
				lastActivityAt: at(2026, 12, 9, 20),
				now: at(2026, 12, 10, 1),
			})
		).toBe('ask');
	});

	it('does not ask again once the user chose for today', () => {
		expect(
			decideDailyRollover({
				...base,
				answeredDay: '2026-12-10',
				tabName: 'Quick Chat 2026-12-09',
				lastActivityAt: at(2026, 12, 10, 0, 5),
				now: at(2026, 12, 10, 0, 30),
			})
		).toBe('stay');
		// A choice made yesterday does not carry into the next day.
		expect(
			decideDailyRollover({
				...base,
				answeredDay: '2026-12-10',
				tabName: 'Quick Chat 2026-12-09',
				lastActivityAt: at(2026, 12, 11, 0, 5),
				now: at(2026, 12, 11, 0, 30),
			})
		).toBe('ask');
	});

	it('crosses a year boundary', () => {
		expect(quickChatDailyTabName(at(2027, 1, 1, 0, 30))).toBe('Quick Chat 2027-01-01');
		expect(
			decideDailyRollover({
				...base,
				tabName: 'Quick Chat 2026-12-31',
				lastActivityAt: at(2026, 12, 31, 23, 45),
				now: at(2027, 1, 1, 0, 30),
			})
		).toBe('ask');
		expect(
			decideDailyRollover({
				...base,
				tabName: 'Quick Chat 2026-12-31',
				lastActivityAt: at(2026, 12, 31, 22),
				now: at(2027, 1, 1, 0, 30),
			})
		).toBe('roll');
	});

	it('measures quiet time in real elapsed time across a DST change', () => {
		// Spring forward: 2026-03-08 02:00 jumps to 03:00 in Chicago. 01:30 to
		// 03:20 on the wall clock is 50 real minutes, not 110.
		expect(at(2026, 3, 8, 3, 20) - at(2026, 3, 8, 1, 30)).toBe(50 * MIN);
		// So a reply at 01:30 on a tab opened on the 7th is still recent at 03:20.
		expect(
			decideDailyRollover({
				...base,
				tabName: 'Quick Chat 2026-03-07',
				lastActivityAt: at(2026, 3, 8, 1, 30),
				now: at(2026, 3, 8, 3, 20),
			})
		).toBe('ask');
		expect(
			decideDailyRollover({
				...base,
				tabName: 'Quick Chat 2026-03-07',
				lastActivityAt: at(2026, 3, 8, 1, 30),
				now: at(2026, 3, 8, 3, 31),
			})
		).toBe('roll');
		// Fall back: 2026-11-01 01:00-02:00 happens twice. The day is still the 1st.
		expect(quickChatDailyTabName(at(2026, 11, 1, 1, 30))).toBe('Quick Chat 2026-11-01');
		expect(
			decideDailyRollover({
				...base,
				tabName: 'Quick Chat 2026-10-31',
				lastActivityAt: at(2026, 10, 31, 23, 50),
				now: at(2026, 11, 1, 0, 40),
			})
		).toBe('ask');
	});
});

describe('Daily tab settings and choices', () => {
	it('keeps daily as a Default Tab and falls back on anything unknown', () => {
		expect(resolveQuickChatSettings({ defaultTab: 'daily' }).defaultTab).toBe('daily');
		expect(resolveQuickChatSettings({ defaultTab: 'weekly' }).defaultTab).toBe('auto');
	});

	it('reads daily and today as the day tab choice, anything else as a tab id', () => {
		expect(parseQuickChatTabChoice('daily')).toEqual({ kind: 'daily' });
		expect(parseQuickChatTabChoice(' Today ')).toEqual({ kind: 'daily' });
		expect(parseQuickChatTabChoice('daily-notes')).toEqual({ kind: 'tab', tabId: 'daily-notes' });
	});

	it('reads yesterday as the previous local day, across a month and a DST change', () => {
		expect(parseQuickChatTabChoice('Yesterday', at(2026, 12, 15, 0, 5))).toEqual({
			kind: 'daily',
			day: '2026-12-14',
		});
		expect(parseQuickChatTabChoice('yesterday', at(2026, 3, 1, 9))).toEqual({
			kind: 'daily',
			day: '2026-02-28',
		});
		// 2026-11-01 is the fall-back day in Chicago: a 25-hour day must not skip one.
		expect(quickChatYesterday(at(2026, 11, 2, 0, 30))).toBe('2026-11-01');
		expect(quickChatDailyTabNameForDay('2026-12-14')).toBe('Quick Chat 2026-12-14');
	});
});
