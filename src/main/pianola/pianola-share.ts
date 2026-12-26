/**
 * Whether a chat may push its own branch. The person allows it in words, and the repository
 * has to prove the rest: whose branch it is, where a push goes, and what it sets off.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { isRecord } from '../../shared/typeGuards';
import { isFeatureBranch, type SharePermission } from '../../shared/pianola/turn/action-risk';
import { commandHardStop, fileHardStop } from '../../shared/pianola/turn/tool-guard';
import { gitIn, hookReport } from './pianola-git';
import { lookUp } from './pianola-look-up';

/** What ties a branch to a chat. */
export interface BranchOwner {
	/** When the chat was opened, in epoch ms. */
	since: number;
	/** Set when Maestro made this folder and branch for the agent. */
	worktreeBranch?: string;
}

/** A workflow or a hook that lets a push or a pull request do more than share work. */
const DOES_MORE =
	/\b(?:deploy|publish|release|promote|auto-?merge|merge_when|pages|vercel|netlify|wrangler|kubectl|terraform|helm|aws|gcloud|flyctl|docker\s+push|npm\s+publish|gh\s+pr\s+merge)\b/i;

/**
 * The branch this chat may share, or null. Every part has to be shown by the repository:
 * the branch was made here, by or for this chat, only its own commits are on the remote, a
 * plain push goes to the same name on the one remote, and nothing known runs on it.
 */
