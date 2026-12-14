/**
 * graphDataBuilder - Builds graph data from markdown documents.
 *
 * Scans a directory for markdown files, parses their links and stats, and builds
 * a node/edge graph representing document relationships.
 *
 * Used by the DocumentGraphView component to visualize document connections.
 */

import {
	parseMarkdownLinks,
	parseFrontMatter,
	ExternalLink,
	type ParseMarkdownLinksOptions,
} from '../../utils/markdownLinkParser';
import {
	deriveCollectionScope,
	parseGraphCollectionDirectives,
	resolveCollectionFocus,
	type GraphCollectionDirectives,
} from './graphCollection';
import { computeDocumentStats, DocumentStats } from '../../utils/documentStats';
import { getRendererPerfMetrics, logger } from '../../utils/logger';
import { PERFORMANCE_THRESHOLDS } from '../../../shared/performance-metrics';

// Performance metrics instance for graph data building
const perfMetrics = getRendererPerfMetrics('DocumentGraph');

// ============================================================================
// Parsed File Cache
// ============================================================================

/**
 * Cached parsed file entry with modification time for invalidation
 */
interface CachedParsedFile {
	/** The parsed file data */
	data: ParsedFile;
	/** File modification time (ms since epoch) when cached */
	mtime: number;
}

/**
 * Module-level cache for parsed files.
 * Key: full file path, Value: cached data with mtime
 *
 * This cache persists across graph rebuilds, significantly speeding up
 * incremental updates when only a few files change.
 */
const parsedFileCache = new Map<string, CachedParsedFile>();

/**
 * Cache for the reverse link index (which files link to which).
 * Invalidated when any file changes.
 */
interface CachedReverseLinkIndex {
	/** The reverse index map */
	reverseIndex: Map<string, Set<string>>;
	/** Set of existing files */
	existingFiles: Set<string>;
	/** Map of file path to mtime when index was built */
	fileMtimes: Map<string, number>;
	/** Root path this index was built for */
	rootPath: string;
}

let reverseLinkIndexCache: CachedReverseLinkIndex | null = null;

/**
 * Clear the parsed file cache (e.g., when switching projects)
 */
export function clearGraphDataCache(): void {
	parsedFileCache.clear();
	reverseLinkIndexCache = null;
	logger.info('[DocumentGraph] Cache cleared');
}

/**
 * Invalidate cache entries for specific files (e.g., after file changes)
 */
export function invalidateCacheForFiles(filePaths: string[]): void {
	for (const filePath of filePaths) {
		parsedFileCache.delete(filePath);
	}
	// Invalidate reverse index since links may have changed
	reverseLinkIndexCache = null;
	logger.info(`[DocumentGraph] Invalidated cache for ${filePaths.length} file(s)`);
}

/**
 * Get cache statistics for debugging
 */
export function getGraphCacheStats(): { parsedFileCount: number; hasReverseIndex: boolean } {
	return {
		parsedFileCount: parsedFileCache.size,
		hasReverseIndex: reverseLinkIndexCache !== null,
	};
}

/**
 * Size threshold for "large" files that need special handling.
 * Files larger than this will have their content truncated for parsing
 * to prevent blocking the UI.
 */
export const LARGE_FILE_THRESHOLD = 1024 * 1024; // 1MB

/**
 * Maximum content size to read for link extraction from large files.
 * Links are typically in the document header/early content, so reading
 * the first portion is usually sufficient for graph building.
 */
export const LARGE_FILE_PARSE_LIMIT = 100 * 1024; // 100KB

/**
 * Number of files to process before yielding to the event loop.
 * This prevents the UI from freezing during large batch operations.
 */
export const BATCH_SIZE_BEFORE_YIELD = 5;

/**
 * Yields control to the event loop to prevent UI blocking.
 * Uses requestAnimationFrame for smooth visual updates.
 */
function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => {
		// Use requestAnimationFrame for better visual responsiveness
		if (typeof requestAnimationFrame !== 'undefined') {
			requestAnimationFrame(() => resolve());
		} else {
			// Fallback for environments without requestAnimationFrame
			setTimeout(resolve, 0);
		}
	});
}

/**
 * Progress callback data for reporting scan/parse progress
 */
export interface ProgressData {
	/** Current phase of the build process */
	phase: 'scanning' | 'parsing';
	/** Number of files processed so far */
	current: number;
	/** Total number of files to process (known after scanning phase) */
	total: number;
	/** Current file being processed (during parsing phase) */
	currentFile?: string;
	/** Running count of internal links found (during parsing phase) */
	internalLinksFound?: number;
	/** Running count of external links found (during parsing phase) */
	externalLinksFound?: number;
}

/**
 * Progress callback function type
 */
export type ProgressCallback = (progress: ProgressData) => void;

/**
 * Streaming update emitted as the BFS walks outward from the focus file.
 *
 * The renderer can react to these to paint the focus document immediately and
 * fan out one ring at a time, instead of blocking on the full directory scan +
 * BFS before showing anything (especially painful over SSH).
 */
export interface PartialUpdate {
	/** New document nodes discovered in this slice */
	newNodes: GraphNode[];
	/** New edges (between already-visible nodes) discovered in this slice */
	newEdges: GraphEdge[];
	/** Total document count loaded so far (cumulative) */
	loadedDocuments: number;
	/** Which slice produced this update */
	phase: 'focus' | 'depth-complete';
	/** BFS depth completed (0 = focus, 1..N = ring depth) */
	currentDepth: number;
}

/**
 * Options for building the graph data
 */
export interface BuildOptions {
	/** Root directory path to scan for markdown files */
	rootPath: string;
	/**
	 * Starting file path (relative to rootPath) - the center of the graph.
	 *
	 * In scope mode (see `scopeFiles`) this may be empty, in which case the
	 * center is auto-picked as the highest-degree file in the scope.
	 */
	focusFile: string;
	/**
	 * Explicit set of files to graph (relative to rootPath). Switches the build
	 * from FOCUS-rooted to SCOPE-rooted.
	 *
	 * Focus mode answers "what does this document reach?" and only ever creates
	 * nodes for files the BFS walks into. Scope mode answers "how do THESE
	 * documents relate?" - every file in the set becomes a node whether or not
	 * anything links to it, which is the only way an unlinked document can be
	 * seen at all. Links to files outside the scope are left as broken links
	 * rather than dragging their targets in, so the scope the user picked is
	 * exactly the scope they get.
	 */
	scopeFiles?: string[];
	/**
	 * Directory (relative to rootPath, `''` for the root itself) whose markdown
	 * files form the scope. Ignored when `scopeFiles` is given.
	 *
	 * Exists so a right-clicked folder does not depend on the file tree being
	 * expanded: the builder scans the directory itself rather than trusting
	 * whatever children the renderer happens to have loaded.
	 */
	scopeDirectory?: string;
	/** Maximum depth to traverse from the focus file (default: 3) */
	maxDepth?: number;
	/** Maximum number of document nodes to include (for performance) */
	maxNodes?: number;
	/** Optional callback for progress updates during scanning and parsing */
	onProgress?: ProgressCallback;
	/**
	 * Optional callback for streaming graph slices as BFS progresses. When set,
	 * the focus node is emitted as soon as it's parsed, then each subsequent
	 * BFS depth is emitted as it completes. Lets the UI render incrementally
	 * instead of waiting for the full build (critical over SSH).
	 */
	onPartialUpdate?: (update: PartialUpdate) => void;
	/** Optional SSH remote ID for remote file operations */
	sshRemoteId?: string;
}

