import { useHeadlessActivityStore } from '../../stores/headlessActivityStore';
import React, {
	Fragment,
	Suspense,
	lazy,
	useState,
	useEffect,
	useLayoutEffect,
	useRef,
	useMemo,
	memo,
	useCallback,
	useDeferredValue,
	useSyncExternalStore,
} from 'react';
import {
	Plus,
	ChevronRight,
	ChevronDown,
	X,
	Search,
	Radio,
	Folder,
	Menu,
	MoreHorizontal,
	Bookmark,
	Trophy,
	Trash2,
	Bot,
	Star,
	Eye,
	EyeOff,
	Link2,
	Network,
	PanelLeftClose,
	MonitorDown,
	Unlink2,
	MessageCircle,
	Copy,
	Check,
} from 'lucide-react';
import { openOrCreateQuickChat } from '../../utils/quickChat';
import { GhostIconButton } from '../ui/GhostIconButton';
import { HamburgerDropdown } from './HamburgerDropdown';
import { NowPlayingIndicator } from '../MediaPlayback/NowPlayingIndicator';
import { ThroughputGaugeDockedPill } from '../ThroughputGauge/ThroughputGaugeDockedPill';
import { isImeComposing } from '../../utils/ime';
import { NotificationCenter } from '../NotificationCenter';
import { CueDecisionIndicator } from './CueDecisionIndicator';
import { useCueDecisionCount } from '../../hooks/cue/useCueDecisionCount';
import {
	subscribeSidebarReveal,
	getSidebarRevealToken,
	markLeftBarPointerInput,
	clearLeftBarPointerInput,
	takeLeftBarPointerInput,
} from '../../utils/sidebarReveal';
import {
	selectActiveMediaItem,
	selectNowPlayingVisible,
	useMediaPlaybackStore,
} from '../../stores/mediaPlaybackStore';
import { VoiceDock } from '../ACappella/VoiceDock';
import {
	selectThroughputGaugeDocked,
	useThroughputGaugeStore,
} from '../../stores/throughputGaugeStore';
import type { Session, Group, Theme } from '../../types';
import { isWorktreeGroup } from '../../../shared/types';
import { canSetGroupParent, removeGroupAndPromoteChildren } from '../../../shared/groupHierarchy';
import { orderLeftBarGroups } from '../../utils/leftBarOrder';
import { resolveGroupAppearance } from '../ui/groupAppearanceOptions';
import { SafeSvgIcon } from '../ui/SafeSvgIcon';
import { HeaderNavControls } from '../ui/HeaderNavControls';
import { shouldShowAppTitleStrip } from '../../utils/appTitleStrip';
import { getBadgeForTime } from '../../constants/conductorBadges';
import { COLORBLIND_STATUS_COLORS } from '../../constants/colorblindPalettes';
import { getConnectingColor } from '../../utils/theme';
import { SessionItem, selectSessionItemDisplayPrefs } from '../SessionItem';
import { LongPressable, longPressMouseEvent } from '../shared/LongPressable';
import { GroupChatList } from '../GroupChatList';
import { useLiveOverlay } from '../../hooks/remote/useLiveOverlay';
import { useResizablePanel } from '../../hooks/ui/useResizablePanel';
import { useViewportBreakpoint } from '../../hooks/ui/useViewportBreakpoint';
import { useRevealActiveItem } from '../../hooks/ui/useRevealActiveItem';
import { useGitFileStatus } from '../../contexts/GitStatusContext';
import { useUIStore } from '../../stores/uiStore';
import { useSessionStore } from '../../stores/sessionStore';
import { selectGroupsPlusEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useBatchStore, selectActiveBatchSessionIds } from '../../stores/batchStore';
import { useActiveOutageSessionSignature } from '../../stores/retryStore';
import { shallow } from 'zustand/shallow';
import { useShallow } from 'zustand/react/shallow';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import { sidebarSessionEquality } from '../../stores/sessionEquality';
import { useGroupChatStore } from '../../stores/groupChatStore';
import { useSidebarNavStore } from '../../stores/sidebarNavStore';
import { useInlineWizardContext } from '../../contexts/InlineWizardContext';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { rollUpWizardActivityToSessions } from '../../utils/wizardActivity';
import { buildSessionJumpSlotMap } from '../../utils/sessionJumpSlots';
import { isPinnedSectionCollapsed } from '../../utils/pinnedGroup';
import { filterSessionsVisibleInSidebar } from '../../utils/sessionVisibility';
import { refuseStationAgentRemoval } from '../../services/localAgentRemoval';
import { getModalActions, modalOpener, useModalStore } from '../../stores/modalStore';
import { openCommandPalette } from '../../services/commandPalette';
import { SessionContextMenu } from './SessionContextMenu';
import { StudioSessionMenu, type StudioSessionMenuProps } from './StudioSessionMenu';
import { StudioStatusMark, StudioStatusSummary } from './StudioStatus';
import { StudioAttention, visibleAttention } from './StudioAttention';
import { StudioPulse } from './StudioPulse';
import { StudioRow } from './StudioRow';
import { usePianolaWatchedIds } from '../../services/pianolaDriving';
import { STUDIO_STATUS_WORDS, studioStatusIn } from '../../utils/studioStatus';
import {
	useListHeld,
	useRowTravel,
	useStudioAttention,
	useStudioStatusContext,
} from '../../hooks/session/useStudioAttention';
import {
	buildGroupWindowMoveTargets,
	buildWindowMoveTargets,
	collectGroupAgentIds,
	scopeSessionsToOwningWindow,
} from '../../utils/windowTargets';
import { GroupContextMenu } from './GroupContextMenu';
import { canExportAgent } from '../../utils/agentBundles';
import { WizardIndicator } from './WizardIndicator';
import { PluginUiItemsSlot } from '../plugins/PluginUiItemsSlot';
import { BusyWand } from './BusyWand';
import { AgentModalButton } from '../AgentModal/AgentModalButton';
import { selectWaitingAgentModals, useAgentModalStore } from '../../stores/agentModalStore';
import { HamburgerMenuContent } from './HamburgerMenuContent';
import { requestUnlinkStation } from '../LinkStationModal';
import { isLocalHostStationId } from '../../../shared/hostAttach';
import { requestTakeOverFromHost, TAKE_OVER_FROM_HOST_LABEL } from '../../services/attachedHost';
import {
	setStationGroupCollapsed,
	stationRemoteOfGroup,
} from '../../hooks/federation/useStationSidebar';
import { usePeerMirrorStore } from '../../stores/peerMirrorStore';
import { CollapsedSessionPillRows } from './CollapsedSessionPill';
import { EscCloseButton } from '../ui/EscCloseButton';
import { shortcutSuffix } from '../ui/ShortcutHint';
import { SidebarActions } from './SidebarActions';
import { StudioSidebarNotices } from './StudioSidebarNotices';
import { SkinnySidebar } from './SkinnySidebar';
import { StudioSidebarTopActions } from './StudioSidebarTopActions';
import { ArchivedThreadsDrawer } from './ArchivedThreadsDrawer';
import { StudioProjectThreadsSection, type StudioProjectView } from './StudioProjectThreadsSection';
const OmpStudioSidebarDock = lazy(() =>
	import('../OmpWorkbench/OmpStudioSidebarDock').then((m) => ({ default: m.OmpStudioSidebarDock }))
);
import {
	getSessionActivityTimestamp,
	getSessionOrderTimestamp,
	groupConversationsByProject,
	isArchivedConversation,
	isConversationSession,
	isStudioProjectThread,
	isUntouchedThread,
	recentProjectThreads,
	studioActivityAge,
} from '../../utils/studioThreads';
import {
	archiveConversation,
	archiveConversationBlocker,
	promoteConversationToAgent,
	unarchiveConversation,
} from '../../services/studioProviderSwitch';
import { useStudioThreadsStore } from '../../stores/studioThreadsStore';
const LiveOverlayPanel = lazy(() =>
	import('./LiveOverlayPanel').then((m) => ({ default: m.LiveOverlayPanel }))
);
import { useSessionCategories } from '../../hooks/session/useSessionCategories';
import { useSessionFilterMode } from '../../hooks/session/useSessionFilterMode';
import {
	sessionNeedsAttention,
	outageIdsFromSignature,
	type AttentionContext,
} from '../../utils/sessionAttention';
import { cueService } from '../../services/cue';
import { captureException } from '../../utils/sentry';
import { isWebDesktop } from '../../utils/runtimeContext';
import { requestPrefetchSession } from '../../services/webTranscriptCache';
import { jumpToAgent, jumpToOpenRequest } from '../../services/agentNavigation';
import { isMacOSPlatform } from '../../utils/platformUtils';
import { TAB_BAR_HEIGHT_CSS_VAR } from '../../hooks/ui/useTabBarHeight';
import { SIDE_PANEL_WIDTH_CSS_VAR } from '../../utils/sidePanelWidth';
import { getBusyGroupChatIds } from '../../utils/groupChatStatus';
import { useEventListener } from '../../hooks/utils/useEventListener';
import type { StarredItem } from '../../hooks/session/useStarredItems';
import type { MirroredPeer } from '../../../shared/maestro-lib/client/peer-mirror';
import { safeClipboardWrite } from '../../utils/clipboard';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { buildSessionDeepLink } from '../../../shared/deep-link-urls';
import { Wordmark } from '../ui/Wordmark';
import { useSidebarHeaderForm } from './useSidebarHeaderForm';
import { usePluginContributions } from '../../hooks/usePluginContributions';
import { usePluginGroupings } from '../../hooks/usePluginGroupings';
import { buildVirtualGrouping } from '../../utils/pluginGroupings';
import { withAgentInGroup } from '../../../shared/maestro-lib/agents/rules';
import { isGroupChatBusy, type GroupChatBusySnapshot } from '../../utils/groupChatStatus';
import { selectVisibleGroupChats } from '../../utils/groupChatOrdering';
import {
	buildSidebarRowOrder,
	layoutGroupSections,
	layoutVirtualGroupSections,
	sidebarChildNavKey,
	sidebarNavGroupId,
	sidebarNavKey,
	sidebarWorktreeChildren,
	sidebarWorktreesExpanded,
	withFoldedWorktreeChildren,
	type SidebarRowVariant,
	type SidebarNavigationSection,
	type SidebarNavGroup,
	type SidebarSessionSection,
} from '../../utils/sidebarRowOrder';
import {
	collectHiddenGroupIds,
	countHiddenGroups,
	passesUnreadFilter,
	starredSectionPassesUnreadFilter,
} from '../../utils/sidebarMembership';

// Lucide art fills its box unevenly: a trophy is as tall as the box, the radio
// waves two thirds of it. So each status icon has its own box size and stroke
// width, which draw all of them about 12px tall with one line weight.

/** One status icon in the open Left Bar's header, the same box as the bell. */
const HEADER_ICON_CLASS =
	'flex shrink-0 items-center rounded p-1 transition-colors hover:bg-white/10';
/**
 * One status icon in the collapsed rail's strip. The cells share the width, and an
 * icon never outgrows its cell: the rail does not widen with the root size.
 */
const STATUS_CELL_CLASS =
	'flex min-w-0 flex-1 items-center justify-center rounded transition-colors hover:bg-white/10 [&_svg]:max-w-full';
/** One status icon in Studio's header, open or collapsed. */
const STUDIO_ICON_CLASS =
	'flex shrink-0 items-center rounded px-1.5 py-0.5 transition-colors hover:bg-white/10';

// ============================================================================
// SessionContextMenu - Right-click context menu for session items
// ============================================================================

interface SessionListProps {
	// Computed values (not in stores - remain as props). Sort/nav/starred default
	// to sidebarNavStore when omitted so App need not plumb them.
	theme: Theme;
	sortedSessions?: Session[];
	navIndexMap?: Map<string, number>;
	isLiveMode: boolean;
	webInterfaceUrl: string | null;
	showSessionJumpNumbers?: boolean;
	visibleSessions?: Session[];

	// Ref for the sidebar container (for focus management)
	sidebarContainerRef?: React.RefObject<HTMLDivElement>;

	// Domain handlers
	toggleGlobalLive: () => Promise<void>;
	restartWebServer: () => Promise<string | null>;
	toggleGroup: (groupId: string) => void;
	/** Park a group out of this list, or bring it back. */
	toggleGroupHidden: (groupId: string) => void;
	handleDragStart: (sessionId: string) => void;
	handleDragOver: (e: React.DragEvent) => void;
	handleDropOnGroup: (groupId: string) => void;
	handleDropOnUngrouped: () => void;
	finishRenamingGroup: (groupId: string, newName: string) => void;
	finishRenamingSession: (sessId: string, newName: string) => void;
	startRenamingGroup: (groupId: string) => void;
	startRenamingSession: (sessId: string) => void;
	showConfirmation: (message: string, onConfirm: () => void) => void;
	createNewGroup: (parentGroupId?: string) => void;
	setGroupParent: (groupId: string, parentGroupId: string | undefined) => void;
	onCreateGroupAndMove?: (sessionId: string) => void;
	addNewSession: () => void;
	onDeleteSession?: (id: string) => void;
	onDeleteWorktreeGroup?: (groupId: string) => void;

	// Edit agent modal handler (for context menu edit)
	onEditAgent: (session: Session) => void;

	// Duplicate agent handlers (for context menu duplicate)
	onNewAgentSession: () => void;

	// Create a new agent directly on a connected Federation Station
	onNewStationAgent?: (remoteId: string) => void;

	// Worktree handlers
	onToggleWorktreeExpanded?: (sessionId: string) => void;
	onOpenCreatePR?: (session: Session) => void;
	onQuickCreateWorktree?: (session: Session) => void;
	onOpenWorktreeConfig?: (session: Session) => void;
	onDeleteWorktree?: (session: Session) => void;

	// Wizard props
	openWizard?: () => void;
	openFeedback?: () => void;

	// Tour props
	startTour?: () => void;

	// Maestro Cue
	onConfigureCue?: (session: Session) => void;

	// Starred Sessions: activation uses sidebarNavStore (jump registered from App).
	// Do not plumb onJumpToStarredSession - unused and unstable identity busts memo.

	// Group Chat handlers
	onOpenGroupChat?: (id: string) => void;
	onNewGroupChat?: () => void;
	onEditGroupChat?: (id: string) => void;
	onRenameGroupChat?: (id: string) => void;
	onDeleteGroupChat?: (id: string) => void;
	onArchiveGroupChat?: (id: string, archived: boolean) => void;
	onDeleteAllArchivedGroupChats?: () => void;
}

// Sentinel for the "ungrouped" drop zone in the drag-over highlight state.
// Real group ids are prefixed `group-`, so this can never collide with one.
const UNGROUPED_DROP_TARGET = '__ungrouped__';

/**
 * Isolated achievements trophy for the Left Bar header and the collapsed rail. Owns the full
 * `autoRunStats` subscription so periodic cumulativeTimeMs ticks during Auto Run
 * re-render only this tiny button instead of the entire SessionList tree.
 */
const AchievementBadgeButton = memo(function AchievementBadgeButton({
	theme,
	iconClassName,
}: {
	theme: Theme;
	/** The box of a bare icon: always drawn, with the level in the tooltip. */
	iconClassName?: string;
}) {
	const iconOnly = iconClassName !== undefined;
	const autoRunStats = useSettingsStore((s) => s.autoRunStats);
	const level = autoRunStats?.currentBadgeLevel ?? 0;
	if (level <= 0 && !iconOnly) return null;
	const label =
		level > 0
			? `${getBadgeForTime(autoRunStats.cumulativeTimeMs)?.name || 'Apprentice'} (level ${level}) - Click to view achievements`
			: 'Achievements: no level yet';
	const levelColor = level >= 8 ? '#FFD700' : theme.colors.accent;
	return (
		<button
			type="button"
			onClick={modalOpener('about')}
			className={
				iconOnly
					? iconClassName
					: 'flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-bold transition-colors hover:bg-white/10'
			}
			title={label}
			aria-label={label}
			style={{ color: level > 0 ? levelColor : theme.colors.textDim }}
		>
			{iconOnly ? (
				<Trophy className="w-3.5 h-3.5" strokeWidth={2.3} />
			) : (
				<Trophy className="w-3 h-3" />
			)}
			{!iconOnly && <span>{level}</span>}
		</button>
	);
});

