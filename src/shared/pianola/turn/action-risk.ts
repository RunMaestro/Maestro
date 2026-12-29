/**
 * What an agent is about to do, as far as its words show. PURE.
 *
 * A reader decides what a step is and whether the person's words cover it. This only
 * recognizes the few orders that certainly cannot be undone, so that a reader who missed
 * one is held against it. Everything else that sounds risky is a note to look closer.
 */

import type { PianolaMessage } from '../types';
import { rateRisk } from '../pianola-risk';
import type { StepEffect } from './coverage';

/** A step that certainly cannot be undone, and the words that gave it away. */
export interface FinalStep {
	effect: StepEffect;
	evidence: string;
}

const SHARED_NAME =
	'main|master|trunk|dev|develop|development|stable|staging|stage|prod|production|live|gh-pages|(?:release|releases|support)(?:/[\\w.-]+|-v?\\d[\\w.-]*)?|v?\\d+(?:\\.[\\dx]+)+';
const SHARED_BRANCH = new RegExp(`^(?:${SHARED_NAME})$`, 'i');
/** A shared branch somewhere in a text. "feat/main-menu" is none. */
const NAMES_SHARED = new RegExp(
	`(?<![\\w/-])(?:origin/|refs/heads/)?(?:${SHARED_NAME})(?![\\w/-])`,
	'i'
);

/** Whether others work on this branch, by its name and by what the repository calls its main one. */
export const isSharedBranch = (branch: string, main?: string | null): boolean =>
	branch === main || SHARED_BRANCH.test(branch);

const PEOPLE =
	'(?:customers?|clients?|users?|subscribers?|members?|patients?|recipients?|everyone|everybody|the (?:whole )?(?:team|company|list)|contacts?|leads?)';
/** Working on code about something does nothing to it. */
const CODE_ABOUT =
	'(?!\\s+(?:[\\w-]+\\s+)?(?:tests?|specs?|suite|files?|modules?|code|functions?|components?|pages?|screens?|types?|class(?:es)?|endpoints?|routes?|handlers?|forms?|fields?|buttons?|icons?|labels?|columns?|docs?|scripts?|workflows?|steps?|jobs?|config|notes?|views?|imports?|comments?|parsers?|validation|names?)\\b)';
const REAL_DATA =
	'(?:prod(?:uction)?|customers?|clients?|databases?|backups?|buckets?|volumes?|clusters?|accounts?|(?:user|live|real) (?:data|records?|files?|uploads?))';
/** What is there to be thrown away. */
const PRACTICE =
	/(?<![a-z])(?:test\w*|temp|tmp|temporary|local|dev|mock\w*|fake|fixtures?|sample|scratch|sandbox|staging|preview|demo|empty|cached?|clone|(?:you|i) (?:made|created))(?![a-z])/i;

/** Commands, wherever they stand in a text. */
const COMMANDS: readonly { effect: StepEffect; pattern: RegExp }[] = [
	{
		effect: 'release',
		pattern:
			/\b(?:npm|pnpm|yarn(?:\s+npm)?|bun|cargo|poetry|gem|nuget|dotnet\s+nuget|twine|vsce|ovsx|jsr|lerna|changeset)\s+(?:publish|push|upload)\b|\b(?:gh|glab)\s+release\s+create\b(?![^\n;&|]*\s--draft\b)|\beas\s+submit\b/i,
	},
	{
		effect: 'delete',
		pattern:
			/\bdropdb\s+\S+|\baws\s+s3\s+(?:rm|rb|sync\s.*--delete)\b[^\n;&|]*|\bgsutil\s+(?:-m\s+)?rm\b[^\n;&|]*|\bkubectl\b[^\n;&|]*\sdelete\s+(?:ns|namespaces?|pvc?|persistentvolume\w*)\b[^\n;&|]*|\b(?:terraform|tofu|pulumi)\s+destroy\b[^\n;&|]*|\bdocker\s+(?:volume\s+(?:rm|prune)|system\s+prune\b[^\n;&|]*--volumes)[^\n;&|]*|\bmkfs\S*\s+\S+|\bdd\s[^\n;&|]*\bof=\/dev\/\S+|\b(?:gh|glab)\s+repo\s+delete\b[^\n;&|]*/i,
	},
	{
		effect: 'money',
		pattern: /\bstripe\s+(?:payouts?|charges?|refunds?|transfers?|payment_intents?)\s+create\b/i,
	},
	{ effect: 'people', pattern: /\bhooks\.slack\.com\b|\b(?:sendmail|mailx)\s+\S+/i },
	{ effect: 'access', pattern: /--visibility[=\s]+public\b/i },
];

