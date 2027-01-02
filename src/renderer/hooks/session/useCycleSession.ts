import { useHeadlessActivityStore } from '../../stores/headlessActivityStore';
/**
 * cycleSession - Cmd+Shift+[/] agent / group-chat cycling.
 *
 * PERF: All store reads happen at event time via `getState()`. No React
 * subscriptions, so MaestroConsoleInner does not re-render when sessions,
 * groups, or UI layout change. A thin `useCycleSession` wrapper keeps a
 * stable callback identity for the keyboard handler.
 *
 * Cycles through exactly the rows the Left Bar draws. While the Left Bar is
 * expanded it publishes those rows (`sidebarNavStore.visibleRows`, built by
 * `utils/sidebarRowOrder`), so every filter, collapsed folder, nested group, and
 * plugin grouping is already applied. The local builder below is only the
 * fallback for when no row list has been published (collapsed sidebar, or a
 * harness that does not mount SessionList).
 *
 * Reads from: sessionStore, groupChatStore, uiStore, settingsStore
 */

import { useCallback, useRef } from 'react';
import type { Session } from '../../types';
import { useSessionStore } from '../../stores/sessionStore';
import { useGroupChatStore } from '../../stores/groupChatStore';
import { useUIStore } from '../../stores/uiStore';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { isPinnedSectionCollapsed } from '../../utils/pinnedGroup';
import { compareNamesIgnoringEmojis } from './useSortedSessions';
import {
	sessionMatchesFilter,
	starredSectionPassesUnreadFilter,
} from '../../utils/sidebarMembership';
import { orderGroupChatsForDisplay } from '../../utils/groupChatOrdering';
import { requestSidebarReveal } from '../../utils/sidebarReveal';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import type { StarredItem } from './useStarredItems';
import { useSidebarNavStore } from '../../stores/sidebarNavStore';
import { useBatchStore, selectActiveBatchSessionIds } from '../../stores/batchStore';
import { getActiveOutageSessionIds } from '../../stores/retryStore';
import {
	sessionOrChildrenNeedAttention,
	type AttentionContext,
} from '../../utils/sessionAttention';
import { isSessionVisibleInSidebar } from '../../utils/sessionVisibility';
import type { SidebarRow } from '../../utils/sidebarRowOrder';

// ============================================================================
// Dependencies
// ============================================================================

export interface CycleSessionDeps {
	/**
	 * Sorted sessions (sidebar collapsed). Prefer omitting and letting event-time
	 * code read {@link useSidebarNavStore}; tests may pass an explicit list.
	 */
	sortedSessions?: Session[];
	/** Open a group chat (loads messages etc.) */
	handleOpenGroupChat: (groupChatId: string) => void;
	/**
	 * Starred Sessions rows. Prefer omitting for production (sidebarNavStore);
	 * tests may pass fixtures.
	 */
	starredItems?: StarredItem[];
	/** Activate a starred row. Prefer omitting for production (sidebarNavStore). */
	activateStarredItem?: (item: StarredItem) => void | Promise<void>;
	/**
	 * Maps a render-context navKey to its index in navSessions. Prefer omitting
	 * for production (sidebarNavStore).
	 */
	navIndexMap?: Map<string, number>;
	/**
	 * Session ids auto-running an Auto Run batch (the AUTO badge). Prefer omitting
	 * for production (read from batchStore at event time); tests may pass a fixture.
	 */
	batchSessionIds?: ReadonlySet<string>;
	/**
	 * Session ids stuck auto-retrying an outage. Prefer omitting for production
	 * (read from retryStore at event time); tests may pass a fixture.
	 */
	stuckOutageIds?: ReadonlySet<string>;
	/**
	 * Multi-window: optional window-ownership predicate. When provided, cycling
	 * includes only agent rows THIS window owns, so `Cmd+[` / `Cmd+]` never jumps
	 * to an agent surfaced by another window. Group chats are not window-owned
	 * agents (every renderer holds all of them), so they always stay in the cycle.
	 * Null-safe: omitted outside a `WindowProvider` (single-window app / web /
	 * isolation tests), where every agent is included and behaviour is unchanged.
	 * Reuses {@link WindowContextValue.ownsSession} - the single ownership
	 * authority that task 1's IPC gate and task 3's thinking pill also use - rather
	 * than re-deriving ownership.
	 */
	ownsSession?: (sessionId: string) => boolean;
}

