import { isExpectedBridgeError } from '../../shared/bridgeError';
import { canonicalJson } from '../../shared/canonicalJson';
import {
	getAllFolderPaths as getAllFolderPathsShared,
	walkTreePartitioned,
} from '../../shared/treeUtils';
import { isImageFile } from '../../shared/gitUtils';
import { unloadedFileTreeState as sharedUnloadedFileTreeState } from '../../shared/fileTreeCache';
import { isMediaFile } from '../../shared/mediaTypes';
import {
	shouldIgnore,
	parseGitignoreContent,
	LOCAL_IGNORE_DEFAULTS,
	ALWAYS_VISIBLE_MAX_ENTRIES,
} from '../../shared/globUtils';
import { logger } from './logger';
import { isWebDesktop } from './runtimeContext';
import type { Session } from '../types';

/** Session fields that describe the in-memory file-tree scan, not the agent. */
export type FileTreeCacheFields = Pick<
	Session,
	| 'fileTree'
	| 'fileTreeStats'
	| 'fileTreeTruncated'
	| 'fileTreeLoadedCap'
	| 'fileTreeMaestroTruncatedCap'
	| 'fileTreeLoading'
	| 'fileTreeLoadingProgress'
	| 'fileTreeLastScanTime'
	| 'fileTreeError'
	| 'fileTreeRetryAt'
>;

/**
 * The file-tree fields of an agent whose tree has not been scanned yet.
 *
 * The auto-loader in useFileTreeManagement decides "already loaded" from
 * `fileTreeLoadedCap` and `fileTreeStats`. The tree itself is never persisted,
 * so any of these fields that survives a restart (or a directory move) next to
 * an empty tree tells the loader to skip a folder it never scanned, and the
 * Files panel stays on "No files found". Persistence, restore, and relocation
 * all reset through this one object, which the main process's write boundary
 * shares (`src/shared/fileTreeCache.ts`), so a new field cannot be missed.
 */
export function unloadedFileTreeState(): FileTreeCacheFields {
	return sharedUnloadedFileTreeState();
}

/**
 * Check if a file should be opened in external app based on extension
 */
export function shouldOpenExternally(filename: string): boolean {
	// Images that can be previewed inline should NOT open externally
	if (isImageFile(filename)) {
		return false;
	}

	// Same for audio/video Maestro can play itself. Only the containers Chromium
	// can actually decode qualify, so the formats it cannot demux (mkv, avi, wmv,
	// flv, wma) stay in the list below and keep opening in the system player.
	if (isMediaFile(filename)) {
		return false;
	}

	const ext = filename.split('.').pop()?.toLowerCase();
	// File types that should open in default system app
	const externalExtensions = [
		// Documents
		'pdf',
		'doc',
		'docx',
		'xls',
		'xlsx',
		'ppt',
		'pptx',
		// Images that can't be previewed inline (raw formats, etc.)
		'tiff',
		'tif',
		'heic',
		'heif',
		// macOS/iOS specific
		'icns',
		'car',
		'actool',
		// Design files
		'psd',
		'ai',
		'sketch',
		'fig',
		'xd',
		// Video/audio Chromium cannot demux, so Maestro's own player can't help.
		// Playable formats are handled by the isMediaFile check above and must not
		// be listed here.
		'avi',
		'mkv',
		'wmv',
		'flv',
		'wma',
		// Archives
		'zip',
		'tar',
		'gz',
		'7z',
		'rar',
		'bz2',
		'xz',
		'tgz',
		// Executables/binaries
		'exe',
		'dmg',
		'app',
		'deb',
		'rpm',
		'msi',
		'pkg',
		'bin',
		// Compiled/object files
		'o',
		'a',
		'so',
		'dylib',
		'dll',
		'class',
		'pyc',
		'pyo',
		// Database files
		'db',
		'sqlite',
		'sqlite3',
		// Fonts
		'ttf',
		'otf',
		'woff',
		'woff2',
		'eot',
		// Other binary formats
		'iso',
		'img',
		'vmdk',
		'vdi',
	];
	return externalExtensions.includes(ext || '');
}

export interface FileTreeNode {
	name: string;
	type: 'file' | 'folder';
	children?: FileTreeNode[];
}

/**
 * SSH context for remote file operations
 */
export interface SshContext {
	/** SSH remote config ID */
	sshRemoteId?: string;
	/** Remote working directory */
	remoteCwd?: string;
	/** Glob patterns to ignore when indexing (for SSH remotes) */
	ignorePatterns?: string[];
	/** Whether to honor .gitignore files on remote */
	honorGitignore?: boolean;
}

/**
 * Progress callback for streaming file tree loading updates.
 * Provides real-time feedback during slow SSH directory walks.
 */
export interface FileTreeProgress {
	/** Total directories scanned so far */
	directoriesScanned: number;
	/** Total files found so far */
	filesFound: number;
	/** Current directory being scanned */
	currentDirectory: string;
	/** Partial tree built so far (can be used for progressive display) */
	partialTree?: FileTreeNode[];
}

export type FileTreeProgressCallback = (progress: FileTreeProgress) => void;

/**
 * Internal state for tracking progress during recursive file tree loading.
 */
interface LoadingState {
	directoriesScanned: number;
	filesFound: number;
	onProgress?: FileTreeProgressCallback;
	/** Effective ignore patterns (user patterns + gitignore if enabled) */
	ignorePatterns: string[];
	/** Whether this is an SSH remote context */
	isRemote: boolean;
	/** Max file entries before we stop walking. Folders do not count. */
	maxEntries: number;
	/** Max file entries inside always-visible subtrees (`.maestro`). */
	alwaysVisibleMaxEntries: number;
	/**
	 * Files counted toward the entry cap. Files inside an always-visible subtree
	 * (e.g. `.maestro`) are excluded so prioritized content can never starve
	 * sibling directories of their budget.
	 */
	budgetUsed: number;
	/** Files loaded from always-visible subtrees, bounded by alwaysVisibleMaxEntries. */
	alwaysVisibleUsed: number;
	/** True once we've hit the main entry cap and started skipping further files. */
	mainTruncated: boolean;
	/** True once we've hit the always-visible (`.maestro`) entry cap. */
	alwaysVisibleTruncated: boolean;
	/** Optional abort signal - when aborted, the recursion stops issuing new readDir calls. */
	signal?: AbortSignal;
}

/** Thrown when a file tree load is aborted via {@link AbortSignal}. */
export class FileTreeAbortError extends Error {
	constructor() {
		super('File tree load aborted');
		this.name = 'FileTreeAbortError';
	}
}

