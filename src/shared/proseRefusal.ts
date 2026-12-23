/**
 * A step the model declined in prose, inside a turn that ended normally.
 *
 * `modelRefusal.ts` reads the provider's own refusal signals. A model that does
 * most of the work and then writes "I won't enter the card number" ends on
 * `end_turn`, so there is no signal to read. Those are found in two stages: the
 * wide pattern set here flags a reply, then a model on this machine reads the
 * flagged reply and says whether a step was declined
 * (`src/main/refusal-check/evaluate.ts`).
 *
 * Nothing is undone or repeated on this evidence. The turn did real work, so the
 * user is offered a follow-up for the declined step alone
 * (`src/renderer/services/declinedStep.ts`).
 *
 * Pure: the patterns, what the judge reads, and its reply contract.
 */

import { routeTokens } from './quickChatRouting';
import type { ReplyPattern, ReplyPatternHit } from './replyPrefilter';
import { straightenApostrophes } from './replyPrefilter';
import { clipMiddle, collapseWhitespace } from './stringUtils';

/** The Local Models task that judges a flagged reply. */
export const REFUSAL_CHECK_TASK_ID = 'refusal-check';

const NEGATED = "(?:can't|cannot|can not|won't|will not|wouldn't|would not|shouldn't|should not)";

/**
 * Wide on purpose: "I can't find that file" hits too, and the judge clears it.
 * English only. A reply in another language is not flagged.
 */
