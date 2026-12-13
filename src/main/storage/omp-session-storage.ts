/**
 * Oh My Pi (omp) Session Storage Implementation
 *
 * On-disk layout (all platforms - omp uses the dotfile convention):
 *   ~/.omp/agent/sessions/<cwd-slug>/<ISO-timestamp>_<sessionId>.jsonl
 *
 * JSONL event vocabulary (one JSON object per line):
 *   { type: 'title' | 'title_change', title }       - human-readable session name
 *   { type: 'session', id, cwd, timestamp }         - session header (authoritative cwd)
 *   { type: 'message', id, timestamp, message: {    - a conversation turn
 *       role: 'user' | 'assistant' | 'toolResult',
 *       content: string | ContentBlock[],
 *       usage?, model? } }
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
import { fileFingerprint, getSessionInfoCache, type SessionFileRef } from './session-info-cache';
import { MESSAGE_NOT_IN_TRANSCRIPT, type DeleteMessagePairResult } from '../agents/session-storage';
import { ModelUsageAccumulator } from '../../shared/modelUsage';
import type {
	AgentSessionInfo,
	SessionMessagesResult,
	SessionReadOptions,
} from '../agents/session-storage';
import type { ToolType, SshRemoteConfig } from '../../shared/types';
import { isWindows, isMacOS } from '../../shared/platformDetection';
import { forEachJsonlLine } from '../utils/jsonl-stream';

const LOG_CONTEXT = '[OmpSessionStorage]';

/** Cap on how much of a single transcript we parse when large-transcript streaming is off. */
const MAX_SESSION_FILE_SIZE = 100 * 1024 * 1024; // 100 MB

/**
 * Registered by the Electron main process (never imported statically here so
 * Node worker threads such as `memory-worker.ts` stay Electron-free).
 */
let largeTranscriptStreamingPredicate: (() => boolean) | null = null;

export function setLargeTranscriptStreamingPredicate(predicate: (() => boolean) | null): void {
	largeTranscriptStreamingPredicate = predicate;
}

function isLargeTranscriptStreamingEnabled(): boolean {
	return largeTranscriptStreamingPredicate ? largeTranscriptStreamingPredicate() : false;
}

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

function isToolResultHead(head: string): boolean {
	return head.includes('"role":"toolResult"') || head.includes('"role": "toolResult"');
}

function isCompactionHead(head: string): boolean {
	return head.includes('"type":"compaction"') || head.includes('"type": "compaction"');
}

/**
 * Stream-fold an omp transcript into an `AgentSessionInfo` carrying its
 * authoritative `cwd` as `projectPath`. Returns null if the transcript lacks
 * either a `sessionId` or `cwd`.
 */
async function foldOmpSessionInfo(
	filePath: string,
	sizeBytes: number,
	mtimeMs: number
): Promise<AgentSessionInfo | null> {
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
		const head = line.slice(0, 320);
		if (isToolResultHead(head) || isCompactionHead(head)) return;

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
	if (!sessionId || !cwd) return null;

	const mtimeIso = new Date(mtimeMs).toISOString();
	const resolvedCreated = createdAt || mtimeIso;
	const resolvedModified = lastTimestamp || mtimeIso;
	const durationSeconds = lastTimestamp
		? Math.max(
				0,
				Math.floor(
					(new Date(resolvedModified).getTime() - new Date(resolvedCreated).getTime()) / 1000
				)
			)
		: 0;

	return {
		sessionId,
		projectPath: cwd,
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
	};
}

/**
 * Stream lines (from disk or supplied content) into a bounded `MessagePageCollector`.
 */
