/**
 * Electron-free filesystem safety, FD-pinned bounded file readers,
 * prototype-pollution-safe JSON parsing, bidi/control-char sanitization,
 * and SQLite DB + sidecar symlink validation for Maestro Crew.
 *
 * Enforces EdgeLord Hard Floors #1 and #2 (board.md Post #11 & Post #18).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { MAX_SIDECAR_BYTES } from '../../shared/crew/constants';
import { isSqliteBusyError } from '../../shared/sqliteErrors';
import { foldPathCase, isPathWithin } from '../utils/real-path-containment';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Forbidden object keys stripped to prevent prototype pollution. */
export const PROTO_POLLUTION_KEYS: ReadonlySet<string> = new Set([
	'__proto__',
	'constructor',
	'prototype',
]);

/** Maximum nesting depth allowed when walking or parsing untrusted JSON payloads. */
export const MAX_WALK_DEPTH = 32;

/**
 * Unicode bidirectional override / isolate characters (CVE-2021-42574 / Trojan Source):
 * U+061C (Arabic Letter Mark), U+200E..U+200F (LRM/RLM),
 * U+202A..U+202E (LRE/RLE/PDF/LRO/RLO), U+2066..U+2069 (LRI/RLI/FSI/PDI).
 */
const BIDI_OVERRIDE_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** C0/C1 control characters excluding tab (0x09), LF (0x0A), and CR (0x0D). */
const CONTROL_CHARS_KEEP_NEWLINES_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/** All C0/C1 control characters including LF and CR (for single-line fields). */
const CONTROL_CHARS_SINGLE_LINE_RE = /[\u0000-\u001F\u007F-\u009F]/g;

/** SQLite WAL/SHM/Journal sidecar suffixes validated alongside the main DB file. */
export const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

const READ_CHUNK_SIZE = 16 * 1024;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PathSafetyFailureReason =
	| 'missing'
	| 'symlink'
	| 'outside_root'
	| 'not_regular_file'
	| 'invalid_path'
	| 'sidecar_unsafe'
	| 'io_error'
	| 'invalid_json';

export interface PathContainmentSuccess {
	ok: true;
	realRoot: string;
	realPath: string;
}

export interface PathSafetyFailure {
	ok: false;
	reason: PathSafetyFailureReason;
	detail: string;
}

export type PathContainmentResult = PathContainmentSuccess | PathSafetyFailure;

export interface ReadBoundedFileOptions {
	/** Maximum bytes to read. Defaults to `MAX_SIDECAR_BYTES` (512 KiB). */
	maxBytes?: number;
	/** If provided, resolved target MUST stay strictly inside this root. */
	allowedRoot?: string;
	/** Read from start ('head', default) or end ('tail') when file exceeds `maxBytes`. */
	mode?: 'head' | 'tail';
	/** Platform override for deterministic cross-platform containment tests. */
	platform?: NodeJS.Platform;
}

export interface ReadBoundedFileSuccess {
	ok: true;
	buffer: Buffer;
	content: string;
	byteLength: number;
	totalSize: number;
	truncated: boolean;
}

export type ReadBoundedFileResult = ReadBoundedFileSuccess | PathSafetyFailure;

export type ReadBoundedJsonResult<T = unknown> =
	| {
			ok: true;
			value: T;
			byteLength: number;
			totalSize: number;
			truncated: boolean;
	  }
	| PathSafetyFailure;

export interface SanitizeTextOptions {
	/** Preserve line breaks (normalized to LF). Defaults to `true`. */
	preserveNewlines?: boolean;
	/** Optional hard character cap applied after sanitization. */
	maxChars?: number;
}

export interface SqlitePathValidationOptions {
	/** Optional root directory that the DB and sidecars must reside within. */
	allowedRoot?: string;
	/** If true (default), missing main DB file fails with reason `'missing'`. */
	mustExist?: boolean;
	/** Platform override for tests. */
	platform?: NodeJS.Platform;
}

