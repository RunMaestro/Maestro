/**
 * Electron-free shared Playbook storage and Floor #9 path-containment helpers.
 *
 * Reconciles playbook path validation across Desktop IPC (`src/main/ipc/handlers/playbooks.ts`),
 * CLI (`src/cli/services/playbooks.ts`), and Crew DAG-to-Playbook export
 * (`src/main/crew/playbook-exporter.ts`):
 * - Strict `sessionId` (`/^[A-Za-z0-9_-]{1,64}$/`) and slugified filename
 *   (`/^[a-z0-9][a-z0-9._-]{0,80}\.md$/`) validation.
 * - Real-path containment via `realpathThroughAncestor` + `isPathWithin` with explicit
 *   trailing `path.sep` guard (blocks sibling-prefix `/repo-evil` vs `/repo` and `..` escapes).
 * - Intermediate symlink walk + `O_NOFOLLOW` atomic temp-file-and-rename writes.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PLAYBOOK_FILENAME_RE, PLAYBOOK_SESSION_ID_RE } from '../../shared/crew/constants';
import type { Playbook, PlaybookDocumentEntry } from '../../shared/types';
import {
	foldPathCase,
	isPathWithin,
	realpathThroughAncestor,
} from '../utils/real-path-containment';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PlaybookPathErrorCode =
	| 'INVALID_SESSION_ID'
	| 'INVALID_FILENAME'
	| 'PATH_TRAVERSAL'
	| 'SYMLINK_REJECTED'
	| 'IO_ERROR';

export interface PlaybookPathCheckSuccess {
	ok: true;
	realRoot: string;
	realTarget: string;
	relativePath: string;
}

export interface PlaybookPathCheckFailure {
	ok: false;
	errorCode: PlaybookPathErrorCode;
	error: string;
}

export type PlaybookPathCheckResult = PlaybookPathCheckSuccess | PlaybookPathCheckFailure;

export interface CreatePlaybookRecordInput {
	name: string;
	documents: PlaybookDocumentEntry[];
	loopEnabled?: boolean;
	maxLoops?: number | null;
	prompt: string;
	taskSelectionMode?: 'task' | 'document';
}

// ---------------------------------------------------------------------------
// Validation Helpers
// ---------------------------------------------------------------------------

/**
 * Validate a Maestro session ID for playbook persistence (Floor #9).
 * Matches strictly `/^[A-Za-z0-9_-]{1,64}$/`.
 */
export function isValidPlaybookSessionId(sessionId: unknown): sessionId is string {
	return typeof sessionId === 'string' && PLAYBOOK_SESSION_ID_RE.test(sessionId);
}

/**
 * Validate a slugified playbook markdown filename (Floor #9).
 * Matches strictly `/^[a-z0-9][a-z0-9._-]{0,80}\.md$/` with zero `..` sequences.
 */
export function isValidPlaybookFilename(filename: unknown): filename is string {
	return (
		typeof filename === 'string' && PLAYBOOK_FILENAME_RE.test(filename) && !filename.includes('..')
	);
}

/**
 * Deterministically slugify an untrusted string into a safe lowercase segment
 * suitable for directory names or `.md` filenames under Floor #9.
 */
export function slugifyPlaybookSegment(
	raw: string,
	fallback = 'crew-playbook',
	maxLen = 60
): string {
	const cleaned = raw
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, '-')
		.replace(/\.{2,}/g, '-')
		.replace(/-{2,}/g, '-')
		.replace(/^[._-]+|[._-]+$/g, '')
		.slice(0, maxLen)
		.replace(/[._-]+$/g, '');
	if (!cleaned || !/^[a-z0-9]/.test(cleaned)) {
		return fallback;
	}
	return cleaned;
}

/**
 * Enforce strict containment using BOTH canonical `isPathWithin` and an explicit
 * trailing `path.sep` prefix check so sibling paths like `/tmp/repo-evil` can
 * never match `/tmp/repo`.
 */
