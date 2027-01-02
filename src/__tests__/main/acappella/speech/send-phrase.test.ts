/**
 * @file send-phrase.test.ts
 *
 * The spoken "that's it, go". Two things have to be exactly right: it fires only
 * at the END of a turn (mid-sentence agreement is not a send signal), and what
 * survives is the request WITHOUT the phrase, because that string becomes the
 * prompt an agent receives.
 */

import { describe, it, expect } from 'vitest';
import {
	DEFAULT_SEND_PHRASES,
	matchDictationCommand,
	matchDictationStart,
	matchPendingControl,
	matchSendPhrase,
	normalisePhrase,
} from '../../../../main/acappella/speech/send-phrase';
import { PENDING_CONTROL_CONTENT_LINES } from '../../../fixtures/acappella/voice-lines';

/**
 * Everyday phrases a user might add. The matcher's rules are shown on these
 * rather than on the shipped default, which is one phrase chosen because nobody
 * says it by accident.
 */
const EVERYDAY = ["that's it", 'send it', 'go ahead'];

describe('matchSendPhrase', () => {
	it('strips the phrase and keeps the request', () => {
		const match = matchSendPhrase('fix the auth bug, go maestro');

		expect(match?.text).toBe('fix the auth bug');
		expect(match?.phrase).toBe('go maestro');
	});

	it('returns empty text when the whole turn was the signal', () => {
		// The common case: you pause, then say it on its own. Everything already
		// buffered is the request.
		const match = matchSendPhrase("That's it.", EVERYDAY);

		expect(match).not.toBeNull();
		expect(match?.text).toBe('');
	});

	it('does NOT fire mid-sentence', () => {
		// Agreeing and then carrying on is not a send signal. Only position tells
		// these apart, which is why the match is anchored to the end.
		expect(matchSendPhrase("that's it, the bug is in the auth module", EVERYDAY)).toBeNull();
		expect(matchSendPhrase('go ahead and look at the tests', EVERYDAY)).toBeNull();
		expect(matchSendPhrase('go maestro, then fix the tests')).toBeNull();
	});

	it('ignores casing, punctuation and apostrophes the recogniser chose', () => {
		// Whether a transcript contains an apostrophe is a property of the engine,
		// not of the speaker.
		expect(matchSendPhrase('run the tests. Thats it', EVERYDAY)?.text).toBe('run the tests');
		expect(matchSendPhrase("run the tests, that's IT!", EVERYDAY)?.text).toBe('run the tests');
		expect(matchSendPhrase('run the tests. Go, Maestro!')?.text).toBe('run the tests');
	});

	it('keeps the original wording of the request', () => {
		// Normalising is for MATCHING. The surviving text becomes a prompt, so the
		// user's capitals and punctuation have to come through untouched.
		const match = matchSendPhrase('Look at OAuth in the API repo, send it', EVERYDAY);

		expect(match?.text).toBe('Look at OAuth in the API repo');
	});

	it('prefers the longest phrase when two could match', () => {
		const match = matchSendPhrase('do the thing, go ahead', ['ahead', 'go ahead']);

		expect(match?.phrase).toBe('go ahead');
		expect(match?.text).toBe('do the thing');
	});

	it('returns null when nothing matches', () => {
		expect(matchSendPhrase('fix the auth bug')).toBeNull();
	});

	it('returns null for an empty utterance', () => {
		expect(matchSendPhrase('   ')).toBeNull();
	});

	it('ignores a blank configured phrase rather than matching everything', () => {
		// An empty phrase normalises to '', which every string ends with.
		expect(matchSendPhrase('anything at all', ['', '  '])).toBeNull();
	});

	it('handles a symbol between the request and the phrase', () => {
		expect(matchSendPhrase('fix the bug -- go maestro')?.text).toBe('fix the bug');
	});

	it('ships one phrase, and it fires', () => {
		expect([...DEFAULT_SEND_PHRASES]).toEqual(['go maestro']);
		expect(matchSendPhrase('do the work, go maestro')?.text).toBe('do the work');
	});

	it('does not send on the everyday phrases the default list used to hold', () => {
		// Each of these ends ordinary sentences. Shipped switched on, a request
		// that closed with "...so go ahead" lost two words and went early.
		for (const phrase of ['good to go', ...EVERYDAY, 'make it so']) {
			expect(matchSendPhrase(`do the work, ${phrase}`)).toBeNull();
		}
	});
});

