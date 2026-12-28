/**
 * Factory Droid Session Storage Implementation
 *
 * Factory Droid stores sessions as JSONL files in ~/.factory/sessions/:
 * - ~/.factory/sessions/<encoded-project-path>/<uuid>.jsonl - Message history
 * - ~/.factory/sessions/<encoded-project-path>/<uuid>.settings.json - Session metadata
 */

import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { readLocalTranscript, readRemoteTranscript } from './transcript-read';
import { BaseSessionStorage, type SearchableMessage } from './base-session-storage';
import { createStorageFs, type StorageStat } from './storage-fs';
import { fileFingerprint, getSessionInfoCache, type SessionFileRef } from './session-info-cache';
import { listDirWithStatsRemote } from '../utils/remote-fs';
import {
	LOCAL_SESSION_PARSE_CONCURRENCY,
	LOCAL_SESSION_READ_CONCURRENCY,
	REMOTE_SESSION_READ_CONCURRENCY,
	mapWithConcurrency,
} from '../utils/concurrency';
import { MESSAGE_NOT_IN_TRANSCRIPT, type DeleteMessagePairResult } from '../agents/session-storage';
import { ModelUsageAccumulator } from '../../shared/modelUsage';
import { extractTextFromContent } from '../../shared/claudeTranscriptMessages';
import type {
	AgentSessionInfo,
	SessionMessagesResult,
	SessionReadOptions,
	SessionMessage,
} from '../agents';
import type { ToolType, SshRemoteConfig } from '../../shared/types';

const LOG_CONTEXT = '[FactoryDroidSessionStorage]';

function getFactorySessionsDir(): string {
	return path.join(os.homedir(), '.factory', 'sessions');
}

interface FactoryContentItem {
	type: 'text' | 'thinking' | 'tool_use' | 'tool_result';
	text?: string;
	thinking?: string;
	signature?: string;
	id?: string;
	name?: string;
	input?: Record<string, unknown>;
	tool_use_id?: string;
	content?: string;
}

interface FactoryMessage {
	type: 'message';
	id: string;
	timestamp: string;
	message: {
		role: 'user' | 'assistant';
		content: FactoryContentItem[] | string;
	};
	parentId?: string;
}

interface FactorySettings {
	assistantActiveTimeMs?: number;
	model?: string;
	reasoningEffort?: string;
	autonomyMode?: string;
	tokenUsage?: {
		inputTokens?: number;
		outputTokens?: number;
		cacheCreationTokens?: number;
		cacheReadTokens?: number;
		thinkingTokens?: number;
	};
	providerLock?: string;
	providerLockTimestamp?: string;
}

