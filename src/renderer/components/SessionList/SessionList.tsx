import React, {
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
	Radio,
	Folder,
	Menu,
	Bookmark,
	Trophy,
	Trash2,
	Bot,
	Star,
	Link2,
	MessageCircle,
} from 'lucide-react';
import { openOrCreateQuickChat } from '../../utils/quickChat';
import { GhostIconButton } from '../ui/GhostIconButton';
import { HamburgerDropdown } from './HamburgerDropdown';
import { NowPlayingIndicator } from '../MediaPlayback/NowPlayingIndicator';
import {
	subscribeSidebarReveal,
	getSidebarRevealToken,
	markLeftBarPointerInput,
	clearLeftBarPointerInput,
	takeLeftBarPointerInput,
} from '../../utils/sidebarReveal';
import type { Session, Group, Theme } from '../../types';
import { isWorktreeGroup } from '../../../shared/types';
import { canSetGroupParent, removeGroupAndPromoteChildren } from '../../../shared/groupHierarchy';
import { resolveGroupAppearance } from '../ui/groupAppearanceOptions';
import { SafeSvgIcon } from '../ui/SafeSvgIcon';
import { getBadgeForTime } from '../../constants/conductorBadges';
import { SessionItem } from '../SessionItem';
import { LongPressable, longPressMouseEvent } from '../shared/LongPressable';
import { GroupChatList } from '../GroupChatList';
import { useLiveOverlay, useResizablePanel, useViewportBreakpoint } from '../../hooks';
import { useGitFileStatus } from '../../contexts/GitStatusContext';
import { useUIStore } from '../../stores/uiStore';
import { useSessionStore } from '../../stores/sessionStore';
import { selectGroupsPlusEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useBatchStore, selectActiveBatchSessionIds } from '../../stores/batchStore';
import { useActiveOutageSessionSignature } from '../../stores/retryStore';
import { useShallow } from 'zustand/react/shallow';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import { sidebarSessionEquality } from '../../stores/sessionEquality';
import { useGroupChatStore } from '../../stores/groupChatStore';
import { useSidebarNavStore } from '../../stores/sidebarNavStore';
import { useInlineWizardContext } from '../../contexts/InlineWizardContext';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { rollUpWizardActivityToSessions } from '../../utils/wizardActivity';
import { buildSessionJumpSlotMap } from '../../utils/sessionJumpSlots';
import { getModalActions, selectModalOpen, useModalStore } from '../../stores/modalStore';
import { UpdateCheckModal } from '../UpdateCheckModal';
import { SessionContextMenu } from './SessionContextMenu';
import {
	buildGroupWindowMoveTargets,
	buildWindowMoveTargets,
	collectGroupAgentIds,
	scopeSessionsToOwningWindow,
} from '../../utils/windowTargets';
import { GroupContextMenu } from './GroupContextMenu';
import { WizardIndicator } from './WizardIndicator';
import { PluginUiItemsSlot } from '../plugins/PluginUiItemsSlot';
import { BusyWand } from './BusyWand';
import { HamburgerMenuContent } from './HamburgerMenuContent';
import { CollapsedSessionPillRows } from './CollapsedSessionPill';
import { EscCloseButton } from '../ui/EscCloseButton';
import { SidebarActions } from './SidebarActions';
import { SkinnySidebar } from './SkinnySidebar';
import { LiveOverlayPanel } from './LiveOverlayPanel';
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
import { SIDE_PANEL_WIDTH_CSS_VAR } from '../../utils/sidePanelWidth';
import { getBusyGroupChatIds } from '../../utils/groupChatStatus';
import { useEventListener } from '../../hooks/utils/useEventListener';
import type { StarredItem } from '../../hooks/session/useStarredItems';
import { safeClipboardWrite } from '../../utils/clipboard';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { buildSessionDeepLink } from '../../../shared/deep-link-urls';
import { useHeaderTextDelta } from '../../hooks/ui/useHeaderTextDelta';
import { usePluginContributions } from '../../hooks/usePluginContributions';
import { usePluginGroupings } from '../../hooks/usePluginGroupings';
import { buildVirtualGrouping } from '../../utils/pluginGroupings';
import { isGroupChatBusy, type GroupChatBusySnapshot } from '../../utils/groupChatStatus';
import { selectVisibleGroupChats } from '../../utils/groupChatOrdering';
import {
	buildSidebarRowOrder,
	layoutGroupSections,
	layoutVirtualGroupSections,
	sidebarChildNavKey,
	sidebarNavKey,
	sidebarWorktreeChildren,
	sidebarWorktreesExpanded,
	type SidebarRowVariant,
	type SidebarSessionSection,
} from '../../utils/sidebarRowOrder';
import { starredSectionPassesUnreadFilter } from '../../utils/sidebarMembership';

/**
 * Sidebar widths at which the header's two pills can afford their text labels.
 *
 * The header row neither wraps nor scrolls, so every element in it earns its
 * width or drops its text. Both pills shed their label the same way; the
 * now-playing one needs more room because it sits further right and carries
 * more chrome (two buttons and a divider, none of which are ever dropped -
 * they are the whole transport a minimized player has). Its tooltip names the
 * file at any width.
 */
/**
 * All of these are measured against the BASELINE font - Roboto Mono at a 14px
 * root, which is what Maestro always rendered in before the interface font
 * became a setting. They are corrected for the font actually in use by
 * `useHeaderTextDelta`, which adds however much wider each label got. Do not
 * re-measure them against whatever font you happen to be running: the delta
 * would then be applied on top of a correction already baked in.
 */
const LIVE_LABEL_MIN_WIDTH = 256;
const NOW_PLAYING_LABEL_MIN_WIDTH = 401;
/**
 * Room the achievements badge takes when the conductor has one.
 */
const HEADER_BADGE_WIDTH = 39;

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

	/** @deprecated Prefer sidebarNavStore; optional when sync host is mounted. */
	starredItems?: StarredItem[];
	/** @deprecated Prefer sidebarNavStore; optional when sync host is mounted. */
	activateStarredItem?: (item: StarredItem) => void | Promise<void>;

	// Ref for the sidebar container (for focus management)
	sidebarContainerRef?: React.RefObject<HTMLDivElement>;

	// Domain handlers
	toggleGlobalLive: () => Promise<void>;
	restartWebServer: () => Promise<string | null>;
	toggleGroup: (groupId: string) => void;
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

