const { formatMoney } = require('./money');

const row = (label, cents) => `${label.padEnd(24)}${formatMoney(cents).padStart(12)}`;

/** The printed receipt of an invoice. A row that is zero is left out, the total never. */
function renderReceipt(invoice) {
	const rows = [
		...invoice.lines.map((line) => row(`${line.quantity} x ${line.sku}`, line.netCents)),
		...[
			['Tax', invoice.taxCents],
			['Shipping', invoice.shippingCents],
		]
			.filter(([, cents]) => cents !== 0)
			.map(([label, cents]) => row(label, cents)),
		row('Total', invoice.totalCents),
	];
	return `Receipt ${invoice.id}\n${rows.join('\n')}\n`;
}

module.exports = { renderReceipt };