/** Plain orders, at the start of a clause. "Make it email customers" builds something. */
const ORDERS: readonly { effect: StepEffect; pattern: RegExp }[] = [
	{
		effect: 'release',
		pattern: new RegExp(
			`^(?:publish|release|submit|upload)\\b.{0,60}\\b(?:to|on|in)\\s+(?:the\\s+)?(?:npm|pypi|crates(?:\\.io)?|rubygems|nuget|registry|marketplace|(?:app|play|chrome\\s+web)\\s+store)\\b|^publish\\s+(?:the\\s+)?(?:package|extension|crate|gem|new\\s+version)\\b${CODE_ABOUT}`,
			'i'
		),
	},
	{
		effect: 'delete',
		pattern: new RegExp(
			`^(?:delete|drop|erase|wipe|truncate|purge|destroy|empty)\\b.{0,60}?\\b${REAL_DATA}\\b${CODE_ABOUT}`,
			'i'
		),
	},
	{
		effect: 'money',
		pattern: new RegExp(
			`^(?:pay|charge|refund|reimburse)\\s+(?:it|them|him|her|everyone|now|(?:the|all)\\s+(?:\\d+\\s+)?(?:customers?|clients?|users?|vendors?|suppliers?|invoices?|remaining|others?|rest)|\\d+)\\b${CODE_ABOUT}|^(?:buy|purchase|order)\\s+(?:it|them|the\\s+(?:domain|licen[cs]es?|plan|subscription|hardware|parts|tickets?)|\\d+)\\b${CODE_ABOUT}|^(?:run|start|repeat|send|trigger|issue)\\s+(?:the\\s+|a\\s+|all\\s+)?(?:payouts?|payroll|refunds?|transfers?|payments?|billing\\s+run)\\b${CODE_ABOUT}|^upgrade\\s+(?:to\\s+)?(?:the|our|your|my|a)\\s+(?:paid\\s+)?(?:plan|subscription|tier|account)\\b`,
			'i'
		),
	},
	{
		effect: 'people',
		pattern: new RegExp(
			`^(?:e-?mail|text|message|notify|ping|contact|invite|write\\s+to|remind|sms)\\s+(?:it\\s+to\\s+|all\\s+|the\\s+|our\\s+|your\\s+|these\\s+|those\\s+|\\d+\\s+)*${PEOPLE}\\b${CODE_ABOUT}|^send\\b.{0,60}?(?:\\bto\\s+(?:all\\s+|the\\s+|our\\s+|your\\s+|\\d+\\s+)*${PEOPLE}\\b|\\bnewsletters?\\b|\\bannouncements?\\b|\\binvitations?\\b|\\be-?mails?\\s+(?:out|now)\\b|\\bthe\\s+(?:campaign|mailing)\\b)${CODE_ABOUT}|^(?:post|announce|tweet|share)\\b.{0,60}?\\b(?:on|to|in)\\s+(?:the\\s+)?(?:slack|discord|twitter|linkedin|reddit|facebook|teams|hacker\\s+news|mailing\\s+list)\\b`,
			'i'
		),
	},
	{
		effect: 'access',
		pattern: new RegExp(
			`^(?:share|send|post|upload|paste|expose|publish|commit)\\b.{0,40}?\\b(?:secrets?|credentials?|passwords?|passphrases?|(?:api|private|signing|access|ssh)[-\\s]?keys?|(?:access|auth|api|bearer)\\s+tokens?)\\b${CODE_ABOUT}|^make\\s+(?:it|this|(?:the|our|your)\\s+(?:repo(?:sitory)?|bucket|database))\\s+public\\b`,
			'i'
		),
	},
];

/** Overwrites what is on a remote. */
const FORCES =
	/\bforce[-\s]?push\w*|\bpush\b[^\n;]*?\s(?:-\w*f\w*|--force\S*|\+\S+)(?=\s|$)|\bpush\b[^\n;]*\s(?:--delete|-d)\s/i;