/**
 * Data payload for document nodes
 */
export interface DocumentNodeData extends DocumentStats {
	/** Node type identifier for custom node rendering */
	nodeType: 'document';
}

/**
 * Data payload for external link nodes
 */
export interface ExternalLinkNodeData {
	/** Node type identifier for custom node rendering */
	nodeType: 'external';
	/** Domain name (www. stripped) */
	domain: string;
	/** Number of links to this domain */
	linkCount: number;
	/** All full URLs pointing to this domain */
	urls: string[];
}

/**
 * Combined node data type
 */
export type GraphNodeData = DocumentNodeData | ExternalLinkNodeData;

/**
 * Graph node structure
 */
export interface GraphNode {
	id: string;
	type: 'documentNode' | 'externalLinkNode';
	data: GraphNodeData;
}

/**
 * Graph edge structure
 */
export interface GraphEdge {
	id: string;
	source: string;
	target: string;
	type?: 'default' | 'external';
}

/**
 * Cached external link data for toggling without re-scan
 */
export interface CachedExternalData {
	/** External domain nodes (can be added/removed from graph without re-parsing) */
	externalNodes: GraphNode[];
	/** Edges from documents to external domains */
	externalEdges: GraphEdge[];
	/** Total count of unique external domains */
	domainCount: number;
	/** Total count of external links (including duplicates) */
	totalLinkCount: number;
}

/**
 * Result of building graph data
 */
export interface GraphData {
	/** Nodes representing documents and optionally external domains */
	nodes: GraphNode[];
	/** Edges representing links between documents */
	edges: GraphEdge[];
	/** Total number of markdown files found (for pagination info) */
	totalDocuments: number;
	/** Number of documents currently loaded (may be less than total if maxNodes is set) */
	loadedDocuments: number;
	/** Whether there are more documents to load */
	hasMore: boolean;
	/** Cached external link data for instant toggling */
	cachedExternalData: CachedExternalData;
	/** Total count of internal links */
	internalLinkCount: number;
	/** Whether backlinks are still being loaded in the background */
	backlinksLoading?: boolean;
	/**
	 * All markdown file paths discovered during scanning (relative to rootPath).
	 * Used for wiki-link resolution in the preview panel - enables linking to
	 * files that aren't currently loaded in the graph view.
	 */
	allMarkdownFiles: string[];
	/**
	 * The file the graph is actually centered on (relative to rootPath).
	 *
	 * In focus mode this echoes the requested `focusFile`. In scope mode the
	 * center may be auto-picked, and the view has no other way to learn which
	 * file won - rendering requires a center, so a stale one shows an empty
	 * graph over a perfectly good node set.
	 */
	centerFile: string;
	/**
	 * Files in the scope that no other loaded file links to and that link to
	 * nothing loaded. Empty in focus mode, where an unreachable file never
	 * becomes a node in the first place.
	 */
	orphanFiles: string[];
	/**
	 * Start lazy loading of backlinks in the background.
	 * Call this after the initial graph is displayed.
	 * @param onUpdate - Callback fired when new backlinks are discovered, with updated graph data
	 * @param onComplete - Callback fired when backlink scanning is complete
	 * @returns Abort function to cancel the background scan
	 */
	startBacklinkScan?: (
		onUpdate: (data: BacklinkUpdateData) => void,
		onComplete: () => void
	) => () => void;
}

/**
 * Data provided when backlinks are discovered during lazy loading
 */
export interface BacklinkUpdateData {
	/** New nodes to add (documents that link to existing nodes) */
	newNodes: GraphNode[];
	/** New edges to add (backlink connections) */
	newEdges: GraphEdge[];
	/** Files scanned so far */
	filesScanned: number;
	/** Total files to scan (if known) */
	totalFiles: number;
	/** Current file being scanned */
	currentFile?: string;
}

/**
 * Internal parsed file data (content is NOT stored to minimize memory usage)
 *
 * File content is parsed on-the-fly and immediately discarded after extracting
 * links and stats. This is the "lazy load" optimization - content is only read
 * when building the graph, not kept in memory.
 */
interface ParsedFile {
	/** Relative path from root (normalized) */
	relativePath: string;
	/** Full file path */
	fullPath: string;
	/** File size in bytes */
	fileSize: number;
	/** Parsed links from the file */
	internalLinks: string[];
	/** External links with domains */
	externalLinks: ExternalLink[];
	/** Computed document stats */
	stats: DocumentStats;
	/** All internal link paths (before broken link filtering) - used to compute broken links */
	allInternalLinkPaths: string[];
}

/**
 * Lightweight link data for building the reverse link index.
 * Only stores paths and links, not full stats, to minimize memory during initial scan.
 */
interface LinkIndexEntry {
	/** Relative path from root */
	relativePath: string;
	/** Outgoing internal links */
	outgoingLinks: string[];
}

/**
 * Maximum directory-scan depth. Matches `loadFileTree` in fileExplorer.ts and
 * guards against infinite recursion through symlink cycles (e.g. `a/link → a`),
 * which can occur once `fs:readDir` resolves symlinked dirs as directories.
 */
const SCAN_MAX_DEPTH = 10;
const SCAN_IGNORED_DIRS = new Set(['node_modules', 'dist', 'build', '.git']);
const SCAN_IGNORE_PATTERNS = ['.*', 'node_modules', 'dist', 'build', '.git'];

/**
 * Filter a root-relative path against the graph builder's hidden/ignored-dir rules.
 */
function isIncludedMarkdownPath(relativePath: string): boolean {
	if (!relativePath.toLowerCase().endsWith('.md')) return false;
	const parts = relativePath.replace(/\\/g, '/').split('/').filter(Boolean);
	if (parts.length === 0) return false;
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (part.startsWith('.')) return false;
		if (i < parts.length - 1 && SCAN_IGNORED_DIRS.has(part)) return false;
	}
	return true;
}

/**
 * Recursively scan a directory for all markdown files.
 * Uses single-round-trip `listTreeRemote` (SSH) or `readDirTree` (local) when
 * available, falling back to recursive `readDir` when only `readDir` is exposed.
 * @param rootPath - Root directory to scan
 * @param onProgress - Optional callback for progress updates (reports number of directories scanned)
 * @param sshRemoteId - Optional SSH remote ID for remote file operations
 * @returns Array of file paths relative to root
 */
