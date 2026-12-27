import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { Session, Group, FocusArea } from '../../types';
import type { SidebarExtraSelection } from '../../stores/uiStore';
import type { StarredItem } from '../session/useStarredItems';
import type { GroupChatMessagesHandle } from '../../components/GroupChatMessages';
import { selectVisibleGroupChats } from '../../utils/groupChatOrdering';
import { isGroupChatBusy } from '../../utils/groupChatStatus';
import type { SidebarNavigationSection } from '../../utils/sidebarRowOrder';
import { requestSidebarReveal } from '../../utils/sidebarReveal';
import { jumpToOpenRequest } from '../../services/agentNavigation';
import { useSidebarNavStore } from '../../stores/sidebarNavStore';
import { isImeComposing } from '../../utils/ime';
import {
	setStationGroupCollapsed,
	stationGroupCollapsed,
	stationRemoteOfGroup,
} from '../federation/useStationSidebar';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { isPinnedSectionCollapsed } from '../../utils/pinnedGroup';
import { isTextInputTarget } from '../../utils/messageScrollNavigation';
import { useSessionStore } from '../../stores/sessionStore';
import { useGroupChatStore } from '../../stores/groupChatStore';
import { useUIStore } from '../../stores/uiStore';
import { useBatchStore, selectActiveBatchSessionIds } from '../../stores/batchStore';
import { useHeadlessActivityStore } from '../../stores/headlessActivityStore';
import { getActiveOutageSessionIds } from '../../stores/retryStore';
import {
	passesUnreadFilter,
	starredSectionPassesUnreadFilter,
} from '../../utils/sidebarMembership';
import { sidebarWorktreeChildren } from '../../utils/sidebarRowOrder';
import type { AttentionContext } from '../../utils/sessionAttention';

// Studio draws starred and bookmark rows in one Pinned group with no collapse,
// so there they are always on screen and Left / Right have nothing to fold.
// Read at event time like the nav projections, so App does not subscribe.
const isStudioNow = () => selectStudioEnabled(useSettingsStore.getState());

/**
 * Minimal group-chat shape the sidebar navigation needs. Mirrors the fields
 * GroupChatList sorts/filters on so arrow-key order matches the rendered order.
 */
export interface NavGroupChat {
	id: string;
	name: string;
	archived?: boolean;
	updatedAt?: number;
	createdAt?: number;
}

/**
 * Dependencies for useKeyboardNavigation hook
 *
 * Note: editingSessionId/editingGroupId are checked in useMainKeyboardHandler.ts
 * before any navigation handlers are called, so they are not needed here.
 *
 * Left Bar sort/nav/starred fields are optional: when omitted, handlers read
 * {@link useSidebarNavStore} via refs (no App subscription to those slices).
 */
export interface UseKeyboardNavigationDeps {
	/** @deprecated Prefer sidebarNavStore; optional for App. */
	sortedSessions?: Session[];
	/** @deprecated Prefer sidebarNavStore; optional for App. */
	navSessions?: Session[];
	/** @deprecated Prefer sidebarNavStore; optional for App. */
	bookmarkNavSize?: number;
	selectedSidebarIndex: number;
	setSelectedSidebarIndex: React.Dispatch<React.SetStateAction<number>>;
	sidebarExtraSelection: SidebarExtraSelection | null;
	setSidebarExtraSelection: (selection: SidebarExtraSelection | null) => void;
	activeSessionId: string | null;
	setActiveSessionId: (id: string) => void;
	activeFocus: FocusArea;
	setActiveFocus: React.Dispatch<React.SetStateAction<FocusArea>>;
	groups: Group[];
	setGroups: React.Dispatch<React.SetStateAction<Group[]>>;
	bookmarksCollapsed: boolean;
	setBookmarksCollapsed: React.Dispatch<React.SetStateAction<boolean>>;
	inputRef: React.RefObject<HTMLTextAreaElement | null>;
	terminalOutputRef: React.RefObject<HTMLDivElement | null>;
	/** The group chat composer; Escape in it focuses the room's transcript. */
	groupChatInputRef?: React.RefObject<HTMLTextAreaElement | null>;
	/** The group chat transcript that Escape in the room composer focuses. */
	groupChatMessagesRef?: React.RefObject<GroupChatMessagesHandle | null>;
	/** @deprecated Prefer sidebarNavStore; optional for App. */
	starredItems?: StarredItem[];
	/** @deprecated Prefer sidebarNavStore; optional for App. */
	activateStarredItem?: (item: StarredItem) => void | Promise<void>;
	starredSectionCollapsed: boolean;
	setStarredSectionCollapsed: (collapsed: boolean) => void;
	groupChats: NavGroupChat[];
	handleOpenGroupChat: (id: string) => void;
	groupChatsExpanded: boolean;
	setGroupChatsExpanded: (expanded: boolean) => void;
	groupChatSortAlphabetical: boolean;
	showUnreadAgentsOnly: boolean;
	/**
	 * Ungrouped is a collapsible section like any other. SessionList stops drawing
	 * its rows while it is collapsed, so the cursor must not treat them as
	 * landable without expanding the section first.
	 */
	ungroupedCollapsed: boolean;
	/** Setter for the Ungrouped collapsed state. */
	setUngroupedCollapsed: (collapsed: boolean) => void;
}