export function isStrictlyContainedPath(
	childPath: string,
	parentPath: string,
	platform: NodeJS.Platform = process.platform
): boolean {
	const foldedChild = foldPathCase(path.resolve(childPath), platform);
	const foldedParent = foldPathCase(path.resolve(parentPath), platform);
	if (!isPathWithin(foldedChild, foldedParent)) {
		return false;
	}
	const sep = platform === 'win32' ? '\\' : path.sep;
	const normalizedParent =
		foldedParent.length > 1 && foldedParent.endsWith(sep)
			? foldedParent.slice(0, -1)
			: foldedParent;
	const parentWithSep = normalizedParent.endsWith(sep)
		? normalizedParent
		: `${normalizedParent}${sep}`;
	return foldedChild === normalizedParent || foldedChild.startsWith(parentWithSep);
}

/**
 * Validate a session ID and resolve `<userDataDir>/playbooks/<sessionId>.json`
 * with lexical & sibling-prefix containment. Used by both Electron IPC and CLI
 * services without requiring unmocked synchronous realpath calls during unit tests.
 */
export function resolvePlaybooksJsonPathLexical(
	userDataDir: string,
	sessionId: string,
	options: { allowEmptyLegacy?: boolean; platform?: NodeJS.Platform } = {}
): string {
	const platform = options.platform ?? process.platform;
	const allowEmpty = options.allowEmptyLegacy === true && sessionId === '';

	if (!allowEmpty) {
		if (
			typeof sessionId !== 'string' ||
			sessionId.includes('\0') ||
			sessionId.includes('/') ||
			sessionId.includes('\\') ||
			sessionId.includes('..') ||
			!PLAYBOOK_SESSION_ID_RE.test(sessionId)
		) {
			throw new Error(`Invalid playbook sessionId: "${String(sessionId).slice(0, 64)}"`);
		}
	}

	const playbooksDir = path.join(userDataDir, 'playbooks');
	const targetPath = path.join(playbooksDir, `${sessionId}.json`);

	if (!isStrictlyContainedPath(targetPath, playbooksDir, platform)) {
		throw new Error(`Playbook path escapes playbooks directory for sessionId "${sessionId}"`);
	}

	return targetPath;
}

/**
 * Validate a relative document path under an Auto Run folder lexically
 * (blocks `..`, null bytes, absolute paths, and sibling-prefix escapes).
 */
export function resolvePlaybookDocumentPathLexical(
	autoRunFolderPath: string,
	relativeDocPath: string,
	platform: NodeJS.Platform = process.platform
): string {
	if (
		typeof relativeDocPath !== 'string' ||
		relativeDocPath.length === 0 ||
		relativeDocPath.includes('\0') ||
		path.isAbsolute(relativeDocPath) ||
		/^[A-Za-z]:/.test(relativeDocPath)
	) {
		throw new Error('Invalid playbook document path');
	}
	const segments = relativeDocPath.split(/[\\/]+/).filter((s) => s.length > 0);
	if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) {
		throw new Error(`Playbook document path contains traversal segment: "${relativeDocPath}"`);
	}
	const targetPath = path.join(autoRunFolderPath, ...segments);
	if (!isStrictlyContainedPath(targetPath, autoRunFolderPath, platform)) {
		throw new Error(`Playbook document path escapes Auto Run folder: "${relativeDocPath}"`);
	}
	return targetPath;
}

// ---------------------------------------------------------------------------
// Real-Path + Symlink + O_NOFOLLOW Atomic File Operations (Floor #9)
// ---------------------------------------------------------------------------

/**
 * Resolve and validate a target path beneath `baseDir` using:
 * 1. Segment validation (no `..`, no absolute paths, no null bytes, no path separators).
 * 2. `realpathThroughAncestor` on both `baseDir` and candidate target.
 * 3. `isPathWithin` + trailing `path.sep` check (rejects sibling prefix `/repo-evil`).
 * 4. Segment-by-segment `lstatSync` walk rejecting any symlink along the path.
 */
