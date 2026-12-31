/**
 * @file acappella-english.test.ts
 *
 * Which lines the live model may have. A line in doubt must go to the router: the
 * checks around the live model read English and would let anything else through.
 */

import { describe, expect, it } from 'vitest';

import { isClearlyEnglish, isPlainlyForeign } from '../../shared/acappella/english';
import { FARSI_LINES } from '../../../scripts/acappella-farsi-lines';

const NAMES = ['Backend', 'Docs', 'Auth', 'Jobs'];
const LINES = Object.values(FARSI_LINES).flatMap((line) => [
	line.farsi,
	line.latin,
	...(line.answer ? [line.answer.farsi, line.answer.latin] : []),
]);

describe('isClearlyEnglish', () => {
	it.each(LINES)('keeps Farsi from the live model: %s', (line) => {
		expect(isClearlyEnglish(line, NAMES)).toBe(false);
	});

	it.each([
		'backend ro bezan',
		// Nearly all of it is English, and one word is enough.
		'can you please tell them that this one is kheili better now',
		'please ino befrest be Docs',
		'can you tell Backend ke test ha ro run kone',
		'to backend test run kon',
		'man in ro mikham',
		'Que hora es en Madrid',
		'Was ist das hier',
		'سلام',
		'run the tests روی backend',
	])('keeps a mixed line or another language from it: %s', (line) => {
		expect(isClearlyEnglish(line, NAMES)).toBe(false);
	});

	it.each(['Backend', 'ok', 'in to be do', 'npm eslint vitest', '12 34', ''])(
		'takes a line in doubt for not English: "%s"',
		(line) => {
			expect(isClearlyEnglish(line, NAMES)).toBe(false);
		}
	);

	it.each([
		'Yes',
		'Thanks. Good work today.',
		'The login fix is on the cobalt branch, just so you know.',
		'Which branch was that again?',
		'In three full sentences, tell me why small releases are safer than big ones.',
		'Could you get Backend to run the whole test suite for me?',
		'So has Backend finished those tests already?',
		'Would you be so kind and bring me over to where Docs is at',
		'What did Docs say last?',
		'Say the word pineapple and nothing else.',
		'Which day is best for a release?',
		'Um, in the jobs tab, clean up the, you know, the old runs.',
		'I cut you off. What was the last step you got to say out loud? One word.',
		'Ask Docs what\u2019s left to do in the guide',
	])('lets plain English through: %s', (line) => {
		expect(isClearlyEnglish(line, NAMES)).toBe(true);
	});

	it('does not let a name decide, in either direction', () => {
		expect(isClearlyEnglish('Tell Salam to look at this', ['Salam'])).toBe(true);
		expect(isClearlyEnglish('The Next One kojast', ['The Next One'])).toBe(false);
	});
});

describe('isPlainlyForeign', () => {
	it('knows another script and Farsi in Latin letters, and leaves short answers alone', () => {
		expect(isPlainlyForeign('فرستادم به Backend.')).toBe(true);
		expect(isPlainlyForeign('Ferestadam, alan dare ejra mishe.')).toBe(true);
		expect(isPlainlyForeign('Cobalt.')).toBe(false);
		expect(isPlainlyForeign('Pineapple.')).toBe(false);
	});
});
