/**
 * Electron-free filesystem safety, FD-pinned bounded file readers,
 * prototype-pollution-safe JSON parsing, bidi/control-char sanitization,
 * and SQLite DB + sidecar symlink validation for Maestro Crew.
 *
 * Enforces EdgeLord Hard Floors #1 and #2 (board.md Post #11 & Post #18).
 */

import * as crypto from 'crypto';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MAX_SIDECAR_BYTES } from '../../shared/crew/constants';
import { normalizeRootRelativePath } from '../../shared/pathContainment';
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

	const normalizedRel = normalizeRootRelativePath(rel);
	if (normalizedRel === null) {
		return {
			ok: false,
			reason: 'outside_root',
			detail: 'Target path contains parent traversal or invalid relative segments outside root',
		};
	}

	const segments = normalizedRel.split('/').filter((seg) => seg.length > 0 && seg !== '.');
	let cursor = resolvedRoot;
	for (const segment of segments) {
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

	let resolvedTarget: string;
	if (path.isAbsolute(targetPath)) {
		resolvedTarget = path.resolve(targetPath);
	} else {
		const normalizedRel = normalizeRootRelativePath(targetPath);
		if (normalizedRel === null) {
			return {
				ok: false,
				reason: 'outside_root',
				detail: 'Relative target path escapes allowed root',
			};
		}
		resolvedTarget = path.resolve(realRoot, normalizedRel);
	}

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
			if (n <= 0) {
				return {
					ok: false,
					reason: 'io_error',
					detail: `Unexpected premature EOF while reading bounded file (expected ${bytesToRead} bytes, read ${totalRead})`,
				};
			}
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

/** Maximum single SQLite file or WAL sidecar size copied into an ephemeral read snapshot (256 MiB). */
const MAX_SQLITE_SNAPSHOT_BYTES = 256 * 1024 * 1024;
const MAX_SQLITE_SNAPSHOT_RETRIES = 3;

export interface SqliteSourceFileIdentity {
	path: string;
	dev: number;
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	walSize: number | null;
	walMtimeMs: number | null;
	walCtimeMs: number | null;
	walIno: number | null;
}

export interface SafeSqliteReadSnapshotOptions {
	allowedRoot?: string;
	maxBytes?: number;
	platform?: NodeJS.Platform;
	/**
	 * Optional lock probe invoked for non-WAL (rollback-journal) databases against an
	 * FD-pinned path (`/dev/fd/<fd>` or `/proc/self/fd/<fd>` on POSIX) so callers can
	 * surface `SQLITE_BUSY` when a writer holds an exclusive lock.
	 */
	probeExclusiveLock?: (targetPath: string) => void;
}

export interface SafeSqliteReadSnapshotSuccess {
	ok: true;
	snapshotDbPath: string;
	sourceIdentity: SqliteSourceFileIdentity;
	cleanup: () => void;
}

export interface SafeSqliteReadSnapshotFailure {
	ok: false;
	reason: PathSafetyFailureReason | 'busy';
	detail: string;
}

export type SafeSqliteReadSnapshotResult =
	| SafeSqliteReadSnapshotSuccess
	| SafeSqliteReadSnapshotFailure;

export interface SafeSqliteReadSnapshotAsyncOptions {
	allowedRoot?: string;
	maxBytes?: number;
	platform?: NodeJS.Platform;
	/**
	 * Optional lock probe invoked ONLY for rollback-journal sources (and macOS `/dev/fd/<fd>`
	 * devfs descriptors that never touch the source directory) so callers can surface
	 * `SQLITE_BUSY` without recreating WAL sidecars in the source directory (CodeRabbit I2).
	 */
	probeExclusiveLock?: (targetPath: string) => void | Promise<void>;
	/** Maximum non-blocking retry attempts on concurrent mutation or busy lock (default 3). */
	maxRetries?: number;
	/** Initial async backoff in ms between retries (default 15ms, doubles per attempt). */
	retryBackoffMs?: number;
}

export interface SafeSqliteReadSnapshotAsyncSuccess extends SafeSqliteReadSnapshotSuccess {
	cleanupAsync: () => Promise<void>;
}

export type SafeSqliteReadSnapshotAsyncResult =
	| SafeSqliteReadSnapshotAsyncSuccess
	| SafeSqliteReadSnapshotFailure;

/**
 * Stat a validated SQLite database path and its optional `-wal` sidecar using `lstatSync`
 * (never opens SQLite or creates sidecar files). Returns `null` if the main DB is missing
 * or unsafe.
 */
export function statSqliteSourceIdentity(resolvedDbPath: string): SqliteSourceFileIdentity | null {
	const mainCheck = safeLstat(resolvedDbPath);
	if (
		mainCheck.error ||
		!mainCheck.stat ||
		mainCheck.stat.isSymbolicLink() ||
		!mainCheck.stat.isFile()
	) {
		return null;
	}
	const walCheck = safeLstat(`${resolvedDbPath}-wal`);
	if (walCheck.error) return null;
	if (walCheck.stat && (walCheck.stat.isSymbolicLink() || !walCheck.stat.isFile())) {
		return null;
	}
	return {
		path: resolvedDbPath,
		dev: mainCheck.stat.dev,
		ino: mainCheck.stat.ino,
		size: mainCheck.stat.size,
		mtimeMs: mainCheck.stat.mtimeMs,
		ctimeMs: mainCheck.stat.ctimeMs,
		walSize: walCheck.stat ? walCheck.stat.size : null,
		walMtimeMs: walCheck.stat ? walCheck.stat.mtimeMs : null,
		walCtimeMs: walCheck.stat ? walCheck.stat.ctimeMs : null,
		walIno: walCheck.stat ? walCheck.stat.ino : null,
	};
}

export function sqliteSourceIdentityEquals(
	a: SqliteSourceFileIdentity | null,
	b: SqliteSourceFileIdentity | null
): boolean {
	if (!a || !b) return false;
	return (
		a.path === b.path &&
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mtimeMs === b.mtimeMs &&
		a.ctimeMs === b.ctimeMs &&
		a.walSize === b.walSize &&
		a.walMtimeMs === b.walMtimeMs &&
		a.walCtimeMs === b.walCtimeMs &&
		a.walIno === b.walIno
	);
}

function openPinnedSqliteFile(
	filePath: string,
	allowedRoot: string | undefined,
	platform: NodeJS.Platform,
	maxBytes: number,
	isSidecar: boolean
):
	| { ok: true; fd: number; stat: fs.Stats }
	| { ok: false; reason: PathSafetyFailureReason; detail: string } {
	const pre = safeLstat(filePath);
	if (pre.error) {
		return {
			ok: false,
			reason: isSidecar ? 'sidecar_unsafe' : isSymlinkErrno(pre.error) ? 'symlink' : 'io_error',
			detail: `Failed to stat SQLite file: ${pre.error.code ?? pre.error.message}`,
		};
	}
	if (!pre.stat) {
		return { ok: false, reason: 'missing', detail: 'SQLite file does not exist' };
	}
	if (pre.stat.isSymbolicLink()) {
		return {
			ok: false,
			reason: isSidecar ? 'sidecar_unsafe' : 'symlink',
			detail: isSidecar ? 'SQLite sidecar is a symbolic link' : 'SQLite database file is a symlink',
		};
	}
	if (!pre.stat.isFile()) {
		return {
			ok: false,
			reason: isSidecar ? 'sidecar_unsafe' : 'not_regular_file',
			detail: isSidecar
				? 'SQLite sidecar is not a regular file'
				: 'SQLite database path is not a regular file',
		};
	}

	if (allowedRoot) {
		const contained = assertPathContainedInRoot(filePath, allowedRoot, { platform });
		if (!contained.ok) {
			if (contained.reason === 'missing') {
				return contained;
			}
			return isSidecar
				? { ok: false, reason: 'sidecar_unsafe', detail: contained.detail }
				: contained;
		}
	}

	let fd: number | null = null;
	try {
		fd = fs.openSync(filePath, buildSafeReadOpenFlags());
		const fstat = fs.fstatSync(fd);
		if (!fstat.isFile()) {
			fs.closeSync(fd);
			return {
				ok: false,
				reason: isSidecar ? 'sidecar_unsafe' : 'not_regular_file',
				detail: 'Opened SQLite descriptor is not a regular file',
			};
		}
		if (
			pre.stat.ino !== 0 &&
			fstat.ino !== 0 &&
			(pre.stat.ino !== fstat.ino || pre.stat.dev !== fstat.dev)
		) {
			fs.closeSync(fd);
			return {
				ok: false,
				reason: isSidecar ? 'sidecar_unsafe' : 'symlink',
				detail: 'SQLite file identity changed during open (TOCTOU rejected)',
			};
		}
		if (fstat.size > maxBytes) {
			fs.closeSync(fd);
			return {
				ok: false,
				reason: 'io_error',
				detail: `SQLite file exceeds snapshot limit (${maxBytes} bytes)`,
			};
		}
		return { ok: true, fd, stat: fstat };
	} catch (err) {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// Best-effort close
			}
		}
		if (isMissingErrno(err)) {
			return { ok: false, reason: 'missing', detail: 'SQLite file disappeared during open' };
		}
		return {
			ok: false,
			reason: isSidecar ? 'sidecar_unsafe' : isSymlinkErrno(err) ? 'symlink' : 'io_error',
			detail: `Failed to open SQLite file: ${(err as NodeJS.ErrnoException).code ?? String(err)}`,
		};
	}
}

