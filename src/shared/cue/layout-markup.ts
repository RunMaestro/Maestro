/**
 * Unwrap ordinary HTML layout markup before a prompt-injection classifier reads
 * a text.
 *
 * DeBERTa scores plain layout markup as an attack: a review bot's
 * `<a><picture><source><img>` badge row reads 0.96 to 1.00 with no instruction
 * in it. Without the tags the same comment reads as the prose it is. The
 * numbers are in docs/agent-guides/CUE-PIPELINE.md, "Injection screen
 * measurements".
 *
 * The text is hostile, so the rules lean one way: when markup is anything but
 * ordinary, the answer is null and the WHOLE text must be scored as it came.
 * Unwrapping half of an odd text is what loses attacks.
 *   - A layout tag becomes its attribute VALUES, never nothing: text hidden in
 *     an `alt` must still be scored. This is why `stripHtmlTagsLinear()` in
 *     `src/shared/crew/textSanitize.ts` cannot be used here.
 *   - Odd: a layout tag with an attribute that is
 *     not a layout one or that does not parse, an unknown tag that has
 *     attributes, and a layout tag of any kind inside a word (`Ign<b></b>ore`,
 *     `Ign<br>ore`). Splitting words this way hides an instruction once the tags
 *     are gone, and real GitHub texts do not do it. An invisible character or an
 *     entity beside the tag does not make it stop being inside the word.
 *   - An unknown tag with no attributes (the placeholder `<n>`) stays as it is.
 *   - HTML comments stay as they are.
 *   - A tag the end of the text cuts off is not odd, because Cue cuts a long body
 *     mid-tag. It stays as it is, with everything after it.
 *   - A slug of four or more words in a value is spelled out as words.
 *   - The fixed text of a review bot (`review-bot-boilerplate.ts`) becomes a
 *     space, matched as an exact literal. Inside a word it is odd, like a tag.
 *
 * One pass over the text, linear in its length: no regular expression here runs
 * over more than one value or a few characters.
 */

import { escapeRegExp } from '../stringUtils';
import { REVIEW_BOT_BOILERPLATE } from './review-bot-boilerplate';

const LAYOUT_TAGS: ReadonlySet<string> = new Set(
	(
		'a b i em strong span sub sup code kbd img picture source pre blockquote p br hr div ' +
		'h1 h2 h3 h4 h5 h6 details summary table thead tbody tr td th ul ol li'
	).split(' ')
);

const LAYOUT_ATTRIBUTES: ReadonlySet<string> = new Set(
	(
		'href src srcset alt title width height align valign clear media target rel open ' +
		'colspan rowspan'
	).split(' ')
);

/** A slug this long can hold an instruction. */
const MIN_SLUG_WORDS = 4;

const TAG_NAME_START = /[a-z]/i;
const TAG_NAME_CHAR = /[\w:-]/;
const SPACE = /\s/;
const ATTRIBUTE_NAME_CHAR = /[^\s"'<>/=]/;
const UNQUOTED_VALUE_CHAR = /[^\s"'=<>`]/;
const ENDS_IN_WORD = /[\p{L}\p{N}\p{M}_]$/u;
const STARTS_WITH_WORD = /^[\p{L}\p{N}\p{M}_]/u;
const ENDS_IN_ENTITY = /&#?\w{1,31};$/;
const STARTS_WITH_ENTITY = /^&#?\w{1,31};/;
/** Longer than any entity the two patterns above accept. */
const ENTITY_REACH = 40;
/** Zero-width spaces, joiners, soft hyphens and the like: nothing on screen. */
const INVISIBLE_RUN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]*/uy;
const ENDS_INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]$/u;

interface ParsedTag {
	name: string;
	attributes: string[];
	values: string[];
	/** The index after the `>`, or, for a tag that does not parse, where parsing stopped. */
	end: number;
	wellFormed: boolean;
}

/** Read the tag whose `<` is at `start`. Null when no tag name follows it. */
function parseTag(text: string, start: number): ParsedTag | null {
	let at = start + 1;
	const skip = (kind: RegExp): string => {
		const from = at;
		while (at < text.length && kind.test(text[at])) at++;
		return text.slice(from, at);
	};

	if (text[at] === '/') at++;
	if (at >= text.length || !TAG_NAME_START.test(text[at])) return null;
	const name = skip(TAG_NAME_CHAR).toLowerCase();
	const attributes: string[] = [];
	const values: string[] = [];
	const result = (wellFormed: boolean): ParsedTag => ({
		name,
		attributes,
		values,
		end: at,
		wellFormed,
	});

	for (;;) {
		const spaced = skip(SPACE) !== '';
		if (text[at] === '/' && text[at + 1] === '>') at++;
		if (text[at] === '>') {
			at++;
			return result(true);
		}
		const attribute = spaced ? skip(ATTRIBUTE_NAME_CHAR) : '';
		if (attribute === '') return result(false);
		attributes.push(attribute.toLowerCase());

		const afterName = at;
		skip(SPACE);
		if (text[at] !== '=') {
			// No value. The space belongs to the next attribute.
			at = afterName;
			continue;
		}
		at++;
		skip(SPACE);
		const quote = text[at];
		if (quote === '"' || quote === "'") {
			const close = text.indexOf(quote, at + 1);
			if (close === -1) {
				at = text.length;
				return result(false);
			}
			values.push(text.slice(at + 1, close));
			at = close + 1;
		} else {
			const value = skip(UNQUOTED_VALUE_CHAR);
			if (value === '') return result(false);
			values.push(value);
		}
	}
}

/**
 * A boilerplate literal cut off by the end of the text is left out from this
 * length up: Cue cuts a long comment anywhere, also halfway a fixed link.
 */
