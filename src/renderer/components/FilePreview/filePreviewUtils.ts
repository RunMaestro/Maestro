import { isImageFile } from '../../../shared/gitUtils';
import { isMediaStreamUrl } from '../../../shared/mediaTypes';
import { isParquetPreviewMarker } from '../../../shared/parquet/preview';
import { isSqlitePreviewMarker } from '../../../shared/sqlite/preview';
import { getOpenedMediaKind } from '../../utils/mediaItems';
import type { FileTreeIndices } from '../../utils/fileLinks';

// ─── Image Cache ──────────────────────────────────────────────────────────────

/** Cache entries older than this are evicted (10 minutes) */
export const IMAGE_CACHE_TTL = 10 * 60 * 1000;
const IMAGE_CACHE_MAX_ENTRIES = 64;
const IMAGE_CACHE_MAX_BYTES = 48 * 1024 * 1024; // 48 MB cap

type ImageCacheEntry = { dataUrl: string; width?: number; height?: number; loadedAt: number };

class BoundedImageCache extends Map<string, ImageCacheEntry> {
	private totalBytes = 0;

	override get(key: string): ImageCacheEntry | undefined {
		const entry = super.get(key);
		if (!entry) return undefined;
		if (Date.now() - entry.loadedAt > IMAGE_CACHE_TTL) {
			this.delete(key);
			return undefined;
		}
		// Refresh LRU position
		super.delete(key);
		super.set(key, entry);
		return entry;
	}

	override set(key: string, value: ImageCacheEntry): this {
		// Local desktop raster images stream over `maestro-media://`; let Chromium's
		// native image cache own them instead of duplicating entries in V8 memory.
		if (isMediaStreamUrl(value.dataUrl)) return this;
		if (this.has(key)) {
			this.delete(key);
		}
		this.pruneExpired();
		const bytes = value.dataUrl.length;
		if (bytes > IMAGE_CACHE_MAX_BYTES) return this;
		super.set(key, value);
		this.totalBytes += bytes;
		while (this.size > IMAGE_CACHE_MAX_ENTRIES || this.totalBytes > IMAGE_CACHE_MAX_BYTES) {
			const oldest = this.keys().next().value;
			if (oldest === undefined) break;
			this.delete(oldest);
		}
		return this;
	}

	override delete(key: string): boolean {
		const existing = super.get(key);
		if (existing) {
			this.totalBytes = Math.max(0, this.totalBytes - existing.dataUrl.length);
		}
		return super.delete(key);
	}

	override clear(): void {
		this.totalBytes = 0;
		super.clear();
	}

	private pruneExpired(): void {
		const now = Date.now();
		for (const [k, v] of super.entries()) {
			if (now - v.loadedAt > IMAGE_CACHE_TTL) {
				this.delete(k);
			}
		}
	}
}

/** Global cache for loaded images to prevent re-fetching and flickering */
export const imageCache: Map<string, ImageCacheEntry> = new BoundedImageCache();

// ─── Large File Thresholds ────────────────────────────────────────────────────

/** Files larger than this will skip token counting (expensive operation) */
export const LARGE_FILE_TOKEN_SKIP_THRESHOLD = 1024 * 1024; // 1MB

/** Files larger than this will have content truncated for syntax highlighting */
export const LARGE_FILE_PREVIEW_LIMIT = 100 * 1024; // 100KB

// ─── Preview Tier Thresholds (markdown perf) ──────────────────────────────────
//
// Three-tier preview strategy for markdown / text / code:
//   - Rich  : current react-markdown pipeline; full feature parity. Default for small files.
//   - Fast  : markdown-it + DOMPurify + react-virtuoso block virtualization. Dynamically imported.
//   - Giant : CodeMirror 6 read-only viewer for multi-MB / multi-million-line files. Phase 4.
//
// The Fast tier handles the user-reported 300k-line markdown case. Tier picked once
// per file open (memoized on path); a header chip lets users escalate/de-escalate.

/** Bytes above this route to Fast tier instead of Rich. */
export const FAST_TIER_BYTES = 256 * 1024; // 256KB

/** Lines above this route to Fast tier instead of Rich (catches dense narrow content). */
export const FAST_TIER_LINES = 5_000;

