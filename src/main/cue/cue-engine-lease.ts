/**
 * Cross-process lease that keeps ONE Cue engine per data directory.
 *
 * Every Cue engine that opens a given `cue.db` fires every subscription in that
 * directory's agents. Production launches are serialized by Electron's
 * single-instance lock, but nothing stopped two processes sharing a data
 * directory otherwise: two `npm run dev` windows (no single-instance lock in
 * dev), or `dev:prod-data` next to a running production app. Each ran its own
 * engine, so every trigger dispatched twice, and each engine's heartbeat kept
 * `cue_heartbeat.last_seen` fresh for the other, hiding real sleep gaps from
 * the reconciler.
 *
 * The lease is a small JSON file next to `cue.db`:
 * `{ pid, startToken, instanceId, acquiredAt, heartbeatAt, version }`.
 *
 * - **Acquire** writes the full record to a unique sibling temp file and
 *   publishes it with `fs.linkSync` (no-replace on POSIX and NTFS, so a
 *   hard-linked lease file is either absent or complete; filesystems without
 *   hard links fall back to `O_CREAT | O_EXCL` under the guard lock, which
 *   serializes cooperating callers but is not atomic across an abrupt exit).
 * - **Reclaim** only from a holder that cannot be running an engine: its
 *   process is proven dead (ESRCH, or the pid was recycled - see
 *   `processIdentity.ts`), it is this same process (a leftover from an earlier
 *   engine cycle), or this process holds Electron's single-instance lock for the
 *   data directory when `probeProcess()` returns `'unknown'`. Only where
 *   the holder's identity cannot be verified (no start token, i.e. Windows) does
 *   an expired `heartbeatAt` count as death. A live, verified holder is never
 *   reclaimed on age alone, so a laptop waking from a long sleep does not lose
 *   its lease to a process that started a moment earlier.
 * - **Renew** rides the engine's 30s heartbeat tick and refreshes
 *   `heartbeatAt`. If the file no longer names us, a peer reclaimed it and is
 *   now the engine, so renew reports the loss and the engine stops. A file
 *   that names nobody (empty or partial, left by a crash) is written back with
 *   our record, since every cooperating writer publishes under the guard.
 * - **Release** removes the file only while it still names us.
 * - **Guard** serializes acquire's create/verdict/reclaim, `renew()`, and
 *   `release()` under a short sibling lock (`${lockPath}.guard`) so no two
 *   check-then-act steps can interleave. `acquire()` and `renew()` use a 500ms
 *   guard timeout; `release()` uses 2,000ms because it runs only on stop/quit
 *   and leaving a live process's lease behind at runtime blocks other instances.
 *
 * ## Known limits
 *
 * - **Guard crash recovery:** `${lockPath}.guard` is itself a file lock
 *   (`withFileLockSync`), so its crash recovery depends on `staleMs` (10s
 *   default). Because the guard is only held for a few synchronous file
 *   operations (milliseconds), age-based guard reclaim only fires after a
 *   process crash or freeze while holding the guard.
 * - **Bounded main-thread wait:** `acquire()`, `renew()`, and `release()` are
 *   synchronous and wait on the guard with `sleepSync`: up to 500ms for
 *   `acquire()`/`renew()` (650ms with Windows `atomicWriteFileSync` rename
 *   retries) and up to 2,000ms for `release()` (2,150ms with Windows
 *   `unlinkWithRetry` retries).
 * - **Release on guard timeout:** if `release()` still times out on the guard
 *   after 2,000ms when Cue is switched off at runtime (while the process stays
 *   alive), it skips the unlink so it never throws; a verified-token lease
 *   remains on disk blocking other instances until this process exits, whereas
 *   a tokenless lease (Windows) becomes reclaimable once `leaseTtlMs` expires.
 * - **Windows TTL:** on Windows without a `startToken`, an engine paused past
 *   `leaseTtlMs` can still be reclaimed by a peer and discover the loss on its
 *   next `renew()`, at most one heartbeat window later.
 */

import * as crypto from 'crypto';
import fs from 'fs';
import {
	atomicWriteFileSync,
	FileLockTimeoutError,
	unlinkWithRetry,
	withFileLockSync,
} from '../../shared/crossProcessLock';
import {
	currentProcessIdentity,
	isCurrentProcess,
	probeProcess,
	type ProcessIdentity,
} from '../../shared/processIdentity';
import { formatUnreadableLeaseReason } from '../../shared/cue/lease-reason';