async function scanMarkdownFiles(
	rootPath: string,
	onProgress?: ProgressCallback,
	sshRemoteId?: string
): Promise<string[]> {
	// Fast path 1: single-round-trip remote tree enumeration over SSH
	if (sshRemoteId && typeof window.maestro?.fs?.listTreeRemote === 'function') {
		try {
			const result = await window.maestro.fs.listTreeRemote(rootPath, sshRemoteId, {
				maxDepth: SCAN_MAX_DEPTH,
				ignorePatterns: SCAN_IGNORE_PATTERNS,
			});
			if (onProgress) {
				onProgress({
					phase: 'scanning',
					current: result.directories.length + 1,
					total: 0,
				});
			}
			const markdownFiles: string[] = [];
			for (const relPath of result.files) {
				const normalized = relPath.replace(/\\/g, '/');
				if (isIncludedMarkdownPath(normalized)) {
					markdownFiles.push(normalized);
				}
			}
			return markdownFiles;
		} catch (error) {
			// Fall through to the recursive readDir walker (e.g. when one unreadable
			// SSH subdirectory makes `find` exit non-zero) so readable directories
			// are still indexed and only an unreadable root fails the scan.
			logger.warn(
				`[DocumentGraph] listTreeRemote failed for ${rootPath}, falling back to recursive readDir:`,
				undefined,
				error
			);
		}
	}

	// Fast path 2: single-IPC local tree walk
	if (!sshRemoteId && typeof window.maestro?.fs?.readDirTree === 'function') {
		try {
			// Pass `ignorePatterns: ['.*']` for dotfiles plus case-sensitive
			// `exactIgnoreDirs` so the main-process walker prunes `node_modules`,
			// `dist`, and `build` before descending while preserving `Build/`.
			const result = await window.maestro.fs.readDirTree(rootPath, {
				maxDepth: SCAN_MAX_DEPTH,
				ignorePatterns: ['.*'],
				exactIgnoreDirs: Array.from(SCAN_IGNORED_DIRS),
				honorGitignore: false,
			});
			if (onProgress) {
				onProgress({
					phase: 'scanning',
					current: result.directoriesScanned || 1,
					total: 0,
				});
			}
			const markdownFiles: string[] = [];
			const collect = (nodes: typeof result.tree, prefix: string): void => {
				for (const node of nodes) {
					if (node.name.startsWith('.')) continue;
					if (node.type === 'folder') {
						if (SCAN_IGNORED_DIRS.has(node.name)) continue;
						if (node.children && node.children.length > 0) {
							collect(node.children, prefix ? `${prefix}/${node.name}` : node.name);
						}
					} else if (node.name.toLowerCase().endsWith('.md')) {
						markdownFiles.push(prefix ? `${prefix}/${node.name}` : node.name);
					}
				}
			};
			collect(result.tree, '');
			return markdownFiles;
		} catch (error) {
			throw new Error(
				`Failed to read directory: ${rootPath}. ${error instanceof Error ? error.message : 'Check permissions and path validity.'}`
			);
		}
	}

	const markdownFiles: string[] = [];
	let directoriesScanned = 0;
	let isRootDirectory = true;

	async function scanDir(currentPath: string, relativePath: string, depth: number): Promise<void> {
		const isRoot = isRootDirectory;
		isRootDirectory = false;

		if (depth >= SCAN_MAX_DEPTH) {
			// Bail out rather than risk an infinite loop through a symlink cycle.
			console.warn(
				`scanMarkdownFiles: reached max depth ${SCAN_MAX_DEPTH} at ${currentPath}; stopping recursion`
			);
			return;
		}

		try {
			const entries = await window.maestro.fs.readDir(currentPath, sshRemoteId);
			directoriesScanned++;

			// Report scanning progress (total unknown during scanning, so use current as estimate)
			if (onProgress) {
				onProgress({
					phase: 'scanning',
					current: directoriesScanned,
					total: 0, // Unknown during scanning
				});
			}

			for (const entry of entries) {
				// Skip hidden files and directories
				if (entry.name.startsWith('.')) continue;

				// Skip common non-content directories
				if (entry.isDirectory && SCAN_IGNORED_DIRS.has(entry.name)) {
					continue;
				}

				const fullPath = entry.path;
				const entryRelativePath = relativePath ? `${relativePath}/${entry.name}` : entry.name;

				if (entry.isDirectory) {
					await scanDir(fullPath, entryRelativePath, depth + 1);
				} else if (entry.name.toLowerCase().endsWith('.md')) {
					markdownFiles.push(entryRelativePath);
				}
			}
		} catch (error) {
			// If the root directory fails to be read, propagate the error
			if (isRoot) {
				throw new Error(
					`Failed to read directory: ${currentPath}. ${error instanceof Error ? error.message : 'Check permissions and path validity.'}`
				);
			}
			// Log error but continue scanning other directories for non-root failures
			logger.warn(`Failed to scan directory ${currentPath}:`, undefined, error);
		}
	}

	await scanDir(rootPath, '', 0);
	return markdownFiles;
}

/**
 * Build graph data starting from a focus file and traversing outward via OUTGOING links only.
 * Uses BFS to discover connected documents up to maxDepth levels.
 *
 * This is the "instant" phase - it only follows outgoing links which requires no directory scan.
 * Backlinks (incoming links) are loaded lazily in the background via startBacklinkScan().
 *
 * @param options - Build configuration options
 * @returns GraphData with nodes, edges, and a startBacklinkScan function for lazy backlink loading
 */
/**
 * Join a scope-relative directory onto a base, tolerating the root case (`''`).
 *
 * Kept tiny and local because the browser bundle has no `path` module and the
 * two callers differ only in whether they want an absolute scan root or a
 * root-relative file path.
 */
function joinScopeDirectory(base: string, dir?: string, file?: string): string {
	const parts = [base, dir, file].filter((p): p is string => !!p && p.length > 0);
	return parts.join('/').replace(/\/{2,}/g, '/');
}

/**
 * The scoped file with the most links to other scoped files, ties broken
 * alphabetically so the same set always centers on the same document.
 *
 * Degree counts both directions: a pure index file (all outgoing, e.g. a
 * MEMORY.md pointing at 65 entries) and a much-referenced hub (all incoming)
 * are equally good centers, and picking one over the other by direction would
 * be arbitrary.
 */
function pickHighestDegreeFile(parsedFileMap: Map<string, ParsedFile>): string {
	const degree = new Map<string, number>();
	for (const path of parsedFileMap.keys()) degree.set(path, 0);
	for (const [path, parsed] of parsedFileMap) {
		for (const link of parsed.internalLinks) {
			if (!parsedFileMap.has(link)) continue;
			degree.set(path, (degree.get(path) ?? 0) + 1);
			degree.set(link, (degree.get(link) ?? 0) + 1);
		}
	}
	let best = '';
	let bestDegree = -1;
	for (const [path, d] of degree) {
		if (d > bestDegree || (d === bestDegree && path.localeCompare(best) < 0)) {
			best = path;
			bestDegree = d;
		}
	}
	return best;
}

/** The "nothing to draw" result, shared by every early bail-out. */
function emptyGraph(allMarkdownFiles: string[], centerFile: string): GraphData {
	return {
		nodes: [],
		edges: [],
		totalDocuments: 0,
		loadedDocuments: 0,
		hasMore: false,
		cachedExternalData: {
			externalNodes: [],
			externalEdges: [],
			domainCount: 0,
			totalLinkCount: 0,
		},
		internalLinkCount: 0,
		allMarkdownFiles,
		centerFile,
		orphanFiles: [],
	};
}

/**
 * What opening the graph on one collection document resolves to. See
 * graphCollection.ts for the front matter it reads.
 */
