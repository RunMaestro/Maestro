/**
 * The branch cascade's lock: one cascade at a time, and a way for `release.mjs`
 * to see that one is still moving commits. The file holds the owner's pid, so a
 * lock left by a dead process counts as free.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passesDir } from './push-pass.mjs';

export const CASCADE_LOCK = path.join(os.tmpdir(), 'maestro-cascade.lock');

/**
 * The same kind of lock for `land.mjs`, which moves the same branches. Each of the
 * two takes its own lock first and then looks at the other's, so they cannot both
 * miss each other. The lander gives way; the cascade waits.
 */
export const LAND_LOCK = path.join(passesDir(), 'land.lock');

const readLock = (file) => {
	try {
		return fs.readFileSync(file, 'utf-8');
	} catch (error) {
		if (error.code === 'ENOENT') return '';
		throw error;
	}
};

/** The pid of the cascade that is running, or null. */
export function runningCascadePid(file = CASCADE_LOCK) {
	const owner = Number(readLock(file));
	return owner && spawnSync('kill', ['-0', String(owner)]).status === 0 ? owner : null;
}

/** Take the lock. Returns the pid of the cascade that holds it, or null when it is now ours. */
export function takeCascadeLock(file = CASCADE_LOCK) {
	try {
		fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
	} catch (error) {
		if (error.code !== 'EEXIST') throw error;
		const owner = runningCascadePid(file);
		if (owner) return owner;
		fs.writeFileSync(file, String(process.pid));
	}
	return null;
}

/** Only this process's own lock: another cascade may start while this one waits for an answer. */
export function releaseCascadeLock(file = CASCADE_LOCK) {
	if (readLock(file) === String(process.pid)) fs.rmSync(file, { force: true });
}