function SessionListInner(props: SessionListProps) {
	const pluginContributions = usePluginContributions();
	// Store subscriptions
	// PERF: Equality fn skips re-renders driven purely by streaming log/usage
	// updates. The sidebar reads placement, status, and unread state,
	// so the 200ms batched flush no longer cascades a sidebar re-render unless a
	// sidebar-relevant field actually changed. See sessionEquality.ts.
	const allSessions = useStoreWithEqualityFn(
		useSessionStore,
		(s) => s.sessions,
		sidebarSessionEquality
	);
	// Multi-window: EVERY window's Left Bar lists only the agents it owns
	// (single-window-per-agent). Moving an agent into another window removes it
	// from this window's list - the primary is the catch-all owner of every agent
	// no secondary has claimed, and a secondary owns exactly its scoped set. In the
	// common single-window case the primary owns everything, so this is a no-op;
	// likewise outside a WindowProvider (isolation tests). Worktree children ride
	// along with an owned parent so a detached agent keeps its worktrees together.
	//
	// Separately, a secondary window renders a FOCUSED list: no starred or
	// bookmarks sections (see the `isSecondaryWindow` gates below), and group
	// headers only for groups holding its owned agents (`displayGroups`); the
	// primary keeps its full sectioned layout, just scoped.
	const windowCtx = useWindowContextOptional();
	const isSecondaryWindow = !!windowCtx && !windowCtx.isMainWindow;
	const scopeSessionsToWindow = useCallback(
		(list: Session[]): Session[] =>
			scopeSessionsToOwningWindow(list, windowCtx?.ownsSession ?? null),
		[windowCtx]
	);
	const sessions = useMemo(
		() => scopeSessionsToWindow(allSessions),
		[scopeSessionsToWindow, allSessions]
	);
	const groups = useSessionStore((s) => s.groups);
	// Lightweight per-station metadata (connection, transport, temporary) so paired station
	// badges and revoked cues update without re-rendering on streaming turns.
	const stationPeerMetaByRemoteId = useStoreWithEqualityFn(
		usePeerMirrorStore,
		({ order, peers }) => {
			const meta = new Map<
				string,
				{
					connection: string;
					transport?: 'ssh' | 'paired';
					transportKind?: MirroredPeer['transportKind'];
					temporary?: boolean;
				}
			>();
			for (const id of order) {
				const peer = peers[id];
				if (peer) {
					meta.set(peer.remoteId, {
						connection: peer.connection,
						transport: peer.transport,
						transportKind: peer.transportKind,
						temporary: peer.temporary,
					});
				}
			}
			return meta;
		},
		(a, b) => {
			if (a.size !== b.size) return false;
			for (const [key, value] of a) {
				const other = b.get(key);
				if (!other || !shallow(value, other)) return false;
			}
			return true;
		}
	);
	const occupiedGroupIds = useMemo(
		() =>
			new Set(
				sessions.filter((session) => !session.parentSessionId).map((session) => session.groupId)
			),
		[sessions]
	);
	const activeSessionId = useSessionStore((s) => s.activeSessionId);
	const leftSidebarOpen = useUIStore((s) => s.leftSidebarOpen);
	// Read shared SessionItem display settings once here and pass down as a prop
	// so N sidebar rows share 1 settings subscription instead of ~13*N.
	const sessionItemDisplayPrefs = useStoreWithEqualityFn(
		useSettingsStore,
		selectSessionItemDisplayPrefs,
		shallow
	);
	const studio = sessionItemDisplayPrefs.studio;
	const setLeftSidebarOpen = useUIStore((s) => s.setLeftSidebarOpen);
	const activeFocus = useUIStore((s) => s.activeFocus);
	const selectedSidebarIndex = useUIStore((s) => s.selectedSidebarIndex);
	// Keyboard cursor when it lands on a Starred / Group Chat row (the non-agent
	// sections); selectedSidebarIndex tracks the agent rows.
	const sidebarExtraSelection = useUIStore((s) => s.sidebarExtraSelection);
	const editingGroupId = useUIStore((s) => s.editingGroupId);
	const editingSessionId = useUIStore((s) => s.editingSessionId);
	const draggingSessionId = useUIStore((s) => s.draggingSessionId);
	const profilingActive = useUIStore((s) => s.profilingActive);
	const bookmarksCollapsed = useUIStore((s) => s.bookmarksCollapsed);
	const groupChatsExpanded = useSettingsStore((s) => s.groupChatsExpanded);
	const groupChatSortAlphabetical = useSettingsStore((s) => s.groupChatSortAlphabetical);
	const shortcuts = useSettingsStore((s) => s.shortcuts);
	const leftSidebarWidthState = useSettingsStore((s) => s.leftSidebarWidth);
	const leftSidebarHidden = useUIStore((s) => s.leftSidebarHidden);
	const persistentWebLink = useSettingsStore((s) => s.persistentWebLink);
	const webInterfaceUseCustomPort = useSettingsStore((s) => s.webInterfaceUseCustomPort);
	const webInterfaceCustomPort = useSettingsStore((s) => s.webInterfaceCustomPort);
	const ungroupedCollapsed = useSettingsStore((s) => s.ungroupedCollapsed);
	const showHiddenGroups = useSettingsStore((s) => s.showHiddenGroups);
	// The first settings load applies its whole snapshot in one write, so a
	// toggle made before it lands is overwritten on screen (while disk keeps the
	// click). The desktop splash covers that window; the browser build has none.
	const settingsLoaded = useSettingsStore((s) => s.settingsLoaded);
	const starredSectionCollapsed = useSettingsStore((s) => s.starredSessionsCollapsed);
	const showStarredSessionsSection = useSettingsStore((s) => s.showStarredSessionsSection);
	const showStarredInUnreadFilter = useSettingsStore((s) => s.showStarredInUnreadFilter);
	const pianolaEnabled = useSettingsStore((s) => s.encoreFeatures?.pianola);
	const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures?.ompWorkbench));
	const notificationCenterEnabled = useSettingsStore((s) => s.notificationCenterEnabled);
	const groupsPlusEnabled = useSettingsStore(selectGroupsPlusEnabled);
	const pianolaSession = useMemo(() => sessions.find((x) => x.isPianola), [sessions]);
	const quickChatSession = useMemo(() => sessions.find((x) => x.isQuickChat), [sessions]);
	// The agents the Left Bar may surface: drops a dormant Pianola agent (its
	// Encore flag is off) so header tells - busy wand, unread bell dot, the
	// "no agents" state, the group-chat agent count - never react to it.
	const liveSessions = useMemo(
		() => filterSessionsVisibleInSidebar(sessions, { pianolaEnabled }),
		[sessions, pianolaEnabled]
	);
	const showLeftPanelGroupMemberCount = useSettingsStore((s) => s.showLeftPanelGroupMemberCount);
	const showLeftPanelCollapsedInitials = useSettingsStore((s) => s.showLeftPanelCollapsedInitials);
	const leftPanelCollapsedPillsPerRow = useSettingsStore((s) => s.leftPanelCollapsedPillsPerRow);
	const cueDecisionCount = useCueDecisionCount(
		useSettingsStore((s) => s.encoreFeatures?.maestroCue === true)
	);
	const contextWarningYellowThreshold = useSettingsStore(
		(s) => s.contextManagementSettings.contextWarningYellowThreshold
	);
	const contextWarningRedThreshold = useSettingsStore(
		(s) => s.contextManagementSettings.contextWarningRedThreshold
	);
	const activeBatchSessionIds = useBatchStore(useShallow(selectActiveBatchSessionIds));

	// Inline wizard activity per agent (Session.id). Used by the Left Bar to
	// render the wand glyph on agent rows AND on the group header / Bookmarks
	// header for the group(s) those agents live in.
	const { wizardActiveTabs } = useInlineWizardContext();

	// Roll live wizard tabs up to their owning agent, dropping any whose tab is no
	// longer open. Without that liveness check a single missed eviction (a close
	// path that forgot to end the wizard, a cancel that ended the wrong tab) leaves
	// a wand burning on an agent that has no wizard tab to switch to.
	const wizardActiveSessions = useMemo(
		() => rollUpWizardActivityToSessions(wizardActiveTabs, sessions),
		[wizardActiveTabs, sessions]
	);

	// Multi-window awareness. `windowCtx` is declared above (next to the scoped
	// session list it drives). It is optional so the Left Bar still renders
	// standalone (e.g. in isolation tests) outside a WindowProvider, degrading to
	// no window badges, no per-window scoping, and local-only click behaviour. In
	// the primary window it lists every agent; `getSessionWindow` tells us which
	// rows live in another window so we can badge them and focus that window on
	// click.

	// Roll wizard activity up to the container level (group + bookmarks). For
	// each session running the wizard, resolve to its parent if it's a worktree
	// child (worktree children inherit groupId/bookmarked but are filtered out
	// of `sortedGroupSessionsById` / `bookmarkedSessions`), then bucket by group
	// and bookmark flag. `null` groupId = ungrouped.
	const wizardRollup = useMemo(() => {
		const groups = new Map<string | null, { isGeneratingDocs: boolean }>();
		let bookmarkActive = false;
		let bookmarkGenerating = false;
		if (wizardActiveSessions.size === 0) {
			return { groups, bookmarkActive, bookmarkGenerating };
		}
		const sessionById = new Map(sessions.map((s) => [s.id, s] as const));
		for (const [sessionId, info] of wizardActiveSessions) {
			let s = sessionById.get(sessionId);
			if (!s) continue;
			if (s.parentSessionId) {
				const parent = sessionById.get(s.parentSessionId);
				if (parent) s = parent;
			}
			const key = s.groupId ?? null;
			const existing = groups.get(key);
			groups.set(key, {
				isGeneratingDocs: (existing?.isGeneratingDocs ?? false) || info.isGeneratingDocs,
			});
			if (s.bookmarked) {
				bookmarkActive = true;
				if (info.isGeneratingDocs) bookmarkGenerating = true;
			}
		}
		return { groups, bookmarkActive, bookmarkGenerating };
	}, [wizardActiveSessions, sessions]);

	// Cue session status map: sessionId → { count, active, failing }
	// Fetched only while the Cue Encore Feature is on. A disabled feature has no
	// footprint: no status poll, no activity subscription, and no row indicator,
	// so the map is emptied the moment the flag goes off.
	const maestroCueEnabled = sessionItemDisplayPrefs.maestroCueEnabled;
	const [cueSessionMap, setCueSessionMap] = useState<
		Map<string, { count: number; active: boolean; failing: number }>
	>(new Map());
	useEffect(() => {
		if (!maestroCueEnabled) {
			setCueSessionMap((prev) => (prev.size === 0 ? prev : new Map()));
			return;
		}
		let mounted = true;

		const fetchCueStatus = async () => {
			try {
				const statuses = await cueService.getStatus();
				if (!mounted) return;
				const map = new Map<string, { count: number; active: boolean; failing: number }>();
				for (const s of statuses) {
					if (s.subscriptionCount > 0) {
						map.set(s.sessionId, {
							count: s.subscriptionCount,
							active: s.activeRuns > 0,
							failing: s.enabled ? (s.failingSubscriptions?.length ?? 0) : 0,
						});
					}
				}
				// Preserve referential identity when nothing changed - the map is fed
				// to every SessionItem as a prop, and a fresh reference busts memo even
				// when contents are equal. With cue activity ticks coming in at ~1Hz this
				// would otherwise re-render all sidebar rows on every tick.
				setCueSessionMap((prev) => {
					if (prev.size !== map.size) return map;
					for (const [id, next] of map) {
						const cur = prev.get(id);
						if (
							!cur ||
							cur.count !== next.count ||
							cur.active !== next.active ||
							cur.failing !== next.failing
						)
							return map;
					}
					return prev;
				});
			} catch (err: unknown) {
				// "Cue engine not initialized" is the expected pre-init case;
				// treat anything else as a real failure and surface it. Note
				// that cueService.getStatus already swallows IPC failures and
				// returns the default ([]), so this catch is a defense-in-depth
				// backstop for engine-not-ready and any future contract change.
				const message = err instanceof Error ? err.message : String(err);
				if (message.includes('Cue engine not initialized')) return;
				captureException(err, { extra: { context: 'SessionList.fetchCueStatus' } });
			}
		};

		fetchCueStatus();
		const unsubscribe = cueService.onActivityUpdate(() => {
			fetchCueStatus();
		});

		return () => {
			mounted = false;
			unsubscribe();
		};
		// Re-fetch when sessions change so newly added agents show their Cue indicator
	}, [sessions.length, maestroCueEnabled]);
	// Starred Sessions from sidebarNavStore (shared with Cmd+[ / ] cycling)
	const starredItems = useSidebarNavStore((s) => s.starredItems);
	const activateStarredItem = useSidebarNavStore((s) => s.activateStarredItem);
	const setStarredSectionCollapsed = useSettingsStore.getState().setStarredSessionsCollapsed;

	const groupChats = useGroupChatStore((s) => s.groupChats);
	const activeGroupChatId = useGroupChatStore((s) => s.activeGroupChatId);
	const isQuickChatActive =
		Boolean(quickChatSession) && activeSessionId === quickChatSession?.id && !activeGroupChatId;
	const quickChatBusy = Boolean(
		quickChatSession &&
		(quickChatSession.state === 'busy' || quickChatSession.aiTabs?.some((t) => t.state === 'busy'))
	);
	const quickChatUnread = Boolean(
		quickChatSession && !isQuickChatActive && quickChatSession.aiTabs?.some((t) => t.hasUnread)
	);
	const quickChatTabCount = quickChatSession?.aiTabs?.length ?? 0;
	const groupChatState = useGroupChatStore((s) => s.groupChatState);
	const participantStates = useGroupChatStore((s) => s.participantStates);
	const groupChatStates = useGroupChatStore((s) => s.groupChatStates);
	const allGroupChatParticipantStates = useGroupChatStore((s) => s.allGroupChatParticipantStates);
	const unreadGroupChatIds = useGroupChatStore((s) => s.unreadGroupChatIds);

	// Latest nav cursor, read by the reveal effect on the next frame rather than
	// captured when the reveal was requested. The cursor is not settled at
	// request time: `selectedSidebarIndex` is synced from `activeSessionId` by a
	// parent effect, and parent effects run after child ones, so reading it
	// synchronously gives the row the cursor was leaving.
	const navCursorRef = useRef({ selectedSidebarIndex, sidebarExtraSelection, activeGroupChatId });
	navCursorRef.current = { selectedSidebarIndex, sidebarExtraSelection, activeGroupChatId };

	// Shared with the group chat rows' status dots and the agent jumper's LIVE
	// bucket, so all three agree on what "running" means.
	const groupChatBusySnapshot = useMemo(
		(): GroupChatBusySnapshot => ({
			activeGroupChatId,
			groupChatState,
			participantStates,
			groupChatStates,
			allGroupChatParticipantStates,
		}),
		[
			activeGroupChatId,
			groupChatState,
			participantStates,
			groupChatStates,
			allGroupChatParticipantStates,
		]
	);
	const isAnyGroupChatBusy = useMemo(
		() => getBusyGroupChatIds(groupChats, groupChatBusySnapshot).length > 0,
		[groupChats, groupChatBusySnapshot]
	);

	/** The drawn row the keyboard cursor is on. */
	const cursorRowElement = useCallback((): HTMLElement | null => {
		const cursor = navCursorRef.current;
		let navKey: string | null = null;
		if (cursor.sidebarExtraSelection?.kind === 'starred') {
			navKey = `starred:${cursor.sidebarExtraSelection.key}`;
		} else if (cursor.sidebarExtraSelection?.kind === 'groupChat') {
			navKey = `groupchat:${cursor.sidebarExtraSelection.id}`;
		} else if (cursor.activeGroupChatId) {
			navKey = `groupchat:${cursor.activeGroupChatId}`;
		} else if (cursor.selectedSidebarIndex >= 0) {
			navKey = `idx:${cursor.selectedSidebarIndex}`;
		}
		if (!navKey) return null;
		// Studio draws the threads that wait for you above the list's own scroll.
		const list = listScrollRef.current?.closest('[data-panel="left"]') ?? listScrollRef.current;
		return list?.querySelector<HTMLElement>(`[data-nav-key="${CSS.escape(navKey)}"]`) ?? null;
	}, []);

	const openCursorRowMenu = (): boolean => {
		const row = cursorRowElement();
		if (!row) return false;
		row.scrollIntoView({ block: 'nearest' });
		const { left, bottom } = row.getBoundingClientRect();
		row.dispatchEvent(
			new MouseEvent('contextmenu', {
				bubbles: true,
				cancelable: true,
				clientX: left + 24,
				clientY: bottom,
			})
		);
		return true;
	};

	// Bring the keyboard cursor into view whenever the active agent or group chat
	// changes, or when a caller asks (`requestSidebarReveal`) - except when the
	// switch came from a click in the Left Bar itself, where the user is already
	// looking at the row. See utils/sidebarReveal.ts.
	//
	// Deferred to the next frame so the cursor has settled. Without that, a
	// programmatic jump scrolls to the row the cursor is leaving and never
	// corrects, because nothing asks a second time.
	const revealToken = useSyncExternalStore(subscribeSidebarReveal, getSidebarRevealToken);
	// Seeded with the state as it stands at mount, because MOUNTING IS NOT A
	// REQUEST. The counter is global and monotonic, so a fresh SessionList (a new
	// window, a remount) would otherwise run this effect once against whatever
	// the last reveal left behind and scroll a list nobody had touched.
	const handledRevealRef = useRef(revealToken);
	const lastActiveRef = useRef({ sessionId: activeSessionId, groupChatId: activeGroupChatId });
	useEffect(() => {
		const requested = revealToken !== handledRevealRef.current;
		handledRevealRef.current = revealToken;
		const prev = lastActiveRef.current;
		lastActiveRef.current = { sessionId: activeSessionId, groupChatId: activeGroupChatId };
		// A switch is landing ON something. Closing a group chat drops the view back
		// to the agent that was already active, which is not a switch.
		const switched = activeGroupChatId
			? activeGroupChatId !== prev.groupChatId
			: activeSessionId !== prev.sessionId;
		const clicked = switched && takeLeftBarPointerInput();
		if (!requested && (!switched || clicked)) return;
		const frame = requestAnimationFrame(() => {
			cursorRowElement()?.scrollIntoView({ block: 'nearest' });
		});
		return () => cancelAnimationFrame(frame);
	}, [revealToken, activeSessionId, activeGroupChatId, cursorRowElement]);

	// Track where the user's latest input went, so a switch made by clicking a
	// Left Bar row is not re-aimed. Window capture runs before React's root
	// listener (which fires the Left Bar's onPointerDownCapture below) and before
	// any handler can stop a keydown, so the order is: clear, then re-mark if the
	// press was ours. Portaled menus the Left Bar owns count as the Left Bar.
	useEventListener('pointerdown', clearLeftBarPointerInput, { capture: true });
	useEventListener('keydown', clearLeftBarPointerInput, { capture: true });

	// Stable store actions
	const setActiveFocus = useUIStore.getState().setActiveFocus;
	const setBookmarksCollapsed = useUIStore.getState().setBookmarksCollapsed;
	const setGroupChatsExpanded = useSettingsStore.getState().setGroupChatsExpanded;
	const setGroupChatSortAlphabetical = useSettingsStore.getState().setGroupChatSortAlphabetical;
	const setActiveSessionIdRaw = useSessionStore.getState().setActiveSessionId;
	const setActiveGroupChatId = useGroupChatStore.getState().setActiveGroupChatId;
	const closeLeftSidebarForNavigation = useUIStore.getState().closeLeftSidebarForNavigation;
	const setActiveSessionId = useCallback(
		(id: string) => {
			setActiveGroupChatId(null);
			setActiveSessionIdRaw(id);
			// Narrow viewports: the drawer covers the agent that was just picked.
			// Closed here rather than from an effect on activeSessionId, because
			// picking the agent that is ALREADY active - the common case behind an
			// open group chat - changes no id at all.
			closeLeftSidebarForNavigation();
		},
		[setActiveSessionIdRaw, setActiveGroupChatId, closeLeftSidebarForNavigation]
	);
	const setSessions = useSessionStore.getState().setSessions;
	const setGroups = useSessionStore.getState().setGroups;
	const setPersistentWebLink = useSettingsStore.getState().setPersistentWebLink;
	const setWebInterfaceUseCustomPort = useSettingsStore.getState().setWebInterfaceUseCustomPort;
	const setWebInterfaceCustomPort = useSettingsStore.getState().setWebInterfaceCustomPort;
	const setUngroupedCollapsed = useSettingsStore.getState().setUngroupedCollapsed;
	const setShowHiddenGroups = useSettingsStore.getState().setShowHiddenGroups;
	const setLeftSidebarWidthState = useSettingsStore.getState().setLeftSidebarWidth;

	const storeSortedSessions = useSidebarNavStore((s) => s.sortedSessions);
	const storeNavIndexMap = useSidebarNavStore((s) => s.navIndexMap);
	const storeVisibleSessions = useSidebarNavStore((s) => s.visibleSessions);

	const {
		theme,
		sortedSessions: sortedSessionsProp,
		navIndexMap: navIndexMapProp,
		isLiveMode,
		webInterfaceUrl,
		toggleGlobalLive,
		restartWebServer,
		toggleGroup,
		toggleGroupHidden,
		handleDragStart,
		handleDragOver,
		handleDropOnGroup,
		handleDropOnUngrouped,
		finishRenamingGroup,
		finishRenamingSession,
		startRenamingGroup,
		startRenamingSession,
		showConfirmation,
		createNewGroup,
		setGroupParent,
		onCreateGroupAndMove,
		addNewSession,
		onDeleteSession,
		onDeleteWorktreeGroup,
		onEditAgent,
		onNewAgentSession,
		onNewStationAgent,
		onToggleWorktreeExpanded,
		onOpenCreatePR,
		onQuickCreateWorktree,
		onOpenWorktreeConfig,
		onDeleteWorktree,
		onConfigureCue,
		showSessionJumpNumbers = false,
		visibleSessions: visibleSessionsProp,
		openWizard,
		startTour,
		sidebarContainerRef,
		onOpenGroupChat,
		onNewGroupChat,
		onEditGroupChat,
		onRenameGroupChat,
		onDeleteGroupChat,
		onArchiveGroupChat,
		onDeleteAllArchivedGroupChats,
	} = props;

	const sortedSessionsAll = sortedSessionsProp ?? storeSortedSessions;
	const navIndexMap = navIndexMapProp ?? storeNavIndexMap;
	const visibleSessions = visibleSessionsProp ?? storeVisibleSessions;

	// Scope the sorted agent list the same way as the store list (see
	// scopeSessionsToWindow above): a secondary window only categorizes/renders the
	// agents it owns, the primary window sees them all.
	const sortedSessions = useMemo(
		() => scopeSessionsToWindow(sortedSessionsAll),
		[scopeSessionsToWindow, sortedSessionsAll]
	);

	// Derive whether any session is busy or in auto-run (for wand sparkle
	// animation). A running group chat counts too: the room burns real agent
	// time, and the wand is the app-wide "something is working" tell.
	const headlessCounts = useHeadlessActivityStore((s) => s.counts);
	const isAnyBusy = useMemo(
		() =>
			liveSessions.some((s) => s.state === 'busy' || (headlessCounts[s.id] ?? 0) > 0) ||
			activeBatchSessionIds.length > 0 ||
			isAnyGroupChatBusy,
		[liveSessions, activeBatchSessionIds, isAnyGroupChatBusy, headlessCounts]
	);

	const { sessionFilter, setSessionFilter } = useSessionFilterMode();
	// Deferred copy used for the heavy categorize/sort pass below. The input value
	// itself stays bound to `sessionFilter` so typing remains instant; React just
	// allows the filtered-list recompute to deprioritize under input pressure.
	const deferredSessionFilter = useDeferredValue(sessionFilter);
	const { onResizeStart: onSidebarResizeStart, transitionClass: sidebarTransitionClass } =
		useResizablePanel({
			width: leftSidebarWidthState,
			minWidth: 280,
			maxWidth: 600,
			setWidth: setLeftSidebarWidthState,
			side: 'left',
			externalRef: sidebarContainerRef,
			widthCssVar: SIDE_PANEL_WIDTH_CSS_VAR,
		});
	const sessionFilterOpen = useUIStore((s) => s.sessionFilterOpen);
	const setSessionFilterOpen = useUIStore((s) => s.setSessionFilterOpen);
	const showUnreadAgentsOnly = useUIStore((s) => s.showUnreadAgentsOnly);
	const toggleShowUnreadAgentsOnly = useUIStore((s) => s.toggleShowUnreadAgentsOnly);
	// Agent Resilience: agents stuck auto-retrying an outage count as "needs
	// attention" and surface in the unread filter (see useSessionCategories).
	const stuckOutageSignature = useActiveOutageSessionSignature();
	// Shared "needs attention" context (batch + stuck ids) for the unread filter.
	const attentionCtx = useMemo<AttentionContext>(
		() => ({
			batchSessionIds: new Set(activeBatchSessionIds),
			headlessCounts,
			stuckOutageIds: outageIdsFromSignature(stuckOutageSignature),
		}),
		[activeBatchSessionIds, stuckOutageSignature, headlessCounts]
	);
	// Drives the Bell button's dot. It must agree with what the unread filter
	// would actually reveal, and that filter keeps unread group chats too - a
	// dot-less bell that still un-hides a room reads as a bug. Agents route
	// through sessionNeedsAttention so this can't drift from the filter itself.
	const hasUnreadAgents = useMemo(
		() =>
			liveSessions.some((s) => sessionNeedsAttention(s, attentionCtx)) ||
			groupChats.some((c) => !c.archived && unreadGroupChatIds.has(c.id)),
		[liveSessions, attentionCtx, groupChats, unreadGroupChatIds]
	);
	const [menuOpen, setMenuOpen] = useState(false);

	// Live overlay state (extracted hook)
	const {
		liveOverlayOpen,
		setLiveOverlayOpen,
		liveOverlayRef,
		cloudflaredInstalled,
		cloudflaredChecked: _cloudflaredChecked,
		tunnelStatus,
		tunnelUrl,
		tunnelError,
		activeUrlTab,
		setActiveUrlTab,
		namedTunnel,
		saveNamedTunnel,
		stableLink,
		changeStableLink,
		https,
		changeHttps,
		copyFlash,
		setCopyFlash,
		handleTunnelToggle,
		restartTunnel,
	} = useLiveOverlay(isLiveMode);

	const SessionMenu: React.ComponentType<StudioSessionMenuProps> = studio
		? StudioSessionMenu
		: SessionContextMenu;
	const contextMenu = useUIStore((s) => s.sessionMenu);
	const setContextMenu = useUIStore.getState().setSessionMenu;
	useEffect(() => () => setContextMenu(null), [setContextMenu]);
	const contextMenuSession = contextMenu
		? sessions.find((s) => s.id === contextMenu.sessionId)
		: null;

	// Group context menu state - opened by right-clicking a group header
	const [groupContextMenu, setGroupContextMenu] = useState<{
		x: number;
		y: number;
		groupId: string;
	} | null>(null);
	const groupContextMenuGroup = groupContextMenu
		? groups.find((g) => g.id === groupContextMenu.groupId)
		: null;
	const groupContextMenuMemberCount = groupContextMenu
		? sessions.filter((s) => s.groupId === groupContextMenu.groupId && !s.parentSessionId).length
		: 0;
	const groupContextMenuEligibleParentGroups = useMemo(
		() =>
			groupsPlusEnabled && groupContextMenuGroup
				? groups.filter(
						(candidate) =>
							candidate.id !== groupContextMenuGroup.parentGroupId &&
							canSetGroupParent(groups, groupContextMenuGroup.id, candidate.id)
					)
				: [],
		[groups, groupContextMenuGroup, groupsPlusEnabled]
	);
	const menuRef = useRef<HTMLDivElement>(null);
	// Phones swap the anchored hamburger dropdown for a full-screen sheet.
	const { isXs, isPhone } = useViewportBreakpoint();
	// Everything that changes the width of the header row. The badge is read as
	// its level, so Auto Run's cumulativeTimeMs ticks never re-render SessionList.
	const headerBadgeLevel = useSettingsStore((s) => s.autoRunStats?.currentBadgeLevel ?? 0);
	const headerFontFamily = useSettingsStore((s) => s.fontFamily);
	const gaugeEnabled = useSettingsStore((s) => s.encoreFeatures?.throughputGauge === true);
	const gaugeDocked = useThroughputGaugeStore(selectThroughputGaugeDocked);
	const nowPlayingName = useMediaPlaybackStore((s) =>
		selectNowPlayingVisible(s) ? selectActiveMediaItem(s)?.name : undefined
	);
	const agentModalCount = useAgentModalStore((s) => selectWaitingAgentModals(s).length);
	const headerRowRef = useRef<HTMLDivElement>(null);
	const headerForm = useSidebarHeaderForm(
		headerRowRef,
		JSON.stringify([
			leftSidebarOpen,
			studio,
			studio && isLiveMode,
			studio && headerBadgeLevel,
			agentModalCount,
			cueDecisionCount,
			notificationCenterEnabled,
			gaugeEnabled && gaugeDocked,
			nowPlayingName,
			headerFontFamily,
		])
	);
	const ignoreNextBlurRef = useRef(false);
	// Scrollable list viewport - used to keep the keyboard-selected row in view.
	const listScrollRef = useRef<HTMLDivElement | null>(null);
	// Keep the selection clear of the footer on restore, resize and filter exit.
	const filteringSessions = sessionFilterOpen || !!deferredSessionFilter;
	const revealActive = useRevealActiveItem<HTMLDivElement>(
		filteringSessions ? null : activeSessionId
	);
	const setListViewport = useCallback(
		(element: HTMLDivElement | null) => {
			listScrollRef.current = element;
			revealActive(studio && !isPhone && !filteringSessions ? element : null);
		},
		[studio, isPhone, filteringSessions, revealActive]
	);
	const sessionFilterInputRef = useRef<HTMLInputElement>(null);

	// Drag-over highlight for the group / ungrouped drop zones. While an agent is
	// being dragged, the zone under the cursor lights up so the drop destination
	// is unambiguous - mirrors the file panel's drop-target affordance. The value
	// is a group id or the UNGROUPED_DROP_TARGET sentinel (group ids are prefixed
	// `group-`, so the sentinel can never collide with a real one).
	const [dragOverTarget, setDragOverTarget] = useState<string | null>(null);
	const [draggingGroupId, setDraggingGroupId] = useState<string | null>(null);

	// The highlight is purely transient: clear it the instant a session or group
	// drag ends (successful drop, cancel, or release outside any zone).
	useEffect(() => {
		if (!draggingSessionId && !draggingGroupId) setDragOverTarget(null);
	}, [draggingSessionId, draggingGroupId]);

	const handleDropTargetEnter = useCallback(
		(target: string) => {
			if (useUIStore.getState().draggingSessionId) {
				setDragOverTarget(target);
				return;
			}
			if (
				groupsPlusEnabled &&
				draggingGroupId &&
				(target === UNGROUPED_DROP_TARGET || canSetGroupParent(groups, draggingGroupId, target))
			) {
				setDragOverTarget(target);
			}
		},
		[draggingGroupId, groups]
	);

	const handleDropTargetLeave = useCallback((e: React.DragEvent) => {
		// dragenter/leave also fire for descendants; keep the highlight while the
		// cursor stays within the zone (relatedTarget still inside currentTarget).
		const next = e.relatedTarget as Node | null;
		const zone = e.currentTarget as Node | null;
		if (zone && next && zone.contains(next)) return;
		setDragOverTarget(null);
	}, []);

	const handleGroupDrop = useCallback(
		(groupId: string) => {
			setDragOverTarget(null);
			if (groupsPlusEnabled && draggingGroupId) {
				setGroupParent(draggingGroupId, groupId);
				setDraggingGroupId(null);
				return;
			}
			handleDropOnGroup(groupId);
		},
		[draggingGroupId, groupsPlusEnabled, handleDropOnGroup, setGroupParent]
	);

	const handleUngroupedDrop = useCallback(() => {
		setDragOverTarget(null);
		if (groupsPlusEnabled && draggingGroupId) {
			setGroupParent(draggingGroupId, undefined);
			setDraggingGroupId(null);
			return;
		}
		handleDropOnUngrouped();
	}, [draggingGroupId, groupsPlusEnabled, handleDropOnUngrouped, setGroupParent]);

	// Toggle bookmark for a session - memoized to prevent SessionItem re-renders
	const toggleBookmark = useCallback(
		(sessionId: string) => {
			setSessions((prev) =>
				prev.map((s) => (s.id === sessionId ? { ...s, bookmarked: !s.bookmarked } : s))
			);
		},
		[setSessions]
	);

	// Context menu handlers - memoized to prevent SessionItem re-renders
	const handleContextMenu = useCallback(
		(e: React.MouseEvent, sessionId: string) => {
			e.preventDefault();
			e.stopPropagation();
			// The menu key fires a contextmenu event with no pointer behind it.
			const pointer = e.button === 2 || !!(e.nativeEvent as PointerEvent | undefined)?.pointerType;
			// Enter on a row's "..." button is a click at no particular point.
			const button = !pointer && e.clientX === 0 && e.clientY === 0 && e.currentTarget;
			const at = button ? button.getBoundingClientRect() : null;
			setContextMenu({
				x: at ? at.left : e.clientX,
				y: at ? at.bottom : e.clientY,
				sessionId,
				fromKeyboard: studio && !pointer,
			});
		},
		[studio]
	);

	const handleGroupContextMenu = useCallback((e: React.MouseEvent, groupId: string) => {
		e.preventDefault();
		e.stopPropagation();
		setGroupContextMenu({ x: e.clientX, y: e.clientY, groupId });
	}, []);

	const handleMoveToGroup = useCallback(
		(sessionId: string, groupId: string) => {
			setSessions((prev) => withAgentInGroup(prev, sessionId, groupId));
		},
		[setSessions]
	);

	const handleDeleteSession = (sessionId: string) => {
		const session = sessions.find((s) => s.id === sessionId);
		if (session && isConversationSession(session) && !isArchivedConversation(session)) {
			void archiveConversation(session.id);
			return;
		}
		// Use the parent's delete handler if provided (includes proper cleanup)
		if (onDeleteSession) {
			onDeleteSession(sessionId);
			return;
		}
		// Fallback to local delete logic
		if (!session || refuseStationAgentRemoval(session)) return;
		const confirmMessage = isConversationSession(session)
			? `Permanently delete archived thread "${session.name}"? Your project folder and files will not be touched. This action cannot be undone.`
			: `Are you sure you want to remove "${session.name}"? This action cannot be undone.`;
		showConfirmation(confirmMessage, () => {
			setSessions((prev) => {
				const remaining = prev.filter((s) => s.id !== sessionId);
				// If deleting the active session, switch to another one
				const currentActive = useSessionStore.getState().activeSessionId;
				if (currentActive === sessionId && remaining.length > 0) {
					setActiveSessionId(remaining[0].id);
				}
				return remaining;
			});
		});
	};

	// Close menu when clicking outside. Not on a phone: the menu is a sheet in a
	// body portal there, so menuRef.contains() can't see it, and it owns its own
	// dismissal (see HamburgerDropdown).
	useEventListener(
		'mousedown',
		(e: Event) => {
			if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
				setMenuOpen(false);
			}
		},
		{ target: document, enabled: menuOpen && !isPhone }
	);

	// Close overlays/menus with Escape key
	useEventListener(
		'keydown',
		(e: Event) => {
			const ke = e as KeyboardEvent;
			if (ke.key !== 'Escape') return;
			if (liveOverlayOpen) {
				setLiveOverlayOpen(false);
				ke.stopPropagation();
			} else if (menuOpen) {
				setMenuOpen(false);
				ke.stopPropagation();
			}
		},
		{ target: document, enabled: liveOverlayOpen || menuOpen }
	);

	// Listen for tour UI actions to control hamburger menu state
	useEventListener('tour:action', (event: Event) => {
		const customEvent = event as CustomEvent<{ type: string; value?: string }>;
		const { type } = customEvent.detail;

		switch (type) {
			case 'openHamburgerMenu':
				setMenuOpen(true);
				break;
			case 'closeHamburgerMenu':
				setMenuOpen(false);
				break;
			default:
				break;
		}
	});

	// Get git file change counts per session from focused context
	// Using useGitFileStatus instead of full useGitStatus reduces re-renders
	// when only branch data changes (we only need file counts here)
	const { getFileCount } = useGitFileStatus();

	const {
		sortedWorktreeChildrenByParentId,
		sortedSessionIndexById,
		getWorktreeChildren,
		bookmarkedSessions,
		sortedBookmarkedSessions,
		sortedBookmarkedParentSessions,
		sortedGroupSessionsById,
		sortedUngroupedSessions,
		sortedUngroupedParentSessions,
		sortedFilteredSessions,
		sortedGroups,
		hiddenGroupIds,
		stationsByGroupId,
	} = useSessionCategories(
		deferredSessionFilter,
		sortedSessions,
		showUnreadAgentsOnly,
		activeSessionId,
		activeBatchSessionIds,
		// Scope categorization to this window's agents (no-op in the primary window).
		// useSessionCategories reads sessions from the store itself, so the scope must
		// be applied here, not just via the scoped sortedSessions param above.
		scopeSessionsToWindow,
		stuckOutageSignature,
		isSecondaryWindow
	);

	const pluginGroupings = usePluginGroupings();
	const [groupingMode, setGroupingMode] = useState('manual');
	const [virtualCollapsed, setVirtualCollapsed] = useState<Record<string, boolean>>({});
	useEffect(() => {
		void window.maestro.settings.get('leftSidebarGroupingMode').then((value) => {
			if (typeof value === 'string') setGroupingMode(value);
		});
	}, []);
	const activeVirtualGrouping = pluginGroupings.find((grouping) => grouping.id === groupingMode);
	useEffect(() => {
		if (groupingMode === 'manual' || activeVirtualGrouping) return;
		setGroupingMode('manual');
		void window.maestro.settings.set('leftSidebarGroupingMode', 'manual');
	}, [activeVirtualGrouping, groupingMode]);
	const virtualGrouping = useMemo(
		() =>
			activeVirtualGrouping
				? buildVirtualGrouping(
						activeVirtualGrouping,
						sortedFilteredSessions.filter((session) => !stationRemoteOfGroup(session.groupId))
					)
				: undefined,
		[activeVirtualGrouping, sortedFilteredSessions]
	);
	const selectGroupingMode = useCallback((id: string) => {
		setGroupingMode(id);
		void window.maestro.settings.set('leftSidebarGroupingMode', id);
	}, []);

	const { orderedGroups, childrenByParentId } = useMemo(() => {
		// `groupById` stays COMPLETE - it resolves a nested group's parent, and a
		// child whose parent is suppressed still has to find it to know it is
		// nested. Only the rendered list is narrowed.
		const groupById = new Map(sortedGroups.map((group) => [group.id, group]));
		const visibleGroups =
			hiddenGroupIds.size > 0
				? sortedGroups.filter((group) => !hiddenGroupIds.has(group.id))
				: sortedGroups;
		return orderLeftBarGroups(visibleGroups, groupById, groupsPlusEnabled, stationsByGroupId);
	}, [groupsPlusEnabled, sortedGroups, hiddenGroupIds, stationsByGroupId]);

	const hiddenGroupCount = useMemo(() => countHiddenGroups(sortedGroups), [sortedGroups]);

	// Every group that is parked, whether by its own flag or by its parent's.
	// The fade reads this rather than `group.hidden`: a child renders as its own
	// sibling row, so its parent's opacity never reaches it, and a revealed
	// child drawn at full strength looks like a group that was never hidden.
	const parkedGroupIds = useMemo(() => collectHiddenGroupIds(sortedGroups), [sortedGroups]);

	// The group sections this window draws. The primary draws every group (empty
	// ones included - it owns the fleet). A secondary draws only the groups that
	// hold an agent it owns, so a group moved here with "Move Group to Window"
	// arrives as a group instead of being flattened; a parent stays when only its
	// subgroup holds owned agents. With no owned grouped agents it falls back to
	// the flat focused list.
	const displayGroups = useMemo(() => {
		if (!isSecondaryWindow) return orderedGroups;
		const ownedGroupIds = new Set<string>();
		for (const group of [...orderedGroups].reverse()) {
			if (
				stationsByGroupId.has(group.id) ||
				sortedGroupSessionsById.get(group.id)?.length ||
				(childrenByParentId.get(group.id) ?? []).some((child) => ownedGroupIds.has(child.id))
			)
				ownedGroupIds.add(group.id);
		}
		return orderedGroups.filter((group) => ownedGroupIds.has(group.id));
	}, [
		isSecondaryWindow,
		orderedGroups,
		sortedGroupSessionsById,
		childrenByParentId,
		stationsByGroupId,
	]);
	const hasDisplayGroups =
		stationsByGroupId.size > 0 ||
		(isSecondaryWindow ? displayGroups.length > 0 : groups.length > 0);

	// ---------------------------------------------------------------------------
	// What the list draws. Every section decision below is read by BOTH the JSX
	// and the published row order (sidebarNavStore.visibleRows) that Cmd+[ /
	// Cmd+] walks, so the shortcut can only ever step onto a row on screen.
	// ---------------------------------------------------------------------------
	const showArchivedGroupChats = useUIStore((s) => s.showArchivedGroupChats);
	const worktreeChildrenFor = useCallback(
		(session: Session): Session[] =>
			sidebarWorktreeChildren(sortedWorktreeChildrenByParentId.get(session.id) ?? [], {
				showUnreadAgentsOnly,
				activeSessionId,
				attentionCtx,
			}),
		[sortedWorktreeChildrenByParentId, showUnreadAgentsOnly, activeSessionId, attentionCtx]
	);
	const pianolaRowDrawn = !!(pianolaEnabled && pianolaSession);
	const starredSectionDrawn =
		showStarredSessionsSection &&
		starredSectionPassesUnreadFilter({ showUnreadAgentsOnly, showStarredInUnreadFilter }) &&
		!isSecondaryWindow &&
		starredItems.length > 0;
	const bookmarksSectionDrawn =
		bookmarkedSessions.length > 0 && !showUnreadAgentsOnly && !isSecondaryWindow;
	const renderStudioThreadsSection = studio && !isSecondaryWindow && !activeVirtualGrouping;
	// Studio draws every row once: a pinned thread or agent is under Pinned and
	// leaves its project or group until it is unpinned.
	const pinnedIds = useMemo(
		() => new Set(studio && bookmarksSectionDrawn ? sortedBookmarkedSessions.map((s) => s.id) : []),
		[studio, bookmarksSectionDrawn, sortedBookmarkedSessions]
	);
	const studioSavedProjects = useStudioThreadsStore((s) => s.projectFolders);
	const studioCollapsedProjects = useStudioThreadsStore((s) => s.collapsedProjects);
	const statusContext = useStudioStatusContext(attentionCtx);
	const isDrawnActive = useCallback(
		(id: string) =>
			id === activeSessionId && !activeGroupChatId && sidebarExtraSelection?.kind !== 'starred',
		[activeSessionId, activeGroupChatId, sidebarExtraSelection]
	);
	const statusOf = useCallback(
		(session: Session) => studioStatusIn(session, statusContext, isDrawnActive(session.id)),
		[statusContext, isDrawnActive]
	);
	// Studio gathers the threads and agents that wait for a person above the list,
	// from wherever they live: a project, a group, Pinned or under a parent.
	// Threads actively watched by Pianola are owned by Pianola's Needs You inbox,
	// so Studio excludes them from its Needs Your Input dock to avoid double-surfacing.
	const { held: listHeld, handlers: listHoldHandlers } = useListHeld();
	const pianolaWatchedIds = usePianolaWatchedIds();
	const pulseCandidates = useMemo(
		() => (studio ? liveSessions.filter((s) => !isArchivedConversation(s)) : []),
		[studio, liveSessions]
	);
	const attentionCandidates = useMemo(
		() => pulseCandidates.filter((s) => s.isPianola || !pianolaWatchedIds.has(s.id)),
		[pulseCandidates, pianolaWatchedIds]
	);
	const attentionItems = useStudioAttention(attentionCandidates, statusOf, listHeld);
	const attentionKey = attentionItems.map(({ session }) => session.id).join();
	const attentionIds = useMemo(
		() => new Set(attentionKey ? attentionKey.split(',') : []),
		[attentionKey]
	);
	const [attentionOpen, setAttentionOpen] = useState(false);
	const rowTravel = useRowTravel(attentionKey);
	/** What is left of a list once the rows drawn above it are taken out. */
	const withoutAttention = useCallback(
		(list: readonly Session[]) => list.filter((s) => !attentionIds.has(s.id)),
		[attentionIds]
	);
	// The order a held list was drawn in, so work that starts or ends meanwhile
	// does not move a row from under the pointer.
	const drawnOrder = useRef(new Map<string, number>());
	const studioConversationSessions = useMemo(
		() =>
			renderStudioThreadsSection
				? sortedFilteredSessions.filter(
						(s) =>
							isStudioProjectThread(s) &&
							!isArchivedConversation(s) &&
							!pinnedIds.has(s.id) &&
							(s.id === activeSessionId ||
								!isUntouchedThread(s) ||
								sortedWorktreeChildrenByParentId.has(s.id))
					)
				: [],
		[
			renderStudioThreadsSection,
			sortedFilteredSessions,
			pinnedIds,
			activeSessionId,
			sortedWorktreeChildrenByParentId,
		]
	);
	const [showArchivedThreads, setShowArchivedThreads] = useState(false);
	const archivedConversationSessions = useMemo(
		() =>
			sortedFilteredSessions
				.filter((s) => isArchivedConversation(s))
				.sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0)),
		[sortedFilteredSessions]
	);
	/** Whether a parent still has a row here: its own, or one of a worktree it leaves behind. */
	const keepsRow = (s: Session) =>
		!attentionIds.has(s.id) || withoutAttention(worktreeChildrenFor(s)).length > 0;
	const pinnedBelowAttention = bookmarksSectionDrawn
		? sortedBookmarkedSessions.filter(keepsRow)
		: [];
	const drawnBelowThreads = useCallback(
		(s: Session) =>
			!isArchivedConversation(s) &&
			!pinnedIds.has(s.id) &&
			!(renderStudioThreadsSection && isStudioProjectThread(s)),
		[renderStudioThreadsSection, pinnedIds]
	);
	const flatAgentSessions = useMemo(
		() => sortedFilteredSessions.filter(drawnBelowThreads),
		[sortedFilteredSessions, drawnBelowThreads]
	);
	const ungroupedAgentSessions = useMemo(
		() => sortedUngroupedSessions.filter(drawnBelowThreads),
		[sortedUngroupedSessions, drawnBelowThreads]
	);
	const ungroupedAgentParentSessions = useMemo(
		() => sortedUngroupedParentSessions.filter(drawnBelowThreads),
		[sortedUngroupedParentSessions, drawnBelowThreads]
	);
	const drawnGroupSessionsById = useMemo(() => {
		if (pinnedIds.size === 0) return sortedGroupSessionsById;
		return new Map(
			[...sortedGroupSessionsById].map(([id, members]) => [
				id,
				members.filter((s) => !pinnedIds.has(s.id)),
			])
		);
	}, [sortedGroupSessionsById, pinnedIds]);
	const [olderShown, setOlderShown] = useState<ReadonlySet<string>>(new Set());
	const studioThreadGroups = useMemo((): StudioProjectView[] => {
		if (!renderStudioThreadsSection) return [];
		if (!listHeld) {
			drawnOrder.current = new Map(
				studioConversationSessions.map((s) => [s.id, getSessionOrderTimestamp(s)])
			);
		}
		return groupConversationsByProject(
			studioConversationSessions,
			showUnreadAgentsOnly ? [] : studioSavedProjects,
			(s) => drawnOrder.current.get(s.id) ?? getSessionOrderTimestamp(s)
		).flatMap((project) => {
			const held = project.threads.flatMap((thread) =>
				withoutAttention([thread, ...worktreeChildrenFor(thread)])
			);
			// A project whose every thread is drawn above has nothing left to head.
			if (held.length === 0 && project.threads.length > 0) return [];
			const hasNews = (s: Session) => isDrawnActive(s.id) || statusOf(s) !== null;
			const recent = recentProjectThreads(
				project.threads,
				// A worktree is drawn below its parent, so it goes out of sight with it.
				(s) =>
					hasNews(s) || !!s.bookmarked || withoutAttention(worktreeChildrenFor(s)).some(hasNews)
			);
			const all = olderShown.has(project.key) || !!deferredSessionFilter;
			return [
				{
					...project,
					held,
					threads: all ? project.threads : recent,
					olderCount: all ? 0 : project.threads.length - recent.length,
					showsOlder: olderShown.has(project.key) && recent.length < project.threads.length,
				},
			];
		});
	}, [
		renderStudioThreadsSection,
		studioConversationSessions,
		showUnreadAgentsOnly,
		studioSavedProjects,
		listHeld,
		withoutAttention,
		worktreeChildrenFor,
		isDrawnActive,
		statusOf,
		olderShown,
		deferredSessionFilter,
	]);
	const toggleOlderThreads = useCallback((projectKey: string) => {
		setOlderShown((shown) => {
			const next = new Set(shown);
			if (!next.delete(projectKey)) next.add(projectKey);
			return next;
		});
	}, []);

	// The rail has no project expanders. Keep every thread reachable, in
	// project order, with the same branches beneath it as the full Left Bar.
	const railSessions = useMemo(() => {
		if (leftSidebarOpen || !renderStudioThreadsSection) return sortedSessions;
		// Whoever waits comes first here too.
		const rows: Session[] = attentionItems.map(({ session }) => session);
		const threads = new Set<string>();
		for (const project of studioThreadGroups) {
			for (const thread of project.threads) {
				threads.add(thread.id);
				rows.push(...withoutAttention([thread]));
				if (sidebarWorktreesExpanded(thread, showUnreadAgentsOnly)) {
					rows.push(...withoutAttention(worktreeChildrenFor(thread)));
				}
			}
		}
		for (const row of sortedSessions) {
			if (threads.has(row.parentSessionId ?? row.id) || attentionIds.has(row.id)) continue;
			if (row.id === activeSessionId || !isUntouchedThread(row)) rows.push(row);
		}
		return rows;
	}, [
		leftSidebarOpen,
		renderStudioThreadsSection,
		sortedSessions,
		studioThreadGroups,
		showUnreadAgentsOnly,
		worktreeChildrenFor,
		activeSessionId,
		attentionItems,
		attentionIds,
		withoutAttention,
	]);
	const visibleRailSessions = useMemo(() => {
		if (leftSidebarOpen) return [];
		if (!showUnreadAgentsOnly) return railSessions.filter((s) => !isArchivedConversation(s));
		// The unread filter unfolds every parent, so the rail has to see the children
		// `railSessions` leaves out of a folded parent, and it asks the same shared
		// predicate as the expanded list (a parent stays while a child needs attention).
		return withFoldedWorktreeChildren(railSessions, sortedWorktreeChildrenByParentId).filter(
			(s) =>
				!isArchivedConversation(s) &&
				passesUnreadFilter(s, {
					showUnreadAgentsOnly,
					activeSessionId,
					worktreeChildren: sortedWorktreeChildrenByParentId.get(s.id),
					headlessCounts: attentionCtx.headlessCounts,
					batchSessionIds: attentionCtx.batchSessionIds,
					stuckOutageIds: attentionCtx.stuckOutageIds,
				})
		);
	}, [
		leftSidebarOpen,
		railSessions,
		showUnreadAgentsOnly,
		activeSessionId,
		attentionCtx,
		sortedWorktreeChildrenByParentId,
	]);

	const groupSectionLayouts = useMemo(
		() =>
			layoutGroupSections(
				activeVirtualGrouping
					? displayGroups.filter((group) => !!stationRemoteOfGroup(group.id))
					: displayGroups,
				{
					sessionsByGroupId: drawnGroupSessionsById,
					childrenByParentId,
					showUnreadAgentsOnly,
					alwaysShowGroupIds: stationsByGroupId,
				}
			),
		[
			displayGroups,
			drawnGroupSessionsById,
			childrenByParentId,
			showUnreadAgentsOnly,
			activeVirtualGrouping,
			stationsByGroupId,
		]
	);
	const virtualGroupSectionLayouts = useMemo(
		() =>
			virtualGrouping
				? layoutVirtualGroupSections(
						virtualGrouping,
						virtualCollapsed,
						sortedFilteredSessions.filter((s) => !isArchivedConversation(s) && !pinnedIds.has(s.id))
					)
				: [],
		[virtualGrouping, virtualCollapsed, sortedFilteredSessions, pinnedIds]
	);

	// 'flat' when no groups are drawn, 'folder' for the Ungrouped Agents folder.
	// Studio always heads its ungrouped agents, as "Agents".
	const ungroupedLayout: 'flat' | 'folder' | 'none' = activeVirtualGrouping
		? 'none'
		: studio
			? ungroupedAgentSessions.some(keepsRow)
				? 'folder'
				: 'none'
			: sessions.length > 0 && !hasDisplayGroups
				? 'flat'
				: hasDisplayGroups && ungroupedAgentSessions.length > 0
					? 'folder'
					: 'none';
	const groupChatSectionDrawn =
		!!(
			onNewGroupChat &&
			onOpenGroupChat &&
			onEditGroupChat &&
			onRenameGroupChat &&
			onDeleteGroupChat
		) &&
		liveSessions.filter((s) => s.toolType !== 'terminal').length >= 2 &&
		(!studio || groupChats.length > 0);

	const setSidebarGroupCollapsed = useCallback(
		(groupId: string, collapsed: boolean) => {
			if (stationRemoteOfGroup(groupId)) return setStationGroupCollapsed(groupId, collapsed);
			toggleGroup(groupId);
			return true;
		},
		[toggleGroup]
	);
	const setVirtualGroupCollapsed = useCallback((groupId: string, collapsed: boolean) => {
		setVirtualCollapsed((previous) => ({ ...previous, [groupId]: collapsed }));
		return true;
	}, []);

	/** The key a row has where it lives, for one drawn above the list instead. */
	const homeNavKey = useCallback(
		(session: Session): string => {
			const parent = session.parentSessionId;
			const variant: SidebarRowVariant = pinnedIds.has(parent ?? session.id) ? 'bookmark' : 'group';
			return parent
				? sidebarChildNavKey(variant, session.id, session.groupId)
				: sidebarNavKey(variant, session.id, session.groupId);
		},
		[pinnedIds]
	);

	const navigationSections = useMemo(() => {
		if (!leftSidebarOpen)
			return [
				{
					id: 'rail',
					rows: visibleRailSessions.map(({ id }) => ({ type: 'session' as const, id, navKey: '' })),
					collapsed: false,
				},
			];
		const sections: SidebarNavigationSection[] = [];
		const drawnWorktreeChildren = (parent: Session) =>
			onToggleWorktreeExpanded &&
			(sidebarWorktreesExpanded(parent, showUnreadAgentsOnly) || attentionIds.has(parent.id))
				? withoutAttention(worktreeChildrenFor(parent))
				: [];
		if (attentionItems.length > 0) {
			const { rows, folds } = visibleAttention(attentionItems, attentionOpen);
			sections.push({
				id: 'attention',
				rows: rows.map(({ session }) => ({
					type: 'session',
					id: session.id,
					navKey: homeNavKey(session),
				})),
				controlIds: folds ? ['sidebar-attention-more'] : undefined,
				collapsed: false,
			});
		}
		const addAgentSection = (
			id: string,
			section: SidebarSessionSection,
			collapsed = false,
			setCollapsed?: SidebarNavigationSection['setCollapsed'],
			parentSectionId?: string,
			extraControlIds?: string[]
		) => {
			const rows = buildSidebarRowOrder({
				starredItems: [],
				sections: [section],
				drawnWorktreeChildren,
				groupChats: [],
				drawnElsewhere: attentionIds,
			});
			const controlIds = extraControlIds
				? [`sidebar-header:${id}`, ...extraControlIds]
				: setCollapsed && rows.length === 0
					? [`sidebar-header:${id}`]
					: undefined;
			sections.push({ id, parentSectionId, rows, collapsed, setCollapsed, controlIds });
		};
		if (pianolaRowDrawn && pianolaSession) {
			addAgentSection('pianola', { variant: 'flat', sessions: [pianolaSession] });
		}
		if (starredSectionDrawn) {
			const rows = buildSidebarRowOrder({
				starredItems,
				sections: [],
				drawnWorktreeChildren,
				groupChats: [],
				drawnElsewhere: attentionIds,
			});
			sections.push({
				id: 'starred',
				rows,
				collapsed: isPinnedSectionCollapsed(starredSectionCollapsed, studio),
			});
		}
		if (bookmarksSectionDrawn) {
			addAgentSection(
				'bookmarks',
				{ variant: 'bookmark', sessions: sortedBookmarkedSessions },
				isPinnedSectionCollapsed(bookmarksCollapsed, studio)
			);
		}
		if (renderStudioThreadsSection) {
			// A project's header and "+" come before its threads, as drawn. The
			// header holds no rows, so the arrows can stop on a collapsed project.
			for (const project of studioThreadGroups) {
				const id = `studioProject:${project.key}`;
				const headerControlId = `sidebar-header:${id}`;
				const collapsed = !!studioCollapsedProjects[project.key];
				const setCollapsed = (next: boolean) => {
					useStudioThreadsStore.getState().setProjectCollapsed(project.key, next);
					return true;
				};
				sections.push(
					{
						id,
						rows: [],
						controlIds: project.canCreateQuickThread
							? [headerControlId, `sidebar-new-thread:${project.key}`]
							: [headerControlId],
						collapsed,
						setCollapsed,
					},
					{
						id: `studioProjectThreads:${project.key}`,
						parentSectionId: id,
						rows: buildSidebarRowOrder({
							starredItems: [],
							sections: [{ variant: 'flat', sessions: project.threads }],
							drawnWorktreeChildren,
							groupChats: [],
							drawnElsewhere: attentionIds,
						}),
						controlIds:
							project.olderCount > 0 || project.showsOlder
								? [`sidebar-older:${project.key}`]
								: undefined,
						collapsed,
						setCollapsed,
						headerControlId,
					}
				);
			}
		}
		for (const { group, parent, collapsed, sessions } of virtualGroupSectionLayouts) {
			addAgentSection(
				`group:${group.id}`,
				{ variant: 'group', useSavedGroup: true, sessions },
				collapsed,
				(next) => setVirtualGroupCollapsed(group.id, next),
				parent ? `group:${parent.id}` : undefined
			);
		}
		for (const { group, parentGroupId, expanded, sessions } of groupSectionLayouts) {
			const station = stationsByGroupId.get(group.id);
			addAgentSection(
				`group:${group.id}`,
				{ variant: 'group', groupId: group.id, sessions },
				!expanded,
				(next) => setSidebarGroupCollapsed(group.id, next),
				parentGroupId ? `group:${parentGroupId}` : undefined,
				station
					? [
							...(station.status === 'Connected' ? [`sidebar-new-agent:${group.id}`] : []),
							`sidebar-unlink:${group.id}`,
						]
					: stationRemoteOfGroup(group.id)
						? []
						: undefined
			);
		}
		if (ungroupedLayout === 'flat') {
			addAgentSection('flat', { variant: 'flat', sessions: flatAgentSessions });
		} else if (ungroupedLayout === 'folder') {
			addAgentSection(
				'ungrouped',
				{ variant: 'ungrouped', sessions: ungroupedAgentSessions },
				ungroupedCollapsed
			);
		}
		if (groupChatSectionDrawn) {
			const rows = buildSidebarRowOrder({
				starredItems: [],
				sections: [],
				drawnWorktreeChildren,
				groupChats: selectVisibleGroupChats(groupChats, {
					sortAlphabetical: groupChatSortAlphabetical,
					showArchived: showArchivedGroupChats,
					showUnreadAgentsOnly,
					activeGroupChatId,
					isChatBusy: (id) => isGroupChatBusy(id, groupChatBusySnapshot),
					isChatUnread: (id) => unreadGroupChatIds.has(id),
				}),
			});
			sections.push({ id: 'groupChats', rows, collapsed: !groupChatsExpanded });
		}
		if (studio && archivedConversationSessions.length > 0) {
			sections.push({
				id: 'studioArchived',
				rows: [],
				controlIds: [
					'sidebar-archived-toggle',
					...(showArchivedThreads
						? archivedConversationSessions.map((s) => `sidebar-archived:${s.id}`)
						: []),
				],
				collapsed: false,
			});
		}
		return sections;
	}, [
		leftSidebarOpen,
		visibleRailSessions,
		studio,
		attentionItems,
		attentionOpen,
		attentionIds,
		withoutAttention,
		homeNavKey,
		pianolaRowDrawn,
		pianolaSession,
		bookmarksSectionDrawn,
		bookmarksCollapsed,
		sortedBookmarkedSessions,
		renderStudioThreadsSection,
		studioThreadGroups,
		studioCollapsedProjects,
		archivedConversationSessions,
		showArchivedThreads,
		activeVirtualGrouping,
		virtualGroupSectionLayouts,
		groupSectionLayouts,
		stationsByGroupId,
		setVirtualGroupCollapsed,
		setSidebarGroupCollapsed,
		ungroupedLayout,
		ungroupedCollapsed,
		flatAgentSessions,
		ungroupedAgentSessions,
		starredSectionDrawn,
		starredSectionCollapsed,
		starredItems,
		onToggleWorktreeExpanded,
		showUnreadAgentsOnly,
		worktreeChildrenFor,
		groupChatSectionDrawn,
		groupChatsExpanded,
		groupChats,
		groupChatSortAlphabetical,
		showArchivedGroupChats,
		activeGroupChatId,
		groupChatBusySnapshot,
		unreadGroupChatIds,
	]);
	// Publish before paint so keyboard actions see the same layout as the sidebar.
	const setNavigationSections = useSidebarNavStore((s) => s.setNavigationSections);
	useLayoutEffect(() => {
		setNavigationSections(navigationSections);
	}, [navigationSections, setNavigationSections]);
	useLayoutEffect(() => () => setNavigationSections(null), [setNavigationSections]);

	// PERF: Cached callback maps to prevent SessionItem re-renders.
	// These Maps store stable function references keyed by session id. They only
	// depend on the *set of session ids* - not on per-session field changes - so
	// rebuilding them on every sidebar field change (state/name/etc.) was
	// wasted work that broke SessionItem's React.memo bail-out (5 × N closures
	// per flush). Key off a derived id signature instead.
	const sessionIdsKey = useMemo(() => sessions.map((s) => s.id).join('|'), [sessions]);

	// Read sessions through a ref inside the memos so the deps stay tied to the
	// id-set (sessionIdsKey) rather than the array reference. The handlers care
	// only about the *set of session ids*, not about per-session field changes.
	const sessionsRef = useRef(sessions);
	sessionsRef.current = sessions;

	// Read cross-window ownership through a ref so the cached select handlers stay
	// stable (keyed only on the session-id set, to preserve SessionItem's memo
	// bail-out) yet always consult the latest ownership when actually clicked.
	const getSessionWindowRef = useRef(windowCtx?.getSessionWindow);
	getSessionWindowRef.current = windowCtx?.getSessionWindow;

	// Studio's rows hand back their id, so one callback serves them all.
	const selectStudioRow = useCallback(
		(id: string) => {
			const otherWindow = getSessionWindowRef.current?.(id);
			if (otherWindow) {
				void window.maestro.windows.focusWindow(otherWindow.windowId);
				return;
			}
			setActiveSessionId(id);
			jumpToOpenRequest(id);
		},
		[setActiveSessionId]
	);
	// Pulse pills jump to an open permission request when one exists, or otherwise
	// bring the thread's AI conversation on screen even if it was last on a file/terminal/browser tab.
	const selectPulseThread = useCallback((id: string) => {
		const otherWindow = getSessionWindowRef.current?.(id);
		if (otherWindow) {
			void window.maestro.windows.focusWindow(otherWindow.windowId);
			return;
		}
		if (!jumpToOpenRequest(id)) {
			jumpToAgent(id);
		}
	}, []);
	const archiveStudioRow = useCallback((id: string) => void archiveConversation(id), []);
	const restoreStudioRow = useCallback((id: string) => void unarchiveConversation(id), []);
	const prefetchTimer = useRef<ReturnType<typeof setTimeout>>();
	useEffect(() => () => clearTimeout(prefetchTimer.current), []);
	// A browser loads a transcript when it is opened; resting on a row starts that early.
	const prefetchOnHover = useCallback((session: Session, inside: boolean) => {
		clearTimeout(prefetchTimer.current);
		if (!inside || !isWebDesktop() || !session.deferredContent?.tabIds.length) return;
		prefetchTimer.current = setTimeout(() => requestPrefetchSession(session.id), 120);
	}, []);

	const buildSessionHandlerMap = <T,>(factory: (id: string) => T) =>
		new Map(sessionsRef.current.map((s) => [s.id, factory(s.id)] as const));

	const selectHandlers = useMemo(
		() =>
			buildSessionHandlerMap((id) => () => {
				// Agent lives in another window: focus that window instead of stealing
				// it (single-window-per-agent). Otherwise select it here as before.
				const otherWindow = getSessionWindowRef.current?.(id);
				if (otherWindow) {
					void window.maestro.windows.focusWindow(otherWindow.windowId);
					return;
				}
				setActiveSessionId(id);
			}),
		[sessionIdsKey, setActiveSessionId]
	);

	const dragStartHandlers = useMemo(
		() => buildSessionHandlerMap((id) => () => handleDragStart(id)),
		[sessionIdsKey, handleDragStart]
	);

	const contextMenuHandlers = useMemo(
		() => buildSessionHandlerMap((id) => (e: React.MouseEvent) => handleContextMenu(e, id)),
		[sessionIdsKey, handleContextMenu]
	);

	const finishRenameHandlers = useMemo(
		() => buildSessionHandlerMap((id) => (newName: string) => finishRenamingSession(id, newName)),
		[sessionIdsKey, finishRenamingSession]
	);

	const toggleBookmarkHandlers = useMemo(
		() => buildSessionHandlerMap((id) => () => toggleBookmark(id)),
		[sessionIdsKey, toggleBookmark]
	);

	// `onStartRename` was the one row prop still built inline, so every row got a
	// fresh callback identity on each SessionList render and SessionItem's memo
	// bail-out never fired - undoing the maps above. Collapsing/expanding a
	// sidebar folder or an agent group re-renders this component, so a toggle
	// that changes nothing about the rows still re-rendered every visible agent
	// (a dozen icons and ~11 store subscriptions each) (#1186). Rename keys are
	// per-row strings (they encode the variant), so cache one callback per key;
	// the cache resets when the session id-set changes.
	const startRenamingSessionRef = useRef(startRenamingSession);
	startRenamingSessionRef.current = startRenamingSession;

	const getStartRenameHandler = useMemo(() => {
		const cache = new Map<string, () => void>();
		return (renameKey: string) => {
			let handler = cache.get(renameKey);
			if (!handler) {
				handler = () => startRenamingSessionRef.current(renameKey);
				cache.set(renameKey, handler);
			}
			return handler;
		};
	}, [sessionIdsKey]);

	// Same story for the grouped rows' drop target: an inline
	// `() => handleDropOnGroup(group.id)` per row per render. Keyed on the group
	// id-set so a collapse/expand toggle (which only flips `collapsed`) reuses it.
	const groupIdsKey = useMemo(() => groups.map((g) => g.id).join('|'), [groups]);

	const dropOnGroupHandlers = useMemo(() => {
		const map = new Map<string, () => void>();
		if (groupIdsKey) {
			groupIdsKey.split('|').forEach((id) => {
				map.set(id, () => handleDropOnGroup(id));
			});
		}
		return map;
	}, [groupIdsKey, handleDropOnGroup]);

	// Threads and agents share the same branch rows, including their keyboard targets.
	const renderWorktreeChildren = (
		session: Session,
		worktreeChildren: Session[],
		variant: SidebarRowVariant = 'flat',
		navGroupId?: string,
		dragDisabled = false
	) => (
		<div
			className="tree-children overflow-hidden"
			style={
				{
					'--tree-line-color': `${theme.colors.accent}30`,
					'--tree-bg-color': theme.colors.bgSidebar,
				} as React.CSSProperties
			}
		>
			{worktreeChildren.map((child) => {
				const childNavKey = sidebarChildNavKey(variant, child.id, navGroupId);
				const childGlobalIdx =
					navIndexMap?.get(childNavKey) ?? sortedSessionIndexById.get(child.id) ?? -1;
				const isChildKeyboardSelected =
					activeFocus === 'sidebar' &&
					!sidebarExtraSelection &&
					childGlobalIdx === selectedSidebarIndex;
				return (
					<div key={`worktree-${session.id}-${child.id}`} className="tree-child">
						<SessionItem
							session={child}
							variant="worktree"
							theme={theme}
							displayPrefs={sessionItemDisplayPrefs}
							navDomKey={childGlobalIdx >= 0 ? `idx:${childGlobalIdx}` : undefined}
							isActive={
								activeSessionId === child.id &&
								!activeGroupChatId &&
								sidebarExtraSelection?.kind !== 'starred'
							}
							isKeyboardSelected={isChildKeyboardSelected}
							isDragging={draggingSessionId === child.id}
							isEditing={editingSessionId === `worktree-${session.id}-${child.id}`}
							leftSidebarOpen={leftSidebarOpen}
							gitFileCount={getFileCount(child.id)}
							isInBatch={activeBatchSessionIds.includes(child.id)}
							jumpNumber={getSessionJumpNumber(child.id)}
							cueSubscriptionCount={cueSessionMap.get(child.id)?.count}
							cueActiveRun={cueSessionMap.get(child.id)?.active}
							cueFailingCount={cueSessionMap.get(child.id)?.failing}
							wizardActive={wizardActiveSessions.has(child.id)}
							wizardGeneratingDocs={!!wizardActiveSessions.get(child.id)?.isGeneratingDocs}
							otherWindowNumber={windowCtx?.getSessionWindow(child.id)?.windowNumber}
							dragDisabled={dragDisabled}
							onSelect={selectHandlers.get(child.id)!}
							onDragStart={dragStartHandlers.get(child.id)!}
							onContextMenu={contextMenuHandlers.get(child.id)!}
							onFinishRename={finishRenameHandlers.get(child.id)!}
							onStartRename={getStartRenameHandler(`worktree-${session.id}-${child.id}`)}
							onToggleBookmark={toggleBookmarkHandlers.get(child.id)!}
						/>
					</div>
				);
			})}
		</div>
	);

	/** One row of Studio's Left Bar, wherever it is drawn. */
	const renderStudioRow = (
		session: Session,
		options: {
			navKey: string;
			keyPrefix: string;
			reason?: string;
			group?: Group;
			isBranch?: boolean;
			branches?: Session[];
			dragDisabled?: boolean;
			onDrop?: () => void;
		}
	) => {
		const { id } = session;
		const index = navIndexMap?.get(options.navKey) ?? sortedSessionIndexById.get(id) ?? -1;
		const renameKey = `${options.keyPrefix}-${id}`;
		const cue = cueSessionMap.get(id);
		const isThread = isConversationSession(session);
		return (
			<StudioRow
				key={renameKey}
				session={session}
				theme={theme}
				prefs={sessionItemDisplayPrefs}
				status={statusOf(session)}
				age={studioActivityAge(getSessionActivityTimestamp(session))}
				isActive={isDrawnActive(id)}
				isKeyboardSelected={
					activeFocus === 'sidebar' && !sidebarExtraSelection && index === selectedSidebarIndex
				}
				navDomKey={index >= 0 ? `idx:${index}` : undefined}
				reason={options.reason}
				group={options.group}
				jumpNumber={getSessionJumpNumber(id)}
				branchCount={options.branches?.length}
				branchesOpen={sidebarWorktreesExpanded(session, showUnreadAgentsOnly)}
				isBranch={options.isBranch}
				phone={isPhone}
				gitFileCount={getFileCount(id)}
				cueCount={cue?.count}
				cueActive={cue?.active}
				cueFailing={cue?.failing}
				wizardActive={wizardActiveSessions.has(id)}
				wizardGeneratingDocs={!!wizardActiveSessions.get(id)?.isGeneratingDocs}
				windowNumber={windowCtx?.getSessionWindow(id)?.windowNumber}
				isEditing={editingSessionId === renameKey}
				isDragging={draggingSessionId === id}
				archiveBlocker={
					isThread ? archiveConversationBlocker(session, getWorktreeChildren(id)) : undefined
				}
				onSelect={selectStudioRow}
				onToggleBranches={showUnreadAgentsOnly ? undefined : onToggleWorktreeExpanded}
				onArchive={isThread && !session.parentSessionId ? archiveStudioRow : undefined}
				onContextMenu={handleContextMenu}
				onFinishRename={finishRenamingSession}
				onStartRename={getStartRenameHandler(renameKey)}
				onHoverChange={prefetchOnHover}
				draggable={!options.dragDisabled}
				onDragStart={options.dragDisabled ? undefined : handleDragStart}
				onDragOver={options.dragDisabled ? undefined : handleDragOver}
				onDrop={options.dragDisabled ? undefined : (options.onDrop ?? handleUngroupedDrop)}
			/>
		);
	};

	const renderSessionWithWorktrees = (
		session: Session,
		variant: SidebarRowVariant,
		options: SidebarNavGroup & {
			keyPrefix: string;
			group?: Group;
			onDrop?: () => void;
		}
	) => {
		// When filtering unread, only worktree children that need attention (or are
		// active) are drawn, and the unread filter forces them open. Shared with the
		// published row order (sidebarRowOrder) so Cmd+[ / Cmd+] walks the same rows.
		const worktreeChildren = worktreeChildrenFor(session);
		const hasWorktrees = worktreeChildren.length > 0;
		const worktreesExpanded = sidebarWorktreesExpanded(session, showUnreadAgentsOnly);
		// Use navIndexMap for keyboard selection (context-aware: distinguishes bookmark vs group instances)
		const navGroupId = sidebarNavGroupId(session, options);
		const navKey = sidebarNavKey(variant, session.id, navGroupId);
		const globalIdx = navIndexMap?.get(navKey) ?? sortedSessionIndexById.get(session.id) ?? -1;
		const needsWorktreeWrapper = hasWorktrees && variant === 'flat';
		const effectiveVariant = needsWorktreeWrapper ? 'ungrouped' : variant;
		const dragDisabled =
			variant === 'bookmark' ||
			activeVirtualGrouping !== undefined ||
			!!stationRemoteOfGroup(options.groupId);

		if (studio) {
			// A parent that waits for you is drawn above; its worktrees stay here, as
			// rows of their own.
			const above = attentionIds.has(session.id);
			const branches = withoutAttention(worktreeChildren);
			return (
				<Fragment key={`${options.keyPrefix}-${session.id}`}>
					{!above &&
						renderStudioRow(session, {
							...options,
							navKey,
							branches: onToggleWorktreeExpanded ? branches : undefined,
							dragDisabled,
						})}
					{onToggleWorktreeExpanded &&
						(worktreesExpanded || above) &&
						branches.map((child) =>
							renderStudioRow(child, {
								navKey: sidebarChildNavKey(variant, child.id, navGroupId),
								keyPrefix: `worktree-${session.id}`,
								isBranch: !above,
								dragDisabled,
								onDrop: options.onDrop,
							})
						)}
				</Fragment>
			);
		}

		const sharedItemProps = (target: Session, rowIdx: number, renameKey: string) => ({
			session: target,
			theme,
			displayPrefs: sessionItemDisplayPrefs,
			navDomKey: rowIdx >= 0 ? `idx:${rowIdx}` : undefined,
			isActive:
				activeSessionId === target.id &&
				!activeGroupChatId &&
				sidebarExtraSelection?.kind !== 'starred',
			isKeyboardSelected:
				activeFocus === 'sidebar' && !sidebarExtraSelection && rowIdx === selectedSidebarIndex,
			isDragging: draggingSessionId === target.id,
			isEditing: editingSessionId === renameKey,
			leftSidebarOpen,
			gitFileCount: getFileCount(target.id),
			isInBatch: activeBatchSessionIds.includes(target.id),
			jumpNumber: getSessionJumpNumber(target.id),
			cueSubscriptionCount: cueSessionMap.get(target.id)?.count,
			cueActiveRun: cueSessionMap.get(target.id)?.active,
			cueFailingCount: cueSessionMap.get(target.id)?.failing,
			wizardActive: wizardActiveSessions.has(target.id),
			wizardGeneratingDocs: !!wizardActiveSessions.get(target.id)?.isGeneratingDocs,
			otherWindowNumber: windowCtx?.getSessionWindow(target.id)?.windowNumber,
			dragDisabled,
			onSelect: selectHandlers.get(target.id)!,
			onDragStart: dragStartHandlers.get(target.id)!,
			onContextMenu: contextMenuHandlers.get(target.id)!,
			onFinishRename: finishRenameHandlers.get(target.id)!,
			onStartRename: getStartRenameHandler(renameKey),
			onToggleBookmark: toggleBookmarkHandlers.get(target.id)!,
		});

		const content = (
			<>
				{/* Parent session - chevron in SessionItem toggles worktree expansion. */}
				<SessionItem
					{...sharedItemProps(session, globalIdx, `${options.keyPrefix}-${session.id}`)}
					variant={effectiveVariant}
					group={options.group}
					groupId={options.groupId}
					worktreeChildCount={worktreeChildren.length}
					onDragOver={handleDragOver}
					onDrop={options.onDrop || handleUngroupedDrop}
					onToggleWorktrees={onToggleWorktreeExpanded}
				/>

				{hasWorktrees &&
					onToggleWorktreeExpanded &&
					worktreesExpanded &&
					renderWorktreeChildren(session, worktreeChildren, variant, navGroupId, dragDisabled)}
			</>
		);

		// Wrap in left-bordered container for flat sessions with worktrees
		// Use ml-3 to align left edge, mr-3 minus the extra px-1 from ungrouped (px-4 vs px-3)
		if (needsWorktreeWrapper) {
			return (
				<div
					key={`${options.keyPrefix}-${session.id}`}
					className="border-l ml-3 mr-2 mb-1"
					style={{ borderColor: theme.colors.accent + '50' }}
				>
					{content}
				</div>
			);
		}

		return <div key={`${options.keyPrefix}-${session.id}`}>{content}</div>;
	};

	// Precomputed jump number map (1-9, 0=10th) for sessions based on position in visibleSessions
	const jumpNumberMap = useMemo(() => {
		if (!showSessionJumpNumbers) return new Map<string, string>();
		return buildSessionJumpSlotMap(visibleSessions);
	}, [showSessionJumpNumbers, visibleSessions]);

	const getSessionJumpNumber = (sessionId: string): string | null => {
		return jumpNumberMap.get(sessionId) ?? null;
	};

	const renderStarredRow = (item: StarredItem) => {
		// Not focus-gated: a starred row has no separate "active" highlight,
		// so this doubles as the indicator when Cmd+[ / Cmd+] (a global
		// shortcut, fired with focus on the main panel) lands here.
		const isStarredKeyboardSelected =
			sidebarExtraSelection?.kind === 'starred' && sidebarExtraSelection.key === item.key;
		// Open rows carry a tab, so they get the same deep link and unread
		// dot as the tab itself. A closed row has no tab for a link to open.
		const showUnread = item.kind === 'open' && item.hasUnread;
		const copyLink = () => {
			if (item.kind !== 'open') return;
			const link = buildSessionDeepLink(item.parentSessionId, item.tabId);
			void safeClipboardWrite(link).then((ok) => {
				if (ok) flashCopiedToClipboard(link);
			});
		};
		if (studio) {
			return (
				<div
					key={item.key}
					data-studio-row={`starred:${item.key}`}
					data-status={showUnread ? 'unread' : undefined}
					data-cursor={isStarredKeyboardSelected || undefined}
				>
					<button
						type="button"
						data-nav-key={`starred:${item.key}`}
						data-studio-row-open
						onClick={() => void activateStarredItem(item)}
						title={`${item.displayName}, starred tab in ${item.agentName}`}
					>
						<span data-studio-row-name>{item.displayName}</span>
						{showUnread && (
							<>
								<StudioStatusMark status="unread" theme={theme} />
								<span className="sr-only">{STUDIO_STATUS_WORDS.unread}</span>
							</>
						)}
						<span data-studio-row-side>{item.agentName}</span>
					</button>
					{item.kind === 'open' && (
						<span data-studio-row-actions>
							<button
								type="button"
								onClick={copyLink}
								title="Copy Deep Link"
								aria-label={`Copy deep link to ${item.displayName}`}
							>
								<Link2 size={14} />
							</button>
						</span>
					)}
				</div>
			);
		}
		return (
			<div
				key={item.key}
				className="group flex items-center hover:bg-white/5 transition-colors"
				style={{
					backgroundColor: isStarredKeyboardSelected ? theme.colors.bgActivity + '40' : undefined,
					boxShadow: isStarredKeyboardSelected
						? `inset 2px 0 0 0 ${theme.colors.accent}`
						: undefined,
				}}
			>
				<button
					type="button"
					data-nav-key={`starred:${item.key}`}
					onClick={() => void activateStarredItem(item)}
					className="flex-1 min-w-0 px-3 py-1.5 flex flex-col text-left"
					style={{ color: theme.colors.textMain }}
					title={`${item.displayName} - ${item.agentName}${showUnread ? ' (unread)' : ''}`}
				>
					<span className="flex items-center gap-1.5 text-sm min-w-0 w-full">
						<Star
							className="w-3 h-3 flex-shrink-0"
							fill={theme.colors.accent}
							stroke={theme.colors.accent}
						/>
						<span className="truncate">{item.displayName}</span>
						{showUnread && (
							<span
								className="w-1.5 h-1.5 rounded-full flex-shrink-0"
								style={{ backgroundColor: theme.colors.error }}
								title="Unread messages"
								data-testid="starred-unread-dot"
							/>
						)}
					</span>
					<span
						className="text-xs opacity-60 truncate ml-[1.125rem]"
						style={{ color: theme.colors.textDim }}
					>
						{item.agentName}
					</span>
				</button>
				{item.kind === 'open' && (
					<GhostIconButton
						onClick={copyLink}
						stopPropagation
						title="Copy Deep Link"
						ariaLabel={`Copy deep link to ${item.displayName}`}
						color={theme.colors.textDim}
						className="mr-2 flex-shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
						testId="starred-copy-link"
					>
						<Link2 className="w-3.5 h-3.5" />
					</GhostIconButton>
				)}
			</div>
		);
	};

	const renderCollapsedPills = (
		pillSessions: Session[],
		keyPrefix: string,
		onContainerClick: () => void
	) => {
		// Studio says in words what a closed group hides.
		if (studio) {
			return (
				<div data-studio-group-summary onClick={onContainerClick}>
					<StudioStatusSummary
						statuses={withoutAttention(
							pillSessions.flatMap((s) => [s, ...worktreeChildrenFor(s)])
						).map(statusOf)}
						theme={theme}
					/>
				</div>
			);
		}
		return (
			<CollapsedSessionPillRows
				sessions={pillSessions}
				keyPrefix={keyPrefix}
				maxPerRow={leftPanelCollapsedPillsPerRow}
				onContainerClick={onContainerClick}
				theme={theme}
				activeBatchSessionIds={activeBatchSessionIds}
				leftSidebarWidth={leftSidebarWidthState}
				contextWarningYellowThreshold={contextWarningYellowThreshold}
				contextWarningRedThreshold={contextWarningRedThreshold}
				getFileCount={getFileCount}
				getWorktreeChildren={getWorktreeChildren}
				setActiveSessionId={setActiveSessionId}
			/>
		);
	};

	const renderBookmarkRow = (session: Session) => {
		const group = groups.find((g) => g.id === session.groupId);
		return renderSessionWithWorktrees(session, 'bookmark', {
			keyPrefix: 'bookmark',
			group,
		});
	};

	useEffect(() => {
		if (!isXs || !leftSidebarOpen) return;
		const frame = requestAnimationFrame(() => {
			const activeEl = sidebarContainerRef?.current?.querySelector<HTMLElement>(
				'[data-row-active], [data-thread-active]'
			);
			// Studio's creation actions scroll with the list, so it moves only as far
			// as the active row needs.
			activeEl?.scrollIntoView({ block: studio ? 'nearest' : 'center', behavior: 'instant' });
		});
		return () => cancelAnimationFrame(frame);
	}, [isXs, leftSidebarOpen, activeSessionId, studio]);

	const studioActions = studio && leftSidebarOpen && !sessionFilterOpen && (
		<StudioSidebarTopActions
			theme={theme}
			onNewAgent={addNewSession}
			onSearch={() => setSessionFilterOpen(true)}
			showUnreadOnly={showUnreadAgentsOnly}
			hasNews={hasUnreadAgents}
			onToggleUnreadOnly={toggleShowUnreadAgentsOnly}
			unreadOnlyKeys={shortcuts.filterUnreadAgents?.keys}
		/>
	);

	const statusIconClass = leftSidebarOpen ? HEADER_ICON_CLASS : STATUS_CELL_CLASS;

	const [liveUrlCopied, setLiveUrlCopied] = useState(false);
	const liveUrlCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (liveUrlCopiedTimerRef.current) {
				clearTimeout(liveUrlCopiedTimerRef.current);
			}
		};
	}, []);

	const handleQuickCopyLiveUrl = useCallback(async () => {
		if (!isLiveMode) return;
		try {
			const [liveNamedTunnel, liveStableLink, liveTunnelStatus] = await Promise.all([
				namedTunnel
					? Promise.resolve(namedTunnel)
					: (window.maestro?.tunnel?.getNamedTunnel?.().catch(() => null) ?? Promise.resolve(null)),
				stableLink
					? Promise.resolve(stableLink)
					: (window.maestro?.tunnel?.getStableLink?.().catch(() => null) ?? Promise.resolve(null)),
				tunnelUrl
					? Promise.resolve({ isRunning: true, url: tunnelUrl })
					: (window.maestro?.tunnel?.getStatus?.().catch(() => null) ?? Promise.resolve(null)),
			]);

			const preferredUrl =
				liveStableLink?.url && !liveNamedTunnel
					? liveStableLink.url
					: liveTunnelStatus?.isRunning && liveTunnelStatus.url
						? liveTunnelStatus.url
						: webInterfaceUrl;

			if (!preferredUrl) return;
			const ok = await safeClipboardWrite(preferredUrl);
			if (ok) {
				setLiveUrlCopied(true);
				if (liveUrlCopiedTimerRef.current) {
					clearTimeout(liveUrlCopiedTimerRef.current);
				}
				liveUrlCopiedTimerRef.current = setTimeout(() => {
					setLiveUrlCopied(false);
				}, 1800);
			}
		} catch {
			// Best-effort clipboard copy.
		}
	}, [isLiveMode, namedTunnel, stableLink, tunnelUrl, webInterfaceUrl]);

	// The LIVE toggle and its overlay, drawn in the header or in the collapsed
	// rail's status strip. Hidden in the web-desktop bundle, where toggling it would kill the
	// webserver the user's browser is currently connected to.
	const liveToggle = !isWebDesktop() && (
		<div
			className={
				studio
					? 'ml-2 relative z-10 flex items-center gap-1'
					: `relative flex items-center gap-1 ${leftSidebarOpen ? 'shrink-0' : 'min-w-0 flex-1'}`
			}
			ref={liveOverlayRef}
			data-tour="remote-control"
			data-live={isLiveMode || undefined}
		>
			<button
				onClick={() => {
					if (!isLiveMode) {
						void toggleGlobalLive();
						setLiveOverlayOpen(true);
					} else {
						setLiveOverlayOpen(!liveOverlayOpen);
					}
				}}
				className={
					studio
						? `flex items-center gap-1.5 px-2 py-0.5 rounded text-2xs font-bold transition-colors ${
								isLiveMode
									? 'bg-green-500/20 text-green-500 hover:bg-green-500/30'
									: 'text-gray-500 hover:bg-white/10'
							}`
						: leftSidebarOpen
							? `flex items-center gap-1 px-2 py-1 rounded text-2xs font-bold transition-colors ${
									isLiveMode
										? 'bg-green-500/20 text-green-500 hover:bg-green-500/30'
										: 'text-gray-500 hover:bg-white/10'
								}`
							: `${statusIconClass} ${isLiveMode ? 'text-green-500' : 'text-gray-500'}`
				}
				aria-label={studio ? undefined : isLiveMode ? 'Web interface on' : 'Web interface off'}
				title={
					isLiveMode ? 'Web interface active - Click to show URL' : 'Click to enable web interface'
				}
			>
				{/* Static on purpose. Live mode is a standing state that can stay on
				    for days, so a pulse here never stops and keeps the window
				    producing frames for as long as it is on (a Nov 2026 field trace
				    logged ~75 animation invalidations a second on this one icon).
				    The green icon already says "live". */}
				{studio ? (
					<Radio className="w-3 h-3" />
				) : (
					<Radio className="w-[1.125rem] h-[1.125rem]" strokeWidth={1.8} />
				)}
				{studio && headerForm.liveLabel && (isLiveMode ? 'Live' : 'Web')}
			</button>

			{isLiveMode && leftSidebarOpen && (
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						void handleQuickCopyLiveUrl();
					}}
					className={
						studio
							? 'flex items-center justify-center self-stretch px-1.5 rounded bg-green-500/20 text-green-500 hover:bg-green-500/30 transition-colors'
							: 'flex items-center justify-center self-stretch px-1.5 rounded bg-green-500/20 text-green-500 hover:bg-green-500/30 transition-colors'
					}
					title={liveUrlCopied ? 'Copied Live URL!' : 'Copy Live URL'}
					aria-label="Copy Live URL"
					data-testid="live-copy-url-btn"
				>
					{liveUrlCopied ? (
						<Check className="w-3.5 h-3.5" strokeWidth={2.2} />
					) : (
						<Copy className="w-3.5 h-3.5" strokeWidth={2} />
					)}
				</button>
			)}

			{/* LIVE Overlay with URL and QR Code */}
			{isLiveMode && liveOverlayOpen && webInterfaceUrl && (
				<Suspense fallback={null}>
					<LiveOverlayPanel
						theme={theme}
						webInterfaceUrl={webInterfaceUrl}
						tunnelStatus={tunnelStatus}
						tunnelUrl={tunnelUrl}
						tunnelError={tunnelError}
						cloudflaredInstalled={cloudflaredInstalled}
						activeUrlTab={activeUrlTab}
						setActiveUrlTab={setActiveUrlTab}
						copyFlash={copyFlash}
						setCopyFlash={setCopyFlash}
						handleTunnelToggle={handleTunnelToggle}
						persistentWebLink={persistentWebLink}
						setPersistentWebLink={setPersistentWebLink}
						webInterfaceUseCustomPort={webInterfaceUseCustomPort}
						webInterfaceCustomPort={webInterfaceCustomPort}
						setWebInterfaceUseCustomPort={setWebInterfaceUseCustomPort}
						setWebInterfaceCustomPort={setWebInterfaceCustomPort}
						isLiveMode={isLiveMode}
						toggleGlobalLive={toggleGlobalLive}
						setLiveOverlayOpen={setLiveOverlayOpen}
						restartWebServer={restartWebServer}
						restartTunnel={restartTunnel}
						namedTunnel={namedTunnel}
						saveNamedTunnel={saveNamedTunnel}
						stableLink={stableLink}
						changeStableLink={changeStableLink}
						https={https}
						changeHttps={changeHttps}
					/>
				</Suspense>
			)}
		</div>
	);

	// The rail has room for three icons. The trophy yields to the two that wait
	// for the user, as it does in a narrow header.
	const railTrophy = !(liveToggle && agentModalCount > 0 && cueDecisionCount > 0);

	// The same icons in the same order in the open header and the collapsed rail.
	const statusIcons = !studio && (
		<>
			{(leftSidebarOpen ? headerForm.trophy : railTrophy) && (
				<AchievementBadgeButton theme={theme} iconClassName={statusIconClass} />
			)}
			{liveToggle}
			<AgentModalButton theme={theme} className={statusIconClass} />
			<CueDecisionIndicator theme={theme} count={cueDecisionCount} className={statusIconClass} />
		</>
	);

	return (
		<div
			ref={sidebarContainerRef}
			tabIndex={0}
			data-panel="left"
			data-collapsed={leftSidebarOpen ? 'false' : 'true'}
			data-hidden={leftSidebarHidden ? 'true' : 'false'}
			className={`${studio ? 'chrome-sheen border-r ' : ''}flex flex-col shrink-0 ${sidebarTransitionClass} outline-none relative z-20 maestro-side-panel maestro-side-panel--left`}
			style={
				{
					width: leftSidebarOpen ? `${leftSidebarWidthState}px` : '64px',
					// The drawer rule reads the open width from here (index.css).
					[SIDE_PANEL_WIDTH_CSS_VAR]: `${leftSidebarWidthState}px`,
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
					boxShadow:
						!studio && activeFocus === 'sidebar' && !activeGroupChatId
							? `inset -1px 0 0 ${theme.colors.accent}, inset 1px 0 0 ${theme.colors.accent}, inset 0 -1px 0 ${theme.colors.accent}`
							: undefined,
				} as React.CSSProperties
			}
			onPointerDownCapture={markLeftBarPointerInput}
			onContextMenu={(e) => {
				// The menu key fires on the focused element, which is this container
				// while the arrows walk the rows, so pass it on to the cursor's row.
				if (studio && e.target === e.currentTarget && e.button !== 2 && openCursorRowMenu()) {
					e.preventDefault();
				}
			}}
			onClick={() => setActiveFocus('sidebar')}
			onFocus={() => setActiveFocus('sidebar')}
			onBlur={studio ? listHoldHandlers.onBlur : undefined}
			onKeyDown={(e) => {
				if (studio) listHoldHandlers.onKeyDown();
				// macOS has no menu key event; everywhere else Shift+F10 raises one.
				if (studio && isMacOSPlatform() && e.shiftKey && e.key === 'F10' && openCursorRowMenu()) {
					e.preventDefault();
					return;
				}
				// Open (or re-focus) the session filter with Cmd+F when the sidebar
				// has focus. If the filter is already open and the user has moved
				// focus elsewhere (e.g. arrow-key navigation through agents), pull
				// focus back to the input and put the caret at the end of any
				// existing query.
				if (
					e.key === 'f' &&
					(e.metaKey || e.ctrlKey) &&
					activeFocus === 'sidebar' &&
					leftSidebarOpen
				) {
					e.preventDefault();
					if (!sessionFilterOpen) {
						setSessionFilterOpen(true);
					}
					setTimeout(() => {
						const input = sessionFilterInputRef.current;
						if (!input) return;
						input.focus();
						const len = input.value.length;
						input.setSelectionRange(len, len);
					}, 0);
				}
			}}
		>
			{/* Vertical right divider that fades cleanly to transparent at the top */}
			{!studio && (
				<div
					className="pointer-events-none absolute top-0 bottom-0 right-0 w-px z-30"
					style={{
						background: `linear-gradient(180deg, transparent 0px, ${theme.colors.border} 64px, ${theme.colors.border} 100%)`,
					}}
				/>
			)}

			{/* Resize Handle */}
			{leftSidebarOpen && (
				<div
					className="resize-handle absolute top-0 right-0 w-3 h-full cursor-col-resize border-r-4 border-transparent hover:border-blue-500 transition-colors z-20"
					onPointerDown={onSidebarResizeStart}
				/>
			)}

			{/* Branding Header */}
			<div
				className="px-3 border-b flex items-center justify-between h-11 shrink-0 relative z-20"
				// Styling hook only (studio.css).
				data-panel-header
				style={{
					borderColor: theme.colors.border,
					backgroundImage:
						!studio && theme.mode !== 'light'
							? 'linear-gradient(180deg, rgba(139, 92, 246, 0.05) 0%, rgba(139, 92, 246, 0) 100%)'
							: undefined,
				}}
			>
				{/* Continuous luminous cosmic bottom hairline matching MainPanelHeader */}
				{!studio && theme.mode !== 'light' && (
					<div
						className="pointer-events-none absolute inset-x-0 bottom-0 h-px transition-opacity duration-500"
						style={{
							background:
								'linear-gradient(90deg, transparent 0%, rgba(168, 85, 247, 0.45) 45%, rgba(168, 85, 247, 0.52) 100%)',
							opacity: isAnyBusy ? 0.9 : 0.45,
						}}
					/>
				)}
				{leftSidebarOpen ? (
					studio ? (
						<>
							{/* Three zones, left to right: identity, indicators, menu. The
							    indicator band is the flexible one, so it centers itself in
							    whatever the other two leave behind and reads as its own group
							    rather than as a tail on the wordmark.

							    This row neither wraps nor scrolls, and nothing in it shrinks,
							    so too much content overflows the measured element and
							    `useSidebarHeaderForm` drops the next label. The menu stays
							    outside that element: its open dropdown would count as overflow. */}
							<div ref={headerRowRef} className="flex flex-1 items-center gap-2 min-w-0">
								<div className="flex items-center gap-2 shrink-0">
									<button
										type="button"
										onClick={() => {
											if (sessions.length > 0) {
												openCommandPalette('agents');
											}
										}}
										className="flex items-center justify-center rounded hover:bg-white/10 transition-colors p-0.5 -m-0.5"
										title="Switch agent"
										aria-label="Switch agent"
									>
										<BusyWand
											busy={isAnyBusy}
											profiling={profilingActive}
											sizeClass="w-5 h-5"
											color={theme.colors.textMain}
										/>
									</button>
									{headerForm.wordmark && (
										<Wordmark
											as="h1"
											className="text-lg shrink-0 whitespace-nowrap"
											style={{ color: theme.colors.textMain }}
										/>
									)}
								</div>

								{/* Indicator band. `flex-1` is what centers it: it takes the space
								    the identity and menu zones do not, and centers its contents in
								    that. Anything status-shaped added to the header belongs here,
								    not beside the wordmark. No `min-w-0`: the band must overflow the row,
								    not its own box, for the row to be measured. */}
								<div
									data-testid="sidebar-header-indicators"
									className="flex flex-1 items-center justify-center gap-2"
								>
									{statusIcons}
									{headerForm.trophy && <AchievementBadgeButton theme={theme} />}
									<AgentModalButton theme={theme} className={STUDIO_ICON_CLASS} />
									<CueDecisionIndicator
										theme={theme}
										count={cueDecisionCount}
										className={STUDIO_ICON_CLASS}
									/>
									<NowPlayingIndicator theme={theme} compact={!headerForm.nowPlayingLabel} />
									<ThroughputGaugeDockedPill theme={theme} />
									{liveToggle}
									{notificationCenterEnabled && <NotificationCenter theme={theme} />}
								</div>
							</div>
							<div className="flex items-center shrink-0">
								{/* Hamburger Menu */}
								<div className="relative z-30" ref={menuRef} data-tour="hamburger-menu">
									<GhostIconButton
										onClick={() => setMenuOpen(!menuOpen)}
										padding="p-2"
										title="Menu"
										color={theme.colors.textDim}
									>
										{isXs ? <MoreHorizontal className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
									</GhostIconButton>
									{/* Menu Overlay */}
									{menuOpen && (
										<HamburgerDropdown
											theme={theme}
											isPhone={isPhone}
											onClose={() => setMenuOpen(false)}
											dataTour="hamburger-menu-contents"
										>
											<HamburgerMenuContent
												theme={theme}
												onNewAgentSession={onNewAgentSession}
												onCreateNewGroup={
													!activeVirtualGrouping && !isSecondaryWindow ? createNewGroup : undefined
												}
												openWizard={openWizard}
												startTour={startTour}
												setMenuOpen={setMenuOpen}
												openFeedback={props.openFeedback}
											/>
										</HamburgerDropdown>
									)}
								</div>
								{!isXs && (
									<GhostIconButton
										onClick={() => setLeftSidebarOpen(false)}
										disabled={liveSessions.length === 0}
										padding="p-2"
										title={`Collapse Sidebar${shortcutSuffix(shortcuts.toggleSidebar?.keys)}`}
										ariaLabel="Collapse Sidebar"
										color={theme.colors.textDim}
									>
										<PanelLeftClose className="w-4 h-4" />
									</GhostIconButton>
								)}
								{isXs && (
									<button
										type="button"
										onClick={() => setLeftSidebarOpen(false)}
										aria-label="Close sidebar"
										title="Close sidebar"
										className="flex h-10 w-10 items-center justify-center rounded-full transition-colors active:bg-white/10"
										style={{ color: theme.colors.textDim }}
									>
										<X className="w-4 h-4" />
									</button>
								)}
							</div>
						</>
					) : (
						<>
							{/* Left zone: hamburger menu and Agents section title. */}
							<div className="flex items-center gap-2 shrink-0">
								<div className="relative z-30" ref={menuRef} data-tour="hamburger-menu">
									<GhostIconButton
										onClick={() => setMenuOpen(!menuOpen)}
										padding="p-2"
										title="Menu"
										color={theme.colors.textDim}
									>
										<Menu className="w-4 h-4" />
									</GhostIconButton>
									{menuOpen && (
										<HamburgerDropdown
											theme={theme}
											isPhone={isPhone}
											onClose={() => setMenuOpen(false)}
											dataTour="hamburger-menu-contents"
										>
											<HamburgerMenuContent
												theme={theme}
												onNewAgentSession={onNewAgentSession}
												onCreateNewGroup={
													!activeVirtualGrouping && !isSecondaryWindow ? createNewGroup : undefined
												}
												openWizard={openWizard}
												startTour={startTour}
												setMenuOpen={setMenuOpen}
											/>
										</HamburgerDropdown>
									)}
								</div>
								<h1
									className="text-sm font-semibold tracking-tight shrink-0 whitespace-nowrap"
									style={{ color: theme.colors.textMain }}
								>
									Agents
								</h1>
							</div>

							{/* Indicator band: centers status indicators in remaining header width */}
							<div
								data-testid="sidebar-header-indicators"
								className="flex flex-1 items-center justify-center gap-2 min-w-0"
							>
								<NowPlayingIndicator theme={theme} compact={!headerForm.nowPlayingLabel} />
								<ThroughputGaugeDockedPill theme={theme} />
								{notificationCenterEnabled && <NotificationCenter theme={theme} />}
							</div>
							{!shouldShowAppTitleStrip({
								isMobileLandscape: false,
								useNativeTitleBar: useSettingsStore.getState().useNativeTitleBar,
							}) && <HeaderNavControls theme={theme} compact />}
						</>
					)
				) : (
					// The collapsed rail carries no media pill and no docked gauge. The
					// rail is an icon strip for agents; both are restored by expanding
					// the Left Bar, where their pills live. The voice glyph is not here
					// either: it is the `VoiceDock` at the foot of the rail, which never
					// hides.
					<div className="w-full flex flex-col items-center gap-2 relative z-30" ref={menuRef}>
						<GhostIconButton onClick={() => setMenuOpen(!menuOpen)} padding="p-2" title="Menu">
							<BusyWand
								busy={isAnyBusy}
								profiling={profilingActive}
								sizeClass="w-6 h-6"
								color={studio ? theme.colors.textMain : theme.colors.accent}
							/>
						</GhostIconButton>
						{/* Everywhere else the status strip below has it. */}
						{studio && (
							<CueDecisionIndicator
								theme={theme}
								count={cueDecisionCount}
								className={STUDIO_ICON_CLASS}
							/>
						)}
						{notificationCenterEnabled && <NotificationCenter theme={theme} />}
						{/* Menu Overlay for Collapsed Sidebar */}
						{menuOpen && (
							<HamburgerDropdown theme={theme} isPhone={isPhone} onClose={() => setMenuOpen(false)}>
								<HamburgerMenuContent
									theme={theme}
									onNewAgentSession={onNewAgentSession}
									openWizard={openWizard}
									startTour={startTour}
									setMenuOpen={setMenuOpen}
									openFeedback={studio ? props.openFeedback : undefined}
								/>
							</HamburgerDropdown>
						)}
					</div>
				)}
			</div>

			{/* Status strip: the header's status icons, for the rail that has no room
			    for them in its header. As tall as the tab bar beside it, so their
			    bottom lines meet. z-10 keeps the header's menu over it and the web
			    interface panel over the rows. */}
			{!studio && !leftSidebarOpen && (
				<div
					data-testid="left-bar-status-strip"
					className="relative z-10 flex shrink-0 items-stretch border-b px-1"
					style={{
						height: `var(${TAB_BAR_HEIGHT_CSS_VAR}, 2.5rem)`,
						borderColor: theme.colors.border,
					}}
				>
					{statusIcons}
				</div>
			)}

			{studioActions}
			<div
				ref={rowTravel.root}
				onClickCapture={studio ? rowTravel.onClickCapture : undefined}
				className="contents"
				onPointerMove={studio ? listHoldHandlers.onPointerMove : undefined}
				onPointerLeave={studio ? listHoldHandlers.onPointerLeave : undefined}
				onKeyDown={(event) => {
					// A focused button acts on Enter and Space itself. Without this the
					// list's own cursor would open its row instead.
					if (!studio || !(event.target instanceof HTMLButtonElement)) return;
					if (event.key !== 'Enter' && event.key !== ' ') return;
					if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
					event.stopPropagation();
				}}
			>
				{studio && leftSidebarOpen && (
					<StudioPulse
						sessions={pulseCandidates}
						statusOf={statusOf}
						pianolaWatchedIds={pianolaWatchedIds}
						onSelectThread={selectPulseThread}
					/>
				)}
				{studio && leftSidebarOpen && (
					<StudioAttention
						items={attentionItems}
						open={attentionOpen}
						onToggleOpen={() => setAttentionOpen((open) => !open)}
						renderRow={(session, reason) =>
							renderStudioRow(session, {
								navKey: homeNavKey(session),
								keyPrefix: 'attention',
								reason,
								group: groups.find((group) => group.id === session.groupId),
								dragDisabled: true,
							})
						}
					/>
				)}
				{/* SIDEBAR CONTENT: EXPANDED */}
				{leftSidebarOpen ? (
					<div
						ref={setListViewport}
						className="flex-1 min-h-0 flex flex-col overflow-y-auto py-2 select-none scrollbar-thin"
						data-tour="session-list"
					>
						{/* Session Filter */}
						{sessionFilterOpen && (
							<div className="mx-3 mb-3 relative">
								<input
									ref={sessionFilterInputRef}
									autoFocus
									type="text"
									data-session-filter
									placeholder={studio ? 'Filter threads and agents...' : 'Filter agents...'}
									value={sessionFilter}
									onChange={(e) => setSessionFilter(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === 'Escape' && !isImeComposing(e)) {
											setSessionFilterOpen(false);
											setSessionFilter('');
										}
									}}
									className="w-full pl-3 pr-14 py-2 rounded border bg-transparent outline-none text-sm"
									style={{ borderColor: theme.colors.accent, color: theme.colors.textMain }}
								/>
								<EscCloseButton
									theme={theme}
									variant="adornment"
									label="Close filter (Esc)"
									onClose={() => {
										setSessionFilterOpen(false);
										setSessionFilter('');
									}}
								/>
							</div>
						)}
						{studio && sessionFilterOpen && sessionFilter.trim() && (
							<button
								type="button"
								data-studio-search-conversations
								onClick={() => {
									useModalStore.getState().openModal('recall', { query: sessionFilter.trim() });
									setSessionFilterOpen(false);
									setSessionFilter('');
								}}
								style={{ color: theme.colors.textMain }}
							>
								<Search className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
								<span className="truncate">Search all messages</span>
							</button>
						)}

						{pluginGroupings.length > 0 && !isSecondaryWindow && (
							<label
								className="mx-3 mb-2 flex items-center gap-2 text-xs"
								style={{ color: theme.colors.textDim }}
							>
								<span>Session grouping</span>
								<select
									aria-label="Session grouping mode"
									value={activeVirtualGrouping?.id ?? 'manual'}
									onChange={(event) => selectGroupingMode(event.target.value)}
									className="min-w-0 flex-1 rounded border bg-transparent px-1 py-0.5"
									style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								>
									<option value="manual">Manual</option>
									{pluginGroupings.map((grouping) => (
										<option key={grouping.id} value={grouping.id}>
											{grouping.label}
										</option>
									))}
								</select>
							</label>
						)}

						{/* PINNED QUICK CHAT - one-click lightweight scratchpad for temporary
						    questions & ad-hoc chats, separate from persistent project agents. */}
						{!studio && !isSecondaryWindow && (
							<div className="px-3 mb-2">
								<div
									data-testid="quick-chat-pinned-row"
									className="group relative flex items-center gap-2 rounded-lg border pl-3 pr-[11px] py-2 transition-all cursor-pointer"
									style={{
										backgroundColor: isQuickChatActive
											? `color-mix(in srgb, ${theme.colors.accent} 18%, ${theme.colors.bgActivity})`
											: `color-mix(in srgb, ${theme.colors.bgActivity} 55%, transparent)`,
										borderColor: isQuickChatActive
											? `${theme.colors.accent}70`
											: theme.colors.border,
										boxShadow: isQuickChatActive
											? `inset 2px 0 0 ${theme.colors.accent}`
											: undefined,
									}}
									onClick={(e) => {
										e.stopPropagation();
										void openOrCreateQuickChat();
									}}
									role="button"
									tabIndex={0}
									onKeyDown={(e) => {
										if (e.key === 'Enter' || e.key === ' ') {
											e.preventDefault();
											e.stopPropagation();
											void openOrCreateQuickChat();
										}
									}}
									title="Open Quick Chat scratchpad (temporary questions without creating a project folder)"
								>
									<MessageCircle
										className="w-3.5 h-3.5 shrink-0"
										style={{
											color: isQuickChatActive ? theme.colors.accent : theme.colors.textDim,
										}}
									/>
									<span
										className="text-xs font-medium truncate flex-1"
										style={{ color: theme.colors.textMain }}
									>
										Quick Chat
									</span>
									{quickChatTabCount > 1 && (
										<span
											className="text-2xs px-1.5 py-0.5 rounded shrink-0 opacity-70"
											style={{
												backgroundColor: `${theme.colors.textDim}20`,
												color: theme.colors.textDim,
											}}
										>
											{quickChatTabCount}
										</span>
									)}
									<button
										type="button"
										onClick={(e) => {
											e.stopPropagation();
											void openOrCreateQuickChat({ createFreshTab: true });
										}}
										className="p-0.5 rounded opacity-0 group-hover:opacity-75 hover:!opacity-100 hover:bg-white/10 transition-opacity shrink-0"
										style={{ color: theme.colors.textDim }}
										title="New temp chat tab"
										aria-label="New temp chat tab"
									>
										<Plus className="w-3.5 h-3.5" />
									</button>
									{/* Status dot pinned at the exact same right inset as SessionItem rows */}
									<div className="relative w-2 h-2 shrink-0">
										{quickChatBusy && (
											<span
												className="absolute inset-0 rounded-full animate-ping"
												style={{ backgroundColor: theme.colors.warning, opacity: 0.3 }}
												aria-hidden="true"
											/>
										)}
										<div
											className="relative w-2 h-2 rounded-full"
											style={{
												backgroundColor: quickChatBusy
													? theme.colors.warning
													: theme.colors.success,
												boxShadow: quickChatBusy ? `0 0 6px ${theme.colors.warning}60` : undefined,
											}}
											title={quickChatBusy ? 'Quick Chat is answering' : 'Quick Chat ready'}
										/>
										{quickChatUnread && !isQuickChatActive && (
											<div
												className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full"
												style={{ backgroundColor: theme.colors.error }}
												title="Unread Quick Chat reply"
											/>
										)}
									</div>
								</div>
								<div
									className="mt-2 border-t opacity-60"
									style={{ borderColor: theme.colors.border }}
								/>
							</div>
						)}

						{/* PIANOLA - the single pinned manager agent, rendered as one clean row at
					    the very top of the list (no section header or bordered box, so it reads
					    as "the manager, pinned" rather than a category). A pin marker on the row
					    distinguishes it; a divider sets it apart from the sections below. Gated by
					    the pianola Encore flag. Stays pinned at the top even while filtering by
					    unread agents (it is the control surface, always reachable), rendered before
					    the empty state so it is not pushed down. Excluded from all normal categories. */}
						{!studio && pianolaRowDrawn && pianolaSession && (
							<div className="mb-1">
								{renderSessionWithWorktrees(pianolaSession, 'flat', {
									keyPrefix: 'pianola',
								})}
								<div className="mx-3 mt-1 border-t" style={{ borderColor: theme.colors.border }} />
							</div>
						)}

						{/* Studio: ONE PINNED GROUP. The pinned manager agent, then starred tabs,
					    then bookmarked agents, under one Pinned label instead of three
					    blocks. Each kind keeps its own order, visibility rules and rows
					    (star icon, bookmark toggle, context menu); only the Starred and
					    Bookmarks headers go, and with them their collapse, so a collapse
					    flag saved in Classic never hides rows here. A kind with nothing to
					    show adds no rows. */}
						{studio &&
							(pianolaRowDrawn || starredSectionDrawn || pinnedBelowAttention.length > 0) && (
								<section aria-label="Pinned" data-pinned-group data-list-section>
									<h2 data-list-heading>Pinned</h2>
									{pianolaRowDrawn &&
										pianolaSession &&
										renderSessionWithWorktrees(pianolaSession, 'flat', { keyPrefix: 'pianola' })}
									{starredSectionDrawn && starredItems.map(renderStarredRow)}
									{pinnedBelowAttention.map(renderBookmarkRow)}
								</section>
							)}

						{renderStudioThreadsSection && (
							<StudioProjectThreadsSection
								theme={theme}
								projects={studioThreadGroups}
								isActive={isDrawnActive}
								statusOf={statusOf}
								renderThread={(thread) =>
									renderSessionWithWorktrees(thread, 'flat', { keyPrefix: 'thread' })
								}
								onToggleOlder={toggleOlderThreads}
							/>
						)}

						{/* Calm empty state for Studio when no threads or agents exist yet */}
						{studio &&
							!showUnreadAgentsOnly &&
							!sessionFilter &&
							liveSessions.length === 0 &&
							studioThreadGroups.length === 0 &&
							archivedConversationSessions.length === 0 && (
								<div
									data-studio-sidebar-empty
									className="px-5 py-10 flex flex-col items-center text-center gap-1.5"
									style={{ color: theme.colors.textDim }}
								>
									<span className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
										No threads or agents yet
									</span>
									<span className="text-2xs leading-relaxed opacity-75">
										{ompWorkbenchEnabled
											? 'Start a thread above or import recent CLI sessions below.'
											: 'Start a thread or create an agent above.'}
									</span>
								</div>
							)}

						{/* Empty state for unread agents filter */}
						{showUnreadAgentsOnly && sortedFilteredSessions.length === 0 && (
							<div
								className="flex-1 flex flex-col items-center justify-center gap-3 px-4"
								style={{ color: theme.colors.textDim }}
							>
								<Bot className="w-8 h-8 opacity-30" />
								<span className="text-xs italic">No unread, working, or errored agents</span>
							</div>
						)}

						{/* STARRED SESSIONS SECTION - under the unread filter, drawn only when
					    "Show starred tabs when filtering by unread" is on.
					    Lists every starred AI tab (open) plus every starred closed session
					    aggregated from agentSessions.getAllNamedSessions, across all agents.
					    Click switches to the owning agent and either jumps to the open tab
					    or resumes the closed session. */}
						{!studio && starredSectionDrawn && (
							<div className="mb-1">
								<button
									type="button"
									className="w-full px-3 py-1.5 flex items-center justify-between cursor-pointer row-hover group"
									onClick={() => setStarredSectionCollapsed(!starredSectionCollapsed)}
									aria-expanded={!starredSectionCollapsed}
								>
									<div
										className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider flex-1"
										style={{ color: theme.colors.accent }}
									>
										{starredSectionCollapsed ? (
											<ChevronRight className="w-3 h-3" />
										) : (
											<ChevronDown className="w-3 h-3" />
										)}
										<Star className="w-3.5 h-3.5" fill={theme.colors.accent} />
										<span>
											Starred Sessions
											{showLeftPanelGroupMemberCount && (
												<span className="ml-1 opacity-60">({starredItems.length})</span>
											)}
										</span>
									</div>
								</button>

								{!starredSectionCollapsed && (
									<div
										className="flex flex-col border-l ml-4"
										data-group-body
										style={{ borderColor: theme.colors.accent }}
									>
										{starredItems.map(renderStarredRow)}
									</div>
								)}
							</div>
						)}

						{/* BOOKMARKS SECTION - hidden when filtering by unread agents */}
						{!studio && bookmarksSectionDrawn && (
							<div className="mb-1">
								<button
									type="button"
									className="w-full px-3 py-1.5 flex items-center justify-between cursor-pointer row-hover group"
									onClick={() => setBookmarksCollapsed(!bookmarksCollapsed)}
									aria-expanded={!bookmarksCollapsed}
								>
									<div
										className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider flex-1"
										style={{ color: theme.colors.accent }}
									>
										{bookmarksCollapsed ? (
											<ChevronRight className="w-3 h-3" />
										) : (
											<ChevronDown className="w-3 h-3" />
										)}
										<Bookmark className="w-3.5 h-3.5" fill={theme.colors.accent} />
										<span>
											Bookmarks
											{showLeftPanelGroupMemberCount &&
												sortedBookmarkedParentSessions.length > 0 && (
													<span className="ml-1 opacity-60">
														({sortedBookmarkedParentSessions.length})
													</span>
												)}
										</span>
										<WizardIndicator
											active={wizardRollup.bookmarkActive}
											generatingDocs={wizardRollup.bookmarkGenerating}
										/>
									</div>
								</button>

								{!bookmarksCollapsed ? (
									<div
										className="flex flex-col border-l ml-4"
										data-group-body
										style={{ borderColor: theme.colors.accent }}
									>
										{sortedBookmarkedSessions.map(renderBookmarkRow)}
									</div>
								) : (
									/* Collapsed Bookmarks Palette - uses subdivided pills for worktrees */
									renderCollapsedPills(sortedBookmarkedParentSessions, 'bookmark-collapsed', () =>
										setBookmarksCollapsed(false)
									)
								)}
							</div>
						)}

						{activeVirtualGrouping &&
							virtualGroupSectionLayouts.map((layout) => {
								const { group, parent, collapsed, sessions: groupSessions } = layout;
								return (
									<div key={group.id} className={parent ? 'ml-4 mb-1 rounded' : 'mb-1 rounded'}>
										<button
											id={`sidebar-header:group:${group.id}`}
											type="button"
											className="w-full px-3 py-1.5 flex items-center gap-2 text-xs font-bold uppercase tracking-wider row-hover"
											style={{ color: theme.colors.textDim }}
											aria-expanded={!collapsed}
											onClick={() => setVirtualGroupCollapsed(group.id, !collapsed)}
										>
											{collapsed ? (
												<ChevronRight className="w-3 h-3" />
											) : (
												<ChevronDown className="w-3 h-3" />
											)}
											<Folder className="w-3.5 h-3.5" />
											<span className="truncate">{group.name}</span>
											<span className="normal-case font-normal opacity-60">
												from {activeVirtualGrouping.pluginName ?? activeVirtualGrouping.pluginId}
											</span>
										</button>
										{!collapsed && (
											<div
												className="flex flex-col border-l ml-4"
												data-group-body
												style={{ borderColor: theme.colors.border }}
											>
												{groupSessions.map((session) =>
													renderSessionWithWorktrees(session, 'group', {
														keyPrefix: ['virtual', group.id].join('-'),
														useSavedGroup: true,
													})
												)}
											</div>
										)}
									</div>
								);
							})}

						{/* GROUPS - a secondary window draws only the groups holding its owned
					    agents (see `displayGroups`). */}
						{groupSectionLayouts.length > 0 &&
							groupSectionLayouts.map((layout) => {
								const { group, sessions: groupSessions, depth, expanded } = layout;
								const station = stationsByGroupId.get(group.id);
								const stationGroup = !!stationRemoteOfGroup(group.id);
								const toggle = () => setSidebarGroupCollapsed(group.id, expanded);
								const groupCollapsedPills = groupSessions.filter(
									(session) => !session.parentSessionId
								);
								const groupMemberCount = groupCollapsedPills.length;
								if (stationGroup && !expanded) {
									// The station's collapsed status strip summarizes the whole station,
									// including agents in its host groups and their worktrees.
									const appendDescendantPills = (parentId: string) => {
										for (const child of childrenByParentId.get(parentId) ?? []) {
											groupCollapsedPills.push(
												...(sortedGroupSessionsById.get(child.id) ?? []).filter(
													(session) => !session.parentSessionId
												)
											);
											appendDescendantPills(child.id);
										}
									};
									appendDescendantPills(group.id);
								}
								const rows = expanded ? (
									<div
										className="flex flex-col border-l ml-4"
										data-group-body
										style={{ borderColor: theme.colors.border }}
									>
										{groupSessions.map((session) =>
											renderSessionWithWorktrees(session, 'group', {
												keyPrefix: `group-${group.id}`,
												groupId: group.id,
												onDrop: dropOnGroupHandlers.get(group.id),
											})
										)}
									</div>
								) : groupCollapsedPills.length > 0 ? (
									/* Collapsed Group Palette - uses subdivided pills for worktrees */
									renderCollapsedPills(groupCollapsedPills, `group-collapsed-${group.id}`, toggle)
								) : null;
								if (station) {
									const peerMeta = stationPeerMetaByRemoteId.get(station.remoteId);
									const isPaired = peerMeta?.transport === 'paired';
									const isPairingRevoked = isPaired && peerMeta?.connection === 'pairing-revoked';
									const isTemporary = isPaired && peerMeta?.temporary === true;
									const stationConnected = station.status === 'Connected';
									const stationConnecting =
										station.status === 'Connecting' || station.status === 'Reconnecting';
									const statusColors = sessionItemDisplayPrefs.colorBlindMode
										? COLORBLIND_STATUS_COLORS
										: theme.colors;
									const statusColor = isPairingRevoked
										? statusColors.warning
										: stationConnected
											? statusColors.success
											: stationConnecting
												? sessionItemDisplayPrefs.colorBlindMode
													? COLORBLIND_STATUS_COLORS.connecting
													: getConnectingColor(theme)
												: station.status === 'Federation off'
													? theme.colors.textDim
													: statusColors.error;
									const statusDisplay = isPairingRevoked
										? 'Pairing revoked - re-pair to reconnect'
										: station.status;
									const handleCreateOnStation = () => {
										if (onNewStationAgent) {
											onNewStationAgent(station.remoteId);
										} else {
											useModalStore.getState().openModal('newInstance', {
												duplicatingSessionId: null,
												targetStationRemoteId: station.remoteId,
											});
										}
									};
									return (
										<div key={group.id} className="mb-1 rounded">
											<div className="flex items-center pr-2">
												<button
													id={`sidebar-header:group:${group.id}`}
													type="button"
													className="min-w-0 flex-1 px-3 py-1.5 flex items-center gap-2 text-xs font-bold uppercase tracking-wider row-hover"
													style={{ color: theme.colors.textDim }}
													title={
														isPairingRevoked
															? `${group.name} - Pairing revoked - re-pair to reconnect`
															: group.name
													}
													aria-label={`${group.name}, ${statusDisplay}`}
													aria-expanded={expanded}
													onClick={toggle}
												>
													{expanded ? (
														<ChevronDown className="w-3 h-3 shrink-0" />
													) : (
														<ChevronRight className="w-3 h-3 shrink-0" />
													)}
													<Network className="w-4 h-4 shrink-0" />
													<span className="truncate">{group.name}</span>
													{isTemporary && (
														<span
															className="shrink-0 normal-case font-medium text-2xs px-1 py-0.5 rounded"
															style={{
																backgroundColor: `${theme.colors.warning}20`,
																color: theme.colors.warning,
															}}
															title="Temporary quick-tunnel link"
														>
															Temporary
														</span>
													)}
													<span
														className={`ml-auto shrink-0 w-2 h-2 rounded-full${stationConnecting ? ' animate-pulse' : ''}`}
														style={{
															backgroundColor: statusColor,
														}}
														title={statusDisplay}
														aria-hidden="true"
													/>
												</button>
												{stationConnected && (
													<GhostIconButton
														id={`sidebar-new-agent:${group.id}`}
														title={`New Agent on ${group.name}`}
														ariaLabel={`New Agent on ${group.name}`}
														color={theme.colors.textDim}
														onClick={handleCreateOnStation}
													>
														<Plus className="w-3.5 h-3.5" />
													</GhostIconButton>
												)}
												{!isLocalHostStationId(station.remoteId) ? (
													<GhostIconButton
														id={`sidebar-unlink:${group.id}`}
														title="Unlink Station"
														ariaLabel={`Unlink Station: ${group.name}`}
														color={theme.colors.textDim}
														onClick={() => requestUnlinkStation(station.remoteId, group.name)}
													>
														<Unlink2 className="w-3.5 h-3.5" />
													</GhostIconButton>
												) : (
													!isWebDesktop() && (
														<GhostIconButton
															id={`sidebar-take-over:${group.id}`}
															title={TAKE_OVER_FROM_HOST_LABEL}
															ariaLabel={TAKE_OVER_FROM_HOST_LABEL}
															color={theme.colors.textDim}
															onClick={requestTakeOverFromHost}
														>
															<MonitorDown className="w-3.5 h-3.5" />
														</GhostIconButton>
													)
												)}
											</div>
											{rows}
										</div>
									);
								}
								const appearance = resolveGroupAppearance(
									groupsPlusEnabled || stationGroup ? group.icon : undefined,
									groupsPlusEnabled || stationGroup ? group.color : undefined,
									groupsPlusEnabled || stationGroup ? (pluginContributions.iconPacks ?? []) : []
								);
								const groupIcon = appearance.icon ? (
									appearance.icon.kind === 'plugin' ? (
										<SafeSvgIcon
											className="w-4 h-4"
											path={appearance.icon.path}
											viewBox={appearance.icon.viewBox}
											style={{ color: appearance.color || theme.colors.textDim }}
										/>
									) : (
										<appearance.icon.Icon
											className="w-4 h-4"
											style={{ color: appearance.color || theme.colors.textDim }}
										/>
									)
								) : group.emoji ? (
									<span className="text-sm">{group.emoji}</span>
								) : (
									<Folder className="w-4 h-4" />
								);
								if (stationGroup) {
									return (
										<div
											key={group.id}
											data-group-depth={depth}
											className="mb-1 rounded"
											style={{ marginLeft: `${depth}rem` }}
										>
											<button
												id={`sidebar-header:group:${group.id}`}
												type="button"
												className="w-full px-3 py-1.5 flex items-center gap-2 text-xs font-bold uppercase tracking-wider row-hover"
												style={{ color: theme.colors.textDim }}
												title={group.name}
												aria-expanded={expanded}
												onClick={toggle}
											>
												{expanded ? (
													<ChevronDown className="w-3 h-3 shrink-0" />
												) : (
													<ChevronRight className="w-3 h-3 shrink-0" />
												)}
												{groupIcon}
												<span className="truncate" style={{ color: appearance.color || undefined }}>
													{group.name}
												</span>
												{showLeftPanelGroupMemberCount && groupMemberCount > 0 && (
													<span className="shrink-0 opacity-60">({groupMemberCount})</span>
												)}
											</button>
											{rows}
										</div>
									);
								}

								return (
									<div
										key={group.id}
										data-group-depth={depth}
										className={`${depth ? 'ml-4 ' : ''}mb-1 rounded`}
										style={{
											// A parked group only reaches this list while "Show Hidden" is on
											// (or while it holds the active agent), so it is drawn faded:
											// without it a revealed group is indistinguishable from a normal
											// one and the toggle reads as having done nothing.
											...(parkedGroupIds.has(group.id) ? { opacity: 0.45 } : undefined),
											...(dragOverTarget === group.id
												? {
														outline: `1px dashed ${theme.colors.accent}`,
														outlineOffset: '-2px',
														backgroundColor: `${theme.colors.accent}14`,
													}
												: undefined),
										}}
										onDragEnter={() => handleDropTargetEnter(group.id)}
										onDragLeave={handleDropTargetLeave}
									>
										<LongPressable
											id={`sidebar-header:group:${group.id}`}
											role="button"
											tabIndex={0}
											draggable={groupsPlusEnabled && editingGroupId !== group.id}
											onDragStart={
												groupsPlusEnabled
													? (event) => {
															event.dataTransfer.effectAllowed = 'move';
															event.dataTransfer.setData('text/plain', group.id);
															setDraggingGroupId(group.id);
														}
													: undefined
											}
											onDragEnd={
												groupsPlusEnabled
													? () => {
															setDraggingGroupId(null);
															setDragOverTarget(null);
														}
													: undefined
											}
											aria-expanded={!group.collapsed}
											onKeyDown={(e) => {
												if (e.target !== e.currentTarget) return;
												if (e.key === 'Enter' || e.key === ' ') {
													e.preventDefault();
													toggle();
												}
											}}
											className="px-3 py-1.5 flex items-center justify-between cursor-pointer row-hover group"
											style={
												dragOverTarget === group.id
													? { backgroundColor: `${theme.colors.accent}33` }
													: undefined
											}
											onClick={toggle}
											onContextMenu={(e) => handleGroupContextMenu(e, group.id)}
											// Touch: a long-press opens the same group context menu right-click opens.
											onLongPress={(rect) =>
												handleGroupContextMenu(longPressMouseEvent(rect), group.id)
											}
											onDragOver={handleDragOver}
											onDrop={() => handleGroupDrop(group.id)}
										>
											<div
												className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider flex-1"
												style={{ color: theme.colors.textDim }}
											>
												{group.collapsed ? (
													<ChevronRight className="w-3 h-3" />
												) : (
													<ChevronDown className="w-3 h-3" />
												)}
												{groupIcon}
												{editingGroupId === group.id ? (
													<input
														autoFocus
														className="bg-transparent outline-none w-full border-b border-indigo-500"
														defaultValue={group.name}
														onClick={(e) => e.stopPropagation()}
														onBlur={(e) => {
															if (ignoreNextBlurRef.current) {
																ignoreNextBlurRef.current = false;
																return;
															}
															finishRenamingGroup(group.id, e.target.value);
														}}
														onKeyDown={(e) => {
															e.stopPropagation();
															if (e.key === 'Enter' && !isImeComposing(e)) {
																ignoreNextBlurRef.current = true;
																finishRenamingGroup(group.id, e.currentTarget.value);
															}
														}}
													/>
												) : (
													<span
														onDoubleClick={() => startRenamingGroup(group.id)}
														style={appearance.color ? { color: appearance.color } : undefined}
													>
														{group.name}
														{showLeftPanelGroupMemberCount && groupCollapsedPills.length > 0 && (
															<span className="ml-1 opacity-60">
																({groupCollapsedPills.length})
															</span>
														)}
													</span>
												)}
												<WizardIndicator
													active={wizardRollup.groups.has(group.id)}
													generatingDocs={!!wizardRollup.groups.get(group.id)?.isGeneratingDocs}
												/>
											</div>
											<PluginUiItemsSlot surface="groupHeaderBadge" className="mr-2 shrink-0" />
											{/* Delete button for empty groups */}
											{!occupiedGroupIds.has(group.id) && (
												<button
													onClick={(e) => {
														e.stopPropagation();
														showConfirmation(
															`Are you sure you want to delete the group "${group.name}"?`,
															() => {
																setGroups((prev) => removeGroupAndPromoteChildren(prev, group.id));
															}
														);
													}}
													className="p-1 rounded hover:bg-red-500/20 opacity-0 group-hover:opacity-100 transition-opacity"
													style={{ color: theme.colors.error }}
													title="Delete empty group"
												>
													<X className="w-3 h-3" />
												</button>
											)}
											{/* Delete button for worktree groups with agents */}
											{isWorktreeGroup(group) &&
												occupiedGroupIds.has(group.id) &&
												onDeleteWorktreeGroup && (
													<button
														onClick={(e) => {
															e.stopPropagation();
															onDeleteWorktreeGroup(group.id);
														}}
														className="p-1 rounded hover:bg-red-500/20 opacity-0 group-hover:opacity-100 transition-opacity"
														style={{ color: theme.colors.error }}
														title="Remove group and all agents"
													>
														<Trash2 className="w-3 h-3" />
													</button>
												)}
										</LongPressable>

										{rows}
									</div>
								);
							})}

						{/* SESSIONS - Flat list when no groups are drawn (a secondary window with
					    no owned grouped agents counts), otherwise the Ungrouped folder. */}
						{ungroupedLayout === 'flat' ? (
							/* FLAT LIST - No groups exist yet, show sessions directly with New Group button */
							<>
								<div className="flex flex-col">
									{flatAgentSessions.map((session) =>
										renderSessionWithWorktrees(session, 'flat', { keyPrefix: 'flat' })
									)}
								</div>
								{!studio && !showUnreadAgentsOnly && !isSecondaryWindow && (
									<div className="mt-4 px-3">
										<button
											type="button"
											onClick={() => addNewSession()}
											className="w-full px-2 py-1.5 rounded-full text-2xs font-medium hover:brightness-115 transition-all flex items-center justify-center gap-1"
											style={
												theme.mode === 'light'
													? {
															backgroundColor: theme.colors.accent + '20',
															color: theme.colors.accent,
															border: `1px solid ${theme.colors.accent}40`,
														}
													: {
															background:
																'linear-gradient(135deg, rgba(124, 58, 237, 0.28) 0%, rgba(147, 51, 234, 0.24) 55%, rgba(192, 38, 211, 0.24) 100%)',
															color: '#ddd6fe',
															border: '1px solid rgba(196, 181, 253, 0.36)',
															boxShadow: '0 0 16px rgba(139, 92, 246, 0.18)',
														}
											}
											title="Create new agent"
											data-testid="flat-list-new-agent-btn"
										>
											<Plus className="w-3 h-3" />
											<span>New Agent</span>
										</button>
									</div>
								)}
							</>
						) : ungroupedLayout === 'folder' ? (
							/* UNGROUPED FOLDER - Groups exist and there are ungrouped agents */
							<div
								className="mb-1 mt-4 rounded"
								style={
									dragOverTarget === UNGROUPED_DROP_TARGET
										? {
												outline: `1px dashed ${theme.colors.accent}`,
												outlineOffset: '-2px',
												backgroundColor: `${theme.colors.accent}14`,
											}
										: undefined
								}
								onDragEnter={() => handleDropTargetEnter(UNGROUPED_DROP_TARGET)}
								onDragLeave={handleDropTargetLeave}
							>
								<div
									className="px-3 py-1.5 flex items-center justify-between cursor-pointer row-hover group"
									style={
										dragOverTarget === UNGROUPED_DROP_TARGET
											? { backgroundColor: `${theme.colors.accent}33` }
											: undefined
									}
									onClick={() => setUngroupedCollapsed(!ungroupedCollapsed)}
									onDragOver={handleDragOver}
									onDrop={handleUngroupedDrop}
								>
									<div
										className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider flex-1"
										style={{ color: theme.colors.textDim }}
									>
										{ungroupedCollapsed ? (
											<ChevronRight className="w-3 h-3" />
										) : (
											<ChevronDown className="w-3 h-3" />
										)}
										<Folder className="w-3.5 h-3.5" />
										<span>
											{studio ? 'Agents' : 'Ungrouped Agents'}
											{showLeftPanelGroupMemberCount && ungroupedAgentParentSessions.length > 0 && (
												<span className="ml-1 opacity-60">
													({ungroupedAgentParentSessions.length})
												</span>
											)}
										</span>
										<WizardIndicator
											active={wizardRollup.groups.has(null)}
											generatingDocs={!!wizardRollup.groups.get(null)?.isGeneratingDocs}
										/>
									</div>
									{studio && !isSecondaryWindow && (
										<button
											type="button"
											onClick={(e) => {
												e.stopPropagation();
												addNewSession();
											}}
											title="New agent"
											aria-label="New agent"
											data-section-action
										>
											<Plus size={14} />
										</button>
									)}
									{/* Studio makes groups from a row's Move to Group menu. */}
									{!studio && !showUnreadAgentsOnly && (
										<button
											onClick={(e) => {
												e.stopPropagation();
												createNewGroup();
											}}
											className="px-2 py-0.5 rounded-full text-2xs font-medium hover:opacity-80 transition-opacity flex items-center gap-1"
											style={{
												backgroundColor: theme.colors.accent + '20',
												color: theme.colors.accent,
												border: `1px solid ${theme.colors.accent}40`,
											}}
											title="Create new group"
											data-section-action
										>
											<Plus className="w-3 h-3" />
											<span>New Group</span>
										</button>
									)}
								</div>

								{!ungroupedCollapsed ? (
									<div
										className="flex flex-col border-l ml-4"
										data-group-body
										style={{ borderColor: theme.colors.border }}
									>
										{ungroupedAgentSessions.map((session) =>
											renderSessionWithWorktrees(session, 'ungrouped', { keyPrefix: 'ungrouped' })
										)}
									</div>
								) : (
									/* Collapsed Ungrouped Palette - uses subdivided pills for worktrees */
									renderCollapsedPills(ungroupedAgentParentSessions, 'ungrouped-collapsed', () =>
										setUngroupedCollapsed(false)
									)
								)}
								{!studio && !showUnreadAgentsOnly && !isSecondaryWindow && (
									<div className="mt-3 px-3">
										<button
											type="button"
											onClick={() => addNewSession()}
											className="w-full px-2 py-1.5 rounded-full text-2xs font-medium hover:brightness-115 transition-all flex items-center justify-center gap-1"
											style={
												theme.mode === 'light'
													? {
															backgroundColor: theme.colors.accent + '20',
															color: theme.colors.accent,
															border: `1px solid ${theme.colors.accent}40`,
														}
													: {
															background:
																'linear-gradient(135deg, rgba(124, 58, 237, 0.28) 0%, rgba(147, 51, 234, 0.24) 55%, rgba(192, 38, 211, 0.24) 100%)',
															color: '#ddd6fe',
															border: '1px solid rgba(196, 181, 253, 0.36)',
															boxShadow: '0 0 16px rgba(139, 92, 246, 0.18)',
														}
											}
											title="Create new agent"
										>
											<Plus className="w-3 h-3" />
											<span>New Agent</span>
										</button>
									</div>
								)}
							</div>
						) : !activeVirtualGrouping &&
						  !isSecondaryWindow &&
						  groups.length > 0 &&
						  !showUnreadAgentsOnly ? (
							/* NO UNGROUPED AGENTS - Show drop zone for ungrouping + New Group button */
							<div
								className="mt-4 px-3"
								onDragOver={handleDragOver}
								onDragEnter={() => handleDropTargetEnter(UNGROUPED_DROP_TARGET)}
								onDragLeave={handleDropTargetLeave}
								onDrop={handleUngroupedDrop}
							>
								{/* Drop zone indicator when dragging - intensifies on hover so the
							    drop destination is obvious, matching the group-header affordance. */}
								{(draggingSessionId || draggingGroupId) && (
									<div
										className="mb-2 px-3 py-2 rounded border-2 border-dashed text-center text-xs transition-colors"
										style={{
											borderColor: theme.colors.accent,
											color:
												dragOverTarget === UNGROUPED_DROP_TARGET
													? theme.colors.textMain
													: theme.colors.textDim,
											backgroundColor:
												dragOverTarget === UNGROUPED_DROP_TARGET
													? `${theme.colors.accent}33`
													: theme.colors.accent + '10',
										}}
									>
										Drop here to ungroup
									</div>
								)}
								{!studio && (
									<button
										type="button"
										onClick={() => addNewSession()}
										className="w-full px-2 py-1.5 rounded-full text-2xs font-medium hover:brightness-115 transition-all flex items-center justify-center gap-1"
										style={
											theme.mode === 'light'
												? {
														backgroundColor: theme.colors.accent + '20',
														color: theme.colors.accent,
														border: `1px solid ${theme.colors.accent}40`,
													}
												: {
														background:
															'linear-gradient(135deg, rgba(124, 58, 237, 0.28) 0%, rgba(147, 51, 234, 0.24) 55%, rgba(192, 38, 211, 0.24) 100%)',
														color: '#ddd6fe',
														border: '1px solid rgba(196, 181, 253, 0.36)',
														boxShadow: '0 0 16px rgba(139, 92, 246, 0.18)',
													}
										}
										title="Create new agent"
									>
										<Plus className="w-3 h-3" />
										<span>New Agent</span>
									</button>
								)}
							</div>
						) : null}

						{/* ARCHIVED THREADS FALLBACK - when Studio's Threads section is not
					    drawn (Classic mode, plugin virtual grouping, or secondary windows),
					    keep archived threads reachable and restorable at the foot of the list. */}
						{!studio && archivedConversationSessions.length > 0 && (
							<ArchivedThreadsDrawer
								theme={theme}
								archivedConversations={archivedConversationSessions}
								activeSessionId={activeSessionId}
								activeGroupChatId={activeGroupChatId}
								sidebarExtraSelection={sidebarExtraSelection}
								onSelectSession={setActiveSessionId}
								onDeleteArchivedSession={handleDeleteSession}
								onContextMenu={(e, thread) => handleContextMenu(e, thread.id)}
							/>
						)}

						{/* SHOW HIDDEN - only exists once something is actually parked, so the
					    foot of the list stays empty for anyone not using the feature. It is
					    the ONLY way back to a hidden group: its header is off the list, so
					    the right-click that hid it is out of reach. Suppressed while the
					    unread filter is on, like the other list-foot controls. */}
						{!activeVirtualGrouping &&
							!isSecondaryWindow &&
							!showUnreadAgentsOnly &&
							hiddenGroupCount > 0 && (
								<div className="mt-2 px-3">
									<button
										type="button"
										onClick={() => setShowHiddenGroups(!showHiddenGroups)}
										disabled={!settingsLoaded}
										aria-pressed={showHiddenGroups}
										data-testid="show-hidden-groups-toggle"
										className="w-full px-2 py-1.5 rounded-full text-2xs font-medium hover:opacity-80 transition-opacity flex items-center justify-center gap-1 disabled:opacity-40 disabled:cursor-default"
										style={{
											backgroundColor: showHiddenGroups
												? theme.colors.accent + '20'
												: 'transparent',
											color: showHiddenGroups ? theme.colors.accent : theme.colors.textDim,
											border: `1px solid ${showHiddenGroups ? theme.colors.accent + '40' : theme.colors.border}`,
										}}
										title={
											showHiddenGroups
												? 'Suppress hidden groups from this list again'
												: `Reveal ${hiddenGroupCount} hidden group${hiddenGroupCount === 1 ? '' : 's'}`
										}
									>
										{showHiddenGroups ? (
											<EyeOff className="w-3 h-3" />
										) : (
											<Eye className="w-3 h-3" />
										)}
										<span>
											{showHiddenGroups ? 'Hide Hidden' : 'Show Hidden'} ({hiddenGroupCount})
										</span>
									</button>
								</div>
							)}

						{/* Flexible spacer to push group chats to bottom. `data-group-chats-spacer`
					    is a styling hook only: Studio (studio.css) collapses it so group chats
					    follow the agent list. */}
						<div className="flex-grow min-h-4" data-group-chats-spacer />

						{/* GROUP CHATS SECTION - Only show when at least 2 AI agents exist */}
						{groupChatSectionDrawn &&
							onNewGroupChat &&
							onOpenGroupChat &&
							onEditGroupChat &&
							onRenameGroupChat &&
							onDeleteGroupChat && (
								<GroupChatList
									theme={theme}
									groupChats={groupChats}
									activeGroupChatId={activeGroupChatId}
									keyboardSelectedChatId={
										activeFocus === 'sidebar' && sidebarExtraSelection?.kind === 'groupChat'
											? sidebarExtraSelection.id
											: null
									}
									onOpenGroupChat={onOpenGroupChat}
									onNewGroupChat={onNewGroupChat}
									onEditGroupChat={onEditGroupChat}
									onRenameGroupChat={onRenameGroupChat}
									onDeleteGroupChat={onDeleteGroupChat}
									onArchiveGroupChat={onArchiveGroupChat}
									onDeleteAllArchivedGroupChats={onDeleteAllArchivedGroupChats}
									isExpanded={groupChatsExpanded}
									onExpandedChange={setGroupChatsExpanded}
									sortAlphabetical={groupChatSortAlphabetical}
									onSortAlphabeticalChange={setGroupChatSortAlphabetical}
									groupChatState={groupChatState}
									participantStates={participantStates}
									groupChatStates={groupChatStates}
									allGroupChatParticipantStates={allGroupChatParticipantStates}
									showUnreadAgentsOnly={showUnreadAgentsOnly}
									unreadGroupChatIds={unreadGroupChatIds}
								/>
							)}

						{studio && archivedConversationSessions.length > 0 && (
							<section aria-label="Archived" data-list-section data-studio-archived>
								<div data-list-heading>
									<button
										id="sidebar-archived-toggle"
										type="button"
										aria-expanded={showArchivedThreads}
										onClick={() => setShowArchivedThreads((show) => !show)}
									>
										<span>Archived</span>
										{showArchivedThreads ? (
											<ChevronDown size={13} aria-hidden="true" />
										) : (
											<ChevronRight size={13} aria-hidden="true" />
										)}
										{!showArchivedThreads && (
											<span data-studio-row-side>{archivedConversationSessions.length}</span>
										)}
									</button>
								</div>
								{showArchivedThreads &&
									archivedConversationSessions.map((thread) => (
										<StudioRow
											key={thread.id}
											session={thread}
											theme={theme}
											prefs={sessionItemDisplayPrefs}
											status={null}
											age={studioActivityAge(thread.archivedAt ?? 0)}
											isActive={isDrawnActive(thread.id)}
											phone={isPhone}
											onSelect={selectStudioRow}
											onRestore={restoreStudioRow}
											onDelete={handleDeleteSession}
											onContextMenu={handleContextMenu}
										/>
									))}
							</section>
						)}
					</div>
				) : (
					/* SIDEBAR CONTENT: SKINNY MODE */
					<div className="flex-1 flex flex-col min-h-0">
						{!studio && !isSecondaryWindow && (
							<div
								className="flex flex-col items-center py-2 border-b shrink-0"
								style={{ borderColor: theme.colors.border }}
							>
								<button
									type="button"
									onClick={(e) => {
										e.stopPropagation();
										void openOrCreateQuickChat();
									}}
									className="relative w-9 h-9 rounded-lg flex items-center justify-center transition-colors hover:bg-white/10"
									style={{
										backgroundColor: isQuickChatActive ? `${theme.colors.accent}28` : undefined,
										color: isQuickChatActive ? theme.colors.accent : theme.colors.textDim,
									}}
									title="Quick Chat (temporary scratchpad)"
									aria-label="Quick Chat"
								>
									<MessageCircle className="w-4 h-4" />
									{quickChatBusy && (
										<span
											className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full animate-pulse"
											style={{ backgroundColor: theme.colors.warning }}
										/>
									)}
									{!quickChatBusy && quickChatUnread && (
										<span
											className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full"
											style={{ backgroundColor: theme.colors.error }}
										/>
									)}
								</button>
							</div>
						)}
						<SkinnySidebar
							theme={theme}
							sortedSessions={railSessions.filter((s) => !s.isQuickChat)}
							projectThreads={renderStudioThreadsSection}
							activeSessionId={activeSessionId}
							groups={sortedGroups}
							activeBatchSessionIds={activeBatchSessionIds}
							contextWarningYellowThreshold={contextWarningYellowThreshold}
							contextWarningRedThreshold={contextWarningRedThreshold}
							getFileCount={getFileCount}
							setActiveSessionId={setActiveSessionId}
							handleContextMenu={handleContextMenu}
							visibleSessions={visibleRailSessions}
							showInitials={showLeftPanelCollapsedInitials}
							statusOf={studio ? statusOf : undefined}
							worktreeChildrenByParentId={sortedWorktreeChildrenByParentId}
						/>
					</div>
				)}
			</div>

			<div data-sidebar-bottom className="contents">
				{/* A Cappella's status row (expanded, live sessions only) and the rail's
				    voice toggle. Its on/off switch in the expanded Left Bar is the
				    footer microphone in `SidebarActions`. */}
				<VoiceDock theme={theme} collapsed={!leftSidebarOpen} shortcuts={shortcuts} />
				{studio && ompWorkbenchEnabled && !isSecondaryWindow && leftSidebarOpen && (
					<Suspense fallback={null}>
						<OmpStudioSidebarDock theme={theme} />
					</Suspense>
				)}
				{studio && leftSidebarOpen && <StudioSidebarNotices theme={theme} />}
				<SidebarActions
					theme={theme}
					leftSidebarOpen={leftSidebarOpen}
					hasNoSessions={liveSessions.length === 0}
					shortcuts={shortcuts}
					showUnreadAgentsOnly={showUnreadAgentsOnly}
					hasUnreadAgents={hasUnreadAgents}
					addNewSession={addNewSession}
					onSwitchAgent={() => {
						if (sessions.length > 0) {
							openCommandPalette('agents');
						}
					}}
					isAnyBusy={isAnyBusy}
					profilingActive={profilingActive}
					liveControl={!studio ? liveToggle : undefined}
					createNewGroup={!activeVirtualGrouping && !isSecondaryWindow ? createNewGroup : undefined}
					openFeedback={props.openFeedback}
					toggleShowUnreadAgentsOnly={toggleShowUnreadAgentsOnly}
				/>
			</div>

			{/* Session Context Menu */}
			{contextMenu && contextMenuSession && (
				<SessionMenu
					x={contextMenu.x}
					y={contextMenu.y}
					focusOnOpen={contextMenu.fromKeyboard}
					anchor={contextMenu.anchor}
					onActivate={() => {
						if (activeSessionId !== contextMenuSession.id || activeGroupChatId) {
							setActiveSessionId(contextMenuSession.id);
						}
					}}
					theme={theme}
					session={contextMenuSession}
					groups={groups}
					hasWorktreeChildren={sessions.some((s) => s.parentSessionId === contextMenuSession.id)}
					onRename={() => {
						useModalStore.getState().openModal('renameInstance', {
							sessionId: contextMenuSession.id,
							value: contextMenuSession.name,
						});
					}}
					onEdit={() => onEditAgent(contextMenuSession)}
					onDuplicate={() => {
						useModalStore
							.getState()
							.openModal('newInstance', { duplicatingSessionId: contextMenuSession.id });
						setContextMenu(null);
					}}
					onExport={
						canExportAgent(contextMenuSession)
							? () =>
									useModalStore
										.getState()
										.openModal('agentExport', { sessionId: contextMenuSession.id })
							: undefined
					}
					onToggleBookmark={() => toggleBookmark(contextMenuSession.id)}
					showGroupActions={!activeVirtualGrouping}
					onMoveToGroup={(groupId) => handleMoveToGroup(contextMenuSession.id, groupId)}
					onDelete={() => handleDeleteSession(contextMenuSession.id)}
					onArchive={
						isConversationSession(contextMenuSession)
							? () => void archiveConversation(contextMenuSession.id)
							: undefined
					}
					onRestore={
						isArchivedConversation(contextMenuSession)
							? () => void unarchiveConversation(contextMenuSession.id)
							: undefined
					}
					onPromoteToAgent={
						isConversationSession(contextMenuSession)
							? () => promoteConversationToAgent(contextMenuSession.id)
							: undefined
					}
					onDismiss={() => setContextMenu(null)}
					onCreatePR={
						onOpenCreatePR && contextMenuSession.parentSessionId
							? () => onOpenCreatePR(contextMenuSession)
							: undefined
					}
					onQuickCreateWorktree={
						onQuickCreateWorktree && !contextMenuSession.parentSessionId
							? () => onQuickCreateWorktree(contextMenuSession)
							: undefined
					}
					onConfigureWorktrees={
						onOpenWorktreeConfig && !contextMenuSession.parentSessionId
							? () => onOpenWorktreeConfig(contextMenuSession)
							: undefined
					}
					onDeleteWorktree={
						onDeleteWorktree && contextMenuSession.parentSessionId
							? () => onDeleteWorktree(contextMenuSession)
							: undefined
					}
					onCreateGroup={
						onCreateGroupAndMove
							? () => onCreateGroupAndMove(contextMenuSession.id)
							: createNewGroup
					}
					onConfigureCue={onConfigureCue ? () => onConfigureCue(contextMenuSession) : undefined}
					windowTargets={
						windowCtx ? buildWindowMoveTargets(windowCtx.windows, contextMenuSession.id) : undefined
					}
					onMoveToNewWindow={
						windowCtx
							? () => void windowCtx.moveSessionToNewWindow(contextMenuSession.id)
							: undefined
					}
					onMoveToWindow={
						windowCtx
							? (targetWindowId) =>
									void windowCtx.moveSessionToWindow(contextMenuSession.id, targetWindowId)
							: undefined
					}
					onRenameWindow={
						windowCtx
							? (targetWindowId, name) => void windowCtx.renameWindow(targetWindowId, name)
							: undefined
					}
				/>
			)}

			{/* Group Context Menu */}
			{groupContextMenu && groupContextMenuGroup && (
				<GroupContextMenu
					x={groupContextMenu.x}
					y={groupContextMenu.y}
					theme={theme}
					group={groupContextMenuGroup}
					memberCount={groupContextMenuMemberCount}
					eligibleParentGroups={groupContextMenuEligibleParentGroups}
					groupsPlusEnabled={groupsPlusEnabled}
					onMoveInto={(parentGroupId) => setGroupParent(groupContextMenuGroup.id, parentGroupId)}
					onMoveToTopLevel={() => setGroupParent(groupContextMenuGroup.id, undefined)}
					onNewGroupInside={() => createNewGroup(groupContextMenuGroup.id)}
					onToggleHidden={() => toggleGroupHidden(groupContextMenuGroup.id)}
					windowTargets={
						windowCtx
							? buildGroupWindowMoveTargets(
									windowCtx.windows,
									// Every agent in the group, not just the ones this window shows:
									// "already here" means the WHOLE group is here.
									collectGroupAgentIds(
										allSessions,
										groups,
										groupContextMenuGroup.id,
										groupsPlusEnabled
									)
								)
							: undefined
					}
					onMoveToNewWindow={
						windowCtx
							? () => void windowCtx.moveGroupToNewWindow(groupContextMenuGroup.id)
							: undefined
					}
					onMoveToWindow={
						windowCtx
							? (targetWindowId) =>
									void windowCtx.moveGroupToWindow(groupContextMenuGroup.id, targetWindowId)
							: undefined
					}
					onRename={() => {
						useModalStore.getState().openModal('renameGroup', {
							groupId: groupContextMenuGroup.id,
							value: groupContextMenuGroup.name,
							emoji: groupContextMenuGroup.emoji,
							icon: groupContextMenuGroup.icon,
							color: groupContextMenuGroup.color,
						});
					}}
					onGroupSettings={() => getModalActions().openGroupSettings(groupContextMenuGroup.id)}
					onOpenDelegationGraph={() =>
						getModalActions().openDelegationGraph(groupContextMenuGroup.id)
					}
					onNewAgent={() => {
						// Expand the group so the new agent is visible when it lands here.
						if (groupContextMenuGroup.collapsed) {
							toggleGroup(groupContextMenuGroup.id);
						}
						useModalStore.getState().openModal('newInstance', {
							duplicatingSessionId: null,
							presetGroupId: groupContextMenuGroup.id,
						});
					}}
					onImportAgent={() => {
						// Expand the group so the imported agents are visible when they land.
						if (groupContextMenuGroup.collapsed) {
							toggleGroup(groupContextMenuGroup.id);
						}
						useModalStore.getState().openModal('agentImport', {
							groupId: groupContextMenuGroup.id,
						});
					}}
					onDelete={
						// Worktree groups always cascade-delete (handler removes agents).
						isWorktreeGroup(groupContextMenuGroup) && onDeleteWorktreeGroup
							? () => onDeleteWorktreeGroup(groupContextMenuGroup.id)
							: groupContextMenuMemberCount === 0
								? () =>
										showConfirmation(
											`Are you sure you want to delete the group "${groupContextMenuGroup.name}"?`,
											() => {
												setGroups((prev) =>
													removeGroupAndPromoteChildren(prev, groupContextMenuGroup.id)
												);
											}
										)
								: () =>
										showConfirmation(
											`Delete the group "${groupContextMenuGroup.name}"? Its ${groupContextMenuMemberCount} agent${groupContextMenuMemberCount === 1 ? '' : 's'} will be moved out of the group, not deleted.`,
											() => {
												const gid = groupContextMenuGroup.id;
												// Ungroup members (and their synced worktree children) first.
												setSessions((prev) =>
													prev.map((s) => (s.groupId === gid ? { ...s, groupId: undefined } : s))
												);
												setGroups((prev) => removeGroupAndPromoteChildren(prev, gid));
											}
										)
					}
					deleteLabel={
						isWorktreeGroup(groupContextMenuGroup) ? 'Remove Group and Agents' : 'Delete Group'
					}
					onDismiss={() => setGroupContextMenu(null)}
				/>
			)}
		</div>
	);
}

export const SessionList = memo(SessionListInner);
