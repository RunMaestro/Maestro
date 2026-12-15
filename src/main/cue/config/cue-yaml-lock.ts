/**
 * Shared per-projectRoot async and cross-process serialization lock for all
 * `cue.yaml` writers.
 *
 * Every surface that mutates `<projectRoot>/.maestro/cue.yaml` (CueEngine
 * remote toggles & saveSettings, IPC `cue:writeYaml` / `cue:deleteYaml`,
 * `cue-scheduled-tasks`, `cue-subscription-edit`, `cue-pipeline-rename`,
 * `cue-self-destruct`, and offline CLI `cue settings set`) routes its
 * read-modify-write cycle through {@link withCueYamlLock} or
 * {@link withCueYamlLocks}. This prevents concurrent in-process writers AND
 * concurrent offline CLI processes from racing each other and silently
 * clobbering edits.
 *
 * Re-entrancy: uses `AsyncLocalStorage` carrying an acquisition token per held
 * key, backed by an active-token set. A nested call made while the owning lock
 * acquisition is still active re-enters without deadlocking; once the owning
 * acquisition finishes, its token is invalidated so detached callbacks that
 * inherited the async context must queue like any other caller.
 *
 * Cross-process coordination: when `projectRoot` exists as a writable
 * directory, an atomic `O_CREAT | O_EXCL` lock file at
 * `<projectRoot>/.maestro/.cue-yaml.lock` serializes writers across OS
 * processes, with PID/age stale-lock recovery and jittered backoff.
 *
 * Error isolation: a rejected job does not poison subsequent queued writers -
 * the next queued job runs regardless of how the previous settled.
 *
 * Electron-free so desktop, standalone headless engine, and CLI share it.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPidAlive } from '../../../shared/cli-server-discovery';
import { MAESTRO_DIR } from '../../../shared/maestro-paths';
import { realpathThroughAncestor } from '../../../shared/pathUtils';

const LOCK_FILENAME = '.cue-yaml.lock';
/** Lock files older than this are treated as abandoned even if PID was recycled. */
const STALE_LOCK_MS = 60_000;
/** Grace window before an unparseable/empty lock file is treated as a crashed write. */
const CORRUPT_LOCK_GRACE_MS = 2_000;
/** Maximum total time to wait for another process to release `.cue-yaml.lock`. */
const LOCK_ACQUIRE_TIMEOUT_MS = 15_000;
const INITIAL_BACKOFF_MS = 10;
const MAX_BACKOFF_MS = 60;

interface FileLockPayload {
	pid: number;
	token: string;
	acquiredAt: number;
}

interface CrossProcessLockHandle {
	release(): void;
}

const heldLocksStorage = new AsyncLocalStorage<Map<string, symbol>>();
const activeLockTokens = new Set<symbol>();
const yamlWriteChains = new Map<string, Promise<unknown>>();

export function normalizeCueYamlRootKey(projectRoot: string): string {
	return realpathThroughAncestor(path.resolve(projectRoot));
}

function normalizeRootKey(projectRoot: string): string {
	return normalizeCueYamlRootKey(projectRoot);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

function readLockPayload(lockPath: string): FileLockPayload | null {
	try {
		const raw = fs.readFileSync(lockPath, 'utf-8');
		const parsed = JSON.parse(raw) as Partial<FileLockPayload>;
		if (
			typeof parsed.pid === 'number' &&
			typeof parsed.token === 'string' &&
			typeof parsed.acquiredAt === 'number'
		) {
			return parsed as FileLockPayload;
		}
		return null;
	} catch {
		return null;
	}
}

function isLockFileStale(lockPath: string, now: number): boolean {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(lockPath);
	} catch {
		return false;
	}
	const payload = readLockPayload(lockPath);
	if (payload) {
		if (now - payload.acquiredAt > STALE_LOCK_MS) return true;
		if (payload.pid !== process.pid && !isPidAlive(payload.pid)) return true;
		return false;
	}
	// File exists but is empty or invalid JSON: wait briefly in case the creator
	// just opened it with O_EXCL and has not finished writing its payload yet.
	return now - stat.mtimeMs > CORRUPT_LOCK_GRACE_MS;
}

function isNonLockableRootError(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | undefined)?.code;
	if (!code) return false;
	if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EROFS') {
		return true;
	}
	// On Windows, EPERM can occur transiently on lock contention; only treat EPERM
	// as non-writable on non-Windows platforms.
	return code === 'EPERM' && process.platform !== 'win32';
}

