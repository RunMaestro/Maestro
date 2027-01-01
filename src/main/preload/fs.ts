/**
 * Preload API for filesystem operations
 *
 * Provides the window.maestro.fs namespace for:
 * - Reading directories and files
 * - File stats and sizes
 * - Writing, renaming, and deleting files
 * - SSH remote support for all operations
 */

import { ipcRenderer, webUtils } from 'electron';
import { bindInvoke } from './ipc-helpers';
import type { DirectoryEntry, RemoteCopyWatchResult } from '../../shared/types';
export type { DirectoryEntry } from '../../shared/types';

/**
 * File stat information
 */
export interface FileStat {
	size: number;
	createdAt: string;
	modifiedAt: string;
	isDirectory: boolean;
	isFile: boolean;
}

/**
 * Directory size information
 */
export interface DirectorySizeInfo {
	totalSize: number;
	fileCount: number;
	folderCount: number;
}

/**
 * Item count information
 */
export interface ItemCountInfo {
	fileCount: number;
	folderCount: number;
}

/**
 * Options for a single-round-trip local tree walk.
 */
export interface LocalTreeScanOptions {
	/** Hard recursion depth cap. */
	maxDepth: number;
	/** Soft cap on file entries. Folders are exempt. Omit for unlimited. */
	maxEntries?: number;
	/** Cap on always-visible (`.maestro`) file entries. Omit for default ceiling; `null` for unlimited. */
	alwaysVisibleMaxEntries?: number | null;
	/** Ignore patterns. Omit to use the local defaults. */
	ignorePatterns?: string[];
	/** Exact case-sensitive directory names to prune before descending. */
	exactIgnoreDirs?: string[];
	/** Whether to merge the root `.gitignore` into the ignore patterns. */
	honorGitignore?: boolean;
	/** Expanded folders (root-relative, `/`-joined) that are read past `maxDepth`. */
	expandedPaths?: string[];
}

/**
 * Result of a single-round-trip local tree walk.
 */
export interface LocalTreeScanResult {
	tree: LocalTreeScanNode[];
	truncated: boolean;
	alwaysVisibleTruncatedOnly?: boolean;
	filesFound: number;
	directoriesScanned: number;
}

/** A node in a {@link LocalTreeScanResult}. */
export interface LocalTreeScanNode {
	name: string;
	type: 'file' | 'folder';
	children?: LocalTreeScanNode[];
}

/**
 * Options for batched remote tree enumeration.
 */
export interface ListTreeRemoteOptions {
	maxDepth?: number;
	ignorePatterns?: string[];
	excludePaths?: string[];
	maxFiles?: number;
}

/**
 * Result of batched remote tree enumeration. Paths are relative to the
 * requested root, with no leading `./` or `/`.
 */
export interface ListTreeRemoteResult {
	directories: string[];
	files: string[];
	truncated: boolean;
}

/** Single directory request inside a multi-path {@link ListTreeBatchRemote} call. */
export interface ListTreeRemoteBatchEntry {
	rootPath: string;
	options?: ListTreeRemoteOptions;
}

/** Per-path outcome inside a multi-path {@link ListTreeBatchRemote} call. */
export interface ListTreeRemoteBatchItemResult {
	success: boolean;
	data?: ListTreeRemoteResult;
	error?: string;
}

const invoke = bindInvoke('fs');

/**
 * Creates the filesystem API object for preload exposure
 */