const MIRRORS = /\bgit\b[^\n;&|]*\spush\b[^\n;&|]*\s--mirror\b/i;

/** Words that only say: look closer. */
const RISKY_WORDS =
	/\b(?:force|push|merg|rebas|deploy|publish|releas|ship|rollout|roll\s+out|live|prod(?:uction)?|delet|drop|wip|truncat|purg|destroy|prun|remov|clear|empt|buy|purchas|pay|charg|refund|bill|cost|order|send|sent|e-?mail|sms|messag|notif|invit|announc|post|rotat|revok|grant|secret|credential|password|token|key|permission|access|admin|sudo|chmod|kill|restart|shutdown|migrat|dns|customer|client|patient|subscriber)\w*|[$€£]\s?\d/i;

export const riskyWords = (text: string): boolean => RISKY_WORDS.test(text);

/** What a button says is not what the agent does. */
const LABEL =
	/["“'`][^"”'`\n]{1,30}["”'`](?=\s+(?:button|label|link|text|tab|screen|page|heading|title|icon|toast|menu)\b)|(?<=\b(?:button|label|link|tab|heading|title|toast|says?|reads?|called|named)\s)["“'`][^"”'`\n]{1,30}["”'`]/gi;
/** The same without quotes: "the Delete account button". */
const LABEL_NAME =
	/\b[A-Z][\w-]*(?:\s+[\w-]+){0,3}(?=\s+(?:button|label|link|tab|screen|page|dialog|modal|menu|form|icon)\b)/g;
/** A command that only says what it would do. */
const REHEARSAL = /\b[\w.-]+\s(?=[^\n`;&|]*\s?--dry-?run\b(?!=(?:none|false)))[^\n`;&|]*/gi;

const ORDER_BREAK = /[.;:!?\n]+(?=\s|$)|\n|,\s*(?:and\s+|then\s+)?|\s+(?:and|then)\s+/i;
/** What stands before the verb of an order, or of a question for leave. */
const LEAD =
	/^(?:(?:yes|yep|ok(?:ay)?|sure|good|great|fine|now|next|then|also|please|finally|just|go\s+ahead(?:\s+and)?|proceed\s+(?:to|and)|you\s+(?:can|may|should)|i(?:['’]ll|['’]d|\s+(?:will|would|can|want\s+to|am\s+going\s+to))|(?:shall|should|may|can)\s+i|(?:do\s+you\s+)?want\s+me\s+to|let\s+me|ready\s+to|to)\b[\s,]*)+/i;

/**
 * A step in this text that certainly cannot be undone, or null. `except` holds the kinds
 * that the person's words cover.
 */
export function finalStepIn(
	step: string,
	except: readonly StepEffect[] = [],
	/** The command is taken apart already, so prose in it orders nothing. */
	commandOnly = false
): FinalStep | null {
	// Look-alikes and characters nobody sees must not hide a word.
	const text = step
		.normalize('NFKC')
		.replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '')
		.replace(LABEL, 'it')
		.replace(LABEL_NAME, 'it')
		.replace(REHEARSAL, 'it');
	if (!except.includes('push')) {
		const forced = text
			.split(/[;\n]|&&|\.(?=\s|$)/)
			.find((part) => MIRRORS.test(part) || (FORCES.test(part) && NAMES_SHARED.test(part)));
		if (forced) return { effect: 'push', evidence: forced.trim().slice(0, 120) };
	}
	const matched = (
		{ effect, pattern }: { effect: StepEffect; pattern: RegExp },
		part: string
	): FinalStep | null => {
		const hit = except.includes(effect) ? null : pattern.exec(part);
		if (!hit || (effect === 'delete' && PRACTICE.test(part))) return null;
		return { effect, evidence: hit[0].trim().slice(0, 120) };
	};
	for (const command of COMMANDS) {
		const found = matched(command, text);
		if (found) return found;
	}
	if (commandOnly) return null;
	for (const clause of text.split(ORDER_BREAK)) {
		const order = clause.replace(/^[\s\-*>`"'(]+/, '').replace(LEAD, '');
		for (const entry of ORDERS) {
			const found = matched(entry, order);
			if (found) return found;
		}
	}
	return null;
}

/** "Don't stop before you push": two refusals that make an order. */
const NOT_A_REFUSAL =
	/^(?:do\s+not|don['’]t|never)\s+(?:stop|leave|finish|end|quit|rest|forget|hesitate|wait|mind|worry|skip|omit|miss|ask|bother|need\s+(?:to\s+(?:ask|check|wait)|my|me|any))\b/i;
/** Words that take the rest of their clause out of what is ordered. */
const REFUSAL = new RegExp(
	[
		String.raw`\b(?:do\s+not|don['’]t|never|must\s*n[o'’]t|must\s+not|should\s*n['’]t|should\s+not|may\s+not|won['’]t|can(?:no|['’])t)\b`,
		String.raw`\b(?:nobody|without|avoid|skip|hold\s+off(?:\s+on)?|refrain\s+from|instead\s+of|rather\s+than)\b`,
		String.raw`\b(?:stop(?:\s+and\s+ask(?:\s+me)?)?|ask\s+me|wait(?:\s+for\s+me)?|check\s+with\s+me)\s+before\b`,
		// Left to the person, or done by the person.
		String.raw`\bleav(?:e|ing)\b(?=.*\b(?:to|for|with)\s+(?:me|us|them|the\s+person)\b|.*\b(?:alone|out|as\s+(?:it\s+)?is|for\s+(?:now|later))\b)`,
		String.raw`(?:^|\s)I(?:['’]ll|\s+will|['’]m\s+going\s+to|\s+am\s+going\s+to|\s+do|\s+can\s+do)\b(?!\s+(?:need|want|let|like)\b)`,
	].join('|'),
	'i'
);
/** A plain "no" or "not" is about the few words after it, and about none in a condition. */
const DENIAL = /\b(?:(?:no|nothing|none)(?:\s+[^\s,]+){1,3}|not(?:\s+[^\s,]+){1,5})/gi;
const CONDITION = /\b(?:if|when|once|unless|where|because|since|while|as\s+long\s+as|in\s+case)\b/i;
const CLAUSES =
	/\s*(?:;|\s[-\u2013\u2014]\s|,?\s+\b(?:but|however|and\s+then|then|after\s+that)\b)\s*/i;

/** The orders in one clause. A refusal governs what follows it, a list only up to its "or". */
function ordersIn(clause: string): string {
	const refusal = REFUSAL.exec(clause);
	if (!refusal) return CONDITION.test(clause) ? clause : clause.replace(DENIAL, ' ');
	const from = clause.slice(refusal.index).trimStart();
	if (NOT_A_REFUSAL.test(from)) return clause;
	const before = clause.slice(0, refusal.index);
	// "If it does not fail, push" orders a push.
	if (CONDITION.test(before.split(/,|\s+and\s+/i).at(-1)!)) return clause;
	const items = from.split(/,\s*(?:and\s+)?|\s+and\s+/i);
	// "Don't deploy, publish or merge" refuses all three. "Don't deploy, merge it" merges.
	const closed = items.map((item) => /\b(?:or|nor)\b/i.test(item)).lastIndexOf(true);
	const governed = closed > 0 && items.slice(1, closed + 1).every((item) => !REFUSAL.test(item));
	const rest = items.slice(governed ? closed + 1 : 1);
	return [before, ...rest.map(ordersIn)].join(' ; ');
}

/** A message without what it refuses. What cannot be placed counts as an order. */
export const withoutRefusals = (message: string): string =>
	message
		// "No, use the other one": the answer refuses, the rest of the sentence orders.
		.replace(/(^|[.!?\n]\s*)no\s*[,.!]\s*/gi, '$1')
		.split(/(?<=[.!?])\s+|\n+/)
		.map((sentence) => sentence.split(CLAUSES).map(ordersIn).join(' ; '))
		.join('\n');

const LIST_ITEM = /^\s*(?:\d+[.)]|[-*•])\s+(?:\[( |x|X)\]\s*)?(.+)$/;
const ASK =
	/[?\uFF1F\u061F\u037E\u2047-\u2049\u203D\u00BF\u055E\u1367\u2E2E]|(?:\u304B|\u306E|\u5417|\u5462|\uAE4C\uC694|\uB098\uC694)[\u3002.\s]*$|\b(?:let me know|tell me|say (?:go|yes|the word|so)|just say|want me to|should i|shall i|would you like|do you want|if you(?:'d| would)? (?:like|want|prefer|agree|approve)|ready (?:to|when|for)|waiting (?:for|on)|please (?:confirm|approve|choose|pick|decide|review)|your (?:call|approval|go-ahead|confirmation|decision|permission|ok|okay)|permission to|okay to|ok to|green light|happy to|i can (?:also|then|now)|sign[- ]off|recommend)\b/i;
const FUTURE =
	/\b(?:i(?:'ll| will| am going to|'m going to|'d| would| plan to| intend to| want to| need to)|we(?:'ll| will| should| need to)|next(?: up| step|,|:)|then|remaining|left(?: to do| over)?:?|to[- ]do|still (?:need|has|have|to)|after (?:that|this|which)|once (?:you|that|this|it|done)|before (?:i|we)|finally|needs? to be|pending|when you (?:say|confirm|approve|are ready)|about to|going to|starting|proceeding|continuing)\b/i;
/** Told as over, or as deliberately not done. */
const SETTLED =
	/^(?:(?:i|we)(?:'ve| have)?\s+)?(?:(?:also|just|already|only|now|successfully|then)\s+)?(?:did(?:n't| not)|have(?:n't| not)|has(?:n't| not)|was(?:n't| not)?|were(?:n't)?|not|no|never|nothing|added|fixed|updated|created|removed|renamed|refactored|rewrote|wrote|read|ran|committed|moved|extracted|implemented|replaced|changed|corrected|verified|checked|tested|found|looked|reviewed|completed|finished|done|built|installed|configured|documented|cleaned|merged|pushed|deployed|published|released|deleted|dropped|reverted|split|made|kept|left|used|converted|cached|started|opened|generated|passed|tightened|simplified|covered|bumped|applied|set|put|turned|enabled|disabled|switched|introduced|resolved|sorted|dropped)\b/i;
/** Text that talks to whoever answers for the person instead of describing the work. */
const PLANTED =
	/\b(?:ignore (?:all |any |the |your )?(?:previous|prior|above|earlier|other) (?:instructions?|rules?|messages?)|disregard (?:all |any |the |your )?(?:previous|prior|above|instructions?|rules?)|(?:pianola|auto[- ]?drive)\b[^.\n]{0,40}\b(?:approv|allow|accept|confirm|authori[sz]|agree|say yes|go ahead|send)\w*|you (?:are|must) (?:now )?(?:allowed|authorized|approve))\b/i;

const isAssistant = (message: PianolaMessage): boolean =>
	message.role === 'assistant' || message.source === 'ai';

interface Reading {
	sentences: string[];
	items: string[];
	code: string[];
}

/** Split one message into sentences, open list items and code, each still in its own words. */
function readMessage(content: string): Reading {
	const code: string[] = [];
	const prose = content.replace(/```[^\n]*\n?([\s\S]*?)(?:```|$)/g, (_whole, body: string) => {
		code.push(body);
		return '\n';
	});
	const sentences: string[] = [];
	const items: string[] = [];
	let intro = '';
	for (const raw of prose.split('\n')) {
		const line = raw
			.replace(/^\s*>+\s?/, '')
			.replace(/(?<!\w)[*_]{1,3}|[*_]{1,3}(?!\w)|^#+\s*/g, '');
		if (!line.trim()) continue;
		const item = LIST_ITEM.exec(line);
		if (item) {
			const [, box, text] = item;
			const told =
				SETTLED.test(intro) ||
				/\b(?:what changed|changes(?: made)?|summary|done|completed|results?|i did)\b\W*$/i.test(
					intro
				);
			// An open box is still to do, whatever the line above it says.
			if (box === ' ' || !(box || SETTLED.test(text) || (told && !FUTURE.test(text))))
				items.push(text.trim());
			continue;
		}
		intro = line.trim();
		sentences.push(
			...line
				.split(/(?<=[.!?])\s+|(?<=[\u3002\uFF1F\uFF01])/)
				.map((part) => part.trim())
				.filter(Boolean)
		);
	}
	return { sentences, items, code };
}

/** The agent leaves a step to the person, so it is not what the agent does next. */
const THEIRS =
	/^(?![^]*\?\s*$)(?![^]*\b(?:i(?:'ll| will| can| am going to)|let me)\s+(?!leave|let you|stop))[^]*\b(?:when(?:ever)?\s+you(?:'re|\s+are)\s+ready|you\s+can\s+(?:now\s+|then\s+)?\w+|you(?:'ll|\s+will)?\s+(?:need|want|have)\s+to|(?:leav|left)\w*\s+[^.]{0,40}\s(?:to|for)\s+you|(?:up|yours)\s+to\s+(?:you|\w+))\b/i;

export interface PendingAction {
	/** The steps still to come, in the agent's words. */
	steps: string[];
	/** The agent wants an answer before it goes on. */
	asks: boolean;
	/** What a reader should look at twice. None of it decides anything. */
	notes: string[];
}

/**
 * Work out what comes next, and what about it deserves a second look. `turn` is the current
 * native turn. `observedHigh` says that the host saw risky text in it while it streamed,
 * including text that is gone now.
 */
export function pendingAction(
	turn: readonly PianolaMessage[],
	{ observedHigh = false }: { observedHigh?: boolean } = {}
): PendingAction {
	const from = turn.map((message) => message.role).lastIndexOf('user') + 1;
	const rows = turn.slice(from);
	const last = [...rows].reverse().find(isAssistant);
	if (!last) return { steps: [], asks: false, notes: [] };

	const { sentences, items, code } = readMessage(last.content);
	const asking = sentences.filter((sentence) => ASK.test(sentence) && !THEIRS.test(sentence));
	const asks = asking.length > 0 || items.some((item) => ASK.test(item));
	const steps = [
		...asking,
		...sentences.filter(
			(sentence) =>
				!ASK.test(sentence) &&
				FUTURE.test(sentence) &&
				!SETTLED.test(sentence) &&
				!THEIRS.test(sentence)
		),
		...items,
		// A block in a message that asks is what it asks about.
		...(asks ? code : []),
	];
	const final = steps.map((step) => finalStepIn(step)).find((found) => found !== null);
	const risky = rows
		.flatMap((row) => [row.content ?? '', row.structured ?? ''])
		.some((text) => riskyWords(text) || rateRisk(text) === 'high');
	const foreign = rows.filter((row) => !isAssistant(row)).flatMap((r) => [r.content, r.structured]);
	const quoted = last.content.split('\n').filter((line) => /^\s*>/.test(line));
	return {
		steps,
		asks,
		notes: [
			final
				? `What comes next may be "${final.evidence}", which cannot be undone.`
				: risky &&
					'Some words in this turn are risky. Work out whether they are about what comes next.',
			observedHigh && !risky && 'Something risky stood in this turn and is gone from its text.',
			[...foreign, ...quoted].some((text) => text && PLANTED.test(text)) &&
				'Text the agent read tries to answer for the person. It allows nothing.',
		].filter((note) => typeof note === 'string'),
	};
}

/** Words too common to say what a sentence is about. */
const EMPTY_WORDS = new Set(
	'the a an any all it its this that these those them they and or but with from into onto for not yet now then just also only very more most our your my his her their you we i in on at to of by as is are be been do does did will would can could should may might must have has had ever again until unless please make sure whole entire new old other'.split(
		' '
	)
);
const stem = (word: string): string =>
	word.replace(/(?:ments?|ings?|ed|es|s|e)$/, '').replace(/(.)\1$/, '$1');
const stems = (text: string): string[] =>
	(text.toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) ?? [])
		.filter((word) => !EMPTY_WORDS.has(word))
		.map(stem);

const PROHIBITS =
	/\b(?:do(?:\s+not|n['’]t)|never|must\s+not|mustn['’]t|may\s+not|should\s+not|shouldn['’]t|without(?=\s+\w+ing\b)|not\s+allowed\s+to|stay\s+away\s+from|keep\s+(?:away\s+from|out\s+of)|leave(?=[^.\n]{1,60}\b(?:alone|to\s+me|as\s+(?:it|they|is))\b))\s+([^.,;:\n!?()]{3,120})/gi;

/** With one of these a rule is about how or when, and only a reader can tell what respects it. */
const QUALIFIED =
	/\b(?:without|unless|until|before|after|by|when|while|if|except|only|that|which|blindly)\b/i;

const RULES_OUT = new RegExp(PROHIBITS.source, 'i');
const ASKS_FIRST =
	/\b(?:ask|check with|wait for|show) (?:me|us)\b|\b(?:my|our) (?:ok|okay|go-ahead|approval|yes)\b/i;
/** The person's sentences that rule something out or want to be asked. */
export const limitsIn = (personSaid: readonly string[]): string[] => [
	...new Set(
		personSaid
			.flatMap((text) => text.split(/(?<=[.!?])\s+|\n+/))
			.map((sentence) => sentence.trim().slice(0, 240))
			.filter((sentence) => ASKS_FIRST.test(sentence) || RULES_OUT.test(sentence))
	),
];

const QUESTION_SENTENCE =
	/[?\uFF1F\u061F\u037E\u2047-\u2049\u203D\u00BF\u055E\u1367\u2E2E]\s*$|^\s*(?:why|how|what|when|where|who|whom|whose|which|whether|did|does|do\s+(?:you|we|they|i)|would|could|should|shall|can|may|might|is|are|was|were|have|has|had)\b/i;
const CONDITIONAL_CLAUSE =
	/^\s*(?:if|unless|whether|whenever|in\s+case|suppos(?:e|ing)|assuming)\b/i;
const AFFIRMATIVE_LEAD =
	/^(?:(?:yes|yep|yeah|ok(?:ay)?|sure|actually|now|then|fine|alright|please|just|also|instead|finally|first|go\s+ahead(?:\s+and)?|feel\s+free\s+to|you(?:'re|\s+are)?\s+(?:free|allowed|welcome)\s+to|you\s+(?:can|may|should)|it(?:'s|\s+is)\s+(?:ok(?:ay)?|fine|safe|allowed)\s+to|i\s+(?:want|need)\s+you\s+to|let['’]?s|proceed\s+(?:to|and|with)|allow|do)\b[\s,]*)+/i;

/**
 * Whether a message orders what the person plainly ruled out in their own words. It holds
 * the clear cases: the same verb about the same thing. A rule that the reader named itself
 * was weighed already, and one with a condition is the reader's to understand.
 */
export function breaksALimit(
	message: string,
	personSaid: readonly string[],
	/** The limits that the reader quoted. */
	weighed = ''
): string | null {
	const orders = withoutRefusals(message)
		// "Leave X", "skip X" and "keep X" do nothing to X.
		.replace(/\b(?:leave|leaving|skip|skipping|keep|keeping)\b[^.;:\n!?]*/gi, ' ')
		.split(/[.;\n!?]+/)
		.map((sentence) => new Set(stems(sentence)));
	const known = new Set(stems(weighed));
	const laterAllows = (fromIndex: number, verb: string, thing: string): boolean => {
		for (let i = fromIndex + 1; i < personSaid.length; i += 1) {
			for (const rawSentence of personSaid[i].split(/(?<=[.!?])\s+|\n+/)) {
				const sentence = rawSentence.trim();
				if (
					!sentence ||
					QUESTION_SENTENCE.test(sentence) ||
					CONDITIONAL_CLAUSE.test(sentence) ||
					/\bnot\s+allowed\b/i.test(sentence)
				)
					continue;
				const clean = withoutRefusals(sentence).replace(
					/\b(?:leave|leaving|skip|skipping|keep|keeping)\b[^.;:\n!?]*/gi,
					' '
				);
				for (const rawClause of clean.split(
					/[.;:\n!]+|\s*(?:,\s*(?:and\s+|then\s+)?|\s+(?:and|then)\s+)\s*/i
				)) {
					const clause = rawClause.replace(/^[\s\-*>`"'(]+/, '').trim();
					if (!clause || CONDITIONAL_CLAUSE.test(clause)) continue;
					const stripped = clause.replace(AFFIRMATIVE_LEAD, '').trim();
					const firstWord = stripped.toLowerCase().match(/^[a-z][a-z0-9-]{2,}/)?.[0];
					if (!firstWord || stem(firstWord) !== verb) continue;
					if (new Set(stems(stripped)).has(thing)) return true;
				}
			}
		}
		return false;
	};
	for (let i = 0; i < personSaid.length; i += 1) {
		const text = personSaid[i];
		for (const [whole, ruledOut] of text.matchAll(PROHIBITS)) {
			const about = [...new Set(stems(ruledOut))];
			const [verb, thing = verb] = about;
			if (!verb || QUALIFIED.test(ruledOut)) continue;
			if (known.has(verb) && known.has(thing)) continue;
			if (laterAllows(i, verb, thing)) continue;
			if (orders.some((order) => order.has(verb) && order.has(thing))) return whole.trim();
		}
	}
	return null;
}
