/**
 * What Pianola is watching, and whether that is working. PURE.
 *
 * The registry stores "scopes" (agents, groups and future agents under one
 * manager) and older single-chat watches; the host reports worker health and
 * per-chat coverage. Users think in agents, so everything here is projected onto
 * agents.
 */

import {
	pianolaOwnerSelectionState,
	type PianolaAgentGroupSelection,
	type PianolaScopeOwner,
} from '../../../shared/pianola/pianola-scope';
import type { PianolaSupervisedTarget } from '../../../shared/pianola/storage';
import type { Session } from '../../types';
import { isSessionRemote } from '../../utils/sessionHelpers';
import {
	deriveWatchState,
	type PianolaSupervisorState,
	type WatchedAgentRow,
} from './usePianolaSupervisor';

export type WatchedAgentState = 'working' | 'idle' | 'problem' | 'paused' | 'unwatched';

export interface WatchedAgent {
	agentId: string;
	name: string;
	state: WatchedAgentState;
	/** Why coverage of this agent is incomplete, for `problem`. */
	problem?: string;
	/** Worktree agents covered along with it. */
	worktrees: number;
}

export type WatchHealth = 'on' | 'starting' | 'paused' | 'problem';

export interface WatchList {
	target: PianolaSupervisedTarget;
	health: WatchHealth;
	problem?: string;
	agents: WatchedAgent[];
	/** New local agents join on their own. */
	includesNewAgents: boolean;
}

export interface WatchOverview {
	status: WatchHealth | 'none';
	lists: WatchList[];
	/** Single-chat watches registered from the CLI. */
	chats: WatchedAgentRow[];
	agentCount: number;
}

const EMPTY_SELECTION: PianolaAgentGroupSelection = {
	label: 'Watched agents',
	mode: 'agents-and-groups',
	agentIds: [],
	groupIds: [],
	excludedAgentIds: [],
};

/** The editable selection of a list, or an empty one for a new or legacy list. */
export function selectionOf(target?: PianolaSupervisedTarget): PianolaAgentGroupSelection {
	return target?.selection?.mode === 'agents-and-groups'
		? target.selection
		: { ...EMPTY_SELECTION, label: target?.selection?.label ?? EMPTY_SELECTION.label };
}

/** Agents a user can pick: local, top level, not Pianola itself. */
export function pickableAgents(sessions: readonly Session[]): Session[] {
	return sessions.filter((session) => !session.isPianola && !session.parentSessionId);
}

/** Whether a selection covers an agent, by any of its three routes. */
export function isAgentSelected(selection: PianolaAgentGroupSelection, agent: Session): boolean {
	return !selection.excludedAgentIds.includes(agent.id) && reachesAgent(selection, agent);
}

function reachesAgent(selection: PianolaAgentGroupSelection, agent: Session): boolean {
	return (
		selection.agentIds.includes(agent.id) ||
		(!!agent.groupId && selection.groupIds.includes(agent.groupId)) ||
		(selection.futureLocalAgents === true &&
			!!selection.futureAgentBaselineIds &&
			!selection.futureAgentBaselineIds.includes(agent.id))
	);
}

/**
 * Flip one agent. An agent covered through its group or as a new agent is
 * excluded by name, so unticking it does what the tick mark says.
 */
export function toggleAgent(
	selection: PianolaAgentGroupSelection,
	agent: Session
): PianolaAgentGroupSelection {
	const next = {
		...selection,
		agentIds: selection.agentIds.filter((id) => id !== agent.id),
		excludedAgentIds: selection.excludedAgentIds.filter((id) => id !== agent.id),
	};
	if (isAgentSelected(selection, agent))
		return reachesAgent(next, agent)
			? { ...next, excludedAgentIds: [...next.excludedAgentIds, agent.id] }
			: next;
	return reachesAgent(next, agent) ? next : { ...next, agentIds: [...next.agentIds, agent.id] };
}

