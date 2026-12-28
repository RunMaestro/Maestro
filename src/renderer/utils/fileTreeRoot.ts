/**
 * Pointing an agent's Files panel at another directory (renderer side).
 *
 * Which directory the panel shows is resolved by `src/shared/fileTreeRoot.ts`.
 * This module owns the two things only the renderer does with that answer:
 * switching the panel (clearing the old tree so the loader scans the new root)
 * and handing cwd-relative consumers a tree they can trust.
 */

import type { Session } from '../types';
import type { FileNode } from '../types/fileTree';
import { unloadedFileTreeState } from '../../shared/fileTreeCache';
import {
	findBrowsableDirectory,
	isBrowsingAdditionalDirectory,
	resolveFileTreeRoot,
} from '../../shared/fileTreeRoot';

/**
 * Session fields that describe the file tree of ONE directory. Cleared together
 * whenever the panel's root changes, so nothing from the previous directory
 * (its tree, expansion, scan stats, truncation) is shown against the new one.
 *
 * The scan fields come from `unloadedFileTreeState()`, the one list that
 * persistence, restore and relocation already reset through, so a new scan
 * field cannot be missed here. It resets `fileTreeLoading` to false: the
 * auto-loader skips a session while it is set, so a load still in flight for
 * the old root would otherwise block the fresh one. The loader refuses to write
 * a scan whose root no longer matches the session, which covers that old
 * request landing late.
 */
export const CLEARED_FILE_TREE_STATE = {
	...unloadedFileTreeState(),
	fileExplorerExpanded: [],
	fileExplorerScrollPos: 0,
} satisfies Partial<Session>;

/**
 * Return `session` with its Files panel pointed at `root`: one of its
 * Additional Directories, or `null` for the working directory. Returns the
 * session untouched when the panel already shows that directory, and throws
 * when `root` is not an Additional Directory the agent can reach, so a caller
 * (the switcher, the CLI) can never park the panel on an arbitrary path.
 */
export function withFileTreeRoot(session: Session, root: string | null): Session {
	let next: string | undefined;
	if (root !== null) {
		const dir = findBrowsableDirectory(session.additionalDirectories, root);
		if (!dir) throw new Error(`Not an additional directory of this agent: ${root}`);
		next = dir.path;
	}
	const target = resolveFileTreeRoot({ ...session, fileTreeRoot: next });
	if (target === resolveFileTreeRoot(session)) {
		// Same directory on screen. Still store the canonical value so a stale
		// root left by a removed grant does not linger in the persisted agent.
		return session.fileTreeRoot === next ? session : { ...session, fileTreeRoot: next };
	}
	return { ...session, fileTreeRoot: next, ...CLEARED_FILE_TREE_STATE };
}

const EMPTY_TREE: FileNode[] = [];

/**
 * The agent's file tree when it describes the WORKING directory, else an empty
 * tree. For consumers that resolve tree paths against the agent's cwd (chat
 * file links, @mentions, tab completion): while the Files panel browses an
 * additional directory its tree is relative to that directory, and matching it
 * against cwd-relative text would link or suggest the wrong files. The empty
 * array is a stable reference so memos keyed on it stay valid.
 */
export function workingDirectoryFileTree(
	session: Pick<Session, 'cwd' | 'projectRoot' | 'fileTreeRoot' | 'additionalDirectories'> & {
		fileTree?: FileNode[];
	}
): FileNode[] | undefined {
	return isBrowsingAdditionalDirectory(session) ? EMPTY_TREE : session.fileTree;
}