function copyPinnedFdToFileSync(srcFd: number, destPath: string, maxBytes: number): void {
	const destFd = fs.openSync(destPath, 'w', 0o600);
	try {
		const buf = Buffer.allocUnsafe(64 * 1024);
		let offset = 0;
		for (;;) {
			const remaining = maxBytes - offset;
			if (remaining < 0) {
				throw new Error(`SQLite file grew past snapshot limit (${maxBytes} bytes)`);
			}
			const toRead = Math.min(buf.length, remaining + 1);
			const bytesRead = fs.readSync(srcFd, buf, 0, toRead, offset);
			if (bytesRead <= 0) break;
			if (offset + bytesRead > maxBytes) {
				throw new Error(`SQLite file grew past snapshot limit (${maxBytes} bytes)`);
			}
			let written = 0;
			while (written < bytesRead) {
				written += fs.writeSync(destFd, buf, written, bytesRead - written);
			}
			offset += bytesRead;
		}
	} finally {
		fs.closeSync(destFd);
	}
}

/**
 * Create an FD-pinned, zero-footprint private read-only snapshot of a SQLite database
 * (plus any active `-wal` / `-journal` sidecar) in an ephemeral `0700` temp directory.
 *
 * Guarantees:
 * 1. Enforces root containment and no-symlink policy at the exact point of access via
 *    `O_NOFOLLOW` pinned file descriptors + `fstatSync` identity checks (TOCTOU-resistant).
 * 2. Never creates `-wal` or `-shm` files in the source directory (even on closed WAL DBs).
 * 3. Preserves a consistent view of committed live WAL data by re-verifying source file
 *    identities before and after copying, retrying on concurrent mutations.
 */
