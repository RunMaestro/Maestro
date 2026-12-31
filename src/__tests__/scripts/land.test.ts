/**
 * Runs the real scripts/land.mjs on a small repository with its own origin. Git,
 * npm, the worktrees and the pushes are real. Only `gh` and maestro-cli are
 * stand-ins, and the repository's checks are a script that runs its test files.
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const LAND = path.resolve('scripts/land.mjs');
const TIMEOUT = 60_000;

/** The repository's checks: every t/*.test.mjs, or the named ones, reported like vitest does. */
const CHECKS = `
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
const { TRACE, ON_CHECK } = process.env;
const named = process.argv.slice(2);
const files = named.length ? named : fs.readdirSync('t').map((name) => 't/' + name);
const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
fs.appendFileSync(TRACE, JSON.stringify({ head, named }) + '\\n');
if (!named.length && fs.existsSync(ON_CHECK)) {
	const script = fs.readFileSync(ON_CHECK, 'utf-8');
	fs.rmSync(ON_CHECK);
	execFileSync('sh', ['-c', script]);
}
let failed = 0;
for (const file of files) {
	if (spawnSync(process.execPath, [file]).status === 0) continue;
	failed = 1;
	console.log(' FAIL   node  ' + file + ' > breaks');
}
process.exit(failed);
`;

