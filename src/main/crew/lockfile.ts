/**
 * Shared Electron-free PID lockfile, serialized stale-lock reclaimer, and
 * `O_NOFOLLOW` atomic file writer for Maestro Crew (`flashmob-config-store`,
 * `model-efficacy-reader`, `crew-cli-bridge`, and `crew-setup-service`).
 *
 * Security & Concurrency Invariants:
 * - Zero `electron` imports (safe in Electron main, `maestro-cli`, and Vitest).
 * - Atomic `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` (`0o600`) lockfile and temp-file
 *   creation with root containment and `fstatSync(fd).isFile()` verification.
 * - Serialized stale-lock reclamation via a companion `.reclaim` lock, verifying inode,
 *   mtime, and token identity before unlinking.
 * - Live-PID protection: NEVER reclaims a lock owned by another live process (`kill(pid, 0)`)
 *   or by an active critical section in this process.
 * - CodeRabbit I23 recovery: performs bounded release retries when unlinking a released lock
 *   fails transiently, and tracks in-process released-but-unlinked orphan tokens so this
 *   process can deterministically reclaim a lock it ALREADY released without ever relaxing
 *   live-PID protection for active holders.
 * - Windows delete-pending is contention: a lock its holder just unlinked refuses a new open
 *   with `EPERM` until every reader closes it, so acquisition waits for it like a held lock.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isTransientFsError } from '../../shared/crossProcessLock';
import { assertPathContainedInRoot } from './path-safety';

// ---------------------------------------------------------------------------
// Constants & In-Process Lock Tracking (CodeRabbit I23)
// ---------------------------------------------------------------------------

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_LOCK_MS = 15_000;
const DEFAULT_DEAD_PID_MIN_AGE_MS = 250;
const DEFAULT_RELEASE_RETRY_COUNT = 4;
const MAX_TRACKED_ORPHAN_TOKENS_PER_LOCK = 64;

const lockSleepBuffer = new Int32Array(new SharedArrayBuffer(4));

/** Lock tokens currently held by an active critical section inside THIS process. */
const activeInProcessLocks = new Map<string, Set<string>>();

/**
 * Lock tokens that THIS process already finished and released, but whose `unlinkSync`
 * failed even after bounded retries (e.g., transient Windows AV/scanner lock).
 * Bounded per lock path so memory can never grow unboundedly.
 */
const releasedOrphanLockTokens = new Map<string, Set<string>>();

interface LockMetadata {
	pid?: number;
	token?: string;
	acquiredAtMs?: number;
}

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface FileLockOptions {
	/** Canonical directory that must contain the lockfile and reclaim lockfile. */
	realDir: string;
	/** Basename of the lockfile (e.g. `.model-profiles.json.lock`). */
	lockFilename: string;
	/** Optional basename of the companion reclaim lock (defaults to `${lockFilename}.reclaim`). */
	reclaimLockFilename?: string;
	/** Human-readable label included in error messages. */
	label: string;
	/** Acquisition deadline in ms (default 5,000). */
	timeoutMs?: number;
	/** Grace period before corrupt/unparseable lock files may be reclaimed (default 15,000). */
	staleLockMs?: number;
	/** Minimum age before inspecting dead-PID locks from other processes (default 250). */
	deadPidMinAgeMs?: number;
	/** Bounded release unlink retry attempts on transient error (default 4). */
	releaseRetryCount?: number;
	/** Platform override for deterministic cross-platform tests. */
	platform?: NodeJS.Platform;
}

export interface StageTempFileOptions {
	realDir: string;
	filename: string;
	data: Buffer | string;
	maxBytes: number;
	platform?: NodeJS.Platform;
	/** Prefix the temp filename with `.` (default `true`). */
	prefixDot?: boolean;
}

export interface WriteFileAtomicOptions extends StageTempFileOptions {
	targetPath: string;
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function buildExclusiveNoFollowFlags(): number {
	let flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
	if (typeof fs.constants.O_NOFOLLOW === 'number') {
		flags |= fs.constants.O_NOFOLLOW;
	}
	return flags;
}

function sleepSyncBounded(ms: number): void {
	const clamped = Math.max(1, Math.min(200, Math.floor(ms)));
	try {
		Atomics.wait(lockSleepBuffer, 0, 0, clamped);
	} catch {
		const deadline = Date.now() + clamped;
		while (Date.now() < deadline) {
			// Fallback spin only if Atomics.wait is unavailable
		}
	}
}

function isDefinitelyDeadExternalPid(pid: unknown): boolean {
	if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return false;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		return code === 'ESRCH';
	}
}

