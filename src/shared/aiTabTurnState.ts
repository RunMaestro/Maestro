/**
 * The turn state of an AI tab, and of its agent, as it must rest outside a live window.
 *
 * A turn lives in a process, and a process never survives a restart, so a stored or restored tab
 * is idle, with no turn timer and no context translation in flight. A live turn comes back from
 * main's process table (`reattachLiveAiTurns`), never from the stored record. A record that kept
 * `busy` drew a finished tab as working forever, and every gate that waits for that tab waited
 * for good. The agent's own `state` is the same: kept `busy`, it refused every move to a host.
 */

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
}

/**
 * A stored agent at rest: every AI tab idle, and the agent itself with no turn. `error` stays,
 * because a limit pause is stored on purpose (Auto-Resume finds it after a restart). An absent
 * `state` stays absent. The same object when nothing changes.
 */
export function withRestingAgent<S extends object>(session: S): S {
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
