/**
 * Local-calendar day keys (`YYYY-MM-DD`) and ISO week keys (`YYYY-Www`).
 *
 * Every per-day stat in Maestro buckets by the user's LOCAL calendar day, the
 * same boundary SQLite's `date(..., 'localtime')` draws. Never derive a key from
 * `toISOString()`: that is UTC, so everything west of Greenwich files an evening
 * under tomorrow. Never parse one with `new Date('2026-07-10')` either: that is
 * read as UTC midnight and lands on the previous day.
 *
 * Pure and import-free so the main process, the renderer, and the CLI share it.
 */

/** Local `YYYY-MM-DD` for a timestamp (ms) or Date. */
export function toLocalYmd(value: number | Date): string {
	const d = typeof value === 'number' ? new Date(value) : value;
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
		d.getDate()
	).padStart(2, '0')}`;
}

/** Local midnight (ms) of the calendar day a timestamp (ms) or Date falls on. */
export function startOfLocalDay(value: number | Date): number {
	const d = new Date(value);
	d.setHours(0, 0, 0, 0);
	return d.getTime();
}

/** Local midnight (ms) that ends the calendar day a timestamp (ms) or Date falls on. */
export function startOfNextLocalDay(value: number | Date): number {
	const d = new Date(value);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

/** Parse a local `YYYY-MM-DD` into a local-midnight Date, or null if malformed. */
export function parseLocalYmd(value: string): Date | null {
	const parts = value.split('-').map(Number);
	if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
	return new Date(parts[0], parts[1] - 1, parts[2]);
}

/**
 * Shift a local `YYYY-MM-DD` by whole calendar days. Goes through `setDate`
 * rather than adding 86400000ms, which drifts an hour across a DST change.
 */
export function addLocalDays(ymd: string, days: number): string {
	const date = parseLocalYmd(ymd);
	if (!date) return ymd;
	date.setDate(date.getDate() + days);
	return toLocalYmd(date);
}

/**
 * The first local day that lies wholly at or after `ms`: its own day when `ms` is
 * local midnight, else the next. For a count that exists per whole day only, or a
 * record that began partway through a day.
 */
export function firstWholeLocalDay(ms: number): string {
	const day = toLocalYmd(ms);
	return startOfLocalDay(ms) === ms ? day : addLocalDays(day, 1);
}

/** Days since the local Monday of the week a Date falls in (Monday 0 ... Sunday 6). */
function daysSinceMonday(d: Date): number {
	return (d.getDay() + 6) % 7;
}

/**
 * Local midnight (ms) of the Monday that starts the ISO week a timestamp falls
 * in. Built with the Date constructor, never by subtracting 86400000ms, so a
 * DST change inside the week cannot shift the boundary by an hour.
 */
export function startOfLocalIsoWeek(value: number | Date): number {
	const d = new Date(value);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysSinceMonday(d)).getTime();
}

/** Local midnight (ms) of the Monday `weeks` ISO weeks after the one `weekStart` begins. */
export function addLocalIsoWeeks(weekStart: number, weeks: number): number {
	const d = new Date(weekStart);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate() + weeks * 7).getTime();
}

/**
 * ISO 8601 week key (`YYYY-Www`) of the LOCAL calendar day a timestamp falls on.
 * The year is the ISO week-year, which is the year of that week's Thursday, so
 * Monday 2024-12-30 is `2025-W01` and Sunday 2027-01-03 is `2026-W53`.
 */
export function toLocalIsoWeek(value: number | Date): string {
	const d = new Date(value);
	const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysSinceMonday(d));
	const thursday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 3);
	const year = thursday.getFullYear();
	// Week 1 is the week holding January 4th.
	const jan4 = new Date(year, 0, 4);
	const week1Monday = new Date(year, 0, 4 - daysSinceMonday(jan4));
	// Calendar-day difference via UTC dates, so a DST hour cannot round it off.
	const dayDiff =
		(Date.UTC(monday.getFullYear(), monday.getMonth(), monday.getDate()) -
			Date.UTC(week1Monday.getFullYear(), week1Monday.getMonth(), week1Monday.getDate())) /
		86_400_000;
	const week = 1 + Math.floor(dayDiff / 7);
	return `${year}-W${String(week).padStart(2, '0')}`;
}