export function resolveSafePlaybookPath(
	baseDir: string,
	relativeSegments: readonly string[],
	options: {
		platform?: NodeJS.Platform;
		validateLeafFilename?: boolean;
	} = {}
): PlaybookPathCheckResult {
	const platform = options.platform ?? process.platform;
	if (!baseDir || typeof baseDir !== 'string' || baseDir.includes('\0')) {
		return {
			ok: false,
			errorCode: 'PATH_TRAVERSAL',
			error: 'Playbook base directory is invalid',
		};
	}

	if (!Array.isArray(relativeSegments) || relativeSegments.length === 0) {
		return {
			ok: false,
			errorCode: 'INVALID_FILENAME',
			error: 'Playbook relative path segments are required',
		};
	}

	for (const seg of relativeSegments) {
		if (
			typeof seg !== 'string' ||
			seg.length === 0 ||
			seg.includes('\0') ||
			seg.includes('/') ||
			seg.includes('\\') ||
			seg === '.' ||
			seg === '..' ||
			/^[A-Za-z]:/.test(seg)
		) {
			return {
				ok: false,
				errorCode: 'PATH_TRAVERSAL',
				error: `Rejected unsafe playbook path segment: "${String(seg).slice(0, 64)}"`,
			};
		}
	}

	const leaf = relativeSegments[relativeSegments.length - 1];
	if (options.validateLeafFilename !== false && !isValidPlaybookFilename(leaf)) {
		return {
			ok: false,
			errorCode: 'INVALID_FILENAME',
			error: `Playbook filename must match /^[a-z0-9][a-z0-9._-]{0,80}\\.md$/: "${leaf}"`,
		};
	}

	const resolvedBase = path.resolve(baseDir);
	let realRoot: string;
	try {
		// Reject if baseDir itself is a symlink pointing elsewhere? Resolve through ancestor first.
		realRoot = realpathThroughAncestor(resolvedBase);
	} catch (err) {
		return {
			ok: false,
			errorCode: 'IO_ERROR',
			error: err instanceof Error ? err.message : 'Failed to resolve playbook base directory',
		};
	}

	const lexicalTarget = path.resolve(resolvedBase, ...relativeSegments);
	if (!isStrictlyContainedPath(lexicalTarget, resolvedBase, platform)) {
		return {
			ok: false,
			errorCode: 'PATH_TRAVERSAL',
			error: 'Playbook target path escapes base directory lexically',
		};
	}

	// Walk every segment beneath `realRoot` with `lstatSync` to reject symlinks
	// and non-directory intermediate components during preflight.
	let cursor = realRoot;
	for (let i = 0; i < relativeSegments.length; i++) {
		const seg = relativeSegments[i];
		const isIntermediate = i < relativeSegments.length - 1;
		cursor = path.join(cursor, seg);
		try {
			const lst = fs.lstatSync(cursor);
			if (lst.isSymbolicLink()) {
				return {
					ok: false,
					errorCode: 'SYMLINK_REJECTED',
					error: `Symlink component rejected inside playbook path: "${seg}"`,
				};
			}
			if (isIntermediate && !lst.isDirectory()) {
				return {
					ok: false,
					errorCode: 'IO_ERROR',
					error: `Expected directory at "${seg}"`,
				};
			}
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code === 'ENOENT') {
				break;
			}
			if (code === 'ENOTDIR') {
				return {
					ok: false,
					errorCode: 'IO_ERROR',
					error: `Playbook path traverses non-directory component before "${seg}"`,
				};
			}
			return {
				ok: false,
				errorCode: 'IO_ERROR',
				error: err instanceof Error ? err.message : 'Failed to inspect playbook path',
			};
		}
	}

	const candidateUnderRealRoot = path.resolve(realRoot, ...relativeSegments);
	let realTarget: string;
	try {
		realTarget = realpathThroughAncestor(candidateUnderRealRoot);
	} catch (err) {
		return {
			ok: false,
			errorCode: 'IO_ERROR',
			error: err instanceof Error ? err.message : 'Failed to resolve playbook target path',
		};
	}

	if (!isStrictlyContainedPath(realTarget, realRoot, platform)) {
		return {
			ok: false,
			errorCode: 'PATH_TRAVERSAL',
			error: 'Playbook target escapes base directory after realpath resolution',
		};
	}

	const relativePath = path.relative(realRoot, realTarget).split(path.sep).join('/');
	return {
		ok: true,
		realRoot,
		realTarget,
		relativePath,
	};
}

