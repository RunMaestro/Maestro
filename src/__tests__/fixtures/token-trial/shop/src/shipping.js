const { addBusinessDays } = require('./dates');
const { log } = require('./log');
const { percentOf } = require('./money');

const SERVICES = {
	standard: { baseCents: 495, businessDays: 5 },
	express: { baseCents: 1495, businessDays: 2 },
	pickup: { baseCents: 0, businessDays: 1 },
};

const FREE_FROM_CENTS = 7500;
const FUEL_RATE = 12;

/** What shipping costs. Standard is free from a net amount of 75.00. */
function shippingCents(service, netCents) {
	const { baseCents } = SERVICES[service];
	if (service === 'standard' && netCents >= FREE_FROM_CENTS) return 0;
	return baseCents + percentOf(baseCents, FUEL_RATE);
}

/** The day an order placed on `day` arrives. */
function arrivalDay(service, day, holidays = []) {
	const arrival = addBusinessDays(day, SERVICES[service].businessDays, holidays);
	log('arrival', `${service} placed ${day} arrives ${arrival}`);
	return arrival;
}

module.exports = { SERVICES, arrivalDay, shippingCents };
