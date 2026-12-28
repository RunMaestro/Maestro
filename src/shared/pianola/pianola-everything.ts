/**
 * Watching all of Maestro: what a switch from chosen agents keeps, and what is
 * left out afterwards. PURE. The host runs this inside its registry lock, so the
 * window never supplies the result.
 */

import {
	isPianolaWatchSelection,
	pianolaOwnerSelectionState,
	type PianolaEverythingSelection,
	type PianolaScopeOwner,
	type PianolaWatchSelection,
} from './pianola-scope';
import type { PianolaSupervisedTarget } from './storage';

export const PIANOLA_EVERYTHING_LABEL = 'All of Maestro';

export const everythingSelection = (
	leftOut: { agentIds?: readonly string[]; groupIds?: readonly string[] } = {}
): PianolaEverythingSelection => ({
	label: PIANOLA_EVERYTHING_LABEL,
	mode: 'everything',
	excludedAgentIds: [...new Set(leftOut.agentIds)],
	excludedGroupIds: [...new Set(leftOut.groupIds)],
});

type WatchTargetList = PianolaSupervisedTarget & { selection: PianolaWatchSelection };

export const watchLists = (targets: readonly PianolaSupervisedTarget[]): WatchTargetList[] =>
	targets.filter(
		(target): target is WatchTargetList =>
			target.kind === 'watch-scope' && isPianolaWatchSelection(target.selection)
	);

/** The one watch over all of Maestro, when that is what the owner chose. */
export const everythingTarget = (
	targets: readonly PianolaSupervisedTarget[]
): PianolaSupervisedTarget | undefined =>
	targets.find((target) => target.selection?.mode === 'everything');

/**
 * What becomes of the lists when the owner switches to all of Maestro. An agent that
 * was unticked by name, or that sits on a paused list, stays left out. Whether Pianola
 * also drives them is the request's own word, never a leftover of a list.
 */
export function foldIntoEverything(
	requested: PianolaSupervisedTarget,
	targets: readonly PianolaSupervisedTarget[],
	owners: readonly PianolaScopeOwner[]
): PianolaSupervisedTarget {
	const lists = watchLists(targets).sort((a, b) => a.createdAt - b.createdAt);
	const base = lists.find((list) => list.enabled) ?? lists[0];
	if (!base) return { ...requested, selection: everythingSelection() };
	const byId = new Map(owners.map((owner) => [owner.id, owner]));
	const topLevel = owners.filter((owner) => !owner.parentSessionId && !owner.isPianola);
	const covers = (list: WatchTargetList, owner: PianolaScopeOwner): boolean =>
		pianolaOwnerSelectionState(list.selection, owner, byId) === 'selected';
	const paused = lists.filter((list) => !list.enabled && list !== base);
	const running = lists.filter((list) => !paused.includes(list));
	const isCovered = (owner: PianolaScopeOwner): boolean =>
		running.some((list) => covers(list, owner));

	const unticked = running.flatMap((list) => list.selection.excludedAgentIds);
	const leftOut = topLevel.filter(
		(owner) =>
			paused.some((list) => covers(list, owner)) ||
			(unticked.includes(owner.id) && !isCovered(owner))
	);
	const { drive: _was, onlyWatch: _chose, ...kept } = base;
	return {
		...kept,
		...(requested.drive ? { drive: true as const } : { onlyWatch: true as const }),
		selection: everythingSelection({ agentIds: leftOut.map((owner) => owner.id) }),
	};
}

/**
 * One agent alone. Whoever was left out `before` stays named, so that a later watch over all of
 * Maestro leaves them out again.
 */
export function selectionOfOne(
	agentId: string,
	before: PianolaWatchSelection | undefined,
	agents: readonly { id: string; groupId?: string | null }[]
): PianolaWatchSelection {
	const groups = before?.mode === 'everything' ? before.excludedGroupIds : [];
	const leftOut = new Set([
		...(before?.excludedAgentIds ?? []),
		...agents.filter(({ groupId }) => groupId && groups.includes(groupId)).map(({ id }) => id),
	]);
	leftOut.delete(agentId);
	return {
		label: 'Watched agents',
		mode: 'agents-and-groups',
		agentIds: [agentId],
		groupIds: [],
		excludedAgentIds: [...leftOut],
	};
}

/** Leave one agent or group out of a watch, or take it back in. */
export function withLeftOut(
	selection: PianolaWatchSelection,
	subject: { agentId: string } | { groupId: string },
	out: boolean
): PianolaWatchSelection {
	const toggled = (ids: readonly string[], id: string): string[] => {
		const rest = ids.filter((entry) => entry !== id);
		return out ? [...rest, id] : rest;
	};
	if ('groupId' in subject) {
		if (selection.mode !== 'everything')
			throw new Error('A whole group can only be left out while Pianola watches all of Maestro.');
		return {
			...selection,
			excludedGroupIds: toggled(selection.excludedGroupIds, subject.groupId),
		};
	}
	const { agentId } = subject;
	const excludedAgentIds = toggled(selection.excludedAgentIds, agentId);
	if (selection.mode === 'everything') return { ...selection, excludedAgentIds };
	return {
		...selection,
		excludedAgentIds,
		agentIds: out ? selection.agentIds : [...new Set([...selection.agentIds, agentId])],
	};
}
