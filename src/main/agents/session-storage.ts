/**
 * Agent Session Storage Interface
 *
 * This module defines the abstract interface for agent session storage.
 * Different AI agents (Claude Code, OpenCode, etc.) store their sessions
 * differently. This interface provides a common abstraction layer.
 *
 * Usage:
 * ```typescript
 * const storage = getSessionStorage('claude-code');
 * if (storage) {
 *   const sessions = await storage.listSessions('/path/to/project');
 * }
 * ```
 */

import type { ToolType, SshRemoteConfig, UsageAccounting } from '../../shared/types';
import type { ModelTokenUsage } from '../../shared/tokenUsage';
import type { TokenSpeedBucket } from '../../shared/tokenSpeed';
import type { NativeSessionBinding } from '../../shared/maestro-lib/agents/providerSwap';
import type { CapabilityAgent } from '../../shared/acp/capabilities';
import { isValidAgentId } from '../../shared/agentIds';
import { logger } from '../utils/logger';

const LOG_CONTEXT = '[AgentSessionStorage]';

/**
 * Session origin types - indicates how the session was created
 */
export type AgentSessionOrigin = 'user' | 'auto' | 'relay';

/**
 * Session message from agent session files
 * Represents a single message in a conversation
 */
export interface SessionMessage {
	type: string;
	role?: string;
	content: string;
	timestamp: string;
	uuid: string;
	toolUse?: unknown;
	/** Provider source-line provenance. The native view supplies raw text without
	 * its newline delimiter; derived messages may reference the same line without
	 * repeating raw bytes. This is not a whole-file archive. Exporters must redact
	 * before disclosure; this is evidence, never executable input.
	 */
	native?: { provider: string; line: number; raw?: string; issues?: string[] };
	/** Native tool-result linkage (never inferred from the tool name). */
	toolCallId?: string;
	/** References retained without fetching URLs or opening provider-owned paths. */
	imageReferences?: string[];
	/**
	 * Base64 data URLs for any image content blocks attached to the message
	 * (e.g. user-pasted screenshots). Reconstructed from the transcript so a
	 * resumed/reopened tab can re-render images instead of falling back to the
	 * agent's synthetic `[Image: ...]` text placeholder.
	 */
	images?: string[];
}

/**
 * Agent session metadata
 * Contains summary information about a session without loading all messages
 */
export interface AgentSessionInfo {
	sessionId: string;
	projectPath: string;
	timestamp: string;
	modifiedAt: string;
	firstMessage: string;
	messageCount: number;
	sizeBytes: number;
	/** Cost in USD - optional, only provided by agents that support cost tracking */
	costUsd?: number;
	/** Native lifetime accounting, including unknown/partial amounts and raw model IDs.
	 * Numeric legacy fields are display projections; these snapshots are not turn deltas.
	 */
	accounting?: UsageAccounting;
	/** Opaque provider metadata, including schema/fork ancestry. Never use it to
	 * redirect reads or execute historical actions; exporters must redact it.
	 */
	nativeMetadata?: {
		provider: string;
		summaryStatus: 'available' | 'unavailable' | 'invalid';
		summary?: Record<string, unknown>;
		/** Individual file observations, not an atomic cross-file snapshot. */
		sources?: Record<string, NonNullable<SessionMessagesResult['source']>>;
		/**
		 * Grok: what the session's prompt_context.json records about native memory
		 * and the AGENTS.md files its system prompt was rendered from. Observed
		 * facts only: no file content is read, and a path outside the account or
		 * project root is dropped (counted in droppedPaths). Absent when the file
		 * is missing or malformed.
		 */
		nativeMemory?: {
			memoryEnabled?: boolean;
			globalMemoryPath?: string;
			workspaceMemoryPath?: string;
			agentsMdFiles?: string[];
			promptMode?: string;
			nonInteractive?: boolean;
			droppedPaths: number;
		};
	};
	inputTokens: number;
	outputTokens: number;
	/** Known reasoning tokens are a subset of output, never additional spend. */
	reasoningTokens?: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	/**
	 * Per-model token/cost split summing to the session totals above. Optional
	 * because most callers only need the totals; populated by storages that can
	 * recover the model id from their transcript (claude/opencode/copilot inline,
	 * codex/factory as a single session-model bucket) for the Cost & Tokens
	 * dashboard. Absent means "not computed", not "no models".
	 */
	byModel?: ModelTokenUsage[];
	/**
	 * Per-API-call throughput, bucketed per local hour and model. Only storages
	 * whose transcripts time each call (claude, codex) populate it; absent means
	 * "not measurable", which the dashboard reports rather than counting as zero.
	 */
	speed?: TokenSpeedBucket[];
	durationSeconds: number;
	origin?: AgentSessionOrigin;
	sessionName?: string;
	starred?: boolean;
}