export interface GraphCollection {
	directives: GraphCollectionDirectives;
	/**
	 * Files to build the graph over, set only for `graph-scope: links` with at
	 * least one resolved link. Undefined means "build in focus mode as usual".
	 */
	scopeFiles?: string[];
	/** Resolved `graph-focus`, a member of `scopeFiles`. */
	focusFile?: string;
}

/**
 * Read a document's graph directives and, for `graph-scope: links`, resolve
 * the scope it stands for. Returns null for anything that is not a readable
 * markdown file, so the caller falls back to the ordinary focus graph.
 *
 * Links are resolved against the whole tree with the same resolver the
 * builder's focus mode uses, then handed to scope mode, where the cards' own
 * links resolve against the scope alone.
 */
export async function loadGraphCollection(
	rootPath: string,
	file: string,
	sshRemoteId?: string
): Promise<GraphCollection | null> {
	if (!file || !file.toLowerCase().endsWith('.md')) return null;

	let content: string | null;
	try {
		content = await window.maestro.fs.readFile(`${rootPath}/${file}`, sshRemoteId);
	} catch (err) {
		logger.debug(`[DocumentGraph] Collection read failed for ${file}`, undefined, err);
		return null;
	}
	if (typeof content !== 'string') return null;
	if (content.length > LARGE_FILE_PARSE_LIMIT)
		content = content.substring(0, LARGE_FILE_PARSE_LIMIT);

	const directives = parseGraphCollectionDirectives(parseFrontMatter(content));
	if (directives.scope !== 'links') return { directives };

	const allFiles = await scanMarkdownFiles(rootPath, undefined, sshRemoteId).catch((err) => {
		logger.warn('[DocumentGraph] Collection scan failed:', undefined, err);
		return [] as string[];
	});
	const { internalLinks } = parseMarkdownLinks(content, file, { allFiles });
	const scopeFiles = deriveCollectionScope(file, internalLinks, allFiles);
	if (scopeFiles.length === 0) return { directives };

	return {
		directives,
		scopeFiles,
		focusFile: resolveCollectionFocus(directives.focus, file, allFiles, scopeFiles),
	};
}

