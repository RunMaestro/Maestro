/**
 * Canonical Storage Filesystem Adapter (`StorageFs`)
 *
 * Unifies local `fs/promises` and SSH `remote-fs.ts` behind one async surface
 * so session storage implementations share discovery, metadata reads, and
 * path joining across local and SSH-remote execution without duplicating logic.
 */

import fs from 'fs/promises';
import path from 'path';
import type { SshRemoteConfig } from '../../shared/types';
import { readDirRemote, readFileRemote, statRemote } from '../utils/remote-fs';

export interface StorageDirEntry {
	name: string;
	isDirectory: boolean;
	isSymlink: boolean;
}

export interface StorageStat {
	size: number;
	mtimeMs: number;
	birthtimeMs?: number;
	isDirectory: boolean;
}

export interface StorageFs {
	readonly isRemote: boolean;
	pathJoin(...segments: string[]): string;
	exists(targetPath: string): Promise<boolean>;
	readFile(filePath: string): Promise<string | null>;
	readJson<T>(filePath: string): Promise<T | null>;
	listDir(dirPath: string, onError?: (error: unknown) => void): Promise<StorageDirEntry[] | null>;
	listJsonFiles(dirPath: string): Promise<string[]>;
	stat(targetPath: string): Promise<StorageStat | null>;
}

function createLocalStorageFs(): StorageFs {
	const readFile = async (filePath: string): Promise<string | null> => {
		try {
			return await fs.readFile(filePath, 'utf-8');
		} catch {
			return null;
		}
	};

	const listDir = async (
		dirPath: string,
		onError?: (error: unknown) => void
	): Promise<StorageDirEntry[] | null> => {
		let rawEntries: Array<
			string | { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }
		>;
		try {
			rawEntries = (await fs.readdir(dirPath, { withFileTypes: true })) as unknown as Array<
				string | { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }
			>;
		} catch (error) {
			onError?.(error);
			return null;
		}

		const entries: StorageDirEntry[] = [];
		for (const raw of rawEntries) {
			if (typeof raw === 'string') {
				let isDirectory = false;
				try {
					const s = await fs.stat(path.join(dirPath, raw));
					isDirectory = typeof s?.isDirectory === 'function' ? s.isDirectory() : false;
				} catch (error) {
					onError?.(error);
					continue;
				}
				entries.push({ name: raw, isDirectory, isSymlink: false });
			} else {
				const isSymlink = raw.isSymbolicLink();
				let isDirectory = raw.isDirectory();
				if (isSymlink) {
					try {
						const s = await fs.stat(path.join(dirPath, raw.name));
						isDirectory = typeof s?.isDirectory === 'function' ? s.isDirectory() : false;
					} catch (error) {
						onError?.(error);
						isDirectory = false;
					}
				}
				entries.push({
					name: raw.name,
					isDirectory,
					isSymlink,
				});
			}
		}
		return entries;
	};

	return {
		isRemote: false,
		pathJoin: (...segments: string[]) => path.join(...segments),
		exists: async (targetPath: string) => {
			try {
				await fs.access(targetPath);
				return true;
			} catch {
				return false;
			}
		},
		readFile,
		readJson: async <T>(filePath: string): Promise<T | null> => {
			const content = await readFile(filePath);
			if (!content) return null;
			try {
				return JSON.parse(content) as T;
			} catch {
				return null;
			}
		},
		listDir,
		listJsonFiles: async (dirPath: string): Promise<string[]> => {
			const entries = await listDir(dirPath);
			if (!entries) return [];
			return entries
				.filter((entry) => !entry.isDirectory && entry.name.endsWith('.json'))
				.map((entry) => entry.name);
		},
		stat: async (targetPath: string): Promise<StorageStat | null> => {
			try {
				const s = await fs.stat(targetPath);
				if (!s) return null;
				return {
					size: s.size,
					mtimeMs: s.mtimeMs,
					birthtimeMs: s.birthtime?.getTime?.(),
					isDirectory: typeof s.isDirectory === 'function' ? s.isDirectory() : false,
				};
			} catch {
				return null;
			}
		},
	};
}

function createRemoteStorageFs(sshConfig: SshRemoteConfig): StorageFs {
	const readFile = async (filePath: string): Promise<string | null> => {
		try {
			const result = await readFileRemote(filePath, sshConfig);
			return result.success && typeof result.data === 'string' ? result.data : null;
		} catch {
			return null;
		}
	};

	const listDir = async (dirPath: string): Promise<StorageDirEntry[] | null> => {
		try {
			const result = await readDirRemote(dirPath, sshConfig);
			if (!result.success || !result.data) return null;
			return result.data.map((entry) => ({
				name: entry.name,
				isDirectory: entry.isDirectory,
				isSymlink: entry.isSymlink,
			}));
		} catch {
			return null;
		}
	};

	return {
		isRemote: true,
		pathJoin: (...segments: string[]) => {
			// Concatenate remote POSIX segments without collapsing `..` or `~`,
			// leaving symlink and home-relative resolution to the remote host.
			const parts = segments.filter((segment) => segment.length > 0);
			if (parts.length === 0) return '.';
			let joined = parts[0];
			for (let i = 1; i < parts.length; i++) {
				const next = parts[i].replace(/^\/+/, '');
				if (!next) continue;
				joined = joined.endsWith('/') ? `${joined}${next}` : `${joined}/${next}`;
			}
			return joined;
		},
		exists: async (targetPath: string) => {
			const result = await statRemote(targetPath, sshConfig);
			return result.success;
		},
		readFile,
		readJson: async <T>(filePath: string): Promise<T | null> => {
			const content = await readFile(filePath);
			if (!content) return null;
			try {
				return JSON.parse(content) as T;
			} catch {
				return null;
			}
		},
		listDir,
		listJsonFiles: async (dirPath: string): Promise<string[]> => {
			const entries = await listDir(dirPath);
			if (!entries) return [];
			return entries
				.filter((entry) => !entry.isDirectory && entry.name.endsWith('.json'))
				.map((entry) => entry.name);
		},
		stat: async (targetPath: string): Promise<StorageStat | null> => {
			const result = await statRemote(targetPath, sshConfig);
			if (!result.success || !result.data) return null;
			return {
				size: result.data.size,
				mtimeMs: result.data.mtime,
				isDirectory: result.data.isDirectory,
			};
		},
	};
}

const localStorageFs = createLocalStorageFs();

/**
 * Return a `StorageFs` targeting either the local filesystem or the given SSH remote.
 */
export function createStorageFs(sshConfig?: SshRemoteConfig): StorageFs {
	return sshConfig ? createRemoteStorageFs(sshConfig) : localStorageFs;
}
