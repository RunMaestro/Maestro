/**
 * Filesystem IPC Handlers
 *
 * This module handles IPC calls for filesystem operations:
 * - homeDir: Get user home directory
 * - readDir: Read directory contents (local & SSH remote)
 * - readFile: Read file contents with image base64 encoding (local & SSH remote)
 * - stat: Get file/directory statistics (local & SSH remote)
 * - directorySize: Calculate directory size recursively (local & SSH remote)
 * - writeFile: Write content to file (local & SSH remote)
 * - rename: Rename file/directory (local & SSH remote)
 * - copyPath: Copy a file/directory into a destination (local only; drag-import)
 * - delete: Delete file/directory (local & SSH remote)
 * - deleteMany: Delete a batch of files/directories in one call (local & SSH remote)
 * - countItems: Count files and folders recursively (local & SSH remote)
 * - compressFolder: Zip a folder into its parent dir (local & SSH remote)
 * - fetchImageAsBase64: Fetch image from URL and return as base64
 * - downloadRemoteFile / downloadRemoteFolder: Fetch a remote file or folder to this machine
 *
 * Extracted from main/index.ts to improve code organization.
 */

import { app, ipcMain } from 'electron';
import path from 'path';
import os from 'os';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import { existsSync } from 'fs';

import { logger } from '../../utils/logger';
import { writeZipArchive } from '../../utils/zip-archive';
import { fetchWithBodyTimeout } from '../../utils/fetchWithTimeout';
import { parseGitignoreContent, LOCAL_IGNORE_DEFAULTS } from '../../../shared/globUtils';
import { isMediaFile } from '../../../shared/mediaTypes';
import { normalizeRootRelativePath } from '../../../shared/pathContainment';
import { isWindows } from '../../../shared/platformDetection';
import { createKeyedWriteQueue } from '../../../shared/keyedWriteQueue';
import { generateUUID } from '../../../shared/uuid';
import { formatSize } from '../../../shared/formatters';
import { buildParquetPreviewMarker, isParquetFile } from '../../../shared/parquet/preview';
import { buildSqlitePreviewMarker } from '../../../shared/sqlite/preview';
import { isSqliteDatabaseFile } from '../../sqlite/sqlite-detect';
import { getImageMimeType, isImageFile } from '../../../shared/gitUtils';
import { buildLocalMediaStreamUrl, isStreamableImageFile } from '../../media/media-stream';
import {
	readDirRemote,
	readFileRemote,
	readBinaryFileRemoteAsBase64,
	readFileRemoteAbortable,
	writeFileRemote,
	replaceFileRemoteIfUnchanged,
	mkdirRemote,
	statRemote,
	renameRemote,
	deleteRemote,
	deleteManyRemote,
	existsRemote,
	countItemsRemote,
	compressFolderUniqueRemote,
	listTreeRemote,
	listTreeBatchRemote,
	treeTotalsRemote,
	sha256FileRemote,
	uploadDirTarRemote,
	downloadDirTarRemote,
	type ListTreeOptions,
	type ListTreeBatchEntry,
} from '../../utils/remote-fs';
import type { RemoteCopyWatchResult, SshRemoteConfig } from '../../../shared/types';
import { resolveDirentType } from '../../utils/dirent-utils';
import { createDirectorySizeReader } from '../../utils/directory-size';
import type { DirectorySizeResult } from '../../utils/directory-size-walk';
import { walkLocalFileTree } from '../../utils/file-tree-walk';
import { getDragOutIcon } from '../../utils/drag-out-icon';
import { getSshRemoteById } from '../../stores';
import {
	createRemoteCopyWriteBack,
	RemoteCopyNotSavedBackError,
	type RemoteCopyWriteBack,
	type RemoteCopyWriteBackEvent,
	type StagedCopy,
} from '../../utils/remote-copy-write-back';
import type { SafeSendFn } from '../../utils/safe-send';
import { captureException } from '../../utils/sentry';
import { mapWithConcurrency, LOCAL_FILE_DELETE_CONCURRENCY } from '../../utils/concurrency';
import { getHostDirectoryInfo } from '../../utils/host-directory';

/**
 * Recursively upload a local directory to a remote host over SSH.
 *
 * Creates `remoteDir` (mkdir -p), then walks the local tree, streaming each file
 * to the remote via {@link writeFileRemote} (base64 over the SSH stdin channel,
 * binary-safe) and re-creating subdirectories as it descends. Remote paths are
 * always joined with POSIX `/` - never `path.join`, which would emit `\` on a
 * Windows host and break the remote shell.
 */
async function uploadDirToRemotePerFile(
	localDir: string,
	remoteDir: string,
	sshConfig: SshRemoteConfig
): Promise<void> {
	const mk = await mkdirRemote(remoteDir, sshConfig, true);
	if (!mk.success) {
		throw new Error(mk.error || `Failed to create remote directory: ${remoteDir}`);
	}
	const entries = await fs.readdir(localDir, { withFileTypes: true });
	for (const entry of entries) {
		const localChild = path.join(localDir, entry.name);
		const remoteChild = `${remoteDir}/${entry.name}`;
		const resolved = await resolveDirentType(entry, localChild);
		if (resolved.isDirectory) {
			await uploadDirToRemotePerFile(localChild, remoteChild, sshConfig);
		} else {
			const bytes = await fs.readFile(localChild);
			const res = await writeFileRemote(remoteChild, bytes, sshConfig);
			if (!res.success) {
				throw new Error(res.error || `Failed to upload file: ${localChild}`);
			}
		}
	}
}

async function uploadDirToRemote(
	localDir: string,
	remoteDir: string,
	sshConfig: SshRemoteConfig
): Promise<void> {
	// Fast path: stream the entire folder over 1 SSH pipe using tar when both
	// local and remote hosts support it. Falls back transparently to per-file
	// base64 uploads on Windows/non-POSIX remotes or if tar is unavailable.
	if (typeof uploadDirTarRemote === 'function') {
		const tarResult = await uploadDirTarRemote(localDir, remoteDir, sshConfig);
		if (tarResult?.success) {
			return;
		}
		if (tarResult && tarResult.fallback === false) {
			throw new Error(tarResult.error || `Failed to upload directory: ${localDir}`);
		}
		if (tarResult?.error) {
			logger.debug(
				`[fs:copyPath] Streaming tar upload unavailable, falling back to per-file copy: ${tarResult.error}`
			);
		}
	}
	await uploadDirToRemotePerFile(localDir, remoteDir, sshConfig);
}

/**
 * Upload a local file or directory to a remote host over SSH - the drag-and-drop
 * import path when the file panel is showing a remote (SSH) session. The dropped
 * source always lives on the local machine; the destination is on the remote.
 *
 * `overwrite` mirrors the local `fs.cp` semantics the renderer already decided
 * via the move-conflict modal: when true any existing remote target is removed
 * first (file or directory, wholesale); when false an existing target is a hard
 * error so the caller surfaces the conflict instead of silently clobbering.
 */
async function uploadLocalPathToRemote(
	localSource: string,
	remoteDest: string,
	sshConfig: SshRemoteConfig,
	overwrite: boolean
): Promise<void> {
	const stat = await fs.stat(localSource);

	if (overwrite) {
		const del = await deleteRemote(remoteDest, sshConfig, true);
		if (!del.success) {
			throw new Error(del.error || `Failed to clear remote destination: ${remoteDest}`);
		}
	} else {
		const exists = await existsRemote(remoteDest, sshConfig);
		if (exists.success && exists.data) {
			throw new Error(`Destination already exists: ${remoteDest}`);
		}
	}

	if (stat.isDirectory()) {
		await uploadDirToRemote(localSource, remoteDest, sshConfig);
	} else {
		const bytes = await fs.readFile(localSource);
		const res = await writeFileRemote(remoteDest, bytes, sshConfig);
		if (!res.success) {
			throw new Error(res.error || `Failed to upload file: ${localSource}`);
		}
	}
}

/**
 * Where `fs:downloadRemoteFile` / `fs:downloadRemoteFolder` put a fetched copy
 * when the caller names no destination: one temp folder per remote parent
 * folder, so two remote entries that share a name (`a/notes.pdf`,
 * `b/notes.pdf`) never overwrite each other's copy while one of them is open,
 * playing, or being dragged. The entry keeps its own name, which is what Finder
 * and the opener show.
 */
function remoteDownloadTempPath(sshRemoteId: string, remotePath: string): string {
	const name = path.posix.basename(remotePath);
	if (!isLocalPathSegment(name)) {
		throw new Error(`Refusing a remote name that is not one file name on this computer: ${name}`);
	}
	const folderKey = createHash('sha1')
		.update(`${sshRemoteId}\0${path.posix.dirname(remotePath)}`)
		.digest('hex')
		.slice(0, 12);
	const folder = path.join(os.tmpdir(), 'maestro-remote-downloads', folderKey);
	const dest = path.join(folder, name);
	// The join is checked as well, so the name rule is not the only thing
	// between a remote name and a path outside the folder.
	if (path.dirname(dest) !== folder || path.basename(dest) !== name) {
		throw new Error(`Refusing a remote name that is not one file name on this computer: ${name}`);
	}
	return dest;
}

/**
 * Whether a name off a POSIX remote is exactly one path segment on this
 * machine. A remote name can hold `\` and `C:`, which Windows reads as a
 * separator and a drive: a remote folder named `..\..\victim` would join to a
 * path outside the download folder. So Windows takes only a name
 * `normalizeRootRelativePath()` leaves as it is. Elsewhere those are ordinary
 * characters and the name is kept, so the copy is the file the remote listed.
 */
function isLocalPathSegment(name: string): boolean {
	if (name === '' || name === '.' || name === '..') return false;
	if (name.includes('/') || name.includes('\0')) return false;
	return !isWindows() || normalizeRootRelativePath(name) === name;
}

