/**
 * Store I/O without `electron-store` (gap L5).
 *
 * The desktop persists its documents through `electron-store`, which is `conf`
 * underneath. A headless runtime has no Electron, so it reads and writes the
 * same files itself, and the files must stay interchangeable: the desktop opens
 * what the runtime wrote, and the runtime opens what the desktop wrote.
 *
 * - **Format.** What conf writes: `JSON.stringify(doc, null, '\t')`, UTF-8, no
 *   BOM, no trailing newline.
 * - **Round trip (DD-5).** A caller changes only the keys it owns on the object
 *   it read and writes that object back. `JSON.parse` keeps string keys in file
 *   order, so a conf-written file comes back byte-identical outside the changed
 *   keys, and a key this build has never heard of survives.
 * - **Atomic.** Every write goes through `atomicWriteFile` (temp file in the
 *   same directory, then rename), after `assertSerializedJsonIsSafe`.
 * - **Schema (DD-6).** A document may carry a top-level integer
 *   `maestroSchemaVersion` (absent means 1). A write to a file whose marker is
 *   newer than this build knows is refused: a build that does not understand a
 *   shape must not rewrite it. The library never stamps the marker itself,
 *   because stamping would break byte identity and tell no current build
 *   anything.
 * - **Wipe backup.** Replacing a non-empty registry (sessions, groups) with an
 *   empty one first snapshots the old list beside the store.
 * - **Corrupt.** Reads report a corrupt file and leave it alone. Quarantining it
 *   is a separate, explicit act (`quarantineStoreFile`).
 *
 * Writes are serialized per file, so two commands racing on one document cannot
 * interleave a read-modify-write. Fencing (is this process still the writer?)
 * belongs to the caller: it runs before `writeStoreDocument`.
 */

import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { isRecord } from '../../typeGuards';

import { assertSerializedJsonIsSafe } from '../../jsonUtils';
import { createKeyedWriteQueue } from '../../keyedWriteQueue';
import { atomicWriteFile, atomicWriteJson } from './atomic-write';
import { corruptStorePath, parseStoreJson } from './corrupt-store';
import {
	classifyReadError,
	classifyStoreContent,
	type ShapeCheck,
	type StoreReadResult,
} from './read-stores';

/** Top-level key of the optional schema marker. */
export const STORE_SCHEMA_KEY = 'maestroSchemaVersion';

/** The newest document schema this build knows. Absent in a file means 1. */
export const KNOWN_STORE_SCHEMA_VERSION = 1;

/** Written beside `maestro-sessions.json` when an empty registry replaces a non-empty one. */
export const SESSIONS_BACKUP_FILENAME = 'maestro-sessions.backup.json';

/** Written beside `maestro-groups.json` when an empty registry replaces a non-empty one. */
export const GROUPS_BACKUP_FILENAME = 'maestro-groups.backup.json';

/** A store whose list is the only copy of what it holds, and where its backup goes. */
export interface RegistrySpec {
	/** Top-level key holding the list (`sessions`, `groups`). */
	listKey: string;
	backupFilename: string;
}

export const SESSIONS_REGISTRY: RegistrySpec = {
	listKey: 'sessions',
	backupFilename: SESSIONS_BACKUP_FILENAME,
};

export const GROUPS_REGISTRY: RegistrySpec = {
	listKey: 'groups',
	backupFilename: GROUPS_BACKUP_FILENAME,
};

/** A write the library refuses because the file belongs to a newer build. */
export class StoreWriteError extends Error {
	readonly code = 'store-too-new';
	constructor(
		readonly file: string,
		/** The marker the file carries. */
		readonly version: number,
		/** The newest schema this build knows. */
		readonly knownVersion: number
	) {
		super(
			`${path.basename(file)} uses store schema ${version}, newer than this build knows ` +
				`(${knownVersion}). Update maestro-cli before writing it.`
		);
		this.name = 'StoreWriteError';
	}
}

/**
 * A document's schema version: its `maestroSchemaVersion` marker, or 1 when it
 * has none. A marker that is not a finite number is ignored rather than trusted,
 * so a garbled value cannot lock the user out of their own store.
 */
