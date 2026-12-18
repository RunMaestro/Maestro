// Agent Sessions Service for CLI
// Reads Claude Code session files directly from disk without Electron dependencies.
// Supports listing sessions for an agent with sorting, limiting, and keyword search.

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { encodeClaudeProjectPath } from '../../shared/pathUtils';
import { getStoreFilePath } from './storage';
import {
	computeClaudeUsageWithSubagents,
	readClaudeSubagentTranscriptsSync,
} from '../../shared/claudeSessionUsage';
import { scanClaudeTranscriptSummary } from '../../shared/claudeTranscriptMessages';

// ============================================================================
// Constants (inlined from main/constants.ts to avoid Electron dependencies)
// ============================================================================

const PARSE_LIMITS = {
	FIRST_MESSAGE_SCAN_LINES: 20,
	LAST_TIMESTAMP_SCAN_LINES: 10,
	FIRST_MESSAGE_PREVIEW_LENGTH: 200,
} as const;

// ============================================================================
// Types
// ============================================================================

export interface AgentSessionInfo {
	sessionId: string;
	sessionName?: string;
	projectPath: string;
	timestamp: string;
	modifiedAt: string;
	firstMessage: string;
	messageCount: number;
	sizeBytes: number;
	costUsd: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	durationSeconds: number;
	origin?: string;
	starred?: boolean;
}

export interface ListSessionsOptions {
	limit?: number;
	skip?: number;
	search?: string;
	/**
	 * The agent's Claude config dir (`resolveAgentAccountDir`). Lists that
	 * account's pool; omitted reads the default `~/.claude`.
	 */
	configDir?: string;
}

export interface ListSessionsResult {
	sessions: AgentSessionInfo[];
	totalCount: number;
	filteredCount: number;
}

// ============================================================================
// Origins Store (read from Electron Store JSON on disk)
// ============================================================================

interface StoredOriginData {
	origin?: string;
	sessionName?: string;
	starred?: boolean;
	contextUsage?: number;
}

interface OriginsStore {
	origins: Record<string, Record<string, string | StoredOriginData>>;
}

/**
 * The desktop's `maestro-claude-session-origins` store. It moves with a custom
 * Storage Location, so its directory comes from the CLI's synced-store rule.
 */
const CLAUDE_SESSION_ORIGINS_FILE = 'maestro-claude-session-origins.json';

function readOriginsStore(): OriginsStore {
	const filePath = getStoreFilePath(CLAUDE_SESSION_ORIGINS_FILE);

	try {
		const content = fs.readFileSync(filePath, 'utf-8');
		return JSON.parse(content) as OriginsStore;
	} catch {
		return { origins: {} };
	}
}

function getSessionOriginInfo(
	originsStore: OriginsStore,
	projectPath: string,
	sessionId: string
): { sessionName?: string; origin?: string; starred?: boolean } {
	const projectOrigins = originsStore.origins[projectPath];
	if (!projectOrigins) return {};

	const data = projectOrigins[sessionId];
	if (!data) return {};

	if (typeof data === 'string') {
		return { origin: data };
	}

	return {
		origin: data.origin,
		sessionName: data.sessionName,
		starred: data.starred,
	};
}

// ============================================================================
// Session Parsing
// ============================================================================

function parseSessionContent(
	content: string,
	sessionId: string,
	projectPath: string,
	stats: { size: number; mtimeMs: number },
	subagentContents: readonly string[]
): AgentSessionInfo | null {
	try {
		const { firstMessage, timestamp, durationSeconds, messageCount } = scanClaudeTranscriptSummary(
			content,
			stats.mtimeMs,
			{
				firstMessageScanLines: PARSE_LIMITS.FIRST_MESSAGE_SCAN_LINES,
				lastTimestampScanLines: PARSE_LIMITS.LAST_TIMESTAMP_SCAN_LINES,
				previewLength: PARSE_LIMITS.FIRST_MESSAGE_PREVIEW_LENGTH,
				preferAssistantPreview: true,
			}
		);

		// Per-model token + cost extraction (a session may mix models).
		const {
			inputTokens: totalInputTokens,
			outputTokens: totalOutputTokens,
			cacheReadTokens: totalCacheReadTokens,
			cacheCreationTokens: totalCacheCreationTokens,
			costUsd,
		} = computeClaudeUsageWithSubagents(content, subagentContents);

		return {
			sessionId,
			projectPath,
			timestamp,
			modifiedAt: new Date(stats.mtimeMs).toISOString(),
			firstMessage,
			messageCount,
			sizeBytes: stats.size,
			costUsd,
			inputTokens: totalInputTokens,
			outputTokens: totalOutputTokens,
			cacheReadTokens: totalCacheReadTokens,
			cacheCreationTokens: totalCacheCreationTokens,
			durationSeconds,
		};
	} catch {
		return null;
	}
}

