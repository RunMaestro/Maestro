/**
 * @file acappella-wake-address.test.ts
 *
 * Whether an utterance was said TO the session in Wake word mode, and what the
 * request was once the phrase is taken off. The failures this pins are the two
 * that make the mode useless: a conversation in the room taken down as a prompt
 * (a false address), and the phrase left on the front of what an agent receives.
 */

import { describe, it, expect } from 'vitest';
import {
	findWakeAddress,
	locateWakePhrase,
	WAKE_ADDRESS_MAX_LEAD_WORDS,
} from '../../shared/acappella/wake-address';

describe('findWakeAddress', () => {
	it('takes the phrase off the front and keeps the request in its own words', () => {
		expect(findWakeAddress('Hey Jarvis, go to Backend.', 'hey jarvis')).toEqual({
			rest: 'go to Backend.',
		});
	});

	it('hears the phrase on its own as an address with nothing after it', () => {
		expect(findWakeAddress('Hey, Jarvis!', 'Hey Jarvis')).toEqual({ rest: '' });
	});

	it('forgives a recogniser near miss', () => {
		expect(findWakeAddress('hey jarvi next unread', 'hey jarvis')).toEqual({
			rest: 'next unread',
		});
	});

	it('allows a little in front of the phrase, and no more', () => {
		expect(findWakeAddress('um okay hey jarvis next unread', 'hey jarvis')?.rest).toBe(
			'next unread'
		);
		const lead = Array.from({ length: WAKE_ADDRESS_MAX_LEAD_WORDS + 1 }, () => 'so').join(' ');
		// Mentioned mid-sentence, not said to it.
		expect(findWakeAddress(`${lead} hey jarvis next unread`, 'hey jarvis')).toBeNull();
	});

	it('ignores speech that does not open with the phrase', () => {
		expect(findWakeAddress('hey there, how was lunch', 'hey jarvis')).toBeNull();
		expect(findWakeAddress('I told Jarvis about it', 'hey jarvis')).toBeNull();
	});

	it('never counts part of the phrase as the phrase', () => {
		expect(findWakeAddress('hey', 'hey jarvis')).toBeNull();
	});

	it('cuts the request at the right token when punctuation joins two words', () => {
		expect(findWakeAddress('hey jarvis,open settings', 'hey jarvis')).toEqual({
			rest: 'open settings',
		});
		expect(findWakeAddress('hey-jarvis open settings', 'hey jarvis')).toEqual({
			rest: 'open settings',
		});
	});

	it('answers nothing for empty input', () => {
		expect(findWakeAddress('', 'hey jarvis')).toBeNull();
		expect(findWakeAddress('hey jarvis', '')).toBeNull();
	});
});

describe('locateWakePhrase', () => {
	it('finds the best window anywhere, for the transcription wake engine', () => {
		expect(locateWakePhrase('hey jarvis', 'so I said hey jarvis to it')).toMatchObject({
			similarity: 1,
			start: 3,
			end: 5,
		});
	});

	it('compares the whole of a transcript shorter than the phrase', () => {
		const match = locateWakePhrase('hey jarvis', 'jarvis');
		expect(match?.end).toBe(1);
		expect(match?.similarity).toBeLessThan(1);
	});
});