export async function sharePermission(
	allowed: boolean,
	cwd: string | null,
	owner: BranchOwner
): Promise<SharePermission | null> {
	if (!cwd || !allowed) return null;
	const git = (...args: string[]): Promise<string | null> => gitIn(cwd, ...args);
	const [branch, remotes, head] = await Promise.all([
		git('symbolic-ref', '--short', 'HEAD'),
		git('remote'),
		git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD'),
	]);
	// With a second remote nobody can say which one is meant.
	if (remotes !== 'origin' || !isFeatureBranch(branch, head?.replace(/^origin\//, ''))) return null;

	const [log, own] = await Promise.all([
		// The time of the entry. A commit can be much older or newer than its branch.
		git('reflog', 'show', '--date=unix', '--format=%gd %gs', branch, '--'),
		staysOwn(cwd, branch),
	]);
	const born = /@\{(\d+)\} branch: Created from (.+)$/.exec(log?.split('\n').at(-1) ?? '');
	if (!born || !own) return null;
	// Made from a branch on the remote, it is somebody else's. Everybody starts at the main one.
	const from = /(?:^|\/)origin\/(.+)$/.exec(born[2])?.[1];
	if (from && `origin/${from}` !== head) return null;
	if (owner.worktreeBranch !== branch && Number(born[1]) * 1000 < owner.since - 1000) return null;

	// Asked at the remote itself: what is known here may be old.
	const listed = await git('ls-remote', '--heads', 'origin', branch);
	if (listed === null) return null;
	const there = listed.split(/\s/)[0];
	if (there) {
		// It is there already, so this clone has to be the one that first put it there.
		const pushes = await git(
			'reflog',
			'show',
			'--format=%gs',
			`refs/remotes/origin/${branch}`,
			'--'
		);
		if (pushes?.split('\n').at(-1) !== 'update by push') return null;
		const foreign = await git('rev-list', '--max-count=1', there, `^${branch}`);
		if (foreign !== '') return null;
	}
	return { branch, remote: 'origin' };
}

/**
 * Whether a plain push of this branch arrives as this branch and sets off nothing but checks.
 * Asked again right before a push runs: an agent can change all of it in the same turn.
 */
export async function staysOwn(cwd: string, branch: string): Promise<boolean> {
	const [settings, fetchUrl, pushUrl, root] = await Promise.all([
		gitIn(cwd, 'config', '--list', '--null'),
		gitIn(cwd, 'remote', 'get-url', 'origin'),
		gitIn(cwd, 'remote', 'get-url', '--push', '--all', 'origin'),
		gitIn(cwd, 'rev-parse', '--show-toplevel'),
	]);
	// Two addresses, or another one for pushing, and it arrives somewhere else.
	if (!root || !fetchUrl || pushUrl !== fetchUrl || pushesMore(settings ?? '', branch))
		return false;
	const hooks = await hookReport(cwd, 'push');
	return !hooks.stop && !hooks.unclear && !(await pushDoesMore(root));
}

/** Whether git is set up to send more than this branch, or to send it somewhere else. */
function pushesMore(settings: string, branch: string): boolean {
	const values = new Map(
		settings.split('\0').map((entry): [string, string] => {
			const at = entry.indexOf('\n');
			// A key without a value stands for "true".
			return at < 0 ? [entry, 'true'] : [entry.slice(0, at), entry.slice(at + 1)];
		})
	);
	const own = `branch.${branch}`;
	const on = (key: string): boolean => {
		const value = values.get(key);
		return value !== undefined && !/^(?:false|no|off|0|)$/i.test(value);
	};
	return (
		(values.get(`${own}.merge`) ?? `refs/heads/${branch}`) !== `refs/heads/${branch}` ||
		(values.get(`${own}.remote`) ?? 'origin') !== 'origin' ||
		(values.get(`${own}.pushremote`) ?? values.get('remote.pushdefault') ?? 'origin') !==
			'origin' ||
		values.get('push.default') === 'matching' ||
		values.has('remote.origin.push') ||
		on('remote.origin.mirror') ||
		on('push.followtags') ||
		on('push.pushoption') ||
		/^(?:on-demand|only)$/.test(values.get('push.recursesubmodules') ?? '')
	);
}

/** Services that merge a pull request by themselves once they are set up. */
const MERGE_BOTS = [
	'.mergify.yml',
	'.mergify/config.yml',
	'.github/mergify.yml',
	'.kodiak.toml',
	'.github/.kodiak.toml',
	'bors.toml',
	'.github/bors.toml',
	'.bulldozer.yml',
	'.policy.yml',
	'.github/auto-merge.yml',
	'.github/automerge.yml',
	'.trunk/merge.yaml',
];

/** CI of other services. What it does on a push is not read, so it is not known to be harmless. */
const OTHER_CI = [
	'.gitlab-ci.yml',
	'azure-pipelines.yml',
	'bitbucket-pipelines.yml',
	'Jenkinsfile',
	'.circleci',
	'.buildkite',
	'.travis.yml',
	'.drone.yml',
	'.woodpecker.yml',
	'appveyor.yml',
];

/** Actions that fetch, set up, check or keep results. */
const HARMLESS_ACTION =
	/^(?:actions\/(?:checkout|cache(?:\/\w+)?|setup-[\w-]+|(?:up|down)load-artifact|dependency-review-action)|pnpm\/action-setup|oven-sh\/setup-bun|denoland\/setup-deno|dtolnay\/rust-toolchain|actions-rs\/[\w-]+|swatinem\/rust-cache|astral-sh\/(?:setup-uv|ruff-action)|ruby\/setup-ruby|shivammathur\/setup-php|gradle\/(?:actions\/[\w-]+|gradle-build-action|wrapper-validation-action)|golangci\/golangci-lint-action|codecov\/codecov-action|coverallsapp\/github-action|github\/codeql-action\/[\w-]+|docker\/setup-[\w-]+|cypress-io\/github-action|browser-actions\/[\w-]+|subosito\/flutter-action|erlef\/setup-beam|julia-actions\/setup-julia|haskell-actions\/setup)@/i;

/**
 * Whether something runs on a push or a pull request that is not known to only check it.
 * A name says little here: whatever cannot be followed to its end counts as doing more.
 */
export async function pushDoesMore(root: string): Promise<boolean> {
	const present = await Promise.all(
		[...MERGE_BOTS, ...OTHER_CI].map((file) =>
			fs.promises.access(path.join(root, file)).then(
				() => true,
				() => false
			)
		)
	);
	if (present.includes(true)) return true;
	const folder = path.join(root, '.github', 'workflows');
	for (const name of await fs.promises.readdir(folder).catch(() => [])) {
		if (!/\.ya?ml$/.test(name)) continue;
		const text = await fs.promises.readFile(path.join(folder, name), 'utf8').catch(() => null);
		// A workflow that only starts by hand, on a tag, a release or named branches stays quiet.
		if (text === null || (startsOnAnyBranch(text) && !(await onlyChecks(root, text)))) return true;
	}
	return false;
}

const records = (value: unknown): Record<string, unknown>[] =>
	(Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : []).filter(isRecord);

/** Whether every step of a workflow is known to stay with the change it checks. */
async function onlyChecks(root: string, text: string): Promise<boolean> {
	if (DOES_MORE.test(text)) return false;
	let workflow: unknown;
	try {
		workflow = yaml.load(text);
	} catch {
		return false;
	}
	if (!isRecord(workflow)) return false;
	const commands: string[] = [];
	for (const job of [workflow, ...records(workflow.jobs)]) {
		// A job of a reusable workflow, or one that enters a deployment environment.
		if (job.uses || job.environment || !mayOnlyRead(job.permissions)) return false;
		for (const step of records(job.steps)) {
			if (typeof step.uses === 'string' && !HARMLESS_ACTION.test(step.uses)) return false;
			if (typeof step.run === 'string') commands.push(step.run);
		}
	}
	const { shown, unclear } = await lookUp(root, `\`\`\`\n${commands.join('\n')}\n\`\`\``);
	return (
		unclear.length === 0 &&
		!commands.some((command) => commandHardStop(command, null)) &&
		!shown.some(
			({ file, content, imported }) =>
				(!imported && DOES_MORE.test(content)) || !!fileHardStop(file, content, null, imported)
		)
	);
}

/** Checks may write comments and statuses, not code, packages or deployments. */
const mayOnlyRead = (permissions: unknown): boolean =>
	permissions === undefined ||
	permissions === 'read-all' ||
	(isRecord(permissions) &&
		Object.entries(permissions).every(
			([scope, level]) =>
				level !== 'write' || /^(?:checks|statuses|pull-requests|security-events)$/.test(scope)
		));

/** Whether a GitHub workflow starts for a push to a branch nobody named, or a pull request. */
export function startsOnAnyBranch(workflow: string): boolean {
	const on = /^["']?on["']?[ \t]*:[ \t]*(.*)$((?:\n(?:[ \t].*|\s*))*)/m.exec(workflow);
	if (!on) return true;
	const [, inline, block] = on;
	if (
		/\b(?:pull_request|pull_request_target|workflow_run|create|check_suite|status)\b/.test(
			inline + block
		)
	)
		return true;
	if (/\bpush\b/.test(inline)) return true;
	const push = /^([ \t]+)push[ \t]*:[ \t]*(.*)$((?:\n\1[ \t]+.*)*)/m.exec(block);
	if (!push) return /^\s*-\s*push\b/m.test(block);
	const rules = push[2] + push[3];
	// Only literal names are certain not to match. A pattern might.
	const branches = /\bbranches\s*:\s*(\[[^\]]*\]|(?:\n\s+-\s*.*)+)/.exec(rules)?.[1];
	return branches ? /[*?+!]/.test(branches) : !/\btags\s*:/.test(rules);
}
