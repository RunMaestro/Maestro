/**
 * Cue backup manager - owns creation, listing, inspection, and restore of
 * Cue config snapshots. A snapshot bundles every distinct workspace's
 * `.maestro/cue.yaml` plus its `.maestro/prompts/*.md` into a single zip
 * under `userData/cue-backups/`. A `manifest.json` at the zip root records
 * the source cwd for each workspace so restore can map files back.
 */

import fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type ArchiverModule from 'archiver';
import {
	assertNoSymlinkOnPath,
	readZipArchive,
	readZipArchiveBuffer,
	readZipFileBytes,
	type ZipArchive,
} from '../../utils/zip-archive';
import {
	foldPathCase,
	isPathWithin,
	realpathThroughAncestor,
} from '../../utils/real-path-containment';
import { resolveUserDataDir } from '../../../shared/userDataDir';
import { CUE_CONFIG_PATH, CUE_PROMPTS_DIR, MAESTRO_DIR } from '../../../shared/maestro-paths';
import {
	CUE_BACKUP_MANIFEST_VERSION,
	cueBackupStatusKey,
	type CueBackupAgentRef,
	type CueBackupDiffStatusMap,
	type CueBackupFileEntry,
	type CueBackupManifest,
	type CueBackupRestoreResult,
	type CueBackupSummary,
	type CueBackupWorkspaceEntry,
} from '../../../shared/cue-backup-types';
import type { StoredSession } from '../../stores/types';
import { resolveCueConfigPath } from '../config/cue-config-repository';
import { withCueYamlLock } from '../config/cue-yaml-lock';
import { writeCueYamlAtomicSync } from '../cue-yaml-write';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';

const LOG_CONTEXT = '[CueBackup]';
const BACKUP_DIR_NAME = 'cue-backups';
const MANIFEST_NAME = 'manifest.json';
const TEMP_BACKUP_PREFIX = '.tmp-';
const MAX_PUBLISH_ATTEMPTS = 1000;

/** Bounded zip-bomb caps enforced on every backup read (Tier 0 hard floor). */
export const CUE_BACKUP_MAX_ENTRIES = 2048;
export const CUE_BACKUP_MAX_ORIGINAL_SIZE = 64 * 1024 * 1024;
/**
 * Maximum compressed backup zip file size read into memory (Tier 0 hard floor).
 * Sized slightly above `CUE_BACKUP_MAX_ORIGINAL_SIZE` so a legitimate stored
 * (uncompressed) backup at the full 64 MiB payload cap plus zip headers is
 * accepted while rejecting oversized archives before reading bytes into memory.
 */
export const CUE_BACKUP_MAX_ARCHIVE_BYTES = CUE_BACKUP_MAX_ORIGINAL_SIZE + 4 * 1024 * 1024;
export const CUE_BACKUP_MAX_ENTRY_SIZE = 2 * 1024 * 1024;
/**
 * Bounded per-entry recovery ceiling for pre-upgrade backup snapshots that
 * predate the 2 MiB creation cap (manifests without a `maxEntrySize` marker).
 * Entry count and aggregate size caps still apply strictly.
 */
export const CUE_BACKUP_LEGACY_MAX_ENTRY_SIZE = 16 * 1024 * 1024;
export const CUE_BACKUP_MAX_COMPRESSION_RATIO = 100;
/**
 * Bounded compression-ratio recovery ceiling for pre-upgrade backup snapshots
 * (manifests without a `maxEntrySize` marker). Legitimate multi-megabyte
 * repetitive Markdown prompts deflated at zlib level 6/9 routinely exceed
 * 100:1 (typically 250:1-600:1), while keeping recovery strictly bounded below
 * DEFLATE's ~1032:1 degenerate all-zero zip-bomb ceiling alongside
 * `CUE_BACKUP_LEGACY_MAX_ENTRY_SIZE` and `CUE_BACKUP_MAX_ORIGINAL_SIZE`.
 */
export const CUE_BACKUP_LEGACY_MAX_COMPRESSION_RATIO = 1000;

type StoredCueBackupManifest = CueBackupManifest & {
	maxEntrySize?: number;
};

const MANIFEST_ONLY = {
	names: [MANIFEST_NAME],
	maxFileSize: CUE_BACKUP_MAX_ARCHIVE_BYTES,
	maxEntries: 1,
	maxOriginalSize: CUE_BACKUP_MAX_ENTRY_SIZE,
	maxEntrySize: CUE_BACKUP_MAX_ENTRY_SIZE,
	maxCompressionRatio: CUE_BACKUP_MAX_COMPRESSION_RATIO,
} as const;

