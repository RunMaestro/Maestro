const { addDays } = require('../src/dates');
const { arrivalDay, shippingCents } = require('../src/shipping');

same('adds fuel to the base rate', shippingCents('standard', 1000), 554);
same('never waives express', shippingCents('express', 100000), 1674);

// Placed Monday to Sunday: how many days later express arrives.
const express = [2, 2, 2, 4, 4, 3, 2];
const standard = [7, 7, 7, 7, 7, 6, 5];
for (let at = 0; at < 21; at++) {
	const day = addDays('2026-06-01', at);
	same(`express placed ${day}`, arrivalDay('express', day), addDays(day, express[at % 7]));
	same(`standard placed ${day}`, arrivalDay('standard', day), addDays(day, standard[at % 7]));
}
same('waits for a holiday', arrivalDay('pickup', '2026-06-01', ['2026-06-02']), '2026-06-03');