async function acquireCrossProcessLock(rootKey: string): Promise<CrossProcessLockHandle | null> {
	let rootStat: fs.Stats;
	try {
		rootStat = fs.statSync(rootKey);
	} catch {
		// Non-existent root (e.g. unit tests with virtual paths): keep in-process lock only.
		return null;
	}
	if (!rootStat.isDirectory()) return null;

	const maestroDir = path.join(rootKey, MAESTRO_DIR);
	let createdMaestroDir = false;
	if (!fs.existsSync(maestroDir)) {
		try {
			fs.mkdirSync(maestroDir, { recursive: true });
			createdMaestroDir = true;
		} catch (err) {
			if (isNonLockableRootError(err)) return null;
			throw err;
		}
	}

	const lockPath = path.join(maestroDir, LOCK_FILENAME);
	const token = crypto.randomBytes(12).toString('hex');
	const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
	let backoffMs = INITIAL_BACKOFF_MS;

	while (true) {
		try {
			const fd = fs.openSync(
				lockPath,
				fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
				0o600
			);
			try {
				const payload: FileLockPayload = {
					pid: process.pid,
					token,
					acquiredAt: Date.now(),
				};
				fs.writeFileSync(fd, JSON.stringify(payload), 'utf-8');
			} finally {
				fs.closeSync(fd);
			}
			return {
				release() {
					try {
						const current = readLockPayload(lockPath);
						if (!current || current.token === token) {
							fs.unlinkSync(lockPath);
						}
					} catch {
						// Already removed or inaccessible.
					}
					if (createdMaestroDir) {
						try {
							fs.rmdirSync(maestroDir);
						} catch {
							// Non-empty (e.g. caller created cue.yaml) or already gone.
						}
					}
				},
			};
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (isNonLockableRootError(err)) {
				if (createdMaestroDir) {
					try {
						fs.rmdirSync(maestroDir);
					} catch {
						// Ignore cleanup failure.
					}
				}
				return null;
			}
			const isContention =
				code === 'EEXIST' ||
				(process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY'));
			if (!isContention) {
				throw err;
			}
			const now = Date.now();
			if (code === 'EEXIST' && isLockFileStale(lockPath, now)) {
				try {
					fs.unlinkSync(lockPath);
				} catch {
					// Another process beat us to removing the stale lock; retry loop.
				}
				continue;
			}
			if (now >= deadline) {
				throw new Error(`Timed out waiting for cue.yaml lock at ${lockPath}`);
			}
			const jitter = Math.floor(Math.random() * 10);
			await sleep(Math.min(backoffMs + jitter, Math.max(1, deadline - now)));
			backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
		}
	}
}

/**
 * Execute `work` exclusively for `projectRoot` relative to all other
 * `withCueYamlLock` callers targeting the same resolved path (both in-process
 * and across processes).
 */
export async function withCueYamlLock<T>(
	projectRoot: string,
	work: () => T | Promise<T>
): Promise<T> {
	const key = normalizeRootKey(projectRoot);
	const held = heldLocksStorage.getStore();
	const heldToken = held?.get(key);
	if (heldToken !== undefined && activeLockTokens.has(heldToken)) {
		return await work();
	}

	const prev = yamlWriteChains.get(key) ?? Promise.resolve();
	const run = async (): Promise<T> => {
		const crossProcessLock = await acquireCrossProcessLock(key);
		const token = Symbol(key);
		activeLockTokens.add(token);
		const nextHeld = new Map(held);
		nextHeld.set(key, token);
		try {
			return await heldLocksStorage.run(nextHeld, () => Promise.resolve().then(work));
		} finally {
			activeLockTokens.delete(token);
			crossProcessLock?.release();
		}
	};

	const next = prev.then(run, run);
	yamlWriteChains.set(key, next);
	try {
		return await next;
	} finally {
		if (yamlWriteChains.get(key) === next) {
			yamlWriteChains.delete(key);
		}
	}
}

/**
 * Acquire locks for all `projectRoots` in deterministic sorted order for the
 * entire duration of `work`, preventing interleaving and AB-BA deadlocks across
 * multi-root operations (such as pipeline renames and offline settings updates).
 */
export async function withCueYamlLocks<T>(
	projectRoots: readonly string[],
	work: () => T | Promise<T>
): Promise<T> {
	const byKey = new Map<string, string>();
	for (const root of projectRoots) {
		if (!root) continue;
		const key = normalizeRootKey(root);
		if (!byKey.has(key)) byKey.set(key, key);
	}
	const sortedKeys = Array.from(byKey.keys()).sort();
	const acquireAt = (index: number): Promise<T> => {
		if (index >= sortedKeys.length) {
			return Promise.resolve().then(work);
		}
		return withCueYamlLock(sortedKeys[index], () => acquireAt(index + 1));
	};
	return acquireAt(0);
}
