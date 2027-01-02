#!/usr/bin/env node
// Make better-sqlite3 load under the runtime a command is about to use.
//
// Usage: node scripts/ensure-native-runtime.mjs <node|electron>
//
// Why this exists: one node_modules holds ONE compiled better_sqlite3.node, but
// two runtimes load it. The app runs on Electron (its own NODE_MODULE_VERSION)
// and vitest runs on plain Node (a different one). Whichever ran a rebuild last
// wins, and the other fails with "compiled against a different Node.js version
// using NODE_MODULE_VERSION X. This version of Node.js requires ... Y".
//
// Dual-ABI cache: once compiled for a given (target, platform, arch, ABI, pkg version),
// the compiled addon is cached under `node_modules/.cache/native-abi/better-sqlite3/`
// so switching between Electron and Node restores in milliseconds instead of running
// a 30-60s native rebuild every time.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRebuildSpawn } from './lib/rebuild-command.mjs';

const MODULE = 'better-sqlite3';
const TARGETS = ['node', 'electron'];

const rootDir = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const isWindows = process.platform === 'win32';
const require = createRequire(import.meta.url);

const target = process.argv[2];
if (!TARGETS.includes(target)) {
	console.error(`Usage: node scripts/ensure-native-runtime.mjs <${TARGETS.join('|')}>`);
	process.exit(2);
}

const moduleDir = path.join(rootDir, 'node_modules', MODULE);
// A checkout without the module (a CLI-only install) has nothing to repair.
if (!fs.existsSync(moduleDir)) process.exit(0);

// better-sqlite3 loads its addon lazily, on the first Database, so the probe
// must open one. `:memory:` touches no file.
const PROBE = `require(${JSON.stringify(MODULE)})(':memory:').close()`;
const liveBinaryPath = path.join(moduleDir, 'build', 'Release', 'better_sqlite3.node');

function electronBinary() {
	try {
		// From plain Node, the electron package exports the path to its binary.
		return require('electron');
	} catch {
		return null;
	}
}

function moduleVersion() {
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(moduleDir, 'package.json'), 'utf8'));
		return typeof pkg.version === 'string' ? pkg.version : 'unknown';
	} catch {
		return 'unknown';
	}
}

function targetAbiVersion() {
	if (target === 'node') return process.versions.modules || 'unknown';
	const bin = electronBinary();
	if (!bin) return null;
	const res = spawnSync(bin, ['-e', 'process.stdout.write(process.versions.modules || "")'], {
		cwd: rootDir,
		env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
		encoding: 'utf8',
	});
	return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null;
}

function cachedBinaryPath(abi) {
	if (!abi) return null;
	const key = `${target}-${process.platform}-${process.arch}-abi-${abi}-v${moduleVersion()}`;
	return path.join(
		rootDir,
		'node_modules',
		'.cache',
		'native-abi',
		MODULE,
		key,
		'better_sqlite3.node'
	);
}

function saveToCache(cacheFile) {
	if (!cacheFile || !fs.existsSync(liveBinaryPath)) return;
	const tmp = `${cacheFile}.${process.pid}.tmp`;
	try {
		fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
		fs.copyFileSync(liveBinaryPath, tmp);
		fs.renameSync(tmp, cacheFile);
	} catch {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// Ignore cleanup errors.
		}
	}
}

function restoreFromCache(cacheFile) {
	if (!cacheFile || !fs.existsSync(cacheFile)) return false;
	try {
		fs.mkdirSync(path.dirname(liveBinaryPath), { recursive: true });
		fs.copyFileSync(cacheFile, liveBinaryPath);
		return true;
	} catch {
		return false;
	}
}

/** @returns {{ ok: true } | { ok: false, reason: string }} */
function probe() {
	const command = target === 'node' ? process.execPath : electronBinary();
	if (!command) return { ok: false, reason: 'the electron binary is not installed' };
	const env = { ...process.env };
	if (target === 'electron') env.ELECTRON_RUN_AS_NODE = '1';
	else delete env.ELECTRON_RUN_AS_NODE;
	const result = spawnSync(command, ['-e', PROBE], { cwd: rootDir, env, encoding: 'utf8' });
	if (result.status === 0) return { ok: true };
	const output = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim();
	// The ABI message wraps across lines: "...using\nNODE_MODULE_VERSION 147. This
	// version of Node.js requires\nNODE_MODULE_VERSION 145. ..."
	const abi = output
		.replace(/\s+/g, ' ')
		.match(/NODE_MODULE_VERSION \d+.*?NODE_MODULE_VERSION \d+/);
	return {
		ok: false,
		reason: abi?.[0] || output.split('\n')[0] || `exit ${result.status}`,
	};
}

function rebuild() {
	const { command, args, shell } = buildRebuildSpawn(target, {
		moduleName: MODULE,
		win32: isWindows,
		rootDir,
	});
	const result = spawnSync(command, args, {
		cwd: rootDir,
		stdio: 'inherit',
		shell,
	});
	return result.status === 0;
}

const abi = targetAbiVersion();
const cacheFile = cachedBinaryPath(abi);

const first = probe();
if (first.ok) {
	saveToCache(cacheFile);
	console.log(`[native] ${MODULE} loads under ${target}`);
	process.exit(0);
}

if (target === 'electron' && !electronBinary()) {
	console.log(`[native] skipping the ${MODULE} check: ${first.reason}`);
	process.exit(0);
}

if (restoreFromCache(cacheFile)) {
	const cachedProbe = probe();
	if (cachedProbe.ok) {
		console.log(`[native] restored cached ${MODULE} for ${target} (abi ${abi})`);
		process.exit(0);
	}
}

console.log(
	`[native] ${MODULE} does not load under ${target} (${first.reason}); rebuilding for ${target}`
);
if (!rebuild()) {
	console.error(`[native] rebuilding ${MODULE} for ${target} failed`);
	if (isWindows) {
		console.error(
			'[native] if the Maestro app or another process from this checkout is running, it may hold better_sqlite3.node open; close it and run the command again'
		);
	}
	process.exit(1);
}

const second = probe();
if (!second.ok) {
	console.error(
		`[native] ${MODULE} still does not load under ${target} after the rebuild: ${second.reason}`
	);
	process.exit(1);
}
saveToCache(cacheFile);
console.log(`[native] ${MODULE} rebuilt for ${target} and loads`);
