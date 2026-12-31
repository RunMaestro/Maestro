#!/usr/bin/env node
/**
 * Land the commits that agents left unpushed on main, rc and acappella: one full
 * check per branch, however many commits it holds.
 *
 * Usage:
 *   node scripts/land.mjs [--branch <name>]... [--dry-run]
 *   node scripts/land.mjs --tick
 *
 * Without a flag it lands every branch now. That is what the schedule runs every
 * four hours, and it is also the way to land an urgent fix or a release commit.
 * `--dry-run` does all of the merging and checking, and then sends nothing: no
 * push, PR, message or backup.
 * `--tick` runs between landings. It backs up unpushed commits, and tries a branch
 * again when a commit was added after a failure.
 *
 * For each branch with unpushed commits, lowest branch first:
 *   1. Merge the newest origin/<branch> into its committed work, in a temporary
 *      checkout with its own copy of node_modules. The branch's own checkout, and
 *      the uncommitted files in it, are not touched.
 *   2. Run validate:push there. It takes the machine-wide lock of heavy-check.mjs.
 *   3. Send exactly the commit that passed. acappella is pushed; when origin moved
 *      during the run, step 1 starts over. main and rc have a merge queue, so the
 *      commit goes there through a PR and the queue tests the final merge.
 *   4. On a failure, send nothing. Run only the failing test files on the older
 *      commits to find the one that broke them, and tell the agent that wrote it.
 *
 * Exit codes: 0 every branch landed or had nothing to land, 1 a branch did not
 * land, 2 misuse, or a lander or a cascade is already running.
 *
 * The switch is the Cue pipeline "Lander": `maestro-cli cue resume Lander` and
 * `maestro-cli cue suspend Lander`.
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	LAND_LOCK,
	releaseCascadeLock,
	runningCascadePid,
	takeCascadeLock,
} from './lib/cascade-lock.mjs';
import { agentsIn } from './lib/checkout-agents.mjs';
import {
	FOREIGN_COMMITS,
	LANDINGS,
	authorTab,
	backupRef,
	failedTestFiles,
	firstFailing,
	fixRequest,
	higherBranches,
	namedFiles,
	stalePackages,
} from './lib/land-plan.mjs';
import { signalTree } from './lib/process-tree.mjs';
import { passesDir } from './lib/push-pass.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The repository to land. The tests point it at one of their own. */
const REPO = process.env.MAESTRO_LAND_REPO || ROOT;
const CLI =
	process.env.MAESTRO_CLI || '/Applications/Maestro.app/Contents/Resources/maestro-cli.js';
const TEMP_PREFIX = 'maestro-land-';
/** How often to start over because origin moved. After that the next landing takes it. */
const MAX_ATTEMPTS = 3;
const LAND_PREFIX = 'land/';
const POLL_MS = Number(process.env.MAESTRO_LAND_POLL_MS) || 30_000;
const CI_TIMEOUT_MS = 90 * 60 * 1000;
/** The queue gives CI an hour per group, and a failed group is tested again. */
const QUEUE_TIMEOUT_MS = 2 * 60 * 60 * 1000;

const USAGE = 'Usage: node scripts/land.mjs [--branch <name>]... [--dry-run] | --tick';

const log = (line) => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${line}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Why a branch did not land. `fix` holds what its author needs, when there is one. */
class NotLanded extends Error {
	constructor(message, fix = null) {
		super(message);
		this.fix = fix;
	}
}

function exec(cmd, args, cwd = REPO) {
	return execFileSync(cmd, args, {
		cwd,
		encoding: 'utf-8',
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 64 * 1024 * 1024,
	}).trim();
}
const git = (cwd, ...args) => exec('git', args, cwd);
const gh = (...args) => exec('gh', args);
const cli = (...args) => exec(process.execPath, [CLI, ...args]);
const firstLine = (error) => (error.stderr || error.message).trim().split('\n')[0];

const succeeds = (action) => {
	try {
		action();
		return true;
	} catch {
		return false;
	}
};

const count = (...revisions) => Number(git(REPO, 'rev-list', '--count', ...revisions));
const lines = (text) => text.split('\n').filter(Boolean);
const fetchOrigin = () =>
	git(REPO, 'fetch', '--quiet', 'origin', ...LANDINGS.map(({ branch }) => branch));
