#!/usr/bin/env node
/**
 * Fast delta pre-push gate for non-protected feature/PR branches.
 *
 * Protected branches (`main`, `rc`, `acappella`) and `MAESTRO_FULL_PREPUSH=1`
 * still run full `validate:push`, and GitHub's non-bypassable merge queue runs
 * the full 69k-test Ubuntu + Windows + Integration CI suite before merge.
 *
 * For feature-branch pushes, this checks:
 * 1. Prettier (cached) on all changed files
 * 2. ESLint (cached, auto-concurrency) on changed src/ and dash-rule files
 * 3. Full incremental TypeScript typecheck across lint, main, and cli configs
 * 4. Vitest dependency-graph `--changed <merge-base>` on affected test suites
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const cacheDir = path.join(rootDir, 'node_modules', '.cache');
fs.mkdirSync(cacheDir, { recursive: true });

const sha = process.argv[2] || 'HEAD';
const isWin = process.platform === 'win32';

const PRETTIER_BIN = path.join(rootDir, 'node_modules', 'prettier', 'bin', 'prettier.cjs');
const ESLINT_BIN = path.join(rootDir, 'node_modules', 'eslint', 'bin', 'eslint.js');
const VITEST_BIN = path.join(rootDir, 'node_modules', 'vitest', 'vitest.mjs');

function git(...args) {
	const r = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' });
	return r.status === 0 ? r.stdout.trim() : '';
}

function resolveMergeBase(targetSha) {
	for (const candidate of ['origin/rc', 'origin/main', 'rc', 'main']) {
		const base = git('merge-base', candidate, targetSha);
		if (base && base !== targetSha) return base;
	}
	const parent = git('rev-parse', '--verify', '--quiet', `${targetSha}^`);
	return parent || '';
}

function runNode(scriptPath, args, { env = process.env, label } = {}) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [scriptPath, ...args], {
			cwd: rootDir,
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let out = '';
		child.stdout.on('data', (d) => (out += String(d)));
		child.stderr.on('data', (d) => (out += String(d)));
		child.once('error', (err) => resolve({ label, code: 1, out: `${out}\n${err.message}` }));
		child.once('close', (code) => resolve({ label, code: code ?? 1, out }));
	});
}

function chunk(list, size) {
	const chunks = [];
	for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
	return chunks;
}

const base = resolveMergeBase(sha);
if (!base) {
	console.log('[pre-push:delta] Could not resolve merge-base; falling back to full validate:push.');
	const fallback = spawnSync(isWin ? 'npm.cmd' : 'npm', ['run', 'validate:push'], {
		cwd: rootDir,
		stdio: 'inherit',
		shell: isWin,
	});
	process.exit(fallback.status ?? 1);
}

const changedRaw = git('diff', '--name-only', '--diff-filter=ACMR', `${base}...${sha}`);
const changed = changedRaw
	.split(/\r?\n/)
	.map((f) => f.trim())
	.filter((f) => f && fs.existsSync(path.join(rootDir, f)));

if (changed.length === 0) {
	console.log(`[pre-push:delta] No changed files vs ${base.slice(0, 10)}; nothing to validate.`);
	process.exit(0);
}

const PRETTIER_EXT = /\.(?:[cm]?[jt]sx?|json|css|scss|less|md|ya?ml|html)$/i;
const ESLINT_SRC = /^src\/(?!__tests__\/).*\.[cm]?[jt]sx?$/;
const ESLINT_DASH = /^(?:src\/__tests__|scripts|src\/shared\/dataview\/vendor)\/.*\.[cm]?[jt]sx?$/;
const CODE_OR_TEST = /\.(?:[cm]?[jt]sx?|css|json|yml|yaml)$/;

const prettierFiles = changed.filter((f) => PRETTIER_EXT.test(f));
const eslintSrcFiles = changed.filter((f) => ESLINT_SRC.test(f));
const eslintDashFiles = changed.filter((f) => ESLINT_DASH.test(f));
const needsCodeChecks = changed.some((f) => CODE_OR_TEST.test(f));

console.log(
	`[pre-push:delta] Checking ${changed.length} changed file(s) vs ${base.slice(0, 10)} (set MAESTRO_FULL_PREPUSH=1 for full suite)...`
);

const started = Date.now();
const staticTasks = [];

if (prettierFiles.length > 0) {
	staticTasks.push(
		(async () => {
			for (const batch of chunk(prettierFiles, 100)) {
				const r = await runNode(
					PRETTIER_BIN,
					[
						'--check',
						'--ignore-unknown',
						'--cache',
						'--cache-location',
						path.join(cacheDir, 'prettier'),
						'--cache-strategy',
						'content',
						'--',
						...batch,
					],
					{ label: 'prettier' }
				);
				if (r.code !== 0) return r;
			}
			return { label: 'prettier', code: 0, out: '' };
		})()
	);
}

if (eslintSrcFiles.length > 0) {
	staticTasks.push(
		(async () => {
			for (const batch of chunk(eslintSrcFiles, 80)) {
				const r = await runNode(
					ESLINT_BIN,
					[
						'--no-warn-ignored',
						'--concurrency',
						'auto',
						'--cache',
						'--cache-location',
						path.join(cacheDir, 'eslint'),
						'--cache-strategy',
						'content',
						'--',
						...batch,
					],
					{ label: 'eslint:src' }
				);
				if (r.code !== 0) return r;
			}
			return { label: 'eslint:src', code: 0, out: '' };
		})()
	);
}

if (eslintDashFiles.length > 0) {
	staticTasks.push(
		(async () => {
			for (const batch of chunk(eslintDashFiles, 80)) {
				const r = await runNode(
					ESLINT_BIN,
					[
						'--no-warn-ignored',
						'--concurrency',
						'auto',
						'--cache',
						'--cache-location',
						path.join(cacheDir, 'eslint-dashes'),
						'--cache-strategy',
						'content',
						'-c',
						'eslint.dashes.config.mjs',
						'--',
						...batch,
					],
					{ label: 'eslint:dashes' }
				);
				if (r.code !== 0) return r;
			}
			return { label: 'eslint:dashes', code: 0, out: '' };
		})()
	);
}

if (needsCodeChecks) {
	staticTasks.push(
		runNode(path.join(rootDir, 'scripts', 'run-typechecks.mjs'), [], {
			label: 'typecheck',
		})
	);
}

const staticResults = await Promise.all(staticTasks);
const staticFailed = staticResults.filter((r) => r.code !== 0);
if (staticFailed.length > 0) {
	for (const r of staticFailed) {
		console.error(`\n[pre-push:delta] ${r.label} failed:\n${r.out.trim()}`);
	}
	process.exit(1);
}
console.log(
	`[pre-push:delta] Static checks passed in ${((Date.now() - started) / 1000).toFixed(1)}s.`
);

if (!needsCodeChecks) {
	process.exit(0);
}

const native = spawnSync(
	process.execPath,
	[path.join(rootDir, 'scripts', 'ensure-native-runtime.mjs'), 'node'],
	{ cwd: rootDir, stdio: 'inherit' }
);
if (native.status !== 0) {
	process.exit(native.status ?? 1);
}

const testStart = Date.now();
const vitest = spawnSync(
	process.execPath,
	[
		'--max-old-space-size=8192',
		'--no-experimental-webstorage',
		VITEST_BIN,
		'run',
		'--changed',
		base,
		'--passWithNoTests',
	],
	{
		cwd: rootDir,
		stdio: 'inherit',
		env: process.env,
	}
);
if (vitest.status !== 0) {
	process.exit(vitest.status ?? 1);
}

console.log(
	`[pre-push:delta] Affected tests passed in ${((Date.now() - testStart) / 1000).toFixed(1)}s (total ${((Date.now() - started) / 1000).toFixed(1)}s).`
);