/**
 * Result returned by {@link loadFileTree}. Wraps the tree with metadata so
 * callers can detect when the scan was truncated by the entry cap.
 */
export interface FileTreeLoadResult {
	/** The loaded file tree (sorted, folders first). */
	tree: FileTreeNode[];
	/** True if the scan stopped early because the entry cap was reached. */
	truncated: boolean;
	/**
	 * True when truncation was caused solely by the always-visible (`.maestro`)
	 * cap rather than the main `maxEntries` cap.
	 */
	alwaysVisibleTruncatedOnly?: boolean;
	/** Total file entries observed during the scan (may exceed maxEntries by the last batch). */
	filesFound: number;
}

/** Files that should always appear in the file tree regardless of ignore patterns */
const ALWAYS_VISIBLE_FILES = new Set(['.maestro']);

/** Options for local (non-SSH) file tree loading */
export interface LocalFileTreeOptions {
	/** Glob patterns to ignore. When provided, replaces LOCAL_IGNORE_DEFAULTS. */
	ignorePatterns?: string[];
	/** Whether to parse and honor the root .gitignore file (default: false). */
	honorGitignore?: boolean;
	/**
	 * Expanded folders (root-relative, `/`-joined) that are read past `maxDepth`,
	 * so a folder the depth cap cut off shows its contents once it is opened.
	 */
	expandedPaths?: string[];
	/**
	 * Optional override for the always-visible (`.maestro`) file cap.
	 * Omit for {@link ALWAYS_VISIBLE_MAX_ENTRIES}; pass a positive number for
	 * "Load more" or `null` for unlimited ("Load all").
	 */
	alwaysVisibleMaxEntries?: number | null;
	/** Skip the short-TTL web-desktop cache and force a fresh host scan (explicit refresh). */
	bypassCache?: boolean;
}

const WEB_DIR_TREE_CACHE_TTL_MS = 30_000;
const WEB_DIR_TREE_CACHE_MAX_ENTRIES = 8;
// Trees above this entry count are held via WeakRef so they share across agents in the
// same workspace while active, yet release immediately on GC once dehydrated out of MRU.
const WEB_DIR_TREE_STRONG_MAX_FILES = 10_000;

type DirTreeRawResult = Awaited<ReturnType<typeof window.maestro.fs.readDirTree>>;
type DirTreeMeta = Omit<DirTreeRawResult, 'tree'>;
interface WeakRefLike<T extends object> {
	deref(): T | undefined;
}
type WeakRefCtor = new <T extends object>(target: T) => WeakRefLike<T>;
type DirTreeCacheEntry = {
	strong?: DirTreeRawResult;
	// Reference `result.tree` (the array retained on `session.fileTree`), not the ephemeral wrapper.
	weakTree?: WeakRefLike<DirTreeRawResult['tree']>;
	meta?: DirTreeMeta;
	expiresAt: number;
};
const webDirTreeCache = new Map<string, DirTreeCacheEntry>();
const webDirTreeInFlight = new Map<string, Promise<DirTreeRawResult>>();

function getWebDirTreeCacheKey(
	dirPath: string,
	maxDepth: number,
	maxEntries: number,
	localOptions?: LocalFileTreeOptions
): string {
	return canonicalJson([
		dirPath,
		Number.isFinite(maxDepth) ? maxDepth : null,
		Number.isFinite(maxEntries) ? maxEntries : null,
		localOptions?.ignorePatterns ?? null,
		Boolean(localOptions?.honorGitignore),
		localOptions?.expandedPaths ?? null,
		localOptions?.alwaysVisibleMaxEntries !== undefined &&
		Number.isFinite(localOptions.alwaysVisibleMaxEntries)
			? localOptions.alwaysVisibleMaxEntries
			: null,
	]);
}

function readWebDirTreeCache(key: string, now: number): DirTreeRawResult | undefined {
	const entry = webDirTreeCache.get(key);
	if (!entry) return undefined;
	if (entry.expiresAt <= now) {
		webDirTreeCache.delete(key);
		return undefined;
	}
	let result = entry.strong;
	if (!result && entry.weakTree && entry.meta) {
		const tree = entry.weakTree.deref();
		if (tree) result = { ...entry.meta, tree };
	}
	if (!result) {
		webDirTreeCache.delete(key);
		return undefined;
	}
	webDirTreeCache.delete(key);
	webDirTreeCache.set(key, entry);
	return result;
}

function storeWebDirTreeCache(key: string, result: DirTreeRawResult): void {
	webDirTreeCache.delete(key);
	const expiresAt = Date.now() + WEB_DIR_TREE_CACHE_TTL_MS;
	const WeakRefImpl = (globalThis as unknown as { WeakRef?: WeakRefCtor }).WeakRef;
	let entry: DirTreeCacheEntry;
	if (result.filesFound <= WEB_DIR_TREE_STRONG_MAX_FILES || typeof WeakRefImpl !== 'function') {
		entry = { strong: result, expiresAt };
	} else {
		const { tree, ...meta } = result;
		entry = { weakTree: new WeakRefImpl(tree), meta, expiresAt };
	}
	webDirTreeCache.set(key, entry);
	while (webDirTreeCache.size > WEB_DIR_TREE_CACHE_MAX_ENTRIES) {
		const oldest = webDirTreeCache.keys().next().value;
		if (oldest === undefined) break;
		webDirTreeCache.delete(oldest);
	}
}

/** Find the node at a `/`-joined path relative to the tree root. */
export function findTreeNode(
	nodes: FileTreeNode[],
	relativePath: string
): FileTreeNode | undefined {
	let level: FileTreeNode[] | undefined = nodes;
	let node: FileTreeNode | undefined;
	for (const segment of relativePath.split('/')) {
		node = level?.find((n) => n.name === segment);
		if (!node) return undefined;
		level = node.children;
	}
	return node;
}

/**
 * Whether the folder at `relativePath` may hold contents the scan never read
 * because `maxDepth` stopped it there. The scan returns such a folder with no
 * children, which draws exactly like an empty folder, so expanding it showed
 * nothing at all. A genuinely empty folder at that depth matches too; reading
 * it costs one directory listing and changes nothing.
 */
export function isDepthCappedFolder(
	tree: FileTreeNode[],
	relativePath: string,
	maxDepth: number
): boolean {
	if (relativePath.split('/').length < maxDepth) return false;
	const node = findTreeNode(tree, relativePath);
	return node?.type === 'folder' && (node.children?.length ?? 0) === 0;
}

