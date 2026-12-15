/**
 * OpenCode Session Storage Implementation
 *
 * This module implements the AgentSessionStorage interface for OpenCode.
 *
 * OpenCode v1.2+ stores sessions in SQLite at ~/.local/share/opencode/opencode.db
 * Older versions used JSON files at ~/.local/share/opencode/storage/
 *
 * This implementation reads from SQLite first, falls back to JSON for pre-v1.2
 * installs, and deduplicates sessions when both sources exist (migration period).
 *
 * Session IDs: Format is `ses_{base62}` (e.g., ses_4d585107dffeO9bO3HvMdvLYyC)
 * Project IDs: SHA1 hash of the project path
 *
 * CLI commands available:
 * - `opencode session list` - Lists all sessions
 * - `opencode export <sessionID>` - Exports full session as JSON
 */

import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import fsSync from 'fs';
import { createHash } from 'crypto';
import Database from 'better-sqlite3';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import type {
	AgentSessionInfo,
	SessionMessagesResult,
	SessionReadOptions,
	SessionMessage,
} from '../agents';
import {
	BaseSessionStorage,
	isPathUnderProject,
	normalizePathForProjectMatch,
} from './base-session-storage';
import { createStorageFs, type StorageFs } from './storage-fs';
import { MESSAGE_NOT_IN_TRANSCRIPT, type DeleteMessagePairResult } from '../agents/session-storage';
import type { ToolType, SshRemoteConfig } from '../../shared/types';
import { isWindows } from '../../shared/platformDetection';
import { ModelUsageAccumulator } from '../../shared/modelUsage';
import type { ModelTokenUsage } from '../../shared/tokenUsage';

const LOG_CONTEXT = '[OpenCodeSessionStorage]';
/** SQLite bind-parameter chunk size (well under SQLITE_MAX_VARIABLE_NUMBER = 999). */
const SQLITE_IN_CHUNK_SIZE = 500;
/** Max preview text characters pulled per candidate text part during session listing. */
const PREVIEW_TEXT_SQL_LIMIT = 512;
/** Initial assistant/user messages checked per session before falling back to deeper scans. */
const INITIAL_ASSISTANT_PREVIEW_CANDIDATES = 3;
const INITIAL_USER_PREVIEW_CANDIDATES = 2;

/**
 * On-disk brand of an OpenCode-compatible CLI.
 *
 * OpenCode forks keep the whole storage layout and only rename the directory
 * and the database file, so every path below is derived from this one value.
 * Kilo (KiloCode) is such a fork - see `KiloSessionStorage`.
 */
export interface OpenCodeStorageBrand {
	/** Data directory name, e.g. `opencode` in `~/.local/share/opencode`. */
	readonly dirName: string;
	/** SQLite file name inside the data directory, e.g. `opencode.db`. */
	readonly dbFileName: string;
	/**
	 * Env var the CLI reads to override its database path, e.g. `KILO_DB`.
	 * An absolute value is used as is; a relative one sits in the data directory.
	 * Only the value Maestro's own process inherits is honored here.
	 */
	readonly dbPathEnvVar?: string;
}

export const OPENCODE_BRAND: OpenCodeStorageBrand = {
	dirName: 'opencode',
	dbFileName: 'opencode.db',
};

/**
 * Candidate data base directories for a brand, in preference order.
 *
 * OpenCode (Go binary) uses XDG-style paths on all platforms - including
 * Windows, where `opencode db path` resolves to `%USERPROFILE%\.local\share\opencode`
 * rather than `%APPDATA%`. We keep `%APPDATA%\opencode` as a Windows-only
 * fallback for any legacy/alternate installs.
 */
function getDataDirCandidates(brand: OpenCodeStorageBrand): string[] {
	const candidates: string[] = [];
	const home = os.homedir();

	if (process.env.XDG_DATA_HOME) {
		candidates.push(path.join(process.env.XDG_DATA_HOME, brand.dirName));
	}
	candidates.push(path.join(home, '.local', 'share', brand.dirName));

	if (isWindows()) {
		const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
		candidates.push(path.join(appData, brand.dirName));
	}

	return candidates;
}

/**
 * Pick the first candidate that exists on disk. If none exist, return the
 * preferred candidate so callers still get a sensible default path to log.
 */
function getDataDir(brand: OpenCodeStorageBrand): string {
	const candidates = getDataDirCandidates(brand);
	for (const candidate of candidates) {
		if (fsSync.existsSync(candidate)) {
			return candidate;
		}
	}
	return candidates[0];
}

/**
 * Get the JSON storage directory (pre-v1.2) for a brand.
 * Resolve only during local storage operations, never at import or construction.
 */
function resolveStorageDir(brand: OpenCodeStorageBrand): string {
	return path.join(getDataDir(brand), 'storage');
}

/**
 * Get the SQLite database path (v1.2+) for a brand.
 * Resolve only during local storage operations, never at import or construction.
 *
 * Checks each candidate data dir for an existing db file and returns the first
 * hit. Falls back to the preferred candidate's path when none exist, so callers
 * still get a deterministic value (existence is re-checked at use).
 */
function resolveDbPath(brand: OpenCodeStorageBrand): string {
	const override = brand.dbPathEnvVar ? process.env[brand.dbPathEnvVar]?.trim() : undefined;
	// `:memory:` keeps no file on disk, so the default path is the only history left.
	if (override && override !== ':memory:') {
		return path.isAbsolute(override) ? override : path.join(getDataDir(brand), override);
	}
	const candidates = getDataDirCandidates(brand);
	for (const candidate of candidates) {
		const dbPath = path.join(candidate, brand.dbFileName);
		if (fsSync.existsSync(dbPath)) {
			return dbPath;
		}
	}
	return path.join(candidates[0], brand.dbFileName);
}

/**
 * OpenCode project metadata structure
 */
interface OpenCodeProject {
	id: string;
	worktree: string; // Project path (called "worktree" in OpenCode)
	vcsDir?: string;
	vcs?: string;
	time?: {
		created?: number;
		updated?: number;
	};
}

/**
 * OpenCode session metadata structure
 */
interface OpenCodeSession {
	id: string; // Session ID (e.g., ses_...)
	version?: string; // OpenCode version
	projectID: string; // Project ID this session belongs to
	directory?: string; // Working directory
	title?: string; // Auto-generated title
	time?: {
		created?: number; // Unix timestamp in milliseconds
		updated?: number; // Unix timestamp in milliseconds
	};
	summary?: {
		additions?: number;
		deletions?: number;
		files?: number;
	};
}

/**
 * OpenCode message structure
 */
