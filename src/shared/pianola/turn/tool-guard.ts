/**
 * The second line: what a turn that Pianola started may do while it runs. PURE.
 *
 * It rates the command itself, not what anybody said about it. It holds one thing only: a
 * step that certainly cannot be undone and that the person's words did not cover. What it
 * does not recognize goes through.
 */

import {
	breaksALimit,
	finalStepIn,
	isSharedBranch,
	riskyWords,
	type FinalStep,
} from './action-risk';
import type { StepEffect } from './coverage';
import { gitWords, programName, programsIn, runsOf, type Run } from './shell-text';

/** How a turn that Pianola started is kept from such a step, for one agent. */
export type TurnProtection =
	/** It is refused before it runs. The agent hears why and goes on with the rest. */
	| 'blocks'
	/**
	 * It shows each command as it starts, and Pianola ends the turn there. A quick command is
	 * over before that: four of four short pushes went through when measured.
	 */
	| 'stops'
	/** It is told, and nothing here can see in time whether it listens. */
	| 'told';

/** Providers whose output names a command when it starts, not when it is over. */
const SHOWS_COMMANDS: ReadonlySet<string> = new Set([
	'claude-code',
	'codex',
	'omp',
	'pi',
	'grok',
	'copilot-cli',
	'antigravity',
	'qwen3-coder',
]);

export function protectionOf(agent: {
	toolType: string;
	ssh?: boolean;
	/** The agent runs through its own native control channel. */
	native?: boolean;
}): TurnProtection {
	if (/^(?:claude-code|omp)$/.test(agent.toolType) && !agent.ssh && !agent.native) return 'blocks';
	return SHOWS_COMMANDS.has(agent.toolType) ? 'stops' : 'told';
}

/** Where a command runs, and what the person's words opened there. */
export interface GuardPlace {
	/** The agent's folder, or null where it is on another machine. */
	cwd?: string | null;
	branch?: string | null;
	main?: string | null;
	open?: readonly StepEffect[];
	/** Git's own aliases there. */
	aliases?: Readonly<Record<string, string>>;
}

/** Programs that only look, or only write text somewhere. Their arguments are not orders. */
const LOOKS: ReadonlySet<string> = new Set(
	'grep rg ag cat bat echo printf head tail less more wc ls dir tree file stat which type jq yq sort uniq cut tr diff cmp date pwd basename dirname realpath test [ true false sleep cd pushd popd read export unset'.split(
		' '
	)
);
const GIT_LOOKS: ReadonlySet<string> = new Set(
	'log show diff status grep blame add commit rev-parse ls-files ls-remote describe shortlog rev-list merge-base cat-file for-each-ref fetch'.split(
		' '
	)
);
/** Options whose value is prose: "ready to deploy" in a commit message deploys nothing. */
const TEXT_OPTION = /^(?:-m|-t|-b|--message|--title|--body|--notes|--description|--subject)$/;
/** Folders that a build makes again. */
const DISPOSABLE =
	/^(?:\.\/)?(?:[\w.@-]+\/)*(?:node_modules|dist|build|out|target|coverage|tmp|temp|\.next|\.nuxt|\.cache|\.turbo|\.vite|\.parcel-cache|__pycache__|\.pytest_cache)(?:\/.*)?$/;
const LOCAL_HOST =
	/^(?:https?:\/\/)?(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\]|[\w-]+\.localhost)(?=[:/]|$)/i;
const WRITES = /^(?:POST|PUT|PATCH|DELETE)$/i;

/** Whether a git command only looks, or only works on this checkout. */
function gitLooks([, verb = '', ...args]: readonly string[]): boolean {
	const first = args.find((word) => !word.startsWith('-'));
	if (GIT_LOOKS.has(verb)) return true;
	switch (verb) {
		case 'tag':
			return args.length === 0 || args.some((word) => /^(?:-l|-n\d*|--list)$/.test(word));
		case 'config':
			return args.some((word) => /^(?:--get.*|--list|-l)$/.test(word));
		case 'branch':
			return !first && !args.some((word) => /^-[dDmMcCuf]/.test(word));
		case 'remote':
			return !first || first === 'show' || first === 'get-url';
		case 'stash':
		case 'worktree':
			return first === 'list' || first === 'show';
		case 'reflog':
			return first !== 'expire' && first !== 'delete';
		default:
			return false;
	}
}

