import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import {
	readFileRemote,
	readDirRemote,
	directorySizeRemote,
	bulkStatFileInSubdirsRemote,
} from '../utils/remote-fs';
import {
	LOCAL_SESSION_READ_CONCURRENCY,
	REMOTE_SESSION_READ_CONCURRENCY,
	mapWithConcurrency,
} from '../utils/concurrency';
import { fileFingerprint, getSessionInfoCache, type SessionFileRef } from './session-info-cache';
import type {
	AgentSessionInfo,
	PaginatedSessionsResult,
	SessionListOptions,
	SessionMessagesResult,
	SessionReadOptions,
	SessionMessage,
} from '../agents';
import type { ToolType, SshRemoteConfig } from '../../shared/types';
import { BaseSessionStorage } from './base-session-storage';
import { isExpectedRemoteError } from './remote-error-utils';
import { ModelUsageAccumulator } from '../../shared/modelUsage';
import type { ModelTokenUsage } from '../../shared/tokenUsage';

const LOG_CONTEXT = '[CopilotSessionStorage]';

/**
 * Skip remote sessions whose `events.jsonl` exceeds this size - they can't be
 * read in a single `cat` without blowing past `EXEC_MAX_BUFFER`, and they're
 * almost always corrupted/runaway logs in practice.
 */
const MAX_REMOTE_EVENTS_FILE_SIZE = 100 * 1024 * 1024;

/**
 * Resolve the local Copilot session state directory.
 *
 * `accountDir` is the Copilot home an agent was pointed at (`COPILOT_HOME`),
 * not the `session-state` subdir; leaving it undefined reads the default
 * account. The env fallback reads Maestro's OWN environment, which only helps
 * a user who exported the var in their shell profile: a per-agent
 * `COPILOT_HOME` never lands in this process, and reaches here as `accountDir`.
 *
 * The var is `COPILOT_HOME`, not `COPILOT_CONFIG_DIR`. GitHub's CLI docs are
 * explicit: "By default this directory is `~/.copilot`. To override it, set
 * `COPILOT_HOME`." No release has ever read `COPILOT_CONFIG_DIR`.
 */
function getLocalCopilotSessionStateDir(accountDir?: string): string {
	const configDir = accountDir || process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot');
	return path.join(configDir, 'session-state');
}

interface CopilotWorkspaceMetadata {
	id: string;
	cwd?: string;
	git_root?: string;
	repository?: string;
	branch?: string;
	summary?: string;
	created_at?: string;
	updated_at?: string;
}

interface CopilotToolRequest {
	toolCallId?: string;
	name?: string;
	arguments?: unknown;
}

interface CopilotSessionStats {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	durationSeconds: number;
}

interface ParsedCopilotSessionData {
	messages: SessionMessage[];
	firstAssistantMessage: string;
	firstUserMessage: string;
	stats: CopilotSessionStats;
	parsedEventCount: number;
	malformedEventCount: number;
	hasMeaningfulContent: boolean;
	byModel: ModelTokenUsage[] | undefined;
}

interface CopilotEvent {
	type?: string;
	id?: string;
	timestamp?: string;
	usage?: {
		sessionDurationMs?: number;
	};
	data?: {
		content?: string;
		toolRequests?: CopilotToolRequest[];
		sessionDurationMs?: number;
		modelMetrics?: Record<
			string,
			{
				usage?: {
					inputTokens?: number;
					outputTokens?: number;
					cacheReadTokens?: number;
					cacheWriteTokens?: number;
				};
			}
		>;
	};
}

/** Strip surrounding quotes and unescape common YAML sequences in scalar values. */
function normalizeYamlScalar(value: string): string {
	let trimmed = value.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		const inner = trimmed.slice(1, -1);
		// Unescape common sequences within double-quoted scalars
		return trimmed.startsWith('"') ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner;
	}

	const inlineCommentIndex = trimmed.search(/\s+#/);
	if (inlineCommentIndex >= 0) {
		trimmed = trimmed.slice(0, inlineCommentIndex).trim();
	}

	return trimmed;
}

const WORKSPACE_METADATA_KEYS = new Set<keyof CopilotWorkspaceMetadata>([
	'id',
	'cwd',
	'git_root',
	'repository',
	'branch',
	'summary',
	'created_at',
	'updated_at',
]);

/** Normalize a workspace metadata key from camelCase/kebab-case to the canonical snake_case form. */
function normalizeWorkspaceMetadataKey(key: string): keyof CopilotWorkspaceMetadata | null {
	const normalized = key
		.trim()
		.replace(/-/g, '_')
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.toLowerCase();

	return WORKSPACE_METADATA_KEYS.has(normalized as keyof CopilotWorkspaceMetadata)
		? (normalized as keyof CopilotWorkspaceMetadata)
		: null;
}