function readLockMetadataSafe(lockPath: string): LockMetadata | null {
	try {
		const stat = fs.lstatSync(lockPath);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 4096) return null;
		const raw = fs.readFileSync(lockPath, 'utf8');
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
		return parsed as LockMetadata;
	} catch {
		return null;
	}
}

function markLockActive(lockPath: string, token: string): void {
	let set = activeInProcessLocks.get(lockPath);
	if (!set) {
		set = new Set();
		activeInProcessLocks.set(lockPath, set);
	}
	set.add(token);
}

function unmarkLockActive(lockPath: string, token: string): void {
	const set = activeInProcessLocks.get(lockPath);
	if (!set) return;
	set.delete(token);
	if (set.size === 0) {
		activeInProcessLocks.delete(lockPath);
	}
}

function recordReleasedOrphanToken(lockPath: string, token: string): void {
	let set = releasedOrphanLockTokens.get(lockPath);
	if (!set) {
		set = new Set();
		releasedOrphanLockTokens.set(lockPath, set);
	}
	set.add(token);
	while (set.size > MAX_TRACKED_ORPHAN_TOKENS_PER_LOCK) {
		const oldest = set.values().next().value;
		if (oldest === undefined) break;
		set.delete(oldest);
	}
}

function clearReleasedOrphanToken(lockPath: string, token: string | undefined): void {
	if (!token) return;
	const set = releasedOrphanLockTokens.get(lockPath);
	if (!set) return;
	set.delete(token);
	if (set.size === 0) {
		releasedOrphanLockTokens.delete(lockPath);
	}
}

function isReleasedSelfOrphan(lockPath: string, meta: LockMetadata | null): boolean {
	if (!meta || meta.pid !== process.pid || typeof meta.token !== 'string' || !meta.token) {
		return false;
	}
	if (activeInProcessLocks.get(lockPath)?.has(meta.token)) {
		return false;
	}
	return releasedOrphanLockTokens.get(lockPath)?.has(meta.token) === true;
}

function isLockMetadataStale(
	lockPath: string,
	meta: LockMetadata | null,
	ageMs: number,
	staleLockMs: number
): boolean {
	if (meta !== null && typeof meta.pid === 'number' && Number.isInteger(meta.pid) && meta.pid > 0) {
		if (meta.pid === process.pid) {
			// Only reclaim a same-PID lock when this process can prove it already released that exact token.
			return isReleasedSelfOrphan(lockPath, meta);
		}
		// Never reclaim a lock solely due to age while its external owner PID is still alive.
		return isDefinitelyDeadExternalPid(meta.pid);
	}
	// Corrupt or unparseable lock metadata is only eligible after the stale grace window.
	return ageMs >= staleLockMs;
}

/**
 * Release a lock file owned by `token` with bounded retries on transient unlink failure.
 * If all retries fail (and the file was not already absent), records `token` in the
 * in-process released-orphan registry so this process can cleanly recover it on the next acquire.
 */
function releaseOwnedLockWithRetries(lockPath: string, token: string, retryCount: number): void {
	unmarkLockActive(lockPath, token);
	const attempts = Math.max(1, Math.min(8, Math.floor(retryCount)));
	let backoffMs = 5;

	for (let attempt = 0; attempt < attempts; attempt += 1) {
		try {
			const meta = readLockMetadataSafe(lockPath);
			if (!meta) {
				// Lock already gone or replaced by unparseable bytes; check if missing.
				try {
					fs.lstatSync(lockPath);
				} catch (statErr) {
					if ((statErr as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
						clearReleasedOrphanToken(lockPath, token);
						return;
					}
				}
				return;
			}
			if (meta.token !== token) {
				clearReleasedOrphanToken(lockPath, token);
				return;
			}
			fs.unlinkSync(lockPath);
			clearReleasedOrphanToken(lockPath, token);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code === 'ENOENT') {
				clearReleasedOrphanToken(lockPath, token);
				return;
			}
			if (attempt + 1 < attempts) {
				sleepSyncBounded(backoffMs);
				backoffMs = Math.min(40, backoffMs * 2);
			}
		}
	}

	// Still could not unlink after bounded retries: mark token as a released self-orphan (CodeRabbit I23).
	recordReleasedOrphanToken(lockPath, token);
}

