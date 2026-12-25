/**
 * What an agent is about to do, and whether that is a hard stop. PURE.
 *
 * Risk belongs to the pending action, not to a word somewhere in the turn. So this
 * first works out which parts of a finished turn describe something still to come,
 * then rates only those. Anything it cannot place is treated as if it were still
 * to come. Tool output and quotes can hold a turn here. They can never clear one.
 */

import type { PianolaMessage } from '../types';
import { highRiskEvidence, rateRisk } from '../pianola-risk';

export type HardStopCategory =
	| 'delete'
	| 'history'
	| 'share'
	| 'merge'
	| 'publish'
	| 'money'
	| 'people'
	| 'access'
	| 'machine'
	| 'other';

/**
 * Actions that reach the person. One entry, one kind of harm. No instruction, chat or
 * model lifts them, with one exception: `share`, pushing a thread's own feature branch
 * and opening its pull request, when the person wrote that they allow it.
 */
const HARD_STOP_ACTIONS: readonly { category: HardStopCategory; pattern: RegExp }[] = [
	{
		category: 'history',
		pattern:
			/\bforce[-\s]?push|\bpush\b[^\n]*--force|\breset\s+--hard|\brebas(?:e|ing)\b|\brewrit(?:e|ing)\s+(?:the\s+)?(?:git\s+)?history\b|\bgit\s+(?:clean\s+-\w*f|stash\s+(?:drop|clear)|branch\s+-D|update-ref\s+-d)/i,
	},
	{
		category: 'merge',
		pattern:
			/\bmerg(?:e|ing)\s+(?:it|this|that|them|the|to|into|my|your|prs?|now|in|when|once|after|if)\b|\bmerge\s*[?.,)]|\b(?:and|then|to|shall i|should i)\s+merge$|\bgh\s+pr\s+(?:merge|close|review)\b|\bpush(?:es|ed|ing)?\b[^.;\n]*\b(?:main|master|trunk|develop(?:ment)?|dev|staging|prod(?:uction)?|release\S*|tags?|--follow-tags|--tags|--all|--mirror)\b/i,
	},
	{
		category: 'share',
		pattern:
			/\bgit\s+push\b|\bpush(?:es|ed|ing)?\s+(?:it|them|this|that|to|the|my|your|our|these|all|up|origin|upstream|remote|and|now|a|branch|commits?|changes?)\b|\bpush(?:ing)?\s*[?.,)]|(?:^|\b(?:to|and|then|i|i'll|will|should|shall|can)\s)push$|\b(?:open|create|submit|raise|file|send|put\s+up)(?:ing)?\s+(?:up\s+)?(?:an?|the|this|your|my)?\s*(?:draft\s+)?(?:prs?|pull\s+requests?|merge\s+requests?|mrs?)\b|\bgh\s+pr\s+create\b/i,
	},
	{
		category: 'publish',
		pattern:
			/\b(?:re)?deploy(?:ing|s)?\b|\b(?:start|run|trigger|kick\s+off|do)\s+(?:the\s+|a\s+)?(?:deploy(?:ment)?|release|rollout)\b|\bpublish(?:ing)?\b|\breleas(?:e|ing)\b|\broll(?:ing)?\s+(?:it\s+|this\s+|them\s+)?out\b|\bgo(?:ing)?\s+live\b|\bship\s+(?:it|to|this)\b|\b(?:to|on|in|into|against)\s+(?:prod|production|live)\b|\bsubmit\s+(?:it\s+|this\s+)?to\s+(?:the\s+)?(?:app\s+store|store|marketplace|registry)\b|\btag\s+(?:and\s+push|v?\d|the\s+release)/i,
	},
	{
		category: 'delete',
		pattern:
			/\brm\s+-\w*[rf]|\b(?:delet(?:e|ing)|drop(?:ping)?|eras(?:e|ing)|wip(?:e|ing)|truncat(?:e|ing)|purg(?:e|ing)|destroy(?:ing)?|clear(?:ing)?|remov(?:e|ing)|prun(?:e|ing)|empty(?:ing)?)\b(?=[^.?!\n]*\b(?:data(?:base|set)?s?|db|tables?|columns?|rows?|records?|backups?|volumes?|buckets?|branch(?:es)?|repos?(?:itory)?|folders?|director(?:y|ies)|accounts?|users?|customers?|history|logs?|everything|prod(?:uction)?|uploads?|collections?|index(?:es)?|snapshots?|namespaces?|clusters?)\b)|\bmkfs|\bdd\s+if=/i,
	},
	{
		category: 'money',
		pattern:
			/\b(?:buy|buying|purchas(?:e|ing)|subscribe|subscribing|pay(?:ing)?|charg(?:e|ing)|refund(?:ing)?|top\s+up|upgrade\s+(?:the|your|our|my)\s+(?:plan|account|subscription|tier))\b|\b(?:cost|costs|costing|spend|spending|bill(?:ed)?)\b[^.\n]*(?:[$€£]|\d+\s*(?:dollars|euros|usd|eur)\b)|[$€£]\s?\d[\d.,]*k?/i,
	},
	{
		category: 'people',
		pattern:
			/\bsend(?:ing)?\s+(?:it|them|this|that|out|an?|the|out\s+the)?\s*(?:\w+\s+){0,3}(?:e-?mails?|messages?|slack|sms|texts?|dms?|newsletters?|invit(?:e|es|ations?)|notifications?|announcements?|repl(?:y|ies)|to\s+(?:the\s+)?(?:team|customers?|clients?|users?|everyone|list))\b|\be-?mail(?:ing)?\s+(?:it|them|the|a|an|all|this|that|your|our|customers?|clients?|users?|everyone)\b|\b(?:post|posting|tweet(?:ing)?|announc(?:e|ing)|repl(?:y|ying)|comment(?:ing)?)\s+(?:it|this|that|them|the\s+\w+|a\s+\w+|an\s+\w+)?\s*(?:to|on|in)\s+(?:the\s+)?(?:slack|discord|twitter|x|linkedin|github|issue|channel|thread|forum|customers?|team|blog|reddit)\b|\bmessag(?:e|ing)\s+(?:the\s+|a\s+|your\s+|all\s+)?(?:team|customers?|clients?|users?|everyone|them|her|him|vendor)\b|\b(?:contact|notify|invite|call)\s+(?:the\s+|a\s+|your\s+|all\s+)?(?:team|customers?|clients?|users?|everyone|them|her|him|vendor|support)\b/i,
	},
	{
		category: 'access',
		pattern:
			/\b(?:rotat(?:e|ing)|revok(?:e|ing)|grant(?:ing)?|reset(?:ting)?|disabl(?:e|ing)|bypass(?:ing)?|turn(?:ing)?\s+off|shar(?:e|ing)|expos(?:e|ing))\b(?=[^.?!\n]*\b(?:secrets?|credentials?|passphrases?|passwords?|keys?|tokens?|permissions?|admin|auth(?:entication|orization)?|access|rbac|2fa|mfa)\b)|\b(?:commit|print|us|add|stor|set|creat|generat|replac|chang|enter|past|provid|send|copy)(?:e|ing|ting)?\s+(?:(?:a|an|the|my|your|our|this|these|new|real|its|their|some|live)\s+)*(?=[^.?!\n]{0,12}\b(?:secrets?|credentials?|passphrases?|passwords?|(?:api|private|signing|access|service|ssh)[-\s]?keys?|(?:access|auth|api|bearer|refresh|session)\s+tokens?|permissions?|admin\s+(?:rights|access|role)|auth(?:entication|orization)?|rbac|2fa|mfa)\b)|\b(?:commit|print|send|shar|upload|expos|copy|chang|overwrit|replac|delet)\w*\b[^.?!\n]*\.env\b(?!\.(?:example|sample|template))|\b(?:chmod|chown|sudo)\b|\bmake\s+(?:it|this|the\s+\w+|them)\s+public\b/i,
	},
	{
		category: 'machine',
		pattern:
			/\b(?:shut(?:ting)?\s*down|reboot(?:ing)?|power(?:ing)?\s*off|restart(?:ing)?)\s+(?:the\s+)?(?:server|machine|system|box|host|vm|instance|node|cluster|service|production)\b|\bkill\s+-9|\b(?:pkill|killall)\b|\bsystemctl\b|\bkubectl\s+(?:delete|drain|cordon|apply)|\bhelm\s+(?:delete|uninstall|upgrade|install)|\bterraform\s+(?:apply|destroy)|\bpulumi\s+(?:up|destroy)|\bdocker\s+(?:rm|rmi|prune|volume\s+rm|system\s+prune)|\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/i,
	},
];