/** Parse workspace.yaml content into typed metadata, tolerating format variations. */
export function parseWorkspaceMetadata(
	content: string,
	sessionId: string
): CopilotWorkspaceMetadata {
	const metadata: CopilotWorkspaceMetadata = { id: sessionId };

	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#') || line === '---' || line === '...') continue;

		const match = rawLine.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
		if (!match) continue;

		const key = normalizeWorkspaceMetadataKey(match[1]);
		if (!key) continue;

		const value = normalizeYamlScalar(match[2]);
		if (!value) continue;

		metadata[key] = value;
	}

	return metadata;
}

/** Normalize a filesystem path for cross-platform comparison. Case-folds Windows-style paths (drive letter prefix). */
function normalizePath(value?: string): string | null {
	if (!value) return null;
	let normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
	// Preserve POSIX root "/" - stripping its trailing slash would produce ""
	if (!normalized && value === '/') normalized = '/';
	// Case-fold Windows-style paths (e.g., C:/Users) for case-insensitive comparison
	if (/^[A-Za-z]:/.test(normalized)) {
		normalized = normalized.toLowerCase();
	}
	return normalized;
}

/** Check whether session metadata matches the given project path. */
function matchesProject(metadata: CopilotWorkspaceMetadata, projectPath: string): boolean {
	const normalizedProject = normalizePath(projectPath);
	const gitRoot = normalizePath(metadata.git_root);
	const cwd = normalizePath(metadata.cwd);

	if (!normalizedProject) return true;
	return (
		gitRoot === normalizedProject ||
		cwd === normalizedProject ||
		cwd?.startsWith(`${normalizedProject}/`) === true
	);
}

/** Convert Copilot tool requests into a normalized tool-use structure. */
function buildToolUse(toolRequests?: CopilotToolRequest[]): unknown {
	if (!toolRequests?.length) return undefined;
	const toolUse = toolRequests
		.filter((tool) => tool.name)
		.map((tool) => ({
			name: tool.name,
			id: tool.toolCallId,
			input: tool.arguments,
		}));
	return toolUse.length > 0 ? toolUse : undefined;
}

/** Parse events.jsonl content into messages, statistics, and content indicators. */
function parseEvents(content: string): ParsedCopilotSessionData {
	const messages: SessionMessage[] = [];
	let firstAssistantMessage = '';
	let firstUserMessage = '';
	let parsedEventCount = 0;
	let malformedEventCount = 0;
	const stats: CopilotSessionStats = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		durationSeconds: 0,
	};
	const modelAcc = new ModelUsageAccumulator();

	for (const line of content.split(/\r?\n/)) {
		if (!line.trim()) continue;

		try {
			const entry = JSON.parse(line) as CopilotEvent;
			parsedEventCount += 1;

			if (entry.type === 'user.message') {
				const contentText = entry.data?.content || '';
				if (contentText.trim()) {
					firstUserMessage ||= contentText;
					messages.push({
						type: 'user',
						role: 'user',
						content: contentText,
						timestamp: entry.timestamp || '',
						uuid: entry.id || `copilot-user-${messages.length}`,
					});
				}
				continue;
			}

			if (entry.type === 'assistant.message') {
				const contentText = entry.data?.content || '';
				const toolUse = buildToolUse(entry.data?.toolRequests);
				if (contentText.trim() || toolUse) {
					firstAssistantMessage ||= contentText;
					messages.push({
						type: 'assistant',
						role: 'assistant',
						content: contentText,
						timestamp: entry.timestamp || '',
						uuid: entry.id || `copilot-assistant-${messages.length}`,
						toolUse,
					});
				}
				continue;
			}

			if (entry.type === 'session.shutdown') {
				const modelMetrics = entry.data?.modelMetrics || {};
				for (const [modelId, metric] of Object.entries(modelMetrics)) {
					stats.inputTokens += metric.usage?.inputTokens || 0;
					stats.outputTokens += metric.usage?.outputTokens || 0;
					stats.cacheReadTokens += metric.usage?.cacheReadTokens || 0;
					stats.cacheCreationTokens += metric.usage?.cacheWriteTokens || 0;
					modelAcc.add(modelId, {
						inputTokens: metric.usage?.inputTokens || 0,
						outputTokens: metric.usage?.outputTokens || 0,
						cacheReadTokens: metric.usage?.cacheReadTokens || 0,
						cacheCreationTokens: metric.usage?.cacheWriteTokens || 0,
					});
				}
				if (entry.data?.sessionDurationMs) {
					stats.durationSeconds = Math.max(0, Math.floor(entry.data.sessionDurationMs / 1000));
				}
				continue;
			}

			if (entry.type === 'result' && entry.usage?.sessionDurationMs) {
				stats.durationSeconds = Math.max(0, Math.floor(entry.usage.sessionDurationMs / 1000));
			}
		} catch {
			malformedEventCount += 1;
			// Ignore malformed lines so a single bad event does not hide the whole session.
		}
	}

	const hasMeaningfulContent =
		messages.length > 0 ||
		stats.inputTokens > 0 ||
		stats.outputTokens > 0 ||
		stats.cacheReadTokens > 0 ||
		stats.cacheCreationTokens > 0 ||
		stats.durationSeconds > 0;

	return {
		messages,
		firstAssistantMessage,
		firstUserMessage,
		stats,
		parsedEventCount,
		malformedEventCount,
		hasMeaningfulContent,
		byModel: modelAcc.isEmpty ? undefined : modelAcc.finalize(),
	};
}