const CUE_BACKUP_FULL_READ = {
	maxFileSize: CUE_BACKUP_MAX_ARCHIVE_BYTES,
	maxEntries: CUE_BACKUP_MAX_ENTRIES,
	maxOriginalSize: CUE_BACKUP_MAX_ORIGINAL_SIZE,
	maxEntrySize: CUE_BACKUP_MAX_ENTRY_SIZE,
	maxCompressionRatio: CUE_BACKUP_MAX_COMPRESSION_RATIO,
} as const;

export interface CueBackupOptions {
	/** Directory storing backup zips. Defaults to `<resolveUserDataDir()>/cue-backups`. */
	backupsDir?: string;
}

export interface CreateCueBackupOptions extends CueBackupOptions {
	/** App version recorded in `manifest.appVersion`. Defaults to `'unknown'`. */
	appVersion?: string;
}

function assertValidWorkspaceId(workspaceId: string): void {
	if (!workspaceId || workspaceId === '.' || workspaceId === '..' || /[/\\\0]/.test(workspaceId)) {
		throw new Error(`Invalid backup workspace id: ${workspaceId}`);
	}
}

/**
 * Validate a backup-relative file path by segment rather than a rigid filename
 * character set. Accepts `cue.yaml` or a single regular `.md` filename directly
 * under `prompts/` (including ordinary spaces/punctuation like
 * `prompts/review notes.md` or `prompts/team (v2).md`), while rejecting path
 * traversal (`..`), null bytes, control characters, nested directories, and
 * non-`.md` files.
 */
function assertValidBackupRelativePath(relativePath: string): void {
	if (relativePath === 'cue.yaml') return;
	if (
		!relativePath ||
		relativePath.includes('\0') ||
		relativePath.includes('\\') ||
		/[\u0000-\u001f\u007f]/.test(relativePath)
	) {
		throw new Error(`Unsupported backup relative path: ${relativePath}`);
	}
	const segments = relativePath.split('/');
	if (segments.length !== 2 || segments[0] !== 'prompts') {
		throw new Error(`Unsupported backup relative path: ${relativePath}`);
	}
	const fileName = segments[1];
	if (
		!fileName ||
		fileName.trim().length === 0 ||
		fileName === '.' ||
		fileName === '..' ||
		fileName.includes('..') ||
		fileName === '.md' ||
		!fileName.endsWith('.md')
	) {
		throw new Error(`Unsupported backup relative path: ${relativePath}`);
	}
}

function workspaceZipEntryName(workspaceId: string, relativePath: string): string {
	assertValidWorkspaceId(workspaceId);
	assertValidBackupRelativePath(relativePath);
	return `workspaces/${workspaceId}/${relativePath}`;
}

function readZipWorkspaceFile(
	zip: ZipArchive,
	workspaceId: string,
	relativePath: string
): string | null {
	const entry = zip.getEntry(workspaceZipEntryName(workspaceId, relativePath));
	if (!entry) return null;
	return entry.getData().toString('utf-8');
}

function resolveBackupsDir(options?: CueBackupOptions): string {
	const dir = options?.backupsDir ?? path.join(resolveUserDataDir(), BACKUP_DIR_NAME);
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
	return dir;
}

function workspaceIdFor(cwd: string): string {
	return 'ws_' + crypto.createHash('sha1').update(cwd).digest('hex').slice(0, 12);
}

function timestampForFilename(date = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, '0');
	return (
		`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
		`_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
	);
}

/**
 * Group sessions by their workspace cwd. A single workspace may be shared by
 * multiple agents - the backup deduplicates so each cwd is captured once.
 */
function groupSessionsByWorkspace(
	sessions: ReadonlyArray<StoredSession>
): Map<string, { cwd: string; agents: CueBackupAgentRef[] }> {
	const byCwd = new Map<string, { cwd: string; agents: CueBackupAgentRef[] }>();
	for (const s of sessions) {
		const cwd = s.projectRoot || s.cwd;
		if (!cwd) continue;
		const existing = byCwd.get(cwd);
		const ref: CueBackupAgentRef = {
			id: s.id,
			name: s.name,
			toolType: s.toolType,
		};
		if (existing) {
			existing.agents.push(ref);
		} else {
			byCwd.set(cwd, { cwd, agents: [ref] });
		}
	}
	return byCwd;
}

/**
 * Collect the relative paths under `.maestro/` that are eligible for backup
 * for a given workspace. Returns absolute file paths paired with their
 * in-zip relative paths.
 */