const unpushed = (branch) => count(`origin/${branch}..${branch}`);

// ---- What a failed landing leaves behind for the next one ----

const stateFile = (branch) => path.join(passesDir(), `land-${branch}.json`);
/** The commit that passed here and went to a PR, until that PR is done. */
const testedFile = (branch) => path.join(passesDir(), `land-${branch}-tested.json`);
const logFile = (branch) => path.join(passesDir(), `land-${branch}.log`);

function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf-8'));
	} catch (error) {
		if (error.code === 'ENOENT') return null;
		throw error;
	}
}
const readFailure = (branch) => readJson(stateFile(branch));
const writeFailure = (branch, failure) =>
	fs.writeFileSync(stateFile(branch), `${JSON.stringify(failure)}\n`);

// ---- Long commands: async, so a signal can stop them and the checkout still goes away ----

let child = null;
let stopped = null;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
	process.on(signal, () => {
		stopped = signal;
		if (child) signalTree(child, signal);
	});
}

/** Run a command, append its output to the branch's log, and return the exit code and output. */
function run(command, args, { cwd, branch }) {
	if (stopped) throw new NotLanded(`stopped by ${stopped}`);
	return new Promise((resolve, reject) => {
		const file = fs.createWriteStream(logFile(branch), { flags: 'a' });
		file.write(`\n$ ${[command, ...args].join(' ')}\n`);
		child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '';
		const take = (chunk) => {
			output += chunk;
			file.write(chunk);
		};
		child.stdout.setEncoding('utf-8').on('data', take);
		child.stderr.setEncoding('utf-8').on('data', take);
		child.once('error', reject);
		child.once('close', (code) => {
			child = null;
			file.end();
			if (stopped) reject(new NotLanded(`stopped by ${stopped}`));
			else resolve({ code, output });
		});
	});
}

// ---- The temporary checkout ----

function worktrees() {
	return git(REPO, 'worktree', 'list', '--porcelain')
		.split('\n\n')
		.map((block) => ({
			dir: block.match(/^worktree (.+)$/m)?.[1],
			branch: block.match(/^branch refs\/heads\/(.+)$/m)?.[1],
		}))
		.filter(({ dir }) => dir);
}

const checkoutOf = (branch) => worktrees().find((tree) => tree.branch === branch)?.dir ?? null;

function removeCheckout(dir) {
	succeeds(() => git(REPO, 'worktree', 'remove', '--force', dir));
	fs.rmSync(path.dirname(dir), { recursive: true, force: true });
	git(REPO, 'worktree', 'prune');
}

/** A lander that was killed could not clean up. Only one runs at a time, so these are dead. */
function removeLeftovers() {
	for (const { dir } of worktrees()) {
		const parent = path.dirname(dir);
		if (path.basename(dir) === 'checkout' && path.basename(parent).startsWith(TEMP_PREFIX)) {
			removeCheckout(dir);
		}
	}
}

function makeCheckout(branch) {
	const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX)), 'checkout');
	git(REPO, 'worktree', 'add', '--quiet', '--detach', dir, branch);
	return dir;
}

/**
 * Give the checkout its own packages: a copy of the branch's installed ones,
 * brought up to the lockfile being tested. A copy, because the shared install may
 * lag its lockfile, and a link to it fails the acappella suite. On APFS the copy
 * takes no space.
 */
async function installPackages(branch, dir) {
	const target = path.join(dir, 'node_modules');
	if (!fs.existsSync(target)) {
		const source = path.join(checkoutOf(branch) ?? REPO, 'node_modules');
		exec('cp', [process.platform === 'darwin' ? '-cR' : '-a', source, target]);
	}
	const stale = () =>
		stalePackages(
			readJson(path.join(dir, 'package-lock.json')),
			readJson(path.join(target, '.package-lock.json')) ?? {}
		);
	const before = stale();
	if (before.length === 0) return;
	log(`${branch}: updating ${before.length} package(s) to match the lockfile`);
	const flags = ['--no-save', '--prefer-offline', '--no-audit', '--no-fund'];
	await run('npm', ['install', ...flags, '--engine-strict=false'], { cwd: dir, branch });
	const after = stale();
	if (after.length > 0) {
		throw new NotLanded(`npm install left ${after.length} package(s) unlike the lockfile`);
	}
}

