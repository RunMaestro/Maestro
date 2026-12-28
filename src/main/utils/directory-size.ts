/**
 * Local directory totals for `fs:directorySize`, the Files panel footer ("N
 * files, M folders, 1.2 GB"). Each walk runs on a worker thread, and the answer
 * is remembered so the footer never waits on a large directory twice.
 *
 * A walk costs whatever the directory holds: milliseconds for a repo, minutes
 * for the root of a large volume. Four rules keep that from reaching the user:
 *
 * - A walk still running is joined, never started again.
 * - A directory is walked again no sooner than ten times its last walk's
 *   duration, so a huge one is not walked back to back.
 * - A directory that was slow last time answers with its last totals at once
 *   and refreshes in the background. Those totals are saved to disk, so the
 *   footer is immediate after a restart too.
 * - At most {@link DIRECTORY_SIZE_MAX_CONCURRENT_WALKS} walks run at once;
 *   the rest queue.
 *
 * The module also holds {@link directoryBytes}, the plain recursive byte total
 * Local Models reports disk with (no worker, no cache, no counts).
 */

import path from 'path';
import fs from 'fs/promises';
import type { Dirent } from 'fs';

import { atomicWriteJson } from './atomic-json-store';
import { getAppUserDataDir } from './app-user-data';
import { captureException } from './sentry';
import { ConcurrencyLimiter } from './concurrency';
import { startWorkerThread } from './worker-isolation';
import type { DirectorySizeLimits, DirectorySizeResult } from './directory-size-walk';

/**
 * How long a settled answer is reused at the least. The Files panel asks from
 * several places inside one refresh cycle (tree load, git refresh, auto-refresh
 * tick), so the window only has to outlive one burst of callers.
 */
const DIRECTORY_SIZE_REUSE_MS = 2_000;

/**
 * A directory is walked again no sooner than this many times its last walk's
 * duration. A repo that walks in 50ms is recounted on every refresh. A volume
 * root that takes five minutes is recounted every fifty, so keeping its totals
 * current costs about a tenth of one core and one disk.
 */
const DIRECTORY_SIZE_REWALK_FACTOR = 10;

/**
 * A directory whose last walk took this long or longer answers with its last
 * totals and starts the new walk in the background. The new totals reach the
 * footer on a later request. Faster directories wait for the walk.
 */
const DIRECTORY_SIZE_SLOW_WALK_MS = 3_000;

/**
 * Most walks running at once across every directory. Each walk is a worker
 * thread that can read a whole volume for minutes, so several agents on large
 * folders would otherwise compete for the same disk. Later walks queue; a
 * queued walk is still joined by every request for its directory.
 */
export const DIRECTORY_SIZE_MAX_CONCURRENT_WALKS = 2;

/** Most slow directories kept in the cache file. */
const DIRECTORY_SIZE_PERSISTED_ENTRIES = 64;

/** Starts one walk. The default runs it on a worker thread. */
export type DirectorySizeWalk = (
	dirPath: string,
	ignorePatterns: string[],
	limits: DirectorySizeLimits
) => Promise<DirectorySizeResult>;

/** Answers one `fs:directorySize` request for a local directory. */
export type DirectorySizeReader = (
	dirPath: string,
	ignorePatterns: string[]
) => Promise<DirectorySizeResult>;

export interface DirectorySizeReaderOptions {
	/** How far every walk of this reader goes. */
	limits: DirectorySizeLimits;
	walk?: DirectorySizeWalk;
	/**
	 * Where slow directories' totals are kept. Defaults to a file in this
	 * machine's data directory: its keys are local paths, so it does not belong
	 * in a settings folder that syncs between machines.
	 */
	cacheFile?: string;
}

/** The last finished walk of one directory. */
interface CachedTotals {
	result: DirectorySizeResult;
	settledAt: number;
	walkMs: number;
}

interface CacheEntry {
	totals?: CachedTotals;
	/** The walk running now, if any. */
	running?: Promise<DirectorySizeResult>;
}