/**
 * A sibling of `localPath` to write into before it takes `localPath`'s place.
 * Same folder, because a rename cannot cross volumes; a fresh name each time,
 * so two downloads of one path never share it.
 */
function stagingPathFor(localPath: string): string {
	return path.join(path.dirname(localPath), `.maestro-part-${generateUUID()}`);
}

/** Read one remote file's bytes (binary-safe). */
async function readRemoteFileBytes(
	remotePath: string,
	sshConfig: SshRemoteConfig
): Promise<Buffer> {
	const result = await readBinaryFileRemoteAsBase64(remotePath, sshConfig);
	if (!result.success) {
		throw new Error(result.error || `Failed to download remote file: ${remotePath}`);
	}
	return Buffer.from(result.data ?? '', 'base64');
}

/**
 * Read one remote file (binary-safe) and put its bytes at a local path. The
 * bytes are written beside `localPath` and renamed over it, so the path never
 * names a half-written file: a reader gets the earlier copy or the new one, and
 * a failed download leaves the earlier copy as it was.
 */
async function downloadRemoteFileTo(
	remotePath: string,
	localPath: string,
	sshConfig: SshRemoteConfig
): Promise<Buffer> {
	const bytes = await readRemoteFileBytes(remotePath, sshConfig);
	await placeLocalFile(localPath, bytes);
	return bytes;
}

/**
 * Write `bytes` beside a local path, to be renamed over it (`commit`) or removed
 * (`discard`). The path never names a half-written file, and a failed write or
 * rename leaves the earlier file as it was.
 */
async function stageLocalFile(localPath: string, bytes: Buffer): Promise<StagedCopy> {
	const staged = stagingPathFor(localPath);
	const discard = async () => {
		try {
			await fs.rm(staged, { force: true });
		} catch {
			// The write's own failure is the one to report.
		}
	};
	try {
		await fs.writeFile(staged, bytes);
	} catch (error) {
		await discard();
		throw error;
	}
	return {
		commit: async () => {
			try {
				await fs.rename(staged, localPath);
			} catch (error) {
				await discard();
				throw error;
			}
		},
		discard,
	};
}

/** Put `bytes` at a local path through a sibling and a rename ({@link stageLocalFile}). */
async function placeLocalFile(localPath: string, bytes: Buffer): Promise<void> {
	await (await stageLocalFile(localPath, bytes)).commit();
}

/** The most files one folder download fetches; a bigger folder is refused, never cut short. */
export const REMOTE_FOLDER_DOWNLOAD_MAX_FILES = 2000;
/** The deepest a folder download walks (the tree listing's own default is 5). */
export const REMOTE_FOLDER_DOWNLOAD_MAX_DEPTH = 64;
/**
 * The most bytes one folder download fetches in all. Each file is read whole into memory, so a
 * bigger tree is refused (with its size) rather than copied; the callers fall back (a remote page
 * opens alone, a drag-out says why).
 */
export const REMOTE_FOLDER_DOWNLOAD_MAX_BYTES = 500 * 1024 * 1024;
/** The largest one file in a folder download may be (it is read whole, and four run at once). */
export const REMOTE_FOLDER_DOWNLOAD_MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Why a folder of `total` bytes (`atLeast`: a lower bound) is refused, or `null` when it fits. */
export function remoteFolderTooLarge(
	total: number,
	largest: { name: string; size: number } | null,
	atLeast = false
): string | null {
	const size = `${atLeast ? 'at least ' : ''}${formatSize(total)}`;
	if (largest && largest.size > REMOTE_FOLDER_DOWNLOAD_MAX_FILE_BYTES) {
		return (
			`The folder is too large to copy to this computer (${size}): ` +
			`${largest.name.slice(0, 200)} alone is ${formatSize(largest.size)}, over the ` +
			`${formatSize(REMOTE_FOLDER_DOWNLOAD_MAX_FILE_BYTES)} limit for one file`
		);
	}
	if (total > REMOTE_FOLDER_DOWNLOAD_MAX_BYTES) {
		return (
			`The folder is too large to copy to this computer (${size}; ` +
			`the limit is ${formatSize(REMOTE_FOLDER_DOWNLOAD_MAX_BYTES)})`
		);
	}
	return null;
}

/** Parallel SSH reads while downloading a folder. */
const REMOTE_FOLDER_DOWNLOAD_CONCURRENCY = 4;

/**
 * Put a finished folder at `dest`, replacing the copy there. Two renames, not a recursive delete
 * and a rename: the earlier copy moves aside whole and the new one takes its name, so a reader of
 * `dest` (a drag from another window) never meets a half-deleted folder, and a failed second
 * rename puts the earlier copy back. The earlier copy is deleted only once the new one is in place.
 */
