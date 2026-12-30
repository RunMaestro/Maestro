const { addBusinessDays, addDays, isBusinessDay } = require('../src/dates');

same('goes past the end of a month', addDays('2026-01-31', 1), '2026-02-01');
same('goes past the end of a year', addDays('2026-12-31', 1), '2027-01-01');
same('a holiday is not a business day', isBusinessDay('2026-12-25', ['2026-12-25']), false);

// 2026-06-01 is a Monday.
const week = [true, true, true, true, true, false, false];
for (let at = 0; at < 21; at++) {
	const day = addDays('2026-06-01', at);
	same(`knows whether ${day} is a business day`, isBusinessDay(day), week[at % 7]);
}
same('Friday and one is Monday', addBusinessDays('2026-06-05', 1), '2026-06-08');
same('ten business days are two weeks', addBusinessDays('2026-06-01', 10), '2026-06-15');
