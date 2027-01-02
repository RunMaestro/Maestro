/**
 * @file acappella-own-voice.test.ts
 *
 * Telling Maestro's own voice, back from the speaker, from the user. Losing a word
 * of the user's costs more than an echo does, so a short line is always theirs.
 */

import { describe, expect, it } from 'vitest';

import {
	isBareStop,
	isDoubtfulLine,
	isOwnVoice,
	wordsAroundCut,
} from '../../shared/acappella/own-voice';
import { isVocabularyReadBack } from '../../shared/acappella/speech-vocabulary';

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

describe('isDoubtfulLine', () => {
	it.each(['Smart', 'So you', 'Sm', '\u30b7\u30e7', ''])('doubts %s', (heard) => {
		expect(isDoubtfulLine(heard, 'Smaller changes are easier')).toBe(true);
	});

	it.each(['Stop!', 'Wait.', 'yes', 'No', 'never mind', 'Hold on', 'What?', 'what about Docs'])(
		'believes %s',
		(heard) => {
			expect(isDoubtfulLine(heard, 'Smaller changes are easier')).toBe(false);
		}
	);

	it('doubts a word that the answer opens with', () => {
		expect(isDoubtfulLine('Yes', 'Yes, Backend has it')).toBe(true);
	});
});

describe('isBareStop', () => {
	it.each(['Stop.', 'stop, please', 'Okay, stop', 'Stop, stop!', "That's enough.", 'Be quiet'])(
		'knows "%s"',
		(line) => expect(isBareStop(line)).toBe(true)
	);

	it.each(['Wait', 'No', 'Stop the build', 'Stop Backend', 'Thanks', ''])(
		'leaves "%s" to the model',
		(line) => expect(isBareStop(line)).toBe(false)
	);
});

describe('isVocabularyReadBack', () => {
	const TERMS = ['Maestro', 'Backend', 'Docs (v2)', 'Auth', 'Jobs'];

	it.each([
		'Maestro, Backend, Docs (v2), Auth, Jobs',
		'maestro backend docs v2',
		'Backend, Docs (v2), Auth.',
	])('knows the hints in their order: %s', (text) => {
		expect(isVocabularyReadBack(text, TERMS)).toBe(true);
	});

	it.each(['Backend', 'Maestro, Backend', 'Auth, Backend, Jobs', 'Ask Backend, Docs v2, Auth', ''])(
		'leaves the user alone: %s',
		(text) => {
			expect(isVocabularyReadBack(text, TERMS)).toBe(false);
		}
	);
});
