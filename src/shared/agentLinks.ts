/**
 * Linked agents: every agent on two paired computers may consult and delegate to every agent on
 * the other, with no peer row per agent.
 *
 * A pairing is one socket, from the computer that paired (it holds a `PairedStationConfig`) to the
 * one that approved it (it holds a paired device). These three frames travel it in BOTH directions,
 * so either side can call the other. Each owner turns the link on for their own computer, and it
 * carries nothing until both did: one computer can never open the other's agents.
 *
 * The service is `src/main/federation/agent-links.ts`. This file is the wire and the words.
 */

import { parseConsultChain, type ConsultChain } from './consultBudget';

/** "My side is on or off", with this side's agents only once both sides are on. */
export const AGENT_LINK_STATE = 'agent_link_state';
/** One consult or delegation of an agent on the receiving computer. */
export const AGENT_LINK_REQUEST = 'agent_link_request';
/** Its outcome, matched by `linkRequestId`. */
export const AGENT_LINK_REPLY = 'agent_link_reply';

const FRAME_TYPES: ReadonlySet<unknown> = new Set([
	AGENT_LINK_STATE,
	AGENT_LINK_REQUEST,
	AGENT_LINK_REPLY,
]);

/** The error code of a call the link refused or lost (`ask`, `dispatch`). */
export const AGENT_LINK_ERROR_CODE = 'AGENT_LINK_FAILED';

const MAX_LINKED_AGENTS = 500;
const MAX_NAME = 200;
const MAX_DESCRIPTION = 600;
/** An id is printed in a prompt as code and typed into a shell, so it holds nothing else. */
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** One agent a linked computer shares. */
export interface LinkedAgent {
	id: string;
	name: string;
	toolType: string;
	/** What it says it is for (`Session.peerDescription`), for the Specialty column. */
	peerDescription?: string;
	/** In a group its owner hid: skipped unless a person names it, like a local one. */
	groupHidden?: boolean;
}

/** A linked agent and the computer it runs on. */
export interface LinkedRosterAgent extends LinkedAgent {
	computer: string;
	linkId: string;
}

/**
 * Where a link stands, for the person at this computer.
 * - `off`: this side is off. The other side cannot change that.
 * - `offline`: on here, and the other computer is not connected, or its Maestro is too old.
 * - `waiting`: on here, off there.
 * - `on`: on at both, and live.
 */
export type AgentLinkStatus = 'off' | 'offline' | 'waiting' | 'on';

/** One paired computer, as Manage access and `maestro-cli federation links` list it. */
export interface AgentLinkSummary {
	/** The paired device's ID or the paired station's ID: what the switch takes. */
	id: string;
	computer: string;
	/** `device`: it paired with this computer. `station`: this computer paired with it. */
	pairedAs: 'device' | 'station';
	/** This side's switch. */
	allowed: boolean;
	status: AgentLinkStatus;
	/** The agents it shares with this computer. Empty unless `status` is `on`. */
	agents: LinkedAgent[];
}

/** One sentence per status, for the switch's description and the CLI. */
export const AGENT_LINK_STATUS_TEXT: Record<AgentLinkStatus, string> = {
	off: 'Let every agent here and every agent there consult and delegate to each other. Both owners must turn it on.',
	offline: 'On here. Waiting for that computer to connect. It may need a newer Maestro.',
	waiting: 'On here. It starts when the owner of that computer turns it on there too.',
	on: 'Every agent here and every agent there can consult and delegate to each other.',
};

export interface AgentLinkStateFrame {
	type: typeof AGENT_LINK_STATE;
	on: boolean;
	agents?: LinkedAgent[];
}

/** What a caller asks of an agent on the linked computer. */
export interface AgentLinkCall {
	op: 'ask' | 'dispatch';
	/** The target agent's id on its own computer. */
	agentId: string;
	/** The question or the prompt. */
	text: string;
	/** Admitted and paid for on the caller's computer. A call without one is refused. */
	consultChain: ConsultChain;
	/** Who is asking: its id keeps one consult tab per asker, its name titles that tab. */
	fromAgentId?: string;
	fromAgentName?: string;
	/** `ask`: how long the caller waits. */
	timeoutMs?: number;
	/** `dispatch`: show the new tab in the target's tab strip. It never takes the focus. */
	visible?: boolean;
	/**
	 * The link its caller resolved the agent on. Between the CLI and its own desktop only: one agent
	 * id can be on two links, and the one the caller chose must not change on the way.
	 */
	linkId?: string;
}

/** How a call ended. The fields are those of a local consult or dispatch. */
export interface AgentLinkOutcome {
	success: boolean;
	error?: string;
	/** The prompt may have run: do not send it again blindly. */
	unknown?: boolean;
	answer?: string;
	canceled?: boolean;
	tabId?: string;
	targetAgentName?: string;
}

export interface AgentLinkRequestFrame extends AgentLinkCall {
	type: typeof AGENT_LINK_REQUEST;
	linkRequestId: string;
}

export interface AgentLinkReplyFrame extends AgentLinkOutcome {
	type: typeof AGENT_LINK_REPLY;
	linkRequestId: string;
}

export type AgentLinkFrame = AgentLinkStateFrame | AgentLinkRequestFrame | AgentLinkReplyFrame;

export function isAgentLinkFrame(frame: { type?: unknown }): boolean {
	return FRAME_TYPES.has(frame.type);
}

function text(value: unknown, max: number): string | undefined {
	if (typeof value !== 'string') return undefined;
	return value.trim().slice(0, max).trim() || undefined;
}

