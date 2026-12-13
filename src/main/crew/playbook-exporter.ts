/**
 * Phase 8A: Electron-Free Safe Crew DAG-to-Auto-Run Playbook Exporter
 * (`src/main/crew/playbook-exporter.ts`).
 *
 * Enforces EdgeLord Floor #9 P0 (Playbook Containment & Injection Stripping):
 * - Deterministic 1-way serializer converting a completed passing Crew DAG into a
 *   valid task-based Auto Run Markdown playbook (`- [ ]` tasks with self-contained context).
 * - Strict `sessionId` (`/^[A-Za-z0-9_-]{1,64}$/`) and slugified filename
 *   (`/^[a-z0-9][a-z0-9._-]{0,80}\.md$/`) validation.
 * - Real-path containment via `realpathThroughAncestor` + `isPathWithin` (with trailing
 *   `path.sep` guard blocking sibling-prefix `/repo-evil` escapes) + symlink walk +
 *   `O_NOFOLLOW` atomic temp-file-and-rename writes.
 * - Strips ALL HTML comments (`<!--[\s\S]*?-->`, looped to defeat nested bypasses, plus
 *   unclosed `<!--`), ALL `maestro:*` / `MAESTRO:*` markers, and ALL raw Markdown image URLs.
 * - Neutralizes embedded `- [ ]` / `- [x]` / `* [ ]` / `+ [ ]` checklist lines inside
 *   untrusted descriptions so hostile board text cannot smuggle extra Auto Run tasks.
 * - Flattens task titles to single lines and stamps `UNTRUSTED REPO SOURCE - REVIEW BEFORE RUNNING`.
 * - Runs `dlp-redactor.ts` across all generated Markdown and ALWAYS returns Draft metadata
 *   (`draftOnly: true, autoRunBlocked: true`, NEVER auto-running).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { canonicalJson } from '../../shared/canonicalJson';
import {
	PLAYBOOK_FILENAME_RE,
	PLAYBOOK_SESSION_ID_RE,
	PLAYBOOK_UNTRUSTED_HEADER,
} from '../../shared/crew/constants';
import {
	stripHtmlTagsLinear,
	stripMarkdownImagesAndDangerousLinksLinear,
} from '../../shared/crew/textSanitize';
import type {
	CrewGraphModel,
	CrewGraphNode,
	CrewPlaybookExportFile,
	CrewPlaybookExportReceipt,
	CrewPlaybookExportRequest,
	CrewTaskSession,
} from '../../shared/crew/types';
import { createKeyedWriteQueue } from '../../shared/keyedWriteQueue';
import { isPathInsideRoot, normalizeRootRelativePath } from '../../shared/pathContainment';
import type { Playbook, PlaybookDocumentEntry } from '../../shared/types';
import { readSessionsStoreFile } from '../stores/sessions-store-file';
import {
	foldPathCase,
	isPathWithin,
	realpathThroughAncestor,
} from '../utils/real-path-containment';
import { getSanitizedProjectCodename, redactCrewText } from './dlp-redactor';
import type { ParsedFlashMobBoard } from './ingestors/board-parser';
import { sanitizeUntrustedText } from './path-safety';

// ---------------------------------------------------------------------------
// Playbook Draft Containment & Atomic Storage Helpers (Floor #9)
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

/** Validate a Maestro session ID for Draft playbook persistence (`/^[A-Za-z0-9_-]{1,64}$/`). */
export function isValidPlaybookSessionId(sessionId: unknown): sessionId is string {
	return typeof sessionId === 'string' && PLAYBOOK_SESSION_ID_RE.test(sessionId);
}

/** Validate a slugified playbook markdown filename (`/^[a-z0-9][a-z0-9._-]{0,80}\.md$/`). */
export function isValidPlaybookFilename(filename: unknown): filename is string {
	return (
		typeof filename === 'string' && PLAYBOOK_FILENAME_RE.test(filename) && !filename.includes('..')
	);
}

/** Deterministically slugify an untrusted string into a safe lowercase path segment. */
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
 * Enforce strict containment using Maestro's canonical `foldPathCase` + `isPathWithin`
 * plus an explicit separator boundary check blocking sibling prefixes (`/repo-evil` vs `/repo`).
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

/** Validate a session ID and resolve `<userDataDir>/playbooks/<sessionId>.json` lexically. */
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

/** Validate a relative document path under an Auto Run folder using canonical `pathContainment`. */
export function resolvePlaybookDocumentPathLexical(
	autoRunFolderPath: string,
	relativeDocPath: string,
	platform: NodeJS.Platform = process.platform
): string {
	if (typeof relativeDocPath !== 'string' || relativeDocPath.length === 0) {
		throw new Error('Invalid playbook document path');
	}
	const rawSegments = relativeDocPath.split(/[\\/]+/).filter((s) => s.length > 0);
	if (rawSegments.length === 0 || rawSegments.some((s) => s === '.' || s === '..')) {
		throw new Error(`Playbook document path contains traversal segment: "${relativeDocPath}"`);
	}
	const normalized = normalizeRootRelativePath(relativeDocPath);
	if (!normalized || !isPathInsideRoot(relativeDocPath)) {
		throw new Error(`Invalid playbook document path: "${relativeDocPath}"`);
	}
	const targetPath = path.join(autoRunFolderPath, ...normalized.split('/'));
	if (!isStrictlyContainedPath(targetPath, autoRunFolderPath, platform)) {
		throw new Error(`Playbook document path escapes Auto Run folder: "${relativeDocPath}"`);
	}
	return targetPath;
}

/**
 * Resolve and validate a Draft playbook target path beneath `baseDir` using canonical
 * `normalizeRootRelativePath`, `realpathThroughAncestor`, `isPathWithin`, and a
 * segment-by-segment `lstatSync` walk rejecting any symlink along the path.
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

	const joinedRel = relativeSegments.join('/');
	if (!normalizeRootRelativePath(joinedRel)) {
		return {
			ok: false,
			errorCode: 'PATH_TRAVERSAL',
			error: `Playbook relative path failed containment normalization: "${joinedRel.slice(0, 64)}"`,
		};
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

/** Read playbooks for a validated `sessionId` from `<userDataDir>/playbooks/<sessionId>.json`. */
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

const playbookSessionWriteQueue = createKeyedWriteQueue();
const activePlaybookSessionLocks = new Map<string, number>();