export type SqlitePathValidationResult =
	| {
			ok: true;
			resolvedPath: string;
			sidecarsPresent: string[];
	  }
	| PathSafetyFailure;

// ---------------------------------------------------------------------------
// Text & JSON Sanitization
// ---------------------------------------------------------------------------

/**
 * Strip Unicode bidi overrides (Trojan Source) and C0/C1 control characters
 * from untrusted text (board.md posts, sidecars, persona descriptors, etc.).
 */
export function sanitizeUntrustedText(text: string, options: SanitizeTextOptions = {}): string {
	if (!text) return '';
	const preserveNewlines = options.preserveNewlines ?? true;
	let out = text.replace(BIDI_OVERRIDE_RE, '');
	if (preserveNewlines) {
		out = out.replace(/\r\n?/g, '\n');
		out = out.replace(CONTROL_CHARS_KEEP_NEWLINES_RE, '');
	} else {
		out = out.replace(/[\r\n\t]+/g, ' ');
		out = out.replace(CONTROL_CHARS_SINGLE_LINE_RE, '');
	}
	if (
		typeof options.maxChars === 'number' &&
		options.maxChars >= 0 &&
		out.length > options.maxChars
	) {
		out = out.slice(0, options.maxChars);
	}
	return out;
}

/**
 * Linear O(N) pre-scan that rejects deeply nested JSON strings BEFORE `JSON.parse()`
 * so 15,000-level nested payloads fail closed with `SyntaxError` instead of throwing
 * `RangeError: Maximum call stack size exceeded` inside V8.
 */
function assertJsonNestingWithinLimit(raw: string, maxDepth: number): void {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw.charCodeAt(i);
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (ch === 92 /* \ */) {
				escaped = true;
			} else if (ch === 34 /* " */) {
				inString = false;
			}
			continue;
		}
		if (ch === 34 /* " */) {
			inString = true;
		} else if (ch === 123 /* { */ || ch === 91 /* [ */) {
			depth += 1;
			if (depth > maxDepth) {
				throw new SyntaxError(`JSON nesting depth exceeds maximum allowed (${maxDepth})`);
			}
		} else if (ch === 125 /* } */ || ch === 93 /* ] */) {
			if (depth > 0) depth -= 1;
		}
	}
}

/**
 * Deeply clone a parsed JSON value while stripping `__proto__`, `constructor`,
 * and `prototype` keys at every object level so untrusted JSON can never pollute
 * `Object.prototype` or trick downstream property lookups.
 *
 * Fails closed once nesting reaches `maxDepth` (dropping deeper subtrees instead of
 * returning raw untrusted objects or overflowing the call stack).
 */