/**
 * Return type for useKeyboardNavigation hook
 */
export interface UseKeyboardNavigationReturn {
	/** Handle sidebar navigation keyboard events. Returns true if event was handled. */
	handleSidebarNavigation: (e: KeyboardEvent) => boolean;
	/** Handle Tab navigation between panels. Returns true if event was handled. */
	handleTabNavigation: (e: KeyboardEvent) => boolean;
	/** Handle Enter to activate selected session. Returns true if event was handled. */
	handleEnterToActivate: (e: KeyboardEvent) => boolean;
	/** Handle Escape in main area. Returns true if event was handled. */
	handleEscapeInMain: (e: KeyboardEvent) => boolean;
}

// ============================================================================
// Virtual sidebar order
// ============================================================================

/**
 * One entry in the full top-to-bottom Left Bar order that arrow navigation
 * walks. Starred rows sit above the agent list, group chats below it. Agent
 * entries carry their navSessions index so the existing selectedSidebarIndex /
 * navIndexMap render highlight keeps working unchanged.
 */
interface VirtualEntryBase {
	section: string;
	layout?: SidebarNavigationSection;
}

interface VirtualStarredEntry extends VirtualEntryBase {
	type: 'starred';
	item: StarredItem;
}

interface VirtualSessionEntry extends VirtualEntryBase {
	type: 'session';
	navIndex: number;
	session: Session;
}

interface VirtualGroupChatEntry extends VirtualEntryBase {
	type: 'groupChat';
	id: string;
}

interface VirtualControlEntry {
	type: 'control';
	id: string;
	section: string;
	layout: SidebarNavigationSection;
}

type VirtualEntry =
	| VirtualStarredEntry
	| VirtualSessionEntry
	| VirtualGroupChatEntry
	| VirtualControlEntry;

function focusedSidebarControl(order: VirtualEntry[]) {
	const id = document.activeElement?.id;
	return id
		? order.find(
				(entry): entry is VirtualControlEntry => entry.type === 'control' && entry.id === id
			)
		: undefined;
}

/**
 * Which group chats the Left Bar draws, through the selector GroupChatList
 * renders from, so the cursor lines up with the rows on screen.
 */
function drawnGroupChats(
	groupChats: NavGroupChat[],
	sortAlphabetical: boolean,
	showUnreadAgentsOnly: boolean
): NavGroupChat[] {
	const chatState = useGroupChatStore.getState();
	return selectVisibleGroupChats(groupChats, {
		sortAlphabetical,
		showArchived: useUIStore.getState().showArchivedGroupChats,
		showUnreadAgentsOnly,
		activeGroupChatId: chatState.activeGroupChatId,
		isChatBusy: (id) => isGroupChatBusy(id, chatState),
		isChatUnread: (id) => chatState.unreadGroupChatIds.has(id),
	});
}

/**
 * Which agent rows the unread filter leaves in the Left Bar, through the
 * predicates SessionList renders from. Collapse state is NOT considered: arrows
 * expand a collapsed section, so its rows have to stay in the order.
 */
function createUnreadRowTest(activeSessionId: string | null): (session: Session) => boolean {
	const attentionCtx: AttentionContext = {
		headlessCounts: useHeadlessActivityStore.getState().counts,
		batchSessionIds: new Set(selectActiveBatchSessionIds(useBatchStore.getState())),
		stuckOutageIds: getActiveOutageSessionIds(),
	};
	const { sessions } = useSessionStore.getState();
	return (session) => {
		if (session.parentSessionId) {
			return (
				sidebarWorktreeChildren([session], {
					showUnreadAgentsOnly: true,
					activeSessionId,
					attentionCtx,
				}).length > 0
			);
		}
		return passesUnreadFilter(session, {
			showUnreadAgentsOnly: true,
			activeSessionId,
			worktreeChildren: sessions.filter((s) => s.parentSessionId === session.id),
			...attentionCtx,
		});
	};
}

