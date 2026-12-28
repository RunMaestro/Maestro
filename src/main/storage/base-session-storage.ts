/**
 * Base Session Storage
 *
 * Abstract base class for agent session storage implementations.
 * Provides shared logic for pagination, search mode dispatch, and
 * match preview extraction, eliminating duplication across agents.
 *
 * Subclasses must implement:
 * - listSessions() - agent-specific session discovery and metadata parsing
 * - readSessionMessages() - agent-specific message loading and normalization
 * - getSessionPath() - agent-specific path resolution
 * - deleteMessagePair() - agent-specific message deletion
 * - getSearchableMessages() - load messages for search in agent-specific format
 *
 * Subclasses inherit:
 * - listSessionsPaginated() - cursor-based pagination over listSessions()
 * - searchSessions() - full-text search with configurable mode
 */

import path from 'path';
import type { ToolType, SshRemoteConfig } from '../../shared/types';
import { logger } from '../utils/logger';
import type {
	AgentSessionStorage,
	AgentSessionInfo,
	AgentSessionOrigin,
	DeleteMessagePairResult,
	PaginatedSessionsResult,
	SessionMessagesResult,
	SessionSearchResult,
	SessionSearchMode,
	SessionListOptions,
	SessionReadOptions,
	SessionMessage,
} from '../agents/session-storage';

const TRAILING_SEP_RE = new RegExp(`${path.sep.replace('\\', '\\\\')}+$`);

/**
 * Normalize a project or working-directory path for comparison.
 * Local paths are resolved and stripped of trailing separators; remote POSIX
 * paths are stripped of trailing forward slashes without touching local drives.
 */
export function normalizePathForProjectMatch(targetPath: string, isRemote = false): string {
	if (isRemote) {
		const stripped = targetPath.replace(/\/+$/, '');
		return stripped || targetPath;
	}
	const resolved = path.resolve(targetPath);
	const stripped = resolved.replace(TRAILING_SEP_RE, '');
	return stripped || resolved;
}

/**
 * Check whether `candidatePath` matches `projectPath` (exact or subdirectory).
 * When `bidirectional` is true, also matches when `projectPath` is inside `candidatePath`.
 */
export function isPathUnderProject(
	candidatePath: string | undefined,
	projectPath: string,
	options?: { isRemote?: boolean; bidirectional?: boolean }
): boolean {
	if (!candidatePath) return false;
	const isRemote = options?.isRemote === true;
	const sep = isRemote ? '/' : path.sep;
	const normCandidate = normalizePathForProjectMatch(candidatePath, isRemote);
	const normProject = normalizePathForProjectMatch(projectPath, isRemote);
	if (normCandidate === normProject) return true;
	const projectPrefix = normProject.endsWith(sep) ? normProject : `${normProject}${sep}`;
	if (normCandidate.startsWith(projectPrefix)) return true;
	if (options?.bidirectional) {
		const candPrefix = normCandidate.endsWith(sep) ? normCandidate : `${normCandidate}${sep}`;
		if (normProject.startsWith(candPrefix)) return true;
	}
	return false;
}

/** Shape of a persisted session origin entry in `claudeSessionOrigins` store. */
export type StoredSessionOriginRecord =
	| AgentSessionOrigin
	| {
			origin?: AgentSessionOrigin;
			sessionName?: string;
			starred?: boolean;
	  };

/**
 * Builds the page `applyMessagePagination` would return while holding only the
 * messages that page can contain.
 *
 * Pages are counted from the NEWEST message backwards, so the page is always
 * inside the last `offset + limit` messages. A reader that streams a
 * transcript pushes every message in file order; everything older than that
 * window is dropped as it falls out, and only the count survives. Memory then
 * tracks the page size instead of the transcript size, which is what keeps a
 * resume or scroll-back of a multi-hundred-MB transcript from exhausting the
 * main-process heap (#1862).
 *
 * Messages are addressed by their position in the whole transcript, so a
 * reader can still patch an earlier message (Codex merges a tool's output into
 * its call) when that message is inside the window.
 */
