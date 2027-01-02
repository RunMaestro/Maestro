/**
 * @file acappella-english.test.ts
 *
 * Which lines the live model may have. A line in doubt must go to the router: the
 * checks around the live model read English and would let anything else through.
 */

import { describe, expect, it } from 'vitest';

import { isClearlyEnglish, isPlainlyForeign } from '../../shared/acappella/english';

const NAMES = ['Backend', 'Docs', 'Auth', 'Jobs'];

describe('isClearlyEnglish', () => {
	it.each([
		'Que hora es en Madrid',
		'Dile a Backend que ejecute las pruebas',
		'Was ist das hier',
		'Lance les tests sur Backend',
		'\u30c6\u30b9\u30c8\u3092\u5b9f\u884c\u3057\u3066',
		'please tell Backend \u30c6\u30b9\u30c8 now',
	])('keeps another language, or a mixed line, from the live model: %s', (line) => {
		expect(isClearlyEnglish(line, NAMES)).toBe(false);
	});

	it.each(['Backend', 'npm eslint vitest', '12 34', ''])(
		'takes a line in doubt for not English: "%s"',
		(line) => {
			expect(isClearlyEnglish(line, NAMES)).toBe(false);
		}
	);

	it.each([
		'Yes',
		'ok',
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
		expect(isClearlyEnglish('Tell Mercurio to look at this', ['Mercurio'])).toBe(true);
		expect(isClearlyEnglish('The Next One funciona bien', ['The Next One'])).toBe(false);
	});
});

describe('isPlainlyForeign', () => {
	it('knows another script, and leaves short answers alone', () => {
		expect(isPlainlyForeign('Backend \u306b\u9001\u308a\u307e\u3057\u305f')).toBe(true);
		expect(isPlainlyForeign('Cobalt.')).toBe(false);
	});
});
