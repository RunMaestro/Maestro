/**
 * Oh My Pi (omp) Session Storage Implementation
 *
 * Provides access to omp's local session transcripts so omp sessions appear in
 * History and can be resumed / reconstructed on any Maestro frontend (desktop
 * AND web-desktop), matching the parity every other storage-backed agent has.
 *
 * On-disk layout (all platforms - omp uses the dotfile convention):
 *
 *   ~/.omp/agent/sessions/<cwd-slug>/<ISO-timestamp>_<sessionId>.jsonl
 *
 * The `<cwd-slug>` directory name is omp-internal (roughly the cwd with the home
 * prefix stripped and `/` replaced by `-`), so this storage never relies on
 * reproducing that derivation for correctness: it uses the slug only as a fast
 * path and always filters candidate sessions by the authoritative `cwd` carried
 * in each transcript's `session` event. A slug-rule drift therefore degrades to
 * a full scan, never to silently missing sessions.
 *
 * JSONL event vocabulary (one JSON object per line):
 *   { type: 'title' | 'title_change', title }       - human-readable session name
 *   { type: 'session', id, cwd, timestamp }         - session header (authoritative cwd)
 *   { type: 'message', id, timestamp, message: {    - a conversation turn
 *       role: 'user' | 'assistant' | 'toolResult',
 *       content: string | ContentBlock[],           - text / thinking / tool blocks
 *       usage?, model? } }                           - per-turn usage (assistant only)
 *   { type: 'model_change' | 'thinking_level_change' | 'custom' | 'custom_message' } - ignored here
 */

import path from 'path';
import os from 'os';
import { promises as fs } from 'fs';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import {
	BaseSessionStorage,
	MessagePageCollector,
	type SearchableMessage,
} from './base-session-storage';
import { MESSAGE_NOT_IN_TRANSCRIPT, type DeleteMessagePairResult } from '../agents/session-storage';
import { ModelUsageAccumulator } from '../../shared/modelUsage';
import type {
	AgentSessionInfo,
	SessionMessage,
	SessionMessagesResult,
	SessionReadOptions,
} from '../agents/session-storage';
import type { ToolType, SshRemoteConfig } from '../../shared/types';
import { isWindows, isMacOS } from '../../shared/platformDetection';
import { forEachJsonlLine } from '../utils/jsonl-stream';
import { isInitialized, getStoreInstances } from '../stores/instances';
import { isEncoreFeatureEnabled } from '../../shared/encoreFeatureDefaults';
import { OMP_WORKBENCH_SETTINGS_KEY, resolveOmpWorkbenchSettings } from '../../shared/ompWorkbench';

const LOG_CONTEXT = '[OmpSessionStorage]';

/** Cap on how much of a single transcript we parse when large-transcript streaming is off. */
const MAX_SESSION_FILE_SIZE = 100 * 1024 * 1024; // 100 MB

interface CachedOmpMetadata {
	mtimeMs: number;
	size: number;
	sessionId: string | null;
	cwd: string | null;
	info: AgentSessionInfo | null;
}

function isLargeTranscriptStreamingEnabled(): boolean {
	if (typeof isInitialized !== 'function' || !isInitialized()) return false;
	const { settingsStore } = getStoreInstances();
	if (!settingsStore) return false;
	return (
		isEncoreFeatureEnabled(settingsStore, 'ompWorkbench') &&
		resolveOmpWorkbenchSettings(settingsStore.get(OMP_WORKBENCH_SETTINGS_KEY))
			.largeTranscriptStreaming
	);
}

/**
 * True when two paths resolve to the same location, comparing case-insensitively
 * on Windows and default macOS filesystems (both case-insensitive) so a cwd that
 * differs only in casing - drive-letter casing is the classic example - is not
 * wrongly treated as a different project. Kept as a shared helper so listSessions
 * and findTranscriptPath scope by cwd in lockstep.
 */
