import { parseNativeLines } from '../../shared/maestro-lib/translation/native-records';
/**
 * Claude Code Session Storage Implementation
 *
 * This module implements the AgentSessionStorage interface for Claude Code.
 * Claude Code stores sessions as JSONL files in ~/.claude/projects/<encoded-path>/
 *
 * File structure:
 * - Each session is a .jsonl file named <session-id>.jsonl
 * - Each line is a JSON object with type, timestamp, message, etc.
 * - User and assistant messages contain the actual conversation
 * - Result messages contain token usage and cost information
 */

import path from 'path';
import { isMainThread } from 'node:worker_threads';
import os from 'os';
import fs from 'fs/promises';
import type Store from 'electron-store';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { isExpectedSessionReadError } from '../utils/session-read-errors';
import { encodeClaudeProjectPath } from '../../shared/pathUtils';
import {
	readFileRemote,
	listDirWithStatsRemote,
	writeFileRemote,
	renameRemote,
} from '../utils/remote-fs';
import { removeClaudeMessagePair } from '../../shared/maestro-lib/translation/claude-message-pair';
import {
	LOCAL_SESSION_READ_CONCURRENCY,
	mapWithConcurrency,
	REMOTE_SESSION_READ_CONCURRENCY,
} from '../utils/concurrency';
import { getSessionInfoCache, fileFingerprint, type SessionFileRef } from './session-info-cache';
import { runTranscriptParse } from '../transcript-parse/transcript-parse-pool';
import {
	extractClaudeTextFromContent,
	parseClaudeSessionInfo,
} from '../transcript-parse/transcript-parse-tasks';
import type {
	AgentSessionInfo,
	PaginatedSessionsResult,
	SessionMessagesResult,
	SessionListOptions,
	SessionReadOptions,
	AgentSessionOrigin,
	SessionOriginInfo,
	SessionMessage,
	DeleteMessagePairResult,
} from '../agents';
import type { SubagentDetail, SubagentRecord } from '../../shared/subagents/types';
import { listClaudeSubagents, readClaudeSubagent } from './claude-subagents';
import { MESSAGE_NOT_IN_TRANSCRIPT } from '../agents/session-storage';
import type { SessionListObserver } from '../agents/session-storage';
import type { ToolType, SshRemoteConfig } from '../../shared/types';
import type {
	ClaudeSessionOrigin,
	ClaudeSessionOriginInfo,
	ClaudeSessionOriginsData,
} from '../stores/types';
import { BaseSessionStorage, MessagePageCollector } from './base-session-storage';
import { forEachLocalTranscriptLine, readRemoteTranscript } from './transcript-read';
import { setClaudeSessionOrigin } from './claude-session-origins';
import type { SearchableMessage } from './base-session-storage';
export type { ClaudeSessionOriginsData } from '../stores/types';

/**
 * Origin data structure stored in electron-store
 */
type StoredOriginData = ClaudeSessionOrigin | ClaudeSessionOriginInfo;

const LOG_CONTEXT = '[ClaudeSessionStorage]';
const MAX_SESSION_FILE_SIZE = 100 * 1024 * 1024; // 100 MB

/**
 * Matches the synthetic placeholder text the harness writes alongside an image
 * content block, e.g. "[Image: original 2808x1566, displayed at 2000x1115.
 * Multiply coordinates by 1.40 to map to original image.]". When we recover the
 * real image we drop this text so the restored bubble isn't a duplicate.
 */
const IMAGE_PLACEHOLDER_PATTERN = /^\s*\[Image:[^\]]*to map to original image\.?\]\s*$/;

function isImagePlaceholderText(text: string | undefined): boolean {
	return typeof text === 'string' && IMAGE_PLACEHOLDER_PATTERN.test(text);
}

/**
 * Remove any synthetic `[Image: ...]` placeholder lines from a text blob,
 * returning the trimmed remainder. A message that is nothing but placeholder
 * lines collapses to an empty string so callers can drop it entirely.
 */
function stripImagePlaceholderLines(text: string): string {
	return text
		.split('\n')
		.filter((line) => !isImagePlaceholderText(line))
		.join('\n')
		.trim();
}

/**
 * One transcript line as a displayable message, or null when the line is not a
 * user/assistant turn, has nothing to show, or is malformed.
 */
function parseClaudeTranscriptMessage(line: string): SessionMessage | null {
	try {
		return claudeTranscriptEntryToMessage(JSON.parse(line));
	} catch {
		// Skip malformed lines: invalid JSON, or valid JSON whose shape breaks
		// the conversion (a null content block). One damaged record must not
		// fail the whole read and lock the user out of the conversation.
		return null;
	}
}

