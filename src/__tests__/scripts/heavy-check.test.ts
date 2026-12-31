/**
 * Tests for scripts/heavy-check.mjs: the machine-wide lock around the heavy npm
 * scripts, the record of trees that passed validate:push, and the pre-push hook
 * that reads that record.
 *
 * They run the real script as separate processes, on a port and a records folder
 * of their own, because this suite itself runs while a push holds the real lock.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireHeavyLock } from '../../../scripts/lib/heavy-lock.mjs';

const REPO = path.resolve(import.meta.dirname, '../../..');
const HEAVY_CHECK = path.join(REPO, 'scripts/heavy-check.mjs');
const TIMEOUT = 60_000;

/**
 * Stands in for npm. `run <script>` logs start and end, and in between waits for
 * `<JOB>.go` to exist. validate:push:run calls lint through the lock, as the real
 * one does. With WORKER it starts a process of its own, as vitest does.
 */
const FAKE_NPM = `
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
const { JOB, ROOT, HEAVY_CHECK, FAIL, TOUCH, WORKER } = process.env;
const [, script, ...args] = process.argv.slice(2);
const log = (what) => fs.appendFileSync(ROOT + '/log', what + ' ' + JOB + ' ' + script + '\\n');
log('start');
if (args.length) fs.writeFileSync(ROOT + '/args', JSON.stringify(args));
if (WORKER && script !== 'worker') {
	spawn(process.execPath, [process.argv[1], 'run', 'worker'], { stdio: 'inherit' });
}
while (!fs.existsSync(ROOT + '/' + JOB + '.go')) await new Promise((r) => setTimeout(r, 20));
if (TOUCH) fs.writeFileSync(TOUCH, 'edited during the run');
if (script === 'validate:push:run') {
	const inner = spawnSync(process.execPath, [HEAVY_CHECK, 'lint:run'], { stdio: 'inherit' });
	if (inner.status !== 0) process.exit(inner.status);
}
log('end');
process.exit(Number(FAIL ?? 0));
`;

let root: string;
let port: number;
let running: { child: ChildProcess; exit: Promise<number | null> }[];

const freePort = () =>
	new Promise<number>((resolve) => {
		const server = net.createServer().listen(0, '127.0.0.1', () => {
			const { port: free } = server.address() as net.AddressInfo;
			server.close(() => resolve(free));
		});
	});

/**
 * Vitest upper-cases these names on Windows, where names that differ only in case
 * are one variable and the first wins. Left in, the real npm replaces the stand-in.
 */
const inheritedEnv = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'npm_execpath')
);

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
	...inheritedEnv,
	CI: '',
	MAESTRO_HEAVY_LOCK_TOKEN: '',
	MAESTRO_HEAVY_LOCK_PORT: String(port),
	MAESTRO_CHECKS_DIR: path.join(root, 'passes'),
	npm_execpath: path.join(root, 'npm.mjs'),
	HEAVY_CHECK,
	ROOT: root,
	...extra,
});

const log = () => {
	const file = path.join(root, 'log');
	return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').trim().split('\n') : [];
};
const go = (job: string) => fs.writeFileSync(path.join(root, `${job}.go`), '');
const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 20 });

/** Start heavy-check in its own directory, as an agent in its own worktree would. */
function start(job: string, args: string[], extra: Record<string, string> = {}) {
	const cwd = path.join(root, job);
	fs.mkdirSync(cwd, { recursive: true });
	const child = spawn(process.execPath, [HEAVY_CHECK, ...args], {
		cwd,
		env: env({ JOB: job, ...extra }),
	});
	const run = { child, output: '', exit: Promise.resolve<number | null>(null) };
	child.stdout.on('data', (chunk) => (run.output += chunk));
	child.stderr.on('data', (chunk) => (run.output += chunk));
	run.exit = new Promise((resolve) => child.once('close', resolve));
	running.push(run);
	return run;
}

const git = (cwd: string, ...args: string[]) => {
	const result = spawnSync('git', args, { cwd, env: env(), encoding: 'utf-8' });
	if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
	return result.stdout.trim();
};

/** A repository with a commit, a lockfile and "installed" packages. */
function makeRepo(name: string) {
	const repo = path.join(root, name);
	fs.mkdirSync(path.join(repo, 'node_modules/.bin'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'node_modules/.package-lock.json'), '{"installed":1}');
	fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
	fs.writeFileSync(path.join(repo, 'package-lock.json'), '{}');
	fs.writeFileSync(path.join(repo, 'code.ts'), 'one');
	git(repo, 'init', '--quiet', '--initial-branch=work');
	git(repo, 'config', 'user.name', 'Test');
	git(repo, 'config', 'user.email', 'test@example.com');
	git(repo, 'config', 'core.autocrlf', 'false');
	git(repo, 'config', 'commit.gpgsign', 'false');
	git(repo, 'add', '.');
	git(repo, 'commit', '--quiet', '-m', 'one');
	return repo;
}

