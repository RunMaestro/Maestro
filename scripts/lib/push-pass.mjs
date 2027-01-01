/**
 * Remembers which git trees passed the whole of `validate:push`, so pushing the
 * same tree again does not test it again.
 *
 * A pass is only as good as what it was run against, so the key covers the tree,
 * its lockfile, the packages that were really installed (a worktree's
 * node_modules can lag its lockfile), and the Node version. Anything that cannot
 * be established gives a null key, which is never recorded and never matches.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const passesDir = () =>
	process.env.MAESTRO_CHECKS_DIR || path.join(os.homedir(), '.cache', 'maestro-checks');

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const git = (cwd, ...args) =>
	execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** The key a pass of `commit` would have with the packages installed in `cwd`, or null. */
export function passKey(cwd, commit = 'HEAD') {
	try {
		return sha256(
			JSON.stringify({
				tree: git(cwd, 'rev-parse', '--verify', `${commit}^{tree}`),
				lockfile: git(cwd, 'rev-parse', '--verify', `${commit}:package-lock.json`),
				// npm's own record of what it installed.
				installed: sha256(fs.readFileSync(path.join(cwd, 'node_modules', '.package-lock.json'))),
				node: `${process.version}-${process.platform}-${process.arch}`,
			})
		);
	} catch {
		return null;
	}
}

/** `passKey` of HEAD, or null when the files in `cwd` are not exactly HEAD's. */
export function cleanPassKey(cwd) {
	try {
		if (git(cwd, 'status', '--porcelain', '--untracked-files=all')) return null;
	} catch {
		return null;
	}
	return passKey(cwd);
}

/** The file that records this pass. It exists only once the pass happened. */
export const passFile = (key) => path.join(passesDir(), `${key}.json`);

export const hasPass = (key) => key !== null && fs.existsSync(passFile(key));

export function recordPass(key, cwd) {
	fs.mkdirSync(passesDir(), { recursive: true });
	const pass = { commit: git(cwd, 'rev-parse', 'HEAD'), cwd, at: new Date().toISOString() };
	fs.writeFileSync(passFile(key), `${JSON.stringify(pass)}\n`);
}
