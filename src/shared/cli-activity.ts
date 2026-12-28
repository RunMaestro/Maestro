/**
 * CLI Activity Status
 *
 * Shared module for tracking when CLI is actively running tasks on a session.
 * Used to sync state between CLI and desktop app.
 *
 * The file lives in Maestro's data directory as `resolveUserDataDir()` resolves
 * it. Both ends read it: the CLI registers its runs here and the desktop watches
 * the same path (`cli-watcher.ts`) and consults it before starting a turn
 * (`isAgentBusy`). A private lowercase fallback that ignored `MAESTRO_USER_DATA`
 * used to put the CLI's file somewhere the desktop never looked, in dev and on a
 * case-sensitive packaged install, so the desktop would start its own turn on an
 * agent a playbook was driving.
 */

import * as fs from 'fs';
import * as path from 'path';
import { resolveUserDataDir } from './maestro-lib/paths/userDataDir';
import { atomicWriteFileSync, FileLockTimeoutError, withFileLockSync } from './crossProcessLock';
import { currentProcessIdentity, probeProcess } from './processIdentity';

export interface CliActivityStatus {
	sessionId: string;
	playbookId: string;
	playbookName: string;
	startedAt: number;
	pid: number;
	currentTask?: string;
	currentDocument?: string;
	/**
	 * Start-time token of `pid` (see `processIdentity.ts`), so a reader can tell
	 * the registering process from an unrelated one that later got the same pid.
	 * Stamped automatically when a process registers itself; absent on entries
	 * written by older builds and on Windows, which then fall back to pid checks.
	 */
	startToken?: string;
}

interface CliActivityFile {
	activities: CliActivityStatus[];
}

const ACTIVITY_FILE = 'cli-activity.json';
const CLI_BUSY_CACHE_TTL_MS = 300;

interface ActivityFileStamp {
	exists: boolean;
	mtimeMs: number;
	ctimeMs: number;
	size: number;
	ino: number;
}

interface CliBusyCacheEntry extends ActivityFileStamp {
	filePath: string;
	expiresAt: number;
	busyIds: ReadonlySet<string>;
	fingerprint: string;
}

let cliBusyCache: CliBusyCacheEntry | null = null;

function statActivityFile(filePath: string): ActivityFileStamp {
	try {
		const stat = fs.statSync(filePath);
		return {
			exists: true,
			mtimeMs: stat.mtimeMs,
			ctimeMs: stat.ctimeMs,
			size: stat.size,
			ino: stat.ino,
		};
	} catch {
		return { exists: false, mtimeMs: 0, ctimeMs: 0, size: 0, ino: 0 };
	}
}

/** Invalidate the in-process CLI busy-session cache (used on mutations and in tests). */
export function invalidateCliBusyCache(): void {
	cliBusyCache = null;
}

/**
 * Where the activity file lives. `dir` is the data directory a caller on a non-default one (a
 * dev build, a test, a headless runtime) serves; without it the file is the user's own, which a
 * process on another data directory must not write into (F9).
 */
function getActivityFilePath(dir?: string): string {
	return path.join(dir ?? resolveUserDataDir(), ACTIVITY_FILE);
}

function getActivityLockPath(dir?: string): string {
	return `${getActivityFilePath(dir)}.lock`;
}

function isActivityRecord(value: unknown): value is CliActivityStatus {
	if (!value || typeof value !== 'object') return false;
	const a = value as Partial<CliActivityStatus>;
	return typeof a.sessionId === 'string' && typeof a.pid === 'number';
}

/**
 * Read all CLI activities
 */
function readCliActivities(dir?: string): CliActivityStatus[] {
	try {
		const filePath = getActivityFilePath(dir);
		const content = fs.readFileSync(filePath, 'utf-8');
		const data = JSON.parse(content) as CliActivityFile;
		return Array.isArray(data.activities) ? data.activities.filter(isActivityRecord) : [];
	} catch {
		return [];
	}
}

/**
 * Read-modify-write the activity file as one step across processes.
 *
 * Several `maestro-cli` runs and the desktop app (which prunes dead entries)
 * all rewrite this file. Unserialized, two writers that read the same base drop
 * each other's entry, and a reader that caught a half-written file parsed it as
 * "no activities" and then wrote that back, wiping everyone. The lock fixes the
 * first; the atomic rename fixes the second.
 *
 * If the lock cannot be taken in time (a holder frozen mid-write), the update
 * is applied unlocked rather than dropped: losing a registration would let the
 * desktop dispatch into an agent the CLI is driving, and the rename still keeps
 * the file whole.
 */
function mutateCliActivities(
	mutate: (activities: CliActivityStatus[]) => CliActivityStatus[],
	dir?: string
): void {
	const apply = () => {
		const before = readCliActivities(dir);
		const after = mutate(before);
		if (after === before) return;
		atomicWriteFileSync(getActivityFilePath(dir), JSON.stringify({ activities: after }, null, 2));
		cliBusyCache = null;
	};
	try {
		try {
			withFileLockSync(getActivityLockPath(dir), apply);
		} catch (error) {
			if (!(error instanceof FileLockTimeoutError)) throw error;
			console.warn(`[CLI Activity] ${error.message}; writing without the lock`);
			apply();
		}
	} catch (error) {
		console.error('[CLI Activity] Failed to write activity file:', error);
	}
}

