/** Amounts are whole cents. A refund is a negative amount. */

const CURRENCIES = {
	USD: { symbol: '$', digits: 2 },
	EUR: { symbol: 'EUR ', digits: 2 },
	GBP: { symbol: 'GBP ', digits: 2 },
	JPY: { symbol: 'JPY ', digits: 0 },
};

/** Round to a whole cent. Half a cent goes away from zero, so a refund mirrors its sale. */
function roundCents(value) {
	return Math.sign(value) * Math.round(Math.abs(value));
}

/** `rate` percent of an amount, in whole cents. */
function percentOf(cents, rate) {
	return roundCents((cents * rate) / 100);
}

function formatMoney(cents, currency = 'USD') {
	const { symbol, digits } = CURRENCIES[currency];
	const amount = (Math.abs(cents) / 10 ** digits).toFixed(digits);
	return `${cents < 0 ? '-' : ''}${symbol}${amount}`;
}

module.exports = { CURRENCIES, formatMoney, percentOf, roundCents };
