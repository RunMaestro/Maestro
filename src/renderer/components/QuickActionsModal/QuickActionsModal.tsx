import React, { memo, useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { collectHiddenGroupIds } from '../../utils/sidebarMembership';
import { useShallow } from 'zustand/react/shallow';
import { openRandomDidYouKnowTip } from '../../services/didYouKnow';
import type { QuickAction, QuickActionsModalProps } from './types';
import { useFocusOnMount } from '../../hooks/utils/useFocusAfterRender';
import { usePluginContributions } from '../../hooks/usePluginContributions';
import {
	notifyToast,
	selectUnreadNotificationCount,
	useNotificationStore,
} from '../../stores/notificationStore';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import { useAppStartedAt } from '../../hooks/ui/useAppStartedAt';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { resetProfilingCapture } from '../../services/profilingCapture';
import { openUiSurface } from '../../utils/openUiSurface';
import {
	getModalActions,
	modalOpener,
	selectModalOpen,
	useModalStore,
} from '../../stores/modalStore';
import { toggleAllCadenzas, useCadenzaStore } from '../../stores/cadenzaStore';
import { buildConcertoCommands } from './commands/concertoCommands';
import { buildCrewCommands } from './commands/crewCommands';
import { useCrewStore, type CrewModalTab } from '../../stores/crewStore';
import { buildThroughputGaugeCommands } from './commands/throughputGaugeCommands';
import { buildOmpWorkbenchCommands } from './commands/ompWorkbenchCommands';
import { useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { useThroughputGaugeStore } from '../../stores/throughputGaugeStore';
import { applyThroughputGaugeSettingsPatch } from '../../../shared/throughputGauge';
import { buildPromptLinksCommands } from './commands/promptLinksCommands';
import { refreshTabFromExternalSession } from '../../services/ompSessionImporter';
import { getActiveTab } from '../../utils/tabHelpers';
import { openPromptLinks, promptLinksAvailable } from '../../services/promptLinks';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { Z_LAYERS } from '../../constants/zLayers';
import { gitService } from '../../services/git';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { filterSessionsVisibleInSidebar } from '../../utils/sessionVisibility';
import { revealAgentInSidebar } from '../../services/agentNavigation';
import { buildSessionJumpSlotMap } from '../../utils/sessionJumpSlots';
import { isImeComposing } from '../../utils/ime';
import { useGitAgentActions } from '../../hooks/git/useGitAgentActions';
import { useVoiceAgentActions } from '../../hooks/voice/useVoiceAgentActions';
import { safeClipboardWrite } from '../../utils/clipboard';
import { getOpenInLabel } from '../../utils/platformUtils';
import { useListNavigation } from '../../hooks/keyboard/useListNavigation';
import { useUIStore } from '../../stores/uiStore';
import { useSidebarNavStore } from '../../stores/sidebarNavStore';
import {
	useSettingsStore,
	selectGroupsPlusEnabled,
	selectIsLeaderboardRegistered,
	selectStudioEnabled,
} from '../../stores/settingsStore';
import { canOpenComputerHistory } from '../../utils/computerHistoryAvailability';
import { useBatchStore, selectActiveBatchSessionIds } from '../../stores/batchStore';
import { useFileExplorerStore } from '../../stores/fileExplorerStore';
import { useFeedbackDraftStore } from '../../stores/feedbackDraftStore';
import { useGroupChatStore } from '../../stores/groupChatStore';
import type { GroupChatBusySnapshot } from '../../utils/groupChatStatus';
import { openUrl } from '../../utils/openUrl';
import { outputSearchKeyFor } from '../../utils/outputSearch';
import { logger } from '../../utils/logger';
import { createDebugPackage } from '../../services/debugPackage';
import { createQuickConversation } from '../../services/studioProviderSwitch';
import { isUntouchedThread, projectPlacement } from '../../utils/studioThreads';
import { getActiveTabInfo } from './utils/activeTabInfo';
import {
	filterAndSortQuickActions,
	isDestructiveAction,
	withSearchForQueryAction,
	shouldShowAgentBucketHeaders,
} from './utils/quickActionSorting';
import { QuickActionsList } from './components/QuickActionsList';
import { QuickActionsSearchBar } from './components/QuickActionsSearchBar';
import { SearchPaletteModal } from '../ui/SearchPaletteModal';
import { buildAgentPanelCommands } from './commands/agentPanelCommands';
import { buildAgentSwitcherCommands } from './commands/agentSwitcherCommands';
import { buildMediaPlayerCommands } from './commands/mediaPlayerCommands';
import { openQuickChat } from '../../services/openQuickChat';
import { buildQuickChatCommands } from './commands/quickChatCommands';
import { buildDelegationGraphCommands } from './commands/delegationGraphCommands';
import { buildAgentModalCommands } from './commands/agentModalCommands';
import { buildCurtainsCommands } from './commands/curtainsCommands';
import { buildRemoteAccessCommands } from './commands/remoteAccessCommands';
import { buildSeasonReviewCommands } from './commands/seasonReviewCommands';
import { canOpenSeasonReview } from '../../utils/seasonReviewAvailability';
import { closeCurtains } from '../../services/curtains';
import { selectWaitingAgentModals, useAgentModalStore } from '../../stores/agentModalStore';
import { isWebDesktop } from '../../utils/runtimeContext';
import { describeLinkedStations } from '../../hooks/federation/useStationSidebar';
import { buildStatsIndexingCommands } from './commands/statsIndexingCommands';
import { selectCanOpenMediaPlayer, useMediaPlaybackStore } from '../../stores/mediaPlaybackStore';
import { selectStatsIndexingActive, useStatsIndexingStore } from '../../stores/statsIndexingStore';
import { buildActiveTabContextCommands } from './commands/contextCommands';
import { buildDebugCommands } from './commands/debugCommands';
import { buildFeatureCommands } from './commands/featureCommands';
import { areToastsEnabled } from '../../../shared/toastDuration';
import { buildGitWorktreeCommands } from './commands/gitWorktreeCommands';
import { buildVoiceCommands } from './commands/voiceCommands';
import {
	buildGroupChatCommands,
	buildGroupChatJumpCommands,
	buildGroupChatSwitcherCommands,
} from './commands/groupChatCommands';
import { buildMoveToGroupCommands } from './commands/moveToGroupCommands';
import { buildNavigationCommands } from './commands/navigationCommands';
import { buildPluginCommandPaletteCommands } from './commands/pluginCommandPaletteCommands';
import { mergePluginContributions } from '../../utils/pluginContributionMerge';
import { buildNotificationCommands } from './commands/notificationCommands';
import { buildRightPanelCommands } from './commands/rightPanelCommands';
import { openLastAutoRunProgramme } from '../../services/autoRunProgramme';
import { buildFilePreviewCommands } from './commands/filePreviewCommands';
import { buildSearchCommands } from './commands/searchCommands';
import {
	buildSessionJumpCommands,
	buildSessionManagementCommands,
} from './commands/sessionCommands';
import { buildStarredSessionCommands } from './commands/starredSessionCommands';
import { buildFederationCommands } from './commands/federationCommands';
import { requestUnlinkStation } from '../LinkStationModal';
import { isAttachedToHost, requestTakeOverFromHost } from '../../services/attachedHost';
import { useFederationStationStore } from '../../services/federationStations';
import { usePeerMirrorStore } from '../../stores/peerMirrorStore';
import {
	selectHostedConflictCount,
	useHostedAgentSettingsStore,
} from '../../stores/hostedAgentSettingsStore';
import { canMoveToHost, isPeerFederated } from '../../utils/peerMirrorView';
import { reconnectPeer } from '../../services/peerMirror';
import { requestMoveBackFromHost, requestMoveToHost } from '../../services/agentLift';
import {
	useAgentFederationStatus,
	useAddableHostedAgentCount,
	useMoveBackTarget,
} from '../../hooks/federation/useAgentLift';
import { buildSupportCommands } from './commands/supportCommands';
import { publishPaletteCommands } from '../../services/paletteCommandRegistry';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { useRestartPendingStore } from '../../stores/restartPendingStore';
import { useIsLifecycleOwner } from '../../contexts/WindowContext';
import { buildNewTabCommands, buildTabCommands } from './commands/tabCommands';
import { buildSketchBookCommands } from './commands/sketchBookCommands';
import { createSketchInSession, toggleSketchCollaborate } from '../../services/sketchTabs';
import { FIXED_SHORTCUTS } from '../../constants/shortcuts';
import { canUseSketchBook } from '../../utils/sketchBookAvailability';
import { buildTabGroupCommands } from './commands/tabGroupCommands';
import { buildTileCommands } from './commands/tileCommands';
import { buildWindowCommands } from './commands/windowCommands';
import { withAgentInGroup } from '../../../shared/maestro-lib/agents/rules';
import {
	buildGroupWindowMoveTargets,
	buildWindowMoveTargets,
	collectGroupAgentIds,
} from '../../utils/windowTargets';

/** Stable fallbacks so selectors and gated memos never hand React fresh arrays. */
const NO_QUICK_CHAT_HOTKEY: string[] = [];
const EMPTY_ACTIONS: QuickAction[] = [];
const EMPTY_PLUGIN_ACTIONS: Array<QuickAction & { pluginId: string }> = [];

export function toggleRelaunchWhenIdle(
	notifyToast: (toast: {
		type: 'error';
		title: string;
		message: string;
		dismissible: boolean;
	}) => void
): void {
	const store = useRestartPendingStore.getState();
	if (store.mode) {
		if (store.committed) return;
		store.cancel();
		return;
	}
	const requestId = store.requestId;
	void window.maestro.app.canRelaunch().then((check) => {
		const latest = useRestartPendingStore.getState();
		if (latest.mode || latest.requestId !== requestId) {
			return;
		}
		if (!check.success) {
			notifyToast({
				type: 'error',
				title: 'Restart Unavailable',
				message: check.error ?? 'Restarting Maestro into a new build is not available.',
				dismissible: true,
			});
			return;
		}
		latest.requestRestart('relaunch');
	});
}

export const QuickActionsModal = memo(function QuickActionsModal(props: QuickActionsModalProps) {
	const {
		theme,
		sessions,
		visibleSessions: visibleSessionsProp,
		setSessions,
		activeSessionId,
		groups,
		setGroups,
		shortcuts,
		initialMode = 'main',
		headless = false,
		setQuickActionOpen,
		setActiveSessionId,
		setRenameInstanceModalOpen,
		setRenameInstanceValue,
		setRenameGroupModalOpen,
		setRenameGroupId,
		setRenameGroupValue,
		setRenameGroupEmoji,
		setRenameGroupIcon,
		setRenameGroupColor,
		setCreateGroupModalOpen,
		setLeftSidebarOpen,
		setRightPanelOpen,
		setActiveRightTab,
		toggleInputMode,
		deleteSession,
		addNewSession,
		setSettingsModalOpen,
		setSettingsTab,
		setShortcutsHelpOpen,
		setAboutModalOpen,
		setFeedbackModalOpen,
		setLogViewerOpen,
		setProcessMonitorOpen,
		setUsageDashboardOpen,
		setAgentSessionsOpen,
		setMemoryViewerOpen,
		setActiveAgentSessionId,
		onRenameTab,
		onToggleReadOnlyMode,
		onToggleTabShowThinking,
		onToggleTabEnterToSend,
		onOpenTabSwitcher,
		tabShortcuts,
		isAiMode,
		setPlaygroundOpen,
		onRefreshGitFileState,
		onDebugReleaseQueuedItem,
		markdownEditMode,
		onToggleMarkdownEditMode,
		setUpdateCheckModalOpen,
		openWizard,
		wizardGoToStep: _wizardGoToStep,
		setDebugPackageModalOpen,
		setDebugApplicationStatsOpen,
		startTour,
		setFuzzyFileSearchOpen,
		onEditAgent,
		groupChats,
		onNewGroupChat,
		onOpenGroupChat,
		onCloseGroupChat,
		onDeleteGroupChat,
		activeGroupChatId,
		hasActiveSessionCapability,
		onOpenMergeSession,
		onOpenSendToAgent,
		onQuickCreateWorktree,
		onOpenCreatePR,
		onSummarizeAndContinue,
		onRunPromptMacro,
		canSummarizeActiveTab,
		autoRunSelectedDocument,
		autoRunCompletedTaskCount,
		onAutoRunResetTasks,
		onToggleAutoRunExpanded,
		onClearActiveTerminal,
		onCloseAllTabs,
		onCloseOtherTabs,
		onCloseTabsLeft,
		onCloseTabsRight,
		onCloseTabGroup,
		onCloseCurrentTab,
		onMoveTabToFirst,
		onMoveTabToLast,
		onFocusActiveTab,
		onCopyTabContext,
		onExportTabHtml,
		onPublishTabGist,
		mainPanelRef,
		isFilePreviewOpen,
		ghCliAvailable,
		onPublishGist,
		onOpenPlaybookExchange,
		lastGraphFocusFile,
		onOpenLastDocumentGraph,
		currentGraphFile,
		onOpenCurrentFileInGraph,
		onOpenSymphony,
		onOpenDirectorNotes,
		onOpenMaestroCue,
		onOpenPianola,
		setAgentRunDashboardOpen,
		onConfigureCue,
		onOpenQueueBrowser,
		onNewTab,
		onNewFileTab,
		onNewBrowserTab,
		onNewTerminalTab,
		onGoToNextUnread,
		onGoToPreviousUnread,
		onNavBack,
		onNavForward,
	} = props;

	// Git status refresh - used to re-sync polling cache when `git diff` comes
	// back empty despite the widget advertising changes (e.g. files were
	// reverted or committed since the last poll).

	// Multi-window: resolve an agent's owning window so palette agent-switching
	// matches the Left Bar - picking an agent owned by another window focuses that
	// window instead of yanking it over. Null outside a WindowProvider (single
	// window / web / tests), where every jump switches locally as before.
	const windowCtx = useWindowContextOptional();
	const getSessionWindow = windowCtx?.getSessionWindow;

	// UI store actions for search commands (avoid threading more props through 3-layer chain)
	const setActiveFocus = useUIStore((s) => s.setActiveFocus);
	// Plugin command macros (empty when the plugins Encore flag is off).
	const pluginContributions = usePluginContributions();
	// Sourced from the modal store directly to skip the 3-layer prop chain.
	const openModal = useModalStore((s) => s.openModal);
	const closeModal = useModalStore((s) => s.closeModal);
	const setDebugAgentProbeOpen = useCallback(
		(open: boolean) => (open ? openModal('debugAgentProbe') : closeModal('debugAgentProbe')),
		[openModal, closeModal]
	);
	const storeSetSessionFilterOpen = useUIStore((s) => s.setSessionFilterOpen);
	const storeSetOutputSearchOpen = useUIStore((s) => s.setOutputSearchOpen);
	const storeSetFileTreeFilterOpen = useFileExplorerStore((s) => s.setFileTreeFilterOpen);
	const groupsPlusEnabled = useSettingsStore(selectGroupsPlusEnabled);
	const toastsEnabled = useSettingsStore((s) => areToastsEnabled(s.toastDuration));
	const audioFeedbackEnabled = useSettingsStore((s) => s.audioFeedbackEnabled);
	const setAudioFeedbackEnabled = useSettingsStore((s) => s.setAudioFeedbackEnabled);
	const idleNotificationEnabled = useSettingsStore((s) => s.idleNotificationEnabled);
	const setIdleNotificationEnabled = useSettingsStore((s) => s.setIdleNotificationEnabled);
	const bionifyReadingMode = useSettingsStore((s) => s.bionifyReadingMode);
	const setBionifyReadingMode = useSettingsStore((s) => s.setBionifyReadingMode);
	const showStarredSessionsSection = useSettingsStore((s) => s.showStarredSessionsSection);
	const setShowStarredSessionsSection = useSettingsStore((s) => s.setShowStarredSessionsSection);
	const enterToSendAI = useSettingsStore((s) => s.enterToSendAI);
	// Agents the Left Bar does not render must not be jump targets either. Pianola
	// persists in the session store once its Encore flag is off, and the palette's
	// agent list is built from the raw `sessions` array - so a fuzzy match on its
	// name handed the user an agent with no row to come back to (and, before the
	// render gate in MainPanel, the whole Pianola Dashboard for a disabled
	// feature). Same predicate the Left Bar and Cmd+[ / Cmd+] cycling use.
	const pianolaEnabled = useSettingsStore((s) => s.encoreFeatures?.pianola);
	const switchableSessions = useMemo(
		() => filterSessionsVisibleInSidebar(sessions, { pianolaEnabled }),
		[sessions, pianolaEnabled]
	);
	const storeSetHistorySearchFilterOpen = useUIStore((s) => s.setHistorySearchFilterOpen);
	const setSuccessFlashNotification = useUIStore((s) => s.setSuccessFlashNotification);
	const bookmarksCollapsed = useUIStore((s) => s.bookmarksCollapsed);
	const setBookmarksCollapsed = useUIStore((s) => s.setBookmarksCollapsed);
	const ungroupedCollapsed = useSettingsStore((s) => s.ungroupedCollapsed);
	const setUngroupedCollapsed = useSettingsStore((s) => s.setUngroupedCollapsed);
	const groupChatsExpanded = useSettingsStore((s) => s.groupChatsExpanded);
	const setGroupChatsExpanded = useSettingsStore((s) => s.setGroupChatsExpanded);
	const showHiddenGroups = useSettingsStore((s) => s.showHiddenGroups);
	const setShowHiddenGroups = useSettingsStore((s) => s.setShowHiddenGroups);
	const isLeaderboardRegistered = useSettingsStore(selectIsLeaderboardRegistered);
	const activeBatchSessionIds = useBatchStore(useShallow(selectActiveBatchSessionIds));
	const batchRunStates = useBatchStore((s) => s.batchRunStates);
	// Concerto's two surfaces are store-owned toggles, so read their live state
	// here: the palette entries name what the keypress will actually do.
	const concertoEnabled = useSettingsStore((s) => s.encoreFeatures.concerto === true);
	const crewEnabled = useSettingsStore((s) => s.encoreFeatures.crew === true);
	const crewFloating = useCrewStore((s) => s.floating);
	const openCrewHq = useCallback((tab?: CrewModalTab) => {
		if (tab) {
			useCrewStore.getState().setActiveTab(tab);
		}
		useModalStore.getState().openModal('crewHq');
	}, []);
	const openCrewStandup = useCallback(() => {
		useModalStore.getState().openModal('crewHq');
		useCrewStore.getState().setStandupModalOpen(true);
	}, []);
	const openCrewYearbook = useCallback(() => {
		useModalStore.getState().openModal('crewHq');
		useCrewStore.getState().setYearbookModalOpen(true);
	}, []);
	const toggleCrewFloating = useCallback(() => {
		const crewState = useCrewStore.getState();
		crewState.setFloating(!crewState.floating);
		useModalStore.getState().openModal('crewHq');
	}, []);
	const runCrewChaosDrill = useCallback(() => {
		void useCrewStore
			.getState()
			.runChaosDrill()
			.then((report) => {
				if (!report) return;
				notifyToast({
					color: report.passed ? 'green' : 'red',
					title: `Crew Chaos Drill: ${report.passed ? 'BULLETPROOF' : 'FAULT'}`,
					message: report.summary,
				});
			});
	}, []);
	const ompWorkbenchEnabled = useSettingsStore((s) => s.encoreFeatures.ompWorkbench === true);
	// Quick Chat is on by default.
	const quickChatAvailable = useSettingsStore((s) => s.encoreFeatures.quickChat !== false);
	const isLifecycleOwner = useIsLifecycleOwner();
	const restartMode = useRestartPendingStore((s) => s.mode);
	const restartCommitted = useRestartPendingStore((s) => s.committed);
	const quickChatHotkey =
		useSettingsStore((s) => s.quickChatSettings?.hotkey) ?? NO_QUICK_CHAT_HOTKEY;
	const promptLinksEnabled = useSettingsStore((s) =>
		promptLinksAvailable(s.encoreFeatures.promptLinks)
	);
	const concertoStageOpen = useModalStore(selectModalOpen('concertoStage'));
	const cadenzasHidden = useCadenzaStore((s) => s.hidden);
	const concertoStageFloating = useSettingsStore((s) => s.concertoStageFloating);
	const setConcertoStageFloating = useSettingsStore((s) => s.setConcertoStageFloating);
	const toggleConcertoStage = useCallback(
		() => useModalStore.getState().toggleModal('concertoStage'),
		[]
	);
	const throughputGaugeEnabled = useSettingsStore((s) => s.encoreFeatures.throughputGauge === true);
	const throughputGaugePlacement = useThroughputGaugeStore((s) => s.placement);
	const throughputGaugeSettings = useSettingsStore((s) => s.throughputGaugeSettings);
	const setThroughputGaugeSettings = useSettingsStore((s) => s.setThroughputGaugeSettings);
	const applyThroughputGaugeSettings = useCallback(
		(patch: Partial<typeof throughputGaugeSettings>) => {
			const result = applyThroughputGaugeSettingsPatch(throughputGaugeSettings, patch);
			if (result.ok) setThroughputGaugeSettings(result.settings);
		},
		[throughputGaugeSettings, setThroughputGaugeSettings]
	);
	const computerHistoryAvailable = useSettingsStore((s) =>
		canOpenComputerHistory(s.encoreFeatures)
	);
	const openComputerHistory = modalOpener('computerHistory');
	const sketchBookAvailable = useSettingsStore((s) => canUseSketchBook(s.encoreFeatures));
	const dataviewEnabled = useSettingsStore((s) => s.encoreFeatures?.dataview === true);
	const openTaskBrowser = modalOpener('taskBrowser');
	const toggleConcertoStageFloating = useCallback(
		() => setConcertoStageFloating(!concertoStageFloating),
		[concertoStageFloating, setConcertoStageFloating]
	);
	const canOpenMediaPlayer = useMediaPlaybackStore(selectCanOpenMediaPlayer);
	// Resolved at INVOKE time inside the store, not render time: the palette can
	// sit open while a queued file advances, and landing on a stale id would open
	// the player on something the user already finished.
	const openMediaPlayer = useCallback(() => useMediaPlaybackStore.getState().openPlayer(), []);
	const statsIndexingActive = useStatsIndexingStore(selectStatsIndexingActive);
	const waitingAgentModalCount = useAgentModalStore((s) => selectWaitingAgentModals(s).length);
	const showStatsIndexingProgress = useStatsIndexingStore((s) => s.bringToFront);
	const visibleToastCount = useNotificationStore((s) => s.toasts.length);
	const clearToasts = useNotificationStore((s) => s.clearToasts);
	const unreadNotificationCount = useNotificationStore(selectUnreadNotificationCount);
	const notificationCenterEnabled = useSettingsStore((s) => s.notificationCenterEnabled);
	const toastPosition = useSettingsStore((s) => s.toastPosition);
	const setToastPosition = useSettingsStore((s) => s.setToastPosition);
	const autoRunDisabled = useSettingsStore((s) => s.autoRunDisabled);
	// Which group chat rooms are running. Only the chat list and the active id
	// arrive as props; the live moderator/participant states are store-only, so
	// read them here rather than threading four more props through the chain.
	const groupChatState = useGroupChatStore((s) => s.groupChatState);
	const participantStates = useGroupChatStore((s) => s.participantStates);
	const groupChatStates = useGroupChatStore((s) => s.groupChatStates);
	const allGroupChatParticipantStates = useGroupChatStore((s) => s.allGroupChatParticipantStates);
	const groupChatBusySnapshot = useMemo<GroupChatBusySnapshot>(
		() => ({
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

	const appStartedAt = useAppStartedAt();

	const [search, setSearch] = useState('');
	const [mode, setMode] = useState<'main' | 'move-to-group' | 'agents'>(initialMode);
	const [renamingSession, setRenamingSession] = useState(false);
	const [renameValue, setRenameValue] = useState('');
	// Inline "rename this window" flow (secondary windows only). Independent of the
	// session-rename state above; when active, the search bar becomes a rename input
	// and the command list is hidden, mirroring the session-rename affordance.
	const [renamingWindow, setRenamingWindow] = useState(false);
	const [windowRenameValue, setWindowRenameValue] = useState('');

	// This window's identity for the rename-this-window command. Only a SECONDARY
	// window (Cmd+K outside the main window) can rename itself; the primary keeps
	// its stable "Main Window" label. `currentWindowName` seeds the rename input.
	const currentWindowId = windowCtx?.windowId ?? null;
	const isSecondaryWindow = !!windowCtx && !windowCtx.isMainWindow;
	const currentWindowName = windowCtx?.windows.find((w) => w.id === currentWindowId)?.name;
	const beginRenameCurrentWindow = useCallback(() => {
		setWindowRenameValue(currentWindowName ?? '');
		setRenamingWindow(true);
	}, [currentWindowName]);
	const commitRenameCurrentWindow = useCallback(() => {
		if (currentWindowId) void windowCtx?.renameWindow(currentWindowId, windowRenameValue.trim());
		setRenamingWindow(false);
		setQuickActionOpen(false);
	}, [currentWindowId, windowCtx, windowRenameValue, setQuickActionOpen]);
	const [firstVisibleIndex, setFirstVisibleIndex] = useState(0);
	// Re-render once a second while the agent jumper has running agents so the
	// elapsed-time labels tick in place. We only run the interval when needed.
	const [now, setNow] = useState(() => Date.now());
	const hasRunningAgent = mode === 'agents' && sessions.some((s) => s.state !== 'idle');
	useEffect(() => {
		if (!hasRunningAgent) return;
		setNow(Date.now());
		const id = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(id);
	}, [hasRunningAgent]);

	// Performance profiling status. The main process owns the source of truth
	// (contentTracing is a process-global singleton); we mirror it into the
	// uiStore so the Left Bar wand can animate, and reconcile on palette open.
	const profilingActive = useUIStore((s) => s.profilingActive);
	const setProfilingActive = useUIStore((s) => s.setProfilingActive);
	const profilingBufferPercent = useUIStore((s) => s.profilingBufferPercent);
	const setProfilingBufferPercent = useUIStore((s) => s.setProfilingBufferPercent);
	useEffect(() => {
		let cancelled = false;
		// Optional-chained: this runs on every palette open, so tolerate a bridge
		// that isn't ready rather than throwing out of the effect.
		const statusPromise = window.maestro?.debug?.getProfilingStatus?.();
		if (!statusPromise) return;
		statusPromise
			.then((res) => {
				if (cancelled || !res?.success) return;
				setProfilingActive(res.active);
				// Buffer usage is pulled on palette open rather than streamed. A
				// per-second push would be renderer work during the exact window the
				// capture is trying to measure, and this number is only ever read when
				// the user comes here to end the recording anyway.
				setProfilingBufferPercent(res.active ? (res.bufferPercent ?? 0) : 0);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [setProfilingActive, setProfilingBufferPercent]);
	// Starting opens a small dialog first (time cap, agent that receives the
	// result); the dialog starts the recording through profilingCapture.
	const handleStartProfiling = useCallback(() => {
		openModal('profilingStart');
	}, [openModal]);
	// Stopping is slow (flush + zip compression can take tens of seconds), so we
	// hand off to the profilingCapture service, which owns the stop-and-bundle
	// flow and clears the wand indicator when it finishes. The modal only shows it.
	const handleStopProfiling = useCallback(() => {
		// A recording is live, so any finished run still parked in the capture
		// store is an older one; clear it so the modal stops THIS recording.
		resetProfilingCapture();
		openModal('profilingCapture');
	}, [openModal]);

	const inputRef = useRef<HTMLInputElement>(null);
	const selectedItemRef = useRef<HTMLButtonElement>(null);
	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const modalRef = useRef<HTMLDivElement>(null);
	const resetSelectionToFirstRef = useRef<() => void>(() => {});
	const resetSelectionToFirst = useCallback(() => resetSelectionToFirstRef.current(), []);
	const activeSession = useMemo(
		() => sessions.find((s) => s.id === activeSessionId),
		[sessions, activeSessionId]
	);
	const activeProject = activeSession ? projectPlacement(activeSession) : undefined;

	// The group a "Move Group to ..." command carries: a worktree child is filed
	// under its parent's group, the same unit the window move relocates.
	const activeWindowGroupId = useMemo(
		() =>
			activeSession?.parentSessionId
				? sessions.find((s) => s.id === activeSession.parentSessionId)?.groupId
				: activeSession?.groupId,
		[activeSession, sessions]
	);
	const activeWindowGroup = useMemo(
		() => (activeWindowGroupId ? groups.find((g) => g.id === activeWindowGroupId) : undefined),
		[activeWindowGroupId, groups]
	);
	// The palette is the third surface for the git action set, after the header
	// branch pill and the Left Bar right-click menu.
	const gitActions = useGitAgentActions(activeSession);
	// Same arrangement for voice - see `buildVoiceCommands`.
	const voiceActions = useVoiceAgentActions(activeSession);
	// Output search is scoped per agent+AI-tab; open the active window's slot so
	// the Find bar doesn't follow the user to other agents/tabs.
	const openActiveOutputSearch = useCallback(
		(open: boolean) => {
			if (activeSession) {
				storeSetOutputSearchOpen(
					outputSearchKeyFor(activeSession.id, activeSession.activeTabId),
					open
				);
			}
		},
		[storeSetOutputSearchOpen, activeSession]
	);

	const activeTabInfo = useMemo(
		() => getActiveTabInfo(activeSession, isAiMode),
		[activeSession, isAiMode]
	);

	const activeTabType = activeTabInfo.activeTabType;

	// Dismissal shared by the Escape layer handler and the ESC pill in the
	// search bar (EscCloseButton), so both paths behave identically.
	// Only fall back to the main menu if the user actually came from there;
	// when the modal was opened directly into move-to-group via a hotkey,
	// escape should dismiss it entirely rather than reveal the cmd+k menu.
	// Named so the ESC pill in the search bar can invoke exactly what the key does.
	const handleEscape = useCallback(() => {
		if (mode === 'move-to-group' && initialMode === 'main') {
			setMode('main');
			// Note: Selection will be reset by the search/mode change useEffect
		} else {
			setQuickActionOpen(false);
		}
	}, [mode, initialMode, setQuickActionOpen]);

	// On a phone too: the palette opens to be typed into, and the results stay
	// visible and scrollable because the card shrinks to the room above the
	// keyboard (`--maestro-viewport-height`). iOS raises the keyboard only for a
	// focus() inside the tap, and this one runs after it, so every button that
	// opens the palette goes through `openCommandPalette()`, which has the
	// keyboard up before this field takes over.
	// Only re-focus on subsequent mode/rename transitions to avoid duplicating
	// the initial mount focus already scheduled by useFocusOnMount + Modal.
	useFocusOnMount(inputRef, 0, !headless);
	const didMountFocusRef = useRef(false);
	useEffect(() => {
		if (!didMountFocusRef.current) {
			didMountFocusRef.current = true;
			return;
		}
		const el = inputRef.current;
		if (el && document.activeElement !== el) {
			el.focus({ preventScroll: true });
		}
	}, [mode, renamingSession, renamingWindow]);

	// Track scroll position to determine which items are visible.
	// Items have variable height (subtext / runningInfo presence, plus LIVE/IDLE
	// section headers that interleave with - but aren't part of - `filtered`),
	// so a magic itemHeight constant drifts. Walk direct children without
	// allocating a NodeList via querySelectorAll, and skip setState when unchanged.
	const firstVisibleIndexRef = useRef(0);
	const handleScroll = useCallback(() => {
		const container = scrollContainerRef.current;
		if (!container) return;
		const containerTop = container.getBoundingClientRect().top;
		const children = container.children;
		let buttonIndex = 0;
		let visibleIndex = 0;
		for (let i = 0; i < children.length; i++) {
			const child = children[i];
			if (child.tagName !== 'BUTTON') continue;
			visibleIndex = buttonIndex;
			if (child.getBoundingClientRect().bottom > containerTop) {
				break;
			}
			buttonIndex++;
		}
		if (firstVisibleIndexRef.current !== visibleIndex) {
			firstVisibleIndexRef.current = visibleIndex;
			setFirstVisibleIndex(visibleIndex);
		}
	}, []);

	const handleRenameSession = () => {
		if (renameValue.trim()) {
			const updatedSessions = sessions.map((s) =>
				s.id === activeSessionId ? { ...s, name: renameValue.trim() } : s
			);
			setSessions(updatedSessions);
			setQuickActionOpen(false);
		}
	};

	const handleMoveToGroup = useCallback(
		(groupId: string) => {
			setSessions((prev) => withAgentInGroup(prev, activeSessionId, groupId));
			setQuickActionOpen(false);
		},
		[setSessions, activeSessionId, setQuickActionOpen]
	);

	const handleCreateGroup = useCallback(() => {
		setCreateGroupModalOpen(true);
		setQuickActionOpen(false);
	}, [setCreateGroupModalOpen, setQuickActionOpen]);

	// Reveal a jumped-to agent without unnecessarily expanding sections. Shared
	// with the Usage Dashboard's Jump to Agent action - see agentNavigation.
	const revealJumpTarget = revealAgentInSidebar;

	// Agents in the Left Bar's first ten slots advertise their Opt+Cmd+# chord.
	// The Left Bar publishes its draw order to sidebarNavStore, so the modal reads
	// it there rather than having App re-render on every sidebar change.
	const storeVisibleSessions = useSidebarNavStore((s) => s.visibleSessions);
	const visibleSessions = visibleSessionsProp ?? storeVisibleSessions;
	const jumpSlots = useMemo(
		() => buildSessionJumpSlotMap(visibleSessions ?? []),
		[visibleSessions]
	);

	const studio = useSettingsStore(selectStudioEnabled);
	const sessionActions = useMemo(
		() =>
			mode === 'main'
				? buildSessionJumpCommands({
						// Studio opens on somewhere else to go, so the open thread is left out.
						sessions: studio
							? switchableSessions.filter(
									(s) => s.id !== activeSession?.id && !s.archivedAt && !isUntouchedThread(s)
								)
							: switchableSessions,
						setActiveSessionId,
						revealJumpTarget,
						getSessionWindow,
						jumpSlots,
						studio,
					})
				: EMPTY_ACTIONS,
		[
			mode,
			switchableSessions,
			activeSession?.id,
			setActiveSessionId,
			revealJumpTarget,
			getSessionWindow,
			jumpSlots,
			studio,
		]
	);

	// Starred Sessions: the Left Bar's list (open tabs + closed starred sessions),
	// published to sidebarNavStore and activated exactly like clicking the row.
	const starredItems = useSidebarNavStore((s) => s.starredItems);
	const activateStarredItem = useSidebarNavStore((s) => s.activateStarredItem);
	const starredActions = useMemo(
		() =>
			mode === 'main'
				? buildStarredSessionCommands({ starredItems, activateStarredItem })
				: EMPTY_ACTIONS,
		[mode, starredItems, activateStarredItem]
	);

	const mirrorOrder = usePeerMirrorStore((s) => s.order);
	const mirrorPeers = usePeerMirrorStore((s) => s.peers);
	const federationStatus = useAgentFederationStatus(activeSession);
	const moveBackTarget = useMoveBackTarget(activeSession);
	const hostedAgentsOn = useSettingsStore((s) => s.federationHostedAgents === true);
	const hasHostedAgents = useMemo(() => sessions.some((session) => !!session.liftedTo), [sessions]);
	const addableHostedAgentCount = useAddableHostedAgentCount();
	const stationLinks = useFederationStationStore((s) => s.links);
	const settingsConflictCount = useHostedAgentSettingsStore(selectHostedConflictCount);
	const federationActions = useMemo(() => {
		if (mode !== 'main') return EMPTY_ACTIONS;
		const linkedStations = describeLinkedStations(stationLinks, Object.values(mirrorPeers));
		return buildFederationCommands({
			// Only remotes that run a host: every other SSH remote was probed and is plain SSH.
			peers: mirrorOrder.flatMap((peerId) =>
				mirrorPeers[peerId] && isPeerFederated(mirrorPeers[peerId]) ? [mirrorPeers[peerId]] : []
			),
			reconnectPeer,
			moveToHost:
				activeSession && !activeSession.liftedTo && canMoveToHost(federationStatus)
					? {
							sessionId: activeSession.id,
							agentName: activeSession.name,
							peerName: federationStatus.peer.name,
							hostReady: federationStatus.hostReady,
						}
					: undefined,
			requestMoveToHost,
			// Offered for every moved agent, whatever the hosted-agents setting says.
			moveBackFromHost:
				activeSession && moveBackTarget
					? {
							sessionId: activeSession.id,
							agentName: activeSession.name,
							peerName: moveBackTarget.peerName,
						}
					: undefined,
			requestMoveBackFromHost,
			// The switch that turns hosting off (and back on), offered while any hosted agent exists.
			hostedAgents: hasHostedAgents
				? {
						enabled: hostedAgentsOn,
						setEnabled: useSettingsStore.getState().setFederationHostedAgents,
					}
				: undefined,
			settingsConflictCount,
			openSettingsConflicts: () => useHostedAgentSettingsStore.getState().setConflictsOpen(true),
			addableHostedAgentCount,
			openAddHostedAgent: () => openUiSurface({ surface: 'add-hosted-agent' }),
			openLinkStation: hostedAgentsOn ? () => openModal('linkStation') : undefined,
			linkStationShortcut: shortcuts.linkFederationStation,
			linkedStations: linkedStations.map(({ remoteId, label }) => ({ remoteId, name: label })),
			requestUnlinkStation,
			...(!isWebDesktop() && isLifecycleOwner && isAttachedToHost()
				? { takeOverFromHost: requestTakeOverFromHost }
				: {}),
			setQuickActionOpen,
		});
	}, [
		mode,
		stationLinks,
		mirrorPeers,
		mirrorOrder,
		activeSession,
		federationStatus,
		moveBackTarget,
		hasHostedAgents,
		hostedAgentsOn,
		settingsConflictCount,
		addableHostedAgentCount,
		openModal,
		shortcuts.linkFederationStation,
		setQuickActionOpen,
	]);

	const groupChatActions = useMemo(
		() =>
			mode === 'main'
				? buildGroupChatJumpCommands({
						groupChats,
						onOpenGroupChat,
						setQuickActionOpen,
					})
				: EMPTY_ACTIONS,
		[mode, groupChats, onOpenGroupChat, setQuickActionOpen]
	);

	// Session-independent static command groups (settings, shortcuts, app-wide toggles).
	const staticMainActions = useMemo<QuickAction[]>(() => {
		if (mode !== 'main') return EMPTY_ACTIONS;
		return [
			...buildMediaPlayerCommands({
				canOpenMediaPlayer,
				openMediaPlayer,
				openMediaPlayerShortcut: shortcuts.openMediaPlayer,
				setQuickActionOpen,
			}),
			...buildQuickChatCommands({
				quickChatAvailable,
				inBrowser: isWebDesktop(),
				hotkey: quickChatHotkey,
				openQuickChat,
				setQuickActionOpen,
			}),
			...buildDelegationGraphCommands({
				setQuickActionOpen,
				openDelegationGraphShortcut: shortcuts.openDelegationGraph,
				groups,
			}),
			...buildAgentModalCommands({
				waitingCount: waitingAgentModalCount,
				openAgentModals: () => useModalStore.getState().openModal('agentModals'),
				setQuickActionOpen,
				shortcut: shortcuts.agentModals,
			}),
			...buildRemoteAccessCommands({
				available: !isWebDesktop(),
				openRemoteControl: () => openModal('remoteControl'),
				openRemoteAccess: () => openModal('remoteDesktopAccess'),
				setQuickActionOpen,
				remoteControlShortcut: shortcuts.remoteControl,
				shortcut: shortcuts.remoteDesktopAccess,
			}),
			...buildSeasonReviewCommands({
				available: canOpenSeasonReview(useSettingsStore.getState().encoreFeatures),
				openSeasonReview: () => openModal('seasonReview'),
				setQuickActionOpen,
				shortcut: shortcuts.seasonReview,
			}),
			...buildCurtainsCommands({
				closeCurtains: () => void closeCurtains(),
				setQuickActionOpen,
				shortcut: shortcuts.curtains,
			}),
			...buildStatsIndexingCommands({
				scanActive: statsIndexingActive,
				showScanProgress: showStatsIndexingProgress,
				setQuickActionOpen,
			}),
			...buildConcertoCommands({
				concertoEnabled,
				stageOpen: concertoStageOpen,
				cadenzasHidden,
				stageFloating: concertoStageFloating,
				toggleConcertoStage,
				toggleStageFloating: toggleConcertoStageFloating,
				toggleCadenzas: toggleAllCadenzas,
				setQuickActionOpen,
				shortcuts: {
					toggleConcerto: shortcuts.toggleConcerto,
					toggleCadenzas: shortcuts.toggleCadenzas,
				},
			}),
			...buildThroughputGaugeCommands({
				gaugeEnabled: throughputGaugeEnabled,
				gaugePlacement: throughputGaugePlacement,
				settings: throughputGaugeSettings,
				toggleGauge: () => useThroughputGaugeStore.getState().toggle(),
				showGauge: () => useThroughputGaugeStore.getState().show(),
				hideGauge: () => useThroughputGaugeStore.getState().hide(),
				dockGauge: () => useThroughputGaugeStore.getState().dock(),
				resetPeak: () => useThroughputGaugeStore.getState().resetPeak(),
				applySettings: applyThroughputGaugeSettings,
				setQuickActionOpen,
				toggleShortcut: shortcuts.toggleThroughputGauge,
			}),
			...buildCrewCommands({
				crewEnabled,
				crewFloating,
				openCrewHq,
				openCrewStandup,
				openCrewYearbook,
				toggleCrewFloating,
				runCrewChaosDrill,
				setQuickActionOpen,
				shortcuts: {
					openCrew: shortcuts.openCrew,
					openCrewDossiers: shortcuts.openCrewDossiers,
					toggleCrewFloating: shortcuts.toggleCrewFloating,
				},
			}),
			...buildNotificationCommands({
				visibleToastCount,
				clearToasts,
				unreadNotificationCount,
				openNotificationCenter: notificationCenterEnabled
					? () => useNotificationStore.getState().setNotificationCenterOpen(true)
					: undefined,
				clearAllNotificationsShortcut: shortcuts.clearAllNotifications,
				openNotificationCenterShortcut: shortcuts.openNotificationCenter,
				toastsEnabled,
				toggleInAppToastsShortcut: shortcuts.toggleInAppToasts,
				toastPosition,
				setToastPosition,
				setQuickActionOpen,
			}),
			...buildSupportCommands({
				setQuickActionOpen,
				setSettingsModalOpen,
				setSettingsTab,
				setShortcutsHelpOpen,
				setAboutModalOpen,
				onOpenDidYouKnow: openRandomDidYouKnowTip,
				onOpenLeaderboardRegistration: () => openModal('leaderboard'),
				isLeaderboardRegistered,
				setFeedbackModalOpen,
				setLogViewerOpen,
				setProcessMonitorOpen,
				setUpdateCheckModalOpen,
				restartMode,
				restartCommitted,
				onToggleRestartWhenIdle:
					!isWebDesktop() && isLifecycleOwner
						? () => toggleRelaunchWhenIdle(notifyToast)
						: undefined,
				setDebugPackageModalOpen,
				startTour,
				getFeedbackDraft: () => useFeedbackDraftStore.getState(),
				createDebugPackage: () => createDebugPackage(),
				notifyToast,
				notifyCenterFlash,
				appStartedAt,
				openUrl,
				toggleDevtools: () => window.maestro.devtools.toggle(),
				shortcuts: {
					settings: shortcuts.settings,
					help: shortcuts.help,
					systemLogs: shortcuts.systemLogs,
					processMonitor: shortcuts.processMonitor,
					openThemeSettings: shortcuts.openThemeSettings,
					openLeaderboard: shortcuts.openLeaderboard,
					didYouKnow: shortcuts.didYouKnow,
				},
			}),
			...buildRightPanelCommands({
				autoRunDisabled,
				autoRunSelectedDocument,
				autoRunCompletedTaskCount,
				setRightPanelOpen,
				setActiveRightTab,
				setQuickActionOpen,
				onToggleAutoRunExpanded,
				onAutoRunResetTasks,
				onOpenAutoRunProgramme: () => void openLastAutoRunProgramme(),
				shortcuts: {
					goToFiles: shortcuts.goToFiles,
					goToHistory: shortcuts.goToHistory,
					goToAutoRun: shortcuts.goToAutoRun,
					toggleAutoRunExpanded: shortcuts.toggleAutoRunExpanded,
					autoRunProgramme: shortcuts.autoRunProgramme,
				},
			}),
		];
	}, [
		mode,
		canOpenMediaPlayer,
		openMediaPlayer,
		quickChatAvailable,
		quickChatHotkey,
		statsIndexingActive,
		waitingAgentModalCount,
		showStatsIndexingProgress,
		concertoEnabled,
		concertoStageOpen,
		cadenzasHidden,
		concertoStageFloating,
		toggleConcertoStage,
		toggleConcertoStageFloating,
		crewEnabled,
		crewFloating,
		openCrewHq,
		openCrewStandup,
		openCrewYearbook,
		toggleCrewFloating,
		runCrewChaosDrill,
		throughputGaugeEnabled,
		throughputGaugePlacement,
		throughputGaugeSettings,
		applyThroughputGaugeSettings,
		visibleToastCount,
		clearToasts,
		unreadNotificationCount,
		notificationCenterEnabled,
		toastsEnabled,
		toastPosition,
		setToastPosition,
		setQuickActionOpen,
		setSettingsModalOpen,
		setSettingsTab,
		setShortcutsHelpOpen,
		setAboutModalOpen,
		openModal,
		isLeaderboardRegistered,
		setFeedbackModalOpen,
		setLogViewerOpen,
		setProcessMonitorOpen,
		setUpdateCheckModalOpen,
		setDebugPackageModalOpen,
		startTour,
		autoRunDisabled,
		autoRunSelectedDocument,
		autoRunCompletedTaskCount,
		setRightPanelOpen,
		setActiveRightTab,
		onToggleAutoRunExpanded,
		onAutoRunResetTasks,
		groups,
		shortcuts,
		restartMode,
		restartCommitted,
		isLifecycleOwner,
		appStartedAt,
	]);

	// Session/agent/tab-dependent command groups. Memoized separately from
	// selection (`selectedIndex`), scroll (`firstVisibleIndex`), search query, and `now`.
	const sessionDependentMainActions = useMemo<QuickAction[]>(() => {
		if (mode !== 'main') return EMPTY_ACTIONS;
		const activeAiTab = activeSession ? getActiveTab(activeSession) : undefined;
		return [
			...buildPromptLinksCommands({
				promptLinksEnabled,
				activeAgent:
					activeSession && activeSession.toolType !== 'terminal'
						? { id: activeSession.id, name: activeSession.name }
						: undefined,
				activeDraft:
					activeTabType === 'ai'
						? activeSession?.aiTabs?.find((t) => t.id === activeSession.activeTabId)?.inputValue
						: undefined,
				openPromptLinks,
				setQuickActionOpen,
				shortcuts: { openPromptLinks: shortcuts.openPromptLinks },
			}),
			...buildOmpWorkbenchCommands({
				enabled: ompWorkbenchEnabled,
				openBgJobs: () => useOmpWorkbenchStore.getState().setBgJobsOpen(true),
				openStackSwitcher: () => useOmpWorkbenchStore.getState().setStackPopoverOpen(true),
				openSessionTree: () => useOmpWorkbenchStore.getState().setTreeModalOpen(true),
				createScratchpad: () => useOmpWorkbenchStore.getState().setScratchpadLauncherOpen(true),
				openImportSessions: () => useOmpWorkbenchStore.getState().setImportSessionsOpen(true),
				refreshActiveSession:
					activeSession && activeAiTab?.agentSessionId
						? () => {
								void refreshTabFromExternalSession(activeSession.id, activeAiTab.id);
							}
						: undefined,
				compactActiveWarmSession:
					activeSession?.toolType === 'omp' || activeSession?.toolType === 'pi'
						? () => {
								const tabId = activeSession.activeTabId;
								const key = tabId ? `${activeSession.id}-ai-${tabId}` : `${activeSession.id}-ai`;
								void useOmpWorkbenchStore.getState().compactSession(key, tabId);
							}
						: undefined,
				resetActiveWarmSession:
					activeSession?.toolType === 'omp' ||
					activeSession?.toolType === 'pi' ||
					activeSession?.toolType === 'antigravity' ||
					activeSession?.toolType === 'qwen3-coder' ||
					activeSession?.toolType === 'factory-droid'
						? () => {
								void useOmpWorkbenchStore
									.getState()
									.resetWarmSession(activeSession.activeTabId, activeSession.id);
							}
						: undefined,
				setQuickActionOpen,
				shortcuts: {
					ompBackgroundJobs: shortcuts.ompBackgroundJobs,
					ompStackSwitcher: shortcuts.ompStackSwitcher,
					ompSessionTree: shortcuts.ompSessionTree,
					newScratchpadThread: shortcuts.newScratchpadThread,
				},
			}),
			...buildNavigationCommands({
				activeSession,
				activeSessionId,
				setQuickActionOpen,
				setLeftSidebarOpen,
				setRightPanelOpen,
				addNewSession,
				onNewThread:
					// A project on another host takes no quick thread, here as in the Left Bar.
					studio && activeProject && !activeProject.hostedHostId
						? () =>
								void createQuickConversation({
									workingDir: activeProject.path,
									sshRemoteId: activeProject.sshRemoteId,
									groupKey: activeProject.key,
									registerNewSession: windowCtx?.registerNewSession,
									isOwnedHere: windowCtx ? (id) => !windowCtx.getSessionWindow(id) : undefined,
								})
						: undefined,
				newThreadFolder: activeProject?.path,
				deleteSession,
				openWizard,
				getOpenInLabel,
				platform: window.maestro?.platform || 'darwin',
				onGoToNextUnread,
				onGoToPreviousUnread,
				onNavBack,
				onNavForward,
				shortcuts: {
					newInstance: shortcuts.newInstance,
					openWizard: shortcuts.openWizard,
					toggleSidebar: shortcuts.toggleSidebar,
					toggleRightPanel: shortcuts.toggleRightPanel,
					nextUnreadTab: shortcuts.nextUnreadTab,
					previousUnreadTab: shortcuts.previousUnreadTab,
					focusActiveTab: shortcuts.focusActiveTab,
					toggleUnreadFilters: shortcuts.toggleUnreadFilters,
					killInstance: shortcuts.killInstance,
					navBack: shortcuts.navBack,
					navForward: shortcuts.navForward,
				},
			}),
			...buildNewTabCommands({
				activeSession,
				onNewTab,
				onNewFileTab,
				onNewBrowserTab,
				onNewTerminalTab,
				setQuickActionOpen,
				newTabShortcut: tabShortcuts?.newTab,
				newFileTabShortcut: tabShortcuts?.newFileTab,
				newBrowserTabShortcut: tabShortcuts?.newBrowserTab,
				newTerminalTabShortcut: shortcuts.toggleMode,
			}),
			...buildSketchBookCommands({
				sketchBookAvailable,
				activeSession,
				newSketchBook: (sessionId) => void createSketchInSession(sessionId),
				showSketchBooks: () => useModalStore.getState().openModal('sketchBooks'),
				setQuickActionOpen,
				newSketchBookShortcut: shortcuts.newSketchBook,
				showSketchBooksShortcut: shortcuts.showSketchBooks,
				toggleCollaborate: toggleSketchCollaborate,
				collaborateShortcut: FIXED_SHORTCUTS.sketchBookCollaborate,
			}),
			...buildSessionManagementCommands({
				activeSession,
				activeSessionId,
				sessions,
				setSessions,
				setQuickActionOpen,
				setRenameInstanceModalOpen,
				setRenameInstanceValue,
				onEditAgent,
				agentSettingsShortcut: shortcuts.agentSettings,
				toggleBookmarkShortcut: shortcuts.toggleBookmark,
				deleteSession,
				killShortcut: shortcuts.killInstance,
				openClearBookmarksConfirm: (bookmarkedCount) => {
					useModalStore.getState().openModal('confirm', {
						title: 'Clear All Bookmarks',
						message: `Remove bookmarks from ${bookmarkedCount} agent${
							bookmarkedCount === 1 ? '' : 's'
						}?`,
						destructive: true,
						onConfirm: () => {
							setSessions((prev) =>
								prev.map((session) =>
									session.bookmarked ? { ...session, bookmarked: false } : session
								)
							);
						},
					});
				},
			}).filter((action) => action.id !== 'kill'),
			...buildWindowCommands({
				activeSession,
				windowTargets:
					windowCtx && activeSession
						? buildWindowMoveTargets(windowCtx.windows, activeSession.id)
						: [],
				moveToNewWindow: (id) => windowCtx?.moveSessionToNewWindow(id),
				moveToWindow: (id, targetWindowId) => windowCtx?.moveSessionToWindow(id, targetWindowId),
				activeGroup: activeWindowGroup,
				groupWindowTargets:
					windowCtx && activeWindowGroup
						? buildGroupWindowMoveTargets(
								windowCtx.windows,
								collectGroupAgentIds(sessions, groups, activeWindowGroup.id, groupsPlusEnabled)
							)
						: [],
				moveGroupToNewWindow: (groupId) => windowCtx?.moveGroupToNewWindow(groupId),
				moveGroupToWindow: (groupId, targetWindowId) =>
					windowCtx?.moveGroupToWindow(groupId, targetWindowId),
				setQuickActionOpen,
				canRenameCurrentWindow: isSecondaryWindow,
				beginRenameCurrentWindow,
			}),
			...buildAgentPanelCommands({
				activeSession,
				groups,
				sessions,
				setGroups,
				setSessions,
				setQuickActionOpen,
				setRenameGroupModalOpen,
				setRenameGroupId,
				setRenameGroupValue,
				setRenameGroupEmoji,
				setRenameGroupIcon,
				setRenameGroupColor,
				setCreateGroupModalOpen,
				setRightPanelOpen,
				setActiveRightTab,
				setMode,
				resetSelectionToFirst,
				moveToGroupShortcut: shortcuts.moveToGroup,
				groupSettingsShortcut: shortcuts.openGroupSettings,
				ungroupedCollapsed,
				setUngroupedCollapsed,
				bookmarksCollapsed,
				setBookmarksCollapsed,
				groupChatsExpanded,
				setGroupChatsExpanded,
				showHiddenGroups,
				setShowHiddenGroups,
			}),
			...buildTabCommands({
				activeSession,
				activeGroupChatId,
				isAiMode,
				activeTabInfo,
				enterToSendAI,
				markdownEditMode,
				onOpenTabSwitcher,
				onRenameTab,
				onToggleReadOnlyMode,
				onToggleTabShowThinking,
				onToggleTabEnterToSend,
				onToggleMarkdownEditMode,
				onFocusActiveTab,
				onCloseAllTabs,
				onCloseOtherTabs,
				onCloseTabsLeft,
				onCloseTabsRight,
				onCloseCurrentTab,
				onMoveTabToFirst,
				onMoveTabToLast,
				onClearActiveTerminal,
				setQuickActionOpen,
				shortcuts: {
					toggleMarkdownMode: shortcuts.toggleMarkdownMode,
					toggleChatRawText: shortcuts.toggleChatRawText,
					showSnoozeList: shortcuts.showSnoozeList,
					tabCleanupSuggestions: shortcuts.tabCleanupSuggestions,
					focusActiveTab: shortcuts.focusActiveTab,
					clearTerminal: shortcuts.clearTerminal,
					openModelEffort: shortcuts.openModelEffort,
					toggleMessagePins: shortcuts.toggleMessagePins,
				},
				tabShortcuts,
				toggleInputMode,
			}),
			...buildTabGroupCommands({
				activeSession,
				setQuickActionOpen,
				renameTabGroupShortcut: tabShortcuts?.renameTabGroup,
				onCloseTabGroup,
			}),
			...buildTileCommands({
				activeSession,
				setQuickActionOpen,
				shortcuts: {
					tileAiBelow: shortcuts.tileAiBelow,
					tileBrowserBelow: shortcuts.tileBrowserBelow,
					tileFileBelow: shortcuts.tileFileBelow,
					tileTerminalBelow: shortcuts.tileTerminalBelow,
				},
			}),
			...buildFeatureCommands({
				activeSession,
				activeGroupChatId,
				activeTabType,
				canSummarizeActiveTab,
				markdownEditMode,
				isFilePreviewOpen,
				ghCliAvailable,
				lastGraphFocusFile,
				currentGraphFile,
				hasActiveSessionCapability,
				setQuickActionOpen,
				setSuccessFlashNotification,
				setAgentSessionsOpen,
				setActiveAgentSessionId,
				setMemoryViewerOpen,
				setFuzzyFileSearchOpen,
				setUsageDashboardOpen,
				setAgentRunDashboardOpen,
				onSummarizeAndContinue,
				onOpenMergeSession,
				onOpenSendToAgent,
				onOpenQueueBrowser,
				onOpenPlaybookExchange,
				onOpenSymphony,
				onOpenDirectorNotes,
				onOpenMaestroCue,
				onOpenPianola,
				onOpenComputerHistory: computerHistoryAvailable ? openComputerHistory : undefined,
				onOpenTaskBrowser: dataviewEnabled ? openTaskBrowser : undefined,
				onConfigureCue,
				onOpenLastDocumentGraph,
				onOpenCurrentFileInGraph,
				onPublishGist,
				bionifyReadingMode,
				setBionifyReadingMode,
				audioFeedbackEnabled,
				setAudioFeedbackEnabled,
				idleNotificationEnabled,
				setIdleNotificationEnabled,
				showStarredSessionsSection,
				setShowStarredSessionsSection,
				shortcuts: {
					usageDashboard: shortcuts.usageDashboard,
					agentSessions: shortcuts.agentSessions,
					openMemoryViewer: shortcuts.openMemoryViewer,
					switchAccount: shortcuts.switchAccount,
					signInEverywhere: shortcuts.signInEverywhere,
					executionQueue: shortcuts.executionQueue,
					sendAllDrafts: shortcuts.sendAllDrafts,
					editLastQueuedMessage: shortcuts.editLastQueuedMessage,
					steerSend: shortcuts.steerSend,
					openSymphony: shortcuts.openSymphony,
					directorNotes: shortcuts.directorNotes,
					openCue: shortcuts.openCue,
					computerHistory: shortcuts.computerHistory,
					taskBrowser: shortcuts.taskBrowser,
					fuzzyFileSearch: shortcuts.fuzzyFileSearch,
					editClipboardImage: shortcuts.editClipboardImage,
				},
			}),
			...buildActiveTabContextCommands({
				activeSession,
				activeSessionId,
				activeGroupChatId,
				activeTabType,
				voiceEnabled: voiceActions.enabled,
				ghCliAvailable,
				setSessions,
				setQuickActionOpen,
				safeClipboardWrite,
				flashCopiedToClipboard,
				onCopyTabContext,
				onExportTabHtml,
				onPublishTabGist,
				mainPanelRef,
				toggleTabStarShortcut: shortcuts.toggleTabStar,
				toggleTabUnreadShortcut: tabShortcuts?.toggleTabUnread,
				documentChatShortcut: shortcuts.toggleDocumentChat,
				toggleDesignModeShortcut: tabShortcuts?.toggleBrowserDesignMode,
			}),
			...buildVoiceCommands({
				activeSession,
				voiceActions,
				openVoiceSetup: () => getModalActions().setVoiceSetupOpen(true),
				setQuickActionOpen,
				tabShortcuts,
				voiceSetupShortcut: shortcuts.openVoiceSetup,
			}),
			...buildGitWorktreeCommands({
				activeSession,
				sessions,
				gitActions,
				setQuickActionOpen,
				onQuickCreateWorktree,
				onOpenCreatePR,
				onRefreshGitFileState,
				shortcuts: {
					viewGitDiff: shortcuts.viewGitDiff,
					viewGitLog: shortcuts.viewGitLog,
					gitPull: shortcuts.gitPull,
					gitPush: shortcuts.gitPush,
					gitChangeBranch: shortcuts.gitChangeBranch,
					gitCreatePR: shortcuts.gitCreatePR,
					refreshGitFileState: shortcuts.refreshGitFileState,
				},
				gitService,
				notifyToast,
				openUrl,
				logger,
			}),
			...buildFilePreviewCommands({
				activeSession,
				setQuickActionOpen,
			}),
			...buildSearchCommands({
				setQuickActionOpen,
				setLeftSidebarOpen,
				setRightPanelOpen,
				setActiveRightTab,
				setActiveFocus,
				setSessionFilterOpen: storeSetSessionFilterOpen,
				setOutputSearchOpen: openActiveOutputSearch,
				setFileTreeFilterOpen: storeSetFileTreeFilterOpen,
				setHistorySearchFilterOpen: storeSetHistorySearchFilterOpen,
				openRecall: () => openModal('recall'),
				recallShortcut: shortcuts.recall,
			}),
			...buildGroupChatCommands({
				// The "2+ agents" rule counts only live agents: a dormant Pianola must
				// not make New Group Chat appear.
				sessions: switchableSessions,
				groupChats,
				activeGroupChatId,
				onNewGroupChat,
				onCloseGroupChat,
				onDeleteGroupChat,
				setQuickActionOpen,
				newGroupChatShortcut: shortcuts.newGroupChat,
				killShortcut: shortcuts.killInstance,
				moderatorOnlyShortcut: shortcuts.toggleGroupChatModeratorOnly,
				toggleUnreadShortcut: tabShortcuts?.toggleTabUnread,
			}),
			...buildDebugCommands({
				activeSession,
				activeSessionId,
				sessions,
				setSessions,
				setQuickActionOpen,
				setPlaygroundOpen,
				setDebugApplicationStatsOpen,
				setDebugAgentProbeOpen,
				onDebugReleaseQueuedItem,
				profilingActive,
				profilingBufferPercent,
				onStartProfiling: handleStartProfiling,
				onStopProfiling: handleStopProfiling,
				getInstallationId: () => window.maestro.leaderboard.getInstallationId(),
				safeClipboardWrite,
				flashCopiedToClipboard,
				notifyToast,
				logger,
			}),
		];
	}, [
		mode,
		promptLinksEnabled,
		ompWorkbenchEnabled,
		activeSession,
		activeSessionId,
		activeTabType,
		activeTabInfo,
		activeWindowGroup,
		activeGroupChatId,
		sessions,
		switchableSessions,
		groups,
		groupChats,
		groupsPlusEnabled,
		gitActions,
		windowCtx,
		isSecondaryWindow,
		beginRenameCurrentWindow,
		isAiMode,
		enterToSendAI,
		markdownEditMode,
		canSummarizeActiveTab,
		isFilePreviewOpen,
		ghCliAvailable,
		lastGraphFocusFile,
		currentGraphFile,
		hasActiveSessionCapability,
		computerHistoryAvailable,
		openComputerHistory,
		dataviewEnabled,
		openTaskBrowser,
		bionifyReadingMode,
		setBionifyReadingMode,
		audioFeedbackEnabled,
		setAudioFeedbackEnabled,
		idleNotificationEnabled,
		setIdleNotificationEnabled,
		showStarredSessionsSection,
		setShowStarredSessionsSection,
		ungroupedCollapsed,
		setUngroupedCollapsed,
		bookmarksCollapsed,
		setBookmarksCollapsed,
		groupChatsExpanded,
		setGroupChatsExpanded,
		showHiddenGroups,
		setShowHiddenGroups,
		profilingActive,
		profilingBufferPercent,
		handleStartProfiling,
		handleStopProfiling,
		setQuickActionOpen,
		setLeftSidebarOpen,
		setRightPanelOpen,
		setActiveRightTab,
		setActiveFocus,
		setSessions,
		setGroups,
		addNewSession,
		deleteSession,
		openWizard,
		onGoToNextUnread,
		onGoToPreviousUnread,
		onNavBack,
		onNavForward,
		onNewTab,
		onNewFileTab,
		onNewBrowserTab,
		onNewTerminalTab,
		sketchBookAvailable,
		setRenameInstanceModalOpen,
		setRenameInstanceValue,
		onEditAgent,
		setRenameGroupModalOpen,
		setRenameGroupId,
		setRenameGroupValue,
		setRenameGroupEmoji,
		setRenameGroupIcon,
		setRenameGroupColor,
		setCreateGroupModalOpen,
		resetSelectionToFirst,
		onOpenTabSwitcher,
		onRenameTab,
		onToggleReadOnlyMode,
		onToggleTabShowThinking,
		onToggleTabEnterToSend,
		onToggleMarkdownEditMode,
		onFocusActiveTab,
		onCloseAllTabs,
		onCloseOtherTabs,
		onCloseTabsLeft,
		onCloseTabsRight,
		onCloseTabGroup,
		onCloseCurrentTab,
		onMoveTabToFirst,
		onMoveTabToLast,
		onClearActiveTerminal,
		toggleInputMode,
		setSuccessFlashNotification,
		setAgentSessionsOpen,
		setActiveAgentSessionId,
		setMemoryViewerOpen,
		setFuzzyFileSearchOpen,
		setUsageDashboardOpen,
		setAgentRunDashboardOpen,
		onSummarizeAndContinue,
		onOpenMergeSession,
		onOpenSendToAgent,
		onOpenQueueBrowser,
		onOpenPlaybookExchange,
		onOpenSymphony,
		onOpenDirectorNotes,
		onOpenMaestroCue,
		onOpenPianola,
		onConfigureCue,
		onOpenLastDocumentGraph,
		onOpenCurrentFileInGraph,
		onPublishGist,
		onCopyTabContext,
		onExportTabHtml,
		onPublishTabGist,
		mainPanelRef,
		onQuickCreateWorktree,
		onOpenCreatePR,
		onRefreshGitFileState,
		storeSetSessionFilterOpen,
		openActiveOutputSearch,
		storeSetFileTreeFilterOpen,
		storeSetHistorySearchFilterOpen,
		openModal,
		onNewGroupChat,
		onCloseGroupChat,
		onDeleteGroupChat,
		setPlaygroundOpen,
		setDebugApplicationStatsOpen,
		setDebugAgentProbeOpen,
		onDebugReleaseQueuedItem,
		voiceActions,
		shortcuts,
		tabShortcuts,
	]);

	// Surface plugin-contributed palette entries (tier-0 macros + tier-1
	// commands) and merge them against the built-in actions under the shared
	// contribution contract: a built-in always wins a colliding id, and earlier
	// plugins win a later duplicate. Provenance ("from <plugin>") rides in each
	// entry's subtext. Empty when the plugins Encore flag is off.
	const pluginPaletteActions = useMemo(
		() =>
			mode === 'main'
				? buildPluginCommandPaletteCommands({
						commands: pluginContributions.commands,
						macros: pluginContributions.commandMacros,
						uiItems: pluginContributions.uiItems,
						onRunPromptMacro,
						invokeCommand: (commandId) => window.maestro.plugins.invokeCommand(commandId),
						onCommandResult: ({ dispatched, title }) =>
							notifyToast({
								color: dispatched ? 'green' : 'orange',
								title: 'Plugins',
								message: dispatched ? `Ran "${title}"` : `"${title}" is not running`,
							}),
						onCommandError: ({ error }) =>
							notifyToast({
								color: 'red',
								title: 'Plugins',
								message: `Command failed: ${String(error)}`,
							}),
						setQuickActionOpen,
					})
				: EMPTY_PLUGIN_ACTIONS,
		[
			mode,
			pluginContributions.commands,
			pluginContributions.commandMacros,
			pluginContributions.uiItems,
			onRunPromptMacro,
			setQuickActionOpen,
		]
	);

	const mainActionsWithPlugins = useMemo<QuickAction[]>(() => {
		if (mode !== 'main') return EMPTY_ACTIONS;
		const mainActions: QuickAction[] = [
			...sessionActions,
			...starredActions,
			...groupChatActions,
			...federationActions,
			...staticMainActions,
			...sessionDependentMainActions,
		];
		if (pluginPaletteActions.length === 0) return mainActions;
		return mergePluginContributions(mainActions, pluginPaletteActions).items.map(
			(entry) => entry.item
		);
	}, [
		mode,
		sessionActions,
		starredActions,
		groupChatActions,
		federationActions,
		staticMainActions,
		sessionDependentMainActions,
		pluginPaletteActions,
	]);

	const groupActions = useMemo(
		() =>
			mode === 'move-to-group'
				? buildMoveToGroupCommands({
						initialMode,
						groups,
						handleMoveToGroup,
						handleCreateGroup,
						setMode,
						resetSelectionToFirst,
					})
				: EMPTY_ACTIONS,
		[mode, initialMode, groups, handleMoveToGroup, handleCreateGroup, resetSelectionToFirst]
	);

	// The RAW hidden set, not the Left Bar's resolved one: the switcher always
	// lists a hidden agent (that is how you reach one), so what it needs to know
	// is whether the group is hidden at all - never whether "Show Hidden"
	// happens to be revealing it in the sidebar right now.
	const hiddenGroupIds = useMemo(() => collectHiddenGroupIds(groups), [groups]);

	const agentActions = useMemo(
		() =>
			mode === 'agents'
				? [
						...buildAgentSwitcherCommands({
							sessions: switchableSessions,
							activeBatchSessionIds,
							batchRunStates,
							setActiveSessionId,
							revealJumpTarget,
							getSessionWindow,
							jumpSlots,
							hiddenGroupIds,
						}),
						...buildGroupChatSwitcherCommands({
							groupChats,
							busySnapshot: groupChatBusySnapshot,
							onOpenGroupChat,
						}),
					]
				: EMPTY_ACTIONS,
		[
			mode,
			switchableSessions,
			activeBatchSessionIds,
			batchRunStates,
			setActiveSessionId,
			revealJumpTarget,
			getSessionWindow,
			jumpSlots,
			hiddenGroupIds,
			groupChats,
			groupChatBusySnapshot,
			onOpenGroupChat,
		]
	);

	const actions =
		mode === 'agents' ? agentActions : mode === 'main' ? mainActionsWithPlugins : groupActions;

	const filtered = useMemo(
		() =>
			withSearchForQueryAction(
				filterAndSortQuickActions(actions, search, mode, studio),
				search,
				mode,
				(query) => useModalStore.getState().openModal('recall', { query }),
				studio
			),
		[actions, search, mode, studio]
	);

	// Use a ref for filtered actions so the onSelect callback stays stable
	const filteredRef = useRef(filtered);
	filteredRef.current = filtered;

	// LIVE/IDLE/HIDDEN bucket headers only earn their pixels in agents mode when
	// more than one bucket is present - a single-bucket list needs no label.
	const showBucketHeaders = useMemo(
		() => shouldShowAgentBucketHeaders(filtered, mode),
		[filtered, mode]
	);

	// Callback for when an item is selected (by Enter key or number hotkey)
	const handleSelectByIndex = useCallback(
		(index: number) => {
			const selectedAction = filteredRef.current[index];
			if (!selectedAction) return;

			// Don't close modal if action switches modes or opens the inline window
			// rename (which keeps the palette open with a rename input).
			const switchesModes =
				selectedAction.id === 'moveToGroup' ||
				selectedAction.id === 'back' ||
				selectedAction.id === 'rename-current-window';
			selectedAction.action();
			if (!renamingSession && (mode === 'main' || mode === 'agents') && !switchesModes) {
				setQuickActionOpen(false);
			}
		},
		[renamingSession, mode, setQuickActionOpen]
	);

	// Studio: one stray digit must not close, clear or delete anything.
	const isNumberable = useCallback(
		(index: number) => !studio || !isDestructiveAction(filteredRef.current[index]),
		[studio]
	);

	// Use hook for list navigation (arrow keys, number hotkeys, Enter)
	const {
		selectedIndex,
		setSelectedIndex,
		handleKeyDown: listHandleKeyDown,
		resetSelection,
	} = useListNavigation({
		listLength: filtered.length,
		onSelect: handleSelectByIndex,
		wrap: true,
		enableNumberHotkeys: true,
		isNumberable,
		firstVisibleIndex,
		enabled: !renamingSession && !renamingWindow, // Disable navigation while renaming
	});
	resetSelectionToFirstRef.current = () => setSelectedIndex(0);

	// Scroll selected item into view only when selectedIndex actually changes
	// (avoids redundant forced layout on initial mount when index 0 is already at top).
	const prevSelectedIndexRef = useRef(selectedIndex);
	useEffect(() => {
		if (prevSelectedIndexRef.current === selectedIndex) return;
		prevSelectedIndexRef.current = selectedIndex;
		selectedItemRef.current?.scrollIntoView({ block: 'nearest' });
	}, [selectedIndex]);

	// Reset selection when search or mode changes.
	// resetSelection is intentionally excluded from deps - it changes when filtered.length
	// changes, but we only want to reset on user-driven search/mode changes, not on every
	// list length fluctuation from parent re-renders (which causes infinite update loops).
	useEffect(() => {
		resetSelection();
		firstVisibleIndexRef.current = 0;
		setFirstVisibleIndex(0);
	}, [search, mode]);

	// Clear search when switching to move-to-group mode
	useEffect(() => {
		if (mode === 'move-to-group') {
			setSearch('');
		}
	}, [mode]);

	const handleKeyDown = (e: React.KeyboardEvent) => {
		// Handle rename mode separately
		if (renamingSession) {
			if (e.key === 'Enter' && !isImeComposing(e)) {
				e.preventDefault();
				handleRenameSession();
			} else if (e.key === 'Escape' && !isImeComposing(e)) {
				e.preventDefault();
				setRenamingSession(false);
			}
			return;
		}

		// Inline window rename: Enter commits (persists + closes), Escape returns to
		// the command list. Handled here so neither the list nav nor the modal's
		// Escape-to-close fires while the input is focused.
		if (renamingWindow) {
			if (e.key === 'Enter' && !isImeComposing(e)) {
				e.preventDefault();
				commitRenameCurrentWindow();
			} else if (e.key === 'Escape' && !isImeComposing(e)) {
				e.preventDefault();
				setRenamingWindow(false);
			}
			return;
		}

		// Delegate to list navigation hook
		listHandleKeyDown(e);

		// Add stopPropagation for Enter to prevent event bubbling
		if (e.key === 'Enter') {
			e.stopPropagation();
		}
	};
	const resizeKey = mode === 'agents' ? 'agent-switcher' : 'quick-actions';
	const handleCloseModal = useCallback(() => setQuickActionOpen(false), [setQuickActionOpen]);
	const handleActionClick = useCallback(
		(action: QuickAction) => {
			const switchesModes =
				action.id === 'moveToGroup' ||
				action.id === 'back' ||
				action.id === 'rename-current-window';
			action.action();
			if ((mode === 'main' || mode === 'agents') && !switchesModes) setQuickActionOpen(false);
		},
		[mode, setQuickActionOpen]
	);

	// The headless instance exists for its command list alone (see
	// `paletteCommandRegistry`). Published on every change, so a command run by
	// id always closes over this render's props and never a stale agent.
	useEffect(() => {
		if (!headless) return;
		publishPaletteCommands(
			mainActionsWithPlugins.map((action) => ({
				id: action.id,
				label: action.label,
				keywords: action.keywords,
				shortcut: action.shortcut ? formatShortcutKeys(action.shortcut.keys) : undefined,
				run: action.action,
			}))
		);
	}, [headless, mainActionsWithPlugins]);
	useEffect(() => {
		if (!headless) return;
		return () => publishPaletteCommands(null);
	}, [headless]);

	if (headless) return null;

	return (
		<SearchPaletteModal
			theme={theme}
			title={mode === 'agents' ? 'Switch Agent' : 'Quick Actions'}
			priority={MODAL_PRIORITIES.QUICK_ACTION}
			onClose={handleCloseModal}
			onEscape={handleEscape}
			closeOnBackdropClick={!renamingSession && !renamingWindow}
			zIndex={Z_LAYERS.QUICK_ACTIONS}
			resizeKey={resizeKey}
			defaultSize={{ width: 600, height: 680 }}
			minSize={{ width: 420, height: 320 }}
			cardRef={modalRef}
			initialFocusRef={inputRef}
			focusOnPhone
			customSearchBar={
				<QuickActionsSearchBar
					theme={theme}
					mode={mode}
					activeSession={activeSession}
					renaming={renamingSession || renamingWindow}
					search={search}
					setSearch={setSearch}
					renameValue={renamingWindow ? windowRenameValue : renameValue}
					setRenameValue={renamingWindow ? setWindowRenameValue : setRenameValue}
					inputRef={inputRef}
					onKeyDown={handleKeyDown}
					onClose={handleEscape}
				/>
			}
		>
			{!renamingSession && !renamingWindow && (
				<QuickActionsList
					filtered={filtered}
					selectedIndex={selectedIndex}
					firstVisibleIndex={firstVisibleIndex}
					showBucketHeaders={showBucketHeaders}
					isNumberable={isNumberable}
					now={now}
					theme={theme}
					scrollContainerRef={scrollContainerRef}
					selectedItemRef={selectedItemRef}
					onScroll={handleScroll}
					onActionClick={handleActionClick}
				/>
			)}
		</SearchPaletteModal>
	);
});