describe('matchPendingControl', () => {
	it.each([
		['send it', 'send', 'send it'],
		['Send that.', 'send', 'send that'],
		["That's it!", 'send', "that's it"],
		['thats it', 'send', "that's it"],
		['Scratch that.', 'drop', 'scratch that'],
		['never mind', 'drop', 'never mind'],
		['Nevermind.', 'drop', 'nevermind'],
		['cancel that', 'drop', 'cancel that'],
		['Hold on...', 'wait', 'hold on'],
		['hang on', 'wait', 'hang on'],
		['Wait a second.', 'wait', 'wait a second'],
		['give me a second', 'wait', 'give me a second'],
	])('reads %j said on its own as %s', (text, control, phrase) => {
		expect(matchPendingControl(text)).toEqual({ control, phrase });
	});

	it('never reads a longer fragment that ends with one as the control', () => {
		// "write the email and send it" is content: the control is the WHOLE fragment.
		for (const line of PENDING_CONTROL_CONTENT_LINES) {
			expect(matchPendingControl(line)).toBeNull();
		}
	});

	it('reads ordinary words and empty text as nothing', () => {
		expect(matchPendingControl('send the report')).toBeNull();
		expect(matchPendingControl('wait for the build')).toBeNull();
		// Both can be the END of a request ("set the retry delay to ... one second").
		expect(matchPendingControl('Wait.')).toBeNull();
		expect(matchPendingControl('one second')).toBeNull();
		expect(matchPendingControl('')).toBeNull();
		expect(matchPendingControl('...')).toBeNull();
	});
});

describe('matchDictationStart', () => {
	it.each(['start dictating', 'Dictation mode.', 'Dictate!'])('arms on %j said alone', (text) => {
		expect(matchDictationStart(text)).toBe(true);
	});

	it('never arms on a longer fragment or on ordinary words', () => {
		expect(matchDictationStart('dictate the email to Sam')).toBe(false);
		expect(matchDictationStart('please start dictating now')).toBe(false);
		expect(matchDictationStart('')).toBe(false);
	});
});

describe('matchDictationCommand', () => {
	it.each([
		['new line', 'new-line', 'new line'],
		['New paragraph.', 'new-paragraph', 'new paragraph'],
		['Scratch that.', 'scratch', 'scratch that'],
		['send it', 'send', 'send it'],
		['Stop dictating.', 'stop', 'stop dictating'],
		['dictation off', 'stop', 'dictation off'],
		['end dictation', 'stop', 'end dictation'],
	])('reads %j said alone as %s', (text, command, phrase) => {
		expect(matchDictationCommand(text)).toEqual({ command, phrase });
	});

	it('reads everything else as words to type', () => {
		// Only the armed commands are commands: Operator verbs and the other
		// take-backs are dictated text.
		expect(matchDictationCommand('next tab')).toBeNull();
		expect(matchDictationCommand('never mind')).toBeNull();
		expect(matchDictationCommand('hold on')).toBeNull();
		expect(matchDictationCommand('write a new line of code')).toBeNull();
		expect(matchDictationCommand('then send it')).toBeNull();
		expect(matchDictationCommand('')).toBeNull();
	});
});

describe('normalisePhrase', () => {
	it('collapses casing, punctuation and spacing', () => {
		expect(normalisePhrase("  That's   IT!  ")).toBe('thats it');
	});

	it('reduces a string with nothing speakable in it to empty', () => {
		expect(normalisePhrase('!!! ...')).toBe('');
	});
});