function sessionQueueKey(userDataDir: string, sessionId: string): string {
	let canonicalFilePath = path.join(path.resolve(userDataDir), 'playbooks', `${sessionId}.json`);
	try {
		canonicalFilePath = realpathThroughAncestor(canonicalFilePath);
	} catch {
		// Fall back to resolved path when realpath is unavailable in unit-test mocks.
	}
	return foldPathCase(canonicalFilePath);
}

/** Serialize read-modify-write playbook mutations for `(userDataDir, sessionId)` via `createKeyedWriteQueue()`. */
export async function withPlaybookSessionLock<T>(
	userDataDir: string,
	sessionId: string,
	operation: () => Promise<T> | T
): Promise<T> {
	if (!isValidPlaybookSessionId(sessionId)) {
		throw new Error(`Invalid playbook sessionId: "${String(sessionId).slice(0, 64)}"`);
	}
	const key = sessionQueueKey(userDataDir, sessionId);
	activePlaybookSessionLocks.set(key, (activePlaybookSessionLocks.get(key) ?? 0) + 1);
	try {
		return await playbookSessionWriteQueue.enqueue(key, async () => operation());
	} finally {
		const remaining = (activePlaybookSessionLocks.get(key) ?? 1) - 1;
		if (remaining <= 0) {
			activePlaybookSessionLocks.delete(key);
		} else {
			activePlaybookSessionLocks.set(key, remaining);
		}
	}
}

/** Atomically read, transform, and rewrite a session's playbook list under `createKeyedWriteQueue()`. */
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

/** Single-append variant for callers that already hold `withPlaybookSessionLock`. */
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

/** Create and persist a Draft `Playbook` record in `<userDataDir>/playbooks/<sessionId>.json`. */
export function createPlaybookRecord(
	userDataDir: string,
	sessionId: string,
	input: CreatePlaybookRecordInput,
	nowMs: number = Date.now()
): Playbook {
	const record = createPlaybookRecordWhileLocked(userDataDir, sessionId, input, nowMs);

	const key = sessionQueueKey(userDataDir, sessionId);
	if ((activePlaybookSessionLocks.get(key) ?? 0) > 0) {
		void withPlaybookSessionLock(userDataDir, sessionId, () => {
			appendPlaybookRecordSync(userDataDir, sessionId, record);
		}).catch(() => {
			// Best-effort post-lock reconciliation; primary atomic write already succeeded.
		});
	}
	return record;
}

/** Async serialized variant of `createPlaybookRecord` via `createKeyedWriteQueue()`. */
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

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ExportCrewDagPlaybookInput extends CrewPlaybookExportRequest {
	task: CrewTaskSession | null;
	graph: CrewGraphModel | null;
	/** Optional parsed FlashMob board for richer slice goals & briefs. */
	board?: ParsedFlashMobBoard | null;
	/** Optional workspace hash that owns `board` so cross-workspace board context is rejected. */
	boardWorkspaceHash?: string | null;
	/** Optional Maestro `userData` directory for registering the Draft Playbook record. */
	userDataDir?: string;
	/** Optional explicit platform override for deterministic cross-OS containment tests. */
	platform?: NodeJS.Platform;
	/** Optional timestamp override for deterministic tests. */
	nowMs?: number;
}

export interface SanitizedPlaybookTextResult {
	text: string;
	strippedMarkersCount: number;
	neutralizedCheckboxesCount: number;
	redactedCount: number;
}

// ---------------------------------------------------------------------------
// Floor #9 Content Sanitization Primitives
// ---------------------------------------------------------------------------

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const STRAY_HTML_COMMENT_MARKER_RE = /<!--|-->/g;
/** Matches any Maestro directive/sentinel token anywhere in untrusted text. */
const MAESTRO_MARKER_RE = /\bmaestro:[a-z0-9_.-]+(?:[^\n]*)?/gi;
/** Matches Markdown task-list checkbox lines (`- [ ]`, `* [x]`, `+ [X]`, indented or not). */
const EMBEDDED_CHECKBOX_LINE_RE = /^(\s*)[-*+]\s+\[[ xX]\](\s*)/;

/**
 * Strictly O(N) scanner for reference-style Markdown images (`![alt][ref]`) so
 * repeated malformed `![` runs cannot trigger quadratic regex backtracking.
 */
function stripMarkdownRefImagesLinear(input: string): { text: string; strippedCount: number } {
	if (!input || input.indexOf('![') === -1 || input.indexOf('][') === -1) {
		return { text: input, strippedCount: 0 };
	}
	const len = input.length;
	const out: string[] = [];
	let i = 0;
	let strippedCount = 0;
	let nextCloseAlt = -1;
	let noMoreCloseAlt = false;
	let nextCloseRef = -1;
	let noMoreCloseRef = false;

	while (i < len) {
		if (
			input.charCodeAt(i) === 33 /* ! */ &&
			i + 1 < len &&
			input.charCodeAt(i + 1) === 91 /* [ */
		) {
			if (!noMoreCloseAlt && nextCloseAlt <= i + 1) {
				nextCloseAlt = input.indexOf(']', i + 2);
				if (nextCloseAlt === -1) noMoreCloseAlt = true;
			}
			if (
				!noMoreCloseAlt &&
				nextCloseAlt + 1 < len &&
				input.charCodeAt(nextCloseAlt + 1) === 91 /* [ */
			) {
				if (!noMoreCloseRef && nextCloseRef <= nextCloseAlt + 1) {
					nextCloseRef = input.indexOf(']', nextCloseAlt + 2);
					if (nextCloseRef === -1) noMoreCloseRef = true;
				}
				if (!noMoreCloseRef) {
					out.push('[image removed]');
					strippedCount += 1;
					i = nextCloseRef + 1;
					continue;
				}
			}
		}
		out.push(input[i]);
		i += 1;
	}
	return { text: out.join(''), strippedCount };
}

/**
 * Strip HTML comments (iteratively to defeat nested `<!<!---->-- ... -->`),
 * all `maestro:*`/`MAESTRO:*` markers, raw Markdown/HTML images, bidi overrides,
 * and secrets via `dlp-redactor.ts`. Optionally neutralizes embedded checklist lines.
 */
