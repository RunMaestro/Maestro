import { parseNativeLines } from '../../shared/maestro-lib/translation/native-records';
import { extractTextFromContent as extractTranscriptText } from '../../shared/claudeTranscriptMessages';
/**
 * Codex CLI Session Storage Implementation
 *
 * This module implements the AgentSessionStorage interface for OpenAI Codex CLI.
 * Codex stores sessions as JSONL files in ~/.codex/sessions/YYYY/MM/DD/
 *
 * File structure:
 * - Each session is a .jsonl file named rollout-<timestamp>-<uuid>.jsonl
 * - First line contains session metadata (id, timestamp, git info)
 * - Subsequent lines contain message entries
 *
 * Session format (from Codex --json output):
 * ```json
 * // First line: session metadata
 * {"id":"uuid","timestamp":"ISO8601","git":{"commit_hash":"...","branch":"main","repository_url":"..."}}
 *
 * // Subsequent lines: conversation messages
 * {"type":"message","role":"user","content":[{"type":"input_text","text":"..."}]}
 * {"type":"message","role":"assistant","content":[...]}
 * ```
 */

import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import type Store from 'electron-store';
import type { ClaudeSessionOriginsData } from '../stores/types';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { isExpectedSessionReadError } from '../utils/session-read-errors';
import type {
	AgentSessionInfo,
	SessionMessagesResult,
	SessionReadOptions,
	SessionMessage,
} from '../agents';
import type { DeleteMessagePairResult } from '../agents';
import { MESSAGE_NOT_IN_TRANSCRIPT } from '../agents/session-storage';
import type { SessionListObserver, SkippedSessionFile } from '../agents/session-storage';
import type { ToolType, SshRemoteConfig } from '../../shared/types';
import {
	BaseSessionStorage,
	MessagePageCollector,
	isPathUnderProject,
	type SearchableMessage,
} from './base-session-storage';
import { createStorageFs } from './storage-fs';
import { fileFingerprint, getSessionInfoCache, type SessionFileRef } from './session-info-cache';
import { listFilesWithStatsRemote, readFileFirstLineRemote } from '../utils/remote-fs';
import {
	isZstdTranscript,
	readFirstJsonlLine,
	readTranscriptText,
	transcriptFileStem,
	uniqueTranscriptFiles,
} from '../utils/jsonl-stream';
import {
	LOCAL_SESSION_READ_CONCURRENCY,
	REMOTE_SESSION_READ_CONCURRENCY,
	mapWithConcurrency,
} from '../utils/concurrency';
import { forEachLocalTranscriptLine, readRemoteTranscript } from './transcript-read';
import { runTranscriptParse } from '../transcript-parse/transcript-parse-pool';
import {
	codexSessionInfoFold,
	extractTextFromContent,
	type CodexMessageContent,
	type CodexSessionMetadata,
} from '../transcript-parse/codex-session-info';

const LOG_CONTEXT = '[CodexSessionStorage]';
const MAX_SESSION_FILE_SIZE = 100 * 1024 * 1024; // 100 MB
const MAX_SESSION_FILE_PATH_CACHE = 512;
const FALLBACK_HEADER_LINE_MAX_BYTES = 64 * 1024; // 64 KB
/** Cap on remembered remote rollout headers (one short id string each). */
const MAX_REMOTE_HEADER_ID_MEMO = 20_000;
const REMOTE_ROLLOUT_PATH_PATTERN = /^\d{4}\/\d{2}\/\d{2}\/[^/]+\.jsonl$/;

/** Remote rollout as `findAllRemoteSessionFilesWithStats` lists it. */
interface RemoteRolloutFile {
	filePath: string;
	filename: string;
	size: number;
	mtimeMs: number;
}

/** Session id a rollout's first line declares, or null when it declares none. */
function parseHeaderSessionId(firstLine: string | null | undefined): string | null {
	if (!firstLine) return null;
	try {
		const metadata = JSON.parse(firstLine) as CodexSessionMetadata | null;
		const id = metadata?.payload?.id || metadata?.id;
		return typeof id === 'string' && id ? id : null;
	} catch {
		return null;
	}
}

/** Whether a rollout's first line parses as JSON at all (a header naming no session still does). */
function isJsonText(line: string): boolean {
	try {
		JSON.parse(line);
		return true;
	} catch {
		return false;
	}
}

/**
 * Get Codex sessions base directory (platform-specific)
 * - Linux/macOS: ~/.codex/sessions
 * - Windows: %USERPROFILE%\.codex\sessions (Codex uses dotfile convention on all platforms)
 */
function getCodexSessionsDir(accountDir?: string): string {
	return path.join(accountDir || path.join(os.homedir(), '.codex'), 'sessions');
}

/**
 * Tool use entry shape used when building SessionMessage.toolUse arrays.
 * Provides type safety for the tool call / tool output merge logic.
 */
interface CodexToolUseEntry {
	tool?: string;
	name?: string;
	args?: unknown;
	state: {
		status: string;
		input?: unknown;
		output?: string;
	};
}

/**
 * Extract the session ID (UUID) from a Codex session filename
 * Format: rollout-TIMESTAMP-UUID.jsonl, or rollout-TIMESTAMP-UUID.jsonl.zst once
 * Codex compressed it (the same session, so the same ID).
 */
function extractSessionIdFromFilename(filename: string): string | null {
	// Match pattern: rollout-YYYYMMDD_HHMMSS_MMM-UUID.jsonl or similar
	const match = filename.match(/rollout-[\d_]+-([a-f0-9-]+)\.jsonl(?:\.zst)?$/i);
	if (match) {
		return match[1];
	}
	// Fallback: use filename without extension
	return transcriptFileStem(filename) ?? filename;
}

/**
 * How far into a rollout its `session_meta` line is looked for.
 */
const ROLLOUT_HEADER_MAX_BYTES = 1024 * 1024;

