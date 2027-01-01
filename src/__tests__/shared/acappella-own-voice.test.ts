/**
 * @file acappella-own-voice.test.ts
 *
 * Telling Maestro's own voice, back from the speaker, from the user. Losing a word
 * of the user's costs more than an echo does, so a short line is always theirs.
 */

import { describe, expect, it } from 'vitest';

import { isOwnVoice, wordsAroundCut } from '../../shared/acappella/own-voice';

const SAID =
	'The cobalt branch has the login fix. Should I send the tests to Backend, or stop here?';

describe('isOwnVoice', () => {
	it.each([
		'the cobalt branch has the login fix',
		'cobalt branch has the log in fix',
		'The cobalt branch, has the login fix.',
		'send the test to back end or stop',
	])('knows its own words, misheard or not: %s', (heard) => {
		expect(isOwnVoice(heard, SAID)).toBe(true);
	});

	it.each([
		'stop',
		'Stop here',
		'yes',
		'wait, which branch has it',
		'no, send the release notes to Docs',
		'the cobalt branch is the wrong one, use main',
		'',
	])('leaves the user alone: %s', (heard) => {
		expect(isOwnVoice(heard, SAID)).toBe(false);
	});

	it('has only what was sounding at the cut to compare with', () => {
		const heard = 'The cobalt branch has the login fix. Should I send the tests';
		const sounding = wordsAroundCut(SAID, heard);
		expect(isOwnVoice('send the tests to Backend', sounding)).toBe(true);
		expect(isOwnVoice('the cobalt branch has the login', sounding)).toBe(false);
		// Not the start of what was handed over: there is no cut to look around.
		expect(wordsAroundCut(SAID, 'Something else')).toBe('');
	});

	it('knows nothing when nothing was said', () => {
		expect(isOwnVoice('the cobalt branch has it', '')).toBe(false);
	});
});
