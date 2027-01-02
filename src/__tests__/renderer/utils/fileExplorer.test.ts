import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { logger } from '../../../renderer/utils/logger';
import {
	shouldOpenExternally,
	loadFileTree as loadFileTreeRaw,
	getAllFolderPaths,
	flattenTree,
	compareFileTrees,
	shareUnchangedNodes,
	buildTreeFromPaths,
	spliceMaestroIntoTree,
	loadFileTreeRemoteBatched,
	findTreeNode,
	isDepthCappedFolder,
	MAX_REMOTE_DEEP_FOLDER_LISTINGS,
	FileTreeAbortError,
	FileTreeNode,
} from '../../../renderer/utils/fileExplorer';
import {
	ALWAYS_VISIBLE_MAX_ENTRIES,
	matchGlobPattern,
	shouldIgnore,
} from '../../../shared/globUtils';

/**
 * Test helper: calls loadFileTree and unwraps the `.tree` field so existing
 * assertions that treat the result as a FileTreeNode[] continue to work.
 * Truncation behavior is covered by dedicated tests that use `loadFileTreeRaw`.
 */
const loadFileTree = async (...args: Parameters<typeof loadFileTreeRaw>): Promise<FileTreeNode[]> =>
	(await loadFileTreeRaw(...args)).tree;