function collectWorkspaceFiles(
	cwd: string
): Array<{ absolutePath: string; relativePath: string; size: number }> {
	const out: Array<{ absolutePath: string; relativePath: string; size: number }> = [];

	const cuePath = resolveCueConfigPath(cwd);
	if (cuePath) {
		try {
			const stat = fs.lstatSync(cuePath);
			if (stat.isFile()) {
				out.push({
					absolutePath: cuePath,
					// Always normalize to canonical name inside the zip even if the
					// live file is the legacy `maestro-cue.yaml` - restore will use
					// the canonical path.
					relativePath: 'cue.yaml',
					size: stat.size,
				});
			}
		} catch (err) {
			captureException(err, { extra: { context: 'collectWorkspaceFiles', cwd, cuePath } });
		}
	}

	const promptsDir = path.join(cwd, CUE_PROMPTS_DIR);
	if (fs.existsSync(promptsDir)) {
		try {
			const entries = fs.readdirSync(promptsDir, { withFileTypes: true });
			for (const entry of entries) {
				if (!entry.isFile()) continue;
				if (!entry.name.endsWith('.md')) continue;
				const abs = path.join(promptsDir, entry.name);
				const stat = fs.statSync(abs);
				out.push({
					absolutePath: abs,
					relativePath: `prompts/${entry.name}`,
					size: stat.size,
				});
			}
		} catch (err) {
			captureException(err, { extra: { context: 'collectWorkspaceFiles.prompts', cwd } });
		}
	}

	return out;
}

/**
 * Create a new backup containing every workspace's Cue config and prompts.
 * Workspaces with no Cue files at all are omitted from the zip. If no
 * workspace has any Cue files, the backup is still created but its manifest
 * will list zero workspaces - the UI surfaces this so the user knows.
 */
export async function createCueBackup(
	sessions: ReadonlyArray<StoredSession>,
	options?: CreateCueBackupOptions
): Promise<CueBackupSummary> {
	const grouped = groupSessionsByWorkspace(sessions);

	const workspaces: CueBackupWorkspaceEntry[] = [];
	const filesToZip: Array<{
		workspaceId: string;
		absolutePath: string;
		relativePath: string;
		size: number;
	}> = [];

	for (const { cwd, agents } of grouped.values()) {
		const files = collectWorkspaceFiles(cwd);
		if (files.length === 0) continue;

		const id = workspaceIdFor(cwd);
		const fileEntries: CueBackupFileEntry[] = files.map((f) => {
			assertValidBackupRelativePath(f.relativePath);
			if (f.size > CUE_BACKUP_MAX_ENTRY_SIZE) {
				throw new Error(
					`Cannot create backup: file "${f.relativePath}" (${f.size} bytes) exceeds per-entry limit of ${CUE_BACKUP_MAX_ENTRY_SIZE} bytes`
				);
			}
			return {
				relativePath: f.relativePath,
				size: f.size,
			};
		});
		workspaces.push({ id, cwd, agents, files: fileEntries });
		for (const f of files) {
			filesToZip.push({
				workspaceId: id,
				absolutePath: f.absolutePath,
				relativePath: f.relativePath,
				size: f.size,
			});
		}
	}

	const totalEntries = 1 + filesToZip.length;
	if (totalEntries > CUE_BACKUP_MAX_ENTRIES) {
		throw new Error(
			`Cannot create backup: ${totalEntries} entries exceeds maximum limit of ${CUE_BACKUP_MAX_ENTRIES} entries`
		);
	}

	const now = new Date();
	const manifest: StoredCueBackupManifest = {
		version: CUE_BACKUP_MANIFEST_VERSION,
		createdAt: now.toISOString(),
		appVersion: options?.appVersion ?? 'unknown',
		maxEntrySize: CUE_BACKUP_MAX_ENTRY_SIZE,
		workspaces,
	};
	const manifestJson = JSON.stringify(manifest, null, 2);
	const manifestBytes = Buffer.byteLength(manifestJson, 'utf-8');
	if (manifestBytes > CUE_BACKUP_MAX_ENTRY_SIZE) {
		throw new Error(
			`Cannot create backup: manifest.json (${manifestBytes} bytes) exceeds per-entry limit of ${CUE_BACKUP_MAX_ENTRY_SIZE} bytes`
		);
	}
	const totalOriginalSize = manifestBytes + filesToZip.reduce((sum, file) => sum + file.size, 0);
	if (totalOriginalSize > CUE_BACKUP_MAX_ORIGINAL_SIZE) {
		throw new Error(
			`Cannot create backup: total uncompressed size (${totalOriginalSize} bytes) exceeds maximum limit of ${CUE_BACKUP_MAX_ORIGINAL_SIZE} bytes`
		);
	}

	const backupsDir = resolveBackupsDir(options);
	const timestamp = timestampForFilename(now);
	const tmpPath = path.join(
		backupsDir,
		`${TEMP_BACKUP_PREFIX}cue-backup-${timestamp}-${crypto.randomUUID()}.zip`
	);

	let published: { fileName: string; filePath: string };
	try {
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const output = fs.createWriteStream(tmpPath, { flags: 'wx' });
			const archiverMod = require('archiver') as typeof ArchiverModule & {
				default?: typeof ArchiverModule;
			};
			const archiver = archiverMod.default ?? archiverMod;
			const archive = archiver('zip', { zlib: { level: 6 } });
			const fail = (err: unknown) => {
				if (settled) return;
				settled = true;
				output.destroy();
				reject(err);
			};
			output.on('close', () => {
				if (!settled) {
					settled = true;
					resolve();
				}
			});
			output.on('error', fail);
			archive.on('error', fail);
			archive.pipe(output);

			archive.append(manifestJson, { name: MANIFEST_NAME });
			for (const f of filesToZip) {
				const entryName = `workspaces/${f.workspaceId}/${f.relativePath}`.replace(/\\/g, '/');
				archive.file(f.absolutePath, { name: entryName });
			}
			archive.finalize().catch(fail);
		});

		// Verify the staged archive satisfies the exact same zip-bomb and size
		// limits enforced by restore before publishing to a final filename.
		readZipArchive(tmpPath, CUE_BACKUP_FULL_READ);

		published = publishBackupArchive(tmpPath, backupsDir, timestamp);
	} finally {
		try {
			fs.rmSync(tmpPath, { force: true });
		} catch {
			// Best-effort cleanup of staging archive (already published on success or abandoned on failure).
		}
	}

	const { fileName, filePath } = published;
	const stat = fs.statSync(filePath);
	logger.info('createCueBackup success', LOG_CONTEXT, {
		filePath,
		size: stat.size,
		workspaces: manifest.workspaces.length,
	});

	return {
		filePath,
		fileName,
		size: stat.size,
		manifest,
	};
}