/** Recursively calculate the total size of a local directory in bytes. */
async function getLocalDirectorySize(sessionDir: string): Promise<number> {
	try {
		const entries = await fs.readdir(sessionDir, { withFileTypes: true });
		let total = 0;
		for (const entry of entries) {
			const entryPath = path.join(sessionDir, entry.name);
			if (entry.isDirectory()) {
				total += await getLocalDirectorySize(entryPath);
			} else {
				const stat = await fs.stat(entryPath);
				total += stat.size;
			}
		}
		return total;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') {
			return 0;
		}
		captureException(error, { operation: 'copilotStorage:getLocalDirectorySize', sessionDir });
		return 0;
	}
}

/**
 * Session storage implementation for GitHub Copilot CLI.
 *
 * Reads session metadata from `~/.copilot/session-state/<sessionId>/workspace.yaml`
 * and conversation history from `events.jsonl`. Supports both local and SSH remote access.
 */
export class CopilotSessionStorage extends BaseSessionStorage {
	readonly agentId: ToolType = 'copilot-cli';

	/** Remote session state directory path using POSIX tilde expansion. */
	private getRemoteSessionStateDir(): string {
		return '~/.copilot/session-state';
	}

	/**
	 * Resolve the session state base directory (local or remote).
	 *
	 * `accountDir` only applies locally: a remote agent's `COPILOT_HOME` names a
	 * directory on THAT host, and the remote path already expands `~` there.
	 */
	private getSessionStateDir(sshConfig?: SshRemoteConfig, accountDir?: string): string {
		return sshConfig ? this.getRemoteSessionStateDir() : getLocalCopilotSessionStateDir(accountDir);
	}

	/** Resolve the directory path for a specific session. */
	private getSessionDir(
		sessionId: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): string {
		return sshConfig
			? path.posix.join(this.getRemoteSessionStateDir(), sessionId)
			: path.join(getLocalCopilotSessionStateDir(accountDir), sessionId);
	}

	/** Resolve the workspace.yaml path for a specific session. */
	private getWorkspacePath(
		sessionId: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): string {
		return sshConfig
			? path.posix.join(this.getSessionDir(sessionId, sshConfig), 'workspace.yaml')
			: path.join(this.getSessionDir(sessionId, undefined, accountDir), 'workspace.yaml');
	}

	/** Resolve the events.jsonl path for a specific session. */
	private getEventsPath(
		sessionId: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): string {
		return sshConfig
			? path.posix.join(this.getSessionDir(sessionId, sshConfig), 'events.jsonl')
			: path.join(this.getSessionDir(sessionId, undefined, accountDir), 'events.jsonl');
	}

	/**
	 * List all Copilot sessions matching the given project path.
	 *
	 * `accountDir` selects which `COPILOT_HOME` account's sessions to read;
	 * undefined reads the default account. See {@link AgentSessionStorage}.
	 */
	async listSessions(
		projectPath: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): Promise<AgentSessionInfo[]> {
		if (sshConfig) {
			return this.listSessionsRemote(projectPath, sshConfig);
		}

		const sessionIds = await this.listSessionIds(undefined, accountDir);
		const sessions = await mapWithConcurrency(
			sessionIds,
			LOCAL_SESSION_READ_CONCURRENCY,
			(sessionId) => this.loadSessionInfo(projectPath, sessionId, undefined, undefined, accountDir)
		);

		return BaseSessionStorage.sortSessionsByModifiedDesc(
			sessions.filter((session): session is AgentSessionInfo => session !== null)
		);
	}