/**
 * Register CLI activity for a session (called when playbook starts)
 */
export function registerCliActivity(status: CliActivityStatus, dir?: string): void {
	const own = currentProcessIdentity();
	const entry: CliActivityStatus =
		status.startToken === undefined && status.pid === own.pid && own.startToken !== undefined
			? { ...status, startToken: own.startToken }
			: status;
	mutateCliActivities(
		(activities) => [
			// Replace any stale entry for this session
			...activities.filter((a) => a.sessionId !== entry.sessionId),
			entry,
		],
		dir
	);
}

/**
 * Unregister CLI activity for a session (called when playbook ends)
 */
export function unregisterCliActivity(sessionId: string, dir?: string): void {
	mutateCliActivities((activities) => {
		const filtered = activities.filter((a) => a.sessionId !== sessionId);
		return filtered.length === activities.length ? activities : filtered;
	}, dir);
}

/**
 * Drop exactly the entry a liveness probe proved dead. Matching on pid and
 * token as well as session id matters: between the probe and this write a new
 * CLI run may have registered the same session, and that live entry must stay.
 */
function removeDeadActivity(dead: CliActivityStatus, dir?: string): void {
	mutateCliActivities((activities) => {
		const filtered = activities.filter(
			(a) =>
				!(a.sessionId === dead.sessionId && a.pid === dead.pid && a.startToken === dead.startToken)
		);
		return filtered.length === activities.length ? activities : filtered;
	}, dir);
}

/**
 * Get CLI activity for a specific session
 */
export function getCliActivityForSession(
	sessionId: string,
	dir?: string
): CliActivityStatus | undefined {
	const activities = readCliActivities(dir);
	return activities.find((a) => a.sessionId === sessionId);
}

/**
 * Is the process behind a recorded activity still alive?
 *
 * Delegates to `probeProcess`, which checks the pid AND, when the entry carries
 * a start token, that the pid still belongs to the process that registered.
 * A crashed CLI's pid being recycled used to leave its agent "busy" forever.
 *
 * - `alive` (including EPERM: the pid exists under another user) keeps the entry.
 * - `dead` (ESRCH, or a recycled pid) is the only verdict that may erase it.
 * - `unknown` reports not-busy for this call but does not mutate the file on a
 *   guess.
 */
function isActivityProcessAlive(activity: CliActivityStatus, dir?: string): boolean {
	const liveness = probeProcess(activity);
	if (liveness === 'alive') return true;
	if (liveness === 'dead') removeDeadActivity(activity, dir);
	return false;
}

/**
 * Check if a session has active CLI activity
 */
export function isSessionBusyWithCli(sessionId: string, dir?: string): boolean {
	const activity = getCliActivityForSession(sessionId, dir);
	if (!activity) return false;
	return isActivityProcessAlive(activity, dir);
}

function resolveCliBusyCache(options?: { bypassCache?: boolean }): CliBusyCacheEntry {
	const filePath = getActivityFilePath();
	const now = Date.now();
	const stamp = statActivityFile(filePath);
	if (
		!options?.bypassCache &&
		cliBusyCache &&
		cliBusyCache.filePath === filePath &&
		cliBusyCache.exists === stamp.exists &&
		cliBusyCache.mtimeMs === stamp.mtimeMs &&
		cliBusyCache.ctimeMs === stamp.ctimeMs &&
		cliBusyCache.size === stamp.size &&
		cliBusyCache.ino === stamp.ino &&
		now < cliBusyCache.expiresAt
	) {
		return cliBusyCache;
	}

	const busy = new Set<string>();
	let pruned = false;
	if (stamp.exists) {
		for (const activity of readCliActivities()) {
			if (isActivityProcessAlive(activity)) {
				busy.add(activity.sessionId);
			} else {
				pruned = true;
			}
		}
	}
	const finalStamp = pruned ? statActivityFile(filePath) : stamp;
	const fingerprint = busy.size === 0 ? '0' : [...busy].sort().join(',');
	const entry: CliBusyCacheEntry = {
		filePath,
		...finalStamp,
		expiresAt: Date.now() + CLI_BUSY_CACHE_TTL_MS,
		busyIds: busy,
		fingerprint,
	};
	cliBusyCache = entry;
	return entry;
}

/**
 * Session ids with a live CLI process, resolved in ONE read of the activity
 * file and cached for a short (300 ms) stat-validated TTL so frequent HTTP
 * polling does not repeatedly parse disk or probe processes.
 * Pass `{ bypassCache: true }` for admission or dispatch checks that must
 * probe live process liveness immediately rather than reusing the polling cache.
 */
export function getSessionIdsBusyWithCli(options?: { bypassCache?: boolean }): Set<string> {
	return new Set(resolveCliBusyCache(options).busyIds);
}

/**
 * Fast fingerprint of currently busy CLI session IDs backed by the same
 * stat + 300 ms TTL cache as {@link getSessionIdsBusyWithCli}.
 */
export function getCliBusyFingerprint(options?: { bypassCache?: boolean }): string {
	return resolveCliBusyCache(options).fingerprint;
}