export interface UseCycleSessionReturn {
	/** Cycle to next or previous session/group chat in visual order */
	cycleSession: (dir: 'next' | 'prev') => CycleRowJump;
	/** Land on one row of that same order by position. */
	jumpToCycleRow: (position: CycleRowPosition) => CycleRowJump;
}

/** A row of the cycle order: 0-based, or the last row. */
export type CycleRowPosition = number | 'last';

/** What a jump did: how many rows the cycle walks, and whether the position named one. */
export interface CycleRowJump {
	count: number;
	landed: boolean;
	/** The group chat it landed on. One opens only after its record loads, so it may not be in front yet. */
	groupChatId?: string;
}

type VisualOrderItem = SidebarRow;

// ============================================================================
// Event-time implementation (no React)
// ============================================================================

/**
 * The rows the agent cycle walks, where the cursor is among them, and how to
 * land on one. Built at call time from the stores, so Next Agent and "agent
 * three" always count the same list.
 */
interface CycleOrder {
	rows: VisualOrderItem[];
	/** The row in front, or -1 when it is not in the list (filtered out, say). */
	currentIndex: number;
	/** Land on `rows[index]`, exactly as a step onto it does. */
	activate: (index: number) => CycleRowJump;
	/** The sidebar search text narrowing the list, trimmed. */
	filterQuery: string;
	unreadOnly: boolean;
}

/**
 * The agent / group chat / starred rows in visual Left Bar order. Reads all
 * store state at call time.
 */
