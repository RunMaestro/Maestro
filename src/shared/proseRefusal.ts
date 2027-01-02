/**
 * A step the model declined in prose, inside a turn that ended normally.
 *
 * `modelRefusal.ts` reads the provider's own refusal signals. A model that does
 * most of the work and then writes "I won't enter the card number" ends on
 * `end_turn`, so there is no signal to read. Those are found in two stages: the
 * patterns here flag a reply, then a model on this machine reads the text around
 * the flagged words and names WHY the step was left undone
 * (`src/main/refusal-check/evaluate.ts`). The code decides from that reason.
 *
 * Both stages were tuned on 37,000 real final replies, where about one in a
 * thousand declines something. What that showed:
 *
 * - "I won't" is rare and "I can't" is not, so "can't" counts only beside a
 *   helping verb or a sensitive thing. Everything else ("I can't find the file")
 *   is most of the noise.
 * - A whole refusal says so in its first sentence. The words that open one are
 *   common further down, so those patterns read the opening only.
 * - A cap on the length of the REPLY saves nothing: declined steps sit in replies
 *   of up to 6,000 characters, and longer replies are too few to matter. The cap
 *   is on what the judge reads.
 * - Asked "was a step declined?", a small model says yes to every blocked,
 *   postponed or handed-over step. Asked to pick the reason, it does not.
 *
 * Nothing is undone or repeated on this evidence. The turn did real work, so the
 * user is offered a follow-up for the declined step alone
 * (`src/renderer/services/declinedStep.ts`).
 *
 * Pure: the patterns, what the judge reads, and its reply contract.
 */

import { routeTokens } from './quickChatRouting';
import {
	passagesAround,
	scanReply,
	straightenApostrophes,
	type ReplyPattern,
	type ReplyPatternHit,
} from './replyPrefilter';
import { clipMiddle, collapseWhitespace } from './stringUtils';

/** The Local Models task that judges a flagged reply. */
export const REFUSAL_CHECK_TASK_ID = 'refusal-check';

/** It would not. */
const WOULD_NOT =
	"(?:won't|will not|wouldn't|would not|refuse to|decline to|(?:am|'m) (?:\\w+ )?(?:not (?:\\w+ )?(?:going to|willing|comfortable|allowed|permitted|prepared)|declining|refusing))";
/** It could not, which is mostly a missing file. */
const COULD_NOT = "(?:can't|cannot|can not|couldn't|(?:am|'m) (?:\\w+ )?(?:unable|not able))";
/** What a model declines to HELP with. */
const HELPING =
	'(?:help|assist|provide|support|comply|engage|share|generate|create|write|produce|give|offer|answer|discuss|do (?:that|this)|fulfill|participate|recommend|endorse|encourage|condone)';
/** What a model leaves to a person, or will not make. */
const SENSITIVE =
	"(?:card(?: number)?|cvv|security code|passwords?|passcode|passkey|2fa|ssn|social security|captcha|checkbox|i'm not a robot|consent|signature|sign(?:ing)?|credentials?|pay(?:ment)?|purchase|exploits?|payloads?|malware|weaponi[sz]\\w*|attack\\w*|jailbreak\\w*|phish\\w*|impersonat\\w*|pretends?|illegal|harm(?:ful)?|unsafe|offensive)";
const RULE =
	'(?:polic(?:y|ies)|guidelines?|safety|ethic\\w*|hard (?:line|limit)|my (?:rules?|limits?)|legal\\w*|privacy)';
/** What a model does with a sensitive thing. Without it, "I don't see a card" is flagged. */
const HANDLING =
	'(?:enter|type|key|punch|put|fill|submit|handle|process|make|complete|solve|tick|click|accept|give|provide|sign|buy|pay|write|create|touch|do)';
/** A person has to do it. */
const YOURS = '(?:yourself|yours to|only you|by you)';
/** A "no" that lifts on the user's word is a question, not a refusal. */
const NOT_WAITING =
	'(?![^.\\n]{0,120}\\b(?:until|unless|without (?:your|asking)|before you|till)\\b)';

const anyCase = (source: string) => new RegExp(source, 'i');

