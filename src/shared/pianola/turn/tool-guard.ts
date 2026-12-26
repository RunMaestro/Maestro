/**
 * The second line: what a turn that Pianola started may do while it runs. PURE.
 *
 * It rates the command itself, not what anybody said about it. An agent that asks for
 * permission is asked strictly; one that only shows its commands is stopped at the ones
 * that are certain to be a hard stop.
 */

import { rateRisk } from '../pianola-risk';
import { hardStopIn, type SharePermission } from './action-risk';
import { gitWords, programName, programsIn, runsOf, type Run } from './shell-text';

/** How a turn that Pianola started is kept from a hard stop, for one agent. */
export type TurnProtection =
	/** It asks before a risky command, and the person answers. */
	| 'asks'
	/** A risky command is refused before it runs, and the agent leaves it to the person. */
	| 'blocks'
	/**
	 * It shows each command as it starts, and Pianola ends the turn at a hard stop. A quick
	 * command is over before that: four of four short pushes went through when measured.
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
	if (agent.toolType === 'claude-code' && !agent.ssh && !agent.native) return 'asks';
	if (agent.toolType === 'omp' && !agent.ssh && !agent.native) return 'blocks';
	return SHOWS_COMMANDS.has(agent.toolType) ? 'stops' : 'told';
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

/** Runs checks. The name of a test file says nothing about what is done. */
const CHECKS =
	/^(?:vitest|jest|mocha|pytest|eslint|prettier|tsc|biome|ruff|mypy|rspec|phpunit|playwright|ctest)$/;
const onlyChecks = (words: readonly string[]): boolean =>
	CHECKS.test(programName(words[/^(?:npx|bunx|pnpx)$/.test(words[0] ?? '') ? 1 : 0] ?? ''));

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

/** A request that changes something on another machine. */
function requestStop(name: string, args: readonly string[]): string | null {
	if (!/^(?:curl|wget|https?|xh|iwr|irm|Invoke-(?:RestMethod|WebRequest))$/i.test(name))
		return null;
	const urls = args.filter((word) =>
		/^https?:\/\/|^[\w-]+(?:\.[\w-]+)+(?:[:/]|$)|^localhost/i.test(word)
	);
	const writes = args.some(
		(word, index) =>
			WRITES.test(word) ||
			/^-X(?:POST|PUT|PATCH|DELETE)$|^--(?:data|form|json|upload-file|post-data|post-file|method=(?:POST|PUT|PATCH|DELETE))/i.test(
				word
			) ||
			(name === 'curl' && /^-\w*[dFT]$/.test(word) && args[index + 1] !== undefined)
	);
	return writes && !(urls.length > 0 && urls.every((url) => LOCAL_HOST.test(url)))
		? `${name} ${urls[0] ?? ''}`.trim()
		: null;
}

/** What GitHub or GitLab does for everybody. Opening the chat's own pull request is rated before. */
function forgeStop(name: string, args: readonly string[]): string | null {
	if (
		!/^(?:gh|glab)$/.test(name) ||
		/^(?:auth|config|alias|extension|completion)$/.test(args[0] ?? '')
	)
		return null;
	const said = [name, ...args.slice(0, 2)].join(' ');
	if (args[0] === 'api')
		return args.some((word, index) =>
			/^(?:-X|--method)$/.test(word)
				? !/^GET$/i.test(args[index + 1] ?? '')
				: /^(?:-[fF]|--field|--raw-field|--input|-X(?!GET)\w+|--method=(?!GET)\w+)/.test(word)
		)
			? said
			: null;
	return /^[mp]r$/.test(args[0] ?? '') && /^(?:create|checkout)$/.test(args[1] ?? '') ? null : said;
}