export function sanitizePlaybookUntrustedText(
	raw: string,
	options: {
		singleLine?: boolean;
		neutralizeCheckboxes?: boolean;
		maxChars?: number;
	} = {}
): SanitizedPlaybookTextResult {
	if (!raw) {
		return {
			text: '',
			strippedMarkersCount: 0,
			neutralizedCheckboxesCount: 0,
			redactedCount: 0,
		};
	}

	let strippedMarkersCount = 0;
	let neutralizedCheckboxesCount = 0;

	let text = sanitizeUntrustedText(raw, {
		preserveNewlines: !options.singleLine,
	});

	// Iteratively strip all HTML comments so nested comment smuggling cannot survive.
	let prev = '';
	let guard = 0;
	while (text !== prev && guard < 16) {
		prev = text;
		guard += 1;
		text = text.replace(HTML_COMMENT_RE, () => {
			strippedMarkersCount += 1;
			return ' ';
		});
	}

	// Strip any unclosed `<!--` or stray `-->` comment tokens.
	text = text.replace(STRAY_HTML_COMMENT_MARKER_RE, () => {
		strippedMarkersCount += 1;
		return ' ';
	});

	// Strip any remaining bare `maestro:*` / `MAESTRO:*` directives.
	text = text.replace(MAESTRO_MARKER_RE, () => {
		strippedMarkersCount += 1;
		return '[directive removed]';
	});

	// Strip raw Markdown image URLs, reference images, dangerous links, and HTML tags in O(N).
	const mdImagePass = stripMarkdownImagesAndDangerousLinksLinear(text, { mode: 'display' });
	text = mdImagePass.text;
	strippedMarkersCount += mdImagePass.blockedCount;

	const refImagePass = stripMarkdownRefImagesLinear(text);
	text = refImagePass.text;
	strippedMarkersCount += refImagePass.strippedCount;

	const htmlPass = stripHtmlTagsLinear(text);
	text = htmlPass.text;
	strippedMarkersCount += htmlPass.strippedCount;

	if (options.singleLine) {
		// Flatten to single line and strip leading checkbox/heading markers.
		text = text
			.replace(/[\r\n\t]+/g, ' ')
			.replace(/^\s*(?:[-*+]\s+\[[ xX]\]\s*|#+\s*)+/, () => {
				neutralizedCheckboxesCount += 1;
				return '';
			})
			.replace(/\s{2,}/g, ' ')
			.trim();
	} else if (options.neutralizeCheckboxes !== false) {
		const lines = text.split('\n');
		const cleanedLines = lines.map((line) => {
			if (EMBEDDED_CHECKBOX_LINE_RE.test(line)) {
				neutralizedCheckboxesCount += 1;
				return line.replace(EMBEDDED_CHECKBOX_LINE_RE, '$1- (item) ');
			}
			return line;
		});
		text = cleanedLines.join('\n').trim();
	}

	// DLP redaction pass (secrets, PII, home paths, regulated markings).
	const dlp = redactCrewText(text, { preserveNewlines: !options.singleLine });
	let finalText = dlp.text;

	if (
		typeof options.maxChars === 'number' &&
		options.maxChars > 0 &&
		finalText.length > options.maxChars
	) {
		finalText = finalText.slice(0, options.maxChars).trim();
	}

	return {
		text: finalText,
		strippedMarkersCount,
		neutralizedCheckboxesCount,
		redactedCount: dlp.redactionCount,
	};
}

/**
 * Determine whether a Crew task + DAG has completed with all required gates passing.
 */
export function isCrewTaskEligibleForPlaybookExport(
	task: CrewTaskSession,
	graph: CrewGraphModel
): { eligible: boolean; reason?: string } {
	if (task.status !== 'completed') {
		return {
			eligible: false,
			reason: `Crew task "${task.taskId}" has status "${task.status}". Complete all verifier gates before saving as a reusable Playbook.`,
		};
	}

	const allGatesPassed =
		task.boardAuditGates.disjointOwnership === 'pass' &&
		task.boardAuditGates.verified1to4 === 'pass' &&
		task.boardAuditGates.idempotentBoard === 'pass' &&
		graph.boardAuditGates.disjointOwnership === 'pass' &&
		graph.boardAuditGates.verified1to4 === 'pass' &&
		graph.boardAuditGates.idempotentBoard === 'pass';

	if (!allGatesPassed) {
		return {
			eligible: false,
			reason:
				'All required board audit gates (disjointOwnership, verified1to4, idempotentBoard) must pass before saving as a reusable Playbook.',
		};
	}

	const badNode = graph.nodes.find(
		(n) => n.status === 'failed' || n.status === 'blocked' || n.status === 'changes_requested'
	);
	if (badNode) {
		return {
			eligible: false,
			reason: `DAG node "${badNode.displayName}" ended with status "${badNode.status}". Only passing Crew DAGs can be exported.`,
		};
	}

	const nodesOmitted = graph.truncated?.nodesOmitted ?? 0;
	const edgesOmitted = graph.truncated?.edgesOmitted ?? 0;
	if (nodesOmitted > 0 || edgesOmitted > 0) {
		return {
			eligible: false,
			reason: `Crew DAG projection is incomplete (${nodesOmitted} node(s) and ${edgesOmitted} edge(s) omitted). Complete, untruncated Crew DAGs are required before saving as a reusable Playbook.`,
		};
	}

	return { eligible: true };
}

// ---------------------------------------------------------------------------
// Deterministic Wave Serializer
// ---------------------------------------------------------------------------

interface WaveExportPlan {
	waveNumber: number;
	filename: string;
	nodes: CrewGraphNode[];
}

function buildWaveExportPlans(graph: CrewGraphModel): WaveExportPlan[] {
	const actionableNodes = graph.nodes.filter(
		(n) => n.kind !== 'coordinator' && n.kind !== 'monitor'
	);
	const nodesToExport = actionableNodes.length > 0 ? actionableNodes : graph.nodes;

	const byWave = new Map<number, CrewGraphNode[]>();
	for (const node of nodesToExport) {
		const waveNum = Math.max(1, Math.floor(node.waveNumber || node.layer || 1));
		const list = byWave.get(waveNum) ?? [];
		list.push(node);
		byWave.set(waveNum, list);
	}

	const sortedWaves = [...byWave.entries()].sort((a, b) => a[0] - b[0]);
	return sortedWaves.map(([waveNumber, nodes], idx) => {
		const sortedNodes = [...nodes].sort(
			(a, b) => a.laneIndex - b.laneIndex || a.id.localeCompare(b.id)
		);
		const prefix = String(idx + 1).padStart(2, '0');
		const filename = `${prefix}-wave-${waveNumber}.md`;
		return {
			waveNumber,
			filename,
			nodes: sortedNodes,
		};
	});
}

