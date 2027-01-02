const { buildInvoice } = require('../src/invoice');

const order = (lines, extra = {}) => ({
	id: 'A-1',
	lines: lines.map(([quantity, unitCents], at) => ({ sku: `SKU-${at}`, quantity, unitCents })),
	taxRate: 8,
	service: 'pickup',
	...extra,
});

for (let quantity = 1; quantity <= 25; quantity++) {
	const invoice = buildInvoice(order([[quantity, 250]], { id: `A-${100 + quantity}` }));
	same(`totals ${quantity} of one item`, invoice.totalCents, quantity * 270);
}
same('discounts before tax', buildInvoice(order([[1, 1000]], { discountRate: 10 })).taxCents, 72);
same(
	'taxes each line by itself',
	buildInvoice(
		order([
			[1, 106],
			[1, 106],
		])
	).taxCents,
	16
);
same(
	'does not tax shipping',
	buildInvoice(order([[1, 1000]], { service: 'express' })).totalCents,
	2754
);
same(
	'ships for free from 75.00',
	buildInvoice(order([[1, 7500]], { service: 'standard' })).shippingCents,
	0
);