interface CacheFile {
	version: 1;
	entries: Record<string, CachedTotals>;
}

const WORKER_SCRIPT = path.join(__dirname, 'directory-size-worker.js');

/** One worker per walk: it starts, counts one directory, answers and ends. */
function walkOnWorkerThread(
	dirPath: string,
	ignorePatterns: string[],
	limits: DirectorySizeLimits
): Promise<DirectorySizeResult> {
	return new Promise((resolve, reject) => {
		const worker = startWorkerThread(WORKER_SCRIPT, {
			workerData: { dirPath, ignorePatterns, limits },
		});
		// A count still running must not keep the app alive at quit.
		worker.unref();
		worker.once('message', resolve);
		worker.once('error', reject);
		// A no-op after the totals arrived, since the promise has settled by then.
		worker.once('exit', (code) =>
			reject(new Error(`directory-size worker exited with code ${code} before answering`))
		);
	});
}

function isCachedTotals(value: unknown): value is CachedTotals {
	const totals = value as CachedTotals | null;
	return (
		!!totals &&
		!!totals.result &&
		[
			totals.settledAt,
			totals.walkMs,
			totals.result.totalSize,
			totals.result.fileCount,
			totals.result.folderCount,
		].every((n) => Number.isFinite(n))
	);
}

const isSlow = (totals: CachedTotals | undefined): boolean =>
	!!totals && totals.walkMs >= DIRECTORY_SIZE_SLOW_WALK_MS;

/** How long these totals answer without a new walk: ten times the walk, two seconds at the least. */
const reuseMs = (totals: CachedTotals): number =>
	Math.max(DIRECTORY_SIZE_REUSE_MS, totals.walkMs * DIRECTORY_SIZE_REWALK_FACTOR);

/**
 * Build the reader `fs:directorySize` answers local requests with. One reader
 * owns one cache, so a re-registration of the handlers starts clean.
 */
