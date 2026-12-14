/**
 * Local file tree walker (main process).
 *
 * The renderer used to build the local file tree itself, recursing with one
 * `fs:readDir` IPC round-trip per directory. That is fine for a small project
 * and pathological for a large one: a 700-folder vault costs 700 sequential
 * round-trips, each of which has to be scheduled on a renderer main thread that
 * is also rendering a streaming agent transcript. The walk itself takes under
 * 100ms of real filesystem work, so the round-trips - not the disk - were the
 * entire cost, and the Files panel could sit on "Loading files..." for minutes.
 *
 * This module does the same walk in one call, mirroring what the SSH path
 * already gets from its batched `find` loader. `fs:directorySize` has always
 * walked the whole tree here in a single call, which is why the footer counts
 * appeared while the tree above them was still spinning.
 *
 * The traversal rules match the renderer's former implementation exactly:
 * ignore patterns, an optional root `.gitignore`, a depth cap, a soft entry cap
 * that folders are exempt from, and an always-visible `.maestro` subtree that
 * is loaded regardless of the cap, up to the hard ALWAYS_VISIBLE_MAX_ENTRIES
 * ceiling so a runaway `.maestro` cannot flood the renderer (issue #2208).
 */

import fs from 'fs/promises';
import path from 'path';
import {
	shouldIgnore,
	parseGitignoreContent,
	LOCAL_IGNORE_DEFAULTS,
	ALWAYS_VISIBLE_MAX_ENTRIES,
} from '../../shared/globUtils';
import { resolveDirentType, type ResolvedDirentType } from './dirent-utils';
import { logger } from './logger';
import { ConcurrencyLimiter, mapWithConcurrency } from './concurrency';

/** Directories that are always loaded, whatever the ignore patterns or entry cap say. */
const ALWAYS_VISIBLE_FILES = new Set(['.maestro']);

/** A node in the local file tree. Structurally identical to the renderer's `FileTreeNode`. */
export interface LocalTreeNode {
	name: string;
	type: 'file' | 'folder';
	children?: LocalTreeNode[];
}

/** Options accepted by {@link walkLocalFileTree}. */
export interface WalkLocalFileTreeOptions {
	/** Hard recursion depth cap. */
	maxDepth: number;
	/**
	 * Soft cap on file entries. Folders never count against it, and files inside
	 * an always-visible subtree are exempt. Non-finite means unlimited.
	 */
	maxEntries?: number;
	/**
	 * Cap on file entries inside always-visible subtrees (`.maestro`).
	 * Defaults to {@link ALWAYS_VISIBLE_MAX_ENTRIES} (20,000) so automatic scans
	 * cannot exhaust memory on a runaway `.maestro` (#2208). Pass a positive
	 * number to raise the ceiling (e.g. "Load more"), or `null` for unlimited
	 * (JSON-safe over IPC for "Load all").
	 */
	alwaysVisibleMaxEntries?: number | null;
	/** Ignore patterns. When omitted, {@link LOCAL_IGNORE_DEFAULTS} applies. */
	ignorePatterns?: string[];
	/**
	 * Exact case-sensitive directory names to prune before descending.
	 * Unlike `ignorePatterns` (which are case-insensitive globs applied to both files
	 * and directories), these match only directories by exact name so `node_modules`
	 * or `build` can be skipped without hiding a case-distinct `Build/` folder.
	 */
	exactIgnoreDirs?: string[];
	/** Whether to merge the root `.gitignore` into the ignore patterns. */
	honorGitignore?: boolean;
	/**
	 * Folders the user has expanded, as `/`-joined paths relative to the root.
	 * `maxDepth` does not stop these: an expanded folder is read even past the
	 * cap, so opening a folder the cap cut off shows what is inside it. Only the
	 * folder itself is read - its subfolders stay empty until they are expanded
	 * in turn, which keeps the cost at one listing per opened folder.
	 */
	expandedPaths?: string[];
}

/** Result of a local file tree scan. */
export interface LocalTreeScanResult {
	/** The loaded tree, sorted folders-first then alphabetically at every level. */
	tree: LocalTreeNode[];
	/** True when the entry cap stopped the scan early. */
	truncated: boolean;
	/**
	 * True when truncation was caused solely by the always-visible (`.maestro`)
	 * cap rather than `maxEntries`.
	 */
	alwaysVisibleTruncatedOnly?: boolean;
	/** Total file entries added to the tree. */
	filesFound: number;
	/** Total directories read. */
	directoriesScanned: number;
}