export async function swapInFolder(staged: string, dest: string): Promise<void> {
	const retired = stagingPathFor(dest);
	let hadEarlier = false;
	try {
		await fs.rename(dest, retired);
		hadEarlier = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	try {
		await fs.rename(staged, dest);
	} catch (error) {
		if (hadEarlier) {
			try {
				await fs.rename(retired, dest);
			} catch (restoreError) {
				void captureException(restoreError, { action: 'remote-folder-copy.restore', dest });
			}
		}
		throw error;
	}
	if (hadEarlier) {
		try {
			await fs.rm(retired, { recursive: true, force: true });
		} catch (error) {
			// The new copy is in place; a leftover in the temp folder is only clutter.
			logger.warn(
				`Could not remove an earlier folder copy: ${retired}`,
				'fs:downloadRemoteFolder',
				{
					error: error instanceof Error ? error.message : String(error),
				}
			);
		}
	}
}

/** One folder download per local folder at a time: two never build the same copy at once. */
const remoteFolderDownloads = createKeyedWriteQueue();

/**
 * Download a remote directory tree to a local directory - the mirror of
 * {@link uploadDirToRemote}. One SSH listing, then each file read binary-safe.
 * The tree is built in a folder beside `localDir` and swapped in only when
 * every file is there, so `localDir` never holds part of a copy: a failed
 * download leaves the earlier copy as it was. The swap replaces the earlier
 * copy whole, so a file deleted on the remote does not linger. Refuses (throws)
 * a tree larger than {@link REMOTE_FOLDER_DOWNLOAD_MAX_FILES} or as deep as
 * {@link REMOTE_FOLDER_DOWNLOAD_MAX_DEPTH} rather than handing back a partial
 * folder, a tree with a subfolder it cannot read (the strict listing names it),
 * and any listed path that would land outside `localDir`.
 */
async function downloadRemoteDirToLocal(
	remoteDir: string,
	localDir: string,
	sshConfig: SshRemoteConfig
): Promise<number> {
	const listed = await listTreeRemote(
		remoteDir,
		{
			maxDepth: REMOTE_FOLDER_DOWNLOAD_MAX_DEPTH,
			maxFiles: REMOTE_FOLDER_DOWNLOAD_MAX_FILES,
			// A subfolder the walk cannot read fails the copy, naming it, before any byte is
			// fetched: a copy that silently lacks a subfolder is a wrong copy.
			strict: true,
			// Sizes come with the listing, so a tree too large to copy is refused before any read.
			withSizes: true,
		},
		sshConfig
	);
	if (!listed.success) {
		throw new Error(listed.error || `Failed to list remote folder: ${remoteDir}`);
	}
	if (listed.data!.truncated) {
		throw new Error(
			`The folder has more than ${REMOTE_FOLDER_DOWNLOAD_MAX_FILES} files, too many to copy to this computer`
		);
	}
	// A listed path is read on the remote exactly as listed, and lands here
	// segment for segment. One this machine would read as some other path is
	// refused, never rewritten into a different name.
	const toSegments = (rel: string): string[] => {
		const segments = rel.split('/');
		if (!segments.every(isLocalPathSegment)) {
			throw new Error(`Refusing a remote path outside the folder: ${rel}`);
		}
		return segments;
	};
	const dirs = listed.data!.directories.map(toSegments);
	// The listing stops at the depth limit without saying so. A folder that
	// deep may hold entries the listing never saw.
	if (dirs.some((segments) => segments.length >= REMOTE_FOLDER_DOWNLOAD_MAX_DEPTH)) {
		throw new Error(
			`The folder is nested ${REMOTE_FOLDER_DOWNLOAD_MAX_DEPTH} folders deep or more, too deep to copy to this computer`
		);
	}
	const remoteRoot = remoteDir.replace(/\/+$/, '');
	const sizes = listed.data!.fileSizes ?? [];
	const files = listed.data!.files.map((rel, i) => ({
		remote: `${remoteRoot}/${rel}`,
		segments: toSegments(rel),
		rel,
		size: sizes[i] ?? null,
	}));
	// Checked from the listing before any byte is fetched, for every size the remote reported.
	let listedTotal = 0;
	let largest: { name: string; size: number } | null = null;
	for (const file of files) {
		if (file.size === null) continue;
		listedTotal += file.size;
		if (!largest || file.size > largest.size) largest = { name: file.rel, size: file.size };
	}
	const tooLarge = remoteFolderTooLarge(listedTotal, largest);
	if (tooLarge) throw new Error(tooLarge);

	const staging = stagingPathFor(localDir);
	try {
		await fs.mkdir(staging, { recursive: true });
		for (const segments of dirs) {
			await fs.mkdir(path.join(staging, ...segments), { recursive: true });
		}

		// Fast path: stream all files in a single SSH pipe via tar into our
		// in-process validator/extractor (enforces path traversal, symlink,
		// depth, file count, byte limits, and exact manifest completeness on
		// the fly). Falls back to per-file base64 reads if the remote lacks
		// tar, fails to archive, or contains hard links.
		let downloadedViaTar = false;
		if (files.length > 0 && typeof downloadDirTarRemote === 'function') {
			const expectedFiles = new Set(files.map((file) => file.rel));
			const tarResult = await downloadDirTarRemote(remoteDir, staging, sshConfig, {
				maxFiles: REMOTE_FOLDER_DOWNLOAD_MAX_FILES,
				maxDepth: REMOTE_FOLDER_DOWNLOAD_MAX_DEPTH,
				maxTotalBytes: REMOTE_FOLDER_DOWNLOAD_MAX_BYTES,
				maxFileBytes: REMOTE_FOLDER_DOWNLOAD_MAX_FILE_BYTES,
				validateSegment: isLocalPathSegment,
				formatBudgetError: (total, largestEntry) => remoteFolderTooLarge(total, largestEntry),
				expectedFiles,
			});
			if (tarResult?.success) {
				if (tarResult.extractedFiles !== undefined) {
					const seen = new Set<string>();
					for (const extracted of tarResult.extractedFiles) {
						if (!expectedFiles.has(extracted) || seen.has(extracted)) {
							throw new Error(
								`Remote archive contents did not match the folder listing: unexpected or duplicate entry "${extracted}"`
							);
						}
						seen.add(extracted);
					}
					if (seen.size !== expectedFiles.size) {
						throw new Error(
							`Remote archive was incomplete (received ${seen.size} of ${expectedFiles.size} listed files)`
						);
					}
				} else if (
					tarResult.fileCount !== undefined &&
					tarResult.fileCount !== expectedFiles.size
				) {
					throw new Error(
						`Remote archive was incomplete (received ${tarResult.fileCount} of ${expectedFiles.size} listed files)`
					);
				}
				downloadedViaTar = true;
			} else if (tarResult && tarResult.fallback === false) {
				throw new Error(tarResult.error || `Failed to download remote folder: ${remoteDir}`);
			} else if (tarResult?.fallback) {
				logger.debug(
					`[fs:downloadRemoteFolder] Streaming tar download unavailable, falling back to per-file copy: ${tarResult.error}`
				);
				// Clear any partial extraction before the per-file fallback runs.
				if (tarResult.partialWrite) {
					await fs.rm(staging, { recursive: true, force: true });
					await fs.mkdir(staging, { recursive: true });
					for (const segments of dirs) {
						await fs.mkdir(path.join(staging, ...segments), { recursive: true });
					}
				}
			}
		}

		if (!downloadedViaTar) {
			// The first failure stops the rest from starting, and the reads already
			// running settle before the staging folder is removed under them.
			const failures: unknown[] = [];
			// Every file is checked again once its bytes are here, the same rule: a size the listing
			// could not report counts now, and a file that grew since the listing counts at its real
			// size, so neither slips past the budget.
			let fetchedTotal = listedTotal;
			// With a size still unknown, the running total is a lower bound.
			const someSizeUnknown = files.some((file) => file.size === null);
			await mapWithConcurrency(files, REMOTE_FOLDER_DOWNLOAD_CONCURRENCY, async (file) => {
				if (failures.length > 0) return;
				try {
					const local = path.join(staging, ...file.segments);
					await fs.mkdir(path.dirname(local), { recursive: true });
					const bytes = await readRemoteFileBytes(file.remote, sshConfig);
					fetchedTotal += bytes.length - (file.size ?? 0);
					const over = remoteFolderTooLarge(
						fetchedTotal,
						{ name: file.rel, size: bytes.length },
						someSizeUnknown
					);
					if (over) throw new Error(over);
					await fs.writeFile(local, bytes);
				} catch (error) {
					failures.push(error);
				}
			});
			if (failures.length > 0) throw failures[0];
		}
		await swapInFolder(staging, localDir);
	} catch (error) {
		try {
			await fs.rm(staging, { recursive: true, force: true });
		} catch {
			// The download's own failure is the one to report.
		}
		throw error;
	}
	return files.length;
}

/** Maximum image payload accepted by `fs:fetchImageAsBase64` (25 MB). */
const IMAGE_FETCH_MAX_BYTES = 25 * 1024 * 1024;

/**
 * ASCII fast path for NFC normalization: skip `.normalize('NFC')` when every
 * code unit is pure 7-bit ASCII (already NFC-normalized).
 */
function normalizeNfcFast(name: string): string {
	for (let i = 0; i < name.length; i++) {
		if (name.charCodeAt(i) >= 128) {
			return name.normalize('NFC');
		}
	}
	return name;
}

/**
 * True for the synthetic event a web-desktop bridge invoke arrives on
 * (`FAKE_EVENT` in `web-server/handlers/bridgeHandlers.ts`), which has no
 * Electron `WebContents` and cannot load `maestro-media://` directly in `<img>`.
 */
function isBridgeEvent(event: Electron.IpcMainInvokeEvent | undefined): boolean {
	return (event as { type?: string } | undefined)?.type === 'bridge';
}

let chokidarModule: typeof import('chokidar') | null = null;
async function loadChokidar(): Promise<typeof import('chokidar')> {
	if (!chokidarModule) {
		chokidarModule = await import('chokidar');
	}
	return chokidarModule;
}

/**
 * How long a settled remote `fs:directorySize` answer stays reusable.
 *
 * Deliberately short. This backs the Files panel footer ("N files, M folders,
 * 1.2 GB"), so a stale value is invisible for a moment and correct again on the
 * next refresh - whereas recomputing it for every caller in a refresh cycle
 * costs a full walk of the working directory each time. The window only has
 * to outlive one burst of callers, not act as a real cache. A local directory is
 * remembered by its own reader (`createDirectorySizeReader()`).
 */
const DIRECTORY_SIZE_CACHE_MS = 2_000;

/** How deep the Files panel's size walk goes: entries up to 10 levels below the root, in every mode. */
const DIRECTORY_SIZE_MAX_DEPTH = 10;

/**
 * Request budget for fs:fetchImageAsBase64. The renderer blocks a preview on
 * this, and the SSRF guard above only vets the host: a permitted host that
 * accepts the connection and then stalls would hang the handler forever.
 */
const IMAGE_FETCH_TIMEOUT_MS = 15_000;
const MAX_IMAGE_REDIRECTS = 5;
const SAFE_IMAGE_MIME_RE = /^image\/[a-z0-9.+-]+$/;

function isPrivateIpv4Octets(a: number, b: number): boolean {
	return (
		a === 10 || // 10.0.0.0/8
		a === 127 || // 127.0.0.0/8
		(a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
		(a === 192 && b === 168) || // 192.168.0.0/16
		(a === 169 && b === 254) || // 169.254.0.0/16 (link-local & cloud metadata)
		(a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT)
		a === 0 // 0.0.0.0/8
	);
}

/**
 * Check if a hostname resolves to a private/internal network address.
 * Blocks SSRF attacks targeting localhost, private RFC1918/CGNAT ranges,
 * IPv6 loopback/ULA/link-local/IPv4-mapped addresses, and cloud metadata endpoints.
 */
function isPrivateHostname(hostname: string): boolean {
	const host = hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, '')
		.replace(/\.+$/, '');

	// Localhost and unspecified IPv6/IPv4 variants
	if (
		host === 'localhost' ||
		host === '127.0.0.1' ||
		host === '::1' ||
		host === '::' ||
		host === '0:0:0:0:0:0:0:0' ||
		host === '0:0:0:0:0:0:0:1' ||
		host === '0.0.0.0' ||
		host.endsWith('.localhost')
	) {
		return true;
	}

	// Cloud metadata endpoints
	if (
		host === '169.254.169.254' ||
		host === 'metadata.google.internal' ||
		host === 'metadata.goog'
	) {
		return true;
	}

	// IPv4 private/reserved ranges
	const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (ipv4Match) {
		const [, a, b] = ipv4Match.map(Number);
		if (isPrivateIpv4Octets(a, b)) return true;
	}

	// IPv4-mapped IPv6 in dotted form (::ffff:127.0.0.1) or Node URL hex form (::ffff:7f00:1)
	const mappedDotted = host.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (mappedDotted) {
		const [, a, b] = mappedDotted.map(Number);
		if (isPrivateIpv4Octets(a, b)) return true;
	}
	const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
	if (mappedHex) {
		const hi = parseInt(mappedHex[1], 16);
		if (isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff)) return true;
	}

	// IPv6 unique-local (fc00::/7) and link-local (fe80::/10)
	if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) {
		return true;
	}

	return false;
}

/**
 * Register all filesystem-related IPC handlers.
 */
/**
 * Pick a free `.zip` path for `basePath` (an extension-less path).
 *
 * Tries `<base>.zip` first, then `<base>-1.zip`, `<base>-2.zip`, ... until the
 * probe reports a free name. `exists` is injected so the same walk serves both
 * the local disk and an SSH remote.
 */
async function resolveUniqueZipPath(
	basePath: string,
	exists: (candidate: string) => Promise<boolean>
): Promise<string> {
	let candidate = `${basePath}.zip`;
	let suffix = 0;
	// Bounded so a filesystem that reports every name as taken (a permission
	// error surfacing as "exists", say) cannot spin forever.
	while (await exists(candidate)) {
		suffix++;
		if (suffix > 9999) {
			throw new Error(`Could not find an unused archive name for ${basePath}.zip`);
		}
		candidate = `${basePath}-${suffix}.zip`;
	}
	return candidate;
}

/** Outcome of one path in a `fs:deleteMany` batch. */
interface BulkDeleteResult {
	path: string;
	success: boolean;
	error?: string;
}

/**
 * Delete one local file or directory.
 *
 * Shared by `fs:delete` and `fs:deleteMany` so the two cannot drift on what
 * "delete" means. The `stat` is what decides between `rm` and `unlink`, and it
 * stays here rather than being folded into an unconditional `fs.rm(..., {
 * recursive })`: with `recursive: false` an explicit stat is what lets a
 * directory fail as a directory instead of surfacing as a bare `ERR_FS_EISDIR`.
 */
