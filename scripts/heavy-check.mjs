#!/usr/bin/env node
/**
 * Run one of the heavy npm scripts (all of the tests, tsc, ESLint) while holding
 * the machine-wide lock, so parallel agents queue instead of overloading the Mac.
 *
 * Usage (from package.json, so npm or bun is the parent):
 *   node scripts/heavy-check.mjs <npm script> [args for that script]
 *   node scripts/heavy-check.mjs --passed <commit>
 *
 * - A script started by a holder of the lock (validate:push runs lint, lint:eslint
 *   and test) shares that lock.
 * - `npm run test -- src/x.test.ts` and `--watch` run at once, without the lock.
 * - In CI the script just runs.
 * - SIGKILL on this process frees the lock and cannot be caught, so a small
 *   detached process (`--kill-orphans <pid>`) stops the npm script in that case.
 *   It has no part in the lock: without it the lock still works. On Windows the
 *   OS ends npm together with this process, and there is no such helper.
 * - A full pass of `validate:push:run` on a clean checkout is recorded.
 *   `--passed` exits 0 when that commit's tree has such a record; the pre-push
 *   hook uses it to skip a tree that already passed. See lib/push-pass.mjs.
 *
 * MAESTRO_HEAVY_LOCK_PORT and MAESTRO_CHECKS_DIR move the lock and the records;
 * the tests use them to stay clear of the real ones.
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { acquireHeavyLock } from './lib/heavy-lock.mjs';
import { cleanPassKey, hasPass, passFile, passKey, recordPass } from './lib/push-pass.mjs';
import { killTree, signalTree } from './lib/process-tree.mjs';

const GATE = 'validate:push:run';
const TOKEN_VAR = 'MAESTRO_HEAVY_LOCK_TOKEN';
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?(:\d+)?$/;

const cwd = process.cwd();
const [script, ...args] = process.argv.slice(2);

if (script === '--passed') {
	const key = passKey(cwd, args[0]);
	if (!hasPass(key)) process.exit(1);
	console.log(`[heavy-check] Recorded pass: ${passFile(key)} (delete it to run the checks again)`);
	process.exit(0);
}

if (script === '--kill-orphans') {
	// Our stdin is a pipe from the wrapper. It ends when the wrapper dies.
	await once(process.stdin.resume(), 'end');
	killTree(Number(args[0]));
	process.exit(0);
}

const runner = process.env.npm_execpath;
if (!script || !runner) {
	console.error('Run this through npm, for example `npm run test`.');
	process.exit(2);
}

/** Stop `child` if this process is killed first. Detached, so that what kills our group misses it. */
function killWithUs(child) {
	const helper = spawn(
		process.execPath,
		[fileURLToPath(import.meta.url), '--kill-orphans', String(child.pid)],
		{ stdio: ['pipe', 'ignore', 'ignore'], detached: true }
	);
	helper.once('error', (error) =>
		console.error(`[heavy-check] A killed check will not stop its work: ${error.message}`)
	);
	child.once('exit', () => helper.kill('SIGKILL'));
}

/** Run the npm script and resolve its exit code. */
function runScript(env, { holdsLock = false } = {}) {
	const isBun = /bun(\.exe)?$/i.test(runner);
	const [command, prefix] = /\.[cm]?js$/.test(runner) ? [process.execPath, [runner]] : [runner, []];
	const separator = args.length > 0 && !isBun ? ['--'] : [];
	const child = spawn(command, [...prefix, 'run', script, ...separator, ...args], {
		stdio: 'inherit',
		env,
	});
	if (holdsLock && child.pid && process.platform !== 'win32') killWithUs(child);
	// Stop the work before letting go of the lock, or it would run on unlocked.
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
		process.on(signal, () => signalTree(child, signal));
	}
	return new Promise((resolve, reject) => {
		child.once('error', reject);
		child.once('exit', (code, signal) => resolve(code ?? 128 + os.constants.signals[signal]));
	});
}

const inCI = Boolean(process.env.CI) && !['0', 'false'].includes(process.env.CI);
if (inCI) process.exit(await runScript(process.env));

const isLight = args.some((arg) => TEST_FILE.test(arg) || arg === '--watch' || arg === '-w');
const lock = isLight
	? null
	: await acquireHeavyLock({
			label: `npm run ${script.replace(/:run$/, '')}`,
			cwd,
			port: Number(process.env.MAESTRO_HEAVY_LOCK_PORT) || undefined,
			heldToken: process.env[TOKEN_VAR],
		});

// Read after the wait: the checkout may have changed while this was queued.
const key = script === GATE && args.length === 0 ? cleanPassKey(cwd) : null;
const code = await runScript(
	lock?.token ? { ...process.env, [TOKEN_VAR]: lock.token } : process.env,
	{ holdsLock: Boolean(lock?.token) }
);

// Read again: a file edited during the run means this tree was not what ran.
if (code === 0 && key && cleanPassKey(cwd) === key) {
	try {
		recordPass(key, cwd);
		console.log('[heavy-check] Recorded this pass; pushing the same tree will not run it again.');
	} catch (error) {
		console.error(`[heavy-check] Could not record this pass: ${error.message}`);
	}
}

process.exit(code);