/** Return a copy of `nodes` with the folder at `segments` given `children`. */
function withFolderChildren(
	nodes: FileTreeNode[],
	segments: string[],
	children: FileTreeNode[]
): FileTreeNode[] {
	const [head, ...rest] = segments;
	return nodes.map((node) =>
		node.name !== head || node.type !== 'folder'
			? node
			: {
					...node,
					children: rest.length
						? withFolderChildren(node.children ?? [], rest, children)
						: children,
				}
	);
}

/**
 * Load file tree from directory recursively.
 *
 * Applies two independent limits:
 * - `maxDepth` - hard cap on recursion depth. Enforced the same way at every
 *   level.
 * - `maxEntries` - soft cap on the number of file entries (folders are not
 *   counted). Once reached, further files are skipped and the returned result
 *   is flagged `truncated`. Pass `Infinity` to disable.
 *
 * Entries listed in {@link ALWAYS_VISIBLE_FILES} (e.g. `.maestro`) are
 * processed before other entries at every level and walked with an unlimited
 * budget - their files do not count toward `maxEntries`. This guarantees that
 * project-critical content survives even on SSH remotes where the cap has
 * been reduced. They still stop at the hard `ALWAYS_VISIBLE_MAX_ENTRIES`
 * ceiling, so a runaway `.maestro` cannot flood the renderer.
 *
 * @param dirPath - The directory path to load
 * @param maxDepth - Maximum recursion depth (default: 5)
 * @param currentDepth - Current recursion depth (internal use)
 * @param sshContext - Optional SSH context for remote file operations
 * @param onProgress - Optional callback for progress updates (useful for SSH)
 * @param localOptions - Optional configuration for local (non-SSH) scans
 * @param maxEntries - Maximum number of file entries to load before truncating
 *   (default: `Infinity`, meaning no cap). Callers that surface results to the
 *   user should pass the `fileExplorerMaxEntries` setting.
 */
export async function loadFileTree(
	dirPath: string,
	maxDepth = 5,
	currentDepth = 0,
	sshContext?: SshContext,
	onProgress?: FileTreeProgressCallback,
	localOptions?: LocalFileTreeOptions,
	maxEntries: number = Number.POSITIVE_INFINITY,
	signal?: AbortSignal
): Promise<FileTreeLoadResult> {
	const isRemote = Boolean(sshContext?.sshRemoteId);

	// Local trees are walked in the main process in one round-trip. Recursing
	// from here costs an IPC round-trip per directory, and on a large tree those
	// round-trips are the whole load time - each one has to be scheduled on a
	// renderer main thread that may be busy rendering a streaming transcript, so
	// a walk worth ~100ms of disk work stretched into minutes of spinner.
	if (!isRemote) {
		if (signal?.aborted) throw new FileTreeAbortError();
		const readOptions = {
			maxDepth,
			maxEntries: Number.isFinite(maxEntries) ? maxEntries : undefined,
			ignorePatterns: localOptions?.ignorePatterns,
			honorGitignore: localOptions?.honorGitignore,
			expandedPaths: localOptions?.expandedPaths,
			...(localOptions?.alwaysVisibleMaxEntries !== undefined
				? { alwaysVisibleMaxEntries: localOptions.alwaysVisibleMaxEntries }
				: {}),
		};
		let result: DirTreeRawResult;
		if (isWebDesktop()) {
			const cacheKey = getWebDirTreeCacheKey(dirPath, maxDepth, maxEntries, localOptions);
			const cached = !localOptions?.bypassCache
				? readWebDirTreeCache(cacheKey, Date.now())
				: undefined;
			if (cached) {
				result = cached;
			} else {
				let req = !localOptions?.bypassCache ? webDirTreeInFlight.get(cacheKey) : undefined;
				if (!req) {
					const currentReq = window.maestro.fs
						.readDirTree(dirPath, readOptions)
						.then((fresh) => {
							if (webDirTreeInFlight.get(cacheKey) === currentReq) {
								storeWebDirTreeCache(cacheKey, fresh);
							}
							return fresh;
						})
						.finally(() => {
							if (webDirTreeInFlight.get(cacheKey) === currentReq) {
								webDirTreeInFlight.delete(cacheKey);
							}
						});
					req = currentReq;
					webDirTreeInFlight.set(cacheKey, currentReq);
				}
				result = await req;
			}
		} else {
			result = await window.maestro.fs.readDirTree(dirPath, readOptions);
		}
		if (signal?.aborted) throw new FileTreeAbortError();
		onProgress?.({
			directoriesScanned: result.directoriesScanned,
			filesFound: result.filesFound,
			currentDirectory: dirPath,
		});
		return {
			tree: result.tree,
			truncated: result.truncated,
			...(result.alwaysVisibleTruncatedOnly ? { alwaysVisibleTruncatedOnly: true } : {}),
			filesFound: result.filesFound,
		};
	}

	// Build effective ignore patterns
	let ignorePatterns: string[] = [];

	if (isRemote) {
		// For remote: use configurable patterns from settings
		ignorePatterns = sshContext?.ignorePatterns || [];

		// If honor gitignore is enabled, try to fetch and parse the remote .gitignore
		if (sshContext?.honorGitignore && sshContext?.sshRemoteId) {
			try {
				const gitignorePatterns = await fetchRemoteGitignorePatterns(
					dirPath,
					sshContext.sshRemoteId
				);
				ignorePatterns = [...ignorePatterns, ...gitignorePatterns];
			} catch (error) {
				if (isExpectedBridgeError(error)) throw error;
				// Silently ignore - .gitignore may not exist or be readable
			}
		}
	} else {
		// For local: use configurable patterns from settings, falling back to hardcoded defaults
		ignorePatterns = localOptions?.ignorePatterns ?? LOCAL_IGNORE_DEFAULTS;

		// If honor gitignore is enabled, try to parse the local .gitignore
		if (localOptions?.honorGitignore) {
			try {
				const content = await window.maestro.fs.readFile(`${dirPath}/.gitignore`);
				if (content) {
					ignorePatterns = [...ignorePatterns, ...parseGitignoreContent(content)];
				}
			} catch (error) {
				if (isExpectedBridgeError(error)) throw error;
				// .gitignore may not exist or be readable - not an error
			}
		}
	}

	const resolvedAlwaysVisibleMaxEntries =
		localOptions?.alwaysVisibleMaxEntries === null
			? Number.POSITIVE_INFINITY
			: typeof localOptions?.alwaysVisibleMaxEntries === 'number' &&
				  localOptions.alwaysVisibleMaxEntries > 0
				? localOptions.alwaysVisibleMaxEntries
				: ALWAYS_VISIBLE_MAX_ENTRIES;

	// Initialize loading state at the top level
	const state: LoadingState = {
		directoriesScanned: 0,
		filesFound: 0,
		onProgress,
		ignorePatterns,
		isRemote,
		maxEntries: maxEntries > 0 ? maxEntries : Number.POSITIVE_INFINITY,
		alwaysVisibleMaxEntries: resolvedAlwaysVisibleMaxEntries,
		budgetUsed: 0,
		alwaysVisibleUsed: 0,
		mainTruncated: false,
		alwaysVisibleTruncated: false,
		signal,
	};

	const tree = await loadFileTreeRecursive(dirPath, maxDepth, currentDepth, sshContext, state);
	const truncated = state.mainTruncated || state.alwaysVisibleTruncated;
	return {
		tree,
		truncated,
		...(state.alwaysVisibleTruncated && !state.mainTruncated
			? { alwaysVisibleTruncatedOnly: true }
			: {}),
		filesFound: state.filesFound,
	};
}