async function deleteLocalPath(targetPath: string, recursive: boolean): Promise<void> {
	const stat = await fs.stat(targetPath);
	if (stat.isDirectory()) {
		await fs.rm(targetPath, { recursive, force: true });
	} else {
		await fs.unlink(targetPath);
	}
}

/** The words for one write-back outcome, sent on the existing toast and flash channels. */
function announceWriteBack(
	safeSend: SafeSendFn | undefined,
	event: RemoteCopyWriteBackEvent
): void {
	if (!safeSend) return;
	const name = path.posix.basename(event.remotePath);
	if (event.kind === 'saved') {
		safeSend('remote:notifyCenterFlash', {
			message: 'Saved to the remote host',
			detail: name,
			color: 'green',
			duration: 2000,
		});
		return;
	}
	if (event.kind === 'unwatched') {
		safeSend('remote:notifyToast', {
			title: 'No longer saving to the remote host',
			message: `Maestro can no longer watch the copy of ${name} on this computer, so changes you save to it from now on stay here. Open the file again to start saving back.`,
			color: 'yellow',
			dismissible: true,
		});
		return;
	}
	if (event.kind === 'kept') {
		safeSend('remote:notifyToast', {
			title: 'Your change was kept',
			message: event.replaced
				? `${name} was opened again, so the copy now holds the remote file. Your change, which was not saved there, is kept at ${event.keptAt}.`
				: `Your change to ${name}, which was not saved to the remote host, is kept at ${event.keptAt}.`,
			color: 'yellow',
			dismissible: true,
		});
		return;
	}
	safeSend('remote:notifyToast', {
		title:
			event.kind === 'conflict' ? 'Not saved to the remote host' : 'Save to the remote host failed',
		message:
			event.kind === 'conflict'
				? `${name} changed on the remote host since it was opened, so your change was not written there. Your version is kept at ${event.keptAt}. Later changes to this copy are not saved back: open the file again to start from the remote version.`
				: `${name}: ${event.message}. Your change is still in the copy on this computer.`,
		color: 'red',
		dismissible: true,
	});
}

function sshConfigOrThrow(sshRemoteId: string): SshRemoteConfig {
	const sshConfig = getSshRemoteById(sshRemoteId);
	if (!sshConfig) throw new Error(`SSH remote not found: ${sshRemoteId}`);
	return sshConfig;
}

function unwrapRemoteFsResult<T>(
	result: { success: boolean; data?: T; error?: string },
	fallbackError: string
): T {
	if (!result.success) throw new Error(result.error || fallbackError);
	return result.data as T;
}

async function runLocalOrRemoteFs<T>(
	sshRemoteId: string | undefined,
	ops: {
		remote: (sshConfig: SshRemoteConfig) => Promise<T>;
		local: () => Promise<T>;
		wrapErrorPrefix?: string;
	}
): Promise<T> {
	try {
		return sshRemoteId ? await ops.remote(sshConfigOrThrow(sshRemoteId)) : await ops.local();
	} catch (error) {
		if (ops.wrapErrorPrefix) {
			throw new Error(`${ops.wrapErrorPrefix}: ${error}`);
		}
		throw error;
	}
}

interface ReadDirEntry {
	name: string;
	isDirectory: boolean;
	isFile: boolean;
	isSymlink?: boolean;
	path: string;
}

interface StatFileResult {
	size: number;
	createdAt: string;
	modifiedAt: string;
	isDirectory: boolean;
	isFile: boolean;
}

/**
 * Local hot path for `fs:readDir`.
 * Handles non-symlinks inline synchronously without allocating a Promise per
 * entry; only follows actual symlinks via `resolveDirentType`. Broken symlinks
 * are shown as files so they still appear in the browser.
 */
async function readLocalDir(dirPath: string): Promise<ReadDirEntry[]> {
	const entries = await fs.readdir(dirPath, { withFileTypes: true });
	const results: ReadDirEntry[] = new Array(entries.length);
	const symlinkIndices: number[] = [];

	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		const fullPath = path.join(dirPath, entry.name);
		if (entry.isSymbolicLink?.() === true) {
			symlinkIndices.push(i);
			results[i] = {
				name: normalizeNfcFast(entry.name),
				isDirectory: false,
				isFile: false,
				isSymlink: true,
				path: fullPath,
			};
		} else {
			results[i] = {
				name: normalizeNfcFast(entry.name),
				isDirectory: entry.isDirectory(),
				isFile: entry.isFile(),
				// Preserve raw filesystem name in path for correct local operations
				path: fullPath,
			};
		}
	}

	if (symlinkIndices.length > 0) {
		await Promise.all(
			symlinkIndices.map(async (idx) => {
				const entry = entries[idx];
				const item = results[idx];
				const resolved = await resolveDirentType(entry, item.path);
				item.isDirectory = resolved.isDirectory;
				item.isFile = resolved.isFile || resolved.isBrokenSymlink;
			})
		);
	}

	return results;
}

/** Remote SSH path for `fs:readDir`. */
async function readRemoteDir(dirPath: string, sshRemoteId: string): Promise<ReadDirEntry[]> {
	const sshConfig = sshConfigOrThrow(sshRemoteId);
	const entries = unwrapRemoteFsResult(
		await readDirRemote(dirPath, sshConfig),
		'Failed to read remote directory'
	);
	// Map remote entries to match local format.
	// `readDirRemote` already classifies symlink targets in its single SSH
	// round trip (`symlinkTarget`), avoiding N per-symlink `statRemote` dials.
	// Fall back to `statRemote` only if an older/mocked entry omitted `symlinkTarget`.
	return Promise.all(
		entries.map(async (entry) => {
			const fullPath = dirPath.endsWith('/')
				? `${dirPath}${entry.name}`
				: `${dirPath}/${entry.name}`;
			let isDirectory = entry.isDirectory;
			let isFile = !entry.isDirectory && !entry.isSymlink;
			if (entry.isSymlink) {
				if (entry.symlinkTarget === 'directory') {
					isDirectory = true;
					isFile = false;
				} else if (entry.symlinkTarget === 'file') {
					isDirectory = false;
					isFile = true;
				} else if (entry.symlinkTarget === 'broken') {
					isDirectory = false;
					isFile = false;
				} else if (entry.isDirectory) {
					isDirectory = true;
					isFile = false;
				} else {
					const statResult = await statRemote(fullPath, sshConfig);
					if (statResult.success && statResult.data) {
						isDirectory = statResult.data.isDirectory;
						isFile = !statResult.data.isDirectory;
					} else {
						// Broken symlink or inaccessible target: keep entry visible as symlink
						isDirectory = false;
						isFile = false;
					}
				}
			}
			return {
				name: entry.name.normalize('NFC'),
				isDirectory,
				isFile,
				...(entry.isSymlink ? { isSymlink: true } : {}),
				// Preserve raw filesystem name in path for correct remote operations
				path: fullPath,
			};
		})
	);
}

/**
 * Local hot path for `fs:readFile`.
 * Preserves Parquet, SQLite, image (stream URL vs base64), media stream URL,
 * UTF-8 text reads, and the ENOENT/EISDIR return-null contracts.
 */
async function readLocalFile(
	event: Electron.IpcMainInvokeEvent | undefined,
	filePath: string
): Promise<string | null> {
	try {
		// Parquet is binary, columnar, and routinely larger than RAM.
		// Reading it as text would corrupt it and blow up the IPC
		// payload for a file the viewer only ever reads a window of, so
		// hand back a marker and let the ParquetViewer query it through
		// the `parquet:*` handlers instead.
		if (isParquetFile(filePath)) {
			return buildParquetPreviewMarker(filePath);
		}

		// SQLite is binary, can be far larger than RAM, and may be a live
		// app database, so a proven one hands back a marker for the SQLite
		// viewer instead of its bytes. The extension only decides whether
		// to sniff; the 16-byte header decides (`.db` is not a format), and
		// a candidate that fails it falls through to the text read below,
		// which is the binary card it always got. Local only: remote
		// databases are out of scope, since a copied database is a stale
		// one. A vanished file throws ENOENT here and returns null below.
		if (await isSqliteDatabaseFile(filePath)) {
			return buildSqlitePreviewMarker(filePath);
		}

		// Check if file is an image
		if (isImageFile(filePath)) {
			// Local desktop raster images stream over `maestro-media://` instead
			// of allocating multi-MB Node buffers and base64-encoding over IPC.
			// Keep `.svg` as base64 data URL (XSS safety) and keep base64 for
			// web-desktop bridge callers whose browser cannot load custom schemes.
			if (!isBridgeEvent(event) && isStreamableImageFile(filePath)) {
				const fileStat = await fs.stat(filePath);
				if (fileStat?.isDirectory?.()) {
					return null;
				}
				const revision =
					typeof fileStat?.mtimeMs === 'number' &&
					Number.isFinite(fileStat.mtimeMs) &&
					typeof fileStat?.size === 'number' &&
					Number.isFinite(fileStat.size)
						? `${Math.trunc(fileStat.mtimeMs)}-${fileStat.size}`
						: undefined;
				return buildLocalMediaStreamUrl(filePath, revision);
			}
			// Read image as buffer and convert to base64 data URL
			const ext = filePath.split('.').pop()?.toLowerCase() || '';
			const buffer = await fs.readFile(filePath);
			const base64 = buffer.toString('base64');
			return `data:${getImageMimeType(ext)};base64,${base64}`;
		}

		if (isMediaFile(filePath)) {
			// Audio/video never gets inlined the way images do - a long
			// recording would blow up the IPC payload and pin the whole file
			// in the renderer heap for as long as the tab is open. Hand back a
			// stream URL instead; the <audio>/<video> element range-requests
			// the bytes over the maestro-media:// protocol.
			//
			// Stat first so a missing file returns null like every other read
			// here. Minting the URL is pure string work, so without this a
			// deleted file handed back a perfectly valid URL, the protocol
			// 404'd, and the player blamed the codec for a file that was
			// simply gone.
			await fs.stat(filePath);
			return buildLocalMediaStreamUrl(filePath);
		}

		// Read text files as UTF-8
		return await fs.readFile(filePath, 'utf-8');
	} catch (error: any) {
		// Return null for missing files instead of throwing.
		// Prevents noisy Electron IPC error logging when callers
		// expect files that may not exist (e.g., .gitignore).
		if (error?.code === 'ENOENT') {
			return null;
		}
		// EISDIR happens when a caller passes a directory path (e.g., user
		// clicks an entry that resolved to a folder). Treat like ENOENT -
		// return null so the renderer can handle the absence cleanly instead
		// of surfacing an unhandled IPC rejection. Fixes MAESTRO-JP.
		if (error?.code === 'EISDIR') {
			return null;
		}
		throw new Error(`Failed to read file: ${error}`);
	}
}