function linkOrCopyExclusive(srcPath: string, destPath: string): void {
	try {
		fs.linkSync(srcPath, destPath);
		return;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'EEXIST') {
			throw err;
		}
		if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS') {
			throw err;
		}
	}

	// Fallback for filesystems where hard links are unsupported (e.g. FAT32/exFAT/FUSE):
	// open exclusively with 'wx' so an existing backup can never be overwritten.
	const fd = fs.openSync(destPath, 'wx');
	let wrote = false;
	try {
		const bytes = readZipFileBytes(srcPath, CUE_BACKUP_MAX_ARCHIVE_BYTES);
		fs.writeFileSync(fd, bytes);
		wrote = true;
	} finally {
		fs.closeSync(fd);
		if (!wrote) {
			try {
				fs.rmSync(destPath, { force: true });
			} catch {
				// Best-effort cleanup of partial destination file.
			}
		}
	}
}

function publishBackupArchive(
	tmpPath: string,
	backupsDir: string,
	timestamp: string
): { fileName: string; filePath: string } {
	for (let attempt = 0; attempt < MAX_PUBLISH_ATTEMPTS; attempt += 1) {
		const suffix = attempt === 0 ? '' : `-${attempt}`;
		const fileName = `cue-backup-${timestamp}${suffix}.zip`;
		const filePath = path.join(backupsDir, fileName);
		try {
			linkOrCopyExclusive(tmpPath, filePath);
			return { fileName, filePath };
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
				continue;
			}
			throw err;
		}
	}
	throw new Error(
		`Cannot create backup: exhausted ${MAX_PUBLISH_ATTEMPTS} filename attempts for ${timestamp}`
	);
}

function readManifestFromZip(zip: ZipArchive): StoredCueBackupManifest | null {
	const entry = zip.getEntry(MANIFEST_NAME);
	if (!entry) return null;
	try {
		const raw = entry.getData().toString('utf-8');
		const parsed = JSON.parse(raw) as StoredCueBackupManifest;
		if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.workspaces)) {
			return null;
		}
		return parsed;
	} catch (err) {
		captureException(err, { extra: { context: 'readManifestFromZip' } });
		return null;
	}
}

