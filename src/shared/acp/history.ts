/**
 * What the user is told about the earlier conversations of an ACP agent. Only the agent
 * knows them, so whether there is a list at all depends on what it reported.
 */

import { getAcpPreset } from './presets';
import { negotiatedCapabilitiesOf, type CapabilityAgent } from './capabilities';

/** A text search reads whole conversations, so it stops at the newest ones. */
export const ACP_SEARCH_LIMIT = 30;

export interface AcpHistoryGap {
	title: string;
	description: string;
}

/**
 * Why Maestro cannot list the earlier conversations of this agent, or undefined when it can
 * (and for every other provider).
 */
export function acpHistoryGap(
	agent: CapabilityAgent | null | undefined,
	negotiated = agent ? negotiatedCapabilitiesOf(agent) : undefined
): AcpHistoryGap | undefined {
	if (agent?.toolType !== 'acp') return undefined;
	const name = getAcpPreset(agent.acpPresetId)?.label ?? 'this ACP agent';
	if (agent.liftedTo) {
		return {
			title: 'Sessions are on another machine',
			description: 'This agent runs on another machine, which keeps its earlier sessions.',
		};
	}
	if (agent.sessionSshRemoteConfig?.enabled) {
		return {
			title: 'No session list over SSH',
			description: 'Maestro cannot read the sessions of an ACP agent on an SSH remote yet.',
		};
	}
	if (!negotiated) {
		return {
			title: 'No sessions to show yet',
			description: `Maestro learns what ${name} can do from its first turn. Send it a message, then open this list again.`,
		};
	}
	if (negotiated.supportsSessionStorage) return undefined;
	return {
		title: 'This agent does not share its sessions',
		description: `To list and open earlier sessions, an ACP agent must support both session/list and session/load. The last time it ran, ${name} did not report both. Open tabs and the History panel keep their content.`,
	};
}

/**
 * Whether the Agent Sessions browser opens for an agent. It also opens for an ACP agent with
 * no list, to say why.
 */
export function opensAgentSessions(toolType: string | undefined, hasStorage: boolean): boolean {
	return hasStorage || toolType === 'acp';
}

/**
 * The owner to name in a history read. The conversations of an ACP agent are found only
 * through that agent. Without an owner such a read finds nothing and starts no process, so
 * an agent that has no history to give gets none. Other providers keep the read they had.
 */
export function acpHistoryOwner(agent: (CapabilityAgent & { id: string }) | undefined): {
	ownerAgentId?: string;
} {
	return agent?.toolType === 'acp' && !acpHistoryGap(agent) ? { ownerAgentId: agent.id } : {};
}