export interface CueEngineLeaseRecord extends ProcessIdentity {
	instanceId: string;
	acquiredAt: number;
	heartbeatAt: number;
	/** App version of the holder, for diagnostics. */
	version?: string;
}

export type CueEngineLeaseResult =
	| { ok: true }
	| { ok: false; holder: CueEngineLeaseRecord | null; reason: string; unreadable?: boolean };

export interface CueEngineLease {
	/** Take the lease, or report who holds it. Idempotent while held. */
	acquire(): CueEngineLeaseResult;
	/**
	 * Refresh `heartbeatAt`. Returns `false` when the lease has been lost to a
	 * peer (the caller must stop its engine). Throws on unexpected I/O errors.
	 */
	renew(): boolean;
	/** Drop the lease if we still hold it. Never throws. */
	release(): void;
}

export interface CueEngineLeaseOptions {
	/** Absolute path of the lease file, normally `<userData>/cue-engine.lock`. */
	lockPath: string;
	version?: string;
	/**
	 * True when this process holds Electron's single-instance lock for the data
	 * directory (`app.hasSingleInstanceLock()`). Used when `probeProcess()`
	 * returns `'unknown'` (inconclusive); a verified live holder or a live PID
	 * without a start token is never overridden by this flag.
	 */
	ownsDataDirectory?: () => boolean;
	/** Heartbeat age past which an UNVERIFIABLE holder counts as dead. */
	leaseTtlMs?: number;
}

/**
 * Three missed heartbeats (`HEARTBEAT_INTERVAL_MS` is 30s). Not imported from
 * `cue-heartbeat.ts` so this module stays free of the database dependency.
 */
export const CUE_ENGINE_LEASE_TTL_MS = 90_000;
const GUARD_TIMEOUT_MS = 500;
const RELEASE_GUARD_TIMEOUT_MS = 2_000;
const UNSUPPORTED_LINK_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

let tempSequence = 0;

/**
 * `null` means no usable record: the file is absent, or it exists and is not yet
 * parseable (a peer between its create and its write).
 *
 * Any other I/O failure THROWS. An EBUSY from a Windows scanner, an EPERM, an
 * EMFILE: none of them say anything about who holds the lease, and reporting
 * them as "somebody else does" is enough to switch Cue off with no peer in
 * sight.
 */