function samePath(a: string, b: string): boolean {
	const resolvedA = path.resolve(a);
	const resolvedB = path.resolve(b);
	if (isWindows() || isMacOS()) {
		return resolvedA.toLowerCase() === resolvedB.toLowerCase();
	}
	return resolvedA === resolvedB;
}

interface OmpContentBlock {
	type: string;
	text?: string;
	thinking?: string;
	[key: string]: unknown;
}

interface OmpUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: number | { total?: number };
}

interface OmpRawMessage {
	role?: string;
	content?: OmpContentBlock[] | string;
	usage?: OmpUsage;
	model?: string;
	timestamp?: string;
}

interface OmpEvent {
	type?: string;
	id?: string;
	timestamp?: string;
	cwd?: string;
	title?: string;
	message?: OmpRawMessage;
}

/** Fully parsed transcript: the session header, title, and ordered events. */
interface OmpTranscript {
	sessionId: string;
	cwd: string | null;
	createdAt: string | null;
	title: string | null;
	events: OmpEvent[];
	filePath: string;
}

/** Extract the sessionId from a transcript filename: `<ISO-timestamp>_<sessionId>.jsonl`. */
function extractSessionIdFromFilename(filename: string): string | null {
	const base = filename.endsWith('.jsonl') ? filename.slice(0, -'.jsonl'.length) : filename;
	const underscore = base.indexOf('_');
	if (underscore < 0) return null;
	const id = base.slice(underscore + 1);
	return id.length > 0 ? id : null;
}

/** Join the `text` blocks of an omp message; thinking/tool blocks are excluded from content. */
function extractText(content: OmpContentBlock[] | string | undefined, role?: string): string {
	const text =
		typeof content === 'string'
			? content
			: Array.isArray(content)
				? content
						.filter((block) => block.type === 'text' && typeof block.text === 'string')
						.map((block) => block.text || '')
						.join('')
				: '';
	// OMP expands our @prompt-file argument into this envelope before saving it.
	// Remove only Maestro's generated transport wrapper, never a user's attachment
	// or an assistant quotation. Keep the payload intact, including nested tags.
	if (role === 'user') {
		const promptFile =
			/^<file name="[^"\r\n]*[\\/]maestro-prompt-(?:\d+-\d+-)?[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.(?:txt|md)">\r?\n([\s\S]*?)\r?\n<\/file>\r?\n?$/i.exec(
				text
			);
		if (promptFile) return promptFile[1];
	}
	return text;
}

/** Pull the tool_use / tool_result blocks (if any) so the History renderer can show them. */
function extractToolUse(content: OmpContentBlock[] | string | undefined): unknown {
	if (!Array.isArray(content)) return undefined;
	const toolBlocks = content.filter(
		(block) => block.type === 'tool_use' || block.type === 'tool_result'
	);
	return toolBlocks.length > 0 ? toolBlocks : undefined;
}

/** Normalize an omp cost value (number or `{ total }`) to USD. */
function normalizeCost(cost: OmpUsage['cost']): number {
	if (typeof cost === 'number') return cost;
	if (cost && typeof cost === 'object' && typeof cost.total === 'number') return cost.total;
	return 0;
}

/**
 * Oh My Pi Session Storage.
 *
 * Local transcripts only for v1: SSH-remote omp History is not yet wired and
 * degrades to empty/no-op (never throws). This is a deliberate gap vs. storages
 * that already implement remote list/read (e.g. Factory Droid) - tracked as a
 * follow-up so remote omp History/resume returns nothing rather than erroring.
 */
export class OmpSessionStorage extends BaseSessionStorage {
	readonly agentId: ToolType = 'omp';
	private readonly metadataCache = new Map<string, CachedOmpMetadata>();