function buildCycleOrder(deps: CycleSessionDeps): CycleOrder {
	const nav = useSidebarNavStore.getState();
	const sortedSessions = deps.sortedSessions ?? nav.sortedSessions;
	const starredItems = deps.starredItems ?? nav.starredItems;
	const activateStarredItem = deps.activateStarredItem ?? nav.activateStarredItem;
	const navIndexMap = deps.navIndexMap ?? nav.navIndexMap;
	const { handleOpenGroupChat, ownsSession } = deps;

	const {
		sessions,
		groups,
		activeSessionId,
		cyclePosition,
		setActiveSessionIdInternal,
		setCyclePosition,
	} = useSessionStore.getState();
	const { groupChats, activeGroupChatId, setActiveGroupChatId } = useGroupChatStore.getState();
	const {
		leftSidebarOpen,
		showUnreadAgentsOnly,
		showArchivedGroupChats,
		// The sidebar's search box. It moved into uiStore precisely so the cycle
		// can see it: while it was useState inside the rendering component, the
		// cycle had no way to know a filter was narrowing the list and walked
		// agents the Left Bar was not drawing.
		sessionFilter,
		sidebarExtraSelection,
		setSidebarExtraSelection,
		setSelectedSidebarIndex,
	} = useUIStore.getState();
	const settings = useSettingsStore.getState();
	const {
		ungroupedCollapsed,
		groupChatsExpanded,
		showStarredInUnreadFilter,
		groupChatSortAlphabetical,
		encoreFeatures,
	} = settings;
	// Studio's Pinned group has no collapse, so the cycle walks its starred and
	// bookmark rows whatever the Classic collapse flags say.
	const studio = selectStudioEnabled(settings);
	const starredSessionsCollapsed = isPinnedSectionCollapsed(
		settings.starredSessionsCollapsed,
		studio
	);
	const bookmarksCollapsed = isPinnedSectionCollapsed(
		useUIStore.getState().bookmarksCollapsed,
		studio
	);

	// Agents the Left Bar does not render. Pianola stays in the session store
	// after its Encore flag is switched off (so re-enabling restores the same
	// agent) and SessionList simply stops drawing its pinned row - without this
	// the cycle would still walk onto it, and onto any starred row it owns.
	const hiddenSessionIds = new Set(
		sessions
			.filter((s) => !isSessionVisibleInSidebar(s, { pianolaEnabled: encoreFeatures?.pianola }))
			.map((s) => s.id)
	);

	// Build the visual order of items as they appear in the sidebar.
	// This matches the actual rendering order in SessionList.tsx:
	// 1. Starred Sessions section (if shown + expanded) - sorted by display name
	// 2. Bookmarks section (if open) - sorted alphabetically
	// 3. Groups (sorted alphabetically) - each with sessions sorted alphabetically
	// 4. Ungrouped sessions - sorted alphabetically
	// 5. Group Chats section (if expanded) - sorted alphabetically
	//
	// A bookmarked session visually appears in BOTH the bookmarks section AND its
	// regular location (group or ungrouped). The same session can appear twice in
	// the visual order. We track the current position with cyclePosition to
	// allow cycling through duplicate occurrences correctly.
	//
	// Starred rows are similar: a starred row's `id` is its parent agent's session
	// id, so the same agent can appear in the starred section AND its regular
	// location. cyclePosition keeps the two occurrences distinct.

	const visualOrder: VisualOrderItem[] = [];

	// The rows the Left Bar or compact rail is drawing right now. When present they ARE
	// the visual order: the filters below were already applied by the render path,
	// and re-deriving them here is how the cycle used to drift from the list.
	const publishedRows = nav.visibleRows;

	// Helper to get worktree children for a session.
	// Sort by `name` to match the agent name shown in the Left Bar (SessionItem
	// renders `session.name` as the primary label; `worktreeBranch` is only a subtitle).
	// Sorting by branch name would make Cmd+Shift+[/] cycling bounce around relative
	// to the visible alphabetical order.
	const getWorktreeChildren = (parentId: string) =>
		sessions
			.filter((s) => s.parentSessionId === parentId)
			.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));

	// Helper to add session with its worktree children to visual order.
	// keyPrefix selects the navIndexMap namespace for this occurrence
	// ('bookmark' | `group:${groupId}` | 'ungrouped'), matching the keys built
	// in useSortedSessions.
	const addSessionWithWorktrees = (session: Session, keyPrefix: string) => {
		// Skip worktree children - they're added with their parent
		if (session.parentSessionId) return;

		visualOrder.push({
			type: 'session' as const,
			id: session.id,
			navKey: `${keyPrefix}:${session.id}`,
		});

		// Add worktree children if expanded
		if (session.worktreesExpanded !== false) {
			const children = getWorktreeChildren(session.id);
			visualOrder.push(
				...children.map((s) => ({
					type: 'session' as const,
					id: s.id,
					navKey: `${keyPrefix}:wt:${s.id}`,
				}))
			);
		}
	};

	if (publishedRows) {
		visualOrder.push(...publishedRows);
	} else if (leftSidebarOpen) {
		// Starred Sessions section (if shown, expanded, and non-empty). The
		// shared predicate decides whether it survives the unread-agents filter,
		// as it does for SessionList. starredItems is already sorted by
		// display name to match the rendered order.
		if (
			!starredSessionsCollapsed &&
			starredSectionPassesUnreadFilter({ showUnreadAgentsOnly, showStarredInUnreadFilter }) &&
			starredItems.length > 0
		) {
			visualOrder.push(
				...starredItems.map((item) => ({
					type: 'starred' as const,
					id: item.parentSessionId,
					starredKey: item.key,
				}))
			);
		}

		// Bookmarks section (if expanded and has bookmarked sessions)
		if (!bookmarksCollapsed) {
			const bookmarkedSessions = sessions
				.filter((s) => s.bookmarked && !s.parentSessionId)
				.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
			bookmarkedSessions.forEach((s) => addSessionWithWorktrees(s, 'bookmark'));
		}

		// Groups (sorted alphabetically), with each group's sessions
		const sortedGroups = [...groups].sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
		for (const group of sortedGroups) {
			if (!group.collapsed) {
				const groupSessions = sessions
					.filter((s) => s.groupId === group.id && !s.parentSessionId)
					.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
				groupSessions.forEach((s) => addSessionWithWorktrees(s, `group:${group.id}`));
			}
		}

		// Ungrouped sessions (sorted alphabetically) - only if not collapsed
		if (!ungroupedCollapsed) {
			const ungroupedSessions = sessions
				.filter((s) => !s.groupId && !s.parentSessionId)
				.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
			ungroupedSessions.forEach((s) => addSessionWithWorktrees(s, 'ungrouped'));
		}

		// Group Chats section (if expanded and has non-archived group chats).
		// Ordered through the SHARED helper, honoring the user's sort toggle: the
		// sidebar and the arrow keys both read it, so hard-sorting alphabetically
		// here made the cycle walk a different order than the list being drawn.
		// The helper drops archived chats itself.
		// orderGroupChatsForDisplay drops archived chats itself unless told not
		// to, so pass the sidebar's toggle rather than pre-filtering here.
		const activeGroupChats = groupChats;
		if (groupChatsExpanded && activeGroupChats.length > 0) {
			const sortedGroupChats = orderGroupChatsForDisplay(
				activeGroupChats,
				groupChatSortAlphabetical,
				{ includeArchived: showArchivedGroupChats }
			);
			visualOrder.push(
				...sortedGroupChats.map((gc) => ({
					type: 'groupChat' as const,
					id: gc.id,
				}))
			);
		}
	} else {
		// Sidebar collapsed: cycle through all sessions in their sorted order.
		// No expanded list is rendered, so the navKey is unused here (left empty
		// - it won't resolve in navIndexMap and activation skips the highlight set).
		visualOrder.push(
			...sortedSessions.map((s) => ({
				type: 'session' as const,
				id: s.id,
				navKey: '',
			}))
		);
	}

	// When the unread filter is active, restrict cycling to agents that need
	// attention (unread / busy / error / auto-running / stuck), plus the currently
	// active agent so you don't get lost.
	if (!publishedRows && showUnreadAgentsOnly) {
		const attentionCtx: AttentionContext = {
			headlessCounts: useHeadlessActivityStore.getState().counts,
			batchSessionIds:
				deps.batchSessionIds ?? new Set(selectActiveBatchSessionIds(useBatchStore.getState())),
			stuckOutageIds: deps.stuckOutageIds ?? getActiveOutageSessionIds(),
		};
		const currentActiveId = activeGroupChatId || activeSessionId;
		const filteredOrder = visualOrder.filter((item) => {
			// Always keep the currently active item
			if (item.id === currentActiveId) return true;
			// Group chats pass through (they have their own unread badges)
			if (item.type === 'groupChat') return true;
			// Starred rows are only in the order when the user keeps them under this filter
			if (item.type === 'starred') return true;
			// Defer to the shared predicate (unread / busy / error / auto-running /
			// stuck), including worktree children, so cycling matches the rendered list.
			const session = sessions.find((s) => s.id === item.id);
			if (!session) return false;
			const children = sessions.filter((s) => s.parentSessionId === session.id);
			return sessionOrChildrenNeedAttention(session, children, attentionCtx);
		});
		visualOrder.length = 0;
		visualOrder.push(...filteredOrder);
	}

	// Restrict to what the sidebar's search box is actually showing, using the
	// SAME predicate the render path uses (utils/sidebarMembership) so the two
	// cannot disagree about membership. Group chats are not filtered by it.
	const cycleQuery = sessionFilter.trim();
	if (!publishedRows && cycleQuery) {
		const matching = visualOrder.filter((item) => {
			if (item.type === 'groupChat') return true;
			const session = sessions.find((s) => s.id === item.id);
			if (!session) return false;
			return sessionMatchesFilter(
				session,
				cycleQuery,
				sessions.filter((s) => s.parentSessionId === session.id)
			);
		});
		visualOrder.length = 0;
		visualOrder.push(...matching);
	}

	// Drop rows for agents the Left Bar hides (see hiddenSessionIds). Applied to
	// the finished visual order so it covers agent rows, their worktree children,
	// starred rows owned by a hidden agent, and the collapsed-sidebar branch
	// alike. Group chats are not agents, so they always stay.
	if (hiddenSessionIds.size > 0) {
		const visibleOrder = visualOrder.filter(
			(item) => item.type === 'groupChat' || !hiddenSessionIds.has(item.id)
		);
		visualOrder.length = 0;
		visualOrder.push(...visibleOrder);
	}

	// Multi-window: drop agent rows this window does not own so Cmd+[/] cycles
	// only within the window's own tab strip, never jumping to an agent another
	// window surfaces. Group chats are not window-owned agents (each renderer
	// holds all of them), so they stay in the cycle. Null-safe: outside a
	// WindowProvider `ownsSession` is undefined and every row is kept, preserving
	// single-window/web/test behaviour. Pure synchronous array work composed with
	// the unread filter above - cycling stays deterministic (keyboard reliability).
	if (ownsSession) {
		const scopedOrder = visualOrder.filter(
			(item) => item.type === 'groupChat' || ownsSession(item.id)
		);
		visualOrder.length = 0;
		visualOrder.push(...scopedOrder);
	}

	// Determine what is currently active (session or group chat)
	const currentActiveId = activeGroupChatId || activeSessionId;
	const currentIsGroupChat = activeGroupChatId !== null;

	// Determine current position in visual order.
	// A starred row's parent agent == its id, so activating one sets that
	// agent active (and clobbers cyclePosition via the public setActiveSessionId).
	// When the cursor is parked on a starred row we therefore track position via
	// sidebarExtraSelection rather than cyclePosition/findIndex - otherwise a
	// session occurrence of the same agent would be matched and cycling would get
	// stuck bouncing onto the same starred row.
	let currentIndex: number;
	if (sidebarExtraSelection?.kind === 'starred') {
		currentIndex = visualOrder.findIndex(
			(item) => item.type === 'starred' && item.starredKey === sidebarExtraSelection.key
		);
	} else {
		// If cyclePosition is valid and points to our current item, use it.
		// Otherwise, find the first occurrence of our current item.
		currentIndex = cyclePosition;
		if (
			currentIndex < 0 ||
			currentIndex >= visualOrder.length ||
			visualOrder[currentIndex].id !== currentActiveId ||
			visualOrder[currentIndex].type === 'starred'
		) {
			currentIndex = visualOrder.findIndex(
				(item) =>
					item.id === currentActiveId &&
					(currentIsGroupChat ? item.type === 'groupChat' : item.type === 'session')
			);
		}
	}

	// Dispatch activation for a slot in the visual order. A session sets the
	// active session directly; a group chat loads its messages; a starred row
	// focuses its tab or resumes its closed session (activateStarredItem sets
	// the active session itself).
	const activateVisualItem = (item: VisualOrderItem) => {
		// Cmd+[ / Cmd+] moves the cursor without the user touching the list, so the
		// destination has to be brought into view - a selection the user cannot see
		// reads as the shortcut doing nothing. Requested BEFORE the cursor is set:
		// the consumer defers a frame and re-reads it, so the reveal lands on the
		// destination rather than the row being left.
		requestSidebarReveal();
		if (item.type === 'session') {
			setActiveGroupChatId(null);
			// Landing on a plain agent clears the non-agent cursor so the agent's
			// own active highlight is the sole indicator.
			setSidebarExtraSelection(null);
			// Highlight + auto-scroll the EXACT occurrence we landed on (e.g. a
			// bookmarked agent's group row), not the first navSessions occurrence
			// the sync effect would otherwise pick (its bookmark row up top).
			const navIdx = navIndexMap.get(item.navKey);
			if (navIdx !== undefined) setSelectedSidebarIndex(navIdx);
			setActiveSessionIdInternal(item.id);
		} else if (item.type === 'starred') {
			const starred = starredItems.find((s) => s.key === item.starredKey);
			if (starred) {
				setActiveGroupChatId(null);
				// activateStarredItem sets the PARENT agent active (and resets
				// cyclePosition via the public setter); set the starred cursor AFTER
				// so it survives and visibly marks the row regardless of focus.
				void activateStarredItem(starred);
				setSidebarExtraSelection({ kind: 'starred', key: item.starredKey });
			}
		} else {
			// Group chats have their own active highlight (activeGroupChatId), so the
			// non-agent cursor is cleared when one is opened.
			setSidebarExtraSelection(null);
			handleOpenGroupChat(item.id);
		}
	};

	return {
		rows: visualOrder,
		currentIndex,
		activate: (index) => {
			setCyclePosition(index);
			activateVisualItem(visualOrder[index]);
			return landedOn(visualOrder, index);
		},
		filterQuery: cycleQuery,
		unreadOnly: showUnreadAgentsOnly,
	};
}