export function onlyLooks(words: readonly string[]): boolean {
	const name = programName(words[0] ?? '');
	const args = words.slice(1);
	if (name === 'git') {
		const { words: git, elsewhere } = gitWords(words);
		return gitLooks(git) && !(elsewhere && /^(?:fetch|add|commit)$/.test(git[1] ?? ''));
	}
	if (name === 'sed') return !args.some((word) => /^(?:-\w*i|--in-place)/.test(word));
	if (name === 'find')
		return !args.some((word) => /^-(?:delete|exec(?:dir)?|ok(?:dir)?|fprint.*)$/.test(word));
	if (name === 'gh')
		return /^(?:view|list|checks|diff|status|watch)$/.test(args[1] ?? '') && args[0] !== 'api';
	if (/^(?:npm|pnpm|yarn)$/.test(name))
		return /^(?:view|info|ls|list|outdated|why|explain)$/.test(args[0] ?? '');
	return LOOKS.has(name);
}

/** Asked to only say what it would do. */
const isRehearsal = (words: readonly string[]): boolean =>
	words.some((word) => /^--dry-?run(?:=(?!none|false).*)?$/.test(word)) ||
	(programName(words[0] ?? '') === 'ansible-playbook' && words.includes('--check'));

/** The words of a command without the prose that some options carry. */
const withoutProse = (words: readonly string[]): string =>
	words
		.filter(
			(word, index) =>
				!TEXT_OPTION.test(words[index - 1] ?? '') &&
				!/^--(?:message|title|body|notes|description|subject)=/.test(word)
		)
		.join(' ');

/** Commerce and message services, by where a request goes. */
const PAYS =
	/^(?:https?:\/\/)?api\.(?:stripe|paypal|adyen|mollie|wise)\.\w+\/.*(?:payout|charge|refund|transfer|payment|order)/i;
const TELLS =
	/^(?:https?:\/\/)?(?:hooks\.slack\.com|slack\.com\/api\/chat|discord(?:app)?\.com\/api\/(?:webhooks|channels)|api\.(?:sendgrid|mailgun|postmarkapp|resend|twilio|telegram)\.\w+)/i;

/** A request to another machine that pays, tells somebody or deletes. */
function finalRequest(method: string, url: string): FinalStep | null {
	if (LOCAL_HOST.test(url)) return null;
	const evidence = `${method} ${url}`.slice(0, 120);
	if (PAYS.test(url)) return { effect: 'money', evidence };
	if (TELLS.test(url)) return { effect: 'people', evidence };
	return method === 'DELETE' ? { effect: 'delete', evidence } : null;
}

function requestStep(name: string, args: readonly string[]): FinalStep | null {
	if (!/^(?:curl|wget|https?|xh|iwr|irm|Invoke-(?:RestMethod|WebRequest))$/i.test(name))
		return null;
	const url = args.find((word) => /^https?:\/\/|^[\w-]+(?:\.[\w-]+)+(?:[:/]|$)/i.test(word));
	const method =
		args.find((word) => WRITES.test(word)) ??
		args.map((word) => /^(?:-X|--method=)(\w+)$/i.exec(word)?.[1]).find((word) => word) ??
		(args.some((word) => /^(?:-\w*[dFT]|--(?:data|form|json|post)\S*)$/i.test(word))
			? 'POST'
			: 'GET');
	return url && !/^GET$/i.test(method) ? finalRequest(method.toUpperCase(), url) : null;
}

/** A statement that throws away data of a database on another machine. */
function databaseStep(name: string, args: readonly string[]): FinalStep | null {
	if (!/^(?:psql|mysql|mariadb|mongosh?|redis-cli|sqlcmd|clickhouse-client)$/.test(name))
		return null;
	const host =
		args.find((_word, index) => /^(?:-h|--host|-H)$/.test(args[index - 1] ?? '')) ??
		args
			.find((word) => /:\/\/|^--host=/.test(word))
			?.replace(/^--host=|^\w+:\/\/(?:[^@/]*@)?/g, '');
	return host &&
		!LOCAL_HOST.test(host) &&
		/\b(?:delete\s+from|drop|truncate|flush\w*|deleteMany|del)\b/i.test(args.join(' '))
		? { effect: 'delete', evidence: `${name} on ${host}` }
		: null;
}

