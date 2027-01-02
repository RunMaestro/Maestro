/**
 * The linked-agents service: both ends of `src/shared/agentLinks.ts`, symmetric.
 *
 * It holds no consent of its own. Each side's switch is stored with its pairing (a paired device,
 * or a paired station) and is read live through the port, so turning it off counts on the next
 * line that asks. Nothing of the other computer is stored: its agent list lives as long as the
 * connection, which is how an agent added later is included and a closed link leaves no rows.
 */

import { generateUUID } from '../../shared/uuid';
import { serializeError } from '../../shared/serializeError';
import { buildRemoteAskerKey, CROSS_AGENT_ASK_TAB_ID } from '../../shared/crossAgentTypes';
import {
	AGENT_LINK_REPLY,
	AGENT_LINK_REQUEST,
	AGENT_LINK_STATE,
	findLinkedAgent,
	linkedRoster,
	parseAgentLinkCall,
	parseAgentLinkOutcome,
	parseAgentLinkState,
	type AgentLinkCall,
	type AgentLinkFrame,
	type AgentLinkOutcome,
	type AgentLinkStatus,
	type AgentLinkSummary,
	type LinkedAgent,
	type LinkedRosterAgent,
} from '../../shared/agentLinks';
import type {
	ConsultAgentParams,
	ConsultAgentResult,
	NewAITabWithPromptResult,
} from '../web-server/types';
import { logger } from '../utils/logger';

const LOG_CONTEXT = 'AgentLinks';

export const MIN_LINK_ASK_MS = 10_000;
export const MAX_LINK_ASK_MS = 60 * 60 * 1000;
const DEFAULT_LINK_ASK_MS = 10 * 60 * 1000;
/** The other side ends an ask at its time limit and says so; this is only for an answer that got lost. */
const REPLY_GRACE_MS = 15_000;
const DISPATCH_REPLY_MS = 30_000;

/** One live connection to a paired computer. */
export interface AgentLinkPort {
	/** The other computer's name, as this one stored it at pairing. */
	computer: string;
	/** This side's switch, read live. */
	allowed(): boolean;
	/** Hand a frame to the socket. False when it is gone. */
	send(frame: AgentLinkFrame): boolean;
}

/** A pairing with its switch, connected or not. */
export type StoredAgentLink = Pick<AgentLinkSummary, 'id' | 'computer' | 'pairedAs' | 'allowed'>;

export interface AgentLinkDeps {
	/** The agents that run on this computer. An agent hosted elsewhere is its host's to share. */
	agents(): LinkedAgent[];
	/** Every pairing of this computer. */
	stored(): Promise<StoredAgentLink[]>;
	/** Change this side's switch. `byPerson` is false for a command, which must ask a person first. */
	setAllowed(id: string, allowed: boolean, byPerson: boolean): Promise<void>;
	consult(params: ConsultAgentParams): Promise<ConsultAgentResult>;
	dispatch(call: AgentLinkCall): Promise<NewAITabWithPromptResult>;
}

interface LiveLink {
	id: string;
	port: AgentLinkPort;
	/** What the other side last said. Undefined until it speaks. */
	remote?: { on: boolean; agents: LinkedAgent[] };
	/** The last state sent, so an unchanged one is not sent again. */
	sent?: string;
	pending: Map<string, (outcome: AgentLinkOutcome) => void>;
}

const LINK_CLOSED: AgentLinkOutcome = {
	success: false,
	error: 'The link to that computer closed before it answered.',
	unknown: true,
};

const LINK_IS_OFF = 'The agent link is off on that computer.';

const refused = (error: string): AgentLinkOutcome => ({ success: false, error });

export class AgentLinkService {
	private links = new Map<string, LiveLink>();

	constructor(private deps: AgentLinkDeps) {}

	/** A paired computer connected. Answers the detach for when that connection ends. */
	attach(id: string, port: AgentLinkPort): () => void {
		this.drop(this.links.get(id));
		const link: LiveLink = { id, port, pending: new Map() };
		this.links.set(id, link);
		this.sendState(link);
		return () => this.drop(link);
	}

	/** This side's switch or agents may have changed: tell every connected computer what differs. */
	refresh(): void {
		for (const link of this.links.values()) {
			if (!link.port.allowed()) this.failPending(link);
			this.sendState(link);
		}
	}

