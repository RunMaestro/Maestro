/**
 * Finding the wake phrase in something a recogniser wrote down.
 *
 * Two consumers ask the same question of text, and must answer it the same way:
 *
 *   - The transcription wake engine (`main/acappella/wake/transcription-wake.ts`)
 *     scores how well the phrase appears ANYWHERE in a short burst, to decide
 *     whether to open a session.
 *   - A live session in the Wake word listen mode asks whether an utterance was
 *     ADDRESSED to it: the phrase at the front, and what was said after it.
 *
 * Both compare the phrase against every run of transcript words as long as the
 * phrase, by character edit similarity, after the same normalisation the wake
 * settings use. So "Hey, Jarvis!" and "hey jarvis" match exactly, and a
 * recogniser's near miss ("hey jarvi") still matches.
 */

import { normalizedEditSimilarity } from '../stringUtils';
import { normalizeWakePhrase } from './voice-models';

/** Where the phrase best matches, over the transcript's normalised words. */
export interface WakePhraseMatch {
	/** Character edit similarity of the best window, 0 to 1. */
	similarity: number;
	/** First word of the window (inclusive). */
	start: number;
	/** One past the last word of the window. */
	end: number;
	/** How many words the phrase itself has. */
	phraseWords: number;
}

/**
 * The best match of `phrase` in `transcript`, or null when either is empty.
 *
 * @param options.maxStart Only windows starting at or before this word are
 *                         tried: how an utterance says the phrase "first".
 */
export function locateWakePhrase(
	phrase: string,
	transcript: string,
	options: { maxStart?: number } = {}
): WakePhraseMatch | null {
	const wanted = normalizeWakePhrase(phrase);
	const heard = normalizeWakePhrase(transcript);
	if (!wanted || !heard) return null;

	const phraseWords = wanted.split(' ').length;
	const words = heard.split(' ');
	if (words.length < phraseWords) {
		// Shorter than the phrase: the whole of it is the only window there is.
		return {
			similarity: normalizedEditSimilarity(wanted, heard),
			start: 0,
			end: words.length,
			phraseWords,
		};
	}

	const lastStart = Math.min(words.length - phraseWords, options.maxStart ?? Infinity);
	let best: WakePhraseMatch | null = null;
	for (let start = 0; start <= lastStart; start++) {
		const window = words.slice(start, start + phraseWords).join(' ');
		const similarity = normalizedEditSimilarity(wanted, window);
		if (!best || similarity > best.similarity) {
			best = { similarity, start, end: start + phraseWords, phraseWords };
		}
		if (similarity === 1) break;
	}
	return best;
}

/**
 * How close a window must be to count as the phrase being said to the session.
 * One misheard letter in a two-word phrase passes; "hey there" for "hey jarvis"
 * (about 0.6) does not.
 */
export const WAKE_ADDRESS_MIN_SIMILARITY = 0.8;

/**
 * Words allowed in front of the phrase: "um, hey jarvis" and "okay hey jarvis"
 * are still addressed. Any more and the phrase was mentioned, not said to it.
 */
export const WAKE_ADDRESS_MAX_LEAD_WORDS = 2;

/** An utterance said to the session, with the phrase taken off the front. */
export interface WakeAddress {
	/** What was said after the phrase, in the recogniser's own words. Empty for the phrase alone. */
	rest: string;
}

/**
 * Whether `transcript` opens with the wake phrase, and what follows it.
 *
 * The rest is cut from the ORIGINAL text, not the normalised copy, so the
 * request keeps the capitals and punctuation an agent would see in a typed one.
 */
export function findWakeAddress(transcript: string, phrase: string): WakeAddress | null {
	const match = locateWakePhrase(phrase, transcript, { maxStart: WAKE_ADDRESS_MAX_LEAD_WORDS });
	if (!match || match.similarity < WAKE_ADDRESS_MIN_SIMILARITY) return null;
	// "hey" is not "hey jarvis", however similar the one word it has.
	if (match.end - match.start < match.phraseWords) return null;

	// Walk the original tokens, counting the same words the normaliser does (runs
	// of letters and digits), to the one the phrase ends in. That token may run
	// on past the phrase ("jarvis,open"), so the cut is made inside it.
	const tokens = transcript.trim().split(/\s+/).filter(Boolean);
	let wordsBefore = 0;
	let rest: string | null = null;
	for (let index = 0; index < tokens.length; index++) {
		const words = [...tokens[index].matchAll(/[\p{L}\p{N}]+/gu)];
		if (wordsBefore + words.length >= match.end) {
			const last = words[match.end - wordsBefore - 1];
			const remainder = tokens[index].slice((last.index ?? 0) + last[0].length);
			rest = [remainder, ...tokens.slice(index + 1)].join(' ').replace(/^[\s,.;:!?-]+/, '');
			break;
		}
		wordsBefore += words.length;
	}
	if (rest === null) return null;
	return { rest };
}