/**
 * Atomically write a UTF-8 file inside `baseDir` using `O_NOFOLLOW` temp file
 * creation (`O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`), fsync, target symlink
 * re-check, and atomic rename. Never follows a symlink on write.
 */
export function writePlaybookFileAtomicNoFollow(
	baseDir: string,
	relativeSegments: readonly string[],
	content: string,
	options: {
		platform?: NodeJS.Platform;
		validateLeafFilename?: boolean;
	} = {}
): PlaybookPathCheckResult {
	const check = resolveSafePlaybookPath(baseDir, relativeSegments, options);
	if (!check.ok) {
		return check;
	}

	const { realRoot, realTarget } = check;
	const parentDir = path.dirname(realTarget);

	// Ensure baseDir and intermediate directories exist without traversing symlinks.
	try {
		fs.mkdirSync(realRoot, { recursive: true });
		const relDir = path.relative(realRoot, parentDir);
		if (relDir && relDir !== '.') {
			let dirCursor = realRoot;
			for (const seg of relDir.split(path.sep).filter(Boolean)) {
				dirCursor = path.join(dirCursor, seg);
				let exists = false;
				try {
					const st = fs.lstatSync(dirCursor);
					if (st.isSymbolicLink()) {
						return {
							ok: false,
							errorCode: 'SYMLINK_REJECTED',
							error: `Symlink directory rejected: "${seg}"`,
						};
					}
					if (!st.isDirectory()) {
						return {
							ok: false,
							errorCode: 'IO_ERROR',
							error: `Expected directory at "${seg}"`,
						};
					}
					exists = true;
				} catch (err) {
					if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
						throw err;
					}
				}
				if (!exists) {
					fs.mkdirSync(dirCursor);
				}
			}
		}

		// Verify realTarget is not an existing symlink or directory.
		try {
			const existing = fs.lstatSync(realTarget);
			if (existing.isSymbolicLink()) {
				return {
					ok: false,
					errorCode: 'SYMLINK_REJECTED',
					error: 'Refusing to overwrite symlink target',
				};
			}
			if (existing.isDirectory()) {
				return {
					ok: false,
					errorCode: 'IO_ERROR',
					error: 'Playbook target path is an existing directory',
				};
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
				throw err;
			}
		}

		// Re-verify parentDir after creation with realpath containment.
		const realParentAfter = fs.realpathSync(parentDir);
		if (!isStrictlyContainedPath(realParentAfter, realRoot, options.platform)) {
			return {
				ok: false,
				errorCode: 'PATH_TRAVERSAL',
				error: 'Playbook parent directory escaped root during write',
			};
		}

		const tempName = `.maestro-pb-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
		const tempPath = path.join(realParentAfter, tempName);
		const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
		const openFlags =
			fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag;

		let fd: number | null = null;
		try {
			fd = fs.openSync(tempPath, openFlags, 0o600);
			const buf = Buffer.from(content, 'utf-8');
			let offset = 0;
			while (offset < buf.length) {
				offset += fs.writeSync(fd, buf, offset, buf.length - offset);
			}
			fs.fsyncSync(fd);
			fs.closeSync(fd);
			fd = null;

			// Final symlink check on destination before atomic rename.
			try {
				const preRename = fs.lstatSync(realTarget);
				if (preRename.isSymbolicLink()) {
					fs.unlinkSync(tempPath);
					return {
						ok: false,
						errorCode: 'SYMLINK_REJECTED',
						error: 'Destination became a symlink before rename',
					};
				}
			} catch (err) {
				if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
					throw err;
				}
			}

			fs.renameSync(tempPath, realTarget);
		} catch (err) {
			if (fd !== null) {
				try {
					fs.closeSync(fd);
				} catch {
					// ignore close error during cleanup
				}
			}
			try {
				if (fs.existsSync(tempPath)) {
					fs.unlinkSync(tempPath);
				}
			} catch {
				// ignore unlink error during cleanup
			}
			throw err;
		}
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === 'ELOOP' || code === 'EMLINK') {
			return {
				ok: false,
				errorCode: 'SYMLINK_REJECTED',
				error: 'O_NOFOLLOW blocked symlink write',
			};
		}
		return {
			ok: false,
			errorCode: 'IO_ERROR',
			error: err instanceof Error ? err.message : 'Atomic playbook write failed',
		};
	}

	return check;
}

/**
 * Read playbooks for a validated `sessionId` from `<userDataDir>/playbooks/<sessionId>.json`.
 * Containment is anchored at `userDataDir` so a symlinked `playbooks` child cannot escape.
 */
export function readPlaybooksForSession(userDataDir: string, sessionId: string): Playbook[] {
	if (!isValidPlaybookSessionId(sessionId)) {
		throw new Error(`Invalid playbook sessionId: "${String(sessionId).slice(0, 64)}"`);
	}
	const check = resolveSafePlaybookPath(userDataDir, ['playbooks', `${sessionId}.json`], {
		validateLeafFilename: false,
	});
	if (!check.ok) {
		throw new Error(check.error);
	}
	try {
		const raw = fs.readFileSync(check.realTarget, 'utf-8');
		const parsed = JSON.parse(raw) as { playbooks?: unknown };
		return Array.isArray(parsed.playbooks) ? (parsed.playbooks as Playbook[]) : [];
	} catch (err) {
		if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
			return [];
		}
		throw err;
	}
}

const sessionWriteQueues = new Map<string, Promise<void>>();

function sessionQueueKey(userDataDir: string, sessionId: string): string {
	let canonicalFilePath = path.join(path.resolve(userDataDir), 'playbooks', `${sessionId}.json`);
	try {
		canonicalFilePath = realpathThroughAncestor(canonicalFilePath);
	} catch {
		// Fall back to resolved path when realpath is unavailable in unit-test mocks.
	}
	return foldPathCase(canonicalFilePath);
}

/**
 * Serialize read-modify-write playbook mutations for the same `(userDataDir, sessionId)`
 * using a per-session async mutex/queue so concurrent Crew and desktop saves cannot
 * clobber each other's writes.
 */
export async function withPlaybookSessionLock<T>(
	userDataDir: string,
	sessionId: string,
	operation: () => Promise<T> | T
): Promise<T> {
	if (!isValidPlaybookSessionId(sessionId)) {
		throw new Error(`Invalid playbook sessionId: "${String(sessionId).slice(0, 64)}"`);
	}
	const key = sessionQueueKey(userDataDir, sessionId);
	const previous = sessionWriteQueues.get(key) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tail = previous.then(() => current);
	sessionWriteQueues.set(key, tail);

	await previous;
	try {
		return await operation();
	} finally {
		release();
		if (sessionWriteQueues.get(key) === tail) {
			sessionWriteQueues.delete(key);
		}
	}
}

/**
 * Atomically read, transform, and rewrite a session's playbook list under the per-session lock.
 */
export async function mutatePlaybooksForSession<T>(
	userDataDir: string,
	sessionId: string,
	mutator: (
		existing: Playbook[]
	) => Promise<{ next: Playbook[]; result: T }> | { next: Playbook[]; result: T }
): Promise<T> {
	return withPlaybookSessionLock(userDataDir, sessionId, async () => {
		const existing = readPlaybooksForSession(userDataDir, sessionId);
		const { next, result } = await mutator([...existing]);
		const writeResult = writePlaybookFileAtomicNoFollow(
			userDataDir,
			['playbooks', `${sessionId}.json`],
			JSON.stringify({ playbooks: next }, null, 2),
			{ validateLeafFilename: false }
		);
		if (!writeResult.ok) {
			throw new Error(writeResult.error);
		}
		return result;
	});
}

function appendPlaybookRecordSync(userDataDir: string, sessionId: string, record: Playbook): void {
	const existing = readPlaybooksForSession(userDataDir, sessionId);
	if (existing.some((p) => p.id === record.id)) {
		return;
	}
	const next = [...existing, record];
	const writeResult = writePlaybookFileAtomicNoFollow(
		userDataDir,
		['playbooks', `${sessionId}.json`],
		JSON.stringify({ playbooks: next }, null, 2),
		{ validateLeafFilename: false }
	);
	if (!writeResult.ok) {
		throw new Error(writeResult.error);
	}
}

/**
 * Single-append variant of `createPlaybookRecord` for callers that ALREADY hold
 * `withPlaybookSessionLock(userDataDir, sessionId, ...)`.
 * Does NOT acquire or re-queue onto `sessionWriteQueues`.
 */
export function createPlaybookRecordWhileLocked(
	userDataDir: string,
	sessionId: string,
	input: CreatePlaybookRecordInput,
	nowMs: number = Date.now()
): Playbook {
	if (!isValidPlaybookSessionId(sessionId)) {
		throw new Error(`Invalid playbook sessionId: "${String(sessionId).slice(0, 64)}"`);
	}
	const record: Playbook = {
		id: crypto.randomUUID(),
		name: input.name,
		createdAt: nowMs,
		updatedAt: nowMs,
		documents: input.documents,
		loopEnabled: input.loopEnabled ?? false,
		maxLoops: input.maxLoops ?? null,
		prompt: input.prompt,
		taskSelectionMode: input.taskSelectionMode ?? 'task',
	};
	appendPlaybookRecordSync(userDataDir, sessionId, record);
	return record;
}

/**
 * Create and persist a Draft `Playbook` record in `<userDataDir>/playbooks/<sessionId>.json`
 * using strict `sessionId` validation and `O_NOFOLLOW` atomic writes.
 *
 * When a concurrent async lock holder (`withPlaybookSessionLock`) is mid-flight for the
 * same session, a reconciliation append is also queued behind that lock so an older
 * desktop snapshot cannot overwrite the newly persisted Crew record.
 * Callers that already hold `withPlaybookSessionLock` MUST call `createPlaybookRecordWhileLocked`
 * so they do not queue a duplicate post-lock append.
 */
export function createPlaybookRecord(
	userDataDir: string,
	sessionId: string,
	input: CreatePlaybookRecordInput,
	nowMs: number = Date.now()
): Playbook {
	const record = createPlaybookRecordWhileLocked(userDataDir, sessionId, input, nowMs);

	const key = sessionQueueKey(userDataDir, sessionId);
	if (sessionWriteQueues.has(key)) {
		void withPlaybookSessionLock(userDataDir, sessionId, () => {
			appendPlaybookRecordSync(userDataDir, sessionId, record);
		}).catch(() => {
			// Best-effort post-lock reconciliation; primary atomic write already succeeded.
		});
	}
	return record;
}

/**
 * Async serialized variant of `createPlaybookRecord` that acquires the per-session lock
 * across the entire read-modify-write cycle.
 */
export async function createPlaybookRecordAsync(
	userDataDir: string,
	sessionId: string,
	input: CreatePlaybookRecordInput,
	nowMs: number = Date.now()
): Promise<Playbook> {
	return withPlaybookSessionLock(userDataDir, sessionId, () =>
		createPlaybookRecordWhileLocked(userDataDir, sessionId, input, nowMs)
	);
}
