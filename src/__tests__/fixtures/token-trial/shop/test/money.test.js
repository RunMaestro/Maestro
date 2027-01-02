const { formatMoney, percentOf, roundCents } = require('../src/money');

same('formats dollars', formatMoney(123456), '$1234.56');
same('formats a refund', formatMoney(-250), '-$2.50');
same('formats yen with no decimals', formatMoney(980, 'JPY'), 'JPY 980');
same('rounds half a cent up', roundCents(2.5), 3);
for (let rate = 1; rate <= 25; rate++) {
	same(`takes ${rate} percent of 40.00`, percentOf(4000, rate), rate * 40);
}
same('gives back the tax of a refund to the cent', percentOf(-250, 9), -23);
for (let rate = 1; rate <= 25; rate++) {
	same(`gives back ${rate} percent of 40.00`, percentOf(-4000, rate), rate * -40);
}