/**
 * Bytes above this route non-markdown code files to Fast tier (`TextPreviewFast`)
 * instead of unvirtualized `CodeSyntaxPreview`. Keeps large source files (e.g.
 * 200 KB TypeScript) off the eager full-file Shiki span tree.
 */
export const CODE_FAST_TIER_BYTES = 48 * 1024; // 48KB

/** Lines above this route non-markdown code files to Fast tier instead of Rich. */
export const CODE_FAST_TIER_LINES = 1_200;

/**
 * Bytes above this route to Giant tier (CodeMirror 6) instead of Fast.
 *
 * Bumped from the original plan's 4 MB to 8 MB so the Fast tier still owns
 * the common "huge markdown" case (e.g. the user-reported 300k-line / ~15 MB
 * file would otherwise lose rendered tables to CM6's source view). Giant
 * kicks in only when markdown-it parse becomes the dominant latency - past
 * ~8 MB, parse routinely exceeds 2 s on a modern Mac.
 */
export const GIANT_TIER_BYTES = 8 * 1024 * 1024; // 8MB

/** Lines above this route to Giant tier. */
export const GIANT_TIER_LINES = 500_000;

/**
 * Maximum length of any single line that the Fast tier can still render
 * comfortably. Above this, the file is routed straight to Giant because the
 * Fast tier renders each page with `white-space: pre`, and a multi-million-px
 * wide div trips Chromium's wide-layer paths and pegs the main thread for
 * tens of seconds (observed on a 488 KB single-line file).
 *
 * CodeMirror 6 handles arbitrary line widths via its `lineWrapping` extension,
 * which is why escalation is the right answer rather than CSS workarounds in
 * the Fast tier (`pre-wrap` + `overflow-wrap: anywhere` break the page-height
 * model since one logical line can balloon to thousands of visual lines).
 */
export const LINE_LENGTH_GIANT_THRESHOLD = 10_000;

export type PreviewTier = 'rich' | 'fast' | 'giant';

export interface PickPreviewTierOptions {
	isMarkdown?: boolean;
	isCode?: boolean;
}

/**
 * Pick a preview tier based on file size shape. Pass `bytes` (content length),
 * `lines` (newline count + 1), and `maxLineLength` (longest single line).
 * The Giant-friendliest condition wins - a file with a single 500k-char line
 * routes to Giant even if its total bytes are under 8 MB.
 *
 * Tier landings:
 *   - Phase 1: Fast tier (markdown).
 *   - Phase 3: Fast tier (plain text + code).
 *   - Phase 4: Giant tier (CodeMirror 6) for files over GIANT_TIER_BYTES /
 *     GIANT_TIER_LINES - used for markdown, text, and code alike.
 *   - Long-line escalation: lines above LINE_LENGTH_GIANT_THRESHOLD jump to
 *     Giant regardless of byte / line count to avoid wide-layer freeze.
 *
 * `isMarkdown` opts out of the long-line escalation: that jump exists to spare
 * CodeMirror's syntax highlighter and Fast tier's pre-rendered DOM from a
 * pathologically wide layer, but markdown renders to wrapping HTML (Rich/Fast)
 * which has no wide layer to freeze. A long prose line (e.g. a pasted
 * transcript) would otherwise demote a perfectly renderable note to Giant's
 * raw-source view, so markdown keeps the byte/line thresholds but ignores
 * maxLineLength.
 *
 * `isCode` lowers the Fast-tier threshold to `CODE_FAST_TIER_BYTES` /
 * `CODE_FAST_TIER_LINES` (48 KB / 1,200 lines) for non-markdown code files so
 * large source files virtualize via `TextPreviewFast` instead of building a
 * massive non-virtualized Shiki DOM tree.
 */