describe('fileExplorer utils', () => {
	// ============================================================================
	// shouldOpenExternally
	// ============================================================================
	describe('shouldOpenExternally', () => {
		describe('document files', () => {
			it('returns true for PDF files', () => {
				expect(shouldOpenExternally('report.pdf')).toBe(true);
				expect(shouldOpenExternally('document.PDF')).toBe(true);
			});

			it('returns true for Word documents', () => {
				expect(shouldOpenExternally('document.doc')).toBe(true);
				expect(shouldOpenExternally('document.docx')).toBe(true);
			});

			it('returns true for Excel spreadsheets', () => {
				expect(shouldOpenExternally('data.xls')).toBe(true);
				expect(shouldOpenExternally('data.xlsx')).toBe(true);
			});

			it('returns true for PowerPoint presentations', () => {
				expect(shouldOpenExternally('slides.ppt')).toBe(true);
				expect(shouldOpenExternally('slides.pptx')).toBe(true);
			});
		});

		describe('archive files', () => {
			it('returns true for zip files', () => {
				expect(shouldOpenExternally('archive.zip')).toBe(true);
			});

			it('returns true for tar files', () => {
				expect(shouldOpenExternally('archive.tar')).toBe(true);
			});

			it('returns true for gz files', () => {
				expect(shouldOpenExternally('archive.gz')).toBe(true);
			});

			it('returns true for rar files', () => {
				expect(shouldOpenExternally('archive.rar')).toBe(true);
			});

			it('returns true for 7z files', () => {
				expect(shouldOpenExternally('archive.7z')).toBe(true);
			});
		});

		describe('executable/installer files', () => {
			it('returns true for exe files', () => {
				expect(shouldOpenExternally('installer.exe')).toBe(true);
			});

			it('returns true for dmg files', () => {
				expect(shouldOpenExternally('installer.dmg')).toBe(true);
			});

			it('returns true for app files', () => {
				expect(shouldOpenExternally('MyApp.app')).toBe(true);
			});

			it('returns true for deb files', () => {
				expect(shouldOpenExternally('package.deb')).toBe(true);
			});

			it('returns true for rpm files', () => {
				expect(shouldOpenExternally('package.rpm')).toBe(true);
			});
		});

		describe('media files', () => {
			// Maestro plays these itself, so returning true here would send the
			// double-click into the "open externally?" modal and the built-in player
			// would be unreachable.
			it('returns false for video Maestro can play', () => {
				expect(shouldOpenExternally('video.mp4')).toBe(false);
				expect(shouldOpenExternally('video.mov')).toBe(false);
				expect(shouldOpenExternally('video.webm')).toBe(false);
				expect(shouldOpenExternally('video.m4v')).toBe(false);
			});

			it('returns false for audio Maestro can play', () => {
				expect(shouldOpenExternally('audio.mp3')).toBe(false);
				expect(shouldOpenExternally('audio.wav')).toBe(false);
				expect(shouldOpenExternally('audio.flac')).toBe(false);
				expect(shouldOpenExternally('audio.m4a')).toBe(false);
				expect(shouldOpenExternally('audio.MP3')).toBe(false);
			});

			it('still returns true for containers Chromium cannot decode', () => {
				// No internal player can help with these, so the system app is right.
				expect(shouldOpenExternally('video.avi')).toBe(true);
				expect(shouldOpenExternally('video.mkv')).toBe(true);
				expect(shouldOpenExternally('video.wmv')).toBe(true);
				expect(shouldOpenExternally('video.flv')).toBe(true);
				expect(shouldOpenExternally('audio.wma')).toBe(true);
			});
		});

		describe('image files (previewable inline)', () => {
			it('returns false for PNG files (previewable)', () => {
				expect(shouldOpenExternally('image.png')).toBe(false);
				expect(shouldOpenExternally('screenshot.PNG')).toBe(false);
			});

			it('returns false for SVG files (previewable)', () => {
				expect(shouldOpenExternally('icon.svg')).toBe(false);
				expect(shouldOpenExternally('logo.SVG')).toBe(false);
			});

			it('returns false for JPEG files (previewable)', () => {
				expect(shouldOpenExternally('photo.jpg')).toBe(false);
				expect(shouldOpenExternally('photo.jpeg')).toBe(false);
				expect(shouldOpenExternally('photo.JPEG')).toBe(false);
			});

			it('returns false for other previewable image formats', () => {
				expect(shouldOpenExternally('image.gif')).toBe(false);
				expect(shouldOpenExternally('image.webp')).toBe(false);
				expect(shouldOpenExternally('image.bmp')).toBe(false);
				expect(shouldOpenExternally('favicon.ico')).toBe(false);
			});

			it('returns true for non-previewable image formats', () => {
				expect(shouldOpenExternally('photo.tiff')).toBe(true);
				expect(shouldOpenExternally('photo.tif')).toBe(true);
				expect(shouldOpenExternally('photo.heic')).toBe(true);
				expect(shouldOpenExternally('photo.heif')).toBe(true);
			});
		});

		describe('code and text files', () => {
			it('returns false for TypeScript files', () => {
				expect(shouldOpenExternally('app.ts')).toBe(false);
				expect(shouldOpenExternally('app.tsx')).toBe(false);
			});

			it('returns false for JavaScript files', () => {
				expect(shouldOpenExternally('app.js')).toBe(false);
				expect(shouldOpenExternally('app.jsx')).toBe(false);
			});

			it('returns false for markdown files', () => {
				expect(shouldOpenExternally('README.md')).toBe(false);
			});

			it('returns false for text files', () => {
				expect(shouldOpenExternally('notes.txt')).toBe(false);
			});

			it('returns false for JSON files', () => {
				expect(shouldOpenExternally('package.json')).toBe(false);
			});

			it('returns false for CSS files', () => {
				expect(shouldOpenExternally('styles.css')).toBe(false);
			});

			it('returns false for HTML files', () => {
				expect(shouldOpenExternally('index.html')).toBe(false);
			});
		});

		describe('edge cases', () => {
			it('returns false for files without extension', () => {
				expect(shouldOpenExternally('Makefile')).toBe(false);
				expect(shouldOpenExternally('Dockerfile')).toBe(false);
			});

			it('handles uppercase extensions', () => {
				expect(shouldOpenExternally('video.MKV')).toBe(true);
				expect(shouldOpenExternally('archive.ZIP')).toBe(true);
				expect(shouldOpenExternally('code.TS')).toBe(false);
			});

			it('handles filenames with multiple dots', () => {
				expect(shouldOpenExternally('archive.backup.zip')).toBe(true);
				expect(shouldOpenExternally('file.test.ts')).toBe(false);
				expect(shouldOpenExternally('report.2024.pdf')).toBe(true);
			});

			it('returns false for empty filename', () => {
				expect(shouldOpenExternally('')).toBe(false);
			});
		});
	});

	// ============================================================================
	// loadFileTree - local (delegates to the main-process walker)
	// ============================================================================
	describe('loadFileTree (local)', () => {
		beforeEach(() => {
			vi.clearAllMocks();
		});

		const scanResult = (tree: FileTreeNode[], extra?: Partial<Record<string, unknown>>) => ({
			tree,
			truncated: false,
			filesFound: tree.filter((n) => n.type === 'file').length,
			directoriesScanned: 1,
			...extra,
		});

		it('walks the tree in one round-trip instead of recursing with readDir', async () => {
			vi.mocked(window.maestro.fs.readDirTree).mockResolvedValueOnce(
				scanResult([
					{ name: 'src', type: 'folder', children: [{ name: 'index.ts', type: 'file' }] },
					{ name: 'README.md', type: 'file' },
				])
			);

			const result = await loadFileTree('/project');

			expect(window.maestro.fs.readDir).not.toHaveBeenCalled();
			expect(window.maestro.fs.readDirTree).toHaveBeenCalledTimes(1);
			expect(result).toHaveLength(2);
			expect(result[0].children![0].name).toBe('index.ts');
		});

		it('forwards depth, entry cap, and local ignore options', async () => {
			vi.mocked(window.maestro.fs.readDirTree).mockResolvedValueOnce(scanResult([]));

			await loadFileTree(
				'/project',
				7,
				0,
				undefined,
				undefined,
				{ ignorePatterns: ['.git'], honorGitignore: true },
				500
			);

			expect(window.maestro.fs.readDirTree).toHaveBeenCalledWith('/project', {
				maxDepth: 7,
				maxEntries: 500,
				ignorePatterns: ['.git'],
				honorGitignore: true,
			});
		});

		it('forwards the expanded folders so the walk reads them past the depth cap', async () => {
			vi.mocked(window.maestro.fs.readDirTree).mockResolvedValueOnce(scanResult([]));

			await loadFileTree('/project', 5, 0, undefined, undefined, { expandedPaths: ['a/b'] });

			expect(window.maestro.fs.readDirTree).toHaveBeenCalledWith(
				'/project',
				expect.objectContaining({ expandedPaths: ['a/b'] })
			);
		});

		it('sends an unlimited cap as undefined rather than Infinity', async () => {
			vi.mocked(window.maestro.fs.readDirTree).mockResolvedValueOnce(scanResult([]));

			await loadFileTree('/project');

			expect(window.maestro.fs.readDirTree).toHaveBeenCalledWith(
				'/project',
				expect.objectContaining({ maxEntries: undefined })
			);
		});

		it('passes the truncation flag, alwaysVisibleTruncatedOnly, and file count through', async () => {
			vi.mocked(window.maestro.fs.readDirTree).mockResolvedValueOnce({
				tree: [{ name: 'a.txt', type: 'file' }],
				truncated: true,
				alwaysVisibleTruncatedOnly: true,
				filesFound: 1,
				directoriesScanned: 1,
			});

			const result = await loadFileTreeRaw('/project', 5, 0, undefined, undefined, undefined, 1);

			expect(result.truncated).toBe(true);
			expect(result.alwaysVisibleTruncatedOnly).toBe(true);
			expect(result.filesFound).toBe(1);
		});

		it('forwards alwaysVisibleMaxEntries (including null for Load all) to readDirTree', async () => {
			vi.mocked(window.maestro.fs.readDirTree).mockResolvedValueOnce(scanResult([]));

			await loadFileTree(
				'/project',
				5,
				0,
				undefined,
				undefined,
				{ alwaysVisibleMaxEntries: null },
				Number.POSITIVE_INFINITY
			);

			expect(window.maestro.fs.readDirTree).toHaveBeenCalledWith(
				'/project',
				expect.objectContaining({
					maxEntries: undefined,
					alwaysVisibleMaxEntries: null,
				})
			);
		});

		it('reports scan totals to onProgress', async () => {
			vi.mocked(window.maestro.fs.readDirTree).mockResolvedValueOnce({
				tree: [],
				truncated: false,
				filesFound: 42,
				directoriesScanned: 7,
			});

			const onProgress = vi.fn();
			await loadFileTree('/project', 5, 0, undefined, onProgress);

			expect(onProgress).toHaveBeenCalledWith({
				directoriesScanned: 7,
				filesFound: 42,
				currentDirectory: '/project',
			});
		});

		it('throws FileTreeAbortError without scanning when already aborted', async () => {
			const controller = new AbortController();
			controller.abort();

			await expect(
				loadFileTree('/project', 5, 0, undefined, undefined, undefined, Infinity, controller.signal)
			).rejects.toBeInstanceOf(FileTreeAbortError);
			expect(window.maestro.fs.readDirTree).not.toHaveBeenCalled();
		});

		it('throws FileTreeAbortError when the load is cancelled mid-scan', async () => {
			const controller = new AbortController();
			vi.mocked(window.maestro.fs.readDirTree).mockImplementationOnce(async () => {
				controller.abort();
				return scanResult([{ name: 'a.txt', type: 'file' }]);
			});

			await expect(
				loadFileTree('/project', 5, 0, undefined, undefined, undefined, Infinity, controller.signal)
			).rejects.toBeInstanceOf(FileTreeAbortError);
		});

		it('propagates a failure from the walker', async () => {
			vi.mocked(window.maestro.fs.readDirTree).mockRejectedValueOnce(
				new Error('Permission denied')
			);

			await expect(loadFileTree('/restricted')).rejects.toThrow('Permission denied');
		});
	});

	// ============================================================================
	// loadFileTree - SSH (recursive per-directory walk)
	// ============================================================================
	describe('loadFileTree (SSH)', () => {
		/** SSH context with no ignore patterns - remote scans do not inherit the local defaults. */
		const SSH = { sshRemoteId: 'remote-1', remoteCwd: '/home/user' };

		beforeEach(() => {
			vi.clearAllMocks();
		});

		it('returns empty array when maxDepth is reached', async () => {
			const result = await loadFileTree('/some/path', 5, 5, SSH);
			expect(result).toEqual([]);
			expect(window.maestro.fs.readDir).not.toHaveBeenCalled();
		});

		it('loads files and folders from directory', async () => {
			vi.mocked(window.maestro.fs.readDir)
				.mockResolvedValueOnce([
					{ name: 'src', isFile: false, isDirectory: true },
					{ name: 'README.md', isFile: true, isDirectory: false },
					{ name: 'package.json', isFile: true, isDirectory: false },
				])
				.mockResolvedValue([]);

			const result = await loadFileTree('/project', 5, 0, SSH);

			expect(window.maestro.fs.readDir).toHaveBeenCalledWith('/project', 'remote-1');
			expect(result).toHaveLength(3);
			expect(result[0]).toEqual({ name: 'src', type: 'folder', children: [] });
			expect(result[1]).toEqual({ name: 'package.json', type: 'file' });
			expect(result[2]).toEqual({ name: 'README.md', type: 'file' });
		});

		it('includes hidden files and directories (starting with .)', async () => {
			vi.mocked(window.maestro.fs.readDir)
				.mockResolvedValueOnce([
					{ name: '.git', isFile: false, isDirectory: true },
					{ name: '.gitignore', isFile: true, isDirectory: false },
					{ name: '.env', isFile: true, isDirectory: false },
					{ name: 'src', isFile: false, isDirectory: true },
					{ name: 'README.md', isFile: true, isDirectory: false },
				])
				.mockResolvedValue([]);

			const result = await loadFileTree('/project', 5, 0, SSH);

			expect(result).toHaveLength(5);
			expect(result.find((n) => n.name === '.git')).toBeDefined();
			expect(result.find((n) => n.name === '.env')).toBeDefined();
		});

		it('applies the SSH ignore patterns', async () => {
			vi.mocked(window.maestro.fs.readDir)
				.mockResolvedValueOnce([
					{ name: 'node_modules', isFile: false, isDirectory: true },
					{ name: 'src', isFile: false, isDirectory: true },
				])
				.mockResolvedValue([]);

			const result = await loadFileTree('/project', 5, 0, {
				sshRemoteId: 'remote-1',
				ignorePatterns: ['node_modules'],
			});

			expect(result).toHaveLength(1);
			expect(result[0].name).toBe('src');
		});

		it('always shows .maestro even when it matches an ignore pattern', async () => {
			vi.mocked(window.maestro.fs.readDir)
				.mockResolvedValueOnce([
					{ name: '.maestro', isFile: false, isDirectory: true },
					{ name: '.env', isFile: true, isDirectory: false },
					{ name: 'src', isFile: false, isDirectory: true },
				])
				.mockResolvedValue([]);

			const result = await loadFileTree('/project', 10, 0, {
				sshRemoteId: 'remote-1',
				ignorePatterns: ['.*'],
			});

			expect(result.find((n) => n.name === '.maestro')).toBeDefined();
			expect(result.find((n) => n.name === '.env')).toBeUndefined();
			expect(result.find((n) => n.name === 'src')).toBeDefined();
		});

		it('does not apply localOptions to SSH contexts', async () => {
			vi.mocked(window.maestro.fs.readDir)
				.mockResolvedValueOnce([
					{ name: '.git', isFile: false, isDirectory: true },
					{ name: 'src', isFile: false, isDirectory: true },
				])
				.mockResolvedValue([]);

			const result = await loadFileTree(
				'/project',
				10,
				0,
				{ sshRemoteId: 'remote-1', ignorePatterns: ['build'] },
				undefined,
				{ ignorePatterns: ['.git'] }
			);

			// .git survives: SSH uses its own patterns, never the local ones.
			expect(result).toHaveLength(2);
			expect(result.find((n) => n.name === '.git')).toBeDefined();
		});

		it('sorts folders before files, then alphabetically', async () => {
			vi.mocked(window.maestro.fs.readDir)
				.mockResolvedValueOnce([
					{ name: 'zebra.txt', isFile: true, isDirectory: false },
					{ name: 'alpha', isFile: false, isDirectory: true },
					{ name: 'apple.js', isFile: true, isDirectory: false },
					{ name: 'beta', isFile: false, isDirectory: true },
				])
				.mockResolvedValue([]);

			const result = await loadFileTree('/project', 5, 0, SSH);

			expect(result.map((n) => n.name)).toEqual(['alpha', 'beta', 'apple.js', 'zebra.txt']);
		});

		it('recursively loads children of folders', async () => {
			vi.mocked(window.maestro.fs.readDir)
				.mockResolvedValueOnce([{ name: 'src', isFile: false, isDirectory: true }])
				.mockResolvedValueOnce([
					{ name: 'index.ts', isFile: true, isDirectory: false },
					{ name: 'components', isFile: false, isDirectory: true },
				])
				.mockResolvedValueOnce([{ name: 'App.tsx', isFile: true, isDirectory: false }]);

			const result = await loadFileTree('/project', 5, 0, SSH);

			expect(window.maestro.fs.readDir).toHaveBeenCalledTimes(3);
			expect(result[0].children![0].name).toBe('components');
			expect(result[0].children![0].children![0].name).toBe('App.tsx');
		});

		it('propagates a disconnected child read without logging or publishing an incomplete tree', async () => {
			const error = new Error(
				'Not submitted: reconnecting to the host. Your current work is retained.'
			);
			vi.mocked(window.maestro.fs.readDir)
				.mockResolvedValueOnce([{ name: 'src', isDirectory: true, isFile: false }])
				.mockRejectedValueOnce(error);
			const spy = vi.spyOn(logger, 'error').mockImplementation(() => {});
			await expect(loadFileTree('/project', 5, 0, SSH)).rejects.toBe(error);
			expect(spy).not.toHaveBeenCalled();
			spy.mockRestore();
		});

		it('propagates errors from readDir', async () => {
			vi.mocked(window.maestro.fs.readDir).mockRejectedValue(new Error('Permission denied'));

			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
			await expect(loadFileTree('/restricted', 5, 0, SSH)).rejects.toThrow('Permission denied');
			consoleSpy.mockRestore();
		});

		it('respects the maxDepth argument', async () => {
			vi.mocked(window.maestro.fs.readDir).mockResolvedValue([
				{ name: 'deep', isFile: false, isDirectory: true },
			]);

			await loadFileTree('/project', 5, 0, SSH);

			expect(window.maestro.fs.readDir).toHaveBeenCalledTimes(5);
		});

		it('handles entries that are neither file nor directory', async () => {
			vi.mocked(window.maestro.fs.readDir).mockResolvedValueOnce([
				{ name: 'regular.txt', isFile: true, isDirectory: false },
				{ name: 'broken-link', isFile: false, isDirectory: false },
			]);

			const result = await loadFileTree('/project', 5, 0, SSH);

			expect(result).toHaveLength(1);
			expect(result[0].name).toBe('regular.txt');
		});

		it('deduplicates entries returned by readDir', async () => {
			vi.mocked(window.maestro.fs.readDir).mockResolvedValueOnce([
				{ name: 'src', isFile: false, isDirectory: true },
				{ name: 'README.md', isFile: true, isDirectory: false },
				{ name: 'src', isFile: false, isDirectory: true },
				{ name: 'README.md', isFile: true, isDirectory: false },
			]);
			vi.mocked(window.maestro.fs.readDir).mockResolvedValue([]);

			const consoleSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
			const result = await loadFileTree('/project', 5, 0, SSH);
			expect(consoleSpy).toHaveBeenCalled();
			consoleSpy.mockRestore();

			expect(result).toHaveLength(2);
		});

		it('deduplicates NFD/NFC normalized entries', async () => {
			const nfcName = 'café'.normalize('NFC');
			const nfdName = 'café'.normalize('NFD');

			vi.mocked(window.maestro.fs.readDir).mockResolvedValueOnce([
				{ name: nfcName, isFile: true, isDirectory: false },
				{ name: nfdName, isFile: true, isDirectory: false },
			]);

			const consoleSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
			const result = await loadFileTree('/project', 5, 0, SSH);
			consoleSpy.mockRestore();

			expect(result).toHaveLength(1);
			expect(result[0].name.normalize('NFC')).toBe(nfcName);
		});

		describe('maxEntries cap', () => {
			it('reports truncated=false when scan stays under cap', async () => {
				vi.mocked(window.maestro.fs.readDir).mockResolvedValueOnce([
					{ name: 'a.txt', isFile: true, isDirectory: false },
					{ name: 'b.txt', isFile: true, isDirectory: false },
				]);

				const result = await loadFileTreeRaw('/project', 5, 0, SSH, undefined, undefined, 10);
				expect(result.truncated).toBe(false);
				expect(result.filesFound).toBe(2);
			});

			it('stops adding files and sets truncated=true when cap is hit', async () => {
				vi.mocked(window.maestro.fs.readDir).mockResolvedValueOnce([
					{ name: 'a.txt', isFile: true, isDirectory: false },
					{ name: 'b.txt', isFile: true, isDirectory: false },
					{ name: 'c.txt', isFile: true, isDirectory: false },
					{ name: 'd.txt', isFile: true, isDirectory: false },
					{ name: 'e.txt', isFile: true, isDirectory: false },
				]);

				const result = await loadFileTreeRaw('/project', 5, 0, SSH, undefined, undefined, 3);
				expect(result.truncated).toBe(true);
				expect(result.tree).toHaveLength(3);
			});

			it('skips recursion into sibling folders once cap is reached', async () => {
				vi.mocked(window.maestro.fs.readDir)
					.mockResolvedValueOnce([
						{ name: 'full', isFile: false, isDirectory: true },
						{ name: 'skipped', isFile: false, isDirectory: true },
					])
					.mockResolvedValueOnce([
						{ name: 'a.txt', isFile: true, isDirectory: false },
						{ name: 'b.txt', isFile: true, isDirectory: false },
						{ name: 'c.txt', isFile: true, isDirectory: false },
					]);

				const result = await loadFileTreeRaw('/project', 5, 0, SSH, undefined, undefined, 3);
				expect(result.truncated).toBe(true);
				expect(window.maestro.fs.readDir).toHaveBeenCalledTimes(2);
				expect(result.tree.find((n) => n.name === 'skipped')?.children).toEqual([]);
			});
		});

		describe('always-visible directory prioritization', () => {
			it('walks .maestro before sibling directories', async () => {
				vi.mocked(window.maestro.fs.readDir)
					.mockResolvedValueOnce([
						{ name: 'src', isFile: false, isDirectory: true },
						{ name: '.maestro', isFile: false, isDirectory: true },
					])
					.mockResolvedValue([]);

				await loadFileTreeRaw('/project', 5, 0, SSH);

				const calls = vi.mocked(window.maestro.fs.readDir).mock.calls;
				expect(calls[1][0]).toBe('/project/.maestro');
				expect(calls[2][0]).toBe('/project/src');
			});

			it('fully loads .maestro contents even when entry cap is exceeded', async () => {
				vi.mocked(window.maestro.fs.readDir)
					.mockResolvedValueOnce([
						{ name: '.maestro', isFile: false, isDirectory: true },
						{ name: 'a.txt', isFile: true, isDirectory: false },
						{ name: 'b.txt', isFile: true, isDirectory: false },
						{ name: 'c.txt', isFile: true, isDirectory: false },
					])
					.mockResolvedValueOnce([
						{ name: 'cue.yaml', isFile: true, isDirectory: false },
						{ name: 'p1.md', isFile: true, isDirectory: false },
						{ name: 'p2.md', isFile: true, isDirectory: false },
						{ name: 'p3.md', isFile: true, isDirectory: false },
					]);

				const result = await loadFileTreeRaw('/project', 5, 0, SSH, undefined, undefined, 2);

				expect(result.tree.find((n) => n.name === '.maestro')?.children).toHaveLength(4);
				expect(result.tree.filter((n) => n.type === 'file')).toHaveLength(2);
				expect(result.truncated).toBe(true);
			});

			it('does not let .maestro contents starve sibling directory budget', async () => {
				vi.mocked(window.maestro.fs.readDir)
					.mockResolvedValueOnce([
						{ name: '.maestro', isFile: false, isDirectory: true },
						{ name: 'src', isFile: false, isDirectory: true },
					])
					.mockResolvedValueOnce([
						{ name: 'a.md', isFile: true, isDirectory: false },
						{ name: 'b.md', isFile: true, isDirectory: false },
						{ name: 'c.md', isFile: true, isDirectory: false },
						{ name: 'd.md', isFile: true, isDirectory: false },
						{ name: 'e.md', isFile: true, isDirectory: false },
					])
					.mockResolvedValueOnce([
						{ name: 'index.ts', isFile: true, isDirectory: false },
						{ name: 'app.ts', isFile: true, isDirectory: false },
					]);

				const result = await loadFileTreeRaw('/project', 5, 0, SSH, undefined, undefined, 3);

				expect(window.maestro.fs.readDir).toHaveBeenCalledWith('/project/src', 'remote-1');
				expect(result.tree.find((n) => n.name === 'src')?.children).toHaveLength(2);
				expect(result.tree.find((n) => n.name === '.maestro')?.children).toHaveLength(5);
			});

			it('propagates unlimited budget through nested .maestro descendants', async () => {
				vi.mocked(window.maestro.fs.readDir)
					.mockResolvedValueOnce([{ name: '.maestro', isFile: false, isDirectory: true }])
					.mockResolvedValueOnce([{ name: 'playbooks', isFile: false, isDirectory: true }])
					.mockResolvedValueOnce([
						{ name: 'one.md', isFile: true, isDirectory: false },
						{ name: 'two.md', isFile: true, isDirectory: false },
						{ name: 'three.md', isFile: true, isDirectory: false },
					]);

				const result = await loadFileTreeRaw('/project', 5, 0, SSH, undefined, undefined, 1);

				const maestro = result.tree.find((n) => n.name === '.maestro');
				expect(maestro?.children?.find((n) => n.name === 'playbooks')?.children).toHaveLength(3);
			});
		});
	});

	// ============================================================================
	// buildTreeFromPaths - pure tree builder used by the batched SSH loader
	// ============================================================================
	describe('buildTreeFromPaths', () => {
		it('builds a hierarchical tree from flat directory and file lists', () => {
			const dirs = ['src', 'src/components', 'docs'];
			const files = ['README.md', 'src/index.ts', 'src/components/Button.tsx'];

			const tree = buildTreeFromPaths(dirs, files);

			expect(tree).toEqual([
				{
					name: 'docs',
					type: 'folder',
					children: [],
				},
				{
					name: 'src',
					type: 'folder',
					children: [
						{
							name: 'components',
							type: 'folder',
							children: [{ name: 'Button.tsx', type: 'file' }],
						},
						{ name: 'index.ts', type: 'file' },
					],
				},
				{ name: 'README.md', type: 'file' },
			]);
		});

		it('sorts folders before files and alphabetizes at every depth', () => {
			const tree = buildTreeFromPaths(
				['z-folder', 'a-folder'],
				['z.txt', 'a.txt', 'a-folder/inner.ts']
			);
			expect(tree.map((n) => n.name)).toEqual(['a-folder', 'z-folder', 'a.txt', 'z.txt']);
		});

		it('handles depth-bounded entries whose parent is missing by attaching to root', () => {
			// Simulates an entry cap that dropped intermediate dirs but kept a deep file.
			const tree = buildTreeFromPaths([], ['a/b/c/orphan.txt']);
			expect(tree).toEqual([{ name: 'orphan.txt', type: 'file' }]);
		});

		it('nests folders listed before their parents, once, and keeps orphans at the root', () => {
			// `find` lists entries in directory order, not parents first.
			const tree = buildTreeFromPaths(
				['src/components/ui', 'src', 'vendor/pruned', 'src/components', 'src'],
				['src/components/ui/Button.tsx']
			);

			expect(tree).toEqual([
				{ name: 'pruned', type: 'folder', children: [] },
				{
					name: 'src',
					type: 'folder',
					children: [
						{
							name: 'components',
							type: 'folder',
							children: [
								{ name: 'ui', type: 'folder', children: [{ name: 'Button.tsx', type: 'file' }] },
							],
						},
					],
				},
			]);
		});

		it('returns an empty tree when no paths are provided', () => {
			expect(buildTreeFromPaths([], [])).toEqual([]);
		});
	});

	// ============================================================================
	// spliceMaestroIntoTree - merge .maestro subtree (loaded in its own phase)
	// into the rest-of-tree result.
	// ============================================================================
	describe('spliceMaestroIntoTree', () => {
		it('prepends .maestro folder when subtree is non-empty', () => {
			const restTree: FileTreeNode[] = [
				{ name: 'src', type: 'folder', children: [] },
				{ name: 'package.json', type: 'file' },
			];
			const maestro: FileTreeNode[] = [{ name: 'playbooks', type: 'folder', children: [] }];

			const merged = spliceMaestroIntoTree(restTree, maestro);

			const maestroNode = merged.find((n) => n.name === '.maestro');
			expect(maestroNode).toBeDefined();
			expect(maestroNode?.children).toEqual(maestro);
		});

		it('omits .maestro entirely when the subtree is empty or undefined', () => {
			const restTree: FileTreeNode[] = [{ name: 'src', type: 'folder', children: [] }];
			expect(spliceMaestroIntoTree(restTree, undefined)).toEqual(restTree);
			expect(spliceMaestroIntoTree(restTree, [])).toEqual(restTree);
		});

		it('replaces any pre-existing .maestro in the rest tree with the supplied subtree', () => {
			// Defensive: the rest phase prunes .maestro server-side, but if it
			// somehow leaked through, the splice still wins.
			const restTree: FileTreeNode[] = [
				{ name: '.maestro', type: 'folder', children: [{ name: 'stale.md', type: 'file' }] },
				{ name: 'src', type: 'folder', children: [] },
			];
			const maestro: FileTreeNode[] = [{ name: 'fresh.md', type: 'file' }];

			const merged = spliceMaestroIntoTree(restTree, maestro);
			const maestroNode = merged.find((n) => n.name === '.maestro');
			expect(maestroNode?.children).toEqual(maestro);
			// No duplicate .maestro entries
			expect(merged.filter((n) => n.name === '.maestro')).toHaveLength(1);
		});
	});

	// ============================================================================
	// loadFileTreeRemoteBatched - phased SSH loader
	// ============================================================================
	describe('loadFileTreeRemoteBatched', () => {
		beforeEach(() => {
			// The shared test setup mounts a real `window.maestro` mock; we just
			// need to attach a controllable `listTreeRemote` mock for these tests.
			window.maestro.fs.listTreeRemote = vi.fn();
			delete (window.maestro.fs as Partial<typeof window.maestro.fs>).listTreeBatchRemote;
		});

		it('stops phased SSH scans as soon as the transport disconnects', async () => {
			const error = new Error(
				'Not submitted: restoring authoritative host state. Your current work is retained.'
			);
			vi.mocked(window.maestro.fs.listTreeRemote).mockRejectedValue(error);
			await expect(
				loadFileTreeRemoteBatched('/project', {
					maxDepth: 1,
					maxEntries: 1000,
					ignorePatterns: [],
					honorGitignore: false,
					sshRemoteId: 'remote-1',
					expandedPaths: ['deep/a/b'],
				})
			).rejects.toBe(error);
			// Phase 1 (.maestro) and Phase 2 (rest) overlap in parallel; Phase 3
			// (deep expanded folders) must never be started after transport disconnect.
			expect(window.maestro.fs.listTreeRemote).toHaveBeenCalledTimes(2);
			expect(window.maestro.fs.listTreeRemote).not.toHaveBeenCalledWith(
				'/project/deep/a/b',
				expect.anything(),
				expect.anything()
			);
		});

		it('issues separate find calls for .maestro (hard ceiling) and the rest of the tree (user cap)', async () => {
			const listTreeMock = window.maestro.fs.listTreeRemote as ReturnType<typeof vi.fn>;
			// First call: .maestro phase. Second call: rest phase.
			listTreeMock
				.mockResolvedValueOnce({
					directories: ['playbooks'],
					files: ['playbooks/foo.md'],
					truncated: false,
				})
				.mockResolvedValueOnce({
					directories: ['src'],
					files: ['src/index.ts', 'README.md'],
					truncated: false,
				});

			const onPhase = vi.fn();
			const result = await loadFileTreeRemoteBatched('/project', {
				maxDepth: 5,
				maxEntries: 1000,
				ignorePatterns: ['node_modules'],
				honorGitignore: false,
				sshRemoteId: 'remote-1',
				onPhase,
			});

			// Phase 1: .maestro at the dedicated path, exempt from the user cap but
			// bounded by the hard always-visible ceiling, no ignores.
			expect(listTreeMock).toHaveBeenNthCalledWith(1, '/project/.maestro', 'remote-1', {
				maxDepth: 5,
				ignorePatterns: [],
				maxFiles: ALWAYS_VISIBLE_MAX_ENTRIES,
			});
			// Phase 2: rest of tree, with file cap and .maestro pruned.
			expect(listTreeMock).toHaveBeenNthCalledWith(2, '/project', 'remote-1', {
				maxDepth: 5,
				ignorePatterns: ['node_modules'],
				excludePaths: ['.maestro'],
				maxFiles: 1000,
			});

			// onPhase fires twice: once after .maestro lands, once after rest lands.
			expect(onPhase).toHaveBeenCalledTimes(2);
			expect(onPhase.mock.calls[0][0]).toBe('maestro');
			expect(onPhase.mock.calls[1][0]).toBe('rest');

			// Final tree contains .maestro spliced in alongside the rest.
			const maestroNode = result.tree.find((n) => n.name === '.maestro');
			expect(maestroNode).toBeDefined();
			expect(result.truncated).toBe(false);
			expect(result.filesFound).toBe(3);
		});

		it('continues without .maestro when its phase fails (directory missing)', async () => {
			const listTreeMock = window.maestro.fs.listTreeRemote as ReturnType<typeof vi.fn>;
			listTreeMock
				.mockRejectedValueOnce(new Error('Directory not found or not accessible'))
				.mockResolvedValueOnce({
					directories: ['src'],
					files: ['src/index.ts'],
					truncated: false,
				});

			const result = await loadFileTreeRemoteBatched('/project', {
				maxDepth: 5,
				maxEntries: 1000,
				ignorePatterns: [],
				honorGitignore: false,
				sshRemoteId: 'remote-1',
			});

			expect(result.tree.find((n) => n.name === '.maestro')).toBeUndefined();
			expect(result.tree.find((n) => n.name === 'src')).toBeDefined();
		});

		it('propagates the truncated flag from the rest phase', async () => {
			const listTreeMock = window.maestro.fs.listTreeRemote as ReturnType<typeof vi.fn>;
			listTreeMock
				.mockResolvedValueOnce({ directories: [], files: [], truncated: false })
				.mockResolvedValueOnce({
					directories: ['src'],
					files: ['src/a.ts', 'src/b.ts'],
					truncated: true,
				});

			const result = await loadFileTreeRemoteBatched('/project', {
				maxDepth: 5,
				maxEntries: 2,
				ignorePatterns: [],
				honorGitignore: false,
				sshRemoteId: 'remote-1',
			});

			expect(result.truncated).toBe(true);
		});

		it('reports truncation when the .maestro listing hits its ceiling', async () => {
			const listTreeMock = window.maestro.fs.listTreeRemote as ReturnType<typeof vi.fn>;
			listTreeMock
				.mockResolvedValueOnce({
					directories: ['playbooks'],
					files: ['playbooks/a.md'],
					truncated: true,
				})
				.mockResolvedValueOnce({ directories: [], files: ['README.md'], truncated: false });

			const result = await loadFileTreeRemoteBatched('/project', {
				maxDepth: 5,
				maxEntries: 1000,
				ignorePatterns: [],
				honorGitignore: false,
				sshRemoteId: 'remote-1',
			});

			expect(result.truncated).toBe(true);
			expect(result.alwaysVisibleTruncatedOnly).toBe(true);
		});

		it('lifts the remote .maestro cap when alwaysVisibleMaxEntries is overridden or null (Load all)', async () => {
			const listTreeMock = window.maestro.fs.listTreeRemote as ReturnType<typeof vi.fn>;
			listTreeMock
				.mockResolvedValueOnce({ directories: ['p'], files: [], truncated: false })
				.mockResolvedValueOnce({ directories: [], files: [], truncated: false })
				.mockResolvedValueOnce({ directories: [], files: ['x.md'], truncated: false });

			const result = await loadFileTreeRemoteBatched('/project', {
				maxDepth: 1,
				maxEntries: Number.POSITIVE_INFINITY,
				alwaysVisibleMaxEntries: null,
				ignorePatterns: ['node_modules'],
				honorGitignore: false,
				sshRemoteId: 'remote-1',
				expandedPaths: ['.maestro/p'],
			});

			expect(listTreeMock).toHaveBeenNthCalledWith(1, '/project/.maestro', 'remote-1', {
				maxDepth: 1,
				ignorePatterns: [],
				maxFiles: undefined,
			});
			expect(listTreeMock).toHaveBeenNthCalledWith(3, '/project/.maestro/p', 'remote-1', {
				maxDepth: 1,
				ignorePatterns: [],
				maxFiles: undefined,
			});
			expect(result.truncated).toBe(false);
			expect(result.alwaysVisibleTruncatedOnly).toBeUndefined();
		});

		it('caps an expanded .maestro folder listing and reports its truncation', async () => {
			const listTreeMock = window.maestro.fs.listTreeRemote as ReturnType<typeof vi.fn>;
			listTreeMock
				.mockResolvedValueOnce({ directories: ['p'], files: [], truncated: false })
				.mockResolvedValueOnce({ directories: [], files: [], truncated: false })
				.mockResolvedValueOnce({ directories: [], files: ['x.md'], truncated: true });

			const result = await loadFileTreeRemoteBatched('/project', {
				maxDepth: 1,
				maxEntries: 1000,
				ignorePatterns: ['node_modules'],
				honorGitignore: false,
				sshRemoteId: 'remote-1',
				expandedPaths: ['.maestro/p'],
			});

			expect(listTreeMock).toHaveBeenNthCalledWith(3, '/project/.maestro/p', 'remote-1', {
				maxDepth: 1,
				ignorePatterns: [],
				maxFiles: ALWAYS_VISIBLE_MAX_ENTRIES,
			});
			expect(result.truncated).toBe(true);
		});

		it('lists an expanded folder the depth cap cut off and grafts its contents in', async () => {
			const listTreeMock = window.maestro.fs.listTreeRemote as ReturnType<typeof vi.fn>;
			listTreeMock
				.mockResolvedValueOnce({ directories: [], files: [], truncated: false })
				.mockResolvedValueOnce({ directories: ['a', 'a/b'], files: [], truncated: false })
				.mockResolvedValueOnce({ directories: ['c'], files: ['x.md'], truncated: false });

			const result = await loadFileTreeRemoteBatched('/project', {
				maxDepth: 2,
				maxEntries: 1000,
				ignorePatterns: ['node_modules'],
				honorGitignore: false,
				sshRemoteId: 'remote-1',
				expandedPaths: ['a', 'a/b'],
			});

			// Only the capped folder gets a listing; `a` was already complete.
			expect(listTreeMock).toHaveBeenCalledTimes(3);
			expect(listTreeMock).toHaveBeenNthCalledWith(3, '/project/a/b', 'remote-1', {
				maxDepth: 1,
				ignorePatterns: ['node_modules'],
			});
			expect(findTreeNode(result.tree, 'a/b')?.children).toEqual([
				{ name: 'c', type: 'folder', children: [] },
				{ name: 'x.md', type: 'file' },
			]);
			expect(result.filesFound).toBe(1);
		});

		it('bounds how many capped folders a single remote load lists', async () => {
			const listTreeMock = window.maestro.fs.listTreeRemote as ReturnType<typeof vi.fn>;
			const folders = Array.from(
				{ length: MAX_REMOTE_DEEP_FOLDER_LISTINGS + 5 },
				(_, i) => `d${i}`
			);
			listTreeMock
				.mockResolvedValueOnce({ directories: [], files: [], truncated: false })
				.mockResolvedValueOnce({ directories: folders, files: [], truncated: false })
				.mockResolvedValue({ directories: [], files: [], truncated: false });

			await loadFileTreeRemoteBatched('/project', {
				maxDepth: 1,
				maxEntries: 1000,
				ignorePatterns: [],
				honorGitignore: false,
				sshRemoteId: 'remote-1',
				expandedPaths: folders,
			});

			expect(listTreeMock).toHaveBeenCalledTimes(2 + MAX_REMOTE_DEEP_FOLDER_LISTINGS);
		});

		it('batches multiple expanded folders at the same depth into one listTreeBatchRemote call with missing-dir isolation', async () => {
			const listTreeMock = window.maestro.fs.listTreeRemote as ReturnType<typeof vi.fn>;
			const batchMock = vi.fn();
			window.maestro.fs.listTreeBatchRemote = batchMock;

			listTreeMock
				.mockResolvedValueOnce({ directories: ['playbooks'], files: [], truncated: false })
				.mockResolvedValueOnce({
					directories: ['a', 'a/b', 'c', 'c/d', 'e', 'e/gone'],
					files: [],
					truncated: false,
				});

			batchMock.mockResolvedValueOnce([
				{
					success: true,
					data: { directories: ['sub'], files: ['file with spaces.ts'], truncated: false },
				},
				{
					success: true,
					data: { directories: [], files: ['d.ts'], truncated: false },
				},
				{
					success: false,
					error: 'Directory not found or not accessible: /project/e/gone',
				},
			]);

			const result = await loadFileTreeRemoteBatched('/project', {
				maxDepth: 2,
				maxEntries: 1000,
				ignorePatterns: ['node_modules'],
				honorGitignore: false,
				sshRemoteId: 'remote-1',
				expandedPaths: ['a/b', 'c/d', 'e/gone'],
			});

			// Only phase 1 (.maestro) + phase 2 (rest) used listTreeRemote; all 3 deep folders used 1 batch call!
			expect(listTreeMock).toHaveBeenCalledTimes(2);
			expect(batchMock).toHaveBeenCalledTimes(1);
			expect(batchMock).toHaveBeenCalledWith(
				[
					{
						rootPath: '/project/a/b',
						options: { maxDepth: 1, ignorePatterns: ['node_modules'], maxFiles: undefined },
					},
					{
						rootPath: '/project/c/d',
						options: { maxDepth: 1, ignorePatterns: ['node_modules'], maxFiles: undefined },
					},
					{
						rootPath: '/project/e/gone',
						options: { maxDepth: 1, ignorePatterns: ['node_modules'], maxFiles: undefined },
					},
				],
				'remote-1'
			);
			expect(findTreeNode(result.tree, 'a/b')?.children).toEqual([
				{ name: 'sub', type: 'folder', children: [] },
				{ name: 'file with spaces.ts', type: 'file' },
			]);
			expect(findTreeNode(result.tree, 'c/d')?.children).toEqual([{ name: 'd.ts', type: 'file' }]);
			// Missing directory stays empty without breaking healthy sibling folders.
			expect(findTreeNode(result.tree, 'e/gone')?.children).toEqual([]);
			expect(result.filesFound).toBe(2);
		});

		it('falls back to per-folder listTreeRemote when listTreeBatchRemote throws', async () => {
			const listTreeMock = window.maestro.fs.listTreeRemote as ReturnType<typeof vi.fn>;
			const batchMock = vi.fn().mockRejectedValueOnce(new Error('batch framing error'));
			window.maestro.fs.listTreeBatchRemote = batchMock;

			listTreeMock
				.mockResolvedValueOnce({ directories: [], files: [], truncated: false })
				.mockResolvedValueOnce({
					directories: ['a', 'a/b', 'c', 'c/d'],
					files: [],
					truncated: false,
				})
				.mockResolvedValueOnce({ directories: [], files: ['one.ts'], truncated: false })
				.mockResolvedValueOnce({ directories: [], files: ['two.ts'], truncated: false });

			const result = await loadFileTreeRemoteBatched('/project', {
				maxDepth: 2,
				maxEntries: 1000,
				ignorePatterns: [],
				honorGitignore: false,
				sshRemoteId: 'remote-1',
				expandedPaths: ['a/b', 'c/d'],
			});

			expect(batchMock).toHaveBeenCalledTimes(1);
			expect(listTreeMock).toHaveBeenCalledTimes(4);
			expect(findTreeNode(result.tree, 'a/b')?.children).toEqual([
				{ name: 'one.ts', type: 'file' },
			]);
			expect(findTreeNode(result.tree, 'c/d')?.children).toEqual([
				{ name: 'two.ts', type: 'file' },
			]);
		});
	});

	// ============================================================================
	// isDepthCappedFolder
	// ============================================================================
	describe('isDepthCappedFolder', () => {
		const tree: FileTreeNode[] = [
			{
				name: 'a',
				type: 'folder',
				children: [
					{ name: 'empty', type: 'folder', children: [] },
					{ name: 'full', type: 'folder', children: [{ name: 'f.md', type: 'file' }] },
					{ name: 'note.md', type: 'file' },
				],
			},
		];

		it('matches a childless folder at or past the depth cap', () => {
			expect(isDepthCappedFolder(tree, 'a/empty', 2)).toBe(true);
			expect(isDepthCappedFolder(tree, 'a/empty', 1)).toBe(true);
		});

		it('ignores folders above the cap, loaded folders, files, and missing paths', () => {
			expect(isDepthCappedFolder(tree, 'a/empty', 3)).toBe(false);
			expect(isDepthCappedFolder(tree, 'a/full', 2)).toBe(false);
			expect(isDepthCappedFolder(tree, 'a/note.md', 2)).toBe(false);
			expect(isDepthCappedFolder(tree, 'a/missing', 2)).toBe(false);
		});
	});

	// ============================================================================
	// getAllFolderPaths
	// ============================================================================
	describe('getAllFolderPaths', () => {
		it('returns empty array for empty tree', () => {
			expect(getAllFolderPaths([])).toEqual([]);
		});

		it('returns empty array for tree with only files', () => {
			const tree: FileTreeNode[] = [
				{ name: 'file1.txt', type: 'file' },
				{ name: 'file2.js', type: 'file' },
			];

			expect(getAllFolderPaths(tree)).toEqual([]);
		});

		it('returns folder paths for flat structure', () => {
			const tree: FileTreeNode[] = [
				{ name: 'src', type: 'folder', children: [] },
				{ name: 'tests', type: 'folder', children: [] },
				{ name: 'README.md', type: 'file' },
			];

			expect(getAllFolderPaths(tree)).toEqual(['src', 'tests']);
		});

		it('returns nested folder paths', () => {
			const tree: FileTreeNode[] = [
				{
					name: 'src',
					type: 'folder',
					children: [
						{ name: 'components', type: 'folder', children: [] },
						{ name: 'utils', type: 'folder', children: [] },
					],
				},
			];

			const paths = getAllFolderPaths(tree);
			expect(paths).toContain('src');
			expect(paths).toContain('src/components');
			expect(paths).toContain('src/utils');
			expect(paths).toHaveLength(3);
		});

		it('handles multiple levels of nesting', () => {
			const tree: FileTreeNode[] = [
				{
					name: 'level1',
					type: 'folder',
					children: [
						{
							name: 'level2',
							type: 'folder',
							children: [
								{
									name: 'level3',
									type: 'folder',
									children: [],
								},
							],
						},
					],
				},
			];

			const paths = getAllFolderPaths(tree);
			expect(paths).toEqual(['level1', 'level1/level2', 'level1/level2/level3']);
		});

		it('excludes file entries at all levels', () => {
			const tree: FileTreeNode[] = [
				{
					name: 'src',
					type: 'folder',
					children: [
						{ name: 'index.ts', type: 'file' },
						{ name: 'components', type: 'folder', children: [] },
					],
				},
				{ name: 'package.json', type: 'file' },
			];

			const paths = getAllFolderPaths(tree);
			expect(paths).toEqual(['src', 'src/components']);
			expect(paths).not.toContain('src/index.ts');
		});

		it('uses provided currentPath prefix', () => {
			const tree: FileTreeNode[] = [{ name: 'subdir', type: 'folder', children: [] }];

			const paths = getAllFolderPaths(tree, 'root');
			expect(paths).toEqual(['root/subdir']);
		});
	});

	// ============================================================================
	// flattenTree
	// ============================================================================
	describe('flattenTree', () => {
		it('returns empty array for empty tree', () => {
			expect(flattenTree([], new Set())).toEqual([]);
		});

		it('flattens single file', () => {
			const tree: FileTreeNode[] = [{ name: 'file.txt', type: 'file' }];

			const result = flattenTree(tree, new Set());

			expect(result).toHaveLength(1);
			expect(result[0]).toEqual({
				name: 'file.txt',
				type: 'file',
				fullPath: 'file.txt',
				isFolder: false,
			});
		});

		it('flattens single folder (collapsed)', () => {
			const tree: FileTreeNode[] = [
				{
					name: 'src',
					type: 'folder',
					children: [{ name: 'index.ts', type: 'file' }],
				},
			];

			const result = flattenTree(tree, new Set());

			expect(result).toHaveLength(1);
			expect(result[0]).toEqual({
				name: 'src',
				type: 'folder',
				children: [{ name: 'index.ts', type: 'file' }],
				fullPath: 'src',
				isFolder: true,
			});
		});

		it('includes children when folder is expanded', () => {
			const tree: FileTreeNode[] = [
				{
					name: 'src',
					type: 'folder',
					children: [{ name: 'index.ts', type: 'file' }],
				},
			];

			const expanded = new Set(['src']);
			const result = flattenTree(tree, expanded);

			expect(result).toHaveLength(2);
			expect(result[0].fullPath).toBe('src');
			expect(result[1].fullPath).toBe('src/index.ts');
		});

		it('excludes children when folder is collapsed', () => {
			const tree: FileTreeNode[] = [
				{
					name: 'src',
					type: 'folder',
					children: [
						{ name: 'index.ts', type: 'file' },
						{ name: 'app.ts', type: 'file' },
					],
				},
			];

			const result = flattenTree(tree, new Set());

			expect(result).toHaveLength(1);
			expect(result[0].fullPath).toBe('src');
		});

		it('sets correct fullPath for nested items', () => {
			const tree: FileTreeNode[] = [
				{
					name: 'src',
					type: 'folder',
					children: [
						{
							name: 'components',
							type: 'folder',
							children: [{ name: 'App.tsx', type: 'file' }],
						},
					],
				},
			];

			const expanded = new Set(['src', 'src/components']);
			const result = flattenTree(tree, expanded);

			expect(result).toHaveLength(3);
			expect(result[0].fullPath).toBe('src');
			expect(result[1].fullPath).toBe('src/components');
			expect(result[2].fullPath).toBe('src/components/App.tsx');
		});

		it('sets isFolder correctly', () => {
			const tree: FileTreeNode[] = [
				{ name: 'src', type: 'folder', children: [] },
				{ name: 'file.txt', type: 'file' },
			];

			const result = flattenTree(tree, new Set());

			expect(result[0].isFolder).toBe(true);
			expect(result[1].isFolder).toBe(false);
		});

		it('handles deeply nested expanded folders', () => {
			const tree: FileTreeNode[] = [
				{
					name: 'a',
					type: 'folder',
					children: [
						{
							name: 'b',
							type: 'folder',
							children: [
								{
									name: 'c',
									type: 'folder',
									children: [{ name: 'file.txt', type: 'file' }],
								},
							],
						},
					],
				},
			];

			const expanded = new Set(['a', 'a/b', 'a/b/c']);
			const result = flattenTree(tree, expanded);

			expect(result).toHaveLength(4);
			expect(result.map((n) => n.fullPath)).toEqual(['a', 'a/b', 'a/b/c', 'a/b/c/file.txt']);
		});

		it('only expands folders in expanded set', () => {
			const tree: FileTreeNode[] = [
				{
					name: 'src',
					type: 'folder',
					children: [
						{
							name: 'components',
							type: 'folder',
							children: [{ name: 'App.tsx', type: 'file' }],
						},
						{
							name: 'utils',
							type: 'folder',
							children: [{ name: 'helper.ts', type: 'file' }],
						},
					],
				},
			];

			// Only expand src and components, not utils
			const expanded = new Set(['src', 'src/components']);
			const result = flattenTree(tree, expanded);

			expect(result).toHaveLength(4);
			const paths = result.map((n) => n.fullPath);
			expect(paths).toContain('src');
			expect(paths).toContain('src/components');
			expect(paths).toContain('src/components/App.tsx');
			expect(paths).toContain('src/utils');
			expect(paths).not.toContain('src/utils/helper.ts'); // Not expanded
		});

		it('uses provided currentPath prefix', () => {
			const tree: FileTreeNode[] = [{ name: 'file.txt', type: 'file' }];

			const result = flattenTree(tree, new Set(), 'prefix');

			expect(result[0].fullPath).toBe('prefix/file.txt');
		});

		it('handles folders without children array', () => {
			const tree: FileTreeNode[] = [
				{ name: 'empty', type: 'folder' }, // No children property
			];

			const expanded = new Set(['empty']);
			const result = flattenTree(tree, expanded);

			expect(result).toHaveLength(1);
			expect(result[0].fullPath).toBe('empty');
		});
	});

	// ============================================================================
	// compareFileTrees
	// ============================================================================
	describe('shareUnchangedNodes', () => {
		const build = (extra: FileTreeNode[] = []): FileTreeNode[] => [
			{
				name: 'src',
				type: 'folder',
				children: [
					{ name: 'deep', type: 'folder', children: [{ name: 'a.ts', type: 'file' }] },
					{ name: 'other', type: 'folder', children: [] },
				],
			},
			{ name: 'lib', type: 'folder', children: [{ name: 'b.ts', type: 'file' }, ...extra] },
			{ name: 'readme.md', type: 'file' },
		];

		it('returns the previous tree when a new scan found nothing different', () => {
			const previous = build();
			expect(shareUnchangedNodes(previous, build())).toBe(previous);
		});

		// Old tree versions stay referenced by memoized UI. A version may only cost
		// the folders that changed, or a large tree multiplies into gigabytes.
		it('keeps every unchanged node and copies only the path to a change', () => {
			const previous = build();
			const next = build([{ name: 'c.ts', type: 'file' }]);
			const shared = shareUnchangedNodes(previous, next);

			expect(shared).toEqual(next);
			expect(shared[0]).toBe(previous[0]);
			expect(shared[2]).toBe(previous[2]);
			expect(shared[1]).not.toBe(previous[1]);
			expect(shared[1].children?.[0]).toBe(previous[1].children?.[0]);
			expect(previous).toEqual(build());
		});

		it('matches entries by name when an added, removed or retyped one shifts the rest', () => {
			const previous = build();
			const added = shareUnchangedNodes(previous, [
				{ name: 'aaa', type: 'folder', children: [] },
				...build(),
			]);
			expect(added.slice(1).every((node, i) => node === previous[i])).toBe(true);

			const removed = shareUnchangedNodes(previous, build().slice(1));
			expect(removed).toEqual(previous.slice(1));
			expect(removed[0]).toBe(previous[1]);

			const retyped = build();
			retyped[2] = { name: 'readme.md', type: 'folder', children: [] };
			expect(shareUnchangedNodes(previous, retyped)).toEqual(retyped);
		});
	});

	describe('compareFileTrees', () => {
		it('preserves path-set counts for fresh arrays, metadata, duplicates, and nested edits', () => {
			const oldTree: FileTreeNode[] = [
				{
					name: 'src',
					type: 'folder',
					children: [
						{ name: 'same', type: 'file' },
						{ name: 'same', type: 'file' },
						{ name: 'empty', type: 'folder', children: [] },
					],
				},
				{ name: 'switch', type: 'file' },
			];
			const fresh = structuredClone(oldTree);
			(fresh[0] as FileTreeNode & { metadata: number }).metadata = 42;
			expect(compareFileTrees(oldTree, fresh)).toEqual({
				totalChanges: 0,
				newFiles: 0,
				newFolders: 0,
				removedFiles: 0,
				removedFolders: 0,
			});
			fresh[0].children!.reverse();
			expect(compareFileTrees(oldTree, fresh).totalChanges).toBe(0);
			const changed = structuredClone(fresh);
			changed[0].children = [
				{ name: 'renamed', type: 'file' },
				{ name: 'empty', type: 'folder' },
			];
			changed[1] = { name: 'switch', type: 'folder', children: [] };
			expect(compareFileTrees(oldTree, changed)).toEqual({
				totalChanges: 4,
				newFiles: 1,
				newFolders: 1,
				removedFiles: 2,
				removedFolders: 0,
			});
		});

		it('returns all zeros for identical trees', () => {
			const tree: FileTreeNode[] = [
				{ name: 'src', type: 'folder', children: [] },
				{ name: 'file.txt', type: 'file' },
			];

			const result = compareFileTrees(tree, tree);

			expect(result).toEqual({
				totalChanges: 0,
				newFiles: 0,
				newFolders: 0,
				removedFiles: 0,
				removedFolders: 0,
			});
		});

		it('stays correct when a tree array is carried forward across comparisons', () => {
			const first: FileTreeNode[] = [{ name: 'a.txt', type: 'file' }];
			const second: FileTreeNode[] = [
				{ name: 'a.txt', type: 'file' },
				{ name: 'b.txt', type: 'file' },
			];
			const third: FileTreeNode[] = [{ name: 'b.txt', type: 'file' }];

			expect(compareFileTrees(first, second)).toMatchObject({ newFiles: 1, removedFiles: 0 });
			expect(compareFileTrees(second, third)).toMatchObject({ newFiles: 0, removedFiles: 1 });
			expect(compareFileTrees(first, third)).toMatchObject({ newFiles: 1, removedFiles: 1 });
		});

		it('counts a path once when a folder lists two entries with the same name', () => {
			const twice: FileTreeNode[] = [
				{ name: 'dup', type: 'folder', children: [{ name: 'a.ts', type: 'file' }] },
				{ name: 'dup', type: 'folder', children: [{ name: 'b.ts', type: 'file' }] },
			];
			const once: FileTreeNode[] = [
				{ name: 'dup', type: 'folder', children: [{ name: 'a.ts', type: 'file' }] },
			];

			expect(compareFileTrees(once, twice)).toMatchObject({ totalChanges: 1, newFiles: 1 });
			expect(compareFileTrees(twice, once)).toMatchObject({ totalChanges: 1, removedFiles: 1 });
		});

		it('detects new files', () => {
			const oldTree: FileTreeNode[] = [{ name: 'file1.txt', type: 'file' }];

			const newTree: FileTreeNode[] = [
				{ name: 'file1.txt', type: 'file' },
				{ name: 'file2.txt', type: 'file' },
			];

			const result = compareFileTrees(oldTree, newTree);

			expect(result.newFiles).toBe(1);
			expect(result.removedFiles).toBe(0);
		});

		it('detects new folders', () => {
			const oldTree: FileTreeNode[] = [{ name: 'src', type: 'folder', children: [] }];

			const newTree: FileTreeNode[] = [
				{ name: 'src', type: 'folder', children: [] },
				{ name: 'tests', type: 'folder', children: [] },
			];

			const result = compareFileTrees(oldTree, newTree);

			expect(result.newFolders).toBe(1);
			expect(result.removedFolders).toBe(0);
		});

		it('detects removed files', () => {
			const oldTree: FileTreeNode[] = [
				{ name: 'file1.txt', type: 'file' },
				{ name: 'file2.txt', type: 'file' },
			];

			const newTree: FileTreeNode[] = [{ name: 'file1.txt', type: 'file' }];

			const result = compareFileTrees(oldTree, newTree);

			expect(result.removedFiles).toBe(1);
			expect(result.newFiles).toBe(0);
		});

		it('detects removed folders', () => {
			const oldTree: FileTreeNode[] = [
				{ name: 'src', type: 'folder', children: [] },
				{ name: 'tests', type: 'folder', children: [] },
			];

			const newTree: FileTreeNode[] = [{ name: 'src', type: 'folder', children: [] }];

			const result = compareFileTrees(oldTree, newTree);

			expect(result.removedFolders).toBe(1);
			expect(result.newFolders).toBe(0);
		});

		it('calculates totalChanges correctly', () => {
			const oldTree: FileTreeNode[] = [
				{ name: 'old.txt', type: 'file' },
				{ name: 'oldFolder', type: 'folder', children: [] },
			];

			const newTree: FileTreeNode[] = [
				{ name: 'new.txt', type: 'file' },
				{ name: 'newFolder', type: 'folder', children: [] },
			];

			const result = compareFileTrees(oldTree, newTree);

			expect(result.totalChanges).toBe(4); // 1 new file + 1 new folder + 1 removed file + 1 removed folder
			expect(result.newFiles).toBe(1);
			expect(result.newFolders).toBe(1);
			expect(result.removedFiles).toBe(1);
			expect(result.removedFolders).toBe(1);
		});

		it('handles empty old tree (all new)', () => {
			const newTree: FileTreeNode[] = [
				{ name: 'src', type: 'folder', children: [] },
				{ name: 'file.txt', type: 'file' },
			];

			const result = compareFileTrees([], newTree);

			expect(result.newFiles).toBe(1);
			expect(result.newFolders).toBe(1);
			expect(result.removedFiles).toBe(0);
			expect(result.removedFolders).toBe(0);
			expect(result.totalChanges).toBe(2);
		});

		it('handles empty new tree (all removed)', () => {
			const oldTree: FileTreeNode[] = [
				{ name: 'src', type: 'folder', children: [] },
				{ name: 'file.txt', type: 'file' },
			];

			const result = compareFileTrees(oldTree, []);

			expect(result.removedFiles).toBe(1);
			expect(result.removedFolders).toBe(1);
			expect(result.newFiles).toBe(0);
			expect(result.newFolders).toBe(0);
			expect(result.totalChanges).toBe(2);
		});

		it('handles both empty trees', () => {
			const result = compareFileTrees([], []);

			expect(result).toEqual({
				totalChanges: 0,
				newFiles: 0,
				newFolders: 0,
				removedFiles: 0,
				removedFolders: 0,
			});
		});

		it('detects changes in nested structures', () => {
			const oldTree: FileTreeNode[] = [
				{
					name: 'src',
					type: 'folder',
					children: [
						{ name: 'index.ts', type: 'file' },
						{
							name: 'components',
							type: 'folder',
							children: [{ name: 'App.tsx', type: 'file' }],
						},
					],
				},
			];

			const newTree: FileTreeNode[] = [
				{
					name: 'src',
					type: 'folder',
					children: [
						{ name: 'index.ts', type: 'file' },
						{ name: 'main.ts', type: 'file' }, // New file
						{
							name: 'utils',
							type: 'folder',
							children: [],
						}, // New folder (components removed)
					],
				},
			];

			const result = compareFileTrees(oldTree, newTree);

			expect(result.newFiles).toBe(1); // main.ts
			expect(result.newFolders).toBe(1); // utils
			expect(result.removedFiles).toBe(1); // App.tsx
			expect(result.removedFolders).toBe(1); // components
			expect(result.totalChanges).toBe(4);
		});

		it('correctly identifies files vs folders with same name', () => {
			const oldTree: FileTreeNode[] = [{ name: 'test', type: 'file' }];

			const newTree: FileTreeNode[] = [{ name: 'test', type: 'folder', children: [] }];

			const result = compareFileTrees(oldTree, newTree);

			expect(result.removedFiles).toBe(1);
			expect(result.newFolders).toBe(1);
			expect(result.totalChanges).toBe(2);
		});

		it('handles deeply nested additions', () => {
			const oldTree: FileTreeNode[] = [
				{
					name: 'a',
					type: 'folder',
					children: [],
				},
			];

			const newTree: FileTreeNode[] = [
				{
					name: 'a',
					type: 'folder',
					children: [
						{
							name: 'b',
							type: 'folder',
							children: [
								{
									name: 'c',
									type: 'folder',
									children: [{ name: 'deep.txt', type: 'file' }],
								},
							],
						},
					],
				},
			];

			const result = compareFileTrees(oldTree, newTree);

			expect(result.newFolders).toBe(2); // b and c
			expect(result.newFiles).toBe(1); // deep.txt
			expect(result.totalChanges).toBe(3);
		});
	});

	// ============================================================================
	// matchGlobPattern
	// ============================================================================
	describe('matchGlobPattern', () => {
		describe('exact matches', () => {
			it('matches exact string', () => {
				expect(matchGlobPattern('.git', '.git')).toBe(true);
				expect(matchGlobPattern('node_modules', 'node_modules')).toBe(true);
			});

			it('does not match different strings', () => {
				expect(matchGlobPattern('.git', '.gitignore')).toBe(false);
				expect(matchGlobPattern('node_modules', 'node')).toBe(false);
			});
		});

		describe('wildcard (*) patterns', () => {
			it('matches prefix wildcard', () => {
				expect(matchGlobPattern('*.log', 'error.log')).toBe(true);
				expect(matchGlobPattern('*.log', 'access.log')).toBe(true);
				expect(matchGlobPattern('*.log', 'debug.log')).toBe(true);
			});

			it('does not match wrong extension with prefix wildcard', () => {
				expect(matchGlobPattern('*.log', 'file.txt')).toBe(false);
				expect(matchGlobPattern('*.log', 'log.txt')).toBe(false);
			});

			it('matches suffix wildcard', () => {
				expect(matchGlobPattern('test_*', 'test_file')).toBe(true);
				expect(matchGlobPattern('test_*', 'test_data.txt')).toBe(true);
			});

			it('does not match wrong prefix with suffix wildcard', () => {
				expect(matchGlobPattern('test_*', 'my_test_file')).toBe(false);
				expect(matchGlobPattern('test_*', 'file_test')).toBe(false);
			});

			it('matches infix wildcard (contains pattern)', () => {
				expect(matchGlobPattern('*cache*', 'cache')).toBe(true);
				expect(matchGlobPattern('*cache*', '.cache')).toBe(true);
				expect(matchGlobPattern('*cache*', '__pycache__')).toBe(true);
				expect(matchGlobPattern('*cache*', 'node_cache_dir')).toBe(true);
			});

			it('does not match non-containing strings for infix wildcard', () => {
				expect(matchGlobPattern('*cache*', 'temporary')).toBe(false);
				expect(matchGlobPattern('*cache*', 'cach')).toBe(false);
			});

			it('matches multiple wildcards', () => {
				expect(matchGlobPattern('*test*.log', 'unit_test_results.log')).toBe(true);
				expect(matchGlobPattern('*test*.log', 'test.log')).toBe(true);
			});
		});

		describe('question mark (?) patterns', () => {
			it('matches single character', () => {
				expect(matchGlobPattern('file?.txt', 'file1.txt')).toBe(true);
				expect(matchGlobPattern('file?.txt', 'fileA.txt')).toBe(true);
			});

			it('does not match wrong number of characters', () => {
				expect(matchGlobPattern('file?.txt', 'file.txt')).toBe(false);
				expect(matchGlobPattern('file?.txt', 'file12.txt')).toBe(false);
			});

			it('matches multiple question marks', () => {
				expect(matchGlobPattern('???.txt', 'abc.txt')).toBe(true);
				expect(matchGlobPattern('???.txt', '123.txt')).toBe(true);
			});

			it('does not match with wrong character count', () => {
				expect(matchGlobPattern('???.txt', 'ab.txt')).toBe(false);
				expect(matchGlobPattern('???.txt', 'abcd.txt')).toBe(false);
			});
		});

		describe('combined patterns', () => {
			it('handles * and ? together', () => {
				expect(matchGlobPattern('*.?s', 'file.ts')).toBe(true);
				expect(matchGlobPattern('*.?s', 'app.js')).toBe(true);
				expect(matchGlobPattern('*.?s', 'main.cs')).toBe(true);
			});

			it('handles special regex characters in pattern', () => {
				expect(matchGlobPattern('.git', '.git')).toBe(true);
				expect(matchGlobPattern('file[1].txt', 'file[1].txt')).toBe(true);
				expect(matchGlobPattern('a+b.txt', 'a+b.txt')).toBe(true);
			});
		});

		describe('case sensitivity', () => {
			it('is case insensitive for user-friendliness', () => {
				expect(matchGlobPattern('*.LOG', 'file.log')).toBe(true);
				expect(matchGlobPattern('*.log', 'file.LOG')).toBe(true);
				expect(matchGlobPattern('.Git', '.git')).toBe(true);
				expect(matchGlobPattern('NODE_MODULES', 'node_modules')).toBe(true);
			});
		});
	});

	// ============================================================================
	// shouldIgnore
	// ============================================================================
	describe('shouldIgnore', () => {
		it('returns false for empty patterns array', () => {
			expect(shouldIgnore('anyfile', [])).toBe(false);
			expect(shouldIgnore('.git', [])).toBe(false);
		});

		it('returns true when name matches any pattern', () => {
			const patterns = ['.git', '*cache*', 'node_modules'];
			expect(shouldIgnore('.git', patterns)).toBe(true);
			expect(shouldIgnore('__pycache__', patterns)).toBe(true);
			expect(shouldIgnore('node_modules', patterns)).toBe(true);
		});

		it('returns false when name matches no patterns', () => {
			const patterns = ['.git', '*cache*', 'node_modules'];
			expect(shouldIgnore('src', patterns)).toBe(false);
			expect(shouldIgnore('README.md', patterns)).toBe(false);
			expect(shouldIgnore('package.json', patterns)).toBe(false);
		});

		it('handles default SSH ignore patterns', () => {
			const defaultPatterns = ['.git', '.*cache*'];
			expect(shouldIgnore('.git', defaultPatterns)).toBe(true);
			expect(shouldIgnore('.cache', defaultPatterns)).toBe(true);
			expect(shouldIgnore('.__pycache__', defaultPatterns)).toBe(true);
			expect(shouldIgnore('.pytest_cache', defaultPatterns)).toBe(true);
			expect(shouldIgnore('src', defaultPatterns)).toBe(false);
			// Does not match cache dirs without leading dot
			expect(shouldIgnore('__pycache__', defaultPatterns)).toBe(false);
		});

		it('handles multiple specific patterns', () => {
			const patterns = ['*.log', '*.tmp', 'temp_*'];
			expect(shouldIgnore('error.log', patterns)).toBe(true);
			expect(shouldIgnore('backup.tmp', patterns)).toBe(true);
			expect(shouldIgnore('temp_file', patterns)).toBe(true);
			expect(shouldIgnore('main.ts', patterns)).toBe(false);
		});

		it('returns true on first matching pattern', () => {
			const patterns = ['first', 'second', 'third'];
			expect(shouldIgnore('first', patterns)).toBe(true);
			expect(shouldIgnore('second', patterns)).toBe(true);
			expect(shouldIgnore('third', patterns)).toBe(true);
		});

		// Literal patterns are answered by a Set lookup and globs by a regex, but
		// both halves must stay case-insensitive - the regex path always compiled
		// with the `i` flag, and callers rely on it (macOS paths are folded).
		it('matches case-insensitively for both literal and glob patterns', () => {
			const patterns = ['node_modules', '*.LOG'];
			expect(shouldIgnore('NODE_MODULES', patterns)).toBe(true);
			expect(shouldIgnore('Node_Modules', patterns)).toBe(true);
			expect(shouldIgnore('error.log', patterns)).toBe(true);
			expect(shouldIgnore('ERROR.LOG', patterns)).toBe(true);
		});

		it('treats regex metacharacters in a literal pattern as literal text', () => {
			const patterns = ['a.txt', 'v1+2', '[draft]'];
			expect(shouldIgnore('a.txt', patterns)).toBe(true);
			expect(shouldIgnore('axtxt', patterns)).toBe(false);
			expect(shouldIgnore('v1+2', patterns)).toBe(true);
			expect(shouldIgnore('[draft]', patterns)).toBe(true);
			expect(shouldIgnore('d', patterns)).toBe(false);
		});

		// The pattern list is compiled once per array identity, so a second array
		// must not inherit the first one's answers.
		it('keeps separate pattern arrays independent', () => {
			const a = ['node_modules'];
			const b = ['dist'];
			expect(shouldIgnore('node_modules', a)).toBe(true);
			expect(shouldIgnore('node_modules', b)).toBe(false);
			expect(shouldIgnore('dist', b)).toBe(true);
			expect(shouldIgnore('dist', a)).toBe(false);
		});
	});
});
