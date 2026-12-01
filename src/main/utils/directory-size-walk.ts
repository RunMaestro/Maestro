/**
 * The recursive count behind `fs:directorySize`: files, folders and bytes under
 * one local directory, for the Files panel footer.
 *
 * Synchronous on purpose. It runs on a worker thread (`directory-size-worker.ts`),
 * where a sync fs call executes on that thread and never enters libuv's
 * threadpool. The async walk queued every `readdir` and `stat` on that pool, the
 * one queue all async file reads in the main process share. With a working
 * directory at the root of a large volume, the walk kept that pool busy for
 * minutes and every other read in the app waited behind it.
 *
 * Nothing here, or reachable from here, may import `electron`.
 */

import fs from 'fs';
import path from 'path';
import { shouldIgnore } from '../../shared/globUtils';

/** Directory totals, shared by the local and SSH branches of `fs:directorySize`. */
export interface DirectorySizeResult {
	totalSize: number;
	fileCount: number;
	folderCount: number;
	/** The walk stopped counting files at its cap: the count and size are at least these. */
	fileCountCapped: boolean;
}

/** How far one walk goes. `fs:directorySize` passes the Files panel's rule. */
export interface DirectorySizeLimits {
	/** A folder this many levels below the root is counted but not read. */
	maxDepth: number;
	/** Files past this many are not counted, and the result says so. */
	maxFiles: number;
}

/**
 * macOS's own stores at the root of every volume: the Spotlight index, the
 * FSEvents log and the document-versions store. Only root can read them on a
 * normal volume, so the walk never sees them there. On a volume with ownership
 * disabled they are readable, and the Spotlight store alone held 15 million
 * files on one such disk. Skipped so both kinds of volume count the same.
 */
const OS_VOLUME_STORES = new Set(['.Spotlight-V100', '.fseventsd', '.DocumentRevisions-V100']);

/** `stat`, or null for an entry that vanished or cannot be read. Follows a link. */
function statOrNull(target: string): fs.Stats | null {
	try {
		return fs.statSync(target, { throwIfNoEntry: false }) ?? null;
	} catch {
		return null;
	}
}

/**
 * Count everything under `root` that `ignorePatterns` does not name.
 *
 * A symlink counts as its target, as the Files panel tree draws it and as the
 * remote walk (`find -L`) counts it; `maxDepth` ends a link loop, as it does in
 * the tree. A folder on another device (a mounted disk, a network share) is
 * counted but not entered, so the totals describe one disk and a root that
 * contains mount points cannot walk every drive attached.
 */
export function walkDirectorySize(
	root: string,
	ignorePatterns: string[],
	limits: DirectorySizeLimits
): DirectorySizeResult {
	const totals: DirectorySizeResult = {
		totalSize: 0,
		fileCount: 0,
		folderCount: 0,
		fileCountCapped: false,
	};
	const rootDevice = statOrNull(root)?.dev;
	if (rootDevice === undefined) return totals;

	const pending = [{ dir: root, depth: 0 }];
	while (pending.length > 0) {
		const { dir, depth } = pending.pop()!;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			// Skip directories we can't read
			continue;
		}

		// Child paths by concatenation, not `path.join`. join() re-normalizes the
		// whole string every call, and a field trace attributed ~625ms of CPU in
		// one 58-second window to this loop's joins alone. `dir` is already a real
		// path and a dirent name cannot contain a separator, so the only thing
		// join was fixing was the trailing-separator seam, handled once here.
		const childPrefix = dir.endsWith(path.sep) ? dir : dir + path.sep;

		for (const entry of entries) {
			if (OS_VOLUME_STORES.has(entry.name) || shouldIgnore(entry.name, ignorePatterns)) {
				continue;
			}
			const child = childPrefix + entry.name;
			const isLink = entry.isSymbolicLink();

			if (entry.isFile()) {
				if (totals.fileCount >= limits.maxFiles) {
					totals.fileCountCapped = true;
					continue;
				}
				totals.fileCount++;
				// A file we cannot stat (permissions, a race with a delete)
				// contributes nothing rather than failing the whole walk.
				totals.totalSize += statOrNull(child)?.size ?? 0;
				continue;
			}
			if (!isLink && !entry.isDirectory()) continue;

			// One stat answers both questions: what a link points at, and which
			// device a folder is on. A broken link is neither and is not counted.
			const stats = statOrNull(child);
			if (isLink ? stats?.isDirectory() : true) {
				totals.folderCount++;
				if (depth + 1 < limits.maxDepth && stats?.dev === rootDevice) {
					pending.push({ dir: child, depth: depth + 1 });
				}
			} else if (stats?.isFile()) {
				if (totals.fileCount >= limits.maxFiles) {
					totals.fileCountCapped = true;
					continue;
				}
				totals.fileCount++;
				totals.totalSize += stats.size;
			}
		}
	}

	return totals;
}