export function pickPreviewTier(
	bytes: number,
	lines: number,
	maxLineLength = 0,
	isMarkdownOrOptions: boolean | PickPreviewTierOptions = false,
	options?: { isCode?: boolean }
): PreviewTier {
	const isMarkdown =
		typeof isMarkdownOrOptions === 'boolean'
			? isMarkdownOrOptions
			: (isMarkdownOrOptions.isMarkdown ?? false);
	const isCode =
		typeof isMarkdownOrOptions === 'boolean'
			? (options?.isCode ?? false)
			: (isMarkdownOrOptions.isCode ?? false);

	if (
		bytes > GIANT_TIER_BYTES ||
		lines > GIANT_TIER_LINES ||
		(!isMarkdown && maxLineLength > LINE_LENGTH_GIANT_THRESHOLD)
	) {
		return 'giant';
	}
	const fastBytes = isCode && !isMarkdown ? CODE_FAST_TIER_BYTES : FAST_TIER_BYTES;
	const fastLines = isCode && !isMarkdown ? CODE_FAST_TIER_LINES : FAST_TIER_LINES;
	if (bytes > fastBytes || lines > fastLines) {
		return 'fast';
	}
	return 'rich';
}

/**
 * Count newlines + return the longest single line, in one pass. Kept as one
 * scan because both signals feed `pickPreviewTier` and we never want to walk
 * a multi-MB string twice.
 *
 * Lines are 1-indexed by convention: an empty string has 0 lines, a string
 * with no newlines has 1 line.
 */
export function scanLineStats(content: string): { lines: number; maxLineLength: number } {
	if (!content) return { lines: 0, maxLineLength: 0 };
	let lines = 1;
	let maxLineLength = 0;
	let currentLength = 0;
	for (let i = 0; i < content.length; i++) {
		if (content.charCodeAt(i) === 10) {
			if (currentLength > maxLineLength) maxLineLength = currentLength;
			currentLength = 0;
			lines++;
		} else {
			currentLength++;
		}
	}
	if (currentLength > maxLineLength) maxLineLength = currentLength;
	return { lines, maxLineLength };
}

/** Count newlines without splitting the whole string (cheap O(n) scan). */
export function countLines(content: string): number {
	return scanLineStats(content).lines;
}

// ─── Font Zoom ────────────────────────────────────────────────────────────────

/** What the file preview currently shows, as far as font zoom is concerned. */
export interface FontScaleTargetView {
	/** The CodeMirror edit pane is up (it scales whatever the file type is). */
	isEditing: boolean;
	/** Edit mode is available at all - false for images and binaries. */
	isEditableText: boolean;
	isImage: boolean;
	isBinary: boolean;
	isMermaid: boolean;
	/** CSV / TSV table view. */
	isCsv: boolean;
	/** Parquet or SQLite viewer, which owns its own row height and column widths. */
	isDataViewer: boolean;
	/** JSONL viewer, including JSON under a jq filter. */
	isJsonlView: boolean;
	/** HTML being rendered in the sandboxed iframe (not shown as source). */
	isRenderedHtml: boolean;
}

/**
 * Should the font-zoom control be offered for this view?
 *
 * Only where zoom actually moves type. The views that own their own layout -
 * images, the binary card, rendered HTML inside a sandboxed iframe we cannot
 * style, Mermaid diagrams, and the CSV / JSONL / parquet / SQLite table viewers - are
 * excluded: a
 * control that changes nothing reads as broken, which is exactly why Rich Mode
 * lost its copy of these buttons in Director's Notes.
 */
export function canScaleFontForView(view: FontScaleTargetView): boolean {
	if (view.isEditing) return view.isEditableText;
	return (
		!view.isImage &&
		!view.isBinary &&
		!view.isCsv &&
		!view.isDataViewer &&
		!view.isJsonlView &&
		!view.isMermaid &&
		!view.isRenderedHtml
	);
}

// ─── Scroll Container ─────────────────────────────────────────────────────────

/**
 * Marks the element that scrolls a view which owns its own scroller.
 *
 * Most views scroll inside the preview's padded content column. The CSV and
 * JSONL tables cannot: a sticky header pins to its nearest scrolling ancestor,
 * so the table has to sit directly in the element that scrolls it on BOTH
 * axes. Those views fill the column and scroll themselves, and tag that
 * scroller with this attribute so keyboard scrolling, scroll restore, and the
 * stats-bar collapse follow it.
 */
export const PREVIEW_SCROLLER_ATTR = 'data-preview-scroller';

/** The element that actually scrolls the preview: a view's own tagged scroller, else the content column. */
export function resolvePreviewScroller(content: HTMLElement | null): HTMLElement | null {
	if (!content) return null;
	return content.querySelector<HTMLElement>(`[${PREVIEW_SCROLLER_ATTR}]`) ?? content;
}