function claudeTranscriptEntryToMessage(
	entry: ReturnType<typeof JSON.parse>
): SessionMessage | null {
	if (entry?.type !== 'user' && entry?.type !== 'assistant') return null;

	let msgContent = '';
	let toolUse = undefined;
	let images: string[] | undefined;

	if (entry.message?.content) {
		if (typeof entry.message.content === 'string') {
			msgContent = entry.message.content;
		} else if (Array.isArray(entry.message.content)) {
			const textBlocks = entry.message.content.filter((b: { type?: string }) => b.type === 'text');
			const toolBlocks = entry.message.content.filter(
				(b: { type?: string }) => b.type === 'tool_use'
			);
			const imageBlocks = entry.message.content.filter(
				(b: { type?: string }) => b.type === 'image'
			);

			// Reconstruct base64 data URLs from image content blocks so a
			// resumed tab re-renders the original images instead of falling
			// back to the harness's synthetic `[Image: ...]` placeholder text.
			if (imageBlocks.length > 0) {
				const urls = imageBlocks
					.map((b: { source?: { type?: string; media_type?: string; data?: string } }) => {
						const src = b.source;
						if (src?.type === 'base64' && src.media_type && src.data) {
							return `data:${src.media_type};base64,${src.data}`;
						}
						return null;
					})
					.filter((url: string | null): url is string => url !== null);
				if (urls.length > 0) {
					images = urls;
				}
			}

			// Always drop the synthetic `[Image: ... Multiply coordinates by
			// ...]` placeholder lines. They are redundant either way: when the
			// image is in this same message we render the recovered image, and
			// when the placeholder arrives as its own follow-up message it is a
			// text echo of an image already shown in a prior message. Filtering
			// line-by-line lets a placeholder-only message collapse to empty so
			// it is dropped entirely below.
			msgContent = stripImagePlaceholderLines(
				textBlocks.map((b: { text?: string }) => b.text || '').join('\n')
			);
			if (toolBlocks.length > 0) {
				toolUse = toolBlocks;
			}
		}
	}

	if (!(msgContent && msgContent.trim()) && !toolUse && !images) return null;
	return {
		type: entry.type,
		role: entry.message?.role,
		content: msgContent,
		timestamp: entry.timestamp,
		uuid: entry.uuid,
		toolUse,
		...(images && { images }),
	};
}

/**
 * Parse session content and extract metadata. Used for content already in hand
 * (an SSH read); a LOCAL file goes through the worker pool in `parseSessionFile`.
 */
function parseSessionContent(
	content: string,
	sessionId: string,
	projectPath: string,
	stats: { size: number; mtimeMs: number },
	subagentContents: readonly string[] = []
): AgentSessionInfo | null {
	try {
		return parseClaudeSessionInfo(content, sessionId, projectPath, stats, subagentContents);
	} catch (error) {
		logger.error(`Error parsing session content for session: ${sessionId}`, LOG_CONTEXT, error);
		captureException(error, { operation: 'claudeStorage:parseSession', sessionId });
		return null;
	}
}

/**
 * Parse a session file and extract metadata (local filesystem)
 */
async function parseSessionFile(
	filePath: string,
	sessionId: string,
	projectPath: string,
	stats: { size: number; mtimeMs: number },
	/** Called when the file is there but could not be read (never for an oversized one). */
	onUnreadable?: () => void
): Promise<AgentSessionInfo | null> {
	try {
		if (stats.size > MAX_SESSION_FILE_SIZE) {
			logger.warn(`Skipping oversized session file: ${filePath}`, LOG_CONTEXT, {
				size: stats.size,
			});
			return null;
		}

		// Read and parsed on the worker pool: a transcript can run to hundreds of
		// MB, and parsing it here would block the main thread.
		return await runTranscriptParse({
			kind: 'claude-session-info',
			filePath,
			sessionId,
			projectPath,
			sizeBytes: stats.size,
			mtimeMs: stats.mtimeMs,
		});
	} catch (error) {
		// Left out of every total from here on: say so, unless the file is simply gone.
		if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') onUnreadable?.();
		if (error instanceof RangeError) {
			logger.warn('Session file too large to parse', LOG_CONTEXT, { filePath });
			return null;
		}
		if (isExpectedSessionReadError(error)) {
			// The transcript belongs to the Claude CLI, not to us - an unreadable
			// or vanished file is environmental, not a Maestro fault (MAESTRO-YH).
			logger.warn('Session file not readable', LOG_CONTEXT, { filePath, error });
			return null;
		}
		logger.error(`Error reading session file: ${filePath}`, LOG_CONTEXT, error);
		captureException(error, { operation: 'claudeStorage:readSessionFile', filePath });
		return null;
	}
}

/**
 * Parse a session file and extract metadata (remote via SSH)
 */
async function parseSessionFileRemote(
	filePath: string,
	sessionId: string,
	projectPath: string,
	stats: { size: number; mtimeMs: number },
	sshConfig: SshRemoteConfig
): Promise<AgentSessionInfo | null> {
	try {
		if (stats.size > MAX_SESSION_FILE_SIZE) {
			logger.warn(`Skipping oversized remote session file: ${filePath}`, LOG_CONTEXT, {
				size: stats.size,
			});
			return null;
		}

		const result = await readFileRemote(filePath, sshConfig);
		if (!result.success || !result.data) {
			logger.error(
				`Failed to read remote session file: ${filePath} - ${result.error}`,
				LOG_CONTEXT
			);
			return null;
		}
		return parseSessionContent(result.data, sessionId, projectPath, stats);
	} catch (error) {
		logger.error(`Error reading remote session file: ${filePath}`, LOG_CONTEXT, error);
		captureException(error, { operation: 'claudeStorage:readRemoteSessionFile', filePath });
		return null;
	}
}

