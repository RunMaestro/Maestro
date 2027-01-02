const { SERVICES } = require('./shipping');

const KNOWN_FIELDS = ['id', 'lines', 'discountRate', 'taxRate', 'service'];

/** What is wrong with an order, as a list of sentences. An empty list is a good order. */
function orderProblems(order) {
	const problems = Object.keys(order)
		.filter((field) => !KNOWN_FIELDS.includes(field))
		.map((field) => `unknown field "${field}"`);
	if (!order.id) problems.push('no id');
	if (!order.lines?.length) problems.push('no lines');
	for (const { sku, quantity } of order.lines ?? []) {
		if (!Number.isInteger(quantity) || quantity < 1) problems.push(`bad quantity for ${sku}`);
	}
	if (!SERVICES[order.service]) problems.push(`no shipping service "${order.service}"`);
	return problems;
}

module.exports = { orderProblems };