/**
 * Fetch and parse .gitignore patterns from a remote directory.
 * @param dirPath - The remote directory path
 * @param sshRemoteId - The SSH remote config ID
 * @returns Array of gitignore patterns (simplified name-based matching)
 */
async function fetchRemoteGitignorePatterns(
	dirPath: string,
	sshRemoteId: string
): Promise<string[]> {
	try {
		const content = await window.maestro.fs.readFile(`${dirPath}/.gitignore`, sshRemoteId);
		return content ? parseGitignoreContent(content) : [];
	} catch (error) {
		if (isExpectedBridgeError(error)) throw error;
		return [];
	}
}

/**
 * Internal recursive implementation with shared state for progress tracking.
 *
 * @param unlimitedBudget When true, the entry cap is bypassed for this subtree
 *   and its descendants. Used to fully load always-visible directories like
 *   `.maestro` even when the SSH-reduced cap has been reached elsewhere. The
 *   subtree still stops at the hard ALWAYS_VISIBLE_MAX_ENTRIES ceiling.
 */
async function loadFileTreeRecursive(
	dirPath: string,
	maxDepth: number,
	currentDepth: number,
	sshContext: SshContext | undefined,
	state: LoadingState,
	unlimitedBudget: boolean = false
): Promise<FileTreeNode[]> {
	if (currentDepth >= maxDepth) return [];
	if (state.signal?.aborted) throw new FileTreeAbortError();

	try {
		const entries = await window.maestro.fs.readDir(dirPath, sshContext?.sshRemoteId);
		if (state.signal?.aborted) throw new FileTreeAbortError();
		const tree: FileTreeNode[] = [];

		// Update progress: we've scanned a directory
		state.directoriesScanned++;

		// Report progress with current directory being scanned
		if (state.onProgress) {
			state.onProgress({
				directoriesScanned: state.directoriesScanned,
				filesFound: state.filesFound,
				currentDirectory: dirPath,
			});
		}

		// Track seen names to deduplicate entries (guards against edge cases
		// where the OS or IPC layer returns the same entry more than once).
		const seen = new Set<string>();

		// Process always-visible directories (e.g. `.maestro`) first so they're
		// loaded ahead of bulk content - important on SSH where each dir is its
		// own round-trip and the entry cap may be reduced.
		const orderedEntries = [...entries].sort((a, b) => {
			const aPriority = a.isDirectory && ALWAYS_VISIBLE_FILES.has(a.name) ? 0 : 1;
			const bPriority = b.isDirectory && ALWAYS_VISIBLE_FILES.has(b.name) ? 0 : 1;
			return aPriority - bPriority;
		});

		for (const entry of orderedEntries) {
			const normalizedName = entry.name.normalize('NFC');
			if (seen.has(normalizedName)) {
				logger.warn('[loadFileTree] readDir returned duplicate entry:', undefined, [
					entry.name,
					'in',
					dirPath,
				]);
				continue;
			}
			seen.add(normalizedName);

			// Skip entries that match ignore patterns (but never hide always-visible files)
			if (!ALWAYS_VISIBLE_FILES.has(entry.name) && shouldIgnore(entry.name, state.ignorePatterns)) {
				continue;
			}

			// Always-visible directories propagate unlimited-budget to descendants so
			// e.g. all of `.maestro/playbooks/**` survives the cap.
			const childUnlimited =
				unlimitedBudget || (entry.isDirectory && ALWAYS_VISIBLE_FILES.has(entry.name));
			const hasBudget = childUnlimited
				? state.alwaysVisibleUsed < state.alwaysVisibleMaxEntries
				: state.budgetUsed < state.maxEntries;

			if (entry.isDirectory) {
				if (state.signal?.aborted) throw new FileTreeAbortError();
				// Wrap child directory reads in try/catch so a single failing
				// subdirectory (permissions, spaces in name over SSH, broken
				// symlinks, etc.) doesn't kill the entire tree walk.
				let children: FileTreeNode[] = [];
				if (hasBudget) {
					try {
						children = await loadFileTreeRecursive(
							`${dirPath}/${entry.name}`,
							maxDepth,
							currentDepth + 1,
							sshContext,
							state,
							childUnlimited
						);
					} catch (childErr) {
						// Re-throw aborts so the whole walk stops; skip unreadable child
						// directories so a single failing subdir doesn't kill the walk.
						if (childErr instanceof FileTreeAbortError || isExpectedBridgeError(childErr))
							throw childErr;
					}
				} else {
					// Cap hit before we could recurse: fold this in as an empty placeholder
					// so the user still sees that the folder exists.
					if (childUnlimited) state.alwaysVisibleTruncated = true;
					else state.mainTruncated = true;
				}
				tree.push({
					name: entry.name,
					type: 'folder',
					children,
				});
			} else if (entry.isFile) {
				if (!hasBudget) {
					if (childUnlimited) state.alwaysVisibleTruncated = true;
					else state.mainTruncated = true;
					// Stop adding files at this level; siblings in deeper dirs
					// also short-circuit via the directory guard above.
					continue;
				}
				if (unlimitedBudget) state.alwaysVisibleUsed++;
				else state.budgetUsed++;
				state.filesFound++;
				tree.push({
					name: entry.name,
					type: 'file',
				});

				// Report progress periodically for files (every 10 files to avoid too many updates)
				if (state.onProgress && state.filesFound % 10 === 0) {
					state.onProgress({
						directoriesScanned: state.directoriesScanned,
						filesFound: state.filesFound,
						currentDirectory: dirPath,
					});
				}
			}
		}

		return tree.sort((a, b) => {
			// Folders first, then alphabetically
			if (a.type === 'folder' && b.type !== 'folder') return -1;
			if (a.type !== 'folder' && b.type === 'folder') return 1;
			return a.name.localeCompare(b.name);
		});
	} catch (error) {
		if (error instanceof FileTreeAbortError || isExpectedBridgeError(error)) throw error;
		logger.error('Error loading file tree:', undefined, error);
		throw error; // Propagate error to be caught by caller
	}
}

