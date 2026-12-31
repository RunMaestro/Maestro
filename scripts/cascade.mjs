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
 *     a normal answer, and the final report names it.
 *   - The report is an agent modal: live while the cascade runs, and brought up
 *     when it ends. A stopped cascade waits there for "Try again". Everything
 *     about it is optional: an app without `modal` gets the old toasts.
 *   - An idle agent may have left a push running. The pre-push hook runs the full
 *     test suite, which outlives an agent's command timeout, so the push often
 *     goes to the background and the turn ends first. So a stage waits for any
 *     running push of this repository before it reads git.
 *   - It runs for as long as the agents do, so Cue owns the process. An agent
 *     turn must not hold it: that tab would be busy until the end, and the wait
 *     for its own agent to go idle could never finish. An agent that watches the
 *     cascade from main's own tabs has the same problem until main is done.
 *   - A release kicked off while branches are out of step waits in
 *     lib/release-queue.mjs. A cascade that finishes starts it; one that is given
 *     up on drops it and says so, so it cannot start days later by surprise.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	LAND_LOCK,
	releaseCascadeLock,
	runningCascadePid,
	takeCascadeLock,
} from './lib/cascade-lock.mjs';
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
import {
	PR_FIELDS,
	recentPrSearch,
	reviewPrompt,
	settlePrs,
	triagePrs,
} from './lib/cascade-prs.mjs';
import { newRun, reportBlocks, runNotes } from './lib/cascade-report.mjs';
import { agentsIn } from './lib/checkout-agents.mjs';
import { kickoffArgs, takeQueuedRelease } from './lib/release-queue.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WAIT_SCRIPT = path.join(ROOT, 'scripts', 'wait-for-agent.mjs');
const CLI =
	process.env.MAESTRO_CLI || '/Applications/Maestro.app/Contents/Resources/maestro-cli.js';
const WAIT_TIMEOUT_SEC = 2 * 60 * 60;
const TAB_NAME = 'Cascade';
const TAB_VISIBLE_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 60 * 60 * 1000;
const MERGEABLE_TIMEOUT_MS = 60_000;
/** The queue gives CI an hour per group of PRs, and a failed group is tested again. */
const QUEUE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const MODAL_ID = 'cascade';
/** Cue holds a slot for as long as a stopped cascade waits for an answer. */
const RETRY_WAIT_MS = 30 * 60 * 1000;
/** The exit code of `modal result --wait` when --timeout passed. */
const TIMED_OUT = 5;

class Stop extends Error {
	constructor(message, { code = 1, agentId, tabId, holder } = {}) {
		super(message);
		Object.assign(this, { code, agentId, tabId, holder });
	}
}

/** The run this process reports on, and whether its live modal still takes updates. */
let run = null;
let liveModal = false;