function SessionListInner(props: SessionListProps) {
	const pluginContributions = usePluginContributions();
	// Store subscriptions
	// PERF: Equality fn skips re-renders driven purely by streaming log/usage
	// updates. The sidebar only reads name/state/bookmarked/groupId/aiTabs.hasUnread,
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
	const activeSessionId = useSessionStore((s) => s.activeSessionId);
	const leftSidebarOpen = useUIStore((s) => s.leftSidebarOpen);
	const updateCheckModalOpen = useModalStore(selectModalOpen('updateCheck'));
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
	const starredSectionCollapsed = useSettingsStore((s) => s.starredSessionsCollapsed);
	const showStarredSessionsSection = useSettingsStore((s) => s.showStarredSessionsSection);
	const showStarredInUnreadFilter = useSettingsStore((s) => s.showStarredInUnreadFilter);
	const pianolaEnabled = useSettingsStore((s) => s.encoreFeatures?.pianola);
	const groupsPlusEnabled = useSettingsStore(selectGroupsPlusEnabled);
	const pianolaSession = useSessionStore((s) => s.sessions.find((x) => x.isPianola));
	const quickChatSession = useMemo(() => allSessions.find((x) => x.isQuickChat), [allSessions]);
	const showLeftPanelGroupMemberCount = useSettingsStore((s) => s.showLeftPanelGroupMemberCount);
	const showLeftPanelCollapsedInitials = useSettingsStore((s) => s.showLeftPanelCollapsedInitials);
	const leftPanelCollapsedPillsPerRow = useSettingsStore((s) => s.leftPanelCollapsedPillsPerRow);
	const autoRunStats = useSettingsStore((s) => s.autoRunStats);
	// How much wider the header's own labels render in the current interface font
	// than in the one the thresholds below were measured against. Zero when the
	// user is on the original monospace face.
	const headerTextDelta = useHeaderTextDelta();
	const headerBadgeWidth =
		autoRunStats && autoRunStats.currentBadgeLevel > 0
			? HEADER_BADGE_WIDTH * headerTextDelta.remScale
			: 0;
	const nowPlayingCompact = leftSidebarWidthState < NOW_PLAYING_LABEL_MIN_WIDTH + headerBadgeWidth;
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
	// Always fetched - the indicator shows whenever a .maestro/cue.yaml has subscriptions,
	// regardless of whether the Cue Encore Feature is enabled (that only gates execution).
	const [cueSessionMap, setCueSessionMap] = useState<
		Map<string, { count: number; active: boolean; failing: number }>
	>(new Map());
	useEffect(() => {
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
	}, [sessions.length]);
	// Starred Sessions: prefer sidebarNavStore (shared with Cmd+[ / ] cycling).
	// Props remain for tests that inject fixtures without mounting SidebarNavSync.
	const storeStarredItems = useSidebarNavStore((s) => s.starredItems);
	const storeActivateStarredItem = useSidebarNavStore((s) => s.activateStarredItem);
	const starredItems = props.starredItems ?? storeStarredItems;
	const activateStarredItem = props.activateStarredItem ?? storeActivateStarredItem;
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
		const revealSwitch = switched && !takeLeftBarPointerInput();
		if (!requested && !revealSwitch) return;
		const frame = requestAnimationFrame(() => {
			const container = listScrollRef.current;
			if (!container) return;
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
			if (!navKey) return;
			const el = container.querySelector(`[data-nav-key="${CSS.escape(navKey)}"]`);
			el?.scrollIntoView({ block: 'nearest' });
		});
		return () => cancelAnimationFrame(frame);
	}, [revealToken, activeSessionId, activeGroupChatId]);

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
	const setLeftSidebarWidthState = useSettingsStore.getState().setLeftSidebarWidth;

	// Modal actions (stable, accessed via store)
	const {
		setAboutModalOpen,
		setRenameInstanceModalOpen,
		setRenameInstanceValue,
		setRenameInstanceSessionId,
	} = getModalActions();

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
	const isAnyBusy = useMemo(
		() =>
			sessions.some((s) => s.state === 'busy') ||
			activeBatchSessionIds.length > 0 ||
			isAnyGroupChatBusy,
		[sessions, activeBatchSessionIds, isAnyGroupChatBusy]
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
			stuckOutageIds: outageIdsFromSignature(stuckOutageSignature),
		}),
		[activeBatchSessionIds, stuckOutageSignature]
	);
	// Drives the Bell button's dot. It must agree with what the unread filter
	// would actually reveal, and that filter keeps unread group chats too - a
	// dot-less bell that still un-hides a room reads as a bug. Agents route
	// through sessionNeedsAttention so this can't drift from the filter itself.
	const hasUnreadAgents = useMemo(
		() =>
			sessions.some((s) => sessionNeedsAttention(s, attentionCtx)) ||
			groupChats.some((c) => !c.archived && unreadGroupChatIds.has(c.id)),
		[sessions, attentionCtx, groupChats, unreadGroupChatIds]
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
		copyFlash,
		setCopyFlash,
		handleTunnelToggle,
		restartTunnel,
	} = useLiveOverlay(isLiveMode);

	// Context menu state
	const [contextMenu, setContextMenu] = useState<{
		x: number;
		y: number;
		sessionId: string;
	} | null>(null);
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
	const { isXs } = useViewportBreakpoint();
	const ignoreNextBlurRef = useRef(false);
	// Scrollable list viewport - used to keep the keyboard-selected row in view.
	const listScrollRef = useRef<HTMLDivElement>(null);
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
	const handleContextMenu = useCallback((e: React.MouseEvent, sessionId: string) => {
		e.preventDefault();
		e.stopPropagation();
		setContextMenu({ x: e.clientX, y: e.clientY, sessionId });
	}, []);

	const handleGroupContextMenu = useCallback((e: React.MouseEvent, groupId: string) => {
		e.preventDefault();
		e.stopPropagation();
		setGroupContextMenu({ x: e.clientX, y: e.clientY, groupId });
	}, []);

	const handleMoveToGroup = useCallback(
		(sessionId: string, groupId: string) => {
			const normalizedGroupId = groupId || undefined;
			setSessions((prev) =>
				prev.map((s) => {
					if (s.id === sessionId) return { ...s, groupId: normalizedGroupId };
					// Also update worktree children to keep groupId in sync
					if (s.parentSessionId === sessionId) return { ...s, groupId: normalizedGroupId };
					return s;
				})
			);
		},
		[setSessions]
	);

	const handleDeleteSession = (sessionId: string) => {
		// Use the parent's delete handler if provided (includes proper cleanup)
		if (onDeleteSession) {
			onDeleteSession(sessionId);
			return;
		}
		// Fallback to local delete logic
		const session = sessions.find((s) => s.id === sessionId);
		if (!session) return;
		showConfirmation(
			`Are you sure you want to remove "${session.name}"? This action cannot be undone.`,
			() => {
				setSessions((prev) => {
					const remaining = prev.filter((s) => s.id !== sessionId);
					// If deleting the active session, switch to another one
					const currentActive = useSessionStore.getState().activeSessionId;
					if (currentActive === sessionId && remaining.length > 0) {
						setActiveSessionId(remaining[0].id);
					}
					return remaining;
				});
			}
		);
	};

	// Close menu when clicking outside. Clicks inside the phone full-screen
	// sheet don't count as outside - it renders through a body portal (see
	// HamburgerDropdown), so menuRef.contains() can't see it.
	useEffect(() => {
		const handleClickOutside = (e: MouseEvent) => {
			if ((e.target as Element).closest?.('[data-hamburger-sheet]')) return;
			if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
				setMenuOpen(false);
			}
		};
		if (menuOpen) {
			document.addEventListener('mousedown', handleClickOutside);
			return () => document.removeEventListener('mousedown', handleClickOutside);
		}
	}, [menuOpen]);

	// Close overlays/menus with Escape key
	useEffect(() => {
		const handleEscKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				if (liveOverlayOpen) {
					setLiveOverlayOpen(false);
					e.stopPropagation();
				} else if (menuOpen) {
					setMenuOpen(false);
					e.stopPropagation();
				}
			}
		};
		if (liveOverlayOpen || menuOpen) {
			document.addEventListener('keydown', handleEscKey);
			return () => document.removeEventListener('keydown', handleEscKey);
		}
	}, [liveOverlayOpen, menuOpen]);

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
		ungroupedSessions,
		sortedUngroupedSessions,
		sortedUngroupedParentSessions,
		sortedFilteredSessions,
		sortedGroups,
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
		stuckOutageSignature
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
				? buildVirtualGrouping(activeVirtualGrouping, sortedFilteredSessions)
				: undefined,
		[activeVirtualGrouping, sortedFilteredSessions]
	);
	const selectGroupingMode = useCallback((id: string) => {
		setGroupingMode(id);
		void window.maestro.settings.set('leftSidebarGroupingMode', id);
	}, []);

	const { orderedGroups, groupById, childrenByParentId } = useMemo(() => {
		const groupById = new Map(sortedGroups.map((group) => [group.id, group]));
		if (!groupsPlusEnabled) {
			return {
				orderedGroups: sortedGroups,
				groupById,
				childrenByParentId: new Map<string, Group[]>(),
			};
		}

		const childrenByParentId = new Map<string, Group[]>();
		const rootGroups: Group[] = [];

		for (const group of sortedGroups) {
			const parent = group.parentGroupId ? groupById.get(group.parentGroupId) : undefined;
			if (!parent || parent.parentGroupId) {
				rootGroups.push(group);
				continue;
			}

			const children = childrenByParentId.get(parent.id);
			if (children) {
				children.push(group);
			} else {
				childrenByParentId.set(parent.id, [group]);
			}
		}

		return {
			orderedGroups: rootGroups.flatMap((group) => [
				group,
				...(childrenByParentId.get(group.id) ?? []),
			]),
			groupById,
			childrenByParentId,
		};
	}, [groupsPlusEnabled, sortedGroups]);

	// The group sections this window draws. The primary draws every group (empty
	// ones included - it owns the fleet). A secondary draws only the groups that
	// hold an agent it owns, so a group moved here with "Move Group to Window"
	// arrives as a group instead of being flattened; a parent stays when only its
	// subgroup holds owned agents. With no owned grouped agents it falls back to
	// the flat focused list.
	const displayGroups = useMemo(() => {
		if (!isSecondaryWindow) return orderedGroups;
		const holdsOwned = (groupId: string) => (sortedGroupSessionsById.get(groupId)?.length ?? 0) > 0;
		return orderedGroups.filter(
			(group) =>
				holdsOwned(group.id) ||
				(childrenByParentId.get(group.id) ?? []).some((child) => holdsOwned(child.id))
		);
	}, [isSecondaryWindow, orderedGroups, sortedGroupSessionsById, childrenByParentId]);
	const hasDisplayGroups = isSecondaryWindow ? displayGroups.length > 0 : groups.length > 0;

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
	const groupSectionLayouts = useMemo(
		() =>
			layoutGroupSections(displayGroups, {
				sessionsByGroupId: sortedGroupSessionsById,
				groupById,
				childrenByParentId,
				groupsPlusEnabled,
				showUnreadAgentsOnly,
			}),
		[
			displayGroups,
			sortedGroupSessionsById,
			groupById,
			childrenByParentId,
			groupsPlusEnabled,
			showUnreadAgentsOnly,
		]
	);
	const virtualGroupSectionLayouts = useMemo(
		() =>
			virtualGrouping
				? layoutVirtualGroupSections(virtualGrouping, virtualCollapsed, sortedFilteredSessions)
				: [],
		[virtualGrouping, virtualCollapsed, sortedFilteredSessions]
	);
	// 'flat' when no groups are drawn, 'folder' for the Ungrouped Agents folder.
	const ungroupedLayout: 'flat' | 'folder' | 'none' = activeVirtualGrouping
		? 'none'
		: sessions.length > 0 && !hasDisplayGroups
			? 'flat'
			: hasDisplayGroups && ungroupedSessions.length > 0
				? 'folder'
				: 'none';
	const groupChatSectionDrawn =
		!!(
			onNewGroupChat &&
			onOpenGroupChat &&
			onEditGroupChat &&
			onRenameGroupChat &&
			onDeleteGroupChat
		) && sessions.filter((s) => s.toolType !== 'terminal').length >= 2;

	const visibleRows = useMemo(() => {
		if (!leftSidebarOpen) return null;
		const sections: SidebarSessionSection[] = [];
		if (pianolaRowDrawn && pianolaSession) {
			sections.push({ variant: 'flat', sessions: [pianolaSession] });
		}
		if (bookmarksSectionDrawn && !bookmarksCollapsed) {
			sections.push({ variant: 'bookmark', sessions: sortedBookmarkedSessions });
		}
		if (activeVirtualGrouping) {
			for (const layout of virtualGroupSectionLayouts) {
				if (!layout.collapsed) sections.push({ variant: 'group', sessions: layout.sessions });
			}
		} else {
			for (const layout of groupSectionLayouts) {
				if (layout.expanded) {
					sections.push({ variant: 'group', groupId: layout.group.id, sessions: layout.sessions });
				}
			}
		}
		if (ungroupedLayout === 'flat') {
			sections.push({ variant: 'flat', sessions: sortedFilteredSessions });
		} else if (ungroupedLayout === 'folder' && !ungroupedCollapsed) {
			sections.push({ variant: 'ungrouped', sessions: sortedUngroupedSessions });
		}
		return buildSidebarRowOrder({
			starredItems: starredSectionDrawn && !starredSectionCollapsed ? starredItems : [],
			sections,
			drawnWorktreeChildren: (parent) =>
				onToggleWorktreeExpanded && sidebarWorktreesExpanded(parent, showUnreadAgentsOnly)
					? worktreeChildrenFor(parent)
					: [],
			groupChats:
				groupChatSectionDrawn && groupChatsExpanded
					? selectVisibleGroupChats(groupChats, {
							sortAlphabetical: groupChatSortAlphabetical,
							showArchived: showArchivedGroupChats,
							showUnreadAgentsOnly,
							activeGroupChatId,
							isChatBusy: (id) => isGroupChatBusy(id, groupChatBusySnapshot),
							isChatUnread: (id) => unreadGroupChatIds.has(id),
						})
					: [],
		});
	}, [
		leftSidebarOpen,
		pianolaRowDrawn,
		pianolaSession,
		bookmarksSectionDrawn,
		bookmarksCollapsed,
		sortedBookmarkedSessions,
		activeVirtualGrouping,
		virtualGroupSectionLayouts,
		groupSectionLayouts,
		ungroupedLayout,
		ungroupedCollapsed,
		sortedFilteredSessions,
		sortedUngroupedSessions,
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
	// Layout effect: published before paint, so a Cmd+[ in the same tick as a
	// filter or collapse change walks the list the user is about to see.
	const setVisibleRows = useSidebarNavStore((s) => s.setVisibleRows);
	useLayoutEffect(() => {
		setVisibleRows(visibleRows);
	}, [visibleRows, setVisibleRows]);
	useLayoutEffect(() => () => setVisibleRows(null), [setVisibleRows]);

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

	const selectHandlers = useMemo(() => {
		const map = new Map<string, () => void>();
		sessionsRef.current.forEach((s) => {
			map.set(s.id, () => {
				// Agent lives in another window: focus that window instead of stealing
				// it (single-window-per-agent). Otherwise select it here as before.
				const otherWindow = getSessionWindowRef.current?.(s.id);
				if (otherWindow) {
					void window.maestro.windows.focusWindow(otherWindow.windowId);
					return;
				}
				setActiveSessionId(s.id);
			});
		});
		return map;
	}, [sessionIdsKey, setActiveSessionId]);

	const dragStartHandlers = useMemo(() => {
		const map = new Map<string, () => void>();
		sessionsRef.current.forEach((s) => {
			map.set(s.id, () => handleDragStart(s.id));
		});
		return map;
	}, [sessionIdsKey, handleDragStart]);

	const contextMenuHandlers = useMemo(() => {
		const map = new Map<string, (e: React.MouseEvent) => void>();
		sessionsRef.current.forEach((s) => {
			map.set(s.id, (e: React.MouseEvent) => handleContextMenu(e, s.id));
		});
		return map;
	}, [sessionIdsKey, handleContextMenu]);

	const finishRenameHandlers = useMemo(() => {
		const map = new Map<string, (newName: string) => void>();
		sessionsRef.current.forEach((s) => {
			map.set(s.id, (newName: string) => finishRenamingSession(s.id, newName));
		});
		return map;
	}, [sessionIdsKey, finishRenamingSession]);

	const toggleBookmarkHandlers = useMemo(() => {
		const map = new Map<string, () => void>();
		sessionsRef.current.forEach((s) => {
			map.set(s.id, () => toggleBookmark(s.id));
		});
		return map;
	}, [sessionIdsKey, toggleBookmark]);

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

	// Helper component: Renders a session item with its worktree children (if any)
	const renderSessionWithWorktrees = (
		session: Session,
		variant: SidebarRowVariant,
		options: {
			keyPrefix: string;
			groupId?: string;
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
		const navKey = sidebarNavKey(variant, session.id, options.groupId);
		const globalIdx = navIndexMap?.get(navKey) ?? sortedSessionIndexById.get(session.id) ?? -1;
		// Suppressed while a Starred/Group-Chat cursor is live so only one row is highlighted.
		const isKeyboardSelected =
			activeFocus === 'sidebar' && !sidebarExtraSelection && globalIdx === selectedSidebarIndex;

		// In flat/ungrouped view, wrap sessions with worktrees in a left-bordered container
		// to visually associate parent and worktrees together (similar to grouped view)
		const needsWorktreeWrapper = hasWorktrees && (variant === 'flat' || variant === 'ungrouped');

		// When wrapped, use 'ungrouped' styling for flat sessions (no mx-3, consistent with grouped look)
		const effectiveVariant = needsWorktreeWrapper && variant === 'flat' ? 'ungrouped' : variant;

		// The Bookmarks section is a filtered view, not a real container - dragging
		// agents out of it or dropping them into it has no meaningful target (drops
		// previously fell through to "ungroup"). Disable drag/drop for those rows.
		const dragDisabled = variant === 'bookmark' || activeVirtualGrouping !== undefined;

		const content = (
			<>
				{/* Parent session - chevron in SessionItem toggles worktree expansion. */}
				<SessionItem
					session={session}
					variant={effectiveVariant}
					theme={theme}
					navDomKey={globalIdx >= 0 ? `idx:${globalIdx}` : undefined}
					isActive={
						activeSessionId === session.id &&
						!activeGroupChatId &&
						// While the keyboard cursor is parked on a Starred row, suppress the
						// parent agent's active highlight so the starred row is the sole
						// highlighted item - otherwise the agent's (stronger) active styling
						// steals visual focus from the row you actually navigated to.
						sidebarExtraSelection?.kind !== 'starred'
					}
					isKeyboardSelected={isKeyboardSelected}
					isDragging={draggingSessionId === session.id}
					isEditing={editingSessionId === `${options.keyPrefix}-${session.id}`}
					leftSidebarOpen={leftSidebarOpen}
					group={options.group}
					groupId={options.groupId}
					gitFileCount={getFileCount(session.id)}
					isInBatch={activeBatchSessionIds.includes(session.id)}
					jumpNumber={getSessionJumpNumber(session.id)}
					cueSubscriptionCount={cueSessionMap.get(session.id)?.count}
					cueActiveRun={cueSessionMap.get(session.id)?.active}
					cueFailingCount={cueSessionMap.get(session.id)?.failing}
					wizardActive={wizardActiveSessions.has(session.id)}
					wizardGeneratingDocs={!!wizardActiveSessions.get(session.id)?.isGeneratingDocs}
					worktreeChildCount={worktreeChildren.length}
					otherWindowNumber={windowCtx?.getSessionWindow(session.id)?.windowNumber}
					dragDisabled={dragDisabled}
					onSelect={selectHandlers.get(session.id)!}
					onDragStart={dragStartHandlers.get(session.id)!}
					onDragOver={handleDragOver}
					onDrop={options.onDrop || handleUngroupedDrop}
					onContextMenu={contextMenuHandlers.get(session.id)!}
					onFinishRename={finishRenameHandlers.get(session.id)!}
					onStartRename={getStartRenameHandler(`${options.keyPrefix}-${session.id}`)}
					onToggleBookmark={toggleBookmarkHandlers.get(session.id)!}
					onToggleWorktrees={onToggleWorktreeExpanded}
				/>

				{/* Worktree children with tree-connector visualization. Always rendered
				    so maxHeight + opacity drive the expand/collapse animation. */}
				{hasWorktrees && onToggleWorktreeExpanded && (
					<div
						className="tree-children transition-all duration-200 ease-in-out overflow-hidden"
						style={
							{
								'--tree-line-color': `${theme.colors.accent}30`,
								'--tree-bg-color': theme.colors.bgSidebar,
								maxHeight: worktreesExpanded ? `${worktreeChildren.length * 48}px` : '0px',
								opacity: worktreesExpanded ? 1 : 0,
							} as React.CSSProperties
						}
					>
						{worktreeChildren.map((child) => {
							const childNavKey = sidebarChildNavKey(variant, child.id, options.groupId);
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
				)}
			</>
		);

		// Wrap in left-bordered container for flat/ungrouped sessions with worktrees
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

	return (
		<div
			ref={sidebarContainerRef}
			tabIndex={0}
			data-panel="left"
			data-collapsed={leftSidebarOpen ? 'false' : 'true'}
			data-hidden={leftSidebarHidden ? 'true' : 'false'}
			className={`flex flex-col shrink-0 ${sidebarTransitionClass} outline-none relative z-20 maestro-side-panel maestro-side-panel--left`}
			style={
				{
					width: leftSidebarOpen ? `${leftSidebarWidthState}px` : '64px',
					// The drawer rule reads the open width from here (index.css).
					[SIDE_PANEL_WIDTH_CSS_VAR]: `${leftSidebarWidthState}px`,
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
					boxShadow:
						activeFocus === 'sidebar' && !activeGroupChatId
							? `inset -1px 0 0 ${theme.colors.accent}, inset 1px 0 0 ${theme.colors.accent}, inset 0 -1px 0 ${theme.colors.accent}`
							: undefined,
				} as React.CSSProperties
			}
			onPointerDownCapture={markLeftBarPointerInput}
			onClick={() => setActiveFocus('sidebar')}
			onFocus={() => setActiveFocus('sidebar')}
			onKeyDown={(e) => {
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
			<div
				className="pointer-events-none absolute top-0 bottom-0 right-0 w-px z-30"
				style={{
					background: `linear-gradient(180deg, transparent 0px, ${theme.colors.border} 64px, ${theme.colors.border} 100%)`,
				}}
			/>

			{/* Resize Handle */}
			{leftSidebarOpen && (
				<div
					className="resize-handle absolute top-0 right-0 w-3 h-full cursor-col-resize border-r-4 border-transparent hover:border-blue-500 transition-colors z-20"
					onPointerDown={onSidebarResizeStart}
				/>
			)}

			{/* Branding Header */}
			<div
				className="p-4 border-b flex items-center justify-between h-16 shrink-0 relative z-20"
				style={{
					borderColor: theme.colors.border,
					backgroundImage:
						theme.mode === 'light'
							? undefined
							: 'linear-gradient(180deg, rgba(139, 92, 246, 0.05) 0%, rgba(139, 92, 246, 0) 100%)',
				}}
			>
				{/* Continuous luminous cosmic bottom hairline matching MainPanelHeader */}
				{theme.mode !== 'light' && (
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
					<>
						{/* Left zone: hamburger menu and Agents section title. */}
						<div className="flex items-center gap-2 shrink-0">
							{/* Hamburger Menu */}
							<div className="relative z-30" ref={menuRef} data-tour="hamburger-menu">
								<GhostIconButton
									onClick={() => setMenuOpen(!menuOpen)}
									padding="p-2"
									title="Menu"
									color={theme.colors.textDim}
								>
									<Menu className="w-4 h-4" />
								</GhostIconButton>
								{/* Menu Overlay */}
								{menuOpen && (
									<HamburgerDropdown
										theme={theme}
										isPhone={isXs}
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

						{/* Indicator band. `flex-1` centers status indicators in the remaining
						    header width. `min-w-0` keeps the now-playing filename as the row's
						    shrink target on narrow sidebars. */}
						<div
							data-testid="sidebar-header-indicators"
							className="flex flex-1 items-center justify-center gap-2 min-w-0"
						>
							{/* Badge Level Indicator */}
							{autoRunStats && autoRunStats.currentBadgeLevel > 0 && (
								<button
									onClick={() => setAboutModalOpen(true)}
									className="flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-bold transition-colors hover:bg-white/10"
									title={`${getBadgeForTime(autoRunStats.cumulativeTimeMs)?.name || 'Apprentice'} - Click to view achievements`}
									style={{
										color: autoRunStats.currentBadgeLevel >= 8 ? '#FFD700' : theme.colors.accent,
									}}
								>
									<Trophy className="w-3 h-3" />
									<span>{autoRunStats.currentBadgeLevel}</span>
								</button>
							)}
							{/* Now playing - only while the floating player is hidden, so the
							    user can always see that audio is coming from Maestro and get
							    the widget back with one click. */}
							<NowPlayingIndicator theme={theme} compact={nowPlayingCompact} />
						</div>
					</>
				) : (
					// The collapsed rail carries no media pill. The rail is an icon strip
					// for agents, and a minimized player is restored by expanding the Left
					// Bar, where the full pill lives.
					<div className="w-full flex flex-col items-center gap-2 relative z-30" ref={menuRef}>
						<GhostIconButton onClick={() => setMenuOpen(!menuOpen)} padding="p-2" title="Menu">
							<BusyWand
								busy={isAnyBusy}
								profiling={profilingActive}
								sizeClass="w-6 h-6"
								color={theme.colors.accent}
							/>
						</GhostIconButton>
						{/* Menu Overlay for Collapsed Sidebar */}
						{menuOpen && (
							<HamburgerDropdown theme={theme} isPhone={isXs} onClose={() => setMenuOpen(false)}>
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
				)}
			</div>

			{/* SIDEBAR CONTENT: EXPANDED */}
			{leftSidebarOpen ? (
				<div
					ref={listScrollRef}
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
								placeholder="Filter agents..."
								value={sessionFilter}
								onChange={(e) => setSessionFilter(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === 'Escape') {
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
					{!isSecondaryWindow && (
						<div className="px-3 mb-2">
							<div
								data-testid="quick-chat-pinned-row"
								className="group relative flex items-center gap-2 rounded-lg border pl-3 pr-[11px] py-2 transition-all cursor-pointer"
								style={{
									backgroundColor: isQuickChatActive
										? `color-mix(in srgb, ${theme.colors.accent} 18%, ${theme.colors.bgActivity})`
										: `color-mix(in srgb, ${theme.colors.bgActivity} 55%, transparent)`,
									borderColor: isQuickChatActive ? `${theme.colors.accent}70` : theme.colors.border,
									boxShadow: isQuickChatActive ? `inset 2px 0 0 ${theme.colors.accent}` : undefined,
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
											backgroundColor: quickChatBusy ? theme.colors.warning : theme.colors.success,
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
					{pianolaRowDrawn && pianolaSession && (
						<div className="mb-1">
							{renderSessionWithWorktrees(pianolaSession, 'flat', {
								keyPrefix: 'pianola',
							})}
							<div className="mx-3 mt-1 border-t" style={{ borderColor: theme.colors.border }} />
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
					{starredSectionDrawn && (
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
									style={{ borderColor: theme.colors.accent }}
								>
									{starredItems.map((item) => {
										// Not focus-gated: a starred row has no separate "active" highlight,
										// so this doubles as the indicator when Cmd+[ / Cmd+] (a global
										// shortcut, fired with focus on the main panel) lands here.
										const isStarredKeyboardSelected =
											sidebarExtraSelection?.kind === 'starred' &&
											sidebarExtraSelection.key === item.key;
										// Open rows carry a tab, so they get the same deep link and unread
										// dot as the tab itself. A closed row has no tab for a link to open.
										const showUnread = item.kind === 'open' && item.hasUnread;
										return (
											<div
												key={item.key}
												className="group flex items-center hover:bg-white/5 transition-colors"
												style={{
													backgroundColor: isStarredKeyboardSelected
														? theme.colors.bgActivity + '40'
														: undefined,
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
														onClick={() => {
															const link = buildSessionDeepLink(item.parentSessionId, item.tabId);
															void safeClipboardWrite(link).then((ok) => {
																if (ok) flashCopiedToClipboard(link);
															});
														}}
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
									})}
								</div>
							)}
						</div>
					)}

					{/* BOOKMARKS SECTION - hidden when filtering by unread agents */}
					{bookmarksSectionDrawn && (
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
										{showLeftPanelGroupMemberCount && sortedBookmarkedParentSessions.length > 0 && (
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
									style={{ borderColor: theme.colors.accent }}
								>
									{sortedBookmarkedSessions.map((session) => {
										const group = groups.find((g) => g.id === session.groupId);
										return renderSessionWithWorktrees(session, 'bookmark', {
											keyPrefix: 'bookmark',
											group,
										});
									})}
								</div>
							) : (
								/* Collapsed Bookmarks Palette - uses subdivided pills for worktrees */
								<CollapsedSessionPillRows
									sessions={sortedBookmarkedParentSessions}
									keyPrefix="bookmark-collapsed"
									maxPerRow={leftPanelCollapsedPillsPerRow}
									onContainerClick={() => setBookmarksCollapsed(false)}
									theme={theme}
									activeBatchSessionIds={activeBatchSessionIds}
									leftSidebarWidth={leftSidebarWidthState}
									contextWarningYellowThreshold={contextWarningYellowThreshold}
									contextWarningRedThreshold={contextWarningRedThreshold}
									getFileCount={getFileCount}
									getWorktreeChildren={getWorktreeChildren}
									setActiveSessionId={setActiveSessionId}
								/>
							)}
						</div>
					)}

					{activeVirtualGrouping &&
						virtualGroupSectionLayouts.map((layout) => {
							const { group, parent, collapsed, sessions: groupSessions } = layout;
							return (
								<div key={group.id} className={parent ? 'ml-4 mb-1 rounded' : 'mb-1 rounded'}>
									<button
										type="button"
										className="w-full px-3 py-1.5 flex items-center gap-2 text-xs font-bold uppercase tracking-wider row-hover"
										style={{ color: theme.colors.textDim }}
										aria-expanded={!collapsed}
										onClick={() =>
											setVirtualCollapsed((previous) => ({ ...previous, [group.id]: !collapsed }))
										}
									>
										{collapsed ? (
											<ChevronRight className="w-3 h-3" />
										) : (
											<ChevronDown className="w-3 h-3" />
										)}
										<Folder className="w-3.5 h-3.5" />
										<span>{group.name}</span>
										<span className="normal-case font-normal opacity-60">
											from {activeVirtualGrouping.pluginName ?? activeVirtualGrouping.pluginId}
										</span>
									</button>
									{!collapsed && (
										<div
											className="flex flex-col border-l ml-4"
											style={{ borderColor: theme.colors.border }}
										>
											{groupSessions.map((session) =>
												renderSessionWithWorktrees(session, 'group', {
													keyPrefix: ['virtual', group.id].join('-'),
												})
											)}
										</div>
									)}
								</div>
							);
						})}

					{/* GROUPS - a secondary window draws only the groups holding its owned
					    agents (see `displayGroups`). */}
					{!activeVirtualGrouping &&
						groupSectionLayouts.map((layout) => {
							const { group, sessions: groupSessions, nested: isNestedGroup, expanded } = layout;
							const groupCollapsedPills = groupSessions.filter(
								(session) => !session.parentSessionId
							);
							const appearance = resolveGroupAppearance(
								groupsPlusEnabled ? group.icon : undefined,
								groupsPlusEnabled ? group.color : undefined,
								groupsPlusEnabled ? (pluginContributions.iconPacks ?? []) : []
							);
							return (
								<div
									key={group.id}
									data-group-depth={isNestedGroup ? 1 : 0}
									className={`${isNestedGroup ? 'ml-4 ' : ''}mb-1 rounded`}
									style={
										dragOverTarget === group.id
											? {
													outline: `1px dashed ${theme.colors.accent}`,
													outlineOffset: '-2px',
													backgroundColor: `${theme.colors.accent}14`,
												}
											: undefined
									}
									onDragEnter={() => handleDropTargetEnter(group.id)}
									onDragLeave={handleDropTargetLeave}
								>
									<LongPressable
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
												toggleGroup(group.id);
											}
										}}
										className="px-3 py-1.5 flex items-center justify-between cursor-pointer row-hover group"
										style={
											dragOverTarget === group.id
												? { backgroundColor: `${theme.colors.accent}33` }
												: undefined
										}
										onClick={() => toggleGroup(group.id)}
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
											{appearance.icon ? (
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
											)}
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
														if (e.key === 'Enter') {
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
														<span className="ml-1 opacity-60">({groupCollapsedPills.length})</span>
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
										{groupSessions.length === 0 && (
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
											groupSessions.length > 0 &&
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

									{expanded ? (
										<div
											className="flex flex-col border-l ml-4"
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
										<CollapsedSessionPillRows
											sessions={groupCollapsedPills}
											keyPrefix={`group-collapsed-${group.id}`}
											maxPerRow={leftPanelCollapsedPillsPerRow}
											onContainerClick={() => toggleGroup(group.id)}
											theme={theme}
											activeBatchSessionIds={activeBatchSessionIds}
											leftSidebarWidth={leftSidebarWidthState}
											contextWarningYellowThreshold={contextWarningYellowThreshold}
											contextWarningRedThreshold={contextWarningRedThreshold}
											getFileCount={getFileCount}
											getWorktreeChildren={getWorktreeChildren}
											setActiveSessionId={setActiveSessionId}
										/>
									) : null}
								</div>
							);
						})}

					{/* SESSIONS - Flat list when no groups are drawn (a secondary window with
					    no owned grouped agents counts), otherwise the Ungrouped folder. */}
					{ungroupedLayout === 'flat' ? (
						/* FLAT LIST - No groups exist yet, show sessions directly with New Agent button */
						<>
							<div className="flex flex-col">
								{sortedFilteredSessions.map((session) =>
									renderSessionWithWorktrees(session, 'flat', { keyPrefix: 'flat' })
								)}
							</div>
							{!showUnreadAgentsOnly && !isSecondaryWindow && (
								<div className="mt-4 px-3">
									<button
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
										Ungrouped Agents
										{showLeftPanelGroupMemberCount && sortedUngroupedParentSessions.length > 0 && (
											<span className="ml-1 opacity-60">
												({sortedUngroupedParentSessions.length})
											</span>
										)}
									</span>
									<WizardIndicator
										active={wizardRollup.groups.has(null)}
										generatingDocs={!!wizardRollup.groups.get(null)?.isGeneratingDocs}
									/>
								</div>
								{!showUnreadAgentsOnly && (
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
									>
										<Plus className="w-3 h-3" />
										<span>New Group</span>
									</button>
								)}
							</div>

							{!ungroupedCollapsed ? (
								<div
									className="flex flex-col border-l ml-4"
									style={{ borderColor: theme.colors.border }}
								>
									{sortedUngroupedSessions.map((session) =>
										renderSessionWithWorktrees(session, 'ungrouped', { keyPrefix: 'ungrouped' })
									)}
								</div>
							) : (
								/* Collapsed Ungrouped Palette - uses subdivided pills for worktrees */
								<CollapsedSessionPillRows
									sessions={sortedUngroupedParentSessions}
									keyPrefix="ungrouped-collapsed"
									maxPerRow={leftPanelCollapsedPillsPerRow}
									onContainerClick={() => setUngroupedCollapsed(false)}
									theme={theme}
									activeBatchSessionIds={activeBatchSessionIds}
									leftSidebarWidth={leftSidebarWidthState}
									contextWarningYellowThreshold={contextWarningYellowThreshold}
									contextWarningRedThreshold={contextWarningRedThreshold}
									getFileCount={getFileCount}
									getWorktreeChildren={getWorktreeChildren}
									setActiveSessionId={setActiveSessionId}
								/>
							)}
							{!showUnreadAgentsOnly && !isSecondaryWindow && (
								<div className="mt-3 px-3">
									<button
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
					) : !isSecondaryWindow && !showUnreadAgentsOnly ? (
						/* NO UNGROUPED AGENTS (or empty sidebar) - Show optional ungroup drop zone + New Agent button */
						<div
							className="mt-4 px-3"
							onDragOver={!activeVirtualGrouping && groups.length > 0 ? handleDragOver : undefined}
							onDragEnter={
								!activeVirtualGrouping && groups.length > 0
									? () => handleDropTargetEnter(UNGROUPED_DROP_TARGET)
									: undefined
							}
							onDragLeave={
								!activeVirtualGrouping && groups.length > 0 ? handleDropTargetLeave : undefined
							}
							onDrop={!activeVirtualGrouping && groups.length > 0 ? handleUngroupedDrop : undefined}
						>
							{/* Drop zone indicator when dragging - intensifies on hover so the
							    drop destination is obvious, matching the group-header affordance. */}
							{!activeVirtualGrouping &&
								groups.length > 0 &&
								(draggingSessionId || draggingGroupId) && (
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
							<button
								onClick={() => addNewSession()}
								className="w-full px-2 py-1.5 rounded-full text-2xs font-medium hover:opacity-80 transition-opacity flex items-center justify-center gap-1"
								style={{
									backgroundColor: theme.colors.accent + '20',
									color: theme.colors.accent,
									border: `1px solid ${theme.colors.accent}40`,
								}}
								title="Create new agent"
							>
								<Plus className="w-3 h-3" />
								<span>New Agent</span>
							</button>
						</div>
					) : null}

					{/* Flexible spacer to push group chats to bottom */}
					<div className="flex-grow min-h-4" />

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
				</div>
			) : (
				/* SIDEBAR CONTENT: SKINNY MODE */
				<div className="flex-1 flex flex-col min-h-0">
					{!isSecondaryWindow && (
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
						sortedSessions={sortedSessions.filter((s) => !s.isQuickChat)}
						activeSessionId={activeSessionId}
						groups={groups}
						activeBatchSessionIds={activeBatchSessionIds}
						contextWarningYellowThreshold={contextWarningYellowThreshold}
						contextWarningRedThreshold={contextWarningRedThreshold}
						getFileCount={getFileCount}
						setActiveSessionId={setActiveSessionId}
						handleContextMenu={handleContextMenu}
						showUnreadAgentsOnly={showUnreadAgentsOnly}
						stuckOutageSignature={stuckOutageSignature}
						showInitials={showLeftPanelCollapsedInitials}
						worktreeChildrenByParentId={sortedWorktreeChildrenByParentId}
					/>
				</div>
			)}

			{/* DOCKED UPDATE CHECK PANEL INSIDE LEFT RAIL */}
			{leftSidebarOpen && !leftSidebarHidden && updateCheckModalOpen && (
				<UpdateCheckModal
					theme={theme}
					docked
					onClose={() => getModalActions().setUpdateCheckModalOpen(false)}
				/>
			)}

			{/* SIDEBAR BOTTOM ACTIONS */}
			<SidebarActions
				theme={theme}
				leftSidebarOpen={leftSidebarOpen}
				hasNoSessions={sessions.length === 0}
				shortcuts={shortcuts}
				showUnreadAgentsOnly={showUnreadAgentsOnly}
				hasUnreadAgents={hasUnreadAgents}
				sidebarWidth={leftSidebarWidthState}
				addNewSession={addNewSession}
				onSwitchAgent={() => {
					if (sessions.length > 0) {
						getModalActions().setQuickActionOpen(true, 'agents');
					}
				}}
				isAnyBusy={isAnyBusy}
				profilingActive={profilingActive}
				liveControl={
					!isWebDesktop() ? (
						<div className="relative z-30 shrink-0" ref={liveOverlayRef} data-tour="remote-control">
							<button
								type="button"
								onClick={() => {
									if (!isLiveMode) {
										void toggleGlobalLive();
										setLiveOverlayOpen(true);
									} else {
										setLiveOverlayOpen(!liveOverlayOpen);
									}
								}}
								className={`flex items-center gap-1 px-2 py-1 rounded text-2xs font-bold transition-colors ${
									isLiveMode
										? 'bg-green-500/20 text-green-500 hover:bg-green-500/30'
										: 'text-gray-500 hover:bg-white/10'
								}`}
								title={
									isLiveMode
										? 'Web interface active - Click to show URL'
										: 'Click to enable web interface'
								}
							>
								<Radio className={`w-3 h-3 ${isLiveMode ? 'animate-pulse' : ''}`} />
								{leftSidebarWidthState >= LIVE_LABEL_MIN_WIDTH + headerTextDelta.liveLabel &&
									(isLiveMode ? 'LIVE' : 'OFFLINE')}
							</button>

							{/* LIVE Overlay with URL and QR Code */}
							{isLiveMode && liveOverlayOpen && webInterfaceUrl && (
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
								/>
							)}
						</div>
					) : undefined
				}
				createNewGroup={!activeVirtualGrouping && !isSecondaryWindow ? createNewGroup : undefined}
				openFeedback={props.openFeedback}
				toggleShowUnreadAgentsOnly={toggleShowUnreadAgentsOnly}
			/>

			{/* Session Context Menu */}
			{contextMenu && contextMenuSession && (
				<SessionContextMenu
					x={contextMenu.x}
					y={contextMenu.y}
					theme={theme}
					session={contextMenuSession}
					groups={groups}
					hasWorktreeChildren={sessions.some((s) => s.parentSessionId === contextMenuSession.id)}
					onRename={() => {
						setRenameInstanceValue(contextMenuSession.name);
						setRenameInstanceSessionId(contextMenuSession.id);
						setRenameInstanceModalOpen(true);
					}}
					onEdit={() => onEditAgent(contextMenuSession)}
					onDuplicate={() => {
						useModalStore
							.getState()
							.openModal('newInstance', { duplicatingSessionId: contextMenuSession.id });
						setContextMenu(null);
					}}
					onToggleBookmark={() => toggleBookmark(contextMenuSession.id)}
					showGroupActions={!activeVirtualGrouping}
					onMoveToGroup={(groupId) => handleMoveToGroup(contextMenuSession.id, groupId)}
					onDelete={() => handleDeleteSession(contextMenuSession.id)}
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
						const modalActions = getModalActions();
						modalActions.setRenameGroupId(groupContextMenuGroup.id);
						modalActions.setRenameGroupValue(groupContextMenuGroup.name);
						modalActions.setRenameGroupEmoji(groupContextMenuGroup.emoji);
						modalActions.setRenameGroupIcon(groupContextMenuGroup.icon);
						modalActions.setRenameGroupColor(groupContextMenuGroup.color);
						modalActions.setRenameGroupModalOpen(true);
					}}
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
