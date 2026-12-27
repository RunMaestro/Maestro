/**
 * The Dataview render cache on disk (`src/shared/dataview/renderCache.ts`). One JSON file per note under
 * `<userData>/dataview-render-cache/`, named by the SHA-1 of `(sshRemoteId, filePath)`. A file holds the note's
 * content hash and each block's last output, keyed by the SHA-1 of `(kind, source)`, with the time it was rendered
 * and the fingerprint of the vault it was rendered from (`VaultIndex.fingerprint()`), which tells whether it is
 * still current.
 *
 * A put for another content hash than the file holds starts the file over: the outputs of an older text of the
 * note are never asked for again. A note keeps at most {@link DATAVIEW_RENDER_CACHE_MAX_BLOCKS} outputs and an
 * output at most {@link DATAVIEW_RENDER_CACHE_MAX_VALUE_BYTES}; past either, the block simply runs every time.
 * A file that is not the cache's shape reads as a miss and is replaced by the next put.
 */

import * as crypto from 'crypto';
import * as path from 'path';
import { promises as fs } from 'fs';
import type {
	DataviewRenderCacheHit,
	DataviewRenderCacheKey,
	DataviewRenderKind,
} from '../../shared/dataview/renderCache';
import { serializedJsonByteLength } from '../../shared/jsonUtils';
import { isPathAtOrUnderRoot, normalizeWorktreePath } from '../../shared/worktreePaths';
import { atomicWriteFile, createKeyedWriteQueue } from '../utils/atomic-json-store';

/** The folder under userData that holds the render cache. */
export const DATAVIEW_RENDER_CACHE_DIR_NAME = 'dataview-render-cache';

/**
 * Bump when a cached output changes shape, or when the guest draws the same source differently (the cache keeps
 * its HTML): a file of another version reads as a miss.
 */
export const DATAVIEW_RENDER_CACHE_VERSION = 3;

/** The largest output kept, as JSON. */
export const DATAVIEW_RENDER_CACHE_MAX_VALUE_BYTES = 4 * 1024 * 1024;

/** The most outputs one note keeps. */
export const DATAVIEW_RENDER_CACHE_MAX_BLOCKS = 64;

/** A block's place in the cache once main has resolved the note's host. */
export interface DataviewRenderCacheEntryKey extends Omit<DataviewRenderCacheKey, 'agentId'> {
	sshRemoteId: string | null;
}

/** What the cache keeps for one block. */
export interface DataviewRenderCacheEntry extends DataviewRenderCacheHit {
	/** The vault's fingerprint when the output was computed; null when the vault changed under the run. */
	fingerprint: string | null;
}

interface CachedBlock extends DataviewRenderCacheEntry {
	kind: DataviewRenderKind;
}

interface NoteCacheFile {
	version: number;
	filePath: string;
	sshRemoteId: string | null;
	contentHash: string;
	blocks: Record<string, CachedBlock>;
}

export interface DataviewRenderCache {
	/** The block's cached output for exactly this content of the note, or null. */
	get(key: DataviewRenderCacheEntryKey): Promise<DataviewRenderCacheEntry | null>;
	/** Keep a block's output for this content of the note. False when it was too large to keep. */
	put(
		key: DataviewRenderCacheEntryKey,
		value: unknown,
		fingerprint: string | null
	): Promise<boolean>;
	/** Drop the cached outputs of every note at or under `root` on that host. */
	clearUnder(root: string, sshRemoteId: string | null): Promise<void>;
}

function sha1(text: string): string {
	return crypto.createHash('sha1').update(text).digest('hex');
}

function noteFileName(filePath: string, sshRemoteId: string | null): string {
	return `${sha1(`${sshRemoteId ?? ''}\0${filePath}`)}.json`;
}

function blockKey(kind: DataviewRenderKind, source: string): string {
	return sha1(`${kind}\0${source}`);
}

function isNoteCacheFile(value: unknown): value is NoteCacheFile {
	if (!value || typeof value !== 'object') return false;
	const record = value as Record<string, unknown>;
	return (
		record.version === DATAVIEW_RENDER_CACHE_VERSION &&
		typeof record.filePath === 'string' &&
		(record.sshRemoteId === null || typeof record.sshRemoteId === 'string') &&
		typeof record.contentHash === 'string' &&
		!!record.blocks &&
		typeof record.blocks === 'object' &&
		!Array.isArray(record.blocks)
	);
}