export class MessagePageCollector {
	private readonly offset: number;
	private readonly limit: number;
	/** Messages that can still land in the page; the newest is last. */
	private readonly keep: number;
	private window: SessionMessage[] = [];
	private total = 0;

	constructor(options?: SessionReadOptions) {
		this.offset = options?.offset ?? 0;
		this.limit = options?.limit ?? 20;
		this.keep = Math.max(0, this.offset) + Math.max(0, this.limit);
	}

	/** Append the next message in transcript order. Returns its position. */
	push(message: SessionMessage): number {
		this.window.push(message);
		this.total += 1;
		// Trim in batches, not per push: shifting the array on every message
		// would make a long transcript quadratic.
		if (this.window.length > this.keep * 2 + 64) {
			this.window = this.window.slice(this.window.length - this.keep);
		}
		return this.total - 1;
	}

	/**
	 * Replace the message at `position` when it is still held. A message that
	 * already fell out of the window is older than any page this read can
	 * return, so there is nothing to update.
	 */
	update(position: number, updater: (message: SessionMessage) => SessionMessage): void {
		const index = position - (this.total - this.window.length);
		if (index < 0 || index >= this.window.length) return;
		this.window[index] = updater(this.window[index]);
	}

	result(): SessionMessagesResult {
		// When offset >= total, there are no messages left to return
		if (this.offset >= this.total) {
			return { messages: [], total: this.total, hasMore: false };
		}

		const endIndex = this.total - this.offset;
		const startIndex = Math.max(0, endIndex - this.limit);
		const base = this.total - this.window.length;

		return {
			messages: this.window.slice(startIndex - base, endIndex - base),
			total: this.total,
			hasMore: startIndex > 0,
		};
	}
}

/**
 * A simplified message representation for search purposes.
 * Subclasses provide these from their agent-specific message format.
 */
export interface SearchableMessage {
	role: 'user' | 'assistant';
	textContent: string;
}

/**
 * Abstract base class for session storage implementations.
 * Provides shared pagination, search, and utility methods.
 */
export abstract class BaseSessionStorage implements AgentSessionStorage {
	abstract readonly agentId: ToolType;

	abstract listSessions(
		projectPath: string,
		sshConfig?: SshRemoteConfig
	): Promise<AgentSessionInfo[]>;

	abstract readSessionMessages(
		projectPath: string,
		sessionId: string,
		options?: SessionReadOptions,
		sshConfig?: SshRemoteConfig
	): Promise<SessionMessagesResult>;

	abstract getSessionPath(
		projectPath: string,
		sessionId: string,
		sshConfig?: SshRemoteConfig
	): string | null;

	abstract deleteMessagePair(
		projectPath: string,
		sessionId: string,
		userMessageUuid: string,
		fallbackContent?: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): Promise<DeleteMessagePairResult>;

	/**
	 * Load messages from a session in a simplified format for search.
	 * Defaults to reading all messages via `readSessionMessages()` and filtering
	 * user/assistant entries with non-empty text; subclasses may override for
	 * faster or format-specific extraction.
	 */
	protected async getSearchableMessages(
		sessionId: string,
		projectPath: string,
		sshConfig?: SshRemoteConfig
	): Promise<SearchableMessage[]> {
		const { messages } = await this.readSessionMessages(
			projectPath,
			sessionId,
			{ offset: 0, limit: Number.MAX_SAFE_INTEGER },
			sshConfig
		);
		return BaseSessionStorage.toSearchableMessages(messages);
	}

	/**
	 * Cursor-based pagination over listSessions() results.
	 * Shared across all storage implementations.
	 */
	async listSessionsPaginated(
		projectPath: string,
		options?: SessionListOptions,
		sshConfig?: SshRemoteConfig
	): Promise<PaginatedSessionsResult> {
		const allSessions = await this.listSessions(projectPath, sshConfig);
		return BaseSessionStorage.paginateSessions(allSessions, options);
	}

