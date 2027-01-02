import { editDistance } from '../../shared/editDistance';
import { isSubsequence } from '../../shared/fuzzyMatch';

/** The shortest stem that still says which word was typed. */
const MIN_STEM_LENGTH = 3;

/** `word` without `ending`, or null when it has no such ending or too little is left. */
function withoutEnding(word: string, ending: RegExp): string | null {
	const stem = word.replace(ending, '');
	// "string" is not a form of "str".
	return stem !== word && stem.length >= MIN_STEM_LENGTH && /[aeiouy]/.test(stem) ? stem : null;
}

/**
 * A pattern for the plain English forms of a typed word: "sleeping" also finds
 * "sleep" and "sleeps", "running" finds "run", "retries" finds "retry". Whole
 * words only, so a short stem does not match inside longer words.
 *
 * Returns null for a term with no forms to try: a short one, or one that holds
 * digits or punctuation ("shift+enter", "h264"). Irregular forms ("slept") are
 * out of scope. Pass `word` in lower case.
 */
export function wordFormsPattern(word: string): RegExp | null {
	if (word.length < MIN_STEM_LENGTH || !/^[a-z]+$/.test(word)) return null;
	const forms = (stem: string, endings: string) => new RegExp(`\\b${stem}${endings}\\b`, 'i');

	const yStem = withoutEnding(word, /(?:ies|ied|y|ying)$/);
	if (yStem) return forms(yStem, '(?:y|ys|yed|ying|ies|ied)');

	// These endings hide whether the word ends in "e": "saving" is from "save" and
	// "sizes" from "size", but "sleeping" from "sleep" and "boxes" from "box". Both
	// are tried.
	const openStem = withoutEnding(word, /(?:ing|ed|(?<=s|x|z|ch|sh)es)$/);
	const base = openStem ?? withoutEnding(word, /(?<!s)s$/) ?? word;
	// The stem alone is a different word here: "theme" must not find "them".
	const eStem = withoutEnding(base, /e$/);
	if (eStem) return forms(eStem, '(?:e|es|ed|ing)');

	// A short verb doubles its last letter to take an ending: "run", "running".
	// "off" keeps both, or it would find "of".
	const single = base.length > MIN_STEM_LENGTH ? base.replace(/([^aeiou])\1$/, '$1') : base;
	return forms(
		`${single}${single.slice(-1)}?`,
		openStem ? '(?:s|e|es|ed|ing)?' : '(?:s|es|ed|ing)?'
	);
}

/**
 * Whether `term` is `word` with a small typing mistake, or with letters left
 * out ("slep" and "slp" for "sleep", "prvnt" for "prevent"). The first letter
 * must be right. In a short word a wrong letter makes another word ("clone",
 * "close"), so there only a missing, extra, or swapped one counts.
 */
export function isWordTypo(term: string, word: string): boolean {
	if (term[0] !== word[0] || word.length < 4) return false;
	if (term.length >= 4 && editDistance(term, word) === 1) {
		return term.length !== word.length || term.length >= 6 || sameLetters(term, word);
	}
	return (
		term.length >= word.length * 0.6 &&
		term[term.length - 1] === word[word.length - 1] &&
		isSubsequence(word, term)
	);
}

function sameLetters(a: string, b: string): boolean {
	return [...a].sort().join('') === [...b].sort().join('');
}