export function storeSchemaVersion(doc: unknown): number {
	if (!isRecord(doc)) return 1;
	const marker = doc[STORE_SCHEMA_KEY];
	return typeof marker === 'number' && Number.isFinite(marker) ? Math.floor(marker) : 1;
}

/** Byte window read via `openSync`/`readSync` to inspect `maestroSchemaVersion` without loading multi-MB stores. */
const SCHEMA_PREFIX_BYTES = 512;

const TOP_LEVEL_SCHEMA_REGEX = /^\t"maestroSchemaVersion":\s*(-?\d+(?:\.\d+)?)/m;

/** The marker of a file's raw text, without parsing a multi-megabyte document. */
function schemaVersionOfText(content: string): number {
	const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
	// conf writes one key per line at one tab of indent, and a JSON string cannot
	// hold a raw newline, so this can only match the real top-level key.
	const match = TOP_LEVEL_SCHEMA_REGEX.exec(text);
	if (match) return Math.floor(Number(match[1]));
	if (text.startsWith('{\n\t') || text.trim().length === 0) return 1;
	// Not in conf's layout (hand-edited): fall back to a real parse.
	const parsed = parseStoreJson<unknown>(content);
	return parsed.ok ? storeSchemaVersion(parsed.value) : 1;
}

interface ExistingSchemaInspection {
	exists: boolean;
	schemaVersion: number;
	/** Populated only if the full file was already read (small file or non-conf fallback). */
	fullText?: string;
}

interface SchemaStatSignature {
	mtimeMs: number;
	size: number;
	ctimeMs: number;
	ino: number;
}

interface CachedSchemaEntry {
	sig: SchemaStatSignature;
	schemaVersion: number;
}

const MAX_SCHEMA_CACHE_ENTRIES = 64;

/**
 * Bounded stat-validated cache of on-disk `maestroSchemaVersion` keyed by
 * resolved path. Populated ONLY from bytes actually read from an open file
 * descriptor and validated against that fd's `(mtimeMs, size, ctimeMs, ino)`.
 * Always invalidated after `atomicWriteFile` (never seeded post-write via path
 * `statSync`), so an intervening external schema upgrade is always detected and
 * refused. Errors and refused versions are never cached.
 */
const schemaVersionCache = new Map<string, CachedSchemaEntry>();

function extractStatSignature(stat: fsSync.Stats | null | undefined): SchemaStatSignature | null {
	if (
		!stat ||
		!Number.isFinite(stat.mtimeMs) ||
		!Number.isFinite(stat.size) ||
		!Number.isFinite(stat.ctimeMs) ||
		!Number.isFinite(stat.ino)
	) {
		return null;
	}
	return {
		mtimeMs: stat.mtimeMs,
		size: stat.size,
		ctimeMs: stat.ctimeMs,
		ino: stat.ino,
	};
}

function statSignatureMatches(a: SchemaStatSignature, b: SchemaStatSignature): boolean {
	return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ctimeMs === b.ctimeMs && a.ino === b.ino;
}

function setSchemaVersionCache(key: string, sig: SchemaStatSignature, schemaVersion: number): void {
	if (schemaVersionCache.has(key)) {
		schemaVersionCache.delete(key);
	} else if (schemaVersionCache.size >= MAX_SCHEMA_CACHE_ENTRIES) {
		const oldest = schemaVersionCache.keys().next().value;
		if (oldest !== undefined) schemaVersionCache.delete(oldest);
	}
	schemaVersionCache.set(key, { sig, schemaVersion });
}

/** Clear the in-process stat-validated schema version cache (primarily for tests). */
export function clearStoreSchemaCache(): void {
	schemaVersionCache.clear();
}

/**
 * Inspect the on-disk file's `maestroSchemaVersion` by first checking the
 * stat-validated cache, then reading from an open file descriptor (512-byte
 * head/tail windows, falling back to reading the remainder of the same fd when
 * neither window contains a complete marker). Only caches schema versions
 * verified against that exact fd's stat signature.
 */