export function stripPrototypePollution<T>(
	value: T,
	depth = 0,
	maxDepth: number = MAX_WALK_DEPTH
): T {
	if (value === null || typeof value !== 'object') {
		return value;
	}
	if (depth >= maxDepth) {
		return (Array.isArray(value) ? [] : {}) as unknown as T;
	}
	if (Array.isArray(value)) {
		return value.map((item) => stripPrototypePollution(item, depth + 1, maxDepth)) as unknown as T;
	}
	const clean: Record<string, unknown> = {};
	for (const key of Object.keys(value as Record<string, unknown>)) {
		if (PROTO_POLLUTION_KEYS.has(key)) {
			continue;
		}
		Object.defineProperty(clean, key, {
			value: stripPrototypePollution((value as Record<string, unknown>)[key], depth + 1, maxDepth),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return clean as T;
}

/**
 * Parse JSON while enforcing a strict pre-parse nesting limit and stripping
 * `__proto__`, `constructor`, and `prototype` keys at every nesting depth.
 */
export function parseSafeJson<T = unknown>(raw: string, maxDepth: number = MAX_WALK_DEPTH): T {
	assertJsonNestingWithinLimit(raw, maxDepth);
	const parsed: unknown = JSON.parse(raw, (key, value: unknown) => {
		if (PROTO_POLLUTION_KEYS.has(key)) {
			return undefined;
		}
		return value;
	});
	return stripPrototypePollution(parsed, 0, maxDepth) as T;
}

// ---------------------------------------------------------------------------
// Symlink & Containment Helpers
// ---------------------------------------------------------------------------

function isMissingErrno(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | null)?.code;
	return code === 'ENOENT' || code === 'ENOTDIR';
}

function isSymlinkErrno(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | null)?.code;
	return code === 'ELOOP' || code === 'EMLINK';
}

/**
 * Inspect `targetPath` with `lstatSync` to check whether the entry itself is a
 * symlink (or Windows reparse point). Returns `null` if the path does not exist.
 */
function safeLstat(targetPath: string): { stat: fs.Stats | null; error?: NodeJS.ErrnoException } {
	try {
		return { stat: fs.lstatSync(targetPath) };
	} catch (err) {
		if (isMissingErrno(err)) {
			return { stat: null };
		}
		return { stat: null, error: err as NodeJS.ErrnoException };
	}
}

/**
 * Walk every path segment from `rootPath` down to `targetPath` using `lstatSync`
 * to confirm no intermediate directory or leaf inside the root is a symlink.
 */
function checkNoSymlinkSegmentsUnderRoot(
	rootPath: string,
	targetPath: string,
	platform: NodeJS.Platform
): PathSafetyFailure | null {
	const resolvedRoot = path.resolve(rootPath);
	const resolvedTarget = path.resolve(targetPath);

	if (!isPathWithin(foldPathCase(resolvedTarget, platform), foldPathCase(resolvedRoot, platform))) {
		return {
			ok: false,
			reason: 'outside_root',
			detail: 'Target path escapes allowed root lexically',
		};
	}

	const rel = path.relative(resolvedRoot, resolvedTarget);
	if (!rel) return null;

	const segments = rel.split(path.sep).filter((seg) => seg.length > 0 && seg !== '.');
	let cursor = resolvedRoot;
	for (const segment of segments) {
		if (segment === '..') {
			return {
				ok: false,
				reason: 'outside_root',
				detail: 'Target path contains parent traversal outside root',
			};
		}
		cursor = path.join(cursor, segment);
		const { stat, error } = safeLstat(cursor);
		if (error) {
			return {
				ok: false,
				reason: isSymlinkErrno(error) ? 'symlink' : 'io_error',
				detail: `Failed to stat path segment: ${error.code ?? error.message}`,
			};
		}
		if (!stat) {
			return {
				ok: false,
				reason: 'missing',
				detail: 'Target path does not exist',
			};
		}
		if (stat.isSymbolicLink()) {
			return {
				ok: false,
				reason: 'symlink',
				detail: 'Symlink segment rejected inside allowed root',
			};
		}
	}
	return null;
}

/**
 * Validate that `targetPath` resolves strictly inside `allowedRoot` via `realpathSync`
 * and contains no symlink segments under `allowedRoot`.
 */
export function assertPathContainedInRoot(
	targetPath: string,
	allowedRoot: string,
	options: { platform?: NodeJS.Platform; allowMissing?: boolean } = {}
): PathContainmentResult {
	const platform = options.platform ?? process.platform;
	if (!targetPath || !allowedRoot || targetPath.includes('\0') || allowedRoot.includes('\0')) {
		return {
			ok: false,
			reason: 'invalid_path',
			detail: 'Path is empty or contains null byte',
		};
	}

	let realRoot: string;
	try {
		realRoot = fs.realpathSync(allowedRoot);
	} catch (err) {
		return {
			ok: false,
			reason: isMissingErrno(err) ? 'missing' : 'io_error',
			detail: `Unable to resolve allowed root: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
		};
	}

	const resolvedTarget = path.isAbsolute(targetPath)
		? path.resolve(targetPath)
		: path.resolve(realRoot, targetPath);

	// Check lexical containment against both original allowedRoot and realRoot
	// (on macOS /var -> /private/var, callers may pass either).
	const withinGivenRoot = isPathWithin(
		foldPathCase(resolvedTarget, platform),
		foldPathCase(path.resolve(allowedRoot), platform)
	);
	const withinRealRoot = isPathWithin(
		foldPathCase(resolvedTarget, platform),
		foldPathCase(realRoot, platform)
	);

	if (!withinGivenRoot && !withinRealRoot) {
		return {
			ok: false,
			reason: 'outside_root',
			detail: 'Target path is outside allowed root',
		};
	}

	const segmentRoot = withinRealRoot ? realRoot : path.resolve(allowedRoot);
	const segmentCheck = checkNoSymlinkSegmentsUnderRoot(segmentRoot, resolvedTarget, platform);
	if (segmentCheck) {
		if (options.allowMissing && segmentCheck.reason === 'missing') {
			return {
				ok: true,
				realRoot,
				realPath: withinRealRoot
					? resolvedTarget
					: path.join(realRoot, path.relative(path.resolve(allowedRoot), resolvedTarget)),
			};
		}
		return segmentCheck;
	}

	let realPath: string;
	try {
		realPath = fs.realpathSync(resolvedTarget);
	} catch (err) {
		if (isMissingErrno(err)) {
			if (options.allowMissing) {
				return {
					ok: true,
					realRoot,
					realPath: resolvedTarget,
				};
			}
			return { ok: false, reason: 'missing', detail: 'Target path does not exist' };
		}
		return {
			ok: false,
			reason: isSymlinkErrno(err) ? 'symlink' : 'io_error',
			detail: `Failed to resolve target realpath: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
		};
	}

	if (!isPathWithin(foldPathCase(realPath, platform), foldPathCase(realRoot, platform))) {
		return {
			ok: false,
			reason: 'outside_root',
			detail: 'Resolved realpath escapes allowed root',
		};
	}

	return { ok: true, realRoot, realPath };
}

// ---------------------------------------------------------------------------
// FD-Pinned Bounded File Reader
// ---------------------------------------------------------------------------

/**
 * Build platform-appropriate `fs.openSync` flags:
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` on POSIX, safely falling back when
 * `O_NOFOLLOW` or `O_NONBLOCK` are absent on Windows.
 */
function buildSafeReadOpenFlags(): number {
	let flags = fs.constants.O_RDONLY;
	if (typeof fs.constants.O_NOFOLLOW === 'number') {
		flags |= fs.constants.O_NOFOLLOW;
	}
	if (typeof fs.constants.O_NONBLOCK === 'number') {
		flags |= fs.constants.O_NONBLOCK;
	}
	return flags;
}

/**
 * FD-pinned bounded file reader.
 *
 * Security guarantees:
 * 1. Rejects null bytes, symlinks (segment + leaf `lstatSync` + `O_NOFOLLOW`),
 *    and paths escaping `allowedRoot` via `realpathSync`.
 * 2. Opens the file with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` so FIFOs/named pipes
 *    never block the event loop.
 * 3. Calls `fstatSync(fd).isFile()` on the open descriptor to reject FIFOs,
 *    sockets, directories, and character/block devices, and verifies device/inode
 *    identity against `lstatSync` (when non-zero) to defeat TOCTOU swaps.
 * 4. Reads strictly in bounded chunks up to `maxBytes` (head or tail mode).
 */
export function readBoundedFileSync(
	filePath: string,
	options: ReadBoundedFileOptions = {}
): ReadBoundedFileResult {
	const maxBytes = options.maxBytes ?? MAX_SIDECAR_BYTES;
	const mode = options.mode ?? 'head';
	const platform = options.platform ?? process.platform;

	if (!filePath || filePath.includes('\0')) {
		return {
			ok: false,
			reason: 'invalid_path',
			detail: 'File path is empty or contains null byte',
		};
	}
	if (!Number.isFinite(maxBytes) || maxBytes < 0) {
		return { ok: false, reason: 'invalid_path', detail: 'Invalid maxBytes limit' };
	}

	let targetPath = path.resolve(filePath);
	if (options.allowedRoot) {
		const contained = assertPathContainedInRoot(filePath, options.allowedRoot, { platform });
		if (!contained.ok) {
			return contained;
		}
		targetPath = contained.realPath;
	}

	// Pre-open lstat check: rejects symlinks/reparse points on Windows and non-regular files early.
	const pre = safeLstat(targetPath);
	if (pre.error) {
		return {
			ok: false,
			reason: isSymlinkErrno(pre.error) ? 'symlink' : 'io_error',
			detail: `lstat failed: ${pre.error.code ?? pre.error.message}`,
		};
	}
	if (!pre.stat) {
		return { ok: false, reason: 'missing', detail: 'File does not exist' };
	}
	if (pre.stat.isSymbolicLink()) {
		return { ok: false, reason: 'symlink', detail: 'Refusing to read symbolic link' };
	}
	if (!pre.stat.isFile()) {
		return {
			ok: false,
			reason: 'not_regular_file',
			detail: 'Refusing to read non-regular file (FIFO, socket, device, or directory)',
		};
	}

	let fd: number | null = null;
	try {
		fd = fs.openSync(targetPath, buildSafeReadOpenFlags());
		const fstat = fs.fstatSync(fd);
		if (!fstat.isFile()) {
			return {
				ok: false,
				reason: 'not_regular_file',
				detail: 'Open file descriptor is not a regular file',
			};
		}
		// Guard against symlink/file swap between lstatSync and openSync on POSIX.
		if (
			pre.stat.ino !== 0 &&
			fstat.ino !== 0 &&
			(pre.stat.ino !== fstat.ino || pre.stat.dev !== fstat.dev)
		) {
			return {
				ok: false,
				reason: 'symlink',
				detail: 'File identity changed between lstat and open (possible TOCTOU race)',
			};
		}

		const totalSize = fstat.size;
		const limit = Math.floor(maxBytes);
		const truncated = totalSize > limit;
		const bytesToRead = Math.min(totalSize, limit);
		const startOffset = mode === 'tail' && truncated ? totalSize - bytesToRead : 0;

		if (bytesToRead === 0) {
			const empty = Buffer.alloc(0);
			return {
				ok: true,
				buffer: empty,
				content: '',
				byteLength: 0,
				totalSize,
				truncated,
			};
		}

		const chunks: Buffer[] = [];
		let remaining = bytesToRead;
		let position = startOffset;
		let totalRead = 0;

		while (remaining > 0) {
			const toRead = Math.min(READ_CHUNK_SIZE, remaining);
			const chunk = Buffer.allocUnsafe(toRead);
			const n = fs.readSync(fd, chunk, 0, toRead, position);
			if (n <= 0) break;
			chunks.push(n === toRead ? chunk : chunk.subarray(0, n));
			remaining -= n;
			position += n;
			totalRead += n;
		}

		const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalRead);
		return {
			ok: true,
			buffer,
			content: buffer.toString('utf8'),
			byteLength: totalRead,
			totalSize,
			truncated,
		};
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (isSymlinkErrno(err)) {
			return { ok: false, reason: 'symlink', detail: `Refused symlink on open (${code})` };
		}
		if (isMissingErrno(err)) {
			return { ok: false, reason: 'missing', detail: 'File vanished during open' };
		}
		return {
			ok: false,
			reason: 'io_error',
			detail: `Failed to read file safely: ${code ?? (err instanceof Error ? err.message : String(err))}`,
		};
	} finally {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// Best-effort close
			}
		}
	}
}