// ============================================================================
// Public API
// ============================================================================

/**
 * List sessions for a given project path (Claude Code only).
 * Reads .jsonl files from ~/.claude/projects/<encoded-path>/ and returns
 * session metadata sorted by modified date (newest first).
 *
 * @param projectPath - Absolute project directory path (from Maestro session cwd)
 * @param options - Limit and search options
 * @returns List of sessions with metadata
 */
export function listClaudeSessions(
	projectPath: string,
	options: ListSessionsOptions = {}
): ListSessionsResult {
	const { limit = 25, skip = 0, search, configDir } = options;

	const encodedPath = encodeClaudeProjectPath(projectPath);
	const projectDir = path.join(
		configDir ?? path.join(os.homedir(), '.claude'),
		'projects',
		encodedPath
	);

	// Check if the directory exists
	if (!fs.existsSync(projectDir)) {
		return { sessions: [], totalCount: 0, filteredCount: 0 };
	}

	// List all .jsonl files
	const files = fs.readdirSync(projectDir).filter((f) => f.endsWith('.jsonl'));

	// Pass 1: stat all .jsonl files, drop empty (0-byte) files, and sort by
	// modified date descending BEFORE reading/parsing any transcript bodies.
	const candidates: Array<{
		sessionId: string;
		filePath: string;
		size: number;
		mtimeMs: number;
	}> = [];
	for (const filename of files) {
		const sessionId = filename.slice(0, -'.jsonl'.length);
		const filePath = path.join(projectDir, filename);

		try {
			const stats = fs.statSync(filePath);
			if (stats.size === 0) continue; // Skip empty files
			candidates.push({
				sessionId,
				filePath,
				size: stats.size,
				mtimeMs: stats.mtimeMs,
			});
		} catch {
			// Skip files that can't be stat'd
		}
	}

	// Sort by modified date (newest first)
	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

	// Read origins store for session names
	const originsStore = readOriginsStore();

	const readCandidate = (candidate: (typeof candidates)[number]): AgentSessionInfo | null => {
		try {
			const content = fs.readFileSync(candidate.filePath, 'utf-8');
			const session = parseSessionContent(
				content,
				candidate.sessionId,
				projectPath,
				{ size: candidate.size, mtimeMs: candidate.mtimeMs },
				readClaudeSubagentTranscriptsSync(candidate.filePath)
			);
			if (!session) return null;
			// Attach origin info
			const originInfo = getSessionOriginInfo(originsStore, projectPath, candidate.sessionId);
			session.sessionName = originInfo.sessionName;
			session.origin = originInfo.origin;
			session.starred = originInfo.starred;
			return session;
		} catch {
			// Skip files that can't be read
			return null;
		}
	};

	// Read all non-empty candidates in newest-first order so `totalCount`,
	// `filteredCount`, and `--skip`/`--limit` offsets are computed from the exact
	// readable session set and never shift across pages when unreadable files exist.
	const sessions: AgentSessionInfo[] = [];
	for (const candidate of candidates) {
		const session = readCandidate(candidate);
		if (session) {
			sessions.push(session);
		}
	}

	const totalCount = sessions.length;

	// Apply keyword search filter when provided
	let filtered = sessions;
	if (search) {
		const searchLower = search.toLowerCase();
		filtered = sessions.filter((s) => {
			// Search in session name
			if (s.sessionName?.toLowerCase().includes(searchLower)) return true;
			// Search in first message preview
			if (s.firstMessage.toLowerCase().includes(searchLower)) return true;
			return false;
		});
	}

	const filteredCount = filtered.length;

	// Apply skip and limit for pagination
	const paginated = filtered.slice(skip, skip + limit);

	return { sessions: paginated, totalCount, filteredCount };
}