interface OpenCodeMessage {
	id: string;
	sessionID: string;
	role: 'user' | 'assistant';
	time?: {
		created?: number; // Unix timestamp in milliseconds
	};
	model?: {
		providerID?: string;
		modelID?: string;
	};
	agent?: string;
	tokens?: {
		input?: number;
		output?: number;
		reasoning?: number;
		cache?: {
			read?: number;
			write?: number;
		};
	};
	cost?: number;
	summary?: {
		title?: string;
		diffs?: unknown[];
	};
}

/**
 * OpenCode message part structure
 */
interface OpenCodePart {
	id: string;
	messageID: string;
	type: 'text' | 'reasoning' | 'tool' | 'step-start' | 'step-finish';
	text?: string;
	tool?: string;
	state?: {
		status?: string;
		input?: unknown;
		output?: unknown;
	};
}

// ─── SQLite row types (v1.2+) ────────────────────────────────────────────────

/**
 * Raw row from the SQLite `session` table
 */
interface SqliteSessionRow {
	id: string;
	project_id: string;
	directory: string;
	title: string;
	version: string;
	time_created: number; // Unix ms
	time_updated: number; // Unix ms
	summary_additions: number | null;
	summary_deletions: number | null;
	summary_files: number | null;
}

/**
 * Raw row from the SQLite `message` table
 * The `data` column is a JSON blob containing role, model, tokens, cost, etc.
 */
interface SqliteMessageRow {
	id: string;
	session_id: string;
	time_created: number;
	time_updated: number;
	data: string; // JSON blob
}

/**
 * Parsed message data from the SQLite `data` JSON blob
 */
interface SqliteMessageData {
	role?: 'user' | 'assistant';
	modelID?: string;
	providerID?: string;
	agent?: string;
	tokens?: {
		input?: number;
		output?: number;
		reasoning?: number;
		cache?: {
			read?: number;
			write?: number;
		};
	};
	cost?: number;
}

/**
 * Parsed part data from the SQLite `data` JSON blob
 */
interface SqlitePartData {
	type?: 'text' | 'reasoning' | 'tool' | 'step-start' | 'step-finish';
	text?: string;
	tool?: string;
	state?: {
		status?: string;
		input?: unknown;
		output?: unknown;
	};
}

// ─── SQLite helpers ──────────────────────────────────────────────────────────

/** Keep short-lived readonly SQLite page caches small (1 MiB instead of default 8 MiB). */
const READONLY_SQLITE_CACHE_SIZE_PRAGMA = 'cache_size = -1024';

/**
 * Open the OpenCode SQLite database in read-only mode.
 * Returns null if the database file doesn't exist.
 */
function openOpenCodeDb(dbPath: string): Database.Database | null {
	if (!fsSync.existsSync(dbPath)) {
		return null;
	}
	let db: Database.Database | null = null;
	try {
		db = new Database(dbPath, { readonly: true, fileMustExist: true });
		db.pragma(READONLY_SQLITE_CACHE_SIZE_PRAGMA);
		return db;
	} catch (error) {
		try {
			db?.close();
		} catch {
			// Ignore close failure while unwinding open error
		}
		logger.warn(`${LOG_CONTEXT} Failed to open OpenCode SQLite database at ${dbPath}: ${error}`);
		captureException(error instanceof Error ? error : new Error(String(error)), {
			extra: { dbPath },
		});
		throw error;
	}
}

/**
 * Open the DB, run a callback, close the DB.
 * Returns null if the database file doesn't exist.
 */
function withOpenCodeDb<T>(dbPath: string, fn: (db: Database.Database) => T): T | null {
	const db = openOpenCodeDb(dbPath);
	if (!db) return null;
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

/**
 * Check if a session exists in the SQLite database (lightweight check).
 */
function sessionExistsInSqlite(sessionId: string, dbPath: string): boolean {
	return (
		withOpenCodeDb(dbPath, (db) => {
			if (!tableExists(db, 'session')) return false;
			return !!db.prepare('SELECT 1 FROM session WHERE id = ? LIMIT 1').get(sessionId);
		}) ?? false
	);
}

/**
 * Safely parse a JSON string, returning null on failure
 */
function safeJsonParse<T>(json: string): T | null {
	try {
		return JSON.parse(json) as T;
	} catch {
		return null;
	}
}

/**
 * Check if a table exists in a SQLite database
 */
function tableExists(db: Database.Database, tableName: string): boolean {
	const row = db
		.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
		.get(tableName) as { name: string } | undefined;
	return !!row;
}

/**
 * Check if an error is an expected SQLite schema/migration issue (e.g., missing tables)
 * that should be swallowed, as opposed to unexpected errors that should reach Sentry.
 */
function isExpectedSqliteError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /no such table|no such column|SQLITE_ERROR|database is locked/.test(message);
}

// ─── Shared helpers ──────────────────────────────────────────────────────────

/**
 * Generate the project ID hash from a path (SHA1)
 */
function hashProjectPath(projectPath: string): string {
	return createHash('sha1').update(projectPath).digest('hex');
}

interface LoadedOpenCodeMessages {
	nativeCursor?: number;
	nativeTotal?: number;
	messages: OpenCodeMessage[];
	parts: Map<string, OpenCodePart[]>;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheWriteTokens: number;
	totalCost: number;
	byModel?: ModelTokenUsage[];
}

/**
 * OpenCode Session Storage Implementation
 *
 * Reads from SQLite (v1.2+) with JSON file fallback (pre-v1.2).
 * During migration periods, both sources are merged with dedup by session ID.
 */
export class OpenCodeSessionStorage extends BaseSessionStorage {
	readonly agentId: ToolType = 'opencode';
	constructor(private readonly historyRoot?: string) {
		super();
	}

	/**
	 * The on-disk brand this instance reads. Subclasses for OpenCode forks
	 * override this and inherit every path below.
	 */
	protected get brand(): OpenCodeStorageBrand {
		return OPENCODE_BRAND;
	}

	/**
	 * Local JSON storage directory (pre-v1.2): the history root when one was
	 * given, otherwise the brand's data directory.
	 */
	protected getStorageDir(): string {
		return this.historyRoot
			? path.join(this.historyRoot, 'storage')
			: resolveStorageDir(this.brand);
	}

	/**
	 * Local SQLite database path (v1.2+): the history root when one was given,
	 * otherwise the brand's data directory.
	 */
	protected getDbPath(): string {
		return this.historyRoot
			? path.join(this.historyRoot, this.brand.dbFileName)
			: resolveDbPath(this.brand);
	}

	/**
	 * Get the storage base directory (remote)
	 * On remote Linux hosts, ~ expands to the user's home directory
	 */
	protected getRemoteStorageDir(): string {
		return `~/.local/share/${this.brand.dirName}/storage`;
	}

	private getStorageRoot(isRemote: boolean): string {
		return isRemote ? this.getRemoteStorageDir() : this.getStorageDir();
	}