/** Maximum concurrent filesystem operations (readdir / symlink stat) across one entire scan. */
const MAX_CONCURRENT_SCAN_OPS = 8;

interface DirWalkTask {
	node: LocalTreeNode;
	dirPath: string;
	relPath: string;
	depth: number;
	unlimitedBudget: boolean;
}

interface WalkState {
	ignorePatterns: string[];
	exactIgnoreDirs: Set<string>;
	maxDepth: number;
	expandedPaths: Set<string>;
	maxEntries: number;
	alwaysVisibleMaxEntries: number;
	budgetUsed: number;
	/** Files loaded from always-visible subtrees, bounded by alwaysVisibleMaxEntries. */
	alwaysVisibleUsed: number;
	filesFound: number;
	directoriesScanned: number;
	mainTruncated: boolean;
	alwaysVisibleTruncated: boolean;
	ioLimiter: ConcurrencyLimiter;
}

function hasRemainingBudget(state: WalkState, unlimitedBudget: boolean): boolean {
	return unlimitedBudget
		? state.alwaysVisibleUsed < state.alwaysVisibleMaxEntries
		: state.budgetUsed < state.maxEntries;
}

function markBudgetTruncated(state: WalkState, unlimitedBudget: boolean): void {
	if (unlimitedBudget) state.alwaysVisibleTruncated = true;
	else state.mainTruncated = true;
}

function sortTreeNodes(nodes: LocalTreeNode[]): LocalTreeNode[] {
	return nodes.sort((a, b) => {
		if (a.type === 'folder' && b.type !== 'folder') return -1;
		if (a.type !== 'folder' && b.type === 'folder') return 1;
		return a.name.localeCompare(b.name);
	});
}

/**
 * ASCII fast path for NFC normalization: skip `.normalize('NFC')` when every
 * UTF-16 code unit is pure 7-bit ASCII (already in NFC form).
 */
function normalizeNfcFast(name: string): string {
	for (let i = 0; i < name.length; i++) {
		if (name.charCodeAt(i) >= 128) {
			return name.normalize('NFC');
		}
	}
	return name;
}

/**
 * Walk a local directory tree and return it as a nested node list.
 *
 * A failure reading the root directory throws so the caller can surface it. A
 * failure reading any child directory is swallowed and that folder comes back
 * empty, so one unreadable subdirectory cannot cost the user the whole tree.
 */
