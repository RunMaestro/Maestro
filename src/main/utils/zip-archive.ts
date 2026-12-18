/**
 * @file zip-archive.ts
 * @description Read a zip in memory without extract-to-disk.
 *
 * Playbook import, Cue backup inspect/restore, and the debug-package tests
 * only need entry names and bytes. adm-zip's extractAllTo is what GHSA-vwc7-r8mq-g2x9
 * is about (overwrite follows a destination symlink). There is no patched
 * adm-zip release, so read here and write with fs after checking the dest
 * is a real file, not a symlink.
 *
 * unzipSync inflates every selected entry. Pass `names` or `filter` so a
 * caller that only needs `manifest.json` does not expand the rest, and the
 * default original-size / entry-count caps refuse a zip bomb before the
 * bytes land in the main process.
 *
 * Caps bound both compressed archive ingest (`maxFileSize`, checked via
 * `fstatSync` plus a bounded read loop on a single file descriptor) and
 * inflation of selected entries (`maxEntries`, `maxOriginalSize`,
 * `maxEntrySize`, `maxCompressionRatio`).
 */

import fs from 'fs';
import * as path from 'path';
import type archiver from 'archiver';
import type { UnzipFileInfo } from 'fflate';

export type { UnzipFileInfo };

type FflateModule = typeof import('fflate');
type ArchiverFn = typeof import('archiver');

let fflateModule: FflateModule | null = null;
function getFflate(): FflateModule {
	if (!fflateModule) {
		fflateModule = require('fflate') as FflateModule;
	}
	return fflateModule;
}

let archiverFn: ArchiverFn | null = null;
function getArchiver(): ArchiverFn {
	if (!archiverFn) {
		const loaded = require('archiver') as ArchiverFn & { default?: ArchiverFn };
		archiverFn = (loaded.default ?? loaded) as ArchiverFn;
	}
	return archiverFn;
}

/** Default cap on how many entries a read will inflate. */
export const DEFAULT_ZIP_MAX_ENTRIES = 10_000;

/** Default cap on aggregate uncompressed size of inflated entries (256 MiB). */
export const DEFAULT_ZIP_MAX_ORIGINAL_SIZE = 256 * 1024 * 1024;

export interface ZipEntry {
	readonly entryName: string;
	readonly isDirectory: boolean;
	readonly size: number;
	getData(): Buffer;
}

export interface ZipArchive {
	getEntries(): ZipEntry[];
	getEntry(name: string): ZipEntry | undefined;
}

export interface ReadZipArchiveOptions {
	/** Only inflate these entry names. Compared after slash normalization. */
	names?: readonly string[];
	/** Predicate over zip metadata. Runs before inflation. Combined with `names`. */
	filter?: (file: UnzipFileInfo) => boolean;
	/** Maximum compressed archive size in bytes before reading/inflating. */
	maxFileSize?: number;
	/** Aggregate `originalSize` of selected entries. Defaults to 256 MiB. Pass `Infinity` for a first-party archive the caller already wrote without a create-time cap. */
	maxOriginalSize?: number;
	/** Selected entry count. Defaults to 10_000. Pass `Infinity` to match an uncapped writer. */
	maxEntries?: number;
	/** Maximum uncompressed size in bytes for any single selected entry. */
	maxEntrySize?: number;
	/**
	 * Maximum uncompressed-to-compressed ratio allowed for selected entries whose
	 * uncompressed size is at least 64 KiB (avoids false positives on tiny text files).
	 */
	maxCompressionRatio?: number;
}

/** Minimum uncompressed size before compression-ratio zip-bomb checks apply (64 KiB). */
const COMPRESSION_RATIO_MIN_BYTES = 64 * 1024;