/**
 * Keyboard navigation utilities for sidebar and panel focus management.
 *
 * Provides handlers for:
 * - Arrow key navigation through starred rows, agents (with group
 *   collapse/expand), and group chats
 * - Tab navigation between panels (sidebar, main, right)
 * - Enter to activate selected session
 * - Escape to blur input and focus terminal output
 *
 * Arrow Up/Down expand the next collapsed section as they cross into it (so the
 * cursor never gets stuck above a collapsed group). Arrow Left/Right
 * collapse/expand the current section.
 *
 * @param deps - Hook dependencies containing state and setters
 * @returns Navigation handlers for the main keyboard event handler
 */
export function useKeyboardNavigation(
	deps: UseKeyboardNavigationDeps
): UseKeyboardNavigationReturn {
	const {
		sortedSessions: sortedSessionsProp,
		navSessions: navSessionsProp,
		bookmarkNavSize: bookmarkNavSizeProp,
		selectedSidebarIndex,
		setSelectedSidebarIndex,
		sidebarExtraSelection,
		setSidebarExtraSelection,
		activeSessionId,
		setActiveSessionId,
		activeFocus,
		setActiveFocus,
		groups,
		setGroups,
		bookmarksCollapsed,
		setBookmarksCollapsed,
		inputRef,
		terminalOutputRef,
		groupChatInputRef,
		groupChatMessagesRef,
		starredItems: starredItemsProp,
		activateStarredItem: activateStarredItemProp,
		starredSectionCollapsed,
		setStarredSectionCollapsed,
		groupChats,
		handleOpenGroupChat,
		groupChatsExpanded,
		setGroupChatsExpanded,
		groupChatSortAlphabetical,
		showUnreadAgentsOnly,
		ungroupedCollapsed,
		setUngroupedCollapsed,
	} = deps;

	const navSnap = useSidebarNavStore.getState();
	const sortedSessions = sortedSessionsProp ?? navSnap.sortedSessions;
	const navSessions = navSessionsProp ?? navSnap.navSessions;
	const bookmarkNavSize = bookmarkNavSizeProp ?? navSnap.bookmarkNavSize;
	const starredItems = starredItemsProp ?? navSnap.starredItems;
	const activateStarredItem = activateStarredItemProp ?? navSnap.activateStarredItem;

	// Use refs for values that change frequently to avoid stale closures
	const sortedSessionsRef = useRef(sortedSessions);
	sortedSessionsRef.current = sortedSessions;

	const navSessionsRef = useRef(navSessions);
	navSessionsRef.current = navSessions;

	const bookmarkNavSizeRef = useRef(bookmarkNavSize);
	bookmarkNavSizeRef.current = bookmarkNavSize;

	const selectedSidebarIndexRef = useRef(selectedSidebarIndex);
	selectedSidebarIndexRef.current = selectedSidebarIndex;

	const sidebarExtraSelectionRef = useRef(sidebarExtraSelection);
	sidebarExtraSelectionRef.current = sidebarExtraSelection;

	const groupsRef = useRef(groups);
	groupsRef.current = groups;

	const bookmarksCollapsedRef = useRef(bookmarksCollapsed);
	bookmarksCollapsedRef.current = bookmarksCollapsed;

	const activeFocusRef = useRef(activeFocus);
	activeFocusRef.current = activeFocus;

	const starredItemsRef = useRef(starredItems);
	starredItemsRef.current = starredItems;

	const activateStarredItemRef = useRef(activateStarredItem);
	activateStarredItemRef.current = activateStarredItem;

	const starredSectionCollapsedRef = useRef(starredSectionCollapsed);
	starredSectionCollapsedRef.current = starredSectionCollapsed;

	const groupChatsRef = useRef(groupChats);
	groupChatsRef.current = groupChats;

	const groupChatsExpandedRef = useRef(groupChatsExpanded);
	groupChatsExpandedRef.current = groupChatsExpanded;

	const groupChatSortAlphabeticalRef = useRef(groupChatSortAlphabetical);
	groupChatSortAlphabeticalRef.current = groupChatSortAlphabetical;

	const activeSessionIdRef = useRef(activeSessionId);
	activeSessionIdRef.current = activeSessionId;

	const showUnreadAgentsOnlyRef = useRef(showUnreadAgentsOnly);
	showUnreadAgentsOnlyRef.current = showUnreadAgentsOnly;

	const ungroupedCollapsedRef = useRef(ungroupedCollapsed);
	ungroupedCollapsedRef.current = ungroupedCollapsed;

	// When App omits nav/starred props, keep refs fresh without re-rendering App.
	// useLayoutEffect: run after SidebarNavSync's layout publish, sync refs before paint.
	useLayoutEffect(() => {
		if (
			sortedSessionsProp !== undefined &&
			navSessionsProp !== undefined &&
			bookmarkNavSizeProp !== undefined &&
			starredItemsProp !== undefined &&
			activateStarredItemProp !== undefined
		) {
			return;
		}

		const syncFromStore = (state: ReturnType<typeof useSidebarNavStore.getState>) => {
			if (sortedSessionsProp === undefined) {
				sortedSessionsRef.current = state.sortedSessions;
			}
			if (navSessionsProp === undefined) {
				navSessionsRef.current = state.navSessions;
			}
			if (bookmarkNavSizeProp === undefined) {
				bookmarkNavSizeRef.current = state.bookmarkNavSize;
			}
			if (starredItemsProp === undefined) {
				starredItemsRef.current = state.starredItems;
			}
			if (activateStarredItemProp === undefined) {
				activateStarredItemRef.current = state.activateStarredItem;
			}
		};

		// Subscribe alone misses the projection SidebarNavSync already published
		// in layout (subscribe only fires on later writes). Sync once immediately.
		syncFromStore(useSidebarNavStore.getState());
		return useSidebarNavStore.subscribe(syncFromStore);
	}, [
		sortedSessionsProp,
		navSessionsProp,
		bookmarkNavSizeProp,
		starredItemsProp,
		activateStarredItemProp,
	]);

	/**
	 * Walk the sections published by the Left Bar in draw order. Collapsed
	 * sections retain their rows so the arrows can open them. Use the store's
	 * legacy order before a Left Bar publishes its layout or for explicit fixtures:
	 * there, rows the unread-agents filter hides are left out, each section asking
	 * the predicate its render path asks.
	 */
	const buildVirtualOrder = useCallback((): VirtualEntry[] => {
		const order: VirtualEntry[] = [];
		const sessions = navSessionsRef.current;
		const { navigationSections, navIndexMap } = useSidebarNavStore.getState();
		if (navigationSections && navSessionsProp === undefined) {
			const starredByKey = new Map(starredItemsRef.current.map((item) => [item.key, item]));
			for (const layout of navigationSections) {
				const section = layout.id;
				for (const row of layout.rows) {
					if (row.type === 'session') {
						const navIndex = navIndexMap.get(row.navKey);
						if (navIndex === undefined || sessions[navIndex]?.id !== row.id) continue;
						order.push({ type: 'session', section, navIndex, session: sessions[navIndex], layout });
					} else if (row.type === 'starred') {
						const item = starredByKey.get(row.starredKey);
						if (item) order.push({ type: 'starred', section, item, layout });
					} else {
						order.push({ type: 'groupChat', section, id: row.id, layout });
					}
				}
				// Visit the agent rows first so entering a populated station can
				// still open it and land on the edge agent.
				for (const id of layout.controlIds ?? []) {
					order.push({ type: 'control', section, id, layout });
				}
			}
			return order;
		}

		const bmNavSize = bookmarkNavSizeRef.current;
		const unreadOnly = showUnreadAgentsOnlyRef.current;
		const includeStarred = starredSectionPassesUnreadFilter({
			showUnreadAgentsOnly: unreadOnly,
			showStarredInUnreadFilter: useSettingsStore.getState().showStarredInUnreadFilter,
		});

		if (includeStarred) {
			for (const item of starredItemsRef.current) {
				order.push({ type: 'starred', section: 'starred', item });
			}
		}

		const isRowDrawn = unreadOnly ? createUnreadRowTest(activeSessionIdRef.current) : null;
		sessions.forEach((session, navIndex) => {
			// The filter hides the whole Bookmarks section, as SessionList does.
			if (isRowDrawn && (navIndex < bmNavSize || !isRowDrawn(session))) return;
			let section: string;
			if (navIndex < bmNavSize) section = 'bookmarks';
			else if (session.groupId) section = `group:${session.groupId}`;
			else section = 'ungrouped';
			order.push({ type: 'session', section, navIndex, session });
		});

		const chats = drawnGroupChats(
			groupChatsRef.current,
			groupChatSortAlphabeticalRef.current,
			unreadOnly
		);
		for (const chat of chats) {
			order.push({ type: 'groupChat', section: 'groupChats', id: chat.id });
		}

		return order;
	}, [navSessionsProp]);

	const groupCollapsed = useCallback((groupId: string | undefined) => {
		if (groupId && stationRemoteOfGroup(groupId)) return stationGroupCollapsed(groupId);
		return groupsRef.current.find((group) => group.id === groupId)?.collapsed;
	}, []);

	const setGroupCollapsed = useCallback(
		(groupId: string | undefined, collapsed: boolean) => {
			if (groupId && stationRemoteOfGroup(groupId))
				return setStationGroupCollapsed(groupId, collapsed);
			setGroups((prev) => prev.map((g) => (g.id === groupId ? { ...g, collapsed } : g)));
			return true;
		},
		[setGroups]
	);

	/** Is this entry currently visible (its section expanded)? */
	const isEntryVisible = useCallback(
		(entry: VirtualEntry): boolean => {
			if (entry.type === 'control') return true;
			if (entry.layout) return !entry.layout.collapsed;
			switch (entry.type) {
				case 'starred':
					return !isPinnedSectionCollapsed(starredSectionCollapsedRef.current, isStudioNow());
				case 'groupChat':
					return groupChatsExpandedRef.current;
				case 'session': {
					if (entry.section === 'bookmarks') {
						return !isPinnedSectionCollapsed(bookmarksCollapsedRef.current, isStudioNow());
					}
					if (entry.section.startsWith('group:')) {
						return !groupCollapsed(entry.session.groupId);
					}
					// Ungrouped is a collapsible section like any other. It used to return
					// an unconditional `true`, so with the section collapsed the cursor
					// walked onto rows the sidebar was not drawing (SessionList only
					// renders them when `!ungroupedCollapsed`) and the highlight vanished.
					return !ungroupedCollapsedRef.current;
				}
			}
		},
		[groupCollapsed]
	);

	/** Expand the (collapsed) section an entry belongs to, so the cursor can land on it. */
	const expandSectionFor = useCallback(
		(entry: VirtualEntry): boolean => {
			if (entry.layout?.setCollapsed) return entry.layout.setCollapsed(false);
			switch (entry.type) {
				case 'starred':
					if (starredSectionCollapsedRef.current) setStarredSectionCollapsed(false);
					break;
				case 'groupChat':
					if (!groupChatsExpandedRef.current) setGroupChatsExpanded(true);
					break;
				case 'session': {
					if (entry.section === 'bookmarks') {
						if (bookmarksCollapsedRef.current) setBookmarksCollapsed(false);
					} else if (entry.section.startsWith('group:')) {
						return setGroupCollapsed(entry.session.groupId, false);
					} else {
						// Arrows OPEN what they cross into. Skipping on the collapse flag
						// would make the arrows SKIP the section - which is Cmd+[ / Cmd+]
						// behaviour on the wrong key. The two paths diverge here on
						// purpose. See sidebarNavContract.test.ts.
						if (ungroupedCollapsedRef.current) setUngroupedCollapsed(false);
					}
					break;
				}
			}
			return true;
		},
		[
			setStarredSectionCollapsed,
			setGroupChatsExpanded,
			setBookmarksCollapsed,
			setGroupCollapsed,
			setUngroupedCollapsed,
		]
	);

	/** Move the keyboard cursor onto a virtual entry (highlight only - no activation). */
	const selectEntry = useCallback(
		(entry: VirtualEntry, previousControl?: VirtualControlEntry): void => {
			if (entry.type === 'control') {
				setSelectedSidebarIndex(-1);
				setSidebarExtraSelection(null);
				document.getElementById(entry.id)?.focus();
				return;
			}
			// Rows use the sidebar's virtual cursor. Move DOM focus off a header
			// before selecting one, without scrolling away from the destination.
			if (previousControl) {
				document.activeElement
					?.closest<HTMLElement>('[data-panel="left"]')
					?.focus({ preventScroll: true });
			}
			// Arrow navigation is the case the reveal exists for: the user moved the
			// cursor and may have moved it off screen. A click never comes through
			// here, which is what keeps a click from re-aiming the list.
			requestSidebarReveal();
			if (entry.type === 'session') {
				setSidebarExtraSelection(null);
				setSelectedSidebarIndex(entry.navIndex);
			} else if (entry.type === 'starred') {
				setSelectedSidebarIndex(-1);
				setSidebarExtraSelection({ kind: 'starred', key: entry.item.key });
			} else {
				setSelectedSidebarIndex(-1);
				setSidebarExtraSelection({ kind: 'groupChat', id: entry.id });
			}
		},
		[setSelectedSidebarIndex, setSidebarExtraSelection]
	);

	/** Locate the cursor's current position in the virtual order. */
	const findCurrentPos = useCallback((order: VirtualEntry[]): number => {
		const extra = sidebarExtraSelectionRef.current;
		if (extra) {
			return order.findIndex((e) =>
				extra.kind === 'starred'
					? e.type === 'starred' && e.item.key === extra.key
					: e.type === 'groupChat' && e.id === extra.id
			);
		}
		const idx = selectedSidebarIndexRef.current;
		return order.findIndex((e) => e.type === 'session' && e.navIndex === idx);
	}, []);

	/**
	 * Handle sidebar navigation with arrow keys.
	 * Supports collapse/expand of groups, bookmarks, starred, and group-chat sections.
	 * Returns true if the event was handled.
	 */
	const handleSidebarNavigation = useCallback(
		(e: KeyboardEvent): boolean => {
			const focus = activeFocusRef.current;

			// Only handle when sidebar has focus
			if (focus !== 'sidebar' || e.defaultPrevented) return false;

			// Skip if event originated from an input element (text areas, inputs)
			if (isTextInputTarget(e.target)) {
				return false;
			}

			// Sidebar navigation owns BARE arrow keys only. A modified arrow is an app
			// shortcut (Opt+Cmd+Left/Right panel toggles, Opt+Cmd+Down next-unread,
			// Opt+Cmd+Up focus-active-tab) and has to reach the shortcut chain, which
			// runs after this handler. Claiming every ArrowDown/ArrowUp made those
			// combos dead whenever the Left Bar held focus.
			if (e.metaKey || e.ctrlKey || e.altKey) return false;

			// Only handle arrow keys and space
			if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' '].includes(e.key)) {
				return false;
			}

			e.preventDefault();

			const order = buildVirtualOrder();
			if (order.length === 0) return true;

			const control = focusedSidebarControl(order);
			let currentPos = control ? order.indexOf(control) : findCurrentPos(order);
			// Cursor not found (e.g. just focused the sidebar) - seed it on the first
			// visible entry so the first keypress has a defined starting point.
			if (currentPos === -1) {
				const firstVisible = order.findIndex(isEntryVisible);
				currentPos = firstVisible === -1 ? 0 : firstVisible;
				if (order[currentPos].type === 'control' && e.key === 'ArrowDown') {
					selectEntry(order[currentPos]);
					return true;
				}
			}
			const currentEntry = order[currentPos];

			if (control) {
				const button = document.getElementById(control.id);
				if (e.key === ' ') {
					if (!e.repeat) button?.click();
					return true;
				}
				if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
					const collapsed = e.key === 'ArrowLeft';
					if (button?.hasAttribute('aria-expanded') && control.layout.collapsed !== collapsed) {
						control.layout.setCollapsed?.(collapsed);
					}
					return true;
				}
			}

			// ArrowLeft: collapse the current entry's section.
			if (e.key === 'ArrowLeft') {
				if (currentEntry.type === 'starred') {
					if (!isStudioNow() && !starredSectionCollapsedRef.current) {
						setStarredSectionCollapsed(true);
					}
				} else if (currentEntry.type === 'groupChat') {
					if (groupChatsExpandedRef.current) setGroupChatsExpanded(false);
				} else if (currentEntry.type === 'session' && currentEntry.section === 'bookmarks') {
					if (!isStudioNow() && !bookmarksCollapsedRef.current) {
						setBookmarksCollapsed(true);
					}
				} else if (currentEntry.layout?.headerControlId) {
					const { layout, section } = currentEntry;
					layout.setCollapsed?.(true);
					selectEntry({ type: 'control', id: layout.headerControlId!, section, layout });
				} else if (currentEntry.type === 'session' && currentEntry.section.startsWith('group:')) {
					const groupId = currentEntry.session.groupId;
					if (isEntryVisible(currentEntry)) {
						if (currentEntry.layout?.setCollapsed) currentEntry.layout.setCollapsed(true);
						else setGroupCollapsed(groupId, true);
					}
				}
				return true;
			}

			// ArrowRight: expand the current entry's section if collapsed.
			if (e.key === 'ArrowRight') {
				if (currentEntry.type === 'starred') {
					if (isPinnedSectionCollapsed(starredSectionCollapsedRef.current, isStudioNow())) {
						setStarredSectionCollapsed(false);
					}
				} else if (currentEntry.type === 'groupChat') {
					if (!groupChatsExpandedRef.current) setGroupChatsExpanded(true);
				} else if (currentEntry.section === 'bookmarks') {
					if (isPinnedSectionCollapsed(bookmarksCollapsedRef.current, isStudioNow())) {
						setBookmarksCollapsed(false);
					}
				} else if (currentEntry.section.startsWith('group:')) {
					if (!isEntryVisible(currentEntry)) expandSectionFor(currentEntry);
				}
				return true;
			}

			// Space: collapse the current group and jump to the nearest visible entry.
			// Only applies inside an (expanded) group, matching the prior behavior.
			if (e.key === ' ') {
				if (currentEntry.type !== 'session' || !currentEntry.section.startsWith('group:')) {
					return true;
				}
				const groupId = currentEntry.session.groupId;
				if (!isEntryVisible(currentEntry)) return true;
				const collapsed = currentEntry.layout?.setCollapsed
					? currentEntry.layout.setCollapsed(true)
					: setGroupCollapsed(groupId, true);
				if (!collapsed) return true;

				// The published layout still includes this group and its nested sections
				// until React renders the collapse.
				const collapsingSections = new Set([currentEntry.section]);
				for (const section of useSidebarNavStore.getState().navigationSections ?? []) {
					if (section.parentSectionId && collapsingSections.has(section.parentSectionId)) {
						collapsingSections.add(section.id);
					}
				}
				const willBeVisible = (entry: VirtualEntry) =>
					entry.type !== 'control' &&
					!collapsingSections.has(entry.section) &&
					isEntryVisible(entry);

				let target: number | undefined;
				for (let i = currentPos + 1; i < order.length; i++) {
					if (willBeVisible(order[i])) {
						target = i;
						break;
					}
				}
				if (target === undefined) {
					for (let i = currentPos - 1; i >= 0; i--) {
						if (willBeVisible(order[i])) {
							target = i;
							break;
						}
					}
				}
				if (target !== undefined) {
					const entry = order[target];
					selectEntry(entry);
					if (entry.type === 'session') setActiveSessionId(entry.session.id);
				}
				return true;
			}

			// ArrowUp / ArrowDown: walk to the next entry, expanding collapsed
			// sections as the cursor crosses into them.
			const total = order.length;
			const step = e.key === 'ArrowDown' ? 1 : -1;
			const currentSection = currentEntry.section;

			for (let i = 1; i <= total; i++) {
				const candIdx = (currentPos + step * i + total * i) % total;
				const cand = order[candIdx];

				if (
					cand.type === 'control' &&
					cand.layout.collapsed &&
					cand.layout.rows.length > 0 &&
					cand.section !== currentSection
				) {
					continue;
				}

				if (isEntryVisible(cand)) {
					selectEntry(cand, control);
					return true;
				}

				// Hidden because its section is collapsed. If it's the SAME collapsed
				// section the cursor already sits in, keep scanning past it. Otherwise
				// we're crossing into a new collapsed section: expand it and land on its
				// edge entry (first when going down, last when going up).
				if (cand.section === currentSection) continue;

				if (!expandSectionFor(cand)) return true;
				selectEntry(cand, control);
				return true;
			}

			return true;
		},
		[
			buildVirtualOrder,
			findCurrentPos,
			isEntryVisible,
			expandSectionFor,
			selectEntry,
			setStarredSectionCollapsed,
			setGroupChatsExpanded,
			setBookmarksCollapsed,
			setGroupCollapsed,
			setActiveSessionId,
		]
	);

	/**
	 * Handle Tab navigation between panels.
	 * Returns true if the event was handled.
	 */
	const handleTabNavigation = useCallback(
		(e: KeyboardEvent): boolean => {
			if (e.key !== 'Tab') return false;

			// Skip global Tab handling when input is focused - let input handler handle it
			if (document.activeElement === inputRef.current) {
				return false;
			}

			e.preventDefault();
			const focus = activeFocusRef.current;

			if (focus === 'sidebar' && !e.shiftKey) {
				// Tab from sidebar goes to main input
				setActiveFocus('main');
				setTimeout(() => inputRef.current?.focus(), 0);
				return true;
			}

			const order: FocusArea[] = ['sidebar', 'main', 'right'];
			const currentIdx = order.indexOf(focus);
			if (e.shiftKey) {
				// Hand back DOM focus too when moving out of a focused header
				// control. The Right Bar manages its own focus on entry.
				if (focus === 'sidebar') {
					const control = focusedSidebarControl(buildVirtualOrder());
					if (control) document.getElementById(control.id)?.blur();
				}
				const next = currentIdx === 0 ? order.length - 1 : currentIdx - 1;
				setActiveFocus(order[next]);
			} else {
				const next = currentIdx === order.length - 1 ? 0 : currentIdx + 1;
				setActiveFocus(order[next]);
			}
			return true;
		},
		[buildVirtualOrder, setActiveFocus, inputRef]
	);

	/**
	 * Handle Enter to load the selected sidebar entry.
	 * Returns true if the event was handled.
	 * Only triggers on plain Enter (no modifiers) to avoid interfering with Cmd+Enter.
	 */
	const handleEnterToActivate = useCallback(
		(e: KeyboardEvent): boolean => {
			const focus = activeFocusRef.current;
			// Only handle plain Enter, not Cmd+Enter or other modifier combinations
			if (
				focus !== 'sidebar' ||
				e.defaultPrevented ||
				e.key !== 'Enter' ||
				e.metaKey ||
				e.ctrlKey ||
				e.altKey
			)
				return false;

			// Skip if event originated from an input element (text areas, inputs)
			if (isTextInputTarget(e.target)) {
				return false;
			}

			e.preventDefault();

			const order = buildVirtualOrder();
			const control = focusedSidebarControl(order);
			if (control) {
				if (!e.repeat) document.getElementById(control.id)?.click();
				return true;
			}

			// Extra-section cursor: activate the starred row or group chat directly.
			const extra = sidebarExtraSelectionRef.current;
			if (extra) {
				if (extra.kind === 'starred') {
					const item = starredItemsRef.current.find((s) => s.key === extra.key);
					if (item) void activateStarredItemRef.current(item);
				} else {
					handleOpenGroupChat(extra.id);
				}
				return true;
			}

			const current = order[findCurrentPos(order)];
			if (current?.type === 'session' && isEntryVisible(current)) {
				setActiveSessionId(current.session.id);
				if (isStudioNow()) jumpToOpenRequest(current.session.id);
			}
			return true;
		},
		[buildVirtualOrder, findCurrentPos, isEntryVisible, setActiveSessionId, handleOpenGroupChat]
	);

	/**
	 * Handle Escape in main area to blur the composer and focus its transcript:
	 * the AI composer hands focus to the terminal output, the group chat
	 * composer to the room's messages. Returns true if the event was handled.
	 * Mid-composition Escape is ignored so the IME can cancel a candidate.
	 */
	const handleEscapeInMain = useCallback(
		(e: KeyboardEvent): boolean => {
			const focus = activeFocusRef.current;
			if (focus !== 'main' || e.key !== 'Escape' || e.defaultPrevented || isImeComposing(e))
				return false;

			if (document.activeElement === inputRef.current) {
				e.preventDefault();
				inputRef.current?.blur();
				terminalOutputRef.current?.focus();
				return true;
			}

			const roomInput = groupChatInputRef?.current;
			if (roomInput && document.activeElement === roomInput) {
				e.preventDefault();
				roomInput.blur();
				groupChatMessagesRef?.current?.focus();
				return true;
			}

			return false;
		},
		[inputRef, terminalOutputRef, groupChatInputRef, groupChatMessagesRef]
	);

	// Sync selectedSidebarIndex with activeSessionId
	// IMPORTANT: Only sync when activeSessionId changes, NOT when navSessions changes
	// This allows keyboard navigation to move the selector independently of the active session
	// The sync happens when user clicks a session or presses Enter to activate
	// Uses navSessions so the index matches the visual navigation order (bookmarks first).
	//
	// Bail when the Starred/Group-Chat cursor is live: activating a starred row sets
	// its PARENT agent active, which would otherwise drag the agent cursor onto the
	// parent and clear the starred highlight the cycle just set. The public
	// setActiveSessionId (clicks/external jumps) clears the extra cursor itself, so
	// by the time this runs for a genuine agent activation it is already null.
	//
	// Sticky: if the current index already points to an occurrence of the active
	// session, keep it. A bookmarked agent appears twice in navSessions (bookmark
	// row + group/ungrouped row); the cycle/arrow nav may have intentionally landed
	// on the lower one. findIndex would always snap back to the first (bookmark)
	// occurrence, making the panel jump up - so only re-resolve when the current
	// index is stale.
	//
	// The unread filter also re-syncs: it opens collapsed worktrees (shifting the
	// indices) and hides Bookmarks, so the cursor has to move to the active agent's
	// row below that section. Read through refs: SidebarNavSync publishes the new
	// list after this render captured `navSessions`.
	useEffect(() => {
		if (sidebarExtraSelectionRef.current) return;
		// SidebarNavSync publishes the new order in a layout effect. The render
		// snapshot can still be empty when restoring the initial selection.
		const committedRows = navSessionsProp ?? useSidebarNavStore.getState().navSessions;
		const firstDrawn = showUnreadAgentsOnly ? bookmarkNavSizeRef.current : 0;
		const cur = selectedSidebarIndexRef.current;
		if (cur >= firstDrawn && committedRows[cur]?.id === activeSessionId) return;
		const currentIndex = committedRows.findIndex(
			(s, i) => i >= firstDrawn && s.id === activeSessionId
		);
		if (currentIndex !== -1) {
			setSelectedSidebarIndex(currentIndex);
		}
	}, [activeSessionId, showUnreadAgentsOnly]); // Intentionally excluding navSessions - see comment above

	return {
		handleSidebarNavigation,
		handleTabNavigation,
		handleEnterToActivate,
		handleEscapeInMain,
	};
}