function tryReclaimStaleLock(params: {
	lockPath: string;
	reclaimLockPath: string;
	flags: number;
	observedIno: number;
	observedMtimeMs: number;
	observedToken: string | undefined;
	staleLockMs: number;
	deadPidMinAgeMs: number;
	releaseRetryCount: number;
	label: string;
}): boolean {
	const reclaimToken = crypto.randomBytes(12).toString('hex');
	let reclaimFd: number | null = null;
	let acquiredReclaim = false;

	try {
		reclaimFd = fs.openSync(params.reclaimLockPath, params.flags, 0o600);
		const fstat = fs.fstatSync(reclaimFd);
		if (!fstat.isFile()) {
			throw new Error(`Unsafe non-regular ${params.label} reclaim lock descriptor`);
		}
		fs.writeSync(
			reclaimFd,
			JSON.stringify({ pid: process.pid, token: reclaimToken, acquiredAtMs: Date.now() }),
			0,
			'utf8'
		);
		fs.closeSync(reclaimFd);
		reclaimFd = null;
		markLockActive(params.reclaimLockPath, reclaimToken);
		acquiredReclaim = true;
	} catch (err) {
		if (reclaimFd !== null) {
			try {
				fs.closeSync(reclaimFd);
			} catch {
				// Ignore close error
			}
			try {
				fs.unlinkSync(params.reclaimLockPath);
			} catch {
				// Best-effort cleanup of reclaim lock created by this attempt
			}
		}
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== 'EEXIST') {
			throw err;
		}
		// Another process is actively reclaiming, or crashed/orphaned the reclaim lock.
		try {
			const reclaimStat = fs.lstatSync(params.reclaimLockPath);
			if (reclaimStat.isSymbolicLink() || !reclaimStat.isFile()) {
				throw new Error(`Unsafe non-regular ${params.label} reclaim lock file`);
			}
			const reclaimAgeMs = Date.now() - reclaimStat.mtimeMs;
			const hasTrackedSelfOrphan = releasedOrphanLockTokens.has(params.reclaimLockPath);
			const reclaimMeta =
				hasTrackedSelfOrphan || reclaimAgeMs >= params.deadPidMinAgeMs
					? readLockMetadataSafe(params.reclaimLockPath)
					: null;
			const selfOrphan = isReleasedSelfOrphan(params.reclaimLockPath, reclaimMeta);
			const reclaimIsStale =
				selfOrphan ||
				(reclaimAgeMs >= params.deadPidMinAgeMs &&
					isLockMetadataStale(
						params.reclaimLockPath,
						reclaimMeta,
						reclaimAgeMs,
						params.staleLockMs
					));
			if (reclaimIsStale) {
				try {
					fs.unlinkSync(params.reclaimLockPath);
					clearReleasedOrphanToken(params.reclaimLockPath, reclaimMeta?.token);
				} catch (unlinkErr) {
					const unlinkCode = (unlinkErr as NodeJS.ErrnoException | null)?.code;
					if (unlinkCode !== 'ENOENT') {
						throw unlinkErr;
					}
				}
			}
		} catch (statErr) {
			const statCode = (statErr as NodeJS.ErrnoException | null)?.code;
			if (statCode !== 'ENOENT') {
				throw statErr;
			}
		}
		return false;
	}

	try {
		let currentStat: fs.Stats;
		try {
			currentStat = fs.lstatSync(params.lockPath);
		} catch (statErr) {
			const statCode = (statErr as NodeJS.ErrnoException | null)?.code;
			if (statCode === 'ENOENT') {
				return false;
			}
			throw statErr;
		}
		if (currentStat.isSymbolicLink() || !currentStat.isFile()) {
			throw new Error(`Unsafe non-regular ${params.label} lock file`);
		}
		const currentMeta = readLockMetadataSafe(params.lockPath);
		const currentAgeMs = Date.now() - currentStat.mtimeMs;
		const stillStale = isLockMetadataStale(
			params.lockPath,
			currentMeta,
			currentAgeMs,
			params.staleLockMs
		);
		const sameIno =
			params.observedIno !== 0 && currentStat.ino !== 0
				? currentStat.ino === params.observedIno
				: true;
		const sameMtime = currentStat.mtimeMs === params.observedMtimeMs;
		const sameToken = currentMeta?.token === params.observedToken;
		if (!stillStale || !sameIno || !sameMtime || !sameToken) {
			return false;
		}
		try {
			fs.unlinkSync(params.lockPath);
			clearReleasedOrphanToken(params.lockPath, currentMeta?.token);
			return true;
		} catch (unlinkErr) {
			const unlinkCode = (unlinkErr as NodeJS.ErrnoException | null)?.code;
			if (unlinkCode === 'ENOENT') {
				clearReleasedOrphanToken(params.lockPath, currentMeta?.token);
				return false;
			}
			throw unlinkErr;
		}
	} finally {
		if (acquiredReclaim) {
			releaseOwnedLockWithRetries(params.reclaimLockPath, reclaimToken, params.releaseRetryCount);
		}
	}
}