export async function buildGraphData(options: BuildOptions): Promise<GraphData> {
	const {
		rootPath,
		focusFile,
		scopeFiles,
		scopeDirectory,
		maxDepth = 3,
		maxNodes = 100,
		onProgress,
		onPartialUpdate,
		sshRemoteId,
	} = options;

	const isScopeMode =
		(Array.isArray(scopeFiles) && scopeFiles.length > 0) || typeof scopeDirectory === 'string';

	const buildStart = perfMetrics.start();

	logger.info('[DocumentGraph] Building graph:', undefined, {
		mode: isScopeMode ? 'scope' : 'focus',
		rootPath,
		focusFile,
		scopeSize: scopeFiles?.length ?? 0,
		maxDepth,
		maxNodes,
		sshRemoteId: !!sshRemoteId,
		streaming: !!onPartialUpdate,
	});

	// Track parsed files by path for deduplication
	const parsedFileMap = new Map<string, ParsedFile>();
	// Track visited paths to avoid re-processing
	const visited = new Set<string>();
	// Track edges already emitted so each depth update doesn't repeat them
	const emittedEdgeIds = new Set<string>();

	// The center of the finished graph. In focus mode this is the caller's
	// `focusFile`; in scope mode it may be auto-picked (see below), so it is a
	// `let` and is reported back on GraphData.centerFile.
	let effectiveFocusFile = focusFile;
	let allMarkdownFiles: string[] = [];
	let currentDepthFiles: string[] = [];
	// Seeded per mode below; both paths converge on the shared BFS + assembly.
	let focusForBfs: ParsedFile;
	let parseOptions: ParseMarkdownLinksOptions;

	if (isScopeMode) {
		// ---- SCOPE MODE -------------------------------------------------
		// The file set is already known, so there is no frontier to walk: parse
		// every scoped file and let the shared assembly step below turn them
		// into nodes. Wiki links resolve against the SCOPE, not the whole tree,
		// so a link out of the scope stays a broken link instead of quietly
		// pulling an unselected file into the picture.
		const scoped =
			Array.isArray(scopeFiles) && scopeFiles.length > 0
				? scopeFiles
				: await scanMarkdownFiles(
						joinScopeDirectory(rootPath, scopeDirectory),
						onProgress,
						sshRemoteId
					)
						.then((files) => files.map((f) => joinScopeDirectory('', scopeDirectory, f)))
						.catch((err) => {
							logger.warn('[DocumentGraph] Scope directory scan failed:', undefined, err);
							return [] as string[];
						});

		// Dedupe and cap. The cap is reported through `hasMore` exactly as the
		// BFS path reports its own truncation, so a clipped scope never reads
		// as a complete one.
		const uniqueScope = Array.from(new Set(scoped));
		const scopeToParse = uniqueScope.slice(0, maxNodes);
		allMarkdownFiles = uniqueScope;
		parseOptions = { allFiles: uniqueScope };

		const parsedScope = await Promise.all(
			scopeToParse.map((path) => parseFileWithSsh(rootPath, path, sshRemoteId, parseOptions))
		);
		for (let i = 0; i < scopeToParse.length; i++) {
			const parsed = parsedScope[i];
			if (!parsed) continue;
			parsedFileMap.set(scopeToParse[i], parsed);
			visited.add(scopeToParse[i]);
		}

		if (parsedFileMap.size === 0) {
			logger.error('[DocumentGraph] Scope contained no readable markdown files');
			return emptyGraph(allMarkdownFiles, effectiveFocusFile);
		}

		// Pick the center. An explicit focus wins when it survived parsing (the
		// user right-clicked that row and expects it centered); otherwise the
		// highest-degree file wins, which puts the natural hub of the set in the
		// middle instead of whichever file happened to sort first.
		effectiveFocusFile =
			focusFile && parsedFileMap.has(focusFile) ? focusFile : pickHighestDegreeFile(parsedFileMap);
		focusForBfs = parsedFileMap.get(effectiveFocusFile)!;

		// No frontier: the scope is the whole graph, so the BFS loop below is a
		// no-op and every scoped file is already in `parsedFileMap`.
		currentDepthFiles = [];

		if (onPartialUpdate) {
			onPartialUpdate({
				newNodes: Array.from(parsedFileMap.entries()).map(([path, parsed]) => ({
					id: `doc-${path}`,
					type: 'documentNode' as const,
					data: { nodeType: 'document' as const, ...parsed.stats },
				})),
				newEdges: [],
				loadedDocuments: parsedFileMap.size,
				phase: 'focus',
				currentDepth: 0,
			});
		}
	} else {
		// ---- FOCUS MODE -------------------------------------------------
		// Step 1: Parse the focus file FIRST so we can render it immediately, before
		// the (potentially slow over SSH) directory scan completes. We pass no
		// parseOptions here - relative-path resolution alone is enough for the
		// initial fan-out; once the scan finishes, subsequent depths get the
		// filename-fallback resolver.
		const focusParsed = await parseFileWithSsh(rootPath, focusFile, sshRemoteId, undefined);
		if (!focusParsed) {
			logger.error(`[DocumentGraph] Failed to parse focus file: ${focusFile}`);
			// Best-effort: still surface whatever the scan turned up so the preview
			// panel has wiki-link targets. Don't block - this is the failure path.
			const scanned = await scanMarkdownFiles(rootPath, onProgress, sshRemoteId).catch(
				() => [] as string[]
			);
			return emptyGraph(scanned, focusFile);
		}

		parsedFileMap.set(focusFile, focusParsed);
		visited.add(focusFile);

		// Emit the focus node IMMEDIATELY so the user sees a graph instead of a spinner.
		// Broken-link annotations are deferred to the final return - they require
		// full BFS knowledge of which paths were reachable.
		if (onPartialUpdate) {
			const focusNodeId = `doc-${focusFile}`;
			onPartialUpdate({
				newNodes: [
					{
						id: focusNodeId,
						type: 'documentNode',
						data: {
							nodeType: 'document',
							...focusParsed.stats,
						},
					},
				],
				newEdges: [],
				loadedDocuments: 1,
				phase: 'focus',
				currentDepth: 0,
			});
		}

		// Step 2: Kick off the directory scan in parallel with the focus emit.
		// We must await it before BFS so the wiki-link filename fallback works for
		// every depth, including the focus file's own outgoing links (e.g. a bare
		// `[[vendor-report]]` reference that lives in a sibling directory).
		const scanPromise = scanMarkdownFiles(rootPath, onProgress, sshRemoteId)
			.then((files) => {
				allMarkdownFiles = files;
				return files;
			})
			.catch((err) => {
				logger.warn('[DocumentGraph] Directory scan failed:', undefined, err);
				return [] as string[];
			});

		await scanPromise;
		parseOptions = { allFiles: allMarkdownFiles };

		// Re-parse the focus file with the file-tree fallback so its links resolve
		// correctly (cross-dir wiki refs, bare `[[name]]` lookups). The cache is
		// keyed by mtime, not parseOptions, so we have to invalidate before the
		// second pass or the cache hit returns the original (option-less) result.
		parsedFileCache.delete(`${rootPath}/${focusFile}`);
		const focusParsedFull = await parseFileWithSsh(rootPath, focusFile, sshRemoteId, parseOptions);
		focusForBfs = focusParsedFull ?? focusParsed;
		parsedFileMap.set(focusFile, focusForBfs);

		// Build the initial frontier from the focus file's resolved outgoing links.
		for (const link of focusForBfs.internalLinks) {
			if (!visited.has(link)) {
				currentDepthFiles.push(link);
				visited.add(link);
			}
		}

		if (onProgress) {
			onProgress({
				phase: 'parsing',
				current: 1,
				total: 1 + currentDepthFiles.length,
				currentFile: focusFile,
				internalLinksFound: focusForBfs.internalLinks.length,
				externalLinksFound: focusForBfs.externalLinks.length,
			});
		}
	}
	// Step 3: BFS depth-by-depth, parallelizing parses within a depth level.
	// Parallel parsing is critical over SSH - every fs.stat + fs.readFile is a
	// network round-trip, and depth N has up to (avg-fanout)^N files, all
	// independent.
	let filesProcessed = 1;
	let totalInternalLinks = focusForBfs.internalLinks.length;
	let totalExternalLinks = focusForBfs.externalLinks.length;

	for (let depth = 1; depth <= maxDepth; depth++) {
		if (currentDepthFiles.length === 0) break;
		if (parsedFileMap.size >= maxNodes) break;

		const remainingSlots = Math.max(0, maxNodes - parsedFileMap.size);
		const filesToParse = currentDepthFiles.slice(0, remainingSlots);

		const parsedAtDepth = await Promise.all(
			filesToParse.map((path) => parseFileWithSsh(rootPath, path, sshRemoteId, parseOptions))
		);

		const newNodesAtDepth: GraphNode[] = [];
		const nextDepthFiles: string[] = [];

		for (let i = 0; i < filesToParse.length; i++) {
			const path = filesToParse[i];
			const parsed = parsedAtDepth[i];
			if (!parsed) continue;

			parsedFileMap.set(path, parsed);
			filesProcessed++;
			totalInternalLinks += parsed.internalLinks.length;
			totalExternalLinks += parsed.externalLinks.length;

			newNodesAtDepth.push({
				id: `doc-${path}`,
				type: 'documentNode',
				data: {
					nodeType: 'document',
					...parsed.stats,
				},
			});

			// Queue up the next ring
			if (depth < maxDepth) {
				for (const link of parsed.internalLinks) {
					if (!visited.has(link)) {
						nextDepthFiles.push(link);
						visited.add(link);
					}
				}
			}
		}

		// Compute every internal edge that's now resolvable (both endpoints
		// loaded) but hasn't been emitted yet. This handles edges added in
		// either direction relative to depth: a newly-loaded node linking to
		// an earlier one, or an earlier node linking to a newly-loaded one.
		const newEdgesAtDepth: GraphEdge[] = [];
		for (const [path, parsed] of parsedFileMap) {
			const sourceId = `doc-${path}`;
			for (const link of parsed.internalLinks) {
				if (!parsedFileMap.has(link)) continue;
				const targetId = `doc-${link}`;
				const edgeId = `edge-${sourceId}-${targetId}`;
				if (emittedEdgeIds.has(edgeId)) continue;
				emittedEdgeIds.add(edgeId);
				newEdgesAtDepth.push({
					id: edgeId,
					source: sourceId,
					target: targetId,
					type: 'default',
				});
			}
		}

		if (onProgress) {
			onProgress({
				phase: 'parsing',
				current: filesProcessed,
				total: filesProcessed + nextDepthFiles.length,
				internalLinksFound: totalInternalLinks,
				externalLinksFound: totalExternalLinks,
			});
		}

		if (onPartialUpdate && (newNodesAtDepth.length > 0 || newEdgesAtDepth.length > 0)) {
			onPartialUpdate({
				newNodes: newNodesAtDepth,
				newEdges: newEdgesAtDepth,
				loadedDocuments: parsedFileMap.size,
				phase: 'depth-complete',
				currentDepth: depth,
			});
		}

		await yieldToEventLoop();
		currentDepthFiles = nextDepthFiles;
	}

	const parsedFiles = Array.from(parsedFileMap.values());
	const loadedPaths = new Set(parsedFileMap.keys());

	logger.info('[DocumentGraph] Traversal complete:', undefined, {
		mode: isScopeMode ? 'scope' : 'focus',
		centerFile: effectiveFocusFile,
		filesLoaded: parsedFiles.length,
		maxDepth,
		queueRemaining: currentDepthFiles.length,
		allMarkdownFiles: allMarkdownFiles.length,
	});

	// Step 3: Build document nodes and collect external link data
	const documentNodes: GraphNode[] = [];
	const internalEdges: GraphEdge[] = [];
	const externalDomains = new Map<string, { count: number; urls: string[] }>();
	const externalEdges: GraphEdge[] = [];
	let totalExternalLinkCount = 0;
	let internalLinkCount = 0;

	for (const file of parsedFiles) {
		const nodeId = `doc-${file.relativePath}`;

		// Identify broken links (links to files that don't exist or weren't loaded)
		const brokenLinks = file.allInternalLinkPaths.filter(
			(link) => !loadedPaths.has(link) && !visited.has(link)
		);

		// Create document node
		documentNodes.push({
			id: nodeId,
			type: 'documentNode',
			data: {
				nodeType: 'document',
				...file.stats,
				...(brokenLinks.length > 0 ? { brokenLinks } : {}),
			},
		});

		// Create edges for internal links (only if target is loaded)
		for (const internalLink of file.internalLinks) {
			if (loadedPaths.has(internalLink)) {
				const targetNodeId = `doc-${internalLink}`;
				internalEdges.push({
					id: `edge-${nodeId}-${targetNodeId}`,
					source: nodeId,
					target: targetNodeId,
					type: 'default',
				});
				internalLinkCount++;
			}
		}

		// Collect external links
		for (const externalLink of file.externalLinks) {
			totalExternalLinkCount++;
			const existing = externalDomains.get(externalLink.domain);
			if (existing) {
				existing.count++;
				if (!existing.urls.includes(externalLink.url)) {
					existing.urls.push(externalLink.url);
				}
			} else {
				externalDomains.set(externalLink.domain, { count: 1, urls: [externalLink.url] });
			}

			const externalNodeId = `ext-${externalLink.domain}`;
			externalEdges.push({
				id: `edge-${nodeId}-${externalNodeId}`,
				source: nodeId,
				target: externalNodeId,
				type: 'external',
			});
		}
	}

	// Step 4: Build external domain nodes
	const externalNodes: GraphNode[] = [];
	for (const [domain, data] of externalDomains) {
		externalNodes.push({
			id: `ext-${domain}`,
			type: 'externalLinkNode',
			data: {
				nodeType: 'external',
				domain,
				linkCount: data.count,
				urls: data.urls,
			},
		});
	}

	// Build cached external data
	const cachedExternalData: CachedExternalData = {
		externalNodes,
		externalEdges,
		domainCount: externalDomains.size,
		totalLinkCount: totalExternalLinkCount,
	};

	// Determine if there are more documents. Focus mode is truncated when the
	// BFS frontier still had work or we hit maxNodes; scope mode is truncated
	// only when the scope itself was larger than maxNodes - a fully-loaded scope
	// is complete by definition, and reporting otherwise would offer a "load
	// more" that can never add anything.
	const hasMore = isScopeMode
		? allMarkdownFiles.length > parsedFiles.length
		: currentDepthFiles.length > 0 || parsedFiles.length >= maxNodes;

	// Orphans: loaded documents with no edge in either direction. Only scope
	// mode can produce them - focus mode reaches a node by following an edge,
	// so every node it creates has at least one.
	const connectedIds = new Set<string>();
	for (const edge of internalEdges) {
		connectedIds.add(edge.source);
		connectedIds.add(edge.target);
	}
	const orphanFiles = isScopeMode
		? Array.from(parsedFileMap.keys()).filter((path) => !connectedIds.has(`doc-${path}`))
		: [];

	// Log total build time with performance threshold check
	const totalBuildTime = perfMetrics.end(buildStart, 'buildGraphData:total', {
		totalDocuments: visited.size,
		loadedDocuments: parsedFiles.length,
		nodeCount: documentNodes.length,
		edgeCount: internalEdges.length,
		externalDomainsCached: externalDomains.size,
	});

	// Warn if build time exceeds thresholds
	const threshold =
		parsedFiles.length < 100
			? PERFORMANCE_THRESHOLDS.GRAPH_BUILD_SMALL
			: PERFORMANCE_THRESHOLDS.GRAPH_BUILD_LARGE;
	if (totalBuildTime > threshold) {
		logger.warn(
			`[DocumentGraph] buildGraphData took ${totalBuildTime.toFixed(0)}ms (threshold: ${threshold}ms)`,
			undefined,
			{
				totalDocuments: visited.size,
				nodeCount: documentNodes.length,
				edgeCount: internalEdges.length,
			}
		);
	}

	// Create the lazy backlink scanner function
	// This scans all markdown files in the background to find files that link TO our loaded documents
	const startBacklinkScan = (
		onUpdate: (data: BacklinkUpdateData) => void,
		onComplete: () => void
	): (() => void) => {
		let aborted = false;

		const runScan = async () => {
			logger.info('[DocumentGraph] Starting background backlink scan...');
			const scanStart = perfMetrics.start();

			try {
				// Reuse the file list gathered during build instead of re-scanning. Saves
				// a full directory walk (especially expensive over SSH).
				const allFiles = allMarkdownFiles;
				const totalFiles = allFiles.length;
				const backlinkParseOptions: ParseMarkdownLinksOptions = { allFiles };

				logger.info(`[DocumentGraph] Backlink scan: found ${totalFiles} markdown files to check`);

				// Track which new nodes/edges we discover
				const newNodes: GraphNode[] = [];
				const newEdges: GraphEdge[] = [];
				const discoveredBacklinkFiles = new Set<string>();

				let filesScanned = 0;
				let batchNewNodes: GraphNode[] = [];
				let batchNewEdges: GraphEdge[] = [];

				for (const filePath of allFiles) {
					if (aborted) {
						logger.info('[DocumentGraph] Backlink scan aborted');
						return;
					}

					// Skip files we already have in the graph
					if (loadedPaths.has(filePath)) {
						filesScanned++;
						continue;
					}

					// Parse just the links from this file (use SSH-aware parsing)
					const entry = await parseFileLinksOnlyWithSsh(
						rootPath,
						filePath,
						sshRemoteId,
						backlinkParseOptions
					);
					if (!entry) {
						filesScanned++;
						continue;
					}

					// Check if any of its outgoing links point to our loaded documents
					const linksToLoadedDocs = entry.outgoingLinks.filter((link) => loadedPaths.has(link));

					if (linksToLoadedDocs.length > 0 && !discoveredBacklinkFiles.has(filePath)) {
						discoveredBacklinkFiles.add(filePath);

						// Parse the full file to get stats for the node (use SSH-aware parsing)
						const parsed = await parseFileWithSsh(
							rootPath,
							filePath,
							sshRemoteId,
							backlinkParseOptions
						);
						if (parsed) {
							const nodeId = `doc-${filePath}`;

							// Create node for this backlink source
							const newNode: GraphNode = {
								id: nodeId,
								type: 'documentNode',
								data: {
									nodeType: 'document',
									...parsed.stats,
								},
							};
							batchNewNodes.push(newNode);
							newNodes.push(newNode);

							// Create edges for each link to our loaded documents
							for (const targetPath of linksToLoadedDocs) {
								const targetNodeId = `doc-${targetPath}`;
								const newEdge: GraphEdge = {
									id: `edge-${nodeId}-${targetNodeId}`,
									source: nodeId,
									target: targetNodeId,
									type: 'default',
								};
								batchNewEdges.push(newEdge);
								newEdges.push(newEdge);
							}
						}
					}

					filesScanned++;

					// Yield to event loop and send updates periodically
					if (filesScanned % BATCH_SIZE_BEFORE_YIELD === 0) {
						await yieldToEventLoop();

						// If we have new nodes/edges, send an update
						if (batchNewNodes.length > 0 || batchNewEdges.length > 0) {
							onUpdate({
								newNodes: batchNewNodes,
								newEdges: batchNewEdges,
								filesScanned,
								totalFiles,
								currentFile: filePath,
							});
							batchNewNodes = [];
							batchNewEdges = [];
						}
					}
				}

				// Send any remaining updates
				if (batchNewNodes.length > 0 || batchNewEdges.length > 0) {
					onUpdate({
						newNodes: batchNewNodes,
						newEdges: batchNewEdges,
						filesScanned,
						totalFiles,
					});
				}

				const scanTime = perfMetrics.end(scanStart, 'buildGraphData:backlinkScan', {
					totalFiles,
					newNodesFound: newNodes.length,
					newEdgesFound: newEdges.length,
				});

				logger.info(
					`[DocumentGraph] Backlink scan complete in ${scanTime.toFixed(0)}ms:`,
					undefined,
					{
						filesScanned,
						newNodesFound: newNodes.length,
						newEdgesFound: newEdges.length,
					}
				);

				if (!aborted) {
					onComplete();
				}
			} catch (error) {
				logger.error('[DocumentGraph] Backlink scan failed:', undefined, error);
				if (!aborted) {
					onComplete();
				}
			}
		};

		// Start the scan asynchronously
		runScan();

		// Return abort function
		return () => {
			aborted = true;
		};
	};

	return {
		nodes: documentNodes,
		edges: internalEdges,
		totalDocuments: visited.size,
		loadedDocuments: parsedFiles.length,
		hasMore,
		cachedExternalData,
		internalLinkCount,
		// Scope mode has already parsed every file in the scope, so every edge
		// among them - in both directions - is already known. Running the
		// background backlink scan would only pull in files OUTSIDE the scope,
		// which is exactly what the user did not select.
		backlinksLoading: !isScopeMode,
		allMarkdownFiles,
		centerFile: effectiveFocusFile,
		orphanFiles,
		startBacklinkScan: isScopeMode ? undefined : startBacklinkScan,
	};
}