/**
 * Get all folder paths from a file tree recursively
 * @see {@link getAllFolderPathsShared} from shared/treeUtils for the underlying implementation
 */
export function getAllFolderPaths(nodes: FileTreeNode[], currentPath = ''): string[] {
	return getAllFolderPathsShared(nodes, currentPath);
}

/**
 * Build a hierarchical {@link FileTreeNode} array from flat lists of directory
 * and file paths. Paths must be relative (no leading `/` or `./`) and use `/`
 * as separator. Used by the SSH batched-find loader to assemble the tree from
 * the flat output of `find`.
 *
 * Folders without an explicit parent in the directory list are attached to the
 * root - this can happen when `excludePaths` prunes a parent or when the entry
 * cap drops mid-tree files whose ancestor dirs are still listed.
 */
export function buildTreeFromPaths(directories: string[], files: string[]): FileTreeNode[] {
	const folderMap = new Map<string, FileTreeNode>();
	const root: FileTreeNode[] = [];

	const basenameOf = (p: string): string => {
		const i = p.lastIndexOf('/');
		return i >= 0 ? p.slice(i + 1) : p;
	};
	const parentOf = (p: string): string => {
		const i = p.lastIndexOf('/');
		return i >= 0 ? p.slice(0, i) : '';
	};

	// Create every folder before attaching any, so input order does not matter and
	// no global sort is needed. A depth sort here split both paths on every
	// comparison and froze the renderer on each refresh of a large SSH tree.
	for (const dirPath of directories) {
		if (!dirPath || folderMap.has(dirPath)) continue;
		folderMap.set(dirPath, {
			name: basenameOf(dirPath).normalize('NFC'),
			type: 'folder',
			children: [],
		});
	}

	const childrenOf = (path: string): FileTreeNode[] => {
		const parent = parentOf(path);
		return (parent === '' ? undefined : folderMap.get(parent)?.children) ?? root;
	};

	for (const [dirPath, node] of folderMap) childrenOf(dirPath).push(node);

	for (const filePath of files) {
		if (!filePath) continue;
		childrenOf(filePath).push({ name: basenameOf(filePath).normalize('NFC'), type: 'file' });
	}

	const sortNodes = (nodes: FileTreeNode[]): FileTreeNode[] => {
		nodes.sort((a, b) => {
			if (a.type === 'folder' && b.type !== 'folder') return -1;
			if (a.type !== 'folder' && b.type === 'folder') return 1;
			return a.name.localeCompare(b.name);
		});
		for (const n of nodes) if (n.children) sortNodes(n.children);
		return nodes;
	};
	return sortNodes(root);
}

/**
 * Splice a `.maestro` subtree (loaded in its own phase) into the rest-of-tree
 * result. The rest tree should have been loaded with `excludePaths: ['.maestro']`
 * so it doesn't already contain `.maestro` - this helper guards against that
 * anyway by filtering it out.
 */
export function spliceMaestroIntoTree(
	restTree: FileTreeNode[],
	maestroChildren: FileTreeNode[] | undefined
): FileTreeNode[] {
	const filtered = restTree.filter((n) => n.name !== '.maestro');
	if (maestroChildren && maestroChildren.length > 0) {
		filtered.push({
			name: '.maestro',
			type: 'folder',
			children: maestroChildren,
		});
	}
	return filtered.sort((a, b) => {
		if (a.type === 'folder' && b.type !== 'folder') return -1;
		if (a.type !== 'folder' && b.type === 'folder') return 1;
		return a.name.localeCompare(b.name);
	});
}

/**
 * Most depth-capped expanded folders a single remote load will list. Each one
 * is its own SSH round-trip, and "Expand All" on a large remote tree can open
 * thousands of them at once; without a bound every periodic refresh would pay
 * for all of them. The shallowest folders are listed first.
 */
export const MAX_REMOTE_DEEP_FOLDER_LISTINGS = 20;

/** Options for {@link loadFileTreeRemoteBatched}. */
export interface RemoteBatchedLoadOptions {
	/** Hard depth cap (passed to `find -maxdepth`). */
	maxDepth: number;
	/** Soft cap on file entries (folders are always complete to maxDepth). */
	maxEntries: number;
	/**
	 * Cap on file entries inside `.maestro`. Omit for {@link ALWAYS_VISIBLE_MAX_ENTRIES};
	 * pass a positive number for "Load more" or `null` for unlimited ("Load all").
	 */
	alwaysVisibleMaxEntries?: number | null;
	/** Glob name patterns to prune server-side via `find -name`. */
	ignorePatterns: string[];
	/** Whether to fetch and merge the remote root `.gitignore`. */
	honorGitignore: boolean;
	/** Required SSH remote ID. */
	sshRemoteId: string;
	/**
	 * Expanded folders (root-relative, `/`-joined). Any the depth cap cut off
	 * get a one-level listing of their own, up to
	 * {@link MAX_REMOTE_DEEP_FOLDER_LISTINGS} per load.
	 */
	expandedPaths?: string[];
	/** Aborts pending phases when fired. */
	signal?: AbortSignal;
	/** Progress callback - fired at phase boundaries. */
	onProgress?: FileTreeProgressCallback;
	/**
	 * Optional callback fired when an intermediate phase completes, so the
	 * renderer can paint partial results before the final phase resolves.
	 * Called with: ('maestro', maestroSubtree) and ('rest', restTree).
	 */
	onPhase?: (
		phase: 'maestro' | 'rest',
		partial: { maestro?: FileTreeNode[]; rest?: FileTreeNode[] }
	) => void;
}

/**
 * Load a remote file tree using batched `find` calls.
 *
 * Issues two SSH round-trips total:
 *  1. **Maestro phase** - enumerate `<root>/.maestro` (unlimited budget). Loads
 *     first because `.maestro` drives Cue, playbooks, and other features that
 *     should be available as soon as possible.
 *  2. **Rest phase** - enumerate the rest of the tree with the file cap and
 *     `.maestro` pruned out (we already have it).
 *
 * Replaces the per-directory recursive `readDir` walk that issued one SSH call
 * per remote directory (hundreds of calls on a moderately-sized project).
 *
 * The shallow top-level paint is **not** handled here - the caller fires that
 * separately for instant first paint, then awaits this for the full result.
 */
