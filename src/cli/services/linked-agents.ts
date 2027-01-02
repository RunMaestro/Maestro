// Agents on linked computers (`src/shared/agentLinks.ts`), as the CLI reaches them.
//
// The desktop holds the links: the pairing credentials are in its encrypted store and the sockets
// are its own. So a call to a linked agent always goes through the desktop on this machine, which
// carries it over the link. With the desktop closed there are no linked agents.

import {
	findLinkedAgent,
	linkedRoster,
	type AgentLinkCall,
	type AgentLinkOutcome,
	type AgentLinkSummary,
	type LinkedRosterAgent,
} from '../../shared/agentLinks';
import { readCallerIdentity } from '../../shared/agentDelegation';
import {
	FEDERATION_COMMAND,
	FEDERATION_COMMAND_RESULT,
	type FederationCommandResult,
} from '../../shared/federationCommands';
import { withMaestroClient } from './maestro-client';
import { getSessionById } from './storage';

/** A read of the desktop's memory on loopback. Slower than this is not worth holding a spawn for. */
const LINKED_ROSTER_TIMEOUT_MS = 3_000;
/** Past the service's own limits, so its answer arrives before this gives up. */
const LINK_CALL_GRACE_MS = 30_000;

/** Every agent the live links share. Empty when the desktop is closed, older, or does not answer. */
export async function readLinkedAgentsFromDesktop(): Promise<LinkedRosterAgent[]> {
	return linkedRoster(await readLinks());
}

async function readLinks(): Promise<AgentLinkSummary[]> {
	try {
		const reply = await withMaestroClient((client) =>
			client.sendCommand<FederationCommandResult>(
				{ type: FEDERATION_COMMAND, action: 'agent-links' },
				FEDERATION_COMMAND_RESULT,
				LINKED_ROSTER_TIMEOUT_MS
			)
		);
		return reply.success ? (reply.agentLinks ?? []) : [];
	} catch {
		return [];
	}
}

/** Whether no agent here matched a target. One that matched several is the caller's to settle. */
export function isAgentNotFound(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === 'AGENT_NOT_FOUND';
}

/**
 * The linked agent a target names, asked only after no agent here matched it. Undefined: none. A
 * string: why it names more than one. `linkId` looks on one link only.
 */
export async function resolveLinkedAgent(
	ref: string,
	linkId?: string
): Promise<LinkedRosterAgent | string | undefined> {
	const links = await readLinks();
	// Chosen before the roster is built: it lists an agent once, on the first of two links.
	const chosen = linkId ? links.filter((link) => link.id === linkId) : links;
	return findLinkedAgent(linkedRoster(chosen), ref);
}

/** Run one consult or dispatch on a linked agent. The chain must already be admitted here. */
export async function callLinkedAgent(
	target: LinkedRosterAgent,
	call: Omit<AgentLinkCall, 'agentId' | 'linkId' | 'fromAgentId' | 'fromAgentName'>,
	fromAgentId = readCallerIdentity(process.env)?.agentId
): Promise<AgentLinkOutcome> {
	const fromAgentName = fromAgentId ? getSessionById(fromAgentId)?.name : undefined;
	const reply = await withMaestroClient((client) =>
		client.sendCommand<FederationCommandResult>(
			{
				type: FEDERATION_COMMAND,
				action: 'agent-link-call',
				call: {
					...call,
					agentId: target.id,
					linkId: target.linkId,
					...(fromAgentId ? { fromAgentId } : {}),
					...(fromAgentName ? { fromAgentName } : {}),
				},
			},
			FEDERATION_COMMAND_RESULT,
			(call.timeoutMs ?? LINK_CALL_GRACE_MS) + LINK_CALL_GRACE_MS
		)
	);
	return (
		reply.linkOutcome ?? { success: false, error: reply.error ?? 'The desktop did not run it' }
	);
}
