/**
 * Starring or unstarring an AI tab, the one write every control goes through: the tab strip's
 * star, the toggle shortcut, and `maestro-cli tab star` / `unstar` (`useRemoteIntegration`).
 *
 * It saves the star with the provider session (`persistTabStarred()`, which also refreshes the
 * Left Bar's starred list), hands it to a hosted agent's host (`starHostedTab()`), and writes the
 * tab here. A hosted tab is drawn from its host's record, so a star held only in this window is
 * gone on the next sync. For a local or SSH agent the host step is a no-op.
 *
 * In the browser the desktop makes all three writes: the star goes through `starTabThroughDesktop()`,
 * whose request ends in {@link setTabStarredAndConfirm} there.
 */

import { selectSessionById, updateAiTab, useSessionStore } from '../stores/sessionStore';
import {
	persistSessionStarred,
	persistTabStarred,
	tabStarNoSessionError,
	tabStarredRef,
} from '../utils/starredSessions';
import { logger } from '../utils/logger';
import { isWebDesktop } from '../utils/runtimeContext';
import type { StarTabResult } from '../../shared/starTab';
import { starTabThroughDesktop } from './desktopTabEdit';
import { starHostedTab } from './hostedTurns';

/**
 * Star or unstar one tab, here and on its host. A tab that is not there is left alone; the
 * provider write is skipped for a tab with no provider session yet. Callers that only star a
 * tab with a conversation check that themselves. Returns whether the tab was found.
 */
export function setTabStarred(sessionId: string, tabId: string, starred: boolean): boolean {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const tab = session?.aiTabs.find((candidate) => candidate.id === tabId);
	if (!session || !tab) return false;
	if (isWebDesktop()) {
		void starTabThroughDesktop(sessionId, tabId, starred);
		return true;
	}
	persistTabStarred(session, tab, starred);
	starHostedTab(session, tabId, starred);
	updateAiTab(sessionId, tabId, (current) => ({ ...current, starred }));
	return true;
}

/**
 * {@link setTabStarred} for a caller that must be told whether the star took (`maestro-cli tab
 * star`): the provider write is awaited, and a tab the tab bar would not offer Star on is refused
 * with the reason. Nothing changes here or on the host when the write fails.
 */
export async function setTabStarredAndConfirm(
	sessionId: string,
	tabId: string,
	starred: boolean
): Promise<StarTabResult> {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const tab = session?.aiTabs.find((candidate) => candidate.id === tabId);
	if (!session || !tab) return { success: false, error: `Tab not found: ${tabId}` };
	const ref = tabStarredRef(session, tab);
	if (!ref) return { success: false, error: tabStarNoSessionError(tabId) };
	try {
		await persistSessionStarred(ref, starred);
	} catch (error) {
		logger.error('[tabStar] Star tab failed', undefined, error);
		return { success: false, error: error instanceof Error ? error.message : String(error) };
	}
	starHostedTab(session, tabId, starred);
	updateAiTab(sessionId, tabId, (current) => ({ ...current, starred }));
	return { success: true };
}