/**
 * Paginated session list result
 */
export interface PaginatedSessionsResult {
	sessions: AgentSessionInfo[];
	hasMore: boolean;
	totalCount: number;
	nextCursor: string | null;
}

/**
 * Session messages result with pagination info
 */
export interface SessionMessagesResult {
	/** Observed ownership, independent of source completeness. An adapter may
	 * return the caller's binding only after validating the actual native source
	 * account, cwd and ID against it. Missing/unknown is never proof of ownership.
	 * The IPC boundary also rechecks the owner and executing endpoint after I/O.
	 */
	nativeSessionBinding?: NativeSessionBinding;
	messages: SessionMessage[];
	total: number;
	hasMore: boolean;
	/** Native row/file cursor for bounded ingestion; distinct from normalized message count. */
	nativeCursor?: number;
	/** Source availability is independent of pagination. An unavailable source's
	 * zero total is not evidence of an empty transcript. Export must disclose
	 * partial/unavailable content; available does not certify native migration.
	 */
	source?: {
		provider: string;
		status: 'available' | 'partial' | 'unavailable';
		reason?: string;
		sizeBytes?: number;
		maxBytes?: number;
	};
}

/**
 * Search result for a session
 */
export interface SessionSearchResult {
	sessionId: string;
	matchType: 'title' | 'user' | 'assistant';
	matchPreview: string;
	matchCount: number;
}

/**
 * Search mode options
 */
export type SessionSearchMode = 'title' | 'user' | 'assistant' | 'all';

/**
 * Pagination options for listing sessions
 */
export interface SessionListOptions {
	cursor?: string;
	limit?: number;
	/**
	 * The agent's account dir (`CLAUDE_CONFIG_DIR` and the like), from
	 * `resolveAgentAccountDir`. Lists that account's transcript pool instead of
	 * the provider default. Providers that keep no account dir ignore it.
	 */
	configDir?: string;
}

/**
 * Options for reading session messages
 */
export interface SessionReadOptions {
	/** Retained ownership to validate before reading, never a request to relabel
	 * history. At the storage boundary this is the host-observed read scope:
	 * adapters must pin/validate the actual source before returning it as a receipt.
	 * Legacy adapters that cannot do so must leave the result binding absent.
	 */
	nativeSessionBinding?: NativeSessionBinding;
	/** Request ordered context, reasoning and tool-result rows from supporting adapters.
	 * Display readers may otherwise fold tool results and omit context-only rows.
	 * This view supports context export, not certified native migration.
	 */
	includeNativeRecords?: boolean;
	/** The caller keeps only each message's text and images (resume, "load
	 * earlier", importing a CLI session), so the read leaves out `toolUse`: every
	 * tool call's arguments and full output. Without it, resuming a long Codex
	 * conversation sent tens of MB of tool output to the renderer, which threw it
	 * all away (#2136). Applied by the IPC read, not by the storage adapters.
	 */
	omitToolUse?: boolean;
	offset?: number;
	limit?: number;
	/** Host-resolved native source; paths never come directly from callers. */
	filePath?: string;
	/** Bounded complete-record window supplied by historical ingestion. */
	content?: string;
	accountDir?: string;
	/** Host-only native traversal; consumers resume with result.nativeCursor. */
	nativeWindow?: boolean;
	/** Selected account home, with the same meaning as SessionListOptions.configDir. */
	configDir?: string;
}

/**
 * Options for origin info attached to sessions
 */
export interface SessionOriginInfo {
	origin: AgentSessionOrigin;
	sessionName?: string;
	starred?: boolean;
	/** Last known context window usage percentage (0-100) for session resume */
	contextUsage?: number;
}

