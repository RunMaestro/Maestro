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
import { resolveDirentType } from './dirent-utils';
import { logger } from './logger';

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

interface WalkState {
	ignorePatterns: string[];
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
	};

	const tree = await walkDirectory(rootPath, '', 0, state, false);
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
 * @param relPath `/`-joined path from the scan root, matched against the
 *   expanded folders. Empty for the root itself.
 * @param unlimitedBudget When true this subtree and its descendants ignore the
 *   user's entry cap. Set for always-visible directories like `.maestro`, whose
 *   contents drive Cue and Auto Run. They still stop at the hard
 *   ALWAYS_VISIBLE_MAX_ENTRIES ceiling.
 */
async function walkDirectory(
	dirPath: string,
	relPath: string,
	depth: number,
	state: WalkState,
	unlimitedBudget: boolean
): Promise<LocalTreeNode[]> {
	if (depth >= state.maxDepth && !state.expandedPaths.has(relPath)) return [];

	const entries = await fs.readdir(dirPath, { withFileTypes: true });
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
	const candidateEntries: { entry: (typeof ordered)[number]; name: string; fullPath: string }[] =
		[];

	for (const entry of ordered) {
		const name = entry.name.normalize('NFC');
		if (seen.has(name)) {
			logger.warn('readdir returned a duplicate entry', 'FileTreeWalk', { name, dirPath });
			continue;
		}
		seen.add(name);

		if (!ALWAYS_VISIBLE_FILES.has(entry.name) && shouldIgnore(entry.name, state.ignorePatterns)) {
			continue;
		}

		candidateEntries.push({ entry, name, fullPath: childPrefix + entry.name });
	}

	// Resolve dirent types (only symlinks actually hit fs.stat; regular entries are sync)
	const resolvedEntries = await Promise.all(
		candidateEntries.map(async (item) => ({
			...item,
			resolved: await resolveDirentType(item.entry, item.fullPath),
		}))
	);

	const tree: LocalTreeNode[] = [];
	const dirTasks: Array<{
		node: LocalTreeNode;
		fullPath: string;
		childRelPath: string;
		childUnlimited: boolean;
	}> = [];

	for (const { entry, name, fullPath, resolved } of resolvedEntries) {
		const childUnlimited =
			unlimitedBudget || (resolved.isDirectory && ALWAYS_VISIBLE_FILES.has(entry.name));
		const hasBudget = childUnlimited
			? state.alwaysVisibleUsed < state.alwaysVisibleMaxEntries
			: state.budgetUsed < state.maxEntries;

		if (resolved.isDirectory) {
			const folderNode: LocalTreeNode = { name, type: 'folder', children: [] };
			tree.push(folderNode);
			if (hasBudget) {
				dirTasks.push({
					node: folderNode,
					fullPath,
					childRelPath: relPath ? `${relPath}/${name}` : name,
					childUnlimited,
				});
			} else {
				if (childUnlimited) state.alwaysVisibleTruncated = true;
				else state.mainTruncated = true;
			}
		} else if (resolved.isFile || resolved.isBrokenSymlink) {
			if (!hasBudget) {
				if (childUnlimited) state.alwaysVisibleTruncated = true;
				else state.mainTruncated = true;
				continue;
			}
			if (childUnlimited) state.alwaysVisibleUsed++;
			else state.budgetUsed++;
			state.filesFound++;
			tree.push({ name, type: 'file' });
		}
	}

	// Walk sibling subdirectories with bounded concurrency (8) when plenty of
	// entry budget remains so Windows NTFS overlaps readdir I/O. When remaining
	// budget is tight (<= 64 entries), walk sequentially so sibling folders fold
	// in as empty as soon as the entry cap is hit without scanning past it.
	if (dirTasks.length > 0) {
		const remainingBudget = state.maxEntries - state.budgetUsed;
		const CONCURRENCY = remainingBudget <= 64 ? 1 : 8;
		let cursor = 0;
		const runWorker = async () => {
			while (cursor < dirTasks.length) {
				const task = dirTasks[cursor++];
				const stillHasBudget = task.childUnlimited
					? state.alwaysVisibleUsed < state.alwaysVisibleMaxEntries
					: state.budgetUsed < state.maxEntries;
				if (!stillHasBudget) {
					if (task.childUnlimited) state.alwaysVisibleTruncated = true;
					else state.mainTruncated = true;
					continue;
				}
				try {
					task.node.children = await walkDirectory(
						task.fullPath,
						task.childRelPath,
						depth + 1,
						state,
						task.childUnlimited
					);
				} catch {
					// Unreadable subdirectory (permissions, broken mount): keep the
					// folder visible and empty rather than failing the whole walk.
				}
			}
		};
		const workerCount = Math.min(CONCURRENCY, dirTasks.length);
		await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
	}

	return tree.sort((a, b) => {
		if (a.type === 'folder' && b.type !== 'folder') return -1;
		if (a.type !== 'folder' && b.type === 'folder') return 1;
		return a.name.localeCompare(b.name);
	});
}