function inspectExistingSchemaVersion(file: string, known: number): ExistingSchemaInspection {
	const key = path.resolve(file);
	let preSig: SchemaStatSignature | null = null;
	try {
		preSig = extractStatSignature(fsSync.statSync(file));
	} catch (error) {
		schemaVersionCache.delete(key);
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return { exists: false, schemaVersion: 1 };
		}
		throw error;
	}

	if (preSig) {
		const cached = schemaVersionCache.get(key);
		if (cached && statSignatureMatches(cached.sig, preSig)) {
			// Refresh LRU position on hit.
			schemaVersionCache.delete(key);
			schemaVersionCache.set(key, cached);
			return { exists: true, schemaVersion: cached.schemaVersion };
		}
	}
	schemaVersionCache.delete(key);

	let fd: number;
	try {
		fd = fsSync.openSync(file, 'r');
	} catch (error) {
		schemaVersionCache.delete(key);
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return { exists: false, schemaVersion: 1 };
		}
		throw error;
	}

	let schemaVersion: number;
	let fdSig: SchemaStatSignature | null;
	let fullText: string | undefined;
	try {
		const fdStat = fsSync.fstatSync(fd);
		fdSig = extractStatSignature(fdStat);
		const buf = Buffer.allocUnsafe(SCHEMA_PREFIX_BYTES);
		const bytesRead = fsSync.readSync(fd, buf, 0, SCHEMA_PREFIX_BYTES, 0);
		const prefix = buf.toString('utf-8', 0, bytesRead);
		const fileSize = typeof fdStat?.size === 'number' ? fdStat.size : bytesRead;

		if (fileSize <= SCHEMA_PREFIX_BYTES && bytesRead === fileSize) {
			// Entire file fit within 512 bytes - no second read ever needed.
			fullText = prefix;
			schemaVersion = schemaVersionOfText(prefix);
		} else {
			const stripped = prefix.charCodeAt(0) === 0xfeff ? prefix.slice(1) : prefix;
			const prefixMatch = TOP_LEVEL_SCHEMA_REGEX.exec(stripped);
			if (prefixMatch && prefixMatch.index + prefixMatch[0].length < stripped.length) {
				schemaVersion = Math.floor(Number(prefixMatch[1]));
			} else {
				let matchedTailVersion: number | undefined;
				// If file is larger than 512 bytes and in conf layout, also peek the final
				// 512 bytes on the same fd in case a newer build placed the schema marker last.
				if (fileSize > SCHEMA_PREFIX_BYTES && stripped.startsWith('{\n\t') && !prefixMatch) {
					const tailOffset = Math.max(0, fileSize - SCHEMA_PREFIX_BYTES);
					const tailLen = fileSize - tailOffset;
					const tailBuf = Buffer.allocUnsafe(tailLen);
					const tailRead = fsSync.readSync(fd, tailBuf, 0, tailLen, tailOffset);
					const tail = tailBuf.toString('utf-8', 0, tailRead);
					const tailMatch = TOP_LEVEL_SCHEMA_REGEX.exec(tail);
					if (
						tailMatch &&
						tailMatch.index > 0 &&
						tailMatch.index + tailMatch[0].length < tail.length
					) {
						matchedTailVersion = Math.floor(Number(tailMatch[1]));
					}
				}

				if (matchedTailVersion !== undefined) {
					schemaVersion = matchedTailVersion;
				} else {
					// Neither 512-byte window contained a complete marker (e.g. non-conf
					// layout, marker in the middle of a large file, or marker split across
					// a window boundary): read the remainder of this same open fd rather
					// than reopening by path.
					const chunks: Buffer[] = [buf.subarray(0, bytesRead)];
					let offset = bytesRead;
					const chunkSize = 64 * 1024;
					for (;;) {
						const chunk = Buffer.allocUnsafe(chunkSize);
						const n = fsSync.readSync(fd, chunk, 0, chunkSize, offset);
						if (n === 0) break;
						chunks.push(n === chunkSize ? chunk : chunk.subarray(0, n));
						offset += n;
					}
					fullText = Buffer.concat(chunks, offset).toString('utf-8');
					schemaVersion = schemaVersionOfText(fullText);
				}
			}
		}

		// Verify the fd itself was not modified in-place while reading.
		if (fdSig) {
			const postFdSig = extractStatSignature(fsSync.fstatSync(fd));
			if (!postFdSig || !statSignatureMatches(fdSig, postFdSig)) {
				fdSig = null;
			}
		}
	} finally {
		fsSync.closeSync(fd);
	}

	if (fdSig && schemaVersion <= known) {
		setSchemaVersionCache(key, fdSig, schemaVersion);
	}
	return fullText !== undefined
		? { exists: true, schemaVersion, fullText }
		: { exists: true, schemaVersion };
}

