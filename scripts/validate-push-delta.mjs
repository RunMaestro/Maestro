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
import { acquireHeavyLock } from './lib/heavy-lock.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const cacheDir = path.join(rootDir, 'node_modules', '.cache');
fs.mkdirSync(cacheDir, { recursive: true });

const sha = process.argv[2] || 'HEAD';
const isWin = process.platform === 'win32';
const TOKEN_VAR = 'MAESTRO_HEAVY_LOCK_TOKEN';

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
	return '';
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

function runNodeInherit(scriptPath, args, { env = process.env } = {}) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [scriptPath, ...args], {
			cwd: rootDir,
			env,
			stdio: 'inherit',
		});
		child.once('error', () => resolve(1));
		child.once('close', (code) => resolve(code ?? 1));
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

// Use NUL-separated --name-status --no-renames (-z) so non-ASCII/quoted paths
// are never mangled and deleted/renamed files are detected accurately (Vitest
// --changed misses unchanged tests that import a deleted/renamed module).
const changedResult = spawnSync(
	'git',
	['diff', '--name-status', '--no-renames', '-z', `${base}...${sha}`],
	{
		cwd: rootDir,
		encoding: 'utf8',
	}
);
if (changedResult.status !== 0) {
	const reason = (changedResult.stderr || changedResult.error?.message || '').trim();
	if (reason) console.error(reason);
	console.log('[pre-push:delta] git diff failed; falling back to full validate:push.');
	const fallback = spawnSync(isWin ? 'npm.cmd' : 'npm', ['run', 'validate:push'], {
		cwd: rootDir,
		stdio: 'inherit',
		shell: isWin,
	});
	process.exit(fallback.status ?? 1);
}
const rawTokens = (changedResult.stdout || '').split('\0');
const allChanged = [];
const deletedChanged = [];
for (let i = 0; i + 1 < rawTokens.length; ) {
	const status = rawTokens[i];
	if (!status) {
		i += 1;
		continue;
	}
	if (status.startsWith('R') || status.startsWith('C')) {
		const oldPath = rawTokens[i + 1];
		const newPath = rawTokens[i + 2];
		if (oldPath) {
			allChanged.push(oldPath);
			deletedChanged.push(oldPath);
		}
		if (newPath) allChanged.push(newPath);
		i += 3;
	} else {
		const filePath = rawTokens[i + 1];
		if (filePath) {
			allChanged.push(filePath);
			if (status === 'D') deletedChanged.push(filePath);
		}
		i += 2;
	}
}

if (allChanged.length === 0) {
	console.log(`[pre-push:delta] No changed files vs ${base.slice(0, 10)}; nothing to validate.`);
	process.exit(0);
}

const POLICY_FILES =
	/^(?:\.prettierrc.*|\.prettierignore|eslint(?:\.[^/]+)?\.config\.[cm]?js|eslint-rules\/.*|tsconfig(?:\.[^/]+)?\.json)$/;
if (allChanged.some((f) => POLICY_FILES.test(f))) {
	console.log('[pre-push:delta] Lint/format/typecheck policy changed; running full validate:push.');
	const fallback = spawnSync(isWin ? 'npm.cmd' : 'npm', ['run', 'validate:push'], {
		cwd: rootDir,
		stdio: 'inherit',
		shell: isWin,
	});
	process.exit(fallback.status ?? 1);
}

const existingChanged = allChanged.filter((f) => fs.existsSync(path.join(rootDir, f)));

const PRETTIER_EXT = /\.(?:[cm]?[jt]sx?|json|css|scss|less|md|ya?ml|html)$/i;
const ESLINT_SRC = /^src\/(?!__tests__\/).*\.[cm]?[jt]sx?$/;
const ESLINT_DASH = /^(?:src\/__tests__|scripts|src\/shared\/dataview\/vendor)\/.*\.[cm]?[jt]sx?$/;
const CODE_OR_TEST = /\.(?:[cm]?[jt]sx?|css|json|yml|yaml)$/;
// Files outside Vitest's module graph whose changes can break unchanged tests
// (lockfile/dependency changes, Vitest config, or prompt assets read from disk).
const FULL_TEST_FILES =
	/^(?:package-lock\.json|package\.json|vitest\.config\.[cm]?[jt]s|src\/prompts\/.*)$/;