/**
 * Claude Code Session Storage Implementation
 *
 * Provides access to Claude Code's local session storage at ~/.claude/projects/
 * Supports both local filesystem access and remote access via SSH.
 */
/**
 * Every Claude account tree on this machine, for a session that is not in the
 * agent's own account.
 *
 * Loaded on demand: the lookup reads Maestro's stores, which load `electron`,
 * and Pianola's memory worker loads this module in a worker thread, where
 * `electron` does not exist. The worker reads the agent's own tree only.
 */
async function otherClaudeAccountDirs(): Promise<string[]> {
	if (!isMainThread) return [];
	const { getProviderAccountDirs } = await import('../agents/provider-account-dirs');
	return getProviderAccountDirs('claude-code');
}

export class ClaudeSessionStorage extends BaseSessionStorage {
	readonly agentId: ToolType = 'claude-code';

	private originsStore: Store<ClaudeSessionOriginsData>;

	/**
	 * `originsStore` is required, never built here: constructing an
	 * `electron-store` needs `electron`, and Pianola's memory worker loads this
	 * class in a worker thread, where `electron` does not exist. Main builds the
	 * store (`initializeSessionStorages`); the worker passes a read-only stand-in.
	 */
	constructor(originsStore: Store<ClaudeSessionOriginsData>) {
		super();
		this.originsStore = originsStore;
	}

	/**
	 * Get the Claude projects directory path (local).
	 *
	 * `configDir` selects which Anthropic account's transcripts to read: users
	 * commonly run several accounts by pointing `CLAUDE_CONFIG_DIR` at separate
	 * homes (`~/.claude`, `~/.claude-gmail`, ...), and each writes its own
	 * `projects/` tree. Omit it for the default `~/.claude` account.
	 */
	private getProjectsDir(configDir?: string): string {
		return path.join(configDir ?? path.join(os.homedir(), '.claude'), 'projects');
	}

	/**
	 * The local transcript of `sessionId`, in whichever account it was written.
	 *
	 * Session ids are UUIDs, so one names one file across every account dir.
	 * The default account is tried first (the common case, and the only one when
	 * accounts share a pool through a symlinked `projects/`); the other account
	 * dirs are only scanned when it is not there. Without this, a tab whose agent
	 * runs under a different `CLAUDE_CONFIG_DIR` could not be opened, resumed into
	 * view, or edited from Maestro. Falls back to the default path so a missing
	 * file still fails with the usual read error.
	 */
	private async locateLocalSessionFile(
		projectPath: string,
		sessionId: string,
		ownerAccountDir?: string
	): Promise<string> {
		// An agent's own account is the first place to look: the same session ID
		// can sit in two account trees when a transcript was copied between them.
		const defaultFile = path.join(
			this.getEncodedProjectDir(projectPath, ownerAccountDir),
			`${sessionId}.jsonl`
		);
		const exists = async (file: string): Promise<boolean> => {
			try {
				await fs.access(file);
				return true;
			} catch {
				return false;
			}
		};
		if (await exists(defaultFile)) return defaultFile;
		for (const accountDir of await otherClaudeAccountDirs()) {
			const candidate = path.join(
				this.getEncodedProjectDir(projectPath, accountDir),
				`${sessionId}.jsonl`
			);
			if (candidate !== defaultFile && (await exists(candidate))) return candidate;
		}
		return defaultFile;
	}

	/**
	 * Get the Claude projects directory path (remote via SSH)
	 * On remote Linux hosts, ~ expands to the user's home directory
	 */
	private getRemoteProjectsDir(configDir?: string): string {
		return path.posix.join(configDir ?? '~/.claude', 'projects');
	}

	/**
	 * Get the encoded project directory path (local). `configDir` scopes the read
	 * to one Anthropic account's transcript tree (see {@link getProjectsDir}).
	 */
	private getEncodedProjectDir(projectPath: string, configDir?: string): string {
		const encodedPath = encodeClaudeProjectPath(projectPath);
		return path.join(this.getProjectsDir(configDir), encodedPath);
	}

	/**
	 * Get the encoded project directory path (remote)
	 * Uses POSIX-style paths for remote Linux hosts
	 */
	private getRemoteEncodedProjectDir(projectPath: string, configDir?: string): string {
		const encodedPath = encodeClaudeProjectPath(projectPath);
		return `${this.getRemoteProjectsDir(configDir)}/${encodedPath}`;
	}

	/**
	 * Get origin info for sessions in a project
	 */
	private getProjectOrigins(projectPath: string): Record<string, StoredOriginData> {
		const origins = this.originsStore.get('origins', {});
		return origins[projectPath] || {};
	}

	/**
	 * Attach origin info to session metadata
	 */
	private attachOriginInfo(
		session: AgentSessionInfo,
		projectOrigins: Record<string, StoredOriginData>
	): AgentSessionInfo {
		return BaseSessionStorage.attachOriginInfo(session, projectOrigins[session.sessionId]);
	}