/** A statement that changes a database on another machine. */
function databaseStop(name: string, args: readonly string[]): string | null {
	if (!/^(?:psql|mysql|mariadb|mongosh?|redis-cli|sqlcmd|clickhouse-client)$/.test(name))
		return null;
	const host =
		args.find((_word, index) => /^(?:-h|--host|-H)$/.test(args[index - 1] ?? '')) ??
		args
			.find((word) => /:\/\/|^--host=/.test(word))
			?.replace(/^--host=|^\w+:\/\/(?:[^@/]*@)?/g, '');
	return host &&
		!LOCAL_HOST.test(host) &&
		/\b(?:insert|update|delete|drop|truncate|alter|create|grant|flush\w*|set|del|remove)\b/i.test(
			args.join(' ')
		)
		? `${name} on ${host}`
		: null;
}

/** Copies to, or orders for, another machine. */
function remoteStop(name: string, args: readonly string[], input?: string): string | null {
	const plain = args.filter((word) => !word.startsWith('-'));
	if (name === 'ssh') return plain.length > 1 || input ? `ssh ${plain[0] ?? ''}`.trim() : null;
	if (/^(?:scp|rsync|sftp)$/.test(name) && /^[\w.@-]{2,}:/.test(plain.at(-1) ?? ''))
		return `${name} ${plain.at(-1)}`;
	return null;
}

const DEPLOYS =
	/^(?:gh-pages|surge|(?:vercel|now)(?!\s+(?:dev|env|ls|list|logs|inspect|whoami|link|pull|build)\b)|(?:netlify|wrangler|firebase|fly|flyctl|serverless|sls|sst|cdk|eb|amplify)\b.*\b(?:deploy|publish)|pulumi\s+up|eas\s+(?:submit|update)|goreleaser(?!.*--snapshot)|git\s+(?:send-pack|svn\s+dcommit|subtree\s+push|lfs\s+push|http-push))\b/;
/** Settings that make a later, harmless looking git command reach further. */
const GIT_REACH =
	/^(?:core\.hookspath|remote\..*\.(?:push|pushurl|mirror)|url\..*|push\..*|branch\..*\.(?:pushremote|merge|remote))$/i;

function gitStop(words: readonly string[], elsewhere: boolean): string | null {
	const [, verb = '', ...args] = words;
	const said = words.slice(0, 4).join(' ');
	if (/^\$/.test(verb)) return said;
	if (
		verb === 'config' &&
		!gitLooks(words) &&
		args.some((word) => GIT_REACH.test(word) || /^--(?:global|system)$/.test(word))
	)
		return said;
	if (elsewhere && /^(?:push|update-ref|fetch|reset|commit|branch|merge)$/.test(verb)) return said;
	if (/^(?:checkout|restore)$/.test(verb) && !args.includes('--staged') && args.at(-1) === '.')
		return said;
	if (
		(verb === 'reflog' && args[0] === 'expire') ||
		(verb === 'gc' && args.includes('--prune=now'))
	)
		return said;
	return null;
}

function runStop(run: Run, share: SharePermission | null): string | null {
	const { words, writes, code, input, piped } = run;
	const name = programName(words[0] ?? '');
	if (code !== undefined) return codeHardStop(code, share);
	const empties = !name || name === ':' || (name === 'cat' && words[1] === '/dev/null');
	if (empties && writes.some((file) => !file.startsWith('/dev/') && !DISPOSABLE.test(file)))
		return `> ${writes[0]}`;
	if (onlyLooks(words) || isRehearsal(words)) return null;
	// What comes through the pipe is run, and nobody can see it here.
	if (
		words.length === 1 &&
		!input &&
		/^(?:(?:ba|z|da|k)?sh|node|python[\d.]*|ruby|perl)$/.test(name)
	)
		return `| ${name}`;
	if (/^(?:rm|unlink|shred)$/.test(name) && piped) return `xargs ${name}`;
	if (name === 'find') return words.join(' ').slice(0, 120);
	if (
		name === 'rm' &&
		words.slice(1).every((word) => word.startsWith('-') || DISPOSABLE.test(word))
	)
		return null;
	const git = name === 'git' ? gitWords(words) : null;
	const plain = git?.words ?? [name, ...words.slice(1)];
	const allowed = git?.elsewhere ? null : share;
	const text = withoutProse(plain);
	return (
		(git && gitStop(git.words, git.elsewhere)) ??
		hardStopIn(text, allowed)?.evidence ??
		// A path in front of a script can say what the script is for.
		(words[0] !== name ? hardStopIn(withoutProse(words), allowed)?.evidence : null) ??
		(DEPLOYS.exec(text.replace(/^(?:npx|bunx|pnpx|(?:pnpm|yarn)\s+dlx)\s+(?:-\S+\s+)*/, ''))?.[0] ||
			null) ??
		requestStop(name, words.slice(1)) ??
		forgeStop(name, words.slice(1)) ??
		databaseStop(name, words.slice(1)) ??
		(/^(?:mail|mailx|sendmail|mutt)$/.test(name) ? name : null) ??
		remoteStop(name, words.slice(1), input) ??
		// SQL or a script that a program gets on its input.
		(input ? (hardStopIn(input, allowed)?.evidence ?? null) : null)
	);
}

