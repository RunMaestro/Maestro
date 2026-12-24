#!/usr/bin/env node
/**
 * Move everything outstanding down the branches, then build the last one. The
 * branches and their order are STAGES in lib/cascade-plan.mjs.
 *
 * Usage:
 *   node scripts/cascade.mjs [--dry-run]
 *
 * Each stage waits for the branch's agent to go idle, opens one tab in it, and
 * sends the maintainer's own slash commands there (/commit, the sync command,
 * /maestro-build). Between the commit and the sync, main and rc also take their
 * recent pull requests: the agent reviews the ones that lib/cascade-prs.mjs lets
 * through and merges those it approves. This script decides only what to send
 * and whether it worked.
 *
 * Exit codes:
 *   0  every branch is committed, pushed and synced, and the build is fresh
 *   1  a stage stopped; nothing after it ran
 *   2  misconfigured, or another cascade is running
 *
 * Why it is written this way
 * -------------------------
 *   - Git decides whether a stage passed, never the agent's reply. A queue of
 *     slash commands runs the next one even when the last one failed.
 *   - Every stage first checks what is still needed, so running it again after a
 *     failure resumes at the stage that stopped.
 *   - A stage starts when every agent in the checkout is idle, so existing work
 *     gets finished.
 *     After that it waits only for its own tab: the maintainer keeps working in
 *     other tabs, and waiting for those too would never end.
 *   - The source commit is pinned when a stage starts. A push to main during the
 *     rc sync would otherwise fail a sync that did its job.
 *   - A PR that the agent does not merge never stops the cascade. Holding one is
 *     a normal answer, and the final toast reports it.
 *   - An idle agent may have left a push running. The pre-push hook runs the full
 *     test suite, which outlives an agent's command timeout, so the push often
 *     goes to the background and the turn ends first. So a stage waits for any
 *     running push of this repository before it reads git.
 *   - It runs for as long as the agents do, so Cue owns the process. An agent
 *     turn must not hold it: that tab would be busy until the end, and the wait
 *     for its own agent to go idle could never finish. An agent that watches the
 *     cascade from main's own tabs has the same problem until main is done.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	COMMAND_TURN,
	STAGES,
	behindNote,
	commitProblem,
	leftoverNote,
	needsCommit,
	needsSync,
	planStage,
	pushPids,
	syncProblem,
	unpushedProblem,
} from './lib/cascade-plan.mjs';
import { PR_FIELDS, prNote, recentPrSearch, reviewPrompt, triagePrs } from './lib/cascade-prs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WAIT_SCRIPT = path.join(ROOT, 'scripts', 'wait-for-agent.mjs');
const CLI =
	process.env.MAESTRO_CLI || '/Applications/Maestro.app/Contents/Resources/maestro-cli.js';
const LOCK = path.join(os.tmpdir(), 'maestro-cascade.lock');
const WAIT_TIMEOUT_SEC = 2 * 60 * 60;
const TAB_NAME = 'Cascade';
const TAB_VISIBLE_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 60 * 60 * 1000;
const MERGEABLE_TIMEOUT_MS = 60_000;

class Stop extends Error {
	constructor(message, { code = 1, agentId, tabId } = {}) {
		super(message);
		Object.assign(this, { code, agentId, tabId });
	}
}

const log = (line) => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${line}`);

function run(cmd, args, cwd = ROOT) {
	return execFileSync(cmd, args, {
		cwd,
		encoding: 'utf-8',
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 64 * 1024 * 1024,
	}).trim();
}
const cli = (...args) => run(process.execPath, [CLI, ...args]);
const git = (cwd, ...args) => run('git', args, cwd);
const gh = (...args) => run('gh', args);

function isAncestor(ancestor, ref) {
	const { status, stderr } = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, ref], {
		cwd: ROOT,
		encoding: 'utf-8',
	});
	if (status === 0 || status === 1) return status === 0;
	throw new Error(`git merge-base ${ancestor} ${ref} failed: ${stderr}`);
}

const fetchOrigin = () =>
	git(ROOT, 'fetch', '--quiet', 'origin', ...STAGES.map((stage) => stage.branch));

function checkoutOf(branch) {
	for (const block of git(ROOT, 'worktree', 'list', '--porcelain').split('\n\n')) {
		const lines = block.split('\n');
		if (lines.includes(`branch refs/heads/${branch}`)) return lines[0].replace(/^worktree /, '');
	}
	throw new Stop(`no checkout is on ${branch}`, { code: 2 });
}

/**
 * The agent that runs a checkout's stage, and any others that work there. The
 * runner is the Claude Code one, because COMMAND_TURN names Claude models.
 */