/**
 * Check out `commit` with origin/<branch> merged into it and return the result, or
 * null when they conflict. A commit that already has origin is tested as it is.
 */
function mergeOrigin(branch, dir, commit, base) {
	git(dir, 'checkout', '--quiet', '--force', '--detach', commit);
	const message = `Merge origin/${branch} into ${branch}`;
	// The hooks are for people's commits and pushes. This commit is about to get the full check.
	if (!succeeds(() => git(dir, 'merge', '--quiet', '--no-verify', '-m', message, base))) {
		succeeds(() => git(dir, 'merge', '--abort'));
		return null;
	}
	return git(dir, 'rev-parse', 'HEAD');
}

// ---- Checking ----

const validate = (branch, dir) => run('npm', ['run', 'validate:push'], { cwd: dir, branch });

/** The pre-push hook's own preflight, on the branches that have it: stalled file events fail many suites. */
async function assertFileEvents(branch, dir) {
	const script = path.join(dir, 'scripts', 'check-fsevents-latency.mjs');
	if (!fs.existsSync(script)) return;
	const { code } = await run(process.execPath, [script], { cwd: dir, branch });
	if (code !== 0) throw new NotLanded('macOS delivers file events too slowly to test now');
}

/** Whether any of these test files fails in the checkout as it is. Missing files cannot. */
async function filesFail(branch, dir, files) {
	const here = files.filter((file) => fs.existsSync(path.join(dir, file)));
	if (here.length === 0) return false;
	const { code } = await run('npm', ['run', 'test', '--', ...here], { cwd: dir, branch });
	return code !== 0;
}

/** Oldest first. A merge counts as one step, the way it was made. */
const localCommits = (base, tip) =>
	lines(git(REPO, 'rev-list', '--first-parent', '--reverse', `${base}..${tip}`));

/** Find what broke a failed check. Always throws; the error says what was found. */
async function diagnose(landing, checkout, { tip, base, output }) {
	const { branch } = landing;
	const commits = localCommits(base, tip);
	const files = failedTestFiles(output);

	if (files.length === 0) {
		const changed = lines(git(REPO, 'diff', '--name-only', `${base}...${tip}`));
		const named = namedFiles(output, changed);
		const touching = commits.filter((sha) =>
			lines(git(REPO, 'diff', '--name-only', `${sha}^1`, sha)).some((file) => named.includes(file))
		);
		const suspects = touching.length > 0 ? touching : commits;
		const reason = 'the check failed outside the test files (Prettier, types, ESLint or a crash)';
		throw new NotLanded(reason, { commits: suspects, files: named });
	}

	log(`${branch}: ${files.length} test file(s) failed, looking for the commit`);
	// Each commit is run with its own packages: one of them may be what broke the test.
	git(checkout, 'checkout', '--quiet', '--force', '--detach', base);
	await installPackages(branch, checkout);
	if (await filesFail(branch, checkout, files)) {
		const reason = `origin/${branch} fails these tests on its own, without the unpushed commits`;
		throw new NotLanded(reason, { commits: [], files, tests: files });
	}
	const culprit = await firstFailing(commits, async (sha) => {
		// One that conflicts on its own cannot be run. A later commit resolved it, so look there.
		if (!mergeOrigin(branch, checkout, sha, base)) return false;
		await installPackages(branch, checkout);
		return filesFail(branch, checkout, files);
	});
	throw new NotLanded('tests fail', { commits: [culprit], files, tests: files });
}

/** Run the full check on HEAD of the checkout. Returns when it passed, throws when it did not. */
async function check(landing, checkout, { tip, base }) {
	const { branch } = landing;
	await assertFileEvents(branch, checkout);
	const first = await validate(branch, checkout);
	if (first.code === 0) return;
	const files = failedTestFiles(first.output);
	let { output } = first;
	if (files.length > 0 && !(await filesFail(branch, checkout, files))) {
		// It passes alone, so no commit can be named. Only another full pass may land it.
		log(`${branch}: ${files.join(', ')} failed in the full run and passed alone; checking again`);
		const second = await validate(branch, checkout);
		if (second.code === 0) return;
		const again = failedTestFiles(second.output);
		if (again.length > 0 && !(await filesFail(branch, checkout, again))) {
			const names = [...new Set([...files, ...again])].join(', ');
			throw new NotLanded(`flaky tests failed two full runs and passed alone: ${names}`);
		}
		({ output } = second);
	}
	await diagnose(landing, checkout, { tip, base, output });
}

