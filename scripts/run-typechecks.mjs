#!/usr/bin/env node
/**
 * Run all three TypeScript project checks (`lint`, `main`, `cli`) in parallel
 * with incremental build caches under `node_modules/.cache/tsc-*.tsbuildinfo`.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const cacheDir = path.join(rootDir, 'node_modules', '.cache');
fs.mkdirSync(cacheDir, { recursive: true });

const tscEntry = path.join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');

const configs = [
	{
		name: 'lint',
		args: [
			'-p',
			'tsconfig.lint.json',
			'--noEmit',
			'--incremental',
			'--tsBuildInfoFile',
			path.join(cacheDir, 'tsc-lint.tsbuildinfo'),
		],
	},
	{
		name: 'main',
		args: [
			'-p',
			'tsconfig.main.json',
			'--noEmit',
			'--incremental',
			'--tsBuildInfoFile',
			path.join(cacheDir, 'tsc-main.tsbuildinfo'),
		],
	},
	{
		name: 'cli',
		args: [
			'-p',
			'tsconfig.cli.json',
			'--noEmit',
			'--incremental',
			'--tsBuildInfoFile',
			path.join(cacheDir, 'tsc-cli.tsbuildinfo'),
		],
	},
];

function runTsc({ name, args }) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [tscEntry, ...args], {
			cwd: rootDir,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let out = '';
		child.stdout.on('data', (d) => (out += String(d)));
		child.stderr.on('data', (d) => (out += String(d)));
		child.once('error', (err) => resolve({ name, code: 1, out: `${out}\n${err.message}` }));
		child.once('close', (code) => resolve({ name, code: code ?? 1, out }));
	});
}

const results = await Promise.all(configs.map(runTsc));
let failed = false;
for (const res of results) {
	if (res.out.trim()) {
		if (res.code !== 0) process.stderr.write(`\n[tsc:${res.name}]\n${res.out.trim()}\n`);
		else process.stdout.write(res.out);
	}
	if (res.code !== 0) failed = true;
}

process.exitCode = failed ? 1 : 0;