	/**
	 * List sessions on a remote host via SSH.
	 *
	 * Uses `bulkStatEventsRemote` to obtain `(size, mtime)` in one SSH call,
	 * drops oversized logs before reading, resolves fingerprinted sessions
	 * through `SessionInfoCache` so unchanged sessions never re-read
	 * `workspace.yaml` or `events.jsonl` over SSH, and caps cache-miss fan-out
	 * to {@link REMOTE_SESSION_READ_CONCURRENCY}.
	 */
	private async listSessionsRemote(
		projectPath: string,
		sshConfig: SshRemoteConfig
	): Promise<AgentSessionInfo[]> {
		const sessionIds = await this.listSessionIds(sshConfig);
		const scopeKey = `ssh:${sshConfig.id}:${this.getRemoteSessionStateDir()}\0${projectPath}`;
		if (sessionIds.length === 0) {
			await getSessionInfoCache(this.agentId).resolve(scopeKey, [], async () => null, {
				prune: true,
			});
			return [];
		}

		const [eventsResult, workspaceResult] = await Promise.all([
			this.bulkStatSubdirFileRemote('events.jsonl', sshConfig),
			this.bulkStatSubdirFileRemote('workspace.yaml', sshConfig),
		]);

		const cacheableRefs: SessionFileRef[] = [];
		const cacheableMeta = new Map<string, { sessionId: string; size: number }>();
		const unstatedIds: string[] = [];

		for (const id of sessionIds) {
			const eventsStat = eventsResult.stats.get(id);
			if (eventsStat && eventsStat.size > MAX_REMOTE_EVENTS_FILE_SIZE) {
				logger.info(
					`Skipping oversized Copilot session ${id} (${eventsStat.size} bytes > ${MAX_REMOTE_EVENTS_FILE_SIZE})`,
					LOG_CONTEXT
				);
				continue;
			}
			if (!eventsResult.ok || !workspaceResult.ok || !eventsStat) {
				// Best-effort metadata: sessions without complete bulk-stat fingerprints still get classified.
				unstatedIds.push(id);
				continue;
			}
			const workspaceStat = workspaceResult.stats.get(id);
			const fingerprint = `${fileFingerprint(eventsStat.size, eventsStat.mtime)}|${
				workspaceStat ? fileFingerprint(workspaceStat.size, workspaceStat.mtime) : 'none'
			}`;
			cacheableRefs.push({
				key: id,
				fingerprint,
				sizeBytes: eventsStat.size,
			});
			cacheableMeta.set(id, { sessionId: id, size: eventsStat.size });
		}

		const [cachedSessions, unstatedSessions] = await Promise.all([
			getSessionInfoCache(this.agentId).resolve(
				scopeKey,
				cacheableRefs,
				async (ref) => {
					const meta = cacheableMeta.get(ref.key);
					if (!meta) return null;
					return this.loadSessionInfo(projectPath, meta.sessionId, sshConfig, meta.size);
				},
				{ prune: true, concurrency: REMOTE_SESSION_READ_CONCURRENCY }
			),
			unstatedIds.length > 0
				? mapWithConcurrency(unstatedIds, REMOTE_SESSION_READ_CONCURRENCY, (sessionId) =>
						this.loadSessionInfo(projectPath, sessionId, sshConfig, undefined)
					)
				: Promise.resolve([]),
		]);

		const sessions = [
			...cachedSessions,
			...unstatedSessions.filter((session): session is AgentSessionInfo => session !== null),
		];

		return BaseSessionStorage.sortSessionsByModifiedDesc(sessions);
	}

