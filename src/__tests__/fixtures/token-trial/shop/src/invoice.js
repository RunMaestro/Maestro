const { log } = require('./log');
const { percentOf } = require('./money');
const { shippingCents } = require('./shipping');

/**
 * The invoice of an order: `{ id, lines: [{ sku, quantity, unitCents }],
 * discountRate, taxRate, service }`. Each line is discounted and taxed by
 * itself, and shipping is not taxed.
 */
function buildInvoice(order) {
	const lines = order.lines.map(({ sku, quantity, unitCents }) => {
		const grossCents = quantity * unitCents;
		const discountCents = percentOf(grossCents, order.discountRate ?? 0);
		const netCents = grossCents - discountCents;
		return { sku, quantity, netCents, discountCents, taxCents: percentOf(netCents, order.taxRate) };
	});
	const sum = (key) => lines.reduce((total, line) => total + line[key], 0);
	const netCents = sum('netCents');
	const shipping = shippingCents(order.service, netCents);
	const invoice = {
		id: order.id,
		lines,
		netCents,
		discountCents: sum('discountCents'),
		taxCents: sum('taxCents'),
		shippingCents: shipping,
		totalCents: netCents + sum('taxCents') + shipping,
	};
	log(
		'invoice',
		`${order.id}: ${lines.length} lines, net ${netCents}, total ${invoice.totalCents}`
	);
	return invoice;
}

module.exports = { buildInvoice };