function agentsAt(cwd, agents) {
	const here = agents.filter((agent) => agent.cwd && path.resolve(agent.cwd) === cwd);
	const runners = here.filter((agent) => agent.toolType === 'claude-code');
	if (runners.length !== 1) {
		throw new Stop(`${runners.length} Claude Code agents work in ${cwd}, need exactly 1`, {
			code: 2,
		});
	}
	return { agent: runners[0], neighbors: here.filter((agent) => agent !== runners[0]) };
}

function readState({ branch, cwd }, sourceSha) {
	const status = git(cwd, 'status', '--porcelain').split('\n').filter(Boolean);
	return {
		hasChanges: status.length > 0,
		trackedDirty: status.some((line) => !line.startsWith('??')),
		head: git(cwd, 'rev-parse', 'HEAD'),
		ahead: Number(git(cwd, 'rev-list', '--count', `origin/${branch}..${branch}`)),
		behind: Number(git(cwd, 'rev-list', '--count', `${branch}..origin/${branch}`)),
		hasSource: sourceSha === null || isAncestor(sourceSha, `origin/${branch}`),
	};
}

/** Wait for the whole agent, or for one of its tabs. */
function waitForIdle(agent, tabId) {
	const { status } = spawnSync(
		process.execPath,
		[
			WAIT_SCRIPT,
			'--agent',
			agent.id,
			'--timeout',
			String(WAIT_TIMEOUT_SEC),
			'--cli',
			CLI,
			...(tabId ? ['--tab', tabId] : []),
		],
		{ stdio: 'inherit' }
	);
	if (status !== 0) {
		throw new Stop(`${agent.name} did not go idle`, { agentId: agent.id, tabId });
	}
}

/** A stopped cascade leaves its tab open to be read. The next one replaces it. */
function closeOldTabs(agent) {
	const { sessions } = JSON.parse(cli('session', 'list', '--json'));
	for (const tab of sessions) {
		if (tab.agentId === agent.id && tab.name === TAB_NAME && tab.state === 'idle') {
			cli('tab', 'close', tab.tabId, '--agent', agent.id);
		}
	}
}

/**
 * Open the stage's tab and name it. The tab verbs look a tab up in the saved
 * agent list, which trails the live app by a few seconds, so a new tab is "not
 * found" at first.
 */
function openTab(agent) {
	closeOldTabs(agent);
	const { tabId } = JSON.parse(cli('tab', 'new', '--agent', agent.id, '--background', '--json'));
	if (!tabId) throw new Stop(`could not open a tab in ${agent.name}`, { agentId: agent.id });
	const deadline = Date.now() + TAB_VISIBLE_TIMEOUT_MS;
	for (;;) {
		try {
			cli('tab', 'rename', tabId, TAB_NAME);
			return tabId;
		} catch (error) {
			if (!/Tab not found/.test(error.message) || Date.now() >= deadline) throw error;
			spawnSync('sleep', ['1']);
		}
	}
}

const commonGitDir = (cwd) => path.resolve(cwd, git(cwd, 'rev-parse', '--git-common-dir'));

/** Whether a `git push` from any checkout of this repository is still running. */
function isPushRunning() {
	const pids = pushPids(run('ps', ['-axo', 'pid=,command=']));
	return pids.some((pid) => {
		// Either call fails when the push ends in between, or runs outside a repository.
		try {
			const cwd = run('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn']).match(/^n(.+)$/m)?.[1];
			return cwd !== undefined && commonGitDir(cwd) === commonGitDir(ROOT);
		} catch {
			return false;
		}
	});
}