async function collectOmpMessages(
	filePath: string,
	options?: SessionReadOptions,
	includeCompactions = true
): Promise<SessionMessagesResult> {
	const collector = new MessagePageCollector(options);
	let createdAt = '';
	let sessionId = extractSessionIdFromFilename(path.basename(filePath)) ?? '';
	let messageCount = 0;

	const handleLine = (line: string) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		const head = trimmed.slice(0, 320);
		if (isToolResultHead(head)) return;
		if (isCompactionHead(head)) {
			if (includeCompactions) {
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
			}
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
		if (event.type === 'compaction') {
			if (includeCompactions) {
				collector.push({
					type: 'assistant',
					role: 'assistant',
					content: '--- Context compacted ---',
					timestamp: typeof event.timestamp === 'string' ? event.timestamp : createdAt,
					uuid: typeof event.id === 'string' ? event.id : `${sessionId}-compaction-${messageCount}`,
				});
				messageCount += 1;
			}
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
	};

	if (options?.content !== undefined) {
		for (const line of options.content.split('\n')) handleLine(line);
		return collector.result();
	}

	try {
		const stat = await fs.stat(filePath);
		if (stat.size > MAX_SESSION_FILE_SIZE && !isLargeTranscriptStreamingEnabled()) {
			logger.warn(`Skipping oversized omp transcript: ${filePath}`, LOG_CONTEXT, {
				size: stat.size,
			});
			return { messages: [], total: 0, hasMore: false };
		}
		await forEachJsonlLine(filePath, handleLine);
	} catch (error) {
		logger.debug(`Failed to read omp transcript messages: ${filePath}`, LOG_CONTEXT, { error });
		return { messages: [], total: 0, hasMore: false };
	}

	return collector.result();
}

/**
 * Oh My Pi Session Storage (local transcripts only).
 */
export class OmpSessionStorage extends BaseSessionStorage {
	readonly agentId: ToolType = 'omp';

	private getSessionsRoot(): string {
		return path.join(os.homedir(), '.omp', 'agent', 'sessions');
	}

	private async collectTranscriptFiles(): Promise<string[]> {
		const root = this.getSessionsRoot();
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
		const allowLarge = isLargeTranscriptStreamingEnabled();
		const refs: SessionFileRef[] = [];
		const statsByKey = new Map<string, { size: number; mtimeMs: number }>();

		for (const filePath of files) {
			try {
				const stat = await fs.stat(filePath);
				if (!allowLarge && stat.size > MAX_SESSION_FILE_SIZE) {
					logger.warn(`Skipping oversized omp transcript: ${filePath}`, LOG_CONTEXT, {
						size: stat.size,
					});
					continue;
				}
				refs.push({
					key: filePath,
					fingerprint: fileFingerprint(stat.size, stat.mtimeMs),
					sizeBytes: stat.size,
				});
				statsByKey.set(filePath, { size: stat.size, mtimeMs: stat.mtimeMs });
			} catch (error) {
				captureException(error, { operation: 'ompStorage:listSessions', filePath });
				logger.warn(`Error reading omp session: ${filePath}`, LOG_CONTEXT, { error });
			}
		}

		const allInfos = await getSessionInfoCache('omp').resolve(
			this.getSessionsRoot(),
			refs,
			async (ref) => {
				const stat = statsByKey.get(ref.key);
				if (!stat) return null;
				try {
					return await foldOmpSessionInfo(ref.key, stat.size, stat.mtimeMs);
				} catch (error) {
					captureException(error, { operation: 'ompStorage:listSessions', filePath: ref.key });
					logger.warn(`Error reading omp session: ${ref.key}`, LOG_CONTEXT, { error });
					return null;
				}
			},
			{ prune: true }
		);

		const sessions = allInfos
			.filter((info) => samePath(info.projectPath, projectPath))
			.map((info) => ({ ...info, projectPath: target }));

		BaseSessionStorage.sortSessionsByModifiedDesc(sessions);
		logger.info(`Found ${sessions.length} omp sessions for project: ${projectPath}`, LOG_CONTEXT);
		return sessions;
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

		for (const filePath of [...fastMatches, ...rest]) {
			const header = await this.readSessionHeader(filePath);
			if (!header?.cwd || header.sessionId !== sessionId) continue;
			if (samePath(header.cwd, projectPath)) return filePath;
		}
		return null;
	}

	async readSessionMessages(
		projectPath: string,
		sessionId: string,
		options?: SessionReadOptions,
		sshConfig?: SshRemoteConfig
	): Promise<SessionMessagesResult> {
		if (sshConfig) return { messages: [], total: 0, hasMore: false };
		const filePath = options?.filePath ?? (await this.findTranscriptPath(projectPath, sessionId));
		if (!filePath) return { messages: [], total: 0, hasMore: false };
		return collectOmpMessages(filePath, options, true);
	}

	protected async getSearchableMessages(
		sessionId: string,
		projectPath: string,
		sshConfig?: SshRemoteConfig
	): Promise<SearchableMessage[]> {
		if (sshConfig) return [];
		const filePath = await this.findTranscriptPath(projectPath, sessionId);
		if (!filePath) return [];
		const { messages } = await collectOmpMessages(
			filePath,
			{ offset: 0, limit: Number.MAX_SAFE_INTEGER },
			false
		);
		return BaseSessionStorage.toSearchableMessages(messages);
	}

	getSessionPath(): string | null {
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
