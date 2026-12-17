/**
 * An AI tab's turn state as it must rest outside a live window.
 *
 * A turn lives in a process, and a process never survives a restart, so a stored or restored tab
 * is idle, with no turn timer and no context translation in flight. A live turn comes back from
 * main's process table (`reattachLiveAiTurns`), never from the stored record. A record that kept
 * `busy` drew a finished tab as working forever, and every gate that waits for that tab waited
 * for good.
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

/** A stored agent whose AI tabs are all at rest. The same object when they already are. */
export function withRestingAiTabs<S extends object>(session: S): S {
	const tabs = (session as { aiTabs?: unknown }).aiTabs;
	if (!Array.isArray(tabs)) return session;
	const aiTabs = withRestingTurnStates(tabs as AiTabTurnState[]);
	return aiTabs === tabs ? session : { ...session, aiTabs };
}