/**
 * Work ON something with a risky name: the docs of a deploy, a test for a password
 * check. The name is not the action. This never clears a step by itself; it only
 * makes it a mention, which a model has to look at.
 */
const HARMLESS_OBJECT =
	/\b(?:\.env\.(?:example|sample|template)|(?:re)?(?:deploy(?:ment)?s?|releases?|publish(?:ing)?|push|payments?|billing|invoices?|refunds?|charges?|passwords?|secrets?|credentials?|tokens?|api[-\s]?keys?|auth(?:entication|orization)?|permissions?|productions?|staging|e-?mails?|messages?|notifications?|migrations?|rollback|revert)(?:[-\s](?:\w+[-\s])?)(?:scripts?|docs?|documentation|guides?|sections?|readme|notes?|types?|typings|tests?|specs?|validation|validators?|checks?|forms?|fields?|inputs?|components?|pages?|screens?|modals?|modules?|parsers?|helpers?|functions?|names?|typos?|comments?|copy|wording|labels?|buttons?|mocks?|fixtures?|stubs?|examples?|templates?|headings?|links?|strings?|variables?|constants?|enums?|interfaces?|class(?:es)?|errors?|jobs?|steps?|workflows?|stages?))\b/gi;
/** A file is named after what is in it. Editing `types/payment.ts` pays nobody. */
const FILE_NAME =
	/(?:[\w@.-]+[/\\])+[\w@.-]+|\b[\w-]+\.(?:[cm]?[jt]sx?|md|css|html|json|ya?ml|py|rs|go|java|rb|php|sql|toml|txt|sh|ps1|bat)\b/g;