	/**
	 * Cursor-paginated listing optimized for hosts with thousands of sessions.
	 *
	 * Copilot stores every session under a single global
	 * `~/.copilot/session-state/<sessionId>/` directory regardless of project,
	 * so the base-class "load everything, then slice" pattern reads
	 * `workspace.yaml` AND `events.jsonl` for every session on the host before
	 * returning a single page. Over SSH that's hundreds-to-thousands of
	 * round-trips.
	 *
	 * This override:
	 *   1. Bulk-stats every `events.jsonl` in one round-trip (sizes + mtimes).
	 *   2. Sorts session ids by mtime descending - no file content read.
	 *   3. Scans forward from the cursor in concurrency-bounded batches, doing
	 *      the full `loadSessionInfo` only until the page is filled. Sessions
	 *      that don't match the project bail out cheaply after the
	 *      `workspace.yaml` read (no `events.jsonl` read or directory size).
	 *
	 * `nextCursor` is the id of the last *matched* session - the next call
	 * resumes immediately after it. Non-matching sessions read past that
	 * boundary in the final batch get re-scanned on the next page; that's
	 * wasted work but keeps the cursor monotonic and correct.
	 *
	 * `totalCount` is the *unfiltered* candidate count. We don't know the
	 * per-project total without a full scan, and the renderer treats this as
	 * an upper bound for "X of Y" hints.
	 */
	async listSessionsPaginated(
		projectPath: string,
		options?: SessionListOptions,
		sshConfig?: SshRemoteConfig
	): Promise<PaginatedSessionsResult> {
		const { cursor, limit = 100 } = options || {};

		const candidates = await this.collectCandidates(sshConfig);
		if (candidates.length === 0) {
			return { sessions: [], hasMore: false, totalCount: 0, nextCursor: null };
		}

		let scanIndex = 0;
		if (cursor) {
			const idx = candidates.findIndex((c) => c.sessionId === cursor);
			scanIndex = idx >= 0 ? idx + 1 : 0;
		}

		const totalCount = candidates.length;
		const matched: AgentSessionInfo[] = [];
		let lastMatchedIndex = scanIndex - 1;
		// Amortize SSH round-trip cost: scan more than `limit` per batch so
		// non-matching sessions don't serialize the fan-out. 4× concurrency is
		// a balance - bigger batches waste fewer batches when sparse matches,
		// but waste more reads when the page fills before the batch ends.
		const batchSize = REMOTE_SESSION_READ_CONCURRENCY * 4;

		const cacheScopeKey = sshConfig
			? `ssh:${sshConfig.id}:${this.getRemoteSessionStateDir()}\0${projectPath}`
			: null;

		while (scanIndex < candidates.length && matched.length < limit) {
			const batchEnd = Math.min(scanIndex + batchSize, candidates.length);
			const batch = candidates.slice(scanIndex, batchEnd);

			let batchResults: Array<AgentSessionInfo | null>;
			if (cacheScopeKey && sshConfig) {
				const byId = new Map(batch.map((c) => [c.sessionId, c]));
				const cacheableBatch = batch.filter((c) => c.fingerprint !== null);
				const unstatedBatch = batch.filter((c) => c.fingerprint === null);
				const parsedByCandidateId = new Map<string, AgentSessionInfo | null>();
				const [cachedInfos, unstatedInfos] = await Promise.all([
					cacheableBatch.length > 0
						? getSessionInfoCache(this.agentId).resolve(
								cacheScopeKey,
								cacheableBatch.map((c) => ({
									key: c.sessionId,
									fingerprint: c.fingerprint!,
									sizeBytes: c.size,
								})),
								async (ref) => {
									const candidate = byId.get(ref.key);
									if (!candidate) {
										parsedByCandidateId.set(ref.key, null);
										return null;
									}
									const info = await this.loadSessionInfo(
										projectPath,
										candidate.sessionId,
										sshConfig,
										candidate.size
									);
									parsedByCandidateId.set(ref.key, info);
									return info;
								},
								{ prune: false, concurrency: REMOTE_SESSION_READ_CONCURRENCY }
							)
						: Promise.resolve([]),
					unstatedBatch.length > 0
						? mapWithConcurrency(unstatedBatch, REMOTE_SESSION_READ_CONCURRENCY, async (c) => ({
								candidateId: c.sessionId,
								info: await this.loadSessionInfo(
									projectPath,
									c.sessionId,
									sshConfig,
									c.hasEventsStat ? c.size : undefined
								),
							}))
						: Promise.resolve([]),
				]);
				// Map resolved infos back by the original candidate directory ID so
				// sessions whose workspace.yaml `id` differs from the directory name
				// are never dropped (while preserving the parsed YAML `id` in metadata).
				// `SessionInfoCache.resolve` preserves `refs` order and never caches null,
				// so walking `cacheableBatch` alongside `parsedByCandidateId` identifies
				// the exact candidate directory ID for both cache hits and misses.
				const resolvedByCandidateId = new Map<string, AgentSessionInfo>();
				let infoCursor = 0;
				for (const candidate of cacheableBatch) {
					if (parsedByCandidateId.has(candidate.sessionId)) {
						const parsed = parsedByCandidateId.get(candidate.sessionId) ?? null;
						if (parsed) {
							resolvedByCandidateId.set(candidate.sessionId, parsed);
							infoCursor += 1;
						}
					} else {
						const hit = cachedInfos[infoCursor++];
						if (hit) {
							resolvedByCandidateId.set(candidate.sessionId, hit);
						}
					}
				}
				for (const { candidateId, info } of unstatedInfos) {
					if (info) resolvedByCandidateId.set(candidateId, info);
				}
				batchResults = batch.map((c) => resolvedByCandidateId.get(c.sessionId) ?? null);
			} else {
				batchResults = await mapWithConcurrency(batch, REMOTE_SESSION_READ_CONCURRENCY, (c) =>
					this.loadSessionInfo(projectPath, c.sessionId, sshConfig, c.size)
				);
			}

			for (let i = 0; i < batchResults.length; i++) {
				const info = batchResults[i];
				if (info) {
					matched.push(info);
					lastMatchedIndex = scanIndex + i;
					if (matched.length >= limit) break;
				}
			}

			if (matched.length >= limit) break;
			scanIndex = batchEnd;
		}

		const hasMore = lastMatchedIndex + 1 < candidates.length;
		const nextCursor =
			hasMore && lastMatchedIndex >= 0 ? candidates[lastMatchedIndex].sessionId : null;

		logger.info(
			`Paginated Copilot sessions${sshConfig ? ' (remote via SSH)' : ''}: returned ${matched.length} of ${totalCount} candidates (cursor: ${cursor || 'null'}, nextCursor: ${nextCursor || 'null'}, hasMore: ${hasMore})`,
			LOG_CONTEXT
		);

		return {
			sessions: matched,
			hasMore,
			totalCount,
			nextCursor,
		};
	}