	/**
	 * Full-text search across sessions with configurable search mode.
	 * Delegates message loading to getSearchableMessages() (agent-specific).
	 */
	async searchSessions(
		projectPath: string,
		query: string,
		searchMode: SessionSearchMode,
		sshConfig?: SshRemoteConfig
	): Promise<SessionSearchResult[]> {
		if (!query.trim()) {
			return [];
		}

		const sessions = await this.listSessions(projectPath, sshConfig);
		const searchLower = query.toLowerCase();
		const results: SessionSearchResult[] = [];

		for (const session of sessions) {
			// Title match: check session metadata (sessionName / firstMessage) independently
			const titleText = (session.sessionName || session.firstMessage || '').toLowerCase();
			const titleMatch = titleText.includes(searchLower);
			let matchPreview = '';

			if (titleMatch) {
				matchPreview = BaseSessionStorage.extractMatchPreview(
					session.sessionName || session.firstMessage || '',
					titleText,
					searchLower,
					query.length
				);
			}

			// Title-only searches never inspect message bodies; skip reading transcripts from disk.
			if (searchMode === 'title') {
				const result = BaseSessionStorage.resolveSearchMode(
					searchMode,
					session.sessionId,
					titleMatch,
					0,
					0,
					matchPreview
				);
				if (result) results.push(result);
				continue;
			}

			let messages: SearchableMessage[];
			try {
				messages = await this.getSearchableMessages(session.sessionId, projectPath, sshConfig);
			} catch (error) {
				const errMsg = error instanceof Error ? error.message : String(error);
				logger.warn(
					`searchSessions: failed to load messages for session "${session.sessionId}": ${errMsg}`,
					'BaseSessionStorage'
				);
				continue;
			}

			let userMatches = 0;
			let assistantMatches = 0;

			for (const msg of messages) {
				const textLower = msg.textContent.toLowerCase();

				if (msg.role === 'user' && textLower.includes(searchLower)) {
					userMatches++;
					if (!matchPreview && (searchMode === 'user' || searchMode === 'all')) {
						matchPreview = BaseSessionStorage.extractMatchPreview(
							msg.textContent,
							textLower,
							searchLower,
							query.length
						);
					}
				}

				if (msg.role === 'assistant' && textLower.includes(searchLower)) {
					assistantMatches++;
					if (!matchPreview && (searchMode === 'assistant' || searchMode === 'all')) {
						matchPreview = BaseSessionStorage.extractMatchPreview(
							msg.textContent,
							textLower,
							searchLower,
							query.length
						);
					}
				}
			}

			const result = BaseSessionStorage.resolveSearchMode(
				searchMode,
				session.sessionId,
				titleMatch,
				userMatches,
				assistantMatches,
				matchPreview
			);

			if (result) {
				results.push(result);
			}
		}

		return results;
	}

	// ========================================================================
	// Static utility methods (shared logic, no instance state needed)
	// ========================================================================

	/** Convert `SessionMessage[]` into non-empty user/assistant `SearchableMessage[]`. */
	static toSearchableMessages(messages: SessionMessage[]): SearchableMessage[] {
		return messages
			.filter((message) => message.role === 'user' || message.role === 'assistant')
			.map((message) => ({
				role: message.role as 'user' | 'assistant',
				textContent: message.content,
			}))
			.filter((message) => message.textContent.trim().length > 0);
	}

	/** Sort sessions in place by `modifiedAt` descending (newest first). */
	static sortSessionsByModifiedDesc<T extends { modifiedAt: string }>(sessions: T[]): T[] {
		return sessions.sort(
			(a, b) => new Date(b.modifiedAt).getTime() - new Date(a.modifiedAt).getTime()
		);
	}

	/** Attach a single persisted origin/name/starred record to a session info object. */
	static attachOriginInfo(
		session: AgentSessionInfo,
		originData: StoredSessionOriginRecord | undefined
	): AgentSessionInfo {
		if (!originData) return session;
		const origin = typeof originData === 'string' ? originData : originData.origin;
		const sessionName = typeof originData === 'object' ? originData.sessionName : undefined;
		const starred = typeof originData === 'object' ? originData.starred : undefined;
		return {
			...session,
			...(origin !== undefined ? { origin } : {}),
			...(sessionName !== undefined ? { sessionName } : {}),
			...(starred !== undefined ? { starred } : {}),
		};
	}

