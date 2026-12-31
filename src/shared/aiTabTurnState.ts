/**
 * The turn state of an AI tab, and of its agent, as it must rest outside a live window.
 *
 * A turn lives in a process, and a process never survives a restart, so a stored or restored tab
 * is idle, with no turn timer. A live turn comes back from main's process table
 * (`reattachLiveAiTurns`), never from the stored record. A record that kept
 * `busy` drew a finished tab as working forever, and every gate that waits for that tab waited
 * for good. The agent's own `state` is the same: kept `busy`, it refused every move to a host.
 */

/** The runtime turn fields of an AI tab that never rest in a stored record. */
export interface AiTabTurnState {
	state?: string;
	thinkingStartTime?: number;
}

/** `tab` at rest: idle, no turn timer. The same object when it already is. */
export function withRestingTurnState<T extends AiTabTurnState>(tab: T): T {
	if (tab.state === 'idle' && tab.thinkingStartTime === undefined) return tab;
	return { ...tab, state: 'idle', thinkingStartTime: undefined } as T;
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

/**
 * `session` with the closed tabs a stored record may hold (`orphanedThinkingTabs`): the target of
 * a message still queued, idle, and not open as well. A closed tab is otherwise kept only for its
 * running turn, and no turn outlives the app: one stored for it came back after a restart as a tab
 * that runs forever, with no process whose exit could end it. The same object when nothing changes.
 */
export function withRestingOrphans<S extends object>(session: S): S {
	const { orphanedThinkingTabs: parked, aiTabs, executionQueue } = session as AgentTurnState;
	if (parked === undefined) return session;
	const tabs = Array.isArray(parked) ? (parked as (AiTabTurnState & { id?: string })[]) : [];
	const open = new Set(Array.isArray(aiTabs) ? aiTabs.map((tab) => tab?.id) : []);
	const queued = new Set(
		Array.isArray(executionQueue) ? executionQueue.map((item) => item?.tabId) : []
	);
	const kept = tabs.filter((tab) => tab && queued.has(tab.id) && !open.has(tab.id));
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
