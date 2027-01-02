/**
 * Whether what the microphone heard is Maestro's own voice coming back from the
 * speaker.
 *
 * The echo canceller is the first line, and takes most of it out. This is the
 * second: what is left can still be transcribed, and then the assistant would
 * answer itself. It compares words, so it needs enough of them to be sure. "Stop"
 * and "yes" are also words the assistant says, and losing one of those costs the
 * user more than an echo does, so {@link isOwnVoice} leaves a short line to the user.
 *
 * In the first second of an answer there are not enough words to compare. There,
 * {@link isDoubtfulLine} asks the other way round: is this something a user says to
 * stop or answer an assistant?
 */

import { normalizedEditSimilarity } from '../stringUtils';
import { matchTerminalRunAnswer } from './operator';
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

/** What a user says over the start of an answer, next to the yes, no and stop words. */
const CUT_IN_LINES: ReadonlySet<string> = new Set([
	'again',
	'enough',
	'go on',
	'next',
	'pause',
	'quiet',
	'skip',
	'sorry',
	'stop it',
	'stop talking',
	'thank you',
	'thanks',
	'what',
]);

/**
 * Whether a line that came from a cut in the first second of an answer is too short
 * to be believed. An echo cut that early is one or two words, often misheard, so it
 * matches nothing.
 *
 * @param sounding What was sounding at the cut. An answer that opens with "Yes" makes
 *   a "yes" an echo.
 */
export function isDoubtfulLine(heard: string, sounding: string): boolean {
	const line = normalizeSpokenPhrase(heard);
	const words = line.split(' ').filter(Boolean);
	if (words.length >= FEWEST_WORDS) return false;
	const opening = normalizeSpokenPhrase(sounding).split(' ').slice(0, words.length).join(' ');
	if (line === opening) return true;
	return matchTerminalRunAnswer(heard) === null && !CUT_IN_LINES.has(line);
}

/** What a user says to an assistant that should only be quiet. */
const BARE_STOPS: ReadonlySet<string> = new Set([
	'be quiet',
	'enough',
	'quiet',
	'stop',
	'stop it',
	'stop now',
	'stop talking',
	'thats enough',
]);

/**
 * Whether a line said over an answer asks for silence and nothing else. "Wait" and
 * "no" are not here: more follows those, or they answer something.
 */
export function isBareStop(heard: string): boolean {
	const line = normalizeSpokenPhrase(heard)
		.replace(/^(?:ok|okay) /, '')
		.replace(/ (?:please|stop)$/, '');
	return BARE_STOPS.has(line);
}
