import type { Session, Group } from '../../types';
import { compareNamesIgnoringEmojis } from '../../../shared/emojiUtils';
import {
	sessionOrChildrenNeedAttention,
	type AttentionContext,
} from '../../utils/sessionAttention';
import { passesHiddenGroupFilter, resolveHiddenGroupIds } from '../../utils/sidebarMembership';
import {
	groupConversationsByProject,
	isArchivedConversation,
	isConversationSession,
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
	/** Saved Studio project folders (ordered alongside active thread groups). */
	studioProjectFolders?: string[];
	/** Collapsed Studio project group keys (collapsed threads are skipped by nav). */
	studioCollapsedProjects?: Record<string, boolean>;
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
		sessions,
		groups,
		bookmarksCollapsed,
		showUnreadAgentsOnly,
		activeSessionId,
		activeBatchSessionIds,
		stuckOutageSessionIds,
		showHiddenGroups,
		stationGroups,
		studio,
		studioProjectFolders,
		studioCollapsedProjects,
	} = input;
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

	const sortedGroups = [...groups].sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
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

	const groupsById = new Map<string, Group>();
	for (const g of groups) {
		groupsById.set(g.id, g);
	}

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
		if (showUnreadAgentsOnly || session.worktreesExpanded !== false) {
			const children = worktreeChildrenByParent.get(session.id);
			if (children) {
				for (const child of children) {
					navSessions.push(child);
					navIndexMap.set(`${keyPrefix}:wt:${child.id}`, idx++);
				}
			}
		}
	};

	const isStandaloneStudioThread = (s: Session): boolean =>
		!!studio &&
		isConversationSession(s) &&
		!s.groupId &&
		!s.parentSessionId &&
		!worktreeChildrenByParent.has(s.id);

	const studioThreadGroups = studio
		? groupConversationsByProject(
				sessions.filter(isStandaloneStudioThread),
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
				!(s.groupId && stationGroups?.has(s.groupId)) &&
				!s.parentSessionId &&
				!isArchivedConversation(s) &&
				passesHiddenGroupFilter(s, hiddenGroupIds)
		)
		.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
	for (const session of bookmarkedParents) {
		addWithWorktrees(session, 'bookmark');
	}
	const bookmarkNavSize = idx;

	// Studio project-grouped Threads render above Groups/Agents; follow the same
	// project order and skip collapsed projects so arrow-key nav matches screen order.
	for (const thread of visibleStudioThreads) {
		navSessions.push(thread);
		navIndexMap.set(`flat:${thread.id}`, idx++);
	}

	for (const group of sortedGroups) {
		if (hiddenGroupIds.has(group.id)) continue;
		const groupSessions = sessions
			.filter((s) => s.groupId === group.id && !s.parentSessionId && !isArchivedConversation(s))
			.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
		for (const session of groupSessions) {
			addWithWorktrees(session, `group:${group.id}`);
		}
	}

	const navUngrouped = sessions
		.filter(
			(s) =>
				!s.groupId &&
				!s.parentSessionId &&
				!isStandaloneStudioThread(s) &&
				!isArchivedConversation(s)
		)
		.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
	for (const session of navUngrouped) {
		addWithWorktrees(session, 'ungrouped');
	}

	const passesUnreadFilter = (session: Session): boolean => {
		if (!showUnreadAgentsOnly) return true;
		const isActiveOrParentOfActive =
			session.id === activeSessionId ||
			worktreeChildrenByParent.get(session.id)?.some((child) => child.id === activeSessionId) ||
			false;
		if (isActiveOrParentOfActive) return true;
		return sessionOrChildrenNeedAttention(
			session,
			worktreeChildrenByParent.get(session.id),
			attentionCtx
		);
	};

	const visibleSessions: Session[] = [];
	if (!bookmarksCollapsed) {
		const bookmarkedSessions = sessions
			.filter(
				(s) =>
					s.bookmarked &&
					!(s.groupId && stationGroups?.has(s.groupId)) &&
					!s.parentSessionId &&
					!isArchivedConversation(s) &&
					passesUnreadFilter(s) &&
					passesHiddenGroupFilter(s, hiddenGroupIds)
			)
			.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name));
		visibleSessions.push(...bookmarkedSessions);
	}

	if (studio && visibleStudioThreads.length > 0) {
		visibleSessions.push(...visibleStudioThreads.filter(passesUnreadFilter));
	}

	const groupAndUngrouped = sortedSessions.filter((session) => {
		if (session.parentSessionId) return false;
		if (isStandaloneStudioThread(session)) return false;
		if (isArchivedConversation(session)) return false;
		if (!passesUnreadFilter(session)) return false;
		if (!session.groupId) return true;
		const group = groupsById.get(session.groupId);
		return group && !group.collapsed && !hiddenGroupIds.has(group.id);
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