/**
 * One transcript a listing left out: past the size cap (`too-large`), or there but not readable
 * (`unreadable`: a permission error, a read that failed, a folder of transcripts that could not be
 * listed). A transcript that is simply gone is not one of these. `sizeBytes` is 0 when unknown.
 */
export interface SkippedSessionFile {
	sizeBytes: number;
	reason: 'too-large' | 'unreadable';
}

/**
 * Observes one `listSessions` call. A storage that leaves a transcript out
 * (one past its size cap, or one it could not read) says so here, so a total read from the listing can be
 * named partial instead of quietly short. A storage with no cap ignores it.
 */
export interface SessionListObserver {
	onSkippedFile?(file: SkippedSessionFile): void;
}

/**
 * Agent Session Storage Interface
 *
 * Provides an abstraction for accessing agent session data.
 * Each agent (Claude Code, OpenCode, etc.) implements this interface
 * to expose their session storage in a consistent way.
 *
 * All methods accept an optional sshConfig parameter for SSH remote execution.
 * When sshConfig is provided, the storage implementation should read session
 * data from the remote host via SSH instead of the local filesystem.
 */
export interface AgentSessionStorage {
	/**
	 * The agent ID this storage handles
	 */
	readonly agentId: ToolType;

	/**
	 * List all sessions for a project
	 *
	 * `accountDir` is the provider's config/home root for one account
	 * (`~/.codex-work`), NOT the sessions subdir under it. It exists because a
	 * provider's account-selecting env var (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
	 * `COPILOT_HOME`) is set per agent in `customEnvVars` and never in Maestro's
	 * own environment, so a storage that resolved its root from `process.env`
	 * would read a directory no agent ever used. Undefined keeps the default
	 * root, so callers that do not attribute by account need not pass it.
	 *
	 * A provider with no account-selecting env var (see
	 * `PROVIDER_PROFILE_CONFIGS`) is free to leave the parameter unimplemented
	 * rather than accept one it cannot honour.
	 *
	 * @param projectPath - The project directory path
	 * @param sshConfig - Optional SSH config for remote access
	 * @param accountDir - Optional account config/home root to read instead of the default
	 * @param observer - Optional observer of the listing (see {@link SessionListObserver})
	 * @returns Array of session metadata sorted by modified date (newest first)
	 */
	listSessions(
		projectPath: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string,
		observer?: SessionListObserver
	): Promise<AgentSessionInfo[]>;

	/**
	 * List sessions with pagination support
	 * @param projectPath - The project directory path
	 * @param options - Pagination options
	 * @param sshConfig - Optional SSH config for remote access
	 * @returns Paginated session results
	 */
	listSessionsPaginated(
		projectPath: string,
		options?: SessionListOptions,
		sshConfig?: SshRemoteConfig
	): Promise<PaginatedSessionsResult>;

	/**
	 * Read messages from a session
	 * @param projectPath - The project directory path
	 * @param sessionId - The session identifier
	 * @param options - Read options including pagination
	 * @param sshConfig - Optional SSH config for remote access
	 * @returns Session messages with pagination info
	 */
	readSessionMessages(
		projectPath: string,
		sessionId: string,
		options?: SessionReadOptions,
		sshConfig?: SshRemoteConfig
	): Promise<SessionMessagesResult>;

	/**
	 * Search sessions for a query string
	 * @param projectPath - The project directory path
	 * @param query - The search query
	 * @param searchMode - Where to search (title, user messages, assistant, or all)
	 * @param sshConfig - Optional SSH config for remote access
	 * @param accountDir - Optional account config/home root, as in listSessions
	 * @returns Array of matching sessions with match info
	 */
	searchSessions(
		projectPath: string,
		query: string,
		searchMode: SessionSearchMode,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): Promise<SessionSearchResult[]>;

	/**
	 * Get the file path for a session (if applicable)
	 * Some agents store sessions as files, others may not
	 * @param projectPath - The project directory path
	 * @param sessionId - The session identifier
	 * @param sshConfig - Optional SSH config for remote access
	 * @param accountDir - Optional account config/home root, as in listSessions
	 * @returns The file path or null if not applicable
	 */
	getSessionPath(
		projectPath: string,
		sessionId: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): string | null;

