/**
 * newAiTab - open a blank AI tab on an agent, wherever that agent's tabs live.
 *
 * Three owners, one call:
 *
 * - a local or SSH agent: the tab is made here, before the call returns;
 * - a hosted agent: its host makes the tab (`openHostedTabOrHere()`);
 * - the browser build: the desktop makes the tab and this client draws it under
 *   the id the desktop answered with.
 *
 * The tab starts with the user's Save to History and Thinking defaults, as the
 * New Tab button's does (that button calls this).
 */

import { selectSessionById, updateSessionWith, useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { isWebDesktop } from '../utils/runtimeContext';
import { aiTabFocusFields, createTab } from '../utils/tabHelpers';
import { logger } from '../utils/logger';
import { hostedTargetOf, openHostedTabOrHere } from './hostedTurns';

export interface OpenNewAiTabOptions {
	/** False adds the tab without moving the user's view. Default true. */
	activate?: boolean;
}

/**
 * Open a blank AI tab on `sessionId`.
 *
 * @returns The new tab's id, or null when the agent is gone or its owner
 * refused. Rejects when the owner could not be reached.
 */
export async function openNewAiTab(
	sessionId: string,
	{ activate = true }: OpenNewAiTabOptions = {}
): Promise<string | null> {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	if (!session) return null;
	const { defaultSaveToHistory, defaultShowThinking } = useSettingsStore.getState();
	const fields = { saveToHistory: defaultSaveToHistory, showThinking: defaultShowThinking };

	if (!isWebDesktop() && hostedTargetOf(session)) {
		return openHostedTabOrHere(session, { fields, ...(activate ? {} : { background: true }) });
	}

	let id: string | undefined;
	if (isWebDesktop()) {
		// Create on the host without moving another client's selected session or tab.
		id = (await window.maestro.web.requestNewTab(sessionId, true))?.tabId;
		if (!id) return null;
	}

	// In the browser, draw the tab NOW rather than waiting to be told about it.
	// The desktop owns the tab inventory and publishes it from a 500ms poll
	// (`useRemoteIntegration`), so a client that only reacted to the broadcast sat
	// there doing nothing for up to half a second after the tap. The inventory
	// sync that follows matches on id and keeps the tab this client already has.
	let tabId: string | null = null;
	updateSessionWith(sessionId, (s) => {
		// The broadcast can win the race. Then the tab is already here and all
		// that is left is to make it the visible one: an inventory snapshot never
		// moves a browser client's tab, since that focus belongs to whoever holds
		// this client, not to whoever is at the desktop.
		if (id && s.aiTabs.some((tab) => tab.id === id)) {
			tabId = id;
			return activate ? { ...s, ...aiTabFocusFields(id) } : s;
		}
		const created = createTab(s, { ...(id ? { id } : {}), ...fields, activate });
		if (!created) return s;
		tabId = created.tab.id;
		return created.session;
	});
	return tabId;
}

/**
 * A new tab for something about to be delivered into it. The view stays put (the
 * delivery shows the tab), and a tab that could not be opened is null, so the
 * caller keeps what it was sending and says why.
 */
export async function openAiTabForDelivery(sessionId: string): Promise<string | null> {
	try {
		return await openNewAiTab(sessionId, { activate: false });
	} catch (error) {
		logger.error('[newAiTab] Could not open a new tab to deliver to:', undefined, error);
		return null;
	}
}