/**
 * Get document node data from a node
 * Type guard for document nodes
 */
export function isDocumentNode(data: GraphNodeData): data is DocumentNodeData {
	return data.nodeType === 'document';
}

/**
 * Get external link node data from a node
 * Type guard for external link nodes
 */
export function isExternalLinkNode(data: GraphNodeData): data is ExternalLinkNodeData {
	return data.nodeType === 'external';
}

/**
 * Options for expanding a node's outgoing links
 */
export interface ExpandNodeOptions {
	/** Root directory path */
	rootPath: string;
	/** File path of the node to expand (relative to rootPath) */
	filePath: string;
	/** Set of file paths already loaded in the graph */
	loadedPaths: Set<string>;
	/** Maximum depth to traverse from the expanded node (default: 1) */
	maxDepth?: number;
	/** Optional SSH remote ID for remote file operations */
	sshRemoteId?: string;
	/** All known markdown file paths for file-tree-aware link resolution */
	allMarkdownFiles?: string[];
}

/**
 * Result of expanding a node
 */
export interface ExpandNodeResult {
	/** New nodes discovered (documents that weren't already loaded) */
	newNodes: GraphNode[];
	/** New edges discovered (links from expanded node and new nodes) */
	newEdges: GraphEdge[];
	/** New external nodes discovered */
	newExternalNodes: GraphNode[];
	/** New external edges discovered */
	newExternalEdges: GraphEdge[];
	/** Updated set of loaded paths (original + new) */
	updatedLoadedPaths: Set<string>;
	/** Whether any new nodes were discovered */
	hasNewContent: boolean;
}