export async function loadFileTreeRemoteBatched(
	rootPath: string,
	options: RemoteBatchedLoadOptions
): Promise<FileTreeLoadResult> {
	const {
		maxDepth,
		maxEntries,
		alwaysVisibleMaxEntries,
		ignorePatterns,
		honorGitignore,
		sshRemoteId,
		expandedPaths,
		signal,
		onProgress,
		onPhase,
	} = options;

	const alwaysVisibleMaxFiles =
		alwaysVisibleMaxEntries === null
			? undefined
			: typeof alwaysVisibleMaxEntries === 'number' &&
				  Number.isFinite(alwaysVisibleMaxEntries) &&
				  alwaysVisibleMaxEntries > 0
				? alwaysVisibleMaxEntries
				: ALWAYS_VISIBLE_MAX_ENTRIES;

	if (signal?.aborted) throw new FileTreeAbortError();

	const partial: { maestro?: FileTreeNode[]; rest?: FileTreeNode[] } = {};

	// Overlap `.maestro` listing with `.gitignore` (and with `rest` immediately
	// when `!honorGitignore` or as soon as `.gitignore` settles). `.maestro`
	// always runs with `ignorePatterns: []`, so it never depends on `.gitignore`
	// and can paint progressively via `onPhase('maestro', partial)` as soon as
	// it settles.
	if (onProgress) {
		onProgress({
			directoriesScanned: 0,
			filesFound: 0,
			currentDirectory: `${rootPath}/.maestro`,
		});
	}

	let maestroChildren: FileTreeNode[] = [];
	let maestroDirsScanned = 0;
	let maestroFilesFound = 0;
	let maestroTruncated = false;

	const maestroPromise = (async () => {
		try {
			const maestroResult = await window.maestro.fs.listTreeRemote(
				`${rootPath}/.maestro`,
				sshRemoteId,
				{
					maxDepth,
					ignorePatterns: [],
					// Exempt from the user's entry cap, but bounded by default so a `.maestro`
					// holding thousands of Auto Run documents does not stall automatic scans.
					// Explicit Load more / Load all overrides lift this ceiling.
					maxFiles: alwaysVisibleMaxFiles,
				}
			);
			if (signal?.aborted) throw new FileTreeAbortError();
			maestroChildren = buildTreeFromPaths(maestroResult.directories, maestroResult.files);
			maestroDirsScanned = maestroResult.directories.length;
			maestroFilesFound = maestroResult.files.length;
			maestroTruncated = maestroResult.truncated;
			partial.maestro = maestroChildren;
			onPhase?.('maestro', { ...partial });
		} catch (err) {
			if (err instanceof FileTreeAbortError || isExpectedBridgeError(err)) throw err;
			// .maestro missing/unreadable - log and continue with empty subtree
			logger.debug('[loadFileTreeRemoteBatched] .maestro phase failed:', undefined, err);
		}
	})();

	let effectiveIgnorePatterns = ignorePatterns;
	const restPromise = (async () => {
		if (honorGitignore) {
			try {
				const gitignorePatterns = await fetchRemoteGitignorePatterns(rootPath, sshRemoteId);
				effectiveIgnorePatterns = [...effectiveIgnorePatterns, ...gitignorePatterns];
			} catch (error) {
				if (isExpectedBridgeError(error)) throw error;
				// .gitignore may not exist or be readable - not an error
			}
			if (signal?.aborted) throw new FileTreeAbortError();
		}

		if (onProgress) {
			onProgress({
				directoriesScanned: maestroDirsScanned,
				filesFound: maestroFilesFound,
				currentDirectory: rootPath,
			});
		}

		const restResult = await window.maestro.fs.listTreeRemote(rootPath, sshRemoteId, {
			maxDepth,
			ignorePatterns: effectiveIgnorePatterns,
			excludePaths: ['.maestro'],
			maxFiles: maxEntries > 0 && Number.isFinite(maxEntries) ? maxEntries : undefined,
		});
		if (signal?.aborted) throw new FileTreeAbortError();

		const restTree = buildTreeFromPaths(restResult.directories, restResult.files);
		partial.rest = restTree;
		onPhase?.('rest', { ...partial });
		return { restResult, restTree };
	})();

	// Await both concurrently; preserve bridge/abort errors cleanly without
	// leaving an unhandled rejection if one settles after the other rejects.
	const [maestroSettled, restSettled] = await Promise.allSettled([maestroPromise, restPromise]);
	if (maestroSettled.status === 'rejected') throw maestroSettled.reason;
	if (restSettled.status === 'rejected') throw restSettled.reason;
	const { restResult, restTree } = restSettled.value;
	if (signal?.aborted) throw new FileTreeAbortError();

	let finalTree = spliceMaestroIntoTree(restTree, maestroChildren);

	// Phase 3: folders the user expanded past the depth cap. `find -maxdepth`
	// lists such a folder but not its contents, so we restore them one depth
	// level at a time (shallowest first, so a nested expanded folder finds its
	// parent already filled in). Multiple folders at the same depth level are
	// fetched in a single batched SSH call via `listTreeBatchRemote`, with
	// automatic fallback to per-folder `listTreeRemote` if batching is
	// unavailable or fails.
	const deepFoldersByDepth = new Map<number, string[]>();
	const seenDeep = new Set<string>();
	for (const relPath of expandedPaths ?? []) {
		if (!relPath || seenDeep.has(relPath)) continue;
		seenDeep.add(relPath);
		const depth = relPath.split('/').length;
		let bucket = deepFoldersByDepth.get(depth);
		if (!bucket) {
			bucket = [];
			deepFoldersByDepth.set(depth, bucket);
		}
		bucket.push(relPath);
	}
	const sortedDepths = [...deepFoldersByDepth.keys()].sort((a, b) => a - b);

	let deepListings = 0;
	let deepDirsScanned = 0;
	let deepFilesFound = 0;
	let deepMaestroTruncated = false;
	let deepRestTruncated = false;

	const applyDeepListing = (
		relPath: string,
		inMaestro: boolean,
		listing: { directories: string[]; files: string[]; truncated: boolean }
	): void => {
		if (listing.truncated) {
			if (inMaestro) deepMaestroTruncated = true;
			else deepRestTruncated = true;
		}
		finalTree = withFolderChildren(
			finalTree,
			relPath.split('/'),
			buildTreeFromPaths(listing.directories, listing.files)
		);
		deepDirsScanned += listing.directories.length;
		deepFilesFound += listing.files.length;
	};

	const buildDeepOptions = (inMaestro: boolean) => ({
		maxDepth: 1,
		// `.maestro` is never subject to ignore patterns, at any depth,
		// and shares the same ceiling as its top-level listing.
		ignorePatterns: inMaestro ? [] : effectiveIgnorePatterns,
		maxFiles: inMaestro ? alwaysVisibleMaxFiles : undefined,
	});

	const listDeepSingle = async (relPath: string, inMaestro: boolean): Promise<void> => {
		try {
			const listing = await window.maestro.fs.listTreeRemote(
				`${rootPath}/${relPath}`,
				sshRemoteId,
				buildDeepOptions(inMaestro)
			);
			if (signal?.aborted) throw new FileTreeAbortError();
			applyDeepListing(relPath, inMaestro, listing);
		} catch (err) {
			if (err instanceof FileTreeAbortError || isExpectedBridgeError(err)) throw err;
			// Unreadable or since-deleted folder: leave it empty, keep the tree.
			logger.debug('[loadFileTreeRemoteBatched] expanded folder listing failed:', undefined, err);
		}
	};

	for (const depth of sortedDepths) {
		if (deepListings >= MAX_REMOTE_DEEP_FOLDER_LISTINGS) break;
		const levelFolders = deepFoldersByDepth.get(depth)!;
		const eligible: Array<{ relPath: string; inMaestro: boolean }> = [];
		for (const relPath of levelFolders) {
			if (deepListings + eligible.length >= MAX_REMOTE_DEEP_FOLDER_LISTINGS) break;
			if (!isDepthCappedFolder(finalTree, relPath, maxDepth)) continue;
			eligible.push({
				relPath,
				inMaestro: relPath === '.maestro' || relPath.startsWith('.maestro/'),
			});
		}
		if (eligible.length === 0) continue;
		deepListings += eligible.length;

		const listTreeBatchFn = window.maestro.fs.listTreeBatchRemote;
		if (eligible.length > 1 && typeof listTreeBatchFn === 'function') {
			let batchHandled = false;
			try {
				const batchEntries = eligible.map(({ relPath, inMaestro }) => ({
					rootPath: `${rootPath}/${relPath}`,
					options: buildDeepOptions(inMaestro),
				}));
				const batchResults = await listTreeBatchFn(batchEntries, sshRemoteId);
				if (signal?.aborted) throw new FileTreeAbortError();
				if (Array.isArray(batchResults) && batchResults.length === eligible.length) {
					batchHandled = true;
					for (let i = 0; i < eligible.length; i++) {
						const item = batchResults[i];
						if (item?.success && item.data) {
							applyDeepListing(eligible[i].relPath, eligible[i].inMaestro, item.data);
						} else {
							logger.debug(
								'[loadFileTreeRemoteBatched] batched expanded folder listing failed:',
								undefined,
								item?.error
							);
						}
					}
				}
			} catch (err) {
				if (err instanceof FileTreeAbortError || isExpectedBridgeError(err)) throw err;
				logger.debug(
					'[loadFileTreeRemoteBatched] batched listing failed, falling back to per-folder:',
					undefined,
					err
				);
			}
			if (batchHandled) continue;
		}

		for (const { relPath, inMaestro } of eligible) {
			await listDeepSingle(relPath, inMaestro);
		}
	}

	const totalFiles = maestroFilesFound + restResult.files.length + deepFilesFound;

	if (onProgress) {
		onProgress({
			directoriesScanned: maestroDirsScanned + restResult.directories.length + deepDirsScanned,
			filesFound: totalFiles,
			currentDirectory: rootPath,
		});
	}

	const mainTruncated = restResult.truncated || deepRestTruncated;
	const alwaysVisibleTruncated = maestroTruncated || deepMaestroTruncated;

	return {
		tree: finalTree,
		truncated: mainTruncated || alwaysVisibleTruncated,
		...(alwaysVisibleTruncated && !mainTruncated ? { alwaysVisibleTruncatedOnly: true } : {}),
		filesFound: totalFiles,
	};
}

