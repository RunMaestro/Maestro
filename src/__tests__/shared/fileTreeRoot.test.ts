/**
 * Which directory an agent's Files panel shows: the working directory, or one
 * of its Additional Directories. A stored root is honored only while it is
 * still a reachable grant, so removing the grant falls back on its own.
 */
import { describe, it, expect } from 'vitest';
import {
	browsedAdditionalDirectory,
	describeDirectoryAccess,
	fileTreeRootOptions,
	findBrowsableDirectory,
	isBrowsingAdditionalDirectory,
	resolveFileTreeRoot,
	workingDirectoryOf,
	type FileTreeRootFields,
} from '../../shared/fileTreeRoot';

const agent = (overrides: Partial<FileTreeRootFields> = {}): FileTreeRootFields => ({
	cwd: '/work/app',
	projectRoot: '/work/app',
	additionalDirectories: [
		{ path: '/work/shared', read: true, write: true },
		{ path: '/work/docs', read: true, write: false, description: 'Reference docs' },
		{ path: '/work/outbox', read: false, write: true },
		{ path: '/work/parked', read: false, write: false },
	],
	...overrides,
});

describe('workingDirectoryOf', () => {
	it('prefers projectRoot and falls back to cwd', () => {
		expect(workingDirectoryOf({ cwd: '/a', projectRoot: '/b' })).toBe('/b');
		expect(workingDirectoryOf({ cwd: '/a', projectRoot: '' })).toBe('/a');
	});
});

describe('findBrowsableDirectory', () => {
	it('matches ignoring trailing separators', () => {
		expect(findBrowsableDirectory(agent().additionalDirectories, '/work/docs/')?.path).toBe(
			'/work/docs'
		);
	});

	it('skips grants with neither read nor write', () => {
		expect(findBrowsableDirectory(agent().additionalDirectories, '/work/parked')).toBeUndefined();
	});

	it('returns undefined for a missing path or list', () => {
		expect(findBrowsableDirectory(undefined, '/work/docs')).toBeUndefined();
		expect(findBrowsableDirectory(agent().additionalDirectories, undefined)).toBeUndefined();
	});
});

describe('resolveFileTreeRoot', () => {
	it('is the working directory by default', () => {
		expect(resolveFileTreeRoot(agent())).toBe('/work/app');
		expect(isBrowsingAdditionalDirectory(agent())).toBe(false);
	});

	it('is the browsed additional directory when one is set', () => {
		const a = agent({ fileTreeRoot: '/work/docs' });
		expect(resolveFileTreeRoot(a)).toBe('/work/docs');
		expect(isBrowsingAdditionalDirectory(a)).toBe(true);
		expect(browsedAdditionalDirectory(a)?.description).toBe('Reference docs');
	});

	it('falls back to the working directory once the grant is gone', () => {
		const a = agent({ fileTreeRoot: '/work/removed' });
		expect(resolveFileTreeRoot(a)).toBe('/work/app');
		expect(isBrowsingAdditionalDirectory(a)).toBe(false);
	});

	it('falls back when the grant no longer has any access', () => {
		expect(resolveFileTreeRoot(agent({ fileTreeRoot: '/work/parked' }))).toBe('/work/app');
	});

	it('does not count a grant that IS the working directory as browsing', () => {
		const a = agent({
			fileTreeRoot: '/work/app',
			additionalDirectories: [{ path: '/work/app/', read: true, write: true }],
		});
		expect(isBrowsingAdditionalDirectory(a)).toBe(false);
	});
});

describe('fileTreeRootOptions', () => {
	it('lists the working directory first, then each reachable grant with its access', () => {
		expect(fileTreeRootOptions(agent())).toEqual([
			{ path: '/work/app', isWorkingDirectory: true, read: true, write: true },
			{ path: '/work/shared', isWorkingDirectory: false, read: true, write: true },
			{
				path: '/work/docs',
				isWorkingDirectory: false,
				read: true,
				write: false,
				description: 'Reference docs',
			},
			{ path: '/work/outbox', isWorkingDirectory: false, read: false, write: true },
		]);
	});

	it('is empty when there is nothing to switch to, so the switcher hides', () => {
		expect(fileTreeRootOptions(agent({ additionalDirectories: undefined }))).toEqual([]);
		expect(
			fileTreeRootOptions(
				agent({ additionalDirectories: [{ path: '/work/parked', read: false, write: false }] })
			)
		).toEqual([]);
		expect(
			fileTreeRootOptions(
				agent({ additionalDirectories: [{ path: '/work/app/', read: true, write: true }] })
			)
		).toEqual([]);
	});
});

describe('describeDirectoryAccess', () => {
	it('names each access combination', () => {
		expect(describeDirectoryAccess({ read: true, write: true })).toBe('read-write');
		expect(describeDirectoryAccess({ read: true, write: false })).toBe('read-only');
		expect(describeDirectoryAccess({ read: false, write: true })).toBe('write-only');
	});
});
