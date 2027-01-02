const { buildInvoice } = require('../src/invoice');
const { renderReceipt } = require('../src/receipt');

const receipt = (service) =>
	renderReceipt(
		buildInvoice({
			id: 'A-7',
			lines: [{ sku: 'LAMP', quantity: 2, unitCents: 1500 }],
			taxRate: 10,
			service,
		})
	);

same('prints each amount', receipt('express').split('\n'), [
	'Receipt A-7',
	'2 x LAMP                      $30.00',
	'Tax                            $3.00',
	'Shipping                      $16.74',
	'Total                         $49.74',
	'',
]);
same('leaves out shipping that is free', receipt('pickup').includes('Shipping'), false);
