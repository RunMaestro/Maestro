/**
 * The session storage of one `acp` agent.
 *
 * Every other storage reads the files of one known program. An ACP agent can be any
 * program, so only the agent itself knows its conversations, and a short-lived process of it
 * is asked over the protocol. That needs the agent's own command, arguments, variables and
 * directory: this storage is made for an agent, never for the provider id `acp`.
 */

import type { SessionInfo } from '@agentclientprotocol/sdk';
import {
	ACP_SESSION_TIMEOUT_MS,
	AcpSetupError,
	isAcpRefusal,
} from '../../shared/maestro-lib/harness/acp/client';
import {
	ACP_SESSION_LIST_LIMIT,
	assertAcpHistorySupported,
	listAcpSessions,
	readAcpConversation,
	type AcpReplay,
} from '../../shared/maestro-lib/harness/acp/history';
import { plainText } from '../../shared/maestro-lib/harness/acp/failure';
import { ACP_SEARCH_LIMIT } from '../../shared/acp/history';
import { canonicalJson } from '../../shared/canonicalJson';
import { startsWithSystemPrompt } from '../../shared/embeddedSystemPrompt';
import { realpathThroughAncestor } from '../../shared/pathUtils';
import { isSameDirectory } from '../../shared/sameDirectory';
import type { ToolType } from '../../shared/types';
import {
	acpHistoryLaunch,
	withAcpAgent,
	type AcpAgentRecord,
	type AcpLaunch,
	type ConnectedAcpAgent,
} from '../agents/acp-connection';
import type {
	AgentSessionInfo,
	DeleteMessagePairResult,
	SessionMessage,
	SessionMessagesResult,
	SessionReadOptions,
	SessionSearchMode,
	SessionSearchResult,
} from '../agents/session-storage';
import { logger } from '../utils/logger';
import {
	acpConversations,
	acpHistoryGeneration,
	acpListings,
	acpSearchTexts,
} from './acp-history-cache';
import { BaseSessionStorage, type SearchableMessage } from './base-session-storage';

const LOG_CONTEXT = 'AcpSessionStorage';
const TITLE_LIMIT = 200;
/** A search stops reading conversations after this time, and answers with what it has. */
const SEARCH_READ_MS = 60_000;

/** Reads conversations over one connection, one at a time. */
interface HistoryReader {
	list(): Promise<AgentSessionInfo[]>;
	read(sessionId: string, limitMs?: number): Promise<AcpReplay>;
}

/**
 * The project path each method takes is not used: the agent opens a conversation only in
 * the directory it began in, and the turns of this agent run in its `cwd`.
 */
export class AcpSessionStorage extends BaseSessionStorage {
	readonly agentId: ToolType = 'acp';
	private readonly launch: AcpLaunch & { cwd: string };
	/** Holds environment values, because they choose the account. Never log it. */
	private readonly key: string;
	private searchTexts?: Map<string, SearchableMessage[]>;

	/** Throws, with a message for the user, when Maestro cannot ask this agent. */
	constructor(agent: AcpAgentRecord) {
		super();
		this.launch = acpHistoryLaunch(agent);
		this.key = canonicalJson({
			...this.launch,
			generation: acpHistoryGeneration(this.launch.cwd),
		});
	}

	listSessions(_projectPath: string): Promise<AgentSessionInfo[]> {
		return acpListings.get(this.key, () => this.ask((reader) => reader.list()));
	}

	async readSessionMessages(
		_projectPath: string,
		sessionId: string,
		options?: SessionReadOptions
	): Promise<SessionMessagesResult> {
		const messages = await acpConversations.get(`${this.key}\n${sessionId}`, async () => {
			const replay = await this.ask((reader) => reader.read(sessionId));
			return toSessionMessages(sessionId, replay, await this.lastUpdate(sessionId, replay));
		});
		return BaseSessionStorage.applyMessagePagination(messages, options);
	}

	/** A title needs only the list. Text is searched in the newest conversations. */
	override async searchSessions(
		projectPath: string,
		query: string,
		searchMode: SessionSearchMode
	): Promise<SessionSearchResult[]> {
		if (query.trim() && searchMode !== 'title') {
			this.searchTexts = await acpSearchTexts.get(this.key, () => this.readNewest());
		}
		return super.searchSessions(projectPath, query, searchMode);
	}

	protected override async getSearchableMessages(sessionId: string): Promise<SearchableMessage[]> {
		return this.searchTexts?.get(sessionId) ?? [];
	}

	/** The agent keeps its conversations where only it knows. */
	getSessionPath(): null {
		return null;
	}

	async deleteMessagePair(): Promise<DeleteMessagePairResult> {
		return {
			success: false,
			error: 'An ACP agent cannot remove a message from its conversation. It still has this one.',
		};
	}

