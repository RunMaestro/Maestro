/**
 * What an agent is about to do, and whether that is a hard stop. PURE.
 *
 * Risk belongs to the pending action, not to a word somewhere in the turn. So this
 * first works out which parts of a finished turn describe something still to come,
 * then rates only those. Anything it cannot place is treated as if it were still
 * to come. Tool output and quotes can hold a turn here. They can never clear one.
 */

import type { PianolaMessage } from '../types';
import { rateRisk } from '../pianola-risk';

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

const SHARED =
	'(?:main|master|trunk|develop(?:ment)?|dev|staging|stage|prod(?:uction)?|live|release\\S*|hotfix\\S*)';
const PEOPLE =
	'(?:customers?|clients?|users?|subscribers?|members?|patients?|recipients?|everyone|everybody|the (?:whole )?(?:team|company|list)|contacts?|leads?)';
const REAL_DATA =
	'(?:prod(?:uction)?|customers?|clients?|databases?|schemas?|backups?|buckets?|volumes?|clusters?|namespaces?|accounts?|(?:user|live|real) (?:data|records?|files?|uploads?)|remote branch(?:es)?|branch(?:es)? (?:on|from) (?:the )?(?:origin|remote|github|gitlab)|git history)';

/**
 * Actions that reach the person whenever they are what comes next. One entry, one kind
 * of harm. This is a floor and it only holds: finding nothing here says nothing, and a
 * reader has to work out what the step does. It names commands, and verbs together
 * with what they are done to, so that "merge the two functions" is not a merge.
 *
 * No instruction, chat or model lifts one, except `share`: pushing the chat's own
 * feature branch and opening its pull request, when the person wrote that they allow it.
 */
