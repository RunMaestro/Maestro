const { log } = require('./log');

/** The rows of a CSV text. A quoted field may hold commas, line breaks and `""` for a quote. */
function parseCsv(text) {
	const rows = [];
	let row = [];
	let field = '';
	let quoted = false;
	for (let at = 0; at < text.length; at++) {
		const char = text[at];
		if (quoted) {
			if (char !== '"') field += char;
			else if (text[at + 1] === '"') {
				field += '"';
				at++;
			} else quoted = false;
		} else if (char === '"') quoted = true;
		else if (char === ',') {
			row.push(field);
			field = '';
		} else if (char === '\n') {
			rows.push([...row, field]);
			row = [];
			field = '';
		} else if (char !== '\r') field += char;
	}
	if (field !== '' || row.length > 0) rows.push([...row, field]);
	log('csv', `${rows.length} rows from ${text.length} characters`);
	return rows;
}

module.exports = { parseCsv };
