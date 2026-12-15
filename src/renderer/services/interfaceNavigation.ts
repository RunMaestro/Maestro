/**
 * Answers `navigate_command` (`maestro-cli nav` and the voice Operator) with the
 * same functions the keyboard calls:
 *
 *   - `unread`         the Next / Previous Unread walk (`goToUnread`)
 *   - `agent`          Next / Previous Agent, App's `cycleSession`
 *   - `tab`            Next / Previous Tab, the tab store's unified-order walk
 *   - `unread-filter`  `setUnreadFilter`, the bell's and the tab bar's filters
 *   - `where`          a read of where the window is
 *
 * Next Agent lives in App's hook tree (it needs the Left Bar order, the nav
 * history, and group chats), so App registers it here, the arrangement
 * `unreadNavigation.ts` uses for the unread walk. Everything else reads the
 * stores at call time.
 *
 * Every verb answers with where the window ended up, so a caller can say it
 * out loud or verify it, without a second round trip.
 */

import type {
	NavigateDirection,
	NavigateLocation,
	NavigateRequest,
	NavigateResult,
	NavigateTabKind,
} from '../../shared/interfaceNavigation';
import { selectActiveSession, useSessionStore } from '../stores/sessionStore';
import { useTabStore } from '../stores/tabStore';
import { useUIStore } from '../stores/uiStore';
import { noteDesktopAiTabSelection } from '../utils/desktopTabSelectionSync';
import { resolveActiveTabRef, resolveTabRefTitle } from '../utils/panelLayout';
import { isWebDesktop } from '../utils/runtimeContext';
import { readUnreadFilters, setUnreadFilter } from './unreadFilters';
import { goToUnread } from './unreadNavigation';

export type CycleAgentHandler = (direction: 'next' | 'prev') => void;

let cycleAgentHandler: CycleAgentHandler | null = null;

/** Wire Next / Previous Agent. Called by App with its `cycleSession`, and with `null` on teardown. */
export function registerCycleAgent(fn: CycleAgentHandler | null): void {
	cycleAgentHandler = fn;
}

/** Where the window is right now: the agent in front and its tab in front. */
export function readNavigateLocation(): NavigateLocation {
	const session = selectActiveSession(useSessionStore.getState());
	if (!session) {
		return { agentId: null, agentName: null, tabId: null, tabName: null, tabKind: null };
	}
	const ref = resolveActiveTabRef(session);
	const tabKind: NavigateTabKind | null = ref && ref.type !== 'group' ? ref.type : null;
	return {
		agentId: session.id,
		agentName: session.name,
		tabId: tabKind ? ref!.id : null,
		tabName: tabKind ? resolveTabRefTitle(session, ref!) : null,
		tabKind,
	};
}

/** Next / Previous Tab in unified order, honouring the tab unread filter as the shortcut does. */
export function cycleActiveTab(direction: NavigateDirection): boolean {
	const { showUnreadOnly } = useUIStore.getState();
	const store = useTabStore.getState();
	const result =
		direction === 'next'
			? store.navigateToNext(showUnreadOnly)
			: store.navigateToPrev(showUnreadOnly);
	if (!result) return false;
	if (result.type === 'ai' && result.id && !isWebDesktop()) {
		noteDesktopAiTabSelection(result.session.id, result.id);
	}
	return true;
}

function cycleAgent(direction: NavigateDirection): boolean {
	if (!cycleAgentHandler) return false;
	const before = useSessionStore.getState().activeSessionId;
	cycleAgentHandler(direction === 'next' ? 'next' : 'prev');
	return useSessionStore.getState().activeSessionId !== before;
}

function answer(moved: boolean): NavigateResult {
	return {
		success: true,
		moved,
		location: readNavigateLocation(),
		filters: readUnreadFilters(),
	};
}

/** Run one validated navigation command and report where the window landed. */
export function runNavigateCommand(request: NavigateRequest): NavigateResult {
	switch (request.action) {
		case 'where':
			return answer(false);
		case 'unread':
			return answer(goToUnread(request.direction).jumped);
		case 'agent':
			if (!cycleAgentHandler) {
				return { success: false, error: 'Agent navigation is not available in this window' };
			}
			return answer(cycleAgent(request.direction));
		case 'tab':
			return answer(cycleActiveTab(request.direction));
		case 'unread-filter':
			setUnreadFilter(request.scope, request.mode);
			return answer(false);
	}
}
