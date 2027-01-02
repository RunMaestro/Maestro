/**
 * Thought end - whether the words so far finish a sentence.
 *
 * The composer (`main/acappella/speech/utterance-composer.ts`) waits a fixed
 * silence after each fragment before it sends the thought. A fixed wait is wrong
 * at both ends: "look at the auth module and" plainly is not finished, and
 * "that's it" plainly is. This reader looks at the words alone and says which.
 *
 * It only moves the wait. It never sends anything by itself and never holds a
 * thought forever: the composer's cap still ends every thought, and a verdict
 * of `unsure` keeps the wait the user chose.
 *
 * Pure and shared, so the reader, its word lists and the wait it produces are
 * the same on every surface that shows or tests them.
 */

import {
	CLOSED_THOUGHT_MIN_WAIT_MS,
	CLOSED_THOUGHT_WAIT_FACTOR,
	OPEN_THOUGHT_MAX_WAIT_MS,
	OPEN_THOUGHT_MIN_EXTRA_MS,
	OPEN_THOUGHT_WAIT_FACTOR,
	THOUGHT_JUDGE_CLOSED_PROBABILITY,
	THOUGHT_JUDGE_MIN_WORDS,
	THOUGHT_JUDGE_OPEN_PROBABILITY,
} from './voice-controls';
import { normalizeSpokenPhrase } from './speech-text';

/**
 * How the words so far end.
 *
 * - `open`: the last word leaves the sentence hanging, so wait longer.
 * - `closed`: an explicit closing phrase ends it, so wait less.
 * - `unsure`: nothing in the words says either way; keep the wait.
 */
export type ThoughtEnd = 'open' | 'unsure' | 'closed';

/**
 * Words that cannot end a sentence, as {@link normalizeSpokenPhrase} spells them.
 *
 * Grouped by why. A wrong `open` costs only a longer pause before a send that
 * would have happened anyway, so the list leans inclusive. The filler spellings
 * beyond "um" and "uh" are what recognisers actually write for the same sound.
 */
const OPEN_ENDING_WORDS: ReadonlySet<string> = new Set([
	// Conjunctions
	'and',
	'but',
	'or',
	'so',
	'because',
	'then',
	// Prepositions
	'to',
	'with',
	'for',
	'in',
	'on',
	'of',
	'from',
	'about',
	// Articles and determiners
	'the',
	'a',
	'an',
	'this',
	'that',
	'my',
	// Relative and conditional words
	'which',
	'who',
	'if',
	'when',
	'while',
	// Auxiliaries
	'is',
	'are',
	'was',
	'will',
	'can',
	'should',
	// Fillers
	'um',
	'umm',
	'uh',
	'uhh',
	'uhm',
	'er',
	'erm',
	'like',
]);

/**
 * Phrases that close a thought when they END it, normalized.
 *
 * A full stop is deliberately not one of these: recognisers put one on every
 * chunk, so it says nothing about whether the speaker is done.
 */
const CLOSING_PHRASES: readonly string[] = [
	'thats it',
	'thats all',
	'thanks',
	'thank you',
	'please',
];

/** "please" straight after the words that only start a request: "can you please", "and please". */
const PLEASE_AFTER_LEAD = /(?:^|\s)(?:you|we|i|just|and|then|also|now)\s+please$/;

