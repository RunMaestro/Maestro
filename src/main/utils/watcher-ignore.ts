/**
 * Shared ignore patterns for recursive file watchers (chokidar).
 *
 * Windows places a handful of always-locked system files at drive roots
 * (pagefile.sys, hiberfil.sys, swapfile.sys, DumpStack.log.tmp, System
 * Volume Information). When a user points Maestro at a drive root - or
 * a path that transitively symlinks to one - chokidar's initial walk
 * hits `EBUSY: resource busy or locked` on each lstat. See MAESTRO-G5/G6.
 *
 * These files can never be meaningfully watched, so skip them everywhere
 * that builds a recursive watch tree.
 */

import fs from 'fs';
import path from 'path';
import { CACHEDIR_TAG_FILE } from '../../shared/cacheDirTag';

/**
 * chokidar options for a watcher that only needs the top level or two of a
 * LARGE tree (`depth: 0` / `depth: 1`). Spread them into the watch options.
 *
 * On macOS chokidar defaults to FSEvents, and an FSEvents stream is recursive
 * by nature: `depth` and `ignored` are applied in JavaScript AFTER every event
 * anywhere below the root has been delivered. chokidar also shares one stream
 * per root and adds every later watcher under it as another listener, so each
 * event runs through every listener's prefix filter. A shallow watch on a
 * project root (or on the Worktree Directory, which holds every worktree's
 * builds and node_modules) therefore paid for the whole subtree: a Nov 2026
 * field trace measured 219ms of main-process self-time in that filter
 * (`fsevents-handler.js` filteredListener) in 45 seconds of an idle UI.
 *
 * With FSEvents off chokidar uses one non-recursive `fs.watch` per watched
 * directory, which libuv filters natively, so events deeper than `depth`
 * never reach JavaScript. `usePolling: false` must be explicit: with FSEvents
 * off, chokidar switches macOS to polling unless told otherwise. A caller's
 * own polling fallback spread after this still wins. Other platforms already
 * use `fs.watch`, so this changes nothing there.
 *
 * Not for a watcher that genuinely needs the whole tree: there FSEvents is
 * the cheaper mechanism.
 */
export const SHALLOW_WATCH_OPTIONS = { useFsEvents: false, usePolling: false } as const;

/** Windows drive-root system files that always fail lstat with EBUSY. */
export const WINDOWS_LOCKED_SYSTEM_FILES: RegExp = new RegExp(
	'(^|[/\\\\])(pagefile\\.sys|hiberfil\\.sys|swapfile\\.sys|DumpStack\\.log(\\.tmp)?|System Volume Information)$',
	'i'
);

const DOTFILE_SEGMENT = /(^|[/\\])\./;

/**
 * chokidar `ignored` matcher for dotfiles and dot-directories BELOW `root`.
 *
 * chokidar tests `ignored` against the ABSOLUTE path, so the bare
 * `/(^|[/\\])\../` regex also matches every file under a watched root that
 * itself sits inside a dot-directory: `/repo/.maestro/playbooks/a.md` matches
 * on `.maestro`, and the watcher silently reports nothing. The Auto Run folder
 * lives at `.maestro/playbooks` by default, so its live updates never arrived.
 * Only the part of the path under `root` decides; the root and its ancestors
 * never count.
 */
export function ignoreDotfilesUnder(root: string): (testPath: string) => boolean {
	return ignoreUnderRoot(root);
}

export interface WatchIgnoreOptions {
	/**
	 * Directory names skipped at any depth below the root (dependency and cache
	 * trees such as `node_modules`). Compared case-insensitively.
	 */
	skipDirNames?: readonly string[];
	/**
	 * When set, a FILE whose name ends in none of these (lowercase, with the
	 * dot: `.md`) is ignored. Directories are still walked, so a matching file
	 * deeper down is still seen.
	 */
	onlyFileExtensions?: readonly string[];
	/**
	 * Skip dotfiles and dot-directories below the root. Defaults to true; a
	 * watcher whose user-written glob may name a dot-directory turns it off.
	 */
	skipDotfiles?: boolean;
	/**
	 * Skip any directory that holds a `CACHEDIR.TAG` file (see
	 * {@link isTaggedCacheDir}), and everything below it. Every folder between
	 * the root and the path is checked, because a recursive FSEvents stream
	 * reports a file deep inside a skipped tree without its folders ever
	 * passing the matcher. Answers are cached per folder (see
	 * {@link TAGGED_CACHE_DIR_RECHECK_MS}).
	 */
	skipCacheTaggedDirs?: boolean;
	/**
	 * Tagged folders with one of these names are kept even with
	 * `skipCacheTaggedDirs` on: a glob that names `target` asked for it.
	 * Compared case-insensitively.
	 */
	keepTaggedDirNames?: readonly string[];
}

/**
 * Whether `dir` is a tagged cache directory: one holding a `CACHEDIR.TAG` file.
 *
 * Build tools tag the trees nobody should walk or back up: Cargo writes it into
 * `target/` and into its registry and git checkouts (wherever `CARGO_HOME`
 * points), and pip, pytest, mypy and others do the same for their caches.
 * Skipping by tag rather than by folder name also catches a cache under a name
 * no list would know, such as a `CARGO_HOME` set to `./cargo-home` inside an
 * Auto Run folder, which put 95k vendored crate `README.md` files in one scan.
 */