/** Remote SSH path for `fs:readFile`. */
async function readRemoteFile(
	filePath: string,
	sshRemoteId: string,
	requestId: string | undefined,
	inflightReads: Map<string, AbortController>
): Promise<string | null> {
	try {
		// Parquet marker applies to remote files too: the parquet reader fetches
		// those into a local cache itself.
		if (isParquetFile(filePath)) {
			return buildParquetPreviewMarker(filePath);
		}

		const sshConfig = sshConfigOrThrow(sshRemoteId);

		// Images must be read as base64 ON THE REMOTE: a `cat`-over-SSH read
		// returns stdout decoded as text, which mangles binary bytes beyond
		// local recovery (the old "binary images may have issues" path). The
		// remote `base64` output is pure ASCII and survives the text channel.
		if (isImageFile(filePath)) {
			const imgExt = filePath.split('.').pop()?.toLowerCase() || '';
			const imgResult = await readBinaryFileRemoteAsBase64(filePath, sshConfig);
			if (!imgResult.success) {
				if (imgResult.error?.startsWith('File not found:')) {
					return null;
				}
				throw new Error(imgResult.error || 'Failed to read remote image');
			}
			return `data:${getImageMimeType(imgExt)};base64,${imgResult.data}`;
		}

		let result: Awaited<ReturnType<typeof readFileRemote>>;
		if (requestId) {
			const controller = new AbortController();
			inflightReads.set(requestId, controller);
			try {
				result = await readFileRemoteAbortable(filePath, sshConfig, controller.signal);
			} finally {
				inflightReads.delete(requestId);
			}
			if (controller.signal.aborted) {
				// Surface cancellation as null so the renderer can ignore
				// the result without it being a generic error.
				return null;
			}
		} else {
			result = await readFileRemote(filePath, sshConfig);
		}
		if (!result.success) {
			// Missing remote files mirror the local ENOENT path below: return
			// null instead of throwing so callers can handle absence cleanly
			// without surfacing an unhandled IPC rejection. (MAESTRO-MG/MF)
			if (result.error?.startsWith('File not found:')) {
				return null;
			}
			throw new Error(result.error || 'Failed to read remote file');
		}
		return result.data!;
	} catch (error: any) {
		if (error?.code === 'ENOENT' || error?.code === 'EISDIR') {
			return null;
		}
		throw new Error(`Failed to read file: ${error}`);
	}
}

/**
 * Local hot path for `fs:stat`.
 * Returns null on ENOENT/ENOTDIR (matching `fs:readFile` null contract).
 */
async function statLocalFile(filePath: string): Promise<StatFileResult | null> {
	try {
		const stats = await fs.stat(filePath);
		return {
			size: stats.size,
			createdAt: stats.birthtime.toISOString(),
			modifiedAt: stats.mtime.toISOString(),
			isDirectory: stats.isDirectory(),
			isFile: stats.isFile(),
		};
	} catch (error: any) {
		// Return null for missing files/paths instead of throwing, matching the
		// fs:readFile handler's ENOENT contract. Callers stat phantom targets
		// routinely (e.g. the Document Graph following unresolved [[wiki]] links),
		// and a missing target is an expected, benign condition - not an error.
		// ENOTDIR covers links that treat a file as a directory (e.g. `[[file.md/sub]]`).
		// Mirrors fs:readFile so callers avoid an unhandled IPC rejection reaching
		// Sentry. (MAESTRO-MH/ME)
		if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
			return null;
		}
		throw new Error(`Failed to get file stats: ${error}`);
	}
}

/** Remote SSH path for `fs:stat`. */
async function statRemoteFile(
	filePath: string,
	sshRemoteId: string
): Promise<StatFileResult | null> {
	try {
		const sshConfig = sshConfigOrThrow(sshRemoteId);
		const result = await statRemote(filePath, sshConfig);
		if (!result.success) {
			// Missing remote paths return null instead of throwing (mirrors the
			// local ENOENT handling and fs:readFile) so callers can handle
			// absence without an unhandled IPC rejection. (MAESTRO-MH/ME)
			if (result.error?.startsWith('Path not found:')) {
				return null;
			}
			throw new Error(result.error || 'Failed to get remote file stats');
		}
		// Map remote stat result to match local format
		// Note: remote stat doesn't provide createdAt (birthtime), use mtime as fallback
		const mtimeDate = new Date(result.data!.mtime);
		return {
			size: result.data!.size,
			createdAt: mtimeDate.toISOString(), // Fallback: use mtime for createdAt
			modifiedAt: mtimeDate.toISOString(),
			isDirectory: result.data!.isDirectory,
			isFile: !result.data!.isDirectory,
		};
	} catch (error: any) {
		if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
			return null;
		}
		throw new Error(`Failed to get file stats: ${error}`);
	}
}

/**
 * The write-back for remote copies opened in another app (`fs:watchRemoteCopy`).
 * Its watchers do not keep the app alive, and each watches one file.
 */
function createFilesystemWriteBack(safeSend: SafeSendFn | undefined): RemoteCopyWriteBack {
	return createRemoteCopyWriteBack({
		watchFile: (localPath, onChange, onError) => {
			if (!chokidarModule) {
				throw new Error('chokidar module was not loaded before starting remote copy watch');
			}
			const watcher = chokidarModule.watch(localPath, {
				ignoreInitial: true,
				persistent: false,
				// An app that saves by writing a sibling and renaming it over the file
				// still reads as one change to this path.
				atomic: true,
				awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
			});
			watcher.on('add', onChange);
			watcher.on('change', onChange);
			watcher.on('error', (error) => {
				logger.warn('Remote copy watcher failed', 'fs:watchRemoteCopy', {
					localPath,
					error: String(error),
				});
				onError(error);
			});
			return { close: () => watcher.close() };
		},
		statLocal: async (localPath) => {
			try {
				const stat = await fs.stat(localPath);
				return { size: stat.size, mtimeMs: stat.mtimeMs };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
				throw error;
			}
		},
		readLocal: (localPath) => fs.readFile(localPath),
		// `wx`: a kept version never replaces an earlier one.
		createLocal: (localPath, bytes) => fs.writeFile(localPath, bytes, { flag: 'wx' }),
		hashRemote: async (remotePath, sshRemoteId) => {
			const result = await sha256FileRemote(remotePath, sshConfigOrThrow(sshRemoteId));
			if (!result.success) throw new Error(result.error || 'The remote file could not be read');
			return result.data ?? null;
		},
		writeRemote: async (remotePath, bytes, sshRemoteId, expectedSha256) => {
			const result = await replaceFileRemoteIfUnchanged(
				remotePath,
				bytes,
				expectedSha256,
				sshConfigOrThrow(sshRemoteId)
			);
			if (result.success) return 'written';
			if (result.changed) return 'changed';
			throw new Error(result.error || 'The remote write failed');
		},
		notify: (event) => announceWriteBack(safeSend, event),
	});
}

let remoteCopyWriteBack: RemoteCopyWriteBack | null = null;

/**
 * On quit: send every opened remote copy's change not sent yet, then stop the
 * watches. Resolves when those writes are done; the quit path bounds the wait.
 */
export function flushRemoteCopyWriteBack(): Promise<void> {
	return remoteCopyWriteBack?.dispose() ?? Promise.resolve();
}

/**
 * The opened remote copies whose saved change has not reached the remote yet,
 * as `<remote path> (SSH remote <id>)`. The quit path logs them when it stops
 * waiting: those changes stay only in the copies on this machine.
 */
export function pendingRemoteCopyWrites(): string[] {
	return (remoteCopyWriteBack?.pendingCopies() ?? []).map(
		({ remotePath, sshRemoteId }) => `${remotePath} (SSH remote ${sshRemoteId})`
	);
}

export interface FilesystemHandlerDependencies {
	/** Broadcast to the renderers: the write-back of a remote copy reports through it. */
	safeSend?: SafeSendFn;
}