// ─── Language Detection ───────────────────────────────────────────────────────

/** Map filename extension to syntax highlighting language code */
/** Extension → syntax highlighting language (module-scope for reuse) */
const LANGUAGE_MAP: Record<string, string> = {
	ts: 'typescript',
	mts: 'typescript',
	cts: 'typescript',
	tsx: 'tsx',
	js: 'javascript',
	mjs: 'javascript',
	cjs: 'javascript',
	jsx: 'jsx',
	json: 'json',
	md: 'markdown',
	mdx: 'markdown',
	py: 'python',
	rb: 'ruby',
	go: 'go',
	rs: 'rust',
	java: 'java',
	c: 'c',
	cpp: 'cpp',
	cs: 'csharp',
	php: 'php',
	html: 'html',
	css: 'css',
	scss: 'scss',
	sql: 'sql',
	sh: 'bash',
	yaml: 'yaml',
	yml: 'yaml',
	toml: 'toml',
	xml: 'xml',
	csv: 'csv',
	tsv: 'csv',
	jsonl: 'jsonl',
	ndjson: 'jsonl',
};

/** Map filename extension to syntax highlighting language code */
export const getLanguageFromFilename = (filename: string): string => {
	const ext = filename.split('.').pop()?.toLowerCase();
	return LANGUAGE_MAP[ext || ''] || 'text';
};

/**
 * Whether a language identifier represents code (vs plain prose).
 *
 * Used by FilePreview chip-visibility rules and tier-routing decisions to
 * tell apart `.ts` / `.py` / `.css` files (Shiki-eligible code) from `.txt`
 * / `.log` / `README` (plain prose).
 *
 * `'markdown'` is intentionally NOT considered code - markdown has its own
 * Fast-tier renderer.
 */
export const isCodeFile = (language: string): boolean => {
	return language !== 'text' && language !== 'markdown';
};

// ─── Readable Text Detection ──────────────────────────────────────────────────

/** Plain prose extensions that should be rendered as readable text (supporting Bionify). */
export const READABLE_TEXT_EXTENSIONS = new Set(['txt', 'text', 'rst', 'adoc', 'asc']);

/** Basenames (no extension) typically treated as readable prose. */
export const READABLE_TEXT_BASENAMES = new Set([
	'readme',
	'changelog',
	'contributing',
	'license',
	'copying',
	'authors',
	'notice',
	'todo',
]);

/**
 * Whether a filename should render in the readable-text preview branch
 * (plain prose that benefits from Bionify). Files with an extension are
 * matched against the readable-text extension set first; only extensionless
 * files fall back to the basename set (so `README.ts` is NOT readable text).
 */
export function isReadableTextPreview(filename: string): boolean {
	const lowerFilename = filename.toLowerCase();
	const dotIndex = lowerFilename.lastIndexOf('.');

	if (dotIndex !== -1) {
		const ext = lowerFilename.slice(dotIndex + 1);
		return READABLE_TEXT_EXTENSIONS.has(ext);
	}

	return READABLE_TEXT_BASENAMES.has(lowerFilename);
}

// ─── Binary Detection ─────────────────────────────────────────────────────────

/** Check if content appears to be binary (null bytes or high non-printable ratio) */
export const isBinaryContent = (content: string): boolean => {
	if (content.includes('\0')) return true;

	const sample = content.slice(0, 8192);
	if (sample.length === 0) return false;

	let nonPrintableCount = 0;
	for (let i = 0; i < sample.length; i++) {
		const code = sample.charCodeAt(i);
		if (code < 9 || (code > 13 && code < 32) || (code >= 127 && code < 160)) {
			nonPrintableCount++;
		}
	}

	return nonPrintableCount / sample.length > 0.1;
};

/** Known binary file extensions (module-scope Set for O(1) lookup) */
const BINARY_EXTENSIONS = new Set([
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
	// Compiled/object files
	'o',
	'a',
	'so',
	'dylib',
	'dll',
	'class',
	'pyc',
	'pyo',
	'wasm',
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
	// Archives
	'zip',
	'tar',
	'gz',
	'7z',
	'rar',
	'bz2',
	'xz',
	'tgz',
	// Other binary
	'exe',
	'bin',
	'dat',
	'pak',
]);

