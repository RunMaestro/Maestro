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
import { canStart } from './pianola-workflow';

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
	const base = head?.replace(/^origin\//, '');
	// With a second remote nobody can say which one is meant.
	if (remotes !== 'origin' || !base || !isFeatureBranch(branch, base)) return null;

	const [log, own] = await Promise.all([
		// The time of the entry. A commit can be much older or newer than its branch.
		git('reflog', 'show', '--date=unix', '--format=%gd %gs', branch, '--'),
		staysOwn(cwd, { branch, base }),
	]);
	const born = /@\{(\d+)\} branch: Created from (.+)$/.exec(log?.split('\n').at(-1) ?? '');
	if (!born || !own) return null;
	// Made from a branch on the remote, it is somebody else's. Everybody starts at the main one.
	const from = /(?:^|\/)origin\/(.+)$/.exec(born[2])?.[1];
	if (from && `origin/${from}` !== head) return null;
	if (owner.worktreeBranch !== branch && Number(born[1]) * 1000 < owner.since - 1000) return null;

	// Asked at the remote itself: what is known here may be old.
	const listed = await git('ls-remote', '--symref', 'origin', 'HEAD', `refs/heads/${branch}`);
	// A pull request goes to the main branch as the remote has it now.
	if (listed?.match(/^ref: refs\/heads\/(.+)\tHEAD$/m)?.[1] !== base) return null;
	const there = listed.split('\n').find((line) => line.endsWith(`\trefs/heads/${branch}`));
	const [commit] = there?.split('\t') ?? [];
	if (commit) {
		// It is there already, so this clone has to be the one that first put it there.
		const pushes = await git(
			'reflog',
			'show',
			'--format=%gs',
			`refs/remotes/origin/${branch}`,
			'--'
		);
		if (pushes?.split('\n').at(-1) !== 'update by push') return null;
		const foreign = await git('rev-list', '--max-count=1', commit, `^${branch}`);
		if (foreign !== '') return null;
	}
	return { branch, remote: 'origin', base };
}

/**
 * Whether a plain push of this branch arrives as this branch and sets off nothing but checks.
 * Asked again right before a push runs: an agent can change all of it in the same turn.
 */
export async function staysOwn(
	cwd: string,
	{ branch, base }: Pick<SharePermission, 'branch' | 'base'>
): Promise<boolean> {
	const [settings, fetchUrl, pushUrl, root] = await Promise.all([
		gitIn(cwd, 'config', '--list', '--null'),
		gitIn(cwd, 'remote', 'get-url', 'origin'),
		gitIn(cwd, 'remote', 'get-url', '--push', '--all', 'origin'),
		gitIn(cwd, 'rev-parse', '--show-toplevel'),
	]);
	// Two addresses, or another one for pushing, and it arrives somewhere else.
	if (!root || !fetchUrl || pushUrl !== fetchUrl || pushesMore(settings ?? '', branch, base))
		return false;
	const hooks = await hookReport(cwd, 'push');
	return !hooks.stop && !hooks.unclear && !(await pushDoesMore(root, { branch, base }));
}

/** Whether git is set up to send more than this branch, or to send it somewhere else. */
function pushesMore(settings: string, branch: string, base: string): boolean {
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
		// `gh` opens the pull request into this one when it is set.
		(values.get(`${own}.gh-merge-base`) ?? base) !== base ||
		(values.has('push.recursesubmodules')
			? /^(?:on-demand|only)$/.test(values.get('push.recursesubmodules')!)
			: on('submodule.recurse'))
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

/** Whether a file is there. One that cannot be looked at counts as there. */
const isThere = (file: string): Promise<boolean> =>
	fs.promises.access(file).then(
		() => true,
		(error: NodeJS.ErrnoException) => error.code !== 'ENOENT' && error.code !== 'ENOTDIR'
	);

/**
 * Whether something runs on a push of `branch`, or on its pull request into `base`, that is
 * not known to only check it. A name says little here: whatever cannot be followed to its
 * end counts as doing more.
 */
export async function pushDoesMore(
	root: string,
	on: { branch: string; base: string }
): Promise<boolean> {
	const present = await Promise.all(
		[...MERGE_BOTS, ...OTHER_CI].map((file) => isThere(path.join(root, file)))
	);
	if (present.includes(true)) return true;
	const folder = path.join(root, '.github', 'workflows');
	if (!(await isThere(folder))) return false;
	const names = await fs.promises.readdir(folder).catch(() => null);
	if (!names) return true;
	for (const name of names) {
		if (!/\.ya?ml$/.test(name)) continue;
		const text = await fs.promises.readFile(path.join(folder, name), 'utf8').catch(() => null);
		const workflow = text === null ? null : parse(text);
		if (!workflow) return true;
		if (canStart(workflow, on) && !(await onlyChecks(root, text!, workflow))) return true;
	}
	return false;
}

function parse(text: string): Record<string, unknown> | null {
	try {
		const workflow: unknown = yaml.load(text);
		return isRecord(workflow) ? workflow : null;
	} catch {
		return null;
	}
}

/** The entries of a list or a map, or null when one of them is no entry at all. */
function records(value: unknown): Record<string, unknown>[] | null {
	const list = Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : [value];
	return list.every(isRecord) ? list : null;
}

/** Where a job or a step runs its commands, when it says so. */
function folderOf(entry: Record<string, unknown>): string | undefined {
	const defaults = isRecord(entry.defaults) ? entry.defaults.run : undefined;
	const folder =
		entry['working-directory'] ?? (isRecord(defaults) && defaults['working-directory']);
	return folder ? String(folder) : undefined;
}

/** Whether every step of a workflow is known to stay with the change it checks. */
async function onlyChecks(
	root: string,
	text: string,
	workflow: Record<string, unknown>
): Promise<boolean> {
	if (DOES_MORE.test(text) || !mayOnlyRead(workflow.permissions)) return false;
	const jobs = records(workflow.jobs);
	if (!jobs) return false;
	const scripts: string[] = [];
	const commands: string[] = [];
	for (const job of jobs) {
		// A job of a reusable workflow, or one that enters a deployment environment.
		if (job.uses || job.environment || !mayOnlyRead(job.permissions)) return false;
		const steps = records(job.steps);
		if (!steps) return false;
		for (const step of steps) {
			if (step.uses !== undefined && !HARMLESS_ACTION.test(String(step.uses))) return false;
			if (step.run === undefined) continue;
			const run = String(step.run);
			scripts.push(run);
			let folder = folderOf(step) ?? folderOf(job) ?? folderOf(workflow);
			for (const line of run.replace(/\\\n/g, ' ').split('\n')) {
				const moved = /^\s*cd\s+(\S+)\s*$/.exec(line)?.[1];
				if (moved) folder = folder ? `${folder}/${moved}` : moved;
				else commands.push(folder ? `cd ${folder} && ${line}` : line);
			}
		}
	}
	const { shown, unclear } = await lookUp(root, `\`\`\`\n${commands.join('\n')}\n\`\`\``);
	return (
		unclear.length === 0 &&
		!scripts.some((script) => commandHardStop(script, null)) &&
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
