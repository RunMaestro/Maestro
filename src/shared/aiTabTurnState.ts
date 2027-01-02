/**
 * The turn state of an AI tab, and of its agent, as it must rest outside a live window.
 *
 * A turn lives in a process, and a process never survives a restart, so a stored or restored tab
 * is idle, with no turn timer and no context translation in flight. A live turn comes back from
 * main's process table (`reattachLiveAiTurns`), never from the stored record. A record that kept
 * `busy` drew a finished tab as working forever, and every gate that waits for that tab waited
 * for good. The agent's own `state` is the same: kept `busy`, it refused every move to a host.
 */

import { withDeletedEntryIds, withoutDeletedEntries } from './messageDeletion';

/** The runtime turn fields of an AI tab that never rest in a stored record. */
export interface AiTabTurnState {
	state?: string;
	thinkingStartTime?: number;
	translatingFrom?: unknown;
}

/**
 * `tab` at rest: idle, no turn timer, no translation in flight. The same object when it already is.
 * A tab with no `state` field is at rest: nothing reads it as busy. Writing `state: 'idle'` into it
 * changed every touched record, and each save then shipped a tab delta to every client.
 */
export function withRestingTurnState<T extends AiTabTurnState>(tab: T): T {
	if (
		(tab.state === undefined || tab.state === 'idle') &&
		tab.thinkingStartTime === undefined &&
		tab.translatingFrom === undefined
	)
		return tab;
	return { ...tab, state: 'idle', thinkingStartTime: undefined, translatingFrom: undefined } as T;
}

/** `tabs` at rest. The same array when every tab already is. */
export function withRestingTurnStates<T extends AiTabTurnState>(tabs: readonly T[]): T[] {
	let changed = false;
	const rested = tabs.map((tab) => {
		const next = tab ? withRestingTurnState(tab) : tab;
		if (next !== tab) changed = true;
		return next;
	});
	return changed ? rested : (tabs as T[]);
}

/** The runtime turn fields of an agent that never rest in a stored record. */
interface AgentTurnState extends AiTabTurnState {
	busySource?: string;
	aiTabs?: unknown;
	orphanedThinkingTabs?: unknown;
	executionQueue?: unknown;
}

/** What the fold reads of a tab. Stored records are not checked, so every field can be absent. */
interface FoldableTab extends AiTabTurnState {
	id: string;
	agentSessionId?: string | null;
	logs?: { id: string }[];
	deletedEntryIds?: string[];
	turnProvider?: unknown;
	turnModel?: unknown;
	turnEffort?: unknown;
	turnCyberAccessProgram?: unknown;
	lastReportedModel?: unknown;
}

/** `open` with the running turn, and the rows only the parked copy received, of `parked`. */
function foldParkedCopy(open: FoldableTab, parked: FoldableTab): FoldableTab {
	const copied = new Set(parked.logs?.map((log) => log.id));
	const logs = [...(parked.logs ?? []), ...(open.logs ?? []).filter((log) => !copied.has(log.id))];
	const deletedEntryIds =
		open.deletedEntryIds || parked.deletedEntryIds
			? withDeletedEntryIds(parked.deletedEntryIds, open.deletedEntryIds ?? [])
			: undefined;
	return {
		...open,
		agentSessionId: open.agentSessionId ?? parked.agentSessionId,
		...((open.logs || parked.logs) && { logs: withoutDeletedEntries(logs, deletedEntryIds) }),
		...(deletedEntryIds && { deletedEntryIds }),
		...(open.state !== 'busy' &&
			parked.state === 'busy' && {
				state: parked.state,
				thinkingStartTime: parked.thinkingStartTime,
				// A message queued on the closed tab can run with other settings than the open copy has.
				turnProvider: parked.turnProvider,
				turnModel: parked.turnModel,
				turnEffort: parked.turnEffort,
				turnCyberAccessProgram: parked.turnCyberAccessProgram,
				lastReportedModel: parked.lastReportedModel,
			}),
	};
}