beforeEach(async () => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-check-')));
	port = await freePort();
	running = [];
	fs.writeFileSync(path.join(root, 'npm.mjs'), FAKE_NPM);
});

afterEach(async () => {
	for (const { child } of running) child.kill('SIGKILL');
	// Lets a stand-in npm whose parent was killed finish. It shares its parent's
	// output, so 'close' comes only when both are gone: Windows cannot delete a
	// folder that a process is still in.
	for (const job of ['a', 'b', 'c', 'repo']) go(job);
	await Promise.all(running.map(({ exit }) => exit));
	await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}, TIMEOUT);

describe('the machine-wide lock', () => {
	it(
		'runs two full suites from two worktrees one after the other',
		async () => {
			const a = start('a', ['test:run']);
			await until(() => expect(log()).toEqual(['start a test:run']));
			const b = start('b', ['test:run']);
			await until(() => expect(b.output).toContain('is waiting for'));
			// The wait names the holder: what, where and which process.
			expect(b.output).toContain(
				`npm run test in ${path.join(root, 'a')} (pid ${a.child.pid}, running 0 min)`
			);
			expect(log()).toEqual(['start a test:run']);

			go('b');
			go('a');
			expect(await Promise.all([a.exit, b.exit])).toEqual([0, 0]);
			expect(log()).toEqual([
				'start a test:run',
				'end a test:run',
				'start b test:run',
				'end b test:run',
			]);
		},
		TIMEOUT
	);

	it(
		'is free again when its holder is killed',
		async () => {
			const a = start('a', ['lint:run']);
			await until(() => expect(log()).toEqual(['start a lint:run']));
			go('b');
			const b = start('b', ['test:run']);
			await until(() => expect(b.output).toContain('is waiting for'));

			a.child.kill('SIGKILL');
			expect(await b.exit).toBe(0);
			expect(log()).toContain('end b test:run');
		},
		TIMEOUT
	);

	it(
		'stops the work of a wrapper that was killed, and still goes to the next in line',
		async () => {
			const a = start('a', ['test:run'], { WORKER: '1' });
			await until(() => expect(log()).toContain('start a worker'));
			const b = start('b', ['test:run']);
			await until(() => expect(b.output).toContain('is waiting for'));

			a.child.kill('SIGKILL');
			// Its npm and the worker share its output, so this settles when all three are gone.
			// Nothing has told them to finish.
			await a.exit;
			expect(log().filter((line) => line.startsWith('end a'))).toEqual([]);

			go('b');
			expect(await b.exit).toBe(0);
			expect(log()).toContain('end b test:run');
		},
		TIMEOUT
	);

	it.skipIf(process.platform === 'win32')(
		'stops the work, not only the wrapper, when it is told to terminate',
		async () => {
			const a = start('a', ['test:run']);
			await until(() => expect(log()).toEqual(['start a test:run']));
			a.child.kill('SIGTERM');
			expect(await a.exit).toBe(143);
			go('a');
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(log()).toEqual(['start a test:run']);
		},
		TIMEOUT
	);

	it(
		'is shared with the scripts that validate:push runs, and passes on their failure',
		async () => {
			go('a');
			const a = start('a', ['validate:push:run'], { FAIL: '3' });
			expect(await a.exit).toBe(3);
			expect(log()).toContain('end a lint:run');
			expect(a.output).not.toContain('is waiting for');
		},
		TIMEOUT
	);

	it(
		'does not hold up a run of named test files, or anything in CI',
		async () => {
			start('a', ['test:run']);
			await until(() => expect(log()).toEqual(['start a test:run']));
			go('b');
			go('c');
			const b = start('b', ['test:run', 'src/x.test.ts']);
			const c = start('c', ['test:run'], { CI: 'true' });
			expect(await Promise.all([b.exit, c.exit])).toEqual([0, 0]);
			expect(log()).not.toContain('end a test:run');
			expect(JSON.parse(fs.readFileSync(path.join(root, 'args'), 'utf-8'))).toEqual([
				'--',
				'src/x.test.ts',
			]);
		},
		TIMEOUT
	);

	it('lets the check run when another program has the port', async () => {
		const other = net.createServer(() => {});
		await new Promise<void>((resolve) => other.listen(port, '127.0.0.1', resolve));
		const messages: string[] = [];
		const lock = await acquireHeavyLock({
			label: 'npm run test',
			port,
			answerTimeoutMs: 50,
			log: (message: string) => messages.push(message),
		});
		other.close();
		expect(lock.state).toBe('unlocked');
		expect(messages.join()).toContain('without the machine-wide lock');
	});
});