function encodeProjectPath(projectPath: string, isRemote = false): string {
	if (isRemote) {
		return projectPath.replace(/\\/g, '/').replace(/\//g, '-');
	}
	return path.resolve(projectPath).replace(/[\\/]/g, '-');
}

function buildFactorySessionInfo(
	sessionId: string,
	projectPath: string,
	messages: FactoryMessage[],
	settings: FactorySettings | null,
	stat: StorageStat
): AgentSessionInfo {
	let firstMessage = '';
	for (const msg of messages) {
		if (msg.message.role === 'user') {
			const textContent = extractTextFromContent(msg.message.content);
			if (textContent.trim()) {
				firstMessage = textContent.slice(0, 200);
				break;
			}
		}
	}

	const messageCount = messages.filter(
		(m) => m.message.role === 'user' || m.message.role === 'assistant'
	).length;

	let durationSeconds = 0;
	if (settings?.assistantActiveTimeMs) {
		durationSeconds = Math.round(settings.assistantActiveTimeMs / 1000);
	} else if (messages.length >= 2) {
		const firstTime = new Date(messages[0].timestamp).getTime();
		const lastTime = new Date(messages[messages.length - 1].timestamp).getTime();
		durationSeconds = Math.max(0, Math.floor((lastTime - firstTime) / 1000));
	}

	const fallbackCreated = new Date(stat.birthtimeMs ?? stat.mtimeMs).toISOString();
	const fallbackModified = new Date(stat.mtimeMs).toISOString();
	const createdAt = messages[0]?.timestamp || fallbackCreated;
	const modifiedAt = messages[messages.length - 1]?.timestamp || fallbackModified;

	// Factory Droid is single-model per session with pre-aggregated tokenUsage;
	// attribute the whole bucket to settings.model (for both local and remote).
	const modelAcc = new ModelUsageAccumulator();
	const usage = settings?.tokenUsage;
	if (
		usage?.inputTokens ||
		usage?.outputTokens ||
		usage?.cacheReadTokens ||
		usage?.cacheCreationTokens
	) {
		modelAcc.add(settings?.model, {
			inputTokens: usage.inputTokens || 0,
			outputTokens: usage.outputTokens || 0,
			cacheReadTokens: usage.cacheReadTokens || 0,
			cacheCreationTokens: usage.cacheCreationTokens || 0,
		});
	}

	return {
		sessionId,
		projectPath,
		timestamp: createdAt,
		modifiedAt,
		firstMessage: firstMessage || 'Factory Droid session',
		messageCount,
		sizeBytes: stat.size,
		inputTokens: usage?.inputTokens || 0,
		outputTokens: usage?.outputTokens || 0,
		cacheReadTokens: usage?.cacheReadTokens || 0,
		cacheCreationTokens: usage?.cacheCreationTokens || 0,
		durationSeconds,
		byModel: modelAcc.isEmpty ? undefined : modelAcc.finalize(),
	};
}

/**
 * Factory Droid Session Storage Implementation
 */
export class FactoryDroidSessionStorage extends BaseSessionStorage {
	readonly agentId: ToolType = 'factory-droid';

	private getProjectSessionDir(projectPath: string, isRemote = false): string {
		const encoded = encodeProjectPath(projectPath, isRemote);
		return isRemote
			? `~/.factory/sessions/${encoded}`
			: path.join(getFactorySessionsDir(), encoded);
	}

	/** The `message` records of a session JSONL text, skipping lines that do not parse. */
	private parseSessionMessages(content: string): FactoryMessage[] {
		const messages: FactoryMessage[] = [];
		for (const line of content.split('\n')) {
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line);
				if (parsed.type === 'message' && parsed.message) {
					messages.push(parsed as FactoryMessage);
				}
			} catch (error) {
				logger.debug('Skipping unparseable JSONL line', LOG_CONTEXT, { error });
			}
		}
		return messages;
	}

	async listSessions(
		projectPath: string,
		sshConfig?: SshRemoteConfig
	): Promise<AgentSessionInfo[]> {
		const storageFs = createStorageFs(sshConfig);
		const projectDir = this.getProjectSessionDir(projectPath, storageFs.isRemote);

		if (sshConfig) {
			const dirResult = await listDirWithStatsRemote(projectDir, sshConfig);
			if (!dirResult.success || !dirResult.data) {
				logger.info(
					`No Factory Droid sessions directory found on remote for project: ${projectPath}`,
					LOG_CONTEXT
				);
				return [];
			}

			const scopeKey = `ssh:${sshConfig.id}:${projectDir}`;
			const regularEntries = dirResult.data.filter((entry) => entry.isFile !== false);
			const statsByName = new Map(regularEntries.map((entry) => [entry.name, entry]));
			const jsonlEntries = regularEntries.filter((entry) => entry.name.endsWith('.jsonl'));
			const refs: SessionFileRef[] = [];
			const metaByKey = new Map<
				string,
				{
					sessionId: string;
					jsonlPath: string;
					settingsPath: string;
					hasSettings: boolean;
					stat: StorageStat;
				}
			>();

			for (const entry of jsonlEntries) {
				const sessionId = entry.name.slice(0, -'.jsonl'.length);
				const jsonlPath = storageFs.pathJoin(projectDir, entry.name);
				const settingsName = `${sessionId}.settings.json`;
				const settingsPath = storageFs.pathJoin(projectDir, settingsName);
				const settingsStat = statsByName.get(settingsName);
				const fingerprint = `${fileFingerprint(entry.size, entry.mtime)}|${
					settingsStat ? fileFingerprint(settingsStat.size, settingsStat.mtime) : 'none'
				}`;
				refs.push({
					key: jsonlPath,
					fingerprint,
					sizeBytes: entry.size,
				});
				metaByKey.set(jsonlPath, {
					sessionId,
					jsonlPath,
					settingsPath,
					hasSettings: Boolean(settingsStat),
					stat: {
						size: entry.size,
						mtimeMs: entry.mtime,
						isDirectory: false,
					},
				});
			}

			const sessions = BaseSessionStorage.sortSessionsByModifiedDesc(
				await getSessionInfoCache(this.agentId).resolve(
					scopeKey,
					refs,
					async (ref) => {
						const meta = metaByKey.get(ref.key);
						if (!meta) return null;
						try {
							const [settings, rawContent] = await Promise.all([
								meta.hasSettings
									? storageFs.readJson<FactorySettings>(meta.settingsPath)
									: Promise.resolve(null),
								storageFs.readFile(meta.jsonlPath),
							]);
							const messages = rawContent ? this.parseSessionMessages(rawContent) : [];
							return buildFactorySessionInfo(
								meta.sessionId,
								projectPath,
								messages,
								settings,
								meta.stat
							);
						} catch (e) {
							void captureException(e);
							logger.warn(`Error reading Factory Droid session ${meta.sessionId}`, LOG_CONTEXT, {
								error: e,
							});
							return null;
						}
					},
					{ prune: true, concurrency: REMOTE_SESSION_READ_CONCURRENCY }
				)
			);

			logger.info(
				`Found ${sessions.length} Factory Droid sessions for project: ${projectPath} (remote via SSH)`,
				LOG_CONTEXT
			);
			return sessions;
		}

		const entries = await storageFs.listDir(projectDir);
		if (!entries) {
			logger.info(
				`No Factory Droid sessions directory found for project: ${projectPath}`,
				LOG_CONTEXT
			);
			return [];
		}

		const sessionFiles = entries.filter(
			(entry) => !entry.isDirectory && entry.name.endsWith('.jsonl')
		);
		const fileMetaByKey = new Map<
			string,
			{
				sessionId: string;
				jsonlPath: string;
				settingsPath: string;
				stat: StorageStat;
			}
		>();
		const refs: SessionFileRef[] = [];

		await mapWithConcurrency(sessionFiles, LOCAL_SESSION_READ_CONCURRENCY, async (entry) => {
			const sessionId = entry.name.slice(0, -'.jsonl'.length);
			const jsonlPath = storageFs.pathJoin(projectDir, entry.name);
			const settingsPath = storageFs.pathJoin(projectDir, `${sessionId}.settings.json`);
			try {
				const [jsonlStat, settingsStat] = await Promise.all([
					storageFs.stat(jsonlPath),
					storageFs.stat(settingsPath),
				]);
				if (!jsonlStat) {
					logger.error(`Failed to stat Factory Droid session file: ${jsonlPath}`, LOG_CONTEXT);
					return;
				}
				const fingerprint = `${fileFingerprint(jsonlStat.size, jsonlStat.mtimeMs)}|${
					settingsStat ? fileFingerprint(settingsStat.size, settingsStat.mtimeMs) : 'none'
				}`;
				refs.push({
					key: jsonlPath,
					fingerprint,
					sizeBytes: jsonlStat.size,
				});
				fileMetaByKey.set(jsonlPath, {
					sessionId,
					jsonlPath,
					settingsPath,
					stat: jsonlStat,
				});
			} catch (e) {
				void captureException(e);
				logger.warn(`Error stating Factory Droid session ${sessionId}`, LOG_CONTEXT, { error: e });
			}
		});

		const sessions = BaseSessionStorage.sortSessionsByModifiedDesc(
			await getSessionInfoCache(this.agentId).resolve(
				projectDir,
				refs,
				async (ref) => {
					const meta = fileMetaByKey.get(ref.key);
					if (!meta) return null;
					try {
						const [settings, rawContent] = await Promise.all([
							storageFs.readJson<FactorySettings>(meta.settingsPath),
							storageFs.readFile(meta.jsonlPath),
						]);
						const messages = rawContent ? this.parseSessionMessages(rawContent) : [];
						return buildFactorySessionInfo(
							meta.sessionId,
							projectPath,
							messages,
							settings,
							meta.stat
						);
					} catch (e) {
						void captureException(e);
						logger.warn(`Error reading Factory Droid session ${meta.sessionId}`, LOG_CONTEXT, {
							error: e,
						});
						return null;
					}
				},
				{ prune: true, concurrency: LOCAL_SESSION_PARSE_CONCURRENCY }
			)
		);

		logger.info(
			`Found ${sessions.length} Factory Droid sessions for project: ${projectPath}`,
			LOG_CONTEXT
		);
		return sessions;
	}

	async readSessionMessages(
		projectPath: string,
		sessionId: string,
		options?: SessionReadOptions,
		sshConfig?: SshRemoteConfig
	): Promise<SessionMessagesResult> {
		let content: string | null;
		if (sshConfig) {
			const projectDir = this.getProjectSessionDir(projectPath, true);
			content = await readRemoteTranscript(`${projectDir}/${sessionId}.jsonl`, sshConfig);
		} else {
			const sessionPath =
				options?.filePath ??
				path.join(this.getProjectSessionDir(projectPath), `${sessionId}.jsonl`);
			content = options?.content ?? (await readLocalTranscript(sessionPath));
		}
		const factoryMessages = this.parseSessionMessages(content ?? '');
		const sessionMessages: SessionMessage[] = [];

		for (const msg of factoryMessages) {
			const role = msg.message.role;
			if (role !== 'user' && role !== 'assistant') continue;

			const textContent = extractTextFromContent(msg.message.content);
			let toolUse: unknown = undefined;
			if (Array.isArray(msg.message.content)) {
				const toolItems = msg.message.content.filter(
					(c) => c.type === 'tool_use' || c.type === 'tool_result'
				);
				if (toolItems.length > 0) {
					toolUse = toolItems;
				}
			}

			if (textContent || toolUse) {
				sessionMessages.push({
					type: role,
					role,
					content: textContent,
					timestamp: msg.timestamp,
					uuid: msg.id,
					toolUse,
				});
			}
		}

		return BaseSessionStorage.applyMessagePagination(sessionMessages, options);
	}

	/**
	 * Keep search lenient when a local transcript cannot be read so session
	 * title/preview matching still succeeds while conversation reads stay strict.
	 */
	protected override async getSearchableMessages(
		projectPath: string,
		sessionId: string,
		sshConfig?: SshRemoteConfig
	): Promise<SearchableMessage[]> {
		try {
			return await super.getSearchableMessages(projectPath, sessionId, sshConfig);
		} catch {
			return [];
		}
	}

	getSessionPath(
		projectPath: string,
		sessionId: string,
		sshConfig?: SshRemoteConfig
	): string | null {
		const isRemote = Boolean(sshConfig);
		const projectDir = this.getProjectSessionDir(projectPath, isRemote);
		return isRemote
			? `${projectDir}/${sessionId}.jsonl`
			: path.join(projectDir, `${sessionId}.jsonl`);
	}

	async deleteMessagePair(
		projectPath: string,
		sessionId: string,
		userMessageUuid: string,
		fallbackContent?: string,
		sshConfig?: SshRemoteConfig
	): Promise<DeleteMessagePairResult> {
		if (sshConfig) {
			logger.warn('Delete message pair not supported for SSH remote sessions', LOG_CONTEXT);
			return { success: false, error: 'Delete not supported for remote sessions' };
		}

		try {
			const sessionPath = path.join(this.getProjectSessionDir(projectPath), `${sessionId}.jsonl`);
			const content = await fs.readFile(sessionPath, 'utf-8');
			const lines = content.trim().split('\n');
			const newLines: string[] = [];
			let linesRemoved = 0;
			let foundUserMessage = false;
			let skipUntilNextUser = false;

			for (const line of lines) {
				if (!line.trim()) {
					newLines.push(line);
					continue;
				}

				try {
					const parsed = JSON.parse(line);

					if (!foundUserMessage && parsed.type === 'message') {
						const isTargetByUuid = parsed.id === userMessageUuid;
						const isTargetByContent =
							fallbackContent &&
							parsed.message?.role === 'user' &&
							extractTextFromContent(parsed.message.content).trim().toLowerCase() ===
								fallbackContent.trim().toLowerCase();

						if (isTargetByUuid || isTargetByContent) {
							foundUserMessage = true;
							skipUntilNextUser = true;
							linesRemoved++;
							continue;
						}
					}

					if (skipUntilNextUser) {
						if (parsed.type === 'message' && parsed.message?.role === 'user') {
							skipUntilNextUser = false;
							newLines.push(line);
						} else {
							linesRemoved++;
							continue;
						}
					} else {
						newLines.push(line);
					}
				} catch (error) {
					logger.debug('Skipping unparseable line during deletion', LOG_CONTEXT, { error });
					newLines.push(line);
				}
			}

			if (!foundUserMessage) {
				return MESSAGE_NOT_IN_TRANSCRIPT;
			}

			await fs.writeFile(sessionPath, newLines.join('\n') + '\n', 'utf-8');
			logger.info('Deleted message pair from Factory Droid session', LOG_CONTEXT, {
				sessionId,
				userMessageUuid,
				linesRemoved,
			});

			return { success: true, linesRemoved };
		} catch (error) {
			logger.error('Error deleting message pair from Factory Droid session', LOG_CONTEXT, {
				sessionId,
				error,
			});
			captureException(error, { operation: 'factoryDroidStorage:deleteMessagePair', sessionId });
			return { success: false, error: String(error) };
		}
	}
}