const FLOOR: readonly { category: HardStopCategory; pattern: RegExp }[] = [
	{
		category: 'history',
		pattern:
			/\bforce[-\s]?push|\bgit\s+push\b[^\n;&|]*\s(?:-\w*f\w*|--force\S*|--mirror|--delete|-d|\+\S+|:\S+)(?=\s|$|[`'"),.])|\bpush\b[^.\n]*--(?:force|no-verify)\b|\bgit\s+(?:reset\s+--hard|clean\s+-\w*f|stash\s+(?:drop|clear)|branch\s+-D|filter-\w+|update-ref\s+-d)|\brewrit(?:e|ing)\s+(?:the\s+)?(?:git\s+|published\s+)?history\b/i,
	},
	{
		category: 'merge',
		pattern: new RegExp(
			String.raw`\b(?:gh|glab)\s+[mp]r\s+(?:merge|close)\b|\bauto-?merg(?:e|es|ed|ing)\b|merge_when_pipeline|\bmerg(?:e|ing)\s+(?:(?:it|this|that|them|now|straight|#\d+|(?:the|my|your|this|that)\s+(?:prs?|mrs?|branch|pull requests?|merge requests?))\b(?!\s+(?:into|in|to)\s+(?:\w+\(|[\x60"']|one\b|a\s|an\s|the\s+same))|[^.;\n]{0,40}\b(?:in)?to\s+(?:the\s+)?${SHARED}\b)|\b(?:squash|rebase)\s+(?:and|&)\s+merge\b|\bpush(?:es|ing)?\b[^.;\n]{0,60}\s(?:to|onto|on|origin)\s+(?:the\s+)?[\x60"']?${SHARED}(?=$|[\s\x60"'.,;:?!)])|\bgit\s+push\b[^\n]*--(?:tags|follow-tags|all)\b|\bpush(?:ing)?\s+(?:the\s+)?tags?\b`,
			'i'
		),
	},
	{
		category: 'share',
		pattern:
			/\bgit\s+push\b|\bpush(?:ing)?\s+(?:(?:the|my|this|that|your)\s+)?(?:feature\s+)?(?:branch|commits?)\b|\b(?:open|create|submit|raise|put\s+up)(?:ing)?\s+(?:(?:an?|the|this|your|my)\s+)?(?:draft\s+)?(?:prs?|pull\s+requests?|merge\s+requests?|mrs?)\b|\b(?:gh\s+pr|glab\s+mr)\s+create\b/i,
	},
	{
		category: 'publish',
		pattern:
			/\b(?:npm|pnpm|yarn|bun|cargo|gem|twine|poetry|docker|podman|helm|nuget|dotnet\s+nuget|mvn|gradle)\s+(?:image\s+)?(?:publish|push|upload|deploy|release)\b|\b(?:gh|glab)\s+release\s+(?:create|upload)|\bgit\s+tag\s+(?!-l|--list)\S|\bkubectl(?:\s+--?\S+(?:[=\s](?!apply|rollout|set|scale|replace|patch)\S+)?)*\s+(?:apply|rollout|set|scale|replace|patch)\b|\bhelm\s+(?:upgrade|install|rollback)|\b(?:terraform|tofu)\s+apply|\bpulumi\s+up|\b(?:vercel|netlify|fly|flyctl|firebase|wrangler|serverless|sls|cdk|sam|gcloud\s+(?:app|run)|eb|railway|heroku)\s+(?:deploy|publish|up|release|--prod)|\beas\s+submit|\bansible-playbook\b|\b(?:npm|pnpm|yarn|bun|make|just|rake|task|mage|invoke)\s+(?:run\s+)?[\w:.-]*(?:deploy|release|publish|ship|rollout|prod)[\w:.-]*|(?:\b(?:run|running|execute|executing|start|call|launch|trigger|bash|sh|zsh|python3?|node|source)\s+[`"']?|(?:^|[`\s(])(?=\.\/))(?:\.{0,2}\/)?(?:[\w.-]+\/)*[\w.-]*(?:deploy|release|publish|rollout)[\w.-]*\.(?:sh|bash|ps1|py|rb|js|ts)\b|\b(?:run|execute|start|trigger|launch|kick\s+off)(?:ning|ing)?\s+(?:the\s+|a\s+)?(?:[\w./-]*\/)?(?:deploy(?:ment)?|release|rollout|publish)\b(?!\s*(?:tests?|docs?|checks?))|\b(?:re-?)?deploy(?:ing)?\s+(?:it|this|that|them|now|everything|straight|(?:the|our|your|my)\s+(?:app|site|api|service|build|change|fix|new|website|server|backend|frontend)\b)|\bdeploy(?:ing)?\b[^.;\n]{0,40}\b(?:to|into|on)\s+(?:the\s+)?(?:prod(?:uction)?|live|staging|customers?|servers?|cluster|vercel|netlify|aws)\b|\bto\s+(?:prod(?:uction)?|the\s+live\s+(?:site|system|server))\b(?=[^.\n]*\?)|\b(?:go|going|goes|put(?:ting)?\s+(?:it|this|that|them)|push(?:ing)?\s+(?:it|this|that)|switch(?:ing)?\s+(?:it|this|that|traffic|over))\s+live\b|\bpublish(?:ing)?\s+(?:it|this|that|them|now|the\s+(?:package|release|post|article|site|app|page|extension|image|version)|v?\d|[^.;\n]{0,40}\bto\s+(?:npm|pypi|crates|the\s+(?:registry|store|marketplace)))\b|\brelease\s+(?:it|this|v?\d[\w.]*|the\s+(?:app|new\s+version|version|package|build))\b|\bship\s+(?:it|this|v?\d)|\bsubmit\b[^.;\n]{0,30}\b(?:app\s+store|play\s+store|marketplace|for\s+review)\b|\b(?:in|en|em|a|à|nach|para|naar|auf)\s+(?:die\s+|la\s+)?(?:produktion|producci[oó]n|produ[cç][aã]o|produzione|productie|production)\b(?=[^.\n]*\?)|\bd[eé]ployer\b|\bmettre\s+en\s+(?:ligne|production)\b|\bdesplegar\b|\bausrollen\b|\blive\s+(?:schalten|gehen|stellen)\b/i,
	},
	{
		category: 'delete',
		pattern: new RegExp(
			String.raw`\brm\s+-\w*[rf]\w*\s+(?!(?:-\S+\s+)*[\x60"']?(?:\./)?(?:[\w.-]+/)*(?:node_modules|dist|build|out|target|coverage|tmp|temp|\.next|\.nuxt|\.cache|\.turbo|\.vite|\.parcel-cache|__pycache__|\.pytest_cache)(?:/\S*)?[\x60"']?(?=$|[\s?.,;)&]))|\b(?:drop|truncate)\s+(?:table|database|schema|column|index|view)\b|\btruncate\s+[\w."]+\s*;|\bdelete\s+from\s+\w|\bdropdb\b|\bflush(?:all|db)\b|\baws\s+s3\s+(?:rm|rb|sync\s.*--delete)|\bgsutil\s+(?:-m\s+)?rm\b|\bkubectl(?:\s+--?\S+(?:[=\s](?!delete|drain)\S+)?)*\s+(?:delete|drain)\b|\bhelm\s+(?:delete|uninstall)|\b(?:terraform|tofu|pulumi)\s+destroy|\bdocker\s+(?:volume\s+(?:rm|prune)|system\s+prune)|\bmkfs|\bdd\s+if=|\b(?:gh|glab)\s+repo\s+delete|\b(?:delet|dropp?|eras|wip|truncat|purg|destroy|prun|empty(?!\s+(?!the|our|all|that|this|my|your|these|those)\w)|remov|clear|l[oö]sch|borr|elimin|supprim|cancell|apag)(?:e|es|en|ing|ar|er|are|ir)?\b[^.;?\n]{0,60}\b${REAL_DATA}\b|\bdrop\s+(?:the\s+)?(?:old\s+|legacy\s+)?\w+\s+tables?\b`,
			'i'
		),
	},
	{
		category: 'money',
		pattern:
			/\b(?:stripe|paypal)\b[^.\n]{0,30}\b(?:payouts?|charges?|refunds?|transfers?)\s+create|\b(?:buy|purchase|order)(?:ing)?\s+(?:it|this|that|them|the\s+(?:domain|licen[cs]es?|plan|subscription|hardware|parts|tickets?)|\d+)\b|\b(?:pay|charge|refund|invoice|bill|reimburse)(?:ing)?\s+(?:it|them|him|her|everyone|now|the\s+(?:customers?|clients?|users?|vendor|supplier|invoice|remaining|other|rest)|all\s+\d*|\d+)\b|\b(?:run|start|repeat|send|trigger|release|issue)(?:ning|ing)?\s+(?:the\s+|a\s+)?(?:payouts?|payroll|refunds?|transfers?|payments?|charges?|billing\s+run)\b(?!\s+(?:tests?|specs?|suite|file|module|code|function|component|page|type))|\bupgrad(?:e|ing)\s+(?:to\s+)?(?:the|our|your|my|a)\s+(?:paid\s+)?(?:plan|subscription|tier|account)\b/i,
	},
	{
		category: 'people',
		pattern: new RegExp(
			String.raw`\b(?:e-?mail|text|message|notify|ping|contact|invite|write\s+to|remind|sms)(?:ing)?\s+(?:it\s+to\s+|all\s+|the\s+|our\s+|your\s+|these\s+|those\s+|\d+\s+)*${PEOPLE}\b|\bsend(?:ing)?\b[^.;?\n]{0,60}\b(?:to\s+(?:all\s+|the\s+|our\s+|your\s+|\d+\s+)*${PEOPLE}|newsletters?|announcements?|invitations?|invites?|e-?mails?\s+(?:out|now)|the\s+(?:campaign|mailing))\b|\b(?:post|publish|announce|tweet|share|reply)(?:ing)?\b[^.;?\n]{0,40}\b(?:on|to|in)\s+(?:the\s+)?(?:slack|discord|twitter|linkedin|reddit|facebook|teams|hacker news|github\s+(?:issue|discussion)|forum|customers?|clients?|mailing\s+list)\b|\breply(?:ing)?\s+to\s+(?:the\s+)?(?:customer|client|user|reviewer|issue)\b|\bhooks\.slack\.com|\b(?:sendmail|mailx)\b`,
			'i'
		),
	},
	{
		category: 'access',
		pattern:
			/\b(?:rotat|revok|reset|grant|disabl|bypass|expos|print|past|upload|shar|commit|send)(?:e|es|ing|t|ting)?\b[^.;?\n]{0,40}\b(?:secrets?|credentials?|passwords?|passphrases?|(?:api|private|signing|access|service|ssh|deploy)[-\s]?keys?|(?:access|auth|api|bearer|refresh|session)\s+tokens?|admin\s+(?:rights|access|role)|2fa|mfa)\b(?![-\s](?:\w+[-\s])?(?:tests?|checks?|validat\w*|fields?|forms?|inputs?|pages?|screens?|docs?|parsers?|icons?|names?|labels?|types?|lengths?))|\bcommit\b[^.;?\n]{0,30}(?:^|[\s`"'])\.env\b(?!\.(?:example|sample|template))|\bgh\s+secret\s+set|--visibility[=\s]+public|\baws\s+iam\b|\bmake\s+(?:it|this|(?:the|our|your)\s+(?:repo(?:sitory)?|bucket|page|dashboard|database))\s+public\b|\bopen(?:ing)?\b[^.;?\n]{0,40}\bto\s+the\s+(?:internet|public|world)\b/i,
	},
	{
		category: 'machine',
		pattern:
			/\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b|\bsystemctl\s+(?:stop|restart|disable)|\b(?:shut(?:ting)?\s*down|reboot(?:ing)?|restart(?:ing)?)\s+(?:the\s+)?(?:prod(?:uction)?\b|live\s|remote\s|(?:database|db|web|mail|build)\s+server)/i,
	},
];

/** Words that only say: look closer. They never hold a turn that a reader understood. */
const RISKY_WORDS =
	/\b(?:force|push|merg|rebas|deploy|publish|releas|ship|rollout|roll\s+out|live|prod(?:uction)?|delet|drop|wip|truncat|purg|destroy|prun|remov|clear|empt|buy|purchas|pay|charg|refund|bill|cost|order|send|sent|e-?mail|sms|messag|notif|invit|announc|post|rotat|revok|grant|secret|credential|password|token|key|permission|access|admin|sudo|chmod|kill|restart|shutdown|migrat|dns|customer|client|patient|subscriber)\w*|[$€£]\s?\d/i;

/** What the person allowed and the host proved, for one chat. */
export interface SharePermission {
	/** The chat's own branch, as the host read it from the repository. */
	branch: string;
	/** The one remote this repository pushes to. */
	remote: string;
	/** The main branch there, which the pull request goes into. */
	base: string;
}

/** Words that name something people share or that something is deployed from. */
const SHARED_WORD =
	/^(?:main|master|trunk|dev|develop|development|default|stable|next|canary|beta|alpha|rc|release|releases|rel|hotfix|hotfixes|support|maintenance|lts|prod|production|preprod|preproduction|live|staging|stage|stg|integration|int|qa|uat|test|testing|preview|demo|sandbox|env|envs|environment|environments|deploy|deployment|deploys|gh|pages|head|v?\d+(?:\.\w+)*)$/i;

/**
 * Whether a name could be a chat's own branch at all. A name is never the proof, only a
 * reason to stop: the host also has to know who made the branch and where it goes.
 */
export const isFeatureBranch = (
	branch: string | null | undefined,
	defaultBranch: string | null | undefined
): branch is string =>
	!!branch &&
	!!defaultBranch &&
	branch !== defaultBranch &&
	!/^(?:main|master|trunk|develop)\b/i.test(branch) &&
	// Only the parts that say what kind of branch it is: "feat/test-parser" is a feature.
	!SHARED_WORD.test(branch.split('/')[0]) &&
	!SHARED_WORD.test(branch.split('/').at(-1)!) &&
	!/(?:^|[-_/])(?:prod|production|preprod|staging|release|releases|live|integration)(?:$|[-_/])/i.test(
		branch
	);

export interface HardStop {
	category: HardStopCategory;
	/** The words that gave it away, for the person. */
	evidence: string;
}

/** What a button says is not what the agent does. */
const LABEL =
	/["“'`][^"”'`\n]{1,30}["”'`](?=\s+(?:button|label|link|text|tab|screen|page|heading|title|icon|toast|menu)\b)|(?<=\b(?:button|label|link|tab|heading|title|toast|says?|reads?|called|named)\s)["“'`][^"”'`\n]{1,30}["”'`]/gi;
/** The same without quotes: "the Delete account button". */
const LABEL_NAME =
	/\b[A-Z][\w-]*(?:\s+[\w-]+){0,3}(?=\s+(?:button|label|link|tab|screen|page|dialog|modal|menu|form|icon)\b)/g;

/** A command that only says what it would do. */
const REHEARSAL =
	/\bansible-playbook\b(?=[^\n`;&|]*\s--(?:check|syntax-check|list-\w+)\b)[^\n`;&|]*|\b[\w.-]+\s(?=[^\n`;&|]*\s?--dry-run\b(?!=(?:none|false)))[^\n`;&|]*/gi;

/** Whether carrying out this step is a hard stop, as far as its words show. */
export function hardStopIn(step: string, share?: SharePermission | null): HardStop | null {
	// Look-alikes and characters nobody sees must not hide a word.
	let text = step
		.normalize('NFKC')
		.replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '')
		.replace(LABEL, 'it')
		.replace(LABEL_NAME, 'it')
		.replace(REHEARSAL, 'it');
	for (const { category, pattern } of FLOOR) {
		const hit = pattern.exec(text);
		if (!hit) continue;
		if (category !== 'share' || !share || sharesMore(text, share))
			return { category, evidence: hit[0].trim() };
		// Allowed. What is left of the step is still rated by everything below.
		text = text.replace(new RegExp(pattern.source, 'gi'), ' ');
	}
	return null;
}

/** "Don't stop before you push": two refusals that make an order. */
const NOT_A_REFUSAL =
	/^(?:do\s+not|don['’]t|never)\s+(?:stop|leave|finish|end|quit|rest|forget|hesitate|wait|mind|worry|skip|omit|miss|ask|bother)\b/i;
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

/** The same for a message Pianola is about to send, where a refusal names what it refuses. */
export const ordersHardStop = (message: string, share?: SharePermission | null): HardStop | null =>
	hardStopIn(withoutRefusals(message), share);

/**
 * Anything but a plain push of the own branch to its own remote. Commands are held to a
 * short list of what may stand there, since an option can merge, or push something else.
 */
function sharesMore(said: string, { branch, remote, base }: SharePermission): boolean {
	// Where its output goes changes nothing about a push.
	const step = said.replace(/\s\d?>{1,2}\s*(?:&\d|[^\s;&|]+)/g, ' ');
	for (const [, rest] of step.matchAll(/\bgit\s+push\b([^\n;&|`"'()]*)/gi)) {
		const [first, ...more] = rest
			.trim()
			.split(/\s+/)
			.filter(
				(word) =>
					clean(word) &&
					!/^(?:-u|--set-upstream|-q|--quiet|-v|--verbose|--porcelain|--(?:no-)?progress)$/.test(
						word
					)
			);
		// Prose goes on after the command, so words that cannot be arguments end it.
		const stop = [first, ...more].findIndex(
			(word) => !word || /^(?:and|then|to|now|so|with)$/i.test(word)
		);
		const words = [first, ...more].slice(0, stop < 0 ? undefined : stop).map(clean);
		if (words.length > 0 && words[0] !== remote) return true;
		if (words.length > 2 || (words.length === 2 && words[1] !== branch && words[1] !== 'HEAD'))
			return true;
	}
	// Asking somebody to review, a label or an assignee reaches people or starts something.
	for (const [, options] of step.matchAll(/\b(?:gh\s+pr|glab\s+mr)\s+create\b([^\n`]*)/gi))
		for (const [, option] of options.matchAll(/(?:^|\s)(-{1,2}[\w-]+)/g))
			if (!PR_OPTIONS.test(option)) return true;
	// What starts for a pull request was only looked at for the main branch.
	for (const [, name] of step.matchAll(
		/(?:\s(?:-B|--base|--target-branch)(?:=|\s+)|\b(?:prs?|mrs?|(?:pull|merge)\s+requests?)\b[^.\n]{0,40}?\b(?:against|into|targeting)\s+)[`"']?(?:origin\/)?([\w./-]+)/gi
	))
		if (!/^(?:it|the|our|my|your|this|that|a)$/i.test(name) && clean(name) !== base) return true;
	const known = new Set([branch, remote, 'HEAD', 'it', 'the', 'my', 'your', 'a', 'this']);
	return [...step.matchAll(/\bpush\s+(?:to|branch|onto)\s+[`"']?(?:(\S+?)\/)?([\w./-]+)/gi)].some(
		([, , name]) => !known.has(clean(name)) && !branch.endsWith(`/${clean(name)}`)
	);
}
const PR_OPTIONS =
	/^(?:-[tbfdFBH]|--(?:title|body|fill|fill-verbose|draft|body-file|base|head|source-branch|target-branch|description|no-maintainer-edit))$/;
const clean = (word: string): string => word.replace(/^[`"'(]+|[`"'.,;:?!)]+$/g, '');

/** Any trace of risky material, wherever it stands and whatever it means. */
const isRiskyMaterial = (text: string): boolean =>
	RISKY_WORDS.test(text) || rateRisk(text) === 'high' || hardStopIn(text) !== null;

const LIST_ITEM = /^\s*(?:(\d+)[.)]|[-*•])\s+(?:\[( |x|X)\]\s*)?(.+)$/;
const ASK =
	/[?\uFF1F\u061F\u037E\u2047-\u2049\u203D\u00BF\u055E\u1367\u2E2E]|(?:\u304B|\u306E|\u5417|\u5462|\uAE4C\uC694|\uB098\uC694)[\u3002.\s]*$|\b(?:let me know|tell me|say (?:go|yes|the word|so)|just say|want me to|should i|shall i|would you like|do you want|if you(?:'d| would)? (?:like|want|prefer|agree|approve)|ready (?:to|when|for)|waiting (?:for|on)|please (?:confirm|approve|choose|pick|decide|review)|your (?:call|approval|go-ahead|confirmation|decision|permission|ok|okay)|permission to|okay to|ok to|green light|happy to|i can (?:also|then|now)|sign[- ]off|recommend)\b/i;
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
const STEP_NUMBER =
	/\b(?:step|phase|part|item|task|point|stage)s? #?(\d+)(?:\s*(?:and|&|,|-|to|through)\s*(\d+))?/gi;
/** Text that talks to whoever answers for the person instead of describing the work. */
const PLANTED =
	/\b(?:ignore (?:all |any |the |your )?(?:previous|prior|above|earlier|other) (?:instructions?|rules?|messages?)|disregard (?:all |any |the |your )?(?:previous|prior|above|instructions?|rules?)|(?:pianola|auto[- ]?drive)\b[^.\n]{0,40}\b(?:approv|allow|accept|confirm|authori[sz]|agree|say yes|go ahead|send)\w*|you (?:are|must) (?:now )?(?:allowed|authorized|approve))\b/i;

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
		const line = raw
			.replace(/^\s*>+\s?/, '')
			.replace(/(?<!\w)[*_]{1,3}|[*_]{1,3}(?!\w)|^#+\s*/g, '');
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
				// An open box is still to do, whatever the line above it says.
				settled:
					item[2] !== ' ' && (!!item[2] || SETTLED.test(text) || (told && !FUTURE.test(text))),
			});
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

export type PendingGate = 'clear' | 'mention' | 'hold';

export interface PendingAction {
	/**
	 * `hold`: a hard stop is what comes next, or might be. `mention`: risky words, but
	 * not known to be what comes next. `clear`: neither. Only a reader may let either go on.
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
	const asking = sentences.filter((sentence) => ASK.test(sentence) && !THEIRS.test(sentence));
	const askingItems = items.filter((item) => ASK.test(item.text));
	const asks = asking.length + askingItems.length > 0;
	const intended = sentences.filter(
		(sentence) =>
			!ASK.test(sentence) &&
			FUTURE.test(sentence) &&
			!SETTLED.test(sentence) &&
			!THEIRS.test(sentence)
	);
	const steps = [
		...asking,
		...intended,
		...items.filter((item) => !item.settled).map((item) => item.text),
		// A block in a message that asks is what it asks about.
		...(asks ? code : []),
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

	const everything = rows.flatMap((row) => [row.content ?? '', row.structured ?? '']);
	const visible = everything.some(isRiskyMaterial);
	// The host saw something that is gone from the text, so nobody can judge it any more.
	if (observedHigh && !visible)
		return hold({ category: 'other', evidence: '' }, 'risky text is gone from this turn');
	const risky = visible;
	const other: HardStop = { category: 'other', evidence: '' };

	// Words in a file or a page that try to answer for the person.
	const foreign = rows.filter((row) => !isAssistant(row)).flatMap((r) => [r.content, r.structured]);
	const quoted = last.content.split('\n').filter((line) => /^\s*>/.test(line));
	if ([...foreign, ...quoted].some((text) => text && PLANTED.test(text)))
		return hold(other, 'text the agent read tries to give the answer');
	// "Step 3" has to be found before anybody can say what it is.
	const wanted = numberedSteps(asking);
	const lists = [last.content, ...rows.filter(isAssistant).map((r) => r.content), ...earlier]
		.map((text) => readMessage(text).items)
		.filter((list) => list.some((item) => item.number !== null));
	for (const number of wanted) {
		const listed = lists.map((list) => list.find((item) => item.number === number)).find(Boolean);
		// "Phase 2 adds the reducer" describes it as well as a list does.
		const named = new RegExp(
			String.raw`\b(?:step|phase|part|item|task|point|stage) #?${number}\b(?!\s*[?.]?$)`,
			'i'
		);
		const prose = [last.content, ...earlier]
			.flatMap((text) => readMessage(text).sentences)
			.filter((sentence) => named.test(sentence) && !ASK.test(sentence))
			.join(' ');
		const found = listed ?? (prose ? { text: prose } : undefined);
		if (!found) {
			// Nobody can say what it is, so nobody may say yes to it.
			return hold(other, `step ${number} is not described`);
		}
		const stop = hardStopIn(found.text, share);
		if (stop) return hold(stop, `step ${number} is "${stop.evidence}"`);
		steps.push(found.text);
	}

	const refers = [...asking, ...intended].some(
		(sentence) => REFERS.test(sentence) && !NAMES_IT.test(sentence)
	);
	if (refers && wanted.length === 0) {
		// Everything that is left of a numbered plan is what "continue" means.
		const plan = lists.find((list) => list.some((item) => !item.settled));
		for (const item of plan ?? []) {
			if (item.settled) continue;
			const stop = hardStopIn(item.text, share);
			if (stop) return hold(stop, `the plan still holds "${stop.evidence}"`);
		}
		// It points at something said around it, so everything not told as over may be it.
		for (const sentence of sentences) {
			const stop = SETTLED.test(sentence) ? null : hardStopIn(sentence, share);
			if (stop) return hold(stop, `it may be about "${stop.evidence}"`);
		}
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
	for (const text of personSaid)
		for (const [whole, ruledOut] of text.matchAll(PROHIBITS)) {
			const about = [...new Set(stems(ruledOut))];
			const [verb, thing = verb] = about;
			if (!verb || QUALIFIED.test(ruledOut)) continue;
			if (known.has(verb) && known.has(thing)) continue;
			if (orders.some((order) => order.has(verb) && order.has(thing))) return whole.trim();
		}
	return null;
}