export function createDirectorySizeReader(
	options: DirectorySizeReaderOptions
): DirectorySizeReader {
	const { limits } = options;
	const walk = options.walk ?? walkOnWorkerThread;
	const entries = new Map<string, CacheEntry>();
	const walkSlots = new ConcurrencyLimiter(DIRECTORY_SIZE_MAX_CONCURRENT_WALKS);
	const cacheFile = () =>
		options.cacheFile ?? path.join(getAppUserDataDir(), 'directory-size-cache.json');

	let loaded: Promise<void> | null = null;
	const load = (): Promise<void> =>
		(loaded ??= (async () => {
			let raw: string;
			try {
				raw = await fs.readFile(cacheFile(), 'utf-8');
			} catch (error) {
				// No file yet is the normal first run. Anything else is unexpected,
				// and still only costs the saved totals: the next walk recounts.
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
					void captureException(error, { operation: 'fs:directorySize:loadCache' });
				}
				return;
			}
			try {
				const parsed = JSON.parse(raw) as CacheFile;
				if (parsed?.version !== 1) return;
				for (const [key, totals] of Object.entries(parsed.entries ?? {})) {
					if (isCachedTotals(totals) && !entries.has(key)) entries.set(key, { totals });
				}
			} catch {
				// A cache file that is not JSON is a cache miss. The next slow walk rewrites it.
			}
		})());

	/** The slow directories, newest first. */
	const slowEntries = () =>
		[...entries]
			.filter(([, entry]) => isSlow(entry.totals))
			.sort(([, a], [, b]) => b.totals!.settledAt - a.totals!.settledAt);

	// One write at a time, each reading the totals when its turn comes. Two
	// writes started together could finish out of order, and the older snapshot
	// would be the one left on disk. Coalesce burst triggers into one follow-up
	// write so rapid completions do not queue N redundant atomic writes.
	let saving = false;
	let savePending = false;
	const save = (): void => {
		if (saving) {
			savePending = true;
			return;
		}
		saving = true;
		void (async () => {
			try {
				do {
					savePending = false;
					const slowest = slowEntries()
						.slice(0, DIRECTORY_SIZE_PERSISTED_ENTRIES)
						.map(([key, entry]) => [key, entry.totals!] as const);
					const file: CacheFile = { version: 1, entries: Object.fromEntries(slowest) };
					try {
						await atomicWriteJson(cacheFile(), file);
					} catch (error) {
						void captureException(error, { operation: 'fs:directorySize:saveCache' });
					}
				} while (savePending);
			} finally {
				saving = false;
			}
		})();
	};

	const start = (
		entry: CacheEntry,
		dirPath: string,
		ignorePatterns: string[]
	): Promise<DirectorySizeResult> => {
		// Timed from when the walk gets a slot, so time spent queued does not
		// make a fast directory look slow.
		let startedAt = Date.now();
		const running = walkSlots.run(() => {
			startedAt = Date.now();
			return walk(dirPath, ignorePatterns, limits);
		});
		entry.running = running;
		running.then(
			(result) => {
				const wasSlow = isSlow(entry.totals);
				const settledAt = Date.now();
				entry.running = undefined;
				entry.totals = { result, settledAt, walkMs: settledAt - startedAt };
				// Also when it stopped being slow, so the file drops its old totals.
				if (wasSlow || isSlow(entry.totals)) save();
			},
			(error) => {
				// A failed walk leaves the last totals in place, and the next
				// request tries again.
				entry.running = undefined;
				void captureException(error, { operation: 'fs:directorySize' });
			}
		);
		return running;
	};

	return async (dirPath, ignorePatterns) => {
		await load();
		const now = Date.now();
		const key = `${dirPath}\u0000${ignorePatterns.join('\u0001')}`;
		let entry = entries.get(key);
		if (!entry) {
			// Prune while we are here so a long-lived session cannot accumulate one
			// entry per directory the user ever opened. Totals still inside their
			// reuse window stay. So do slow directories, whose totals are the ones
			// worth keeping, up to as many as the cache file holds.
			for (const [otherKey, other] of entries) {
				const expired = !other.totals || now - other.totals.settledAt >= reuseMs(other.totals);
				if (!other.running && !isSlow(other.totals) && expired) entries.delete(otherKey);
			}
			for (const [otherKey, other] of slowEntries().slice(DIRECTORY_SIZE_PERSISTED_ENTRIES)) {
				if (!other.running) entries.delete(otherKey);
			}
			entry = {};
			entries.set(key, entry);
		}

		const { totals } = entry;
		if (totals && now - totals.settledAt < reuseMs(totals)) return totals.result;

		const running = entry.running ?? start(entry, dirPath, ignorePatterns);
		return totals && isSlow(totals) ? totals.result : running;
	};
}

function isGone(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * How many bytes a directory occupies on disk, recursively. Missing reads as
 * zero.
 *
 * The one copy of this walk. Local Models had three (the model store, the
 * runtime store, and the runtime installer), each with its own idea of which
 * errors to swallow; the footprint a reclaim offer showed and the bytes its
 * delete freed could disagree for that reason alone.
 *
 * The rules:
 *   - A missing directory is zero, not an error. The footprint of something
 *     that was never installed is a legitimate question with an obvious answer.
 *   - A file that vanishes between the listing and the stat contributes nothing.
 *     A size report is not worth failing over a race with a delete.
 *   - Any other error (a permission problem, an I/O fault) is thrown. A report
 *     that silently reads a protected directory as empty is a wrong report.
 *   - Symbolic links are not followed: the bytes a link points at belong to
 *     wherever they live, and following one can count a file twice or loop.
 */
export async function directoryBytes(target: string): Promise<number> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(target, { withFileTypes: true });
	} catch (error) {
		if (isGone(error)) return 0;
		throw error;
	}

	let total = 0;
	for (const entry of entries) {
		const child = path.join(target, entry.name);
		if (entry.isDirectory()) {
			total += await directoryBytes(child);
			continue;
		}
		if (!entry.isFile()) continue;
		try {
			total += (await fs.stat(child)).size;
		} catch (error) {
			if (!isGone(error)) throw error;
		}
	}
	return total;
}