const log = (line) => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${line}`);

function exec(cmd, args, cwd = ROOT) {
	return execFileSync(cmd, args, {
		cwd,
		encoding: 'utf-8',
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 64 * 1024 * 1024,
	}).trim();
}
const cli = (...args) => exec(process.execPath, [CLI, ...args]);
const git = (cwd, ...args) => exec('git', args, cwd);
const gh = (...args) => exec('gh', args);

const modalContent = () => ['--body', JSON.stringify(reportBlocks(run))];

/** Put the report on screen. False when this app cannot, so the caller falls back to a toast. */
function openModal(title, agentId, ...options) {
	try {
		// A modal the user still has open would only change in place. This one is news.
		spawnSync(process.execPath, [CLI, 'modal', 'close', MODAL_ID]);
		cli(
			'modal',
			'open',
			MODAL_ID,
			'--title',
			title,
			'--agent',
			agentId,
			...modalContent(),
			...options
		);
		return true;
	} catch (error) {
		// The message starts with the whole command, body included. stderr has the reason.
		log(`no report modal: ${(error.stderr || error.message).trim().split('\n')[0]}`);
		return false;
	}
}

/** Record what a stage is doing, and show it in the live modal if that is still open. */
function report(stage, changes) {
	Object.assign(stage.run, changes);
	if (!liveModal) return;
	try {
		cli('modal', 'update', MODAL_ID, ...modalContent());
	} catch {
		// The user closed it. The final report comes up on its own.
		liveModal = false;
	}
}

function addNote(stage, note) {
	if (note) stage.run.notes.push(note);
}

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
	const { runners, neighbors } = agentsIn(cwd, agents);
	if (runners.length !== 1) {
		throw new Stop(`${runners.length} Claude Code agents work in ${cwd}, need exactly 1`, {
			code: 2,
		});
	}
	return { agent: runners[0], neighbors };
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
	const pids = pushPids(exec('ps', ['-axo', 'pid=,command=']));
	return pids.some((pid) => {
		// Either call fails when the push ends in between, or runs outside a repository.
		try {
			const cwd = exec('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn']).match(/^n(.+)$/m)?.[1];
			return cwd !== undefined && commonGitDir(cwd) === commonGitDir(ROOT);
		} catch {
			return false;
		}
	});
}

/** A lander that started first may still land commits. A new one does not start during a cascade. */
function waitForLander(stage) {
	const deadline = Date.now() + WAIT_TIMEOUT_SEC * 1000;
	for (let pid; (pid = runningCascadePid(LAND_LOCK)); spawnSync('sleep', ['10'])) {
		report(stage, { activity: `Waiting for the lander (pid ${pid})` });
		if (Date.now() >= deadline) throw new Stop(`the lander (pid ${pid}) did not finish`);
	}
}

/** Until a running push ends, git cannot say whether a stage passed or what it still needs. */
function waitForPush(stage) {
	const deadline = Date.now() + PUSH_TIMEOUT_MS;
	for (let polls = 0; isPushRunning(); polls++) {
		if (polls === 0) {
			log(`${stage.branch}: waiting for a running push`);
			report(stage, { activity: 'Waiting for a running push' });
		}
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

/** Each PR's state and its place in the merge queue, by number. */
function prStates(prs) {
	const fields = `number state isInMergeQueue
		timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
			nodes { ... on RemovedFromMergeQueueEvent { createdAt } }
		}`;
	const query = `query($owner: String!, $repo: String!) {
		repository(owner: $owner, name: $repo) {
			${prs.map((pr) => `pr${pr.number}: pullRequest(number: ${pr.number}) { ${fields} }`).join('\n')}
		}
	}`;
	const vars = ['-F', 'owner={owner}', '-F', 'repo={repo}'];
	const { data } = JSON.parse(gh('api', 'graphql', ...vars, '-f', `query=${query}`));
	return new Map(
		Object.values(data.repository).map((pr) => [
			pr.number,
			{ ...pr, leftQueueAt: pr.timelineItems.nodes[0]?.createdAt },
		])
	);
}

/** Wait until the merge queue has merged or dropped every PR it holds. */
function waitForMergeQueue(stage, prs) {
	const deadline = Date.now() + QUEUE_TIMEOUT_MS;
	for (;;) {
		const states = prStates(prs);
		const queued = prs.filter((pr) => states.get(pr.number).isInMergeQueue);
		if (queued.length === 0 || Date.now() >= deadline) return states;
		const activity = `Waiting for the merge queue (${queued.map((pr) => `#${pr.number}`).join(', ')})`;
		log(`${stage.branch}: ${activity}`);
		report(stage, { activity });
		spawnSync('sleep', ['30']);
	}
}

/** Have the agent review the branch's PRs and merge the good ones. */
function takePrs(stage) {
	const { review, held } = readPrs(stage);
	let prs = { merged: [], declined: [], held };
	if (review.length > 0) {
		const since = Date.now();
		sendCommand(stage, reviewPrompt(stage.branch, review), `PR review (${review.length})`);
		prs = settlePrs(review, held, waitForMergeQueue(stage, review), since);
		waitForPush(stage);
	}
	report(stage, { prs: { ...prs, merged: [...stage.run.prs.merged, ...prs.merged] } });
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
	report(stage, { activity: `Running ${label}`, did: [...stage.run.did, label] });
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

function runStage(stage) {
	const check = (problem) => {
		if (problem) throw new Stop(problem, { agentId: stage.agent.id, tabId: stage.tabId });
	};
	report(stage, { status: 'active', startedAt: Date.now() });
	waitForLander(stage);
	for (const agent of [...stage.neighbors, stage.agent]) {
		report(stage, { activity: `Waiting for ${agent.name} to go idle` });
		waitForIdle(agent);
	}
	waitForPush(stage);
	const sourceSha = stage.source && git(ROOT, 'rev-parse', `origin/${stage.source}`);

	const before = readState(stage, sourceSha);
	if (needsCommit(before)) {
		sendCommand(stage, '/commit');
		waitForPush(stage);
		check(commitProblem(stage, before, readState(stage, sourceSha)));
	}
	if (stage.takesPrs) {
		takePrs(stage);
		pullDown(stage);
		const after = readState(stage, sourceSha);
		check(unpushedProblem(stage, after));
		addNote(stage, behindNote(stage, after));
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
	report(stage, { status: 'done', endedAt: Date.now() });
}

function toast(title, message, color, { agentId, tabId } = {}) {
	const target = agentId ? ['--agent', agentId, ...(tabId ? ['--tab', tabId] : [])] : [];
	try {
		cli('notify', 'toast', title, message, '--color', color, '--dismissible', ...target);
	} catch (error) {
		console.error(`toast failed: ${error.message}`);
	}
}

function findStages() {
	const agents = JSON.parse(cli('list', 'agents', '--json'));
	return STAGES.map((stage) => {
		const cwd = checkoutOf(stage.branch);
		return { ...stage, cwd, ...agentsAt(cwd, agents) };
	});
}

function printPlan() {
	const stages = findStages();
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
}

/** Run every stage and report the end. Throws when a stage stops. */
function runCascade() {
	const previous = run;
	run = null;
	const holder = takeCascadeLock();
	if (holder) throw new Stop(`a cascade is already running (pid ${holder})`, { code: 2, holder });
	const stages = findStages();
	run = newRun(
		stages.map((stage) => stage.branch),
		Date.now(),
		previous
	);
	stages.forEach((stage, i) => (stage.run = run.stages[i]));
	const owner = stages[0].agent.id;
	liveModal = openModal('Branch cascade', owner, '--action', 'close:Close:neutral', '--background');
	let current;
	try {
		for (current of stages) runStage(current);
		// An error here counts against the last stage, so it is still reported as a stop.
		for (const stage of stages) addNote(stage, leftoverNote(stage, readState(stage, null)));
	} catch (error) {
		run.problem = error.message.trim().replace(/\.$/, '');
		run.endedAt = Date.now();
		Object.assign(current.run, { status: 'error', endedAt: run.endedAt });
		// A Stop may already name another agent: the neighbor that did not go idle.
		error.agentId ??= current.agent.id;
		error.tabId ??= current.tabId;
		throw Object.assign(error, { owner });
	}
	run.endedAt = Date.now();
	if (!openModal('Cascade done', owner)) {
		const summary = `${stages.map((stage) => stage.branch).join(', ')} are in step, and the build is fresh.`;
		toast('Cascade done', [summary, ...runNotes(run)].join(' '), 'green');
	}
}

/**
 * Show why the cascade stopped and wait a while for "Try again". Opening the tab
 * keeps the offer: the report comes back as a notice, to click after the fix.
 */
function wantsRetry(title, { owner, agentId, tabId }) {
	const deadline = Date.now() + RETRY_WAIT_MS;
	const tab = tabId ? ['--action', 'tab:Open the tab:neutral'] : [];
	let background = [];
	for (;;) {
		const shown = openModal(title, owner, '--action', 'retry:Try again', ...tab, ...background);
		if (!shown) return null;
		const seconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
		const wait = ['modal', 'result', MODAL_ID, '--wait', '--timeout', String(seconds), '--json'];
		const { status, stdout } = spawnSync(process.execPath, [CLI, ...wait], { encoding: 'utf-8' });
		if (status === TIMED_OUT) {
			// Nobody listens to "Try again" from here on, so take the button away.
			const closeOnly = ['--action', 'close:Close:neutral'];
			spawnSync(process.execPath, [
				CLI,
				'modal',
				'update',
				MODAL_ID,
				...modalContent(),
				...closeOnly,
			]);
			return false;
		}
		if (status !== 0) return false;
		const { action } = JSON.parse(stdout);
		if (action !== 'tab') return action === 'retry';
		try {
			cli('focus-agent', agentId, '--tab', tabId);
		} catch (error) {
			log(`could not open the tab: ${error.message.split('\n')[0]}`);
		}
		background = ['--background'];
	}
}

/** Start the release that waited for this cascade, if there is one. */
function startQueuedRelease() {
	const queued = takeQueuedRelease(ROOT);
	if (!queued) return;
	const args = [path.join(ROOT, 'scripts', 'release.mjs'), ...kickoffArgs(queued)];
	log(`starting the queued release: ${args.slice(1).join(' ')}`);
	const { status, stdout, stderr } = spawnSync(process.execPath, args, {
		cwd: ROOT,
		encoding: 'utf-8',
	});
	console.log(stdout);
	if (status === 0) {
		toast('Release started', stdout.trim(), 'green');
	} else {
		console.error(stderr);
		toast('The queued release did not start', stderr.trim(), 'red');
	}
}

/** The branches never got in step, so the release that waited for them is off. */
function dropQueuedRelease() {
	if (!takeQueuedRelease(ROOT)) return;
	log('dropped the queued release');
	toast(
		'Queued release dropped',
		'The cascade did not finish. Run the release command again to queue it.',
		'orange'
	);
}

function main() {
	const args = process.argv.slice(2);
	const dryRun = args.includes('--dry-run');
	if (args.some((arg) => arg !== '--dry-run')) {
		console.error('Usage: node scripts/cascade.mjs [--dry-run]');
		return 2;
	}
	process.on('exit', () => releaseCascadeLock());
	for (;;) {
		try {
			if (dryRun) {
				printPlan();
				return 0;
			}
			runCascade();
			// Free the lock first: the release refuses to tag while a cascade holds it.
			releaseCascadeLock();
			startQueuedRelease();
			return 0;
		} catch (error) {
			const failed = run?.stages.find((stage) => stage.status === 'error');
			const where = failed ? `Cascade stopped at ${failed.branch}` : 'Cascade did not start';
			console.error(`${where}: ${error.message}`);
			const code = error instanceof Stop ? error.code : 1;
			if (dryRun) return code;
			releaseCascadeLock();
			const retry = failed ? wantsRetry(where, error) : null;
			if (retry === null) toast(where, error.message, 'red', error);
			if (!retry) {
				// The cascade that is running still owes the queued release its start.
				if (!error.holder) dropQueuedRelease();
				return code;
			}
			log('trying again');
		}
	}
}

process.exitCode = main();
