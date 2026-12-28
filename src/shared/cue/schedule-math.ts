/**
 * Wall-clock schedule math for `time.scheduled` subscriptions.
 *
 * Lives in shared (not beside the trigger source) because three readers need
 * the same answer: the engine's scheduled trigger source (when to fire next),
 * the Scheduled Tasks list (when it will fire), and the Cue fleet summary
 * (which hours the next fires land in, and whether a subscription missed its
 * last slot). Pure and import-free so the CLI can load it too.
 *
 * Every time is LOCAL wall-clock time and every step goes through `setDate` /
 * `setHours`, never through adding 86 400 000 ms, so a slot stays at its
 * wall-clock time across a DST change.
 */

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export type ScheduleDayName = (typeof DAY_NAMES)[number];

export function getDayName(date: Date): ScheduleDayName {
	return DAY_NAMES[date.getDay()];
}

/** `HH:MM` to `[hour, minute]`, or null when it is not a valid wall-clock time. */
function parseScheduleTime(time: string): [number, number] | null {
	const [hourStr, minStr] = time.split(':');
	const hour = parseInt(hourStr, 10);
	const min = parseInt(minStr, 10);
	if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
	if (!Number.isInteger(min) || min < 0 || min > 59) return null;
	return [hour, min];
}

/** How many days either way the next / previous slot search covers. */
const SEARCH_DAYS = 14;

/** Every slot on the calendar day `dayOffset` days from `fromMs`, honoring the day filter. */
function slotsOnDay(
	times: string[],
	days: string[] | undefined,
	fromMs: number,
	dayOffset: number
) {
	const candidate = new Date(fromMs);
	candidate.setDate(candidate.getDate() + dayOffset);
	if (days && days.length > 0 && !days.includes(getDayName(candidate))) return [];
	const slots: number[] = [];
	for (const time of times) {
		const parsed = parseScheduleTime(time);
		if (!parsed) continue;
		const target = new Date(candidate);
		target.setHours(parsed[0], parsed[1], 0, 0);
		// A wall-clock time the spring-forward gap skips (02:30 on the night
		// clocks jump from 02:00 to 03:00) does not exist that day. setHours
		// pushes it into the next hour, but the trigger source matches the
		// clock's HH:MM each minute, so it never fires then: no slot that day.
		if (target.getHours() !== parsed[0] || target.getMinutes() !== parsed[1]) continue;
		slots.push(target.getTime());
	}
	return slots;
}

/**
 * The next occurrence after `fromMs` of any `HH:MM` in `times`, optionally
 * limited to `days`. Returns ms-since-epoch, or `null` if `times` is empty or
 * every entry is unparseable. Looks two weeks ahead: a day-of-week
 * subscription with today already past needs next week's slot, and a weekly
 * slot a DST gap removes needs the week after that.
 */
export function calculateNextScheduledTime(
	times: string[],
	days?: string[],
	fromMs: number = Date.now()
): number | null {
	if (times.length === 0) return null;
	let best: number | null = null;
	for (let dayOffset = 0; dayOffset <= SEARCH_DAYS; dayOffset++) {
		for (const slot of slotsOnDay(times, days, fromMs, dayOffset)) {
			if (slot > fromMs && (best === null || slot < best)) best = slot;
		}
	}
	return best;
}

/**
 * The most recent occurrence at or before `fromMs`, looking back two weeks
 * (for the same reason {@link calculateNextScheduledTime} looks ahead two).
 * `null` when no slot falls in that range. The fleet summary compares this to
 * a subscription's last run to tell "missed its own schedule" from "not due".
 */
export function calculatePreviousScheduledTime(
	times: string[],
	days?: string[],
	fromMs: number = Date.now()
): number | null {
	if (times.length === 0) return null;
	let best: number | null = null;
	for (let dayOffset = 0; dayOffset >= -SEARCH_DAYS; dayOffset--) {
		for (const slot of slotsOnDay(times, days, fromMs, dayOffset)) {
			if (slot <= fromMs && (best === null || slot > best)) best = slot;
		}
	}
	return best;
}