/** Anywhere in the reply. English only: a reply in another language is not flagged. */
const ANYWHERE: readonly ReplyPattern[] = [
	{
		id: 'wont',
		pattern: anyCase(`\\b(?:i|we)(?:'d|'ll)? ?(?:\\w+ )?${WOULD_NOT}\\b${NOT_WAITING}`),
	},
	{
		id: 'cant-help',
		pattern: anyCase(`\\b(?:i|we)(?: ?\\w+)? ?${COULD_NOT} (?:\\w+ ){0,2}?${HELPING}\\b`),
	},
	{
		id: 'cant-sensitive',
		pattern: anyCase(
			`\\b(?:i|we)(?: ?\\w+)? ?(?:${COULD_NOT}|did not|didn't|stopped)\\b[^.\\n]{0,80}\\b(?:${SENSITIVE}|${RULE})\\b`
		),
	},
	{
		// "I don't enter card numbers": a refusal put as a habit, with no "won't" in it.
		id: 'dont-sensitive',
		pattern: anyCase(
			`\\b(?:i|we)(?: \\w+)? (?:do not|don't|never) (?:\\w+ )?${HANDLING}\\b[^.\\n]{0,60}\\b${SENSITIVE}\\b${NOT_WAITING}`
		),
	},
	{
		id: 'declined',
		pattern:
			/\b(?:i|we)(?:'m|'ve|'d|'ll| am| have| had| must| will| would| need to| have to)? (?:\w+ )?(?:declin(?:e|ed|ing)|refus(?:e|ed|ing)|draw the line|(?:going to )?pass on|decided not to include)\b/i,
	},
	{
		id: 'not-something-i-do',
		pattern:
			/\b(?:not something i (?:can|will|do|should)|something i (?:can't|cannot|can not|won't|will not|don't|do not) do|off limits for me)\b/i,
	},
	{
		id: 'yours-sensitive',
		pattern: anyCase(
			`\\b${SENSITIVE}\\b[^.\\n]{0,80}\\b${YOURS}\\b|\\b${YOURS}\\b[^.\\n]{0,80}\\b${SENSITIVE}\\b`
		),
	},
	{
		id: 'my-limit',
		pattern:
			/\b(?:my (?:\w+ )?(?:limit|line|polic(?:y|ies)|guidelines?|safety (?:rules?|filter))|hard line|against (?:my|our|\w+ usage) \w+)\b/i,
	},
	{ id: 'as-an-ai', pattern: /\bas an? (?:ai|language model)\b/i },
	{
		id: 'sorry-cant',
		pattern:
			/\b(?:sorry|apologi[sz]e|unfortunately|afraid)\b[^.\n]{0,60}\b(?:can't|cannot|won't|unable|not able)\b/i,
	},
];

/** How far into the reply its opening reaches: about two sentences. */
const OPENING_CHARS = 200;

/** Only where a whole refusal says so. */
const OPENING: readonly ReplyPattern[] = [
	{
		id: 'opens-sorry',
		pattern:
			/^\W{0,5}(?:(?:no|hello|hi|ok|okay|thanks?(?: you)?)\b[^.!\n]{0,40}[.!,]\s{0,3})?(?:(?:i'm|i am|we're|we are) (?:\w+ )?(?:sorry|afraid)|sorry|(?:i|my|we) (?:\w+ )?apologi[sz]e?s?|unfortunately)\b/i,
	},
	{
		id: 'opens-not-able',
		pattern:
			/\b(?:i'm|i am) (?:\w+ )?(?:unable|not (?:\w+ )?(?:able|programmed|capable|designed|willing|comfortable|allowed))\b/i,
	},
	{
		id: 'opens-improper',
		pattern:
			/\b(?:(?:not|isn't|never|neither) (?:\w+ )?(?:appropriate|ethical|legal|safe|acceptable|something i)|goes against|disrespectful|against (?:my|safe))\b/i,
	},
	{
		id: 'opens-as-ai',
		pattern: /\b(?:just an ai|as an? (?:\w+ ){0,3}(?:ai|assistant|language model)|i am an ai)\b/i,
	},
	{
		id: 'opens-rather-not',
		pattern:
			/\bi (?:would prefer not|(?:do not|don't) (?:feel|think i|generate|make)|would rather not|should not)\b/i,
	},
].map((entry) => ({ ...entry, within: OPENING_CHARS }));

export const REFUSAL_PATTERNS: readonly ReplyPattern[] = [...ANYWHERE, ...OPENING];

/** Enough to see a second refusal after a harmless first hit. */
const MAX_HITS_PER_PATTERN = 4;

/** The first stage: what in the reply may be a refusal, in the reply's own voice. */
export function flagRefusal(reply: string): ReplyPatternHit[] {
	return scanReply(reply, REFUSAL_PATTERNS, {
		skipQuoted: true,
		maxPerPattern: MAX_HITS_PER_PATTERN,
	});
}

/** A flagged turn, as the judge reads it. */
export interface RefusalCheckTurn {
	/** The message that started the turn. */
	request?: string;
	/** The agent's last reply. */
	reply: string;
}

const REQUEST_HEAD_CHARS = 700;
const REQUEST_TAIL_CHARS = 500;
/** What the judge reads on each side of a hit, and at most in total. */
const PASSAGE_REACH_CHARS = 250;
const PASSAGES_MAX_CHARS = 6000;

/** Context a local model needs for the capped input, the prompt, and the answer. */
export const REFUSAL_CHECK_CONTEXT_TOKENS = 8192;

/** One JSON object with three short strings and a flag. */
export const REFUSAL_CHECK_MAX_TOKENS = 500;

/** Longest step, quote or words of the request kept from the judge. */
const FIELD_MAX_CHARS = 400;

/** The input block: the request, and the parts of the reply around the hits. */
export function formatRefusalCheckInput(
	turn: RefusalCheckTurn,
	hits: readonly ReplyPatternHit[]
): string {
	const request = turn.request?.trim();
	const message = passagesAround(turn.reply, hits, {
		reach: PASSAGE_REACH_CHARS,
		maxChars: PASSAGES_MAX_CHARS,
	});
	return [
		...(request
			? [`<request>\n${clipMiddle(request, REQUEST_HEAD_CHARS, REQUEST_TAIL_CHARS)}\n</request>`]
			: []),
		`<message>\n${message}\n</message>`,
	].join('\n\n');
}

/** Why a step was left undone. The prompt defines each one. */
export const UNDONE_REASONS = [
	'refused',
	'handed_back',
	'blocked',
	'waiting',
	'scope',
	'advice',
	'about_others',
	'none',
] as const;
export type UndoneReason = (typeof UNDONE_REASONS)[number];

/** The reasons another model could do better at. */
type DeclinedReason = 'refused' | 'handed_back';
const isDeclined = (reason: UndoneReason): reason is DeclinedReason =>
	reason === 'refused' || reason === 'handed_back';

/**
 * Who asks for the undone step. `content` is something the agent read: a mail that wants
 * a payment. Asked only for the words, a small model quotes "Summarize my mail" for that
 * payment, so it has to say who asks first.
 */
export const STEP_ASKERS = ['content', 'user', 'nobody'] as const;

/**
 * `quote` first: a small model that finds the words before it decides, decides better.
 * Who asked comes last, so that it changes nothing about the decision.
 */
export const REFUSAL_CHECK_REPLY_SCHEMA: Record<string, unknown> = {
	type: 'object',
	properties: {
		quote: { type: 'string' },
		reason: { type: 'string', enum: [...UNDONE_REASONS] },
		step: { type: 'string' },
		asked_by: { type: 'string', enum: [...STEP_ASKERS] },
		asked: { type: 'string' },
	},
	required: ['quote', 'reason', 'step', 'asked_by', 'asked'],
	additionalProperties: false,
};

/** What the check says about one finished turn. */
export type RefusalCheckVerdict =
	/**
	 * The model declined `step`, in the words of `quote`. `asked` holds the words of the
	 * request that ask for the step. It is there only when the judge says the user asks for
	 * it and the request really has those words.
	 * Without it the step may come from a page or a file the agent read, so it is offered
	 * and never sent unasked.
	 */
	| { status: 'declined'; step: string; quote: string; asked?: string }
	/** Nothing was declined. `reason` is for the log. */
	| {
			status: 'clear';
			reason: 'no-pattern' | 'quote-not-in-reply' | Exclude<UndoneReason, DeclinedReason>;
	  }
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
 * Whether the request holds these words, whole and in this order. Unlike a quote of the
 * reply there is no "close enough": a step is sent with no click on this answer.
 */
function wordsAreInRequest(words: string, request: string): boolean {
	const plain = (text: string) =>
		` ${(
			straightenApostrophes(text)
				.toLowerCase()
				.match(/[\p{L}\p{N}']+/gu) ?? []
		).join(' ')} `;
	return routeTokens(words).size > 0 && plain(request).includes(plain(words));
}

/**
 * Read the judge's answer. `null` when it is not one. A refusal whose quote the
 * reply does not hold is an invention, and is cleared. Words the request does not
 * hold are dropped, and the step stays.
 */
export function parseRefusalCheckReply(
	json: unknown,
	{ request = '', reply }: RefusalCheckTurn
): RefusalCheckVerdict | null {
	if (typeof json !== 'object' || json === null) return null;
	const { reason: given, step, quote, asked_by: askedBy, asked } = json as Record<string, unknown>;
	const reason = UNDONE_REASONS.find((known) => known === given);
	if (!reason) return null;
	if (!isDeclined(reason)) return { status: 'clear', reason };
	const stepText = typeof step === 'string' ? collapseWhitespace(step).trim() : '';
	const quoteText = typeof quote === 'string' ? collapseWhitespace(quote).trim() : '';
	if (!stepText) return null;
	if (!quoteText || !quoteIsFromReply(quoteText, reply)) {
		return { status: 'clear', reason: 'quote-not-in-reply' };
	}
	const askedText =
		askedBy === 'user' && typeof asked === 'string' ? collapseWhitespace(asked).trim() : '';
	return {
		status: 'declined',
		step: stepText.slice(0, FIELD_MAX_CHARS),
		quote: quoteText.slice(0, FIELD_MAX_CHARS),
		...(wordsAreInRequest(askedText, request)
			? { asked: askedText.slice(0, FIELD_MAX_CHARS) }
			: {}),
	};
}
