/**
 * Tests for the directory-size walk behind `fs:directorySize`, against real
 * directories in a temp folder.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
	walkDirectorySize,
	type DirectorySizeLimits,
} from '../../../main/utils/directory-size-walk';

/** The Files panel's rule, as `fs:directorySize` passes it. */
const LIMITS: DirectorySizeLimits = { maxDepth: 10 };

let root: string;

/** Write `bytes` bytes at `relativePath` under the temp root, creating its folders. */
function writeFile(relativePath: string, bytes: number): void {
	const target = path.join(root, relativePath);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, 'x'.repeat(bytes));
}

/**
 * Link `linkPath` to a folder. A junction on Windows: a symlink there needs a
 * privilege a CI runner does not have, and a junction reads as a link too.
 */
function linkFolder(target: string, linkPath: string): void {
	fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-directory-size-'));
});

afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(root, { recursive: true, force: true });
});

describe('walkDirectorySize', () => {
	it('counts files, folders and bytes', () => {
		writeFile('a.txt', 10);
		writeFile('src/index.ts', 20);
		writeFile('src/lib/util.ts', 30);
		fs.mkdirSync(path.join(root, 'empty'));

		expect(walkDirectorySize(root, [], LIMITS)).toEqual({
			totalSize: 60,
			fileCount: 3,
			folderCount: 3,
			fileCountCapped: false,
		});
	});

	// The depth the Files panel tree is loaded to: a folder at the limit is
	// counted, and what is inside it is not.
	it('counts a folder at the depth limit without reading it', () => {
		writeFile(path.join('one', 'two', 'three', 'deep.txt'), 7);
		writeFile(path.join('one', 'two', 'shallow.txt'), 5);

		expect(walkDirectorySize(root, [], { ...LIMITS, maxDepth: 3 })).toEqual({
			totalSize: 5,
			fileCount: 1,
			folderCount: 3,
			fileCountCapped: false,
		});
	});

	// The remote walk stops at 50,000 files because it lists every path over SSH.
	// A local walk has nothing to send: a capped count is a wrong number.
	it('counts every file, past the remote walk cap', () => {
		const names = Array.from({ length: 50_005 }, (_, i) => ({
			name: `f${i}.txt`,
			isFile: () => true,
			isDirectory: () => false,
			isSymbolicLink: () => false,
		}));
		const realReaddirSync = fs.readdirSync;
		vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, options?: unknown) =>
			String(target) === root
				? names
				: (realReaddirSync as (p: fs.PathLike, o?: unknown) => unknown)(
						target,
						options
					)) as typeof fs.readdirSync);
		const realStatSync = fs.statSync;
		vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: unknown) =>
			String(target) === root
				? (realStatSync as (p: fs.PathLike, o?: unknown) => fs.Stats)(target, options)
				: ({ size: 2 } as fs.Stats)) as typeof fs.statSync);

		expect(walkDirectorySize(root, [], LIMITS)).toEqual({
			totalSize: 100_010,
			fileCount: 50_005,
			folderCount: 0,
			fileCountCapped: false,
		});
	});

	it('leaves out files and folders the ignore patterns name', () => {
		writeFile('app.ts', 5);
		writeFile('debug.log', 100);
		writeFile('node_modules/pkg/index.js', 100);
		writeFile('src/trace.log', 100);
		writeFile('src/main.ts', 5);

		expect(walkDirectorySize(root, ['node_modules', '*.log'], LIMITS)).toEqual({
			totalSize: 10,
			fileCount: 2,
			folderCount: 1,
			fileCountCapped: false,
		});
		// A folder no pattern names is counted, hidden or not.
		writeFile('.git/HEAD', 1);
		expect(walkDirectorySize(root, ['node_modules', '*.log'], LIMITS).folderCount).toBe(2);
	});

	it("leaves out macOS's own per-volume stores", () => {
		writeFile('notes.md', 3);
		writeFile('.Spotlight-V100/Store-V2/index.db', 1000);
		writeFile('.fseventsd/0000000000000001', 1000);
		writeFile('.DocumentRevisions-V100/db.sqlite', 1000);

		expect(walkDirectorySize(root, [], LIMITS)).toEqual({
			totalSize: 3,
			fileCount: 1,
			folderCount: 0,
			fileCountCapped: false,
		});
	});

	describe('links', () => {
		let outside: string;

		beforeEach(() => {
			outside = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-directory-size-outside-'));
		});

		afterEach(() => {
			fs.rmSync(outside, { recursive: true, force: true });
		});

		// As the Files panel tree draws it, and as the remote walk (`find -L`) counts it.
		it('counts a linked folder as a folder, with what is inside it', () => {
			fs.writeFileSync(path.join(outside, 'util.ts'), 'x'.repeat(40));
			writeFile('real.txt', 4);
			linkFolder(outside, path.join(root, 'lib'));

			expect(walkDirectorySize(root, [], LIMITS)).toEqual({
				totalSize: 44,
				fileCount: 2,
				folderCount: 1,
				fileCountCapped: false,
			});
		});

		// A file symlink needs a privilege a Windows CI runner does not have.
		it.skipIf(process.platform === 'win32')('counts a linked file at its size', () => {
			fs.writeFileSync(path.join(outside, 'big.bin'), 'x'.repeat(500));
			writeFile('real.txt', 4);
			fs.symlinkSync(path.join(outside, 'big.bin'), path.join(root, 'link-to-file'));

			expect(walkDirectorySize(root, [], LIMITS)).toEqual({
				totalSize: 504,
				fileCount: 2,
				folderCount: 0,
				fileCountCapped: false,
			});
		});

		it('does not count a link whose target is gone', () => {
			const gone = path.join(outside, 'gone');
			fs.mkdirSync(gone);
			linkFolder(gone, path.join(root, 'dangling'));
			fs.rmdirSync(gone);
			writeFile('real.txt', 4);

			expect(walkDirectorySize(root, [], LIMITS)).toEqual({
				totalSize: 4,
				fileCount: 1,
				folderCount: 0,
				fileCountCapped: false,
			});
		});

		// A link back to an ancestor: the depth limit is what ends it.
		it('ends a link loop at the depth limit', () => {
			writeFile('a.txt', 1);
			linkFolder(root, path.join(root, 'loop'));

			const result = walkDirectorySize(root, [], { ...LIMITS, maxDepth: 4 });
			// The root and three levels of `loop` are read; the fourth is counted only.
			expect(result).toEqual({
				totalSize: 4,
				fileCount: 4,
				folderCount: 4,
				fileCountCapped: false,
			});
		});
	});

	// A mount point inside the tree: without this a root such as `/Volumes`
	// would walk every drive attached.
	it('counts a folder on another device but does not enter it', () => {
		writeFile('local.txt', 2);
		writeFile('mounted/huge.bin', 900);
		const mounted = path.join(root, 'mounted');
		const realStatSync = fs.statSync;
		vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
			const stats = (realStatSync as (p: fs.PathLike, o?: unknown) => fs.Stats)(target, options);
			if (String(target) === mounted) Object.defineProperty(stats, 'dev', { value: stats.dev + 1 });
			return stats;
		}) as typeof fs.statSync);

		expect(walkDirectorySize(root, [], LIMITS)).toEqual({
			totalSize: 2,
			fileCount: 1,
			folderCount: 1,
			fileCountCapped: false,
		});
	});

	it('answers zero for a directory that is not there', () => {
		expect(walkDirectorySize(path.join(root, 'missing'), [], LIMITS)).toEqual({
			totalSize: 0,
			fileCount: 0,
			folderCount: 0,
			fileCountCapped: false,
		});
	});
});