	/** A frame from the computer behind `port`. One from a replaced connection is ignored. */
	receive(id: string, port: AgentLinkPort, frame: Record<string, unknown>): void {
		const link = this.links.get(id);
		if (!link || link.port !== port) return;
		if (frame.type === AGENT_LINK_STATE) {
			link.remote = parseAgentLinkState(frame);
			if (!link.remote.on) this.failPending(link);
			// Both sides on for the first time: the agents go out now.
			this.sendState(link);
			return;
		}
		const requestId = frame.linkRequestId;
		if (typeof requestId !== 'string' || !requestId) return;
		if (frame.type === AGENT_LINK_REPLY) {
			// An answer that crossed with this side's off is not delivered.
			if (!this.isOn(link)) this.failPending(link);
			link.pending.get(requestId)?.(parseAgentLinkOutcome(frame));
		} else if (frame.type === AGENT_LINK_REQUEST) {
			void this.answer(link, requestId, frame);
		}
	}

	/** Every agent the live links share with this computer. */
	roster(): LinkedRosterAgent[] {
		return this.rosterOf(...this.links.values());
	}

	/** Every pairing of this computer, connected or not, with where its link stands. */
	async list(): Promise<AgentLinkSummary[]> {
		return (await this.deps.stored()).map((stored) => {
			const link = this.links.get(stored.id);
			return {
				...stored,
				status: this.status(link, stored.allowed),
				agents: stored.allowed && link ? this.agentsOf(link) : [],
			};
		});
	}

	async setAllowed(id: string, allowed: boolean, byPerson: boolean): Promise<AgentLinkSummary> {
		const stored = (await this.deps.stored()).find((entry) => entry.id === id);
		if (!stored) throw new Error('No such linked computer.');
		try {
			// Off is always written: one that counted here but did not reach the disk would be back on
			// after a restart, and a second try must not pass for a saved one.
			const saved =
				!allowed || !stored.allowed ? this.deps.setAllowed(id, allowed, byPerson) : undefined;
			// Off counts before the write, so what waits ends now and the other side hears of it now.
			if (!allowed) this.refresh();
			await saved;
			if (stored.allowed !== allowed)
				logger.info(`Agent link turned ${allowed ? 'on' : 'off'}`, LOG_CONTEXT, {
					computer: stored.computer,
				});
		} finally {
			this.refresh();
		}
		const after = (await this.list()).find((entry) => entry.id === id);
		if (!after) throw new Error('That computer is no longer paired.');
		return after;
	}

	/** Consult or dispatch to an agent on a linked computer. */
	async call({ linkId, ...call }: AgentLinkCall): Promise<AgentLinkOutcome> {
		const roster = linkId
			? this.rosterOf(this.links.get(linkId)).filter((agent) => agent.id === call.agentId)
			: this.roster();
		const target = findLinkedAgent(roster, call.agentId);
		if (typeof target === 'string') return refused(target);
		const link = target && this.links.get(target.linkId);
		if (!target || !link) return refused('No linked computer has that agent.');
		const { computer } = link.port;
		const linkRequestId = generateUUID();
		const waitMs =
			(call.op === 'ask' ? clampAsk(call.timeoutMs) : DISPATCH_REPLY_MS) + REPLY_GRACE_MS;
		return new Promise<AgentLinkOutcome>((resolve) => {
			const settle = (outcome: AgentLinkOutcome) => {
				clearTimeout(timer);
				link.pending.delete(linkRequestId);
				resolve({ ...outcome, targetAgentName: target.name });
			};
			const timer = setTimeout(
				() =>
					settle({
						success: false,
						error: `${computer} did not answer in time.`,
						unknown: true,
					}),
				waitMs
			);
			link.pending.set(linkRequestId, settle);
			const sent = link.port.send({
				...call,
				type: AGENT_LINK_REQUEST,
				linkRequestId,
				agentId: target.id,
			});
			if (!sent) settle(refused(`${computer} is not connected.`));
		});
	}

	/** Run a call from the other computer, when this side allows it. */
	private async answer(
		link: LiveLink,
		linkRequestId: string,
		frame: Record<string, unknown>
	): Promise<void> {
		const outcome = await this.run(link, frame).catch((error: unknown): AgentLinkOutcome => {
			logger.error('A call over an agent link failed', LOG_CONTEXT, serializeError(error));
			return { ...refused('The other computer could not run it.'), unknown: true };
		});
		if (this.links.get(link.id) !== link) return;
		link.port.send({
			type: AGENT_LINK_REPLY,
			linkRequestId,
			// Turned off while the agent worked: what it said stays here.
			...(this.isOn(link) ? outcome : refused(LINK_IS_OFF)),
		});
	}