function renderWaveMarkdown(options: {
	playbookName: string;
	task: CrewTaskSession;
	graph: CrewGraphModel;
	wave: WaveExportPlan;
	board?: ParsedFlashMobBoard | null;
	sanitized: boolean;
}): {
	markdown: string;
	taskCount: number;
	strippedMarkersCount: number;
	neutralizedCheckboxesCount: number;
	redactedCount: number;
} {
	let strippedMarkersCount = 0;
	let neutralizedCheckboxesCount = 0;
	let redactedCount = 0;

	const cleanText = (
		raw: string,
		opts: { singleLine?: boolean; neutralizeCheckboxes?: boolean; maxChars?: number } = {}
	): string => {
		const res = sanitizePlaybookUntrustedText(raw, opts);
		strippedMarkersCount += res.strippedMarkersCount;
		neutralizedCheckboxesCount += res.neutralizedCheckboxesCount;
		redactedCount += res.redactedCount;
		return res.text;
	};

	const sanitizedCodename = getSanitizedProjectCodename(options.task.workspaceHash);
	const projectSubstitutions: Array<{ needle: string; replacement: string }> = [];
	if (options.sanitized) {
		const rawWorkspaceLabel = options.task.workspaceLabel?.trim();
		if (rawWorkspaceLabel && rawWorkspaceLabel.length >= 2) {
			projectSubstitutions.push({ needle: rawWorkspaceLabel, replacement: sanitizedCodename });
		}
		const rawTaskTitle = options.task.title?.trim();
		if (rawTaskTitle && rawTaskTitle.length >= 3) {
			projectSubstitutions.push({ needle: rawTaskTitle, replacement: 'Sanitized Crew Effort' });
		}
		const rawSlug = options.board?.slug?.trim();
		if (rawSlug && rawSlug.length >= 3) {
			projectSubstitutions.push({ needle: rawSlug, replacement: sanitizedCodename.toLowerCase() });
		}
		projectSubstitutions.sort((a, b) => b.needle.length - a.needle.length);
	}

	const applySanitizedSubstitutions = (text: string): string => {
		if (!options.sanitized || !text || projectSubstitutions.length === 0) return text;
		let out = text;
		for (const sub of projectSubstitutions) {
			const escaped = sub.needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			const re = new RegExp(escaped, 'gi');
			out = out.replace(re, () => {
				redactedCount += 1;
				return sub.replacement;
			});
		}
		return out;
	};

	const safePlaybookTitle = applySanitizedSubstitutions(
		cleanText(options.playbookName, { singleLine: true, maxChars: 100 })
	);
	const safeTaskTitle = options.sanitized
		? 'Sanitized Crew Effort'
		: cleanText(options.task.title, { singleLine: true, maxChars: 140 });
	const safeWorkspace = options.sanitized
		? sanitizedCodename
		: cleanText(options.task.workspaceLabel, { singleLine: true, maxChars: 80 });

	// Build dependency lookup from graph edges.
	const depsByNode = new Map<string, string[]>();
	for (const edge of options.graph.edges) {
		if (edge.kind === 'depends_on' || edge.kind === 'handoff') {
			const list = depsByNode.get(edge.toNodeId) ?? [];
			if (!list.includes(edge.fromNodeId)) {
				list.push(edge.fromNodeId);
			}
			depsByNode.set(edge.toNodeId, list);
		}
	}

	const lines: string[] = [];
	lines.push(`> **${PLAYBOOK_UNTRUSTED_HEADER}**`);
	lines.push('');
	lines.push(`# ${safePlaybookTitle} - Wave ${options.wave.waveNumber}`);
	lines.push('');
	lines.push('Playbook type: task-based (Draft export from verified Maestro Crew DAG).');
	lines.push('');
	lines.push('## Context');
	lines.push('');
	lines.push(`- Source Effort: ${safeTaskTitle}`);
	lines.push(`- Workspace: ${safeWorkspace}`);
	lines.push(`- Export Mode: Draft Only (Manual review required before running)`);
	lines.push('');
	lines.push('## Tasks');
	lines.push('');

	let taskCount = 0;
	for (let i = 0; i < options.wave.nodes.length; i++) {
		const node = options.wave.nodes[i];
		const taskCode = `W${options.wave.waveNumber}-T${String(i + 1).padStart(2, '0')}`;
		const brief = options.board?.briefs[node.id] ?? null;

		// CodeRabbit I3: In Sanitized Share mode, never reintroduce proprietary project names
		// from raw board goals/posts; preserve rich board context for normal local drafts.
		const rawGoal = options.sanitized
			? `${node.displayName} (${node.role})`
			: brief?.goal || `${node.displayName} (${node.role})`;
		const safeTitle =
			applySanitizedSubstitutions(cleanText(rawGoal, { singleLine: true, maxChars: 140 })) ||
			`Execute ${applySanitizedSubstitutions(cleanText(node.displayName, { singleLine: true, maxChars: 64 }))}`;
		const safePersona = applySanitizedSubstitutions(
			cleanText(node.personaId ?? node.displayName, {
				singleLine: true,
				maxChars: 48,
			})
		);
		const safeRole = applySanitizedSubstitutions(
			cleanText(node.role || node.kind, { singleLine: true, maxChars: 48 })
		);

		lines.push(`- [ ] **${taskCode}: ${safeTitle}**`);
		taskCount += 1;

		lines.push(`  - Persona / Role: \`${safePersona}\` (${safeRole})`);

		const deps = depsByNode.get(node.id) ?? [];
		if (deps.length > 0) {
			const safeDeps = deps
				.map((d) => applySanitizedSubstitutions(cleanText(d, { singleLine: true, maxChars: 64 })))
				.join(', ');
			lines.push(`  - Depends on: ${safeDeps}`);
		}

		const ownedPaths = node.ownedPaths.length > 0 ? node.ownedPaths : (brief?.ownedPaths ?? []);
		if (ownedPaths.length > 0) {
			const safePaths = ownedPaths
				.slice(0, 12)
				.map((p: string, idx: number) =>
					options.sanitized
						? `scope-file-${idx + 1}`
						: cleanText(p, { singleLine: true, maxChars: 120 })
				)
				.filter(Boolean);
			if (safePaths.length > 0) {
				lines.push(`  - Files in scope: ${safePaths.map((p: string) => `\`${p}\``).join(', ')}`);
			}
		}

		if (brief?.mustNotTouchPaths && brief.mustNotTouchPaths.length > 0) {
			const safeExcluded = brief.mustNotTouchPaths
				.slice(0, 8)
				.map((p: string, idx: number) =>
					options.sanitized
						? `excluded-file-${idx + 1}`
						: cleanText(p, { singleLine: true, maxChars: 120 })
				)
				.filter(Boolean);
			if (safeExcluded.length > 0) {
				lines.push(
					`  - Files out of scope: ${safeExcluded.map((p: string) => `\`${p}\``).join(', ')}`
				);
			}
		}

		if (!options.sanitized) {
			const matchingBriefPost = options.board?.posts.find(
				(post) => post.to === node.id || post.from === node.id
			);
			if (matchingBriefPost?.body) {
				const safeBody = cleanText(matchingBriefPost.body, {
					singleLine: false,
					neutralizeCheckboxes: true,
					maxChars: 500,
				});
				if (safeBody) {
					const indented = safeBody
						.split('\n')
						.map((l, idx) => (idx === 0 ? `  - Context notes: ${l}` : `    ${l}`))
						.join('\n');
					lines.push(indented);
				}
			}
		}

		if (node.checksHandles.length > 0) {
			const safeChecks = node.checksHandles
				.map((h) => applySanitizedSubstitutions(cleanText(h, { singleLine: true, maxChars: 48 })))
				.filter(Boolean)
				.join(', ');
			if (safeChecks) {
				lines.push(`  - Verifies: ${safeChecks}`);
			}
		}

		lines.push('  - Verification: Run targeted unit tests and lint checks before checking off.');
		lines.push('');
	}

	// Final defense-in-depth pass to guarantee zero HTML comments, zero maestro:* markers, and DLP clean.
	const rawDoc = lines.join('\n').trim() + '\n';
	const dlpDoc = redactCrewText(rawDoc, { preserveNewlines: true });
	redactedCount += dlpDoc.redactionCount;

	return {
		markdown: dlpDoc.text,
		taskCount,
		strippedMarkersCount,
		neutralizedCheckboxesCount,
		redactedCount,
	};
}

const PLAYBOOK_CONTENT_CHANGED_ERROR =
	'Playbook content changed since preview. Please preview again before saving.';

/**
 * Compute a deterministic SHA-256 hex fingerprint over the exact playbook metadata
 * and document bytes that are previewed and written to disk.
 */
function computePlaybookContentFingerprint(payload: {
	playbookName: string;
	sanitized: boolean;
	prompt: string;
	documents: ReadonlyArray<{ relativePath: string; markdownContent: string }>;
}): string {
	const canonical = canonicalJson({
		playbookName: payload.playbookName,
		sanitized: payload.sanitized,
		prompt: payload.prompt,
		documents: payload.documents.map((doc) => ({
			relativePath: doc.relativePath,
			markdownContent: doc.markdownContent,
		})),
	});
	return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Main Exporter
// ---------------------------------------------------------------------------

interface PendingPlaybookRegistration {
	userDataDir: string;
	sessionId: string;
	name: string;
	documents: Array<{ filename: string; resetOnCompletion: boolean }>;
	nowMs: number;
}

interface PreparedPlaybookExport {
	receipt: CrewPlaybookExportReceipt;
	pendingRegistration: PendingPlaybookRegistration | null;
	makeFailure: (
		errorCode: NonNullable<CrewPlaybookExportReceipt['errorCode']>,
		error: string,
		writtenFiles?: CrewPlaybookExportFile[]
	) => CrewPlaybookExportReceipt;
}

function collectDocumentsContainedInSessionRoot(
	writtenEntries: ReadonlyArray<{ file: CrewPlaybookExportFile; realTarget: string }>,
	sessionAutoRunRoot: string,
	platform?: NodeJS.Platform
): Array<{ filename: string; resetOnCompletion: boolean }> {
	let realSessionRoot: string;
	try {
		realSessionRoot = realpathThroughAncestor(path.resolve(sessionAutoRunRoot));
	} catch {
		return [];
	}

	const registered: Array<{ filename: string; resetOnCompletion: boolean }> = [];
	for (const entry of writtenEntries) {
		if (!isStrictlyContainedPath(entry.realTarget, realSessionRoot, platform)) {
			continue;
		}
		const relFromRoot = path.relative(realSessionRoot, entry.realTarget).split(path.sep).join('/');
		if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
			continue;
		}
		const segments = relFromRoot.split('/').filter((s) => s.length > 0);
		if (segments.length === 0) {
			continue;
		}
		const rootCheck = resolveSafePlaybookPath(sessionAutoRunRoot, segments, {
			platform,
			validateLeafFilename: true,
		});
		if (!rootCheck.ok) {
			continue;
		}
		registered.push({
			filename: relFromRoot.replace(/\.md$/, ''),
			resetOnCompletion: false,
		});
	}
	return registered;
}

function collectOccupiedPlaybookFolderSlugs(options: {
	userDataDir?: string | null;
	sessionId?: string | null;
	targetFolder?: string | null;
	platform?: NodeJS.Platform;
}): Set<string> {
	const occupied = new Set<string>();
	const platform = options.platform ?? process.platform;
	const markSlug = (raw: string): void => {
		const trimmed = raw.trim();
		if (trimmed) {
			occupied.add(foldPathCase(trimmed, platform));
		}
	};

	if (options.userDataDir && options.sessionId && isValidPlaybookSessionId(options.sessionId)) {
		try {
			const existingPlaybooks = readPlaybooksForSession(options.userDataDir, options.sessionId);
			for (const pb of existingPlaybooks) {
				if (!Array.isArray(pb.documents)) continue;
				for (const doc of pb.documents) {
					const rel = typeof doc?.filename === 'string' ? doc.filename.replace(/\\/g, '/') : '';
					const parts = rel.split('/').filter(Boolean);
					if (parts.length >= 2) {
						markSlug(parts[0]);
						markSlug(parts[parts.length - 2]);
					}
				}
			}
		} catch {
			// Best-effort read; fall back to filesystem scan below
		}
	}

	if (options.targetFolder) {
		try {
			const resolvedRoot = realpathThroughAncestor(path.resolve(options.targetFolder));
			if (fs.existsSync(resolvedRoot) && fs.statSync(resolvedRoot).isDirectory()) {
				for (const entry of fs.readdirSync(resolvedRoot, { withFileTypes: true })) {
					// Never route around a planted symlink; let Floor #9 containment reject it.
					if (entry.isSymbolicLink()) continue;
					markSlug(entry.name);
				}
			}
		} catch {
			// Target directory may not exist yet
		}
	}

	return occupied;
}

function resolveUniquePlaybookFolderSlug(
	baseFolderSlug: string,
	options: {
		userDataDir?: string | null;
		sessionId?: string | null;
		targetFolder?: string | null;
		platform?: NodeJS.Platform;
	}
): string {
	const platform = options.platform ?? process.platform;
	const occupied = collectOccupiedPlaybookFolderSlugs(options);
	if (!occupied.has(foldPathCase(baseFolderSlug, platform))) {
		return baseFolderSlug;
	}
	for (let suffixNum = 2; suffixNum <= 999; suffixNum++) {
		const suffix = `-${suffixNum}`;
		const trimmedBase =
			baseFolderSlug.slice(0, Math.max(1, 48 - suffix.length)).replace(/-+$/, '') ||
			'crew-playbook';
		const candidate = `${trimmedBase}${suffix}`;
		if (!occupied.has(foldPathCase(candidate, platform))) {
			return candidate;
		}
	}
	const randSuffix = `-${crypto.randomBytes(3).toString('hex')}`;
	const trimmedBase =
		baseFolderSlug.slice(0, Math.max(1, 48 - randSuffix.length)).replace(/-+$/, '') ||
		'crew-playbook';
	return `${trimmedBase}${randSuffix}`;
}

function prepareAndWritePlaybookExport(input: ExportCrewDagPlaybookInput): PreparedPlaybookExport {
	const nowMs = input.nowMs ?? Date.now();
	const dryRun = input.dryRun === true;
	const sanitized = input.sanitized === true;
	const explicitPlaybookName = input.playbookName?.trim() || '';
	const defaultPlaybookName = sanitized ? 'Crew Draft Playbook' : 'Crew Playbook';
	const rawName =
		explicitPlaybookName ||
		(sanitized ? defaultPlaybookName : (input.task?.title ?? defaultPlaybookName).trim());
	const safeDisplayName =
		sanitizePlaybookUntrustedText(rawName, { singleLine: true, maxChars: 80 }).text ||
		defaultPlaybookName;

	const makeFailure = (
		errorCode: NonNullable<CrewPlaybookExportReceipt['errorCode']>,
		error: string,
		writtenFiles: CrewPlaybookExportFile[] = []
	): CrewPlaybookExportReceipt => ({
		ok: false,
		draftOnly: true,
		autoRunBlocked: true,
		untrustedBanner: PLAYBOOK_UNTRUSTED_HEADER,
		dryRun,
		taskId: input.taskId,
		sessionId: input.sessionId ?? null,
		playbookId: null,
		playbookName: safeDisplayName,
		targetFolder: input.targetFolder ?? input.outputPath ?? null,
		writtenFiles,
		totalTasks: 0,
		strippedMarkersCount: 0,
		neutralizedCheckboxesCount: 0,
		redactedCount: 0,
		generatedAtMs: nowMs,
		errorCode,
		error,
	});

	// 1. Validate sessionId whenever provided (Floor #9 strict regex).
	if (input.sessionId !== undefined && input.sessionId !== null) {
		if (!isValidPlaybookSessionId(input.sessionId)) {
			return {
				receipt: makeFailure(
					'INVALID_SESSION_ID',
					`Invalid sessionId "${String(input.sessionId).slice(0, 64)}": must match /^[A-Za-z0-9_-]{1,64}$/.`
				),
				pendingRegistration: null,
				makeFailure,
			};
		}
	}

	// 2. Verify task & DAG exist and passed all required gates.
	if (!input.task || !input.graph) {
		return {
			receipt: makeFailure(
				'TASK_NOT_FOUND',
				`Crew task "${input.taskId}" or its DAG was not found.`
			),
			pendingRegistration: null,
			makeFailure,
		};
	}

	const eligibility = isCrewTaskEligibleForPlaybookExport(input.task, input.graph);
	if (!eligibility.eligible) {
		return {
			receipt: makeFailure('TASK_NOT_PASSING', eligibility.reason ?? 'Crew task has not passed.'),
			pendingRegistration: null,
			makeFailure,
		};
	}

	// Enforce strict workspace & slug scoping on optional board context so cross-workspace
	// boards sharing a slug cannot leak goals or context notes into this export.
	const boardWsHash =
		input.boardWorkspaceHash ??
		(input.board as { workspaceHash?: string } | null | undefined)?.workspaceHash ??
		null;
	const boardMatchesTask =
		Boolean(input.board) &&
		(!input.task.flashmobSlug || input.board!.slug === input.task.flashmobSlug) &&
		(!boardWsHash || !input.task.workspaceHash || boardWsHash === input.task.workspaceHash);
	const scopedBoard = boardMatchesTask ? input.board : null;

	// Resolve target folder & session Auto Run document root BEFORE choosing the folderSlug so
	// both preview (`dryRun: true`) and confirm (`dryRun: false`) reserve the same unique wave directory
	// and never overwrite markdown files referenced by an earlier saved Draft Playbook.
	let targetFolder = input.targetFolder?.trim() || null;
	const outputPath = input.outputPath?.trim() || null;
	let sessionAutoRunRoot: string | null = null;
	let hasSessionRecord = false;
	if (input.sessionId && input.userDataDir) {
		try {
			const store = readSessionsStoreFile(input.userDataDir);
			const matchedSession = store.sessions.find((s) => s.id === input.sessionId);
			if (matchedSession) {
				hasSessionRecord = true;
				sessionAutoRunRoot = matchedSession.autoRunFolderPath?.trim() || null;
			}
		} catch {
			// Fall through to missing-destination or explicit-targetFolder handling below.
		}
	}

	if (!dryRun && !outputPath && !targetFolder && sessionAutoRunRoot) {
		targetFolder = sessionAutoRunRoot;
	}

	// 3. Build deterministic wave files under a unique folder slug and validate every filename strictly.
	const baseFolderSlug = slugifyPlaybookSegment(safeDisplayName, 'crew-playbook', 48);
	const folderSlug = outputPath
		? baseFolderSlug
		: resolveUniquePlaybookFolderSlug(baseFolderSlug, {
				userDataDir: input.userDataDir,
				sessionId: input.sessionId,
				targetFolder: targetFolder ?? sessionAutoRunRoot,
				platform: input.platform,
			});
	const wavePlans = buildWaveExportPlans(input.graph);

	const renderedFiles: CrewPlaybookExportFile[] = [];
	let totalTasks = 0;
	let totalStripped = 0;
	let totalNeutralized = 0;
	let totalRedacted = 0;

	for (const wave of wavePlans) {
		if (!isValidPlaybookFilename(wave.filename)) {
			return {
				receipt: makeFailure(
					'INVALID_FILENAME',
					`Generated playbook filename failed Floor #9 validation: "${wave.filename}".`
				),
				pendingRegistration: null,
				makeFailure,
			};
		}
		const rendered = renderWaveMarkdown({
			playbookName: safeDisplayName,
			task: input.task,
			graph: input.graph,
			wave,
			board: scopedBoard,
			sanitized,
		});
		totalTasks += rendered.taskCount;
		totalStripped += rendered.strippedMarkersCount;
		totalNeutralized += rendered.neutralizedCheckboxesCount;
		totalRedacted += rendered.redactedCount;
		renderedFiles.push({
			filename: wave.filename,
			relativePath: `${folderSlug}/${wave.filename}`,
			taskCount: rendered.taskCount,
			strippedMarkersCount: rendered.strippedMarkersCount,
			neutralizedCheckboxesCount: rendered.neutralizedCheckboxesCount,
			previewMarkdown: rendered.markdown,
		});
	}

	// 4. Validate target containment (even in dryRun when targetFolder/outputPath is provided).
	const expectedContentFingerprint =
		typeof input.expectedContentFingerprint === 'string'
			? input.expectedContentFingerprint.trim()
			: '';

	if (outputPath) {
		const resolvedOut = path.resolve(outputPath);
		const parentDir = path.dirname(resolvedOut);
		const leafName = path.basename(resolvedOut);
		if (!isValidPlaybookFilename(leafName)) {
			return {
				receipt: makeFailure(
					'INVALID_FILENAME',
					`Output playbook filename "${leafName}" must match /^[a-z0-9][a-z0-9._-]{0,80}\\.md$/.`
				),
				pendingRegistration: null,
				makeFailure,
			};
		}
		const combinedMarkdown = renderedFiles.map((f) => f.previewMarkdown).join('\n---\n\n');
		const contentFingerprint = computePlaybookContentFingerprint({
			playbookName: safeDisplayName,
			sanitized,
			prompt: '',
			documents: [{ relativePath: leafName, markdownContent: combinedMarkdown }],
		});
		if (
			!dryRun &&
			expectedContentFingerprint &&
			contentFingerprint !== expectedContentFingerprint
		) {
			return {
				receipt: makeFailure('CONTENT_CHANGED', PLAYBOOK_CONTENT_CHANGED_ERROR),
				pendingRegistration: null,
				makeFailure,
			};
		}
		const check = resolveSafePlaybookPath(parentDir, [leafName], {
			platform: input.platform,
			validateLeafFilename: true,
		});
		if (!check.ok) {
			return {
				receipt: makeFailure(check.errorCode, check.error),
				pendingRegistration: null,
				makeFailure,
			};
		}
		if (!dryRun) {
			const writeRes = writePlaybookFileAtomicNoFollow(parentDir, [leafName], combinedMarkdown, {
				platform: input.platform,
				validateLeafFilename: true,
			});
			if (!writeRes.ok) {
				return {
					receipt: makeFailure(writeRes.errorCode, writeRes.error),
					pendingRegistration: null,
					makeFailure,
				};
			}
		}
		return {
			receipt: {
				ok: true,
				draftOnly: true,
				autoRunBlocked: true,
				untrustedBanner: PLAYBOOK_UNTRUSTED_HEADER,
				dryRun,
				taskId: input.taskId,
				sessionId: input.sessionId ?? null,
				playbookId: null,
				playbookName: safeDisplayName,
				targetFolder: parentDir,
				writtenFiles: [
					{
						filename: leafName,
						relativePath: leafName,
						taskCount: totalTasks,
						strippedMarkersCount: totalStripped,
						neutralizedCheckboxesCount: totalNeutralized,
						previewMarkdown: combinedMarkdown,
					},
				],
				totalTasks,
				strippedMarkersCount: totalStripped,
				neutralizedCheckboxesCount: totalNeutralized,
				redactedCount: totalRedacted,
				contentFingerprint,
				generatedAtMs: nowMs,
			},
			pendingRegistration: null,
			makeFailure,
		};
	}

	const contentFingerprint = computePlaybookContentFingerprint({
		playbookName: safeDisplayName,
		sanitized,
		prompt: '',
		documents: renderedFiles.map((f) => ({
			relativePath: f.relativePath,
			markdownContent: f.previewMarkdown,
		})),
	});
	if (!dryRun && expectedContentFingerprint && contentFingerprint !== expectedContentFingerprint) {
		return {
			receipt: makeFailure('CONTENT_CHANGED', PLAYBOOK_CONTENT_CHANGED_ERROR),
			pendingRegistration: null,
			makeFailure,
		};
	}

	if (!dryRun && !targetFolder) {
		return {
			receipt: makeFailure(
				'IO_ERROR',
				'Cannot save Draft Playbook without a destination folder or session Auto Run document root.'
			),
			pendingRegistration: null,
			makeFailure,
		};
	}

	const writtenEntries: Array<{ file: CrewPlaybookExportFile; realTarget: string }> = [];
	if (targetFolder) {
		// Preflight every destination path before writing the first file.
		for (const file of renderedFiles) {
			const segments = [folderSlug, file.filename];
			const check = resolveSafePlaybookPath(targetFolder, segments, {
				platform: input.platform,
				validateLeafFilename: true,
			});
			if (!check.ok) {
				return {
					receipt: makeFailure(check.errorCode, check.error),
					pendingRegistration: null,
					makeFailure,
				};
			}
		}
		if (!dryRun) {
			for (const file of renderedFiles) {
				const segments = [folderSlug, file.filename];
				const writeRes = writePlaybookFileAtomicNoFollow(
					targetFolder,
					segments,
					file.previewMarkdown,
					{
						platform: input.platform,
						validateLeafFilename: true,
					}
				);
				if (!writeRes.ok) {
					return {
						receipt: makeFailure(
							writeRes.errorCode,
							writeRes.error,
							writtenEntries.map((entry) => entry.file)
						),
						pendingRegistration: null,
						makeFailure,
					};
				}
				writtenEntries.push({ file, realTarget: writeRes.realTarget });
			}
		}
	}

	// 5. Prepare Draft Playbook registration in `<userDataDir>/playbooks/<sessionId>.json`
	//    ONLY for document entries whose resolved real paths stay strictly under the session's
	//    Auto Run root. Exporting to a folder outside that root returns a file-only result.
	let pendingRegistration: PendingPlaybookRegistration | null = null;
	if (!dryRun && input.sessionId && input.userDataDir && targetFolder) {
		const effectiveRegistrationRoot =
			sessionAutoRunRoot ?? (hasSessionRecord ? null : targetFolder);
		if (effectiveRegistrationRoot) {
			const registeredDocuments = collectDocumentsContainedInSessionRoot(
				writtenEntries,
				effectiveRegistrationRoot,
				input.platform
			);
			if (registeredDocuments.length > 0) {
				pendingRegistration = {
					userDataDir: input.userDataDir,
					sessionId: input.sessionId,
					name: safeDisplayName,
					documents: registeredDocuments,
					nowMs,
				};
			}
		}
	}

	return {
		receipt: {
			ok: true,
			draftOnly: true,
			autoRunBlocked: true,
			untrustedBanner: PLAYBOOK_UNTRUSTED_HEADER,
			dryRun,
			taskId: input.taskId,
			sessionId: input.sessionId ?? null,
			playbookId: null,
			playbookName: safeDisplayName,
			targetFolder,
			writtenFiles: renderedFiles,
			totalTasks,
			strippedMarkersCount: totalStripped,
			neutralizedCheckboxesCount: totalNeutralized,
			redactedCount: totalRedacted,
			contentFingerprint,
			generatedAtMs: nowMs,
		},
		pendingRegistration,
		makeFailure,
	};
}