/**
 * A tab id is open (`aiTabs`) or parked (`orphanedThinkingTabs`), never both. With two copies, what
 * looks a tab up by id finds the idle open one, while the pill lists the busy parked one and nothing
 * can stop it. Whatever puts a tab into `aiTabs` under an id that can be parked goes through here:
 * the open copy takes over the parked one's running turn and the rows only the parked one received.
 * The same object when no tab is in both. It also reads stored records, so a list that is missing or
 * is no list folds nothing.
 */
export function foldParkedIntoOpenTabs<S extends object>(session: S): S {
	const { orphanedThinkingTabs, aiTabs } = session as AgentTurnState;
	if (!Array.isArray(orphanedThinkingTabs) || !Array.isArray(aiTabs)) return session;
	const orphans = orphanedThinkingTabs.filter(Boolean) as FoldableTab[];
	const openIds = new Set(aiTabs.map((tab: FoldableTab | null) => tab?.id));
	const parked = new Map(orphans.filter((tab) => openIds.has(tab.id)).map((tab) => [tab.id, tab]));
	if (parked.size === 0) return session;
	const remaining = orphans.filter((tab) => !openIds.has(tab.id));
	return {
		...session,
		aiTabs: aiTabs.map((tab: FoldableTab | null) => {
			const copy = tab && parked.get(tab.id);
			return copy ? foldParkedCopy(tab, copy) : tab;
		}),
		orphanedThinkingTabs: remaining.length > 0 ? remaining : undefined,
	};
}

/**
 * `session` with the closed tabs a stored record may hold (`orphanedThinkingTabs`): the target of
 * a message still queued, idle, and not open as well (that one is folded into the open tab, which
 * the caller rests). A closed tab is otherwise kept only for its running turn, and no turn outlives
 * the app: one stored for it came back after a restart as a tab that runs forever, with no process
 * whose exit could end it. The same object when nothing changes.
 */
export function withRestingOrphans<S extends object>(agent: S): S {
	const session = foldParkedIntoOpenTabs(agent);
	const { orphanedThinkingTabs: parked, executionQueue } = session as AgentTurnState;
	if (parked === undefined) return session;
	const tabs = Array.isArray(parked) ? (parked as (AiTabTurnState & { id?: string })[]) : [];
	const queued = new Set(
		Array.isArray(executionQueue) ? executionQueue.map((item) => item?.tabId) : []
	);
	const kept = tabs.filter((tab) => tab && queued.has(tab.id));
	const rested = withRestingTurnStates(kept);
	if (kept.length === tabs.length && rested === kept && kept.length > 0) return session;
	return { ...session, orphanedThinkingTabs: rested.length > 0 ? rested : undefined };
}

/**
 * A stored agent at rest: every AI tab idle, closed ones as `withRestingOrphans()` keeps them, and
 * the agent itself with no turn. `error` stays,
 * because a limit pause is stored on purpose (Auto-Resume finds it after a restart). An absent
 * `state` stays absent. The same object when nothing changes.
 */
export function withRestingAgent<S extends object>(agent: S): S {
	const session = withRestingOrphans(agent);
	const { state, busySource, thinkingStartTime, aiTabs: tabs } = session as AgentTurnState;
	const aiTabs = Array.isArray(tabs) ? withRestingTurnStates(tabs as AiTabTurnState[]) : tabs;
	const running = state !== undefined && state !== 'idle' && state !== 'error';
	const timed = busySource !== undefined || thinkingStartTime !== undefined;
	if (aiTabs === tabs && !running && !timed) return session;
	return {
		...session,
		...(aiTabs !== tabs ? { aiTabs } : {}),
		...(running ? { state: 'idle' } : {}),
		...(timed ? { busySource: undefined, thinkingStartTime: undefined } : {}),
	};
}