	/**
	 * Build the sorted candidate list used by paginated listing. Joins the
	 * session-id directory listing with the bulk events.jsonl stat so we
	 * keep sessions whose events.jsonl is missing (they get mtime=0 and
	 * `loadSessionInfo` will classify them) - matches the existing
	 * "best-effort metadata, not gating" contract from listSessionsRemote.
	 */
	private async collectCandidates(sshConfig?: SshRemoteConfig): Promise<
		Array<{
			sessionId: string;
			mtime: number;
			size: number;
			fingerprint: string | null;
			hasEventsStat: boolean;
		}>
	> {
		const sessionIds = await this.listSessionIds(sshConfig);
		if (sessionIds.length === 0) return [];

		if (sshConfig) {
			const [eventsResult, workspaceResult] = await Promise.all([
				this.bulkStatSubdirFileRemote('events.jsonl', sshConfig),
				this.bulkStatSubdirFileRemote('workspace.yaml', sshConfig),
			]);
			const candidates: Array<{
				sessionId: string;
				mtime: number;
				size: number;
				fingerprint: string | null;
				hasEventsStat: boolean;
			}> = [];
			for (const sessionId of sessionIds) {
				const eventsStat = eventsResult.stats.get(sessionId);
				if (eventsStat && eventsStat.size > MAX_REMOTE_EVENTS_FILE_SIZE) {
					logger.info(
						`Skipping oversized Copilot session ${sessionId} (${eventsStat.size} bytes > ${MAX_REMOTE_EVENTS_FILE_SIZE})`,
						LOG_CONTEXT
					);
					continue;
				}
				const workspaceStat = workspaceResult.stats.get(sessionId);
				const fingerprint =
					eventsResult.ok && workspaceResult.ok && eventsStat
						? `${fileFingerprint(eventsStat.size, eventsStat.mtime)}|${
								workspaceStat ? fileFingerprint(workspaceStat.size, workspaceStat.mtime) : 'none'
							}`
						: null;
				candidates.push({
					sessionId,
					mtime: eventsStat?.mtime ?? 0,
					size: eventsStat?.size ?? 0,
					fingerprint,
					hasEventsStat: Boolean(eventsStat),
				});
			}
			candidates.sort((a, b) => b.mtime - a.mtime);
			return candidates;
		}

		const stats = await this.bulkStatEventsLocal();

		const candidates: Array<{
			sessionId: string;
			mtime: number;
			size: number;
			fingerprint: string | null;
			hasEventsStat: boolean;
		}> = [];
		for (const sessionId of sessionIds) {
			const stat = stats.get(sessionId);
			if (stat && stat.size > MAX_REMOTE_EVENTS_FILE_SIZE) {
				logger.info(
					`Skipping oversized Copilot session ${sessionId} (${stat.size} bytes > ${MAX_REMOTE_EVENTS_FILE_SIZE})`,
					LOG_CONTEXT
				);
				continue;
			}
			candidates.push({
				sessionId,
				mtime: stat?.mtime ?? 0,
				size: stat?.size ?? 0,
				fingerprint: null,
				hasEventsStat: Boolean(stat),
			});
		}

		candidates.sort((a, b) => b.mtime - a.mtime);
		return candidates;
	}

	/**
	 * Local counterpart of {@link bulkStatEventsRemote}: stat every
	 * `events.jsonl` under the session-state directory in parallel. Sessions
	 * with missing events files are simply absent from the map (caller treats
	 * that as "no stats").
	 */
	private async bulkStatEventsLocal(): Promise<Map<string, { size: number; mtime: number }>> {
		const stats = new Map<string, { size: number; mtime: number }>();
		const dir = getLocalCopilotSessionStateDir();
		let dirNames: string[];
		try {
			const entries = await fs.readdir(dir, { withFileTypes: true });
			dirNames = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') {
				captureException(error, { operation: 'copilotStorage:bulkStatEventsLocal' });
			}
			return stats;
		}

		await Promise.all(
			dirNames.map(async (name) => {
				const eventsPath = path.join(dir, name, 'events.jsonl');
				try {
					const stat = await fs.stat(eventsPath);
					stats.set(name, { size: stat.size, mtime: stat.mtimeMs });
				} catch {
					// No events.jsonl yet - leave the session out of stats; the
					// caller still keeps it as a candidate with mtime=0.
				}
			})
		);