	private async streamMetadata(
		filePath: string,
		projectPath: string,
		sizeBytes: number,
		mtime: Date
	): Promise<CachedOmpMetadata> {
		const cached = this.metadataCache.get(filePath);
		if (cached && cached.mtimeMs === mtime.getTime() && cached.size === sizeBytes) {
			return cached;
		}

		let sessionId: string | null = null;
		let cwd: string | null = null;
		let createdAt: string | null = null;
		let title: string | null = null;
		let firstMessage = '';
		let messageCount = 0;
		let inputTokens = 0;
		let outputTokens = 0;
		let cacheReadTokens = 0;
		let cacheCreationTokens = 0;
		let costUsd = 0;
		let lastTimestamp: string | null = null;
		const modelAcc = new ModelUsageAccumulator();

		await forEachJsonlLine(filePath, (line) => {
			// Fast-skip giant toolResult and compaction payloads during metadata indexing
			const head = line.slice(0, 320);
			if (head.includes('"role":"toolResult"') || head.includes('"role": "toolResult"')) {
				return;
			}
			if (head.includes('"type":"compaction"') || head.includes('"type": "compaction"')) {
				return;
			}
			let event: OmpEvent;
			try {
				event = JSON.parse(line) as OmpEvent;
			} catch {
				return;
			}
			if (event.type === 'session') {
				cwd = typeof event.cwd === 'string' ? event.cwd : cwd;
				createdAt = typeof event.timestamp === 'string' ? event.timestamp : createdAt;
				sessionId = typeof event.id === 'string' ? event.id : sessionId;
				return;
			}
			if (event.type === 'title' || event.type === 'title_change') {
				if (typeof event.title === 'string' && event.title.trim()) title = event.title.trim();
				return;
			}
			if (event.type !== 'message' || !event.message) return;
			const role = event.message.role;
			if (role !== 'user' && role !== 'assistant') return;

			messageCount++;
			if (event.timestamp) lastTimestamp = event.timestamp;
			if (!firstMessage && role === 'user') {
				const text = extractText(event.message.content, role).trim();
				if (text && !text.startsWith('# Maestro System Context')) {
					firstMessage = text.slice(0, 200);
				}
			}
			const usage = event.message.usage;
			if (role === 'assistant' && usage) {
				const input = usage.input || 0;
				const output = usage.output || 0;
				const cacheRead = usage.cacheRead || 0;
				const cacheWrite = usage.cacheWrite || 0;
				inputTokens += input;
				outputTokens += output;
				cacheReadTokens += cacheRead;
				cacheCreationTokens += cacheWrite;
				costUsd += normalizeCost(usage.cost);
				if (input || output || cacheRead || cacheWrite) {
					modelAcc.add(event.message.model, {
						inputTokens: input,
						outputTokens: output,
						cacheReadTokens: cacheRead,
						cacheCreationTokens: cacheWrite,
					});
				}
			}
		});

		if (!sessionId) sessionId = extractSessionIdFromFilename(path.basename(filePath));
		const resolvedCreated = createdAt || mtime.toISOString();
		const resolvedModified = lastTimestamp || mtime.toISOString();
		const durationSeconds = lastTimestamp
			? Math.max(
					0,
					Math.floor(
						(new Date(resolvedModified).getTime() - new Date(resolvedCreated).getTime()) / 1000
					)
				)
			: 0;

		const info: AgentSessionInfo | null = sessionId
			? {
					sessionId,
					projectPath,
					timestamp: resolvedCreated,
					modifiedAt: resolvedModified,
					firstMessage: firstMessage || title || 'Oh My Pi session',
					messageCount,
					sizeBytes,
					costUsd: costUsd > 0 ? costUsd : undefined,
					inputTokens,
					outputTokens,
					cacheReadTokens,
					cacheCreationTokens,
					byModel: modelAcc.isEmpty ? undefined : modelAcc.finalize(),
					durationSeconds,
					sessionName: title || undefined,
				}
			: null;

		const entry: CachedOmpMetadata = {
			mtimeMs: mtime.getTime(),
			size: sizeBytes,
			sessionId,
			cwd,
			info,
		};
		this.metadataCache.set(filePath, entry);
		return entry;
	}