	private getSubDir(
		storageFs: StorageFs,
		kind: 'project' | 'session' | 'message' | 'part',
		id?: string
	): string {
		const root = this.getStorageRoot(storageFs.isRemote);
		return id !== undefined ? storageFs.pathJoin(root, kind, id) : storageFs.pathJoin(root, kind);
	}

	/**
	 * Find the project ID for a given path by checking existing projects (local or SSH remote).
	 */
	private async findProjectId(projectPath: string, storageFs: StorageFs): Promise<string | null> {
		const projectDir = this.getSubDir(storageFs, 'project');
		const entries = await storageFs.listDir(projectDir);
		if (!entries) {
			logger.info(
				`OpenCode project directory not found${storageFs.isRemote ? ' on remote' : ''}: ${projectDir}`,
				LOG_CONTEXT
			);
			return null;
		}

		const projectFiles = entries
			.filter((entry) => !entry.isDirectory && entry.name.endsWith('.json'))
			.map((entry) => entry.name);
		const normalizedPath = normalizePathForProjectMatch(projectPath, storageFs.isRemote);
		logger.info(
			`Looking for OpenCode project for path${storageFs.isRemote ? ' on remote' : ''}: ${normalizedPath}`,
			LOG_CONTEXT
		);

		for (const file of projectFiles) {
			// Skip global.json - used as fallback below
			if (file === 'global.json') continue;

			const projectData = await storageFs.readJson<OpenCodeProject>(
				storageFs.pathJoin(projectDir, file)
			);
			if (!projectData?.worktree) continue;

			if (
				isPathUnderProject(projectData.worktree, projectPath, {
					isRemote: storageFs.isRemote,
					bidirectional: true,
				})
			) {
				logger.info(
					`Found OpenCode project: ${projectData.id} for path: ${normalizedPath}`,
					LOG_CONTEXT
				);
				return projectData.id;
			}
		}

		// Also check using hash-based ID (OpenCode may use SHA1 of path)
		const hashedId = hashProjectPath(projectPath);
		const hashedFile = storageFs.pathJoin(projectDir, `${hashedId}.json`);
		if (await storageFs.exists(hashedFile)) {
			logger.info(`Found OpenCode project by hash: ${hashedId}`, LOG_CONTEXT);
			return hashedId;
		}

		logger.info(
			`No dedicated OpenCode project found for path: ${normalizedPath}, will check global project`,
			LOG_CONTEXT
		);
		return 'global';
	}

	/**
	 * The SQL form of project directory matching.
	 *
	 * On POSIX, uses index-friendly equality and binary-collation prefix ranges
	 * instead of wrapping `directory` in `REPLACE(...)` so SQLite can satisfy the
	 * predicate via an index on `directory` while treating `%` and `_` literally
	 * and matching on separator boundaries (so `/project` never matches
	 * `/project-other`).
	 *
	 * On Windows (`process.platform === 'win32'`), stored paths may vary in ASCII
	 * drive/path casing or mix `\` and `/`, so normalize with
	 * `LOWER(REPLACE(directory, '\\', '/'))` while keeping exact equality and
	 * slash-boundary range matching that treats `%` and `_` literally.
	 */
	private directoryMatchClause(normalizedPath: string): { sql: string; params: string[] } {
		const forward = normalizedPath.replace(/\\/g, '/').replace(/\/+$/, '');
		if (process.platform === 'win32') {
			const lowerForward = forward.toLowerCase();
			// ASCII '/' (47) -> '0' (48): exact match or slash-boundary subtree match
			// without LIKE wildcard interpretation for '%' or '_'.
			const normalizedCol = "LOWER(REPLACE(directory, '\\', '/'))";
			return {
				sql: `${normalizedCol} = ? OR (${normalizedCol} >= ? AND ${normalizedCol} < ?)`,
				params: [lowerForward, `${lowerForward}/`, `${lowerForward}0`],
			};
		}
		const backward = forward.replace(/\//g, '\\');
		// ASCII '/' (47) -> '0' (48); ASCII '\\' (92) -> ']' (93)
		const clauses = ['directory = ? OR (directory >= ? AND directory < ?)'];
		const params = [forward, `${forward}/`, `${forward}0`];
		if (backward !== forward) {
			clauses.push(
				'directory = ? OR (directory >= ? AND directory < ?) OR (directory >= ? AND directory < ?)'
			);
			params.push(backward, `${backward}\\`, `${backward}]`, `${backward}/`, `${backward}0`);
		}
		return {
			sql: clauses.join(' OR '),
			params,
		};
	}

	/**
	 * Load messages and parts for a session from JSON storage (local or SSH remote).
	 */
	private async loadSessionMessages(
		sessionId: string,
		storageFs: StorageFs,
		window?: SessionReadOptions
	): Promise<LoadedOpenCodeMessages> {
		const messageDir = this.getSubDir(storageFs, 'message', sessionId);
		const messages: OpenCodeMessage[] = [];
		const parts = new Map<string, OpenCodePart[]>();
		let totalInputTokens = 0;
		let totalOutputTokens = 0;
		let totalCacheReadTokens = 0;
		let totalCacheWriteTokens = 0;
		let totalCost = 0;
		const modelAcc = new ModelUsageAccumulator();
		let nativeCursor = window?.offset ?? 0;
		let nativeTotal = 0;

		try {
			const messageFiles = await storageFs.listJsonFiles(messageDir);
			nativeTotal = messageFiles.length;
			const selected = window
				? messageFiles.sort().slice(nativeCursor, nativeCursor + (window.limit ?? 64))
				: messageFiles;
			for (const file of selected) {
				nativeCursor++;
				const msg = await storageFs.readJson<OpenCodeMessage>(storageFs.pathJoin(messageDir, file));
				if (!msg) continue;

				messages.push(msg);

				if (msg.tokens) {
					totalInputTokens += msg.tokens.input || 0;
					totalOutputTokens += msg.tokens.output || 0;
					totalCacheReadTokens += msg.tokens.cache?.read || 0;
					totalCacheWriteTokens += msg.tokens.cache?.write || 0;
				}
				if (msg.cost) {
					totalCost += msg.cost;
				}
				if (msg.tokens || msg.cost) {
					modelAcc.add(
						msg.model?.modelID,
						{
							inputTokens: msg.tokens?.input || 0,
							outputTokens: msg.tokens?.output || 0,
							cacheReadTokens: msg.tokens?.cache?.read || 0,
							cacheCreationTokens: msg.tokens?.cache?.write || 0,
						},
						msg.cost
					);
				}

				const partDir = this.getSubDir(storageFs, 'part', msg.id);
				const partFiles = await storageFs.listJsonFiles(partDir);
				const messageParts: OpenCodePart[] = [];
				for (const partFile of partFiles) {
					const part = await storageFs.readJson<OpenCodePart>(
						storageFs.pathJoin(partDir, partFile)
					);
					if (part) {
						messageParts.push(part);
					}
				}
				parts.set(msg.id, messageParts);
			}
		} catch {
			// Directory may not exist
		}

		messages.sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0));

