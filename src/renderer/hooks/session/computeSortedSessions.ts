import type { Session, Group } from '../../types';
import { compareNamesIgnoringEmojis } from '../../../shared/emojiUtils';
import type { AttentionContext } from '../../utils/sessionAttention';
import {
	passesHiddenGroupFilter,
	passesUnreadFilter,
	resolveHiddenGroupIds,
} from '../../utils/sidebarMembership';
import { sidebarWorktreesExpanded, type SidebarRow } from '../../utils/sidebarRowOrder';
import { orderLeftBarGroups } from '../../utils/leftBarOrder';
import {
	groupConversationsByProject,
	isArchivedConversation,
	isStudioProjectThread,
	isUntouchedThread,
} from '../../utils/studioThreads';

/**
 * Inputs for {@link computeSortedSessions}. Pure - safe to call from a Zustand
 * sync host or tests without React.
 */
export interface ComputeSortedSessionsInput {
	headlessCounts?: AttentionContext['headlessCounts'];
	sessions: Session[];
	groups: Group[];
	bookmarksCollapsed: boolean;
	showUnreadAgentsOnly?: boolean;
	activeSessionId?: string | null;
	/** Session ids auto-running an Auto Run batch (the AUTO badge). */
	activeBatchSessionIds?: string[];
	/** Session ids stuck auto-retrying an Agent Resilience outage. */
	stuckOutageSessionIds?: string[];
	/** The Left Bar's "Show Hidden" toggle. Hidden groups are not on screen, so
	 *  their agents are not jump targets either. */
	showHiddenGroups?: boolean;
	/** Stations already show their members in one section, including bookmarked agents. */
	stationGroups?: ReadonlyMap<string, unknown>;
	/** Studio mode enabled: standalone conversations group by project above Agents. */
	studio?: boolean;
	/** Studio's Left Bar draws a pinned row under Pinned only, not in its group as well. */
	pinnedOnce?: boolean;
	/** Saved Studio project folders (ordered alongside active thread groups). */
	studioProjectFolders?: string[];
	/** Collapsed Studio project group keys (collapsed threads are skipped by nav). */
	studioCollapsedProjects?: Record<string, boolean>;
	/** The rows Studio draws, under the keys they have where they live. */
	drawnRows?: readonly SidebarRow[] | null;
}

/**
 * Sorted / nav / jump-badge projections for the Left Bar.
 * Same shape as the former `useSortedSessions` return value.
 */
export interface SortedSessionsProjection {
	sortedSessions: Session[];
	visibleSessions: Session[];
	navSessions: Session[];
	bookmarkNavSize: number;
	navIndexMap: Map<string, number>;
}

/**
 * Compute Left Bar session order projections.
 *
 * 1. sortedSessions - group then alpha (ignoring leading emojis), with worktrees
 * 2. visibleSessions - Opt+Cmd+NUMBER jump targets
 * 3. navSessions / navIndexMap - arrow-key visual order (bookmarks + group + ungrouped)
 */