	/**
	 * Enumerate a project's transcript files with the cheap stats the parse cache
	 * fingerprints on. Newest-first, 0-byte files (created but abandoned before
	 * any content was written) dropped. Returns empty for a project that has no
	 * transcript folder yet.
	 */
	private async statProjectSessionFiles(
		projectDir: string,
		observer?: SessionListObserver
	): Promise<{ sessionId: string; filePath: string; sizeBytes: number; mtimeMs: number }[]> {
		let filenames: string[];
		try {
			filenames = await fs.readdir(projectDir);
		} catch (error) {
			// A project that has never been opened in Claude simply has no folder.
			if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
				return [];
			}
			// Everything else still throws: reporting an unreadable tree as "zero
			// sessions" would silently hide the user's transcripts. But the
			// environmental half of that set (a `~/.claude` owned by another user,
			// a restrictive umask) is the very condition this guard exists for, and
			// it recurs on every listing - so it stays a local warn. Only a genuinely
			// unexpected failure pages (MAESTRO-YH).
			if (isExpectedSessionReadError(error)) {
				logger.warn(`Session directory not readable: ${projectDir}`, LOG_CONTEXT, { error });
				throw error;
			}
			logger.error(`Error listing session directory: ${projectDir}`, LOG_CONTEXT, error);
			captureException(error, {
				operation: 'claudeStorage:statProjectSessionFiles',
				projectDir,
			});
			throw error;
		}

