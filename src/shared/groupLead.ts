/**
 * Group Lead - the one agent a group names as its lead (`Group.leadAgentId`).
 *
 * The lead is the group's gateway in the org structure. Agents outside the
 * group reach it through the "Group leads" grant, and a parent group's lead
 * reaches the leads of its nested groups through the "Sub-group leads" grant
 * (`src/shared/peerAgents.ts`). The lead reaches its own team through its own
 * "Peers in my group" grant, like any member. Nothing here grants access by
 * itself: a lead only matters to an agent whose grants say so.
 *
 * A lead is honored only while it is a member of the group. Moving the agent
 * out of the group, or deleting it, leaves the stored id resolving to nobody,
 * so the group has no lead until one is picked again. It never falls back to
 * another member.
 *
 * This module is bundled into the renderer and the CLI, so it imports nothing
 * that reaches `fs`, `os`, or Electron.
 */

/** The fields of a group that lead resolution reads. */
export interface PeerRosterGroup {
	id: string;
	name: string;
	parentGroupId?: string;
	leadAgentId?: string;
}

/** The fields of an agent that lead resolution reads. */
export interface GroupLeadCandidate {
	id: string;
	groupId?: string;
}

/**
 * The id of a group's lead, or undefined when the group names none or the
 * named agent is no longer a member.
 */
export function groupLeadId(
	group: PeerRosterGroup,
	agents: readonly GroupLeadCandidate[]
): string | undefined {
	const leadId = group.leadAgentId;
	if (!leadId) return undefined;
	return agents.some((agent) => agent.id === leadId && agent.groupId === group.id)
		? leadId
		: undefined;
}

/**
 * Every live lead, keyed by the lead's agent id. An agent belongs to one group,
 * so it leads at most one.
 */
export function resolveGroupLeads(
	groups: readonly PeerRosterGroup[],
	agents: readonly GroupLeadCandidate[]
): Map<string, PeerRosterGroup> {
	const leads = new Map<string, PeerRosterGroup>();
	for (const group of groups) {
		const leadId = groupLeadId(group, agents);
		if (leadId) leads.set(leadId, group);
	}
	return leads;
}

/**
 * The group an agent leads, or undefined. Reads the agent's own `groupId`, so
 * a caller that has only the agent and the group list (a prompt builder before
 * it reads the fleet) can ask without reading every agent.
 */
export function groupLedBy(
	agent: GroupLeadCandidate,
	groups: readonly PeerRosterGroup[]
): PeerRosterGroup | undefined {
	if (!agent.groupId) return undefined;
	return groups.find((group) => group.id === agent.groupId && group.leadAgentId === agent.id);
}

/**
 * Why `agentId` cannot be made the lead of `group`, or undefined when it can.
 * `null` (no lead) is always allowed. The surfaces that set a lead (Group
 * Settings and `update-group-settings --lead`) both ask this, so the two refuse
 * the same things in the same words.
 */
export function groupLeadProblem(
	group: Pick<PeerRosterGroup, 'id' | 'name'>,
	agentId: string | null,
	agents: readonly (GroupLeadCandidate & { name?: string })[]
): string | undefined {
	if (agentId === null) return undefined;
	const agent = agents.find((candidate) => candidate.id === agentId);
	if (!agent) return `Agent "${agentId}" does not exist.`;
	if (agent.groupId !== group.id) {
		return `${agent.name ?? agentId} is not in ${group.name}. A group's lead must be one of its members.`;
	}
	return undefined;
}

/**
 * `group` with its lead set to `leadAgentId`, or with no lead when it is
 * undefined (the field is removed, never stored empty). Returns `group` itself
 * when nothing changes, so a caller can compare by identity.
 */
export function withGroupLead<T extends PeerRosterGroup>(
	group: T,
	leadAgentId: string | undefined
): T {
	if ((group.leadAgentId || undefined) === (leadAgentId || undefined)) return group;
	const { leadAgentId: _previous, ...rest } = group;
	return (leadAgentId ? { ...rest, leadAgentId } : rest) as T;
}