// ---- Sending what passed ----

/**
 * Ask the branch's own pre-push hook, without sending anything. It refuses commits
 * that do not belong on the branch, and it runs the full check again unless this
 * exact commit has a recorded pass.
 */
async function askHook(branch, dir, commit) {
	const args = ['push', '--dry-run', 'origin', `${commit}:refs/heads/${branch}`];
	const { code, output } = await run('git', args, { cwd: dir, branch });
	return { ok: code === 0, output };
}

/** Push the tested commit to `target`. False when origin moved, which git reports as a rejection. */
async function push(branch, dir, commit, target = branch) {
	const args = ['push', 'origin', `${commit}:refs/heads/${target}`];
	const { code, output } = await run('git', args, { cwd: dir, branch });
	if (code === 0) return true;
	if (/\[(remote )?rejected\]/.test(output)) return false;
	throw new NotLanded(`git push failed: ${lines(output).at(-1)}`);
}

const landHead = (branch, commit) => `${LAND_PREFIX}${branch}-${commit.slice(0, 10)}`;

function openPr(branch, commit, commits) {
	const head = landHead(branch, commit);
	const body = [
		'Opened by `scripts/land.mjs`. The head commit passed the full `validate:push`.',
		'',
		...commits.map((sha) => `- ${sha}`),
	].join('\n');
	const title = `Land ${branch}: ${commits.length} commit(s)`;
	const url = gh(
		...['pr', 'create', '--base', branch, '--head', head, '--title', title, '--body', body]
	);
	return { head, url, number: url.match(/\/(\d+)\s*$/)[1] };
}