function readLease(lockPath: string): CueEngineLeaseRecord | null {
	let raw: string;
	try {
		raw = fs.readFileSync(lockPath, 'utf-8');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw err;
	}
	try {
		const parsed = JSON.parse(raw) as Partial<CueEngineLeaseRecord>;
		if (
			typeof parsed.pid === 'number' &&
			typeof parsed.instanceId === 'string' &&
			typeof parsed.acquiredAt === 'number' &&
			typeof parsed.heartbeatAt === 'number'
		) {
			return parsed as CueEngineLeaseRecord;
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * The `instanceId` a lease file names when `readLease` could not accept it as
 * a record (a peer on a build with another record shape), or `null` when the
 * file is empty, partial, or not JSON. Read failures throw, as in `readLease`.
 */
function unparsedInstanceId(lockPath: string): string | null {
	const raw = fs.readFileSync(lockPath, 'utf-8');
	try {
		const parsed = JSON.parse(raw) as { instanceId?: unknown } | null;
		return typeof parsed?.instanceId === 'string' ? parsed.instanceId : null;
	} catch {
		return null;
	}
}

function tryCreateWx(lockPath: string, contents: string): boolean {
	let fd: number;
	try {
		fd = fs.openSync(lockPath, 'wx');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
		throw err;
	}
	try {
		fs.writeSync(fd, contents);
	} finally {
		fs.closeSync(fd);
	}
	return true;
}

/**
 * Publish a complete lease record without replacing an existing file.
 * Writes to a unique sibling temp file and hard-links it to `lockPath`
 * (atomic no-replace on POSIX and NTFS, guaranteeing absent-or-complete).
 * Falls back to `wx` on filesystems without hard links, which creates the file
 * before writing and relies on the guard lock to serialize cooperating callers.
 */
function tryPublishLease(lockPath: string, record: CueEngineLeaseRecord): boolean {
	const contents = JSON.stringify(record);
	const tmpPath = `${lockPath}.${process.pid}.${++tempSequence}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	fs.writeFileSync(tmpPath, contents, { encoding: 'utf-8' });
	try {
		fs.linkSync(tmpPath, lockPath);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'EEXIST') return false;
		if (code && UNSUPPORTED_LINK_CODES.has(code)) {
			return tryCreateWx(lockPath, contents);
		}
		throw err;
	} finally {
		try {
			fs.unlinkSync(tmpPath);
		} catch {
			// Best effort temp cleanup.
		}
	}
}

function describeHolder(holder: CueEngineLeaseRecord): string {
	const version = holder.version ? ` v${holder.version}` : '';
	const date = new Date(holder.heartbeatAt);
	const heartbeat = Number.isNaN(date.getTime()) ? String(holder.heartbeatAt) : date.toISOString();
	return `pid ${holder.pid}${version}, last heartbeat ${heartbeat}`;
}

export function createCueEngineLease(options: CueEngineLeaseOptions): CueEngineLease {
	const { lockPath, version } = options;
	const leaseTtlMs = options.leaseTtlMs ?? CUE_ENGINE_LEASE_TTL_MS;
	const guardPath = `${lockPath}.guard`;
	let held: CueEngineLeaseRecord | null = null;

	/**
	 * Whether `holder` cannot be running an engine. `null` means the file exists
	 * but is unparseable (corrupt/abandoned, since complete records are always
	 * published atomically).
	 */
	function holderVerdict(holder: CueEngineLeaseRecord | null): 'stale' | 'live' {
		if (holder === null) return 'stale';
		if (isCurrentProcess(holder)) return 'stale';
		const liveness = probeProcess(holder);
		if (liveness === 'dead') return 'stale';

		// A holder we can PROVE is running is never reclaimed, not even while we
		// hold the single-instance lock. Dev skips that lock entirely
		// (`setupDeepLinkHandling`, src/main/deep-links.ts), so under
		// `dev:prod-data` production holds it while dev holds the lease, and
		// letting the lock win there would judge a live dev engine stale and run
		// both. That is one of the two cases this lease exists to prevent.
		if (liveness === 'alive' && holder.startToken !== undefined) return 'live';

		// Pid exists without a start token (Windows, older records): dev skips the
		// single-instance lock too, so ownsDataDirectory() cannot distinguish a
		// live dev engine from a recycled pid. Fall back to the heartbeat TTL even
		// when we own the data directory: a live engine renews every heartbeat,
		// and a crashed one expires within one TTL. A heartbeat stamped in the
		// future past `now + leaseTtlMs` (clock skew) also counts as stale so it
		// cannot pin a dead holder as live.
		if (liveness === 'alive') {
			const age = Date.now() - holder.heartbeatAt;
			return age > leaseTtlMs || age < -leaseTtlMs ? 'stale' : 'live';
		}

		// Inconclusive probe (liveness === 'unknown'): owning the data directory
		// rules out another production instance; otherwise only a clock can reclaim.
		if (options.ownsDataDirectory?.()) return 'stale';
		return 'live';
	}

	function tryReadLease():
		| { ok: true; holder: CueEngineLeaseRecord | null }
		| { ok: false; reason: string } {
		try {
			return { ok: true, holder: readLease(lockPath) };
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			const detail = code ?? (err instanceof Error ? err.message : String(err));
			return {
				ok: false,
				reason: formatUnreadableLeaseReason(detail),
			};
		}
	}

	function acquire(): CueEngineLeaseResult {
		try {
			return withFileLockSync(
				guardPath,
				() => {
					if (held) {
						const check = tryReadLease();
						if (!check.ok) {
							return { ok: false, holder: null, reason: check.reason, unreadable: true };
						}
						if (check.holder?.instanceId === held.instanceId) {
							return { ok: true };
						}
						held = null;
					}

					const preCheck = tryReadLease();
					if (!preCheck.ok) {
						return { ok: false, holder: null, reason: preCheck.reason, unreadable: true };
					}
					if (preCheck.holder !== null && holderVerdict(preCheck.holder) === 'live') {
						return {
							ok: false,
							holder: preCheck.holder,
							reason: `Cue engine lease is held by another Maestro process (${describeHolder(preCheck.holder)})`,
						};
					}

					const now = Date.now();
					const record: CueEngineLeaseRecord = {
						...currentProcessIdentity(),
						instanceId: crypto.randomUUID(),
						acquiredAt: now,
						heartbeatAt: now,
						...(version ? { version } : {}),
					};

					if (tryPublishLease(lockPath, record)) {
						held = record;
						return { ok: true };
					}

					const postCheck = tryReadLease();
					if (!postCheck.ok) {
						return { ok: false, holder: null, reason: postCheck.reason, unreadable: true };
					}
					if (postCheck.holder === null && !fs.existsSync(lockPath)) {
						if (tryPublishLease(lockPath, record)) {
							held = record;
							return { ok: true };
						}
					}

					const currentHolder = postCheck.holder;
					if (holderVerdict(currentHolder) === 'live' && currentHolder) {
						return {
							ok: false,
							holder: currentHolder,
							reason: `Cue engine lease is held by another Maestro process (${describeHolder(currentHolder)})`,
						};
					}

					// Stale or corrupt record: replace atomically while holding the guard
					// so the path is never vacant for a third contender.
					atomicWriteFileSync(lockPath, JSON.stringify(record));
					held = record;
					return { ok: true };
				},
				{ timeoutMs: GUARD_TIMEOUT_MS }
			);
		} catch (err) {
			if (err instanceof FileLockTimeoutError) {
				return {
					ok: false,
					holder: null,
					reason: 'Timed out acquiring the Cue engine lease (another process is starting Cue)',
				};
			}
			// Guard creation or publication failed (e.g. ENOSPC): still check the
			// lease directly so we never fail open alongside a live peer or an
			// unreadable lease file. Only fail open when no live holder is known.
			const fallbackCheck = tryReadLease();
			if (!fallbackCheck.ok) {
				return { ok: false, holder: null, reason: fallbackCheck.reason, unreadable: true };
			}
			if (fallbackCheck.holder !== null && holderVerdict(fallbackCheck.holder) === 'live') {
				return {
					ok: false,
					holder: fallbackCheck.holder,
					reason: `Cue engine lease is held by another Maestro process (${describeHolder(fallbackCheck.holder)})`,
				};
			}
			throw err;
		}
	}

	function renew(): boolean {
		if (!held) return false;
		const mine = held;
		return withFileLockSync(
			guardPath,
			() => {
				const onDisk = readLease(lockPath);
				if (onDisk === null) {
					if (!fs.existsSync(lockPath)) {
						// Deleted out from under us (user cleanup). Re-take it only if
						// nobody else got there first.
						const refreshed = { ...mine, heartbeatAt: Date.now() };
						if (tryPublishLease(lockPath, refreshed)) {
							held = refreshed;
							return true;
						}
						held = null;
						return false;
					}
					// Present but unparseable. Every writer publishes under this guard,
					// so this is not a peer between its create and its write: it is a
					// file a crash or an outside tool left empty or partial. Throwing
					// here repeated on every heartbeat for the life of the process and
					// never repaired the file (#2346). A record that still names another
					// instance belongs to a peer whose shape this build does not parse,
					// so the lease is lost; anything else is ours, so write it back.
					const named = unparsedInstanceId(lockPath);
					if (named !== null && named !== mine.instanceId) {
						held = null;
						return false;
					}
					const repaired = { ...mine, heartbeatAt: Date.now() };
					atomicWriteFileSync(lockPath, JSON.stringify(repaired));
					held = repaired;
					return true;
				}
				// Only a PARSED record naming someone else means the lease is lost.
				if (onDisk.instanceId !== mine.instanceId) {
					held = null;
					return false;
				}
				const refreshed = { ...mine, heartbeatAt: Date.now() };
				atomicWriteFileSync(lockPath, JSON.stringify(refreshed));
				held = refreshed;
				return true;
			},
			{ timeoutMs: GUARD_TIMEOUT_MS }
		);
	}

	function release(): void {
		const mine = held;
		held = null;
		if (!mine) return;
		try {
			withFileLockSync(
				guardPath,
				() => {
					if (readLease(lockPath)?.instanceId !== mine.instanceId) return;
					unlinkWithRetry(lockPath);
				},
				{ timeoutMs: RELEASE_GUARD_TIMEOUT_MS }
			);
		} catch {
			// Best effort (including guard timeout): a leftover lease is reclaimed by the next start.
		}
	}

	return { acquire, renew, release };
}