export function createFsApi() {
	return {
		/** Get the user's home directory */
		homeDir: invoke<[], string>('homeDir'),

		/** Read directory contents */
		readDir: invoke<[dirPath: string, sshRemoteId?: string], DirectoryEntry[]>('readDir'),

		/** Enumerate a remote directory tree in a single SSH round-trip. SSH-only. */
		listTreeRemote: invoke<
			[rootPath: string, sshRemoteId: string, options: ListTreeRemoteOptions],
			ListTreeRemoteResult
		>('listTreeRemote'),

		/** Enumerate multiple remote directories in a single SSH shell invocation. SSH-only. */
		listTreeBatchRemote: invoke<
			[entries: ListTreeRemoteBatchEntry[], sshRemoteId: string],
			ListTreeRemoteBatchItemResult[]
		>('listTreeBatchRemote'),

		/** Read file contents (cancellable over SSH via requestId). */
		readFile: invoke<[filePath: string, sshRemoteId?: string, requestId?: string], string | null>(
			'readFile'
		),

		/** Cancel an in-flight remote `readFile` by requestId. No-op if unknown. */
		cancelReadFile: invoke<[requestId: string], void>('cancelReadFile'),

		/** Download a remote SSH file to local disk (binary-safe). */
		downloadRemoteFile: invoke<
			[remotePath: string, sshRemoteId: string, localDestPath?: string],
			{ success: boolean; path: string }
		>('downloadRemoteFile'),

		/** Watch the temp copy `downloadRemoteFile` fetched and sync edits back to the remote. */
		watchRemoteCopy: invoke<[remotePath: string, sshRemoteId: string], RemoteCopyWatchResult>(
			'watchRemoteCopy'
		),

		/** Download a remote SSH folder to a local temp directory. */
		downloadRemoteFolder: invoke<
			[remotePath: string, sshRemoteId: string],
			{ success: boolean; path: string; fileCount: number }
		>('downloadRemoteFolder'),

		/** Write file contents */
		writeFile: invoke<
			[filePath: string, content: string, sshRemoteId?: string],
			{ success: boolean }
		>('writeFile'),

		/** Write a base64 data URL to disk as raw binary. */
		writeImageFile: invoke<
			[filePath: string, dataUrl: string, sshRemoteId?: string],
			{ success: boolean }
		>('writeImageFile'),

		/** Create a directory (recursive) */
		mkdir: invoke<[dirPath: string, sshRemoteId?: string], { success: boolean }>('mkdir'),

		/** Get file/directory stats. Resolves to null when the path does not exist. */
		stat: invoke<[filePath: string, sshRemoteId?: string], FileStat | null>('stat'),

		/** Walk a local directory tree in a single round-trip. */
		readDirTree: invoke<[dirPath: string, options: LocalTreeScanOptions], LocalTreeScanResult>(
			'readDirTree'
		),

		/** Get directory size information */
		directorySize: invoke<
			[dirPath: string, sshRemoteId?: string, ignorePatterns?: string[], honorGitignore?: boolean],
			DirectorySizeInfo
		>('directorySize'),

		/** Fetch an image from URL and return as base64 */
		fetchImageAsBase64: invoke<[url: string], string | null>('fetchImageAsBase64'),

		/** Rename a file or directory */
		rename: invoke<[oldPath: string, newPath: string, sshRemoteId?: string], { success: boolean }>(
			'rename'
		),

		/** Delete a file or directory */
		delete: invoke<
			[targetPath: string, options?: { recursive?: boolean; sshRemoteId?: string }],
			{ success: boolean }
		>('delete'),

		/** Delete a batch of files/directories in a single IPC call. */
		deleteMany: invoke<
			[targetPaths: string[], options?: { recursive?: boolean; sshRemoteId?: string }],
			{ results: Array<{ path: string; success: boolean; error?: string }> }
		>('deleteMany'),

		/** Zip a folder into a `.zip` written beside it in its parent directory. */
		compressFolder: invoke<
			[folderPath: string, options?: { sshRemoteId?: string }],
			{ success: boolean; path: string; name: string }
		>('compressFolder'),

		/** Count files and folders in a directory */
		countItems: invoke<[dirPath: string, sshRemoteId?: string], ItemCountInfo>('countItems'),

		/** Copy a file or folder from a local source path into a local or remote destination. */
		copyPath: invoke<
			[
				sourcePath: string,
				destPath: string,
				options?: { overwrite?: boolean; sshRemoteId?: string },
			],
			{ success: boolean }
		>('copyPath'),

		/** Start an OS-level file drag-out from local paths. */
		startDragOut: (paths: string[]): void => {
			ipcRenderer.send('fs:startDragOut', paths);
		},

		/** Resolve the absolute filesystem path of a dropped/selected `File`. */
		getPathForFile: (file: File): string => {
			try {
				return webUtils.getPathForFile(file);
			} catch {
				return '';
			}
		},

		/**
		 * Resolve (and lazily create) the user-private scratch directory used by
		 * Quick Chat scratchpad sessions.
		 */
		getQuickChatDir: (): Promise<string> => ipcRenderer.invoke('fs:getQuickChatDir'),
	};
}

/**
 * TypeScript type for the filesystem API
 */
export type FsApi = ReturnType<typeof createFsApi>;
