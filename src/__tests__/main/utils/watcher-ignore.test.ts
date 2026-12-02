import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
	TAGGED_CACHE_DIR_RECHECK_MS,
	ignoreDotfilesUnder,
	ignoreUnderRoot,
	isTaggedCacheDir,
} from '../../../main/utils/watcher-ignore';

describe('ignoreDotfilesUnder', () => {
	// The default Auto Run folder sits inside a dot-directory; the bare dotfile
	// regex matched every path under it and the watcher reported nothing.
	const root = path.join(path.sep, 'repo', '.maestro', 'playbooks');
	const ignored = ignoreDotfilesUnder(root);

	it('does not ignore the root even when an ancestor is a dot-directory', () => {
		expect(ignored(root)).toBe(false);
	});

	it('does not ignore ordinary files and folders below the root', () => {
		expect(ignored(path.join(root, 'PLAN.md'))).toBe(false);
		expect(ignored(path.join(root, '2026-10-10-Local-Models', 'LOCAL-MODELS-10.md'))).toBe(false);
	});

	it('ignores dotfiles and dot-directories below the root', () => {
		expect(ignored(path.join(root, '.DS_Store'))).toBe(true);
		expect(ignored(path.join(root, '.hidden', 'doc.md'))).toBe(true);
		expect(ignored(path.join(root, 'sub', '.draft.md'))).toBe(true);
	});

	it('does not ignore paths outside the root', () => {
		expect(ignored(path.join(path.sep, 'repo', '.git', 'HEAD'))).toBe(false);
	});
});

describe('ignoreUnderRoot', () => {
	const root = path.join(path.sep, 'repo', '.maestro', 'playbooks');
	const file = { isFile: () => true };
	const dir = { isFile: () => false };
	const ignored = ignoreUnderRoot(root, {
		skipDirNames: ['node_modules', '__pycache__'],
		onlyFileExtensions: ['.md'],
	});

	it('skips the named trees at any depth, case-insensitively', () => {
		expect(ignored(path.join(root, 'node_modules'))).toBe(true);
		expect(ignored(path.join(root, 'app', 'Node_Modules', 'x', 'README.md'), file)).toBe(true);
		expect(ignored(path.join(root, 'tool', '__pycache__'))).toBe(true);
	});

	it('ignores files of other types but still walks directories', () => {
		expect(ignored(path.join(root, 'app', 'main.ts'), file)).toBe(true);
		expect(ignored(path.join(root, 'app', 'DOC.MD'), file)).toBe(false);
		expect(ignored(path.join(root, 'app'), dir)).toBe(false);
		// Before chokidar has stat'ed a path it cannot tell a file from a folder.
		expect(ignored(path.join(root, 'app', 'main.ts'))).toBe(false);
	});

	it('keeps the dotfile rule and never ignores the root or paths outside it', () => {
		expect(ignored(path.join(root, '.git', 'HEAD'), file)).toBe(true);
		expect(ignored(root, dir)).toBe(false);
		expect(ignored(path.join(path.sep, 'elsewhere', 'node_modules'))).toBe(false);
	});
});