		const jsonlFilenames = filenames.filter((f) => f.endsWith('.jsonl'));
		const stats = await mapWithConcurrency(
			jsonlFilenames,
			LOCAL_SESSION_READ_CONCURRENCY,
			async (filename) => {
				const filePath = path.join(projectDir, filename);
				try {
					const stat = await fs.stat(filePath);
					return {
						sessionId: filename.replace('.jsonl', ''),
						filePath,
						sizeBytes: stat.size,
						mtimeMs: stat.mtimeMs,
					};
				} catch (error) {
					// Listed but not stattable: its usage is missing, unless it is simply gone.
					if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
						observer?.onSkippedFile?.({ sizeBytes: 0, reason: 'unreadable' });
					}
					// The `fs.stat` races the directory listing above, so the entry can
					// already be gone or unreadable by the time we get here (MAESTRO-YH).
					if (isExpectedSessionReadError(error)) {
						logger.warn(`Session file not stattable: ${filename}`, LOG_CONTEXT, { error });
						return null;
					}
					logger.error(`Error stating session file: ${filename}`, LOG_CONTEXT, error);
					captureException(error, { operation: 'claudeStorage:statSessionFile', filename });
					return null;
				}
			}
		);

		return stats
			.filter((s): s is NonNullable<typeof s> => s !== null)
			.filter((s) => s.sizeBytes > 0)
			.sort((a, b) => b.mtimeMs - a.mtimeMs);
	}

	/**
	 * Parse the given transcript files, serving unchanged ones from the shared
	 * {@link getSessionInfoCache} rather than re-reading them. Origin/starred/name
	 * are attached afterwards on purpose: they live in `originsStore` and change
	 * without the transcript changing, so they must never be cached.
	 *
	 * @param prune - Only when `files` covers the whole project folder; a
	 *   paginated caller passing one page must leave it off.
	 */
	private async parseSessionFilesCached(
		projectPath: string,
		projectDir: string,
		files: { sessionId: string; filePath: string; sizeBytes: number; mtimeMs: number }[],
		prune: boolean,
		observer?: SessionListObserver
	): Promise<AgentSessionInfo[]> {
		const byPath = new Map(files.map((file) => [file.filePath, file]));
		const refs: SessionFileRef[] = files.map((file) => ({
			key: file.filePath,
			fingerprint: fileFingerprint(file.sizeBytes, file.mtimeMs),
			sizeBytes: file.sizeBytes,
		}));

		const sessions = await getSessionInfoCache(this.agentId).resolve(
			projectDir,
			refs,
			async (ref) => {
				const file = byPath.get(ref.key);
				if (!file) return null;
				const unreadable = (): void =>
					observer?.onSkippedFile?.({ sizeBytes: file.sizeBytes, reason: 'unreadable' });
				try {
					return await parseSessionFile(
						file.filePath,
						file.sessionId,
						projectPath,
						{ size: file.sizeBytes, mtimeMs: file.mtimeMs },
						unreadable
					);
				} catch (error) {
					if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') unreadable();
					// Outer half of the same boundary `parseSessionFile` guards: the file
					// can vanish or become unreadable between the stat and the read.
					if (isExpectedSessionReadError(error)) {
						logger.warn(`Session file not readable: ${file.filePath}`, LOG_CONTEXT, { error });
						return null;
					}
					logger.error(`Error processing session file: ${file.filePath}`, LOG_CONTEXT, error);
					captureException(error, {
						operation: 'claudeStorage:processSessionFile',
						filename: file.filePath,
					});
					return null;
				}
			},
			{ prune }
		);

		const projectOrigins = this.getProjectOrigins(projectPath);
		return sessions.map((session) => this.attachOriginInfo(session, projectOrigins));
	}

	/**
	 * @param configDir - Optional `CLAUDE_CONFIG_DIR` selecting which Anthropic
	 *   account's transcripts to list. Omitted (the default) reads `~/.claude`,
	 *   preserving existing behavior for every caller that doesn't multi-account.
	 *   The Cost & Tokens accessor passes each discovered account dir so tokens
	 *   from every account are counted, not just the default one.
	 */
	async listSessions(
		projectPath: string,
		sshConfig?: SshRemoteConfig,
		configDir?: string,
		observer?: SessionListObserver
	): Promise<AgentSessionInfo[]> {
		// Use SSH remote access if config provided
		if (sshConfig) {
			return this.listSessionsRemote(projectPath, sshConfig, configDir, observer);
		}

		const projectDir = this.getEncodedProjectDir(projectPath, configDir);
		const files = await this.statProjectSessionFiles(projectDir, observer);
		// Past the size cap a transcript is never parsed (`parseSessionFile`): say so.
		for (const file of files) {
			if (file.sizeBytes > MAX_SESSION_FILE_SIZE) {
				observer?.onSkippedFile?.({ sizeBytes: file.sizeBytes, reason: 'too-large' });
			}
		}

		if (files.length === 0) {
			// Still a full listing, so still prune: a project whose transcripts were
			// all deleted must drop its cache entries too, or a recreated file at the
			// same path with a matching fingerprint would serve stale metadata.
			await this.parseSessionFilesCached(projectPath, projectDir, [], true);
			logger.info(`No Claude sessions found for project: ${projectPath}`, LOG_CONTEXT);
			return [];
		}

		const sessionsWithOrigins = await this.parseSessionFilesCached(
			projectPath,
			projectDir,
			files,
			true,
			observer
		);

		logger.info(
			`Found ${sessionsWithOrigins.length} Claude sessions for project: ${projectPath}`,
			LOG_CONTEXT
		);
		return sessionsWithOrigins;
	}

	/**
	 * Parse remote session files via `SessionInfoCache` keyed on the `(size, mtime)`
	 * already returned by `listDirWithStatsRemote`, so unchanged remote transcripts
	 * are never re-fetched over SSH. Origin/starred/name are layered on afterwards.
	 */
	private async parseRemoteSessionFilesCached(
		projectPath: string,
		projectDir: string,
		files: {
			sessionId: string;
			filename: string;
			filePath: string;
			sizeBytes: number;
			mtimeMs: number;
		}[],
		sshConfig: SshRemoteConfig,
		prune: boolean
	): Promise<AgentSessionInfo[]> {
		const scopeKey = `ssh:${sshConfig.id}:${projectDir}`;
		const byPath = new Map(files.map((file) => [file.filePath, file]));
		const refs: SessionFileRef[] = files.map((file) => ({
			key: file.filePath,
			fingerprint: fileFingerprint(file.sizeBytes, file.mtimeMs),
			sizeBytes: file.sizeBytes,
		}));

		const sessions = await getSessionInfoCache(this.agentId).resolve(
			scopeKey,
			refs,
			async (ref) => {
				const file = byPath.get(ref.key);
				if (!file) return null;
				try {
					return await parseSessionFileRemote(
						file.filePath,
						file.sessionId,
						projectPath,
						{ size: file.sizeBytes, mtimeMs: file.mtimeMs },
						sshConfig
					);
				} catch (error) {
					logger.error(
						`Error processing remote session file: ${file.filename}`,
						LOG_CONTEXT,
						error
					);
					captureException(error, {
						operation: 'claudeStorage:processRemoteSessionFile',
						filename: file.filename,
					});
					return null;
				}
			},
			{ prune, concurrency: REMOTE_SESSION_READ_CONCURRENCY }
		);

		const projectOrigins = this.getProjectOrigins(projectPath);
		return sessions.map((session) => this.attachOriginInfo(session, projectOrigins));
	}

	/**
	 * List sessions from remote host via SSH.
	 *
	 * Uses one SSH round-trip to enumerate and stat every `.jsonl` in the
	 * project's session directory, then resolves unchanged transcripts from
	 * `SessionInfoCache` and reads only cache misses with bounded concurrency.
	 */
	private async listSessionsRemote(
		projectPath: string,
		sshConfig: SshRemoteConfig,
		configDir?: string,
		observer?: SessionListObserver
	): Promise<AgentSessionInfo[]> {
		const projectDir = this.getRemoteEncodedProjectDir(projectPath, configDir);

		const dirResult = await listDirWithStatsRemote(projectDir, sshConfig, { nameSuffix: '.jsonl' });
		if (!dirResult.success) {
			logger.info(
				`No Claude sessions directory found on remote for project: ${projectPath} (${dirResult.error})`,
				LOG_CONTEXT
			);
			return [];
		}

		const sessionFiles = (dirResult.data || [])
			.filter((entry) => entry.size > 0)
			.map((entry) => ({
				sessionId: entry.name.replace('.jsonl', ''),
				filename: entry.name,
				filePath: `${projectDir}/${entry.name}`,
				sizeBytes: entry.size,
				mtimeMs: entry.mtime,
			}));
		for (const file of sessionFiles) {
			if (file.sizeBytes > MAX_SESSION_FILE_SIZE) {
				observer?.onSkippedFile?.({ sizeBytes: file.sizeBytes, reason: 'too-large' });
			}
		}

		if (sessionFiles.length === 0) {
			await this.parseRemoteSessionFilesCached(projectPath, projectDir, [], sshConfig, true);
			logger.info(
				`Found 0 Claude sessions for project: ${projectPath} (remote via SSH)`,
				LOG_CONTEXT
			);
			return [];
		}

		const sessionsWithOrigins = BaseSessionStorage.sortSessionsByModifiedDesc(
			await this.parseRemoteSessionFilesCached(
				projectPath,
				projectDir,
				sessionFiles,
				sshConfig,
				true
			)
		);

		logger.info(
			`Found ${sessionsWithOrigins.length} Claude sessions for project: ${projectPath} (remote via SSH)`,
			LOG_CONTEXT
		);
		return sessionsWithOrigins;
	}

	async listSessionsPaginated(
		projectPath: string,
		options?: SessionListOptions,
		sshConfig?: SshRemoteConfig
	): Promise<PaginatedSessionsResult> {
		// Use SSH remote access if config provided
		if (sshConfig) {
			return this.listSessionsPaginatedRemote(projectPath, options, sshConfig);
		}

		const { cursor, limit = 100, configDir } = options || {};
		const projectDir = this.getEncodedProjectDir(projectPath, configDir);

		const sortedFiles = await this.statProjectSessionFiles(projectDir);
		const totalCount = sortedFiles.length;
		if (totalCount === 0) {
			return { sessions: [], hasMore: false, totalCount: 0, nextCursor: null };
		}

		// Find cursor position
		let startIndex = 0;
		if (cursor) {
			const cursorIndex = sortedFiles.findIndex((f) => f.sessionId === cursor);
			startIndex = cursorIndex >= 0 ? cursorIndex + 1 : 0;
		}

		const pageFiles = sortedFiles.slice(startIndex, startIndex + limit);
		const hasMore = startIndex + limit < totalCount;
		const nextCursor = hasMore ? pageFiles[pageFiles.length - 1]?.sessionId : null;

		// Read (or serve from cache) the sessions in this page only. Pruning is off:
		// the page is a slice, not the whole folder.
		const validSessions = await this.parseSessionFilesCached(
			projectPath,
			projectDir,
			pageFiles,
			false
		);

		logger.info(
			`Paginated Claude sessions - returned ${validSessions.length} of ${totalCount} total (cursor: ${cursor || 'null'}, startIndex: ${startIndex}, hasMore: ${hasMore}, nextCursor: ${nextCursor || 'null'})`,
			LOG_CONTEXT
		);

		return {
			sessions: validSessions,
			hasMore,
			totalCount,
			nextCursor,
		};
	}

	/**
	 * List sessions with pagination from remote host via SSH.
	 *
	 * Uses one SSH round-trip to enumerate and stat every `.jsonl` in the
	 * project's session directory, then reads the current page's contents with
	 * bounded concurrency to stay under sshd's MaxStartups limit.
	 */
	private async listSessionsPaginatedRemote(
		projectPath: string,
		options: SessionListOptions | undefined,
		sshConfig: SshRemoteConfig
	): Promise<PaginatedSessionsResult> {
		const { cursor, limit = 100, configDir } = options || {};
		const projectDir = this.getRemoteEncodedProjectDir(projectPath, configDir);

		const dirResult = await listDirWithStatsRemote(projectDir, sshConfig, { nameSuffix: '.jsonl' });
		if (!dirResult.success) {
			return { sessions: [], hasMore: false, totalCount: 0, nextCursor: null };
		}

		const sortedFiles = (dirResult.data || [])
			.filter((entry) => entry.size > 0)
			.map((entry) => ({
				sessionId: entry.name.replace('.jsonl', ''),
				filename: entry.name,
				filePath: `${projectDir}/${entry.name}`,
				modifiedAt: entry.mtime,
				sizeBytes: entry.size,
			}))
			.sort((a, b) => b.modifiedAt - a.modifiedAt);

		const totalCount = sortedFiles.length;

		let startIndex = 0;
		if (cursor) {
			const cursorIndex = sortedFiles.findIndex((f) => f.sessionId === cursor);
			startIndex = cursorIndex >= 0 ? cursorIndex + 1 : 0;
		}

		const pageFiles = sortedFiles.slice(startIndex, startIndex + limit);
		const hasMore = startIndex + limit < totalCount;
		const nextCursor = hasMore ? pageFiles[pageFiles.length - 1]?.sessionId : null;

		const validSessions = await this.parseRemoteSessionFilesCached(
			projectPath,
			projectDir,
			pageFiles.map((fileInfo) => ({
				sessionId: fileInfo.sessionId,
				filename: fileInfo.filename,
				filePath: fileInfo.filePath,
				sizeBytes: fileInfo.sizeBytes,
				mtimeMs: fileInfo.modifiedAt,
			})),
			sshConfig,
			false
		);

		logger.info(
			`Paginated Claude sessions (remote) - returned ${validSessions.length} of ${totalCount} total (cursor: ${cursor || 'null'}, startIndex: ${startIndex}, hasMore: ${hasMore}, nextCursor: ${nextCursor || 'null'})`,
			LOG_CONTEXT
		);

		return {
			sessions: validSessions,
			hasMore,
			totalCount,
			nextCursor,
		};
	}

	async readSessionMessages(
		projectPath: string,
		sessionId: string,
		options?: SessionReadOptions,
		sshConfig?: SshRemoteConfig
	): Promise<SessionMessagesResult> {
		// Only the requested page is held; see MessagePageCollector.
		const page = new MessagePageCollector(options);
		const collect = (line: string) => {
			const message = parseClaudeTranscriptMessage(line);
			if (message) page.push(message);
		};

		// A transcript that does not exist is an empty conversation; one that exists and cannot be
		// read rejects, in every mode (see transcript-read.ts).
		if (sshConfig) {
			const projectDir = this.getRemoteEncodedProjectDir(projectPath);
			const sessionFile = `${projectDir}/${sessionId}.jsonl`;
			const content = await readRemoteTranscript(sessionFile, sshConfig);
			for (const line of (content ?? '').split('\n')) {
				if (line.trim()) collect(line);
			}
		} else {
			const sessionFile =
				options?.filePath ?? (await this.locateLocalSessionFile(projectPath, sessionId));
			if (options?.content !== undefined) {
				for (const line of options.content.split('\n')) {
					if (line.trim()) collect(line);
				}
			} else {
				// Streamed, never read whole: a transcript can be hundreds of MB (#1862).
				await forEachLocalTranscriptLine(sessionFile, collect);
			}
		}

		return page.result();
	}

	protected async getSearchableMessages(
		sessionId: string,
		projectPath: string,
		sshConfig?: SshRemoteConfig
	): Promise<SearchableMessage[]> {
		let content: string;

		try {
			if (sshConfig) {
				const projectDir = this.getRemoteEncodedProjectDir(projectPath);
				const sessionFile = `${projectDir}/${sessionId}.jsonl`;
				const result = await readFileRemote(sessionFile, sshConfig);
				if (!result.success || !result.data) return [];
				content = result.data;
			} else {
				const sessionFile = await this.locateLocalSessionFile(projectPath, sessionId);
				content = await fs.readFile(sessionFile, 'utf-8');
			}
		} catch {
			return [];
		}

		const searchableMessages: SearchableMessage[] = [];

		for (const { entry } of parseNativeLines(content)) {
			try {
				if (!entry) continue;
				if (entry.type === 'user' || entry.type === 'assistant') {
					const textContent = extractClaudeTextFromContent(entry.message?.content);
					if (textContent.trim()) {
						searchableMessages.push({
							role: entry.type as 'user' | 'assistant',
							textContent,
						});
					}
				}
			} catch {
				// Skip malformed lines
			}
		}

		return searchableMessages;
	}

	getSessionPath(
		projectPath: string,
		sessionId: string,
		sshConfig?: SshRemoteConfig
	): string | null {
		if (sshConfig) {
			const projectDir = this.getRemoteEncodedProjectDir(projectPath);
			return `${projectDir}/${sessionId}.jsonl`;
		}
		const projectDir = this.getEncodedProjectDir(projectPath);
		return path.join(projectDir, `${sessionId}.jsonl`);
	}

	/** The transcript of a session on the machine it ran on. */
	private async resolveSessionFile(
		projectPath: string,
		sessionId: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): Promise<string> {
		return sshConfig
			? `${this.getRemoteEncodedProjectDir(projectPath, accountDir)}/${sessionId}.jsonl`
			: this.locateLocalSessionFile(projectPath, sessionId, accountDir);
	}

	async listSubagents(
		projectPath: string,
		sessionId: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): Promise<SubagentRecord[]> {
		const file = await this.resolveSessionFile(projectPath, sessionId, sshConfig, accountDir);
		return listClaudeSubagents(file, sshConfig);
	}

	async readSubagent(
		projectPath: string,
		sessionId: string,
		toolCallId: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): Promise<SubagentDetail | null> {
		const file = await this.resolveSessionFile(projectPath, sessionId, sshConfig, accountDir);
		return readClaudeSubagent(file, toolCallId, sshConfig);
	}

	async deleteMessagePair(
		projectPath: string,
		sessionId: string,
		userMessageUuid: string,
		fallbackContent?: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): Promise<DeleteMessagePairResult> {
		try {
			const sessionFile = await this.resolveSessionFile(
				projectPath,
				sessionId,
				sshConfig,
				accountDir
			);

			let content: string;
			if (sshConfig) {
				const read = await readFileRemote(sessionFile, sshConfig);
				if (!read.success || read.data === undefined) {
					return { success: false, error: read.error || `Could not read ${sessionFile}` };
				}
				content = read.data;
			} else {
				content = await fs.readFile(sessionFile, 'utf-8');
			}

			const removal = removeClaudeMessagePair(content, userMessageUuid, fallbackContent);
			if (!removal.found) {
				logger.warn('User message not found for deletion', LOG_CONTEXT, {
					sessionId,
					userMessageUuid,
					hasFallback: !!fallbackContent,
					remote: !!sshConfig,
				});
				return MESSAGE_NOT_IN_TRANSCRIPT;
			}

			if (sshConfig) {
				// Write beside the transcript, then rename over it: a connection that
				// drops mid-write must not leave the remote transcript truncated.
				const tempFile = `${sessionFile}.maestro-delete.tmp`;
				const write = await writeFileRemote(tempFile, removal.content, sshConfig);
				if (!write.success) return { success: false, error: write.error };
				const rename = await renameRemote(tempFile, sessionFile, sshConfig);
				if (!rename.success) return { success: false, error: rename.error };
			} else {
				await fs.writeFile(sessionFile, removal.content, 'utf-8');
			}

			logger.info(`Deleted message pair from Claude session`, LOG_CONTEXT, {
				sessionId,
				userMessageUuid,
				linesRemoved: removal.linesRemoved,
				deletedToolUseIds: removal.deletedToolUseIds,
				remote: !!sshConfig,
			});
			return { success: true, linesRemoved: removal.linesRemoved };
		} catch (error) {
			logger.error(`Error deleting message pair: ${sessionId}`, LOG_CONTEXT, error);
			captureException(error, { operation: 'claudeStorage:deleteMessagePair', sessionId });
			return { success: false, error: String(error) };
		}
	}

	// ============ Origin Management Methods ============
	// These are additional methods specific to Claude session management

	/**
	 * Register the origin of a session (user or auto)
	 */
	registerSessionOrigin(
		projectPath: string,
		agentSessionId: string,
		origin: AgentSessionOrigin,
		sessionName?: string
	): void {
		setClaudeSessionOrigin(
			this.originsStore,
			projectPath,
			agentSessionId,
			sessionName ? { origin, sessionName } : { origin }
		);
		logger.debug(
			`Registered Claude session origin: ${agentSessionId} = ${origin}${sessionName ? ` (name: ${sessionName})` : ''}`,
			LOG_CONTEXT
		);
	}

	/**
	 * Update the name of a session
	 */
	updateSessionName(projectPath: string, agentSessionId: string, sessionName: string): void {
		setClaudeSessionOrigin(this.originsStore, projectPath, agentSessionId, { sessionName });
		logger.debug(`Updated Claude session name: ${agentSessionId} = ${sessionName}`, LOG_CONTEXT);
	}

	/**
	 * Update the starred status of a session
	 */
	updateSessionStarred(projectPath: string, agentSessionId: string, starred: boolean): void {
		setClaudeSessionOrigin(this.originsStore, projectPath, agentSessionId, { starred });
		logger.debug(`Updated Claude session starred: ${agentSessionId} = ${starred}`, LOG_CONTEXT);
	}

	/**
	 * Update the context usage percentage of a session
	 * This persists the last known context window usage so it can be restored on resume
	 */
	updateSessionContextUsage(
		projectPath: string,
		agentSessionId: string,
		contextUsage: number
	): void {
		setClaudeSessionOrigin(this.originsStore, projectPath, agentSessionId, { contextUsage });
		// Don't log this - it updates frequently and would spam logs
	}

	/**
	 * Get all origin info for a project
	 */
	getSessionOrigins(projectPath: string): Record<string, SessionOriginInfo> {
		const origins = this.originsStore.get('origins', {});
		const projectOrigins = origins[projectPath] || {};

		// Normalize to SessionOriginInfo format
		const result: Record<string, SessionOriginInfo> = {};
		for (const [sessionId, data] of Object.entries(projectOrigins)) {
			if (typeof data === 'string') {
				result[sessionId] = { origin: data };
			} else {
				result[sessionId] = {
					origin: data.origin,
					sessionName: data.sessionName,
					starred: data.starred,
					contextUsage: data.contextUsage,
				};
			}
		}
		return result;
	}

	/**
	 * Get all named sessions across all projects
	 */
	async getAllNamedSessions(): Promise<
		Array<{
			agentSessionId: string;
			projectPath: string;
			sessionName: string;
			starred?: boolean;
			lastActivityAt?: number;
		}>
	> {
		const allOrigins = this.originsStore.get('origins', {});
		const candidates: Array<{
			agentSessionId: string;
			projectPath: string;
			sessionName: string;
			starred?: boolean;
		}> = [];

		for (const [projectPath, sessions] of Object.entries(allOrigins)) {
			for (const [agentSessionId, info] of Object.entries(sessions)) {
				if (typeof info === 'object' && info.sessionName) {
					candidates.push({
						agentSessionId,
						projectPath,
						sessionName: info.sessionName,
						starred: info.starred,
					});
				}
			}
		}

		const resolved = await mapWithConcurrency(
			candidates,
			LOCAL_SESSION_READ_CONCURRENCY,
			async (candidate) => {
				const sessionFile = this.getSessionPath(candidate.projectPath, candidate.agentSessionId);
				if (!sessionFile) {
					logger.debug(
						`Skipping named session ${candidate.agentSessionId}: no session file path for project ${candidate.projectPath}`,
						LOG_CONTEXT
					);
					return null;
				}
				try {
					const stats = await fs.stat(sessionFile);
					return {
						agentSessionId: candidate.agentSessionId,
						projectPath: candidate.projectPath,
						sessionName: candidate.sessionName,
						starred: candidate.starred,
						lastActivityAt: stats.mtime.getTime(),
					};
				} catch {
					logger.debug(
						`Skipping named session ${candidate.agentSessionId}: file not found at expected path for project ${candidate.projectPath}`,
						LOG_CONTEXT
					);
					return null;
				}
			}
		);

		return resolved.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
	}
}
