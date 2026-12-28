/**
 * Cross-process lock for the agent-run store (F0 write-safety).
 *
 * The store's mutating operations are read-modify-write on shared JSON/JSONL
 * files that BOTH the Electron main process and the CLI (`pianola orchestrate`,
 * `send`, batch) touch. `atomicWriteJson` guarantees no partial file, but two
 * processes interleaving read-then-write still lose the loser's update. This
 * lock serializes every mutation across processes so the last-write-wins race
 * cannot drop a record.
 *
 * Mechanism: the shared {@link withFileLockSync} lock file. It reclaims a lock
 * whose holder is proven dead (ESRCH, or a recycled pid) at once, and one held
 * past the stale window otherwise. The earlier private `mkdir` lock could only
 * judge staleness by age, so a lock left by a crashed app blocked every store
 * write for 30 seconds after a relaunch. The store API is synchronous, so each
 * of those writes spun the main thread until its 5 second timeout: a frozen UI
 * at startup and on every agent spawn and exit.
 *
 * Runtime: `src/cli/` is allowed fs. The pure shared core stays untouched.
 */

import * as path from 'path';
import { FileLockTimeoutError, withFileLockSync } from '../../shared/crossProcessLock';
import { getConfigDirectory } from './storage';

/**
 * A FILE, so it cannot collide with the directory older builds created at
 * `maestro-agent-store.lock`. A leftover directory from a crashed older build is
 * simply never consulted.
 */
const LOCK_FILE_NAME = 'maestro-agent-store.lock.json';
const DEFAULT_TIMEOUT_MS = 5000;
/** A lock held longer than this is treated as abandoned even if its holder is alive. */
const STALE_LOCK_MS = 30_000;

export interface StoreLockOptions {
	timeoutMs?: number;
}

/**
 * Run `fn` while holding the exclusive agent-run store lock. Releases the lock
 * even if `fn` throws. Throws if the lock cannot be acquired within the timeout.
 */
export function withStoreLock<T>(fn: () => T, options: StoreLockOptions = {}): T {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const lockPath = path.join(getConfigDirectory(), LOCK_FILE_NAME);
	try {
		return withFileLockSync(lockPath, fn, { timeoutMs, staleMs: STALE_LOCK_MS });
	} catch (error) {
		// Only OUR acquisition timing out is renamed; anything `fn` throws passes through.
		if (!(error instanceof FileLockTimeoutError) || error.lockPath !== lockPath) throw error;
		const holder = error.holder ? ` (held by pid ${error.holder.pid})` : '';
		throw new Error(`agent-run store lock timeout after ${timeoutMs}ms${holder}`);
	}
}
