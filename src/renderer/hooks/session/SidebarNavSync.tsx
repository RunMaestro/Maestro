import { useHeadlessActivityStore } from '../../stores/headlessActivityStore';
/**
 * SidebarNavSync - always-mounted host that owns Left Bar sort/nav/starred
 * subscriptions and writes {@link useSidebarNavStore}.
 *
 * Memoized with no props so MaestroConsoleInner re-renders do not re-run this
 * body; only its own store subscriptions wake it.
 */

import { memo, useCallback, useLayoutEffect, useMemo } from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import { useSessionStore } from '../../stores/sessionStore';
import { useUIStore } from '../../stores/uiStore';
import { useSidebarNavStore } from '../../stores/sidebarNavStore';
import { sidebarSessionEquality } from '../../stores/sessionEquality';
import { computeSortedSessions } from './computeSortedSessions';
import { useStarredItems } from './useStarredItems';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { scopeSessionsToOwningWindow } from '../../utils/windowTargets';
import { filterSessionsVisibleInSidebar } from '../../utils/sessionVisibility';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useStudioThreadsStore } from '../../stores/studioThreadsStore';
import { isPinnedSectionCollapsed } from '../../utils/pinnedGroup';
import { useShallow } from 'zustand/react/shallow';
import { useBatchStore, selectActiveBatchSessionIds } from '../../stores/batchStore';
import { useActiveOutageSessionSignature } from '../../stores/retryStore';
import { useStationSidebar } from '../federation/useStationSidebar';

function SidebarNavSyncInner() {
	const windowCtx = useWindowContextOptional();
	const ownsSession = windowCtx?.ownsSession;

	const sessions = useStoreWithEqualityFn(
		useSessionStore,
		(s) => s.sessions,
		sidebarSessionEquality
	);
	const groups = useSessionStore((s) => s.groups);
	const activeSessionId = useSessionStore((s) => s.activeSessionId);
	// Studio's Pinned group never collapses, so there its bookmark rows stay jump
	// targets whatever Classic saved.
	const studio = useSettingsStore(selectStudioEnabled);
	// Secondary windows, plugin groups and the compact rail have no project
	// expanders. A collapse saved in the main list must not hide their targets.
	const drawsProjects = useSidebarNavStore(
		(s) => s.navigationSections?.some((section) => section.id === 'studioThreads') ?? true
	);
	const groupThreads = studio && drawsProjects && (!windowCtx || windowCtx.isMainWindow);
	// A handful of rows, published anew with every change to the list.
	const rowsAbove = useStoreWithEqualityFn(
		useSidebarNavStore,
		(s) => s.navigationSections?.find((section) => section.id === 'attention')?.rows,
		(a, b) => a === b || JSON.stringify(a) === JSON.stringify(b)
	);
	const savedBookmarksCollapsed = useUIStore((s) => s.bookmarksCollapsed);
	const bookmarksCollapsed = isPinnedSectionCollapsed(savedBookmarksCollapsed, studio);
	const showUnreadAgentsOnly = useUIStore((s) => s.showUnreadAgentsOnly);
	// Batch (AUTO badge) and stuck-outage ids feed the shared "needs attention"
	// predicate so auto-running / stuck agents survive the unread filter in the
	// jump-badge / nav projection, matching the rendered list.
	const activeBatchSessionIds = useBatchStore(useShallow(selectActiveBatchSessionIds));
	const stuckOutageSignature = useActiveOutageSessionSignature();
	const headlessCounts = useHeadlessActivityStore((s) => s.counts);
	// Pianola persists in the session store while its Encore flag is off, so the
	// nav projections must drop it or keyboard cycling lands on an agent the Left
	// Bar does not render.
	const pianolaEnabled = useSettingsStore((s) => s.encoreFeatures?.pianola);
	const showHiddenGroups = useSettingsStore((s) => s.showHiddenGroups);
	const studioProjectFolders = useStudioThreadsStore((s) => s.projectFolders);
	const studioCollapsedProjects = useStudioThreadsStore((s) => s.collapsedProjects);

	const setSortedProjection = useSidebarNavStore((s) => s.setSortedProjection);
	const setStarredItems = useSidebarNavStore((s) => s.setStarredItems);

	// Same window scope SessionList applies so keyboard / unread / cycle read the
	// agents this window actually shows (primary catch-all / secondary claimed).
	const sessionsForWindow = useMemo(
		() =>
			filterSessionsVisibleInSidebar(scopeSessionsToOwningWindow(sessions, ownsSession), {
				pianolaEnabled,
			}),
		[sessions, ownsSession, pianolaEnabled]
	);
	const sidebar = useStationSidebar(
		sessionsForWindow,
		groups,
		!!windowCtx && !windowCtx.isMainWindow
	);

	// useLayoutEffect (not useEffect): publish before paint and before parent
	// passive effects so the first committed frame and same-tick nav commands
	// see the current projection instead of the store's empty/previous one.
	useLayoutEffect(() => {
		setSortedProjection(
			computeSortedSessions({
				sessions: sidebar.sessions,
				groups: sidebar.groups,
				stationGroups: sidebar.stationsByGroupId,
				bookmarksCollapsed,
				showUnreadAgentsOnly,
				activeSessionId,
				activeBatchSessionIds,
				stuckOutageSessionIds: stuckOutageSignature ? stuckOutageSignature.split(',') : [],
				headlessCounts,
				showHiddenGroups,
				studio: groupThreads,
				pinnedOnce: studio && (!windowCtx || windowCtx.isMainWindow),
				studioProjectFolders,
				studioCollapsedProjects,
				rowsAbove,
			})
		);
	}, [
		sidebar.sessions,
		sidebar.groups,
		sidebar.stationsByGroupId,
		bookmarksCollapsed,
		showUnreadAgentsOnly,
		activeSessionId,
		activeBatchSessionIds,
		stuckOutageSignature,
		headlessCounts,
		showHiddenGroups,
		groupThreads,
		studio,
		windowCtx?.isMainWindow,
		studioProjectFolders,
		studioCollapsedProjects,
		rowsAbove,
		setSortedProjection,
	]);

	// Event-time handlers - do not subscribe to sidebarNavStore jump/confirm
	// fields (those update when App re-registers and would wake this host).
	const onJumpToStarredSession = useCallback(
		(
			agentId: string,
			projectPath: string,
			agentSessionId: string,
			sessionName: string,
			parentSessionId: string
		) => {
			const fn = useSidebarNavStore.getState().onJumpToStarredSession;
			return fn
				? fn(agentId, projectPath, agentSessionId, sessionName, parentSessionId)
				: Promise.resolve(false);
		},
		[]
	);
	const showConfirmation = useCallback((message: string, onConfirm: () => void | Promise<void>) => {
		useSidebarNavStore.getState().showConfirmation?.(message, onConfirm);
	}, []);

	// Star list still uses the hook (async named-session load + star signature).
	// Results are mirrored into the store for SessionList / cycle / keyboard.
	const { starredItems } = useStarredItems({
		onJumpToStarredSession,
		showConfirmation,
		ownsSession,
	});

	useLayoutEffect(() => {
		setStarredItems(starredItems);
	}, [starredItems, setStarredItems]);

	return null;
}

export const SidebarNavSync = memo(SidebarNavSyncInner);