const PR_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) {
			state
			isInMergeQueue
			commits(last: 1) { nodes { commit { checkSuites(last: 50) { nodes { checkRuns(first: 50, filterBy: { checkName: "CI passed" }) { nodes { status conclusion } } } } } } }
		}
	}
}`;

function readPr(number) {
	const vars = ['-F', 'owner={owner}', '-F', 'repo={repo}', '-F', `number=${number}`];
	const { data } = JSON.parse(gh('api', 'graphql', ...vars, '-f', `query=${PR_QUERY}`));
	const { state, isInMergeQueue, commits } = data.repository.pullRequest;
	const runs = commits.nodes[0].commit.checkSuites.nodes.flatMap((suite) => suite.checkRuns.nodes);
	return { state, isInMergeQueue, ci: runs.at(-1)?.conclusion ?? null };
}

async function pollPr(number, timeoutMs, done) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (stopped) throw new NotLanded(`stopped by ${stopped}`);
		const pr = readPr(number);
		if (done(pr) || Date.now() >= deadline) return pr;
		await sleep(POLL_MS);
	}
}

/** Take a tested commit through CI and the merge queue. */
async function landThroughQueue({ branch, commit, commits, pr }) {
	log(`${branch}: ${pr.url} waits for CI`);
	const fail = (reason) => {
		fs.rmSync(testedFile(branch), { force: true });
		succeeds(() =>
			gh('pr', 'close', pr.number, '--delete-branch', '--comment', `Not landed: ${reason}.`)
		);
		throw new NotLanded(reason, { commits, files: [], pr: pr.url });
	};
	const { ci, state, isInMergeQueue } = await pollPr(
		pr.number,
		CI_TIMEOUT_MS,
		(now) => now.ci !== null || now.state !== 'OPEN'
	);
	// A lander that was stopped may have queued it already.
	if (state === 'OPEN' && !isInMergeQueue) {
		// Neither of these says anything about the commit. The PR stays, and the next run follows it.
		if (!ci) throw new NotLanded(`CI did not finish on ${pr.url}`);
		if (ci !== 'SUCCESS') fail('it passed on this Mac and failed in CI');
		const mergeArgs = [path.join(ROOT, 'scripts', 'merge-pr.mjs'), pr.number, commit];
		if (!succeeds(() => exec(process.execPath, mergeArgs))) {
			throw new NotLanded(`GitHub did not queue ${pr.url}`);
		}
	}
	log(`${branch}: ${pr.url} is in the merge queue`);
	// A PR leaves the queue a moment before it reads as merged, so ask twice.
	const left = (now) => now.state !== 'OPEN' || !now.isInMergeQueue;
	await sleep(POLL_MS);
	await pollPr(pr.number, QUEUE_TIMEOUT_MS, left);
	await sleep(POLL_MS);
	if (readPr(pr.number).state !== 'MERGED') fail('the merge queue dropped it');
	fs.rmSync(testedFile(branch), { force: true });
	succeeds(() => gh('api', '-X', 'DELETE', `repos/{owner}/{repo}/git/refs/heads/${pr.head}`));
}

/**
 * Where backups go. origin is public, like the branches these commits are headed
 * for. `git config maestro.backupRemote <remote>` sends them somewhere else.
 */
function backupRemote() {
	try {
		return git(REPO, 'config', '--get', 'maestro.backupRemote');
	} catch {
		return 'origin';
	}
}

/** After a landing: bring the checkout up to origin, unless that would touch uncommitted work. */
function settle(branch) {
	fs.rmSync(stateFile(branch), { force: true });
	fetchOrigin();
	const cwd = checkoutOf(branch);
	if (cwd && !succeeds(() => git(cwd, 'merge', '--quiet', '--ff-only', `origin/${branch}`))) {
		log(`${branch}: left the checkout where it is`);
	}
	if (unpushed(branch) === 0) {
		succeeds(() =>
			git(REPO, 'push', '--quiet', '--no-verify', backupRemote(), `:${backupRef(branch)}`)
		);
	}
}

// ---- One branch ----

/**
 * An open PR into the branch that already holds all of its unpushed commits. Only
 * one from this repository counts: anyone can open one from a fork, on top of
 * commits they read here, under any branch name.
 */
function prWith(branch, tip) {
	const fields = 'number,url,headRefName,headRefOid,isCrossRepository';
	const open = JSON.parse(
		gh('pr', 'list', '--base', branch, '--state', 'open', '--limit', '100', '--json', fields)
	);
	return open.find(
		({ headRefOid, isCrossRepository }) =>
			!isCrossRepository &&
			succeeds(() => git(REPO, 'merge-base', '--is-ancestor', tip, headRefOid))
	);
}

/**
 * The rules of the pre-push hook on what a branch may carry, before the long check.
 * The hook applies them again, but only to a push that still fits on origin.
 */
function assertBelongs(branch, tip, base) {
	const { version } = JSON.parse(git(REPO, 'show', `${tip}:package.json`));
	if (branch === 'main' && /-rc/i.test(version)) {
		throw new NotLanded(`its version is ${version}, and main never carries a release candidate`);
	}
	for (const higher of higherBranches(branch)) {
		const foreign = count(tip, `^${base}`) - count(tip, `^${base}`, `^origin/${higher}`);
		if (foreign >= FOREIGN_COMMITS) {
			throw new NotLanded(
				`${foreign} of its unpushed commits are already on ${higher}, which may not merge into ${branch}`
			);
		}
	}
}

/**
 * Check a branch and send what passed. Returns what happened in words, or the open
 * PR to follow for a branch with a queue.
 */
async function landBranch(landing, { dryRun }) {
	const { branch } = landing;
	let checkout = null;
	try {
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			fetchOrigin();
			const tip = git(REPO, 'rev-parse', `refs/heads/${branch}`);
			const base = git(REPO, 'rev-parse', `origin/${branch}`);
			Object.assign(landing, { tip, base });
			const commits = localCommits(base, tip);
			if (commits.length === 0) return { result: 'nothing to land' };
			const failure = readFailure(branch);
			// Only a new commit cures what a commit broke. What origin broke, origin may have fixed.
			if (failure?.tip === tip && (failure.blamed || failure.base === base)) {
				throw new NotLanded(`still waits for a fix: ${failure.reason}`);
			}
			const open = landing.queue && prWith(branch, tip);
			if (open) {
				// A lander that was stopped may have left it. Follow it only when the record made
				// here says this commit was tested, never because of what GitHub says about it.
				const commit = open.headRefOid;
				if (!dryRun && readJson(testedFile(branch))?.commit === commit) {
					const pr = { head: open.headRefName, url: open.url, number: String(open.number) };
					return { pr: { branch, commit, commits, pr }, what: commit.slice(0, 10) };
				}
				return { result: `nothing to do: PR #${open.number} already has its commits` };
			}
			assertBelongs(branch, tip, base);

			checkout ??= makeCheckout(branch);
			const commit = mergeOrigin(branch, checkout, tip, base);
			if (!commit) {
				throw new NotLanded(`it conflicts with origin/${branch}`, { commits, files: [] });
			}
			await installPackages(branch, checkout);
			if (failure?.tests.length > 0 && (await filesFail(branch, checkout, failure.tests))) {
				if (!dryRun) writeFailure(branch, { ...failure, tip, base });
				throw new NotLanded(`still waits for a fix: ${failure.reason}`);
			}
			// The author of the last failure reads this log, so it stays until there is a new result.
			fs.rmSync(logFile(branch), { force: true });
			log(
				`${branch}: checking ${commit.slice(0, 10)}, ${commits.length} commit(s) on ${base.slice(0, 10)}`
			);
			await check(landing, checkout, { tip, base });

			fetchOrigin();
			const moved = git(REPO, 'rev-parse', `origin/${branch}`) !== base;
			if (moved && !landing.queue) {
				log(`${branch}: origin moved during the check, starting over`);
				continue;
			}
			// Git skips the hook for a push that no longer fits. assertBelongs already ran, and
			// the queue tests this commit on the new base.
			const hook = moved ? { ok: true } : await askHook(branch, checkout, commit);
			if (!hook.ok) throw new NotLanded(`the pre-push hook refused it, see ${logFile(branch)}`);
			const what = `${commits.length} commit(s) as ${commit.slice(0, 10)}`;
			if (dryRun) {
				return { result: `passed; would ${landing.queue ? 'queue' : 'push'} ${what}` };
			}
			if (landing.queue) {
				const head = landHead(branch, commit);
				// Before the first remote step, so a stop after it leaves a PR that can be followed.
				fs.writeFileSync(testedFile(branch), `${JSON.stringify({ commit })}\n`);
				if (!(await push(branch, checkout, commit, head))) {
					throw new NotLanded(`could not push ${head}`);
				}
				return { pr: { branch, commit, commits, pr: openPr(branch, commit, commits) }, what };
			}
			if (await push(branch, checkout, commit)) {
				settle(branch);
				return { result: `pushed ${what}` };
			}
			log(`${branch}: origin moved before the push, starting over`);
		}
		throw new NotLanded(`origin/${branch} moved during ${MAX_ATTEMPTS} checks`);
	} finally {
		if (checkout) removeCheckout(checkout);
	}
}