export function createSafeSqliteReadSnapshot(
	dbPath: string,
	options: SafeSqliteReadSnapshotOptions = {}
): SafeSqliteReadSnapshotResult {
	const platform = options.platform ?? process.platform;
	const maxBytes = options.maxBytes ?? MAX_SQLITE_SNAPSHOT_BYTES;

	const validation = validateSqliteDatabasePath(dbPath, {
		allowedRoot: options.allowedRoot,
		mustExist: true,
		platform,
	});
	if (!validation.ok) {
		return validation;
	}
	const resolvedPath = validation.resolvedPath;
	let canonicalAllowedRoot: string | undefined;
	if (options.allowedRoot) {
		try {
			canonicalAllowedRoot = fs.realpathSync(path.resolve(options.allowedRoot));
		} catch (err) {
			return {
				ok: false,
				reason: isMissingErrno(err) ? 'missing' : isSymlinkErrno(err) ? 'symlink' : 'io_error',
				detail: `Failed to resolve allowed root realpath: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
			};
		}
	}

	for (let attempt = 0; attempt < MAX_SQLITE_SNAPSHOT_RETRIES; attempt += 1) {
		let mainFd: number | null = null;
		let walFd: number | null = null;
		let shmFd: number | null = null;
		let journalFd: number | null = null;
		let tempDir: string | null = null;

		const cleanupTemp = (): void => {
			if (!tempDir) return;
			const dirToRemove = tempDir;
			tempDir = null;
			try {
				fs.rmSync(dirToRemove, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup
			}
		};

		const closeFds = (): void => {
			for (const fd of [journalFd, shmFd, walFd, mainFd]) {
				if (fd !== null) {
					try {
						fs.closeSync(fd);
					} catch {
						// Best-effort close
					}
				}
			}
			journalFd = null;
			shmFd = null;
			walFd = null;
			mainFd = null;
		};

		try {
			const mainOpen = openPinnedSqliteFile(
				resolvedPath,
				canonicalAllowedRoot,
				platform,
				maxBytes,
				false
			);
			if (!mainOpen.ok) return mainOpen;
			mainFd = mainOpen.fd;
			const mainStatBefore = mainOpen.stat;

			// Read 32-byte SQLite header directly from the pinned FD to detect WAL mode
			const header = Buffer.alloc(32);
			const headerBytes = fs.readSync(mainFd, header, 0, 32, 0);
			const isWalMode = headerBytes >= 20 && (header[18] === 2 || header[19] === 2);

			// Open optional -wal sidecar via pinned FD
			let walStatBefore: fs.Stats | null = null;
			const walPath = `${resolvedPath}-wal`;
			const walOpen = openPinnedSqliteFile(walPath, canonicalAllowedRoot, platform, maxBytes, true);
			if (walOpen.ok) {
				walFd = walOpen.fd;
				walStatBefore = walOpen.stat;
			} else if (walOpen.reason !== 'missing') {
				return walOpen;
			}

			// Open optional -shm sidecar via pinned FD (copied alongside -wal so readonly opens succeed).
			// On Windows, SQLite may hold exclusive sharing/byte-range locks on -shm while a WAL writer
			// is active; after lstat + containment checks pass, skip a sharing-locked -shm cleanly so
			// openReadOnlySqliteConnection can recover it strictly inside the private temp copy.
			const shmPath = `${resolvedPath}-shm`;
			const shmOpen = openPinnedSqliteFile(shmPath, canonicalAllowedRoot, platform, maxBytes, true);
			if (shmOpen.ok) {
				shmFd = shmOpen.fd;
			} else if (
				shmOpen.reason !== 'missing' &&
				!(
					platform === 'win32' &&
					shmOpen.reason === 'sidecar_unsafe' &&
					/^Failed to open SQLite file: (EBUSY|EACCES|EPERM)$/.test(shmOpen.detail)
				)
			) {
				return shmOpen;
			}

			// Open optional -journal sidecar via pinned FD
			const journalPath = `${resolvedPath}-journal`;
			const journalOpen = openPinnedSqliteFile(
				journalPath,
				canonicalAllowedRoot,
				platform,
				maxBytes,
				true
			);
			if (journalOpen.ok) {
				journalFd = journalOpen.fd;
			} else if (journalOpen.reason !== 'missing') {
				return journalOpen;
			}

			// CodeRabbit I2: NEVER probe a source WAL database with SQLite based on earlier
			// sidecar checks (if the producer closes between the check and the probe, opening
			// the source path in SQLite recreates `-wal`/`-shm` sidecars in the source directory).
			// Only probe rollback-journal sources (`!isWalMode && walFd === null`), or on macOS
			// via `/dev/fd/<mainFd>` (a devfs descriptor decoupled from the source directory that
			// cannot create sidecars in the source directory).
			const canProbeLock =
				options.probeExclusiveLock !== undefined &&
				((!isWalMode && walFd === null) || platform === 'darwin');
			if (canProbeLock && options.probeExclusiveLock) {
				const probeTarget =
					platform === 'linux'
						? `/proc/self/fd/${mainFd}`
						: platform === 'darwin'
							? `/dev/fd/${mainFd}`
							: resolvedPath;
				try {
					options.probeExclusiveLock(probeTarget);
				} catch (err) {
					if (isSqliteLockedOrBusy(err)) {
						return {
							ok: false,
							reason: 'busy',
							detail: 'SQLite database is busy or exclusively locked',
						};
					}
					// Ignore non-lock probe errors (e.g. SQLITE_CANTOPEN on /dev/fd for WAL mode
					// when unlocked, or restricted sandboxes) and proceed with the FD-pinned snapshot.
				}
			}

			// Copy directly from pinned FDs into a private 0700 ephemeral directory
			tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-crew-sqlite-'));
			try {
				fs.chmodSync(tempDir, 0o700);
			} catch {
				// Best-effort on Windows
			}
			const snapshotDbPath = path.join(tempDir, 'snapshot.db');
			copyPinnedFdToFileSync(mainFd, snapshotDbPath, maxBytes);
			if (walFd !== null) {
				copyPinnedFdToFileSync(walFd, `${snapshotDbPath}-wal`, maxBytes);
			}
			if (shmFd !== null) {
				try {
					copyPinnedFdToFileSync(shmFd, `${snapshotDbPath}-shm`, maxBytes);
				} catch {
					// On Windows, SQLite holds mandatory byte-range locks (LockFileEx) on -shm
					// while a WAL writer is open. Skip the volatile -shm index and let
					// openReadOnlySqliteConnection recover it strictly inside the private temp copy.
					try {
						fs.rmSync(`${snapshotDbPath}-shm`, { force: true });
					} catch {
						// Best-effort cleanup of partial -shm copy
					}
				}
			}
			if (journalFd !== null) {
				copyPinnedFdToFileSync(journalFd, `${snapshotDbPath}-journal`, maxBytes);
			}

			// Re-verify post-copy containment, symlink safety, and snapshot consistency
			const postValidation = validateSqliteDatabasePath(dbPath, {
				allowedRoot: options.allowedRoot,
				mustExist: true,
				platform,
			});
			if (!postValidation.ok) {
				cleanupTemp();
				return postValidation;
			}
			const mainStatAfter = fs.fstatSync(mainFd);
			const pathStatAfter = safeLstat(resolvedPath).stat;
			const walStatAfter = walFd !== null ? fs.fstatSync(walFd) : null;
			const walPathStatAfter = safeLstat(walPath).stat;

			const mainChanged =
				!pathStatAfter ||
				pathStatAfter.isSymbolicLink() ||
				mainStatAfter.size !== mainStatBefore.size ||
				mainStatAfter.mtimeMs !== mainStatBefore.mtimeMs ||
				mainStatAfter.ctimeMs !== mainStatBefore.ctimeMs ||
				(mainStatBefore.ino !== 0 &&
					pathStatAfter.ino !== 0 &&
					(pathStatAfter.ino !== mainStatBefore.ino || pathStatAfter.dev !== mainStatBefore.dev));

			const walChanged =
				walStatBefore !== null
					? !walStatAfter ||
						!walPathStatAfter ||
						walPathStatAfter.isSymbolicLink() ||
						walStatAfter.size !== walStatBefore.size ||
						walStatAfter.mtimeMs !== walStatBefore.mtimeMs ||
						walStatAfter.ctimeMs !== walStatBefore.ctimeMs ||
						(walStatBefore.ino !== 0 &&
							walPathStatAfter.ino !== 0 &&
							walPathStatAfter.ino !== walStatBefore.ino)
					: walPathStatAfter !== null;

			if (mainChanged || walChanged) {
				cleanupTemp();
				continue;
			}

			const finalizedDir = tempDir;
			tempDir = null;
			return {
				ok: true,
				snapshotDbPath,
				sourceIdentity: {
					path: resolvedPath,
					dev: mainStatAfter.dev,
					ino: mainStatAfter.ino,
					size: mainStatAfter.size,
					mtimeMs: mainStatAfter.mtimeMs,
					ctimeMs: mainStatAfter.ctimeMs,
					walSize: walStatAfter ? walStatAfter.size : null,
					walMtimeMs: walStatAfter ? walStatAfter.mtimeMs : null,
					walCtimeMs: walStatAfter ? walStatAfter.ctimeMs : null,
					walIno: walStatAfter ? walStatAfter.ino : null,
				},
				cleanup: () => {
					try {
						fs.rmSync(finalizedDir, { recursive: true, force: true });
					} catch {
						// Best-effort cleanup
					}
				},
			};
		} catch (err) {
			cleanupTemp();
			return {
				ok: false,
				reason: isSqliteLockedOrBusy(err) ? 'busy' : 'io_error',
				detail: err instanceof Error ? err.message : String(err),
			};
		} finally {
			closeFds();
		}
	}

	return {
		ok: false,
		reason: 'busy',
		detail: 'SQLite database changed concurrently during read snapshot',
	};
}

async function openPinnedSqliteFileAsync(
	filePath: string,
	allowedRoot: string | undefined,
	platform: NodeJS.Platform,
	maxBytes: number,
	isSidecar: boolean
): Promise<
	| { ok: true; handle: fs.promises.FileHandle; stat: fs.Stats }
	| { ok: false; reason: PathSafetyFailureReason; detail: string }
> {
	let preStat: fs.Stats | null = null;
	try {
		preStat = await fs.promises.lstat(filePath);
	} catch (err) {
		if (isMissingErrno(err)) {
			return { ok: false, reason: 'missing', detail: 'SQLite file does not exist' };
		}
		return {
			ok: false,
			reason: isSidecar ? 'sidecar_unsafe' : isSymlinkErrno(err) ? 'symlink' : 'io_error',
			detail: `Failed to stat SQLite file: ${(err as NodeJS.ErrnoException).code ?? String(err)}`,
		};
	}

	if (preStat.isSymbolicLink()) {
		return {
			ok: false,
			reason: isSidecar ? 'sidecar_unsafe' : 'symlink',
			detail: isSidecar ? 'SQLite sidecar is a symbolic link' : 'SQLite database file is a symlink',
		};
	}
	if (!preStat.isFile()) {
		return {
			ok: false,
			reason: isSidecar ? 'sidecar_unsafe' : 'not_regular_file',
			detail: isSidecar
				? 'SQLite sidecar is not a regular file'
				: 'SQLite database path is not a regular file',
		};
	}

	if (allowedRoot) {
		const contained = assertPathContainedInRoot(filePath, allowedRoot, { platform });
		if (!contained.ok) {
			if (contained.reason === 'missing') {
				return contained;
			}
			return isSidecar
				? { ok: false, reason: 'sidecar_unsafe', detail: contained.detail }
				: contained;
		}
	}

	let handle: fs.promises.FileHandle | null = null;
	try {
		handle = await fs.promises.open(filePath, buildSafeReadOpenFlags());
		const fstat = await handle.stat();
		if (!fstat.isFile()) {
			await handle.close();
			return {
				ok: false,
				reason: isSidecar ? 'sidecar_unsafe' : 'not_regular_file',
				detail: 'Opened SQLite descriptor is not a regular file',
			};
		}
		if (
			preStat.ino !== 0 &&
			fstat.ino !== 0 &&
			(preStat.ino !== fstat.ino || preStat.dev !== fstat.dev)
		) {
			await handle.close();
			return {
				ok: false,
				reason: isSidecar ? 'sidecar_unsafe' : 'symlink',
				detail: 'SQLite file identity changed during open (TOCTOU rejected)',
			};
		}
		if (fstat.size > maxBytes) {
			await handle.close();
			return {
				ok: false,
				reason: 'io_error',
				detail: `SQLite file exceeds snapshot limit (${maxBytes} bytes)`,
			};
		}
		return { ok: true, handle, stat: fstat };
	} catch (err) {
		if (handle !== null) {
			try {
				await handle.close();
			} catch {
				// Best-effort close
			}
		}
		if (isMissingErrno(err)) {
			return { ok: false, reason: 'missing', detail: 'SQLite file disappeared during open' };
		}
		return {
			ok: false,
			reason: isSidecar ? 'sidecar_unsafe' : isSymlinkErrno(err) ? 'symlink' : 'io_error',
			detail: `Failed to open SQLite file: ${(err as NodeJS.ErrnoException).code ?? String(err)}`,
		};
	}
}

async function copyPinnedHandleToFileAsync(
	srcHandle: fs.promises.FileHandle,
	destPath: string,
	maxBytes: number
): Promise<void> {
	const destHandle = await fs.promises.open(destPath, 'w', 0o600);
	try {
		const buf = Buffer.allocUnsafe(64 * 1024);
		let offset = 0;
		for (;;) {
			const remaining = maxBytes - offset;
			if (remaining < 0) {
				throw new Error(`SQLite file grew past snapshot limit (${maxBytes} bytes)`);
			}
			const toRead = Math.min(buf.length, remaining + 1);
			const { bytesRead } = await srcHandle.read(buf, 0, toRead, offset);
			if (bytesRead <= 0) break;
			if (offset + bytesRead > maxBytes) {
				throw new Error(`SQLite file grew past snapshot limit (${maxBytes} bytes)`);
			}
			let written = 0;
			while (written < bytesRead) {
				const res = await destHandle.write(buf, written, bytesRead - written);
				if (res.bytesWritten <= 0) {
					throw new Error('Unexpected zero-byte write while copying SQLite snapshot');
				}
				written += res.bytesWritten;
			}
			offset += bytesRead;
		}
	} finally {
		await destHandle.close();
	}
}

function delayAsync(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, Math.max(1, ms));
		if (typeof timer.unref === 'function') {
			timer.unref();
		}
	});
}

/**
 * Non-blocking async version of {@link createSafeSqliteReadSnapshot}.
 *
 * Performs chunked FD-pinned copies off the main event loop via `fs.promises` and uses
 * non-blocking `setTimeout` backoff on retries so large (up to 256 MiB) SQLite snapshots
 * never stall the Electron main thread. Copies `-wal`, `-shm`, and `-journal` alongside
 * the main database and obeys CodeRabbit I2 (never probing source WAL DBs based on
 * earlier sidecar checks).
 */
export async function createSafeSqliteReadSnapshotAsync(
	dbPath: string,
	options: SafeSqliteReadSnapshotAsyncOptions = {}
): Promise<SafeSqliteReadSnapshotAsyncResult> {
	const platform = options.platform ?? process.platform;
	const maxBytes = options.maxBytes ?? MAX_SQLITE_SNAPSHOT_BYTES;
	const maxRetries = Math.max(1, Math.min(options.maxRetries ?? MAX_SQLITE_SNAPSHOT_RETRIES, 6));
	let backoffMs = Math.max(5, Math.min(options.retryBackoffMs ?? 15, 250));

	const validation = validateSqliteDatabasePath(dbPath, {
		allowedRoot: options.allowedRoot,
		mustExist: true,
		platform,
	});
	if (!validation.ok) {
		return validation;
	}
	const resolvedPath = validation.resolvedPath;
	let canonicalAllowedRoot: string | undefined;
	if (options.allowedRoot) {
		try {
			// Match `validateSqliteDatabasePath` / `assertPathContainedInRoot`, which
			// canonicalize via `fs.realpathSync` so Windows 8.3 short paths (e.g.
			// `ADMINI~1` in `os.tmpdir()`) do not diverge from `fs.promises.realpath`.
			canonicalAllowedRoot = fs.realpathSync(path.resolve(options.allowedRoot));
		} catch (err) {
			return {
				ok: false,
				reason: isMissingErrno(err) ? 'missing' : isSymlinkErrno(err) ? 'symlink' : 'io_error',
				detail: `Failed to resolve allowed root realpath: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
			};
		}
	}

	for (let attempt = 0; attempt < maxRetries; attempt += 1) {
		let mainHandle: fs.promises.FileHandle | null = null;
		let walHandle: fs.promises.FileHandle | null = null;
		let shmHandle: fs.promises.FileHandle | null = null;
		let journalHandle: fs.promises.FileHandle | null = null;
		let tempDir: string | null = null;

		const cleanupTempAsync = async (): Promise<void> => {
			if (!tempDir) return;
			const dirToRemove = tempDir;
			tempDir = null;
			try {
				await fs.promises.rm(dirToRemove, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup
			}
		};

		const closeHandlesAsync = async (): Promise<void> => {
			for (const h of [journalHandle, shmHandle, walHandle, mainHandle]) {
				if (h !== null) {
					try {
						await h.close();
					} catch {
						// Best-effort close
					}
				}
			}
			journalHandle = null;
			shmHandle = null;
			walHandle = null;
			mainHandle = null;
		};

		try {
			const mainOpen = await openPinnedSqliteFileAsync(
				resolvedPath,
				canonicalAllowedRoot,
				platform,
				maxBytes,
				false
			);
			if (!mainOpen.ok) return mainOpen;
			mainHandle = mainOpen.handle;
			const mainStatBefore = mainOpen.stat;

			// Read 32-byte SQLite header directly from the pinned FD to detect WAL mode
			const header = Buffer.alloc(32);
			const { bytesRead: headerBytes } = await mainHandle.read(header, 0, 32, 0);
			const isWalMode = headerBytes >= 20 && (header[18] === 2 || header[19] === 2);

			// Open optional -wal sidecar via pinned FD
			let walStatBefore: fs.Stats | null = null;
			const walPath = `${resolvedPath}-wal`;
			const walOpen = await openPinnedSqliteFileAsync(
				walPath,
				canonicalAllowedRoot,
				platform,
				maxBytes,
				true
			);
			if (walOpen.ok) {
				walHandle = walOpen.handle;
				walStatBefore = walOpen.stat;
			} else if (walOpen.reason !== 'missing') {
				return walOpen;
			}

			// Open optional -shm sidecar via pinned FD (see sync comment for Windows -shm sharing lock)
			const shmPath = `${resolvedPath}-shm`;
			const shmOpen = await openPinnedSqliteFileAsync(
				shmPath,
				canonicalAllowedRoot,
				platform,
				maxBytes,
				true
			);
			if (shmOpen.ok) {
				shmHandle = shmOpen.handle;
			} else if (
				shmOpen.reason !== 'missing' &&
				!(
					platform === 'win32' &&
					shmOpen.reason === 'sidecar_unsafe' &&
					/^Failed to open SQLite file: (EBUSY|EACCES|EPERM)$/.test(shmOpen.detail)
				)
			) {
				return shmOpen;
			}

			// Open optional -journal sidecar via pinned FD
			const journalPath = `${resolvedPath}-journal`;
			const journalOpen = await openPinnedSqliteFileAsync(
				journalPath,
				canonicalAllowedRoot,
				platform,
				maxBytes,
				true
			);
			if (journalOpen.ok) {
				journalHandle = journalOpen.handle;
			} else if (journalOpen.reason !== 'missing') {
				return journalOpen;
			}

			// CodeRabbit I2: never probe source WAL DBs based on earlier sidecar checks.
			const canProbeLock =
				options.probeExclusiveLock !== undefined &&
				((!isWalMode && walHandle === null) || platform === 'darwin');
			if (canProbeLock && options.probeExclusiveLock) {
				const probeTarget =
					platform === 'linux'
						? `/proc/self/fd/${mainHandle.fd}`
						: platform === 'darwin'
							? `/dev/fd/${mainHandle.fd}`
							: resolvedPath;
				try {
					await options.probeExclusiveLock(probeTarget);
				} catch (err) {
					if (isSqliteLockedOrBusy(err)) {
						if (attempt + 1 < maxRetries) {
							await delayAsync(backoffMs);
							backoffMs = Math.min(200, backoffMs * 2);
							continue;
						}
						return {
							ok: false,
							reason: 'busy',
							detail: 'SQLite database is busy or exclusively locked',
						};
					}
				}
			}

			tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'maestro-crew-sqlite-'));
			try {
				await fs.promises.chmod(tempDir, 0o700);
			} catch {
				// Best-effort on Windows
			}
			const snapshotDbPath = path.join(tempDir, 'snapshot.db');
			await copyPinnedHandleToFileAsync(mainHandle, snapshotDbPath, maxBytes);
			if (walHandle !== null) {
				await copyPinnedHandleToFileAsync(walHandle, `${snapshotDbPath}-wal`, maxBytes);
			}
			if (shmHandle !== null) {
				try {
					await copyPinnedHandleToFileAsync(shmHandle, `${snapshotDbPath}-shm`, maxBytes);
				} catch {
					// On Windows, SQLite holds mandatory byte-range locks (LockFileEx) on -shm
					// while a WAL writer is open. Skip the volatile -shm index and let
					// openReadOnlySqliteConnection recover it strictly inside the private temp copy.
					try {
						await fs.promises.rm(`${snapshotDbPath}-shm`, { force: true });
					} catch {
						// Best-effort cleanup of partial -shm copy
					}
				}
			}
			if (journalHandle !== null) {
				await copyPinnedHandleToFileAsync(journalHandle, `${snapshotDbPath}-journal`, maxBytes);
			}

			const postValidation = validateSqliteDatabasePath(dbPath, {
				allowedRoot: options.allowedRoot,
				mustExist: true,
				platform,
			});
			if (!postValidation.ok) {
				await cleanupTempAsync();
				return postValidation;
			}

			const mainStatAfter = await mainHandle.stat();
			const pathStatAfter = safeLstat(resolvedPath).stat;
			const walStatAfter = walHandle !== null ? await walHandle.stat() : null;
			const walPathStatAfter = safeLstat(walPath).stat;

			const mainChanged =
				!pathStatAfter ||
				pathStatAfter.isSymbolicLink() ||
				mainStatAfter.size !== mainStatBefore.size ||
				mainStatAfter.mtimeMs !== mainStatBefore.mtimeMs ||
				mainStatAfter.ctimeMs !== mainStatBefore.ctimeMs ||
				(mainStatBefore.ino !== 0 &&
					pathStatAfter.ino !== 0 &&
					(pathStatAfter.ino !== mainStatBefore.ino || pathStatAfter.dev !== mainStatBefore.dev));

			const walChanged =
				walStatBefore !== null
					? !walStatAfter ||
						!walPathStatAfter ||
						walPathStatAfter.isSymbolicLink() ||
						walStatAfter.size !== walStatBefore.size ||
						walStatAfter.mtimeMs !== walStatBefore.mtimeMs ||
						walStatAfter.ctimeMs !== walStatBefore.ctimeMs ||
						(walStatBefore.ino !== 0 &&
							walPathStatAfter.ino !== 0 &&
							walPathStatAfter.ino !== walStatBefore.ino)
					: walPathStatAfter !== null;

			if (mainChanged || walChanged) {
				await cleanupTempAsync();
				if (attempt + 1 < maxRetries) {
					await delayAsync(backoffMs);
					backoffMs = Math.min(200, backoffMs * 2);
				}
				continue;
			}

			const finalizedDir = tempDir;
			tempDir = null;
			return {
				ok: true,
				snapshotDbPath,
				sourceIdentity: {
					path: resolvedPath,
					dev: mainStatAfter.dev,
					ino: mainStatAfter.ino,
					size: mainStatAfter.size,
					mtimeMs: mainStatAfter.mtimeMs,
					ctimeMs: mainStatAfter.ctimeMs,
					walSize: walStatAfter ? walStatAfter.size : null,
					walMtimeMs: walStatAfter ? walStatAfter.mtimeMs : null,
					walCtimeMs: walStatAfter ? walStatAfter.ctimeMs : null,
					walIno: walStatAfter ? walStatAfter.ino : null,
				},
				cleanup: () => {
					try {
						fs.rmSync(finalizedDir, { recursive: true, force: true });
					} catch {
						// Best-effort cleanup
					}
				},
				cleanupAsync: async () => {
					try {
						await fs.promises.rm(finalizedDir, { recursive: true, force: true });
					} catch {
						// Best-effort cleanup
					}
				},
			};
		} catch (err) {
			await cleanupTempAsync();
			return {
				ok: false,
				reason: isSqliteLockedOrBusy(err) ? 'busy' : 'io_error',
				detail: err instanceof Error ? err.message : String(err),
			};
		} finally {
			await closeHandlesAsync();
		}
	}

	return {
		ok: false,
		reason: 'busy',
		detail: 'SQLite database changed concurrently during read snapshot',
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