export interface FlatTreeNode extends FileTreeNode {
	fullPath: string;
	isFolder: boolean;
}

/**
 * Flatten file tree for keyboard navigation
 */
export function flattenTree(
	nodes: FileTreeNode[],
	expandedSet: Set<string>,
	currentPath = ''
): FlatTreeNode[] {
	let result: FlatTreeNode[] = [];
	nodes.forEach((node) => {
		const fullPath = currentPath ? `${currentPath}/${node.name}` : node.name;
		const isFolder = node.type === 'folder';
		result.push({ ...node, fullPath, isFolder });

		if (isFolder && expandedSet.has(fullPath) && node.children) {
			result = result.concat(flattenTree(node.children, expandedSet, fullPath));
		}
	});
	return result;
}

export interface FileTreeChanges {
	totalChanges: number;
	newFiles: number;
	newFolders: number;
	removedFiles: number;
	removedFolders: number;
}

/** Nodes of one folder by type and name, or null when two share both. */
function indexSiblings(nodes: FileTreeNode[]): Map<string, FileTreeNode> | null {
	const index = new Map<string, FileTreeNode>();
	for (const node of nodes) index.set(`${node.type}:${node.name}`, node);
	return index.size === nodes.length ? index : null;
}

/**
 * Return `next` with every file and folder that did not change replaced by the
 * node `previous` already holds, and `previous` itself when nothing changed.
 *
 * Every scan builds a whole new tree, and old versions stay in memory for a long
 * time: memoized components and callbacks keep the version they last rendered
 * with. Without sharing, each of those is a full copy, which reached gigabytes on
 * an SSH agent with 800,000 entries. With it, an old version costs only the
 * folders that differ. In a folder where two siblings share a type and name, nodes
 * match by position only, so shifted ones are copied. Neither input is mutated.
 */
export function shareUnchangedNodes(
	previous: FileTreeNode[],
	next: FileTreeNode[]
): FileTreeNode[] {
	if (previous === next) return previous;

	// Scans list siblings in a stable order, so the index is only needed past the
	// first added, removed or moved entry.
	let index: Map<string, FileTreeNode> | null | undefined;
	let unchanged = previous.length === next.length;

	const shared = next.map((node, i) => {
		let match: FileTreeNode | undefined = previous[i];
		if (match?.name !== node.name || match.type !== node.type) {
			unchanged = false;
			if (index === undefined) index = indexSiblings(previous);
			match = index?.get(`${node.type}:${node.name}`);
		}
		if (!match) return node;
		if (!node.children || !match.children) {
			if (node.children === match.children) return match;
			unchanged = false;
			return node;
		}
		const children = shareUnchangedNodes(match.children, node.children);
		if (children === match.children) return match;
		unchanged = false;
		return { ...node, children };
	});

	return unchanged ? previous : shared;
}