/** Until a running push ends, git cannot say whether a stage passed or what it still needs. */
function waitForPush(stage) {
	const deadline = Date.now() + PUSH_TIMEOUT_MS;
	for (let polls = 0; isPushRunning(); polls++) {
		if (polls === 0) log(`${stage.branch}: waiting for a running push`);
		if (Date.now() >= deadline) {
			throw new Stop('a push has run for over an hour', {
				agentId: stage.agent.id,
				tabId: stage.tabId,
			});
		}
		spawnSync('sleep', ['10']);
	}
	fetchOrigin();
}

/**
 * The branch's recent PRs, split into review and held. GitHub works out whether a
 * PR conflicts only when asked, and answers UNKNOWN until it has.
 */
function readPrs({ branch }) {
	const deadline = Date.now() + MERGEABLE_TIMEOUT_MS;
	const list = ['pr', 'list', '--base', branch, '--state', 'open', '--limit', '100'];
	const query = ['--search', recentPrSearch(Date.now()), '--json', PR_FIELDS.join(',')];
	let prs = JSON.parse(gh(...list, ...query));
	while (prs.some((pr) => pr.mergeable === 'UNKNOWN') && Date.now() < deadline) {
		spawnSync('sleep', ['5']);
		prs = JSON.parse(gh(...list, ...query));
	}
	const writers = gh(
		'api',
		'repos/{owner}/{repo}/collaborators',
		'--paginate',
		'--jq',
		'.[] | select(.permissions.push) | .login'
	).split('\n');
	return triagePrs(prs, writers);
}

const isMerged = (pr) =>
	gh('pr', 'view', String(pr.number), '--json', 'state', '--jq', '.state') === 'MERGED';

/** Have the agent review the branch's PRs and merge the good ones. Returns the report line. */
function takePrs(stage) {
	const { review, held } = readPrs(stage);
	if (review.length > 0) {
		sendCommand(stage, reviewPrompt(stage.branch, review), `review ${review.length} PR(s)`);
		waitForPush(stage);
	}
	const merged = review.filter(isMerged);
	const declined = review.filter((pr) => !merged.includes(pr));
	return prNote(stage.branch, { merged, declined, held });
}

/** Bring the checkout up to origin. Git refuses when that would touch uncommitted work. */
function pullDown({ branch, cwd }) {
	const { status, stderr } = spawnSync('git', ['merge', '--ff-only', `origin/${branch}`], {
		cwd,
		encoding: 'utf-8',
	});
	if (status !== 0) log(`${branch}: could not fast-forward the checkout: ${stderr.trim()}`);
}

/** Send one slash command or prompt and return when the agent has finished it. */
function sendCommand(stage, command, label = command) {
	const { agent } = stage;
	stage.tabId ??= openTab(agent);
	const { model = 'inherit', effort = 'inherit' } = COMMAND_TURN[command] ?? {};
	cli('tab', 'model', stage.tabId, model);
	cli('tab', 'effort', stage.tabId, effort);
	log(`${stage.branch}: ${label}`);
	cli('dispatch', agent.id, command, '--tab', stage.tabId, '--background');
	waitForIdle(agent, stage.tabId);
}

function assertFreshBuild(stage, startedAt) {
	const { name, version } = JSON.parse(
		fs.readFileSync(path.join(stage.cwd, 'package.json'), 'utf-8')
	);
	const zip = path.join(stage.cwd, 'release', `${name}-${version}-arm64-mac.zip`);
	const built = fs.statSync(zip, { throwIfNoEntry: false });
	if (!built || built.mtimeMs < startedAt) {
		throw new Stop(`the build left no new ${path.basename(zip)}`, {
			agentId: stage.agent.id,
			tabId: stage.tabId,
		});
	}
}

