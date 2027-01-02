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

import { createHash } from 'crypto';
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
	/** Total file entries added to the tree. */
	filesFound: number;
	/** Total directories read. */
	directoriesScanned: number;
}

/** Options accepted by {@link readLocalFileTree}. */
export interface ReadLocalFileTreeOptions extends WalkLocalFileTreeOptions {
	/** Digest of the tree the caller already holds, from an earlier reply. */
	knownDigest?: string;
}

/** Reply of {@link readLocalFileTree}. `tree` is absent when `unchanged` is true. */
export type LocalTreeReply =
	| (LocalTreeScanResult & { unchanged?: false; digest: string })
	| (Omit<LocalTreeScanResult, 'tree'> & { unchanged: true; digest: string });

interface WalkState {
	ignorePatterns: string[];
	maxDepth: number;
	expandedPaths: Set<string>;
	maxEntries: number;
	budgetUsed: number;
	/** Files loaded from always-visible subtrees, bounded by ALWAYS_VISIBLE_MAX_ENTRIES. */
	alwaysVisibleUsed: number;
	filesFound: number;
	directoriesScanned: number;
	truncated: boolean;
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

	const state: WalkState = {
		ignorePatterns,
		maxDepth: options.maxDepth,
		expandedPaths: new Set(options.expandedPaths ?? []),
		maxEntries,
		budgetUsed: 0,
		alwaysVisibleUsed: 0,
		filesFound: 0,
		directoriesScanned: 0,
		truncated: false,
	};

	const tree = await walkDirectory(rootPath, '', 0, state, false);

	return {
		tree,
		truncated: state.truncated,
		filesFound: state.filesFound,
		directoriesScanned: state.directoriesScanned,
	};
}

/**
 * {@link walkLocalFileTree} for a caller in another process: when the walked tree
 * is the one the caller says it holds (`knownDigest`), the reply leaves it out.
 *
 * Copying the tree across IPC costs far more than hashing it. A 120,000-entry
 * tree takes ~15ms to serialize here and ~25ms or more to rebuild in the
 * renderer, on its main thread, against ~4ms to hash. The periodic refresh
 * almost always finds nothing new.
 */
export async function readLocalFileTree(
	rootPath: string,
	options: ReadLocalFileTreeOptions
): Promise<LocalTreeReply> {
	const { knownDigest, ...walkOptions } = options;
	const { tree, ...scan } = await walkLocalFileTree(rootPath, walkOptions);
	const digest = digestLocalFileTree(tree);
	if (digest === knownDigest) return { ...scan, unchanged: true, digest };
	return { ...scan, tree, digest };
}

/** Characters buffered between hash updates, since one native call per node is slow. */
const DIGEST_CHUNK_CHARS = 64 * 1024;

/**
 * Hash every name, type and nesting level of a tree, in order.
 *
 * It reads the finished tree and not the scan options, so ignore patterns, the
 * depth and entry caps and the expanded folders are covered by what they changed.
 * A name cannot contain NUL, so NUL ends each name, and a lone NUL ends a folder.
 */
function digestLocalFileTree(tree: LocalTreeNode[]): string {
	const hash = createHash('sha256');
	let buffer = '';
	const visit = (nodes: LocalTreeNode[]): void => {
		for (const node of nodes) {
			if (node.type === 'folder') {
				buffer += `D${node.name}\0`;
				visit(node.children ?? []);
				buffer += '\0';
			} else {
				buffer += `F${node.name}\0`;
			}
			if (buffer.length >= DIGEST_CHUNK_CHARS) {
				hash.update(buffer);
				buffer = '';
			}
		}
	};
	visit(tree);
	return hash.update(buffer).digest('hex');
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
	const tree: LocalTreeNode[] = [];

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

		const fullPath = childPrefix + entry.name;
		// Symlinks are classified by their target, so a linked directory is walked
		// rather than dropped.
		const resolved = await resolveDirentType(entry, fullPath);
		const childUnlimited =
			unlimitedBudget || (resolved.isDirectory && ALWAYS_VISIBLE_FILES.has(entry.name));
		const hasBudget = childUnlimited
			? state.alwaysVisibleUsed < ALWAYS_VISIBLE_MAX_ENTRIES
			: state.budgetUsed < state.maxEntries;

		if (resolved.isDirectory) {
			let children: LocalTreeNode[] = [];
			if (hasBudget) {
				try {
					children = await walkDirectory(
						fullPath,
						relPath ? `${relPath}/${name}` : name,
						depth + 1,
						state,
						childUnlimited
					);
				} catch {
					// Unreadable subdirectory (permissions, broken mount): keep the
					// folder visible and empty rather than failing the whole walk.
				}
			} else {
				// Cap hit before we could descend: show the folder so the user knows
				// it exists, with nothing under it.
				state.truncated = true;
			}
			tree.push({ name, type: 'folder', children });
		} else if (resolved.isFile || resolved.isBrokenSymlink) {
			if (!hasBudget) {
				state.truncated = true;
				continue;
			}
			if (childUnlimited) state.alwaysVisibleUsed++;
			else state.budgetUsed++;
			state.filesFound++;
			tree.push({ name, type: 'file' });
		}
	}

	return tree.sort((a, b) => {
		if (a.type === 'folder' && b.type !== 'folder') return -1;
		if (a.type !== 'folder' && b.type === 'folder') return 1;
		return a.name.localeCompare(b.name);
	});
}