function normalizeZipEntryName(name: string): string {
	return name.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isUnsafeZipEntryName(name: string): boolean {
	const rel = normalizeZipEntryName(name);
	if (!rel || rel.includes('\0')) return true;
	if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return true;
	return rel.split('/').some((part) => part === '..');
}

function toEntry(entryName: string, bytes: Uint8Array): ZipEntry {
	const isDirectory = entryName.endsWith('/');
	return {
		entryName,
		isDirectory,
		size: bytes.byteLength,
		getData: () => Buffer.from(bytes),
	};
}

function selectedForRead(
	file: UnzipFileInfo,
	allowedNames: Set<string> | null,
	filter?: (file: UnzipFileInfo) => boolean
): boolean {
	const name = normalizeZipEntryName(file.name);
	if (allowedNames && !allowedNames.has(name)) return false;
	if (filter && !filter(file)) return false;
	return true;
}

function exceedsCompressionRatio(
	uncompressedBytes: number,
	compressedBytes: number,
	maxRatio: number
): boolean {
	if (uncompressedBytes < COMPRESSION_RATIO_MIN_BYTES) return false;
	if (compressedBytes <= 0) return true;
	return uncompressedBytes / compressedBytes > maxRatio;
}

/**
 * Load a zip from an in-memory buffer. Throws if the bytes are not a zip, or if
 * selected entries exceed the entry count, per-entry size, total size, or
 * compression-ratio caps.
 */
export function readZipArchiveBuffer(
	raw: Uint8Array | Buffer,
	options?: ReadZipArchiveOptions
): ZipArchive {
	const maxFileSize = options?.maxFileSize;
	if (maxFileSize !== undefined && Number.isFinite(maxFileSize) && raw.byteLength > maxFileSize) {
		throw new Error(`Refusing zip: archive size exceeds ${maxFileSize} bytes`);
	}
	const maxEntries = options?.maxEntries ?? DEFAULT_ZIP_MAX_ENTRIES;
	const maxOriginalSize = options?.maxOriginalSize ?? DEFAULT_ZIP_MAX_ORIGINAL_SIZE;
	const maxEntrySize = options?.maxEntrySize;
	const maxCompressionRatio = options?.maxCompressionRatio;
	const allowedNames = options?.names ? new Set(options.names.map(normalizeZipEntryName)) : null;
	const compressedSizes = new Map<string, number>();
	let selectedCount = 0;
	let selectedOriginalSize = 0;
	let refuse: Error | undefined;

	const view = raw instanceof Uint8Array && !Buffer.isBuffer(raw) ? raw : new Uint8Array(raw);
	const unzipped = getFflate().unzipSync(view, {
		filter(file) {
			if (refuse) return false;
			if (!selectedForRead(file, allowedNames, options?.filter)) return false;

			selectedCount += 1;
			if (selectedCount > maxEntries) {
				refuse = new Error(`Refusing zip: more than ${maxEntries} entries`);
				return false;
			}

			if (maxEntrySize !== undefined && file.originalSize > maxEntrySize) {
				refuse = new Error(`Refusing zip: entry "${file.name}" exceeds ${maxEntrySize} bytes`);
				return false;
			}

			if (
				maxCompressionRatio !== undefined &&
				exceedsCompressionRatio(file.originalSize, file.size, maxCompressionRatio)
			) {
				refuse = new Error(
					`Refusing zip: entry "${file.name}" exceeds compression ratio ${maxCompressionRatio}:1`
				);
				return false;
			}

			selectedOriginalSize += file.originalSize;
			if (selectedOriginalSize > maxOriginalSize) {
				refuse = new Error(`Refusing zip: expanded size exceeds ${maxOriginalSize} bytes`);
				return false;
			}
			compressedSizes.set(normalizeZipEntryName(file.name), file.size);
			return true;
		},
	});

	if (refuse) throw refuse;

	const byName = new Map<string, ZipEntry>();
	let inflatedBytes = 0;
	for (const [name, bytes] of Object.entries(unzipped)) {
		const entryName = normalizeZipEntryName(name);
		if (!entryName) continue;
		if (maxEntrySize !== undefined && bytes.byteLength > maxEntrySize) {
			throw new Error(`Refusing zip: entry "${entryName}" exceeds ${maxEntrySize} bytes`);
		}
		if (maxCompressionRatio !== undefined) {
			const compressed = compressedSizes.get(entryName) ?? 0;
			if (exceedsCompressionRatio(bytes.byteLength, compressed, maxCompressionRatio)) {
				throw new Error(
					`Refusing zip: entry "${entryName}" exceeds compression ratio ${maxCompressionRatio}:1`
				);
			}
		}
		inflatedBytes += bytes.byteLength;
		if (inflatedBytes > maxOriginalSize) {
			throw new Error(`Refusing zip: expanded size exceeds ${maxOriginalSize} bytes`);
		}
		byName.set(entryName, toEntry(entryName, bytes));
	}

	return {
		getEntries() {
			return [...byName.values()];
		},
		getEntry(name: string) {
			return byName.get(normalizeZipEntryName(name));
		},
	};
}

/**
 * Read a zip archive file from disk via a single file descriptor so callers
 * that perform multiple passes (e.g. manifest inspection followed by entry
 * extraction) operate on one atomic inode snapshot without TOCTOU races.
 * When `maxFileSize` is finite, validates `fstatSync(fd).size` before reading
 * and bounds the read loop so concurrent file growth cannot read unbounded
 * bytes into memory.
 */
export function readZipFileBytes(filePath: string, maxFileSize?: number): Buffer {
	const fd = fs.openSync(filePath, 'r');
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) {
			throw new Error('Refusing zip: path is not a regular file');
		}
		if (maxFileSize !== undefined && Number.isFinite(maxFileSize) && stat.size > maxFileSize) {
			throw new Error(`Refusing zip: archive size exceeds ${maxFileSize} bytes`);
		}
		if (maxFileSize === undefined || !Number.isFinite(maxFileSize)) {
			return fs.readFileSync(fd);
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const targetChunk = stat.size > 0 ? Math.min(stat.size + 1, 256 * 1024) : 4096;
		while (true) {
			const remaining = maxFileSize - total + 1;
			const buf = Buffer.allocUnsafe(Math.min(targetChunk, remaining));
			const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > maxFileSize) {
				throw new Error(`Refusing zip: archive size exceeds ${maxFileSize} bytes`);
			}
			chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
		}
		return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Load a zip from disk. Throws if the file is missing or not a zip, or if
 * the archive file size or selected entries exceed the configured caps.
 */
export function readZipArchive(filePath: string, options?: ReadZipArchiveOptions): ZipArchive {
	return readZipArchiveBuffer(readZipFileBytes(filePath, options?.maxFileSize), options);
}

/**
 * Throw unless `target` sits strictly beneath `destRoot` and no path component
 * between them that already exists is a symlink. Components that do not exist
 * yet end the walk, since nothing can be redirected through them. Exported for
 * other writers that place archive content under a root (the Cue bundle
 * importer), so they refuse exactly what extraction refuses.
 */
export function assertNoSymlinkOnPath(destRoot: string, target: string): void {
	const rel = path.relative(destRoot, target);
	if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
		throw new Error(`Refusing zip entry outside destination: ${rel || target}`);
	}

	let current = destRoot;
	for (const part of rel.split(path.sep)) {
		if (!part || part === '.') continue;
		current = path.join(current, part);
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(current);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
			throw err;
		}
		if (stat.isSymbolicLink()) {
			throw new Error(`Refusing to write through symlink: ${current}`);
		}
	}
}