function isLegacyUnstampedManifest(manifest: StoredCueBackupManifest | null): boolean {
	return manifest !== null && manifest.maxEntrySize === undefined;
}

function resolveEffectiveMaxEntrySize(manifest: StoredCueBackupManifest | null): number {
	if (!manifest) return CUE_BACKUP_MAX_ENTRY_SIZE;
	if (manifest.maxEntrySize === undefined) {
		return CUE_BACKUP_LEGACY_MAX_ENTRY_SIZE;
	}
	if (
		typeof manifest.maxEntrySize === 'number' &&
		Number.isFinite(manifest.maxEntrySize) &&
		manifest.maxEntrySize > 0
	) {
		return Math.min(manifest.maxEntrySize, CUE_BACKUP_MAX_ENTRY_SIZE);
	}
	return CUE_BACKUP_MAX_ENTRY_SIZE;
}

function resolveEffectiveMaxCompressionRatio(manifest: StoredCueBackupManifest | null): number {
	return isLegacyUnstampedManifest(manifest)
		? CUE_BACKUP_LEGACY_MAX_COMPRESSION_RATIO
		: CUE_BACKUP_MAX_COMPRESSION_RATIO;
}

function readCueBackupZip(
	safePath: string,
	names?: readonly string[]
): { zip: ZipArchive; manifest: StoredCueBackupManifest | null } {
	// Read the archive once via a single bounded file descriptor so manifest
	// policy resolution and entry extraction inspect the exact same snapshot.
	const raw = readZipFileBytes(safePath, CUE_BACKUP_MAX_ARCHIVE_BYTES);
	const manifestZip = readZipArchiveBuffer(raw, MANIFEST_ONLY);
	const manifest = readManifestFromZip(manifestZip);
	const maxEntrySize = resolveEffectiveMaxEntrySize(manifest);
	const maxCompressionRatio = resolveEffectiveMaxCompressionRatio(manifest);
	const zip = readZipArchiveBuffer(raw, {
		...CUE_BACKUP_FULL_READ,
		maxEntrySize,
		maxCompressionRatio,
		...(names ? { names } : {}),
	});
	return { zip, manifest };
}

/** List every backup zip in the user-data backup directory, newest first. */
export function listCueBackups(options?: CueBackupOptions): CueBackupSummary[] {
	const dir = resolveBackupsDir(options);
	const entries = fs
		.readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isFile() && !e.name.startsWith(TEMP_BACKUP_PREFIX) && e.name.endsWith('.zip'));

	const summaries: CueBackupSummary[] = [];
	for (const entry of entries) {
		const filePath = path.join(dir, entry.name);
		try {
			const stat = fs.statSync(filePath);
			const zip = readZipArchive(filePath, MANIFEST_ONLY);
			const manifest = readManifestFromZip(zip);
			if (!manifest) continue;
			summaries.push({
				filePath,
				fileName: entry.name,
				size: stat.size,
				manifest,
			});
		} catch (err) {
			captureException(err, { extra: { context: 'listCueBackups', filePath } });
		}
	}

	summaries.sort(
		(a, b) =>
			b.manifest.createdAt.localeCompare(a.manifest.createdAt) ||
			b.fileName.localeCompare(a.fileName)
	);
	return summaries;
}

function isSymlinkPath(filePath: string): boolean {
	try {
		return fs.lstatSync(filePath).isSymbolicLink();
	} catch {
		return false;
	}
}

function anchorTargetToRealDir(
	resolvedDir: string,
	realDir: string,
	resolvedTarget: string
): string | null {
	const foldedRealDir = foldPathCase(realDir);
	const foldedResolvedDir = foldPathCase(resolvedDir);
	if (isPathWithin(foldPathCase(resolvedTarget), foldedRealDir)) {
		return resolvedTarget;
	}
	if (isPathWithin(foldPathCase(resolvedTarget), foldedResolvedDir)) {
		const rel = path.relative(resolvedDir, resolvedTarget);
		return path.resolve(realDir, rel);
	}
	let cursor = resolvedTarget;
	const trailingSegments: string[] = [];
	for (let i = 0; i < 128; i++) {
		if (
			foldPathCase(realpathThroughAncestor(cursor)) === foldedRealDir &&
			(!isSymlinkPath(cursor) || !isPathWithin(foldPathCase(cursor), foldedRealDir))
		) {
			return trailingSegments.length > 0
				? path.join(realDir, ...trailingSegments.reverse())
				: realDir;
		}
		const parent = path.dirname(cursor);
		if (parent === cursor) break;
		trailingSegments.push(path.basename(cursor));
		cursor = parent;
	}
	return null;
}