export async function walkLocalFileTree(
	rootPath: string,
	options: WalkLocalFileTreeOptions
): Promise<LocalTreeScanResult> {
	let ignorePatterns = options.ignorePatterns ?? LOCAL_IGNORE_DEFAULTS;

	if (options.honorGitignore) {
		try {
			const content = await fs.readFile(path.join(rootPath, '.gitignore'), 'utf-8');
			if (content) {
				ignorePatterns = [...ignorePatterns, ...parseGitignoreContent(content)];
			}
		} catch {
			// .gitignore may not exist or be readable - not an error
		}
	}

	const maxEntries =
		typeof options.maxEntries === 'number' && options.maxEntries > 0
			? options.maxEntries
			: Number.POSITIVE_INFINITY;

	const alwaysVisibleMaxEntries =
		options.alwaysVisibleMaxEntries === null
			? Number.POSITIVE_INFINITY
			: typeof options.alwaysVisibleMaxEntries === 'number' && options.alwaysVisibleMaxEntries > 0
				? options.alwaysVisibleMaxEntries
				: ALWAYS_VISIBLE_MAX_ENTRIES;

	const state: WalkState = {
		ignorePatterns,
		exactIgnoreDirs: new Set(options.exactIgnoreDirs ?? []),
		maxDepth: options.maxDepth,
		expandedPaths: new Set(options.expandedPaths ?? []),
		maxEntries,
		alwaysVisibleMaxEntries,
		budgetUsed: 0,
		alwaysVisibleUsed: 0,
		filesFound: 0,
		directoriesScanned: 0,
		mainTruncated: false,
		alwaysVisibleTruncated: false,
		ioLimiter: new ConcurrencyLimiter(MAX_CONCURRENT_SCAN_OPS),
	};

	const priorityQueue: DirWalkTask[] = [];
	const normalQueue: DirWalkTask[] = [];
	// Scan root first so root read failures throw directly to the caller.
	const tree = await scanSingleDirectory(rootPath, '', 0, state, false, priorityQueue, normalQueue);

	if (priorityQueue.length > 0 || normalQueue.length > 0) {
		// Scan-wide worker pool: strictly bounds concurrent directory listings
		// across the entire tree, re-checks the entry budget right before every
		// listing, and falls back to single-worker draining for normal-budget
		// folders once remaining budget gets tight.
		let activeWorkers = 0;
		let activeNormalWorkers = 0;

		const takeNextTask = (): DirWalkTask | null => {
			// Always-visible subtrees (e.g. .maestro) take priority in O(1) via a dedicated queue.
			if (priorityQueue.length > 0) {
				return priorityQueue.pop()!;
			}
			const tightBudget = state.maxEntries - state.budgetUsed <= 64;
			if (tightBudget && activeNormalWorkers > 0) {
				return null;
			}
			// LIFO (DFS) keeps queue memory tiny and fills one branch at a time.
			return normalQueue.pop() ?? null;
		};

		const queuesEmpty = () => priorityQueue.length === 0 && normalQueue.length === 0;

		await new Promise<void>((resolveAll) => {
			const schedule = () => {
				while (activeWorkers < MAX_CONCURRENT_SCAN_OPS) {
					const task = takeNextTask();
					if (!task) break;

					if (task.depth >= state.maxDepth && !state.expandedPaths.has(task.relPath)) {
						continue;
					}
					if (!hasRemainingBudget(state, task.unlimitedBudget)) {
						markBudgetTruncated(state, task.unlimitedBudget);
						continue;
					}

					activeWorkers++;
					if (!task.unlimitedBudget) activeNormalWorkers++;

					void (async () => {
						try {
							if (!hasRemainingBudget(state, task.unlimitedBudget)) {
								markBudgetTruncated(state, task.unlimitedBudget);
								return;
							}
							task.node.children = await scanSingleDirectory(
								task.dirPath,
								task.relPath,
								task.depth,
								state,
								task.unlimitedBudget,
								priorityQueue,
								normalQueue
							);
						} catch {
							// Unreadable subdirectory (permissions, broken mount): keep the
							// folder visible and empty rather than failing the whole walk.
						} finally {
							activeWorkers--;
							if (!task.unlimitedBudget) activeNormalWorkers--;
							schedule();
							if (activeWorkers === 0 && queuesEmpty()) {
								resolveAll();
							}
						}
					})();
				}
				if (activeWorkers === 0 && queuesEmpty()) {
					resolveAll();
				}
			};
			schedule();
		});
	}

	const truncated = state.mainTruncated || state.alwaysVisibleTruncated;

	return {
		tree,
		truncated,
		...(state.alwaysVisibleTruncated && !state.mainTruncated
			? { alwaysVisibleTruncatedOnly: true }
			: {}),
		filesFound: state.filesFound,
		directoriesScanned: state.directoriesScanned,
	};
}

/**
 * Scan one directory and push eligible subdirectories onto the scan-wide queue.
 *
 * @param relPath `/`-joined path from the scan root, matched against the
 *   expanded folders. Empty for the root itself.
 * @param unlimitedBudget When true this subtree and its descendants ignore the
 *   user's entry cap. Set for always-visible directories like `.maestro`, whose
 *   contents drive Cue and Auto Run. They still stop at the hard
 *   ALWAYS_VISIBLE_MAX_ENTRIES ceiling.
 */
