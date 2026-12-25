import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PhoneBottomSheet } from '../ui/PhoneBottomSheet';
import { AgentModePill } from '../SessionList/AgentModePill';
// Menu + Command are rc-only: the narrow-viewport sidebar opener and the Quick
// Actions button, neither of which exists on main's header.
import {
	Archive,
	ArchiveRestore,
	ArrowUpRight,
	Wand2,
	Columns,
	FileDiff,
	GitBranch,
	List,
	Bookmark,
	Brain,
	Menu,
	MessageSquare,
	Command,
	Pencil,
	Layers,
	Network,
	Terminal,
	Minimize2,
	RotateCcw,
	RefreshCw,
	GitFork,
	Download,
} from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { GitStatusWidget } from '../GitStatusWidget';
import { GitPillMenu } from '../GitPillMenu';
import { HoverTooltip } from '../ui/HoverTooltip';
import { useHoverTooltip } from '../../hooks/ui/useHoverTooltip';
import { useGitAgentActions } from '../../hooks/git/useGitAgentActions';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { NowPlayingIndicator } from '../MediaPlayback/NowPlayingIndicator';
import { ThroughputGaugeDockedPill } from '../ThroughputGauge/ThroughputGaugeDockedPill';
import { useUIStore } from '../../stores/uiStore';
import { useModalStore } from '../../stores/modalStore';
import { useViewportBreakpoint, usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import {
	useContextTimelineStore,
	CONTEXT_SURFACE_CLOSE_DELAY_MS,
	CONTEXT_SURFACE_GAP,
	CONTEXT_TIMELINE_RESIZE_KEY,
	resolveContextSurfaceWidth,
	type TimelineAnchorRect,
} from '../../stores/contextTimelineStore';
import type { Session, Theme, BatchRunState, AITab } from '../../types';
import type { AgentCapabilities } from '../../hooks/agent/useAgentCapabilities';
import { useContextWindow } from '../../hooks/mainPanel/useContextWindow';
import { useLiveTabUsage } from '../../hooks/mainPanel/useLiveTabUsage';
import { calculateDisplayInputTokens } from '../../utils/contextUsage';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { safeClipboardWrite } from '../../utils/clipboard';
import {
	useClaudeUsageSnapshot,
	useResolvedClaudeConfigDirKey,
} from '../../stores/claudeUsageStore';
import { formatCost, formatFutureTime } from '../../../shared/formatters';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { autoRunTaskCounts } from '../../../shared/autorunProgress';
import {
	computeTabConversationStats,
	formatConversationDuration,
} from '../../../shared/tabConversationStats';
import { useProviderProfiles } from '../../hooks/stats/useProviderProfiles';
import {
	isImplicitDefaultProfile,
	profileAccountShortLabel,
} from '../../../shared/providerProfiles';
import { PluginUiItemsSlot } from '../plugins/PluginUiItemsSlot';
import { StudioHeaderMoreMenu, type StudioHeaderMoreItem } from './StudioHeaderMoreMenu';
import { isArchivedConversation, isConversationSession } from '../../utils/studioThreads';
import {
	archiveConversation,
	promoteConversationToAgent,
	unarchiveConversation,
} from '../../services/studioProviderSwitch';
import { useSessionStore } from '../../stores/sessionStore';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { refreshTabFromExternalSession } from '../../services/ompSessionImporter';
import { OmpStudioHeaderIndicators } from '../OmpWorkbench/OmpStudioHeaderIndicators';
import { SkeletonBox } from '../ui/SkeletonBox';
import { getHarnessWorkbenchCapabilities } from '../../../shared/ompWorkbench';
import { STOP_BUTTON_TEXT_COLOR } from '../ui/StopTurnButton';

/** Snapshot an element's viewport rect as plain numbers for the timeline anchor. */
function rectOf(el: HTMLElement): TimelineAnchorRect {
	const r = el.getBoundingClientRect();
	return {
		top: r.top,
		left: r.left,
		bottom: r.bottom,
		right: r.right,
		width: r.width,
		height: r.height,
	};
}

/**
 * How long the pointer must rest on a header control before opening it. Long
 * enough that crossing the header on the way elsewhere doesn't trigger it,
 * short enough to feel immediate when aimed at.
 */
const HEADER_HOVER_OPEN_DELAY_MS = 150;

/**
 * Grace period after the pointer leaves the pill or the menu. Covers the gap
 * between them so the menu survives the trip across it.
 */
const GIT_MENU_CLOSE_DELAY_MS = 250;

export interface MainPanelHeaderProps {
	activeSession: Session;
	activeTab: AITab | null;
	theme: Theme;
	gitInfo: {
		branch: string;
		remote: string;
		ahead: number;
		behind: number;
		uncommittedChanges: number;
	} | null;
	activeTabContextWindow?: number;
	activeTabContextTokens?: number;
	activeTabContextUsage?: number;
	isCurrentSessionAutoMode: boolean;
	isCurrentSessionStopping: boolean;
	currentSessionBatchState: BatchRunState | null | undefined;
	isWorktreeChild: boolean | undefined;
	activeFileTabId: string | null | undefined;
	refreshGitStatus: () => Promise<void>;
	handleViewGitDiff: () => Promise<void>;
	getContextColor: (usage: number, theme: Theme) => string;
	setGitLogOpen?: (open: boolean) => void;
	setAgentSessionsOpen: (open: boolean) => void;
	setMemoryViewerOpen: (open: boolean) => void;
	setActiveAgentSessionId: (id: string | null) => void;
	onStopBatchRun?: (sessionId?: string) => void;
	onOpenWorktreeConfig?: () => void;
	hasCapability: (cap: keyof AgentCapabilities) => boolean;
	onSummarizeAndContinue?: () => void;
	/**
	 * Studio's unified header: the tab strip rendered inside this row, between
	 * the title group and the controls, instead of in a second row below.
	 * Omitted in Classic (and in Studio below the wide breakpoint).
	 */
	tabStrip?: React.ReactNode;
}

export const MainPanelHeader = React.memo(function MainPanelHeader({
	activeSession,
	activeTab,
	theme,
	gitInfo,
	activeTabContextWindow: activeTabContextWindowProp,
	activeTabContextTokens: activeTabContextTokensProp,
	activeTabContextUsage: activeTabContextUsageProp,
	isCurrentSessionAutoMode,
	isCurrentSessionStopping,
	currentSessionBatchState,
	isWorktreeChild,
	activeFileTabId,
	refreshGitStatus,
	handleViewGitDiff,
	getContextColor,
	setGitLogOpen,
	setAgentSessionsOpen,
	setMemoryViewerOpen,
	setActiveAgentSessionId,
	onStopBatchRun,
	onOpenWorktreeConfig,
	hasCapability,
	onSummarizeAndContinue,
	tabStrip,
}: MainPanelHeaderProps) {
	const shortcuts = useSettingsStore((s) => s.shortcuts);
	const showAgentName = useSettingsStore((s) => s.showAgentName);
	const showSessionIdPill = useSettingsStore((s) => s.showSessionIdPill);
	const showSessionCostPill = useSettingsStore((s) => s.showSessionCostPill);
	const rightPanelOpen = useUIStore((s) => s.rightPanelOpen);
	const leftSidebarHidden = useUIStore((s) => s.leftSidebarHidden);
	const leftSidebarOpen = useUIStore((s) => s.leftSidebarOpen);
	const studio = useSettingsStore(selectStudioEnabled);
	const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures.ompWorkbench));
	const ompWarm = useOmpWorkbenchStore((s) =>
		ompWorkbenchEnabled
			? Boolean(selectOmpRuntimeForTab(s.sessions, activeSession.id, activeTab?.id)?.warm)
			: false
	);
	// Narrowly subscribe to live tab usageStats & session contextUsage so
	// streaming usage ticks update the header cost/context widgets without
	// re-rendering MainPanel, TabBar, or InputArea. Falls back cleanly to props
	// when rendered standalone in unit tests without sessionStore.
	const activeTabId = activeTab?.id;
	const liveUsageSlice = useLiveTabUsage(activeSession.id, activeTabId);
	const liveSessionForContext = useMemo(
		() =>
			liveUsageSlice
				? {
						...activeSession,
						contextUsage: liveUsageSlice.sessionContextUsage,
						usageStats: liveUsageSlice.sessionUsageStats,
					}
				: null,
		[activeSession, liveUsageSlice]
	);
	const liveTabForContext = useMemo(
		() =>
			liveUsageSlice && activeTab
				? { ...activeTab, usageStats: liveUsageSlice.tabUsageStats }
				: null,
		[activeTab, liveUsageSlice]
	);
	const liveContextMetrics = useContextWindow(liveSessionForContext, liveTabForContext);
	const activeTabUsageStats = liveUsageSlice ? liveUsageSlice.tabUsageStats : activeTab?.usageStats;
	const activeTabContextWindow = liveUsageSlice
		? liveContextMetrics.activeTabContextWindow || (activeTabContextWindowProp ?? 0)
		: (activeTabContextWindowProp ?? 0);
	const activeTabContextTokens = liveUsageSlice
		? liveContextMetrics.activeTabContextTokens
		: (activeTabContextTokensProp ?? 0);
	const activeTabContextUsage = liveUsageSlice
		? liveContextMetrics.activeTabContextUsage
		: (activeTabContextUsageProp ?? 0);
	// Studio quiets the context readout until it crosses the user's own warning
	// thresholds (the same ones App binds into getContextColor), so a mostly
	// empty window does not read as a status signal in the title row.
	const contextWarningYellowThreshold = useSettingsStore(
		(s) => s.contextManagementSettings.contextWarningYellowThreshold ?? 60
	);
	const contextWarningRedThreshold = useSettingsStore(
		(s) => s.contextManagementSettings.contextWarningRedThreshold ?? 80
	);
	const contextLevel = !studio
		? undefined
		: activeTabContextUsage >= contextWarningRedThreshold
			? 'high'
			: activeTabContextUsage >= contextWarningYellowThreshold
				? 'warn'
				: 'ok';
	const { isNarrow } = useViewportBreakpoint();
	const isPhone = usePhoneLayout();
	const [mobileContextSheetOpen, setMobileContextSheetOpen] = useState(false);
	// On web-desktop phones the collapsed 64px strip is hidden entirely (see
	// index.css), so the collapsed sidebar has no visible affordance to reopen
	// it. Surface the inline hamburger in that case too - not just when the
	// sidebar is fully hidden. On the Electron desktop app isWebDesktop() is
	// false, so this reduces to the original leftSidebarHidden-only behavior.
	const showSidebarOpener = leftSidebarHidden || (isPhone && !leftSidebarOpen);

	// Claude Max plan usage (5-hour / weekly windows). Shown for any Claude
	// Code session - the source account is always derivable from session env
	// vars (override > agent default > implicit ~/.claude), so the popover
	// doesn't need a separate account picker. The snapshot is keyed by
	// canonical CLAUDE_CONFIG_DIR. When the spawner has already stamped
	// `claudeInteractive.lastUsageSnapshotKey` (Adaptive Mode / interactive
	// path), we prefer that exact key; otherwise we derive it from session +
	// agent env + home dir.
	const resolvedConfigDirKey = useResolvedClaudeConfigDirKey(activeSession);
	const batchUsageSnapshot = useClaudeUsageSnapshot(resolvedConfigDirKey);
	const showBatchUsage = activeSession?.toolType === 'claude-code';

	// Provider profile for the tab in view - the same attribution the Usage
	// Dashboard files this agent under, so the account named here and the
	// account whose quota bars render below are the same account by
	// construction. Null for providers with no account split (OpenCode, Droid)
	// and while $HOME is still resolving.
	const profileSessions = useMemo(() => [activeSession], [activeSession]);
	const activeProfile = useProviderProfiles(profileSessions).profiles[0];
	// Named only for a provider that splits: a config-dir account or a billed
	// credential. The account alone, never `@ host`: the same account reads the
	// same in every mode, and the mode pill says where the agent runs.
	const activeProfileLabel =
		activeProfile && (activeProfile.accountKey || activeProfile.credential)
			? profileAccountShortLabel(activeSession.toolType, activeProfile)
			: null;
	// The header fallback (shown while the gauge has no window) names only an
	// account that tells several apart; the implicit default ("Codex default"),
	// here or on a remote, is the one every single-account user is on.
	const showProfileFallback =
		!!activeProfile &&
		!!activeSession &&
		activeProfileLabel !== null &&
		!isImplicitDefaultProfile(activeSession.toolType, activeProfile);

	const headerRef = useRef<HTMLDivElement>(null);
	// Anchors the git menu, and is the hover target that opens it. Wrapping both
	// pills (SSH host + branch) means either one opens the menu, and it also
	// excludes them from click-outside so clicking a pill can't close it.
	const gitPillRef = useRef<HTMLDivElement>(null);
	// When the Right Bar closes the meter can pass under a stationary
	// pointer. Only deliberate hover should cover the conversation.
	const contextTooltip = useHoverTooltip(
		CONTEXT_SURFACE_CLOSE_DELAY_MS,
		studio ? HEADER_HOVER_OPEN_DELAY_MS : 0
	);

	// The gauge has two surfaces - Context Details on hover, the Context Timeline
	// on click - and they are alternatives for one spot, never a stack. The popover
	// stays hidden while ANY timeline panel is open (there is one app-wide, and it
	// anchors under this gauge), whatever the hover state says.
	const timelinePanelOpen = useContextTimelineStore((s) => s.panelSessionId !== null);
	const contextDetailsVisible = contextTooltip.isOpen && !timelinePanelOpen;
	// The popover's bordered box, measured at click time so the timeline opens in
	// exactly the space the popover held.
	const contextDetailsRef = useRef<HTMLDivElement>(null);
	const closeContextTooltip = contextTooltip.close;
	// The popover has no handles of its own (it closes on hover-out), so it takes
	// the width the user dragged the Timeline to. Resizing one resizes both.
	const contextSurfaceWidth = resolveContextSurfaceWidth(
		useSettingsStore((s) => s.modalSizes[CONTEXT_TIMELINE_RESIZE_KEY])
	);

	// Swap one surface for the other. The popover's size is read while it is still
	// laid out, then it is closed before the toggle. A toggle with no popover on
	// screen (keyboard focus) passes no size and the timeline uses its default.
	const toggleContextTimeline = useCallback(
		(gauge: HTMLElement) => {
			const box = contextDetailsRef.current?.getBoundingClientRect();
			const sourceSize =
				box && box.width > 0 && box.height > 0
					? { width: Math.round(box.width), height: Math.round(box.height) }
					: null;
			closeContextTooltip();
			useContextTimelineStore.getState().togglePanel(activeSession.id, rectOf(gauge), sourceSize);
		},
		[activeSession.id, closeContextTooltip]
	);

	// Message count and elapsed span for the tab in view - the same figures the
	// HTML export prints, so they can be read without exporting. Walking the log
	// array costs O(entries), so it only runs while the popover is on screen.
	// Subscribe narrowly to the live active tab's logs ONLY while the popover is
	// open (returning null when closed for 0 re-renders), with prop fallback for
	// standalone tests without sessionStore.
	const liveActiveTabLogs = useSessionStore((s) => {
		if (!contextDetailsVisible || !activeTabId) return null;
		const storeSession = s.sessions.find((item) => item.id === activeSession.id);
		return storeSession?.aiTabs?.find((t) => t.id === activeTabId)?.logs ?? null;
	});
	const conversationStats = useMemo(() => {
		if (!contextDetailsVisible) return null;
		return computeTabConversationStats(liveActiveTabLogs ?? activeTab?.logs);
	}, [contextDetailsVisible, liveActiveTabLogs, activeTab?.logs]);

	// The git menu opens on hover. The open delay keeps it from popping up while
	// the pointer merely crosses the header on its way somewhere else; the close
	// delay covers the gap between the pill and the menu below it.
	const gitMenu = useHoverTooltip(GIT_MENU_CLOSE_DELAY_MS, HEADER_HOVER_OPEN_DELAY_MS);
	const gitMenuOpen = activeSession.isGitRepo && gitMenu.isOpen;

	// Hover/focus handlers, suppressed entirely for non-git agents, which draw no
	// branch pill, so the empty wrapper has no hidden behavior.
	const gitPillHoverHandlers = activeSession.isGitRepo
		? {
				onMouseEnter: gitMenu.triggerHandlers.onMouseEnter,
				onMouseLeave: gitMenu.triggerHandlers.onMouseLeave,
				// Keyboard parity: tabbing to a pill opens the menu immediately,
				// since focus is as deliberate as a click.
				onFocus: gitMenu.open,
				onBlur: gitMenu.triggerHandlers.onMouseLeave,
			}
		: {};

	// Clicking a pill still opens the menu (for touch, and for anyone who clicks
	// before the hover delay elapses). Deliberately NOT a toggle: hover has
	// already opened it by the time most clicks land, so toggling would close a
	// menu the pointer is still sitting on, which then can't reopen until the
	// pointer leaves and returns.
	const handleGitPillClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			if (!activeSession.isGitRepo) return;
			gitMenu.open();
		},
		[activeSession.isGitRepo, gitMenu]
	);

	// Refresh git info once per open rather than per hover event, so the menu's
	// ahead/behind badges are current without re-polling as the pointer moves.
	// Held in a ref so an unstable `refreshGitStatus` identity can't re-trigger
	// the effect while the menu is sitting open.
	const refreshGitStatusRef = useRef(refreshGitStatus);
	refreshGitStatusRef.current = refreshGitStatus;
	useEffect(() => {
		if (gitMenuOpen) refreshGitStatusRef.current();
	}, [gitMenuOpen]);

	// Same action set the Left Bar's right-click menu uses, so the two entry
	// points can't drift apart.
	const gitActions = useGitAgentActions(activeSession);

	// Each action closes the menu before it opens its modal. Async actions (the
	// diff has to be fetched first) are fire-and-forget - the menu shouldn't
	// linger while git runs.
	const runAction = useCallback(
		(action: () => void | Promise<void>) => () => {
			gitMenu.close();
			void action();
		},
		[gitMenu]
	);

	const gitPillMenu = gitMenuOpen ? (
		<GitPillMenu
			theme={theme}
			anchorRef={gitPillRef}
			// Keeps the menu open while the pointer is on it, and closes it (after
			// the grace delay) once the pointer leaves.
			hoverHandlers={gitMenu.contentHandlers}
			branch={gitInfo?.branch || gitActions.branch}
			remote={gitInfo?.remote || undefined}
			ahead={gitInfo?.ahead ?? gitActions.ahead}
			behind={gitInfo?.behind ?? gitActions.behind}
			changes={gitActions.changes}
			pullRunning={gitActions.pullRunning}
			pushRunning={gitActions.pushRunning}
			prRunning={gitActions.prRunning}
			onViewLog={runAction(() => {
				// The header always targets the active agent, which is what the
				// prop-driven viewer already shows.
				setGitLogOpen?.(true);
			})}
			onViewDiff={runAction(gitActions.viewDiff)}
			onPull={runAction(gitActions.pull)}
			onPush={runAction(gitActions.push)}
			onSwitchBranch={runAction(gitActions.switchBranch)}
			onCreatePR={gitActions.canCreatePR ? runAction(gitActions.createPR) : undefined}
			// Worktree children can't own a worktree config, so the row is hidden
			// for them - matching what the old hover card did.
			onConfigureWorktrees={
				!isWorktreeChild && onOpenWorktreeConfig ? runAction(onOpenWorktreeConfig) : undefined
			}
			onClose={gitMenu.close}
		/>
	) : null;

	// Goal-Driven runs have no task list, so they report a self-reported percent
	// instead of an X/Y task count.
	let autoRunProgressLabel: string | null = null;
	if (currentSessionBatchState?.goalMode) {
		autoRunProgressLabel = `${currentSessionBatchState.goalProgress ?? 0}%`;
	} else if (currentSessionBatchState) {
		const { completed, total } = autoRunTaskCounts(currentSessionBatchState);
		autoRunProgressLabel = `${completed}/${total}`;
	}
	// The phone pill is a bare glyph, so everything it drops has to survive
	// somewhere the user can still reach - the tooltip is that somewhere. On a
	// desktop the count and the branch icon are ON the pill, so repeating them
	// here would only restate what the user is already looking at.
	const autoRunPillTitle = isCurrentSessionStopping
		? 'Stopping after current task...'
		: [
				'Click to stop auto-run',
				isPhone ? autoRunProgressLabel : null,
				isPhone && currentSessionBatchState?.worktreeActive
					? `Worktree: ${currentSessionBatchState.worktreeBranch || 'active'}`
					: null,
			]
				.filter(Boolean)
				.join(' - ');

	// `gap-4` is the MINIMUM spacing between the three zones (left cluster,
	// AUTO pill, right cluster). `justify-between` spreads them apart only while
	// there is spare width; once the left cluster has shrunk to fit, nothing
	// else separated the zones and the AUTO pill sat flush against the context
	// readout beside it.
	// Memory Viewer and Agent Sessions: Classic draws each as its own icon
	// button, Studio lists them by name in the "..." menu. Both read the same
	// capability gates and shortcut hints from here so the two cannot drift.
	const showMemoryViewer = hasCapability('supportsProjectMemory');
	const showAgentSessions = hasCapability('supportsSessionStorage');
	const memoryViewerKeys = shortcuts.openMemoryViewer?.keys ?? ['Meta', 'Shift', 'm'];
	const agentSessionsKeys = shortcuts.agentSessions?.keys ?? ['Meta', 'Shift', 'l'];
	const openAgentSessions = () => {
		setActiveAgentSessionId(null);
		setAgentSessionsOpen(true);
	};
	const rightPanelToggleLabel = `${studio && rightPanelOpen ? 'Hide' : 'Show'} right panel`;
	const studioMoreItems: StudioHeaderMoreItem[] = [];
	if (studio && showMemoryViewer) {
		studioMoreItems.push({
			id: 'memory',
			label: 'Memory Viewer',
			description: 'Inspect project memory and notes',
			icon: Brain,
			hint: memoryViewerKeys,
			onSelect: () => setMemoryViewerOpen(true),
		});
	}
	if (studio && showAgentSessions) {
		studioMoreItems.push({
			id: 'sessions',
			label: 'Agent Sessions',
			description: 'Browse and resume past sessions',
			icon: List,
			hint: agentSessionsKeys,
			onSelect: openAgentSessions,
		});
	}
	if (studio && isConversationSession(activeSession)) {
		studioMoreItems.push({
			id: 'rename-thread',
			label: 'Rename Thread',
			icon: Pencil,
			onSelect: () => {
				useModalStore.getState().openModal('renameInstance', {
					sessionId: activeSession.id,
					value: activeSession.name,
				});
			},
		});
		studioMoreItems.push({
			id: 'promote-agent',
			label: 'Promote to Agent',
			icon: ArrowUpRight,
			onSelect: () => {
				promoteConversationToAgent(activeSession.id);
			},
		});
		if (isArchivedConversation(activeSession)) {
			studioMoreItems.push({
				id: 'restore-thread',
				label: 'Restore Thread',
				icon: ArchiveRestore,
				onSelect: () => {
					void unarchiveConversation(activeSession.id);
				},
			});
		} else {
			studioMoreItems.push({
				id: 'archive-thread',
				label: 'Archive Thread',
				icon: Archive,
				onSelect: () => {
					void archiveConversation(activeSession.id);
				},
			});
		}
	}
	if (studio && ompWorkbenchEnabled) {
		const caps = getHarnessWorkbenchCapabilities(activeSession.toolType);
		const processKey = activeTab
			? `${activeSession.id}-ai-${activeTab.id}`
			: `${activeSession.id}-ai`;
		// On desktop, always expose Workbench tools in header "...". On phone, include
		// core Workbench actions when on Dashboard/non-chat views or when Agent Actions
		// would otherwise be nearly empty (<= 1 item), so tools stay 1 tap away.
		const includeMobileWorkbenchActions = isPhone && studioMoreItems.length <= 1;
		if (!isPhone || includeMobileWorkbenchActions) {
			if (caps.stackConfig || caps.liveModes || caps.liveConfigOptions) {
				studioMoreItems.push({
					id: 'omp-roles',
					label: 'Roles, Modes & Agents',
					description: isPhone ? 'Switch model roles and agent modes' : undefined,
					icon: Layers,
					hint: shortcuts.ompStackSwitcher?.keys,
					onSelect: () => useOmpWorkbenchStore.getState().setStackPopoverOpen(true),
				});
			}
			if (caps.sessionTree) {
				studioMoreItems.push({
					id: 'omp-tree',
					label: 'Session Tree',
					description: isPhone ? 'Inspect branches and fork turns' : undefined,
					icon: Network,
					hint: shortcuts.ompSessionTree?.keys,
					onSelect: () => useOmpWorkbenchStore.getState().setTreeModalOpen(true),
				});
			}
			studioMoreItems.push({
				id: 'omp-bgjobs',
				label: 'Background Jobs & Workers',
				description: isPhone ? 'Inspect background jobs and workers' : undefined,
				icon: Terminal,
				hint: shortcuts.ompBackgroundJobs?.keys,
				onSelect: () => useOmpWorkbenchStore.getState().setBgJobsOpen(true, 'jobs'),
			});
			studioMoreItems.push({
				id: 'omp-import-sessions',
				label: 'Import Recent Sessions',
				description: isPhone ? 'Bring recent CLI sessions into Threads' : undefined,
				icon: Download,
				onSelect: () => useOmpWorkbenchStore.getState().setImportSessionsOpen(true),
			});
		}
		if (activeTab?.agentSessionId) {
			studioMoreItems.push({
				id: 'omp-refresh-session',
				label: 'Refresh Session from Disk',
				description: 'Sync new turns from the CLI session on disk',
				icon: RefreshCw,
				onSelect: () => {
					void refreshTabFromExternalSession(activeSession.id, activeTab.id);
				},
			});
		}
		if (ompWarm && !isPhone) {
			if (activeSession.toolType === 'omp' || activeSession.toolType === 'pi') {
				studioMoreItems.push({
					id: 'omp-compact',
					label: 'Compact Warm Context',
					icon: Minimize2,
					onSelect: () => {
						void useOmpWorkbenchStore.getState().compactSession(processKey, activeTab?.id);
					},
				});
			}
			if (caps.sessionFork && activeSession.toolType === 'antigravity') {
				studioMoreItems.push({
					id: 'omp-fork',
					label: 'Fork Warm Session',
					icon: GitFork,
					onSelect: () => {
						void useOmpWorkbenchStore.getState().forkTree(processKey, activeTab?.id);
					},
				});
			}
			studioMoreItems.push({
				id: 'omp-reset-warm',
				label: 'Reset Warm Session',
				icon: RotateCcw,
				onSelect: () => {
					void useOmpWorkbenchStore.getState().resetWarmSession(activeTab?.id, activeSession.id);
				},
			});
		}
	}
	// The phone header has no room for the branch chip, so its two Git views
	// open from here.
	if (studio && isPhone && activeSession.isGitRepo) {
		studioMoreItems.unshift(
			{
				id: 'git-diff',
				label: 'View Git Diff',
				description: 'Review, stage and commit changes',
				icon: FileDiff,
				onSelect: () => void handleViewGitDiff(),
			},
			{
				id: 'git-log',
				label: 'View Git Log',
				description: 'Browse commits on this branch',
				icon: GitBranch,
				onSelect: () => setGitLogOpen?.(true),
			}
		);
	}
	if (studio && isPhone && !ompWorkbenchEnabled) {
		studioMoreItems.push({
			id: 'quick-actions',
			label: 'Quick Actions',
			icon: Command,
			onSelect: () => useModalStore.getState().openModal('quickAction', { initialMode: 'main' }),
		});
	}
	return (
		<div
			ref={headerRef}
			className={`chrome-sheen header-container h-16 border-b flex items-center justify-between gap-4 px-6 shrink-0 relative z-20 ${isCurrentSessionAutoMode ? 'header-auto-mode' : ''}`}
			style={{
				borderColor: theme.colors.border,
				backgroundColor: theme.colors.bgSidebar,
			}}
			data-tour="header-controls"
		>
			<div className="flex items-center gap-4 min-w-0 overflow-hidden">
				{/* Inline hamburger - appears when the left sidebar is fully hidden,
				    or (on web-desktop phones) when it is collapsed, since the 64px
				    collapsed strip is hidden there. Renders INSIDE the header row
				    so it shifts content rightward instead of floating over the
				    session name. */}
				{showSidebarOpener && (
					<button
						type="button"
						onClick={() => {
							useUIStore.getState().setLeftSidebarHidden(false);
							useUIStore.getState().setLeftSidebarOpen(true);
						}}
						className="shrink-0 p-1 rounded hover:bg-white/5 transition-colors"
						style={{ color: theme.colors.textDim }}
						aria-label="Show agents sidebar"
						title="Show sidebar"
					>
						<Menu className="w-4 h-4" />
					</button>
				)}
				{/* The minimized player's last resort.
				    With the Left Bar hidden there is no header to park it in, so
				    minimizing took the widget off screen and left nothing behind -
				    the same stranding the collapsed rail had, one state further on.
				    This is the established spot for a control whose home is off
				    screen: the sidebar opener beside it exists for the same reason.
				    Self-gating (it draws nothing unless the player is minimized) and
				    compact, since the header has no room for a filename. */}
				{showSidebarOpener && <NowPlayingIndicator theme={theme} compact />}
				{/* The docked Throughput Gauge, stranded the same way with the Left
				    Bar hidden. Self-gating like the player pill. */}
				{showSidebarOpener && <ThroughputGaugeDockedPill theme={theme} />}
				<div className="flex items-center gap-2 text-sm font-medium min-w-0 overflow-hidden">
					{/* Session name - hidden at narrow widths via CSS container query.
					    No min-width: a floor pads a short name ("rc") out to the floor and
					    leaves a gap before the mode pill. No max-width either: a hard cap
					    truncates a name that had space to spare. `truncate` already lets
					    flex shrink it to zero, so it is only cut when the pills need room. */}
					{showAgentName && (
						<span
							className="header-session-name truncate"
							title={studio ? activeSession.name : undefined}
						>
							{activeSession.name}
						</span>
					)}
					{activeSession.bookmarked && (
						<Bookmark
							className="w-3.5 h-3.5 shrink-0"
							style={{ color: theme.colors.accent }}
							fill={theme.colors.accent}
							data-testid="bookmark-icon"
						/>
					)}
					{/* The mode pill, the same one the Left Bar row draws: `LOCAL`, `REMOTE`, or `HOSTED`.
					    Studio omits the default `LOCAL` stamp, which says nothing, and keeps
					    `REMOTE` and `HOSTED`. */}
					{(!studio ||
						Boolean(activeSession.liftedTo) ||
						Boolean(activeSession.sessionSshRemoteConfig?.enabled)) && (
						<AgentModePill theme={theme} session={activeSession} />
					)}
					{studio && isArchivedConversation(activeSession) && (
						<span
							data-studio-archived-label
							className="flex items-center gap-2 shrink-0"
							style={{ color: theme.colors.textDim }}
						>
							Archived
							{!isPhone && (
								<button
									type="button"
									onClick={() => void unarchiveConversation(activeSession.id)}
									style={{ color: theme.colors.textMain }}
								>
									Restore
								</button>
							)}
						</span>
					)}
					{/* min-w-0 (not shrink-0) so the pills inside can give up width when the
					    header runs out of room. Hide the bare icon-only branch pill on phone
					    Studio so long thread titles do not clip into an unlabeled icon; git
					    actions remain in the header menu and right panel. */}
					{!(studio && isPhone) && (
						<div
							ref={gitPillRef}
							className="header-git-pill relative min-w-0 flex items-center gap-2"
							{...gitPillHoverHandlers}
						>
							{/* The branch pill, drawn the same for a git repo in every mode. A non-git agent has
							    none: where it runs is the mode pill's job, not this one's. */}
							{activeSession.isGitRepo && (
								<button
									className="flex items-center gap-1.5 text-xs px-2 py-0.5 rounded-full border min-w-0 cursor-pointer outline-none border-orange-500/30 text-orange-500 bg-orange-500/10 hover:bg-orange-500/20"
									onClick={handleGitPillClick}
									title={gitInfo?.branch || undefined}
									aria-label={gitInfo?.branch ? `Git menu: ${gitInfo.branch}` : 'Git menu'}
									aria-haspopup="menu"
									aria-expanded={gitMenuOpen}
								>
									<GitBranch className="w-3 h-3 shrink-0" />
									{/* Hide branch name text at narrow widths via CSS container query */}
									{studio && !gitInfo ? (
										<SkeletonBox theme={theme} className="w-24 h-3" />
									) : (
										<span className="header-git-branch-text truncate">
											{gitInfo?.branch || 'GIT'}
										</span>
									)}
								</button>
							)}
							{gitPillMenu}
						</div>
					)}
				</div>

				{/* Git Status Widget - omitted on Studio phone so its -1rem margin never clips the thread title */}
				{!(studio && isPhone) && (
					<GitStatusWidget
						sessionId={activeSession.id}
						isGitRepo={activeSession.isGitRepo}
						theme={theme}
						onViewDiff={handleViewGitDiff}
						onViewLog={() => setGitLogOpen?.(true)}
					/>
				)}
			</div>

			{/* Center: AUTO Mode Indicator - only show for current session */}
			{isCurrentSessionAutoMode && (
				<button
					onClick={() => {
						if (isCurrentSessionStopping) return;
						// Call onStopBatchRun with the active session's ID to stop THIS session's batch
						onStopBatchRun?.(activeSession.id);
					}}
					disabled={isCurrentSessionStopping}
					className={`flex items-center rounded-lg font-bold text-xs transition-all shrink-0 ${isPhone ? 'justify-center px-2 py-1.5' : 'gap-1.5 px-3.5 py-1.5'} ${isCurrentSessionStopping ? 'cursor-not-allowed' : 'hover:opacity-90 cursor-pointer'}`}
					style={{
						backgroundColor: isCurrentSessionStopping ? theme.colors.warning : theme.colors.error,
						color: isCurrentSessionStopping ? theme.colors.bgMain : STOP_BUTTON_TEXT_COLOR,
						pointerEvents: isCurrentSessionStopping ? 'none' : 'auto',
					}}
					aria-label={isCurrentSessionStopping ? 'Stopping auto-run' : 'Stop auto-run'}
					title={autoRunPillTitle}
				>
					{isCurrentSessionStopping ? <Spinner size={16} /> : <Wand2 className="w-4 h-4" />}
					{/* On a phone the header has room for the glyph and nothing
					    else - the label, the progress count and the worktree
					    icon all move into the tooltip above. */}
					{!isPhone && (
						<>
							<span className="uppercase tracking-wider">
								{isCurrentSessionStopping ? 'Stopping' : 'Auto'}
							</span>
							{/* Hide progress count when stopping - spinner is sufficient.
					    Goal-Driven runs have no task list, so show the self-reported
					    percent instead of an X/Y task count. */}
							{currentSessionBatchState && !isCurrentSessionStopping && (
								<span className="text-2xs opacity-80">{autoRunProgressLabel}</span>
							)}
							{currentSessionBatchState?.worktreeActive && (
								<span title={`Worktree: ${currentSessionBatchState.worktreeBranch || 'active'}`}>
									<GitBranch className="w-3.5 h-3.5 ml-0.5" />
								</span>
							)}
						</>
					)}
				</button>
			)}

			{tabStrip && (
				<div className="flex-1 min-w-0 self-stretch flex items-end" data-header-tabs>
					{tabStrip}
				</div>
			)}

			<div className="flex items-center gap-3 justify-end shrink-0">
				{/* Session UUID Pill - click to copy full UUID, hidden at narrow widths via CSS container query */}
				{/* Hide when file preview tab is focused - session stats are only relevant for AI tabs */}
				{showSessionIdPill &&
					activeSession.inputMode === 'ai' &&
					!activeFileTabId &&
					activeTab?.agentSessionId &&
					hasCapability('supportsSessionId') && (
						<button
							className="header-uuid-pill text-2xs font-mono font-bold px-2 py-0.5 rounded-full border transition-colors hover:opacity-80"
							style={{
								backgroundColor: theme.colors.accent + '20',
								color: theme.colors.accent,
								borderColor: theme.colors.accent + '30',
							}}
							title={
								activeTab.name
									? `${activeTab.name}\nClick to copy: ${activeTab.agentSessionId}`
									: `Click to copy: ${activeTab.agentSessionId}`
							}
							onClick={async (e) => {
								e.stopPropagation();
								if (await safeClipboardWrite(activeTab.agentSessionId!)) {
									flashCopiedToClipboard(activeTab.agentSessionId!, 'Session ID Copied');
								}
							}}
						>
							{activeTab.agentSessionId.split('-')[0].toUpperCase().slice(0, 8)}
						</button>
					)}

				{/* Cost Tracker - styled as pill, hidden at narrow widths via CSS container query */}
				{/* Hide when file preview tab is focused - cost tracking is only relevant for AI tabs */}
				{/* Only once a cost was reported: a provider binary can report tokens and no
				    cost (a grok-compatible custom binary), and "$0.00" there is a wrong answer. */}
				{showSessionCostPill &&
					activeSession.inputMode === 'ai' &&
					!activeFileTabId &&
					(activeTabUsageStats?.totalCostUsd ?? 0) > 0 &&
					hasCapability('supportsCostTracking') && (
						<span
							className="header-cost-widget text-xs font-mono font-bold px-2 py-0.5 rounded-full border"
							style={{
								color: theme.colors.success,
								borderColor: `color-mix(in srgb, ${theme.colors.success} 30%, transparent)`,
								backgroundColor: `color-mix(in srgb, ${theme.colors.success} 10%, transparent)`,
							}}
						>
							{formatCost(activeTabUsageStats?.totalCostUsd ?? 0)}
						</span>
					)}

				{/* Account attribution remains useful when the model's context window is unknown. */}
				{activeSession.inputMode === 'ai' &&
					!activeFileTabId &&
					activeProfile &&
					showProfileFallback &&
					!(activeTabContextWindow > 0) && (
						<span
							className="text-xs font-mono truncate min-w-0"
							style={{ color: theme.colors.textDim }}
							aria-label={`Provider profile: ${activeProfileLabel}`}
							title={activeProfile.accountKey ?? activeProfile.label}
						>
							{activeProfileLabel}
						</span>
					)}

				{/* Context Window Widget with Tooltip - only show on non-phone viewports
				    when context window is configured and agent supports usage stats. Phone
				    portrait & landscape render the dedicated mobile pill + sheet below. */}
				{!isPhone &&
					activeSession.inputMode === 'ai' &&
					!activeFileTabId &&
					(activeTab?.agentSessionId || activeTabUsageStats) &&
					hasCapability('supportsUsageStats') &&
					activeTabContextWindow > 0 && (
						<div
							className="header-context-widget flex items-center mr-2 relative cursor-pointer rounded outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1"
							data-testid="header-context-widget"
							role="button"
							tabIndex={0}
							aria-label="Toggle context timeline"
							// Styling hooks only (studio.css): Studio draws the readout as a
							// fill bar, neutral until the context level reaches a warning.
							data-context-level={contextLevel}
							style={
								{
									'--studio-context-pct': `${Math.min(100, Math.max(0, activeTabContextUsage))}%`,
								} as React.CSSProperties
							}
							{...contextTooltip.triggerHandlers}
							onClick={(e) => toggleContextTimeline(e.currentTarget)}
							onKeyDown={(e) => {
								if (e.key === 'Enter' || e.key === ' ') {
									e.preventDefault();
									toggleContextTimeline(e.currentTarget);
								}
							}}
						>
							{/* Plain-text readout: "X% context remaining" - clearer than a
							    gauge bar at narrow widths and avoids redundant label+bar. */}
							<span
								className="text-xs font-mono font-medium tabular-nums whitespace-nowrap"
								style={{
									color: getContextColor(activeTabContextUsage, theme),
								}}
							>
								{Math.round(activeTabContextUsage)}%
							</span>

							{/* Context Window Tooltip */}
							{contextDetailsVisible && activeSession.inputMode === 'ai' && (
								<>
									{/* Invisible bridge to prevent hover gap */}
									<div
										className="absolute left-0 right-0 h-3 pointer-events-auto"
										style={{ top: '100%' }}
										{...contextTooltip.contentHandlers}
									/>
									{/* Same width and gap as the Context Timeline, so a click swaps
									    one surface for the other in place. */}
									<div
										className="absolute top-full right-0 z-50 pointer-events-auto"
										style={{ paddingTop: CONTEXT_SURFACE_GAP, width: contextSurfaceWidth }}
										{...contextTooltip.contentHandlers}
									>
										<div
											ref={contextDetailsRef}
											data-context-details
											className="border rounded-lg p-3 shadow-xl"
											style={{
												backgroundColor: theme.colors.bgSidebar,
												borderColor: theme.colors.border,
											}}
										>
											<div
												className="text-2xs uppercase font-bold mb-3"
												style={{ color: theme.colors.textDim }}
											>
												Context Details
											</div>

											{/* Which account produced these numbers. With several Claude
											    accounts in play the provider name alone does not identify
											    the quota bucket below, and the config dir is the only
											    thing that tells two of them apart. */}
											<div
												className="border-b pb-2 mb-2"
												style={{ borderColor: theme.colors.border }}
											>
												<div className="flex justify-between items-center">
													<span className="text-xs" style={{ color: theme.colors.textDim }}>
														Provider
													</span>
													<span
														className="text-xs font-mono"
														style={{ color: theme.colors.textMain }}
													>
														{getAgentDisplayName(activeSession.toolType)}
													</span>
												</div>
												{activeProfile && activeProfileLabel && (
													<div className="flex justify-between items-center mt-1">
														<span className="text-xs" style={{ color: theme.colors.textDim }}>
															Profile
														</span>
														<span
															className="text-xs font-mono truncate ml-2"
															style={{ color: theme.colors.textMain }}
															title={activeProfile.accountKey ?? activeProfile.label}
														>
															{activeProfileLabel}
														</span>
													</div>
												)}
											</div>

											{/* Conversation size and span. Same numbers the HTML export
											    prints at the top of the document, available here without
											    having to export first. The span is wall clock between the
											    first and last entry, so an agent left open overnight
											    counts the night. */}
											{conversationStats && conversationStats.totalMessages > 0 && (
												<div
													className="border-b pb-2 mb-2"
													style={{ borderColor: theme.colors.border }}
												>
													<div className="flex justify-between items-center">
														<span className="text-xs" style={{ color: theme.colors.textDim }}>
															Messages
														</span>
														<span
															className="text-xs font-mono"
															style={{ color: theme.colors.textMain }}
															title={`${conversationStats.userMessages.toLocaleString('en-US')} from you, ${conversationStats.aiMessages.toLocaleString('en-US')} from the agent`}
														>
															{conversationStats.totalMessages.toLocaleString('en-US')}
														</span>
													</div>
													<div className="flex justify-between items-center mt-1">
														<span className="text-xs" style={{ color: theme.colors.textDim }}>
															Duration
														</span>
														<span
															className="text-xs font-mono"
															style={{ color: theme.colors.textMain }}
														>
															{formatConversationDuration(conversationStats.durationMs)}
														</span>
													</div>
												</div>
											)}

											<div className="space-y-2">
												<div className="flex justify-between items-center">
													<span className="text-xs" style={{ color: theme.colors.textDim }}>
														Input Tokens
													</span>
													<span
														className="text-xs font-mono"
														style={{ color: theme.colors.textMain }}
													>
														{calculateDisplayInputTokens(
															activeTabUsageStats ?? {},
															activeSession.toolType
														).toLocaleString('en-US')}
													</span>
												</div>
												<div className="flex justify-between items-center">
													<span className="text-xs" style={{ color: theme.colors.textDim }}>
														Output Tokens
													</span>
													<span
														className="text-xs font-mono"
														style={{ color: theme.colors.textMain }}
													>
														{(activeTabUsageStats?.outputTokens ?? 0).toLocaleString('en-US')}
													</span>
												</div>
												{/* Reasoning tokens - only shown for agents that report them (e.g., Codex o3/o4-mini) */}
												{(activeTabUsageStats?.reasoningTokens ?? 0) > 0 && (
													<div className="flex justify-between items-center">
														<span className="text-xs" style={{ color: theme.colors.textDim }}>
															Reasoning Tokens
															<span className="ml-1 text-2xs opacity-60">(in output)</span>
														</span>
														<span
															className="text-xs font-mono"
															style={{ color: theme.colors.textMain }}
														>
															{(activeTabUsageStats?.reasoningTokens ?? 0).toLocaleString('en-US')}
														</span>
													</div>
												)}
												<div className="flex justify-between items-center">
													<span className="text-xs" style={{ color: theme.colors.textDim }}>
														Cache Read
													</span>
													<span
														className="text-xs font-mono"
														style={{ color: theme.colors.textMain }}
													>
														{(activeTabUsageStats?.cacheReadInputTokens ?? 0).toLocaleString(
															'en-US'
														)}
													</span>
												</div>
												<div className="flex justify-between items-center">
													<span className="text-xs" style={{ color: theme.colors.textDim }}>
														Cache Write
													</span>
													<span
														className="text-xs font-mono"
														style={{ color: theme.colors.textMain }}
													>
														{(activeTabUsageStats?.cacheCreationInputTokens ?? 0).toLocaleString(
															'en-US'
														)}
													</span>
												</div>

												{/* Context usage section - only shown when contextWindow is configured */}
												{activeTabContextWindow > 0 && (
													<div
														className="border-t pt-2 mt-2"
														style={{ borderColor: theme.colors.border }}
													>
														<div className="flex justify-between items-center">
															<span
																className="text-xs font-bold"
																style={{ color: theme.colors.textDim }}
															>
																Context Tokens
															</span>
															<span
																className="text-xs font-mono font-bold"
																style={{ color: theme.colors.accent }}
															>
																{activeTabContextTokens.toLocaleString('en-US')}
															</span>
														</div>
														<div className="flex justify-between items-center mt-1">
															<span
																className="text-xs font-bold"
																style={{ color: theme.colors.textDim }}
															>
																Context Size
															</span>
															<span
																className="text-xs font-mono font-bold"
																style={{ color: theme.colors.textMain }}
															>
																{activeTabContextWindow.toLocaleString('en-US')}
															</span>
														</div>
														<div className="flex justify-between items-center mt-1">
															<span
																className="text-xs font-bold"
																style={{ color: theme.colors.textDim }}
															>
																Usage
															</span>
															<span
																className="text-xs font-mono font-bold"
																style={{
																	color: getContextColor(activeTabContextUsage, theme),
																}}
															>
																{activeTabContextUsage}%
															</span>
														</div>
													</div>
												)}

												{/* TUI usage limits - shown for Claude Code tabs driving the TUI
												    (Adaptive Mode toggle OR static maestro-p Path) when a usage
												    snapshot is cached. Bar color rules match the Usage Dashboard
												    so the same percent reads the same way in both places:
												    accent at low, warning at 75%, error at 99%. */}
												{showBatchUsage && batchUsageSnapshot && (
													<div
														className="border-t pt-2 mt-2"
														style={{ borderColor: theme.colors.border }}
													>
														<div
															className="text-2xs uppercase font-bold mb-2"
															style={{ color: theme.colors.textDim }}
														>
															Max Plan Usage
														</div>
														<div className="flex justify-between items-center mb-2">
															<span className="text-xs" style={{ color: theme.colors.textDim }}>
																Mode
															</span>
															<span
																className="text-xs font-mono font-bold"
																style={{
																	color:
																		activeSession?.claudeInteractive?.mode === 'interactive'
																			? theme.colors.accent
																			: (theme.colors.warning ?? theme.colors.accent),
																}}
															>
																{activeSession?.claudeInteractive?.mode === 'interactive'
																	? 'Time Limits'
																	: 'API Limits'}
															</span>
														</div>
														{batchUsageSnapshot.authState === 'unauthenticated' ? (
															<div
																className="flex items-center gap-2 px-2 py-1.5 rounded text-xs-plus"
																style={{
																	backgroundColor: `${theme.colors.warning ?? theme.colors.accent}15`,
																	color: theme.colors.textMain,
																	border: `1px solid ${theme.colors.warning ?? theme.colors.accent}40`,
																}}
															>
																<span
																	style={{
																		color: theme.colors.warning ?? theme.colors.accent,
																	}}
																>
																	●
																</span>
																<span>
																	Not logged in - run{' '}
																	<code style={{ color: theme.colors.accent }}>/login</code>.
																</span>
															</div>
														) : (
															(['session', 'weekAllModels'] as const).map((key) => {
																const window = batchUsageSnapshot[key];
																// No 5-hour bar when the panel painted no session window.
																if (!window) return null;
																const label = key === 'session' ? '5-hour' : 'Weekly';
																const pct = Math.max(0, Math.min(100, window.percent));
																const barColor =
																	pct >= 99
																		? (theme.colors.error ?? theme.colors.warning)
																		: pct >= 75
																			? theme.colors.warning
																			: theme.colors.accent;
																return (
																	<div key={key} className="mb-2 last:mb-0">
																		<div className="flex justify-between items-center mb-1">
																			<span
																				className="text-xs"
																				style={{ color: theme.colors.textDim }}
																			>
																				{label}
																			</span>
																			<span
																				className="text-xs font-mono"
																				style={{ color: theme.colors.textMain }}
																			>
																				{pct.toFixed(0)}%
																			</span>
																		</div>
																		<div
																			className="h-1.5 rounded-full overflow-hidden"
																			style={{ backgroundColor: theme.colors.border }}
																		>
																			<div
																				className="h-full transition-all"
																				style={{
																					width: `${pct}%`,
																					backgroundColor: barColor,
																					opacity: 0.9,
																				}}
																			/>
																		</div>
																		<div
																			className="text-2xs mt-0.5 text-right"
																			style={{ color: theme.colors.textDim, opacity: 0.7 }}
																		>
																			{window.resetsAt
																				? `Resets ${formatFutureTime(window.resetsAt)}`
																				: 'Reset time unknown'}
																		</div>
																	</div>
																);
															})
														)}
													</div>
												)}
											</div>
										</div>
									</div>
								</>
							)}
						</div>
					)}

				<PluginUiItemsSlot surface="toolbar" />

				{studio && ompWorkbenchEnabled && (
					<OmpStudioHeaderIndicators
						theme={theme}
						session={activeSession}
						activeTab={activeTab}
						gitBranch={gitInfo?.branch}
					/>
				)}

				{/* Mobile terminal mode escape hatch: always offer a 1-tap return to AI Chat. */}
				{isPhone && activeSession.inputMode === 'terminal' && (
					<button
						type="button"
						data-testid="mobile-exit-terminal-btn"
						onClick={() => {
							useSessionStore
								.getState()
								.setSessions((prev) =>
									prev.map((s) => (s.id === activeSession.id ? { ...s, inputMode: 'ai' } : s))
								);
						}}
						className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium shrink-0 transition-colors active:opacity-80"
						style={{
							backgroundColor: `${theme.colors.accent}22`,
							color: theme.colors.accent,
							border: `1px solid ${theme.colors.accent}44`,
						}}
						title="Return to AI Chat"
						aria-label="Return to AI Chat"
					>
						<MessageSquare className="w-3.5 h-3.5 shrink-0" />
						<span>AI Chat</span>
					</button>
				)}

				{/* Compact mobile Studio context % indicator (tap to view full stats/cost sheet).
				    Hidden when usage is 0% and no usageStats were ever reported yet. */}
				{studio &&
					isPhone &&
					activeSession.inputMode === 'ai' &&
					!activeFileTabId &&
					activeTabContextWindow > 0 &&
					(activeTabContextUsage > 0 || Boolean(activeTabUsageStats)) &&
					hasCapability('supportsUsageStats') && (
						<>
							<button
								type="button"
								data-studio-mobile-context
								onClick={() => setMobileContextSheetOpen(true)}
								className="inline-flex items-center gap-1.5 px-2 py-1 rounded-full text-xs font-medium tabular-nums shrink-0 transition-colors active:bg-[var(--studio-active,var(--bg-hover-wash))]"
								style={{
									color:
										contextLevel === 'high'
											? theme.colors.error
											: contextLevel === 'warn'
												? theme.colors.warning
												: theme.colors.textDim,
									backgroundColor: `${theme.colors.textMain}08`,
								}}
								title={`Context ${activeTabContextUsage}%${(activeTabUsageStats?.totalCostUsd ?? 0) > 0 ? ` · ${formatCost(activeTabUsageStats?.totalCostUsd ?? 0)}` : ''}`}
								aria-label={`Context usage ${activeTabContextUsage} percent`}
							>
								<svg aria-hidden="true" width="36" height="36" viewBox="0 0 36 36" fill="none">
									<circle
										cx="18"
										cy="18"
										r="16"
										stroke="currentColor"
										strokeWidth="2"
										opacity="0.18"
									/>
									<circle
										cx="18"
										cy="18"
										r="16"
										pathLength="100"
										stroke={contextLevel === 'ok' ? theme.colors.accent : 'currentColor'}
										strokeWidth="2"
										strokeDasharray={`${Math.min(100, Math.max(0, activeTabContextUsage))} 100`}
										transform="rotate(-90 18 18)"
									/>
								</svg>
								<span className="absolute">{activeTabContextUsage}%</span>
							</button>
							<PhoneBottomSheet
								open={mobileContextSheetOpen}
								onClose={() => setMobileContextSheetOpen(false)}
								theme={theme}
								ariaLabel="Context Details"
								title="Context Usage"
								subtitle={activeSession.name}
								scrimArmMs={0}
								maxHeight="55dvh"
								testId="studio-mobile-context-sheet"
							>
								<div className="px-4 py-3 space-y-3 text-xs">
									<div>
										<div className="flex items-center justify-between mb-1.5">
											<span style={{ color: theme.colors.textDim }}>Context Window</span>
											<span
												className="font-mono font-semibold tabular-nums"
												style={{ color: getContextColor(activeTabContextUsage, theme) }}
											>
												{Math.round(activeTabContextUsage)}%
											</span>
										</div>
										<div
											className="h-2 rounded-full overflow-hidden"
											style={{ backgroundColor: theme.colors.border }}
										>
											<div
												className="h-full rounded-full transition-all"
												style={{
													width: `${Math.min(100, Math.max(0, activeTabContextUsage))}%`,
													backgroundColor: getContextColor(activeTabContextUsage, theme),
												}}
											/>
										</div>
										<div
											className="flex items-center justify-between mt-1.5 font-mono text-2xs tabular-nums"
											style={{ color: theme.colors.textDim }}
										>
											<span>{activeTabContextTokens.toLocaleString()} tokens used</span>
											<span>{activeTabContextWindow.toLocaleString()} max</span>
										</div>
									</div>

									{(activeTabUsageStats?.totalCostUsd ?? 0) > 0 && (
										<div
											className="flex items-center justify-between pt-2 border-t"
											style={{ borderColor: theme.colors.border }}
										>
											<span style={{ color: theme.colors.textDim }}>Session Cost</span>
											<span
												className="font-mono font-medium tabular-nums"
												style={{ color: theme.colors.textMain }}
											>
												{formatCost(activeTabUsageStats?.totalCostUsd ?? 0)}
											</span>
										</div>
									)}

									{activeTabUsageStats && (
										<div
											className="grid grid-cols-2 gap-2 pt-2 border-t text-2xs"
											style={{ borderColor: theme.colors.border }}
										>
											<div>
												<div style={{ color: theme.colors.textDim }}>Input tokens</div>
												<div
													className="font-mono tabular-nums"
													style={{ color: theme.colors.textMain }}
												>
													{(activeTabUsageStats.inputTokens ?? 0).toLocaleString()}
												</div>
											</div>
											<div>
												<div style={{ color: theme.colors.textDim }}>Output tokens</div>
												<div
													className="font-mono tabular-nums"
													style={{ color: theme.colors.textMain }}
												>
													{(activeTabUsageStats.outputTokens ?? 0).toLocaleString()}
												</div>
											</div>
										</div>
									)}

									{activeSession.isGitRepo && gitInfo?.branch && (
										<div
											className="flex items-center justify-between pt-2 border-t"
											style={{ borderColor: theme.colors.border }}
										>
											<span style={{ color: theme.colors.textDim }}>Git Branch</span>
											<span
												className="font-mono truncate max-w-[60%]"
												style={{ color: theme.colors.textMain }}
											>
												{gitInfo.branch}
											</span>
										</div>
									)}

									{onSummarizeAndContinue &&
										(contextLevel === 'warn' || contextLevel === 'high') && (
											<div className="pt-2 border-t" style={{ borderColor: theme.colors.border }}>
												<button
													type="button"
													data-testid="studio-mobile-context-compact-btn"
													onClick={() => {
														setMobileContextSheetOpen(false);
														onSummarizeAndContinue();
													}}
													className="w-full min-h-[44px] rounded-xl font-semibold text-sm flex items-center justify-center gap-2 transition-opacity active:opacity-80"
													style={{
														backgroundColor: theme.colors.warning,
														color: theme.colors.bgMain,
													}}
												>
													Compact &amp; Continue
												</button>
											</div>
										)}
								</div>
							</PhoneBottomSheet>
						</>
					)}

				{studio ? (
					studioMoreItems.length > 0 && (
						<StudioHeaderMoreMenu
							theme={theme}
							items={studioMoreItems}
							subtitle={activeSession.name}
							// The guided tour's Agent Sessions step points at the button
							// that now holds it.
							dataTour={showAgentSessions ? 'agent-sessions-button' : undefined}
						/>
					)
				) : (
					<>
						{/* Memory Viewer Button - only show if agent maintains per-project memory */}
						{showMemoryViewer && (
							<HoverTooltip
								theme={theme}
								label="Memory Viewer"
								shortcut={memoryViewerKeys}
								triggerClassName="header-secondary-btn inline-flex"
								closeOnClick
							>
								<button
									onClick={() => setMemoryViewerOpen(true)}
									className="p-2 rounded hover:bg-white/5"
									data-header-tool="memory"
									aria-label="Memory Viewer"
									data-tour="memory-viewer-button"
								>
									<Brain className="w-4 h-4" style={{ color: theme.colors.textDim }} />
								</button>
							</HoverTooltip>
						)}

						{/* Agent Sessions Button - only show if agent supports session storage */}
						{showAgentSessions && (
							<HoverTooltip
								theme={theme}
								label="Agent Sessions"
								shortcut={agentSessionsKeys}
								triggerClassName="header-secondary-btn inline-flex"
								closeOnClick
							>
								<button
									onClick={openAgentSessions}
									className="p-2 rounded hover:bg-white/5"
									data-header-tool="sessions"
									aria-label="Agent Sessions"
									data-tour="agent-sessions-button"
								>
									<List className="w-4 h-4" style={{ color: theme.colors.textDim }} />
								</button>
							</HoverTooltip>
						)}
					</>
				)}

				{/* Quick Actions / command palette opener. On Studio phone this lives inside
				    the "..." sheet so the 390px header stays calm and uncluttered. */}
				{isNarrow && !(studio && isPhone) && (
					<HoverTooltip
						theme={theme}
						label="Quick Actions"
						shortcut={shortcuts.quickAction.keys}
						closeOnClick
					>
						<button
							onClick={() =>
								useModalStore.getState().openModal('quickAction', { initialMode: 'main' })
							}
							className="p-2 rounded hover:bg-white/5"
							aria-label="Quick Actions"
						>
							<Command className="w-4 h-4" style={{ color: theme.colors.textDim }} />
						</button>
					</HoverTooltip>
				)}

				{/* Studio keeps this toggle in place while the Right Bar is open,
				    drawn pressed, so its state reads from the title row the way the
				    references' panel toggles do. Classic shows it only to reopen. */}
				{(studio || !rightPanelOpen) && (
					<HoverTooltip
						theme={theme}
						label="Show right panel"
						shortcut={shortcuts.toggleRightPanel.keys}
						triggerClassName="ml-1 inline-flex"
						// Studio draws the header tools as one segmented group, styled by
						// sibling selectors, so there the button stays unwrapped.
						disabled={studio}
						closeOnClick
					>
						<button
							onClick={() =>
								useUIStore.getState().setRightPanelOpen(studio ? !rightPanelOpen : true)
							}
							className={`${studio ? 'ml-1 ' : ''}p-2 rounded hover:bg-white/5`}
							data-header-tool="right-panel"
							aria-pressed={studio ? rightPanelOpen : undefined}
							aria-label={rightPanelToggleLabel}
							title={
								studio
									? `${rightPanelToggleLabel} (${formatShortcutKeys(shortcuts.toggleRightPanel.keys)})`
									: undefined
							}
						>
							<Columns className="w-4 h-4" />
						</button>
					</HoverTooltip>
				)}
			</div>
		</div>
	);
});