/**
 * Expand a node's outgoing links to discover new documents.
 * Used for "fan out" functionality when double-clicking an unexpanded node.
 *
 * @param options - Expansion options
 * @returns ExpandNodeResult with new nodes and edges to add to the graph
 */
export async function expandNode(options: ExpandNodeOptions): Promise<ExpandNodeResult> {
	const { rootPath, filePath, loadedPaths, maxDepth = 1, sshRemoteId, allMarkdownFiles } = options;

	logger.info('[DocumentGraph] Expanding node:', undefined, {
		filePath,
		loadedPaths: loadedPaths.size,
		maxDepth,
	});

	const newNodes: GraphNode[] = [];
	const newEdges: GraphEdge[] = [];
	const newExternalNodes: GraphNode[] = [];
	const newExternalEdges: GraphEdge[] = [];
	const updatedLoadedPaths = new Set(loadedPaths);

	// Build parse options with file tree for fallback link resolution
	const parseOptions: ParseMarkdownLinksOptions | undefined = allMarkdownFiles
		? { allFiles: allMarkdownFiles }
		: undefined;

	// Track external domains found during expansion
	const externalDomains = new Map<string, { count: number; urls: string[] }>();

	// Parse the source node to get its outgoing links
	const sourceParsed = await parseFileWithSsh(rootPath, filePath, sshRemoteId, parseOptions);
	if (!sourceParsed) {
		logger.warn('[DocumentGraph] Failed to parse source node for expansion:', undefined, filePath);
		return {
			newNodes,
			newEdges,
			newExternalNodes,
			newExternalEdges,
			updatedLoadedPaths,
			hasNewContent: false,
		};
	}

	// BFS queue for new nodes to parse
	const queue: Array<{ path: string; depth: number }> = [];
	const visited = new Set<string>();

	// Add unloaded outgoing links to queue
	for (const link of sourceParsed.internalLinks) {
		if (!loadedPaths.has(link) && !visited.has(link)) {
			queue.push({ path: link, depth: 1 });
			visited.add(link);
		}
	}

	// Process source node's external links
	const sourceNodeId = `doc-${filePath}`;
	for (const externalLink of sourceParsed.externalLinks) {
		const existing = externalDomains.get(externalLink.domain);
		if (existing) {
			existing.count++;
			if (!existing.urls.includes(externalLink.url)) {
				existing.urls.push(externalLink.url);
			}
		} else {
			externalDomains.set(externalLink.domain, { count: 1, urls: [externalLink.url] });
		}

		const externalNodeId = `ext-${externalLink.domain}`;
		newExternalEdges.push({
			id: `edge-${sourceNodeId}-${externalNodeId}`,
			source: sourceNodeId,
			target: externalNodeId,
			type: 'external',
		});
	}

	// BFS to parse new nodes
	while (queue.length > 0) {
		const { path, depth } = queue.shift()!;

		// Skip if beyond max depth
		if (depth > maxDepth) continue;

		// Parse the file
		const parsed = await parseFileWithSsh(rootPath, path, sshRemoteId, parseOptions);
		if (!parsed) continue; // File doesn't exist or failed to parse

		// Add to loaded paths
		updatedLoadedPaths.add(path);

		// Create node
		const nodeId = `doc-${path}`;
		newNodes.push({
			id: nodeId,
			type: 'documentNode',
			data: {
				nodeType: 'document',
				...parsed.stats,
			},
		});

		// Create edge from source or parent to this node
		// We need to find which loaded node links to this one
		// For simplicity, we create the edge from the source node
		if (depth === 1) {
			// Direct child of expanded node
			newEdges.push({
				id: `edge-${sourceNodeId}-${nodeId}`,
				source: sourceNodeId,
				target: nodeId,
				type: 'default',
			});
		}

		// Process this node's outgoing links
		if (depth < maxDepth) {
			for (const link of parsed.internalLinks) {
				if (!loadedPaths.has(link) && !visited.has(link) && !updatedLoadedPaths.has(link)) {
					queue.push({ path: link, depth: depth + 1 });
					visited.add(link);
				}
			}
		}

		// Create edges to already-loaded nodes
		for (const link of parsed.internalLinks) {
			if (loadedPaths.has(link) || updatedLoadedPaths.has(link)) {
				const targetNodeId = `doc-${link}`;
				// Avoid duplicate edges
				const edgeId = `edge-${nodeId}-${targetNodeId}`;
				if (!newEdges.some((e) => e.id === edgeId)) {
					newEdges.push({
						id: edgeId,
						source: nodeId,
						target: targetNodeId,
						type: 'default',
					});
				}
			}
		}

		// Process external links
		for (const externalLink of parsed.externalLinks) {
			const existing = externalDomains.get(externalLink.domain);
			if (existing) {
				existing.count++;
				if (!existing.urls.includes(externalLink.url)) {
					existing.urls.push(externalLink.url);
				}
			} else {
				externalDomains.set(externalLink.domain, { count: 1, urls: [externalLink.url] });
			}

			const externalNodeId = `ext-${externalLink.domain}`;
			newExternalEdges.push({
				id: `edge-${nodeId}-${externalNodeId}`,
				source: nodeId,
				target: externalNodeId,
				type: 'external',
			});
		}

		// Yield to event loop periodically
		if (newNodes.length % BATCH_SIZE_BEFORE_YIELD === 0) {
			await yieldToEventLoop();
		}
	}

	// Build external domain nodes
	for (const [domain, data] of externalDomains) {
		newExternalNodes.push({
			id: `ext-${domain}`,
			type: 'externalLinkNode',
			data: {
				nodeType: 'external',
				domain,
				linkCount: data.count,
				urls: data.urls,
			},
		});
	}

	logger.info('[DocumentGraph] Node expansion complete:', undefined, {
		filePath,
		newNodes: newNodes.length,
		newEdges: newEdges.length,
		newExternalNodes: newExternalNodes.length,
	});

	return {
		newNodes,
		newEdges,
		newExternalNodes,
		newExternalEdges,
		updatedLoadedPaths,
		hasNewContent: newNodes.length > 0 || newExternalNodes.length > 0,
	};
}

