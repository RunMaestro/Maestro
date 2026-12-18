import { stripEmojis } from '../emojiUtils';
import { stripMarkdown } from '../markdown';
import { stripAnsiCodes } from '../stringUtils';

/**
 * Written presentation to spoken prose, shared by sessions and notices.
 * Keep punctuation, accents, numbers and units: each voice's native front end
 * owns their pronunciation. Do not send SSML to a provider that expects text.
 */
export function prepareSpeechText(text: string): string {
	const prose = stripAnsiCodes(text)
		// Code/diagrams and images belong to the written answer, not the speaker.
		.replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1\s*$/gm, ' ')
		.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
		.replace(/^\s*::[\w-]+\{[^\n]*\}\s*$/gm, ' ')
		.replace(/\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/g, '')
		// Strip markup before markdown so an HTML attribute cannot become speech.
		.replace(/<\/?[A-Za-z][^>]*>/g, '')
		.replace(
			/&(amp|lt|gt|quot|apos|nbsp);/g,
			(_, entity: string) =>
				({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[entity] ?? ''
		);
	const plain = stripEmojis(stripMarkdown(prose, { tables: 'flatten' }))
		.replace(/https?:\/\/\S+/g, ' ')
		.replace(/^\s*(?:[-+*]\s+|\d+[.)]\s+)(?:\[[ xX]\]\s*)?/gm, '')
		.replace(/^\s*[-*_]{3,}\s*$/gm, '')
		.replace(/\s+([,.;:!?])/g, '$1')
		.replace(/\s+/g, ' ')
		.trim();
	return /[\p{L}\p{N}]/u.test(plain) ? plain : '';
}

/**
 * A spoken phrase with casing, punctuation and spacing removed, for matching.
 *
 * Recognisers differ on all three - "That's it." and "thats it" are the same
 * intent - and the apostrophe is the one that matters most, because whether a
 * transcript contains one is a property of the engine rather than of the
 * speaker. Shared by the send phrases and the operator commands, so a phrase
 * that matches one matches the other the same way.
 */
export function normalizeSpokenPhrase(text: string): string {
	return text
		.toLowerCase()
		.replace(/[‘’']/g, '')
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();
}

const SPOKEN_CARDINALS = [
	'one',
	'two',
	'three',
	'four',
	'five',
	'six',
	'seven',
	'eight',
	'nine',
	'ten',
	'eleven',
	'twelve',
];

const SPOKEN_ORDINALS = [
	'first',
	'second',
	'third',
	'fourth',
	'fifth',
	'sixth',
	'seventh',
	'eighth',
	'ninth',
	'tenth',
	'eleventh',
	'twelfth',
];

/** A spoken count or place: its value, and whether it was said as a place ("third", "3rd"). */
export interface SpokenNumber {
	value: number;
	ordinal: boolean;
}

/**
 * One normalized word (see {@link normalizeSpokenPhrase}) read as a number:
 * "one" to "twelve", "first" to "twelfth", digits ("3"), and digits with an
 * ordinal suffix ("3rd"). Null for anything else, including zero. Homophones
 * ("to", "for") are not numbers here: only a grammar that has ruled out the
 * preposition may read them as one.
 */
export function spokenNumber(word: string): SpokenNumber | null {
	const cardinal = SPOKEN_CARDINALS.indexOf(word);
	if (cardinal !== -1) return { value: cardinal + 1, ordinal: false };
	const ordinal = SPOKEN_ORDINALS.indexOf(word);
	if (ordinal !== -1) return { value: ordinal + 1, ordinal: true };
	const digits = /^(\d{1,3})(st|nd|rd|th)?$/.exec(word);
	if (!digits) return null;
	const value = Number(digits[1]);
	return value > 0 ? { value, ordinal: digits[2] !== undefined } : null;
}