const prettierFiles = existingChanged.filter((f) => PRETTIER_EXT.test(f));
const eslintSrcFiles = existingChanged.filter((f) => ESLINT_SRC.test(f));
const eslintDashFiles = existingChanged.filter((f) => ESLINT_DASH.test(f));
const needsCodeChecks = allChanged.some((f) => CODE_OR_TEST.test(f));
const hasFullTestFile = allChanged.some((f) => FULL_TEST_FILES.test(f));
const hasDeletedCodeFile = deletedChanged.some(
	(f) => CODE_OR_TEST.test(f) || FULL_TEST_FILES.test(f)
);
const needsTests = needsCodeChecks || hasFullTestFile;
const runFullTests = hasDeletedCodeFile || hasFullTestFile;

const inCI = Boolean(process.env.CI) && !['0', 'false'].includes(process.env.CI);
const lock = inCI
	? null
	: await acquireHeavyLock({
			label: 'pre-push:delta',
			cwd: rootDir,
			port: Number(process.env.MAESTRO_HEAVY_LOCK_PORT) || undefined,
			heldToken: process.env[TOKEN_VAR],
		});
const childEnv = lock?.token ? { ...process.env, [TOKEN_VAR]: lock.token } : process.env;

try {
	console.log(
		`[pre-push:delta] Checking ${allChanged.length} changed file(s) vs ${base.slice(0, 10)} (set MAESTRO_FULL_PREPUSH=1 for full suite)...`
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
						{ env: childEnv, label: 'prettier' }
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
						{ env: childEnv, label: 'eslint:src' }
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
						{ env: childEnv, label: 'eslint:dashes' }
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
				env: childEnv,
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
		process.exitCode = 1;
	} else {
		console.log(
			`[pre-push:delta] Static checks passed in ${((Date.now() - started) / 1000).toFixed(1)}s.`
		);

		if (needsTests) {
			// Use async spawn (not spawnSync) so the event loop keeps serving heavy-lock TCP inquiries.
			const nativeCode = await runNodeInherit(
				path.join(rootDir, 'scripts', 'ensure-native-runtime.mjs'),
				['node'],
				{ env: childEnv }
			);
			if (nativeCode !== 0) {
				process.exitCode = nativeCode;
			} else {
				const testStart = Date.now();
				const vitestArgs = runFullTests ? ['run'] : ['run', '--changed', base, '--passWithNoTests'];
				if (runFullTests) {
					console.log(
						'[pre-push:delta] Deleted/renamed code, lockfile, or prompt asset change detected; running full Vitest suite.'
					);
				}
				const requiredNodeFlags = ['--max-old-space-size=8192', '--no-experimental-webstorage'];
				const currentNodeOptions = (childEnv.NODE_OPTIONS || '').trim();
				const missingNodeFlags = requiredNodeFlags.filter(
					(flag) => !currentNodeOptions.includes(flag.split('=')[0])
				);
				const vitestEnv = {
					...childEnv,
					NODE_OPTIONS: [currentNodeOptions, ...missingNodeFlags].filter(Boolean).join(' '),
				};
				const vitestCode = await new Promise((resolve) => {
					const child = spawn(process.execPath, [VITEST_BIN, ...vitestArgs], {
						cwd: rootDir,
						stdio: 'inherit',
						env: vitestEnv,
					});
					child.once('error', () => resolve(1));
					child.once('close', (code) => resolve(code ?? 1));
				});
				if (vitestCode !== 0) {
					process.exitCode = vitestCode;
				} else {
					console.log(
						`[pre-push:delta] Affected tests passed in ${((Date.now() - testStart) / 1000).toFixed(1)}s (total ${((Date.now() - started) / 1000).toFixed(1)}s).`
					);
				}
			}
		}
	}
} finally {
	lock?.release?.();
}