describe('ignoreUnderRoot options', () => {
	const file = { isFile: () => true };
	const dir = { isFile: () => false };
	let root: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-ignore-'));
		fs.mkdirSync(path.join(root, 'target', 'debug'), { recursive: true });
		fs.writeFileSync(path.join(root, 'target', 'CACHEDIR.TAG'), 'Signature: x');
		fs.mkdirSync(path.join(root, 'src'));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('keeps dotfiles when skipDotfiles is off', () => {
		const ignored = ignoreUnderRoot(root, { skipDotfiles: false });
		expect(ignored(path.join(root, '.github', 'ci.yml'), file)).toBe(false);
	});

	it('resolves a relative path against the root, not the process cwd', () => {
		const ignored = ignoreUnderRoot(root, { skipDirNames: ['node_modules'] });
		expect(ignored(path.join('node_modules', 'x.js'))).toBe(true);
		expect(ignored(path.join('src', 'x.js'))).toBe(false);
	});

	it('detects a tagged cache folder', () => {
		expect(isTaggedCacheDir(path.join(root, 'target'))).toBe(true);
		expect(isTaggedCacheDir(path.join(root, 'src'))).toBe(false);
		expect(isTaggedCacheDir(path.join(root, 'missing'))).toBe(false);
	});

	it('skips a tagged folder and everything below it, even without stats', () => {
		const ignored = ignoreUnderRoot(root, { skipCacheTaggedDirs: true });
		expect(ignored(path.join(root, 'target'), dir)).toBe(true);
		// FSEvents reports deep files with no stats and no walk of their folders.
		expect(ignored(path.join(root, 'target', 'debug', 'gen.py'))).toBe(true);
		expect(ignored(path.join(root, 'src', 'app.py'), file)).toBe(false);
		expect(ignored(path.join(root, 'src'), dir)).toBe(false);
		// The root is never ignored, tagged or not.
		expect(
			ignoreUnderRoot(path.join(root, 'target'), { skipCacheTaggedDirs: true })(
				path.join(root, 'target', 'debug'),
				dir
			)
		).toBe(false);
	});

	it('skips a wanted file under a tagged folder when filtering by extension', () => {
		fs.mkdirSync(path.join(root, 'target', 'doc'), { recursive: true });
		const ignored = ignoreUnderRoot(root, {
			skipCacheTaggedDirs: true,
			onlyFileExtensions: ['.md'],
		});
		// With stats a `.md` used to pass the extension check and skip the tag check.
		expect(ignored(path.join(root, 'target', 'doc', 'README.md'), file)).toBe(true);
		expect(ignored(path.join(root, 'src', 'README.md'), file)).toBe(false);
		expect(ignored(path.join(root, 'src', 'app.py'), file)).toBe(true);
	});

	it('keeps a tagged folder named in keepTaggedDirNames, at any depth', () => {
		const ignored = ignoreUnderRoot(root, {
			skipCacheTaggedDirs: true,
			keepTaggedDirNames: ['TARGET'],
		});
		expect(ignored(path.join(root, 'target'), dir)).toBe(false);
		expect(ignored(path.join(root, 'target'))).toBe(false);
		expect(ignored(path.join(root, 'target', 'debug', 'gen.py'))).toBe(false);
		// Other tagged folders are still skipped.
		fs.mkdirSync(path.join(root, 'cache'));
		fs.writeFileSync(path.join(root, 'cache', 'CACHEDIR.TAG'), 'Signature: x');
		expect(ignored(path.join(root, 'cache', 'x.py'))).toBe(true);
	});

	it('re-checks an untagged folder once its answer expires', () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const ignored = ignoreUnderRoot(root, { skipCacheTaggedDirs: true });
		expect(ignored(path.join(root, 'src'), dir)).toBe(false);
		// Cargo creates the folder a moment before it writes the tag.
		fs.writeFileSync(path.join(root, 'src', 'CACHEDIR.TAG'), 'Signature: x');
		expect(ignored(path.join(root, 'src'), dir)).toBe(false);
		vi.advanceTimersByTime(TAGGED_CACHE_DIR_RECHECK_MS + 1);
		expect(ignored(path.join(root, 'src'), dir)).toBe(true);
	});

	it.each([false, true])('evicts old directory answers under churn (tagged: %s)', (tagged) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const first = path.join(root, 'first');
		let firstTagged = tagged;
		vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike) => ({
			isFile: () => String(file) === path.join(first, 'CACHEDIR.TAG') && firstTagged,
		})) as typeof fs.statSync);
		const ignored = ignoreUnderRoot(root, { skipCacheTaggedDirs: true });
		expect(ignored(first, dir)).toBe(tagged);
		for (let i = 0; i < 5_000; i++) ignored(path.join(root, `run-${i}`), dir);
		firstTagged = !tagged;
		expect(ignored(first, dir)).toBe(!tagged);
	});

	it('keeps a frequently used directory cached during directory churn', () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const stat = vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => false } as fs.Stats);
		const hot = path.join(root, 'hot');
		const ignored = ignoreUnderRoot(root, { skipCacheTaggedDirs: true });
		for (let i = 0; i < 5_000; i++) {
			ignored(hot, dir);
			ignored(path.join(root, `run-${i}`), dir);
		}
		expect(
			stat.mock.calls.filter(([file]) => String(file) === path.join(hot, 'CACHEDIR.TAG'))
		).toHaveLength(1);
	});
});

describe('ignoreUnderRoot skipCacheTaggedDirs', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-cachedir-'));
	const tagged = path.join(root, 'Working', 'target');
	const plain = path.join(root, 'Working', 'logs');
	fs.mkdirSync(tagged, { recursive: true });
	fs.mkdirSync(plain, { recursive: true });
	fs.writeFileSync(
		path.join(tagged, 'CACHEDIR.TAG'),
		'Signature: 8a477f597d28d172789f06886806bc55\n'
	);
	fs.writeFileSync(
		path.join(root, 'CACHEDIR.TAG'),
		'Signature: 8a477f597d28d172789f06886806bc55\n'
	);
	afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

	const dir = { isFile: () => false, isDirectory: () => true };
	const file = { isFile: () => true, isDirectory: () => false };

	it('skips a folder holding a CACHEDIR.TAG, stat or not', () => {
		const ignored = ignoreUnderRoot(root, { skipCacheTaggedDirs: true });
		expect(ignored(tagged, dir)).toBe(true);
		expect(ignored(tagged)).toBe(true);
		expect(ignored(plain, dir)).toBe(false);
		expect(ignored(path.join(plain, 'run.md'), file)).toBe(false);
	});

	it('never ignores the root, even when the root itself is tagged', () => {
		expect(ignoreUnderRoot(root, { skipCacheTaggedDirs: true })(root, dir)).toBe(false);
	});

	it('is off unless asked for', () => {
		expect(ignoreUnderRoot(root)(tagged, dir)).toBe(false);
	});
});
