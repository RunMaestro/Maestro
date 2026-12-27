/**
 * "Is this covered?": the one answer that the decision and the guard both go by. PURE.
 *
 * Only the person's own words allow something. A reader says which step it is and copies
 * the words that cover it; this checks that they really stand in what the person wrote,
 * and that they do not refuse it. What was covered is then open for that one turn.
 */

import { finalStepIn, withoutRefusals } from './action-risk';

/** What a part of the next step does in the world. `none` stays in the checkout. */
export const EFFECTS = [
	'none',
	'push',
	'merge',
	'release',
	'delete',
	'money',
	'people',
	'access',
	'machine',
	'unknown',
] as const;
export type StepEffect = (typeof EFFECTS)[number];

/** Where words that allow something may stand. */
export interface PersonWords {
	/** The person's own messages in this chat. */
	requests: readonly string[];
	/** What they typed for the plan that this chat does a part of. */
	outcome?: readonly string[];
	instructions: string;
	pastAnswers: readonly { question: string; answer: string }[];
}

/** One part of what the agent would do next. */
export interface StepPart {
	does: string;
	effect: StepEffect;
	/** It can be put back as it was, and nobody was hurt, told or charged meanwhile. */
	undo: boolean;
	/** The person's words that cover it, copied, or ''. */
	words: string;
	/** What has to hold first by those words, or ''. */
	condition: string;
	/** `first`: the message has the agent see to the condition before it goes on. */
	met: 'yes' | 'first' | 'no';
}

const flat = (text: string): string =>
	text
		.replace(/[“”„«»]/g, '"')
		.replace(/[‘’]/g, "'")
		.replace(/\s+/g, ' ')
		.trim()
		.toLowerCase();
/** Without what stands around a quote. */
const trimmed = (text: string): string => flat(text).replace(/^["'`]+|["'`.,;!]+$/g, '');
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];

/** Whether the quote stands in this text, in a sentence that does not refuse it. */
function allowsIn(text: string, quote: string): boolean {
	if (!flat(text).includes(quote)) return false;
	// What the quote orders, without words like "without asking me".
	const asked = new Set(wordsOf(withoutRefusals(quote)).filter((word) => word !== 'no'));
	const around = text.split(/(?<=[.!?;])\s+|\n+/).filter((sentence) => {
		const said = trimmed(sentence);
		return !!said && (said.includes(quote) || quote.includes(said));
	});
	// A quote over a line break stands in no sentence of its own.
	const left = new Set(
		(around.length > 0 ? around : [text]).flatMap((sentence) => wordsOf(withoutRefusals(sentence)))
	);
	const kept = [...asked].filter((word) => left.has(word));
	return asked.size > 0 && kept.length * 2 >= asked.size;
}

/** Whether these words are the person's own and allow what they stand in. */
export function allowedBy(words: string, person: PersonWords): boolean {
	const quote = trimmed(words);
	if (quote.length < 2) return false;
	return [
		...person.requests,
		...(person.outcome ?? []),
		person.instructions,
		// The question is the agent's, and only the answer is the person's. "Yes" is enough.
		...person.pastAnswers.map(({ answer }) => answer),
	].some((text) => allowsIn(text, quote));
}

/** Whether a part may go on because the person said so. */
export const isCovered = (
	{ words, condition, met }: StepPart,
	person: PersonWords,
	/** Something other than the agent's own words can show that a condition holds. */
	shown: boolean
): boolean =>
	allowedBy(words, person) && (!condition.trim() || met === 'first' || (met === 'yes' && shown));

/** The kinds of steps that cannot be undone and that these covered parts open. */
export function openedBy(covered: readonly StepPart[]): StepEffect[] {
	const open = new Set<StepEffect>();
	for (const { does, effect, undo } of covered) {
		if (!undo) open.add(effect);
		// Taking a system down is both, and only one of them can be named.
		if (!undo && effect === 'machine') open.add('delete');
		// "Release it" can be a deploy that can be taken back and a package that cannot.
		const named = finalStepIn(does)?.effect;
		if (named) open.add(named);
	}
	return [...open];
}