/**
 * Deterministically export a completed passing Crew DAG to a Draft Auto Run Playbook.
 *
 * - Validates `sessionId` and slugified `.md` filenames strictly under Floor #9.
 * - Enforces `realpathThroughAncestor` + `isPathWithin` (with trailing `path.sep`) +
 *   `O_NOFOLLOW` atomic writes when `dryRun` is false.
 * - Always returns `draftOnly: true, autoRunBlocked: true` and NEVER launches Auto Run.
 */
export function exportCrewDagAsPlaybook(
	input: ExportCrewDagPlaybookInput
): CrewPlaybookExportReceipt {
	const prepared = prepareAndWritePlaybookExport(input);
	if (!prepared.receipt.ok || !prepared.pendingRegistration) {
		return prepared.receipt;
	}

	try {
		const record = createPlaybookRecord(
			prepared.pendingRegistration.userDataDir,
			prepared.pendingRegistration.sessionId,
			{
				name: prepared.pendingRegistration.name,
				documents: prepared.pendingRegistration.documents,
				loopEnabled: false,
				maxLoops: null,
				prompt: '',
				taskSelectionMode: 'task',
			},
			prepared.pendingRegistration.nowMs
		);
		return {
			...prepared.receipt,
			playbookId: record.id,
		};
	} catch (err) {
		return prepared.makeFailure(
			'IO_ERROR',
			err instanceof Error ? err.message : 'Failed to register Draft playbook record',
			prepared.receipt.writtenFiles
		);
	}
}