function assertBackupPath(filePath: string, options?: CueBackupOptions): string {
	if (!filePath || filePath.includes('\0')) {
		throw new Error('Backup path must be inside the cue-backups directory');
	}
	const dir = resolveBackupsDir(options);
	const resolvedDir = path.resolve(dir);
	const realDir = realpathThroughAncestor(resolvedDir);
	const resolvedInput = path.resolve(filePath);
	try {
		if (fs.lstatSync(resolvedInput).isSymbolicLink()) {
			throw new Error('Backup path must not be a symlink');
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
	}
	const realTarget = realpathThroughAncestor(resolvedInput);
	const foldedDir = foldPathCase(realDir);
	const foldedTarget = foldPathCase(realTarget);
	if (foldedTarget === foldedDir || !isPathWithin(foldedTarget, foldedDir)) {
		throw new Error('Backup path must be inside the cue-backups directory');
	}
	const anchoredTarget = anchorTargetToRealDir(resolvedDir, realDir, resolvedInput);
	if (!anchoredTarget || foldPathCase(anchoredTarget) === foldedDir) {
		throw new Error('Backup path must be inside the cue-backups directory');
	}
	assertNoSymlinkOnPath(realDir, anchoredTarget);
	assertNoSymlinkOnPath(realDir, realTarget);
	return realTarget;
}

/**
 * Resolve a user-supplied backup identifier (full zip path inside `cue-backups/`,
 * exact filename, stem without `.zip`, or unique filename prefix) to a verified
 * absolute path inside the backup directory. Enforces Tier 0 path containment.
 */
export function resolveCueBackupIdentifier(idOrPath: string, options?: CueBackupOptions): string {
	const trimmed = idOrPath.trim();
	if (!trimmed || trimmed.includes('\0')) {
		throw new Error('Backup identifier must be a non-empty filename, prefix, or path');
	}
	if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
		const verified = assertBackupPath(trimmed, options);
		if (!fs.existsSync(verified)) {
			throw new Error(`Backup not found: ${idOrPath}`);
		}
		return verified;
	}
	if (trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
		throw new Error('Backup path must be inside the cue-backups directory');
	}
	const backups = listCueBackups(options);
	const exact = backups.find((b) => b.fileName === trimmed || b.fileName === `${trimmed}.zip`);
	if (exact) return assertBackupPath(exact.filePath, options);

	const prefixMatches = backups.filter((b) => b.fileName.startsWith(trimmed));
	if (prefixMatches.length === 1) {
		return assertBackupPath(prefixMatches[0].filePath, options);
	}
	if (prefixMatches.length > 1) {
		const names = prefixMatches.map((b) => b.fileName).join(', ');
		throw new Error(`Backup identifier "${idOrPath}" is ambiguous (${names})`);
	}
	throw new Error(`Backup "${idOrPath}" not found`);
}

/** Read the manifest of a specific backup zip. */
export function inspectCueBackup(filePath: string, options?: CueBackupOptions): CueBackupManifest {
	const safePath = assertBackupPath(filePath, options);
	const zip = readZipArchive(safePath, MANIFEST_ONLY);
	const manifest = readManifestFromZip(zip);
	if (!manifest) {
		throw new Error('Backup is missing or has an invalid manifest');
	}
	return manifest;
}

/**
 * Read a single file's contents from inside a backup zip. Returns null when
 * the file does not exist in the zip (so callers can distinguish "no entry"
 * from "empty file").
 */
export function readCueBackupFile(
	filePath: string,
	workspaceId: string,
	relativePath: string,
	options?: CueBackupOptions
): string | null {
	const safePath = assertBackupPath(filePath, options);
	const entryName = workspaceZipEntryName(workspaceId, relativePath);
	const { zip } = readCueBackupZip(safePath, [entryName]);
	return readZipWorkspaceFile(zip, workspaceId, relativePath);
}

/**
 * Read the live counterpart of a backup file from disk. Returns null when
 * the live file does not exist (e.g., the workspace was deleted, or the
 * prompt was removed since the backup was taken).
 */
export function readLiveCueFile(cwd: string, relativePath: string): string | null {
	const abs = liveAbsolutePath(cwd, relativePath);
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(abs);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw err;
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new Error(`Refusing to read non-regular live Cue file: ${relativePath}`);
	}
	return fs.readFileSync(abs, 'utf-8');
}

