/**
 * useDelegationGraphModel - the Delegation Graph of one scope, from the live
 * agent list.
 *
 * `buildDelegationGraph` resolves every agent's roster, so it must not run on
 * every render, and the session store replaces its `sessions` array on every
 * batch of streamed output. The subscription therefore compares only the
 * fields the graph is built from (`delegationRosterEquality`): the model is
 * rebuilt when an agent is added, removed, renamed, moved to another group, or
 * has a peer field edited, and at no other time.
 *
 * The group list is not an input. A group scope matches on `groupId`, which is
 * a field of the agent.
 *
 * `useAgentsOffDelegationGraph` is the other half of the same read: the agents
 * a model does NOT draw, which is what the canvas offers to add.
 *
 * `useDelegationTraffic` is the third: how much delegation flowed along each
 * edge, read from the transcripts (see `aggregateDelegationTraffic`).
 */

import { useMemo } from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import {
	agentsOffGraph,
	aggregateDelegationTraffic,
	buildDelegationGraph,
	delegationTrafficEventsOfTab,
	type DelegationGraphModel,
	type DelegationTraffic,
	type DelegationTrafficEvent,
	type DelegationTrafficTab,
	type DelegationGraphScope,
	type DelegationOffGraphAgent,
} from '../../../shared/delegationGraph';
import { readParkedTranscript } from '../../../shared/parkedTranscript';
import { delegationRosterEquality } from '../../stores/sessionEquality';
import { useSessionStore } from '../../stores/sessionStore';
import type { Session } from '../../types';

/** No agent placed by hand. One array, so the model's memo deps stay stable. */
const NONE_PLACED: readonly string[] = Object.freeze([]);

/** The live agents, replaced only when a field the graph reads has changed. */
function useRosterSessions(): Session[] {
	return useStoreWithEqualityFn(
		useSessionStore,
		(store) => store.sessions,
		delegationRosterEquality
	);
}

/**
 * `placedIds` are the agents the user put on the canvas by hand (see
 * `DelegationGraphOptions.placedIds`). Pass a stable array: a new one on every
 * render rebuilds the model on every render.
 */
export function useDelegationGraphModel(
	scope: DelegationGraphScope,
	placedIds: readonly string[] = NONE_PLACED
): DelegationGraphModel {
	const sessions = useRosterSessions();
	// The groups name the Group Leads: a new lead reshapes the lead edges.
	const groups = useSessionStore((s) => s.groups);
	// The scope is keyed by its one varying field, so a caller that builds a new
	// scope object on every render does not rebuild the model.
	const groupId = scope.kind === 'group' ? scope.groupId : undefined;
	const sessionId = scope.kind === 'agent' ? scope.sessionId : undefined;
	return useMemo(
		() =>
			buildDelegationGraph(
				sessionId !== undefined
					? { kind: 'agent', sessionId }
					: groupId === undefined
						? { kind: 'all' }
						: { kind: 'group', groupId },
				sessions,
				{ placedIds, groups }
			),
		[groupId, sessionId, sessions, placedIds, groups]
	);
}

/** Every live agent `model` has no node for, sorted by name. */
export function useAgentsOffDelegationGraph(
	model: DelegationGraphModel
): DelegationOffGraphAgent[] {
	const sessions = useRosterSessions();
	return useMemo(() => agentsOffGraph(model, sessions), [model, sessions]);
}

/**
 * The hand-offs each transcript records, kept per `logs` array. The session
 * store replaces a tab's `logs` only when that tab's transcript changes, so a
 * recount scans the tabs that changed and reuses every other tab's events. The
 * owner and the consult origin are part of the key: the same events read
 * differently under another owner.
 */
const trafficEventsCache = new WeakMap<
	object,
	{ ownerId: string; askerId: string | undefined; events: readonly DelegationTrafficEvent[] }
>();

const NO_EVENTS: readonly DelegationTrafficEvent[] = Object.freeze([]);

function cachedTrafficEventsOfTab(
	ownerId: string,
	tab: DelegationTrafficTab
): readonly DelegationTrafficEvent[] {
	// A parked tab holds no rows: its marker, replaced on every parking, stands in for them.
	const source =
		Array.isArray(tab.logs) && tab.logs.length > 0 ? tab.logs : readParkedTranscript(tab);
	if (!source) return NO_EVENTS;
	const askerId = tab.consultOrigin?.sourceSessionId;
	const hit = trafficEventsCache.get(source);
	if (hit && hit.ownerId === ownerId && hit.askerId === askerId) return hit.events;
	const events = delegationTrafficEventsOfTab(ownerId, tab);
	trafficEventsCache.set(source, { ownerId, askerId, events });
	return events;
}

/** Two traffic readings that would draw the same edges. */
export function delegationTrafficEqual(a: DelegationTraffic, b: DelegationTraffic): boolean {
	if (a === b) return true;
	if (a.size !== b.size) return false;
	for (const [edgeId, counts] of a) {
		const other = b.get(edgeId);
		if (!other || other.consults !== counts.consults || other.delegations !== counts.delegations) {
			return false;
		}
	}
	return true;
}

/**
 * The traffic on every directed pair over the traffic window. The reading runs
 * on every store change, but each tab's events are cached (see above), and the
 * equality keeps the result, and the canvas with it, still until a count moves.
 */
export function useDelegationTraffic(): DelegationTraffic {
	return useStoreWithEqualityFn(
		useSessionStore,
		(store) => aggregateDelegationTraffic(store.sessions, Date.now(), cachedTrafficEventsOfTab),
		delegationTrafficEqual
	);
}