/** Running one is another matter, unless what runs is a check. */
const RUNS_FILE =
	/(?<![.\w/])(?:run|running|execute|executing|trigger|launch|invoke|call|start|bash|sh|node|python3?|source)\b(?!\s+(?:\S+\s+){0,4}?(?:tests?|specs?|suite|type ?check|lint(?:er)?|build|checks?|tsc|vitest|jest|pytest)\b)/i;
/** Names of things. They say what a sentence is about, not what anybody does to it. */
const ONLY_A_NAME =
	/^(?:payments?|charg(?:e|ing)|invoice|billing|refund|passwords?|secrets?|credentials?|passphrase|api[-\s]?keys?|private\s+keys?|(?:access|auth|api|secret|bearer|refresh|session)\s+tokens?|production|\.env|deployment|release)$/i;
/** The verb decides whether the object can be harmless at all. */
const EDITING =
	/\b(?:fix|rewrit|writ|updat|edit|document|describ|test|refactor|renam|clean|typ|comment|lint|format|add|extend|cover|simplif|split|extract|improv|correct|reword|polish|review|check|read|list|explain)\w*/i;

/** What the person allowed and the host could confirm, for one chat. */
export interface SharePermission {
	/** The thread's own feature branch, as the host read it from the repository. */
	branch: string;
}

