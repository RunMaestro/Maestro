import { updateSessionWith } from '../stores/sessionStore';
import { revealAiTab } from '../utils/tabHelpers';
import { jumpToAgent } from './agentNavigation';

/**
 * Take the user to a tab, also a hidden one (a Quick Chat daily tab): it gets
 * its chip, because the user opened it. `jumpToAgent()` alone leaves it hidden.
 *
 * @returns `false` when the agent no longer exists.
 */
export function showAgentTab(agentId: string, tabId: string): boolean {
	updateSessionWith(agentId, (s) => revealAiTab(s, tabId));
	return jumpToAgent(agentId, { tabId });
}