describe('the record of a validate:push pass', () => {
	const passed = (repo: string, commit = 'HEAD') =>
		spawnSync(process.execPath, [HEAVY_CHECK, '--passed', commit], { cwd: repo, env: env() })
			.status === 0;
	const validate = (extra: Record<string, string> = {}, args: string[] = []) => {
		go('repo');
		return start('repo', ['validate:push:run', ...args], extra).exit;
	};

	it(
		'covers the same tree under another commit, and nothing else',
		async () => {
			const repo = makeRepo('repo');
			expect(passed(repo)).toBe(false);
			expect(await validate()).toBe(0);
			expect(passed(repo)).toBe(true);

			git(repo, 'commit', '--quiet', '--amend', '-m', 'same files, new commit');
			expect(passed(repo)).toBe(true);

			fs.writeFileSync(path.join(repo, 'node_modules/.package-lock.json'), '{"installed":2}');
			expect(passed(repo)).toBe(false);
			fs.writeFileSync(path.join(repo, 'node_modules/.package-lock.json'), '{"installed":1}');

			fs.writeFileSync(path.join(repo, 'code.ts'), 'two');
			git(repo, 'commit', '--quiet', '-am', 'two');
			expect(passed(repo)).toBe(false);
			expect(passed(repo, 'HEAD~1')).toBe(true);
			expect(passed(repo, 'no-such-commit')).toBe(false);
		},
		TIMEOUT
	);

	it(
		'is not made by a failure, a narrowed run, or files that are not the commit',
		async () => {
			const repo = makeRepo('repo');
			expect(await validate({ FAIL: '1' })).toBe(1);
			expect(passed(repo)).toBe(false);

			expect(await validate({}, ['--shard=1/2'])).toBe(0);
			expect(passed(repo)).toBe(false);

			// Edited while the checks ran.
			expect(await validate({ TOUCH: path.join(repo, 'code.ts') })).toBe(0);
			expect(passed(repo)).toBe(false);

			// Still edited, now from the start.
			expect(await validate()).toBe(0);
			expect(passed(repo)).toBe(false);
		},
		TIMEOUT
	);
});

describe.skipIf(process.platform === 'win32')('the pre-push hook', () => {
	it(
		'validates a tree once, and validates a changed tree again',
		() => {
			const repo = makeRepo('repo');
			const copy = (file: string) => {
				fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
				fs.copyFileSync(path.join(REPO, file), path.join(repo, file));
			};
			copy('.husky/pre-push');
			copy('scripts/heavy-check.mjs');
			copy('scripts/lib/heavy-lock.mjs');
			copy('scripts/lib/process-tree.mjs');
			copy('scripts/lib/push-pass.mjs');
			fs.writeFileSync(path.join(repo, 'scripts/check-fsevents-latency.mjs'), '');
			for (const bin of ['prettier', 'tsc', 'eslint', 'vitest']) {
				fs.writeFileSync(path.join(repo, 'node_modules/.bin', bin), '');
			}
			fs.writeFileSync(
				path.join(repo, 'package.json'),
				JSON.stringify({
					scripts: {
						'validate:push': 'node scripts/heavy-check.mjs validate:push:run',
						'validate:push:run': 'echo validated >> "$ROOT/validated"',
					},
				})
			);
			fs.chmodSync(path.join(repo, '.husky/pre-push'), 0o755);
			git(repo, 'config', 'core.hooksPath', '.husky');
			git(repo, 'add', '.');
			git(repo, 'commit', '--quiet', '-m', 'hook');
			git(root, 'init', '--quiet', '--bare', 'remote.git');
			git(repo, 'remote', 'add', 'origin', path.join(root, 'remote.git'));
			const runs = () => {
				const file = path.join(root, 'validated');
				return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').trim().split('\n').length : 0;
			};

			git(repo, 'push', '--quiet', 'origin', 'work');
			expect(runs()).toBe(1);
			git(repo, 'commit', '--quiet', '--allow-empty', '-m', 'same tree');
			git(repo, 'push', '--quiet', 'origin', 'work', 'work:other');
			expect(runs()).toBe(1);

			fs.writeFileSync(path.join(repo, 'code.ts'), 'two');
			git(repo, 'commit', '--quiet', '-am', 'two');
			git(repo, 'push', '--quiet', 'origin', 'work');
			expect(runs()).toBe(2);
		},
		TIMEOUT
	);
});