/**
 * Inspect the on-disk `maestroSchemaVersion` of a store file (or `1` if the
 * file does not exist), using the stat-validated schema cache.
 */
export function inspectStoreSchemaVersion(
	file: string,
	knownSchemaVersion: number = KNOWN_STORE_SCHEMA_VERSION
): number {
	return inspectExistingSchemaVersion(file, knownSchemaVersion).schemaVersion;
}

/** Serialize a document in the format electron-store writes. */
export function serializeStoreDocument(doc: unknown): string {
	const serialized = JSON.stringify(doc, null, '\t');
	assertSerializedJsonIsSafe(serialized, 'store document');
	return serialized;
}

/**
 * Read and classify one store file. The async twin of the sync readers in
 * `read-stores.ts` (it shares their classification), for a runtime whose stores
 * run to megabytes. Never throws for a missing, unreadable, or corrupt file.
 */
export async function readStoreDocument<T>(
	file: string,
	checkShape: ShapeCheck = () => null
): Promise<StoreReadResult<T>> {
	const key = path.resolve(file);
	let handle: fs.FileHandle;
	try {
		handle = await fs.open(file, 'r');
	} catch (error) {
		schemaVersionCache.delete(key);
		return classifyReadError(file, error);
	}

	let content: string;
	let fdSig: SchemaStatSignature | null = null;
	try {
		const preSig = extractStatSignature(await handle.stat());
		content = await handle.readFile({ encoding: 'utf-8' });
		if (preSig) {
			const postSig = extractStatSignature(await handle.stat());
			if (postSig && statSignatureMatches(preSig, postSig)) {
				fdSig = postSig;
			}
		}
	} catch (error) {
		schemaVersionCache.delete(key);
		return classifyReadError(file, error);
	} finally {
		await handle.close();
	}

	const result = classifyStoreContent<T>(file, content, checkShape);
	if (result.status === 'ok' && fdSig) {
		const schemaVersion = storeSchemaVersion(result.data);
		if (schemaVersion <= KNOWN_STORE_SCHEMA_VERSION) {
			setSchemaVersionCache(key, fdSig, schemaVersion);
		} else {
			schemaVersionCache.delete(key);
		}
	} else {
		schemaVersionCache.delete(key);
	}
	return result;
}

/** What happened to the outgoing registry. */
export type RegistryBackupOutcome =
	| { status: 'skipped' }
	| { status: 'backed-up'; path: string; count: number }
	| { status: 'failed'; path: string; error: Error };

export interface RegistryBackupOptions<T> {
	/** What is on disk right now. */
	existing: readonly T[] | undefined | null;
	/** What is about to be written. */
	incoming: readonly T[] | undefined | null;
	/** Path of the live store; the backup is written beside it. */
	storePath: string;
	backupFilename: string;
	now?: Date;
}

/**
 * Snapshot `existing` beside the store when `incoming` is empty and `existing`
 * is not. Deleting the last entry is a legitimate action, so this never blocks
 * the write: it keeps the outgoing registry first, which turns a permanent loss
 * (a sync folder that had not mounted read as "nothing stored", and the first
 * flush wrote that emptiness back as truth) into a recoverable one.
 *
 * A backup that cannot be written is reported, not thrown: it must not stop the
 * user's actual change from being saved.
 */