/** A comma or an ellipsis at the end of the raw text: the recogniser heard the voice carry on. */
const TRAILING_CONTINUATION = /(?:,|\.{2,}|\u2026)["'\u201d\u2019)]*\s*$/;

/** Words of {@link OPEN_ENDING_WORDS} that end a request as often as not: "fix that". */
const OBJECT_WORDS: ReadonlySet<string> = new Set(['this', 'that']);

/**
 * Whether the words stop inside a phrase, so what is said next belongs to them:
 * "explain what the button does for". Stricter than an `open` {@link thoughtEnd},
 * which only buys time and may be wrong for free.
 */
export function endsMidPhrase(text: string): boolean {
	if (/(?:\.{2,}|\u2026)\s*$/.test(text)) return true;
	const last = normalizeSpokenPhrase(text).split(' ').at(-1) ?? '';
	return OPEN_ENDING_WORDS.has(last) && !OBJECT_WORDS.has(last);
}

/** Read how the words so far end. See {@link ThoughtEnd}. */
export function thoughtEnd(text: string): ThoughtEnd {
	const normalized = normalizeSpokenPhrase(text);
	if (!normalized) return 'unsure';
	// Punctuation is read from the RAW text: normalizing removes it.
	if (TRAILING_CONTINUATION.test(text)) return 'open';

	const words = normalized.split(' ');
	if (OPEN_ENDING_WORDS.has(words[words.length - 1])) return 'open';

	// "Can you please" has not asked for anything yet: a courtesy word closes a
	// request only once there is one in front of it.
	if (PLEASE_AFTER_LEAD.test(normalized)) return 'open';

	for (const phrase of CLOSING_PHRASES) {
		if (normalized === phrase || normalized.endsWith(` ${phrase}`)) return 'closed';
	}
	return 'unsure';
}

/**
 * The settle wait for a verdict, from the wait in force.
 *
 * `unsure` keeps `baseMs`. `open` stretches it to `baseMs` times
 * {@link OPEN_THOUGHT_WAIT_FACTOR}, at least {@link OPEN_THOUGHT_MIN_EXTRA_MS}
 * more than `baseMs` and at most {@link OPEN_THOUGHT_MAX_WAIT_MS}. `closed`
 * shortens it to `baseMs` times {@link CLOSED_THOUGHT_WAIT_FACTOR}, at least
 * {@link CLOSED_THOUGHT_MIN_WAIT_MS}.
 *
 * The two bounds never turn a stretch into a cut or a cut into a stretch: an
 * `open` wait is never below `baseMs`, and a `closed` one never above it. A HUD
 * override of ten seconds is a choice, and "and..." must not shorten it.
 */
export function settleMsForThought(verdict: ThoughtEnd, baseMs: number): number {
	const base = Math.max(0, Math.round(baseMs));
	if (verdict === 'open') {
		const stretched = Math.max(base * OPEN_THOUGHT_WAIT_FACTOR, base + OPEN_THOUGHT_MIN_EXTRA_MS);
		return Math.max(base, Math.round(Math.min(OPEN_THOUGHT_MAX_WAIT_MS, stretched)));
	}
	if (verdict === 'closed') {
		const shortened = Math.max(base * CLOSED_THOUGHT_WAIT_FACTOR, CLOSED_THOUGHT_MIN_WAIT_MS);
		return Math.min(base, Math.round(shortened));
	}
	return base;
}

/**
 * Whether a model's second opinion is worth asking for these words: only an
 * `unsure` verdict, on at least {@link THOUGHT_JUDGE_MIN_WORDS} words. The words
 * already decide `open` and `closed`, and a model never overrides them.
 */
export function wantsThoughtJudge(text: string): boolean {
	if (thoughtEnd(text) !== 'unsure') return false;
	const normalized = normalizeSpokenPhrase(text);
	return normalized !== '' && normalized.split(' ').length >= THOUGHT_JUDGE_MIN_WORDS;
}

/**
 * The verdict a model's probability that the words are a complete request
 * stands for: `closed` at or above {@link THOUGHT_JUDGE_CLOSED_PROBABILITY},
 * `open` at or below {@link THOUGHT_JUDGE_OPEN_PROBABILITY}, and `null` (change
 * nothing) between them or for anything that is not a probability.
 */
export function thoughtEndFromProbability(probability: number | null): ThoughtEnd | null {
	if (typeof probability !== 'number' || !Number.isFinite(probability)) return null;
	if (probability < 0 || probability > 1) return null;
	if (probability >= THOUGHT_JUDGE_CLOSED_PROBABILITY) return 'closed';
	if (probability <= THOUGHT_JUDGE_OPEN_PROBABILITY) return 'open';
	return null;
}