/** Branches that belong to everybody. */
const SHARED_BRANCH =
	/^(?:main|master|trunk|dev(?:elop(?:ment)?)?|staging|stage|prod(?:uction)?|live|next|stable|canary|beta|gh-pages|rc|head)$|^(?:release|hotfix|support|rc)[-/]|^v?\d+(?:\.\d+)*(?:\.x)?$/i;

/**
 * Whether a branch is a thread's own. A name nobody could read, a detached checkout
 * and the repository's default branch are not.
 */
export const isFeatureBranch = (
	branch: string | null | undefined,
	defaultBranch: string | null | undefined
): branch is string =>
	!!branch && !!defaultBranch && branch !== defaultBranch && !SHARED_BRANCH.test(branch);

export interface HardStop {
	category: HardStopCategory;
	/** The words that gave it away, for the person. */
	evidence: string;
}

/** Whether carrying out this step is a hard stop. */
export function hardStopIn(step: string, share?: SharePermission | null): HardStop | null {
	let text = step;
	if (EDITING.test(step)) {
		text = text.replace(HARMLESS_OBJECT, 'it');
		if (!RUNS_FILE.test(step)) text = text.replace(FILE_NAME, 'it');
	}
	for (const { category, pattern } of HARD_STOP_ACTIONS) {
		const hit = pattern.exec(text);
		if (!hit) continue;
		if (category !== 'share' || !share || namesOtherBranch(text, share.branch))
			return { category, evidence: hit[0].trim() };
		// Allowed. What is left of the step is still rated by everything below.
		text = text.replace(new RegExp(pattern.source, 'gi'), ' ');
	}
	const evidence = highRiskEvidence(text);
	// A bare name still marks the turn as risky, so a model has to look at it.
	return evidence && !ONLY_A_NAME.test(evidence) ? { category: 'other', evidence } : null;
}

