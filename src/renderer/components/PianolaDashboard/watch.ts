/**
 * What Pianola is watching, and whether that is working. PURE.
 *
 * The registry stores "scopes" (agents, groups and future agents under one
 * manager) and older single-chat watches; the host reports worker health and
 * per-chat coverage. Users think in agents, so everything here is projected onto
 * agents.
 */

import { isPairedStationSession, runsOverSsh } from '../../../shared/executionTarget';
import { hostedPointer } from '../../../shared/maestro-lib/agents/lift-pointer';
import { everythingTarget } from '../../../shared/pianola/pianola-everything';
import {
	isPianolaWatchSelection,
	pianolaOwnerSelectionState,
	type PianolaAgentGroupSelection,
	type PianolaScopeOwner,
} from '../../../shared/pianola/pianola-scope';
import type { PianolaSupervisedTarget } from '../../../shared/pianola/storage';
import type { Group, Session } from '../../types';
import { isSessionRemote } from '../../utils/sessionHelpers';
import {
	deriveWatchState,
	type PianolaSupervisorState,
	type WatchedAgentRow,
} from './usePianolaSupervisor';

/** What the agent itself is doing. Whether Pianola sees it is `watched`. */
export type WatchedAgentState = 'working' | 'idle' | 'problem';

export interface WatchedAgent {
	agentId: string;
	name: string;
	state: WatchedAgentState;
	/** Pianola really sees its questions right now. */
	watched: boolean;
	/** Why coverage of this agent is incomplete, for `problem`. */
	problem?: string;
	/** Worktree agents covered along with it. */
	worktrees: number;
}

/**
 * `partly` still watches some of its agents. `restarting` and `stopped` watch none:
 * the first comes back on its own, the second does not.
 */
export type WatchHealth = 'on' | 'starting' | 'partly' | 'paused' | 'restarting' | 'stopped';

export interface WatchList {
	target: PianolaSupervisedTarget;
	health: WatchHealth;
	/** What is wrong, as a sentence. */
	problem?: string;
	/** The system's own words for it. */
	detail?: string;
	/** Epoch ms it stopped, when that is known. */
	since?: number;
	/** Starting it again can help. False for a list that has to be set up anew. */
	restartable: boolean;
	agents: WatchedAgent[];
	/** New local agents join on their own. */
	includesNewAgents: boolean;
}

