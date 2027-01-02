const { orderProblems } = require('../src/orders');

const good = {
	id: 'A-1',
	lines: [{ sku: 'SKU-1', quantity: 1, unitCents: 100 }],
	taxRate: 8,
	service: 'standard',
};

same('accepts a good order', orderProblems(good), []);
same('wants a line', orderProblems({ ...good, lines: [] }), ['no lines']);
same('wants a known service', orderProblems({ ...good, service: 'drone' }), [
	'no shipping service "drone"',
]);
same('names a field it does not know', orderProblems({ ...good, colour: 'red' }), [
	'unknown field "colour"',
]);
