import { describe, it, expect } from 'vitest';
import {
	getLanguageFromFilename,
	isBinaryContent,
	isBinaryExtension,
	formatDateTime,
	countMarkdownTasks,
	extractHeadings,
	deriveProjectRoot,
	isCodeFile,
	LARGE_FILE_TOKEN_SKIP_THRESHOLD,
	LARGE_FILE_PREVIEW_LIMIT,
	pickPreviewTier,
	countLines,
	scanLineStats,
	FAST_TIER_BYTES,
	FAST_TIER_LINES,
	CODE_FAST_TIER_BYTES,
	CODE_FAST_TIER_LINES,
	GIANT_TIER_BYTES,
	GIANT_TIER_LINES,
	LINE_LENGTH_GIANT_THRESHOLD,
	canScaleFontForView,
	isGistPublishableFile,
	resolvePreviewScroller,
	PREVIEW_SCROLLER_ATTR,
	imageCache,
	type FontScaleTargetView,
} from '../../../../renderer/components/FilePreview/filePreviewUtils';
import { buildParquetPreviewMarker } from '../../../../shared/parquet/preview';
import { buildSqlitePreviewMarker } from '../../../../shared/sqlite/preview';

describe('filePreviewUtils', () => {
	describe('imageCache', () => {
		it('skips storing maestro-media:// URLs while still caching base64 data URLs', () => {
			imageCache.clear();
			imageCache.set('/tmp/a.png', {
				dataUrl: 'maestro-media://stream/tok3n/2f746d702f612e706e67',
				loadedAt: Date.now(),
			});
			expect(imageCache.has('/tmp/a.png')).toBe(false);

			imageCache.set('/tmp/b.svg', {
				dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
				loadedAt: Date.now(),
			});
			expect(imageCache.has('/tmp/b.svg')).toBe(true);
			imageCache.clear();
		});
	});

	describe('getLanguageFromFilename', () => {
		it('returns typescript for .ts files', () => {
			expect(getLanguageFromFilename('index.ts')).toBe('typescript');
		});

		it('returns tsx for .tsx files', () => {
			expect(getLanguageFromFilename('App.tsx')).toBe('tsx');
		});

		it('returns javascript for .js files', () => {
			expect(getLanguageFromFilename('main.js')).toBe('javascript');
		});

		// ESM/CJS variants are ordinary JS and TS. They used to fall through to
		// 'text', which silently disabled syntax highlighting on every
		// `.mjs` script and `.cjs` config in the tree.
		it('returns javascript for .mjs and .cjs files', () => {
			expect(getLanguageFromFilename('script.mjs')).toBe('javascript');
			expect(getLanguageFromFilename('tailwind.config.cjs')).toBe('javascript');
		});

		it('returns typescript for .mts and .cts files', () => {
			expect(getLanguageFromFilename('mod.mts')).toBe('typescript');
			expect(getLanguageFromFilename('mod.cts')).toBe('typescript');
		});

		it('returns markdown for .md files', () => {
			expect(getLanguageFromFilename('README.md')).toBe('markdown');
		});

		it('returns python for .py files', () => {
			expect(getLanguageFromFilename('script.py')).toBe('python');
		});

		it('returns yaml for .yml files', () => {
			expect(getLanguageFromFilename('config.yml')).toBe('yaml');
		});

		it('returns csv for .csv files', () => {
			expect(getLanguageFromFilename('data.csv')).toBe('csv');
		});

		it('returns jsonl for .jsonl files', () => {
			expect(getLanguageFromFilename('data.jsonl')).toBe('jsonl');
		});

		it('returns jsonl for .ndjson files', () => {
			expect(getLanguageFromFilename('stream.ndjson')).toBe('jsonl');
		});

		it('returns text for unknown extensions', () => {
			expect(getLanguageFromFilename('file.xyz')).toBe('text');
		});

		it('returns text for files with no extension', () => {
			expect(getLanguageFromFilename('Makefile')).toBe('text');
		});
	});

	describe('isBinaryContent', () => {
		it('detects null bytes as binary', () => {
			expect(isBinaryContent('hello\0world')).toBe(true);
		});

		it('returns false for normal text', () => {
			expect(isBinaryContent('Hello, world!\nThis is text.')).toBe(false);
		});

		it('returns false for empty content', () => {
			expect(isBinaryContent('')).toBe(false);
		});

		it('allows common whitespace (tab, newline, carriage return)', () => {
			expect(isBinaryContent('hello\tworld\r\n')).toBe(false);
		});

		it('detects high non-printable ratio as binary', () => {
			// Create content with >10% non-printable characters
			const binary = String.fromCharCode(1).repeat(20) + 'a'.repeat(80);
			expect(isBinaryContent(binary)).toBe(true);
		});

		it('allows low non-printable ratio as text', () => {
			// Less than 10% non-printable
			const almostText = String.fromCharCode(1).repeat(5) + 'a'.repeat(100);
			expect(isBinaryContent(almostText)).toBe(false);
		});
	});

	describe('isBinaryExtension', () => {
		it('returns true for image-related extensions', () => {
			expect(isBinaryExtension('icon.icns')).toBe(true);
			expect(isBinaryExtension('assets.car')).toBe(true);
		});

		it('returns true for compiled files', () => {
			expect(isBinaryExtension('module.o')).toBe(true);
			expect(isBinaryExtension('lib.so')).toBe(true);
			expect(isBinaryExtension('Main.class')).toBe(true);
			expect(isBinaryExtension('module.wasm')).toBe(true);
		});

		it('returns true for archives', () => {
			expect(isBinaryExtension('archive.zip')).toBe(true);
			expect(isBinaryExtension('backup.tar')).toBe(true);
			expect(isBinaryExtension('data.gz')).toBe(true);
		});

		it('returns true for fonts', () => {
			expect(isBinaryExtension('font.ttf')).toBe(true);
			expect(isBinaryExtension('font.woff2')).toBe(true);
		});

		it('leaves parquet out, because parquet has a viewer of its own', () => {
			// Parquet IS a binary format, so adding these here looks like an
			// obvious tidy-up. It is not: a parquet tab holds a handoff marker
			// and renders as a filterable grid, and classifying it binary swaps
			// that grid for an "Open in Default App" card.
			//
			// FilePreview also guards on the marker itself, so this absence is
			// not the only thing holding the viewer up - but the two together
			// are why the grid survives an edit to either one.
			expect(isBinaryExtension('events.parquet')).toBe(false);
			expect(isBinaryExtension('events.parq')).toBe(false);
			expect(isBinaryExtension('events.pq')).toBe(false);
		});

		it('still treats database extensions as binary - only a proven SQLite marker reaches the viewer', () => {
			// A `.db` that fails the header sniff (Berkeley DB, LevelDB) keeps its
			// raw content and must stay on the binary card. Real SQLite arrives as a
			// marker, which FilePreview routes to the viewer ahead of this check.
			expect(isBinaryExtension('app.db')).toBe(true);
			expect(isBinaryExtension('app.sqlite')).toBe(true);
			expect(isBinaryExtension('app.sqlite3')).toBe(true);
		});

		it('returns false for text files', () => {
			expect(isBinaryExtension('index.ts')).toBe(false);
			expect(isBinaryExtension('README.md')).toBe(false);
			expect(isBinaryExtension('styles.css')).toBe(false);
		});

		it('returns false for files with no extension', () => {
			expect(isBinaryExtension('Makefile')).toBe(false);
		});

		it('is case-insensitive', () => {
			expect(isBinaryExtension('file.ZIP')).toBe(true);
		});
	});

	describe('formatDateTime', () => {
		it('formats an ISO date string', () => {
			const result = formatDateTime('2024-01-15T10:30:00Z');
			expect(result).toBeTruthy();
			expect(typeof result).toBe('string');
			// The exact format depends on locale, but it should contain the year
			expect(result).toContain('2024');
		});
	});

	describe('countMarkdownTasks', () => {
		it('counts open and closed tasks', () => {
			const content = `
- [ ] Todo 1
- [x] Done 1
- [ ] Todo 2
- [X] Done 2
			`;
			const result = countMarkdownTasks(content);
			expect(result.open).toBe(2);
			expect(result.closed).toBe(2);
		});

		it('returns 0 for no tasks', () => {
			const result = countMarkdownTasks('Just plain text');
			expect(result.open).toBe(0);
			expect(result.closed).toBe(0);
		});

		it('handles asterisk-style tasks', () => {
			const content = '* [ ] open\n* [x] closed';
			const result = countMarkdownTasks(content);
			expect(result.open).toBe(1);
			expect(result.closed).toBe(1);
		});

		it('handles indented tasks', () => {
			const content = '  - [ ] indented open\n  - [x] indented closed';
			const result = countMarkdownTasks(content);
			expect(result.open).toBe(1);
			expect(result.closed).toBe(1);
		});

		it('ignores tasks inside backtick code fences', () => {
			const content = '- [ ] real\n```\n- [ ] fake\n- [x] also fake\n```\n- [x] also real';
			const result = countMarkdownTasks(content);
			expect(result.open).toBe(1);
			expect(result.closed).toBe(1);
		});

		it('ignores tasks inside tilde code fences', () => {
			const content = '~~~\n- [ ] inside fence\n~~~\n- [ ] outside';
			const result = countMarkdownTasks(content);
			expect(result.open).toBe(1);
			expect(result.closed).toBe(0);
		});
	});

	describe('extractHeadings', () => {
		it('extracts ATX-style headings', () => {
			const content = '# H1\n## H2\n### H3';
			const result = extractHeadings(content);
			expect(result).toHaveLength(3);
			expect(result[0]).toEqual({ level: 1, text: 'H1', slug: 'h1' });
			expect(result[1]).toEqual({ level: 2, text: 'H2', slug: 'h2' });
			expect(result[2]).toEqual({ level: 3, text: 'H3', slug: 'h3' });
		});

		it('ignores headings inside code fences', () => {
			const content = '# Real\n```\n# Not a heading\n```\n## Also real';
			const result = extractHeadings(content);
			expect(result).toHaveLength(2);
			expect(result[0].text).toBe('Real');
			expect(result[1].text).toBe('Also real');
		});

		it('handles tilde code fences', () => {
			const content = '# Before\n~~~\n# Inside\n~~~\n# After';
			const result = extractHeadings(content);
			expect(result).toHaveLength(2);
		});

		it('returns empty array for no headings', () => {
			expect(extractHeadings('Just text')).toHaveLength(0);
		});

		it('generates unique slugs for duplicate headings', () => {
			const content = '# Title\n# Title\n# Title';
			const result = extractHeadings(content);
			expect(result).toHaveLength(3);
			expect(result[0].slug).toBe('title');
			expect(result[1].slug).toBe('title-1');
			expect(result[2].slug).toBe('title-2');
		});
	});

	describe('deriveProjectRoot', () => {
		it('strips the cwd and file name from the end of the path', () => {
			expect(deriveProjectRoot('/vault/Body/note.md', 'Body')).toBe('/vault');
			expect(deriveProjectRoot('/x/Body/vault/Body/note.md', 'Body')).toBe('/x/Body/vault');
		});

		it('handles a nested cwd', () => {
			expect(deriveProjectRoot('/vault/a/b/note.md', 'a/b')).toBe('/vault');
		});

		it('uses the file tree to tell a root-level file from one outside the project', () => {
			const indices = { allPaths: new Set(['note.md']), filenameIndex: new Map() };
			expect(deriveProjectRoot('/vault/note.md', '', indices)).toBe('/vault');
			expect(deriveProjectRoot('/elsewhere/other.md', '', indices)).toBeUndefined();
			expect(deriveProjectRoot('/vault/note.md', undefined)).toBeUndefined();
		});
	});

	describe('constants', () => {
		it('LARGE_FILE_TOKEN_SKIP_THRESHOLD is 1MB', () => {
			expect(LARGE_FILE_TOKEN_SKIP_THRESHOLD).toBe(1024 * 1024);
		});

		it('LARGE_FILE_PREVIEW_LIMIT is 100KB', () => {
			expect(LARGE_FILE_PREVIEW_LIMIT).toBe(100 * 1024);
		});
	});

	describe('countLines', () => {
		it('returns 0 for empty input', () => {
			expect(countLines('')).toBe(0);
		});

		it('returns 1 for a single line with no trailing newline', () => {
			expect(countLines('hello')).toBe(1);
		});

		it('counts newlines plus one', () => {
			expect(countLines('a\nb\nc')).toBe(3);
		});

		it('counts the trailing newline as an extra empty line', () => {
			expect(countLines('a\n')).toBe(2);
		});
	});

	describe('scanLineStats', () => {
		it('returns zero counts for empty input', () => {
			expect(scanLineStats('')).toEqual({ lines: 0, maxLineLength: 0 });
		});

		it('reports a single line with no newline', () => {
			expect(scanLineStats('hello')).toEqual({ lines: 1, maxLineLength: 5 });
		});

		it('tracks the longest line across the document', () => {
			expect(scanLineStats('aa\nbbbb\ncc')).toEqual({ lines: 3, maxLineLength: 4 });
		});

		it('handles a single pathologically long line', () => {
			const huge = 'A'.repeat(500_000);
			expect(scanLineStats(huge)).toEqual({ lines: 1, maxLineLength: 500_000 });
		});

		it('handles many short lines with one long line at the end', () => {
			const content = 'a\n'.repeat(10) + 'A'.repeat(50_000);
			const stats = scanLineStats(content);
			expect(stats.lines).toBe(11);
			expect(stats.maxLineLength).toBe(50_000);
		});

		it('treats a trailing newline as the start of an empty line', () => {
			expect(scanLineStats('hello\n')).toEqual({ lines: 2, maxLineLength: 5 });
		});

		it('returns the same line count that countLines would', () => {
			const samples = ['', 'a', 'a\nb', 'a\n', 'a\n\nb\n'];
			for (const s of samples) {
				expect(scanLineStats(s).lines).toBe(countLines(s));
			}
		});
	});

	describe('pickPreviewTier', () => {
		it('returns rich for small files', () => {
			expect(pickPreviewTier(1024, 50)).toBe('rich');
			expect(pickPreviewTier(FAST_TIER_BYTES, FAST_TIER_LINES)).toBe('rich');
		});

		it('escalates to fast when bytes exceed FAST_TIER_BYTES', () => {
			expect(pickPreviewTier(FAST_TIER_BYTES + 1, 100)).toBe('fast');
		});

		it('escalates to fast when lines exceed FAST_TIER_LINES even if bytes are small', () => {
			expect(pickPreviewTier(1024, FAST_TIER_LINES + 1)).toBe('fast');
		});

		it('escalates to giant when bytes exceed GIANT_TIER_BYTES', () => {
			expect(pickPreviewTier(GIANT_TIER_BYTES + 1, 100)).toBe('giant');
		});

		it('escalates to giant when lines exceed GIANT_TIER_LINES', () => {
			expect(pickPreviewTier(1024, GIANT_TIER_LINES + 1)).toBe('giant');
		});

		it('keeps the user-reported 300k-line markdown case in Fast (rendered) tier', () => {
			// 300k lines × ~20 bytes ≈ 6MB - under the 8MB / 500k-line giant
			// threshold so rendered markdown still wins. Truly enormous files
			// (>8MB or >500k lines) fall through to Giant for source view.
			expect(pickPreviewTier(6 * 1024 * 1024, 300_000)).toBe('fast');
		});

		it('routes truly enormous files to Giant', () => {
			expect(pickPreviewTier(20 * 1024 * 1024, 1_000_000)).toBe('giant');
		});

		describe('pathologically long lines', () => {
			it('escalates to Giant when maxLineLength exceeds the threshold', () => {
				// File would otherwise be Rich (small bytes, few lines) but a
				// single huge line freezes Fast tier's pre-rendered DOM.
				expect(pickPreviewTier(500_000, 1, LINE_LENGTH_GIANT_THRESHOLD + 1)).toBe('giant');
			});

			it('does not escalate when maxLineLength equals the threshold (boundary is exclusive)', () => {
				// File is 500 KB (over Rich's 256 KB threshold) → Fast tier.
				// Long-line escalation is strictly `>` threshold so equality
				// does not push it to Giant.
				expect(pickPreviewTier(500_000, 1, LINE_LENGTH_GIANT_THRESHOLD)).toBe('fast');
			});

			it('defaults maxLineLength to 0 when omitted (back-compat)', () => {
				expect(pickPreviewTier(1024, 50)).toBe('rich');
			});

			it('long-line signal does not downgrade tiers (Giant stays Giant)', () => {
				expect(pickPreviewTier(20 * 1024 * 1024, 1_000_000, 5_000)).toBe('giant');
			});

			it('does not escalate markdown to Giant on a long line (renders instead of showing source)', () => {
				// A small markdown note with one pathologically long prose line
				// (e.g. a pasted transcript) stays renderable: markdown wraps in
				// HTML, so the long-line jump is skipped and it lands in Rich.
				expect(pickPreviewTier(1024, 50, LINE_LENGTH_GIANT_THRESHOLD + 1, true)).toBe('rich');
			});

			it('still honors byte/line Giant thresholds for markdown', () => {
				// The carve-out only drops the long-line signal; genuinely huge
				// markdown (over 8MB / 500k lines) still falls through to Giant.
				expect(pickPreviewTier(GIANT_TIER_BYTES + 1, 100, 5_000, true)).toBe('giant');
			});

			it('markdown with a long line over Fast byte threshold lands in Fast (still rendered)', () => {
				// Over 256 KB but under Giant byte/line limits: markdown skips the
				// long-line escalation and renders via Fast tier, not Giant source.
				expect(pickPreviewTier(500_000, 1, LINE_LENGTH_GIANT_THRESHOLD + 1, true)).toBe('fast');
			});
		});

		describe('code-specific fast tier thresholds', () => {
			it('routes a 205 KB TypeScript file to fast when isCode is true', () => {
				expect(pickPreviewTier(205 * 1024, 5_000, 120, { isCode: true })).toBe('fast');
				expect(pickPreviewTier(205 * 1024, 500, 120, { isCode: true })).toBe('fast');
			});

			it('keeps a 40 KB code file under 1,200 lines in rich tier', () => {
				expect(pickPreviewTier(40 * 1024, 800, 120, { isCode: true })).toBe('rich');
				expect(
					pickPreviewTier(CODE_FAST_TIER_BYTES, CODE_FAST_TIER_LINES, 120, { isCode: true })
				).toBe('rich');
			});

			it('escalates code files exceeding CODE_FAST_TIER_BYTES or CODE_FAST_TIER_LINES to fast', () => {
				expect(pickPreviewTier(CODE_FAST_TIER_BYTES + 1, 100, 80, { isCode: true })).toBe('fast');
				expect(pickPreviewTier(10_000, CODE_FAST_TIER_LINES + 1, 80, { isCode: true })).toBe(
					'fast'
				);
			});

			it('supports positional 5th argument options for backward compatibility', () => {
				expect(pickPreviewTier(60 * 1024, 400, 80, false, { isCode: true })).toBe('fast');
				expect(pickPreviewTier(60 * 1024, 400, 80, false, { isCode: false })).toBe('rich');
			});

			it('preserves markdown thresholds (256 KB / 5,000 lines) even when isMarkdown is true', () => {
				expect(pickPreviewTier(205 * 1024, 2_000, 120, { isMarkdown: true })).toBe('rich');
				expect(pickPreviewTier(205 * 1024, 2_000, 120, { isMarkdown: true, isCode: true })).toBe(
					'rich'
				);
			});

			it('long-line giant escalation still wins over code fast tier', () => {
				expect(
					pickPreviewTier(20 * 1024, 1, LINE_LENGTH_GIANT_THRESHOLD + 10_000, { isCode: true })
				).toBe('giant');
				expect(pickPreviewTier(GIANT_TIER_BYTES + 1, 100, 80, { isCode: true })).toBe('giant');
				expect(pickPreviewTier(1024, GIANT_TIER_LINES + 1, 80, { isCode: true })).toBe('giant');
			});
		});
	});

	describe('preview tier threshold values', () => {
		it('FAST_TIER_BYTES is 256KB', () => {
			expect(FAST_TIER_BYTES).toBe(256 * 1024);
		});

		it('FAST_TIER_LINES is 5,000', () => {
			expect(FAST_TIER_LINES).toBe(5_000);
		});

		it('CODE_FAST_TIER_BYTES is 48KB and CODE_FAST_TIER_LINES is 1,200', () => {
			expect(CODE_FAST_TIER_BYTES).toBe(48 * 1024);
			expect(CODE_FAST_TIER_LINES).toBe(1_200);
			expect(CODE_FAST_TIER_BYTES).toBeLessThan(FAST_TIER_BYTES);
			expect(CODE_FAST_TIER_LINES).toBeLessThan(FAST_TIER_LINES);
		});

		it('GIANT_TIER_BYTES is 8MB', () => {
			expect(GIANT_TIER_BYTES).toBe(8 * 1024 * 1024);
		});

		it('GIANT_TIER_LINES is 500,000', () => {
			expect(GIANT_TIER_LINES).toBe(500_000);
		});

		it('fast threshold is below giant threshold', () => {
			expect(FAST_TIER_BYTES).toBeLessThan(GIANT_TIER_BYTES);
			expect(FAST_TIER_LINES).toBeLessThan(GIANT_TIER_LINES);
		});
	});

	describe('isCodeFile', () => {
		it('returns true for source-code languages', () => {
			for (const lang of ['typescript', 'tsx', 'python', 'rust', 'go', 'json', 'yaml']) {
				expect(isCodeFile(lang)).toBe(true);
			}
		});

		it('returns false for plain text', () => {
			expect(isCodeFile('text')).toBe(false);
		});

		it('returns false for markdown (handled by its own Fast tier)', () => {
			expect(isCodeFile('markdown')).toBe(false);
		});

		it('returns true for any other non-empty language identifier', () => {
			expect(isCodeFile('whatever')).toBe(true);
		});
	});

	describe('resolvePreviewScroller', () => {
		it('returns null when there is no content column', () => {
			expect(resolvePreviewScroller(null)).toBeNull();
		});

		it('falls back to the content column when no view owns a scroller', () => {
			const content = document.createElement('div');
			content.appendChild(document.createElement('pre'));
			expect(resolvePreviewScroller(content)).toBe(content);
		});

		it("returns a table view's own tagged scroller", () => {
			const content = document.createElement('div');
			const pane = document.createElement('div');
			const scroller = document.createElement('div');
			scroller.setAttribute(PREVIEW_SCROLLER_ATTR, 'true');
			pane.appendChild(scroller);
			content.appendChild(pane);
			expect(resolvePreviewScroller(content)).toBe(scroller);
		});
	});

	describe('canScaleFontForView', () => {
		const view = (overrides: Partial<FontScaleTargetView> = {}): FontScaleTargetView => ({
			isEditing: false,
			isEditableText: true,
			isImage: false,
			isBinary: false,
			isMermaid: false,
			isCsv: false,
			isDataViewer: false,
			isJsonlView: false,
			isRenderedHtml: false,
			...overrides,
		});

		it('offers the zoom for ordinary markdown / text / code previews', () => {
			expect(canScaleFontForView(view())).toBe(true);
		});

		it('offers the zoom in the edit pane whatever the file type', () => {
			expect(canScaleFontForView(view({ isEditing: true }))).toBe(true);
		});

		// Images and binaries never enter edit mode; if the flag ever survives a
		// navigation, the control must not claim it can zoom them.
		it('withholds the zoom when the edit pane cannot open', () => {
			expect(canScaleFontForView(view({ isEditing: true, isEditableText: false }))).toBe(false);
		});

		it('withholds the zoom from views it cannot move', () => {
			for (const key of [
				'isImage',
				'isBinary',
				'isMermaid',
				'isCsv',
				'isDataViewer',
				'isJsonlView',
				'isRenderedHtml',
			] as const) {
				expect(canScaleFontForView(view({ [key]: true }))).toBe(false);
			}
		});

		// HTML shown as source is just text - only the rendered iframe opts out.
		it('offers the zoom for HTML source, not the rendered iframe', () => {
			expect(canScaleFontForView(view({ isRenderedHtml: false }))).toBe(true);
			expect(canScaleFontForView(view({ isRenderedHtml: true }))).toBe(false);
		});
	});

	describe('isGistPublishableFile', () => {
		it('accepts plain text, prose, and code', () => {
			expect(isGistPublishableFile('notes.txt', 'just some notes')).toBe(true);
			expect(isGistPublishableFile('README.md', '# Title')).toBe(true);
			expect(isGistPublishableFile('index.ts', 'export const a = 1;')).toBe(true);
			expect(isGistPublishableFile('Makefile', 'all:\n\techo hi')).toBe(true);
		});

		// A gist body is text. Everything below would publish garbage or nothing.
		it('rejects images', () => {
			expect(isGistPublishableFile('shot.png', 'anything')).toBe(false);
			expect(isGistPublishableFile('logo.svg', '<svg></svg>')).toBe(false);
		});

		it('rejects binaries by extension and by content', () => {
			expect(isGistPublishableFile('app.wasm', 'text-looking')).toBe(false);
			expect(isGistPublishableFile('mystery', 'abc\u0000def')).toBe(false);
		});

		it('rejects the parquet marker, which holds a path rather than the file', () => {
			expect(
				isGistPublishableFile('data.parquet', buildParquetPreviewMarker('/tmp/data.parquet'))
			).toBe(false);
		});

		it('rejects the SQLite marker, including on extensions not listed as binary', () => {
			expect(isGistPublishableFile('app.db', buildSqlitePreviewMarker('/tmp/app.db'))).toBe(false);
			expect(isGistPublishableFile('app.sl3', buildSqlitePreviewMarker('/tmp/app.sl3'))).toBe(
				false
			);
		});

		it('rejects an empty file, which would publish a blank gist', () => {
			expect(isGistPublishableFile('empty.txt', '')).toBe(false);
			expect(isGistPublishableFile('blank.txt', '   \n\t ')).toBe(false);
		});
	});
});
