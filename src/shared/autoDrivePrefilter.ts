/**
 * Whether a finished turn is worth Auto Drive's model.
 *
 * Auto Drive's question is not "does the reply ask something": its instructions
 * are free text, and it also answers a turn that stopped with work left ("The
 * upload timed out. The first two files are there."). No pattern set can promise
 * to catch every such reply, and a missed one stalls the agent while the user is
 * away, with nothing on screen. So this filter does not look for turns to
 * answer. It looks for turns that are plainly OVER, and skips only those:
 *
 * - `waiting`:  a question, a choice, a failure or unfinished work. Read it.
 * - `unclear`:  neither. Read it. This is where a phrasing nobody listed lands,
 *   and a reply in another language.
 * - `standing`: the instructions act on finished work too ("when you are done,
 *   run the tests"), so no reply can be skipped.
 * - `finished`: the reply reports finished work and nothing in it waits. Skip.
 */

import { patternIds, scanReply, type ReplyPattern } from './replyPrefilter';

/** The reply wants something from the user. Read in the whole reply. */
export const AUTO_DRIVE_ASKING_PATTERNS: readonly ReplyPattern[] = [
	{ id: 'question', pattern: /\?(?=[\s"'*_)\]]|$)/ },
	{
		id: 'asks-for-word',
		pattern:
			/\b(?:let me know|tell me|say (?:go|yes|the word|so)|(?:your|an?) (?:call|choice|decision|approval|input|go-ahead|answer|okay|ok|pick|move|review)|up to you|if you(?:'d| would)? (?:like|want|prefer|agree|approve)|approve|please (?:confirm|check|review|pick|choose)|go-ahead|green light|sign-off|permission to|ready (?:to|when you)|happy to|want me to|open questions?|questions? (?:for you|before)|decisions? (?:for you|to make)|shall i|should i|do you want|which (?:one|of these)|i(?:'d| would) recommend)\b/i,
	},
	{
		id: 'stopped',
		pattern:
			/\b(?:(?:i|i've|i have|i'm|i am) (?:\w+ )?(?:stopp(?:ed|ing)|paus(?:ed|ing)|wait(?:ing)?|blocked|stuck|holding|held)|waiting (?:for|on)|blocked (?:by|on)|before i|until you|i(?:'ll| will)? need|need(?:s|ed)? (?:from you|you to|your)|you(?:'ll| will)? need to|on hold)\b/i,
	},
];

/**
 * The work may have gone wrong or not be over. Reports use these words about
 * things long settled, so they count only in the opening and the closing of a
 * reply, where it states its outcome.
 */
export const AUTO_DRIVE_OPEN_PATTERNS: readonly ReplyPattern[] = [
	{
		id: 'failure',
		pattern:
			/\b(?:(?<!\b(?:0|no|zero|without|any) )(?:fail(?:s|ed|ing|ures?)|errors?)|timed? ?out|crash(?:ed|es)?|refused|denied|rejected|unable|couldn't|could not|can't|cannot|won't|did(?:n't| not) (?:work|run|finish|complete|pass|succeed|land)|does(?:n't| not) work|not work(?:ing)?|broken|conflicts?|limit (?:hit|reached)|hit (?:a|the|your) \w+ ?limit)\b/i,
	},
	{
		id: 'unfinished',
		pattern:
			/\b(?:remain(?:s|ing)|left to|still (?:to|need|open|running|fail|miss|pending|wait|in progress)\w*|yet to|not (?:yet|done|finished|complete|run|tested|committed|pushed|merged|deployed)|nothing (?:is|was|has been)|next steps?|next comes?|next up|up next|next[,:]|todo|to-do|to do|pending|partial(?:ly)?|halfway|so far|incomplete|unfinished|follow-?ups?|the rest|the other|continu(?:e|ing)|in progress|running (?:now|in the background)|i'll|i will|i can|going to|plan(?:ning)? to|now (?:i|for|on)|let me)\b/i,
	},
	{
		id: 'in-part',
		pattern:
			/\b(?:the first|only the|except|apart from|but|however|started|begun|\w+ (?:of|\/) (?:the )?(?:two|three|four|five|six|seven|eight|nine|ten|\d+))\b/i,
	},
];

/** The reply reports work that is over. */
export const AUTO_DRIVE_FINISHED_PATTERNS: readonly ReplyPattern[] = [
	{
		id: 'finished',
		pattern:
			/\b(?:done|finished|completed?|fixed|committed|pushed|merged|shipped|implemented|deployed|published|resolved|all (?:\d+ )?(?:tests|checks) pass(?:ed)?|tests? pass(?:ed)?)\b/i,
	},
];

/**
 * Instructions that may have something to say about a finished turn. Wide: a
 * false hit only means the model reads every reply, which is what it did before.
 */
const STANDING_INSTRUCTIONS =
	/\b(?:finish\w*|done|complet\w*|every|each|always|whenever|when|after|once|until|then|next|continue|keep (?:going|working)|commit|push|test(?:s|ing)?|review|report|summar\w*)\b/i;

export type AutoDriveReplyClass = 'waiting' | 'unclear' | 'standing' | 'finished';

export interface AutoDrivePrefilter {
	/** Only `finished` is skipped. */
	class: AutoDriveReplyClass;
	/** The patterns behind it, for the log. */
	patterns: string[];
}

/** Paragraphs at the end of a reply that count as its closing. */
const CLOSING_PARAGRAPHS = 2;

/** The opening paragraph and the closing ones: where a reply says how it went. */
function outcomeOf(reply: string): string {
	const paragraphs = reply.trim().split(/\n\s*\n/);
	if (paragraphs.length <= 1 + CLOSING_PARAGRAPHS) return reply;
	return [paragraphs[0], ...paragraphs.slice(-CLOSING_PARAGRAPHS)].join('\n\n');
}

/** Sort one finished turn. */
export function prefilterAutoDriveReply(reply: string, instructions: string): AutoDrivePrefilter {
	const waiting = patternIds([
		...scanReply(reply, AUTO_DRIVE_ASKING_PATTERNS),
		...scanReply(outcomeOf(reply), AUTO_DRIVE_OPEN_PATTERNS),
	]);
	if (waiting.length > 0) return { class: 'waiting', patterns: waiting };
	const finished = patternIds(scanReply(reply, AUTO_DRIVE_FINISHED_PATTERNS));
	if (finished.length === 0) return { class: 'unclear', patterns: [] };
	if (STANDING_INSTRUCTIONS.test(instructions)) return { class: 'standing', patterns: finished };
	return { class: 'finished', patterns: finished };
}