	private async parseTranscript(
		filePath: string,
		suppliedContent?: string
	): Promise<OmpTranscript | null> {
		const allowLarge = isLargeTranscriptStreamingEnabled();
		const events: OmpEvent[] = [];
		let cwd: string | null = null;
		let createdAt: string | null = null;
		let title: string | null = null;
		let sessionId: string | null = null;

		const processLine = (line: string) => {
			const trimmed = line.trim();
			if (!trimmed) return;
			const head = trimmed.slice(0, 320);
			if (
				allowLarge &&
				(head.includes('"role":"toolResult"') || head.includes('"role": "toolResult"'))
			) {
				return;
			}
			if (
				allowLarge &&
				(head.includes('"type":"compaction"') || head.includes('"type": "compaction"'))
			) {
				const tsMatch = /"timestamp"\s*:\s*"([^"]+)"/.exec(head);
				events.push({ type: 'compaction', timestamp: tsMatch?.[1] });
				return;
			}
			let event: OmpEvent;
			try {
				event = JSON.parse(trimmed) as OmpEvent;
			} catch {
				return;
			}
			events.push(event);

			if (event.type === 'session') {
				cwd = typeof event.cwd === 'string' ? event.cwd : cwd;
				createdAt = typeof event.timestamp === 'string' ? event.timestamp : createdAt;
				sessionId = typeof event.id === 'string' ? event.id : sessionId;
			} else if (event.type === 'title' || event.type === 'title_change') {
				if (typeof event.title === 'string' && event.title.trim()) title = event.title.trim();
			}
		};

		try {
			if (suppliedContent !== undefined) {
				for (const line of suppliedContent.split('\n')) processLine(line);
			} else {
				const stat = await fs.stat(filePath);
				if (!allowLarge && stat.size > MAX_SESSION_FILE_SIZE) {
					logger.warn(`Skipping oversized omp transcript: ${filePath}`, LOG_CONTEXT, {
						size: stat.size,
					});
					return null;
				}
				if (allowLarge && stat.size > MAX_SESSION_FILE_SIZE) {
					await forEachJsonlLine(filePath, processLine);
				} else {
					const raw = await fs.readFile(filePath, 'utf-8');
					for (const line of raw.split('\n')) processLine(line);
				}
			}
		} catch (error) {
			logger.debug(`Failed to read omp transcript: ${filePath}`, LOG_CONTEXT, { error });
			return null;
		}

		if (!sessionId) sessionId = extractSessionIdFromFilename(path.basename(filePath));
		if (!sessionId) return null;

		return { sessionId, cwd, createdAt, title, events, filePath };
	}

	/**
	 * Every omp transcript path across all session directories. Listing and
	 * lookup then filter by the authoritative `cwd` (or sessionId) carried inside
	 * each transcript, so correctness never depends on reproducing omp's internal
	 * directory-slug scheme - a stale or unexpected slug dir can never hide a
	 * matching session. Reads all directories per call; an mtime cache is a
	 * follow-up if omp session volume grows (cf. Codex storage).
	 */
	private async collectTranscriptFiles(): Promise<string[]> {
		// omp sessions root: ~/.omp/agent/sessions (dotfile convention on every platform).
		const root = path.join(os.homedir(), '.omp', 'agent', 'sessions');

		let subdirs: string[];
		try {
			const entries = await fs.readdir(root, { withFileTypes: true });
			subdirs = entries.filter((e) => e.isDirectory()).map((e) => path.join(root, e.name));
		} catch {
			return [];
		}

		const perDir = await Promise.all(
			subdirs.map(async (dir) => {
				try {
					const entries = await fs.readdir(dir);
					return entries.filter((e) => e.endsWith('.jsonl')).map((e) => path.join(dir, e));
				} catch {
					return [];
				}
			})
		);
		return perDir.flat();
	}

	async listSessions(
		projectPath: string,
		sshConfig?: SshRemoteConfig
	): Promise<AgentSessionInfo[]> {
		if (sshConfig) {
			logger.debug('omp History over SSH is not supported yet; returning no sessions', LOG_CONTEXT);
			return [];
		}

		const target = path.resolve(projectPath);
		const files = await this.collectTranscriptFiles();
		const sessions: AgentSessionInfo[] = [];

		const allowLarge = isLargeTranscriptStreamingEnabled();
		for (const filePath of files) {
			try {
				const stat = await fs.stat(filePath);
				if (allowLarge) {
					const meta = await this.streamMetadata(filePath, target, stat.size, stat.mtime);
					if (!meta.cwd || !meta.info) continue;
					if (!samePath(meta.cwd, projectPath)) continue;
					sessions.push({ ...meta.info, projectPath: target });
					continue;
				}
				const transcript = await this.parseTranscript(filePath);
				if (!transcript || !transcript.cwd) continue;
				// Authoritative filter: only sessions whose header cwd matches the project.
				if (!samePath(transcript.cwd, projectPath)) continue;

				const info = this.buildSessionInfo(transcript, target, stat.size, stat.mtime);
				sessions.push(info);
			} catch (error) {
				captureException(error, { operation: 'ompStorage:listSessions', filePath });
				logger.warn(`Error reading omp session: ${filePath}`, LOG_CONTEXT, { error });
			}
		}

		sessions.sort((a, b) => new Date(b.modifiedAt).getTime() - new Date(a.modifiedAt).getTime());
		logger.info(`Found ${sessions.length} omp sessions for project: ${projectPath}`, LOG_CONTEXT);
		return sessions;
	}

	private buildSessionInfo(
		transcript: OmpTranscript,
		projectPath: string,
		sizeBytes: number,
		mtime: Date
	): AgentSessionInfo {
		let firstMessage = '';
		let messageCount = 0;
		let inputTokens = 0;
		let outputTokens = 0;
		let cacheReadTokens = 0;
		let cacheCreationTokens = 0;
		let costUsd = 0;
		let lastTimestamp: string | null = null;
		const modelAcc = new ModelUsageAccumulator();

		for (const event of transcript.events) {
			if (event.type !== 'message' || !event.message) continue;
			const role = event.message.role;
			if (role !== 'user' && role !== 'assistant') continue;

			messageCount++;
			if (event.timestamp) lastTimestamp = event.timestamp;

			if (!firstMessage && role === 'user') {
				const text = extractText(event.message.content, role).trim();
				// Skip the injected Maestro system-context turn so the preview shows
				// the user's actual first request, not the boilerplate prompt.
				if (text && !text.startsWith('# Maestro System Context')) {
					firstMessage = text.slice(0, 200);
				}
			}

			const usage = event.message.usage;
			if (role === 'assistant' && usage) {
				const input = usage.input || 0;
				const output = usage.output || 0;
				const cacheRead = usage.cacheRead || 0;
				const cacheWrite = usage.cacheWrite || 0;
				inputTokens += input;
				outputTokens += output;
				cacheReadTokens += cacheRead;
				cacheCreationTokens += cacheWrite;
				costUsd += normalizeCost(usage.cost);
				if (input || output || cacheRead || cacheWrite) {
					modelAcc.add(event.message.model, {
						inputTokens: input,
						outputTokens: output,
						cacheReadTokens: cacheRead,
						cacheCreationTokens: cacheWrite,
					});
				}
			}
		}

		const createdAt = transcript.createdAt || mtime.toISOString();
		const modifiedAt = lastTimestamp || mtime.toISOString();
		const durationSeconds = lastTimestamp
			? Math.max(
					0,
					Math.floor((new Date(modifiedAt).getTime() - new Date(createdAt).getTime()) / 1000)
				)
			: 0;

		return {
			sessionId: transcript.sessionId,
			projectPath,
			timestamp: createdAt,
			modifiedAt,
			firstMessage: firstMessage || transcript.title || 'Oh My Pi session',
			messageCount,
			sizeBytes,
			costUsd: costUsd > 0 ? costUsd : undefined,
			inputTokens,
			outputTokens,
			cacheReadTokens,
			cacheCreationTokens,
			byModel: modelAcc.isEmpty ? undefined : modelAcc.finalize(),
			durationSeconds,
			sessionName: transcript.title || undefined,
		};
	}

	/**
	 * Read only the opening header chunk of a JSONL transcript to extract its
	 * authoritative `sessionId` and `cwd` without parsing multi-megabyte bodies.
	 */
	private async readSessionHeader(
		filePath: string
	): Promise<{ sessionId: string | null; cwd: string | null } | null> {
		let handle: fs.FileHandle | null = null;
		try {
			handle = await fs.open(filePath, 'r');
			const buf = Buffer.allocUnsafe(8192);
			const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
			if (bytesRead <= 0) return null;
			const lines = buf.toString('utf8', 0, bytesRead).split(/\r?\n/);
			let sessionId = extractSessionIdFromFilename(path.basename(filePath));
			let cwd: string | null = null;
			for (const raw of lines) {
				const trimmed = raw.trim();
				if (!trimmed) continue;
				try {
					const event = JSON.parse(trimmed) as OmpEvent;
					if (event.type === 'session') {
						if (typeof event.id === 'string' && event.id) sessionId = event.id;
						if (typeof event.cwd === 'string' && event.cwd) cwd = event.cwd;
						break;
					}
				} catch {
					// Truncated last line in the 8KB slice or malformed line
				}
			}
			return { sessionId, cwd };
		} catch {
			return null;
		} finally {
			await handle?.close().catch(() => {});
		}
	}

	/**
	 * Resolve the transcript path for a sessionId WITHIN a project. Requires
	 * BOTH the session id and the authoritative `cwd` to match, so a same-id
	 * transcript belonging to another project is never returned - read/delete
	 * stay project-scoped, matching listSessions().
	 *
	 * Checks filename-matching candidates first using an 8 KB header read so
	 * lookups stay O(1) even with hundreds of multi-megabyte transcripts on disk.
	 */
	private async findTranscriptPath(projectPath: string, sessionId: string): Promise<string | null> {
		// Support warm OMP RPC tabs that bind `agentSessionId` to the `.jsonl` file path.
		if (sessionId.toLowerCase().endsWith('.jsonl')) {
			const header = await this.readSessionHeader(sessionId);
			if (header?.cwd && samePath(header.cwd, projectPath)) {
				return sessionId;
			}
		}

		const files = await this.collectTranscriptFiles();
		const fastMatches: string[] = [];
		const rest: string[] = [];
		for (const filePath of files) {
			if (extractSessionIdFromFilename(path.basename(filePath)) === sessionId) {
				fastMatches.push(filePath);
			} else {
				rest.push(filePath);
			}
		}

		for (const filePath of fastMatches) {
			const header = await this.readSessionHeader(filePath);
			if (!header?.cwd || header.sessionId !== sessionId) continue;
			if (samePath(header.cwd, projectPath)) return filePath;
		}

		for (const filePath of rest) {
			const header = await this.readSessionHeader(filePath);
			if (!header?.cwd || header.sessionId !== sessionId) continue;
			if (samePath(header.cwd, projectPath)) return filePath;
		}
		return null;
	}

	/**
	 * Stream an on-disk OMP transcript line-by-line into a bounded
	 * `MessagePageCollector` so reading a page from a 100+ MB transcript keeps
	 * heap usage proportional to `offset + limit` instead of full file size.
	 */
	private async readSessionMessagesStreaming(
		filePath: string,
		options?: SessionReadOptions
	): Promise<SessionMessagesResult> {
		const collector = new MessagePageCollector(options);
		let createdAt = '';
		let sessionId = extractSessionIdFromFilename(path.basename(filePath)) ?? '';
		let messageCount = 0;

		try {
			await forEachJsonlLine(filePath, (line) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				const head = trimmed.slice(0, 320);
				if (head.includes('"role":"toolResult"') || head.includes('"role": "toolResult"')) {
					return;
				}
				if (head.includes('"type":"compaction"') || head.includes('"type": "compaction"')) {
					const tsMatch = /"timestamp"\s*:\s*"([^"]+)"/.exec(head);
					const idMatch = /"id"\s*:\s*"([^"]+)"/.exec(head);
					collector.push({
						type: 'assistant',
						role: 'assistant',
						content: '--- Context compacted ---',
						timestamp: tsMatch?.[1] || createdAt,
						uuid: idMatch?.[1] || `${sessionId}-compaction-${messageCount}`,
					});
					messageCount += 1;
					return;
				}
				let event: OmpEvent;
				try {
					event = JSON.parse(trimmed) as OmpEvent;
				} catch {
					return;
				}
				if (event.type === 'session') {
					if (typeof event.timestamp === 'string') createdAt = event.timestamp;
					if (typeof event.id === 'string') sessionId = event.id;
					return;
				}
				if (event.type !== 'message' || !event.message) return;
				const role = event.message.role;
				if (role !== 'user' && role !== 'assistant') return;

				const content = extractText(event.message.content, role);
				const toolUse = extractToolUse(event.message.content);
				if (!content && !toolUse) return;

				collector.push({
					type: role,
					role,
					content,
					timestamp: event.timestamp || createdAt,
					uuid: event.id || `${sessionId}-${messageCount}`,
					toolUse,
				});
				messageCount += 1;
			});
		} catch (error) {
			logger.debug(`Failed to stream omp transcript messages: ${filePath}`, LOG_CONTEXT, { error });
			return { messages: [], total: 0, hasMore: false };
		}

		return collector.result();
	}

	async readSessionMessages(
		projectPath: string,
		sessionId: string,
		options?: SessionReadOptions,
		sshConfig?: SshRemoteConfig
	): Promise<SessionMessagesResult> {
		if (sshConfig) {
			return { messages: [], total: 0, hasMore: false };
		}

		const filePath = options?.filePath ?? (await this.findTranscriptPath(projectPath, sessionId));
		if (!filePath) return { messages: [], total: 0, hasMore: false };

		if (options?.content === undefined) {
			try {
				const stat = await fs.stat(filePath);
				const allowLarge = isLargeTranscriptStreamingEnabled();
				if (stat.size > MAX_SESSION_FILE_SIZE) {
					if (!allowLarge) {
						logger.warn(`Skipping oversized omp transcript: ${filePath}`, LOG_CONTEXT, {
							size: stat.size,
						});
						return { messages: [], total: 0, hasMore: false };
					}
					return this.readSessionMessagesStreaming(filePath, options);
				}
			} catch (error) {
				logger.debug(`Failed to stat omp transcript: ${filePath}`, LOG_CONTEXT, { error });
				return { messages: [], total: 0, hasMore: false };
			}
		}

		const transcript = await this.parseTranscript(filePath, options?.content);
		if (!transcript) return { messages: [], total: 0, hasMore: false };

		const messages: SessionMessage[] = [];
		for (const event of transcript.events) {
			if (event.type === 'compaction') {
				messages.push({
					type: 'assistant',
					role: 'assistant',
					content: '--- Context compacted ---',
					timestamp: event.timestamp || transcript.createdAt || '',
					uuid: event.id || `${transcript.sessionId}-compaction-${messages.length}`,
				});
				continue;
			}
			if (event.type !== 'message' || !event.message) continue;
			const role = event.message.role;
			if (role !== 'user' && role !== 'assistant') continue;

			const content = extractText(event.message.content, role);
			const toolUse = extractToolUse(event.message.content);
			if (!content && !toolUse) continue;

			messages.push({
				type: role,
				role,
				content,
				timestamp: event.timestamp || transcript.createdAt || '',
				uuid: event.id || `${transcript.sessionId}-${messages.length}`,
				toolUse,
			});
		}

		return BaseSessionStorage.applyMessagePagination(messages, options);
	}

	protected async getSearchableMessages(
		sessionId: string,
		projectPath: string,
		sshConfig?: SshRemoteConfig
	): Promise<SearchableMessage[]> {
		if (sshConfig) return [];
		const filePath = await this.findTranscriptPath(projectPath, sessionId);
		if (!filePath) return [];
		const transcript = await this.parseTranscript(filePath);
		if (!transcript) return [];

		const out: SearchableMessage[] = [];
		for (const event of transcript.events) {
			if (event.type !== 'message' || !event.message) continue;
			const role = event.message.role;
			if (role !== 'user' && role !== 'assistant') continue;
			const textContent = extractText(event.message.content, role);
			if (textContent.length > 0) out.push({ role, textContent });
		}
		return out;
	}

	getSessionPath(): string | null {
		// Deliberately null (a considered call, not an oversight): an omp transcript
		// lives at a timestamped filename under a cwd-slug dir, so it is not
		// derivable synchronously from a sessionId. This matches Codex's storage,
		// which returns null here for the same reason and resolves paths via an
		// async search instead. A synchronous directory scan would be an O(n^2)
		// blocking footgun in the agentSessions.ts loop callers. Consequence, same
		// as Codex: the starred-transcript mirror cannot snapshot an omp session
		// and getSessionPath-based name backfill skips omp - omp History itself is
		// unaffected (served by listSessions/readSessionMessages). Tracked as a
		// follow-up (a list/read-warmed path cache would enable starred snapshots).
		return null;
	}

	async deleteMessagePair(
		projectPath: string,
		sessionId: string,
		userMessageUuid: string,
		fallbackContent?: string,
		sshConfig?: SshRemoteConfig
	): Promise<DeleteMessagePairResult> {
		if (sshConfig) {
			return { success: false, error: 'Delete not supported for remote omp sessions' };
		}

		const filePath = await this.findTranscriptPath(projectPath, sessionId);
		if (!filePath) return { success: false, error: 'Session not found' };

		try {
			const content = await fs.readFile(filePath, 'utf-8');
			const lines = content.split('\n');
			const newLines: string[] = [];
			let linesRemoved = 0;
			let foundUserMessage = false;
			let skipUntilNextUser = false;

			for (const line of lines) {
				if (!line.trim()) {
					newLines.push(line);
					continue;
				}
				let parsed: OmpEvent;
				try {
					parsed = JSON.parse(line) as OmpEvent;
				} catch {
					newLines.push(line);
					continue;
				}

				const isMessage = parsed.type === 'message' && !!parsed.message;
				const role = parsed.message?.role;

				if (!foundUserMessage && isMessage && role === 'user') {
					const byUuid = parsed.id === userMessageUuid;
					const byContent =
						!!fallbackContent &&
						extractText(parsed.message?.content, parsed.message?.role).trim().toLowerCase() ===
							fallbackContent.trim().toLowerCase();
					if (byUuid || byContent) {
						foundUserMessage = true;
						skipUntilNextUser = true;
						linesRemoved++;
						continue;
					}
				}

				if (skipUntilNextUser) {
					// Stop skipping at the next user turn; everything between (assistant
					// replies, tool results) belongs to the removed pair.
					if (isMessage && role === 'user') {
						skipUntilNextUser = false;
						newLines.push(line);
					} else {
						linesRemoved++;
					}
				} else {
					newLines.push(line);
				}
			}

			if (!foundUserMessage) return MESSAGE_NOT_IN_TRANSCRIPT;

			await fs.writeFile(filePath, newLines.join('\n'), 'utf-8');
			logger.info('Deleted message pair from omp session', LOG_CONTEXT, {
				sessionId,
				linesRemoved,
			});
			return { success: true, linesRemoved };
		} catch (error) {
			captureException(error, { operation: 'ompStorage:deleteMessagePair', sessionId });
			logger.error('Error deleting message pair from omp session', LOG_CONTEXT, {
				sessionId,
				error,
			});
			return { success: false, error: String(error) };
		}
	}
}
