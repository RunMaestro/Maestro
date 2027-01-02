// Print one of the records kept in var/.
const { readFileSync, readdirSync } = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'var');
const name = process.argv[2];
const file = readdirSync(dir).find((entry) => path.parse(entry).name === name);
if (!file) {
	console.error(`No record "${name}" in var/.`);
	process.exit(1);
}
process.stdout.write(readFileSync(path.join(dir, file), 'utf-8'));