/**
 * Write zip entries under destDir. Refuses zip-slip names, will not
 * overwrite a destination that is already a symlink, and will not write
 * through an intermediate path component that is already a symlink.
 */
export function extractZipTo(
	zipPath: string,
	destDir: string,
	options?: Pick<ReadZipArchiveOptions, 'maxOriginalSize' | 'maxEntries'>
): void {
	fs.mkdirSync(destDir, { recursive: true });
	const destRoot = fs.realpathSync(destDir);
	const zip = readZipArchive(zipPath, options);

	for (const entry of zip.getEntries()) {
		if (entry.isDirectory) continue;
		if (isUnsafeZipEntryName(entry.entryName)) {
			throw new Error(`Refusing zip entry outside destination: ${entry.entryName}`);
		}

		const dest = path.resolve(destRoot, entry.entryName);
		const inside = dest === destRoot || dest.startsWith(destRoot + path.sep);
		if (!inside) {
			throw new Error(`Refusing zip entry outside destination: ${entry.entryName}`);
		}

		assertNoSymlinkOnPath(destRoot, dest);

		const parent = path.dirname(dest);
		fs.mkdirSync(parent, { recursive: true });
		assertNoSymlinkOnPath(destRoot, dest);

		const realParent = fs.realpathSync(parent);
		if (realParent !== destRoot && !realParent.startsWith(destRoot + path.sep)) {
			throw new Error(`Refusing zip entry outside destination: ${entry.entryName}`);
		}

		if (fs.existsSync(dest) && fs.lstatSync(dest).isSymbolicLink()) {
			throw new Error(`Refusing to overwrite symlink: ${entry.entryName}`);
		}
		fs.writeFileSync(dest, entry.getData());
	}
}

export interface WriteZipArchiveOptions {
	/** Compression level 0-9. Defaults to 9. */
	level?: number;
	/** Flags passed to `fs.createWriteStream` (e.g. `'wx'`). */
	flags?: string;
	/** Treat archiver warnings as fatal errors. */
	failOnWarning?: boolean;
}

/**
 * Write a zip archive to `outputPath`, letting `populate` add entries to the
 * `archiver.Archiver` instance. Handles CJS/ESM `archiver` loading, stream and
 * archive error wiring, and settles with `{ sizeBytes }` once the output stream
 * closes.
 */
export function writeZipArchive(
	outputPath: string,
	populate: (archive: archiver.Archiver) => void | Promise<void>,
	options?: WriteZipArchiveOptions
): Promise<{ sizeBytes: number }> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const output = fs.createWriteStream(
			outputPath,
			options?.flags ? { flags: options.flags } : undefined
		);
		const archive = getArchiver()('zip', { zlib: { level: options?.level ?? 9 } });
		const fail = (err: unknown) => {
			if (settled) return;
			settled = true;
			archive.abort?.();
			output.destroy?.();
			reject(err);
		};
		output.on('close', () => {
			if (!settled) {
				settled = true;
				resolve({ sizeBytes: archive.pointer?.() ?? 0 });
			}
		});
		output.on('error', fail);
		archive.on('error', fail);
		if (options?.failOnWarning) archive.on('warning', fail);
		archive.pipe(output);

		Promise.resolve(populate(archive))
			.then(() => archive.finalize())
			.catch(fail);
	});
}
