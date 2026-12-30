// Run every test/*.test.js and print each test as it ends.
const { readdirSync } = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');

let passed = 0;
let broken = 0;
let suite = '';

const show = (value) =>
	JSON.stringify(value, (_, item) => (item === undefined ? 'undefined' : item));

/** One test: it holds when both values are equal. */
global.same = (name, received, expected) => {
	if (isDeepStrictEqual(received, expected)) {
		passed++;
		console.log(`  ok    ${suite} > ${name}`);
		return;
	}
	broken++;
	console.log(`  BAD   ${suite} > ${name}`);
	console.log(`          expected ${show(expected)}`);
	console.log(`          received ${show(received)}`);
};

for (const file of readdirSync(__dirname).sort()) {
	if (!file.endsWith('.test.js')) continue;
	suite = file.replace('.test.js', '');
	console.log(`\ntest/${file}`);
	require(path.join(__dirname, file));
}
console.log(`\n${passed} tests passed, ${broken} did not`);
process.exitCode = broken > 0 ? 1 : 0;
