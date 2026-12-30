/** Days are `YYYY-MM-DD` text and never have a time zone. */

const DAY_MS = 24 * 60 * 60 * 1000;

function addDays(day, count) {
	return new Date(Date.parse(day) + count * DAY_MS).toISOString().slice(0, 10);
}

function isBusinessDay(day, holidays = []) {
	const weekday = new Date(day).getUTCDay();
	return weekday !== 0 && weekday !== 6 && !holidays.includes(day);
}

/** The business day that is `count` business days after `day`. */
function addBusinessDays(day, count, holidays = []) {
	let at = day;
	let left = count;
	while (left > 0) {
		at = addDays(at, 1);
		if (isBusinessDay(at, holidays)) left--;
	}
	return at;
}

module.exports = { addBusinessDays, addDays, isBusinessDay };