export function registerFilesystemHandlers(deps: FilesystemHandlerDependencies = {}): void {
	void remoteCopyWriteBack?.dispose();
	remoteCopyWriteBack = createFilesystemWriteBack(deps.safeSend);
	const writeBack = remoteCopyWriteBack;

	// Get user home directory
	ipcMain.handle('fs:homeDir', () => {
		return os.homedir();
	});
	ipcMain.handle('fs:directoryInfo', (_event, input?: string) => getHostDirectoryInfo(input));

	// Read directory contents (supports SSH remote)
	ipcMain.handle('fs:readDir', (_, dirPath: string, sshRemoteId?: string) => {
		if (!sshRemoteId) {
			return readLocalDir(dirPath);
		}
		return readRemoteDir(dirPath, sshRemoteId);
	});

	// Walk a local directory tree in one round-trip.
	//
	// The renderer's own recursive walk needs an `fs:readDir` round-trip per
	// directory, so a large tree costs hundreds of them and each one waits its
	// turn on a renderer main thread that may be busy rendering a streaming
	// transcript. Doing the walk here keeps it at the ~100ms of real filesystem
	// work it always was. SSH trees have their own batched loader.
	ipcMain.handle(
		'fs:readDirTree',
		async (
			_,
			dirPath: string,
			options: {
				maxDepth: number;
				maxEntries?: number;
				alwaysVisibleMaxEntries?: number | null;
				ignorePatterns?: string[];
				exactIgnoreDirs?: string[];
				honorGitignore?: boolean;
				expandedPaths?: string[];
			}
		) => walkLocalFileTree(dirPath, options)
	);

	// In-flight cancellable remote reads keyed by renderer-supplied requestId.
	// Lets the renderer SIGTERM the underlying ssh+cat when the user closes
	// the file tab mid-load (e.g. they double-clicked a huge file by mistake).
	const inflightReads = new Map<string, AbortController>();

	// Read file contents (supports SSH remote, with image base64 encoding).
	// requestId is optional; when present, the read is cancellable via fs:cancelReadFile.
	ipcMain.handle(
		'fs:readFile',
		(event, filePath: string, sshRemoteId?: string, requestId?: string) => {
			if (!sshRemoteId) {
				return readLocalFile(event, filePath);
			}
			return readRemoteFile(filePath, sshRemoteId, requestId, inflightReads);
		}
	);

	const MAX_IPC_LIST_TREE_DEPTH = 100;
	const assertValidListTreeOptions = (options: unknown): void => {
		if (options === undefined) return;
		if (options === null || typeof options !== 'object' || Array.isArray(options)) {
			throw new RangeError('Invalid listTree options: expected an object');
		}
		const { maxDepth, maxFiles } = options as Record<string, unknown>;
		if (
			maxDepth !== undefined &&
			(typeof maxDepth !== 'number' ||
				!Number.isSafeInteger(maxDepth) ||
				maxDepth < 0 ||
				maxDepth > MAX_IPC_LIST_TREE_DEPTH)
		) {
			throw new RangeError(
				`Invalid maxDepth: expected an integer between 0 and ${MAX_IPC_LIST_TREE_DEPTH}`
			);
		}
		if (
			maxFiles !== undefined &&
			(typeof maxFiles !== 'number' || !Number.isSafeInteger(maxFiles) || maxFiles < 0)
		) {
			throw new RangeError('Invalid maxFiles: expected a non-negative safe integer');
		}
	};

	// Enumerate a remote directory tree in a single SSH round-trip.
	// Replaces N-per-directory `ls` recursion with two batched `find` calls
	// bundled into one SSH command. Used by the file explorer to load remote
	// trees in 1-2 round-trips total instead of one per directory.
	// SSH-only: local trees use direct fs recursion in the renderer.
	ipcMain.handle(
		'fs:listTreeRemote',
		async (_, rootPath: string, sshRemoteId: string, options: ListTreeOptions) => {
			assertValidListTreeOptions(options);
			const data = unwrapRemoteFsResult(
				await listTreeRemote(rootPath, options ?? {}, sshConfigOrThrow(sshRemoteId)),
				'Failed to list remote tree'
			);
			// Normalize names to NFC to match the readDir handler's behavior
			// (paths may contain composed/decomposed unicode on macOS remotes).
			return {
				directories: data.directories.map((p) => p.normalize('NFC')),
				files: data.files.map((p) => p.normalize('NFC')),
				truncated: data.truncated,
			};
		}
	);

	// Enumerate multiple remote directories in a single SSH shell invocation.
	// Used by the file explorer to restore depth-capped expanded folders in 1
	// round-trip per depth level instead of up to 20 sequential SSH calls.
	ipcMain.handle(
		'fs:listTreeBatchRemote',
		async (_, entries: ListTreeBatchEntry[], sshRemoteId: string) => {
			if (!Array.isArray(entries) || entries.length === 0) {
				return [];
			}
			for (const entry of entries) {
				if (!entry || typeof entry !== 'object' || typeof entry.rootPath !== 'string') {
					throw new RangeError('Invalid listTreeBatchRemote entry');
				}
				assertValidListTreeOptions(entry.options);
			}
			const results = unwrapRemoteFsResult(
				await listTreeBatchRemote(entries, sshConfigOrThrow(sshRemoteId)),
				'Failed to batch-list remote trees'
			);
			return results.map((item) =>
				item.success && item.data
					? {
							success: true as const,
							data: {
								directories: item.data.directories.map((p) => p.normalize('NFC')),
								files: item.data.files.map((p) => p.normalize('NFC')),
								truncated: item.data.truncated,
							},
						}
					: {
							success: false as const,
							error: item.error,
						}
			);
		}
	);

	// Cancel an in-flight remote file read by requestId.
	// Aborts the SSH child process so we don't waste bandwidth on a file the
	// user already closed. No-op if the requestId is unknown (read may have
	// completed or never started).
	ipcMain.handle('fs:cancelReadFile', (_, requestId: string) => {
		const controller = inflightReads.get(requestId);
		if (controller) {
			controller.abort();
		}
	});

	// Download a remote SSH file to the local disk. The remote bytes are read as
	// base64 ON THE REMOTE (binary-safe over SSH's text channel) and decoded to
	// raw bytes locally. SSH-only: there is no local fallback because a local file
	// is already on disk and needs no download. When `localDestPath` is omitted the
	// file lands in a temp dir (used by "Open in Default App" for remote binaries);
	// pass an explicit path for the user-chosen "Download File" save location.
	// Returns the absolute path the file was written to.
	ipcMain.handle(
		'fs:downloadRemoteFile',
		async (_, remotePath: string, sshRemoteId: string, localDestPath?: string) => {
			const sshConfig = sshConfigOrThrow(sshRemoteId);

			if (localDestPath) {
				await downloadRemoteFileTo(remotePath, localDestPath, sshConfig);
				return { success: true, path: localDestPath };
			}
			const destPath = remoteDownloadTempPath(sshRemoteId, remotePath);
			// A copy opened in another app may hold a change the remote does not have
			// yet: it stays (the write is tried again), never replaced by a fetch. The
			// fetch runs in that copy's own queue, so no save of it interleaves.
			await writeBack.refetch(
				{ localPath: destPath, remotePath, sshRemoteId },
				{
					download: () => readRemoteFileBytes(remotePath, sshConfig),
					stage: async (bytes) => {
						await fs.mkdir(path.dirname(destPath), { recursive: true });
						return stageLocalFile(destPath, bytes);
					},
				}
			);
			return { success: true, path: destPath };
		}
	);

	// Watch the copy `fs:downloadRemoteFile` fetched for a remote file (no
	// destination named), and write a change saved in another app back to the
	// remote file. The copy's path is derived here, never taken from the caller,
	// so only a fetched copy can be sent to the remote. Call it right after the
	// fetch: the copy's bytes now are what the remote held. A copy that does not
	// save back (too large, or one a refetch could not start over) answers why,
	// for the flash.
	ipcMain.handle(
		'fs:watchRemoteCopy',
		async (_, remotePath: string, sshRemoteId: string): Promise<RemoteCopyWatchResult> => {
			sshConfigOrThrow(sshRemoteId);
			await loadChokidar();
			const localPath = remoteDownloadTempPath(sshRemoteId, remotePath);
			try {
				await writeBack.watch({ localPath, remotePath, sshRemoteId });
			} catch (error) {
				if (!(error instanceof RemoteCopyNotSavedBackError)) throw error;
				return { path: localPath, savesBack: false, reason: error.message };
			}
			return { path: localPath, savesBack: true };
		}
	);

	// Download a remote SSH folder (its whole tree) to a temp folder on this
	// machine, for actions that must hand a real folder to the OS (the Files
	// panel's Option-drag out to Finder). Same temp layout as a single file.
	// Returns the local folder path and how many files it holds.
	ipcMain.handle('fs:downloadRemoteFolder', async (_, remotePath: string, sshRemoteId: string) => {
		const sshConfig = sshConfigOrThrow(sshRemoteId);
		const destPath = remoteDownloadTempPath(sshRemoteId, remotePath.replace(/\/+$/, ''));
		const fileCount = await remoteFolderDownloads.enqueue(destPath, () =>
			downloadRemoteDirToLocal(remotePath, destPath, sshConfig)
		);
		return { success: true, path: destPath, fileCount };
	});

	// Get file/directory statistics (supports SSH remote)
	ipcMain.handle('fs:stat', (_, filePath: string, sshRemoteId?: string) => {
		if (!sshRemoteId) {
			return statLocalFile(filePath);
		}
		return statRemoteFile(filePath, sshRemoteId);
	});

	// Local directory totals: walked on a worker thread and remembered, to the
	// same depth as the remote walk. Scoped to the registration rather than the
	// module so a re-registration starts clean.
	const readLocalDirectorySize = createDirectorySizeReader({
		limits: { maxDepth: DIRECTORY_SIZE_MAX_DEPTH },
	});

	// In-flight and just-settled remote directory-size walks, keyed by request.
	// Scoped to the registration for the same reason.
	const directorySizeCache = new Map<
		string,
		{ startedAt: number; result: Promise<DirectorySizeResult> }
	>();

	// Calculate total size of a directory recursively
	// Respects the same ignore patterns as loadFileTree
	ipcMain.handle(
		'fs:directorySize',
		async (
			_,
			dirPath: string,
			sshRemoteId?: string,
			ignorePatterns?: string[],
			honorGitignore?: boolean
		) => {
			// SSH remote: the same walk rule (patterns, .gitignore, depth) over SSH, so
			// one tree gives the same counts and size wherever the agent runs.
			const sshConfig = sshRemoteId ? sshConfigOrThrow(sshRemoteId) : undefined;

			// Local: the reader owns the walk, on a worker thread, and what it
			// remembers. The handler's part is the patterns (same logic as loadFileTree).
			if (!sshConfig) {
				let effectivePatterns = ignorePatterns ?? LOCAL_IGNORE_DEFAULTS;
				if (honorGitignore) {
					try {
						const gitignorePath = path.join(dirPath, '.gitignore');
						const content = await fs.readFile(gitignorePath, 'utf-8');
						if (content) {
							effectivePatterns = [...effectivePatterns, ...parseGitignoreContent(content)];
						}
					} catch {
						// .gitignore may not exist or be readable - not an error
					}
				}
				return readLocalDirectorySize(dirPath, effectivePatterns);
			}

			// The Files panel asks for this from several places that all fire inside
			// one refresh cycle (tree load, git refresh, auto-refresh tick), and the
			// answer is a full walk of the working directory over SSH. Collapse
			// those into one walk: a request that arrives while a matching walk is
			// still running joins it, and the settled answer is reused for a beat
			// afterwards so the back-to-back callers do not each pay for it.
			const cacheKey = `${sshRemoteId}\u0000${dirPath}\u0000${honorGitignore ? 1 : 0}\u0000${(
				ignorePatterns ?? LOCAL_IGNORE_DEFAULTS
			).join('\u0001')}`;
			const cached = directorySizeCache.get(cacheKey);
			if (cached && Date.now() - cached.startedAt < DIRECTORY_SIZE_CACHE_MS) {
				return cached.result;
			}

			const pending = computeRemoteDirectorySize(sshConfig);
			const now = Date.now();
			// Prune while we are here so a long-lived session cannot accumulate one
			// entry per directory the user ever opened.
			for (const [key, entry] of directorySizeCache) {
				if (now - entry.startedAt >= DIRECTORY_SIZE_CACHE_MS) directorySizeCache.delete(key);
			}
			directorySizeCache.set(cacheKey, { startedAt: now, result: pending });
			// A failed walk must not be cached: the next caller should retry, not
			// inherit the rejection for the rest of the TTL.
			pending.catch(() => directorySizeCache.delete(cacheKey));
			return pending;

			/**
			 * The local walk's rule on an SSH remote: the same patterns (with the
			 * root's .gitignore read on the remote), the same depth, matched the way
			 * `shouldIgnore()` matches them. The remote does the counting and the
			 * sum, so every file is counted and no path crosses the wire.
			 */
			async function computeRemoteDirectorySize(
				remote: SshRemoteConfig
			): Promise<DirectorySizeResult> {
				let effectivePatterns = ignorePatterns ?? LOCAL_IGNORE_DEFAULTS;
				if (honorGitignore) {
					const gitignore = await readFileRemote(path.posix.join(dirPath, '.gitignore'), remote);
					if (gitignore.success && gitignore.data) {
						effectivePatterns = [...effectivePatterns, ...parseGitignoreContent(gitignore.data)];
					}
				}
				const totals = await treeTotalsRemote(
					dirPath,
					{ maxDepth: DIRECTORY_SIZE_MAX_DEPTH, ignorePatterns: effectivePatterns },
					remote
				);
				if (!totals.success || !totals.data) {
					throw new Error(totals.error || 'Failed to get remote directory size');
				}
				return totals.data;
			}
		}
	);

	// Write content to file (supports SSH remote)
	ipcMain.handle(
		'fs:writeFile',
		async (_, filePath: string, content: string, sshRemoteId?: string) =>
			runLocalOrRemoteFs(sshRemoteId, {
				wrapErrorPrefix: 'Failed to write file',
				remote: async (sshConfig) => {
					unwrapRemoteFsResult(
						await writeFileRemote(filePath, content, sshConfig),
						'Failed to write remote file'
					);
					return { success: true };
				},
				local: async () => {
					await fs.writeFile(filePath, content, 'utf-8');
					return { success: true };
				},
			})
	);

	// Write a base64 data URL to disk as binary (supports SSH remote). Used by
	// the image annotator's "save to file" flow, where the composited image is a
	// `data:image/...;base64,...` URL that must be written as raw bytes (the
	// plain `fs:writeFile` handler encodes content as UTF-8, which corrupts
	// binary payloads).
	ipcMain.handle(
		'fs:writeImageFile',
		async (_, filePath: string, dataUrl: string, sshRemoteId?: string) => {
			const decodeImageBuffer = (): Buffer => {
				const commaIndex = dataUrl.indexOf(',');
				const base64 =
					commaIndex >= 0 && dataUrl.startsWith('data:') ? dataUrl.slice(commaIndex + 1) : dataUrl;
				return Buffer.from(base64, 'base64');
			};
			return runLocalOrRemoteFs(sshRemoteId, {
				wrapErrorPrefix: 'Failed to write image file',
				remote: async (sshConfig) => {
					const buffer = decodeImageBuffer();
					unwrapRemoteFsResult(
						await writeFileRemote(filePath, buffer, sshConfig),
						'Failed to write remote file'
					);
					return { success: true };
				},
				local: async () => {
					const buffer = decodeImageBuffer();
					await fs.writeFile(filePath, buffer);
					return { success: true };
				},
			});
		}
	);

	// Create a directory (supports SSH remote). Recursive so intermediate
	// parents are created as needed.
	ipcMain.handle('fs:mkdir', async (_, dirPath: string, sshRemoteId?: string) =>
		runLocalOrRemoteFs(sshRemoteId, {
			wrapErrorPrefix: 'Failed to create directory',
			remote: async (sshConfig) => {
				unwrapRemoteFsResult(
					await mkdirRemote(dirPath, sshConfig, true),
					'Failed to create remote directory'
				);
				return { success: true };
			},
			local: async () => {
				await fs.mkdir(dirPath, { recursive: true });
				return { success: true };
			},
		})
	);

	// Resolve and ensure the user-private scratch directory for Quick Chat
	// sessions so ephemeral questions never create folders inside ~/Maestro,
	// survive OS /tmp cleanup across reboots, and stay safe from shared /tmp hijacking.
	ipcMain.handle('fs:getQuickChatDir', async () => {
		const baseDir = typeof app?.getPath === 'function' ? app.getPath('userData') : os.tmpdir();
		const quickChatDir = path.join(baseDir, 'maestro-quick-chat');
		await fs.mkdir(quickChatDir, { recursive: true, mode: 0o700 });
		return quickChatDir;
	});

	// Rename a file or folder (supports SSH remote)
	ipcMain.handle('fs:rename', async (_, oldPath: string, newPath: string, sshRemoteId?: string) =>
		runLocalOrRemoteFs(sshRemoteId, {
			wrapErrorPrefix: 'Failed to rename',
			remote: async (sshConfig) => {
				unwrapRemoteFsResult(
					await renameRemote(oldPath, newPath, sshConfig),
					'Failed to rename remote file'
				);
				return { success: true };
			},
			local: async () => {
				await fs.rename(oldPath, newPath);
				return { success: true };
			},
		})
	);

	// Copy a file or folder from an arbitrary source path into a destination path.
	// Used by drag-and-drop import of OS files/folders into the file tree. The
	// source is always a local OS path; the destination is local unless
	// `sshRemoteId` is set, in which case the source is uploaded to the remote
	// host over SSH (the file panel is showing a remote session).
	ipcMain.handle(
		'fs:copyPath',
		async (
			_,
			sourcePath: string,
			destPath: string,
			options?: { overwrite?: boolean; sshRemoteId?: string }
		) => {
			const overwrite = options?.overwrite ?? false;
			return runLocalOrRemoteFs(options?.sshRemoteId, {
				wrapErrorPrefix: 'Failed to copy',
				remote: async (sshConfig) => {
					await uploadLocalPathToRemote(sourcePath, destPath, sshConfig, overwrite);
					return { success: true };
				},
				local: async () => {
					// `recursive: true` copies folders wholesale; for plain files it is a no-op.
					// `force`/`errorOnExist` encode the conflict decision the renderer already made.
					await fs.cp(sourcePath, destPath, {
						recursive: true,
						force: overwrite,
						errorOnExist: !overwrite,
					});
					return { success: true };
				},
			});
		}
	);

	// Delete a file or folder (with recursive option for folders, supports SSH remote)
	ipcMain.handle(
		'fs:delete',
		async (_, targetPath: string, options?: { recursive?: boolean; sshRemoteId?: string }) => {
			const recursive = options?.recursive ?? true;
			return runLocalOrRemoteFs(options?.sshRemoteId, {
				wrapErrorPrefix: 'Failed to delete',
				remote: async (sshConfig) => {
					unwrapRemoteFsResult(
						await deleteRemote(targetPath, sshConfig, recursive),
						'Failed to delete remote file'
					);
					return { success: true };
				},
				local: async () => {
					await deleteLocalPath(targetPath, recursive);
					return { success: true };
				},
			});
		}
	);

	// Delete a batch of files/folders in ONE IPC call (supports SSH remote).
	//
	// The renderer used to loop `fs:delete` per path, which serialized a full
	// round trip - plus a `stat` and the SSH handshake - behind every single
	// file. On a slow volume or a remote host that per-file latency is the whole
	// cost, and a 125-file multi-select took over 30 seconds (issue #1423).
	//
	// Unlike `fs:delete` this RESOLVES with a per-path outcome instead of
	// throwing on the first failure: a partial delete is the normal case for a
	// bulk operation (one locked or permission-denied file among many), and the
	// caller needs to know which paths survived so it can report and attribute
	// them rather than losing the whole batch to one bad entry.
	ipcMain.handle(
		'fs:deleteMany',
		async (
			_,
			targetPaths: string[],
			options?: { recursive?: boolean; sshRemoteId?: string }
		): Promise<{ results: BulkDeleteResult[] }> => {
			if (!Array.isArray(targetPaths) || targetPaths.length === 0) {
				return { results: [] };
			}

			const recursive = options?.recursive ?? true;
			return runLocalOrRemoteFs(options?.sshRemoteId, {
				remote: async (sshConfig) => {
					const remoteResults = await deleteManyRemote(targetPaths, sshConfig, recursive);
					return {
						results: remoteResults.map((result, index) => ({
							path: targetPaths[index],
							success: result.success,
							...(result.success ? {} : { error: result.error || 'Failed to delete remote file' }),
						})),
					};
				},
				local: async () => {
					// Local: overlap the deletes so per-file latency stops being additive.
					const results = await mapWithConcurrency(
						targetPaths,
						LOCAL_FILE_DELETE_CONCURRENCY,
						async (targetPath): Promise<BulkDeleteResult> => {
							try {
								await deleteLocalPath(targetPath, recursive);
								return { path: targetPath, success: true };
							} catch (error) {
								return {
									path: targetPath,
									success: false,
									error: error instanceof Error ? error.message : String(error),
								};
							}
						}
					);
					return { results };
				},
			});
		}
	);

	// Compress a folder into a .zip sitting beside it in the parent directory.
	// The archive is named after the folder; when that name is taken the next
	// free `-N` suffix is used, so repeated compressions never clobber an
	// existing archive.
	ipcMain.handle(
		'fs:compressFolder',
		async (_, folderPath: string, options?: { sshRemoteId?: string }) => {
			const folderName = path.basename(folderPath.replace(/[\\/]+$/, ''));
			const parentDir = path.dirname(folderPath.replace(/[\\/]+$/, ''));

			return runLocalOrRemoteFs(options?.sshRemoteId, {
				remote: async (sshConfig) => {
					const compressed = unwrapRemoteFsResult(
						await compressFolderUniqueRemote(folderPath, sshConfig),
						'Failed to compress remote folder'
					);
					return { success: true, path: compressed.path, name: compressed.name };
				},
				local: async () => {
					const destPath = await resolveUniqueZipPath(
						path.join(parentDir, folderName),
						async (candidate) => existsSync(candidate)
					);

					await writeZipArchive(destPath, (archive) => {
						// Nest everything under the folder's own name so unzipping produces a
						// single folder rather than spraying its contents into the cwd.
						archive.directory(folderPath, folderName);
					});

					return { success: true, path: destPath, name: path.basename(destPath) };
				},
			});
		}
	);

	// Count items in a directory (for delete confirmation, supports SSH remote)
	ipcMain.handle('fs:countItems', async (_, dirPath: string, sshRemoteId?: string) =>
		runLocalOrRemoteFs(sshRemoteId, {
			wrapErrorPrefix: 'Failed to count items',
			remote: async (sshConfig) => {
				const result = await countItemsRemote(dirPath, sshConfig);
				if (!result.success || !result.data) {
					throw new Error(result.error || 'Failed to count remote items');
				}
				return result.data;
			},
			local: async () => {
				let fileCount = 0;
				let folderCount = 0;

				const countRecursive = async (dir: string) => {
					const entries = await fs.readdir(dir, { withFileTypes: true });
					for (const entry of entries) {
						const fullPath = path.join(dir, entry.name);
						let isDir: boolean;
						if (entry.isSymbolicLink?.() === true) {
							const resolved = await resolveDirentType(entry, fullPath);
							isDir = resolved.isDirectory;
						} else {
							isDir = entry.isDirectory();
						}
						if (isDir) {
							folderCount++;
							await countRecursive(fullPath);
						} else {
							// Files, symlinks-to-files, and broken symlinks all count as files
							fileCount++;
						}
					}
				};

				await countRecursive(dirPath);
				return { fileCount, folderCount };
			},
		})
	);

	// Fetch image from URL and return as base64 data URL (avoids CORS issues)
	// Only allows http/https and blocks requests (including redirects) to private/internal networks
	ipcMain.handle('fs:fetchImageAsBase64', async (_, url: string) => {
		try {
			const validateImageUrl = (candidate: string): URL => {
				let parsed: URL;
				try {
					parsed = new URL(candidate);
				} catch {
					throw new Error(`Invalid URL: ${candidate}`);
				}
				if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
					throw new Error(`Protocol not allowed: ${parsed.protocol}`);
				}
				const hostname = parsed.hostname.toLowerCase();
				if (isPrivateHostname(hostname)) {
					throw new Error(`Requests to private/internal addresses are not allowed: ${hostname}`);
				}
				return parsed;
			};

			const cancelResponseBody = (res: Response | undefined): void => {
				try {
					void Promise.resolve(res?.body?.cancel?.()).catch(() => {});
				} catch {
					// Ignore synchronous cancel errors on already-closed or mocked streams
				}
			};

			let currentUrl = validateImageUrl(url).toString();
			const deadline = Date.now() + IMAGE_FETCH_TIMEOUT_MS;

			for (let redirects = 0; redirects <= MAX_IMAGE_REDIRECTS; redirects++) {
				const remainingMs = deadline - Date.now();
				if (remainingMs <= 0) {
					throw new DOMException(
						`Request to ${currentUrl} timed out after ${IMAGE_FETCH_TIMEOUT_MS}ms`,
						'TimeoutError'
					);
				}

				const hopResult = await fetchWithBodyTimeout<
					{ kind: 'redirect'; nextUrl: string } | { kind: 'image'; dataUrl: string }
				>(
					currentUrl,
					async (response) => {
						if (response.status >= 300 && response.status < 400) {
							cancelResponseBody(response);
							const location = response.headers?.get('location');
							if (!location) throw new Error(`HTTP ${response.status}`);
							if (redirects === MAX_IMAGE_REDIRECTS) {
								throw new Error('Too many redirects while fetching image');
							}
							const nextUrl = validateImageUrl(new URL(location, currentUrl).toString()).toString();
							return { kind: 'redirect', nextUrl };
						}

						if (!response.ok) {
							cancelResponseBody(response);
							throw new Error(`HTTP ${response.status ?? 'unknown'}`);
						}

						// Validate and normalize response content-type so raw header params cannot inject into data URLs
						const rawContentType = response.headers.get('content-type') || '';
						const mimeType = rawContentType.split(';')[0].trim().toLowerCase();
						if (!SAFE_IMAGE_MIME_RE.test(mimeType)) {
							cancelResponseBody(response);
							throw new Error(`Response is not an image: ${rawContentType}`);
						}

						// Enforce 25 MB cap from Content-Length before buffering response bytes.
						const contentLengthHeader = response.headers.get('content-length');
						if (contentLengthHeader) {
							const declaredBytes = Number.parseInt(contentLengthHeader, 10);
							if (Number.isFinite(declaredBytes) && declaredBytes > IMAGE_FETCH_MAX_BYTES) {
								void response.body?.cancel?.();
								throw new Error(
									`Image exceeds maximum size of ${formatSize(IMAGE_FETCH_MAX_BYTES)} (${formatSize(declaredBytes)})`
								);
							}
						}

						let buffer: Buffer;
						if (response.body && typeof response.body.getReader === 'function') {
							const reader = response.body.getReader();
							const chunks: Uint8Array[] = [];
							let totalBytes = 0;
							try {
								while (true) {
									const { done, value } = await reader.read();
									if (done) break;
									if (value) {
										totalBytes += value.byteLength;
										if (totalBytes > IMAGE_FETCH_MAX_BYTES) {
											await reader.cancel();
											throw new Error(
												`Image exceeds maximum size of ${formatSize(IMAGE_FETCH_MAX_BYTES)}`
											);
										}
										chunks.push(value);
									}
								}
							} finally {
								reader.releaseLock();
							}
							buffer = Buffer.concat(chunks, totalBytes);
						} else {
							const arrayBuffer = await response.arrayBuffer();
							if (arrayBuffer.byteLength > IMAGE_FETCH_MAX_BYTES) {
								throw new Error(
									`Image exceeds maximum size of ${formatSize(IMAGE_FETCH_MAX_BYTES)}`
								);
							}
							buffer = Buffer.from(arrayBuffer);
						}
						const base64 = buffer.toString('base64');
						return { kind: 'image', dataUrl: `data:${mimeType};base64,${base64}` };
					},
					{ redirect: 'manual' },
					remainingMs
				);

				if (hopResult.kind === 'image') {
					return hopResult.dataUrl;
				}
				currentUrl = hopResult.nextUrl;
			}
			throw new Error('Too many redirects while fetching image');
		} catch (error) {
			void captureException(error);
			// Return null on failure - let caller handle gracefully
			logger.warn(`Failed to fetch image from ${url}: ${error}`, 'fs:fetchImageAsBase64');
			return null;
		}
	});

	// Start an OS-level file drag-out (drag a file from the file panel to Finder/
	// Explorer). Uses Electron's `webContents.startDrag`, which must run on the
	// sender's webContents and *replaces* the in-flight HTML5 drag - the renderer
	// gates this behind a modifier so the normal move/@mention drag is untouched.
	//
	// `paths` are absolute LOCAL paths that must already exist on disk: for remote
	// (SSH) files the renderer downloads to a temp file first and passes that. We
	// filter to existing paths so a stale/racing path can't make startDrag throw.
	// Fire-and-forget (`ipcMain.on`) so it attaches to the live drag gesture with
	// minimal latency.
	ipcMain.on('fs:startDragOut', (event, paths?: unknown) => {
		try {
			if (!Array.isArray(paths)) return;
			const existing = paths.filter(
				(p): p is string => typeof p === 'string' && p.length > 0 && existsSync(p)
			);
			if (existing.length === 0) return;
			const icon = getDragOutIcon();
			// `file` for a single item, `files` for a batch - both are valid startDrag
			// shapes; passing the singular form for one item is the documented default.
			event.sender.startDrag(
				existing.length === 1
					? { file: existing[0], icon }
					: { file: existing[0], files: existing, icon }
			);
		} catch (error) {
			logger.warn(`Failed to start OS file drag-out: ${error}`, 'fs:startDragOut');
			void captureException(error);
		}
	});
}