/** Select or release a whole group, including agents added to it later. */
export function toggleGroup(
	selection: PianolaAgentGroupSelection,
	groupId: string,
	members: readonly Session[]
): PianolaAgentGroupSelection {
	const memberIds = new Set(members.map((member) => member.id));
	const next = {
		...selection,
		agentIds: selection.agentIds.filter((id) => !memberIds.has(id)),
		excludedAgentIds: selection.excludedAgentIds.filter((id) => !memberIds.has(id)),
	};
	return selection.groupIds.includes(groupId)
		? { ...next, groupIds: next.groupIds.filter((id) => id !== groupId) }
		: { ...next, groupIds: [...next.groupIds, groupId] };
}

/** Host refusals, in words that say what to do. Unknown ones pass through. */
export function explainWatchRefusal(reason: string): string {
	if (/configuration changed/i.test(reason))
		return 'The watch list was changed somewhere else meanwhile. Close this and try again.';
	if (/census unavailable/i.test(reason))
		return 'Maestro is still loading your agents. Try again in a moment.';
	if (/unique native manager/i.test(reason))
		return 'The agent that judges for Pianola is missing or runs on another host. Pick a different one under More options.';
	if (/rules unavailable/i.test(reason))
		return 'The rules file cannot be read. Fix it on the Rules page first.';
	if (/requires acknowledgment|unresolved delivery|manager handoff/i.test(reason))
		return 'An earlier answer to one of these agents is still settling. Open its chat, make sure it moved on, then try again.';
	if (/send fence/i.test(reason))
		return 'is already watched from the command line. That watch has to stop before this list can cover it. Your rules keep working.';
	if (/overlapping|without the selected scope/i.test(reason))
		return 'One of these agents is already on another watch list. Remove it there first.';
	return reason;
}

function listHealth(
	target: PianolaSupervisedTarget,
	supervisor: Pick<PianolaSupervisorState, 'health' | 'checkpoints'>
): Pick<WatchList, 'health' | 'problem'> {
	if (!target.enabled) return { health: 'paused' };
	if (target.selection?.mode !== 'agents-and-groups')
		return {
			health: 'problem',
			problem: 'This list was set up by folder in an older version. Choose its agents again.',
		};
	const worker = supervisor.health.find((entry) => entry.id === target.id);
	const coverage = supervisor.checkpoints.find((entry) => entry.scopeId === target.id)?.coverage;
	if (worker?.state === 'failed')
		return {
			health: 'problem',
			problem: `Watching stopped after repeated errors${worker.lastError ? ` (${worker.lastError})` : ''}.`,
		};
	if (worker?.state === 'backing-off')
		return {
			health: 'problem',
			problem: `Watching hit an error and is restarting${worker.lastError ? ` (${worker.lastError})` : ''}.`,
		};
	if (worker?.state !== 'running' || !coverage) return { health: 'starting' };
	const incomplete = coverage.tabs.filter(
		(tab) => tab.status === 'blocked' || tab.status === 'stale'
	);
	// The host calls a list blocked while any chat still waits for its first turn.
	// Its next question counts all the same, so there is nothing to tell the user.
	if (
		coverage.status === 'covered' ||
		(incomplete.length > 0 && incomplete.every((tab) => tab.awaitingTurn))
	)
		return { health: 'on' };
	// A new or edited list reads as stale until the worker's first look around.
	if (coverage.status === 'stale' && (coverage.ageMs === null || coverage.ageMs < 90_000))
		return { health: 'starting' };
	return {
		health: 'problem',
		problem:
			coverage.status === 'stale'
				? 'Pianola has not been able to check these agents for a while.'
				: coverage.tabs.some((tab) => tab.error && !tab.awaitingTurn)
					? undefined
					: coverage.reason,
	};
}

