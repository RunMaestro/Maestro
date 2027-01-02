/**
 * The earlier conversations of an ACP agent: which ones it has (`session/list`), and what
 * was said in one (`session/load`, which sends the whole conversation again).
 *
 * Only the protocol lives here. The caller owns the process, what it caches, and which
 * agent may be asked.
 */

import type {
	ClientConnection,
	ContentBlock,
	SessionInfo,
	SessionNotification,
} from '@agentclientprotocol/sdk';
import { stripEmbeddedSystemPrompt } from '../../../embeddedSystemPrompt';
import { compactToolInput, compactToolOutput } from '../../../toolOutput';
import { asRecord, nonEmptyString } from '../../../typeGuards';
import {
	AcpSetupError,
	listAcpSessionPage,
	openAcpSession,
	type AcpAgentSupport,
	type AcpSdk,
} from './client';
import { acpContentText } from './content';
import { paragraphBreak } from './events';
import { AcpToolCalls, type AcpToolState } from './tool-calls';

/** The most conversations to list. An agent can have one for each run of a script. */
export const ACP_SESSION_LIST_LIMIT = 1_000;
/** An agent decides how long a page is, and can send empty ones. */
const MAX_LIST_PAGES = 100;

/** Listing alone is not enough: a conversation that cannot be sent again cannot be shown. */
export function assertAcpHistorySupported(support: AcpAgentSupport): void {
	if (support.listSessions && support.loadSession) return;
	throw new AcpSetupError(
		'history-unsupported',
		'ACP agent does not support both session/list and session/load'
	);
}

/**
 * Every conversation the agent has for `cwd`, in the agent's own order. An agent may ignore
 * the directory it was asked for, so `isWanted` checks the directory of each answer.
 */
export async function listAcpSessions(
	sdk: AcpSdk,
	connection: ClientConnection,
	options: { cwd: string; isWanted: (cwd: string) => boolean; limitMs?: number }
): Promise<{ sessions: SessionInfo[]; complete: boolean }> {
	const sessions = new Map<string, SessionInfo>();
	const cursors = new Set<string>();
	let cursor: string | undefined;
	for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
		const answer = await listAcpSessionPage(
			sdk,
			connection,
			{ cwd: options.cwd, ...(cursor ? { cursor } : {}) },
			options.limitMs
		);
		for (const session of Array.isArray(answer.sessions) ? answer.sessions : []) {
			if (!nonEmptyString(session?.sessionId) || typeof session.cwd !== 'string') continue;
			if (!options.isWanted(session.cwd)) continue;
			if (!sessions.has(session.sessionId) && sessions.size >= ACP_SESSION_LIST_LIMIT) {
				return { sessions: [...sessions.values()], complete: false };
			}
			sessions.set(session.sessionId, session);
		}
		cursor = nonEmptyString(answer.nextCursor);
		if (!cursor) return { sessions: [...sessions.values()], complete: true };
		if (cursors.has(cursor)) break;
		cursors.add(cursor);
	}
	return { sessions: [...sessions.values()], complete: false };
}

/** One message of an earlier conversation. */
export interface AcpHistoryMessage {
	role: 'user' | 'assistant';
	text: string;
	/** Data URLs of the images the user sent. */
	images?: string[];
	tool?: { id: string; name: string; state: AcpToolState };
}

/**
 * Collects the updates an agent sends while it loads a conversation. It sends each message
 * in pieces and names no time. The agent's thoughts are left out, as other providers do.
 */
export class AcpReplay {
	private readonly entries: AcpHistoryMessage[] = [];
	private readonly toolCalls = new AcpToolCalls();
	private readonly toolEntries = new Map<string, AcpHistoryMessage>();
	/** The message that the next piece can still belong to. */
	private open?: { entry: AcpHistoryMessage; messageId?: string; afterBlock: boolean };
	/** When the conversation last changed, if the agent said so. */
	updatedAt?: string;

	constructor(private readonly sessionId: string) {}

	observe({ sessionId, update }: SessionNotification): void {
		if (sessionId !== this.sessionId) return;
		switch (update.sessionUpdate) {
			case 'user_message_chunk':
				this.add('user', update.content, update.messageId);
				return;
			case 'agent_message_chunk':
				this.add('assistant', update.content, update.messageId);
				return;
			case 'agent_thought_chunk':
				this.open = undefined;
				return;
			case 'tool_call':
			case 'tool_call_update': {
				this.open = undefined;
				const call = this.toolCalls.apply(update);
				if (call) this.addTool(update.toolCallId, call.toolName, call.state);
				return;
			}
			case 'session_info_update':
				this.updatedAt = nonEmptyString(update.updatedAt) ?? this.updatedAt;
				return;
			default:
		}
	}

	/** What was said, without the system prompt Maestro put before the first message. */
	messages(): AcpHistoryMessage[] {
		return this.entries
			.map((entry) =>
				entry.role === 'user' ? { ...entry, text: stripEmbeddedSystemPrompt(entry.text) } : entry
			)
			.filter(({ text, images, tool }) => text.trim() !== '' || images || tool);
	}

	private add(
		role: AcpHistoryMessage['role'],
		content: ContentBlock,
		id: string | null | undefined
	): void {
		const messageId = nonEmptyString(id);
		const { open } = this;
		const continues =
			open?.entry.role === role && (!messageId || !open.messageId || messageId === open.messageId);
		const current = continues ? open : { entry: this.push({ role, text: '' }), afterBlock: false };
		current.messageId = messageId ?? current.messageId;
		this.open = current;
		const { entry } = current;
		if (role === 'user' && content.type === 'image' && content.data) {
			entry.images = [...(entry.images ?? []), `data:${content.mimeType};base64,${content.data}`];
			return;
		}
		const piece = acpContentText(content);
		if (!piece) return;
		const isBlock = content.type !== 'text';
		const apart = entry.text !== '' && (isBlock || current.afterBlock);
		entry.text += (apart ? paragraphBreak(entry.text, piece) : '') + piece;
		current.afterBlock = isBlock;
	}

	private addTool(id: string, name: string, state: AcpToolState): void {
		let entry = this.toolEntries.get(id);
		if (!entry) {
			entry = this.push({ role: 'assistant', text: '' });
			this.toolEntries.set(id, entry);
		}
		entry.tool = {
			id,
			name,
			state: {
				...state,
				input: asRecord(compactToolInput(state.input).input) ?? {},
				...('output' in state ? { output: compactToolOutput(state.output).output } : {}),
			},
		};
	}

	private push(entry: AcpHistoryMessage): AcpHistoryMessage {
		this.entries.push(entry);
		return entry;
	}
}

/**
 * Load one conversation only to read it. `follow` gives the caller's connection the replay
 * to feed for as long as the load runs.
 */
export async function readAcpConversation(
	sdk: AcpSdk,
	connection: ClientConnection,
	options: {
		cwd: string;
		sessionId: string;
		follow: (replay: AcpReplay | undefined) => void;
		limitMs?: number;
	}
): Promise<AcpReplay> {
	const { cwd, sessionId, follow, limitMs } = options;
	const replay = new AcpReplay(sessionId);
	follow(replay);
	try {
		await openAcpSession(sdk, connection, {
			cwd,
			resumeSessionId: sessionId,
			loadSession: true,
			limitMs,
		});
		// The last updates can still be on their way to their handler when the answer is here.
		await new Promise<void>((resolve) => setImmediate(resolve));
	} finally {
		follow(undefined);
	}
	return replay;
}
