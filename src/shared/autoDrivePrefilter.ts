/**
 * Whether a finished turn is worth Auto Drive's model.
 *
 * Most turns end with a report and nothing to answer, and a model that reads
 * them all costs seconds of GPU each. So a reply needs a REASON to be read:
 *
 * - `asking`:   its opening or closing wants something from the user, and the
 *   instructions may cover it.
 * - `named`:    it holds something the instructions act on without a question
 *   ("when you open a pull request, ...").
 * - `standing`: the instructions act on finished work in general ("when you are
 *   done, run the tests"), so no reply can be skipped.
 * - `unread`:   these English patterns cannot read the reply.
 *
 * and the rest is skipped:
 *
 * - `off-topic`: it asks, but about nothing the instructions cover.
 * - `quiet`:     it asks nothing, and names nothing.
 *
 * What the instructions cover comes from the agent's own filter
 * (`autoDriveFilter.ts`), which a model writes when they are saved. Until there
 * is one, every question is read, and so is a failure.
 *
 * A skipped question is a silent stall: the agent waits while the user is away.
 * The skip is logged with its class, and a filter narrows questions only when
 * every rule in the instructions has a subject the reply must name.
 */

import { patternIds, scanReply, type ReplyPattern } from './replyPrefilter';

/** The reply wants something from the user. Read where a reply says how it went. */
export const AUTO_DRIVE_ASKING_PATTERNS: readonly ReplyPattern[] = [
	{ id: 'question', pattern: /[?\uFF1F\u061F](?=[\s"'*_)\]]|$)/ },
	{
		id: 'offers',
		pattern:
			/\b(?:let me know|tell me|say (?:go|yes|the word|so|which|["'`])|want me to|if you(?:'d| would)? (?:like|want|prefer|agree|approve)|shall i|should i|do you want)\b/i,
	},
	{
		id: 'needs-decision',
		pattern:
			/\b(?:up to you|your (?:calls?|choices?|decisions?|approval|input|go-ahead|answers?|okay|ok|picks?|move|review|confirmation|permission|sign-off|yes|password)|(?:next step|this one|that) is yours|you(?:'ll| will)? (?:need |have )?to (?:decide|choose|pick|confirm|approve|answer)|needs? you to|(?:needs?|awaiting|pending) (?:an? )?(?:\w+ )?(?:decision|approval|answer|yes|confirmation|sign-off)|(?:please|then) (?:confirm|choose|pick|decide|approve|answer|advise|check|review)|(?:reply|answer|respond) with|permission to|green light|go-ahead|open questions?|questions? (?:for you|before)|decisions? (?:for you|to make|needed)|i(?:'d| would)? recommend)\b/i,
	},
	{
		id: 'waits',
		pattern:
			/\b(?:(?:i|i've|i have|i'm|i am) (?:\w+ )?(?:stopped(?= (?:here|there|before|short|so|and|until|because)|[.,:;])|paused|waiting|blocked|stuck|holding)|wait(?:s|ing)? (?:for|on) (?:you|your)|before i (?:\w+ )?(?:start|go|do|run|push|commit|merge|continue|proceed|make|change|delete|send|touch)|until you|i (?:\w+ )?need (?:you|your|to know)|i need (?:an?|the) (?:\w+ )?(?:key|token|password|login|account|access|path|name|file|link|url)|ready (?:when you|for your|to (?:start|merge|ship|push|send|deploy|publish|commit|release|run|go))|when you(?:'re| are) ready|on hold)\b/i,
	},
];

/** The work may have gone wrong. Read only while the agent has no filter of its own. */
export const AUTO_DRIVE_FAILURE_PATTERNS: readonly ReplyPattern[] = [
	{
		id: 'failure',
		pattern:
			/\b(?:(?<!\b(?:0|no|zero|without|any) )(?:fail(?:s|ed|ing|ures?)|errors?)|timed? ?out|crash(?:ed|es)?|refused|denied|rejected|unable|couldn't|could not|did(?:n't| not) (?:work|run|finish|complete|succeed|land)|not work(?:ing)?|broken|limit (?:hit|reached)|hit (?:a|the|your) \w+ ?limit)\b/i,
	},
];

/**
 * Instructions that may act on a reply with no question in it. Wide, and used
 * only while the agent has no filter: a false hit means every reply is read.
 */
const STANDING_INSTRUCTIONS =
	/\b(?:finish\w*|done|complet\w*|every|each|always|whenever|when|after|once|until|then|next|continue|keep (?:going|working)|commit|push|test(?:s|ing)?|review|report|summar\w*)\b/i;

/** Words nearly every English reply has, or the short report that needs none of them. */
const READABLE =
	/\b(?:the|and|to|it|with|for|from|this|that|are|not|you|done|finished|completed?|fixed|committed|pushed|merged|shipped|passed|yes|ok(?:ay)?)\b/i;

/** One pattern of an agent's own filter. */
export interface AutoDriveOwnPattern extends ReplyPattern {
	/**
	 * `asked`: the instructions cover a question about this. With one or more of
	 * these, a question that matches none is skipped. `always`: they act on it
	 * with no question asked.
	 */
	when: 'asked' | 'always';
}

export type AutoDriveReplyClass =
	| 'asking'
	| 'named'
	| 'standing'
	| 'unread'
	| 'off-topic'
	| 'quiet';

/** Goes before the id of a pattern from the agent's own filter, in the log. */
const OWN_PATTERN_PREFIX = 'own:';

export interface AutoDrivePrefilter {
	class: AutoDriveReplyClass;
	/** Whether the model reads the reply. */
	send: boolean;
	/** The patterns behind it, for the log. */
	patterns: string[];
}

/** Paragraphs at the end of a reply that count as its closing. */
const CLOSING_PARAGRAPHS = 3;

/**
 * The opening paragraph and the closing ones: where a reply says how it went and
 * what it wants. The middle of a report quotes questions long settled.
 */
function outcomeOf(reply: string): string {
	const paragraphs = reply.trim().split(/\n\s*\n/);
	if (paragraphs.length <= 1 + CLOSING_PARAGRAPHS) return reply;
	return [paragraphs[0], ...paragraphs.slice(-CLOSING_PARAGRAPHS)].join('\n\n');
}

const alwaysOf = (own: readonly AutoDriveOwnPattern[]) => own.filter((p) => p.when === 'always');

/** Replies that say the work is done and nothing about what the work was. */
const BARE_FINISHED_REPLIES = [
	'Done.',
	'All done.',
	'It is done.',
	'Finished.',
	'I am finished.',
	'The work is complete.',
	'Completed.',
	'Everything is finished.',
];

/** The same replies without the word that says so: what a filler pattern ("is") catches in them. */
const FINISHED_REPLY_FILLER = ['All.', 'It is.', 'I am.', 'The work is.', 'Everything is.'];

/**
 * Whether a filter is about finished work as such ("when you finish, run the
 * tests"), not about a subject. It shows by a pattern catching a bare "Done."
 * for the word that says so, not for the filler around it. No word list covers
 * finished work: "Fixed the menu" and "Renamed it" are finished work too.
 */
export function coversAllFinishedWork(own: readonly AutoDriveOwnPattern[]): boolean {
	return alwaysOf(own).some((pattern) => {
		const catches = (reply: string) => scanReply(reply, [pattern]).length > 0;
		return BARE_FINISHED_REPLIES.some(catches) && !FINISHED_REPLY_FILLER.some(catches);
	});
}

/** What the patterns alone say about a reply. A filter's test replies are run through this. */
export function sortByOwnPatterns(
	reply: string,
	own: readonly AutoDriveOwnPattern[]
): AutoDrivePrefilter {
	const outcome = outcomeOf(reply);
	const ids = (text: string, patterns: readonly ReplyPattern[]) =>
		patternIds(scanReply(text, patterns)).map((id) => OWN_PATTERN_PREFIX + id);
	const asking = patternIds(scanReply(outcome, AUTO_DRIVE_ASKING_PATTERNS));
	const always = ids(outcome, alwaysOf(own));
	if (asking.length > 0) {
		const asked = own.filter((p) => p.when === 'asked');
		// The subject of a closing question may be anywhere above it.
		const covered = ids(reply, asked);
		if (asked.length === 0 || covered.length > 0) {
			return { class: 'asking', send: true, patterns: [...asking, ...covered, ...always] };
		}
	}
	if (always.length > 0) return { class: 'named', send: true, patterns: always };
	return asking.length > 0
		? { class: 'off-topic', send: false, patterns: asking }
		: { class: 'quiet', send: false, patterns: [] };
}

/**
 * Sort one finished turn. `own` is the filter written for these very
 * instructions; without one the built-in patterns decide alone.
 */
export function prefilterAutoDriveReply(
	reply: string,
	instructions: string,
	own?: readonly AutoDriveOwnPattern[]
): AutoDrivePrefilter {
	const sorted = sortByOwnPatterns(
		reply,
		own ?? AUTO_DRIVE_FAILURE_PATTERNS.map((pattern) => ({ ...pattern, when: 'always' }))
	);
	if (sorted.send) return sorted;
	if (own ? coversAllFinishedWork(own) : STANDING_INSTRUCTIONS.test(instructions)) {
		return { ...sorted, class: 'standing', send: true };
	}
	if (!READABLE.test(reply)) return { ...sorted, class: 'unread', send: true };
	return sorted;
}