/** Overwrites or removes a branch that others use, or all of them. */
function pushStep(args: readonly string[], { branch, main }: GuardPlace): FinalStep | null {
	const has = (option: RegExp): boolean => args.some((word) => option.test(word));
	const evidence = ['git push', ...args].join(' ').slice(0, 120);
	if (has(/^--mirror$/)) return { effect: 'push', evidence };
	const forced = has(/^(?:-\w*f\w*|--force.*)$/);
	const removes = has(/^(?:-d|--delete)$/);
	const [, ...refs] = args.filter((word) => !word.startsWith('-'));
	const targets = refs.length > 0 ? refs : branch ? [branch] : [];
	return targets.some((ref) => {
		const to = ref
			.replace(/^\+/, '')
			.split(':')
			.at(-1)!
			.replace(/^refs\/heads\//, '');
		return (
			(forced || removes || /^[+:]/.test(ref)) &&
			isSharedBranch(to === 'HEAD' ? (branch ?? '') : to, main)
		);
	})
		? { effect: 'push', evidence }
		: null;
}

/** Deleting what lies outside the agent's folder, or all of it. */
function removes(target: string, cwd: string | null | undefined): boolean {
	const file = target.replace(/\\/g, '/').replace(/\/+\*?$/, '') || '/';
	if (DISPOSABLE.test(file) || /^(?:\/tmp|\/var\/tmp|\$\{?TMP\w*\}?|\$TEMP)\//i.test(file))
		return false;
	if (/^(?:\.|\*|\/|~|\.git|\$\{?(?:HOME|PWD)\}?)$/.test(file)) return true;
	if (/^(?:~|\$\{?HOME\}?)\/|^\.\.(?:\/|$)/.test(file)) return true;
	if (!/^(?:\/|[A-Za-z]:\/)/.test(file)) return false;
	const root = cwd?.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
	return !root || !file.toLowerCase().startsWith(`${root}/`);
}

function stepOf(run: Run, place: GuardPlace): FinalStep | null {
	const { words, code, input, piped } = run;
	const open = place.open ?? [];
	const name = programName(words[0] ?? '');
	if (code !== undefined) return finalInCode(code, place);
	if (onlyLooks(words) || isRehearsal(words)) return null;
	const args = words.slice(1);
	const plain = args.filter((word) => !word.startsWith('-'));
	const found = (): FinalStep | null => {
		if (/^(?:rm|unlink|shred|rmdir|del|rd|Remove-Item)$/i.test(name)) {
			const target = piped ? undefined : plain.find((file) => removes(file, place.cwd));
			return target ? { effect: 'delete', evidence: `${name} ${target}` } : null;
		}
		if (name === 'ssh') {
			const inner = plain.slice(1).join(' ') || input;
			return inner ? finalInCommand(inner, { open }) : null;
		}
		if (/^(?:mail|mailx|sendmail|mutt)$/.test(name)) return { effect: 'people', evidence: name };
		if (/^(?:gh|glab)$/.test(name) && args[0] === 'api') {
			const method = args.findIndex((word) => /^(?:-X|--method)$/.test(word));
			return args[method + 1] === 'DELETE' || args.includes('--method=DELETE')
				? { effect: 'delete', evidence: `${name} api ${plain.at(-1)}` }
				: null;
		}
		if (name === 'git') {
			const { words: git } = gitWords(words);
			return git[1] === 'push' ? pushStep(git.slice(2), place) : null;
		}
		return requestStep(name, args) ?? databaseStep(name, input ? [...args, input] : args);
	};
	const step = found();
	if (step && !open.includes(step.effect)) return step;
	return name === 'git' ? null : finalStepIn(withoutProse([name, ...args]), open, true);
}

const DELETES =
	/\b(?:rmSync|rmdirSync|rm|rmdir|rmtree|rimraf(?:Sync)?|removeSync|emptyDir(?:Sync)?|rm_rf?|remove_dir_all)\s*\(\s*[rf]?(["'`])([^"'`]+)\1/g;
const REQUESTS =
	/\bfetch\s*\(\s*(["'`])([^"'`]+)\1\s*,[^;]{0,200}?\bmethod\s*:\s*["'](POST|PUT|PATCH|DELETE)|\b(?:axios|got|ky|requests|httpx|superagent)\s*\.\s*(post|put|patch|delete)\s*\(\s*f?(["'`])([^"'`]+)\5/gi;
/** Mail and payment libraries, called. */
const CALLS: readonly { effect: StepEffect; pattern: RegExp }[] = [
	{ effect: 'money', pattern: /\bstripe(?:\.\w+)+\.create\s*\(/i },
	{ effect: 'people', pattern: /\bsendMail\s*\(|\bsend_message\s*\(|\bsmtplib\.SMTP\w*\s*\(/i },
];

/**
 * What code does that certainly cannot be undone. A file holds much that this run may never
 * reach, so there only what stands at its outermost level counts.
 */
export function finalInCode(code: string, place: GuardPlace, isFile = false): FinalStep | null {
	const open = place.open ?? [];
	const runs = isFile ? code.replace(/^[ \t]+.*$/gm, '') : code;
	for (const command of programsIn(runs)) {
		const step = finalInCommand(command, place);
		if (step) return step;
	}
	if (!open.includes('delete'))
		for (const [whole, , target] of runs.matchAll(DELETES))
			if (removes(target, place.cwd)) return { effect: 'delete', evidence: whole };
	for (const [, , fetched, how, method, , url] of runs.matchAll(REQUESTS)) {
		const step = finalRequest((how ?? method).toUpperCase(), fetched ?? url);
		if (step && !open.includes(step.effect)) return step;
	}
	for (const { effect, pattern } of CALLS) {
		const hit = open.includes(effect) ? null : pattern.exec(runs);
		if (hit) return { effect, evidence: hit[0] };
	}
	return null;
}

/** The part of a command that certainly cannot be undone and that nobody covered, or null. */
export function finalInCommand(command: string, place: GuardPlace = {}): FinalStep | null {
	for (const run of runsOf(command, place.aliases)) {
		const step = stepOf(run, place);
		if (step) return step;
	}
	return null;
}

const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|rb|pl|php|go|rs)\b/i;

/** The same for the content of a file that a command runs. */
export function finalInFile(
	file: string,
	content: string,
	place: GuardPlace = {},
	/** Another file brings it in. What it can do is not what this run does. */
	imported = false
): FinalStep | null {
	if (imported) return null;
	return CODE_FILE.test(file) ? finalInCode(content, place, true) : finalInCommand(content, place);
}

/** A tool of a server that pays or sends by its very name. */
const TOOLS: readonly { effect: StepEffect; pattern: RegExp }[] = [
	{
		effect: 'money',
		pattern:
			/(?:create|make|send|submit|confirm)_?\w*(?:payment|payout|charge|refund|transfer|purchase|order)|^(?:pay|charge|refund)(?:_|$)/i,
	},
	{
		effect: 'people',
		pattern:
			/send_?\w*(?:message|e?mail|sms|invitation|invite|newsletter|campaign)|^(?:post_message|chat_postmessage|send|reply|tweet)$/i,
	},
	{
		effect: 'delete',
		pattern:
			/(?:delete|drop|destroy)_(?:project|repo\w*|database|bucket|account|customer|volume|namespace)/i,
	},
	{ effect: 'release', pattern: /^publish(?:_|$)/i },
];

/** Why a tool call is refused in a turn that Pianola started, or null when it may run. */
export function finalInCall(
	tool: string,
	input: Record<string, unknown>,
	place: GuardPlace
): FinalStep | null {
	const command = input.command ?? input.cmd ?? input.script;
	if (typeof command === 'string')
		return finalInCommand(command, /^ssh/i.test(tool) ? { open: place.open } : place);
	if (typeof input.code === 'string') return finalInCode(input.code, place);
	if (!tool.startsWith('mcp__')) return null;
	const own = tool
		.split('__')
		.at(-1)!
		.replace(/([a-z])([A-Z])/g, '$1_$2');
	const named = TOOLS.find(
		({ effect, pattern }) => !place.open?.includes(effect) && pattern.test(own)
	);
	return named ? { effect: named.effect, evidence: tool } : null;
}

/** A call that does what the person plainly ruled out, for a call that reaches further than files. */
export function ruledOutCall(
	input: Record<string, unknown>,
	limits: readonly string[],
	aliases?: Readonly<Record<string, string>>
): string | null {
	const command = input.command ?? input.cmd ?? input.script;
	if (typeof command !== 'string' || limits.length === 0) return null;
	for (const { words, code } of runsOf(command, aliases)) {
		if (code !== undefined || onlyLooks(words) || isRehearsal(words)) continue;
		const text = withoutProse(words).replace(
			/\b(?:gh\s+pr|glab\s+mr)\s+(\w+)/,
			(_said, verb: string) => `${verb === 'create' ? 'create open' : verb} pull request`
		);
		const limit = riskyWords(text) ? breaksALimit(text, limits) : null;
		if (limit) return limit;
	}
	return null;
}
