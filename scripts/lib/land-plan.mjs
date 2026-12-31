/**
 * The decisions `land.mjs` makes, kept free of git and CLI calls so they can be
 * tested: what a failed check says, which commit broke it, and who hears of it.
 */

import path from 'node:path';
import { STAGES } from './cascade-plan.mjs';

/**
 * Lowest branch first, like the cascade. `queue` marks the branches with a GitHub
 * merge queue: a tested commit lands there through a PR, and the queue tests it
 * again on Linux and Windows on top of the newest base. The others are pushed.
 */
const QUEUED = new Set(['main', 'rc']);
export const LANDINGS = STAGES.map(({ branch }) => ({ branch, queue: QUEUED.has(branch) }));

/** The branches that take `branch`'s commits. Their commits may never go back into it. */
export const higherBranches = (branch) =>
	STAGES.slice(STAGES.findIndex((stage) => stage.branch === branch) + 1).map(
		(stage) => stage.branch
	);

/**
 * How many commits of a higher branch count as "this carries that branch's line".
 * The same number as the rc-to-main guard in .husky/pre-push, which says why it
 * counts commits instead of testing ancestry.
 */
export const FOREIGN_COMMITS = 10;

/** Where unpushed commits are backed up. Outside refs/heads: not a branch, no CI, no PR. */
export const backupRef = (branch) => `refs/backup/${branch}`;

// eslint-disable-next-line no-control-regex -- ANSI colour codes
const ANSI = /\x1b\[[0-9;]*m/g;
const FAILED_TEST = /^\s*FAIL\s.*?((?:[\w.@-]+\/)+[\w.@-]+\.(?:test|spec)\.[cm]?[jt]sx?)/;

/** The test files that vitest reports as failed, in order, each one once. */
export function failedTestFiles(output) {
	const files = output
		.replace(ANSI, '')
		.split('\n')
		.map((line) => line.match(FAILED_TEST)?.[1])
		.filter(Boolean);
	return [...new Set(files)];
}

/** Which of `files` the output names: what Prettier, tsc and ESLint do with a bad file. */
export function namedFiles(output, files) {
	const text = output.replace(ANSI, '');
	return files.filter((file) => text.includes(file));
}

/**
 * The first of `commits` (oldest first) for which `fails` is true, given that the
 * state before them passes and the last one fails. The last is never run again.
 * @template T
 * @param {T[]} commits
 * @param {(commit: T) => Promise<boolean>} fails
 */
export async function firstFailing(commits, fails) {
	let low = 0;
	let high = commits.length - 1;
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		if (await fails(commits[middle])) high = middle;
		else low = middle + 1;
	}
	return commits[high];
}

/**
 * Packages the lockfile asks for that `installed` (npm's own
 * node_modules/.package-lock.json) has in another version or not at all.
 */
export function stalePackages(lockfile, installed) {
	return Object.entries(lockfile.packages ?? {})
		.filter(([name, want]) => {
			if (!name || want.link || want.optional || want.devOptional || want.peer) return false;
			return installed.packages?.[name]?.version !== want.version;
		})
		.map(([name]) => name);
}

/**
 * The tab whose agent made a commit, from `maestro-cli search search <sha>`. The
 * first agent message that names the commit is its author's; later ones, and
 * messages in an agent that works elsewhere, only talk about it.
 */
export function authorTab(hits, agents, checkouts) {
	const here = new Set(checkouts.map((dir) => path.resolve(dir)));
	const inRepo = new Set(
		agents.filter((agent) => agent.cwd && here.has(path.resolve(agent.cwd))).map(({ id }) => id)
	);
	const [first] = hits
		.filter((hit) => hit.speaker === 'Agent' && !hit.closed && inRepo.has(hit.agentId))
		.sort((a, b) => a.timestamp - b.timestamp);
	return first ? { agentId: first.agentId, tabId: first.tabId } : null;
}

/**
 * The message that hands a failure to the agent that should fix it. It names commits
 * by hash only: a merge's subject can hold a branch name that an outsider chose.
 */
export function fixRequest({ branch, cwd, commits, files, reason, log, pr }) {
	const list = commits.map((sha) => `- ${sha.slice(0, 10)}`);
	const heading =
		commits.length === 1 ? 'The commit that breaks it:' : 'It is one of these commits:';
	const section = (title, items) => (items.length > 0 ? ['', title, ...items] : []);
	return [
		`The scheduled lander did not land \`${branch}\`: ${reason}.`,
		...section(heading, list),
		...section(
			'Failing files:',
			files.map((file) => `- ${file}`)
		),
		'',
		`Full output: ${log}${pr ? `, and ${pr}` : ''}`,
		'',
		`Fix the cause in ${cwd} and commit it there on \`${branch}\`. Do not weaken or skip a test, and do not push: the lander tries again when it sees the new commit. Until then nothing on \`${branch}\` lands.`,
	].join('\n');
}