/** The answer for a landing on `rows[index]`. */
function landedOn(rows: readonly VisualOrderItem[], index: number): CycleRowJump {
	const row = rows[index];
	return {
		count: rows.length,
		landed: true,
		...(row.type === 'groupChat' ? { groupChatId: row.id } : {}),
	};
}

/**
 * Cycle to the next or previous agent / group chat / starred row in visual
 * Left Bar order. Reads all store state at call time.
 */
export function cycleSession(dir: 'next' | 'prev', deps: CycleSessionDeps): CycleRowJump {
	const order = buildCycleOrder(deps);
	const { rows, currentIndex } = order;

	if (rows.length === 0) {
		// A shortcut that does nothing and explains nothing is indistinguishable
		// from a broken one. When the list is empty BECAUSE OF A FILTER the user
		// can clear, say so; the center flash is the existing affordance for a
		// momentary answer to a keypress, so nothing new is invented here.
		//
		// Stay silent when there is simply nothing to cycle (no agents at all,
		// sidebar closed) - there is no misunderstanding to correct, and a flash
		// on every stray Cmd+] in an empty workspace is noise.
		if (order.filterQuery) {
			notifyCenterFlash({
				message: 'No agents match the filter',
				detail: order.filterQuery,
				color: 'yellow',
			});
		} else if (order.unreadOnly) {
			notifyCenterFlash({ message: 'No unread agents', color: 'yellow' });
		}
		return { count: 0, landed: false };
	}

	if (currentIndex === -1) {
		// Current item not visible, select first visible item
		return order.activate(0);
	}

	// Move to next/prev in visual order
	let nextIndex;
	if (dir === 'next') {
		nextIndex = currentIndex === rows.length - 1 ? 0 : currentIndex + 1;
	} else {
		nextIndex = currentIndex === 0 ? rows.length - 1 : currentIndex - 1;
	}

	return order.activate(nextIndex);
}