// ---------------------------------------------------------------------------
// Public API: Cross-Process Lockfile
// ---------------------------------------------------------------------------

/**
 * Execute `fn` while holding an exclusive `O_CREAT | O_EXCL | O_NOFOLLOW` PID lockfile
 * inside `options.realDir`, with serialized stale-lock reclamation and CodeRabbit I23
 * bounded-retry + self-orphan recovery.
 */
export function withFileLock<T>(options: FileLockOptions, fn: () => T): T {
	const platform = options.platform ?? process.platform;
	const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
	const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
	const deadPidMinAgeMs = options.deadPidMinAgeMs ?? DEFAULT_DEAD_PID_MIN_AGE_MS;
	const releaseRetryCount = options.releaseRetryCount ?? DEFAULT_RELEASE_RETRY_COUNT;
	const reclaimLockFilename = options.reclaimLockFilename ?? `${options.lockFilename}.reclaim`;

	const lockContained = assertPathContainedInRoot(
		path.join(options.realDir, options.lockFilename),
		options.realDir,
		{ allowMissing: true, platform }
	);
	if (!lockContained.ok) {
		throw new Error(`Unsafe ${options.label} lock path: ${lockContained.detail}`);
	}
	const reclaimContained = assertPathContainedInRoot(
		path.join(options.realDir, reclaimLockFilename),
		options.realDir,
		{ allowMissing: true, platform }
	);
	if (!reclaimContained.ok) {
		throw new Error(`Unsafe ${options.label} reclaim lock path: ${reclaimContained.detail}`);
	}

	const lockPath = lockContained.realPath;
	const reclaimLockPath = reclaimContained.realPath;
	const token = crypto.randomBytes(12).toString('hex');
	const flags = buildExclusiveNoFollowFlags();

	// Elsewhere these codes are a real permission problem, which must fail at once.
	const isBusyRefusal = (err: unknown): boolean => platform === 'win32' && isTransientFsError(err);

	const deadline = Date.now() + timeoutMs;
	let backoffMs = 5;
	let reclaimAttempts = 0;
	let acquired = false;

	while (!acquired) {
		let fd: number | null = null;
		try {
			fd = fs.openSync(lockPath, flags, 0o600);
			const fstat = fs.fstatSync(fd);
			if (!fstat.isFile()) {
				throw new Error(`${options.label} lock descriptor is not a regular file`);
			}
			const ownerBuf = Buffer.from(
				JSON.stringify({ pid: process.pid, token, acquiredAtMs: Date.now() }),
				'utf8'
			);
			let offset = 0;
			while (offset < ownerBuf.length) {
				const written = fs.writeSync(fd, ownerBuf, offset, ownerBuf.length - offset);
				if (written <= 0) {
					throw new Error(`${options.label} lock owner record write incomplete`);
				}
				offset += written;
			}
			fs.closeSync(fd);
			fd = null;
			markLockActive(lockPath, token);
			acquired = true;
		} catch (err) {
			// Only a refused open is contention; a lock we created and could not write is not.
			let busyRefusal = fd === null && isBusyRefusal(err) ? err : null;
			if (fd !== null) {
				try {
					fs.closeSync(fd);
				} catch {
					// Ignore close error
				}
				try {
					fs.unlinkSync(lockPath);
				} catch {
					// Best-effort cleanup of lock created by this attempt
				}
			}
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code !== 'EEXIST' && busyRefusal === null) {
				throw err;
			}

			let reclaimedStale = false;
			try {
				const existingStat = fs.lstatSync(lockPath);
				if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
					throw new Error(`Unsafe non-regular ${options.label} lock file`);
				}
				const ageMs = Date.now() - existingStat.mtimeMs;
				const hasTrackedSelfOrphan = releasedOrphanLockTokens.has(lockPath);
				const meta =
					hasTrackedSelfOrphan || ageMs >= deadPidMinAgeMs ? readLockMetadataSafe(lockPath) : null;
				const selfOrphan = isReleasedSelfOrphan(lockPath, meta);
				const isStale =
					selfOrphan ||
					(ageMs >= deadPidMinAgeMs && isLockMetadataStale(lockPath, meta, ageMs, staleLockMs));
				if (isStale) {
					reclaimedStale = tryReclaimStaleLock({
						lockPath,
						reclaimLockPath,
						flags,
						observedIno: existingStat.ino,
						observedMtimeMs: existingStat.mtimeMs,
						observedToken: meta?.token,
						staleLockMs,
						deadPidMinAgeMs,
						releaseRetryCount,
						label: options.label,
					});
					if (reclaimedStale) {
						reclaimAttempts += 1;
					}
				}
			} catch (statErr) {
				const statCode = (statErr as NodeJS.ErrnoException | null)?.code;
				if (isBusyRefusal(statErr)) {
					busyRefusal = statErr;
				} else if (statCode !== 'ENOENT') {
					throw statErr;
				}
			}

			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) {
				// Still refused at the deadline: a permission problem, so say that, not "timed out".
				if (busyRefusal !== null) throw busyRefusal;
				throw new Error(`Timed out acquiring ${options.label} lock`);
			}
			if (!reclaimedStale || reclaimAttempts > 1) {
				sleepSyncBounded(Math.min(backoffMs, remainingMs));
				backoffMs = Math.min(40, backoffMs * 2);
			}
		}
	}

	try {
		return fn();
	} finally {
		releaseOwnedLockWithRetries(lockPath, token, releaseRetryCount);
	}
}