/** The working directory a rollout's first line (`session_meta`) names, if it can be read. */
async function readRolloutCwd(filePath: string): Promise<string | undefined> {
	try {
		const firstLine = await readFirstJsonlLine(filePath, { maxBytes: ROLLOUT_HEADER_MAX_BYTES });
		if (!firstLine) return undefined;
		const metadata = JSON.parse(firstLine) as { payload?: { cwd?: unknown }; cwd?: unknown };
		const cwd = metadata?.payload?.cwd ?? metadata?.cwd;
		return typeof cwd === 'string' && cwd ? cwd : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The oversized rollouts that belong to `projectPath`. One whose working directory could not be
 * read may belong to any project, so it counts against every one.
 */
function skippedForProject(
	oversized: ReadonlyArray<{ file: SkippedSessionFile; cwd: string | undefined }>,
	projectPath: string
): SkippedSessionFile[] {
	return oversized
		.filter(({ cwd }) => cwd === undefined || isPathUnderProject(cwd, projectPath))
		.map(({ file }) => file);
}

/**
 * Parse a Codex session file and extract metadata (local filesystem).
 *
 * Read and parsed on the transcript parse worker pool, streamed: a rollout can
 * run to hundreds of MB, and an Auto Run grows it on every task, so reading it
 * whole here put several hundred MB of garbage on the main heap per reparse
 * (#2084). See `codex-session-info.ts`.
 */
async function parseSessionFile(
	filePath: string,
	sessionId: string,
	stats: { size: number; mtimeMs: number },
	/** Called when the file is there but could not be read (never for an oversized or empty one). */
	onUnreadable?: () => void
): Promise<AgentSessionInfo | null> {
	try {
		if (stats.size > MAX_SESSION_FILE_SIZE) {
			logger.warn('Skipping oversized Codex session file', LOG_CONTEXT, {
				filePath,
				size: stats.size,
			});
			return null;
		}

		return await runTranscriptParse({
			kind: 'codex-session-info',
			filePath,
			sessionId,
			sizeBytes: stats.size,
			mtimeMs: stats.mtimeMs,
		});
	} catch (error) {
		// Left out of every total from here on: say so, unless the file is simply gone.
		if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') onUnreadable?.();
		// RangeError: Invalid string length occurs when a single line is too large for
		// V8 string allocation. This is expected and not worth reporting to Sentry.
		if (error instanceof RangeError) {
			logger.warn('Codex session file too large to parse', LOG_CONTEXT, { filePath });
			return null;
		}
		// Unreadable or gone: the environment, not a Maestro bug.
		if (isExpectedSessionReadError(error)) {
			logger.warn(`Could not read Codex session file: ${filePath}`, LOG_CONTEXT, error);
			return null;
		}
		logger.error(`Error reading Codex session file: ${filePath}`, LOG_CONTEXT, error);
		captureException(error, { operation: 'codexStorage:readSessionFile', filePath });
		return null;
	}
}

/**
 * Codex CLI Session Storage Implementation
 *
 * Provides access to Codex CLI's local session storage at ~/.codex/sessions/
 */
export class CodexSessionStorage extends BaseSessionStorage {
	readonly agentId: ToolType = 'codex';
	/** Bounded LRU lookup cache from `${sshId|local}\0${accountDir}\0${sessionId}` to rollout file path (filename-encoded IDs only). */
	private readonly sessionFilePathCache = new Map<string, string>();
	/**
	 * Header-declared session id per remote rollout, keyed `${sshId}\0${filePath}`
	 * and stamped with the `size:mtime` it was read at. Without it every
	 * `findSessionFile` miss spawned one ssh per rollout, every call (~21 ssh/s in
	 * a 1.1.5-RC field profile). The stamp keeps the rewrite-in-place guard
	 * `cacheSessionFilePath` documents: a changed file is read again. Holds the
	 * pending read so concurrent lookups share one ssh per file.
	 */
	private readonly remoteHeaderIdMemo = new Map<
		string,
		{ stamp: string; id: Promise<string | null> }
	>();

	constructor(private readonly originsStore?: Store<ClaudeSessionOriginsData>) {
		super();
	}

	private sessionFileCacheKey(
		sessionId: string,
		accountDir?: string,
		sshConfig?: SshRemoteConfig
	): string {
		return `${sshConfig?.id ?? 'local'}\0${accountDir ?? ''}\0${sessionId}`;
	}

	private cacheSessionFilePath(
		sessionId: string,
		filePath: string,
		accountDir?: string,
		sshConfig?: SshRemoteConfig
	): void {
		// Only cache bindings whose sessionId is encoded in the filename itself;
		// legacy header-derived IDs can change if the file is rewritten in place.
		const basename = sshConfig ? path.posix.basename(filePath) : path.basename(filePath);
		if (extractSessionIdFromFilename(basename) !== sessionId) {
			return;
		}
		const key = this.sessionFileCacheKey(sessionId, accountDir, sshConfig);
		this.sessionFilePathCache.delete(key);
		this.sessionFilePathCache.set(key, filePath);
		if (this.sessionFilePathCache.size > MAX_SESSION_FILE_PATH_CACHE) {
			const oldest = this.sessionFilePathCache.keys().next().value;
			if (oldest !== undefined) {
				this.sessionFilePathCache.delete(oldest);
			}
		}
	}

	private async lookupCachedSessionFilePath(
		sessionId: string,
		accountDir?: string,
		sshConfig?: SshRemoteConfig
	): Promise<string | null> {
		const key = this.sessionFileCacheKey(sessionId, accountDir, sshConfig);
		const cached = this.sessionFilePathCache.get(key);
		if (!cached) return null;
		try {
			if (sshConfig) {
				const exists = await createStorageFs(sshConfig).exists(cached);
				if (!exists) {
					this.sessionFilePathCache.delete(key);
					return null;
				}
			} else {
				await fs.access(cached);
			}
			// Refresh LRU position on verified hit
			this.sessionFilePathCache.delete(key);
			this.sessionFilePathCache.set(key, cached);
			return cached;
		} catch {
			this.sessionFilePathCache.delete(key);
			return null;
		}
	}

	/**
	 * The session id a remote rollout's header declares, read at most once per
	 * `(remote, path, size, mtime)`. A failed read is not remembered, so an ssh
	 * hiccup never pins a miss.
	 */
	private remoteHeaderSessionId(
		file: RemoteRolloutFile,
		sshConfig: SshRemoteConfig
	): Promise<string | null> {
		const key = `${sshConfig.id}\0${file.filePath}`;
		const stamp = `${file.size}:${file.mtimeMs}`;
		const memo = this.remoteHeaderIdMemo.get(key);
		if (memo && memo.stamp === stamp) return memo.id;

		const entry = {
			stamp,
			id: readFileFirstLineRemote(file.filePath, sshConfig, FALLBACK_HEADER_LINE_MAX_BYTES).then(
				(result) => {
					if (result.success) return parseHeaderSessionId(result.data);
					if (this.remoteHeaderIdMemo.get(key) === entry) this.remoteHeaderIdMemo.delete(key);
					return null;
				},
				() => {
					if (this.remoteHeaderIdMemo.get(key) === entry) this.remoteHeaderIdMemo.delete(key);
					return null;
				}
			),
		};
		this.remoteHeaderIdMemo.delete(key);
		this.remoteHeaderIdMemo.set(key, entry);
		if (this.remoteHeaderIdMemo.size > MAX_REMOTE_HEADER_ID_MEMO) {
			const oldest = this.remoteHeaderIdMemo.keys().next().value;
			if (oldest !== undefined) this.remoteHeaderIdMemo.delete(oldest);
		}
		return entry.id;
	}

	private attachOriginInfo(
		sessions: AgentSessionInfo[],
		projectPath: string,
		preloadedOrigins?: ClaudeSessionOriginsData['origins']
	): AgentSessionInfo[] {
		if (!this.originsStore) return sessions;
		return BaseSessionStorage.attachOriginsToSessions(
			sessions,
			preloadedOrigins ?? this.originsStore.get('origins', {}),
			projectPath
		);
	}

	/**
	 * Get the Codex sessions directory path for an account (`CODEX_HOME`), or
	 * the default account when `accountDir` is undefined.
	 */
	private getSessionsDir(accountDir?: string): string {
		return getCodexSessionsDir(accountDir);
	}

	/**
	 * Get the Codex sessions directory path (remote via SSH)
	 * On remote Linux hosts, ~ expands to the user's home directory
	 */
	private getRemoteSessionsDir(accountDir?: string): string {
		return path.posix.join(accountDir || '~/.codex', 'sessions');
	}

	/**
	 * Find all session files, organized by YYYY/MM/DD date directories (local or SSH remote).
	 */
	private async findAllSessionFiles(
		accountDir?: string,
		/** Counts folders that exist locally but could not be listed (their rollouts are missed). */
		unreadable?: { dirs: number },
		sshConfig?: SshRemoteConfig
	): Promise<Array<{ filePath: string; filename: string }>> {
		const storageFs = createStorageFs(sshConfig);
		const sessionsDir = storageFs.isRemote
			? this.getRemoteSessionsDir(accountDir)
			: this.getSessionsDir(accountDir);
		const sessionFiles: Array<{ filePath: string; filename: string }> = [];
		const missed = (error: unknown): void => {
			if (unreadable && (error as NodeJS.ErrnoException)?.code !== 'ENOENT') unreadable.dirs++;
		};

		if (!storageFs.isRemote) {
			try {
				await fs.access(sessionsDir);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException)?.code;
				if (code !== 'ENOENT' && code !== 'ENOTDIR') missed(error);
				return [];
			}
		}

		const years = await storageFs.listDir(sessionsDir, missed);
		if (!years) return [];

		for (const yearEntry of years) {
			if (!yearEntry.isDirectory || !/^\d{4}$/.test(yearEntry.name)) continue;
			const yearDir = storageFs.pathJoin(sessionsDir, yearEntry.name);
			const months = await storageFs.listDir(yearDir, missed);
			if (!months) continue;

			for (const monthEntry of months) {
				if (!monthEntry.isDirectory || !/^\d{2}$/.test(monthEntry.name)) continue;
				const monthDir = storageFs.pathJoin(yearDir, monthEntry.name);
				const days = await storageFs.listDir(monthDir, missed);
				if (!days) continue;

				for (const dayEntry of days) {
					if (!dayEntry.isDirectory || !/^\d{2}$/.test(dayEntry.name)) continue;
					const dayDir = storageFs.pathJoin(monthDir, dayEntry.name);
					const files = await storageFs.listDir(dayDir, missed);
					if (!files) continue;

					// Plain rollouts, and locally the ones Codex compressed (`.jsonl.zst`),
					// one per rollout. A remote one is read as text over SSH, so only
					// its plain rollouts are listed.
					const names = files.filter((entry) => !entry.isDirectory).map((entry) => entry.name);
					const rollouts = storageFs.isRemote
						? names.filter((name) => name.endsWith('.jsonl'))
						: uniqueTranscriptFiles(names);
					for (const name of rollouts) {
						sessionFiles.push({ filePath: storageFs.pathJoin(dayDir, name), filename: name });
					}
				}
			}
		}

		return sessionFiles;
	}

	/**
	 * Parse a session file and extract metadata from remote via SSH using the
	 * canonical `codexSessionInfoFold`.
	 */
	private async parseSessionFileRemote(
		filePath: string,
		sessionId: string,
		stats: { size: number; mtimeMs: number },
		sshConfig: SshRemoteConfig
	): Promise<AgentSessionInfo | null> {
		try {
			if (stats.size > MAX_SESSION_FILE_SIZE) {
				logger.warn('Skipping oversized remote Codex session file', LOG_CONTEXT, {
					filePath,
					size: stats.size,
				});
				return null;
			}

			const content = await createStorageFs(sshConfig).readFile(filePath);
			if (!content) {
				logger.error(`Failed to read remote Codex session file: ${filePath}`, LOG_CONTEXT);
				return null;
			}

			const fold = codexSessionInfoFold(sessionId, stats);
			for (const line of content.split('\n')) {
				if (line.trim()) fold.line(line);
			}
			return fold.finish();
		} catch (error) {
			logger.error(`Error reading remote Codex session file: ${filePath}`, LOG_CONTEXT, error);
			captureException(error, { operation: 'codexStorage:readRemoteSessionFile', filePath });
			return null;
		}
	}

	/**
	 * Every local session of one account that has a working directory, newest
	 * first: one walk of its rollouts, served from `SessionInfoCache` where a file
	 * is unchanged. Callers filter by project.
	 */
	private async scanLocalSessions(accountDir?: string): Promise<{
		sessions: AgentSessionInfo[];
		fileCount: number;
		oversized: Array<{ file: SkippedSessionFile; cwd: string | undefined }>;
	}> {
		const sessionsDir = this.getSessionsDir(accountDir);
		const unreadableDirs = { dirs: 0 };
		const allSessionFiles = await this.findAllSessionFiles(accountDir, unreadableDirs);

		const oversized: Array<{ file: SkippedSessionFile; cwd: string | undefined }> = [];
		const refs: SessionFileRef[] = [];
		const fileMetaByKey = new Map<
			string,
			{ filePath: string; filename: string; size: number; mtimeMs: number }
		>();

		await mapWithConcurrency(
			allSessionFiles,
			LOCAL_SESSION_READ_CONCURRENCY,
			async ({ filePath, filename }) => {
				try {
					const fileStat = await fs.stat(filePath);
					if (fileStat.size === 0) return;
					const fileSessionId = extractSessionIdFromFilename(filename);
					if (fileSessionId) {
						this.cacheSessionFilePath(fileSessionId, filePath, accountDir);
					}
					const stats = { size: fileStat.size, mtimeMs: fileStat.mtimeMs };
					if (stats.size > MAX_SESSION_FILE_SIZE) {
						// Never parsed or served from cache; report against the project its header names.
						oversized.push({
							file: { sizeBytes: stats.size, reason: 'too-large' },
							cwd: await readRolloutCwd(filePath),
						});
						return;
					}
					refs.push({
						key: filePath,
						fingerprint: fileFingerprint(stats.size, stats.mtimeMs),
						sizeBytes: stats.size,
					});
					fileMetaByKey.set(filePath, { filePath, filename, ...stats });
				} catch (error) {
					if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
						oversized.push({ file: { sizeBytes: 0, reason: 'unreadable' }, cwd: undefined });
					}
					if (isExpectedSessionReadError(error)) {
						logger.warn(`Could not stat Codex session file: ${filename}`, LOG_CONTEXT, error);
						return;
					}
					logger.error(`Error stating Codex session file: ${filename}`, LOG_CONTEXT, error);
					captureException(error, { operation: 'codexStorage:statSessionFile', filename });
				}
			}
		);

		const resolved = await getSessionInfoCache('codex').resolve(
			sessionsDir,
			refs,
			async (ref) => {
				const meta = fileMetaByKey.get(ref.key);
				if (!meta) return null;
				const sessionId = extractSessionIdFromFilename(meta.filename) || meta.filename;
				let unreadableFile = false;
				const session = await parseSessionFile(
					meta.filePath,
					sessionId,
					{ size: meta.size, mtimeMs: meta.mtimeMs },
					() => {
						unreadableFile = true;
					}
				);
				if (unreadableFile) {
					oversized.push({
						file: { sizeBytes: meta.size, reason: 'unreadable' },
						cwd: await readRolloutCwd(meta.filePath),
					});
				}
				return session;
			},
			// A walk that could not list a folder did not see its rollouts: keep their entries.
			{ prune: unreadableDirs.dirs === 0 && oversized.length === 0 }
		);

		const sessions = BaseSessionStorage.sortSessionsByModifiedDesc(
			resolved.filter((session) => Boolean(session.projectPath))
		);

		// A date folder that could not be listed may hold rollouts of any project.
		for (let i = 0; i < unreadableDirs.dirs; i++) {
			oversized.push({ file: { sizeBytes: 0, reason: 'unreadable' }, cwd: undefined });
		}
		return { sessions, fileCount: allSessionFiles.length, oversized };
	}

	/**
	 * The local sessions of several projects of one account, from ONE walk of
	 * its rollouts.
	 */
	async listSessionsForProjects(
		projectPaths: readonly string[],
		accountDir?: string,
		observer?: { onSkippedFile?(projectPath: string, file: SkippedSessionFile): void }
	): Promise<Map<string, AgentSessionInfo[]>> {
		const { sessions: all, oversized } = await this.scanLocalSessions(accountDir);
		const preloadedOrigins = this.originsStore ? this.originsStore.get('origins', {}) : undefined;
		const byProject = new Map<string, AgentSessionInfo[]>();
		for (const projectPath of projectPaths) {
			for (const skipped of skippedForProject(oversized, projectPath)) {
				observer?.onSkippedFile?.(projectPath, skipped);
			}
			const sessions = all.filter(
				(session) => session.projectPath && isPathUnderProject(session.projectPath, projectPath)
			);
			byProject.set(projectPath, this.attachOriginInfo(sessions, projectPath, preloadedOrigins));
		}
		return byProject;
	}

	/**
	 * List sessions for a project.
	 */
	async listSessions(
		projectPath: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string,
		observer?: SessionListObserver
	): Promise<AgentSessionInfo[]> {
		if (sshConfig) {
			return this.listSessionsRemote(projectPath, sshConfig, accountDir);
		}
		const { sessions: all, fileCount, oversized } = await this.scanLocalSessions(accountDir);
		for (const skipped of skippedForProject(oversized, projectPath)) {
			observer?.onSkippedFile?.(skipped);
		}
		const sessions = all.filter(
			(session) => session.projectPath && isPathUnderProject(session.projectPath, projectPath)
		);

		if (fileCount === 0) {
			logger.info(`No Codex sessions found`, LOG_CONTEXT);
		} else {
			logger.info(
				`Found ${sessions.length} Codex sessions for project: ${projectPath}`,
				LOG_CONTEXT
			);
		}

		return this.attachOriginInfo(sessions, projectPath);
	}

	/**
	 * Enumerate all remote Codex rollout files and their `(size, mtime)` in ONE
	 * SSH call instead of a 4-level `YYYY/MM/DD` `readDirRemote` tree walk + N
	 * per-file `statRemote` calls.
	 */
	private async findAllRemoteSessionFilesWithStats(
		accountDir: string | undefined,
		sshConfig: SshRemoteConfig
	): Promise<RemoteRolloutFile[]> {
		const sessionsDir = this.getRemoteSessionsDir(accountDir);
		const listed = await listFilesWithStatsRemote(sessionsDir, [], sshConfig);
		if (!listed.success || !listed.data) {
			return [];
		}

		const results: RemoteRolloutFile[] = [];
		for (const entry of listed.data) {
			if (!REMOTE_ROLLOUT_PATH_PATTERN.test(entry.path)) continue;
			const filePath = `${sessionsDir}/${entry.path}`;
			const filename = path.posix.basename(entry.path);
			const fileSessionId = extractSessionIdFromFilename(filename);
			if (fileSessionId) {
				this.cacheSessionFilePath(fileSessionId, filePath, accountDir, sshConfig);
			}
			results.push({
				filePath,
				filename,
				size: entry.size,
				mtimeMs: entry.mtime,
			});
		}
		return results;
	}

	/**
	 * List sessions from remote host via SSH using one `listFilesWithStatsRemote`
	 * enumeration and `SessionInfoCache` so unchanged rollouts are never re-read.
	 */
	private async listSessionsRemote(
		projectPath: string,
		sshConfig: SshRemoteConfig,
		accountDir?: string
	): Promise<AgentSessionInfo[]> {
		const sessionsDir = this.getRemoteSessionsDir(accountDir);
		const scopeKey = `ssh:${sshConfig.id}:${sessionsDir}`;
		const allSessionFiles = await this.findAllRemoteSessionFilesWithStats(accountDir, sshConfig);

		if (allSessionFiles.length === 0) {
			await getSessionInfoCache('codex').resolve(scopeKey, [], async () => null, { prune: true });
			logger.info(`No Codex sessions found on remote`, LOG_CONTEXT);
			return [];
		}

		const refs: SessionFileRef[] = [];
		const fileMetaByKey = new Map<
			string,
			{ filePath: string; filename: string; size: number; mtimeMs: number }
		>();
		for (const file of allSessionFiles) {
			if (file.size === 0) continue;
			if (file.size > MAX_SESSION_FILE_SIZE) {
				logger.warn('Skipping oversized remote Codex session file', LOG_CONTEXT, {
					filePath: file.filePath,
					size: file.size,
				});
				continue;
			}
			refs.push({
				key: file.filePath,
				fingerprint: fileFingerprint(file.size, file.mtimeMs),
				sizeBytes: file.size,
			});
			fileMetaByKey.set(file.filePath, file);
		}

		const resolved = await getSessionInfoCache('codex').resolve(
			scopeKey,
			refs,
			async (ref) => {
				const meta = fileMetaByKey.get(ref.key);
				if (!meta) return null;
				const sessionId = extractSessionIdFromFilename(meta.filename) || meta.filename;
				return this.parseSessionFileRemote(
					meta.filePath,
					sessionId,
					{ size: meta.size, mtimeMs: meta.mtimeMs },
					sshConfig
				);
			},
			{ prune: true, concurrency: REMOTE_SESSION_READ_CONCURRENCY }
		);

		const sessions = BaseSessionStorage.sortSessionsByModifiedDesc(
			resolved.filter(
				(session) =>
					Boolean(session.projectPath) && isPathUnderProject(session.projectPath, projectPath)
			)
		);

		logger.info(
			`Found ${sessions.length} Codex sessions for project: ${projectPath} (remote via SSH)`,
			LOG_CONTEXT
		);

		return this.attachOriginInfo(sessions, projectPath);
	}

	async readSessionMessages(
		_projectPath: string,
		sessionId: string,
		options?: SessionReadOptions,
		sshConfig?: SshRemoteConfig
	): Promise<SessionMessagesResult> {
		// Only the requested page is held; see MessagePageCollector.
		const page = new MessagePageCollector(options);
		// A tool's output is merged into its call, the FIRST message carrying that
		// uuid and a toolUse. Positions are tracked so the merge still finds the
		// call when it is in the window, and still knows the call EXISTS (rather
		// than emitting a standalone output) when it is older than the page.
		const toolCallPositions = new Map<string, number>();
		let messageIndex = 0;
		const push = (message: SessionMessage) => {
			const position = page.push(message);
			if (message.toolUse && !toolCallPositions.has(message.uuid)) {
				toolCallPositions.set(message.uuid, position);
			}
			messageIndex++;
		};

		const collect = (line: string) => {
			try {
				const entry = JSON.parse(line);

				// Handle direct message entries
				if (entry.type === 'message' && (entry.role === 'user' || entry.role === 'assistant')) {
					const textContent = extractTextFromContent(entry.content);

					if (textContent) {
						push({
							type: entry.role,
							role: entry.role,
							content: textContent,
							timestamp: entry.timestamp || '',
							uuid: `codex-msg-${messageIndex}`,
						});
					}
				}

				// Handle response_item messages (current Codex format)
				if (entry.type === 'response_item' && entry.payload?.type === 'message') {
					if (entry.payload.role === 'user' || entry.payload.role === 'assistant') {
						const textContent = extractTextFromContent(entry.payload.content);

						if (textContent) {
							push({
								type: entry.payload.role,
								role: entry.payload.role,
								content: textContent,
								timestamp: entry.timestamp || '',
								uuid: entry.payload.id || `codex-msg-${messageIndex}`,
							});
						}
					}
				}

				// Handle response_item function_call / custom_tool_call (current Codex format)
				if (
					entry.type === 'response_item' &&
					(entry.payload?.type === 'function_call' || entry.payload?.type === 'custom_tool_call')
				) {
					let parsedInput: unknown;
					try {
						parsedInput = JSON.parse(entry.payload.arguments || '{}');
					} catch {
						parsedInput = entry.payload.arguments || {};
					}
					const toolInfo: CodexToolUseEntry = {
						tool: entry.payload.name,
						args: entry.payload.arguments,
						state: {
							status: 'running',
							input: parsedInput,
						},
					};
					push({
						type: 'assistant',
						role: 'assistant',
						content: `Tool: ${entry.payload.name}`,
						timestamp: entry.timestamp || '',
						uuid: entry.payload.call_id || `codex-msg-${messageIndex}`,
						toolUse: [toolInfo],
					});
				}

				// Handle response_item function_call_output / custom_tool_call_output (current Codex format)
				// Merge output into the preceding tool call message instead of creating a new message
				if (
					entry.type === 'response_item' &&
					(entry.payload?.type === 'function_call_output' ||
						entry.payload?.type === 'custom_tool_call_output')
				) {
					const callId = entry.payload.call_id;
					const outputText = entry.payload.output || '';
					// Find the matching tool call message by call_id and merge the output
					const matchingPosition = callId ? toolCallPositions.get(callId) : undefined;
					if (matchingPosition !== undefined) {
						page.update(matchingPosition, (matchingMsg) => {
							const toolEntries = matchingMsg.toolUse as CodexToolUseEntry[] | undefined;
							const firstEntry = toolEntries?.[0];
							if (!firstEntry?.state) return matchingMsg;
							// Replace the message immutably with updated tool state
							const updatedEntry: CodexToolUseEntry = {
								...firstEntry,
								state: {
									...firstEntry.state,
									status: 'completed',
									output: outputText,
								},
							};
							return {
								...matchingMsg,
								toolUse: [updatedEntry, ...(toolEntries?.slice(1) || [])],
							};
						});
					} else {
						// A history window can start after the call. Project structured tool
						// output to text before emitting it as standalone message content.
						push({
							type: 'assistant',
							role: 'assistant',
							content: extractTranscriptText(outputText, '\n') || '[Tool result]',
							timestamp: entry.timestamp || '',
							uuid: callId || `codex-msg-${messageIndex}`,
						});
					}
				}

				// Handle item.completed agent_message events (legacy format)
				if (entry.type === 'item.completed' && entry.item?.type === 'agent_message') {
					push({
						type: 'assistant',
						role: 'assistant',
						content: entry.item.text || '',
						timestamp: entry.timestamp || '',
						uuid: entry.item.id || `codex-msg-${messageIndex}`,
					});
				}

				// Handle item.completed tool_call events (legacy format)
				if (entry.type === 'item.completed' && entry.item?.type === 'tool_call') {
					const toolInfo = {
						tool: entry.item.tool,
						args: entry.item.args,
					};
					push({
						type: 'assistant',
						role: 'assistant',
						content: `Tool: ${entry.item.tool}`,
						timestamp: entry.timestamp || '',
						uuid: entry.item.id || `codex-msg-${messageIndex}`,
						toolUse: [toolInfo],
					});
				}

				// Handle item.completed tool_result events (legacy format)
				if (entry.type === 'item.completed' && entry.item?.type === 'tool_result') {
					let resultContent = '';
					if (entry.item.output) {
						// Output may be a byte array that needs decoding
						if (Array.isArray(entry.item.output)) {
							resultContent = Buffer.from(entry.item.output).toString('utf-8');
						} else {
							resultContent = String(entry.item.output);
						}
					}

					push({
						type: 'assistant',
						role: 'assistant',
						content: resultContent || '[Tool result]',
						timestamp: entry.timestamp || '',
						uuid: entry.item.id || `codex-msg-${messageIndex}`,
					});
				}
			} catch {
				// Skip malformed lines
			}
		};

		if (sshConfig) {
			const sessionFilePath = await this.findSessionFile(sessionId, undefined, sshConfig);
			if (!sessionFilePath) {
				logger.warn(`Codex session file not found on remote: ${sessionId}`, LOG_CONTEXT);
				return { messages: [], total: 0, hasMore: false };
			}
			const content = await readRemoteTranscript(sessionFilePath, sshConfig);
			for (const line of (content ?? '').split('\n')) {
				if (line.trim()) collect(line);
			}
			return page.result();
		}

		// Find the session file by sessionId locally
		const sessionFilePath = options?.filePath ?? (await this.findSessionFile(sessionId));

		if (!sessionFilePath) {
			logger.warn(`Codex session file not found: ${sessionId}`, LOG_CONTEXT);
			return { messages: [], total: 0, hasMore: false };
		}

		if (options?.content !== undefined) {
			for (const line of options.content.split('\n')) {
				if (line.trim()) collect(line);
			}
		} else {
			// Streamed, never read whole: a rollout can be hundreds of MB (#1862).
			await forEachLocalTranscriptLine(sessionFilePath, collect);
		}
		return page.result();
	}

	protected async getSearchableMessages(
		sessionId: string,
		_projectPath: string,
		sshConfig?: SshRemoteConfig
	): Promise<SearchableMessage[]> {
		const storageFs = createStorageFs(sshConfig);
		const sessionFilePath = await this.findSessionFile(sessionId, undefined, sshConfig);
		if (!sessionFilePath) return [];
		// A local rollout Codex compressed (`.jsonl.zst`) is read decompressed.
		const content = storageFs.isRemote
			? await storageFs.readFile(sessionFilePath)
			: await readTranscriptText(sessionFilePath).catch(() => null);
		if (!content) return [];

		const searchableMessages: SearchableMessage[] = [];

		for (const { entry } of parseNativeLines(content)) {
			try {
				if (!entry) continue;

				let textContent = '';
				let role: 'user' | 'assistant' | null = null;

				if (entry.type === 'message') {
					role = entry.role;
					textContent = extractTextFromContent(entry.content);
				}

				if (entry.type === 'response_item' && entry.payload?.type === 'message') {
					role = entry.payload.role;
					textContent = extractTextFromContent(entry.payload.content);
				}

				if (entry.type === 'item.completed' && entry.item?.type === 'agent_message') {
					role = 'assistant';
					textContent = entry.item.text || '';
				}

				if (role && (role === 'user' || role === 'assistant') && textContent.trim()) {
					searchableMessages.push({ role, textContent });
				}
			} catch {
				// Skip malformed lines
			}
		}

		return searchableMessages;
	}

	getSessionPath(
		_projectPath: string,
		_sessionId: string,
		_sshConfig?: SshRemoteConfig
	): string | null {
		// Synchronous version - returns null since we need async file search
		return null;
	}

	/**
	 * Find the file path for a session by ID (local or SSH remote).
	 */
	async findSessionFile(
		sessionId: string,
		accountDir?: string,
		sshConfig?: SshRemoteConfig,
		/**
		 * Local only: counts folders that could not be listed and rollouts whose header could not
		 * be read. A null result with a nonzero count is not proof the session is absent.
		 */
		unreadable?: { dirs: number; files: number }
	): Promise<string | null> {
		const cached = await this.lookupCachedSessionFilePath(sessionId, accountDir, sshConfig);
		if (cached) return cached;

		const remoteFiles = sshConfig
			? await this.findAllRemoteSessionFilesWithStats(accountDir, sshConfig)
			: null;
		const allFiles = remoteFiles ?? (await this.findAllSessionFiles(accountDir, unreadable));

		for (const { filePath, filename } of allFiles) {
			const fileSessionId = extractSessionIdFromFilename(filename);
			if (fileSessionId) {
				this.cacheSessionFilePath(fileSessionId, filePath, accountDir, sshConfig);
			}
			if (fileSessionId === sessionId) {
				return filePath;
			}
		}

		// Fallback: only after checking all filename IDs, inspect the first line
		// (capped at 64 KB) for legacy files whose metadata session ID differs
		// from the filename stem. Remote headers come from the memo, so a repeat
		// lookup re-reads only rollouts that changed since the last one.
		if (sshConfig && remoteFiles) {
			for (const file of remoteFiles) {
				if ((await this.remoteHeaderSessionId(file, sshConfig)) === sessionId) {
					return file.filePath;
				}
			}
			return null;
		}
		for (const { filePath } of allFiles) {
			try {
				let overLimit = false;
				const firstLine = await readFirstJsonlLine(filePath, {
					maxBytes: FALLBACK_HEADER_LINE_MAX_BYTES,
					onOverLimit: () => {
						overLimit = true;
					},
				});
				if (parseHeaderSessionId(firstLine) === sessionId) {
					return filePath;
				}
				// An empty rollout, or a JSON header naming no or another session, proves this rollout
				// is not the session. A header past the bound, or one that is not JSON, proves nothing.
				if (unreadable && (overLimit || (firstLine !== null && !isJsonText(firstLine))))
					unreadable.files++;
			} catch (error) {
				// Skip files that can't be read; a caller that asked is told one was skipped.
				if (unreadable && (error as NodeJS.ErrnoException)?.code !== 'ENOENT') unreadable.files++;
			}
		}

		return null;
	}

	async deleteMessagePair(
		_projectPath: string,
		sessionId: string,
		userMessageUuid: string,
		fallbackContent?: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): Promise<DeleteMessagePairResult> {
		// Delete operations on remote sessions are not supported
		if (sshConfig) {
			logger.warn('Delete message pair not supported for SSH remote sessions', LOG_CONTEXT);
			return { success: false, error: 'Delete not supported for remote sessions' };
		}
		// The agent's own CODEX_HOME: a rollout copied between two homes keeps its
		// session ID, and the default home would edit the copy the agent never reads.
		const sessionFilePath = await this.findSessionFile(sessionId, accountDir);

		if (!sessionFilePath) {
			logger.warn('Codex session file not found for deletion', LOG_CONTEXT, { sessionId });
			return { success: false, error: 'Session file not found' };
		}

		// Codex compressed this rollout as finished history: it is read, never rewritten.
		if (isZstdTranscript(sessionFilePath)) {
			return {
				success: false,
				error: 'This session is archived (compressed) and cannot be edited',
			};
		}

		try {
			const content = await fs.readFile(sessionFilePath, 'utf-8');
			const lines = content.split('\n').filter((l) => l.trim());

			interface ParsedLine {
				line: string;
				entry: {
					type?: string;
					role?: string;
					content?: CodexMessageContent[];
					payload?: {
						id?: string;
						type?: string;
						role?: string;
						content?: CodexMessageContent[];
						call_id?: string;
						name?: string;
					};
					item?: {
						id?: string;
						type?: string;
						tool?: string;
						tool_call_id?: string;
					};
				} | null;
				remove?: boolean;
			}

			/**
			 * Check if an entry is a user message in either format:
			 * - Legacy: { type: 'message', role: 'user' }
			 * - v0.111.0: { type: 'response_item', payload: { type: 'message', role: 'user' } }
			 */
			function isUserMessage(entry: ParsedLine['entry']): boolean {
				if (!entry) return false;
				if (entry.type === 'message' && entry.role === 'user') return true;
				if (
					entry.type === 'response_item' &&
					entry.payload?.type === 'message' &&
					entry.payload?.role === 'user'
				) {
					return true;
				}
				return false;
			}

			/**
			 * Extract text content from a user message entry (either format)
			 */
			function getUserMessageContent(entry: ParsedLine['entry']): string {
				if (!entry) return '';
				if (entry.type === 'message' && entry.role === 'user' && entry.content) {
					return extractTextFromContent(entry.content);
				}
				if (
					entry.type === 'response_item' &&
					entry.payload?.type === 'message' &&
					entry.payload?.role === 'user' &&
					entry.payload?.content
				) {
					return extractTextFromContent(entry.payload.content);
				}
				return '';
			}

			const parsedLines: ParsedLine[] = [];
			let userMessageIndex = -1;

			// Build a message-index counter that mirrors readSessionMessages logic.
			// readSessionMessages increments messageIndex only for actual displayable messages,
			// so we must do the same here to match UUIDs like "codex-msg-N".
			let messageIndex = 0;

			// Parse all lines and find the target user message
			for (let i = 0; i < lines.length; i++) {
				try {
					const entry = JSON.parse(lines[i]);
					parsedLines.push({ line: lines[i], entry });

					// Match user messages in both legacy and v0.111.0 formats
					if (isUserMessage(entry)) {
						// Check payload.id first (v0.111.0 format uses real IDs)
						if (
							entry.type === 'response_item' &&
							entry.payload?.id &&
							userMessageUuid === entry.payload.id
						) {
							userMessageIndex = parsedLines.length - 1;
						}
						const text = getUserMessageContent(entry);
						if (text) {
							// Fallback: match by sequential message UUID (codex-msg-N)
							if (
								userMessageIndex !== parsedLines.length - 1 &&
								userMessageUuid === `codex-msg-${messageIndex}`
							) {
								userMessageIndex = parsedLines.length - 1;
							}
							messageIndex++;
						}
					}
					// Match by payload.id for non-user v0.111.0 entries (e.g. tool calls referenced by id)
					else if (
						entry.type === 'response_item' &&
						entry.payload?.id &&
						userMessageUuid === entry.payload.id
					) {
						userMessageIndex = parsedLines.length - 1;
					}

					// Count assistant messages to keep messageIndex in sync with readSessionMessages
					if (entry.type === 'message' && entry.role === 'assistant') {
						const text = extractTextFromContent(entry.content);
						if (text) messageIndex++;
					} else if (
						entry.type === 'response_item' &&
						entry.payload?.type === 'message' &&
						entry.payload?.role === 'assistant'
					) {
						const text = extractTextFromContent(entry.payload?.content);
						if (text) messageIndex++;
					} else if (entry.type === 'item.completed' && entry.item?.type === 'agent_message') {
						messageIndex++;
					} else if (entry.type === 'item.completed' && entry.item?.type === 'tool_call') {
						messageIndex++;
					} else if (entry.type === 'item.completed' && entry.item?.type === 'tool_result') {
						messageIndex++;
					} else if (
						entry.type === 'response_item' &&
						(entry.payload?.type === 'function_call' || entry.payload?.type === 'custom_tool_call')
					) {
						messageIndex++;
					}
					// function_call_output / custom_tool_call_output normally merges into a preceding tool call
					// in readSessionMessages. But when no matching call_id is found, readSessionMessages creates
					// a standalone assistant message and increments messageIndex. Mirror that here.
					if (
						entry.type === 'response_item' &&
						(entry.payload?.type === 'function_call_output' ||
							entry.payload?.type === 'custom_tool_call_output')
					) {
						const callId = entry.payload.call_id;
						// Check if any prior parsed line has a matching call_id
						const hasMatchingCall = callId
							? parsedLines.some(
									(p) =>
										p.entry &&
										p.entry.type === 'response_item' &&
										(p.entry.payload?.type === 'function_call' ||
											p.entry.payload?.type === 'custom_tool_call') &&
										p.entry.payload?.call_id === callId
								)
							: false;
						if (!hasMatchingCall) {
							messageIndex++;
						}
					}
				} catch {
					parsedLines.push({ line: lines[i], entry: null });
				}
			}

			// Fallback: try content match if UUID didn't work
			if (userMessageIndex === -1 && fallbackContent) {
				const normalizedFallback = fallbackContent.trim().toLowerCase();

				for (let i = parsedLines.length - 1; i >= 0; i--) {
					const entry = parsedLines[i].entry;
					if (isUserMessage(entry)) {
						const textContent = getUserMessageContent(entry);
						if (textContent.trim().toLowerCase() === normalizedFallback) {
							userMessageIndex = i;
							logger.info('Found Codex message by content match', LOG_CONTEXT, {
								sessionId,
								index: i,
							});
							break;
						}
					}
				}
			}

			if (userMessageIndex === -1) {
				logger.warn('User message not found for deletion in Codex session', LOG_CONTEXT, {
					sessionId,
					userMessageUuid,
					hasFallback: !!fallbackContent,
				});
				return MESSAGE_NOT_IN_TRANSCRIPT;
			}

			// Find the end of the response (next user message) and collect tool_call IDs being deleted
			let endIndex = parsedLines.length;
			const deletedToolCallIds = new Set<string>();
			const deletedCallIds = new Set<string>();

			for (let i = userMessageIndex + 1; i < parsedLines.length; i++) {
				const entry = parsedLines[i].entry;

				// Stop at the next user message (either format)
				if (isUserMessage(entry)) {
					endIndex = i;
					break;
				}

				// Collect tool_call IDs from item.completed events being deleted (legacy)
				if (
					entry?.type === 'item.completed' &&
					entry?.item?.type === 'tool_call' &&
					entry?.item?.id
				) {
					deletedToolCallIds.add(entry.item.id);
				}

				// Collect call_ids from response_item function_call events being deleted (v0.111.0)
				if (
					entry?.type === 'response_item' &&
					(entry?.payload?.type === 'function_call' ||
						entry?.payload?.type === 'custom_tool_call') &&
					entry?.payload?.call_id
				) {
					deletedCallIds.add(entry.payload.call_id);
				}
			}

			// Remove the message pair
			let linesToKeep = [...parsedLines.slice(0, userMessageIndex), ...parsedLines.slice(endIndex)];

			// If we deleted any tool_call blocks, clean up orphaned tool_result/output blocks
			if (deletedToolCallIds.size > 0 || deletedCallIds.size > 0) {
				linesToKeep = linesToKeep.filter((item) => {
					const entry = item.entry;

					// Remove tool_result events that reference deleted tool_call IDs (legacy)
					if (entry?.type === 'item.completed' && entry?.item?.type === 'tool_result') {
						// tool_result items reference tool_call via tool_call_id or the item.id pattern
						const toolCallId = entry.item.tool_call_id || entry.item.id;
						if (toolCallId && deletedToolCallIds.has(toolCallId)) {
							return false;
						}
					}

					// Remove function_call_output events that reference deleted call_ids (v0.111.0)
					if (
						entry?.type === 'response_item' &&
						(entry?.payload?.type === 'function_call_output' ||
							entry?.payload?.type === 'custom_tool_call_output') &&
						entry?.payload?.call_id &&
						deletedCallIds.has(entry.payload.call_id)
					) {
						return false;
					}

					return true;
				});

				const allDeletedIds = [...Array.from(deletedToolCallIds), ...Array.from(deletedCallIds)];
				logger.info('Cleaned up orphaned tool output blocks in Codex session', LOG_CONTEXT, {
					sessionId,
					deletedToolCallIds: allDeletedIds,
				});
			}

			const newContent = linesToKeep.map((p) => p.line).join('\n') + '\n';
			await fs.writeFile(sessionFilePath, newContent, 'utf-8');

			const linesRemoved = parsedLines.length - linesToKeep.length;
			logger.info('Deleted message pair from Codex session', LOG_CONTEXT, {
				sessionId,
				userMessageUuid,
				linesRemoved,
			});

			return { success: true, linesRemoved };
		} catch (error) {
			logger.error('Error deleting message pair from Codex session', LOG_CONTEXT, {
				sessionId,
				error,
			});
			captureException(error, { operation: 'codexStorage:deleteMessagePair', sessionId });
			return { success: false, error: String(error) };
		}
	}
}