/**
 * FD-pinned bounded JSON file reader with prototype-pollution stripping.
 * Fails closed if the file exceeds `maxBytes` (truncated JSON is never partially parsed).
 */
export function readBoundedJsonSync<T = unknown>(
	filePath: string,
	options: Omit<ReadBoundedFileOptions, 'mode'> = {}
): ReadBoundedJsonResult<T> {
	const result = readBoundedFileSync(filePath, {
		...options,
		maxBytes: options.maxBytes ?? MAX_SIDECAR_BYTES,
		mode: 'head',
	});
	if (!result.ok) {
		return result;
	}
	if (result.truncated) {
		return {
			ok: false,
			reason: 'invalid_json',
			detail: `JSON file exceeds maximum allowed size (${result.totalSize} > ${options.maxBytes ?? MAX_SIDECAR_BYTES} bytes)`,
		};
	}
	try {
		const value = parseSafeJson<T>(result.content);
		return {
			ok: true,
			value,
			byteLength: result.byteLength,
			totalSize: result.totalSize,
			truncated: false,
		};
	} catch (err) {
		return {
			ok: false,
			reason: 'invalid_json',
			detail: `JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

// ---------------------------------------------------------------------------
// SQLite DB + Sidecar Symlink Validator (EdgeLord Floor #1)
// ---------------------------------------------------------------------------

/**
 * Validate a SQLite database file and its `-wal`, `-shm`, and `-journal` sidecars
 * before opening. Rejects symlinks, FIFOs, sockets, devices, directories, and
 * paths escaping `allowedRoot`.
 */
export function validateSqliteDatabasePath(
	dbPath: string,
	options: SqlitePathValidationOptions = {}
): SqlitePathValidationResult {
	const mustExist = options.mustExist ?? true;
	const platform = options.platform ?? process.platform;

	if (!dbPath || dbPath.includes('\0')) {
		return {
			ok: false,
			reason: 'invalid_path',
			detail: 'SQLite path is empty or contains null byte',
		};
	}

	let resolvedPath = path.resolve(dbPath);
	if (options.allowedRoot) {
		const resolvedAllowedRoot = path.resolve(options.allowedRoot);
		const rootCheck = safeLstat(resolvedAllowedRoot);
		if (rootCheck.error) {
			return {
				ok: false,
				reason: isSymlinkErrno(rootCheck.error) ? 'symlink' : 'io_error',
				detail: `Allowed root stat failed: ${rootCheck.error.code ?? rootCheck.error.message}`,
			};
		}
		if (!rootCheck.stat) {
			return { ok: false, reason: 'missing', detail: 'Allowed root directory does not exist' };
		}
		if (rootCheck.stat.isSymbolicLink()) {
			return { ok: false, reason: 'symlink', detail: 'Allowed root directory is a symlink' };
		}
		if (!rootCheck.stat.isDirectory()) {
			return {
				ok: false,
				reason: 'invalid_path',
				detail: 'Allowed root path is not a directory',
			};
		}

		// Walk every ancestor segment from `allowedRoot` down to `dbPath` and verify realpath containment
		const contained = assertPathContainedInRoot(dbPath, resolvedAllowedRoot, {
			platform,
			allowMissing: !mustExist,
		});
		if (!contained.ok) {
			return contained;
		}
		resolvedPath = contained.realPath;
	}

	// Validate parent directory is not a symlink (when no allowedRoot was already walked)
	const parentDir = path.dirname(resolvedPath);
	const parentCheck = safeLstat(parentDir);
	if (parentCheck.error) {
		return {
			ok: false,
			reason: isSymlinkErrno(parentCheck.error) ? 'symlink' : 'io_error',
			detail: `Parent directory stat failed: ${parentCheck.error.code ?? parentCheck.error.message}`,
		};
	}
	if (!parentCheck.stat) {
		return { ok: false, reason: 'missing', detail: 'Database parent directory does not exist' };
	}
	if (parentCheck.stat.isSymbolicLink()) {
		return { ok: false, reason: 'symlink', detail: 'Database parent directory is a symlink' };
	}
	if (!parentCheck.stat.isDirectory()) {
		return { ok: false, reason: 'invalid_path', detail: 'Database parent path is not a directory' };
	}

	// Validate main DB file
	const mainCheck = safeLstat(resolvedPath);
	if (mainCheck.error) {
		return {
			ok: false,
			reason: isSymlinkErrno(mainCheck.error) ? 'symlink' : 'io_error',
			detail: `Database file stat failed: ${mainCheck.error.code ?? mainCheck.error.message}`,
		};
	}
	if (!mainCheck.stat) {
		if (mustExist) {
			return { ok: false, reason: 'missing', detail: 'SQLite database file does not exist' };
		}
	} else {
		if (mainCheck.stat.isSymbolicLink()) {
			return { ok: false, reason: 'symlink', detail: 'SQLite database file is a symlink' };
		}
		if (!mainCheck.stat.isFile()) {
			return {
				ok: false,
				reason: 'not_regular_file',
				detail: 'SQLite database path is not a regular file',
			};
		}
	}

	// Validate every existing WAL/SHM/Journal sidecar
	const sidecarsPresent: string[] = [];
	for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
		const sidecarPath = `${resolvedPath}${suffix}`;
		const sidecarCheck = safeLstat(sidecarPath);
		if (sidecarCheck.error) {
			return {
				ok: false,
				reason: 'sidecar_unsafe',
				detail: `Failed to stat SQLite sidecar (${suffix}): ${sidecarCheck.error.code ?? sidecarCheck.error.message}`,
			};
		}
		if (!sidecarCheck.stat) continue;
		if (sidecarCheck.stat.isSymbolicLink()) {
			return {
				ok: false,
				reason: 'sidecar_unsafe',
				detail: `SQLite sidecar (${suffix}) is a symbolic link`,
			};
		}
		if (!sidecarCheck.stat.isFile()) {
			return {
				ok: false,
				reason: 'sidecar_unsafe',
				detail: `SQLite sidecar (${suffix}) is not a regular file`,
			};
		}
		sidecarsPresent.push(sidecarPath);
	}

	return {
		ok: true,
		resolvedPath,
		sidecarsPresent,
	};
}

/**
 * Return `true` when an error from `better-sqlite3` indicates `SQLITE_BUSY` or `SQLITE_LOCKED`
 * (including extended error codes like `SQLITE_BUSY_SNAPSHOT` or `SQLITE_LOCKED_SHAREDCACHE`).
 */
export function isSqliteLockedOrBusy(err: unknown): boolean {
	if (isSqliteBusyError(err)) return true;
	const code = (err as { code?: unknown } | null)?.code;
	return (
		typeof code === 'string' && (code === 'SQLITE_LOCKED' || code.startsWith('SQLITE_LOCKED_'))
	);
}

/**
 * Compute a deterministic non-reversible 16-char workspace hash from a local project path.
 * Canonicalizes symlinks when present and folds Windows drive-letter casing so Maestro and
 * CrewFlashMob always agree on the same 16-char workspace hash without requiring `better-sqlite3`.
 */
export function hashWorkspacePath(projectPath: string | null | undefined): string {
	const normalized = (projectPath ?? '').trim();
	if (!normalized) return 'unknown-workspace';
	const resolved = path.resolve(normalized);
	let canonical = resolved;
	try {
		canonical = fs.realpathSync(resolved);
	} catch {
		canonical = resolved;
	}
	const folded = /^[A-Z]:[\\/]/.test(canonical)
		? `${canonical[0].toLowerCase()}${canonical.slice(1)}`
		: canonical;
	return crypto.createHash('sha256').update(folded, 'utf8').digest('hex').slice(0, 16);
}
