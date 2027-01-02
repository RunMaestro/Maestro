/**
 * @file heard-speech.test.ts
 *
 * What the user heard of an answer that was cut off. Speech is handed to the
 * speaker faster than it plays, so this must never claim a word that had not
 * sounded yet.
 */

import { describe, expect, it } from 'vitest';

import { HeardSpeech } from '../../../../main/acappella/speech/heard-speech';
import type { TtsChunk } from '../../../../shared/acappella/providers';

/** A clip of `ms` milliseconds: 1 kHz, 2 bytes a sample. */
function clip(index: number, text: string, ms: number): TtsChunk {
	return {
		utteranceId: 'u',
		index,
		text,
		format: 'pcm16',
		audio: new Uint8Array(ms * 2),
		sampleRate: 1_000,
	};
}

describe('HeardSpeech', () => {
	it('counts only what has sounded when everything was handed over at once', () => {
		const heard = new HeardSpeech();
		heard.begin();
		heard.add(clip(0, 'One two.', 1_000), 0);
		heard.add(clip(1, 'Three four.', 1_000), 0);
		expect(heard.text(0, null)).toBe('');
		expect(heard.text(1_000, null)).toBe('One two.');
		expect(heard.text(1_600, null)).toBe('One two. Three');
		expect(heard.text(5_000, null)).toBe('One two. Three four.');
	});

	it('does not count a gap between two pieces as speech', () => {
		const heard = new HeardSpeech();
		heard.begin();
		heard.add(clip(0, 'One two.', 1_000), 0);
		heard.add(clip(1, 'Three four.', 1_000), 9_000);
		expect(heard.text(9_000, null)).toBe('One two.');
	});

	it('never counts a word that was cut in half', () => {
		const heard = new HeardSpeech();
		heard.begin();
		heard.add(clip(0, 'build, test, announce', 2_100), 0);
		// 1,700 ms is inside "announce".
		expect(heard.text(1_700, null)).toBe('build, test,');
	});

	it('believes the speaker when it has more left than the clock says', () => {
		const heard = new HeardSpeech();
		heard.begin();
		heard.add(clip(0, 'One two.', 1_000), 0);
		heard.add(clip(1, 'Three four.', 1_000), 0);
		// The device was slow to start: by the clock all of it, by the speaker half.
		expect(heard.text(2_000, 1_000)).toBe('One two.');
		// And a queue that reports late cannot make it more than the clock allows.
		expect(heard.text(1_000, 0)).toBe('One two.');
	});

	it('ignores the queue once another line stands behind the answer', () => {
		const heard = new HeardSpeech();
		heard.begin();
		heard.add(clip(0, 'One two.', 1_000), 0);
		heard.follow();
		expect(heard.text(1_000, 700)).toBe('One two.');
	});

	it('stays where the sound was stopped', () => {
		const heard = new HeardSpeech();
		heard.begin();
		heard.add(clip(0, 'One two.', 1_000), 0);
		heard.add(clip(1, 'Three four.', 1_000), 0);
		heard.stop(1_000, null);
		heard.add(clip(2, 'Five.', 100), 1_000);
		expect(heard.text(9_000, null)).toBe('One two.');
	});

	it('joins the chunks of one sentence, and takes silent speech as heard', () => {
		const heard = new HeardSpeech();
		heard.begin();
		heard.add(clip(0, 'One two.', 500), 0);
		heard.add(clip(0, 'One two.', 500), 0);
		expect(heard.text(1_000, null)).toBe('One two.');
		heard.begin();
		heard.add({ ...clip(0, 'Silent words.', 0), format: 'none', audio: null }, 0);
		expect(heard.text(0, null)).toBe('Silent words.');
	});
});
