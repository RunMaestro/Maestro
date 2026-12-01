/**
 * Which directory an agent's Files panel shows.
 *
 * By default the panel lists the agent's working directory. When the agent has
 * Additional Directories, the user can point the panel at one of them instead
 * (the `⋯` switcher beside the path, or `maestro-cli files-root`). That choice
 * is stored on the agent as `fileTreeRoot` and only changes what the panel
 * lists: the agent still runs in its working directory.
 *
 * A stored root is honored only while it is still one of the agent's
 * Additional Directories with some access. Remove the grant and the panel falls
 * back to the working directory on its own, with no cleanup pass needed.
 *
 * Pure and CLI-safe, so the renderer and `maestro-cli` resolve it the same way.
 */

import type { AdditionalDirectory } from './types';
import { dirsWithAnyAccess } from './additionalDirectories';
import { isSameDirectory } from './sameDirectory';

/** The agent fields the Files panel root is resolved from. */
export interface FileTreeRootFields {
	cwd: string;
	projectRoot?: string;
	fileTreeRoot?: string;
	additionalDirectories?: AdditionalDirectory[];
}

/** One directory the Files panel can show. */
export interface FileTreeRootOption {
	path: string;
	/** True for the agent's own working directory (always the first option). */
	isWorkingDirectory: boolean;
	/** The agent's access to this directory. The working directory is read-write. */
	read: boolean;
	write: boolean;
	description?: string;
}

/** The agent's working directory: what the Files panel shows by default. */
export function workingDirectoryOf(
	fields: Pick<FileTreeRootFields, 'cwd' | 'projectRoot'>
): string {
	return fields.projectRoot || fields.cwd;
}

/**
 * The Additional Directory entry matching `path`, or undefined when `path` is
 * not one the agent can reach. Entries with neither read nor write are
 * excluded, matching what the agent itself is granted.
 */
export function findBrowsableDirectory(
	dirs: AdditionalDirectory[] | undefined,
	path: string | undefined
): AdditionalDirectory | undefined {
	if (!path) return undefined;
	return dirsWithAnyAccess(dirs).find((d) => isSameDirectory(d.path, path));
}

/** The additional directory the panel is browsing, or undefined on the working directory. */
export function browsedAdditionalDirectory(
	fields: FileTreeRootFields
): AdditionalDirectory | undefined {
	if (isSameDirectory(fields.fileTreeRoot, workingDirectoryOf(fields))) return undefined;
	return findBrowsableDirectory(fields.additionalDirectories, fields.fileTreeRoot);
}

/** The absolute directory the Files panel lists. Tree-relative paths join onto this. */
export function resolveFileTreeRoot(fields: FileTreeRootFields): string {
	return browsedAdditionalDirectory(fields)?.path ?? workingDirectoryOf(fields);
}

/** Whether the Files panel is showing an additional directory, not the working directory. */
export function isBrowsingAdditionalDirectory(fields: FileTreeRootFields): boolean {
	return browsedAdditionalDirectory(fields) !== undefined;
}

/**
 * Every directory the Files panel can switch to: the working directory first,
 * then each Additional Directory with some access. Empty when the agent has no
 * such directories, which is the signal to hide the switcher entirely.
 */
export function fileTreeRootOptions(fields: FileTreeRootFields): FileTreeRootOption[] {
	const workingDirectory = workingDirectoryOf(fields);
	// An Additional Directory that IS the working directory adds nothing to switch to.
	const extra = dirsWithAnyAccess(fields.additionalDirectories).filter(
		(d) => !isSameDirectory(d.path, workingDirectory)
	);
	if (extra.length === 0) return [];
	return [
		{ path: workingDirectory, isWorkingDirectory: true, read: true, write: true },
		...extra.map((d) => ({
			path: d.path,
			isWorkingDirectory: false,
			read: d.read,
			write: d.write,
			...(d.description ? { description: d.description } : {}),
		})),
	];
}

/** Short access label for a directory: `read-write`, `read-only` or `write-only`. */
export function describeDirectoryAccess(access: { read: boolean; write: boolean }): string {
	if (access.read && access.write) return 'read-write';
	return access.write ? 'write-only' : 'read-only';
}