/**
 * Land on one row of the cycle order by position ("agent three", "last agent"),
 * so a position and a walk can never disagree about which agent is where. A
 * position past the end lands nowhere and reports how many rows there are.
 */
export function jumpToCycleRow(position: CycleRowPosition, deps: CycleSessionDeps): CycleRowJump {
	const order = buildCycleOrder(deps);
	const count = order.rows.length;
	const index = position === 'last' ? count - 1 : position;
	if (index < 0 || index >= count) return { count, landed: false };
	return index === order.currentIndex ? landedOn(order.rows, index) : order.activate(index);
}

// ============================================================================
// Thin React adapter (stable callback, no store subscriptions)
// ============================================================================

/**
 * Stable `cycleSession` for keyboard handlers. Does not subscribe to stores;
 * deps are read from a ref so the callback identity stays fixed across renders.
 */
export function useCycleSession(deps: CycleSessionDeps): UseCycleSessionReturn {
	const depsRef = useRef(deps);
	depsRef.current = deps;

	const cycle = useCallback((dir: 'next' | 'prev') => cycleSession(dir, depsRef.current), []);
	const jump = useCallback(
		(position: CycleRowPosition) => jumpToCycleRow(position, depsRef.current),
		[]
	);

	return { cycleSession: cycle, jumpToCycleRow: jump };
}