/** A cache in the folder `dir()` answers; null turns the cache off (no userData yet). */
export function createDataviewRenderCache(dir: () => string | null): DataviewRenderCache {
	const writes = createKeyedWriteQueue();
	/** Reads in flight by file: the blocks of a note ask together, and one parse answers them all. */
	const reads = new Map<string, Promise<NoteCacheFile | null>>();

	function readNoteShared(file: string): Promise<NoteCacheFile | null> {
		const pending = reads.get(file);
		if (pending) return pending;
		const read = readNote(file).finally(() => {
			if (reads.get(file) === read) reads.delete(file);
		});
		reads.set(file, read);
		return read;
	}

	async function readNote(file: string): Promise<NoteCacheFile | null> {
		let text: string;
		try {
			text = await fs.readFile(file, 'utf8');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
			throw error;
		}
		try {
			const parsed: unknown = JSON.parse(text);
			return isNoteCacheFile(parsed) ? parsed : null;
		} catch {
			// A torn or foreign file is a miss; the next put replaces it.
			return null;
		}
	}

	function fileFor(
		key: Pick<DataviewRenderCacheEntryKey, 'filePath' | 'sshRemoteId'>
	): string | null {
		const folder = dir();
		return folder ? path.join(folder, noteFileName(key.filePath, key.sshRemoteId)) : null;
	}

	return {
		async get(key) {
			const file = fileFor(key);
			if (!file) return null;
			const note = await readNoteShared(file);
			if (!note || note.contentHash !== key.contentHash || note.filePath !== key.filePath)
				return null;
			const block = note.blocks[blockKey(key.kind, key.source)];
			if (!block || block.kind !== key.kind) return null;
			return {
				value: block.value,
				renderedAt: block.renderedAt,
				fingerprint: block.fingerprint,
			};
		},

		async put(key, value, fingerprint) {
			const file = fileFor(key);
			if (!file) return false;
			const renderedAt = Date.now();
			const size = serializedJsonByteLength(value);
			if (size === null || size > DATAVIEW_RENDER_CACHE_MAX_VALUE_BYTES) return false;
			return writes.enqueue(file, async () => {
				const existing = await readNote(file);
				const note: NoteCacheFile =
					existing && existing.contentHash === key.contentHash && existing.filePath === key.filePath
						? existing
						: {
								version: DATAVIEW_RENDER_CACHE_VERSION,
								filePath: key.filePath,
								sshRemoteId: key.sshRemoteId,
								contentHash: key.contentHash,
								blocks: {},
							};
				const id = blockKey(key.kind, key.source);
				if (
					!(id in note.blocks) &&
					Object.keys(note.blocks).length >= DATAVIEW_RENDER_CACHE_MAX_BLOCKS
				) {
					return false;
				}
				note.blocks[id] = { kind: key.kind, renderedAt, fingerprint, value };
				await fs.mkdir(path.dirname(file), { recursive: true });
				await atomicWriteFile(file, JSON.stringify(note));
				// A read that started before this write holds the old file: the next one reads again.
				reads.delete(file);
				return true;
			});
		},

		async clearUnder(root, sshRemoteId) {
			const folder = dir();
			if (!folder) return;
			let names: string[];
			try {
				names = await fs.readdir(folder);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
				throw error;
			}
			// A remote path keeps its backslashes; a local Windows path folds them.
			const posix = sshRemoteId !== null;
			const base = normalizeWorktreePath(root, posix);
			for (const name of names) {
				if (!name.endsWith('.json')) continue;
				const file = path.join(folder, name);
				await writes.enqueue(file, async () => {
					const note = await readNote(file);
					if (!note) return;
					if ((note.sshRemoteId ?? null) !== sshRemoteId) return;
					if (!isPathAtOrUnderRoot(normalizeWorktreePath(note.filePath, posix), base)) return;
					await fs.rm(file, { force: true });
					reads.delete(file);
				});
			}
		},
	};
}