	private async run(link: LiveLink, frame: Record<string, unknown>): Promise<AgentLinkOutcome> {
		// The one gate of this side. It reads the switch and the agents as they are now.
		if (!this.isOn(link)) return refused(LINK_IS_OFF);
		const call = parseAgentLinkCall(frame);
		if (typeof call === 'string') return refused(call);
		if (!this.deps.agents().some((agent) => agent.id === call.agentId))
			return refused('That computer has no such agent.');

		const fromAgentName = `${call.fromAgentName ?? 'An agent'} (${link.port.computer})`;
		// Metadata only: what one agent asks another can hold private code.
		logger.info(`Linked ${call.op} from ${link.port.computer}`, LOG_CONTEXT, {
			target: call.agentId,
			length: call.text.length,
		});
		if (call.op === 'dispatch') {
			const { success, tabId, error, unknown } = await this.deps.dispatch({
				...call,
				fromAgentName,
			});
			return {
				success,
				...(tabId ? { tabId } : {}),
				...(error ? { error } : {}),
				...(unknown ? { unknown: true } : {}),
			};
		}
		const { success, answer, error, canceled, targetTabId } = await this.deps.consult({
			targetSessionId: call.agentId,
			question: call.text,
			fromAgentName,
			// Keyed on the pairing this frame came over, never on a name the other side chose.
			askerKey: buildRemoteAskerKey({
				machine: link.id,
				agentId: call.fromAgentId ?? 'agent',
				tabId: CROSS_AGENT_ASK_TAB_ID,
			}),
			timeoutMs: clampAsk(call.timeoutMs),
			consultChain: call.consultChain,
		});
		return {
			success,
			...(answer !== undefined ? { answer } : {}),
			...(error ? { error } : {}),
			...(canceled ? { canceled: true } : {}),
			...(targetTabId ? { tabId: targetTabId } : {}),
		};
	}

	private rosterOf(...links: (LiveLink | undefined)[]): LinkedRosterAgent[] {
		return linkedRoster(
			links
				.filter((link) => link !== undefined)
				.map((link) => ({
					id: link.id,
					computer: link.port.computer,
					status: this.status(link, link.port.allowed()),
					agents: this.agentsOf(link),
				}))
		);
	}

	private isOn(link: LiveLink): boolean {
		return link.port.allowed() && link.remote?.on === true;
	}

	private agentsOf(link: LiveLink): LinkedAgent[] {
		return this.isOn(link) ? (link.remote?.agents ?? []) : [];
	}

	private status(link: LiveLink | undefined, allowed: boolean): AgentLinkStatus {
		if (!allowed) return 'off';
		if (!link?.remote) return 'offline';
		return link.remote.on ? 'on' : 'waiting';
	}

	/** The agents go only to a side that is on too, so a link one owner wants shows that owner nothing. */
	private sendState(link: LiveLink): void {
		const on = link.port.allowed();
		const agents = this.isOn(link) ? this.deps.agents() : undefined;
		const state = JSON.stringify({ on, agents });
		if (state === link.sent) return;
		if (link.port.send({ type: AGENT_LINK_STATE, on, ...(agents ? { agents } : {}) }))
			link.sent = state;
	}

	private failPending(link: LiveLink): void {
		for (const settle of [...link.pending.values()]) settle(LINK_CLOSED);
	}

	private drop(link: LiveLink | undefined): void {
		if (!link) return;
		if (this.links.get(link.id) === link) this.links.delete(link.id);
		this.failPending(link);
	}
}

function clampAsk(timeoutMs: number | undefined): number {
	return Math.min(Math.max(timeoutMs ?? DEFAULT_LINK_ASK_MS, MIN_LINK_ASK_MS), MAX_LINK_ASK_MS);
}

let service: AgentLinkService | null = null;

/** The one service, or null before the app wired it (and in a host with no pairings). */
export function getAgentLinkService(): AgentLinkService | null {
	return service;
}

export function setAgentLinkService(next: AgentLinkService | null): void {
	service = next;
}