		return {
			nativeCursor,
			nativeTotal,
			messages,
			parts,
			totalInputTokens,
			totalOutputTokens,
			totalCacheReadTokens,
			totalCacheWriteTokens,
			totalCost,
			byModel: modelAcc.isEmpty ? undefined : modelAcc.finalize(),
		};
	}

	/**
	 * Extract text content from message parts
	 */
	private extractTextFromParts(parts: OpenCodePart[]): string {
		const textParts = parts.filter((p) => p.type === 'text' && p.text).map((p) => p.text || '');
		return textParts.join(' ').trim();
	}

	// ─── SQLite-based methods (OpenCode v1.2+) ──────────────────────────────

	/**
	 * List sessions from SQLite database for a given project path.
	 * Returns null if the database doesn't exist or lacks the expected schema.
	 */
	private listSessionsSqlite(projectPath: string): AgentSessionInfo[] | null {
		const db = openOpenCodeDb(this.getDbPath());
		if (!db) return null;

		try {
			if (!tableExists(db, 'session') || !tableExists(db, 'project')) {
				return null;
			}

			const normalizedPath = normalizePathForProjectMatch(projectPath);

			// Find matching project(s) - exact match or subdirectory match
			const projects = db.prepare('SELECT id, worktree FROM project').all() as Array<{
				id: string;
				worktree: string;
			}>;

			const matchingProjectIds: string[] = [];
			let hasGlobalProject = false;
			for (const proj of projects) {
				// Skip the 'global' project (worktree '/') from project-level matching -
				// it matches everything. Its sessions are filtered by directory below.
				if (proj.id === 'global') {
					hasGlobalProject = true;
					continue;
				}
				if (isPathUnderProject(proj.worktree, projectPath, { bidirectional: true })) {
					matchingProjectIds.push(proj.id);
				}
			}

			// Collect sessions from matching dedicated projects (chunked for SQLite variable limit)
			const sessions: SqliteSessionRow[] = [];
			for (let i = 0; i < matchingProjectIds.length; i += SQLITE_IN_CHUNK_SIZE) {
				const chunk = matchingProjectIds.slice(i, i + SQLITE_IN_CHUNK_SIZE);
				const placeholders = chunk.map(() => '?').join(',');
				const chunkRows = db
					.prepare(
						`SELECT id, project_id, directory, title, version, time_created, time_updated, summary_additions, summary_deletions, summary_files FROM session WHERE project_id IN (${placeholders}) ORDER BY time_updated DESC`
					)
					.all(...chunk) as SqliteSessionRow[];
				for (const row of chunkRows) {
					sessions.push(row);
				}
			}

			// Also include global project sessions that match by directory field
			if (hasGlobalProject) {
				const clause = this.directoryMatchClause(normalizedPath);
				const globalSessions = db
					.prepare(
						"SELECT id, project_id, directory, title, version, time_created, time_updated, summary_additions, summary_deletions, summary_files FROM session WHERE project_id = 'global' AND (" +
							clause.sql +
							') ORDER BY time_updated DESC'
					)
					.all(...clause.params) as SqliteSessionRow[];
				if (globalSessions.length > 0) {
					const existingIds = new Set(sessions.map((s) => s.id));
					for (const gs of globalSessions) {
						if (!existingIds.has(gs.id)) {
							sessions.push(gs);
						}
					}
				}
			}

			// Re-sort after merging global sessions so newest come first
			sessions.sort((a, b) => b.time_updated - a.time_updated);

			if (sessions.length === 0) {
				logger.info(`No OpenCode sessions found in SQLite for: ${normalizedPath}`, LOG_CONTEXT);
				return [];
			}

			logger.info(
				`Found ${sessions.length} OpenCode sessions in SQLite for: ${normalizedPath}`,
				LOG_CONTEXT
			);

			return this.convertSqliteSessionRows(sessions, projectPath, db);
		} catch (error) {
			if (isExpectedSqliteError(error)) {
				logger.warn(`Error reading OpenCode SQLite database: ${error}`, LOG_CONTEXT);
				return null;
			}
			logger.error(`Unexpected error reading OpenCode SQLite database: ${error}`, LOG_CONTEXT);
			captureException(error instanceof Error ? error : new Error(String(error)));
			throw error;
		} finally {
			db.close();
		}
	}

	/**
	 * Fetch only the first non-empty text preview (capped to 512 chars in SQL)
	 * for the given candidate message IDs, skipping all tool/reasoning blobs.
	 */
	private fetchMessagePreviewText(
		db: Database.Database,
		messageIds: string[],
		previewByMessageId: Map<string, string>
	): void {
		for (let i = 0; i < messageIds.length; i += SQLITE_IN_CHUNK_SIZE) {
			const chunk = messageIds.slice(i, i + SQLITE_IN_CHUNK_SIZE);
			const placeholders = chunk.map(() => '?').join(',');
			const partRows = db
				.prepare(
					`SELECT message_id, SUBSTR(json_extract(CASE WHEN json_valid(data) THEN data END, '$.text'), 1, ${PREVIEW_TEXT_SQL_LIMIT}) AS preview_text
					 FROM part
					 WHERE message_id IN (${placeholders})
					   AND json_extract(CASE WHEN json_valid(data) THEN data END, '$.type') = 'text'
					   AND json_type(CASE WHEN json_valid(data) THEN data END, '$.text') = 'text'
					   AND TRIM(COALESCE(json_extract(CASE WHEN json_valid(data) THEN data END, '$.text'), '')) != ''
					 ORDER BY time_created ASC`
				)
				.all(...chunk) as Array<{ message_id: string; preview_text: string | null }>;
			for (const part of partRows) {
				if (previewByMessageId.has(part.message_id)) continue;
				if (typeof part.preview_text === 'string' && part.preview_text.trim()) {
					previewByMessageId.set(part.message_id, part.preview_text);
				}
			}
		}
	}

	/**
	 * Convert SQLite session rows to AgentSessionInfo array, loading message stats.
	 * Chunks all `IN (...)` queries by 500 and fetches only minimal text previews
	 * for candidate messages instead of reading every part blob in the database.
	 */
	private convertSqliteSessionRows(
		rows: SqliteSessionRow[],
		projectPath: string,
		db: Database.Database
	): AgentSessionInfo[] {
		const hasMessageTable = tableExists(db, 'message');
		const hasPartTable = tableExists(db, 'part');

		if (!hasMessageTable) {
			return rows.map((row) => this.sqliteRowToSessionInfo(row, projectPath));
		}

		// Batch query 1: all messages for all sessions, chunked to stay under SQLite's variable limit
		const messagesBySession = new Map<
			string,
			Array<{ id: string; data: string; time_created: number }>
		>();
		const sessionIds = rows.map((r) => r.id);
		for (let i = 0; i < sessionIds.length; i += SQLITE_IN_CHUNK_SIZE) {
			const chunk = sessionIds.slice(i, i + SQLITE_IN_CHUNK_SIZE);
			const placeholders = chunk.map(() => '?').join(',');
			const chunkMessages = db
				.prepare(
					`SELECT id, session_id, data, time_created FROM message WHERE session_id IN (${placeholders}) ORDER BY time_created ASC`
				)
				.all(...chunk) as Array<{
				id: string;
				session_id: string;
				data: string;
				time_created: number;
			}>;
			for (const msg of chunkMessages) {
				let list = messagesBySession.get(msg.session_id);
				if (!list) {
					list = [];
					messagesBySession.set(msg.session_id, list);
				}
				list.push(msg);
			}
		}

		interface SessionAggregate {
			row: SqliteSessionRow;
			messageCount: number;
			totalInputTokens: number;
			totalOutputTokens: number;
			totalCacheReadTokens: number;
			totalCacheWriteTokens: number;
			totalCost: number;
			durationSeconds: number;
			byModel: ModelTokenUsage[] | undefined;
			assistantMsgIds: string[];
			userMsgIds: string[];
		}

		// Pass 1: compute message aggregates and collect ordered preview candidates per session
		const aggregates: SessionAggregate[] = [];
		const initialCandidateIds: string[] = [];

		for (const row of rows) {
			const messages = messagesBySession.get(row.id) || [];
			let totalInputTokens = 0;
			let totalOutputTokens = 0;
			let totalCacheReadTokens = 0;
			let totalCacheWriteTokens = 0;
			let totalCost = 0;
			let durationSeconds = 0;
			const modelAcc = new ModelUsageAccumulator();
			const assistantMsgIds: string[] = [];
			const userMsgIds: string[] = [];

			if (messages.length >= 2) {
				const first = messages[0].time_created;
				const last = messages[messages.length - 1].time_created;
				if (first && last) {
					durationSeconds = Math.max(0, Math.floor((last - first) / 1000));
				}
			}

			for (const msg of messages) {
				const data = safeJsonParse<SqliteMessageData>(msg.data);
				if (!data) continue;

				if (data.tokens) {
					totalInputTokens += data.tokens.input || 0;
					totalOutputTokens += data.tokens.output || 0;
					totalCacheReadTokens += data.tokens.cache?.read || 0;
					totalCacheWriteTokens += data.tokens.cache?.write || 0;
				}
				if (data.cost) {
					totalCost += data.cost;
				}
				if (data.tokens || data.cost) {
					modelAcc.add(
						data.modelID,
						{
							inputTokens: data.tokens?.input || 0,
							outputTokens: data.tokens?.output || 0,
							cacheReadTokens: data.tokens?.cache?.read || 0,
							cacheCreationTokens: data.tokens?.cache?.write || 0,
						},
						data.cost
					);
				}

				if (data.role === 'assistant') {
					assistantMsgIds.push(msg.id);
				} else if (data.role === 'user') {
					userMsgIds.push(msg.id);
				}
			}

			if (hasPartTable) {
				for (
					let k = 0;
					k < Math.min(assistantMsgIds.length, INITIAL_ASSISTANT_PREVIEW_CANDIDATES);
					k++
				) {
					initialCandidateIds.push(assistantMsgIds[k]);
				}
				for (let k = 0; k < Math.min(userMsgIds.length, INITIAL_USER_PREVIEW_CANDIDATES); k++) {
					initialCandidateIds.push(userMsgIds[k]);
				}
			}

			aggregates.push({
				row,
				messageCount: messages.length,
				totalInputTokens,
				totalOutputTokens,
				totalCacheReadTokens,
				totalCacheWriteTokens,
				totalCost,
				durationSeconds,
				byModel: modelAcc.isEmpty ? undefined : modelAcc.finalize(),
				assistantMsgIds,
				userMsgIds,
			});
		}

		// Pass 2: query ONLY text preview snippets for initial candidate messages
		const previewByMessageId = new Map<string, string>();
		if (hasPartTable && initialCandidateIds.length > 0) {
			this.fetchMessagePreviewText(db, initialCandidateIds, previewByMessageId);

			// Fallback pass only for sessions whose first few assistant/user messages had no text parts
			const overflowCandidateIds: string[] = [];
			for (const agg of aggregates) {
				const foundAssistant = agg.assistantMsgIds
					.slice(0, INITIAL_ASSISTANT_PREVIEW_CANDIDATES)
					.some((id) => previewByMessageId.has(id));
				if (!foundAssistant && agg.assistantMsgIds.length > INITIAL_ASSISTANT_PREVIEW_CANDIDATES) {
					for (let k = INITIAL_ASSISTANT_PREVIEW_CANDIDATES; k < agg.assistantMsgIds.length; k++) {
						overflowCandidateIds.push(agg.assistantMsgIds[k]);
					}
				}
				const foundUser = agg.userMsgIds
					.slice(0, INITIAL_USER_PREVIEW_CANDIDATES)
					.some((id) => previewByMessageId.has(id));
				if (
					!foundAssistant &&
					!foundUser &&
					agg.userMsgIds.length > INITIAL_USER_PREVIEW_CANDIDATES
				) {
					for (let k = INITIAL_USER_PREVIEW_CANDIDATES; k < agg.userMsgIds.length; k++) {
						overflowCandidateIds.push(agg.userMsgIds[k]);
					}
				}
			}
			if (overflowCandidateIds.length > 0) {
				this.fetchMessagePreviewText(db, overflowCandidateIds, previewByMessageId);
			}
		}

		const sessions: AgentSessionInfo[] = [];
		for (const agg of aggregates) {
			let firstMessage = agg.row.title || '';
			let foundPreview = false;

			for (const msgId of agg.assistantMsgIds) {
				const text = previewByMessageId.get(msgId);
				if (text) {
					firstMessage = text;
					foundPreview = true;
					break;
				}
			}
			if (!foundPreview) {
				for (const msgId of agg.userMsgIds) {
					const text = previewByMessageId.get(msgId);
					if (text) {
						firstMessage = text;
						break;
					}
				}
			}

			const createdAt = agg.row.time_created
				? new Date(agg.row.time_created).toISOString()
				: new Date().toISOString();
			const updatedAt = agg.row.time_updated
				? new Date(agg.row.time_updated).toISOString()
				: createdAt;

			sessions.push({
				sessionId: agg.row.id,
				projectPath,
				timestamp: createdAt,
				modifiedAt: updatedAt,
				firstMessage: firstMessage.slice(0, 200),
				messageCount: agg.messageCount,
				sizeBytes: 0,
				costUsd: agg.totalCost,
				inputTokens: agg.totalInputTokens,
				outputTokens: agg.totalOutputTokens,
				cacheReadTokens: agg.totalCacheReadTokens,
				cacheCreationTokens: agg.totalCacheWriteTokens,
				durationSeconds: agg.durationSeconds,
				byModel: agg.byModel,
			});
		}

		return sessions;
	}

	/**
	 * Convert a single SQLite session row to AgentSessionInfo (no message data)
	 */
	private sqliteRowToSessionInfo(row: SqliteSessionRow, projectPath: string): AgentSessionInfo {
		const createdAt = row.time_created
			? new Date(row.time_created).toISOString()
			: new Date().toISOString();
		const updatedAt = row.time_updated ? new Date(row.time_updated).toISOString() : createdAt;
		return {
			sessionId: row.id,
			projectPath,
			timestamp: createdAt,
			modifiedAt: updatedAt,
			firstMessage: (row.title || '').slice(0, 200),
			messageCount: 0,
			sizeBytes: 0,
			costUsd: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			durationSeconds: 0,
		};
	}

	/**
	 * Load messages for a session from SQLite.
	 * Returns null if the database doesn't exist or lacks the expected schema.
	 * Accepts an optional db handle to avoid re-opening the database.
	 */
	private loadSessionMessagesSqlite(
		sessionId: string,
		existingDb?: Database.Database,
		window?: SessionReadOptions
	): {
		nativeCursor?: number;
		nativeTotal?: number;
		messages: OpenCodeMessage[];
		parts: Map<string, OpenCodePart[]>;
		totalInputTokens: number;
		totalOutputTokens: number;
		totalCacheReadTokens: number;
		totalCacheWriteTokens: number;
		totalCost: number;
	} | null {
		const ownsDb = !existingDb;
		const db = existingDb ?? openOpenCodeDb(this.getDbPath());
		if (!db) return null;

		try {
			if (!tableExists(db, 'message')) return null;

			const messageRows = db
				.prepare(
					'SELECT id, session_id, time_created, time_updated, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC LIMIT ? OFFSET ?'
				)
				.all(sessionId, window?.limit ?? -1, window?.offset ?? 0) as SqliteMessageRow[];

			if (messageRows.length === 0) {
				// Verify session actually exists in SQLite before blocking JSON fallback
				if (tableExists(db, 'session')) {
					const sessionExists = db
						.prepare('SELECT 1 FROM session WHERE id = ? LIMIT 1')
						.get(sessionId);
					if (sessionExists) {
						return {
							...(window
								? {
										nativeCursor: window.offset ?? 0,
										nativeTotal: Number(
											(
												db
													.prepare('SELECT COUNT(*) AS count FROM message WHERE session_id=?')
													.get(sessionId) as { count: number }
											).count
										),
									}
								: {}),
							messages: [],
							parts: new Map(),
							totalInputTokens: 0,
							totalOutputTokens: 0,
							totalCacheReadTokens: 0,
							totalCacheWriteTokens: 0,
							totalCost: 0,
						};
					}
				}
				return null;
			}

			const hasPartTable = tableExists(db, 'part');
			const messages: OpenCodeMessage[] = [];
			const parts = new Map<string, OpenCodePart[]>();
			const messageIds: string[] = [];
			let totalInputTokens = 0;
			let totalOutputTokens = 0;
			let totalCacheReadTokens = 0;
			let totalCacheWriteTokens = 0;
			let totalCost = 0;

			for (const row of messageRows) {
				const data = safeJsonParse<SqliteMessageData>(row.data);
				if (!data) continue;

				const msg: OpenCodeMessage = {
					id: row.id,
					sessionID: sessionId,
					role: data.role || 'user',
					time: { created: row.time_created },
					tokens: data.tokens,
					cost: data.cost,
				};
				messages.push(msg);
				messageIds.push(row.id);
				if (hasPartTable) {
					parts.set(row.id, []);
				}

				if (data.tokens) {
					totalInputTokens += data.tokens.input || 0;
					totalOutputTokens += data.tokens.output || 0;
					totalCacheReadTokens += data.tokens.cache?.read || 0;
					totalCacheWriteTokens += data.tokens.cache?.write || 0;
				}
				if (data.cost) {
					totalCost += data.cost;
				}
			}

			// Batch-load parts for all selected messages in chunks of 500 (instead of N queries)
			if (hasPartTable && messageIds.length > 0) {
				for (let i = 0; i < messageIds.length; i += SQLITE_IN_CHUNK_SIZE) {
					const chunk = messageIds.slice(i, i + SQLITE_IN_CHUNK_SIZE);
					const placeholders = chunk.map(() => '?').join(',');
					const partRows = db
						.prepare(
							`SELECT id, message_id, data FROM part WHERE message_id IN (${placeholders}) ORDER BY time_created ASC`
						)
						.all(...chunk) as Array<{ id: string; message_id: string; data: string }>;

					for (const partRow of partRows) {
						const partData = safeJsonParse<SqlitePartData>(partRow.data);
						if (!partData) continue;
						const list = parts.get(partRow.message_id);
						if (list) {
							list.push({
								id: partRow.id,
								messageID: partRow.message_id,
								type: partData.type || 'text',
								text: partData.text,
								tool: partData.tool,
								state: partData.state,
							});
						}
					}
				}
			}

			return {
				...(window
					? {
							nativeCursor: (window.offset ?? 0) + messageRows.length,
							nativeTotal: Number(
								(
									db
										.prepare('SELECT COUNT(*) AS count FROM message WHERE session_id=?')
										.get(sessionId) as { count: number }
								).count
							),
						}
					: {}),
				messages,
				parts,
				totalInputTokens,
				totalOutputTokens,
				totalCacheReadTokens,
				totalCacheWriteTokens,
				totalCost,
			};
		} catch (error) {
			if (isExpectedSqliteError(error)) {
				logger.warn(`Error loading messages from OpenCode SQLite: ${error}`, LOG_CONTEXT);
				return null;
			}
			logger.error(`Unexpected error loading messages from OpenCode SQLite: ${error}`, LOG_CONTEXT);
			captureException(error instanceof Error ? error : new Error(String(error)));
			throw error;
		} finally {
			if (ownsDb) db.close();
		}
	}

	/**
	 * Load messages for a local session, trying SQLite first then JSON fallback.
	 */
	private async loadMessagesLocal(
		sessionId: string,
		window?: SessionReadOptions
	): Promise<LoadedOpenCodeMessages> {
		const sqliteResult = this.loadSessionMessagesSqlite(sessionId, undefined, window);
		if (sqliteResult) return sqliteResult;
		return this.loadSessionMessages(sessionId, createStorageFs(), window);
	}

	// ─── Merged listing (SQLite + JSON) ─────────────────────────────────────

	async listSessions(
		projectPath: string,
		sshConfig?: SshRemoteConfig
	): Promise<AgentSessionInfo[]> {
		// Use SSH remote access if config provided (JSON only for SSH - no remote SQLite)
		if (sshConfig) {
			return this.listSessionsJson(projectPath, sshConfig);
		}

		// Try SQLite first (v1.2+), then fall back to JSON, merge and dedup
		const sqliteSessions = this.listSessionsSqlite(projectPath);
		const jsonSessions = await this.listSessionsJson(projectPath);

		if (sqliteSessions && sqliteSessions.length > 0) {
			if (jsonSessions.length > 0) {
				// Merge: SQLite is authoritative, add JSON-only sessions
				const sqliteIds = new Set(sqliteSessions.map((s) => s.sessionId));
				const merged = [...sqliteSessions];
				for (const jsonSession of jsonSessions) {
					if (!sqliteIds.has(jsonSession.sessionId)) {
						merged.push(jsonSession);
					}
				}
				BaseSessionStorage.sortSessionsByModifiedDesc(merged);
				logger.info(
					`Merged ${sqliteSessions.length} SQLite + ${merged.length - sqliteSessions.length} JSON-only sessions for: ${projectPath}`,
					LOG_CONTEXT
				);
				return merged;
			}
			return sqliteSessions;
		}

		// SQLite unavailable or empty - use JSON results
		return jsonSessions;
	}

	/**
	 * List sessions from JSON files (pre-v1.2 local or SSH remote).
	 */
	private async listSessionsJson(
		projectPath: string,
		sshConfig?: SshRemoteConfig
	): Promise<AgentSessionInfo[]> {
		const storageFs = createStorageFs(sshConfig);
		const projectId = await this.findProjectId(projectPath, storageFs);
		if (!projectId) return [];

		const isGlobalProject = projectId === 'global';
		const sessionDir = this.getSubDir(storageFs, 'session', projectId);
		const sessionFiles = await storageFs.listJsonFiles(sessionDir);
		if (sessionFiles.length === 0) return [];

		const sessions: AgentSessionInfo[] = [];

		for (const file of sessionFiles) {
			const sessionFilePath = storageFs.pathJoin(sessionDir, file);
			const sessionData = await storageFs.readJson<OpenCodeSession>(sessionFilePath);
			if (!sessionData) continue;

			if (
				isGlobalProject &&
				!isPathUnderProject(sessionData.directory, projectPath, { isRemote: storageFs.isRemote })
			) {
				continue;
			}

			const {
				messages,
				parts,
				totalInputTokens,
				totalOutputTokens,
				totalCacheReadTokens,
				totalCacheWriteTokens,
				totalCost,
				byModel,
			} = await this.loadSessionMessages(sessionData.id, storageFs);

			let firstAssistantMessage = '';
			let firstUserMessage = '';
			for (const msg of messages) {
				const textContent = this.extractTextFromParts(parts.get(msg.id) || []);
				if (!firstUserMessage && msg.role === 'user' && textContent.trim()) {
					firstUserMessage = textContent;
				}
				if (!firstAssistantMessage && msg.role === 'assistant' && textContent.trim()) {
					firstAssistantMessage = textContent;
					break;
				}
			}

			const previewMessage = firstAssistantMessage || firstUserMessage || sessionData.title || '';

			let durationSeconds = 0;
			if (messages.length >= 2) {
				const startTime = messages[0].time?.created || 0;
				const endTime = messages[messages.length - 1].time?.created || 0;
				if (startTime && endTime) {
					durationSeconds = Math.max(0, Math.floor((endTime - startTime) / 1000));
				}
			}

			const fileStat = await storageFs.stat(sessionFilePath);
			const sizeBytes = fileStat?.size ?? 0;

			const createdAt = sessionData.time?.created
				? new Date(sessionData.time.created).toISOString()
				: new Date().toISOString();
			const updatedAt = sessionData.time?.updated
				? new Date(sessionData.time.updated).toISOString()
				: createdAt;

			sessions.push({
				sessionId: sessionData.id,
				projectPath,
				timestamp: createdAt,
				modifiedAt: updatedAt,
				firstMessage: previewMessage.slice(0, 200),
				messageCount: messages.filter((m) => m.role === 'user' || m.role === 'assistant').length,
				sizeBytes,
				costUsd: totalCost,
				inputTokens: totalInputTokens,
				outputTokens: totalOutputTokens,
				cacheReadTokens: totalCacheReadTokens,
				cacheCreationTokens: totalCacheWriteTokens,
				durationSeconds,
				byModel,
			});
		}

		BaseSessionStorage.sortSessionsByModifiedDesc(sessions);

		if (sessions.length > 0 || storageFs.isRemote) {
			logger.info(
				`Found ${sessions.length} OpenCode sessions (${storageFs.isRemote ? 'remote via SSH' : 'JSON'}) for: ${projectPath}`,
				LOG_CONTEXT
			);
		}
		return sessions;
	}

	async readSessionMessages(
		_projectPath: string,
		sessionId: string,
		options?: SessionReadOptions,
		sshConfig?: SshRemoteConfig
	): Promise<SessionMessagesResult> {
		const result = sshConfig
			? await this.loadSessionMessages(sessionId, createStorageFs(sshConfig))
			: await this.loadMessagesLocal(sessionId, options?.nativeWindow ? options : undefined);
		const { messages, parts } = result;

		const sessionMessages: SessionMessage[] = [];

		for (const msg of messages) {
			if (msg.role !== 'user' && msg.role !== 'assistant') continue;

			const msgParts = parts.get(msg.id) || [];
			const textContent = this.extractTextFromParts(msgParts);

			// Extract tool use if present
			const toolParts = msgParts.filter((p) => p.type === 'tool');
			const toolUse = toolParts.length > 0 ? toolParts : undefined;

			if (textContent || toolUse) {
				// Convert Unix timestamp (ms) to ISO string
				const timestamp = msg.time?.created ? new Date(msg.time.created).toISOString() : '';

				sessionMessages.push({
					type: msg.role,
					role: msg.role,
					content: textContent,
					timestamp,
					uuid: msg.id,
					toolUse,
				});
			}
		}

		if (
			options?.nativeWindow &&
			'nativeCursor' in result &&
			typeof result.nativeCursor === 'number' &&
			'nativeTotal' in result &&
			typeof result.nativeTotal === 'number'
		)
			return {
				messages: sessionMessages,
				total: result.nativeTotal,
				hasMore: result.nativeCursor < result.nativeTotal,
				nativeCursor: result.nativeCursor,
			};
		return BaseSessionStorage.applyMessagePagination(sessionMessages, options);
	}

	getSessionPath(
		_projectPath: string,
		sessionId: string,
		sshConfig?: SshRemoteConfig
	): string | null {
		const storageFs = createStorageFs(sshConfig);
		if (storageFs.isRemote) {
			return this.getSubDir(storageFs, 'message', sessionId);
		}
		const dbPath = this.getDbPath();
		if (sessionExistsInSqlite(sessionId, dbPath)) {
			return dbPath;
		}
		return this.getSubDir(storageFs, 'message', sessionId);
	}

	async deleteMessagePair(
		_projectPath: string,
		sessionId: string,
		userMessageUuid: string,
		fallbackContent?: string,
		sshConfig?: SshRemoteConfig
	): Promise<DeleteMessagePairResult> {
		// Delete operations on remote sessions are not supported
		if (sshConfig) {
			logger.warn('Delete message pair not supported for SSH remote sessions', LOG_CONTEXT);
			return { success: false, error: 'Delete not supported for remote sessions' };
		}

		try {
			// Deletion not supported for SQLite sessions (DB opened read-only)
			if (sessionExistsInSqlite(sessionId, this.getDbPath())) {
				logger.warn(
					'Delete message pair not supported for SQLite-backed OpenCode sessions',
					LOG_CONTEXT
				);
				return {
					success: false,
					error: 'Delete not supported for OpenCode v1.2+ SQLite sessions',
				};
			}

			// Load all messages for the session (JSON files)
			const localFs = createStorageFs();
			const { messages, parts } = await this.loadSessionMessages(sessionId, localFs);

			if (messages.length === 0) {
				logger.warn('No messages found in OpenCode session', LOG_CONTEXT, { sessionId });
				return { success: false, error: 'No messages found in session' };
			}

			// Find the target user message
			let userMessageIndex = -1;
			let targetMessage: OpenCodeMessage | null = null;

			// First try matching by UUID (message ID)
			for (let i = 0; i < messages.length; i++) {
				if (messages[i].id === userMessageUuid && messages[i].role === 'user') {
					userMessageIndex = i;
					targetMessage = messages[i];
					break;
				}
			}

			// Fallback: try content match
			if (userMessageIndex === -1 && fallbackContent) {
				const normalizedFallback = fallbackContent.trim().toLowerCase();

				for (let i = messages.length - 1; i >= 0; i--) {
					if (messages[i].role === 'user') {
						const msgParts = parts.get(messages[i].id) || [];
						const textContent = this.extractTextFromParts(msgParts);
						if (textContent.trim().toLowerCase() === normalizedFallback) {
							userMessageIndex = i;
							targetMessage = messages[i];
							logger.info('Found OpenCode message by content match', LOG_CONTEXT, {
								sessionId,
								index: i,
							});
							break;
						}
					}
				}
			}

			if (userMessageIndex === -1 || !targetMessage) {
				logger.warn('User message not found for deletion in OpenCode session', LOG_CONTEXT, {
					sessionId,
					userMessageUuid,
					hasFallback: !!fallbackContent,
				});
				return MESSAGE_NOT_IN_TRANSCRIPT;
			}

			// Find all messages to delete (user message + following assistant messages until next user)
			const messagesToDelete: OpenCodeMessage[] = [targetMessage];
			const toolPartsBeingDeleted: OpenCodePart[] = [];

			for (let i = userMessageIndex + 1; i < messages.length; i++) {
				if (messages[i].role === 'user') {
					break;
				}
				messagesToDelete.push(messages[i]);

				// Collect tool parts from messages being deleted
				const msgParts = parts.get(messages[i].id) || [];
				for (const part of msgParts) {
					if (part.type === 'tool') {
						toolPartsBeingDeleted.push(part);
					}
				}
			}

			// Delete message files and their associated parts
			let filesDeleted = 0;
			const messageDir = this.getSubDir(localFs, 'message', sessionId);

			for (const msg of messagesToDelete) {
				// Delete message file
				const messageFile = path.join(messageDir, `${msg.id}.json`);
				try {
					await fs.unlink(messageFile);
					filesDeleted++;
				} catch {
					// File may not exist
				}

				// Delete all part files for this message
				const partDir = this.getSubDir(localFs, 'part', msg.id);
				try {
					const partFiles = await localFs.listJsonFiles(partDir);
					for (const partFile of partFiles) {
						await fs.unlink(path.join(partDir, partFile));
						filesDeleted++;
					}
					// Try to remove the part directory if empty
					try {
						await fs.rmdir(partDir);
					} catch {
						// Directory may not be empty or may not exist
					}
				} catch {
					// Part directory may not exist
				}
			}

			// If we deleted tool parts, we need to clean up any orphaned tool references
			// in remaining messages. OpenCode stores tool state in parts, so we need to
			// check if any remaining messages reference the deleted tools.
			if (toolPartsBeingDeleted.length > 0) {
				const deletedToolIds = new Set(toolPartsBeingDeleted.map((p) => p.id));

				// Scan remaining messages for tool parts that might reference deleted tools
				for (const msg of messages) {
					if (messagesToDelete.includes(msg)) continue;

					const msgParts = parts.get(msg.id) || [];
					const partDir = this.getSubDir(localFs, 'part', msg.id);

					for (const part of msgParts) {
						// Check if this is a tool part that references a deleted tool
						// OpenCode tool parts may have state.input or state.output referencing other tool IDs
						if (part.type === 'tool' && part.state) {
							const stateStr = JSON.stringify(part.state);
							for (const deletedId of deletedToolIds) {
								if (stateStr.includes(deletedId)) {
									// This part references a deleted tool, remove it
									try {
										await fs.unlink(path.join(partDir, `${part.id}.json`));
										filesDeleted++;
										logger.info('Removed orphaned tool part reference', LOG_CONTEXT, {
											sessionId,
											partId: part.id,
											referencedDeletedTool: deletedId,
										});
									} catch {
										// Part file may not exist
									}
									break;
								}
							}
						}
					}
				}

				logger.info('Cleaned up tool parts in OpenCode session', LOG_CONTEXT, {
					sessionId,
					deletedToolIds: Array.from(deletedToolIds),
				});
			}

			logger.info('Deleted message pair from OpenCode session', LOG_CONTEXT, {
				sessionId,
				userMessageUuid,
				messagesDeleted: messagesToDelete.length,
				filesDeleted,
			});

			return { success: true, linesRemoved: filesDeleted };
		} catch (error) {
			logger.error('Error deleting message pair from OpenCode session', LOG_CONTEXT, {
				sessionId,
				error,
			});
			captureException(error, { operation: 'opencodeStorage:deleteMessagePair', sessionId });
			return { success: false, error: String(error) };
		}
	}
}