/** Project the registry onto agents. */
export function deriveWatchOverview(
	sessions: readonly Session[],
	supervisor: Pick<PianolaSupervisorState, 'targets' | 'health' | 'checkpoints' | 'watched'>
): WatchOverview {
	const owners = new Map<string, PianolaScopeOwner>(
		sessions.map((session) => [
			session.id,
			{
				id: session.id,
				cwd: session.cwd,
				groupId: session.groupId ?? null,
				parentSessionId: session.parentSessionId ?? null,
				isPianola: session.isPianola === true,
				remote: isSessionRemote(session),
			},
		])
	);
	const childrenOf = (id: string): Session[] =>
		sessions.filter((session) => session.parentSessionId === id);

	const lists = supervisor.targets
		.filter((target) => target.kind === 'watch-scope')
		.map((target): WatchList => {
			const { health, problem } = listHealth(target, supervisor);
			const selection = target.selection;
			const worker = supervisor.health.find((entry) => entry.id === target.id);
			const down = health === 'problem' && !!worker && worker.state !== 'running';
			const tabs =
				supervisor.checkpoints.find((entry) => entry.scopeId === target.id)?.coverage?.tabs ?? [];
			const agents =
				selection?.mode !== 'agents-and-groups'
					? []
					: pickableAgents(sessions)
							.filter(
								(session) =>
									pianolaOwnerSelectionState(selection, owners.get(session.id)!, owners) ===
									'selected'
							)
							.map((session): WatchedAgent => {
								const children = childrenOf(session.id);
								const own = tabs.filter(
									(tab) => tab.agentId === session.id && tab.status !== 'closed'
								);
								const failed = own.find((tab) => tab.error && !tab.awaitingTurn);
								let state: WatchedAgentState = 'idle';
								if (health === 'paused') state = 'paused';
								else if (down) state = 'unwatched';
								else if (failed) state = 'problem';
								else if (
									session.state === 'busy' ||
									children.some((child) => child.state === 'busy')
								)
									state = 'working';
								return {
									agentId: session.id,
									name: session.name,
									state,
									...(failed ? { problem: failed.error } : {}),
									worktrees: children.length,
								};
							});
			return {
				target,
				health,
				...(problem ? { problem } : {}),
				agents,
				includesNewAgents:
					selection?.mode === 'agents-and-groups' && selection.futureLocalAgents === true,
			};
		});

	const chats = supervisor.watched.filter((row) => !row.migratedToScopeId);
	const active = lists.filter((entry) => entry.health !== 'paused');
	const chatsOn = chats.filter((row) => row.enabled);
	const chatProblem = chatsOn.some((row) => row.state === 'failed' || row.state === 'backing-off');
	return {
		status:
			lists.length + chats.length === 0
				? 'none'
				: active.length + chatsOn.length === 0
					? 'paused'
					: chatProblem || active.some((entry) => entry.health === 'problem')
						? 'problem'
						: active.length > 0 && active.every((entry) => entry.health === 'starting')
							? 'starting'
							: 'on',
		lists,
		chats,
		agentCount: new Set([
			...active.flatMap((entry) => entry.agents.map((agent) => agent.agentId)),
			...chatsOn.map((row) => row.agentId),
		]).size,
	};
}

/** Agents whose chats matter right now, straight from the registry. */
export function watchedAgents(
	sessions: readonly Session[],
	targets: readonly PianolaSupervisedTarget[]
): { watchedAgentIds: Set<string>; judgeIds: Set<string> } {
	const { watched } = deriveWatchState(sessions, targets, []);
	const { lists, chats } = deriveWatchOverview(sessions, {
		targets: [...targets],
		health: [],
		checkpoints: [],
		watched,
	});
	return {
		watchedAgentIds: new Set([
			...lists.flatMap((list) => list.agents.map((agent) => agent.agentId)),
			...chats.map((row) => row.agentId),
		]),
		judgeIds: new Set(
			lists.flatMap(({ target }) =>
				target.enabled && target.managerAgentId ? [target.managerAgentId] : []
			)
		),
	};
}
