/**
 * @file groupChatRemote.ts
 * @description Wire shapes and pure helpers for driving a group chat from outside
 * the desktop window (maestro-cli and the web/mobile client, over the WebSocket
 * bridge). The renderer answers these requests; main only relays them.
 */

import {
	type GroupChat,
	type GroupChatMessage,
	type GroupChatQueueState,
	type GroupChatState,
	type ModeratorConfig,
	extractAllMentions,
	mentionMatches,
	normalizeMentionName,
} from './group-chat-types';
import { isNativeOnlyProvider } from './maestro-lib/providers/native-control';

/** One transcript line as the bridge reports it. */
export interface RemoteGroupChatMessage {
	id: string;
	participantId: string;
	participantName: string;
	content: string;
	timestamp: number;
	role: 'user' | 'assistant';
	/** Set on a user message steered into a running round: the turns that took it. */
	steeredTo?: string[];
}

/** One message waiting in a chat's queue, as the bridge reports it. */
export interface RemoteGroupChatQueueItem {
	id: string;
	text: string;
	timestamp: number;
	hasImages?: boolean;
	failed?: boolean;
	failureReason?: string;
	sending?: boolean;
}

/** A group chat as the bridge reports it. `topic` is the chat's name. */
export interface RemoteGroupChatState {
	id: string;
	topic: string;
	participants: Array<{ sessionId: string; name: string; toolType: string }>;
	messages: RemoteGroupChatMessage[];
	/** True while the moderator or any participant is working. */
	isActive: boolean;
	/** The live turn state; absent from builds that predate it. */
	state?: GroupChatState;
	moderatorAgentId?: string;
	archived?: boolean;
	/** True while the room carries the Left Bar's unread dot; absent from older builds. */
	unread?: boolean;
	currentTurn?: string;
	/** Messages waiting for the room. Present on a single-chat state read. */
	queue?: RemoteGroupChatQueueItem[];
	/** Whether the queue is holding (Stop All, a failed send, a restart). */
	queuePaused?: boolean;
}

export function toRemoteGroupChatState(
	chat: GroupChat,
	state: GroupChatState,
	messages: GroupChatMessage[] = [],
	{ queue, unread = false }: { queue?: GroupChatQueueState; unread?: boolean } = {}
): RemoteGroupChatState {
	return {
		id: chat.id,
		topic: chat.name,
		participants: chat.participants.map((p) => ({
			sessionId: p.sessionId,
			name: p.name,
			toolType: p.agentId,
		})),
		messages: messages.map((m, index) => ({
			id: `${m.timestamp}-${index}`,
			participantId: m.from,
			participantName: m.from,
			content: m.content,
			timestamp: Date.parse(m.timestamp) || 0,
			role: m.from === 'user' ? 'user' : 'assistant',
			...(m.steeredTo && m.steeredTo.length > 0 && { steeredTo: m.steeredTo }),
		})),
		isActive: state !== 'idle',
		state,
		moderatorAgentId: chat.moderatorAgentId,
		archived: chat.archived,
		unread,
		...(queue && {
			queue: queue.items.map((item) => ({
				id: item.id,
				text: item.text,
				timestamp: item.timestamp,
				...(item.images && item.images.length > 0 && { hasImages: true }),
				...(item.failed && { failed: true }),
				...(item.failureReason && { failureReason: item.failureReason }),
				...(item.sending && { sending: true }),
			})),
			queuePaused: queue.paused,
		}),
	};
}

/**
 * Build the opening message for a remotely started chat: every participant
 * the body does not already @mention is mentioned up front, because a mention
 * is what makes the router add an agent (with its SSH, custom args and env)
 * to the chat.
 */
export function withParticipantMentions(body: string, participantNames: string[]): string {
	const mentioned = extractAllMentions(body, participantNames);
	const missing = participantNames.filter(
		(name) => !mentioned.some((m) => mentionMatches(m, name))
	);
	if (missing.length === 0) return body;
	const prefix = missing.map((name) => `@${normalizeMentionName(name)}`).join(' ');
	return `${prefix}\n\n${body}`;
}

/** What a remote start needs to know about an agent: enough to check it can join a chat. */
export interface GroupChatStartAgent {
	id: string;
	name: string;
	toolType: string;
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	customModel?: string;
	sessionSshRemoteConfig?: { enabled?: boolean; remoteId?: string | null };
	/** Set for an agent that lives on another machine. */
	liftedTo?: unknown;
}

export type GroupChatStartPlan =
	| {
			ok: true;
			participants: GroupChatStartAgent[];
			moderatorProvider: string;
			/** The launch of a moderator whose provider has no program of its own. Holds secrets. */
			moderatorConfig?: ModeratorConfig;
	  }
	| { ok: false; error: string };

/**
 * The checks a remotely started chat makes before anything is created.
 *
 * Participants join the way they do when a user types `@name`: the opening message mentions each
 * one and the router adds them with their full agent config (SSH remote, custom args, env). That
 * only works when each name picks out exactly one agent, so an ambiguous name is refused up front
 * rather than letting the router quietly pick the first match. The moderator is a PROVIDER, not an
 * agent: absent one, the first participant's provider moderates.
 *
 * The desktop's renderer and the headless runtime both start chats through this, so the same
 * request is accepted or refused the same way by either host.
 */
export function planGroupChatStart(
	participantIds: readonly string[],
	agents: readonly GroupChatStartAgent[],
	moderatorProvider?: string,
	moderatorSshRemoteId?: string
): GroupChatStartPlan {
	const participants: GroupChatStartAgent[] = [];
	for (const id of participantIds) {
		const agent = agents.find((candidate) => candidate.id === id);
		if (!agent) return { ok: false, error: `Unknown agent: ${id}` };
		if (agent.toolType === 'terminal') {
			return {
				ok: false,
				error: `"${agent.name}" is a terminal agent and cannot join a group chat`,
			};
		}
		const namesakes = agents.filter(
			(candidate) => candidate.toolType !== 'terminal' && mentionMatches(agent.name, candidate.name)
		);
		if (namesakes.length > 1) {
			return {
				ok: false,
				error: `${namesakes.length} agents answer to @${agent.name}; rename one so the mention is unambiguous`,
			};
		}
		participants.push(agent);
	}
	if (participants.length === 0) return { ok: false, error: 'At least 1 participant is required' };
	const provider = moderatorProvider || participants[0].toolType;
	const moderatorConfig = launchFromParticipant(provider, participants, moderatorSshRemoteId);
	return {
		ok: true,
		participants,
		moderatorProvider: provider,
		...(moderatorConfig ? { moderatorConfig } : {}),
	};
}

/**
 * A provider with no program of its own moderates with the command of the first participant that
 * runs it where the moderator will run: on this machine, or on the given SSH remote. With no such
 * participant the room is refused when it is created.
 */
function launchFromParticipant(
	provider: string,
	participants: readonly GroupChatStartAgent[],
	sshRemoteId?: string
): ModeratorConfig | undefined {
	if (!isNativeOnlyProvider(provider)) return undefined;
	const remoteOf = ({ sessionSshRemoteConfig: ssh }: GroupChatStartAgent) =>
		ssh?.enabled ? (ssh.remoteId ?? null) : undefined;
	const source = participants.find(
		(agent) =>
			agent.toolType === provider &&
			agent.customPath?.trim() &&
			remoteOf(agent) === sshRemoteId &&
			!agent.liftedTo
	);
	if (!source) return undefined;
	const { customPath, customArgs, customEnvVars, customModel } = source;
	return { customPath, customArgs, customEnvVars, customModel };
}