	/** Every conversation is read by one process, so a search does not start one for each. */
	private async readNewest(): Promise<Map<string, SearchableMessage[]>> {
		const newest = (await this.listSessions(this.launch.cwd)).slice(0, ACP_SEARCH_LIMIT);
		const texts = new Map<string, SearchableMessage[]>();
		if (newest.length === 0) return texts;
		const deadline = Date.now() + SEARCH_READ_MS;
		await this.ask(async (reader) => {
			for (const { sessionId } of newest) {
				const timeLeft = deadline - Date.now();
				if (timeLeft <= 0) break;
				try {
					const replay = await reader.read(sessionId, timeLeft);
					const messages = toSessionMessages(sessionId, replay, '');
					texts.set(sessionId, BaseSessionStorage.toSearchableMessages(messages));
				} catch (error) {
					// The time for a search is up, and what was read so far still answers it.
					if (error instanceof AcpSetupError && error.problem === 'timeout') break;
					// One conversation the agent cannot open must not hide the others.
					if (!isAcpRefusal(error)) throw error;
				}
			}
		});
		if (texts.size < newest.length) {
			logger.warn(`Searched ${texts.size} of ${newest.length} ACP sessions`, LOG_CONTEXT);
		}
		return texts;
	}

	/**
	 * ACP tells no time for a message, and the transcript needs one. The last change of the
	 * conversation is the nearest time the agent told; without one, it is the time of reading.
	 */
	private async lastUpdate(sessionId: string, replay: AcpReplay): Promise<string> {
		const listed = await acpListings.peek(this.key)?.catch(() => undefined);
		const session = listed?.find((candidate) => candidate.sessionId === sessionId);
		return isoTime(replay.updatedAt) || session?.modifiedAt || new Date().toISOString();
	}

	private ask<T>(question: (reader: HistoryReader) => Promise<T>): Promise<T> {
		let current: AcpReplay | undefined;
		return withAcpAgent(
			this.launch,
			'history',
			(notification) => current?.observe(notification),
			(agent) => {
				assertAcpHistorySupported(agent.support);
				return question({
					list: () => this.list(agent),
					read: (sessionId, limitMs = ACP_SESSION_TIMEOUT_MS) =>
						readAcpConversation(agent.sdk, agent.connection, {
							cwd: agent.cwd,
							sessionId,
							follow: (replay) => {
								current = replay;
							},
							limitMs,
						}),
				});
			}
		);
	}

	private async list({ sdk, connection, cwd }: ConnectedAcpAgent): Promise<AgentSessionInfo[]> {
		// A remote names its real directory itself.
		const realCwd = this.launch.sshRemoteConfig ? cwd : realpathThroughAncestor(cwd);
		const { sessions, complete } = await listAcpSessions(sdk, connection, {
			cwd,
			isWanted: (candidate) =>
				isSameDirectory(candidate, cwd) || isSameDirectory(candidate, realCwd),
			limitMs: ACP_SESSION_TIMEOUT_MS,
		});
		if (!complete) {
			logger.warn(
				`An ACP agent has more sessions than Maestro lists (${sessions.length} of at most ${ACP_SESSION_LIST_LIMIT})`,
				LOG_CONTEXT
			);
		}
		// Newest first. The ones without a time keep the agent's order, at the end.
		return sessions
			.map((session) => toSessionInfo(session, this.launch.cwd))
			.sort((a, b) => (Date.parse(b.modifiedAt) || 0) - (Date.parse(a.modifiedAt) || 0));
	}
}

/** The protocol tells an id, a title and a time. Zero and an empty text mean "not known". */
function toSessionInfo(
	{ sessionId, title, updatedAt }: SessionInfo,
	cwd: string
): AgentSessionInfo {
	const time = isoTime(updatedAt);
	return {
		sessionId,
		projectPath: cwd,
		timestamp: time,
		modifiedAt: time,
		firstMessage: sessionTitle(title),
		messageCount: 0,
		sizeBytes: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		durationSeconds: 0,
	};
}

/** Many agents name a conversation after its first message, which begins with Maestro's prompt. */
function sessionTitle(title: unknown): string {
	if (typeof title !== 'string' || startsWithSystemPrompt(title)) return '';
	return plainText(title, TITLE_LIMIT);
}

function isoTime(value: unknown): string {
	const time = typeof value === 'string' ? Date.parse(value) : NaN;
	return Number.isNaN(time) ? '' : new Date(time).toISOString();
}

function toSessionMessages(
	sessionId: string,
	replay: AcpReplay,
	timestamp: string
): SessionMessage[] {
	return replay.messages().map(({ role, text, images, tool }, index) => ({
		type: role,
		role,
		content: text,
		timestamp,
		// The agent sends the same conversation in the same order, so a later read agrees.
		uuid: `${sessionId}:${index}`,
		...(images ? { images } : {}),
		...(tool ? { toolUse: [{ type: 'tool_use', ...tool }] } : {}),
	}));
}