/** GitHub: one PR, CI with the answer in $CI_RESULT, and a queue that merges at once. */
const FAKE_GH = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
const { GH_LOG, GH_STATE, ORIGIN, CI_RESULT } = process.env;
fs.appendFileSync(GH_LOG, args.join(' ').split('\\n')[0] + '\\n');
const state = fs.existsSync(GH_STATE) ? JSON.parse(fs.readFileSync(GH_STATE)) : null;
const save = (next) => fs.writeFileSync(GH_STATE, JSON.stringify(next));
const flag = (name) => args[args.indexOf(name) + 1];
if (args[1] === 'list') console.log(JSON.stringify(state && state.state === 'OPEN' ? [state] : []));
else if (args[1] === 'create') {
	const headRefName = flag('--head');
	const headRefOid = execFileSync('git', ['-C', ORIGIN, 'rev-parse', headRefName], { encoding: 'utf-8' }).trim();
	const url = 'https://github.com/x/y/pull/7';
	save({ number: 7, url, headRefName, headRefOid, base: flag('--base'), state: 'OPEN' });
	console.log(url);
} else if (args[1] === 'close') save({ ...state, state: 'CLOSED' });
else if (args[1] === 'graphql') {
	const query = args.find((arg) => arg.startsWith('query='));
	if (query.includes('enqueuePullRequest') && (state.isInMergeQueue || process.env.QUEUE_DOWN)) process.exit(1);
	else if (query.includes('enqueuePullRequest')) {
		execFileSync('git', ['-C', ORIGIN, 'update-ref', 'refs/heads/' + state.base, state.headRefOid]);
		save({ ...state, state: 'MERGED' });
		console.log('{"data":{}}');
	} else {
		// The queue is done with a PR the second time somebody looks.
		if (state.seen && state.isInMergeQueue) {
			execFileSync('git', ['-C', ORIGIN, 'update-ref', 'refs/heads/' + state.base, state.headRefOid]);
			Object.assign(state, { state: 'MERGED', isInMergeQueue: false });
		}
		save({ ...state, seen: true });
		const checkRuns = { nodes: [{ status: 'COMPLETED', conclusion: CI_RESULT || null }] };
		const commit = { checkSuites: { nodes: [{ checkRuns }] } };
		const pullRequest = { id: 'PR', isMergeQueueEnabled: true, state: state.state, isInMergeQueue: Boolean(state.isInMergeQueue), commits: { nodes: [{ commit }] } };
		console.log(JSON.stringify({ data: { repository: { pullRequest } } }));
	}
}
`;

const FAKE_CLI = `
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CLI_LOG, JSON.stringify(args) + '\\n');
if (args[0] === process.env.CLI_REFUSES) {
	console.error("error: unknown command '" + args[0] + "'");
	process.exit(1);
}
if (args[0] === 'list') console.log(process.env.AGENTS);
if (args[0] === 'search') console.log(JSON.stringify({ hits: JSON.parse(process.env.HITS ?? '[]') }));
`;

let root: string;
const at = (...parts: string[]) => path.join(root, ...parts);

function git(cwd: string, ...args: string[]) {
	return execFileSync('git', args, {
		cwd,
		encoding: 'utf-8',
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();
}

const originHas = (ref: string) =>
	execFileSync('git', ['for-each-ref', '--format=%(objectname)', ref], {
		cwd: at('origin.git'),
		encoding: 'utf-8',
	}).trim();

function commit(cwd: string, files: Record<string, string>, subject: string) {
	for (const [name, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
		fs.writeFileSync(path.join(cwd, name), text);
	}
	git(cwd, 'add', '--', ...Object.keys(files));
	git(cwd, 'commit', '--quiet', '--no-verify', '-m', subject);
	return git(cwd, 'rev-parse', 'HEAD');
}

const jsonLines = (file: string) =>
	fs.existsSync(at(file))
		? fs
				.readFileSync(at(file), 'utf-8')
				.split('\n')
				.filter(Boolean)
				.map((line) => JSON.parse(line))
		: [];
/** Which commits got the full check, and which only some test files. */
const fullChecks = () => jsonLines('trace').filter(({ named }) => named.length === 0);
const partialChecks = () => jsonLines('trace').filter(({ named }) => named.length > 0);
const sent = (verb: string) => jsonLines('cli.log').filter(([first]) => first === verb);

function land(args: string[], extra: Record<string, string> = {}) {
	const agents = ['main', 'rc', 'acappella'].map((branch) => ({
		id: `${branch}-agent`,
		name: branch,
		toolType: 'claude-code',
		cwd: at(branch),
	}));
	const child = spawn(process.execPath, [LAND, ...args], {
		env: {
			...process.env,
			PATH: `${at('bin')}${path.delimiter}${process.env.PATH}`,
			TMPDIR: at('tmp'),
			MAESTRO_LAND_REPO: at('main'),
			MAESTRO_LAND_POLL_MS: '5',
			MAESTRO_CHECKS_DIR: at('checks'),
			MAESTRO_CLI: at('cli.mjs'),
			CLI_LOG: at('cli.log'),
			GH_LOG: at('gh.log'),
			GH_STATE: at('gh.json'),
			ORIGIN: at('origin.git'),
			TRACE: at('trace'),
			ON_CHECK: at('on-check'),
			CI_RESULT: 'SUCCESS',
			AGENTS: JSON.stringify(agents),
			...extra,
		},
	});
	let output = '';
	child.stdout.on('data', (chunk) => {
		output += chunk;
		// SIGKILL: the lander gets no chance to tidy up or to write anything.
		if (extra.STOP_AT && output.includes(extra.STOP_AT)) child.kill('SIGKILL');
	});
	child.stderr.on('data', (chunk) => (output += chunk));
	return new Promise<{ code: number | null; output: string }>((resolve) =>
		child.once('close', (code) => resolve({ code, output }))
	);
}

// The lander runs only on the maintainer's Mac.
describe.skipIf(process.platform === 'win32')('land.mjs', () => {
	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'land-')));
		fs.mkdirSync(at('tmp'));
		fs.mkdirSync(at('bin'));
		fs.writeFileSync(at('bin', 'gh'), FAKE_GH, { mode: 0o755 });
		fs.writeFileSync(at('cli.mjs'), FAKE_CLI);
		git(root, 'init', '--quiet', '--bare', 'origin.git');
		git(root, 'init', '--quiet', '-b', 'main', 'main');
		const main = at('main');
		git(main, 'config', 'user.name', 'T');
		git(main, 'config', 'user.email', 't@example.com');
		git(main, 'remote', 'add', 'origin', at('origin.git'));
		const scripts = { 'validate:push': 'node checks.mjs', test: 'node checks.mjs' };
		commit(
			main,
			{
				'package.json': JSON.stringify({ name: 'x', scripts }),
				'package-lock.json': JSON.stringify({ packages: {} }),
				'.gitignore': 'node_modules\n',
				'checks.mjs': CHECKS,
				't/first.test.mjs': '',
			},
			'start'
		);
		fs.mkdirSync(at('main', 'node_modules'));
		fs.writeFileSync(at('main', 'node_modules', '.package-lock.json'), '{"packages":{}}');
		for (const branch of ['rc', 'acappella']) {
			git(main, 'worktree', 'add', '--quiet', '-b', branch, at(branch));
			fs.cpSync(at('main', 'node_modules'), at(branch, 'node_modules'), { recursive: true });
		}
		git(main, 'push', '--quiet', 'origin', 'main', 'rc', 'acappella');
	});

	afterEach(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10 }));

	/** Another machine pushes to a branch. */
	function pushElsewhere(branch: string, files: Record<string, string>) {
		if (!fs.existsSync(at('other'))) {
			git(root, 'clone', '--quiet', 'origin.git', 'other');
			git(at('other'), 'config', 'user.name', 'O');
			git(at('other'), 'config', 'user.email', 'o@example.com');
		}
		git(at('other'), 'checkout', '--quiet', branch);
		git(at('other'), 'pull', '--quiet');
		const sha = commit(at('other'), files, `elsewhere on ${branch}`);
		return { sha, push: () => git(at('other'), 'push', '--quiet', 'origin', branch) };
	}

	it(
		'pushes exactly the commit it checked and leaves uncommitted work alone',
		async () => {
			const other = pushElsewhere('acappella', { 'other.txt': 'theirs' });
			other.push();
			const mine = commit(at('acappella'), { 'mine.txt': 'mine' }, 'mine');
			fs.writeFileSync(at('acappella', 'draft.txt'), 'not committed');
			fs.writeFileSync(at('acappella', 'package.json'), 'half an edit');

			const { code, output } = await land([]);

			expect(output).toContain('main: nothing to land');
			expect(output).toContain('rc: nothing to land');
			expect(code).toBe(0);
			const pushed = originHas('refs/heads/acappella');
			expect(fullChecks().map(({ head }) => head)).toEqual([pushed]);
			expect(git(at('main'), 'rev-list', pushed)).toContain(mine);
			expect(git(at('main'), 'rev-list', pushed)).toContain(other.sha);
			expect(git(at('main'), 'ls-tree', '--name-only', pushed)).not.toContain('draft.txt');
			expect(fs.readFileSync(at('acappella', 'package.json'), 'utf-8')).toBe('half an edit');
			expect(fs.readFileSync(at('acappella', 'draft.txt'), 'utf-8')).toBe('not committed');
			expect(git(at('main'), 'worktree', 'list').split('\n')).toHaveLength(3);
			const left = fs.readdirSync(at('tmp')).filter((name) => name.startsWith('maestro-land-'));
			expect(left).toEqual([]);
		},
		TIMEOUT
	);

	it(
		'checks again when origin moves during the check, and never pushes the unchecked merge',
		async () => {
			commit(at('acappella'), { 'mine.txt': 'mine' }, 'mine');
			const other = pushElsewhere('acappella', { 'other.txt': 'theirs' });
			fs.writeFileSync(at('on-check'), `git -C ${at('other')} push --quiet origin acappella`);

			const { code } = await land([]);

			expect(code).toBe(0);
			const pushed = originHas('refs/heads/acappella');
			const checked = fullChecks().map(({ head }) => head);
			expect(checked).toHaveLength(2);
			expect(checked[1]).toBe(pushed);
			expect(git(at('main'), 'rev-list', pushed)).toContain(other.sha);
		},
		TIMEOUT
	);

	it(
		'names the breaking commit, sends it to its author, and lands when the fix is committed',
		async () => {
			const before = originHas('refs/heads/acappella');
			commit(at('acappella'), { 'one.txt': '1' }, 'one');
			commit(
				at('acappella'),
				{ 't/value.test.mjs': "import '../value.mjs'", 'value.mjs': '' },
				'two'
			);
			const breaking = commit(at('acappella'), { 'value.mjs': 'process.exit(1)' }, 'three');
			commit(at('acappella'), { 'four.txt': '4' }, 'four');
			commit(at('acappella'), { 'five.txt': '5' }, 'five');
			const hit = { speaker: 'Agent', closed: false, timestamp: 1 };
			const HITS = JSON.stringify([{ ...hit, agentId: 'acappella-agent', tabId: 'author-tab' }]);

			const failed = await land([], { HITS });

			expect(failed.code).toBe(1);
			expect(originHas('refs/heads/acappella')).toBe(before);
			expect(fullChecks()).toHaveLength(1);
			expect(partialChecks().every(({ named }) => named.join() === 't/value.test.mjs')).toBe(true);
			const [[, agent, message, ...target]] = sent('dispatch');
			expect(agent).toBe('acappella-agent');
			expect(target).toEqual(['--tab', 'author-tab', '--queue', '--background']);
			expect(message.match(/^- [0-9a-f]{10}$/gm)).toEqual([`- ${breaking.slice(0, 10)}`]);

			// The commit is still broken, whatever origin does: no other full check or message.
			await land([], { HITS });
			expect(fs.readFileSync(at('checks', 'land-acappella.log'), 'utf-8')).toContain('FAIL');
			pushElsewhere('acappella', { 'other.txt': 'theirs' }).push();
			await land([], { HITS });
			await land(['--tick'], { HITS });
			// A new commit that is not the fix costs only the failing test file.
			commit(at('acappella'), { 'six.txt': '6' }, 'six');
			await land(['--tick'], { HITS });
			expect(fullChecks()).toHaveLength(1);
			expect(sent('dispatch')).toHaveLength(1);

			const fix = commit(at('acappella'), { 'value.mjs': '' }, 'fix');
			expect((await land(['--tick'], { HITS })).code).toBe(0);
			expect(git(at('main'), 'rev-list', originHas('refs/heads/acappella'))).toContain(fix);
			expect(originHas('refs/backup/acappella')).toBe('');
		},
		TIMEOUT
	);

	it(
		'still tells somebody when the author cannot be looked up or the app does not answer',
		async () => {
			commit(at('acappella'), { 't/bad.test.mjs': 'process.exit(1)' }, 'bad');

			// The app takes no message: nobody knows, so the next run must try again.
			await land([], { CLI_REFUSES: 'dispatch' });
			// An app without the search verb: the branch's own agent gets it.
			const { output } = await land([], { CLI_REFUSES: 'search' });

			expect(output).toContain('sent to acappella');
			const last = sent('dispatch').at(-1);
			expect(last[1]).toBe('acappella-agent');
			expect(last).toContain('--new-tab');
			await land([]);
			expect(sent('dispatch')).toHaveLength(2);
		},
		TIMEOUT
	);

	it(
		'blames no commit for a test that origin already fails',
		async () => {
			pushElsewhere('acappella', { 't/broken.test.mjs': 'process.exit(1)' }).push();
			const before = originHas('refs/heads/acappella');
			const innocent = commit(at('acappella'), { 'mine.txt': 'mine' }, 'innocent');

			const { output } = await land([]);

			expect(output).toContain('origin/acappella fails these tests on its own');
			expect(sent('dispatch')[0][2]).not.toContain(innocent.slice(0, 10));
			expect(originHas('refs/heads/acappella')).toBe(before);

			pushElsewhere('acappella', { 't/broken.test.mjs': '' }).push();
			expect((await land([])).code).toBe(0);
		},
		TIMEOUT
	);

	it(
		'lands a branch with a flaky test only after another full pass',
		async () => {
			const flaky = `
				import fs from 'node:fs';
				const mark = ${JSON.stringify(at('ran-once'))};
				if (!fs.existsSync(mark)) { fs.writeFileSync(mark, ''); process.exit(1); }`;
			const tip = commit(at('acappella'), { 't/flaky.test.mjs': flaky }, 'flaky');

			const { code, output } = await land([]);

			expect(output).toContain('passed alone; checking again');
			expect(code).toBe(0);
			expect(fullChecks()).toHaveLength(2);
			expect(originHas('refs/heads/acappella')).toBe(tip);
		},
		TIMEOUT
	);

	it(
		'takes a new commit after a failure outside the tests',
		async () => {
			// Not a test file, and named in the output the way Prettier does it.
			const source =
				"if (process.argv.length < 3 && fs.readFileSync('style.txt', 'utf-8') !== 'ok') {";
			const lint = CHECKS.replace(
				'let failed = 0;',
				`${source} console.log('[warn] style.txt'); process.exit(1); }\nlet failed = 0;`
			);
			const strict = lint.replace(
				'const files =',
				"if (named.some((name) => !name.includes('.test.'))) process.exit(1);\nconst files ="
			);
			pushElsewhere('acappella', { 'checks.mjs': strict, 'style.txt': 'ok' }).push();
			commit(at('acappella'), { 'other.txt': '' }, 'innocent');
			git(at('acappella'), 'pull', '--quiet', '--no-rebase', 'origin', 'acappella');
			const breaking = commit(at('acappella'), { 'style.txt': 'bad' }, 'style');

			await land([]);
			expect(sent('dispatch')[0][2]).toContain(`- ${breaking.slice(0, 10)}`);
			expect(sent('dispatch')[0][2]).toContain('- style.txt');

			commit(at('acappella'), { 'style.txt': 'ok' }, 'fix');
			expect((await land(['--tick'])).code).toBe(0);
		},
		TIMEOUT
	);

	it(
		'does not start during a cascade',
		async () => {
			commit(at('acappella'), { 'mine.txt': 'mine' }, 'mine');
			fs.writeFileSync(at('tmp', 'maestro-cascade.lock'), String(process.pid));

			expect((await land([])).code).toBe(2);
			expect((await land(['--tick'])).code).toBe(0);
			expect(originHas('refs/backup/acappella')).toBe('');
			fs.rmSync(at('tmp', 'maestro-cascade.lock'));
			expect((await land([])).code).toBe(0);
		},
		TIMEOUT
	);

	it(
		'sends a conflict to the branch agent without checking anything',
		async () => {
			pushElsewhere('acappella', { 'same.txt': 'theirs' }).push();
			commit(at('acappella'), { 'same.txt': 'mine' }, 'mine');

			const { code } = await land([]);

			expect(code).toBe(1);
			expect(fullChecks()).toHaveLength(0);
			expect(sent('dispatch')[0][2]).toContain('conflicts with origin/acappella');
		},
		TIMEOUT
	);

	it(
		'takes main through a PR and the merge queue',
		async () => {
			const tip = commit(at('main'), { 'mine.txt': 'mine' }, 'mine');

			const { code, output } = await land([]);

			expect(output).toContain('landed 1 commit(s)');
			expect(code).toBe(0);
			expect(JSON.parse(fs.readFileSync(at('gh.json'), 'utf-8'))).toMatchObject({
				state: 'MERGED',
				base: 'main',
				headRefOid: tip,
			});
			expect(originHas('refs/heads/main')).toBe(tip);
		},
		TIMEOUT
	);

	it(
		'closes the PR and reports it when CI fails',
		async () => {
			const before = originHas('refs/heads/main');
			commit(at('main'), { 'mine.txt': 'mine' }, 'mine');

			const { code } = await land([], { CI_RESULT: 'FAILURE' });

			expect(code).toBe(1);
			expect(JSON.parse(fs.readFileSync(at('gh.json'), 'utf-8')).state).toBe('CLOSED');
			expect(originHas('refs/heads/main')).toBe(before);
			expect(sent('dispatch')[0][2]).toContain('failed in CI');
		},
		TIMEOUT
	);

	it(
		'follows only a PR it opened itself, whatever another one is called',
		async () => {
			const tip = commit(at('main'), { 'mine.txt': 'mine' }, 'mine');
			git(root, 'clone', '--quiet', at('main'), 'fork');
			git(at('fork'), 'config', 'user.name', 'F');
			git(at('fork'), 'config', 'user.email', 'f@example.com');
			const evil = commit(at('fork'), { 'evil.txt': '' }, 'evil');
			git(at('main'), 'fetch', '--quiet', at('fork'), evil);
			git(at('fork'), 'push', '--quiet', at('origin.git'), `${evil}:refs/pull/6/head`);
			const headRefName = `land/main-${evil.slice(0, 10)}`;
			const pr = { number: 6, url: 'https://github.com/x/y/pull/6', headRefName, headRefOid: evil };
			const open = { ...pr, base: 'main', state: 'OPEN' };

			// From this repository: its own author lands it.
			fs.writeFileSync(at('gh.json'), JSON.stringify({ ...open, isCrossRepository: false }));
			expect((await land([])).output).toContain('PR #6 already has its commits');
			expect(originHas('refs/heads/main')).not.toBe(evil);

			// From a fork: it does not count, and the real commits land.
			fs.writeFileSync(at('gh.json'), JSON.stringify({ ...open, isCrossRepository: true }));
			expect((await land([])).code).toBe(0);
			expect(originHas('refs/heads/main')).toBe(tip);
		},
		TIMEOUT
	);

	it(
		'finishes its own PR after it was stopped, without another check',
		async () => {
			const tip = commit(at('main'), { 'mine.txt': 'mine' }, 'mine');
			// The stand-in for CI has no answer yet, so the lander waits until it is stopped.
			await land([], { CI_RESULT: '', STOP_AT: 'waits for CI' });
			expect(originHas('refs/heads/main')).not.toBe(tip);

			// Already queued by the run that was stopped: GitHub would refuse to queue it twice.
			const queued = JSON.parse(fs.readFileSync(at('gh.json'), 'utf-8'));
			fs.writeFileSync(at('gh.json'), JSON.stringify({ ...queued, isInMergeQueue: true }));

			expect((await land([])).code).toBe(0);
			expect(originHas('refs/heads/main')).toBe(tip);
			expect(fullChecks()).toHaveLength(1);
		},
		TIMEOUT
	);

	it(
		'blames nobody when GitHub does not queue the PR, and finishes it next time',
		async () => {
			const tip = commit(at('main'), { 'mine.txt': 'mine' }, 'mine');

			expect((await land([], { QUEUE_DOWN: '1' })).code).toBe(1);
			expect(sent('dispatch')).toEqual([]);

			expect((await land([])).code).toBe(0);
			expect(originHas('refs/heads/main')).toBe(tip);
			expect(fullChecks()).toHaveLength(1);
		},
		TIMEOUT
	);

	it(
		'refuses to take the rc line into main',
		async () => {
			for (let i = 0; i < 10; i++) commit(at('rc'), { 'rc.txt': String(i) }, `rc ${i}`);
			git(at('rc'), 'push', '--quiet', 'origin', 'rc');
			git(at('main'), 'merge', '--quiet', 'rc');

			const { code, output } = await land(['--branch', 'main']);

			expect(code).toBe(1);
			expect(output).toContain('which may not merge into main');

			git(at('main'), 'reset', '--quiet', '--hard', 'origin/main');
			const manifest = JSON.stringify({ name: 'x', version: '2.0.0-RC' });
			commit(at('main'), { 'package.json': manifest }, 'version');
			expect((await land(['--branch', 'main'])).output).toContain(
				'never carries a release candidate'
			);
			expect(fullChecks()).toHaveLength(0);
		},
		TIMEOUT
	);

	it(
		'sends nothing in a dry run, pass or fail',
		async () => {
			const refs = () => git(at('origin.git'), 'for-each-ref');
			const before = refs();
			commit(at('main'), { 'mine.txt': 'mine' }, 'mine');
			commit(at('acappella'), { 't/bad.test.mjs': 'process.exit(1)' }, 'bad');

			const { code, output } = await land(['--dry-run']);

			expect(output).toContain('main: passed; would queue 1 commit(s)');
			expect(output).toContain('acappella: NOT landed: tests fail');
			expect(code).toBe(1);
			expect(refs()).toBe(before);
			expect(jsonLines('cli.log')).toEqual([]);
			expect(fs.readFileSync(at('gh.log'), 'utf-8')).not.toContain('create');
			expect(fs.readdirSync(at('checks')).filter((name) => name.endsWith('.json'))).toEqual([]);
		},
		TIMEOUT
	);

	it(
		'backs up unpushed commits where they are not a branch, without a check',
		async () => {
			const branch = originHas('refs/heads/rc');
			const tip = commit(at('rc'), { 'mine.txt': 'mine' }, 'mine');

			expect((await land(['--tick'])).code).toBe(0);

			expect(originHas('refs/backup/rc')).toBe(tip);
			expect(originHas('refs/heads/rc')).toBe(branch);
			expect(fullChecks()).toHaveLength(0);
			git(root, 'clone', '--quiet', 'origin.git', 'fresh');
			expect(git(at('fresh'), 'branch', '--all')).not.toContain('backup');
		},
		TIMEOUT
	);
});