/** One printed line: the other computer chose it, and it reaches a prompt table and a terminal. */
function label(value: unknown, max: number): string | undefined {
	return typeof value === 'string' ? text(value.replace(/\p{Cc}+/gu, ' '), max) : undefined;
}

/** Read the other computer's agent list: unreadable rows are dropped, and every string is bounded. */
function parseLinkedAgents(value: unknown): LinkedAgent[] {
	if (!Array.isArray(value)) return [];
	const agents = new Map<string, LinkedAgent>();
	for (const row of value.slice(0, MAX_LINKED_AGENTS)) {
		if (!row || typeof row !== 'object') continue;
		const { id, name, toolType, peerDescription, groupHidden } = row as Record<string, unknown>;
		const readName = label(name, MAX_NAME);
		if (typeof id !== 'string' || !AGENT_ID.test(id) || !readName) continue;
		const description = label(peerDescription, MAX_DESCRIPTION);
		agents.set(id, {
			id,
			name: readName,
			toolType: label(toolType, MAX_NAME) ?? '',
			...(description ? { peerDescription: description } : {}),
			...(groupHidden === true ? { groupHidden: true } : {}),
		});
	}
	return [...agents.values()];
}

/** Read a call, from the other computer or from the CLI. A string says what is wrong with it. */
export function parseAgentLinkCall(value: unknown): AgentLinkCall | string {
	const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
	const { op, agentId, text: body, timeoutMs } = raw;
	if (op !== 'ask' && op !== 'dispatch') return 'Say whether to ask or to dispatch.';
	if (typeof agentId !== 'string' || !agentId) return 'Name the agent to reach.';
	if (typeof body !== 'string' || !body.trim()) return 'There is nothing to send.';
	const consultChain = parseConsultChain(raw.consultChain);
	if (!consultChain) return 'The call carries no consult budget.';
	const fromAgentId = text(raw.fromAgentId, MAX_NAME);
	const linkId = text(raw.linkId, MAX_NAME);
	const fromAgentName = label(raw.fromAgentName, MAX_NAME);
	return {
		op,
		agentId,
		text: body,
		consultChain,
		...(fromAgentId ? { fromAgentId } : {}),
		...(fromAgentName ? { fromAgentName } : {}),
		...(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
		...(raw.visible === true ? { visible: true } : {}),
		...(linkId ? { linkId } : {}),
	};
}

/** Read a state frame. */
export function parseAgentLinkState(frame: Record<string, unknown>): {
	on: boolean;
	agents: LinkedAgent[];
} {
	const on = frame.on === true;
	return { on, agents: on ? parseLinkedAgents(frame.agents) : [] };
}

/** Read an outcome: only the known fields, each of its own type. */
export function parseAgentLinkOutcome(frame: Record<string, unknown>): AgentLinkOutcome {
	// The CLI prints these as they are. Line breaks and tabs are text; an escape sequence is not.
	const str = (key: string) => {
		const value = frame[key];
		return typeof value === 'string' ? value.replace(/[^\P{Cc}\n\t]/gu, '') : undefined;
	};
	const error = str('error');
	const answer = str('answer');
	const tabId = str('tabId');
	const targetAgentName = str('targetAgentName');
	return {
		success: frame.success === true,
		...(error !== undefined ? { error } : {}),
		...(frame.unknown === true ? { unknown: true } : {}),
		...(answer !== undefined ? { answer } : {}),
		...(frame.canceled === true ? { canceled: true } : {}),
		...(tabId !== undefined ? { tabId } : {}),
		...(targetAgentName !== undefined ? { targetAgentName } : {}),
	};
}

/**
 * Every agent the live links share, each with its computer. Two computers paired both ways have two
 * links, and their agents are still listed once. The same id under another computer's name is kept,
 * so `findLinkedAgent()` refuses to guess which computer was meant.
 */
export function linkedRoster(
	links: readonly Pick<AgentLinkSummary, 'id' | 'computer' | 'agents' | 'status'>[]
): LinkedRosterAgent[] {
	const agents = new Map<string, LinkedRosterAgent>();
	for (const link of links) {
		if (link.status !== 'on') continue;
		for (const agent of link.agents) {
			const key = JSON.stringify([link.computer, agent.id]);
			if (!agents.has(key)) agents.set(key, { ...agent, computer: link.computer, linkId: link.id });
		}
	}
	return [...agents.values()];
}

/**
 * The linked agent a CLI target names: its id, an id prefix of 8 or more characters, or
 * `computer:agent` with the agent's id or name. A string says why it is not one agent.
 */
export function findLinkedAgent(
	agents: readonly LinkedRosterAgent[],
	ref: string
): LinkedRosterAgent | string | undefined {
	const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
	let matches = agents.filter((agent) => agent.id === ref);
	if (matches.length === 0 && ref.length >= 8)
		matches = agents.filter((agent) => agent.id.startsWith(ref));
	if (matches.length === 0) {
		matches = agents.filter(({ computer, id, name }) => {
			if (!same(ref.slice(0, computer.length + 1), `${computer}:`)) return false;
			const agentRef = ref.slice(computer.length + 1);
			return agentRef === id || same(agentRef, name);
		});
	}
	if (matches.length <= 1) return matches[0];
	return `"${ref}" matches ${matches.length} agents on linked computers. Use one of these: ${matches
		.map((agent) => `${agent.computer}:${agent.id} (${agent.name})`)
		.join(', ')}`;
}
