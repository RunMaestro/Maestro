const { parseCsv } = require('../src/csv');

same('reads plain rows', parseCsv('a,b\n1,2\n'), [
	['a', 'b'],
	['1', '2'],
]);
same('keeps an empty last field', parseCsv('a,\n'), [['a', '']]);
same('reads a file with no line break at its end', parseCsv('a,b'), [['a', 'b']]);
same('reads Windows line breaks', parseCsv('a,b\r\n1,2\r\n'), [
	['a', 'b'],
	['1', '2'],
]);
same('keeps a comma in quotes', parseCsv('"Oslo, Norway",1\n'), [['Oslo, Norway', '1']]);
same('keeps a line break in quotes', parseCsv('"two\nlines",1\n'), [['two\nlines', '1']]);

for (let count = 1; count <= 24; count++) {
	const rows = Array.from({ length: count }, (_, at) => [
		`SKU-${1000 + at}`,
		`${at * 3}`,
		'Bergen',
	]);
	const text = rows.map((row) => row.join(',')).join('\n');
	same(`reads an import of ${count} stock rows`, parseCsv(text), rows);
}

same('reads a doubled quote as one', parseCsv('"17"" monitor",2\n'), [['17" monitor', '2']]);

for (let width = 2; width <= 24; width++) {
	const row = Array.from({ length: width }, (_, at) => `c${at}`);
	same(`reads a header of ${width} columns`, parseCsv(row.join(',')), [row]);
}