	/**
	 * Delete a message pair from a session
	 * @param projectPath - The project directory path
	 * @param sessionId - The session identifier
	 * @param userMessageUuid - UUID of the user message to delete
	 * @param fallbackContent - Optional content to match if UUID not found
	 * @param sshConfig - Optional SSH config for remote access
	 * @param accountDir - Optional account config/home root, as in listSessions
	 * @returns Success status and number of lines removed
	 */
	deleteMessagePair(
		projectPath: string,
		sessionId: string,
		userMessageUuid: string,
		fallbackContent?: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): Promise<DeleteMessagePairResult>;
}

/**
 * The outcome of deleting a message pair from a provider transcript.
 *
 * `notInTranscript` marks a message the provider never recorded, typically a
 * turn that failed before the provider wrote it (an auth error, a crash at
 * spawn). Nothing is in the agent's context to remove, so it is a success with
 * zero lines removed: the caller may drop the message from the tab.
 */
export interface DeleteMessagePairResult {
	success: boolean;
	error?: string;
	linesRemoved?: number;
	notInTranscript?: boolean;
}

/** The result for a user message absent from the transcript (see {@link DeleteMessagePairResult}). */
export const MESSAGE_NOT_IN_TRANSCRIPT: DeleteMessagePairResult = Object.freeze({
	success: true,
	linesRemoved: 0,
	notInTranscript: true,
});

/**
 * Registry of session storage implementations
 * Maps agent IDs to their storage implementations
 */
const storageRegistry = new Map<ToolType, AgentSessionStorage>();

/** An agent, as far as a storage that belongs to one agent needs it. */
export type SessionStorageAgent = CapabilityAgent & { cwd?: string };
type AgentStorageFactory = (agent: SessionStorageAgent) => AgentSessionStorage;
/** Providers whose conversations can be found only through one agent (`acp`). */
const agentStorageFactories = new Map<ToolType, AgentStorageFactory>();

/**
 * Register a session storage implementation
 * @param storage - The storage implementation to register
 */
export function registerSessionStorage(storage: AgentSessionStorage): void {
	storageRegistry.set(storage.agentId, storage);
}

/**
 * Register a provider that needs one agent's launch settings to reach its conversations.
 * The factory throws, with a message for the user, when that agent cannot be asked.
 */
export function registerAgentSessionStorage(
	toolType: ToolType,
	storageOf: AgentStorageFactory
): void {
	agentStorageFactories.set(toolType, storageOf);
}

/**
 * Get the session storage implementation for an agent
 * @param subject - The provider ID, or the agent itself. A provider whose storage belongs to
 *   one agent (`acp`) has none under its bare ID, so a scan over providers never starts one.
 * @returns The storage implementation or null if not available
 */
export function getSessionStorage(
	subject: ToolType | string | SessionStorageAgent
): AgentSessionStorage | null {
	const agentId = typeof subject === 'string' ? subject : subject.toolType;
	const storageOf = agentStorageFactories.get(agentId as ToolType);
	if (storageOf) return typeof subject === 'string' ? null : storageOf(subject);

	const storage = storageRegistry.get(agentId as ToolType);

	if (!storage) {
		// Warn if this is an unrecognized agent ID (not one of our known agents)
		if (!isValidAgentId(agentId)) {
			logger.warn(`Unrecognized agent ID requested for session storage: "${agentId}"`, LOG_CONTEXT);
		}
	}

	return storage || null;
}

/**
 * Check if an agent has session storage support
 * @param agentId - The agent ID
 * @returns True if the agent supports session storage
 */
export function hasSessionStorage(agentId: ToolType | string): boolean {
	return storageRegistry.has(agentId as ToolType);
}

/**
 * Get all registered storage implementations
 * @returns Array of all registered storage implementations
 */
export function getAllSessionStorages(): AgentSessionStorage[] {
	return Array.from(storageRegistry.values());
}

/**
 * Clear the storage registry (primarily for testing)
 */
export function clearStorageRegistry(): void {
	storageRegistry.clear();
	agentStorageFactories.clear();
}