/** The tab that made a commit, or null. An older app has no `search` verb, and then nobody knows. */
function findAuthor(sha, agents) {
	try {
		const { hits } = JSON.parse(cli('search', 'search', sha.slice(0, 10), '--json'));
		const checkouts = worktrees().map(({ dir }) => dir);
		return authorTab(hits, agents, checkouts);
	} catch (error) {
		log(`could not look up who wrote ${sha.slice(0, 10)}: ${firstLine(error)}`);
		return null;
	}
}

/** Give a failure to the agent that wrote the commit, or to the branch's own agent. */
function sendFix({ branch }, error) {
	const cwd = checkoutOf(branch);
	const agents = JSON.parse(cli('list', 'agents', '--json'));
	const { commits, files, pr } = error.fix;
	const request = { branch, cwd, commits, files, reason: error.message, log: logFile(branch), pr };
	const message = fixRequest(request);
	const tab = commits.length === 1 && findAuthor(commits[0], agents);
	if (tab) {
		cli('dispatch', tab.agentId, message, '--tab', tab.tabId, '--queue', '--background');
		return `sent to tab ${tab.tabId}`;
	}
	const [runner] = agentsIn(cwd, agents).runners;
	if (!runner) return 'found no agent to send it to';
	cli('dispatch', runner.id, message, '--new-tab', '--background');
	return `sent to ${runner.name}`;
}

function toast(message) {
	const [runner] = agentsIn(REPO, JSON.parse(cli('list', 'agents', '--json'))).runners;
	const target = runner ? ['--agent', runner.id] : [];
	cli('notify', 'toast', 'Lander', message, '--color', 'red', '--dismissible', ...target);
}