// ---------------------------------------------------------------------------
// Public API: `O_NOFOLLOW` Atomic Writers
// ---------------------------------------------------------------------------

/** Verify `targetPath` is either missing or a regular non-symlink file. */
export function assertTargetRegularOrMissing(targetPath: string, label: string): void {
	try {
		const targetStat = fs.lstatSync(targetPath);
		if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
			throw new Error(`Target ${label} became unsafe prior to rename`);
		}
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== 'ENOENT') throw err;
	}
}

/**
 * Write `data` into a freshly created `O_CREAT | O_EXCL | O_NOFOLLOW` (`0o600`) temp file
 * inside `realDir`, `fsyncSync`, close, and return the staged temp path.
 */
export function stageTempFileNoFollow(options: StageTempFileOptions): string {
	const buf = Buffer.isBuffer(options.data) ? options.data : Buffer.from(options.data, 'utf8');
	if (buf.length > options.maxBytes) {
		throw new Error(
			`Serialized ${options.filename} exceeds maximum allowed size (${options.maxBytes} bytes)`
		);
	}

	const prefix = options.prefixDot === false ? '' : '.';
	const tmpName = `${prefix}${options.filename}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	const tmpPath = path.join(options.realDir, tmpName);
	const tmpContained = assertPathContainedInRoot(tmpPath, options.realDir, {
		allowMissing: true,
		platform: options.platform,
	});
	if (!tmpContained.ok) {
		throw new Error(`Unsafe temp path for ${options.filename}: ${tmpContained.detail}`);
	}

	const flags = buildExclusiveNoFollowFlags();
	let fd: number | null = null;
	try {
		fd = fs.openSync(tmpContained.realPath, flags, 0o600);
		const fstat = fs.fstatSync(fd);
		if (!fstat.isFile()) {
			throw new Error(`Temp file descriptor for ${options.filename} is not a regular file`);
		}
		let written = 0;
		while (written < buf.length) {
			const n = fs.writeSync(fd, buf, written, buf.length - written);
			if (n <= 0) {
				throw new Error(`Short write while staging ${options.filename}`);
			}
			written += n;
		}
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = null;
		return tmpContained.realPath;
	} catch (err) {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close error
			}
		}
		try {
			fs.unlinkSync(tmpContained.realPath);
		} catch {
			// Best-effort cleanup
		}
		throw err;
	}
}

/**
 * Atomically replace `targetPath` via `O_NOFOLLOW` temp file + `fsyncSync` + `renameSync`
 * + best-effort `0o600` POSIX permissions.
 */
export function writeFileAtomicNoFollow(options: WriteFileAtomicOptions): void {
	const tmpPath = stageTempFileNoFollow(options);
	try {
		assertTargetRegularOrMissing(options.targetPath, options.filename);
		fs.renameSync(tmpPath, options.targetPath);
		if (process.platform !== 'win32') {
			try {
				fs.chmodSync(options.targetPath, 0o600);
			} catch {
				// Best-effort permission hardening
			}
		}
	} catch (err) {
		try {
			fs.unlinkSync(tmpPath);
		} catch {
			// Best-effort cleanup
		}
		throw err;
	}
}