/** Run one stage. Returns the lines it adds to the final report. */
function runStage(stage) {
	const notes = [];
	const check = (problem) => {
		if (problem) throw new Stop(problem, { agentId: stage.agent.id, tabId: stage.tabId });
	};
	for (const agent of [...stage.neighbors, stage.agent]) waitForIdle(agent);
	waitForPush(stage);
	const sourceSha = stage.source && git(ROOT, 'rev-parse', `origin/${stage.source}`);

	const before = readState(stage, sourceSha);
	if (needsCommit(before)) {
		sendCommand(stage, '/commit');
		waitForPush(stage);
		check(commitProblem(stage, before, readState(stage, sourceSha)));
	}
	if (stage.takesPrs) {
		notes.push(takePrs(stage));
		pullDown(stage);
		const after = readState(stage, sourceSha);
		check(unpushedProblem(stage, after));
		notes.push(behindNote(stage, after));
	}
	if (needsSync(stage, readState(stage, sourceSha))) {
		sendCommand(stage, stage.sync);
		waitForPush(stage);
		check(syncProblem(stage, readState(stage, sourceSha)));
	}
	if (stage.build) {
		const startedAt = Date.now();
		sendCommand(stage, stage.build);
		assertFreshBuild(stage, startedAt);
	}
	log(`${stage.branch}: done`);
	return notes.filter(Boolean);
}

/** One cascade at a time. A lock left by a dead process is taken over. */
function takeLock() {
	try {
		fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
	} catch (error) {
		if (error.code !== 'EEXIST') throw error;
		const owner = Number(fs.readFileSync(LOCK, 'utf-8'));
		if (owner && spawnSync('kill', ['-0', String(owner)]).status === 0) {
			throw new Stop(`a cascade is already running (pid ${owner})`, { code: 2 });
		}
		fs.writeFileSync(LOCK, String(process.pid));
	}
	process.on('exit', () => fs.rmSync(LOCK, { force: true }));
}

function toast(title, message, color, { agentId, tabId } = {}) {
	const target = agentId ? ['--agent', agentId, ...(tabId ? ['--tab', tabId] : [])] : [];
	try {
		cli('notify', 'toast', title, message, '--color', color, '--dismissible', ...target);
	} catch (error) {
		console.error(`toast failed: ${error.message}`);
	}
}

function main() {
	const args = process.argv.slice(2);
	const dryRun = args.includes('--dry-run');
	if (args.some((arg) => arg !== '--dry-run')) {
		console.error('Usage: node scripts/cascade.mjs [--dry-run]');
		return 2;
	}
	let current = null;
	try {
		if (!dryRun) takeLock();
		const agents = JSON.parse(cli('list', 'agents', '--json'));
		const stages = STAGES.map((stage) => {
			const cwd = checkoutOf(stage.branch);
			return { ...stage, cwd, ...agentsAt(cwd, agents) };
		});
		if (dryRun) {
			fetchOrigin();
			for (const stage of stages) {
				const sourceSha = stage.source && git(ROOT, 'rev-parse', `origin/${stage.source}`);
				const plan = planStage(stage, readState(stage, sourceSha));
				console.log(`${stage.branch} (${stage.agent.name}): ${plan.join(', ') || 'nothing to do'}`);
				if (!stage.takesPrs) continue;
				const { review, held } = readPrs(stage);
				for (const pr of review) console.log(`  #${pr.number}: review`);
				for (const pr of held) console.log(`  #${pr.number}: held, ${pr.hold}`);
			}
			console.log('Later stages are read as of now. A new commit upstream adds a sync to them.');
			return 0;
		}
		const notes = [];
		for (const stage of stages) {
			current = stage.branch;
			notes.push(...runStage(stage));
		}
		notes.push(
			...stages.map((stage) => leftoverNote(stage, readState(stage, null))).filter(Boolean)
		);
		const summary = `${stages.map((stage) => stage.branch).join(', ')} are in step, and the build is fresh.`;
		toast('Cascade done', [summary, ...notes].join(' '), 'green');
		return 0;
	} catch (error) {
		const where = current ? `Cascade stopped at ${current}` : 'Cascade did not start';
		console.error(`${where}: ${error.message}`);
		if (!dryRun) toast(where, error.message, 'red', error);
		return error instanceof Stop ? error.code : 1;
	}
}

process.exitCode = main();