export async function backupRegistryBeforeWipe<T>(
	options: RegistryBackupOptions<T>
): Promise<RegistryBackupOutcome> {
	const { existing, incoming, storePath, backupFilename } = options;
	if (incoming && incoming.length > 0) return { status: 'skipped' };
	if (!existing || existing.length === 0) return { status: 'skipped' };

	const backupPath = path.join(path.dirname(storePath), backupFilename);
	try {
		await atomicWriteJson(backupPath, {
			savedAt: (options.now ?? new Date()).toISOString(),
			reason: 'registry-emptied',
			entries: existing,
		});
		return { status: 'backed-up', path: backupPath, count: existing.length };
	} catch (error) {
		return { status: 'failed', path: backupPath, error: error as Error };
	}
}

export interface WriteStoreOptions {
	/** Newest schema this build knows for the file. Defaults to {@link KNOWN_STORE_SCHEMA_VERSION}. */
	knownSchemaVersion?: number;
	/** Set for the registry stores so an emptying write is backed up first. */
	registry?: RegistrySpec;
}

export interface StoreWriteResult {
	file: string;
	bytes: number;
	/** `skipped` unless a registry write emptied a non-empty list. */
	backup: RegistryBackupOutcome;
}

/** One chain per file: two commands racing on one document cannot interleave. */
const writeQueue = createKeyedWriteQueue();

async function readExistingText(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, 'utf-8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

/**
 * Write a document to a store file in conf's format, atomically.
 *
 * Refuses with {@link StoreWriteError} when either the document or the file on
 * disk carries a schema marker newer than `knownSchemaVersion`. The on-disk check
 * is what catches a newer build that wrote the file after this process read it.
 */
export function writeStoreDocument(
	file: string,
	doc: unknown,
	options: WriteStoreOptions = {}
): Promise<StoreWriteResult> {
	const known = options.knownSchemaVersion ?? KNOWN_STORE_SCHEMA_VERSION;
	const key = path.resolve(file);
	return writeQueue.enqueue(file, async () => {
		try {
			const incomingVersion = storeSchemaVersion(doc);
			if (incomingVersion > known) throw new StoreWriteError(file, incomingVersion, known);

			// Serialize first: a payload that cannot be written must fail before any
			// side effect (a wipe backup, a temp file).
			const serialized = serializeStoreDocument(doc);

			const inspection = inspectExistingSchemaVersion(file, known);
			if (inspection.exists && inspection.schemaVersion > known) {
				throw new StoreWriteError(file, inspection.schemaVersion, known);
			}

			let backup: RegistryBackupOutcome = { status: 'skipped' };
			const { registry } = options;
			if (registry && inspection.exists) {
				const incomingList = isRecord(doc) ? doc[registry.listKey] : undefined;
				if (!Array.isArray(incomingList) || incomingList.length === 0) {
					const existingText = inspection.fullText ?? (await readExistingText(file));
					if (existingText !== null) {
						const existing = parseStoreJson<unknown>(existingText);
						const existingList =
							existing.ok && isRecord(existing.value)
								? existing.value[registry.listKey]
								: undefined;
						backup = await backupRegistryBeforeWipe({
							existing: Array.isArray(existingList) ? existingList : undefined,
							incoming: Array.isArray(incomingList) ? incomingList : undefined,
							storePath: file,
							backupFilename: registry.backupFilename,
						});
					}
				}
			}

			await atomicWriteFile(file, serialized);
			schemaVersionCache.delete(key);
			return { file, bytes: Buffer.byteLength(serialized, 'utf-8'), backup };
		} catch (error) {
			schemaVersionCache.delete(key);
			throw error;
		}
	});
}

/**
 * Move a store file that cannot be parsed to its stamped `.corrupt-` sidecar and
 * return the sidecar path. Only an explicit request calls this (RT8): a torn read
 * of a file another process is mid-write looks like corruption, and a surface
 * that silently started empty would write that emptiness back.
 */
export async function quarantineStoreFile(file: string, now: Date = new Date()): Promise<string> {
	const target = corruptStorePath(file, now);
	schemaVersionCache.delete(path.resolve(file));
	await fs.rename(file, target);
	return target;
}
