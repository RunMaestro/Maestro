/**
 * Switching the Files panel root must clear the previous directory's tree so
 * the loader scans the new one, refuse any path that is not one of the agent's
 * Additional Directories, and keep cwd-relative consumers (chat links,
 * @mentions, completion) off a tree that describes another directory.
 */
import { describe, it, expect } from 'vitest';
import {
	CLEARED_FILE_TREE_STATE,
	withFileTreeRoot,
	workingDirectoryFileTree,
} from '../../../renderer/utils/fileTreeRoot';
import { createMockSession } from '../../helpers/mockSession';
import type { FileNode } from '../../../renderer/types/fileTree';

const tree: FileNode[] = [{ name: 'a.ts', type: 'file' }];

const agent = (overrides = {}) =>
	createMockSession({
		cwd: '/work/app',
		projectRoot: '/work/app',
		additionalDirectories: [
			{ path: '/work/shared', read: true, write: false },
			{ path: '/work/parked', read: false, write: false },
		],
		fileTree: tree,
		fileExplorerExpanded: ['src'],
		fileTreeStats: { fileCount: 1, folderCount: 0, totalSize: 1 },
		...overrides,
	});

describe('withFileTreeRoot', () => {
	it('switches to an additional directory and clears the old tree state', () => {
		const next = withFileTreeRoot(agent(), '/work/shared/');
		expect(next.fileTreeRoot).toBe('/work/shared');
		expect(next).toMatchObject(CLEARED_FILE_TREE_STATE);
	});

	it('switches back to the working directory on null', () => {
		const next = withFileTreeRoot(agent({ fileTreeRoot: '/work/shared' }), null);
		expect(next.fileTreeRoot).toBeUndefined();
		expect(next.fileTree).toEqual([]);
	});

	it('returns the same session when the panel already shows that directory', () => {
		const session = agent({ fileTreeRoot: '/work/shared' });
		expect(withFileTreeRoot(session, '/work/shared')).toBe(session);
		const onMain = agent();
		expect(withFileTreeRoot(onMain, null)).toBe(onMain);
	});

	it('drops a stale root without reloading when the panel already fell back', () => {
		// The grant was removed: the panel already shows the working directory.
		const session = agent({ fileTreeRoot: '/work/removed' });
		const next = withFileTreeRoot(session, null);
		expect(next.fileTreeRoot).toBeUndefined();
		expect(next.fileTree).toBe(tree);
	});

	it('throws for a path that is not a reachable additional directory', () => {
		expect(() => withFileTreeRoot(agent(), '/etc')).toThrow(
			'Not an additional directory of this agent: /etc'
		);
		expect(() => withFileTreeRoot(agent(), '/work/parked')).toThrow();
	});
});

describe('workingDirectoryFileTree', () => {
	it('is the tree while the panel shows the working directory', () => {
		expect(workingDirectoryFileTree(agent())).toBe(tree);
	});

	it('is a stable empty tree while the panel browses an additional directory', () => {
		const browsing = agent({ fileTreeRoot: '/work/shared' });
		const first = workingDirectoryFileTree(browsing);
		expect(first).toEqual([]);
		expect(workingDirectoryFileTree(browsing)).toBe(first);
	});
});
