/**
 * agentNavigation - the shared "take me to that agent" path.
 *
 * Jumping to an agent is never just `setActiveSessionId`. The Document Graph is
 * a full-screen overlay that would sit on top of the agent, an active group
 * chat keeps rendering instead of the agent, the main window may be parked on a
 * terminal / file / browser tab, and the agent itself may be hidden inside a
 * collapsed group or a collapsed bookmarks section. Every caller that forgot
 * one of those steps produced a jump that looked like it did nothing.
 *
 * The reveal half of this used to live inline in QuickActionsModal; it is here
 * so the Usage Dashboard's agent detail view and the command palette land the
 * user in the same place.
 *
 * Everything self-sources from the stores, so this is callable from any
 * component without threading callbacks down through modal trees.
 */

import type { PanelLayoutNode, Session } from '../types';
import type { AgentSettingsTabId } from '../components/AgentSettings/agentSettingsTabs';
import { useSessionStore } from '../stores/sessionStore';
import { useUIStore } from '../stores/uiStore';
import { useFileExplorerStore } from '../stores/fileExplorerStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import { useModalStore } from '../stores/modalStore';
import { usePermissionRequestStore } from '../stores/permissionRequestStore';
import { selectStudioEnabled, useSettingsStore } from '../stores/settingsStore';
import { isPinnedSectionCollapsed } from '../utils/pinnedGroup';
import { parseSessionId } from '../utils/sessionIdParser';
import { aiTabFocusFields } from '../utils/tabFocusFields';
import { requestSidebarReveal } from '../utils/sidebarReveal';
import { findLeafByTabRef, focusPaneInSession } from '../utils/panelLayout';

/**
 * Make sure a jumped-to agent is actually visible in the Left Bar, without
 * expanding more than we have to, and scroll its row into view.
 *
 * - Not bookmarked: expand the parent group if collapsed.
 * - Bookmarked: prefer whichever section the agent is already visible in. If
 *   neither bookmarks nor the parent group is open, expand bookmarks (the
 *   pinned bookmark row is the lighter-weight reveal of the two).
 */
export function revealAgentInSidebar(session: Session): void {
	// Explicit even though the switch itself triggers a reveal: jumping to the
	// agent that is already active changes nothing the Left Bar watches.
	requestSidebarReveal();
	const { groups, setGroups } = useSessionStore.getState();

	if (!session.bookmarked) {
		if (session.groupId) {
			setGroups((prev) =>
				prev.map((g) => (g.id === session.groupId && g.collapsed ? { ...g, collapsed: false } : g))
			);
		}
		return;
	}

	const groupOpen = session.groupId
		? !groups.find((g) => g.id === session.groupId)?.collapsed
		: false;
	const { bookmarksCollapsed, setBookmarksCollapsed } = useUIStore.getState();
	// Studio's Pinned group always shows the bookmark row, so there is nothing to open.
	const studio = selectStudioEnabled(useSettingsStore.getState());
	if (isPinnedSectionCollapsed(bookmarksCollapsed, studio) && !groupOpen) {
		setBookmarksCollapsed(false);
	}
}

/** Dismiss the views that are drawn over, or instead of, the selected agent. */
export function dismissAgentCover(): void {
	const fileExplorer = useFileExplorerStore.getState();
	if (fileExplorer.isGraphViewOpen) {
		fileExplorer.closeGraphView();
	}
	// A group chat renders instead of the agent's transcript, so selecting the
	// agent without dismissing it lands on the chat.
	useGroupChatStore.getState().setActiveGroupChatId(null);
}

export interface JumpToAgentOptions {
	/** AI tab to land on. Ignored when the agent no longer has that tab. */
	tabId?: string;
	/**
	 * When `tabId` is an AI pane of the agent's active tiled group, make it the
	 * active pane and leave the group up, instead of leaving the group to show
	 * the tab alone. Undoing a split the user built is not part of "show me".
	 */
	stayInTiledGroup?: boolean;
}

/** The leaf of the agent's active tiled group that shows AI tab `tabId`, if any. */
function activeGroupPaneFor(session: Session, tabId: string): PanelLayoutNode | null {
	const group = session.activeGroupId
		? session.tabGroups?.find((g) => g.id === session.activeGroupId)
		: undefined;
	return group ? findLeafByTabRef(group.layout, { type: 'ai', id: tabId }) : null;
}

/**
 * Bring an agent on screen: dismiss whatever is covering it, select it, force
 * the AI view, and reveal it in the Left Bar.
 *
 * @returns `false` when the agent no longer exists, so the caller can say so
 * instead of leaving the user on an unchanged screen.
 */
export function jumpToAgent(sessionId: string, options: JumpToAgentOptions = {}): boolean {
	const { sessions, setActiveSessionId, setSessions } = useSessionStore.getState();
	const session = sessions.find((s) => s.id === sessionId);
	if (!session) return false;

	dismissAgentCover();
	setActiveSessionId(sessionId);

	// Narrow viewports: the left drawer is an overlay over the very agent this
	// jump is meant to show, so it gets out of the way. No-op when it is a
	// permanent column.
	useUIStore.getState().closeLeftSidebarForNavigation();

	const targetTabId =
		options.tabId && session.aiTabs?.some((t) => t.id === options.tabId)
			? options.tabId
			: undefined;
	const keptPane =
		options.stayInTiledGroup && targetTabId ? activeGroupPaneFor(session, targetTabId) : null;
	if (keptPane) {
		// A zoomed pane renders alone; if it is not the one being shown, the
		// target pane would stay hidden behind it.
		const { zoomedPaneId, setZoomedPaneId } = useUIStore.getState();
		if (zoomedPaneId && zoomedPaneId !== keptPane.id) setZoomedPaneId(null);
	}

	// Clear file / terminal / browser active-tab state so the jump shows the AI
	// terminal even when the agent was last viewed on another tab type.
	setSessions((prev) =>
		prev.map((s) => {
			if (s.id !== sessionId) return s;
			// Focus the pane, not just the tab: the composer is drawn for the
			// group's focused pane, so a file pane left focused would hide it.
			if (keptPane && s.activeGroupId) return focusPaneInSession(s, s.activeGroupId, keptPane.id);
			return { ...s, ...aiTabFocusFields(targetTabId) };
		})
	);

	revealAgentInSidebar(session);
	return true;
}

export interface OpenAgentSettingsOptions {
	/**
	 * The tab the caller is sending the user to, e.g. `peers` from the
	 * Delegation Graph. Absent, the form opens on the tab it was last on.
	 */
	tab?: AgentSettingsTabId;
}

/**
 * Studio: opening an agent that asks lands on the question, in the chat that asks it, with the
 * keyboard there. Returns false when the agent has no open request.
 */
export function jumpToOpenRequest(sessionId: string): boolean {
	const request = usePermissionRequestStore
		.getState()
		.queue.find((r) => parseSessionId(r.sessionId).baseSessionId === sessionId);
	if (!request) return false;
	usePermissionRequestStore.setState({ focusRequestId: request.requestId });
	jumpToAgent(sessionId, {
		tabId: parseSessionId(request.sessionId).tabId ?? undefined,
		stayInTiledGroup: true,
	});
	return true;
}

/** Open the Edit Agent modal for an agent (the per-agent settings pane). */
export function openAgentSettings(session: Session, options: OpenAgentSettingsOptions = {}): void {
	useModalStore
		.getState()
		.openModal('editAgent', options.tab ? { session, initialTab: options.tab } : { session });
}