function liveAbsolutePath(cwd: string, relativePath: string): string {
	assertValidBackupRelativePath(relativePath);
	if (!cwd || cwd.includes('\0')) {
		throw new Error(`Invalid workspace path: ${cwd}`);
	}
	const resolvedCwd = path.resolve(cwd);
	if (!fs.existsSync(resolvedCwd)) {
		return relativePath === 'cue.yaml'
			? path.resolve(resolvedCwd, CUE_CONFIG_PATH)
			: path.resolve(resolvedCwd, MAESTRO_DIR, relativePath);
	}
	const realCwd = realpathThroughAncestor(resolvedCwd);
	const maestroDir = path.resolve(realCwd, MAESTRO_DIR);
	const target =
		relativePath === 'cue.yaml'
			? path.resolve(realCwd, CUE_CONFIG_PATH)
			: path.resolve(maestroDir, relativePath);

	if (
		!isPathWithin(foldPathCase(maestroDir), foldPathCase(realCwd)) ||
		!isPathWithin(foldPathCase(target), foldPathCase(maestroDir)) ||
		foldPathCase(target) === foldPathCase(maestroDir)
	) {
		throw new Error(`Backup path escapes .maestro directory: ${relativePath}`);
	}

	assertNoSymlinkOnPath(realCwd, target);

	if (fs.existsSync(maestroDir)) {
		const realMaestroDir = realpathThroughAncestor(maestroDir);
		if (!isPathWithin(foldPathCase(realMaestroDir), foldPathCase(realCwd))) {
			throw new Error(`Backup .maestro directory escapes workspace root: ${cwd}`);
		}
		const realTarget = realpathThroughAncestor(target);
		if (
			foldPathCase(realTarget) === foldPathCase(realMaestroDir) ||
			!isPathWithin(foldPathCase(realTarget), foldPathCase(realMaestroDir))
		) {
			throw new Error(`Backup path escapes .maestro directory: ${relativePath}`);
		}
		return realTarget;
	}

	return target;
}