export function isTaggedCacheDir(dir: string): boolean {
	try {
		return fs.statSync(path.join(dir, CACHEDIR_TAG_FILE)).isFile();
	} catch {
		return false;
	}
}

/**
 * How long a folder found WITHOUT a `CACHEDIR.TAG` is trusted before it is
 * stat'ed again. Cargo creates `target/` a moment before it writes the tag, so
 * a negative answer must expire; a positive one lasts until cache eviction.
 */
export const TAGGED_CACHE_DIR_RECHECK_MS = 10_000;

/** Bound memory when a long-lived watcher sees repeatedly replaced folders. */
const TAGGED_CACHE_DIR_MAX_ENTRIES = 4_096;

/** The `stats` chokidar passes once it has stat'ed a path; absent on the first check. */
type WatchStats = { isFile(): boolean; isDirectory?(): boolean };

/**
 * chokidar `ignored` matcher scoped to what lies BELOW `root` (see
 * {@link ignoreDotfilesUnder} for why the root itself must never count).
 *
 * The extra options exist because what a watcher walks is paid for on the
 * Electron main thread, and on Windows chokidar holds one `fs.watch` handle per
 * directory and file it keeps (macOS shares a single FSEvents stream, so the
 * same tree is cheap there). An Auto Run folder that holds a project checkout
 * walked every `node_modules` entry and watched every source file, only to
 * discard all events but `.md`: tens of thousands of handles, and minutes of a
 * main thread too busy to answer IPC. Skipping those trees and the files the
 * watcher would throw away anyway keeps the walk proportional to what it reports.
 */
export function ignoreUnderRoot(
	root: string,
	options: WatchIgnoreOptions = {}
): (testPath: string, stats?: WatchStats) => boolean {
	const skipDirs = new Set((options.skipDirNames ?? []).map((name) => name.toLowerCase()));
	const extensions = options.onlyFileExtensions;
	const skipDotfiles = options.skipDotfiles ?? true;
	const skipCacheTaggedDirs = options.skipCacheTaggedDirs ?? false;
	const keepTagged = new Set((options.keepTaggedDirNames ?? []).map((name) => name.toLowerCase()));
	// Folder -> `true` (tagged) or the time an untagged answer expires.
	// Insertion order tracks recent use so directory churn cannot grow memory.
	const tagCache = new Map<string, true | number>();
	const isTagged = (dir: string): boolean => {
		const cached = tagCache.get(dir);
		tagCache.delete(dir);
		const now = Date.now();
		if (cached === true || (cached !== undefined && cached > now)) {
			tagCache.set(dir, cached);
			return cached === true;
		}
		const tagged = isTaggedCacheDir(dir);
		tagCache.set(dir, tagged ? true : now + TAGGED_CACHE_DIR_RECHECK_MS);
		if (tagCache.size > TAGGED_CACHE_DIR_MAX_ENTRIES) {
			const oldest = tagCache.keys().next().value;
			if (oldest !== undefined) tagCache.delete(oldest);
		}
		return tagged;
	};
	return (testPath, stats) => {
		// chokidar hands over absolute paths, but resolve against the root so a
		// relative one is never read against the process working directory.
		const absPath = path.resolve(root, testPath);
		const rel = path.relative(root, absPath);
		if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
			return false;
		}
		if (skipDotfiles && DOTFILE_SEGMENT.test(rel)) return true;
		if (skipDirs.size > 0) {
			for (const segment of rel.split(/[/\\]/)) {
				if (skipDirs.has(segment.toLowerCase())) return true;
			}
		}
		if (extensions && stats?.isFile()) {
			const lower = testPath.toLowerCase();
			if (!extensions.some((ext) => lower.endsWith(ext))) return true;
			// A wanted extension still falls through: a `.md` file inside a
			// tagged folder is skipped like the rest of that folder.
		}
		if (skipCacheTaggedDirs) {
			// Each folder from the root's child down to the path's parent, plus the
			// path itself once chokidar has stat'ed it as a directory.
			const segments = rel.split(path.sep);
			const last = stats && !stats.isFile() ? segments.length : segments.length - 1;
			let dir = root;
			for (let i = 0; i < last; i++) {
				dir = path.join(dir, segments[i]);
				if (keepTagged.has(segments[i].toLowerCase())) continue;
				if (isTagged(dir)) return true;
			}
			// For an unstat'ed path, only check tagCache when it is already cached or
			// has a CACHEDIR.TAG inside it (a regular file throws ENOTDIR/ENOENT and
			// must NOT be inserted into `tagCache`, or millions of files would evict
			// cached directory entries).
			if (!stats && !keepTagged.has(path.basename(absPath).toLowerCase())) {
				const cached = tagCache.get(absPath);
				if (cached === true) return true;
				if (cached !== undefined && cached > Date.now()) return false;
				if (isTaggedCacheDir(absPath)) {
					if (tagCache.size >= TAGGED_CACHE_DIR_MAX_ENTRIES) {
						const oldest = tagCache.keys().next().value;
						if (oldest !== undefined) tagCache.delete(oldest);
					}
					tagCache.set(absPath, true);
					return true;
				}
				return false;
			}
		}
		return false;
	};
}