	/** Attach persisted origin records across a batch of sessions using raw or normalized project keys. */
	static attachOriginsToSessions(
		sessions: AgentSessionInfo[],
		originsByProject: Record<string, Record<string, StoredSessionOriginRecord>>,
		projectPath: string
	): AgentSessionInfo[] {
		const normalizedProject = normalizePathForProjectMatch(projectPath);
		return sessions.map((session) => {
			const record =
				originsByProject[projectPath]?.[session.sessionId] ??
				originsByProject[normalizedProject]?.[session.sessionId] ??
				originsByProject[session.projectPath]?.[session.sessionId] ??
				(session.projectPath
					? originsByProject[normalizePathForProjectMatch(session.projectPath)]?.[session.sessionId]
					: undefined);
			return BaseSessionStorage.attachOriginInfo(session, record);
		});
	}

	/**
	 * Paginate a pre-sorted list of sessions using cursor-based pagination.
	 */
	static paginateSessions(
		allSessions: AgentSessionInfo[],
		options?: SessionListOptions
	): PaginatedSessionsResult {
		const { cursor, limit = 100 } = options || {};

		let startIndex = 0;
		if (cursor) {
			const cursorIndex = allSessions.findIndex((s) => s.sessionId === cursor);
			startIndex = cursorIndex >= 0 ? cursorIndex + 1 : 0;
		}

		const pageSessions = allSessions.slice(startIndex, startIndex + limit);
		const hasMore = startIndex + limit < allSessions.length;
		const nextCursor = hasMore ? pageSessions[pageSessions.length - 1]?.sessionId : null;

		return {
			sessions: pageSessions,
			hasMore,
			totalCount: allSessions.length,
			nextCursor,
		};
	}

	/**
	 * Apply offset and limit for lazy-loading message results.
	 * Messages are loaded from the end (most recent first).
	 */
	static applyMessagePagination(
		allMessages: SessionMessage[],
		options?: SessionReadOptions
	): SessionMessagesResult {
		const page = new MessagePageCollector(options);
		for (const message of allMessages) page.push(message);
		return page.result();
	}

	/**
	 * Extract a preview snippet around a search match. Asymmetric by default:
	 * short lead, long trail, so the matched keyword stays visible when the
	 * UI truncates the preview with `text-overflow: ellipsis`.
	 */
	static extractMatchPreview(
		originalText: string,
		lowerText: string,
		searchLower: string,
		queryLength: number,
		leadChars: number = 20,
		trailChars: number = 120
	): string {
		const idx = lowerText.indexOf(searchLower);
		if (idx < 0) return '';

		const start = Math.max(0, idx - leadChars);
		const end = Math.min(originalText.length, idx + queryLength + trailChars);
		return (
			(start > 0 ? '...' : '') +
			originalText.slice(start, end) +
			(end < originalText.length ? '...' : '')
		);
	}

	/**
	 * Resolve search mode into a result, applying the mode-specific logic.
	 * Returns null if no match for the given mode.
	 */
	static resolveSearchMode(
		searchMode: SessionSearchMode,
		sessionId: string,
		titleMatch: boolean,
		userMatches: number,
		assistantMatches: number,
		matchPreview: string
	): SessionSearchResult | null {
		let matches = false;
		let matchType: 'title' | 'user' | 'assistant' = 'title';
		let matchCount = 0;

		switch (searchMode) {
			case 'title':
				matches = titleMatch;
				matchType = 'title';
				matchCount = titleMatch ? 1 : 0;
				break;
			case 'user':
				matches = userMatches > 0;
				matchType = 'user';
				matchCount = userMatches;
				break;
			case 'assistant':
				matches = assistantMatches > 0;
				matchType = 'assistant';
				matchCount = assistantMatches;
				break;
			case 'all':
				matches = titleMatch || userMatches > 0 || assistantMatches > 0;
				matchType = titleMatch ? 'title' : userMatches > 0 ? 'user' : 'assistant';
				matchCount = userMatches + assistantMatches;
				break;
		}

		if (!matches) return null;

		return {
			sessionId,
			matchType,
			matchPreview,
			matchCount,
		};
	}
}