/** Check if file extension indicates a known binary format */
export const isBinaryExtension = (filename: string): boolean => {
	const ext = filename.split('.').pop()?.toLowerCase();
	return BINARY_EXTENSIONS.has(ext || '');
};

// ─── Gist Publishing ──────────────────────────────────────────────────────────

/**
 * Whether a previewed file can go up as a GitHub Gist. A gist body is plain
 * text, so images, playable media, binaries, and the parquet and SQLite
 * markers (which hold a path rather than the file) are all out, and so is an empty file -
 * publishing one produces a gist with nothing in it.
 *
 * Shared so the FilePreview toolbar button and the file tab's overlay menu
 * offer the action on exactly the same files. `filename` must carry the
 * extension (a file tab stores name and extension apart).
 */
export function isGistPublishableFile(filename: string, content: string): boolean {
	if (!content.trim()) return false;
	if (isImageFile(filename)) return false;
	if (getOpenedMediaKind(filename, content) !== null) return false;
	// Parquet is binary on disk but never arrives as content, so it is checked
	// off the marker before the binary tests below (which the marker passes).
	if (isParquetPreviewMarker(content)) return false;
	// Same for a SQLite database: the marker is ASCII, so the content test
	// below would pass it, and `.db3` / `.s3db` / `.sl3` are not binary extensions.
	if (isSqlitePreviewMarker(content)) return false;
	return !isBinaryExtension(filename) && !isBinaryContent(content);
}

// ─── Formatting ───────────────────────────────────────────────────────────────

/** Format ISO date/time for display */
export const formatDateTime = (isoString: string): string => {
	const date = new Date(isoString);
	return date.toLocaleString(undefined, {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
	});
};

// ─── Markdown Helpers ─────────────────────────────────────────────────────────

/** Count markdown task checkboxes (- [ ] and - [x]), skipping code fences */
export const countMarkdownTasks = (content: string): { open: number; closed: number } => {
	const lines = content.split('\n');
	let inCodeFence = false;
	let open = 0;
	let closed = 0;

	for (const line of lines) {
		if (/^ {0,3}(`{3,}|~{3,})/.test(line)) {
			inCodeFence = !inCodeFence;
			continue;
		}
		if (inCodeFence) continue;

		if (/^[\s]*[-*]\s*\[\s*\]/.test(line)) open++;
		if (/^[\s]*[-*]\s*\[[xX]\]/.test(line)) closed++;
	}

	return { open, closed };
};

/**
 * Re-exported from the shared TOC library, which owns heading extraction now
 * that Director's Notes builds a jump list too. Kept here so existing File
 * Preview imports keep resolving.
 */
export { extractHeadings } from '../Toc';

/**
 * Re-exported from the shared markdown-task helper, which main extracted so the
 * chat renderer's clickable checkboxes and the File Preview toggle share one
 * implementation. Kept here so existing File Preview imports keep resolving.
 */
export { toggleTaskCheckboxAtLine } from '../../utils/markdownTasks';
export type { TaskToggleResult } from '../../utils/markdownTasks';

/**
 * The project root a previewed file sits under, from its absolute path and
 * `cwd` (its folder relative to that root, as `useFilePreviewHandlers` derives
 * it). That `cwd` is `''` both for a file at the root and for one outside the
 * project, so for an empty `cwd` the file tree decides: when the tree lists the
 * file's own name at its top level, the file's folder is the root.
 */
export const deriveProjectRoot = (
	filePath: string,
	cwd?: string,
	indices?: FileTreeIndices | null
): string | undefined => {
	if (!filePath) return undefined;
	const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
	const name = filePath.slice(slash + 1);
	if (!cwd) {
		return slash > 0 && indices?.allPaths.has(name) ? filePath.slice(0, slash) : undefined;
	}
	const tail = `/${cwd}/${name}`;
	const posixPath = filePath.replace(/\\/g, '/');
	if (posixPath.endsWith(tail)) return filePath.slice(0, -tail.length);
	const cwdIndex = posixPath.indexOf(`/${cwd}/`);
	if (cwdIndex !== -1) return filePath.substring(0, cwdIndex);
	const segmentIndex = posixPath.indexOf(`/${cwd.split('/')[0]}/`);
	return segmentIndex !== -1 ? filePath.substring(0, segmentIndex) : undefined;
};
