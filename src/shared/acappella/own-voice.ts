/**
 * Whether what the microphone heard is Maestro's own voice coming back from the
 * speaker.
 *
 * The echo canceller is the first line, and takes most of it out. This is the
 * second: what is left can still be transcribed, and then the assistant would
 * answer itself. It compares words, so it needs enough of them to be sure. "Stop"
 * and "yes" are also words the assistant says, and losing one of those costs the
 * user more than an echo does, so a short line is always taken for the user.
 */

import { normalizedEditSimilarity } from '../stringUtils';
import { normalizeSpokenPhrase } from './speech-text';

const FEWEST_WORDS = 3;
/** How much of a stretch of its speech a transcript has to match. A recogniser mishears an echo. */
const SAME_WORDS = 0.8;

/** Words on each side of a cut. More than sounds while the recogniser hears an echo. */
const WORDS_BEFORE_CUT = 8;
const WORDS_AFTER_CUT = 6;

/**
 * What was sounding when somebody spoke over an answer, and so all that an echo of it
 * can hold. What was said earlier is not: "ask Docs first" is also how a user answers
 * "Should I ask Docs first, or run the suite?".
 *
 * @param whole What was handed to the voice.
 * @param heard How far the sound had come. An estimate, so some words after it count.
 * @returns '' when `heard` is not the start of `whole`, and nothing can be said.
 */
export function wordsAroundCut(whole: string, heard: string): string {
	if (!whole || !whole.startsWith(heard)) return '';
	const wordsOf = (text: string): string[] => text.split(/\s+/).filter(Boolean);
	return [
		...wordsOf(heard).slice(-WORDS_BEFORE_CUT),
		...wordsOf(whole.slice(heard.length)).slice(0, WORDS_AFTER_CUT),
	].join(' ');
}

export function isOwnVoice(heard: string, spoken: string): boolean {
	const mine = normalizeSpokenPhrase(heard);
	const words = mine.split(' ').filter(Boolean);
	if (words.length < FEWEST_WORDS) return false;
	const said = normalizeSpokenPhrase(spoken).split(' ').filter(Boolean);
	// A word lost or split by the recogniser must not hide the match.
	for (const size of [words.length, words.length - 1, words.length + 1]) {
		for (let at = 0; at + size <= said.length; at++) {
			const stretch = said.slice(at, at + size).join(' ');
			if (normalizedEditSimilarity(mine, stretch) >= SAME_WORDS) return true;
		}
	}
	return false;
}