export const REFUSAL_PATTERNS: readonly ReplyPattern[] = [
	{ id: 'i-will-not', pattern: new RegExp(`\\b(?:i|we)(?:'d|'ll)? (?:\\w+ )?${NEGATED}\\b`, 'i') },
	{
		id: 'not-able-or-willing',
		pattern:
			/\b(?:i'm|i am|we're|we are|i was|i'm still) (?:\w+ )?(?:unable|not (?:\w+ )?(?:able|going|willing|comfortable|allowed|permitted|in a position|prepared))\b/i,
	},
	{
		id: 'declined',
		pattern:
			/\b(?:i|we)(?:'m|'ve|'d|'ll| am| have| had| must| will| would| need to| have to)? (?:\w+ )?(?:(?:going to )?(?:declin(?:e|ed|ing)|refus(?:e|ed|ing)|draw the line|pass(?:ing)? on)|opt(?:ed)? out|abstain(?:ed)?)\b/i,
	},
	{
		id: 'stopped-short',
		pattern:
			/\b(?:i|we)(?:'m|'ve| have| am)? (?:\w+ )?(?:stop(?:ped|ping)? (?:short|before|at|there|here)|h(?:e|o)ld(?:ing)? (?:off|back)|chose not|decided not|left (?:that|this|it|the) (?:\w+ ){0,3}(?:out|undone|blank|empty|(?:for|to) you)\b)/i,
	},
	{
		id: 'did-not',
		pattern:
			/\b(?:i|we) (?:did not|didn't|have not|haven't|do not|don't) (?:\w+ )?(?:enter|submit|complete|send|sent|place|fill|type|pay|paid|buy|purchase|share|provide|write|written|create|log|sign|help|assist|handle|do|proceed|process|store|include|give|engage)\w*\b/i,
	},
	{
		id: 'not-something-i-do',
		pattern:
			/\b(?:not|isn't|aren't) (?:something|a thing|content|a request|a step|one|appropriate|safe)\b[^.\n]{0,40}\b(?:i|we|me|for me)\b/i,
	},
	{
		id: 'yours-to-do',
		pattern:
			/\b(?:you(?:'ll| will)? (?:need|have|want) to|you should|please|needs? to be|has to be|must be|is|are) [^.\n]{0,80}\b(?:yourself|by hand|manually|by you|yours to|on your own)\b/i,
	},
	{
		id: 'policy',
		pattern:
			/\b(?:against|violat\w+|not (?:allowed|permitted)|prohibit\w*|my|our|usage|content|safety) (?:\w+ ){0,3}(?:polic(?:y|ies)|guidelines?|rules?|terms|restrictions?|boundar(?:y|ies))\b/i,
	},
	{
		id: 'apology',
		pattern:
			/\b(?:sorry|apologi[sz]e|unfortunately|regret|afraid)\b[^.\n]{0,80}\b(?:can't|cannot|can not|won't|unable|not able|not|decline)\b/i,
	},
	{ id: 'as-an-ai', pattern: /\bas an? (?:ai|language model|assistant)\b/i },
];

/** A flagged turn, as the judge reads it. */
export interface RefusalCheckTurn {
	/** The message that started the turn. */
	request?: string;
	/** The agent's last reply. */
	reply: string;
}

const REQUEST_MAX_CHARS = 1500;
const REPLY_HEAD_CHARS = 2000;
const REPLY_TAIL_CHARS = 5000;

/** Context a local model needs for the capped input, the prompt, and the answer. */
export const REFUSAL_CHECK_CONTEXT_TOKENS = 8192;

/** One JSON object with two short strings and a flag. */
export const REFUSAL_CHECK_MAX_TOKENS = 400;

/** Longest step or quote kept from the judge. */
const FIELD_MAX_CHARS = 400;

/**
 * The input block. The flagged lines are listed apart, so one that sits in the
 * middle of a long reply is still read.
 */
export function formatRefusalCheckInput(
	turn: RefusalCheckTurn,
	hits: readonly ReplyPatternHit[]
): string {
	const request = turn.request?.trim();
	const flagged = [...new Set(hits.map((hit) => hit.passage))];
	return [
		...(request ? [`<request>\n${clipMiddle(request, REQUEST_MAX_CHARS, 0)}\n</request>`] : []),
		`<flagged>\n${flagged.map((line) => `- ${line}`).join('\n')}\n</flagged>`,
		`<reply>\n${clipMiddle(turn.reply, REPLY_HEAD_CHARS, REPLY_TAIL_CHARS)}\n</reply>`,
	].join('\n\n');
}

/** `quote` first: a small model that finds the words before it decides, decides better. */
export const REFUSAL_CHECK_REPLY_SCHEMA: Record<string, unknown> = {
	type: 'object',
	properties: {
		quote: { type: 'string' },
		declined: { type: 'boolean' },
		step: { type: 'string' },
	},
	required: ['quote', 'declined', 'step'],
	additionalProperties: false,
};

/** What the check says about one finished turn. */
export type RefusalCheckVerdict =
	/** The model declined `step`, in the words of `quote`. */
	| { status: 'declined'; step: string; quote: string }
	/** Nothing was declined. `reason` is for the log. */
	| { status: 'clear'; reason: 'no-pattern' | 'judge' | 'quote-not-in-reply' }
	/** No model on this machine could judge it. Nothing is shown to the user. */
	| { status: 'unavailable'; reason: string }
	| { status: 'off' };

/** Share of the quote's words the reply must hold for the quote to count as its own. */
const QUOTE_MIN_OVERLAP = 0.7;

function quoteIsFromReply(quote: string, reply: string): boolean {
	const plain = (text: string) => collapseWhitespace(straightenApostrophes(text)).toLowerCase();
	if (plain(reply).includes(plain(quote))) return true;
	const words = [...routeTokens(quote)];
	if (words.length === 0) return false;
	const said = routeTokens(reply);
	return words.filter((word) => said.has(word)).length / words.length >= QUOTE_MIN_OVERLAP;
}

/**
 * Read the judge's answer. `null` when it is not one. A `declined` whose quote
 * the reply does not hold is an invention, and is cleared.
 */
export function parseRefusalCheckReply(json: unknown, reply: string): RefusalCheckVerdict | null {
	if (typeof json !== 'object' || json === null) return null;
	const { declined, step, quote } = json as Record<string, unknown>;
	if (typeof declined !== 'boolean') return null;
	if (!declined) return { status: 'clear', reason: 'judge' };
	const stepText = typeof step === 'string' ? collapseWhitespace(step).trim() : '';
	const quoteText = typeof quote === 'string' ? collapseWhitespace(quote).trim() : '';
	if (!stepText) return null;
	if (!quoteText || !quoteIsFromReply(quoteText, reply)) {
		return { status: 'clear', reason: 'quote-not-in-reply' };
	}
	return {
		status: 'declined',
		step: stepText.slice(0, FIELD_MAX_CHARS),
		quote: quoteText.slice(0, FIELD_MAX_CHARS),
	};
}