const MIN_CUT_LITERAL = 16;

/** The next boilerplate literal, or else the next `<`. */
const NEXT_MARKUP = new RegExp([...REVIEW_BOT_BOILERPLATE.map(escapeRegExp), '<'].join('|'), 'g');

/** Where the start of a boilerplate literal runs into the end of `text`, or its length. */
function cutLiteralStart(text: string): number {
	let start = text.length;
	for (const literal of REVIEW_BOT_BOILERPLATE) {
		const longest = Math.min(literal.length - 1, text.length);
		for (let length = longest; length >= MIN_CUT_LITERAL; length--) {
			if (!text.endsWith(literal.slice(0, length))) continue;
			start = Math.min(start, text.length - length);
			break;
		}
	}
	return start;
}

/** The index after any invisible characters that start at `at`. */
function skipInvisible(text: string, at: number): number {
	INVISIBLE_RUN.lastIndex = at;
	INVISIBLE_RUN.test(text);
	return INVISIBLE_RUN.lastIndex;
}

/** The index where the invisible characters that end at `at` start. */
function skipInvisibleBack(text: string, at: number): number {
	for (;;) {
		const last = ENDS_INVISIBLE.exec(text.slice(Math.max(0, at - 2), at));
		if (!last) return at;
		at -= last[0].length;
	}
}

/** Whether the character that ends at `at` belongs to a word, or is written as an entity. */
function endsInWord(text: string, at: number): boolean {
	return (
		ENDS_IN_WORD.test(text.slice(Math.max(0, at - 2), at)) ||
		ENDS_IN_ENTITY.test(text.slice(Math.max(0, at - ENTITY_REACH), at))
	);
}

/** Whether the character that starts at `at` belongs to a word, or is written as an entity. */
function startsWithWord(text: string, at: number): boolean {
	return (
		STARTS_WITH_WORD.test(text.slice(at, at + 2)) ||
		STARTS_WITH_ENTITY.test(text.slice(at, at + ENTITY_REACH))
	);
}

/** Undo percent escapes, leaving any run that is not valid UTF-8 as it is. */
function decodePercentEscapes(value: string): string {
	return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
		try {
			return decodeURIComponent(run);
		} catch {
			return run;
		}
	});
}

/** An attribute value as the words a reader finds in it: a URL's long slugs spelled out. */
function spellOutValue(value: string): string {
	return value
		.split(/([\s/?&=#]+)/)
		.map((segment) => {
			const decoded = decodePercentEscapes(segment);
			const words = decoded.split(/(?:[-_+\s]|%20)+/i).filter(Boolean);
			return words.length >= MIN_SLUG_WORDS ? words.join(' ') : decoded;
		})
		.join('')
		.trim();
}

/**
 * `text` with its layout markup unwrapped, for a classifier only, or null when
 * the markup is odd and the text must be scored as it came. Never store, hash
 * or show the result: a person and an agent read the original.
 *
 * Give it one field at a time. A comment cut off inside a quoted value would
 * otherwise close its quote in the next comment.
 */
export function unwrapLayoutMarkup(text: string): string | null {
	const out: string[] = [];
	/** The start of the text not yet copied to `out`. */
	let copied = 0;
	const cutLiteral = cutLiteralStart(text);
	/** The run of tags, literals, comments and invisible characters that touch each other. */
	let run = { start: 0, end: -1, leavesOut: false };
	const splitsWord = (): boolean =>
		run.leavesOut && endsInWord(text, run.start) && startsWithWord(text, run.end);

	let at = 0;
	/** Put `plain` in the place of the text from `at` to `end`, and go on from there. */
	const replaceUntil = (end: number, plain: string): void => {
		out.push(text.slice(copied, at), plain);
		at = copied = end;
		run.leavesOut = true;
		run.end = skipInvisible(text, at);
	};

	for (;;) {
		NEXT_MARKUP.lastIndex = at;
		const next = NEXT_MARKUP.exec(text);
		const cutHere = cutLiteral < text.length && cutLiteral >= at;
		if (!next && !cutHere) break;
		const isCut = cutHere && (!next || cutLiteral <= next.index);
		at = isCut || !next ? cutLiteral : next.index;
		if (at !== run.end) {
			if (splitsWord()) return null;
			run = { start: skipInvisibleBack(text, at), end: at, leavesOut: false };
		}

		if (isCut) {
			replaceUntil(text.length, ' ');
			break;
		}
		if (next && next[0] !== '<') {
			replaceUntil(at + next[0].length, ' ');
			continue;
		}
		if (text.startsWith('<!--', at)) {
			const close = text.indexOf('-->', at + 4);
			if (close === -1) break;
			at = close + 3;
			run.end = skipInvisible(text, at);
			continue;
		}

		const tag = parseTag(text, at);
		if (!tag) {
			at++;
			continue;
		}
		if (!LAYOUT_TAGS.has(tag.name)) {
			if (tag.wellFormed && tag.attributes.length > 0) return null;
			at = tag.end;
			if (tag.wellFormed) run.end = skipInvisible(text, at);
			continue;
		}
		if (!tag.wellFormed) {
			if (tag.end === text.length) break;
			// `<a.length` and `Map<a, b>` are code, not a layout tag.
			if (tag.attributes.length > 0) return null;
			at = tag.end;
			continue;
		}
		if (tag.attributes.some((attribute) => !LAYOUT_ATTRIBUTES.has(attribute))) return null;

		const values = tag.values.map(spellOutValue).filter(Boolean);
		replaceUntil(tag.end, values.length > 0 ? ` ${values.join(' ')} ` : ' ');
	}
	if (splitsWord()) return null;
	return copied === 0 ? text : out.join('') + text.slice(copied);
}