export function computeSortedSessions(input: ComputeSortedSessionsInput): SortedSessionsProjection {
	const {
		sessions: rawSessions,
		groups,
		bookmarksCollapsed,
		showUnreadAgentsOnly = false,
		activeSessionId,
		activeBatchSessionIds,
		stuckOutageSessionIds,
		showHiddenGroups,
		stationGroups,
		studio,
		pinnedOnce,
		studioProjectFolders,
		studioCollapsedProjects,
		drawnRows,
	} = input;
	// Quick Chat is rendered as its own pinned scratchpad outside the regular
	// agent list, so exclude it from jump-number slots and sidebar arrow navigation.
	const sessions = rawSessions.filter((s) => !s.isQuickChat);
	const attentionCtx: AttentionContext = {
		headlessCounts: input.headlessCounts,
		batchSessionIds: new Set(activeBatchSessionIds),
		stuckOutageIds: new Set(stuckOutageSessionIds),
	};

	const worktreeChildrenByParent = new Map<string, Session[]>();
	for (const s of sessions) {
		if (s.parentSessionId) {
			const existing = worktreeChildrenByParent.get(s.parentSessionId);
			if (existing) {
				existing.push(s);
			} else {
				worktreeChildrenByParent.set(s.parentSessionId, [s]);
			}
		}
	}
	for (const [, children] of worktreeChildrenByParent) {
		children.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
	}

	const sortedSessions: Session[] = [];
	const addSessionWithWorktrees = (session: Session) => {
		if (session.parentSessionId) return;
		sortedSessions.push(session);
		if (session.worktreesExpanded !== false) {
			const children = worktreeChildrenByParent.get(session.id);
			if (children) {
				sortedSessions.push(...children);
			}
		}
	};

	const groupsById = new Map(groups.map((group) => [group.id, group]));
	const { orderedGroups: sortedGroups, childrenByParentId } = orderLeftBarGroups(
		[...groups].sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name)),
		groupsById,
		false,
		stationGroups
	);
	// Station members have exactly one placement. All descendants of the
	// station header participate in the same bookmark and collapse rules.
	const stationGroupIds = new Set(stationGroups?.keys());
	const hiddenByStationCollapse = new Set<string>();
	for (const group of sortedGroups) {
		if (!stationGroupIds.has(group.id)) continue;
		for (const child of childrenByParentId.get(group.id) ?? []) {
			stationGroupIds.add(child.id);
			if (group.collapsed || hiddenByStationCollapse.has(group.id)) {
				hiddenByStationCollapse.add(child.id);
			}
		}
	}
	sortedGroups.forEach((group) => {
		const groupSessions = sessions
			.filter((s) => s.groupId === group.id && !s.parentSessionId && !isArchivedConversation(s))
			.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
		groupSessions.forEach(addSessionWithWorktrees);
	});

	const ungroupedSessions = sessions
		.filter((s) => !s.groupId && !s.parentSessionId)
		.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
	ungroupedSessions.forEach(addSessionWithWorktrees);

	// Both projections below number or step through what is ON SCREEN, so a
	// hidden group's agents are in neither - the same suppression
	// `useSessionCategories` applies to the render path, resolved through the one
	// shared helper so the list and the keyboard cannot disagree about which rows
	// exist. `sortedSessions` above stays COMPLETE: it is the full ordering other
	// callers index into, not a statement about visibility.
	const hiddenGroupIds = resolveHiddenGroupIds(groups, {
		showHiddenGroups: showHiddenGroups ?? false,
		activeGroupId: sessions.find((s) => s.id === activeSessionId)?.groupId ?? null,
	});

	const navSessions: Session[] = [];
	const navIndexMap = new Map<string, number>();
	let idx = 0;

	const addWithWorktrees = (session: Session, keyPrefix: string) => {
		if (session.parentSessionId) return;
		navSessions.push(session);
		navIndexMap.set(`${keyPrefix}:${session.id}`, idx++);
		if (sidebarWorktreesExpanded(session, showUnreadAgentsOnly)) {
			const children = worktreeChildrenByParent.get(session.id);
			if (children) {
				for (const child of children) {
					navSessions.push(child);
					navIndexMap.set(`${keyPrefix}:wt:${child.id}`, idx++);
				}
			}
		}
	};

	const studioThreadGroups = studio
		? groupConversationsByProject(
				sessions.filter(
					(s) =>
						isStudioProjectThread(s) &&
						(s.id === activeSessionId ||
							!isUntouchedThread(s) ||
							worktreeChildrenByParent.has(s.id))
				),
				showUnreadAgentsOnly ? [] : (studioProjectFolders ?? [])
			)
		: [];

	const visibleStudioThreads = studio
		? studioThreadGroups.flatMap((project) =>
				studioCollapsedProjects?.[project.key] ? [] : project.threads
			)
		: [];

	// A bookmark is a second ROW for an agent, not a second membership: the
	// render path drops a hidden group's agents before it builds the bookmark
	// list, so one that stayed here would hold a jump slot and be an arrow-key
	// target with no row on screen.
	const bookmarkedParents = sessions
		.filter(
			(s) =>
				s.bookmarked &&
				!(s.groupId && stationGroupIds.has(s.groupId)) &&
				!s.parentSessionId &&
				!isArchivedConversation(s) &&
				passesHiddenGroupFilter(s, hiddenGroupIds)
		)
		.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
	for (const session of bookmarkedParents) {
		addWithWorktrees(session, 'bookmark');
	}
	const bookmarkNavSize = idx;
	// The unread filter hides Pinned, so its rows are back in their own places.
	const drawnUnderPinned = new Set(
		pinnedOnce && !showUnreadAgentsOnly ? bookmarkedParents.map((s) => s.id) : []
	);

	// Studio project-grouped Threads render above Groups/Agents; follow the same
	// project order and skip collapsed projects so arrow-key nav matches screen order.
	for (const thread of visibleStudioThreads) {
		if (!drawnUnderPinned.has(thread.id)) addWithWorktrees(thread, 'ungrouped');
	}

	for (const group of sortedGroups) {
		if (hiddenGroupIds.has(group.id)) continue;
		const groupSessions = sessions
			.filter((s) => s.groupId === group.id && !s.parentSessionId && !isArchivedConversation(s))
			.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
		for (const session of groupSessions) {
			if (!drawnUnderPinned.has(session.id)) addWithWorktrees(session, `group:${group.id}`);
		}
	}

	const navUngrouped = sessions
		.filter(
			(s) =>
				!s.groupId &&
				!s.parentSessionId &&
				!(studio && isStudioProjectThread(s)) &&
				!isArchivedConversation(s)
		)
		.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
	for (const session of navUngrouped) {
		if (!drawnUnderPinned.has(session.id)) addWithWorktrees(session, 'ungrouped');
	}
	// What waits for a person is drawn above the list, and its worktrees stay below, also when a
	// fold leaves them no place here. They stand on screen, so the cursor needs one. The rail's
	// rows have no key.
	for (const row of drawnRows ?? []) {
		if (row.type !== 'session' || !row.navKey || navIndexMap.has(row.navKey)) continue;
		const session = sessions.find((s) => s.id === row.id);
		if (!session) continue;
		navSessions.push(session);
		navIndexMap.set(row.navKey, idx++);
	}

	const isDrawn = (session: Session): boolean =>
		passesUnreadFilter(session, {
			showUnreadAgentsOnly,
			activeSessionId,
			worktreeChildren: worktreeChildrenByParent.get(session.id),
			headlessCounts: attentionCtx.headlessCounts,
			batchSessionIds: attentionCtx.batchSessionIds,
			stuckOutageIds: attentionCtx.stuckOutageIds,
		});

	const visibleSessions: Session[] = [];
	// The unread filter hides the Bookmarks section, so it takes no jump slots.
	if (!bookmarksCollapsed && !showUnreadAgentsOnly) {
		const bookmarkedSessions = sessions
			.filter(
				(s) =>
					s.bookmarked &&
					!(s.groupId && stationGroupIds.has(s.groupId)) &&
					!s.parentSessionId &&
					!isArchivedConversation(s) &&
					passesHiddenGroupFilter(s, hiddenGroupIds)
			)
			.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
		visibleSessions.push(...bookmarkedSessions);
	}

	if (studio && visibleStudioThreads.length > 0) {
		visibleSessions.push(
			...visibleStudioThreads.filter((s) => isDrawn(s) && !drawnUnderPinned.has(s.id))
		);
	}

	const groupAndUngrouped = sortedSessions.filter((session) => {
		if (session.parentSessionId) return false;
		if (studio && isStudioProjectThread(session)) return false;
		if (isArchivedConversation(session) || drawnUnderPinned.has(session.id)) return false;
		if (!isDrawn(session)) return false;
		if (!session.groupId) return true;
		const group = groupsById.get(session.groupId);
		return (
			group &&
			!group.collapsed &&
			!hiddenGroupIds.has(group.id) &&
			!hiddenByStationCollapse.has(group.id)
		);
	});
	visibleSessions.push(...groupAndUngrouped);

	return {
		sortedSessions,
		visibleSessions,
		navSessions,
		bookmarkNavSize,
		navIndexMap,
	};
}