		return stats;
	}

	/**
	 * Bulk-stat one fixed file (`events.jsonl` or `workspace.yaml`) across every
	 * session subdirectory in one SSH call. Returns `{ ok: false, stats: empty }`
	 * on failure so callers skip caching and degrade gracefully to per-session reads.
	 */
	private async bulkStatSubdirFileRemote(
		fileName: 'events.jsonl' | 'workspace.yaml',
		sshConfig: SshRemoteConfig
	): Promise<{ ok: boolean; stats: Map<string, { size: number; mtime: number }> }> {
		const result = await bulkStatFileInSubdirsRemote(
			this.getRemoteSessionStateDir(),
			fileName,
			sshConfig
		);
		const stats = new Map<string, { size: number; mtime: number }>();
		if (!result.success || !result.data) {
			if (result.error && !isExpectedRemoteError(result.error)) {
				logger.warn(
					`Unexpected SSH failure bulk-stating Copilot ${fileName}: ${result.error}`,
					LOG_CONTEXT
				);
			}
			return { ok: false, stats };
		}
		for (const entry of result.data) {
			stats.set(entry.name, { size: entry.size, mtime: entry.mtime });
		}
		return { ok: true, stats };
	}

	/** Read messages from a Copilot session's events.jsonl file. */
	async readSessionMessages(
		_projectPath: string,
		sessionId: string,
		options?: SessionReadOptions,
		sshConfig?: SshRemoteConfig
	): Promise<SessionMessagesResult> {
		if (options?.content !== undefined) {
			return BaseSessionStorage.applyMessagePagination(
				parseEvents(options.content).messages,
				options
			);
		}
		// Guard: verify session belongs to the requested project before returning content
		if (!(await this.sessionMatchesProject(sessionId, _projectPath, sshConfig))) {
			return { messages: [], total: 0, hasMore: false };
		}

		const eventsContent = await this.readEventsFile(sessionId, sshConfig);
		if (!eventsContent) {
			return { messages: [], total: 0, hasMore: false };
		}

		const { messages } = parseEvents(eventsContent);
		return BaseSessionStorage.applyMessagePagination(messages, options);
	}

	/** Get the filesystem path to a session's events.jsonl file. */
	getSessionPath(
		_projectPath: string,
		sessionId: string,
		sshConfig?: SshRemoteConfig
	): string | null {
		return this.getEventsPath(sessionId, sshConfig);
	}

	/** Delete a message pair. Not supported for Copilot sessions. */
	async deleteMessagePair(
		_projectPath: string,
		_sessionId: string,
		_userMessageUuid: string,
		_fallbackContent?: string,
		_sshConfig?: SshRemoteConfig
	): Promise<{ success: boolean; error?: string; linesRemoved?: number }> {
		return {
			success: false,
			error: 'Deleting Copilot session history is not supported.',
		};
	}

	/** Check whether a session belongs to the given project. Returns true if ownership cannot be determined (fail-open for missing metadata). */
	private async sessionMatchesProject(
		sessionId: string,
		projectPath: string,
		sshConfig?: SshRemoteConfig
	): Promise<boolean> {
		try {
			const workspacePath = this.getWorkspacePath(sessionId, sshConfig);
			const workspaceContent = sshConfig
				? await this.readRemoteFile(workspacePath, sshConfig)
				: await fs.readFile(workspacePath, 'utf8');
			if (!workspaceContent) return false; // No metadata → can't verify ownership, fail-closed
			const metadata = parseWorkspaceMetadata(workspaceContent, sessionId);
			return matchesProject(metadata, projectPath);
		} catch {
			return false; // Missing/unreadable metadata → fail-closed
		}
	}

	/** List all session directory names from the session state directory. */
	private async listSessionIds(
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): Promise<string[]> {
		const sessionStateDir = this.getSessionStateDir(sshConfig, accountDir);
		if (sshConfig) {
			const result = await readDirRemote(sessionStateDir, sshConfig);
			if (!result.success || !result.data) {
				if (!isExpectedRemoteError(result.error)) {
					logger.warn(
						`Unexpected SSH failure listing Copilot sessions: ${result.error}`,
						LOG_CONTEXT
					);
					captureException(new Error(result.error || 'readDirRemote failed'), {
						operation: 'copilotStorage:listSessionIds:remote',
						sessionStateDir,
					});
				}
				return [];
			}
			return result.data.filter((entry) => entry.isDirectory).map((entry) => entry.name);
		}

		try {
			const entries = await fs.readdir(sessionStateDir, { withFileTypes: true });
			return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') {
				return [];
			}
			captureException(error, { operation: 'copilotStorage:listSessionIds' });
			return [];
		}
	}

	/**
	 * Load session metadata and event statistics for a single session.
	 *
	 * `precomputedSizeBytes` lets the SSH path inject the size we already
	 * gathered via {@link bulkStatEventsRemote}, avoiding a redundant per-
	 * session `du` round-trip. Local callers leave it undefined and we fall
	 * back to the existing local/remote size helpers.
	 */
	private async loadSessionInfo(
		projectPath: string,
		sessionId: string,
		sshConfig?: SshRemoteConfig,
		precomputedSizeBytes?: number,
		accountDir?: string
	): Promise<AgentSessionInfo | null> {
		const sessionDir = this.getSessionDir(sessionId, sshConfig, accountDir);
		const workspacePath = this.getWorkspacePath(sessionId, sshConfig, accountDir);
		try {
			const workspaceContent = sshConfig
				? await this.readRemoteFile(workspacePath, sshConfig)
				: await fs.readFile(workspacePath, 'utf8');
			if (!workspaceContent) {
				return null;
			}

			const metadata = parseWorkspaceMetadata(workspaceContent, sessionId);

			if (!matchesProject(metadata, projectPath)) {
				return null;
			}

			const eventsContent = await this.readEventsFile(sessionId, sshConfig, accountDir);
			if (!eventsContent?.trim()) {
				logger.debug(`Skipping Copilot session ${sessionId} with empty events log`, LOG_CONTEXT);
				return null;
			}

			const parsedEvents = parseEvents(eventsContent);
			if (!parsedEvents.hasMeaningfulContent) {
				logger.debug(
					`Skipping Copilot session ${sessionId} without meaningful event content`,
					LOG_CONTEXT,
					{
						parsedEventCount: parsedEvents.parsedEventCount,
						malformedEventCount: parsedEvents.malformedEventCount,
					}
				);
				return null;
			}

			let sizeBytes: number;
			if (precomputedSizeBytes !== undefined) {
				sizeBytes = precomputedSizeBytes;
			} else if (sshConfig) {
				sizeBytes = await this.getRemoteDirectorySize(sessionDir, sshConfig);
			} else {
				sizeBytes = await getLocalDirectorySize(sessionDir);
			}
			const projectRoot = metadata.git_root || metadata.cwd || projectPath;

			// Prefer metadata timestamps; fall back to workspace file mtime (local only)
			// before using current time as a last resort.
			let fallbackTimestamp: string | undefined;
			if (!metadata.created_at && !metadata.updated_at && !sshConfig) {
				try {
					const workspaceStat = await fs.stat(workspacePath);
					fallbackTimestamp = new Date(workspaceStat.mtimeMs).toISOString();
				} catch {
					// stat failure is non-critical
				}
			}
			const timestamp =
				metadata.created_at || metadata.updated_at || fallbackTimestamp || new Date().toISOString();
			const modifiedAt = metadata.updated_at || timestamp;
			const preview =
				parsedEvents.firstAssistantMessage ||
				parsedEvents.firstUserMessage ||
				metadata.summary ||
				'Copilot session';

			return {
				sessionId: metadata.id,
				projectPath: projectRoot,
				timestamp,
				modifiedAt,
				firstMessage: preview.slice(0, 200),
				messageCount: parsedEvents.messages.length,
				sizeBytes,
				inputTokens: parsedEvents.stats.inputTokens,
				outputTokens: parsedEvents.stats.outputTokens,
				cacheReadTokens: parsedEvents.stats.cacheReadTokens,
				cacheCreationTokens: parsedEvents.stats.cacheCreationTokens,
				durationSeconds: parsedEvents.stats.durationSeconds,
				byModel: sshConfig ? undefined : parsedEvents.byModel,
			};
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') {
				logger.debug(`Expected failure loading Copilot session ${sessionId}: ${code}`, LOG_CONTEXT);
			} else {
				logger.warn(`Unexpected failure loading Copilot session ${sessionId}`, LOG_CONTEXT, {
					error,
				});
				captureException(error, { operation: 'copilotStorage:loadSessionInfo', sessionId });
			}
			return null;
		}
	}

	/** Read the events.jsonl file content for a session. Returns null on missing/unreadable files. */
	private async readEventsFile(
		sessionId: string,
		sshConfig?: SshRemoteConfig,
		accountDir?: string
	): Promise<string | null> {
		const eventsPath = this.getEventsPath(sessionId, sshConfig, accountDir);

		try {
			return sshConfig
				? await this.readRemoteFile(eventsPath, sshConfig)
				: await fs.readFile(eventsPath, 'utf8');
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') {
				return null;
			}
			captureException(error, { operation: 'copilotStorage:readEventsFile', sessionId });
			return null;
		}
	}

	/** Read a file from a remote host via SSH. Returns null on not-found; reports unexpected failures to Sentry. */
	private async readRemoteFile(
		filePath: string,
		sshConfig: SshRemoteConfig
	): Promise<string | null> {
		const result = await readFileRemote(filePath, sshConfig);
		if (result.success && result.data != null) return result.data;
		if (!isExpectedRemoteError(result.error)) {
			logger.warn(`Unexpected SSH failure reading ${filePath}: ${result.error}`, LOG_CONTEXT);
			captureException(new Error(result.error || 'readFileRemote failed'), {
				operation: 'copilotStorage:readRemoteFile',
				filePath,
			});
		}
		return null;
	}

	/** Calculate the total size of a session directory on a remote host. Returns 0 on not-found; reports unexpected failures. */
	private async getRemoteDirectorySize(
		sessionDir: string,
		sshConfig: SshRemoteConfig
	): Promise<number> {
		const result = await directorySizeRemote(sessionDir, sshConfig);
		if (result.success && result.data != null) return result.data;
		if (!isExpectedRemoteError(result.error)) {
			logger.warn(`Unexpected SSH failure sizing ${sessionDir}: ${result.error}`, LOG_CONTEXT);
			captureException(new Error(result.error || 'directorySizeRemote failed'), {
				operation: 'copilotStorage:getRemoteDirectorySize',
				sessionDir,
			});
		}
		return 0;
	}
}