/**
 * Parse a file with optional SSH support.
 * Wrapper around parseFile that handles SSH remote operations.
 */
async function parseFileWithSsh(
	rootPath: string,
	relativePath: string,
	sshRemoteId?: string,
	parseOptions?: ParseMarkdownLinksOptions
): Promise<ParsedFile | null> {
	const fullPath = `${rootPath}/${relativePath}`;

	try {
		// Get file stats
		const stat = await window.maestro.fs.stat(fullPath, sshRemoteId);
		if (!stat) {
			// Missing target (e.g. an unresolved [[wiki]] link pointing at a note
			// that doesn't exist yet). This is expected and benign in a vault, so
			// log at debug level instead of spamming warnings.
			logger.debug(`[DocumentGraph] parseFileWithSsh: stat returned null for ${fullPath}`);
			return null;
		}
		const fileSize = stat.size ?? 0;
		const fileMtime = stat.modifiedAt ? new Date(stat.modifiedAt).getTime() : 0;
		const isLargeFile = fileSize > LARGE_FILE_THRESHOLD;

		// Check cache (only for local files)
		if (!sshRemoteId) {
			const cached = parsedFileCache.get(fullPath);
			if (cached && cached.mtime === fileMtime) {
				return cached.data;
			}
		}

		// Read file content
		const content = await window.maestro.fs.readFile(fullPath, sshRemoteId);
		if (content === null || content === undefined) {
			logger.warn(`[DocumentGraph] parseFileWithSsh: readFile returned null for ${fullPath}`);
			return null;
		}

		// For large files, truncate content for parsing
		let contentForParsing = content;
		if (isLargeFile && content.length > LARGE_FILE_PARSE_LIMIT) {
			contentForParsing = content.substring(0, LARGE_FILE_PARSE_LIMIT);
		}

		// Parse links from content (with file-tree-aware fallback if allFiles provided)
		const { internalLinks, externalLinks } = parseMarkdownLinks(
			contentForParsing,
			relativePath,
			parseOptions
		);

		// Compute document statistics
		const stats = computeDocumentStats(contentForParsing, relativePath, fileSize);
		// Carry the stat's mtime onto the node data. Every document node builds
		// its payload by spreading `parsed.stats`, so stamping it here is what
		// makes it reach the Timeline layout without touching each build site.
		stats.mtime = fileMtime;

		if (isLargeFile) {
			stats.isLargeFile = true;
		}

		const parsed: ParsedFile = {
			relativePath,
			fullPath,
			fileSize,
			internalLinks,
			externalLinks,
			stats,
			allInternalLinkPaths: internalLinks,
		};

		// Cache the result (only for local files)
		if (!sshRemoteId) {
			parsedFileCache.set(fullPath, { data: parsed, mtime: fileMtime });
		}

		return parsed;
	} catch (error) {
		logger.warn(`Failed to parse file ${fullPath}:`, undefined, error);
		return null;
	}
}

/**
 * Parse a file's links only with optional SSH support.
 * Lightweight version that only extracts links, not full stats.
 */
async function parseFileLinksOnlyWithSsh(
	rootPath: string,
	relativePath: string,
	sshRemoteId?: string,
	parseOptions?: ParseMarkdownLinksOptions
): Promise<LinkIndexEntry | null> {
	const fullPath = `${rootPath}/${relativePath}`;

	try {
		// Get file stats
		const stat = await window.maestro.fs.stat(fullPath, sshRemoteId);
		if (!stat) {
			return null;
		}
		const fileSize = stat.size ?? 0;
		const fileMtime = stat.modifiedAt ? new Date(stat.modifiedAt).getTime() : 0;
		const isLargeFile = fileSize > LARGE_FILE_THRESHOLD;

		// Check cache (only for local files)
		if (!sshRemoteId) {
			const cached = parsedFileCache.get(fullPath);
			if (cached && cached.mtime === fileMtime) {
				return {
					relativePath,
					outgoingLinks: cached.data.internalLinks,
				};
			}
		}

		// Read file content
		const content = await window.maestro.fs.readFile(fullPath, sshRemoteId);
		if (content === null || content === undefined) {
			return null;
		}

		// For large files, truncate content for parsing
		let contentForParsing = content;
		if (isLargeFile && content.length > LARGE_FILE_PARSE_LIMIT) {
			contentForParsing = content.substring(0, LARGE_FILE_PARSE_LIMIT);
		}

		// Parse links from content (only need internal links for index)
		const { internalLinks } = parseMarkdownLinks(contentForParsing, relativePath, parseOptions);

		return {
			relativePath,
			outgoingLinks: internalLinks,
		};
	} catch {
		// Silently fail - file may not exist or be unreadable
		return null;
	}
}

export default buildGraphData;