function ensureDir(dir: string): void {
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

async function writeLiveCueFile(
	cwd: string,
	relativePath: string,
	contents: string
): Promise<void> {
	const writeVerified = (): void => {
		const abs = liveAbsolutePath(cwd, relativePath);
		ensureDir(path.dirname(abs));
		// Re-verify realpath and symlink containment after creating parent directories.
		const verifiedAbs = liveAbsolutePath(cwd, relativePath);
		try {
			const stat = fs.lstatSync(verifiedAbs);
			if (stat.isSymbolicLink() || !stat.isFile()) {
				throw new Error(`Refusing to overwrite non-regular live Cue file: ${relativePath}`);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
		}
		if (relativePath === 'cue.yaml') {
			writeCueYamlAtomicSync(verifiedAbs, contents);
		} else {
			fs.writeFileSync(verifiedAbs, contents, 'utf-8');
		}
	};

	if (relativePath === 'cue.yaml') {
		await withCueYamlLock(cwd, writeVerified);
	} else {
		writeVerified();
	}
}

/**
 * Write the contents of a single backup file to disk at its original
 * location. Overwrites any existing file. Throws if the workspace cwd
 * does not exist on disk anymore (caller should handle gracefully).
 */
export async function restoreCueBackupFile(
	filePath: string,
	workspaceId: string,
	relativePath: string,
	options?: CueBackupOptions
): Promise<void> {
	const safePath = assertBackupPath(filePath, options);
	const entryName = workspaceZipEntryName(workspaceId, relativePath);
	const { zip, manifest } = readCueBackupZip(safePath, [MANIFEST_NAME, entryName]);
	if (!manifest) {
		throw new Error('Backup is missing or has an invalid manifest');
	}
	const ws = manifest.workspaces.find((w) => w.id === workspaceId);
	if (!ws) {
		throw new Error(`Workspace ${workspaceId} not found in backup`);
	}
	if (!fs.existsSync(ws.cwd)) {
		throw new Error(`Workspace path no longer exists: ${ws.cwd}`);
	}
	const contents = readZipWorkspaceFile(zip, workspaceId, relativePath);
	if (contents === null) {
		throw new Error(`File not found in backup: ${relativePath}`);
	}
	await writeLiveCueFile(ws.cwd, relativePath, contents);
	logger.info('restoreCueBackupFile success', LOG_CONTEXT, {
		workspaceId,
		relativePath,
		cwd: ws.cwd,
	});
}

/**
 * Restore every file in a backup to its original workspace path. Files in
 * a workspace whose cwd no longer exists on disk are skipped; the result
 * lists each skip with a reason so the UI can surface them. This is
 * additive - it does NOT delete files that exist live but were not in the
 * backup, since destructive deletion is much harder to recover from than
 * an extra orphaned prompt.
 */
export async function restoreCueBackupAll(
	filePath: string,
	options?: CueBackupOptions
): Promise<CueBackupRestoreResult> {
	const safePath = assertBackupPath(filePath, options);
	const { zip, manifest } = readCueBackupZip(safePath);
	if (!manifest) {
		throw new Error('Backup is missing or has an invalid manifest');
	}
	const result: CueBackupRestoreResult = { written: 0, skipped: [] };

	for (const ws of manifest.workspaces) {
		if (!fs.existsSync(ws.cwd)) {
			for (const f of ws.files) {
				result.skipped.push({
					workspaceId: ws.id,
					relativePath: f.relativePath,
					reason: 'Workspace path no longer exists',
				});
			}
			continue;
		}
		for (const f of ws.files) {
			try {
				const contents = readZipWorkspaceFile(zip, ws.id, f.relativePath);
				if (contents === null) {
					result.skipped.push({
						workspaceId: ws.id,
						relativePath: f.relativePath,
						reason: 'File missing from backup zip',
					});
					continue;
				}
				await writeLiveCueFile(ws.cwd, f.relativePath, contents);
				result.written += 1;
			} catch (err) {
				captureException(err, {
					extra: {
						context: 'restoreCueBackupAll',
						workspaceId: ws.id,
						relativePath: f.relativePath,
					},
				});
				result.skipped.push({
					workspaceId: ws.id,
					relativePath: f.relativePath,
					reason: err instanceof Error ? err.message : 'Unknown error',
				});
			}
		}
	}

	logger.info('restoreCueBackupAll success', LOG_CONTEXT, {
		filePath: safePath,
		written: result.written,
		skipped: result.skipped.length,
	});
	return result;
}

/**
 * Compute per-file diff status for every entry in a backup. Used by the
 * Backup tab to suppress Diff/Restore actions on files that already match
 * the live state, so users only see actionable rows.
 */
export function getCueBackupDiffStatus(
	filePath: string,
	options?: CueBackupOptions
): CueBackupDiffStatusMap {
	const safePath = assertBackupPath(filePath, options);
	const { zip, manifest } = readCueBackupZip(safePath);
	if (!manifest) {
		throw new Error('Backup is missing or has an invalid manifest');
	}

	const result: CueBackupDiffStatusMap = {};
	for (const ws of manifest.workspaces) {
		for (const f of ws.files) {
			const key = cueBackupStatusKey(ws.id, f.relativePath);
			try {
				const entry = zip.getEntry(workspaceZipEntryName(ws.id, f.relativePath));
				if (!entry) {
					// No content in zip - treat as missing so the user can still
					// notice; Diff/Restore will both fail loudly with a clear error.
					result[key] = 'missing-live';
					continue;
				}
				const liveAbs = liveAbsolutePath(ws.cwd, f.relativePath);
				let liveStat: fs.Stats;
				try {
					liveStat = fs.lstatSync(liveAbs);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
						result[key] = 'missing-live';
						continue;
					}
					throw err;
				}
				if (liveStat.isSymbolicLink() || !liveStat.isFile()) {
					throw new Error(`Refusing to read non-regular live Cue file: ${f.relativePath}`);
				}
				if (liveStat.size !== entry.size) {
					result[key] = 'changed';
					continue;
				}
				// Sizes match - compare content. For Cue files this is KB-scale
				// so a direct equality check is cheap and avoids hash overhead.
				const backupContent = entry.getData().toString('utf-8');
				const liveContent = fs.readFileSync(liveAbs, 'utf-8');
				result[key] = backupContent === liveContent ? 'unchanged' : 'changed';
			} catch (err) {
				// On any read failure, assume changed so the user can still act.
				captureException(err, {
					extra: {
						context: 'getCueBackupDiffStatus',
						workspaceId: ws.id,
						relativePath: f.relativePath,
					},
				});
				result[key] = 'changed';
			}
		}
	}
	return result;
}

/** Delete a backup zip from the user-data backup directory. */
export function deleteCueBackup(filePath: string, options?: CueBackupOptions): void {
	const safePath = assertBackupPath(filePath, options);
	if (!fs.existsSync(safePath)) return;
	fs.unlinkSync(safePath);
	logger.info('deleteCueBackup success', LOG_CONTEXT, { filePath: safePath });
}