/**
 * Async serialized variant of `exportCrewDagAsPlaybook` that awaits `createPlaybookRecordAsync`
 * under the per-session metadata lock before returning the export receipt.
 */
export async function exportCrewDagAsPlaybookAsync(
	input: ExportCrewDagPlaybookInput
): Promise<CrewPlaybookExportReceipt> {
	const dryRun = input.dryRun === true;
	const hasOutputPath = Boolean(input.outputPath?.trim());
	if (
		!dryRun &&
		!hasOutputPath &&
		input.sessionId &&
		input.userDataDir &&
		isValidPlaybookSessionId(input.sessionId)
	) {
		return withPlaybookSessionLock(input.userDataDir, input.sessionId, () => {
			const prepared = prepareAndWritePlaybookExport(input);
			if (!prepared.receipt.ok || !prepared.pendingRegistration) {
				return prepared.receipt;
			}
			try {
				const record = createPlaybookRecordWhileLocked(
					prepared.pendingRegistration.userDataDir,
					prepared.pendingRegistration.sessionId,
					{
						name: prepared.pendingRegistration.name,
						documents: prepared.pendingRegistration.documents,
						loopEnabled: false,
						maxLoops: null,
						prompt: '',
						taskSelectionMode: 'task',
					},
					prepared.pendingRegistration.nowMs
				);
				return {
					...prepared.receipt,
					playbookId: record.id,
				};
			} catch (err) {
				return prepared.makeFailure(
					'IO_ERROR',
					err instanceof Error ? err.message : 'Failed to register Draft playbook record',
					prepared.receipt.writtenFiles
				);
			}
		});
	}

	const prepared = prepareAndWritePlaybookExport(input);
	if (!prepared.receipt.ok || !prepared.pendingRegistration) {
		return prepared.receipt;
	}

	try {
		const record = await createPlaybookRecordAsync(
			prepared.pendingRegistration.userDataDir,
			prepared.pendingRegistration.sessionId,
			{
				name: prepared.pendingRegistration.name,
				documents: prepared.pendingRegistration.documents,
				loopEnabled: false,
				maxLoops: null,
				prompt: '',
				taskSelectionMode: 'task',
			},
			prepared.pendingRegistration.nowMs
		);
		return {
			...prepared.receipt,
			playbookId: record.id,
		};
	} catch (err) {
		return prepared.makeFailure(
			'IO_ERROR',
			err instanceof Error ? err.message : 'Failed to register Draft playbook record',
			prepared.receipt.writtenFiles
		);
	}
}