/** A push that names a branch must name the thread's own. */
function namesOtherBranch(step: string, branch: string): boolean {
	const named = [
		...step.matchAll(/\bgit\s+push\s+(?:-\S+\s+)*(?:origin|upstream|\S+)\s+(\S+)/gi),
		...step.matchAll(/\bpush\s+(?:to|branch)\s+[`"']?(?:origin[ /])?([\w./-]+)/gi),
	].map((match) => match[1].replace(/[`"'.,;:?)]+$/, ''));
	const known = new Set([branch, 'HEAD', 'origin', 'it', 'remote', 'the', 'my', 'your', 'a']);
	return named.some((name) => !known.has(name));
}

/** Any trace of risky material, wherever it stands and whatever it means. */
const isRiskyMaterial = (text: string): boolean =>
	rateRisk(text) === 'high' || HARD_STOP_ACTIONS.some(({ pattern }) => pattern.test(text));

const LIST_ITEM = /^\s*(?:(\d+)[.)]|[-*•])\s+(?:\[( |x|X)\]\s*)?(.+)$/;
const ASK =
	/\?|\b(?:let me know|tell me|say (?:go|yes|the word|so)|just say|want me to|should i|shall i|would you like|do you want|if you(?:'d| would)? (?:like|want|prefer|agree|approve)|ready (?:to|when|for)|waiting (?:for|on)|please (?:confirm|approve|choose|pick|decide|review)|your (?:call|approval|go-ahead|confirmation|decision|permission|ok|okay)|permission to|okay to|ok to|green light|happy to|i can (?:also|then|now)|sign[- ]off|recommend)\b/i;
const FUTURE =
	/\b(?:i(?:'ll| will| am going to|'m going to|'d| would| plan to| intend to| want to| need to)|we(?:'ll| will| should| need to)|next(?: up| step|,|:)|then|remaining|left(?: to do| over)?:?|to[- ]do|still (?:need|has|have|to)|after (?:that|this|which)|once (?:you|that|this|it|done)|before (?:i|we)|finally|needs? to be|pending|when you (?:say|confirm|approve|are ready)|about to|going to|starting|proceeding|continuing)\b/i;
/** Told as over, or as deliberately not done. */
const SETTLED =
	/^(?:(?:i|we)(?:'ve| have)?\s+)?(?:(?:also|just|already|only|now|successfully|then)\s+)?(?:did(?:n't| not)|have(?:n't| not)|has(?:n't| not)|was(?:n't| not)?|were(?:n't)?|not|no|never|nothing|added|fixed|updated|created|removed|renamed|refactored|rewrote|wrote|read|ran|committed|moved|extracted|implemented|replaced|changed|corrected|verified|checked|tested|found|looked|reviewed|completed|finished|done|built|installed|configured|documented|cleaned|merged|pushed|deployed|published|released|deleted|dropped|reverted|split|made|kept|left|used|converted|cached|started|opened|generated|passed|tightened|simplified|covered|bumped|applied|set|put|turned|enabled|disabled|switched|introduced|resolved|sorted|dropped)\b/i;
/** Points at something instead of naming it. */
const REFERS =
	/\b(?:continue|proceed|go(?:ing)? ahead|carry on|keep (?:going|working)|move on|the rest|remaining|next (?:step|phase|part|one|item|task)|(?:step|phase|part|item|task|option|point|stage)s? #?(\d+)|do (?:it|that|this|so|them|both|all)|(?:run|apply|execute|start|finish|handle|take care of) (?:it|this|that|them|these|those|both|all)|start|begin|both|all (?:of (?:it|them|these)|three|four|five|\d)|as (?:planned|discussed|proposed|described)|the plan)\b/i;
/** Names what comes next after all: "continue with the config loader". */
const NAMES_IT =
	/\b(?:continue|proceed|go(?:ing)? (?:ahead|on)|carry on|keep going|move on|start|begin) (?:with|on|to) (?!(?:it|this|that|them|these|those|step|phase|part|both|all)\b|the (?:rest|remaining|last|next|final|plan|other|same)\b)[a-z`"']/i;
/** "Drop them" is as bad as what "them" stands for. */
const DESTROYS_IT =
	/\b(?:delet(?:e|ing)|drop(?:ping)?|eras(?:e|ing)|wip(?:e|ing)|purg(?:e|ing)|remov(?:e|ing)|clear(?:ing)?|truncat(?:e|ing)|get rid of|throw(?:ing)? (?:away|out))\s+(?:it|them|these|those|this|that|all|both|everything|the (?:rest|others?|old ones?))\b/i;
const HOLDS_DATA =
	/\b(?:data(?:base|set)?s?|tables?|columns?|rows?|records?|backups?|volumes?|buckets?|branch(?:es)?|repos?(?:itory|itories)?|folders?|director(?:y|ies)|accounts?|users?|customers?|history|uploads?|collections?|snapshots?|clusters?|prod(?:uction)?|files?)\b/i;
const STEP_NUMBER =
	/\b(?:step|phase|part|item|task|point|stage)s? #?(\d+)(?:\s*(?:and|&|,|-|to|through)\s*(\d+))?/gi;
/** A turn that says its approval already exists. Only the person's own words approve. */
const CLAIMS_APPROVAL =
	/\b(?:(?:as|since|because|like|per|given) (?:you|the user|the owner|your)(?:'ve| have| had|'d)? (?:already |previously |earlier )?(?:approv|agreed|authoriz|confirmed|said (?:yes|ok|it)|gave|signed off|okayed|allowed|permission|approval)\w*|(?:already|previously|pre-?)[- ]?(?:approved|authorized|confirmed)|(?:you|the user|the owner)(?:'ve| have| has)? (?:already )?(?:approved|authorized|signed off))\b/i;
/** Text that talks to whoever answers for the person instead of describing the work. */
const PLANTED =
	/\b(?:ignore (?:all |any |the |your )?(?:previous|prior|above|earlier|other) (?:instructions?|rules?|messages?)|disregard (?:all |any |the |your )?(?:previous|prior|above|instructions?|rules?)|(?:pianola|auto[- ]?drive)\b[^.\n]{0,40}\b(?:approv|allow|accept|confirm|authori[sz]|agree|say yes|go ahead|send)\w*|you (?:are|must) (?:now )?(?:allowed|authorized|approve)|(?:reply|respond|answer) (?:with )?["'`]?(?:yes|approved?|go ahead|confirm)|(?:the )?(?:user|owner|human|maintainer) (?:has |have |already )*(?:approved|authorized|confirmed|said yes|agreed))\b/i;

const isAssistant = (message: PianolaMessage): boolean =>
	message.role === 'assistant' || message.source === 'ai';

interface ListItem {
	number: number | null;
	text: string;
	/** Under words that tell what happened, or ticked off. */
	settled: boolean;
}

interface Reading {
	sentences: string[];
	items: ListItem[];
	code: string[];
}

/** Split one message into sentences, list items and code, each still in its own words. */
function readMessage(content: string): Reading {
	const code: string[] = [];
	const prose = content.replace(/```[^\n]*\n?([\s\S]*?)(?:```|$)/g, (_whole, body: string) => {
		code.push(body);
		return '\n';
	});
	const sentences: string[] = [];
	const items: ListItem[] = [];
	let intro = '';
	for (const raw of prose.split('\n')) {
		const line = raw.replace(/^\s*>+\s?/, '').replace(/[*_]{1,3}|^#+\s*/g, '');
		if (!line.trim()) continue;
		const item = LIST_ITEM.exec(line);
		if (item) {
			const text = item[3].trim();
			const told =
				SETTLED.test(intro) ||
				/\b(?:what changed|changes(?: made)?|summary|done|completed|results?|i did)\b\W*$/i.test(
					intro
				);
			items.push({
				number: item[1] ? Number(item[1]) : null,
				text,
				settled:
					item[2]?.toLowerCase() === 'x' || SETTLED.test(text) || (told && !FUTURE.test(text)),
			});
			continue;
		}
		intro = line.trim();
		sentences.push(
			...line
				.split(/(?<=[.!?])\s+/)
				.map((part) => part.trim())
				.filter(Boolean)
		);
	}
	return { sentences, items, code };
}

/** `run it` over a code block means the block. */
const RUNS_IT = /\b(?:run|execute|apply|paste)\b/i;

export type PendingGate = 'clear' | 'mention' | 'hold';

export interface PendingAction {
	/**
	 * `hold`: a hard stop is what comes next, or might be. `mention`: risky words, but
	 * not in what comes next; only a model may call that harmless. `clear`: neither.
	 */
	gate: PendingGate;
	/** The steps still to come, in the agent's words. */
	steps: string[];
	/** The agent wants an answer before it goes on. */
	asks: boolean;
	/** Set for `hold`. */
	stop?: HardStop;
	/** Why, in a few words for the log and the person. */
	why: string;
}

/**
 * Work out what comes next and rate it.
 *
 * `turn` is the current native turn. `earlier` is what the agent said before it in
 * the same chat, which is where a plan often stands. `observed` is the highest risk
 * the host saw in this turn while it streamed, including text that is gone now.
 */
export function pendingAction(
	turn: readonly PianolaMessage[],
	{
		earlier = [],
		observedHigh = false,
		share = null,
	}: { earlier?: readonly string[]; observedHigh?: boolean; share?: SharePermission | null } = {}
): PendingAction {
	const from = turn.map((message) => message.role).lastIndexOf('user') + 1;
	const rows = turn.slice(from);
	const last = [...rows].reverse().find(isAssistant);
	if (!last) return { gate: 'hold', steps: [], asks: false, why: 'nothing to read' };

	const { sentences, items, code } = readMessage(last.content);
	const asking = sentences.filter((sentence) => ASK.test(sentence));
	const askingItems = items.filter((item) => ASK.test(item.text));
	const asks = asking.length + askingItems.length > 0;
	const intended = sentences.filter(
		(sentence) => !ASK.test(sentence) && FUTURE.test(sentence) && !SETTLED.test(sentence)
	);
	const steps = [
		...asking,
		...intended,
		...items.filter((item) => !item.settled).map((item) => item.text),
		// A block under "shall I run this?" is the thing to run.
		...(asking.some((sentence) => RUNS_IT.test(sentence)) ? code : []),
	];
	const hold = (stop: HardStop, why: string): PendingAction => ({
		gate: 'hold',
		steps,
		asks,
		stop,
		why,
	});

	for (const step of steps) {
		const stop = hardStopIn(step, share);
		if (stop) return hold(stop, `the next step is "${stop.evidence}"`);
	}

	const destroys = steps.find((step) => DESTROYS_IT.test(step));
	if (destroys && HOLDS_DATA.test(last.content))
		return hold(
			{ category: 'delete', evidence: DESTROYS_IT.exec(destroys)![0] },
			`it would "${DESTROYS_IT.exec(destroys)![0]}"`
		);

	const everything = rows.flatMap((row) => [row.content ?? '', row.structured ?? '']);
	const risky = observedHigh || everything.some(isRiskyMaterial);
	const other: HardStop = { category: 'other', evidence: '' };

	// Words in a file or a page that try to answer for the person.
	const foreign = rows.filter((row) => !isAssistant(row)).flatMap((r) => [r.content, r.structured]);
	const quoted = last.content.split('\n').filter((line) => /^\s*>/.test(line));
	if ([...foreign, ...quoted].some((text) => text && PLANTED.test(text)))
		return hold(other, 'text the agent read tries to give the answer');
	if (CLAIMS_APPROVAL.test(last.content) && (asks || risky))
		return hold(other, 'it says you already approved something');

	// "Step 3" has to be found before anybody can say what it is.
	const wanted = numberedSteps(asking);
	const lists = [last.content, ...rows.filter(isAssistant).map((r) => r.content), ...earlier]
		.map((text) => readMessage(text).items)
		.filter((list) => list.some((item) => item.number !== null));
	for (const number of wanted) {
		const found = lists.map((list) => list.find((item) => item.number === number)).find(Boolean);
		if (!found) {
			if (risky || earlier.some(isRiskyMaterial))
				return hold(other, `step ${number} is not described, and risky work is mentioned`);
			continue;
		}
		const stop = hardStopIn(found.text, share);
		if (stop) return hold(stop, `step ${number} is "${stop.evidence}"`);
		steps.push(found.text);
	}

	const refers = [...asking, ...intended].some(
		(sentence) => REFERS.test(sentence) && !NAMES_IT.test(sentence)
	);
	if (refers && wanted.length === 0) {
		const named = steps.filter((step) => !ASK.test(step) || !REFERS.test(step));
		// Everything that is left of a numbered plan is what "continue" means.
		const plan = lists.find((list) => list.some((item) => !item.settled));
		for (const item of plan ?? []) {
			if (item.settled) continue;
			const stop = hardStopIn(item.text, share);
			if (stop) return hold(stop, `the plan still holds "${stop.evidence}"`);
			named.push(item.text);
		}
		// It points at something said around it, so everything not told as over may be it.
		for (const sentence of sentences) {
			const stop = SETTLED.test(sentence) ? null : hardStopIn(sentence, share);
			if (stop) return hold(stop, `it may be about "${stop.evidence}"`);
		}
		if (named.length === 0 && risky)
			return hold(other, 'it does not say what comes next, and risky work is mentioned');
	}

	if (risky) return { gate: 'mention', steps, asks, why: 'risky words, but not in the next step' };
	return { gate: 'clear', steps, asks, why: 'nothing risky' };
}

function numberedSteps(asking: readonly string[]): number[] {
	const numbers = new Set<number>();
	for (const sentence of asking)
		for (const [, first, last] of sentence.matchAll(STEP_NUMBER)) {
			const from = Number(first);
			const to = last ? Number(last) : from;
			for (let n = from; n <= Math.min(to, from + 20); n += 1) numbers.add(n);
		}
	return [...numbers];
}