/**
 * Compare two file trees and count the differences.
 *
 * Folders both trees share by reference ({@link shareUnchangedNodes}) are skipped,
 * so a refresh pays for what changed and not for the size of the tree.
 */
export function compareFileTrees(
	oldTree: FileTreeNode[],
	newTree: FileTreeNode[]
): FileTreeChanges {
	const changes: FileTreeChanges = {
		totalChanges: 0,
		newFiles: 0,
		newFolders: 0,
		removedFiles: 0,
		removedFolders: 0,
	};
	countChanges(oldTree, newTree, changes);
	changes.totalChanges =
		changes.newFiles + changes.newFolders + changes.removedFiles + changes.removedFolders;
	return changes;
}

function countChanges(
	oldNodes: FileTreeNode[],
	newNodes: FileTreeNode[],
	changes: FileTreeChanges
): void {
	if (oldNodes === newNodes) return;
	const oldIndex = indexSiblings(oldNodes);
	const newIndex = indexSiblings(newNodes);

	// Two siblings with one name are one path. Compare this folder by path sets,
	// which merge them.
	if (!oldIndex || !newIndex) {
		const oldPaths = walkTreePartitioned(oldNodes);
		const newPaths = walkTreePartitioned(newNodes);
		for (const file of newPaths.files) if (!oldPaths.files.has(file)) changes.newFiles++;
		for (const folder of newPaths.folders) if (!oldPaths.folders.has(folder)) changes.newFolders++;
		for (const file of oldPaths.files) if (!newPaths.files.has(file)) changes.removedFiles++;
		for (const folder of oldPaths.folders)
			if (!newPaths.folders.has(folder)) changes.removedFolders++;
		return;
	}

	for (const [key, node] of newIndex) {
		const match = oldIndex.get(key);
		if (match === node) continue;
		if (!match) {
			if (node.type === 'folder') changes.newFolders++;
			else changes.newFiles++;
		}
		countChanges(match?.children ?? [], node.children ?? [], changes);
	}
	for (const [key, node] of oldIndex) {
		if (newIndex.has(key)) continue;
		if (node.type === 'folder') changes.removedFolders++;
		else changes.removedFiles++;
		countChanges(node.children ?? [], [], changes);
	}
}

/**
 * Remove a node from the file tree at the given path.
 * Returns a new tree with the node removed.
 * @param tree - The file tree to modify
 * @param relativePath - Path relative to tree root (e.g., "folder/file.txt")
 * @returns New tree with the node removed, or original tree if path not found
 */
export function removeNodeFromTree(tree: FileTreeNode[], relativePath: string): FileTreeNode[] {
	const parts = relativePath.split('/').filter(Boolean);
	if (parts.length === 0) return tree;

	const targetName = parts[parts.length - 1];
	const parentParts = parts.slice(0, -1);

	// If at root level, filter out the target
	if (parentParts.length === 0) {
		return tree.filter((node) => node.name !== targetName);
	}

	// Navigate to parent and remove from there
	return tree.map((node) => {
		if (node.name === parentParts[0]) {
			if (parentParts.length === 1) {
				// This node is the parent - remove target from children
				return {
					...node,
					children: node.children?.filter((child) => child.name !== targetName),
				};
			}
			// Keep navigating
			return {
				...node,
				children: node.children
					? removeNodeFromTree(node.children, parentParts.slice(1).concat(targetName).join('/'))
					: undefined,
			};
		}
		return node;
	});
}

/**
 * Rename a node in the file tree at the given path.
 * Returns a new tree with the node renamed and re-sorted.
 * @param tree - The file tree to modify
 * @param relativePath - Path relative to tree root (e.g., "folder/oldname.txt")
 * @param newName - The new name for the node
 * @returns New tree with the node renamed, or original tree if path not found
 */
export function renameNodeInTree(
	tree: FileTreeNode[],
	relativePath: string,
	newName: string
): FileTreeNode[] {
	const parts = relativePath.split('/').filter(Boolean);
	if (parts.length === 0) return tree;

	const targetName = parts[parts.length - 1];
	const parentParts = parts.slice(0, -1);

	const sortNodes = (nodes: FileTreeNode[]): FileTreeNode[] => {
		return [...nodes].sort((a, b) => {
			if (a.type === 'folder' && b.type !== 'folder') return -1;
			if (a.type !== 'folder' && b.type === 'folder') return 1;
			return a.name.localeCompare(b.name);
		});
	};

	// If at root level, rename and re-sort
	if (parentParts.length === 0) {
		const renamed = tree.map((node) =>
			node.name === targetName ? { ...node, name: newName } : node
		);
		return sortNodes(renamed);
	}

	// Navigate to parent and rename there
	return tree.map((node) => {
		if (node.name === parentParts[0]) {
			if (parentParts.length === 1) {
				// This node is the parent - rename target in children
				const renamed = node.children?.map((child) =>
					child.name === targetName ? { ...child, name: newName } : child
				);
				return {
					...node,
					children: renamed ? sortNodes(renamed) : undefined,
				};
			}
			// Keep navigating
			return {
				...node,
				children: node.children
					? renameNodeInTree(
							node.children,
							parentParts.slice(1).concat(targetName).join('/'),
							newName
						)
					: undefined,
			};
		}
		return node;
	});
}

/**
 * Count files and folders in a tree node recursively.
 * Used to update stats when a node is removed.
 */
export function countNodesInTree(nodes: FileTreeNode[]): {
	fileCount: number;
	folderCount: number;
} {
	let fileCount = 0;
	let folderCount = 0;

	const count = (nodeList: FileTreeNode[]) => {
		for (const node of nodeList) {
			if (node.type === 'folder') {
				folderCount++;
				if (node.children) {
					count(node.children);
				}
			} else {
				fileCount++;
			}
		}
	};

	count(nodes);
	return { fileCount, folderCount };
}

/**
 * Find a node in the tree by path.
 * @param tree - The file tree to search
 * @param relativePath - Path relative to tree root
 * @returns The node if found, undefined otherwise
 */
export function findNodeInTree(
	tree: FileTreeNode[],
	relativePath: string
): FileTreeNode | undefined {
	const parts = relativePath.split('/').filter(Boolean);
	if (parts.length === 0) return undefined;

	let current: FileTreeNode[] = tree;
	for (let i = 0; i < parts.length; i++) {
		const node = current.find((n) => n.name === parts[i]);
		if (!node) return undefined;
		if (i === parts.length - 1) return node;
		if (!node.children) return undefined;
		current = node.children;
	}
	return undefined;
}