export interface WatchOverview {
	lists: WatchList[];
	/** Single-chat watches registered from the CLI. */
	chats: WatchedAgentRow[];
	/** Every agent on a list or a chat watch, paused or not. */
	agentCount: number;
	/** Those Pianola really sees right now. */
	watchedCount: number;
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

/**
 * Why this agent cannot be watched, or null. Local, SSH, and Federation-hosted
 * agents are all within Pianola's reach.
 */
export const watchRefusal = (agent: Session): string | null => {
	const hosted = hostedPointer({ liftedTo: agent.liftedTo }, true) !== undefined;
	if (isSessionRemote(agent) && !runsOverSsh(agent) && !hosted) {
		return 'Runs on another host, so Pianola cannot answer it.';
	}
	return null;
};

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

/** Tick or untick every agent a group has today. Agents added to it later are a separate choice. */
export function setMembers(
	selection: PianolaAgentGroupSelection,
	members: readonly Session[],
	on: boolean
): PianolaAgentGroupSelection {
	return members.reduce(
		(current, member) =>
			isAgentSelected(current, member) === on ? current : toggleAgent(current, member),
		selection
	);
}

/**
 * Whether agents added to a group later join on their own. The ticks of the agents
 * it has today stay as they are.
 */
export function setGroupJoins(
	selection: PianolaAgentGroupSelection,
	groupId: string,
	members: readonly Session[],
	on: boolean
): PianolaAgentGroupSelection {
	const next = {
		...selection,
		groupIds: selection.groupIds.filter((id) => id !== groupId),
	};
	if (on) next.groupIds.push(groupId);
	return members.reduce(
		(current, member) =>
			isAgentSelected(current, member) === isAgentSelected(selection, member)
				? current
				: toggleAgent(current, member),
		next
	);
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
): Pick<WatchList, 'health' | 'problem' | 'detail' | 'since' | 'restartable'> {
	if (!target.enabled) return { health: 'paused', restartable: true };
	if (!isPianolaWatchSelection(target.selection))
		return {
			health: 'stopped',
			problem: 'This list was set up by folder in an older version. Choose its agents again.',
			restartable: false,
		};
	const worker = supervisor.health.find((entry) => entry.id === target.id);
	const coverage = supervisor.checkpoints.find((entry) => entry.scopeId === target.id)?.coverage;
	const detail = worker?.lastError;
	if (worker?.state === 'failed')
		return {
			health: 'stopped',
			problem: 'It stopped after repeated errors.',
			detail,
			since: worker.failedAt,
			restartable: true,
		};
	if (worker?.state === 'backing-off')
		return {
			health: 'restarting',
			problem: 'It hit an error and is starting again on its own.',
			detail,
			restartable: true,
		};
	if (worker?.state !== 'running' || !coverage) return { health: 'starting', restartable: true };
	const incomplete = coverage.tabs.filter(
		(tab) => tab.status === 'blocked' || tab.status === 'stale'
	);
	// The host calls a list blocked while any chat still waits for its first turn.
	// Its next question counts all the same, so there is nothing to tell the user.
	if (
		coverage.status === 'covered' ||
		(incomplete.length > 0 && incomplete.every((tab) => tab.awaitingTurn))
	)
		return { health: 'on', restartable: true };
	// A new or edited list reads as stale until the worker's first look around.
	if (coverage.status === 'stale' && (coverage.ageMs === null || coverage.ageMs < 90_000))
		return { health: 'starting', restartable: true };
	if (coverage.status === 'stale')
		return {
			health: 'stopped',
			problem: 'It has not been able to check your agents for a while.',
			since: coverage.censusAt ?? undefined,
			restartable: true,
		};
	// The host marks single chats only while the list as a whole still works.
	if (incomplete.length > 0)
		return {
			health: 'partly',
			problem: 'Some chats could not be read, so a question in them may be missed.',
			restartable: true,
		};
	return {
		health: 'stopped',
		problem: 'It cannot check your agents right now.',
		detail: coverage.reason,
		restartable: true,
	};
}

/** Whether a list in this condition sees its agents. */
const seesAgents = (health: WatchHealth): boolean => health === 'on' || health === 'partly';

/** The agents as the host's census has them. */
export function ownersOf(sessions: readonly Session[]): Map<string, PianolaScopeOwner> {
	return new Map(
		sessions.map((session) => {
			const hosted = hostedPointer({ liftedTo: session.liftedTo }, true) !== undefined;
			return [
				session.id,
				{
					id: session.id,
					cwd: session.cwd,
					groupId: session.groupId ?? null,
					parentSessionId: session.parentSessionId ?? null,
					isPianola: session.isPianola === true,
					remote: hosted || isSessionRemote(session) || isPairedStationSession(session),
					...(runsOverSsh(session) ? { ssh: true as const } : {}),
					...(hosted ? { hosted: true as const } : {}),
				},
			];
		})
	);
}

/** An agent or group by name, for a line that says why it is not simply watched. */
export interface NamedSubject {
	subject: { agentId: string } | { groupId: string };
	name: string;
}

export interface PianolaCoverage {
	/** All of Maestro, a chosen few, or nobody yet. */
	mode: 'everything' | 'chosen' | 'none';
	/** Agents Pianola may speak about, their worktrees included. Empty while it is paused. */
	seen: ReadonlySet<string>;
	/** Everything about these stays out of sight. */
	leftOutIds: ReadonlySet<string>;
	/** What the user left out, as they did it. */
	leftOut: NamedSubject[];
	/** Seen here, but their machine is not this one, so Pianola never answers them. */
	seenOnly: { agentId: string; name: string; reason: string }[];
	/** Agents that judge for Pianola. It does not watch its own work. */
	judges: { agentId: string; name: string }[];
}

/**
 * Whom Pianola sees, whom it only sees, and who is out. With nothing chosen yet it
 * looks at what this window shows anyway, which is what it has to offer on first run.
 */
export function deriveCoverage(
	sessions: readonly Session[],
	groups: readonly Group[],
	targets: readonly PianolaSupervisedTarget[],
	hostingOn: boolean
): PianolaCoverage {
	const all = everythingTarget(targets);
	const everything = all?.selection?.mode === 'everything' ? all.selection : undefined;
	const lists = targets.filter((target) => isPianolaWatchSelection(target.selection));
	const chosen = targets.some((target) => target.kind === 'watch' && !target.migratedToScopeId);
	const byId = new Map(sessions.map((session) => [session.id, session]));
	const judgeIds = new Set(lists.flatMap((target) => target.managerAgentId ?? []));
	const lineage = (session: Session): Session[] => {
		const chain = [session];
		for (let at = session; at.parentSessionId && chain.length < 100; ) {
			const parent = byId.get(at.parentSessionId);
			if (!parent) break;
			chain.push(parent);
			at = parent;
		}
		return chain;
	};
	const excludedAgents = new Set(
		everything?.excludedAgentIds ??
			lists.flatMap(({ selection }) => (selection as PianolaAgentGroupSelection).excludedAgentIds)
	);
	const excludedGroups = new Set(everything?.excludedGroupIds);
	const agents = sessions.filter((s) => !s.isPianola && s.toolType !== 'terminal');
	const isOut = (session: Session): boolean =>
		lineage(session).some(
			({ id, groupId }) => excludedAgents.has(id) || (!!groupId && excludedGroups.has(groupId))
		);
	const leftOutIds = new Set(agents.filter(isOut).map(({ id }) => id));
	const judging = (session: Session): boolean =>
		lineage(session).some(({ id }) => judgeIds.has(id));

	const mode = everything ? 'everything' : lists.length > 0 || chosen ? 'chosen' : 'none';
	const owners = ownersOf(sessions);
	const isSeen = (session: Session): boolean => {
		if (leftOutIds.has(session.id) || (mode !== 'none' && judging(session))) return false;
		if (mode === 'none') return true;
		if (everything) return all?.enabled === true;
		return targets.some(
			({ enabled, selection, kind, agentId }) =>
				enabled &&
				(isPianolaWatchSelection(selection)
					? pianolaOwnerSelectionState(selection, owners.get(session.id)!, owners) === 'selected'
					: kind === 'watch' && agentId === session.id)
		);
	};
	return {
		mode,
		seen: new Set(agents.filter(isSeen).map(({ id }) => id)),
		leftOutIds,
		leftOut: [
			...groups
				.filter(({ id }) => excludedGroups.has(id))
				.map(({ id, name }) => ({ subject: { groupId: id }, name })),
			...agents
				.filter(({ id }) => excludedAgents.has(id))
				.map(({ id, name }) => ({ subject: { agentId: id }, name })),
		],
		seenOnly: agents
			.filter(
				(s) =>
					(isPairedStationSession(s) || !!hostedPointer(s, hostingOn)) &&
					!leftOutIds.has(s.id) &&
					!judging(s)
			)
			.map((session) => ({
				agentId: session.id,
				name: session.name,
				reason: 'It runs on another Maestro. Pianola sees what it says here, and you answer it.',
			})),
		judges: agents
			.filter(({ id }) => judgeIds.has(id))
			.map(({ id, name }) => ({ agentId: id, name })),
	};
}

/** Project the registry onto agents. */
export function deriveWatchOverview(
	sessions: readonly Session[],
	supervisor: Pick<PianolaSupervisorState, 'targets' | 'health' | 'checkpoints' | 'watched'>
): WatchOverview {
	const owners = ownersOf(sessions);
	const childrenOf = (id: string): Session[] =>
		sessions.filter((session) => session.parentSessionId === id);

	const lists = supervisor.targets
		.filter((target) => target.kind === 'watch-scope')
		.map((target): WatchList => {
			const condition = listHealth(target, supervisor);
			const selection = target.selection;
			const tabs =
				supervisor.checkpoints.find((entry) => entry.scopeId === target.id)?.coverage?.tabs ?? [];
			const agents = !isPianolaWatchSelection(selection)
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
							const failed =
								condition.health === 'partly'
									? own.find((tab) => tab.error && !tab.awaitingTurn)
									: undefined;
							const busy =
								session.state === 'busy' || children.some((child) => child.state === 'busy');
							return {
								agentId: session.id,
								name: session.name,
								state: failed ? 'problem' : busy ? 'working' : 'idle',
								watched: seesAgents(condition.health) && !failed,
								...(failed ? { problem: failed.error } : {}),
								worktrees: children.length,
							};
						});
			return {
				target,
				...condition,
				agents,
				includesNewAgents:
					selection?.mode === 'everything' ||
					(selection?.mode === 'agents-and-groups' && selection.futureLocalAgents === true),
			};
		});

	const chats = supervisor.watched.filter((row) => !row.migratedToScopeId);
	const everyone = lists.flatMap((entry) => entry.agents);
	return {
		lists,
		chats,
		agentCount: new Set([
			...everyone.map((agent) => agent.agentId),
			...chats.map((row) => row.agentId),
		]).size,
		watchedCount: new Set([
			...everyone.filter((agent) => agent.watched).map((agent) => agent.agentId),
			...chats.filter(chatIsWatched).map((row) => row.agentId),
		]).size,
	};
}

/** Whether a single-chat watch sees its chat. */
export const chatIsWatched = (row: WatchedAgentRow): boolean =>
	row.enabled && row.state === 'running';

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