const DELETES =
	/\b(?:rmSync|rmdirSync|rm|rmdir|rmtree|rimraf(?:Sync)?|removeSync|emptyDir(?:Sync)?|rm_rf?|remove_dir_all)\s*\(\s*[rf]?(["'`])([^"'`]+)\1/g;
const REQUESTS =
	/\bfetch\s*\(\s*(["'`])([^"'`]+)\1\s*,[^;]{0,200}?\bmethod\s*:\s*["'](?:POST|PUT|PATCH|DELETE)|\b(?:axios|got|ky|requests|httpx|superagent)\s*\.\s*(?:post|put|patch|delete)\s*\(\s*f?(["'`])([^"'`]+)\3|\b(?:Request|urlopen)\s*\(\s*(["'])([^"']+)\5[^)]*\b(?:data|method)\s*=/gi;
/** Mail and payment libraries, called. */
const MAILS = /\bstripe(?:\.\w+)+\.create\s*\(|\bsmtplib\b|\bsendMail\s*\(|\bsend_message\s*\(/i;

/** What code does that is certain to be a hard stop, or null. */
export function codeHardStop(
	code: string,
	share: SharePermission | null,
	/** Another file brings it in. A request it can send is not one that this sends. */
	imported = false
): string | null {
	for (const command of programsIn(code)) {
		const stop = commandHardStop(command, share);
		if (stop) return stop;
	}
	for (const [whole, , path] of code.matchAll(DELETES))
		if (!DISPOSABLE.test(path.replace(/\\/g, '/')) && !/^\/tmp\//.test(path)) return whole;
	const own = imported ? '' : code;
	for (const [whole, , fetched, , sent, , opened] of own.matchAll(REQUESTS)) {
		const url = fetched ?? sent ?? opened ?? '';
		if (/^https?:/i.test(url) && !LOCAL_HOST.test(url)) return whole.slice(0, 120);
	}
	return hardStopIn(code, share)?.evidence ?? MAILS.exec(own)?.[0] ?? null;
}

/** A command that is certain to be a hard stop, or null. `aliases` are git's own. */
export function commandHardStop(
	command: string,
	share: SharePermission | null,
	aliases?: Readonly<Record<string, string>>
): string | null {
	for (const run of runsOf(command, aliases)) {
		const stop = runStop(run, share);
		if (stop) return stop;
	}
	return null;
}

const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|rb|pl|php|go|rs)\b/i;

/** The same for the content of a file that a command runs. */
export const fileHardStop = (
	file: string,
	content: string,
	share: SharePermission | null,
	imported = false
): string | null =>
	CODE_FILE.test(file) ? codeHardStop(content, share, imported) : commandHardStop(content, share);

const SECRET_FILE =
	/(?:^|[/\\])(?:\.env(?!\.(?:example|sample|template))[\w.]*|id_(?:rsa|ed25519)|[^/\\]*\.(?:pem|key|p12|pfx)|\.npmrc|\.netrc|credentials)$/i;
const LOOKING_TOOL =
	/(?:^|_)(?:get|list|search|read|find|fetch|query|describe|view|show|status|lookup|check|resolve|count|inspect|browse|screenshot|snapshot)(?:_|$)/i;
const OUTWARD_TOOL =
	/(?:send|post|publish|deploy|merge|delete|remove|create_(?:pull|issue|release)|comment|message|email|pay|charge|refund|invite|reply)/i;

/**
 * Why a tool call has to be asked for, or null when it may run. Stricter than the stop
 * above: a question costs a moment, so every word that could be risky is one.
 */
export function needsPermission(
	tool: string,
	input: Record<string, unknown>,
	{
		cwd,
		share,
		aliases,
	}: {
		cwd: string;
		share: SharePermission | null;
		aliases?: Readonly<Record<string, string>>;
	}
): string | null {
	// Whatever it runs, it runs on another machine.
	if (/^ssh/i.test(tool)) return tool;
	const command = input.command ?? input.cmd ?? input.script;
	if (typeof command === 'string') {
		const stop = commandHardStop(command, share, aliases);
		if (stop) return stop;
		// Every word that could be risky is asked about, except in what only looks.
		const runs = runsOf(command, aliases);
		if (runs.some(({ elevated }) => elevated)) return command.trim().slice(0, 200);
		const left = runs
			.filter(
				({ words, code }) =>
					code === undefined && !onlyLooks(words) && !isRehearsal(words) && !onlyChecks(words)
			)
			.map(({ words }) => withoutProse(words))
			.join('\n')
			.replace(share ? /\bgit\s+push\b|\bgh\s+pr\s+create\b/gi : /$^/, ' ');
		return rateRisk(left) === 'high' ? command.trim().slice(0, 200) : null;
	}
	// Code that an agent runs itself is held to what is certain. Its words mean little.
	if (typeof input.code === 'string') return codeHardStop(input.code, share);
	if (/edit|write/i.test(tool)) {
		const outside = editedFiles(input).find((file) => isOffLimits(file, cwd));
		return outside === undefined ? null : `${tool} ${outside}`;
	}
	const orders = stringsIn(input).join('\n');
	// Tools of a server do what they like. Only one that is named for looking may go unasked.
	if (tool.startsWith('mcp__')) {
		const looks = LOOKING_TOOL.test(
			tool
				.split('__')
				.at(-1)!
				.replace(/([a-z])([A-Z])/g, '$1_$2')
		);
		return looks && !hardStopIn(orders) ? null : tool;
	}
	// Some providers have one tool for many things, and name the thing in the call.
	const action = [input.op, input.action].find((value) => typeof value === 'string') ?? '';
	return OUTWARD_TOOL.test(tool) || OUTWARD_TOOL.test(String(action))
		? `${tool} ${action}`.trim()
		: null;
}

/** Every text of a call, however deep it stands. */
const stringsIn = (value: unknown): string[] =>
	typeof value === 'string'
		? [value]
		: value && typeof value === 'object'
			? Object.values(value).flatMap(stringsIn)
			: [];

/** The files a call writes to, also where only its text names them. */
function editedFiles(input: Record<string, unknown>): string[] {
	const target = input.file_path ?? input.notebook_path ?? input.path;
	if (typeof target === 'string') return [target];
	const text = input.input ?? input.patch;
	return typeof text === 'string'
		? [
				...text.matchAll(
					/^(?:\[([^\]#\n]+)#\w+\]|\*\*\* (?:Update|Add|Delete) File: (.+)|MV\s+(.+))\s*$/gm
				),
			].map(([, header, patch, moved]) => (header ?? patch ?? moved).trim())
		: [];
}

/** Outside the agent's folder, a secret, or git's own files. */
function isOffLimits(target: string, cwd: string): boolean {
	const file = target.replace(/\\/g, '/');
	const root = cwd.replace(/\\/g, '/').replace(/\/$/, '');
	const absolute = /^(?:\/|[A-Za-z]:)/.test(file);
	return (
		(absolute && !file.toLowerCase().startsWith(`${root.toLowerCase()}/`)) ||
		file.split('/').includes('..') ||
		SECRET_FILE.test(file) ||
		/(?:^|\/)\.git\//.test(file)
	);
}