async function scanSingleDirectory(
	dirPath: string,
	relPath: string,
	depth: number,
	state: WalkState,
	unlimitedBudget: boolean,
	priorityQueue: DirWalkTask[],
	normalQueue: DirWalkTask[]
): Promise<LocalTreeNode[]> {
	if (depth >= state.maxDepth && !state.expandedPaths.has(relPath)) return [];

	const entries = await state.ioLimiter.run(() => fs.readdir(dirPath, { withFileTypes: true }));
	state.directoriesScanned++;

	// Read always-visible directories first so they are loaded before the entry
	// cap can be spent on bulk content elsewhere.
	const ordered = [...entries].sort((a, b) => {
		const aPriority = ALWAYS_VISIBLE_FILES.has(a.name) ? 0 : 1;
		const bPriority = ALWAYS_VISIBLE_FILES.has(b.name) ? 0 : 1;
		return aPriority - bPriority;
	});

	// Child paths are built by concatenation rather than `path.join`. join()
	// re-normalizes the whole string on every call, and a field trace measured
	// that normalization at ~650ms of main-process CPU across a single 58-second
	// window, purely from this loop. `dirPath` is already a real path and a
	// dirent name can never contain a separator, so there is nothing left for
	// join to fix - only the trailing-separator seam, handled once per directory
	// here instead of once per entry.
	const childPrefix = dirPath.endsWith(path.sep) ? dirPath : dirPath + path.sep;

	// Guards against an OS or filesystem edge case handing back the same entry twice.
	const seen = new Set<string>();
	const resolvedEntries: {
		entry: (typeof ordered)[number];
		name: string;
		fullPath: string;
		resolved: ResolvedDirentType;
	}[] = [];
	const symlinkIndices: number[] = [];

	for (const entry of ordered) {
		const name = normalizeNfcFast(entry.name);
		if (seen.has(name)) {
			logger.warn('readdir returned a duplicate entry', 'FileTreeWalk', { name, dirPath });
			continue;
		}
		seen.add(name);

		if (!ALWAYS_VISIBLE_FILES.has(entry.name) && shouldIgnore(entry.name, state.ignorePatterns)) {
			continue;
		}

		const fullPath = childPrefix + entry.name;
		if (entry.isSymbolicLink()) {
			symlinkIndices.push(resolvedEntries.length);
			resolvedEntries.push({
				entry,
				name,
				fullPath,
				resolved: { isDirectory: false, isFile: false, isBrokenSymlink: false },
			});
		} else {
			// Handle non-symlinks inline synchronously without allocating Promises or
			// invoking mapWithConcurrency.
			resolvedEntries.push({
				entry,
				name,
				fullPath,
				resolved: {
					isDirectory: entry.isDirectory(),
					isFile: entry.isFile(),
					isBrokenSymlink: false,
				},
			});
		}
	}

	// Only actual symlinks need async stat resolution via bounded concurrency.
	if (symlinkIndices.length > 0) {
		await mapWithConcurrency(symlinkIndices, MAX_CONCURRENT_SCAN_OPS, async (idx) => {
			const item = resolvedEntries[idx];
			item.resolved = await state.ioLimiter.run(() => resolveDirentType(item.entry, item.fullPath));
		});
	}

	const tree: LocalTreeNode[] = [];
	const childDirs: DirWalkTask[] = [];

	for (const { entry, name, fullPath, resolved } of resolvedEntries) {
		const childUnlimited =
			unlimitedBudget || (resolved.isDirectory && ALWAYS_VISIBLE_FILES.has(entry.name));
		const hasBudget = hasRemainingBudget(state, childUnlimited);

		if (resolved.isDirectory) {
			if (
				state.exactIgnoreDirs.size > 0 &&
				(state.exactIgnoreDirs.has(name) || state.exactIgnoreDirs.has(entry.name))
			) {
				continue;
			}
			const folderNode: LocalTreeNode = { name, type: 'folder', children: [] };
			tree.push(folderNode);
			if (hasBudget) {
				childDirs.push({
					node: folderNode,
					dirPath: fullPath,
					relPath: relPath ? `${relPath}/${name}` : name,
					depth: depth + 1,
					unlimitedBudget: childUnlimited,
				});
			} else {
				markBudgetTruncated(state, childUnlimited);
			}
		} else if (resolved.isFile || resolved.isBrokenSymlink) {
			if (!hasBudget) {
				markBudgetTruncated(state, childUnlimited);
				continue;
			}
			if (childUnlimited) state.alwaysVisibleUsed++;
			else state.budgetUsed++;
			state.filesFound++;
			tree.push({ name, type: 'file' });
		}
	}

	// Push in reverse order so LIFO pop visits children in deterministic order.
	for (let i = childDirs.length - 1; i >= 0; i--) {
		const task = childDirs[i];
		if (task.unlimitedBudget) priorityQueue.push(task);
		else normalQueue.push(task);
	}

	return sortTreeNodes(tree);
}