/** Record a failure, so the same commits are not checked again, and get it fixed. */
function reportFailure(landing, error, dryRun) {
	const { branch, tip, base } = landing;
	const fix = error.fix;
	const culprit = fix?.commits.map((sha) => sha.slice(0, 10)).join(', ');
	let result = `NOT landed: ${error.message}${culprit ? ` (${culprit})` : ''}`;
	if (dryRun) return result;
	try {
		if (fix) {
			result += `; ${sendFix(landing, error)}`;
			// Only what a new commit can cure waits for one, and only once somebody was told.
			const blamed = fix.commits.length > 0;
			writeFailure(branch, { tip, base, blamed, reason: error.message, tests: fix.tests ?? [] });
		}
		toast(`${branch}: ${result}`);
	} catch (problem) {
		result += `; could not report it: ${firstLine(problem)}`;
	}
	return result;
}

async function attempt(landing, dryRun, action) {
	try {
		return await action();
	} catch (error) {
		if (!(error instanceof NotLanded)) console.error(error);
		return { result: reportFailure(landing, error, dryRun), blocked: true };
	}
}

/** Check the branches one after another, then follow the PRs: waiting for CI costs this Mac nothing. */
async function land(landings, { dryRun }) {
	const outcomes = [];
	for (const landing of landings) {
		if (stopped) break;
		const outcome = await attempt(landing, dryRun, () => landBranch(landing, { dryRun }));
		outcomes.push({ landing, ...outcome });
	}
	for (const outcome of outcomes.filter(({ pr }) => pr)) {
		const { landing, pr, what } = outcome;
		const followed = await attempt(landing, dryRun, async () => {
			await landThroughQueue(pr);
			settle(landing.branch);
			return { result: `landed ${what} through ${pr.pr.url}` };
		});
		Object.assign(outcome, followed);
	}
	for (const { landing, result } of outcomes) log(`${landing.branch}: ${result}`);
	return outcomes.some(({ blocked }) => blocked) || stopped ? 1 : 0;
}

// ---- Between landings ----

/**
 * Copy unpushed commits to refs/backup on the backup remote. `--no-verify` is right only
 * here: the hook guards branches, and this ref is not one. The `+` allows a
 * rewritten branch to replace its own backup.
 */
function backUp({ branch }) {
	if (unpushed(branch) === 0) return;
	const refspec = `+refs/heads/${branch}:${backupRef(branch)}`;
	git(REPO, 'push', '--quiet', '--no-verify', backupRemote(), refspec);
	log(`${branch}: backed up ${unpushed(branch)} commit(s) to ${backupRef(branch)}`);
}

async function tick() {
	fetchOrigin();
	let code = 0;
	for (const landing of LANDINGS) {
		try {
			backUp(landing);
		} catch (error) {
			log(`${landing.branch}: could not back up: ${firstLine(error)}`);
			code = 1;
		}
	}
	const retry = LANDINGS.filter(({ branch }) => {
		const failure = readFailure(branch);
		return failure && failure.tip !== git(REPO, 'rev-parse', `refs/heads/${branch}`);
	});
	return Math.max(code, await land(retry, { dryRun: false }));
}

function parseArgs(args) {
	const options = { branches: [], dryRun: false, tick: false };
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--dry-run') options.dryRun = true;
		else if (args[i] === '--tick') options.tick = true;
		else if (args[i] === '--branch' && LANDINGS.some(({ branch }) => branch === args[i + 1])) {
			options.branches.push(args[++i]);
		} else return null;
	}
	return options.tick && args.length > 1 ? null : options;
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	if (!options) {
		console.error(USAGE);
		return 2;
	}
	fs.mkdirSync(passesDir(), { recursive: true });
	const holder = takeCascadeLock(LAND_LOCK);
	if (holder) {
		console.log(`A lander is already running (pid ${holder}).`);
		return options.tick ? 0 : 2;
	}
	try {
		const cascade = runningCascadePid();
		if (cascade) {
			console.log(`A cascade is running (pid ${cascade}); it pushes these branches itself.`);
			return options.tick ? 0 : 2;
		}
		removeLeftovers();
		if (options.tick) return await tick();
		const chosen = LANDINGS.filter(
			({ branch }) => options.branches.length === 0 || options.branches.includes(branch)
		);
		return await land(chosen, options);
	} finally {
		releaseCascadeLock(LAND_LOCK);
	}
}

process.exitCode = await main();
