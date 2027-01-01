import { getAgentCommands } from './utils/agentCommands';
import { providerOverridesFor, resolveTabProvider } from './utils/providerTabSessions';
import React, {
	useState,
	useEffect,
	useRef,
	useMemo,
	useCallback,
	lazy,
	Suspense,
	type ReactNode,
} from 'react';
import { useFocusAfterRender, useFocusOnClose } from './hooks/utils/useFocusAfterRender';
import { isWebDesktop } from './utils/runtimeContext';
import { useDrawerSwipes } from './hooks/ui/useDrawerSwipes';
import { useSidePanelFit } from './hooks/ui/useSidePanelFit';
import { useEventListener } from './hooks/utils/useEventListener';
import { assembleSlashCommandCompletions } from './slashCommands';
import { AppModals } from './components/AppModals';
import { AppStandaloneModals } from './components/AppStandaloneModals';
import { AppShell } from './components/AppShell';
import { initializeRendererPrompts } from './services/promptInit';
import { leaveAllSketchRooms } from './services/sketchSharing';
import { canUseSketchBook } from './utils/sketchBookAvailability';
import {
	useWizard,
	type SerializableWizardState,
	type WizardStep,
} from './components/Wizard/WizardContext';
import type { MainPanelHandle } from './components/MainPanel';
import type { RightPanelHandle } from './components/RightPanel';

// Lazy-loaded components for performance (rarely-used heavy views)
const LogViewer = lazy(() =>
	import('./components/LogViewer').then((m) => ({ default: m.LogViewer }))
);

import { captureException } from './utils/sentry';

// SymphonyContributionData type moved to useSymphonyContribution hook

// Group Chat Components (lazy-loaded: only needed when a group chat is active)
const GroupChatPanel = lazy(() =>
	import('./components/GroupChatPanel').then((m) => ({ default: m.GroupChatPanel }))
);
import {
	canModeratorReadImages,
	flashModeratorCannotReadImages,
} from './components/ChatComposer/capabilities';
const GroupChatRightPanel = lazy(() =>
	import('./components/GroupChatRightPanel').then((m) => ({ default: m.GroupChatRightPanel }))
);

// Import custom hooks
import { useBatchHandlers } from './hooks/batch/useBatchHandlers';
import { useBatchedSessionUpdates } from './hooks/session/useBatchedSessionUpdates';
import { useSettingsLifecycle } from './hooks/settings/useSettings';
import { useDebouncedPersistence } from './hooks/utils/useDebouncedPersistence';
import { useActivityTracker } from './hooks/session/useActivityTracker';
import { useWindowScopedActiveSession } from './hooks/session/useWindowScopedActiveSession';
import { useWindowState } from './hooks/ui/useWindowState';
import { useHandsOnTimeTracker } from './hooks/session/useHandsOnTimeTracker';
import { useNavigationHistory } from './hooks/session/useNavigationHistory';
import { useSessionNavigation } from './hooks/session/useSessionNavigation';
import { useGroupManagement } from './hooks/session/useGroupManagement';
import { useInputHandlers } from './hooks/input/useInputHandlers';
import { useKeyboardShortcutHelpers } from './hooks/keyboard/useKeyboardShortcutHelpers';
import { useKeyboardNavigation } from './hooks/keyboard/useKeyboardNavigation';
import { useMainKeyboardHandler } from './hooks/keyboard/useMainKeyboardHandler';
import { useTilingShortcuts } from './hooks/keyboard/useTilingShortcuts';
import { useTextEditorUndo } from './hooks/keyboard/useTextEditorUndo';
import { useAppMenuBridge } from './hooks/keyboard/useAppMenuBridge';
import { useAgentSessionManagement } from './hooks/agent/useAgentSessionManagement';
import { useAgentExecution } from './hooks/agent/useAgentExecution';
import { useAgentCapabilities } from './hooks/agent/useAgentCapabilities';
import { useMergeTransferHandlers } from './hooks/agent/useMergeTransferHandlers';
import { useForkConversation } from './hooks/agent/useForkConversation';
import { useSummarizeAndContinue } from './hooks/agent/useSummarizeAndContinue';
import { useFileTreeManagement } from './hooks/git/useFileTreeManagement';
import { useFileExplorerEffects } from './hooks/git/useFileExplorerEffects';
import { useRemoteIntegration } from './hooks/remote/useRemoteIntegration';
import { useRemoteHandlers } from './hooks/remote/useRemoteHandlers';
import { useWebBroadcasting } from './hooks/remote/useWebBroadcasting';
import { useCliActivityMonitoring } from './hooks/remote/useCliActivityMonitoring';
import { useMobileLandscape } from './hooks/remote/useMobileLandscape';
import { useAppRemoteEventListeners } from './hooks/remote/useAppRemoteEventListeners';
import { useViewportBreakpoint } from './hooks/ui/useViewportBreakpoint';
import { useKeyboardVisibility } from './hooks/utils/useKeyboardVisibility';
import { useThemeStyles } from './hooks/ui/useThemeStyles';
import { useAppHandlers } from './hooks/ui/useAppHandlers';
import { useAutoRunHandlers } from './hooks/batch/useAutoRunHandlers';
import { useTabHandlers } from './hooks/tabs/useTabHandlers';
import { useTerminalTabHandlers } from './hooks/tabs/internal/useTerminalTabHandlers';
import { useSnoozeScheduler } from './hooks/tabs/useSnoozeScheduler';
import { useGroupChatHandlers } from './hooks/groupChat/useGroupChatHandlers';
import { useGroupChatHistory } from './hooks/groupChat/useGroupChatHistory';
import { useModalHandlers } from './hooks/modal/useModalHandlers';
import { useWorktreeHandlers } from './hooks/worktree/useWorktreeHandlers';
import { useSessionRestoration } from './hooks/session/useSessionRestoration';
import { useAppInitialization } from './hooks/ui/useAppInitialization';
import { useSessionLifecycle } from './hooks/session/useSessionLifecycle';
import { useSessionCrud } from './hooks/session/useSessionCrud';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from './stores/ompWorkbenchStore';
import { getHarnessWorkbenchCapabilities, type OmpSlashCommand } from '../shared/ompWorkbench';

const EMPTY_WORKBENCH_COMMANDS: OmpSlashCommand[] = [];
import { useWizardHandlers } from './hooks/wizard/useWizardHandlers';
import { useInterruptHandler } from './hooks/agent/useInterruptHandler';
import { useTourActions } from './hooks/ui/useTourActions';
import { useIdleNotification } from './hooks/ui/useIdleNotification';
import { useRestartWhenIdle } from './hooks/ui/useRestartWhenIdle';
import { useAutoInstallUpdates } from './hooks/ui/useAutoInstallUpdates';
import { useQueueHandlers } from './hooks/agent/useQueueHandlers';
import { useQueueProcessing } from './hooks/agent/useQueueProcessing';
import { useTabExportHandlers } from './hooks/tabs/useTabExportHandlers';
import { useAutoRunAchievements } from './hooks/batch/useAutoRunAchievements';
import { useAutoRunDocumentLoader } from './hooks/batch/useAutoRunDocumentLoader';
import { usePromptComposerHandlers } from './hooks/modal/usePromptComposerHandlers';
import { useQuickActionsHandlers } from './hooks/modal/useQuickActionsHandlers';
import { useCycleSession } from './hooks/session/useCycleSession';
import { useInputMode } from './hooks/input/useInputMode';
import { useLiveMode } from './hooks/remote/useLiveMode';
import { useSessionSwitchCallbacks } from './hooks/session/useSessionSwitchCallbacks';
import { useStudioLayout } from './hooks/ui/useStudioLayout';
import { SidebarNavSync } from './hooks/session/SidebarNavSync';
import { usePluginFocusRequestListener } from './hooks/session/usePluginFocusRequestListener';
import { useSidebarNavStore } from './stores/sidebarNavStore';
import { registerGoToUnread, type UnreadJump } from './services/unreadNavigation';
import { registerCycleAgent } from './services/interfaceNavigation';
import { useChatFileDropZone } from './hooks/ui/useChatFileDropZone';
import { useMainPanelProps, useSessionListProps, useRightPanelProps } from './hooks/props';
import { useAgentListeners } from './hooks/agent/useAgentListeners';
import { useSshReachability } from './hooks/remote/useSshReachability';
import { useTokenProxyDefaultSync } from './hooks/localModels/useTokenProxyDefaultSync';
import { useAutoDriveFilterSync } from './hooks/agent/useAutoDriveFilterSync';
import { installFeedbackLiveStateHook } from './services/feedbackLiveState';
import { installAutoRunSnapshotResponder } from './services/debugPackage';
import { installFeedbackDraftRestartResponder } from './services/autoUpdate';
import { useSessionRecovery } from './hooks/agent/useSessionRecovery';
import { useAutoResumeCoordinator } from './hooks/agent/useAutoResumeCoordinator';
import { useAutoRunRestartResume } from './hooks/batch/useAutoRunRestartResume';
import { useGroupChatAutoRunTrigger } from './hooks/groupChat/useGroupChatAutoRunTrigger';
import { useCapabilitiesPriming } from './hooks/agent/useCapabilitiesPriming';
import { useSymphonyContribution } from './hooks/symphony/useSymphonyContribution';
import { useCueAutoDiscovery } from './hooks/useCueAutoDiscovery';
import { usePromptLinksRendererReady } from './hooks/session/usePromptLinksRendererReady';
import { useCueVisibilityWiring } from './hooks/cue/useCueVisibilityWiring';
import { useCueBundleAgentSync } from './hooks/cue/useCueBundleAgentSync';
import { useCuePolicyNotifications } from './hooks/cue/useCuePolicyNotifications';

// Import contexts
import { useLayerStack } from './contexts/LayerStackContext';
import { notifyToast } from './stores/notificationStore';
import { notifyCenterFlash } from './stores/centerFlashStore';
import { toggleChatRawTextMode } from './services/chatRawTextMode';
import { useComposerInputStore } from './stores/composerInputStore';
import {
	modalCloser,
	modalOpener,
	modalSetter,
	selectModalData,
	selectModalOpen,
	useModalStore,
	type GitDiffTarget,
	type ModalId,
	type RenameTabModalData,
} from './stores/modalStore';
import { GitStatusProvider } from './contexts/GitStatusContext';
import {
	WindowProvider,
	useIsLifecycleOwner,
	useWindowContextOptional,
} from './contexts/WindowContext';
import { GitShortcutActionsBridge } from './components/GitShortcutActionsBridge';
import { InputProvider, useInputContext } from './contexts/InputContext';
import {
	useGroupChatStore,
	isGroupChatVisibleInWindow,
	selectActiveGroupChatStagedImages,
} from './stores/groupChatStore';
import { useBatchStore } from './stores/batchStore';
import { registerAutoRunLauncher, registerBatchResumer } from './services/batchResumer';
import { registerSessionResumer } from './services/sessionResumer';
import { registerMaestroBuiltinCommandHandlers } from './services/maestroBuiltinCommands';
import {
	registerBatchedOutputFlush,
	registerSessionPersistenceFlush,
} from './services/sessionPersistenceFlush';
import {
	mergeQueuedItemIntoAbove,
	removeQueuedItem,
	reorderQueuedItems,
	toggleQueuedItemPaused,
} from './services/queuedPrompt';
import {
	CODEX_FOLLOWUP_EVENT,
	resolveCodexFollowup,
	type CodexFollowupRequest,
} from './services/codexFollowup';
import { openTerminalForCommand } from './services/terminalSpawn';
import {
	CODE_FENCE_COMMAND_EVENT,
	type CodeFenceCommandRequest,
} from './services/codeFenceCommand';
import { dispatchShellCommand } from './services/shellCommand';
// All session state is read directly from useSessionStore in MaestroConsoleInner.
import {
	useSessionStore,
	selectActiveSession,
	getActiveSession,
	updateSessionWith,
	updateAiTab,
	updateBrowserTab,
} from './stores/sessionStore';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import { shallow } from 'zustand/shallow';
import {
	gitPollSessionEquality,
	projectRootSessionEquality,
	activeSessionChromeEquality,
} from './stores/sessionEquality';
import { usePianolaAgent } from './hooks/session/usePianolaAgent';
import { openPianola } from './services/pianolaNavigation';
// useAgentStore moved to useQueueProcessing hook
import { InlineWizardProvider, useInlineWizardContext } from './contexts/InlineWizardContext';
import { useQuitWhenIdle } from './hooks/useQuitWhenIdle';
import { useQuickChatEngine } from './hooks/useQuickChatEngine';
import { usePluginCommandBridge } from './hooks/usePluginCommandBridge';
import { usePluginKeybindings } from './hooks/usePluginKeybindings';
import { PluginModalPanelMount } from './components/plugins/PluginModalPanelMount';

// Import services
// gitService - now used in useModalHandlers (Tier 3C)

// Import types and constants
// Note: GroupChat, GroupChatState are imported from types (re-exported from shared)
import type {
	AutoRunStats,
	KeyboardMasteryStats,
	RightPanelTab,
	Session,
	SettingsTab,
	QueuedItem,
	CustomAICommand,
	QueuedItemEditPatch,
	UnifiedTabRef,
} from './types';
import { useResolvedTheme } from './hooks/ui/useResolvedTheme';
import { getActiveOutputSearchKey } from './utils/outputSearch';
import { saveQueuedItemEdit } from './services/queuedPrompt';
import { isAttachedToHost, openNewAgentOnHost } from './services/attachedHost';
import { getContextColor } from './utils/theme';
import { computeGroupChatCosts } from '../shared/groupChatActivity';
// safeClipboardWrite moved to AppStandaloneModals (GistPublishModal handler)
// Tiling-aware Cmd+Shift+T: restores a pane back into its tiled group when the
// closed tab was tiled, else falls back to the plain standalone-strip restore.
import {
	collectLeafTabRefs,
	reopenClosedTabWithTiling as reopenUnifiedClosedTab,
	resolveActiveTabRef,
} from './utils/panelLayout';
import {
	createTab,
	closeTab,
	getActiveTab,
	navigateToNextTab,
	navigateToPrevTab,
	navigateToTabByIndex,
	navigateToLastTab,
	navigateToUnifiedTabByIndex,
	navigateToLastUnifiedTab,
	navigateToNextUnifiedTab,
	navigateToPrevUnifiedTab,
	navigateToClosestTerminalTab,
	hasActiveWizard,
	isSoleAiTabReplacement,
	findUnreadSessionInDirection,
	type UnreadNavDirection,
} from './utils/tabHelpers';
import {
	getForceSendEligibility,
	getSteerEligibility,
	type ForceSendEligibility,
	type SteerEligibility,
} from './utils/executionQueue';
// validateNewSession moved to useSymphonyContribution, useSessionCrud hooks
// formatLogsForClipboard moved to useTabExportHandlers hook
// getSlashCommandDescription moved to useWizardHandlers
import { useUIStore } from './stores/uiStore';
import {
	useSettingsStore,
	selectIsLeaderboardRegistered,
	type SettingsStore,
} from './stores/settingsStore';
import { filterLiveAgents } from '../shared/agentVisibility';
import { withBuiltInCommandLevels } from '../shared/customCommandLevels';
import { useTabStore } from './stores/tabStore';
import { useFileExplorerStore } from './stores/fileExplorerStore';
import { usePeerMirrorBridge } from './hooks/federation/usePeerMirrorBridge';
import { useLiftedAgentSettingsSync } from './hooks/federation/useLiftedAgentSettingsSync';
import { showComeHomeNotice, useComeHome } from './hooks/federation/useComeHome';

function toBuiltInCommands(
	prefix: string,
	commands: ReadonlyArray<{ id: string; command: string; description: string; prompt: string }>
): CustomAICommand[] {
	return commands.map((cmd) =>
		withBuiltInCommandLevels({
			id: `${prefix}-${cmd.id}`,
			command: cmd.command,
			description: cmd.description,
			prompt: cmd.prompt,
			isBuiltIn: true,
		})
	);
}

const EMPTY_STRING_ARRAY: string[] = [];
const RENAME_TAB_DEFAULT: RenameTabModalData = { tabId: '', initialName: '' };
const EMPTY_KEYBOARD_MASTERY_STATS: KeyboardMasteryStats = {
	usedShortcuts: EMPTY_STRING_ARRAY,
	currentLevel: 0,
	lastLevelUpTimestamp: 0,
	lastAcknowledgedLevel: 0,
};
const EMPTY_AUTO_RUN_STATS: AutoRunStats = {
	cumulativeTimeMs: 0,
	cueTimeMs: 0,
	longestRunMs: 0,
	longestRunTimestamp: 0,
	totalRuns: 0,
	currentBadgeLevel: 0,
	lastBadgeUnlockLevel: 0,
	lastAcknowledgedBadgeLevel: 0,
	badgeHistory: [],
};

/**
 * Narrow slice of settingsStore that MaestroConsoleInner directly consumes.
 * Excludes high-frequency or unrelated settings (totalActiveTimeMs,
 * keyboardMasteryStats, autoRunStats, usageStats, modalSizes, textareaHeights,
 * leftSidebarWidth, typography, notifications, etc.) so those mutations do not
 * re-render the console root.
 */
const selectAppSettings = (s: SettingsStore) => ({
	settingsLoaded: s.settingsLoaded,
	webInterfaceAutoStart: s.webInterfaceAutoStart,
	conductorProfile: s.conductorProfile,
	enterToSendAI: s.enterToSendAI,
	enterToSendAIExpanded: s.enterToSendAIExpanded,
	defaultSaveToHistory: s.defaultSaveToHistory,
	defaultShowThinking: s.defaultShowThinking,
	markdownEditMode: s.markdownEditMode,
	chatRawTextMode: s.chatRawTextMode,
	maxOutputLines: s.maxOutputLines,
	enableBetaUpdates: s.enableBetaUpdates,
	shortcuts: s.shortcuts,
	tabShortcuts: s.tabShortcuts,
	customAICommands: s.customAICommands,
	leaderboardRegistration: s.leaderboardRegistration,
	contextManagementSettings: s.contextManagementSettings,
	colorBlindMode: s.colorBlindMode,
	themeGloss: s.themeGloss,
	defaultStatsTimeRange: s.defaultStatsTimeRange,
	documentGraphShowExternalLinks: s.documentGraphShowExternalLinks,
	documentGraphConfirmClose: s.documentGraphConfirmClose,
	documentGraphMaxNodes: s.documentGraphMaxNodes,
	documentGraphPreviewCharLimit: s.documentGraphPreviewCharLimit,
	documentGraphLayoutType: s.documentGraphLayoutType,
	fileTabAutoRefreshEnabled: s.fileTabAutoRefreshEnabled,
	useNativeTitleBar: s.useNativeTitleBar,
	encoreFeatures: s.encoreFeatures,
	sshRemoteIgnorePatterns: s.sshRemoteIgnorePatterns,
	sshRemoteHonorGitignore: s.sshRemoteHonorGitignore,
	localIgnorePatterns: s.localIgnorePatterns,
	localHonorGitignore: s.localHonorGitignore,
	fileExplorerMaxDepth: s.fileExplorerMaxDepth,
	fileExplorerMaxEntries: s.fileExplorerMaxEntries,
	sshReduceEntryCapEnabled: s.sshReduceEntryCapEnabled,
	sshReduceEntryCapFraction: s.sshReduceEntryCapFraction,
	forcedParallelExecution: s.forcedParallelExecution,
});

const setSettingsModalOpen = (open: boolean) => {
	const store = useModalStore.getState();
	if (open) store.openModal('settings', { tab: undefined });
	else store.closeModal('settings');
};
const setSettingsTab = (tab: SettingsTab) =>
	useModalStore.getState().updateModalData('settings', { tab });
const setQuickActionOpen = (open: boolean, mode?: 'main' | 'move-to-group' | 'agents') => {
	const store = useModalStore.getState();
	if (open) store.openModal('quickAction', { initialMode: mode ?? 'main' });
	else store.closeModal('quickAction');
};
const setQuickActionInitialMode = (initialMode: 'main' | 'move-to-group' | 'agents') =>
	useModalStore.getState().updateModalData('quickAction', { initialMode });
const setEditAgentSession = (session: Session | null) => {
	const store = useModalStore.getState();
	if (session) store.openModal('editAgent', { session });
	else store.closeModal('editAgent');
};
const setConfirmModalMessage = (message: string) =>
	useModalStore.getState().updateModalData('confirm', { message });
const setConfirmModalOnConfirm = (onConfirm: (() => void) | null) => {
	if (onConfirm) useModalStore.getState().updateModalData('confirm', { onConfirm });
};
const setRenameInstanceValue = (value: string) => {
	const store = useModalStore.getState();
	if (store.getData('renameInstance')) store.updateModalData('renameInstance', { value });
	else store.openModal('renameInstance', { sessionId: '', value });
};
const setRenameTabId = (tabId: string | null) => {
	if (!tabId) return;
	const store = useModalStore.getState();
	const current = store.getData('renameTab');
	store.openModal('renameTab', { tabId, initialName: current?.initialName ?? '' });
};
const setRenameTabInitialName = (initialName: string) => {
	const store = useModalStore.getState();
	if (store.getData('renameTab')) store.updateModalData('renameTab', { initialName });
	else store.openModal('renameTab', { ...RENAME_TAB_DEFAULT, initialName });
};
const setRenameTabModalOpen = (open: boolean) => {
	const store = useModalStore.getState();
	if (!open) store.closeModal('renameTab');
	else store.openModal('renameTab', store.getData('renameTab') ?? RENAME_TAB_DEFAULT);
};
const patchRenameGroup = (
	patch: Partial<{ value: string; emoji: string; icon?: string; color?: string }>
) => {
	const store = useModalStore.getState();
	if (store.getData('renameGroup')) store.updateModalData('renameGroup', patch);
	else store.openModal('renameGroup', { groupId: '', value: '', emoji: '📂', ...patch });
};
const setRenameGroupValue = (value: string) => patchRenameGroup({ value });
const setRenameGroupEmoji = (emoji: string) => patchRenameGroup({ emoji });
const setRenameGroupIcon = (icon: string | undefined) => patchRenameGroup({ icon });
const setRenameGroupColor = (color: string | undefined) => patchRenameGroup({ color });
const setAgentSessionsOpen = (open: boolean) => {
	const store = useModalStore.getState();
	if (open) store.openModal('agentSessions', { activeAgentSessionId: null });
	else store.closeModal('agentSessions');
};
const setActiveAgentSessionId = (activeAgentSessionId: string | null) =>
	useModalStore.getState().updateModalData('agentSessions', { activeAgentSessionId });
const setGitDiffPreview = (diff: string | null, target?: GitDiffTarget) => {
	const store = useModalStore.getState();
	if (diff) store.openModal('gitDiff', { diff, ...target });
	else store.closeModal('gitDiff');
};

/** Coordinates the desktop workspace, shared listeners, and app-level surfaces. */
function MaestroConsoleInner() {
	// --- LAYER STACK (for blocking shortcuts when modals are open) ---
	const { hasOpenLayers, hasOpenModal } = useLayerStack();

	// --- MODAL STATE (granular subscriptions from modalStore) ---
	const settingsModalOpen = useModalStore(selectModalOpen('settings'));
	const newInstanceModalOpen = useModalStore(selectModalOpen('newInstance'));
	const newInstanceData = useModalStore(selectModalData('newInstance'));
	const editAgentSession = useModalStore(selectModalData('editAgent'))?.session ?? null;
	const shortcutsHelpOpen = useModalStore(selectModalOpen('shortcutsHelp'));
	const quickActionOpen = useModalStore(selectModalOpen('quickAction'));
	const quickActionInitialMode =
		useModalStore(selectModalData('quickAction'))?.initialMode ?? 'main';
	const lightboxData = useModalStore(selectModalData('lightbox'));
	const lightboxImage = lightboxData?.image ?? null;
	const lightboxImages = lightboxData?.images ?? EMPTY_STRING_ARRAY;
	const lightboxAllowDelete = lightboxData?.allowDelete ?? false;
	const aboutModalOpen = useModalStore(selectModalOpen('about'));
	const feedbackModalOpen = useModalStore(selectModalOpen('feedback'));
	const logViewerOpen = useModalStore(selectModalOpen('logViewer'));
	const processMonitorOpen = useModalStore(selectModalOpen('processMonitor'));
	const confirmModalOpen = useModalStore(selectModalOpen('confirm'));
	const confirmData = useModalStore(selectModalData('confirm'));
	const renameInstanceModalOpen = useModalStore(selectModalOpen('renameInstance'));
	const renameInstanceData = useModalStore(selectModalData('renameInstance'));
	const renameTabData = useModalStore(selectModalData('renameTab'));
	const renameGroupModalOpen = useModalStore(selectModalOpen('renameGroup'));
	const renameGroupData = useModalStore(selectModalData('renameGroup'));
	const agentSessionsOpen = useModalStore(selectModalOpen('agentSessions'));
	const activeAgentSessionId =
		useModalStore(selectModalData('agentSessions'))?.activeAgentSessionId ?? null;
	const memoryViewerOpen = useModalStore(selectModalOpen('memoryViewer'));
	const createWorktreeSession = useModalStore(selectModalData('createWorktree'))?.session ?? null;
	const createPRData = useModalStore(selectModalData('createPR'));
	const deleteWorktreeSession = useModalStore(selectModalData('deleteWorktree'))?.session ?? null;
	const showDeleteGroupChatModal =
		useModalStore(selectModalData('deleteGroupChat'))?.groupChatId ?? null;
	const showRenameGroupChatModal =
		useModalStore(selectModalData('renameGroupChat'))?.groupChatId ?? null;
	const showEditGroupChatModal =
		useModalStore(selectModalData('editGroupChat'))?.groupChatId ?? null;
	const gitDiffPreview = useModalStore(selectModalData('gitDiff'))?.diff ?? null;
	const gitLogOpen = useModalStore(selectModalOpen('gitLog'));

	// --- MOBILE LANDSCAPE MODE (reading-only view) ---
	const isMobileLandscape = useMobileLandscape();

	// --- RESPONSIVE BREAKPOINT (drives drawer-mode sidebars on narrow viewports) ---
	const {
		isNarrow: isNarrowViewport,
		isRightDrawer: isMdDownViewport,
		isPhone: isPhoneViewport,
	} = useViewportBreakpoint();
	// Auto-collapse / mutual-exclusion effects live further down, after
	// leftSidebarOpen / rightPanelOpen are pulled from the UI store.

	// --- VIRTUAL KEYBOARD (lift the bottom input above the on-screen keyboard) ---
	// Only the web-desktop bundle runs on phones/tablets with a virtual keyboard;
	// the Electron desktop app never sees a keyboard offset (Visual Viewport stays
	// full height), so `--keyboard-offset` resolves to 0px there and is a no-op.
	const { keyboardOffset, isKeyboardVisible } = useKeyboardVisibility();
	const keyboardShellOffset = isWebDesktop() && isKeyboardVisible ? keyboardOffset : 0;

	// --- NAVIGATION HISTORY (back/forward through sessions and tabs) ---
	const { pushNavigation, navigateBack, navigateForward } = useNavigationHistory();

	// --- WIZARD (onboarding wizard for new users) ---
	const {
		state: wizardState,
		openWizard: _baseOpenWizardModal,
		restoreState: restoreWizardState,
		resetWizard: resetWizardState,
		loadResumeState: _loadResumeState,
		clearResumeState,
		completeWizard,
		closeWizard: _closeWizardModal,
		goToStep: wizardGoToStep,
	} = useWizard();

	// Wrapper for openWizard that checks for resume state
	const openWizardModal = useCallback(async () => {
		// The wizard makes an agent of this window's own; beside a headless host they are the host's.
		if (isAttachedToHost()) {
			openNewAgentOnHost();
			return;
		}
		try {
			const saved = await window.maestro.settings.get('wizardResumeState');
			// Validate saved state has a resumable step before casting
			// These are the steps where we can resume the wizard (not agent-selection)
			const resumableSteps: WizardStep[] = [
				'directory-selection',
				'conversation',
				'preparing-plan',
				'phase-review',
			];
			if (
				saved &&
				typeof saved === 'object' &&
				'currentStep' in saved &&
				typeof saved.currentStep === 'string' &&
				resumableSteps.includes(saved.currentStep as WizardStep)
			) {
				useModalStore
					.getState()
					.openModal('wizardResume', { state: saved as SerializableWizardState });
				return;
			}
		} catch (e) {
			captureException(e, { extra: { context: 'openWizardModal', setting: 'wizardResumeState' } });
			console.error('[App] Failed to check wizard resume state:', e);
		}
		_baseOpenWizardModal();
	}, [_baseOpenWizardModal]);
	// --- SETTINGS (lifecycle effects + granular store selectors) ---
	useSettingsLifecycle();
	const appSettings = useStoreWithEqualityFn(useSettingsStore, selectAppSettings, shallow);
	const isLeaderboardRegistered = useSettingsStore(selectIsLeaderboardRegistered);
	// Modal-gated subscriptions for hot-mutating settings (30s totalActiveTimeMs
	// ticks, per-shortcut keyboardMasteryStats, autoRun/usage stats, panel resize,
	// log viewer filters): 0 root re-renders while their consumer surfaces are closed.
	const usageDashboardOpen = useModalStore(selectModalOpen('usageDashboard'));
	const standingOvationOpen = useModalStore(selectModalOpen('standingOvation'));
	const leaderboardModalOpen = useModalStore(selectModalOpen('leaderboard'));
	const hasActiveGroupChat = useGroupChatStore((s) => s.activeGroupChatId !== null);
	const totalActiveTimeMs = useSettingsStore((s) =>
		aboutModalOpen || usageDashboardOpen ? s.totalActiveTimeMs : 0
	);
	const keyboardMasteryStats = useSettingsStore((s) =>
		shortcutsHelpOpen || leaderboardModalOpen
			? s.keyboardMasteryStats
			: EMPTY_KEYBOARD_MASTERY_STATS
	);
	const usageStats = useSettingsStore((s) =>
		aboutModalOpen || usageDashboardOpen ? s.usageStats : null
	);
	const autoRunStats = useSettingsStore((s) =>
		aboutModalOpen || usageDashboardOpen || standingOvationOpen || leaderboardModalOpen
			? s.autoRunStats
			: EMPTY_AUTO_RUN_STATS
	);
	const rightPanelWidth = useSettingsStore((s) => (hasActiveGroupChat ? s.rightPanelWidth : 384));
	const logLevel = useSettingsStore((s) => (logViewerOpen ? s.logLevel : 'info'));
	const logViewerSelectedLevels = useSettingsStore((s) =>
		logViewerOpen ? s.logViewerSelectedLevels : EMPTY_STRING_ARRAY
	);
	const {
		setEnterToSendAI,
		setRightPanelWidth,
		setMarkdownEditMode,
		setChatRawTextMode,
		setLogViewerSelectedLevels,
		setEnableBetaUpdates,
		addTotalActiveTimeMs,
		setTourCompleted,
		recordWizardStart,
		recordWizardComplete,
		recordWizardAbandon,
		recordWizardResume,
		recordTourStart,
		recordTourComplete,
		recordTourSkip,
		recordShortcutUsage,
		setSuppressWindowsWarning,
		setDocumentGraphShowExternalLinks,
		setDocumentGraphPreviewCharLimit,
		setDocumentGraphLayoutType,
	} = useMemo(() => useSettingsStore.getState(), []);
	const {
		conductorProfile,
		enterToSendAI,
		enterToSendAIExpanded,
		defaultSaveToHistory,
		defaultShowThinking,
		markdownEditMode,
		chatRawTextMode,
		maxOutputLines,
		enableBetaUpdates,
		shortcuts,
		tabShortcuts,
		customAICommands,
		leaderboardRegistration,
		contextManagementSettings,
		colorBlindMode,
		themeGloss,
		defaultStatsTimeRange,
		documentGraphShowExternalLinks,
		documentGraphConfirmClose,
		documentGraphMaxNodes,
		documentGraphPreviewCharLimit,
		documentGraphLayoutType,
		fileTabAutoRefreshEnabled,
		useNativeTitleBar,
		encoreFeatures,
	} = appSettings;

	// Reset modal-open flags when their Encore Feature toggle is disabled
	useEffect(() => {
		const { closeModal } = useModalStore.getState();
		const gatedModals: Array<[boolean | undefined, ModalId[]]> = [
			[encoreFeatures.symphony, ['symphony']],
			[encoreFeatures.usageStats, ['usageDashboard']],
			[encoreFeatures.maestroCue, ['cueModal', 'cueYamlEditor']],
			// The AgentRun Dashboard is Pianola's ledger view: its cancel / retry /
			// merge actions are refused by main without this flag.
			[encoreFeatures.pianola, ['agentRunDashboard']],
			[encoreFeatures.directorNotes, ['directorNotes']],
			[encoreFeatures.computerHistory, ['computerHistory']],
			[encoreFeatures.concerto, ['concertoStage']],
		];
		for (const [enabled, ids] of gatedModals) {
			if (!enabled) ids.forEach(closeModal);
		}
	}, [
		encoreFeatures.symphony,
		encoreFeatures.usageStats,
		encoreFeatures.maestroCue,
		encoreFeatures.pianola,
		encoreFeatures.directorNotes,
		encoreFeatures.computerHistory,
		encoreFeatures.concerto,
	]);

	// Switched off, Sketch Book holds no room socket and its bot goes offline. The
	// open tabs stay; `SketchTabView` shows a notice in place of the canvas.
	const sketchBookAvailable = canUseSketchBook(encoreFeatures);
	useEffect(() => {
		if (!sketchBookAvailable) leaveAllSketchRooms();
	}, [sketchBookAvailable]);

	useEffect(() => {
		if (!encoreFeatures.crew) useModalStore.getState().closeModal('crewHq');
	}, [encoreFeatures.crew]);

	useEffect(() => {
		if (!encoreFeatures.ompWorkbench) {
			useOmpWorkbenchStore.getState().clearAll();
			return;
		}
		const store = useOmpWorkbenchStore.getState();
		void store.hydrate();
		const unsubscribe = window.maestro?.ompWorkbench?.onEvent((event) => {
			useOmpWorkbenchStore.getState().applyEvent(event);
		});
		return () => {
			unsubscribe?.();
		};
	}, [encoreFeatures.ompWorkbench]);

	// --- KEYBOARD SHORTCUT HELPERS ---
	const { isShortcut, isTabShortcut, isPaneShortcut } = useKeyboardShortcutHelpers({
		shortcuts,
		tabShortcuts,
	});

	// --- SESSION STATE (migrated from useSession() to direct useSessionStore selectors) ---
	// Reactive values - each selector triggers re-render only when its specific value changes
	// PERF: Do NOT subscribe to the full `sessions` array here. Streaming log/token
	// updates would re-render the entire console shell. Event-time readers use
	// sessionsRef / getState(); paint leaves self-source with narrow selectors.
	// Left Bar sort/nav/starred live in sidebarNavStore (SidebarNavSync host).
	// Live agents only: a dormant Pianola (flag off) does not count, so the
	// empty state still shows when it is the only stored agent.
	const pianolaEnabled = encoreFeatures.pianola;
	const hasSessions = useSessionStore((s) =>
		s.sessions.some((ses) => pianolaEnabled || !ses.isPianola)
	);
	const hasNoAgents = !hasSessions;
	const groups = useSessionStore((s) => s.groups);
	const activeSessionId = useSessionStore((s) => s.activeSessionId);
	// Whether the initial agent list has finished loading. On desktop the splash
	// covers startup until this flips true; on Web Desktop (no splash) we use it
	// to show a loading spinner instead of flashing the empty "create your first
	// agent" state while sessions stream in over the WebSocket bridge.
	const sessionsLoaded = useSessionStore((s) => s.sessionsLoaded);
	// PERF: Chrome equality ignores logs/tokens/contextUsage. Streaming must not
	// re-render MaestroConsoleInner. MainPanel self-sources the full Session for
	// live chat; App keeps this slice only for shell chrome / prop assembly.
	const activeSession = useStoreWithEqualityFn(
		useSessionStore,
		selectActiveSession,
		activeSessionChromeEquality
	);

	// Actions - stable references from store, never trigger re-renders
	const {
		setSessions,
		setGroups,
		setActiveSessionId: storeSetActiveSessionId,
		setRemovedWorktreePaths,
	} = useMemo(() => useSessionStore.getState(), []);

	// batchedUpdater - React hook for timer lifecycle (reads store directly)
	const batchedUpdater = useBatchedSessionUpdates();
	const batchedUpdaterRef = useRef(batchedUpdater);
	batchedUpdaterRef.current = batchedUpdater;
	// A transcript read answered for another machine lands the batched output first (R29).
	useEffect(() => {
		registerBatchedOutputFlush(() => batchedUpdaterRef.current.flushNow());
		return () => registerBatchedOutputFlush(null);
	}, []);

	// setActiveSessionId wrapper - flushes batched updates before switching
	const setActiveSessionIdFromContext = useCallback(
		(id: string) => {
			batchedUpdaterRef.current.flushNow();
			storeSetActiveSessionId(id);
		},
		[storeSetActiveSessionId]
	);

	// Ref-like getters - read current state from store without stale closures
	// Used by 106 callback sites that need current state (e.g., sessionsRef.current)
	const sessionsRef = useMemo(
		() => ({
			get current() {
				return useSessionStore.getState().sessions;
			},
		}),
		[]
	) as React.MutableRefObject<Session[]>;

	const activeSessionIdRef = useMemo(
		() => ({
			get current() {
				return useSessionStore.getState().activeSessionId;
			},
		}),
		[]
	) as React.MutableRefObject<string>;

	// initialLoadComplete - provided by useSessionRestoration hook

	// cyclePositionRef - Proxy bridges ref API to store number
	const cyclePositionRef = useMemo(() => {
		const ref = { current: useSessionStore.getState().cyclePosition };
		return new Proxy(ref, {
			set(_target, prop, value) {
				if (prop === 'current') {
					ref.current = value;
					useSessionStore.getState().setCyclePosition(value);
					return true;
				}
				return false;
			},
			get(target, prop) {
				if (prop === 'current') {
					return useSessionStore.getState().cyclePosition;
				}
				return (target as Record<string | symbol, unknown>)[prop];
			},
		});
	}, []) as React.MutableRefObject<number>;

	// --- UI LAYOUT STATE (from uiStore, replaces UILayoutContext) ---
	// State: individual selectors for granular re-render control
	const leftSidebarOpen = useUIStore((s) => s.leftSidebarOpen);
	const rightPanelOpen = useUIStore((s) => s.rightPanelOpen);

	// Auto-collapse sidebars on narrow/tablet viewports so MainPanel gets generous
	// width: left collapses below 768px (or phone landscape); right floats as an
	// overlay drawer below 1024px (xs, sm, md).
	useEffect(() => {
		if (isNarrowViewport || isPhoneViewport) {
			useUIStore.getState().setLeftSidebarOpen(false);
		}
	}, [isNarrowViewport, isPhoneViewport]);

	useEffect(() => {
		if (isMdDownViewport) {
			useUIStore.getState().setRightPanelOpen(false);
		}
	}, [isMdDownViewport]);

	// Mutual exclusion on narrow: opening one drawer closes the OTHER one.
	// Track previous values so we react to the transition that just opened a
	// drawer, not the steady state. The old "if both open, close right" version
	// was biased: opening the right while the left was already open would
	// immediately re-close the right.
	const prevLeftSidebarOpenRef = useRef(leftSidebarOpen);
	const prevRightPanelOpenRef = useRef(rightPanelOpen);
	useEffect(() => {
		const leftJustOpened = !prevLeftSidebarOpenRef.current && leftSidebarOpen;
		const rightJustOpened = !prevRightPanelOpenRef.current && rightPanelOpen;
		if (isNarrowViewport && leftJustOpened && rightPanelOpen) {
			useUIStore.getState().setRightPanelOpen(false);
		} else if (isNarrowViewport && rightJustOpened && leftSidebarOpen) {
			useUIStore.getState().setLeftSidebarOpen(false);
		}
		prevLeftSidebarOpenRef.current = leftSidebarOpen;
		prevRightPanelOpenRef.current = rightPanelOpen;
	}, [isNarrowViewport, leftSidebarOpen, rightPanelOpen]);

	// Where both panels are columns, both do not always fit beside the main
	// panel (see useSidePanelFit). A Right Bar drawer takes no room from the row.
	useSidePanelFit(isMdDownViewport);

	// Narrow viewports: picking an agent from the left drawer is a request to
	// LOOK at that agent, so the drawer gets out of the way - on a phone it
	// covers the whole screen, and a drawer that stayed put read as the tap
	// having done nothing. Keyed on the TRANSITION of activeSessionId, not its
	// steady state, so a drawer opened after a switch stays open.
	//
	// This is the net for anything that changes the active agent without going
	// through a row tap. The taps themselves call
	// `uiStore.closeLeftSidebarForNavigation()` directly, because activating the
	// row that is already active (an agent still selected behind an open group
	// chat, or a group chat, which never touches activeSessionId at all) moves no
	// id for this effect to see.
	const prevActiveSessionIdRef = useRef(activeSessionId);
	useEffect(() => {
		const changed = prevActiveSessionIdRef.current !== activeSessionId;
		prevActiveSessionIdRef.current = activeSessionId;
		if (changed && isNarrowViewport && leftSidebarOpen) {
			useUIStore.getState().setLeftSidebarOpen(false);
		}
	}, [activeSessionId, isNarrowViewport, leftSidebarOpen]);

	// The right drawer follows the same rule. Opening a file from the Files panel,
	// resuming a conversation from History, or anything else that activates a
	// tab is a request to look at that tab, and on a phone the drawer covers it -
	// a file tapped in the tree opened behind the panel and nothing on screen
	// changed. Keyed on the transition of the active tab (of any kind), so a
	// drawer opened after the switch stays open.
	//
	// This is the NET, not the primary. Two opens move none of these ids, so the
	// transition never fires for them: re-previewing the file that is already the
	// active tab, and any media file, which never becomes a tab at all. Both are
	// handled AT THE OPEN by `handleOpenFileTab`, which calls
	// `uiStore.closeRightPanelForNavigation()` - see its twin for the left
	// drawer. What is left here covers everything else that activates a tab from
	// inside the drawer (a conversation resumed from History, a queued item).
	const activeTabKey = [
		activeSession?.activeTabId,
		activeSession?.activeFileTabId,
		activeSession?.activeTerminalTabId,
		activeSession?.activeBrowserTabId,
	].join('|');
	const prevActiveTabKeyRef = useRef(activeTabKey);
	useEffect(() => {
		const changed = prevActiveTabKeyRef.current !== activeTabKey;
		prevActiveTabKeyRef.current = activeTabKey;
		if (changed && isNarrowViewport && rightPanelOpen) {
			useUIStore.getState().setRightPanelOpen(false);
		}
	}, [activeTabKey, isNarrowViewport, rightPanelOpen]);
	const activeRightTab = useUIStore((s) => s.activeRightTab);
	const activeFocus = useUIStore((s) => s.activeFocus);
	const bookmarksCollapsed = useUIStore((s) => s.bookmarksCollapsed);
	// groupChatsExpanded moved to useCycleSession hook
	const showUnreadOnly = useUIStore((s) => s.showUnreadOnly);
	const showUnreadAgentsOnly = useUIStore((s) => s.showUnreadAgentsOnly);
	const fileTreeFilter = useFileExplorerStore((s) => s.fileTreeFilter);
	const fileTreeFilterOpen = useFileExplorerStore((s) => s.fileTreeFilterOpen);
	const editingGroupId = useUIStore((s) => s.editingGroupId);
	const editingSessionId = useUIStore((s) => s.editingSessionId);
	const draggingSessionId = useUIStore((s) => s.draggingSessionId);
	// flashNotification, successFlashNotification - now self-sourced in AppStandaloneModals
	const selectedSidebarIndex = useUIStore((s) => s.selectedSidebarIndex);
	const sidebarExtraSelection = useUIStore((s) => s.sidebarExtraSelection);

	// Actions: stable closures created at store init, no hook overhead needed
	const {
		setLeftSidebarOpen,
		setRightPanelOpen,
		setActiveRightTab,
		setActiveFocus,
		setBookmarksCollapsed,
		setEditingGroupId,
		setDraggingSessionId,
		setFlashNotification,
		setSuccessFlashNotification,
		setSelectedSidebarIndex,
		setSidebarExtraSelection,
	} = useUIStore.getState();

	// --- DRAWER SWIPES (any touch screen on the web-desktop bundle) ---
	// Edge swipes open the Left Bar and Right Bar, a swipe on an open panel
	// closes it, at every width: see useDrawerSwipes for the rules. Opening the
	// Left Bar also un-hides it, or a swipe on a hidden bar would flip a flag
	// the screen never shows and disarm its own edge.
	const leftSidebarHidden = useUIStore((s) => s.leftSidebarHidden);
	const drawerSwipes = useDrawerSwipes({
		isNarrowViewport,
		leftOpen: leftSidebarOpen && !leftSidebarHidden,
		rightOpen: rightPanelOpen,
		openLeft: () => useUIStore.setState({ leftSidebarHidden: false, leftSidebarOpen: true }),
		closeLeft: () => setLeftSidebarOpen(false),
		openRight: () => setRightPanelOpen(true),
		closeRight: () => setRightPanelOpen(false),
		isBlocked: hasOpenModal,
	});

	const {
		setSelectedFileIndex: _setSelectedFileIndex,
		setFileTreeFilter: _setFileTreeFilter,
		setFileTreeFilterOpen,
	} = useFileExplorerStore.getState();

	// --- GROUP CHAT STATE (now in groupChatStore) ---

	// Reactive reads from groupChatStore (granular subscriptions)
	const groupChats = useGroupChatStore((s) => s.groupChats);
	const activeGroupChatId = useGroupChatStore((s) => s.activeGroupChatId);
	const activeGroupChat = useMemo(
		() => (activeGroupChatId ? groupChats.find((c) => c.id === activeGroupChatId) : undefined),
		[groupChats, activeGroupChatId]
	);
	const groupChatMessages = useGroupChatStore((s) => s.groupChatMessages);
	const groupChatState = useGroupChatStore((s) => s.groupChatState);
	const groupChatStagedImages = useGroupChatStore(selectActiveGroupChatStagedImages);
	const groupChatReadOnlyMode = useGroupChatStore((s) => s.groupChatReadOnlyMode);
	const groupChatQueues = useGroupChatStore((s) => s.groupChatQueues);
	const groupChatRightTab = useGroupChatStore((s) => s.groupChatRightTab);
	const groupChatParticipantColors = useGroupChatStore((s) => s.groupChatParticipantColors);
	const groupChatModeratorOnly = useGroupChatStore((s) => s.groupChatModeratorOnly);
	const moderatorUsage = useGroupChatStore((s) => s.moderatorUsage);
	const groupChatHistory = useGroupChatHistory(activeGroupChatId);
	const groupChatCosts = useMemo(
		() => computeGroupChatCosts(groupChatHistory.entries),
		[groupChatHistory.entries]
	);
	const participantStates = useGroupChatStore((s) => s.participantStates);
	const groupChatError = useGroupChatStore((s) => s.groupChatError);
	const groupChatInitiatorWindowId = useGroupChatStore((s) => s.initiatorWindowId);

	// The room's Prompt Composer stages into the SAME image list as the room
	// composer, so it has to obey the same moderator gate. `canModeratorReadImages`
	// is the one rule; the state lets a later capability load take effect.
	const activeGroupChatModeratorAgentId = activeGroupChat?.moderatorAgentId;
	const {
		capabilities: roomModeratorCapabilities,
		loading: roomModeratorCapabilitiesLoading,
		error: roomModeratorCapabilitiesError,
	} = useAgentCapabilities(activeGroupChatModeratorAgentId);
	const roomCanAttachImages = canModeratorReadImages(activeGroupChatModeratorAgentId, {
		loading: roomModeratorCapabilitiesLoading,
		error: roomModeratorCapabilitiesError,
		capabilities: roomModeratorCapabilities,
	});

	// Multi-window: which window initiated the active group chat. The panel renders
	// only there (gated below via isGroupChatVisibleInWindow). Optional context, so
	// the single-window app / web / isolation tests fall back to "show here".
	const windowCtx = useWindowContextOptional();
	const currentWindowId = windowCtx?.windowId ?? null;
	const isLifecycleOwner = useIsLifecycleOwner();

	// Stable actions from groupChatStore (non-reactive)
	const {
		setActiveGroupChatId,
		setGroupChatStagedImages,
		setGroupChatReadOnlyMode,
		setGroupChatRightTab,
		setGroupChatParticipantColors,
		setInitiatorWindowId,
		toggleGroupChatModeratorOnly,
	} = useGroupChatStore.getState();

	// Multi-window: stamp the initiating window on this window's group-chat store
	// when a chat opens, and clear it on close. Because each window has its own
	// store, the only window that sets activeGroupChatId is the one the user
	// opened the chat in, so initiatorWindowId records that window. The render
	// gate below then shows the panel only there, even though every window holds
	// the same groupChats list and a participant agent may live in another window.
	useEffect(() => {
		if (!activeGroupChatId) {
			if (groupChatInitiatorWindowId !== null) setInitiatorWindowId(null);
			return;
		}
		// Wait for window identity to hydrate (null windowId on the primary window
		// pre-hydrate); the gate treats a null initiatorWindowId as "show here".
		if (currentWindowId && groupChatInitiatorWindowId === null) {
			setInitiatorWindowId(currentWindowId);
		}
	}, [activeGroupChatId, currentWindowId, groupChatInitiatorWindowId, setInitiatorWindowId]);

	// --- APP INITIALIZATION (extracted hook, Phase 2G) ---
	const {
		ghCliAvailable,
		sshRemoteConfigs,
		speckitCommands,
		openspecCommands,
		bmadCommands,
		saveFileGistUrl,
	} = useAppInitialization();

	// Wrapper for setActiveSessionId that also dismisses active group chat
	const setActiveSessionId = useCallback(
		(id: string) => {
			setActiveGroupChatId(null); // Dismiss group chat when selecting an agent
			setActiveSessionIdFromContext(id);
		},
		[setActiveSessionIdFromContext, setActiveGroupChatId]
	);

	// Completion states from InputContext (these change infrequently)
	const {
		slashCommandOpen,
		setSlashCommandOpen,
		selectedSlashCommandIndex,
		setSelectedSlashCommandIndex,
		tabCompletionOpen,
		setTabCompletionOpen,
		selectedTabCompletionIndex,
		setSelectedTabCompletionIndex,
		tabCompletionFilter,
		setTabCompletionFilter,
		atMentionOpen,
		setAtMentionOpen,
		atMentionFilter,
		setAtMentionFilter,
		atMentionStartIndex,
		setAtMentionStartIndex,
		selectedAtMentionIndex,
		setSelectedAtMentionIndex,
		atMentionCategory,
		setAtMentionCategory,
		commandHistoryOpen,
		setCommandHistoryOpen,
		commandHistoryFilter,
		setCommandHistoryFilter,
		commandHistorySelectedIndex,
		setCommandHistorySelectedIndex,
	} = useInputContext();

	// File Explorer State (reads from fileExplorerStore)
	// isGraphViewOpen, graphFocusFilePath - now self-sourced in AppStandaloneModals
	const lastGraphFocusFilePath = useFileExplorerStore((s) => s.lastGraphFocusFilePath);

	const [gistPublishModalOpen, setGistPublishModalOpen] = useState(false);
	// tabGistContent - now self-sourced in AppStandaloneModals
	const fileGistUrls = useTabStore((s) => s.fileGistUrls);

	// Note: Delete Agent Modal State is now self-sourced in AppStandaloneModals

	// Note: Git Diff State, Tour Overlay State, and Git Log Viewer State are from modalStore

	// Note: Renaming state (editingGroupId/editingSessionId) and drag state (draggingSessionId)
	// are now destructured from useUIStore() above

	// Note: All modal states are managed by modalStore (Zustand) via granular selectors above

	// Note: Modal close/open handlers are now provided by useModalHandlers() hook
	// See the destructured handlers below (handleCloseGitDiff, handleCloseGitLog, etc.)

	// Note: All modal states (confirmation, rename, queue browser, batch runner, etc.)
	// are managed by modalStore via granular selectors above

	// NOTE: showSessionJumpNumbers state is now provided by useMainKeyboardHandler hook

	// Note: Output search, flash notifications, command history, tab completion, and @ mention
	// states are now destructured from useUIStore() and useInputContext() above

	// Note: Images are now stored per-tab in AITab.stagedImages
	// See stagedImages/setStagedImages computed from active tab below

	// Global Live Mode - extracted to useLiveMode hook (Tier 3B)
	const { isLiveMode, webInterfaceUrl, toggleGlobalLive, restartWebServer } = useLiveMode(
		appSettings.settingsLoaded && appSettings.webInterfaceAutoStart && !isWebDesktop()
	);

	// Auto Run document management state (from batchStore)
	// Content is per-session in session.autoRunContent
	const autoRunDocumentList = useBatchStore((s) => s.documentList);
	const autoRunDocumentTree = useBatchStore((s) => s.documentTree);
	const {
		setDocumentList: setAutoRunDocumentList,
		setDocumentTree: setAutoRunDocumentTree,
		setIsLoadingDocuments: setAutoRunIsLoadingDocuments,
	} = useBatchStore.getState();

	// handleProcessMonitorNavigateToSession - now in useSessionSwitchCallbacks hook

	// Startup effects (splash, GitHub CLI, Windows warning, gist URLs, beta updates,
	// update check, leaderboard sync, SpecKit/OpenSpec/BMAD loading, SSH configs, stats DB check,
	// notification settings sync, playground debug) - provided by useAppInitialization hook

	usePluginCommandBridge();

	// Note: Standing ovation and keyboard mastery startup checks are now in useModalHandlers

	// IPC process event listeners are now in useAgentListeners hook (called after useAgentSessionManagement)

	// Group chat event listeners and execution queue are now in useGroupChatHandlers hook
	const logsEndRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const terminalOutputRef = useRef<HTMLDivElement>(null);
	const sidebarContainerRef = useRef<HTMLDivElement>(null);
	const fileTreeContainerRef = useRef<HTMLDivElement>(null);
	const fileTreeFilterInputRef = useRef<HTMLInputElement>(null);
	const fileTreeKeyboardNavRef = useRef(false); // Shared between useInputHandlers and useFileExplorerEffects
	const rightPanelRef = useRef<RightPanelHandle>(null);
	const mainPanelRef = useRef<MainPanelHandle>(null);
	const groupChatDraftFlushRef = useRef<(() => void) | null>(null);

	// Refs for accessing latest values in event handlers
	const customAICommandsRef = useRef(customAICommands);
	const speckitCommandsRef = useRef(speckitCommands);
	const openspecCommandsRef = useRef(openspecCommands);
	const bmadCommandsRef = useRef(bmadCommands);
	const fileTabAutoRefreshEnabledRef = useRef(fileTabAutoRefreshEnabled);
	customAICommandsRef.current = customAICommands;
	speckitCommandsRef.current = speckitCommands;
	openspecCommandsRef.current = openspecCommands;
	bmadCommandsRef.current = bmadCommands;
	fileTabAutoRefreshEnabledRef.current = fileTabAutoRefreshEnabled;

	// Note: spawnBackgroundSynopsisRef and spawnAgentWithPromptRef are now provided by useAgentExecution hook
	// Note: addHistoryEntryRef is now provided by useAgentSessionManagement hook
	// Ref for processQueuedMessage - allows batch exit handler to process queued messages
	const processQueuedItemRef = useRef<
		((sessionId: string, item: QueuedItem) => Promise<void>) | null
	>(null);
	// Ref for handleResumeSession - bridges ordering gap between useModalHandlers and useAgentSessionManagement
	const handleResumeSessionRef = useRef<
		ReturnType<typeof useAgentSessionManagement>['handleResumeSession'] | null
	>(null);

	// Note: thinkingChunkBufferRef and thinkingChunkRafIdRef moved into useAgentListeners hook
	// Note: pauseBatchOnErrorRef and getBatchStateRef moved into useBatchHandlers hook

	// Let the Feedback chat read this window's live state (read-only).
	useEffect(() => installFeedbackLiveStateHook(), []);

	// Hand this window's Auto Run state to a package main builds on its own
	// (`maestro-cli support-package`, Feedback's support package).
	useEffect(() => installAutoRunSnapshotResponder(), []);

	// Save this window's Feedback draft when a restart started in another window
	// asks, so the restart never ends a window holding an unsaved draft.
	useEffect(() => installFeedbackDraftRestartResponder(), []);

	// Expose debug helpers and toast testers on window for console debugging
	useEffect(() => {
		(window as any).__maestroDebug = {
			openCommandK: () => setQuickActionOpen(true),
			openWizard: () => openWizardModal(),
			openSettings: () => setSettingsModalOpen(true),
			addToast: (
				type: 'success' | 'info' | 'warning' | 'error',
				title: string,
				message: string
			) => {
				notifyToast({ type, title, message });
			},
			testToast: () => {
				notifyToast({
					type: 'success',
					title: 'Test Notification',
					message: 'This is a test toast notification from the console!',
					group: 'Debug',
					project: 'Test Project',
				});
			},
		};
		return () => {
			delete (window as any).__maestroDebug;
		};
	}, [openWizardModal]);

	// Keyboard navigation state
	// Note: selectedSidebarIndex/setSelectedSidebarIndex are destructured from useUIStore() above
	// Note: activeTab is memoized later at line ~3795 - use that for all tab operations

	// Slash command discovery now in useWizardHandlers hook

	// --- SESSION RESTORATION (extracted hook, Phase 2E) ---
	const { initialLoadComplete } = useSessionRestoration();

	// --- CUE AUTO-DISCOVERY (gated by Encore Feature) ---
	// The Electron renderer owns the one main-process Cue lifecycle. A browser
	// mirror must not rescan every project root or toggle that shared engine on
	// mount; doing so floods the WebSocket bridge and starves interactive calls.
	useCueAutoDiscovery(encoreFeatures, !isWebDesktop());

	// --- PROMPT LINKS (gated by Encore Feature) ---
	// A maestro://run link clicked while Maestro was closed waits in main until
	// the agents are restored. Only the desktop renderer can open its tab.
	usePromptLinksRendererReady(
		initialLoadComplete && encoreFeatures.promptLinks === true && !isWebDesktop()
	);

	// --- PIANOLA AGENT (pinned manager agent, gated by Encore Feature) ---
	// Ensures the single pinned Pianola agent exists once sessions are loaded and
	// the pianola flag is on. Does not steal focus from the active agent.
	usePianolaAgent(encoreFeatures);

	// --- CUE VISIBILITY WIRING (PR-B 1.4) ---
	// Forwards document visibility to the main-process Cue scanner
	// subsystem so it pauses background work when the window is hidden. Silent
	// while the Cue Encore Feature is off.
	useCueVisibilityWiring(encoreFeatures.maestroCue);
	// Adds the agents a bundle import brings (Import Agent modal or `maestro-cli bundle import`).
	useCueBundleAgentSync();
	// Surfaces non-intrusive toasts/Notification Center alerts for Cue policy hits when CueModal is closed.
	useCuePolicyNotifications();

	// --- TAB HANDLERS (extracted hook) ---
	// PERF: Paint/derived tab state lives in MainPanel via getTabDerivedState.
	// Handlers stay App-mounted (event-time); do not reintroduce useTabDerivedState here.
	const {
		performTabClose,
		handleNewAgentSession,
		handleTabSelect,
		handleTabClose,
		handleNewTab,
		handleTabReorder,
		handleUnifiedTabReorder,
		handleCloseAllTabs,
		handleCloseOtherTabs,
		handleCloseTabsLeft,
		handleCloseTabsRight,
		handleCloseTabGroup,
		handleCloseCurrentTab,
		handleRequestTabRename,
		handleUpdateTabByClaudeSessionId,
		handleTabStar,
		handleTabMarkUnread,
		handleToggleTabReadOnlyMode,
		handleToggleTabSaveToHistory,
		handleToggleTabShowThinking,
		handleToggleTabEnterToSend,
		handleOpenFileTab,
		handleSelectFileTab,
		handleCloseFileTab,
		handleNewFileTab,
		handleNewBrowserTab,
		handleOpenBrowserTabAt,
		handleSelectBrowserTab,
		handleCloseBrowserTab,
		handleUpdateBrowserTab,
		handleFileTabEditModeChange,
		handleFileTabEditContentChange,
		handleFileTabScrollPositionChange,
		handleFileTabSearchQueryChange,
		handleReloadFileTab,
		handleFileTabNavigateBack,
		handleFileTabNavigateForward,
		handleFileTabNavigateToIndex,
		handleClearFilePreviewHistory,
		handleScrollPositionChange,
		handleAtBottomChange,
		handleDeleteLog,
	} = useTabHandlers(inputRef);

	// Thin App-side slice for modals / attach-image gate. Primitives only so log
	// flushes (new AITab objects) do not wake MaestroConsoleInner.
	const isResumingSession = useSessionStore((s) => {
		const sess = selectActiveSession(s);
		if (!sess) return false;
		const tab = sess.aiTabs.find((t) => t.id === sess.activeTabId) ?? sess.aiTabs[0];
		return !!tab?.agentSessionId;
	});
	const promptTabSaveToHistory = useSessionStore((s) => {
		const sess = selectActiveSession(s);
		const tab = sess?.aiTabs.find((t) => t.id === sess.activeTabId) ?? sess?.aiTabs[0];
		return tab?.saveToHistory ?? false;
	});
	const promptTabReadOnlyMode = useSessionStore((s) => {
		const sess = selectActiveSession(s);
		const tab = sess?.aiTabs.find((t) => t.id === sess.activeTabId) ?? sess?.aiTabs[0];
		return tab?.readOnlyMode ?? false;
	});
	const promptTabShowThinking = useSessionStore((s) => {
		const sess = selectActiveSession(s);
		const tab = sess?.aiTabs.find((t) => t.id === sess.activeTabId) ?? sess?.aiTabs[0];
		return tab?.showThinking ?? 'off';
	});
	const currentGraphFileName = useSessionStore((s) => {
		const sess = selectActiveSession(s);
		if (!sess?.activeFileTabId) return undefined;
		const fileTab = sess.filePreviewTabs.find((t) => t.id === sess.activeFileTabId);
		if (!fileTab || !/\.(md|markdown)$/i.test(fileTab.name)) return undefined;
		return fileTab.name;
	});
	// File-tab object for gist modal only - filePreviewTabs refs are stable across
	// AI log flushes, so this does not wake App on streaming.
	const activeFileTab = useSessionStore((s) => {
		const sess = selectActiveSession(s);
		if (!sess?.activeFileTabId) return null;
		return sess.filePreviewTabs.find((t) => t.id === sess.activeFileTabId) ?? null;
	});

	// Wakes snoozed tabs when their time arrives (and on launch, for wakes
	// missed while Maestro was closed).
	useSnoozeScheduler();

	// --- TERMINAL TAB HANDLERS ---
	const { handleOpenTerminalTab, handleSelectTerminalTab, handleCloseTerminalTab } =
		useTerminalTabHandlers();

	// Closes a tab of any kind through the same handler as its chip's X, so every
	// confirmation (draft, wizard, unsaved edits, busy terminal) still applies.
	const handleCloseTabRef = useCallback(
		(ref: UnifiedTabRef) => {
			if (ref.type === 'ai') handleTabClose(ref.id);
			else if (ref.type === 'file') handleCloseFileTab(ref.id);
			else if (ref.type === 'terminal') handleCloseTerminalTab(ref.id);
			else if (ref.type === 'browser') handleCloseBrowserTab(ref.id);
		},
		[handleTabClose, handleCloseFileTab, handleCloseTerminalTab, handleCloseBrowserTab]
	);

	// Opens the rename modal for a terminal, browser, or file preview tab.
	const requestNonAiTabRename = useCallback(
		(kind: 'terminal' | 'browser' | 'file', tabId: string) => {
			const session = getActiveSession();
			if (!session) return;
			let initialName: string | null = null;
			if (kind === 'terminal') {
				const tab = session.terminalTabs?.find((t) => t.id === tabId);
				if (tab) initialName = tab.name ?? '';
			} else if (kind === 'browser') {
				const tab = session.browserTabs?.find((t) => t.id === tabId);
				if (tab) initialName = tab.customTitle ?? '';
			} else {
				const tab = session.filePreviewTabs?.find((t) => t.id === tabId);
				if (tab) initialName = tab.customName ?? '';
			}
			if (initialName === null) return;
			setRenameTabId(tabId);
			setRenameTabInitialName(initialName);
			setRenameTabModalOpen(true);
		},
		[setRenameTabId, setRenameTabInitialName, setRenameTabModalOpen]
	);

	const handleRequestTerminalTabRename = useCallback(
		(tabId: string) => requestNonAiTabRename('terminal', tabId),
		[requestNonAiTabRename]
	);
	const handleRequestBrowserTabRename = useCallback(
		(tabId: string) => requestNonAiTabRename('browser', tabId),
		[requestNonAiTabRename]
	);
	const handleRequestFileTabRename = useCallback(
		(tabId: string) => requestNonAiTabRename('file', tabId),
		[requestNonAiTabRename]
	);

	// Clears a browser tab's user-assigned name, letting the website set the
	// tab title again on the next navigation/title update.
	const handleResetBrowserTabName = useCallback((tabId: string) => {
		const session = getActiveSession();
		if (!session) return;
		updateBrowserTab(session.id, tabId, (t) => ({ ...t, customTitle: undefined }));
	}, []);

	// Opens the startup-command modal for a terminal tab. Captures sessionId at
	// open time so the save action targets the correct session even if the user
	// switches agents while the modal is up.
	const handleRequestTerminalTabConfigureStartupCommand = useCallback((tabId: string) => {
		const session = selectActiveSession(useSessionStore.getState());
		if (!session) return;
		const tab = session.terminalTabs?.find((t) => t.id === tabId);
		if (!tab) return;
		const defaultCwd = session.cwd || session.projectRoot || '';
		useModalStore.getState().openModal('terminalStartupCommand', {
			sessionId: session.id,
			tabId,
			initialCommand: tab.startupCommand ?? '',
			initialCwd: tab.startupCommandCwd ?? '',
			defaultCwd,
		});
	}, []);

	// --- GROUP CHAT HANDLERS (extracted from App.tsx Phase 2B) ---
	const {
		groupChatInputRef,
		groupChatMessagesRef,
		handleClearGroupChatError,
		groupChatRecoveryActions,
		handleOpenGroupChat,
		handleCloseGroupChat,
		handleCreateGroupChat,
		handleUpdateGroupChat,
		handleArchiveGroupChat,
		deleteGroupChatWithConfirmation,
		handleDeleteAllArchivedGroupChats,
		handleProcessMonitorNavigateToGroupChat,
		handleOpenModeratorSession,
		handleJumpToGroupChatMessage,
		handleGroupChatRightTabChange,
		handleSendGroupChatMessage,
		handleGroupChatDraftChange,
		handleRemoveGroupChatQueueItem,
		handleReorderGroupChatQueueItems,
		handleResumeGroupChatQueue,
		handleSteerGroupChatQueueItem,
		handleEditGroupChatQueueItem,
		handleStopAll: handleGroupChatStopAll,
		handleNewGroupChat,
		handleEditGroupChat,
		handleOpenRenameGroupChatModal,
		handleOpenDeleteGroupChatModal,
		handleCloseNewGroupChatModal,
		handleCloseDeleteGroupChatModal,
		handleConfirmDeleteGroupChat,
		handleCloseRenameGroupChatModal,
		handleRenameGroupChatFromModal,
		handleCloseEditGroupChatModal,
		handleCloseGroupChatInfo,
	} = useGroupChatHandlers();

	const handleToggleGroupChatMarkdownMode = useCallback(() => {
		toggleChatRawTextMode();
	}, []);

	const handleGroupChatFlashNotification = useCallback((message: string) => {
		setSuccessFlashNotification(message);
		setTimeout(() => setSuccessFlashNotification(null), 2000);
	}, []);

	const handlePublishGroupChatMessageGist = useCallback((text: string, messageId?: string) => {
		if (!text.trim()) return;
		const filename = `group_chat_response_${Date.now()}.md`;
		useTabStore.getState().setTabGistContent({ filename, content: text, messageId });
		setGistPublishModalOpen(true);
	}, []);

	// --- MODAL HANDLERS (open/close, error recovery, lightbox, celebrations) ---
	const {
		errorSession,
		effectiveAgentError,
		recoveryActions,
		handleJumpToFailingAgent,
		handleConfirmQuit,
		handleCancelQuit,
		handleQuitWhenIdle,
		onKeyboardMasteryLevelUp,
		handleKeyboardMasteryCelebrationClose,
		handleStandingOvationClose,
		handleSaveLeaderboardRegistration,
		handleLeaderboardOptOut,
		handleShowAgentErrorModal,
		handleClearAgentError,
		handleOpenFeedbackModal,
		handleEditAgent,
		handleOpenCreatePRSession,
		handleConfigureCue,
		handleStartTour,
		handleSetLightboxImage,
		handleCloseLightbox,
		handleNavigateLightbox,
		handleDeleteLightboxImage,
		handleUpdateLightboxImage,
		handleClosePromptComposer,
		handleCloseSendToAgent,
		handleQuickActionsRenameTab,
		handleQuickActionsOpenTabSwitcher,
		handleLogViewerShortcutUsed,
		handleViewGitDiff,
		handleDirectorNotesResumeSession,
	} = useModalHandlers(inputRef, terminalOutputRef, handleResumeSessionRef, groupChatInputRef);

	const {
		handleOpenWorktreeConfig,
		handleQuickCreateWorktree,
		handleOpenWorktreeConfigSession,
		handleDeleteWorktreeSession,
		handleToggleWorktreeExpanded,
		handleCloseWorktreeConfigModal,
		handleSaveWorktreeConfig,
		handleDisableWorktreeConfig,
		handleCreateWorktreeFromConfig,
		handleCloseCreateWorktreeModal,
		handleCreateWorktree,
		handleCloseDeleteWorktreeModal,
		handleConfirmDeleteWorktree,
		handleConfirmAndDeleteWorktreeOnDisk,
		refreshWorktreeState,
		handlePRCreated,
	} = useWorktreeHandlers({
		rightPanelRef,
		isLifecycleOwner,
	});

	// --- APP HANDLERS (drag, file, folder operations) ---
	// NOTE: file-drop attach is now scoped per-region (useChatFileDropZone for the
	// main panel / group chat; the Files panel for tree imports). useAppHandlers
	// still owns the document-level dragover/drop preventDefault that keeps the
	// inert regions (left bar, History/Auto Run) from navigating to a file:// URL,
	// plus session-drag lifecycle. setIsDraggingFile/dragCounterRef are still
	// threaded into useInputHandlers' handleDrop for defensive reset.
	const {
		setIsDraggingFile,
		dragCounterRef,
		handleFileClick,
		updateSessionWorkingDirectory,
		toggleFolder,
		toggleFolderRecursive,
		expandAllFolders,
		collapseAllFolders,
	} = useAppHandlers({
		setSessions,
		setActiveFocus,
		setConfirmModalMessage,
		setConfirmModalOnConfirm,
		setConfirmModalOpen: modalSetter('confirm'),
		onOpenFileTab: handleOpenFileTab,
	});

	// Resolve the active Theme (custom / built-in / plugin theme, dracula fallback)
	// via the shared resolver - same hook the cadenza HUD root uses.
	const theme = useResolvedTheme();

	// Ref for theme (for use in memoized callbacks that need current theme without re-creating)
	const themeRef = useRef(theme);
	themeRef.current = theme;

	// Memoized cwd for git viewers (prevents re-renders from inline computation)
	const gitViewerCwd = useMemo(
		() =>
			activeSession
				? activeSession.inputMode === 'terminal'
					? activeSession.shellCwd || activeSession.cwd
					: activeSession.cwd
				: '',

		[activeSession?.inputMode, activeSession?.shellCwd, activeSession?.cwd]
	);

	// Open a file path clicked in the Git Log / Git Diff viewers as a preview tab.
	// The viewer dismisses itself first (via its own onClose); here we just read
	// and open the file. The path arrives absolute (resolved against the viewer's
	// cwd) so handleFileClick uses it verbatim and still honors SSH remotes.
	const handleOpenGitFile = useCallback(
		(absolutePath: string, fileName: string) => {
			void handleFileClick({ name: fileName, type: 'file' }, absolutePath);
		},
		[handleFileClick]
	);

	// Auto-focus the AI input box when switching from terminal to AI mode
	const prevInputModeRef = useRef(activeSession?.inputMode);
	const shouldFocusOnModeSwitch =
		prevInputModeRef.current === 'terminal' && activeSession?.inputMode === 'ai';
	useFocusAfterRender(inputRef, shouldFocusOnModeSwitch, 0);
	useEffect(() => {
		prevInputModeRef.current = activeSession?.inputMode;
	}, [activeSession?.inputMode]);

	// Auto-focus the AI input when closing the last tab spawns a fresh chat tab.
	// closeTab() replaces the sole remaining AI tab with a new empty one, so the
	// session still has one tab but its id changed; land the caret in the input
	// just like a manual new tab does (the close paths don't reach inputRef).
	const prevFocusSessionIdRef = useRef(activeSession?.id);
	const prevAiTabIdsRef = useRef<string[]>(
		activeSession ? activeSession.aiTabs.map((t) => t.id) : []
	);

	// Return the caret to the AI composer when the queued-message editor closes.
	// Nothing restores focus when a layer unregisters, so Escape otherwise left
	// focus on the document body: the composer looked ready but swallowed the
	// next keystroke, and the shortcut that opened the editor could not reopen it.
	// Keyed on the uiStore id, so this covers the Cmd+Shift+E path and the pencil
	// on a queued row, but NOT the copy inside the Execution Queue browser - that
	// one owns local state and must hand focus back to the browser behind it.
	const editingQueuedItemId = useUIStore((s) => s.editingQueuedItemId);
	useFocusOnClose(inputRef, editingQueuedItemId !== null);
	const shouldFocusOnLastTabReplaced = isSoleAiTabReplacement(
		prevFocusSessionIdRef.current,
		prevAiTabIdsRef.current,
		activeSession
	);
	useFocusAfterRender(inputRef, shouldFocusOnLastTabReplaced, 0);
	useEffect(() => {
		prevFocusSessionIdRef.current = activeSession?.id;
		prevAiTabIdsRef.current = activeSession ? activeSession.aiTabs.map((t) => t.id) : [];
	}, [activeSession?.id, activeSession?.aiTabs]);

	// PERF: NewInstanceModal validation reads from the store when open (see AppSessionModals).
	// Avoid keeping a reactive full-array slice at App level.

	// Remote integration hook - handles web interface communication
	useRemoteIntegration({
		activeSessionId,
		isLiveMode,
		sessionsRef,
		activeSessionIdRef,
		setActiveSessionId,
		defaultSaveToHistory,
		defaultShowThinking,
		themeRef,
		customAICommandsRef,
		speckitCommandsRef,
		openspecCommandsRef,
		bmadCommandsRef,
	});

	// Web broadcasting hook - handles external history change notifications
	useWebBroadcasting({
		rightPanelRef,
	});

	// CLI activity monitoring hook - tracks CLI playbook runs and updates session states
	useCliActivityMonitoring({ setSessions });

	// Note: Quit confirmation effect moved into useBatchHandlers hook

	// Theme styles hook - manages CSS variables and scrollbar fade animations
	useThemeStyles({
		themeColors: theme.colors,
		themeMode: theme.mode,
		glossLevel: themeGloss,
		studio: encoreFeatures.studio === true,
	});
	// Studio folds the Right Bar (on enable, and in a narrow window); off = no-op.
	useStudioLayout(encoreFeatures.studio === true);

	// Commands and capabilities follow the selected tab's provider.
	const commandTab = activeSession ? getActiveTab(activeSession) : undefined;
	const commandProvider = activeSession ? resolveTabProvider(commandTab, activeSession) : undefined;
	const scopedAgentCommands = getAgentCommands(activeSession, commandTab);
	const { hasCapability: hasActiveSessionCapability } = useAgentCapabilities(
		commandProvider,
		activeSession && commandProvider
			? providerOverridesFor(activeSession, commandProvider).projectKnowledge?.memoryDirectory
			: undefined
	);

	// Merge & Transfer handlers (Phase 2.5)
	const {
		mergeState,
		mergeProgress,
		mergeStartTime,
		mergeSourceName,
		mergeTargetName,
		cancelMergeTab,
		transferState,
		transferProgress,
		transferSourceAgent,
		transferTargetAgent,
		handleCloseMergeSession,
		handleMerge,
		handleCancelTransfer,
		handleCompleteTransfer,
		handleSendToAgent,
		handleMergeWith,
		handleOpenSendToAgentModal,
		mergeTabContext,
		transferTabContext,
	} = useMergeTransferHandlers({
		sessionsRef,
		activeSessionIdRef,
		setActiveSessionId,
	});

	// Fork conversation hook - creates a new tab in the current session from a point in conversation history
	const handleForkConversation = useForkConversation();

	// Summarize & Continue hook for context compaction (non-blocking, per-tab)
	const {
		summarizeState,
		progress: summarizeProgress,
		result: summarizeResult,
		error: _summarizeError,
		startTime,
		cancelTab,
		canSummarize,
		handleSummarizeAndContinue,
		summarizeTab,
		previewContinuity,
	} = useSummarizeAndContinue();

	// Fresh store snapshot - chrome equality ignores contextUsage / logs.
	const computeCanSummarizeActiveTab = () => {
		const session = getActiveSession();
		if (!session?.activeTabId) return false;
		const tab = session.aiTabs.find((t) => t.id === session.activeTabId);
		return canSummarize(session.contextUsage, tab?.logs);
	};

	// Combine custom AI commands with bundled methodology commands for input processing.
	const allCustomCommands = useMemo(
		(): CustomAICommand[] => [
			...customAICommands,
			...toBuiltInCommands('speckit', speckitCommands),
			...toBuiltInCommands('openspec', openspecCommands),
			...toBuiltInCommands('bmad', bmadCommands),
		],
		[customAICommands, speckitCommands, openspecCommands, bmadCommands]
	);

	const canAttachImages = useMemo(() => {
		if (!activeSession || activeSession.inputMode !== 'ai') return false;
		return isResumingSession
			? hasActiveSessionCapability('supportsImageInputOnResume')
			: hasActiveSessionCapability('supportsImageInput');
	}, [activeSession, isResumingSession, hasActiveSessionCapability]);
	// Session navigation handlers (extracted to useSessionNavigation hook)
	const { handleNavBack, handleNavForward } = useSessionNavigation({
		navigateBack,
		navigateForward,
		setActiveSessionId, // Uses the wrapper that also dismisses active group chat
		setSessions,
		cyclePositionRef,
		onNavigateToGroupChat: handleOpenGroupChat,
	});

	// Multi-window: gate on WindowContext.ownsSession so a window's pill / cycling never
	// surfaces an agent owned by another window. Outside a WindowProvider (web /
	// isolation tests) ownsSession is undefined.
	const ownsSession = windowCtx?.ownsSession;

	// --- AGENT EXECUTION ---
	// Extracted hook for agent spawning and execution operations
	const {
		spawnAgentForSession,
		spawnAgentWithPrompt: _spawnAgentWithPrompt,
		spawnBackgroundSynopsis,
		spawnBackgroundSynopsisRef,
		spawnAgentWithPromptRef: _spawnAgentWithPromptRef,
		showFlashNotification: _showFlashNotification,
		showSuccessFlash,
		cancelPendingSynopsis,
	} = useAgentExecution({
		activeSessionId,
		sessionsRef,
		setSessions,
		processQueuedItemRef,
		setFlashNotification,
		setSuccessFlashNotification,
	});

	// --- AGENT SESSION MANAGEMENT ---
	// Extracted hook for agent-specific session operations (history, session clear, resume)
	const { addHistoryEntry, addHistoryEntryRef, handleJumpToAgentSession, handleResumeSession } =
		useAgentSessionManagement({
			setSessions,
			setActiveAgentSessionId,
			setAgentSessionsOpen,
			rightPanelRef,
			defaultSaveToHistory,
			defaultShowThinking,
			showFlash: showSuccessFlash,
		});

	// handleDirectorNotesResumeSession - extracted to useModalHandlers (Tier 3C)
	// Bridge: keep handleResumeSessionRef in sync for useModalHandlers
	handleResumeSessionRef.current = handleResumeSession;

	// --- SESSION SWITCH CALLBACKS (navigate to session/tab from various UI surfaces) ---
	const {
		handleProcessMonitorNavigateToSession,
		handleToastSessionClick,
		handleNamedSessionSelect,
		handleJumpToStarredSession,
		handleUtilityTabSelect,
		handleUtilityFileTabSelect,
		handleFileSearchSelect,
	} = useSessionSwitchCallbacks({
		setActiveSessionId,
		handleResumeSession,
		inputRef,
		handleFileClick,
	});

	// --- BATCH HANDLERS (Auto Run processing, quit confirmation, error handling) ---
	const {
		startBatchRun,
		stopBatchRun,
		getBatchState,
		handleStopBatchRun,
		handleKillBatchRun,
		handleSkipCurrentDocument,
		handleResumeAfterError,
		handleAbortBatchOnError,
		resumeAfterError: resumeAutoRunAfterError,
		skipCurrentDocument: skipCurrentAutoRunDocument,
		abortBatchOnError: abortAutoRunBatchOnError,
		activeBatchSessionIds,
		currentSessionBatchState,
		activeBatchRunState,
		pauseBatchOnErrorRef,
		getBatchStateRef,
		handleSyncAutoRunStats,
		handleSaveBatchPrompt,
	} = useBatchHandlers({
		spawnAgentForSession,
		spawnBackgroundSynopsis,
		rightPanelRef,
		processQueuedItemRef,
		handleClearAgentError,
	});

	// Give the Auto Run auto-resume timers a way to resume a parked run.
	useEffect(() => {
		registerBatchResumer(resumeAutoRunAfterError);
		return () => registerBatchResumer(null);
	}, [resumeAutoRunAfterError]);

	// Search reopens a tab it only knows from History through the same resume.
	useEffect(() => {
		registerSessionResumer(handleResumeSession);
		return () => registerSessionResumer(null);
	}, [handleResumeSession]);

	// The programme's "Finish the last task" starts a run through the same launch.
	// Every window registers its own: the click happens in whichever window shows it.
	useEffect(() => {
		registerAutoRunLauncher(startBatchRun);
		return () => registerAutoRunLauncher(null);
	}, [startBatchRun]);

	// One dialog per unreachable SSH remote (SshUnreachableModal reads the store).
	useSshReachability();

	// Agents that follow the Maestro proxy default move with it, wherever it changed.
	useTokenProxyDefaultSync();
	useAutoDriveFilterSync();

	// --- AGENT IPC LISTENERS ---
	// Extracted hook for all window.maestro.process.onXxx listeners
	// (onData, onExit, onSessionId, onSlashCommands, onStderr, onCommandExit,
	// onUsage, onAgentError, onThinkingChunk, onSshRemote, onToolExecution)
	useAgentListeners({
		batchedUpdater,
		addHistoryEntryRef,
		spawnBackgroundSynopsisRef,
		getBatchStateRef,
		pauseBatchOnErrorRef,
		rightPanelRef,
		processQueuedItemRef,
		contextWarningYellowThreshold: contextManagementSettings.contextWarningYellowThreshold,
	});

	// --- AUTO-RESUME ON LIMIT (Phase 3) ---
	// Renderer singleton: on the autoResumeCheckIntervalHours interval, probe
	// every limit-paused agent and resume the ones whose provider window has
	// reopened. Reads its own settings from the store; early-returns + clears
	// the timer when autoResumeOnLimit is off. `resumeAutoRunAfterError` is the
	// shared entry point that unblocks both spec- and goal-driven Auto Runs.
	useAutoResumeCoordinator({ resumeAutoRunAfterError });

	// --- AUTO RUN RESUME AFTER UPDATE RESTART ---
	// Starts the Auto Runs the update modal saved before the app restarted, at
	// the document and loop pass each one stopped on. Primary window only.
	useAutoRunRestartResume({ enabled: isLifecycleOwner, sessionsLoaded, startBatchRun });
	// A group chat moderator's `!autorun` starts the participant's run here.
	useGroupChatAutoRunTrigger({ enabled: isLifecycleOwner, startBatchRun });

	// --- AGENT CAPABILITY CACHE PRIMING ---
	// One bulk fetch on mount so synchronous `hasCapabilityCached` callers that
	// run outside the active session's tree (CLI/web dispatch) see real values
	// instead of the conservative defaults.
	useCapabilitiesPriming();

	// The queued card's Remove: the one service `maestro-cli queue remove` reaches too, which
	// also hands a hosted agent's host-queue item to its host.
	const handleRemoveQueuedItem = useCallback((itemId: string) => {
		removeQueuedItem(activeSessionIdRef.current, itemId);
	}, []);

	const handleToggleQueuedItemPause = useCallback((itemId: string) => {
		toggleQueuedItemPaused(activeSessionIdRef.current, itemId);
	}, []);

	// Fold a queued message into the one above it (the queued card's Merge button).
	// Same service `maestro-cli queue merge` reaches.
	const handleMergeQueuedItem = useCallback((itemId: string) => {
		mergeQueuedItemIntoAbove(activeSessionIdRef.current, itemId);
	}, []);

	// Edit a queued message's prompt text and attached images in place. Same
	// rules `maestro-cli queue edit` reaches; a hosted card's edit goes to its host,
	// and the answer comes back so a refused save keeps the modal open.
	const handleEditQueuedItem = useCallback(
		(itemId: string, patch: QueuedItemEditPatch) =>
			saveQueuedItemEdit(activeSessionIdRef.current, itemId, patch),
		[]
	);

	// Reorder a queued item within the active session's inline chat list. The
	// inline list is filtered to a single tab, so fromIndex/toIndex address that
	// tab's items; reorderQueuedItems rearranges them while keeping other tabs'
	// queued items in their absolute positions (see the helper for details).
	// Same service `maestro-cli queue move` reaches; a hosted card's move goes to its host.
	const handleReorderQueuedItem = useCallback(
		(fromIndex: number, toIndex: number, tabId?: string) => {
			reorderQueuedItems(activeSessionIdRef.current, fromIndex, toIndex, tabId);
		},
		[]
	);

	// toggleBookmark - provided by useSessionCrud hook

	const handleFocusFileInGraph = useFileExplorerStore.getState().focusFileInGraph;
	const handleOpenLastDocumentGraph = useFileExplorerStore.getState().openLastDocumentGraph;

	// Tab export handlers (copy context, export HTML, publish gist) - extracted to useTabExportHandlers
	const {
		handleCopyContext,
		handleExportHtml,
		handlePublishTabGist,
		handleCopyText,
		handlePublishTextAsGist,
		handleSendTextToAgent,
	} = useTabExportHandlers({
		sessionsRef,
		activeSessionIdRef,
		themeRef,
		setGistPublishModalOpen,
	});

	// Memoized handler for clearing agent error (wraps handleClearAgentError with session/tab context)
	const handleClearAgentErrorForMainPanel = useCallback(() => {
		const currentSession = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
		if (!currentSession) return;
		const activeTab = currentSession.aiTabs.find((t) => t.id === currentSession.activeTabId);
		if (!activeTab?.agentError) return;
		handleClearAgentError(currentSession.id, activeTab.id);
	}, [handleClearAgentError]);

	// Note: spawnBackgroundSynopsisRef and spawnAgentWithPromptRef are now updated in useAgentExecution hook

	// Inline wizard context - hook needs the full context, App.tsx retains pass-through refs
	const inlineWizardContext = useInlineWizardContext();
	const { isWizardActiveForTab } = inlineWizardContext;

	// --- WIZARD HANDLERS (extracted hook) ---
	// Refs for circular deps - set after useInputHandlers/useAutoRunHandlers
	const handleAutoRunRefreshRef = useRef<(() => void) | null>(null);
	const setInputValueRef = useRef<((value: string) => void) | null>(null);

	const {
		grokCommandDiscovery,
		sendWizardMessageWithThinking,
		handleHistoryCommand,
		handleSkillsCommand,
		handleWizardCommand,
		handleLaunchWizardTab,
		isWizardActiveForCurrentTab,
		handleExitWizard,
		handleWizardComplete,
		handleWizardCompleteAndStartAutoRun,
		handleWizardLetsGo,
		handleToggleWizardShowThinking,
		handleStopWizardTurn,
		handleWizardRetry,
		handleWizardClearError,
		handleWizardLaunchSession,
		handleWizardResume,
		handleWizardStartFresh,
		handleWizardResumeClose,
	} = useWizardHandlers({
		slashCommandOpen,
		inlineWizardContext,
		wizardContext: {
			state: wizardState,
			completeWizard,
			clearResumeState,
			// The base opener, not openWizardModal: the resume handlers call this
			// after the resume prompt, and openWizardModal would find the saved
			// state still on disk and raise the same prompt again (#1835).
			openWizard: _baseOpenWizardModal,
			resetWizard: resetWizardState,
			restoreState: restoreWizardState,
		},
		spawnBackgroundSynopsis,
		addHistoryEntry,
		startBatchRun,
		handleAutoRunRefreshRef,
		setInputValueRef,
		inputRef,
	});

	// A send that names its own tab (a Federation client's hosted agent, `dispatch --queue`) runs
	// `/history` and `/skills` there, as the composer runs them on the active tab.
	useEffect(() => {
		registerMaestroBuiltinCommandHandlers({
			history: handleHistoryCommand,
			skills: handleSkillsCommand,
		});
		return () => registerMaestroBuiltinCommandHandlers(null);
	}, [handleHistoryCommand, handleSkillsCommand]);

	useEffect(() => {
		if (!encoreFeatures.ompWorkbench || !activeSession?.toolType) return;
		const toolType = activeSession.toolType;
		const caps = getHarnessWorkbenchCapabilities(toolType);
		if (!caps.liveCommands) return;
		const store = useOmpWorkbenchStore.getState();
		if (!store.commandsByProvider[toolType]?.length) {
			void store.preloadCommands(toolType, activeSession.cwd);
		}
	}, [encoreFeatures.ompWorkbench, activeSession?.toolType, activeSession?.cwd]);

	const activeOmpSlashCommands = useOmpWorkbenchStore((state) => {
		if (!encoreFeatures.ompWorkbench || !activeSession?.toolType) return undefined;
		const tabCommands = selectOmpRuntimeForTab(
			state.sessions,
			activeSession.id,
			activeSession.activeTabId
		)?.commands;
		if (tabCommands && tabCommands.length > 0) return tabCommands;
		return state.commandsByProvider[activeSession.toolType] ?? EMPTY_WORKBENCH_COMMANDS;
	});

	// Combine built-in slash commands with custom AI commands, bundled methodology
	// commands, and agent-specific commands for autocomplete.
	const allSlashCommands = useMemo(
		() =>
			assembleSlashCommandCompletions({
				// The active tab's provider: a tab pinned to another provider lists
				// that provider's commands, not the agent default's.
				toolType: commandProvider,
				supportsProviderCommands: hasActiveSessionCapability('supportsSlashCommands'),
				customCommands: [
					...customAICommands,
					...speckitCommands,
					...openspecCommands,
					...bmadCommands,
				],
				agentCommands: scopedAgentCommands,
				grokDiscovery: grokCommandDiscovery,
				ompWorkbenchCommands: activeOmpSlashCommands,
			}),
		[
			grokCommandDiscovery,
			customAICommands,
			speckitCommands,
			openspecCommands,
			bmadCommands,
			scopedAgentCommands,
			commandProvider,
			hasActiveSessionCapability,
			activeOmpSlashCommands,
		]
	);

	// --- INPUT HANDLERS (state, completion, processing, keyboard, paste/drop) ---
	const {
		setInputValue,
		stagedImages,
		setStagedImages,
		processInput,
		processInputRef,
		handleInputKeyDown,
		handleMainPanelInputFocus,
		handleMainPanelInputBlur,
		handleReplayMessage,
		handlePaste,
		handleDrop,
		handleUploadFiles,
		tabCompletionSuggestions,
		atMentionItems,
		atMentionCounts,
	} = useInputHandlers({
		inputRef,
		terminalOutputRef,
		fileTreeKeyboardNavRef,
		dragCounterRef,
		setIsDraggingFile,
		getBatchState,
		activeBatchRunState,
		processQueuedItemRef,
		flushBatchedUpdates: batchedUpdater.flushNow,
		handleHistoryCommand,
		handleWizardCommand,
		sendWizardMessageWithThinking,
		isWizardActiveForCurrentTab,
		handleSkillsCommand,
		allSlashCommands,
		allCustomCommands,
		sessionsRef,
		activeSessionIdRef,
		spawnBackgroundSynopsis,
	});

	const flushGroupChatDraft = useCallback(() => {
		groupChatDraftFlushRef.current?.();
	}, []);

	const handleOpenGroupChatPromptComposer = useCallback(() => {
		flushGroupChatDraft();
		useModalStore.getState().openModal('promptComposer');
	}, [flushGroupChatDraft]);

	const handlePromptImageAttachBlocked = useCallback(() => {
		flashModeratorCannotReadImages();
	}, []);

	const handleGroupChatDrop = useCallback(
		(e: React.DragEvent) => {
			flushGroupChatDraft();
			handleDrop(e);
		},
		[flushGroupChatDraft, handleDrop]
	);

	// In-place recovery from session_not_found errors. The hook drives the
	// inline SessionRecoveryCard surfaced by useAgentErrorListener - it grooms
	// (or passes raw) the tab's prior conversation, sets pendingMergedContext,
	// and re-sends the failed prompt via processInputRef so the existing
	// spawn path stands up a fresh session on the same tab.
	const {
		startRecovery: handleSessionRecover,
		isRecovering: isRecoveringSession,
		recoveryError: sessionRecoveryError,
	} = useSessionRecovery({ processInputRef });

	// Run a plugin command macro: send its templated prompt to the active agent
	// through the same input path as a typed message. Empty/whitespace prompts are
	// ignored by processInput's own emptiness check.
	const handleRunPromptMacro = useCallback(
		(prompt: string) => {
			processInput(prompt);
		},
		[processInput]
	);

	// Force Send eligibility for the inline QUEUED card: whether the item can be
	// dispatched out of turn, why not when it can't, and the busy-tab summary the
	// confirmation modal lists. Computed from the current agent's tab states at
	// call time.
	//
	// This returns the FULL eligibility rather than the busy context alone. The
	// inline card used to re-derive "can I force this?" from a narrowed
	// {targetTabBusy, otherBusyTabs} and reached a different answer than the
	// Execution Queue modal, which asks the shared helper - so the same item
	// offered Send Now in one surface and showed nothing in the other. One
	// decision, computed once, read by both.
	const getForceSendContext = useCallback((item: QueuedItem): ForceSendEligibility | null => {
		const session = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
		if (!session) return null;
		// Read the setting at call time rather than closing over it, so this
		// callback keeps one identity and cannot hand back a stale answer after
		// the user toggles Forced Parallel Execution.
		return getForceSendEligibility(session, item, {
			forcedParallelEnabled: useSettingsStore.getState().forcedParallelExecution,
		});
	}, []);

	// Chat steering's counterpart to getForceSendContext above, and read by the same
	// surfaces for the same reason: one decision, computed once. Steering is the
	// inverse condition (the target tab must be BUSY, not idle), so the two are
	// mutually exclusive on any given card.
	const getSteerContext = useCallback((item: QueuedItem): SteerEligibility | null => {
		const session = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
		if (!session) return null;
		return getSteerEligibility(session, item);
	}, []);

	// This is used by context transfer to automatically send the transferred context to the agent
	const activeAiTabAutoSend = activeSession
		? getActiveTab(activeSession)?.autoSendOnActivate === true
		: false;
	useEffect(() => {
		if (!activeSession) return;

		const activeTab = getActiveTab(activeSession);
		if (!activeTab?.autoSendOnActivate) return;

		// Capture intended targets so we can verify they haven't changed after the delay
		const targetSessionId = activeSession.id;
		const targetTabId = activeTab.id;

		// Clear the flag first to prevent multiple sends
		updateAiTab(targetSessionId, targetTabId, (tab) => ({ ...tab, autoSendOnActivate: false }));

		// Trigger the send after a short delay to ensure state is settled
		// The inputValue and pendingMergedContext are already set on the tab
		const timeoutId = setTimeout(() => {
			// Verify the active session/tab still match the originally intended targets
			const currentSessions = useSessionStore.getState().sessions;
			const currentSession = currentSessions.find((s) => s.id === targetSessionId);
			if (!currentSession) return;
			const currentTab = getActiveTab(currentSession);
			if (currentSession.id !== activeSessionIdRef.current || currentTab?.id !== targetTabId)
				return;

			// Context transfer/merge may originate from an agent or CLI request.
			processInput(undefined, { querySource: 'auto' });
		}, 100);

		return () => clearTimeout(timeoutId);
		// The flag itself is a dependency too: a merge into the tab already on
		// screen sets it without changing the selection, and must still send.
	}, [activeSession?.id, activeSession?.activeTabId, activeAiTabAutoSend]);

	// Initialize activity tracker for per-session time tracking
	useActivityTracker(activeSessionId);

	// Multi-window: keep this window's active agent to one it owns, so a restored
	// window never shows the false "No agents" empty state while it holds agents.
	useWindowScopedActiveSession();

	// Multi-window: hydrate this window's left/right panel-collapse state from its
	// persisted per-window record on mount, and persist changes back (debounced),
	// so each window's collapsed panels survive an app restart.
	useWindowState();

	// Initialize global hands-on time tracker (persists to settings)
	// Tracks total time user spends actively using Maestro (5-minute idle timeout)
	useHandsOnTimeTracker(addTotalActiveTimeMs);

	// Auto Run achievement tracking (progress intervals, peak usage stats)
	useAutoRunAchievements({ activeBatchSessionIds, isLifecycleOwner });

	// "Quit when idle" watcher - quits the app once all operations finish once armed
	useQuitWhenIdle();
	// Quick Chat: run the floating window's conversation in this window's store.
	// Not on web-desktop, which has no Quick Chat window of its own.
	useQuickChatEngine(
		!isWebDesktop() && encoreFeatures.quickChat !== false,
		windowCtx?.isMainWindow ?? true
	);

	// Handler for switching to autorun tab - shows setup modal if no folder configured
	const handleSetActiveRightTab = useCallback(
		(tab: RightPanelTab) => {
			if (tab === 'autorun' && useSettingsStore.getState().autoRunDisabled) return;
			if (tab === 'autorun' && activeSession && !activeSession.autoRunFolderPath) {
				// No folder configured - show setup modal
				useModalStore.getState().openModal('autoRunSetup');
				// Still switch to the tab (it will show an empty state or the modal)
				setActiveRightTab(tab);
			} else {
				setActiveRightTab(tab);
			}
		},
		[activeSession]
	);

	// Auto Run handlers (extracted to useAutoRunHandlers hook)
	const {
		handleAutoRunFolderSelected,
		handleStartBatchRun,
		getDocumentTaskCount,
		handleAutoRunContentChange,
		handleAutoRunModeChange,
		handleAutoRunStateChange,
		handleAutoRunSelectDocument,
		handleAutoRunRefresh,
		handleAutoRunOpenSetup,
		handleAutoRunCreateDocument,
	} = useAutoRunHandlers({
		setSessions,
		setAutoRunDocumentList,
		setAutoRunDocumentTree,
		setAutoRunIsLoadingDocuments,
		setAutoRunSetupModalOpen: modalSetter('autoRunSetup'),
		setBatchRunnerModalOpen: modalSetter('batchRunner'),
		setActiveRightTab,
		setRightPanelOpen,
		setActiveFocus,
		setSuccessFlashNotification,
		autoRunDocumentList,
		startBatchRun,
	});

	// Wire up refs for useWizardHandlers (circular dep resolution)
	handleAutoRunRefreshRef.current = handleAutoRunRefresh;
	setInputValueRef.current = setInputValue;

	// Handler for marketplace import completion - refresh document list
	const handleMarketplaceImportComplete = useCallback(
		async (folderName: string) => {
			// Refresh the Auto Run document list to show newly imported documents
			if (activeSession?.autoRunFolderPath) {
				handleAutoRunRefresh();
			}
			notifyToast({
				type: 'success',
				title: 'Playbook Imported',
				message: `Successfully imported playbook to ${folderName}`,
			});
		},
		[activeSession?.autoRunFolderPath, handleAutoRunRefresh]
	);

	// File tree auto-refresh interval change handler (kept in App.tsx as it's not Auto Run specific)
	const handleAutoRefreshChange = useCallback(
		(interval: number) => {
			if (!activeSession) return;
			updateSessionWith(activeSession.id, (s) => ({ ...s, fileTreeAutoRefreshInterval: interval }));
		},
		[activeSession]
	);

	// handleToastSessionClick, deep link navigation - now in useSessionSwitchCallbacks hook

	// --- SESSION SORTING / STARRED (sidebarNavStore) ---
	// SidebarNavSync (mounted below) owns sidebarSessionEquality + sort/star
	// computation. SessionList and keyboard cycle/nav read the store.

	// --- KEYBOARD NAVIGATION ---
	// NOTE: useKeyboardNavigation is called further down, after showConfirmation
	// is available so starred jump handlers can be registered on the store.

	// --- MAIN KEYBOARD HANDLER ---
	// Extracted hook for main keyboard event listener (empty deps, uses ref pattern)
	const { keyboardHandlerRef, showSessionJumpNumbers } = useMainKeyboardHandler();
	usePluginKeybindings();

	// Cmd+Z / Cmd+Shift+Z fallback for text inputs (Edit menu omits the undo
	// role so the image annotator can claim Cmd+Z; this restores native
	// textarea/input undo in Electron on macOS).
	useTextEditorUndo();

	// Keeps the native File/View menus showing the user's real accelerators, and
	// replays menu clicks as keystrokes through the handler above.
	useAppMenuBridge();

	// Federation: follow the peer mirror and reconcile the membership of linked stations.
	usePeerMirrorBridge();
	// Federation: a lifted agent's settings changed here reach its host, and the host's come back.
	useLiftedAgentSettingsSync(isLifecycleOwner);
	// Every agent an earlier release moved onto a host comes home (hosting off), once per launch.
	useComeHome({ enabled: isLifecycleOwner, sessionsLoaded, onReport: showComeHomeNotice });

	// Persist sessions to electron-store using debounced persistence (reduces disk writes from 100+/sec to <1/sec during streaming)
	// The hook handles: debouncing, flush-on-unmount, flush-on-visibility-change, flush-on-beforeunload
	const { flushNow: flushSessionPersistence } = useDebouncedPersistence(initialLoadComplete);
	useEffect(() => {
		registerSessionPersistenceFlush(flushSessionPersistence);
		return () => registerSessionPersistenceFlush(null);
	}, [flushSessionPersistence]);

	// Session lifecycle operations (rename, delete, star, unread, groups persistence, nav tracking)
	// - provided by useSessionLifecycle hook (Phase 2H)
	const {
		handleSaveEditAgent,
		handleRenameTab,
		handleAutoNameTab,
		performDeleteSession,
		showConfirmation,
		toggleTabStar,
		toggleTabUnread,
		toggleUnreadFilter,
	} = useSessionLifecycle({
		flushSessionPersistence,
		setRemovedWorktreePaths,
		pushNavigation,
	});

	// Register jump/confirm for closed starred activation (store.activateStarredItem).
	useEffect(() => {
		useSidebarNavStore.getState().registerStarredHandlers({
			onJumpToStarredSession: handleJumpToStarredSession,
			showConfirmation,
		});
	}, [handleJumpToStarredSession, showConfirmation]);

	// NOTE: Theme CSS variables and scrollbar fade animations are now handled by useThemeStyles hook
	// NOTE: Main keyboard handler is now provided by useMainKeyboardHandler hook
	// NOTE: Sync selectedSidebarIndex with activeSessionId is now handled by useKeyboardNavigation hook

	// NOTE: File tree scroll restore is now handled by useFileExplorerEffects hook (Phase 2.6)

	// Navigation history tracking - provided by useSessionLifecycle hook (Phase 2H)

	// Auto Run document loading (list, tree, task counts, file watching)
	useAutoRunDocumentLoader();

	// NOTE: Auto Run document loading and file watching are now handled by useAutoRunDocumentLoader hook

	// --- ACTIONS ---
	// cycleSession - event-time getState() via useCycleSession (nav/starred from sidebarNavStore)
	const { cycleSession, jumpToCycleRow } = useCycleSession({
		handleOpenGroupChat,
		ownsSession,
	});

	// Tab tiling (split panes): Ctrl+Cmd pane focus / split / close / zoom /
	// rebalance handlers. All act only on the active window's active tab group and
	// no-op when nothing is tiled. Dispatched by the main keyboard handler.
	const tilingShortcuts = useTilingShortcuts();

	// --- KEYBOARD NAVIGATION ---
	// Sidebar arrow-key navigation, panel focus, Enter-to-activate. Sort/nav/starred
	// come from sidebarNavStore (no App subscription).
	const groupChatsExpanded = useSettingsStore((s) => s.groupChatsExpanded);
	// Arrow nav needs both: the flag to know the section is closed, and the setter
	// to open it when the cursor crosses into it.
	const ungroupedCollapsed = useSettingsStore((s) => s.ungroupedCollapsed);
	const setUngroupedCollapsed = useSettingsStore((s) => s.setUngroupedCollapsed);
	const groupChatSortAlphabetical = useSettingsStore((s) => s.groupChatSortAlphabetical);
	const starredSessionsCollapsed = useSettingsStore((s) => s.starredSessionsCollapsed);
	const { setGroupChatsExpanded, setStarredSessionsCollapsed } = useSettingsStore.getState();
	const {
		handleSidebarNavigation,
		handleTabNavigation,
		handleEnterToActivate,
		handleEscapeInMain,
	} = useKeyboardNavigation({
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
		starredSectionCollapsed: starredSessionsCollapsed,
		setStarredSectionCollapsed: setStarredSessionsCollapsed,
		groupChats,
		handleOpenGroupChat,
		groupChatsExpanded,
		setGroupChatsExpanded,
		groupChatSortAlphabetical,
		showUnreadAgentsOnly,
		ungroupedCollapsed,
		setUngroupedCollapsed,
	});

	// goToUnreadTab - jump to the next/previous agent with unread tabs, clearing
	// current agent's unreads. Both directions share this body so the forward
	// chord (Opt+Cmd+Down) and the backward one (second press of Opt+Cmd+Up)
	// cannot drift on ordering or clear semantics.
	const goToUnreadTab = useCallback(
		(direction: UnreadNavDirection): UnreadJump => {
			const currentActiveId = useSessionStore.getState().activeSessionId;
			// Read the order at EVENT time rather than closing over it: the Left Bar
			// re-sorts as agents go busy, and a captured list walks to whatever was
			// on screen when this callback was last built.
			const sortedSessions = useSidebarNavStore.getState().sortedSessions;
			// Treat a tab with an active inline wizard as a draft target: an unfinished
			// wizard is meant to be completed into an Auto Run doc, so the navigation
			// should stop on it just like any other draft.
			const result = findUnreadSessionInDirection(
				sortedSessions,
				currentActiveId,
				direction,
				isWizardActiveForTab
			);

			// Clear current agent's unread tabs
			if (result.clearedCurrent) {
				updateSessionWith(currentActiveId, (s) => ({
					...s,
					aiTabs: s.aiTabs.map((t) => (t.hasUnread ? { ...t, hasUnread: false } : t)),
				}));
			}

			if (result.jumped && result.targetSessionId) {
				setActiveSessionId(result.targetSessionId);
				const targetTabId = result.targetTabId;
				if (targetTabId) {
					updateSessionWith(result.targetSessionId, (s) => ({ ...s, activeTabId: targetTabId }));
				}
				return {
					jumped: true,
					agentSessionId: result.targetSessionId,
					...(targetTabId ? { tabId: targetTabId } : {}),
				};
			}
			showSuccessFlash('No unread or draft tabs');
			return { jumped: false };
		},
		[setActiveSessionId, showSuccessFlash, isWizardActiveForTab]
	);

	// The voice Operator's "next unread" walks the same way as the shortcut.
	useEffect(() => {
		registerGoToUnread(goToUnreadTab);
		return () => registerGoToUnread(null);
	}, [goToUnreadTab]);

	// `maestro-cli nav agent` and the voice Operator's "next agent" cycle the same way as Cmd+],
	// and "agent three" counts the same rows.
	useEffect(() => {
		registerCycleAgent({ cycle: cycleSession, jumpTo: jumpToCycleRow });
		return () => registerCycleAgent(null);
	}, [cycleSession, jumpToCycleRow]);

	const goToNextUnreadTab = useCallback(() => goToUnreadTab('next'), [goToUnreadTab]);
	const goToPreviousUnreadTab = useCallback(() => goToUnreadTab('previous'), [goToUnreadTab]);

	// showConfirmation, performDeleteSession - provided by useSessionLifecycle hook (Phase 2H)
	// deleteSession, deleteWorktreeGroup - provided by useSessionCrud hook

	// addNewSession, createNewSession - provided by useSessionCrud hook

	// handleWizardLaunchSession now in useWizardHandlers hook

	// toggleInputMode - extracted to useInputMode hook (Tier 3A)
	const { toggleInputMode } = useInputMode({ setTabCompletionOpen, setSlashCommandOpen });

	// toggleUnreadFilter, toggleTabStar, toggleTabUnread - provided by useSessionLifecycle hook (Phase 2H)

	// toggleGlobalLive, restartWebServer - extracted to useLiveMode hook (Tier 3B)

	// --- REMOTE HANDLERS (remote command processing, SSH name mapping) ---
	const { handleQuickActionsToggleRemoteControl, sessionSshRemoteNames } = useRemoteHandlers({
		sessionsRef,
		customAICommandsRef,
		speckitCommandsRef,
		openspecCommandsRef,
		bmadCommandsRef,
		toggleGlobalLive,
		isLiveMode,
		sshRemoteConfigs,
	});

	// handleViewGitDiff - extracted to useModalHandlers (Tier 3C)

	// startRenamingSession, finishRenamingSession - provided by useSessionCrud hook

	// handleDragStart, handleDragOver - provided by useSessionCrud hook

	// Note: processInput has been extracted to useInputProcessing hook (see line ~2128)

	// Note: handleRemoteCommand effect extracted to useRemoteHandlers hook (Phase 2K)

	// Tour actions (right panel control from tour overlay) - extracted to useTourActions hook
	useTourActions();

	// Idle notification - fires configured command when all agents/batches finish
	useIdleNotification();

	// Restart-when-idle - installs a downloaded update once the app is idle
	useRestartWhenIdle();
	// Automatic updates (opt-in) - restarts into a downloaded update once no work would be lost
	useAutoInstallUpdates();

	// Queue processing - narrow idle-queue signature (not full sessions) so
	// streaming updates do not re-render MaestroConsoleInner
	const { processQueuedItem } = useQueueProcessing({
		conductorProfile,
		customAICommandsRef,
		speckitCommandsRef,
		openspecCommandsRef,
		bmadCommandsRef,
	});
	// Bridge: keep the original processQueuedItemRef in sync
	processQueuedItemRef.current = processQueuedItem;

	// handleInterrupt - provided by useInterruptHandler hook
	const { handleInterrupt } = useInterruptHandler({
		cancelPendingSynopsis,
		processQueuedItem,
	});

	// --- FILE TREE MANAGEMENT ---
	// Extracted hook for file tree operations (refresh, git state, filtering)
	const { refreshFileTree, refreshGitFileState, cancelFileTreeLoad, filteredFileTree } =
		useFileTreeManagement({
			sessionsRef,
			setSessions,
			activeSessionId,
			mentionOpen: atMentionOpen,
			// PERF: Omit activeSession - hook self-sources fileTree. Chrome equality
			// deliberately excludes fileTree; passing that slice would stale the panel.
			rightPanelRef,
			sshRemoteIgnorePatterns: appSettings.sshRemoteIgnorePatterns,
			sshRemoteHonorGitignore: appSettings.sshRemoteHonorGitignore,
			localIgnorePatterns: appSettings.localIgnorePatterns,
			localHonorGitignore: appSettings.localHonorGitignore,
			fileExplorerMaxDepth: appSettings.fileExplorerMaxDepth,
			fileExplorerMaxEntries: appSettings.fileExplorerMaxEntries,
			sshReduceEntryCapEnabled: appSettings.sshReduceEntryCapEnabled,
			sshReduceEntryCapFraction: appSettings.sshReduceEntryCapFraction,
		});

	// --- FILE EXPLORER EFFECTS ---
	// Extracted hook for file explorer side effects and keyboard navigation (Phase 2.6)
	const { stableFileTree, handleMainPanelFileClick } = useFileExplorerEffects({
		sessionsRef,
		activeSessionIdRef,
		fileTreeContainerRef,
		fileTreeKeyboardNavRef,
		filteredFileTree,
		tabCompletionOpen,
		toggleFolder,
		handleFileClick,
		handleOpenFileTab,
	});

	// --- REMOTE EVENT LISTENERS (extracted to useAppRemoteEventListeners hook) ---
	useAppRemoteEventListeners({
		sessionsRef,
		setActiveSessionId,
		setSessions,
		setGroups,
		handleOpenFileTab,
		refreshFileTree,
		handleAutoRunRefresh,
		startBatchRun,
		stopBatchRun,
		resumeAfterError: resumeAutoRunAfterError,
		skipCurrentDocument: skipCurrentAutoRunDocument,
		abortBatchOnError: abortAutoRunBatchOnError,
		tabContextOps: { summarizeTab, previewContinuity, mergeTabContext, transferTabContext },
	});

	/*
	 * --- CODEX FOLLOWUP CHIPS ---
	 *
	 * A clicked `:codex-followup` chip in a Codex transcript. It arrives as an
	 * event rather than a callback because `LogItem` renders `<MarkdownRenderer>`
	 * at six call sites - see `services/codexFollowup.ts` for that reasoning.
	 *
	 * The request names the conversation it was drawn in, and that is CHECKED
	 * here rather than trusted. A chip is only drawn in the tab on screen, so a
	 * mismatch means the store moved between the click and this handler, and the
	 * prompt is agent-authored: putting one into a conversation that never
	 * offered it is not something the user can take back. A moved conversation
	 * therefore degrades to a prefill and says why - the prompt is still in front
	 * of them, and pressing Enter stays their decision.
	 *
	 * The send path pins its target explicitly, the same way `useSessionRecovery`
	 * re-sends a failed prompt, so the dispatch cannot drift to another tab
	 * between here and the spawn.
	 */
	const handleTargetedTabAction = (
		request: CodexFollowupRequest | undefined,
		options: {
			draftMode: 'off' | 'shell';
			movedDetail: string;
			onSend: (
				resolution: { sessionId: string; tabId: string; prompt: string },
				session: Session | undefined
			) => void;
		}
	) => {
		const session = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
		const resolution = resolveCodexFollowup(request, {
			activeSessionId: session?.id ?? null,
			activeTabId: session ? (getActiveTab(session)?.id ?? null) : null,
		});

		if (resolution.action === 'ignore') return;

		if (resolution.action === 'send') {
			options.onSend(resolution, session);
			return;
		}

		// `loadAiDraft` writes the text, the command mode and the owning tab in one
		// go, so prefilling never drops an agent prompt into a bang composer or vice versa.
		useComposerInputStore
			.getState()
			.loadAiDraft(resolution.tabId, resolution.prompt, options.draftMode);
		inputRef.current?.focus();

		if (resolution.movedAway) {
			notifyCenterFlash({
				message: 'Conversation moved',
				detail: options.movedDetail,
				color: 'yellow',
			});
		}
	};

	useEventListener(CODEX_FOLLOWUP_EVENT, (event) => {
		handleTargetedTabAction((event as CustomEvent<CodexFollowupRequest>).detail, {
			draftMode: 'off',
			movedDetail: 'The follow-up is in the composer, not sent.',
			onSend: (resolution) => {
				processInputRef.current(resolution.prompt, {
					sessionId: resolution.sessionId,
					tabId: resolution.tabId,
				});
			},
		});
	});

	// Run uses the same path as a typed !command. A click from a different
	// conversation prefills the composer. A terminal command can only come from
	// a visible AI pane in this conversation.
	useEventListener(CODE_FENCE_COMMAND_EVENT, (event) => {
		const request = (event as CustomEvent<CodeFenceCommandRequest>).detail;
		if (request?.mode === 'terminal') {
			const session = selectActiveSession(useSessionStore.getState());
			if (
				!request.command.trim() ||
				!session ||
				request.sessionId !== session.id ||
				isWebDesktop() ||
				useGroupChatStore.getState().activeGroupChatId
			)
				return;
			const group = session.tabGroups?.find((item) => item.id === session.activeGroupId);
			const visible = group ? collectLeafTabRefs(group.layout) : [resolveActiveTabRef(session)];
			if (visible.some((tab) => tab?.type === 'ai' && tab.id === request.tabId)) {
				openTerminalForCommand(session, request.command);
			}
			return;
		}

		handleTargetedTabAction(
			request && {
				prompt: request.command,
				sessionId: request.sessionId,
				tabId: request.tabId,
				mode: request.mode === 'run' ? 'send' : 'prefill',
			},
			{
				draftMode: 'shell',
				movedDetail: 'The command is in the composer, not run.',
				onSend: (resolution, session) => {
					if (session) {
						void dispatchShellCommand({
							session,
							tabId: resolution.tabId,
							command: resolution.prompt,
						});
					}
				},
			}
		);
	});

	// Plugin `sessions.focus` writes main's store,
	// which is invisible to the live renderer store - apply it via canonical helpers.
	usePluginFocusRequestListener();

	// --- GROUP MANAGEMENT ---
	// Extracted hook for group CRUD operations (toggle, rename, create, drag-drop)
	const {
		toggleGroup,
		toggleGroupHidden,
		startRenamingGroup,
		finishRenamingGroup,
		createNewGroup,
		setGroupParent,
		handleCloseCreateGroupModal,
		handleDropOnGroup,
		handleDropOnUngrouped,
		modalState: groupModalState,
	} = useGroupManagement({
		groups,
		setGroups,
		setSessions,
		draggingSessionId,
		setDraggingSessionId,
		editingGroupId,
		setEditingGroupId,
	});

	// Destructure group modal state for use in JSX
	const { createGroupModalOpen, createGroupParentId, setCreateGroupModalOpen } = groupModalState;

	// Session CRUD operations (create, delete, rename, bookmark, drag-drop, group-move)
	const {
		addNewSession,
		createNewSession,
		deleteSession,
		deleteWorktreeGroup,
		startRenamingSession,
		finishRenamingSession,
		toggleBookmark,
		handleDragStart,
		handleDragOver,
		handleCreateGroupAndMove,
		handleGroupCreated,
		clearPendingMoveToGroup,
	} = useSessionCrud({
		flushSessionPersistence,
		setRemovedWorktreePaths,
		showConfirmation,
		inputRef,
		setCreateGroupModalOpen,
		processInputRef,
	});

	const handleCloseGroupCreation = useCallback(() => {
		clearPendingMoveToGroup();
		handleCloseCreateGroupModal();
	}, [clearPendingMoveToGroup, handleCloseCreateGroupModal]);

	// Prompt Composer modal handlers - extracted to usePromptComposerHandlers hook
	const {
		handlePromptComposerSubmit,
		handlePromptComposerSend,
		handlePromptToggleTabSaveToHistory,
		handlePromptToggleTabReadOnlyMode,
		handlePromptToggleTabShowThinking,
		handlePromptToggleEnterToSend,
	} = usePromptComposerHandlers({
		handleSendGroupChatMessage,
		processInput,
		setInputValue,
	});

	// Quick Actions modal handlers - extracted to useQuickActionsHandlers hook
	const {
		handleQuickActionsToggleReadOnlyMode,
		handleQuickActionsToggleTabEnterToSend,
		handleQuickActionsToggleTabShowThinking,
		handleQuickActionsRefreshGitFileState,
		handleQuickActionsDebugReleaseQueuedItem,
		handleQuickActionsToggleMarkdownEditMode,
		handleQuickActionsSummarizeAndContinue,
		handleQuickActionsAutoRunResetTasks,
		handleQuickActionsToggleAutoRunExpanded,
		handleQuickActionsClearActiveTerminal,
		handleQuickActionsFocusActiveTab,
		handleQuickActionsCloseCurrentTab,
		handleQuickActionsMoveTabToFirst,
		handleQuickActionsMoveTabToLast,
		handleQuickActionsCopyTabContext,
		handleQuickActionsExportTabHtml,
		handleQuickActionsPublishTabGist,
	} = useQuickActionsHandlers({
		refreshGitFileState,
		refreshWorktreeState,
		mainPanelRef,
		rightPanelRef,
		handleSummarizeAndContinue,
		processQueuedItem,
		handleCloseCurrentTab,
		handleCopyContext,
		handleExportHtml,
		handlePublishTabGist,
		handleReloadFileTab,
	});

	// Queue browser handlers - extracted to useQueueHandlers hook
	const {
		handleRemoveQueueItem,
		handleSwitchQueueSession,
		handleReorderQueueItems,
		handleTogglePauseQueueItem,
		handleEditQueueItem,
		handleForceSendQueueItem,
		handleSteerQueueItem,
		handleMergeQueueItem,
	} = useQueueHandlers({ processQueuedItem });

	// Force Send from the inline chat list: the item always belongs to the active
	// agent, so this is the queue browser's handler with the session pinned.
	const handleForceSendQueuedItem = useCallback(
		(itemId: string) => {
			const sessionId = activeSessionIdRef.current;
			if (sessionId) handleForceSendQueueItem(sessionId, itemId);
		},
		[handleForceSendQueueItem]
	);

	// Steering from the inline chat list: same shape as Force Send above, with the
	// session pinned to the active agent.
	const handleSteerQueuedItem = useCallback(
		(itemId: string) => {
			const sessionId = activeSessionIdRef.current;
			if (!sessionId) return;
			// Nothing here needs the result - the handler reports to the user with a
			// toast - but the rejection still needs an owner so a dead channel cannot
			// surface as an unhandled promise crash report.
			void handleSteerQueueItem(sessionId, itemId);
		},
		[handleSteerQueueItem]
	);

	// Symphony contribution handler - extracted to useSymphonyContribution hook
	const { handleStartContribution } = useSymphonyContribution({
		startBatchRun,
		inputRef,
	});

	// Update keyboardHandlerRef synchronously during render (before effects run)
	// This must be placed after all handler functions and state are defined to avoid TDZ errors
	// The ref is provided by useMainKeyboardHandler hook
	keyboardHandlerRef.current = {
		shortcuts,
		activeFocus,
		activeRightTab,
		handleOpenBatchRunner: modalOpener('batchRunner'),
		selectedSidebarIndex,
		activeSessionId,
		quickActionOpen,
		settingsModalOpen,
		shortcutsHelpOpen,
		newInstanceModalOpen,
		aboutModalOpen,
		processMonitorOpen,
		logViewerOpen,
		createGroupModalOpen,
		confirmModalOpen,
		renameInstanceModalOpen,
		renameGroupModalOpen,
		// activeSession resolved at event time via selectActiveSession(getState())
		fileTreeFilter,
		fileTreeFilterOpen,
		fileTreeFilterInputRef,
		gitDiffPreview,
		gitLogOpen,
		lightboxImage,
		hasOpenLayers,
		hasOpenModal,
		// visibleSessions / sortedSessions: event-time via sidebarNavStore (see handler)
		get visibleSessions() {
			return useSidebarNavStore.getState().visibleSessions;
		},
		get sortedSessions() {
			return useSidebarNavStore.getState().sortedSessions;
		},
		groups,
		bookmarksCollapsed,
		leftSidebarOpen,
		editingSessionId,
		editingGroupId,
		markdownEditMode,
		chatRawTextMode,
		defaultSaveToHistory,
		defaultShowThinking,
		setSessions,
		setLeftSidebarOpen,
		setRightPanelOpen,
		addNewSession,
		deleteSession,
		setQuickActionInitialMode,
		setQuickActionOpen,
		cycleSession,
		toggleInputMode,
		setShortcutsHelpOpen: modalSetter('shortcutsHelp'),
		setSettingsModalOpen,
		setSettingsTab,
		setActiveRightTab,
		handleSetActiveRightTab,
		setActiveFocus,
		setBookmarksCollapsed,
		setGroups,
		setSelectedSidebarIndex,
		setActiveSessionId,
		handleViewGitDiff,
		setGitLogOpen: modalSetter('gitLog'),
		setActiveAgentSessionId,
		setAgentSessionsOpen,
		setMemoryViewerOpen: modalSetter('memoryViewer'),
		setLogViewerOpen: modalSetter('logViewer'),
		setProcessMonitorOpen: modalSetter('processMonitor'),
		setUsageDashboardOpen: modalSetter('usageDashboard'),
		handleQuickActionsRefreshGitFileState,
		logsEndRef,
		inputRef,
		terminalOutputRef,
		sidebarContainerRef,
		createTab,
		closeTab,
		reopenUnifiedClosedTab,
		getActiveTab,
		setRenameTabId,
		setRenameTabInitialName,
		// Wizard tab close support - for confirmation modal before closing wizard tabs
		hasActiveWizard,
		performTabClose,
		setConfirmModalOpen: modalSetter('confirm'),
		setConfirmModalMessage,
		setConfirmModalOnConfirm,
		setRenameTabModalOpen,
		navigateToNextTab,
		navigateToPrevTab,
		navigateToTabByIndex,
		navigateToLastTab,
		navigateToUnifiedTabByIndex,
		navigateToLastUnifiedTab,
		navigateToNextUnifiedTab,
		navigateToPrevUnifiedTab,
		navigateToClosestTerminalTab,
		setFileTreeFilterOpen,
		isShortcut,
		isTabShortcut,
		isPaneShortcut,
		tilingShortcuts,
		handleNavBack,
		handleNavForward,
		toggleUnreadFilter,
		setTabSwitcherOpen: modalSetter('tabSwitcher'),
		showUnreadOnly,
		stagedImages,
		handleSetLightboxImage,
		setMarkdownEditMode,
		setChatRawTextMode,
		toggleTabStar,
		toggleTabUnread,
		setPromptComposerOpen: modalSetter('promptComposer'),
		openWizardModal,
		rightPanelRef,
		setFuzzyFileSearchOpen: modalSetter('fuzzyFileSearch'),
		setMarketplaceModalOpen: modalSetter('marketplace'),
		setSymphonyModalOpen: modalSetter('symphony'),
		setDirectorNotesOpen: modalSetter('directorNotes'),
		setCueModalOpen: modalSetter('cueModal'),
		encoreFeatures,
		setShowNewGroupChatModal: modalSetter('newGroupChat'),
		deleteGroupChatWithConfirmation,
		// Group chat context
		activeGroupChatId,
		groupChatInputRef,
		groupChatMessagesRef,
		flushGroupChatDraft,
		groupChatStagedImages,
		setGroupChatRightTab,
		// Navigation handlers from useKeyboardNavigation hook
		handleSidebarNavigation,
		handleTabNavigation,
		handleEnterToActivate,
		handleEscapeInMain,
		// Agent capabilities
		hasActiveSessionCapability,

		// Merge session modal and send to agent modal
		setMergeSessionModalOpen: modalSetter('mergeSession'),
		setSendToAgentModalOpen: modalSetter('sendToAgent'),
		// Summarize and continue (getter: evaluated lazily only when shortcut fires)
		get canSummarizeActiveTab() {
			return computeCanSummarizeActiveTab();
		},
		summarizeAndContinue: handleSummarizeAndContinue,

		// Keyboard mastery gamification
		recordShortcutUsage,
		onKeyboardMasteryLevelUp,

		// Edit agent modal
		setEditAgentSession,
		setEditAgentModalOpen: modalSetter('editAgent'),

		// Execution queue browser (Cmd+Shift+X)
		handleOpenQueueBrowser: modalOpener('queueBrowser'),

		// Bulk tab close handlers
		handleCloseAllTabs,
		handleCloseOtherTabs,
		handleCloseTabsLeft,
		handleCloseTabsRight,

		// Close current tab (Cmd+W) - works with both file and AI tabs
		handleCloseCurrentTab,

		// Terminal tab handlers for keyboard shortcuts (Phase 9)
		handleOpenTerminalTab,
		handleSelectTerminalTab,
		handleCloseTerminalTab,
		mainPanelRef,

		// AI tab handler for keyboard shortcut (Cmd+T)
		handleNewTab,

		// File tab handler for keyboard shortcut (Alt+N)
		handleNewFileTab,

		// Browser tab handler for keyboard shortcut (Cmd+B)
		handleNewBrowserTab,

		// Session bookmark toggle
		toggleBookmark,

		// Unread agents filter toggle
		toggleShowUnreadAgentsOnly: useUIStore.getState().toggleShowUnreadAgentsOnly,

		// Next unread tab navigation
		goToNextUnreadTab,
		goToPreviousUnreadTab,
	};

	// NOTE: File explorer effects (flat file list, pending jump path, scroll, keyboard nav) are
	// now handled by useFileExplorerEffects hook (Phase 2.6)

	// Wizard handlers (handleWizardComplete, handleWizardLetsGo, handleToggleWizardShowThinking)
	// now in useWizardHandlers hook

	// ============================================================================
	// PROPS HOOKS FOR MAJOR COMPONENTS
	// These hooks memoize the props objects for MainPanel, SessionList, and RightPanel
	// to prevent re-evaluating 50-100+ props on every state change.
	// ============================================================================

	// NOTE: stableFileTree is now provided by useFileExplorerEffects hook (Phase 2.6)

	// Bind user's context warning thresholds to getContextColor so the header bar
	// colors match the bottom warning sash thresholds from settings.
	const boundGetContextColor: typeof getContextColor = useCallback(
		(usage, th) =>
			getContextColor(
				usage,
				th,
				contextManagementSettings.contextWarningYellowThreshold,
				contextManagementSettings.contextWarningRedThreshold
			),
		[
			contextManagementSettings.contextWarningYellowThreshold,
			contextManagementSettings.contextWarningRedThreshold,
		]
	);

	const handleOpenOutputSearch = useCallback(() => {
		// Find is scoped per chat window (agent+AI-tab, or active group chat).
		const key = getActiveOutputSearchKey();
		if (key) useUIStore.getState().setOutputSearchOpen(key, true);
	}, []);

	const mainPanelProps = useMainPanelProps({
		logViewerOpen,
		agentSessionsOpen,
		memoryViewerOpen,
		activeAgentSessionId,
		activeTabId: activeSession?.activeTabId,
		theme,
		isMobileLandscape,
		stagedImages,
		commandHistoryOpen,
		commandHistoryFilter,
		commandHistorySelectedIndex,
		slashCommandOpen,
		slashCommands: allSlashCommands,
		selectedSlashCommandIndex,
		tabCompletionOpen,
		tabCompletionSuggestions,
		selectedTabCompletionIndex,
		tabCompletionFilter,
		atMentionOpen,
		atMentionFilter,
		atMentionStartIndex,
		atMentionItems,
		atMentionCounts,
		atMentionCategory,
		selectedAtMentionIndex,
		currentSessionBatchState: currentSessionBatchState ?? undefined,
		fileTree: stableFileTree,
		isWorktreeChild: !!activeSession?.parentSessionId,
		summarizeProgress,
		summarizeResult,
		summarizeStartTime: startTime,
		isSummarizing: summarizeState === 'summarizing',
		mergeProgress,
		mergeStartTime,
		isMerging: mergeState === 'merging',
		mergeSourceName,
		mergeTargetName,
		ghCliAvailable,
		setGitDiffPreview,
		setLogViewerOpen: modalSetter('logViewer'),
		setAgentSessionsOpen,
		setMemoryViewerOpen: modalSetter('memoryViewer'),
		setActiveAgentSessionId,
		setInputValue,
		setStagedImages,
		setLightboxImage: handleSetLightboxImage,
		setCommandHistoryOpen,
		setCommandHistoryFilter,
		setCommandHistorySelectedIndex,
		setSlashCommandOpen,
		setSelectedSlashCommandIndex,
		setTabCompletionOpen,
		setSelectedTabCompletionIndex,
		setTabCompletionFilter,
		setAtMentionOpen,
		setAtMentionFilter,
		setAtMentionStartIndex,
		setSelectedAtMentionIndex,
		setAtMentionCategory,
		setGitLogOpen: modalSetter('gitLog'),
		inputRef,
		logsEndRef,
		terminalOutputRef,
		onResumeAgentSession: handleResumeSession,
		onNewAgentSession: handleNewAgentSession,
		toggleInputMode,
		processInput,
		handleInterrupt,
		handleInputKeyDown,
		handlePaste,
		handleDrop,
		onUploadFiles: handleUploadFiles,
		getContextColor: boundGetContextColor,
		setActiveSessionId,
		onStopBatchRun: handleStopBatchRun,
		onDeleteLog: handleDeleteLog,
		onRemoveQueuedItem: handleRemoveQueuedItem,
		onTogglePauseQueuedItem: handleToggleQueuedItemPause,
		onMergeQueuedItem: handleMergeQueuedItem,
		onEditQueuedItem: handleEditQueuedItem,
		onReorderQueuedItem: handleReorderQueuedItem,
		onForceSendQueuedItem: handleForceSendQueuedItem,
		forcedParallelEnabled: appSettings.forcedParallelExecution,
		getForceSendContext,
		getSteerContext,
		onSteerQueuedItem: handleSteerQueuedItem,
		onOpenQueueBrowser: modalOpener('queueBrowser'),
		onTabSelect: handleTabSelect,
		onTabClose: handleTabClose,
		onNewTab: handleNewTab,
		onRequestTabRename: handleRequestTabRename,
		onTabReorder: handleTabReorder,
		onUnifiedTabReorder: handleUnifiedTabReorder,
		onUpdateTabByClaudeSessionId: handleUpdateTabByClaudeSessionId,
		onTabStar: handleTabStar,
		onTabMarkUnread: handleTabMarkUnread,
		onToggleTabReadOnlyMode: handleToggleTabReadOnlyMode,
		onToggleTabSaveToHistory: handleToggleTabSaveToHistory,
		onToggleTabShowThinking: handleToggleTabShowThinking,
		onToggleTabEnterToSend: handleToggleTabEnterToSend,
		onToggleUnreadFilter: toggleUnreadFilter,
		onOpenTabSearch: modalOpener('tabSwitcher'),
		onOpenOutputSearch: handleOpenOutputSearch,
		onCloseAllTabs: handleCloseAllTabs,
		onCloseOtherTabs: handleCloseOtherTabs,
		onCloseTabsLeft: handleCloseTabsLeft,
		onCloseTabsRight: handleCloseTabsRight,
		onCloseTabGroup: handleCloseTabGroup,
		onFileTabSelect: handleSelectFileTab,
		onFileTabClose: handleCloseFileTab,
		onFileTabRename: handleRequestFileTabRename,
		onNewFileTab: handleNewFileTab,
		onNewBrowserTab: handleNewBrowserTab,
		onBrowserTabSelect: handleSelectBrowserTab,
		onBrowserTabClose: handleCloseBrowserTab,
		onBrowserTabRename: handleRequestBrowserTabRename,
		onBrowserTabResetName: handleResetBrowserTabName,
		onBrowserTabUpdate: handleUpdateBrowserTab,
		onNewTerminalTab: handleOpenTerminalTab,
		onTerminalTabSelect: handleSelectTerminalTab,
		onTerminalTabClose: handleCloseTerminalTab,
		onTerminalTabRename: handleRequestTerminalTabRename,
		onTerminalTabConfigureStartupCommand: handleRequestTerminalTabConfigureStartupCommand,
		onFileTabEditModeChange: handleFileTabEditModeChange,
		onFileTabEditContentChange: handleFileTabEditContentChange,
		onFileTabScrollPositionChange: handleFileTabScrollPositionChange,
		onFileTabSearchQueryChange: handleFileTabSearchQueryChange,
		onReloadFileTab: handleReloadFileTab,
		onScrollPositionChange: handleScrollPositionChange,
		onAtBottomChange: handleAtBottomChange,
		onInputBlur: handleMainPanelInputBlur,
		onComposerFocus: handleMainPanelInputFocus,
		onOpenPromptComposer: modalOpener('promptComposer'),
		onReplayMessage: handleReplayMessage,
		onForkConversation: handleForkConversation,
		onSessionRecover: handleSessionRecover,
		isRecoveringSession,
		sessionRecoveryError,
		onFileClick: handleMainPanelFileClick,
		onNavigateBack: handleFileTabNavigateBack,
		onNavigateForward: handleFileTabNavigateForward,
		onNavigateToIndex: handleFileTabNavigateToIndex,
		onClearFilePreviewHistory: handleClearFilePreviewHistory,
		onClearAgentError: handleClearAgentErrorForMainPanel,
		onShowAgentErrorModal: handleShowAgentErrorModal,
		showFlashNotification: showSuccessFlash,
		onOpenFuzzySearch: modalOpener('fuzzyFileSearch'),
		onOpenWorktreeConfig: handleOpenWorktreeConfig,
		onOpenCreatePR: modalOpener('createPR'),
		onSummarizeAndContinue: handleSummarizeAndContinue,
		onMergeWith: handleMergeWith,
		onSendToAgent: handleOpenSendToAgentModal,
		onCopyContext: handleCopyContext,
		onExportHtml: handleExportHtml,
		onPublishTabGist: handlePublishTabGist,
		onCopyText: handleCopyText,
		onPublishTextAsGist: handlePublishTextAsGist,
		onSendTextToAgent: handleSendTextToAgent,
		cancelTab,
		cancelMergeTab,
		setGistPublishModalOpen,
		handleOpenBrowserTabAt,
		handleExitWizard,
		cancelInlineWizardTurn: handleStopWizardTurn,
		onWizardComplete: handleWizardComplete,
		onWizardCompleteAndStartAutoRun: handleWizardCompleteAndStartAutoRun,
		onWizardLetsGo: handleWizardLetsGo,
		onWizardRetry: handleWizardRetry,
		onWizardClearError: handleWizardClearError,
		onToggleWizardShowThinking: handleToggleWizardShowThinking,
		refreshFileTree,
		onOpenSavedFileInTab: handleOpenFileTab,
	});
	const sessionListProps = useSessionListProps({
		theme,
		isLiveMode,
		webInterfaceUrl,
		showSessionJumpNumbers,
		sidebarContainerRef,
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
		onCreateGroupAndMove: handleCreateGroupAndMove,
		addNewSession,
		onDeleteSession: deleteSession,
		onDeleteWorktreeGroup: deleteWorktreeGroup,
		onEditAgent: handleEditAgent,
		onOpenCreatePR: handleOpenCreatePRSession,
		onQuickCreateWorktree: handleQuickCreateWorktree,
		onOpenWorktreeConfig: handleOpenWorktreeConfigSession,
		onDeleteWorktree: handleDeleteWorktreeSession,
		onToggleWorktreeExpanded: handleToggleWorktreeExpanded,
		handleConfigureCue,
		maestroCueEnabled: encoreFeatures.maestroCue,
		openWizard: openWizardModal,
		openFeedback: handleOpenFeedbackModal,
		startTour: handleStartTour,
		onOpenGroupChat: handleOpenGroupChat,
		onNewGroupChat: handleNewGroupChat,
		onEditGroupChat: handleEditGroupChat,
		onRenameGroupChat: handleOpenRenameGroupChatModal,
		onDeleteGroupChat: handleOpenDeleteGroupChatModal,
		onArchiveGroupChat: handleArchiveGroupChat,
		onDeleteAllArchivedGroupChats: handleDeleteAllArchivedGroupChats,
	});

	const rightPanelProps = useRightPanelProps({
		theme,
		fileTreeContainerRef,
		fileTreeFilterInputRef,
		setActiveRightTab: handleSetActiveRightTab,
		toggleFolder,
		toggleFolderRecursive,
		handleFileClick,
		expandAllFolders,
		collapseAllFolders,
		updateSessionWorkingDirectory,
		refreshFileTree,
		cancelFileTreeLoad,
		onAutoRefreshChange: handleAutoRefreshChange,
		onShowFlash: showSuccessFlash,
		onAutoRunContentChange: handleAutoRunContentChange,
		onAutoRunModeChange: handleAutoRunModeChange,
		onAutoRunStateChange: handleAutoRunStateChange,
		onAutoRunSelectDocument: handleAutoRunSelectDocument,
		onAutoRunCreateDocument: handleAutoRunCreateDocument,
		onAutoRunRefresh: handleAutoRunRefresh,
		onAutoRunOpenSetup: handleAutoRunOpenSetup,
		currentSessionBatchState: currentSessionBatchState ?? undefined,
		onOpenBatchRunner: modalOpener('batchRunner'),
		onStopBatchRun: handleStopBatchRun,
		onKillBatchRun: handleKillBatchRun,
		onSkipCurrentDocument: handleSkipCurrentDocument,
		onAbortBatchOnError: handleAbortBatchOnError,
		onResumeAfterError: handleResumeAfterError,
		onJumpToAgentSession: handleJumpToAgentSession,
		onResumeSession: handleResumeSession,
		onOpenAboutModal: modalOpener('about'),
		onOpenMarketplace: modalOpener('marketplace'),
		onLaunchWizard: handleLaunchWizardTab,
		onFileClick: handleMainPanelFileClick,
		onFocusFileInGraph: handleFocusFileInGraph,
		onOpenBrowserTabAt: handleOpenBrowserTabAt,
	});

	// Chat-attach drop zone for the group chat view (parity with the main panel).
	// Scoped to the group chat container so only that region reacts.
	const groupChatDropZone = useChatFileDropZone(theme, handleGroupChatDrop);

	// The backdrop folds the Left Bar only where it is a drawer: above sm it is a
	// column, and the backdrop belongs to the Right Bar drawer alone.
	const handleCloseDrawers = useUIStore.getState().closeDrawersFromBackdrop;

	// Narrow map for GroupChatRightPanel: participant id → projectRoot.
	// Dedicated equality (not sidebar): sidebar ignores projectRoot, so a
	// directory change would otherwise leave this map stale.
	const sessionsForProjectRoots = useStoreWithEqualityFn(
		useSessionStore,
		(s) => s.sessions,
		projectRootSessionEquality
	);
	const participantSessionPaths = useMemo(() => {
		if (!activeGroupChat) return new Map<string, string>();
		const ids = new Set(activeGroupChat.participants.map((p) => p.sessionId));
		return new Map(
			sessionsForProjectRoots.filter((s) => ids.has(s.id)).map((s) => [s.id, s.projectRoot])
		);
	}, [activeGroupChat, sessionsForProjectRoots]);

	return (
		<>
			{/* Owns Left Bar sort/nav/starred subscriptions; memoized so App wakes
			    do not re-run this host. Must sit under WindowProvider (ownsSession). */}
			<SidebarNavSync />
			{/* The ONE mount for modal-placement plugin panels: serves both the
			    Settings launch button and a plugin summoning its own overlay. */}
			<PluginModalPanelMount theme={theme} />
			<AppShell
				theme={theme}
				keyboardShellOffset={keyboardShellOffset}
				isMobileLandscape={isMobileLandscape}
				useNativeTitleBar={useNativeTitleBar}
				isMdDownViewport={isMdDownViewport}
				concertoEnabled={encoreFeatures.concerto === true}
				aCappellaEnabled={encoreFeatures.aCappella === true}
				activeGroupChatId={activeGroupChatId}
				groupChats={groupChats}
				groups={groups}
				hasSessions={hasSessions}
				sessionsLoaded={sessionsLoaded}
				emptyStateProps={{
					shortcuts,
					onNewAgent: addNewSession,
					onOpenWizard: openWizardModal,
					onOpenSettings: () => setSettingsModalOpen(true),
					onOpenShortcutsHelp: modalOpener('shortcutsHelp'),
					onOpenAbout: modalOpener('about'),
					onCheckForUpdates: modalOpener('updateCheck'),
				}}
				sessionListProps={sessionListProps}
				mainPanelRef={mainPanelRef}
				mainPanelProps={mainPanelProps}
				rightPanelRef={rightPanelRef}
				rightPanelProps={rightPanelProps}
				isNarrowViewport={isNarrowViewport}
				leftSidebarOpen={leftSidebarOpen}
				rightPanelOpen={rightPanelOpen}
				onCloseDrawers={handleCloseDrawers}
				drawerSwipes={drawerSwipes}
				logViewerOpen={logViewerOpen}
				onToastSessionClick={handleToastSessionClick}
				logViewer={
					logViewerOpen ? (
						<div
							data-gesture-area="main"
							className="flex-1 flex flex-col min-w-0"
							style={{ backgroundColor: theme.colors.bgMain }}
						>
							<Suspense fallback={null}>
								<LogViewer
									theme={theme}
									onClose={modalCloser('logViewer')}
									logLevel={logLevel}
									savedSelectedLevels={logViewerSelectedLevels}
									onSelectedLevelsChange={setLogViewerSelectedLevels}
									onShortcutUsed={handleLogViewerShortcutUsed}
									onSessionClick={(sessionId, tabId) => {
										useModalStore.getState().closeModal('logViewer');
										handleToastSessionClick(sessionId, tabId);
									}}
								/>
							</Suspense>
						</div>
					) : null
				}
				groupChatView={
					!logViewerOpen &&
					activeGroupChat &&
					isGroupChatVisibleInWindow(groupChatInitiatorWindowId, currentWindowId) ? (
						<Suspense fallback={null}>
							<div
								data-gesture-area="main"
								className="flex-1 flex flex-col min-w-0 relative"
								{...groupChatDropZone.dragHandlers}
							>
								{groupChatDropZone.overlay}
								<GroupChatPanel
									theme={theme}
									groupChat={activeGroupChat}
									messages={groupChatMessages}
									state={groupChatState}
									groups={groups}
									onStopAll={handleGroupChatStopAll}
									totalCost={groupChatCosts.totalUsd}
									costIncomplete={groupChatCosts.incomplete.size > 0}
									onSendMessage={handleSendGroupChatMessage}
									onRename={() => handleOpenRenameGroupChatModal(activeGroupChat.id)}
									onShowInfo={() => useModalStore.getState().openModal('groupChatInfo')}
									rightPanelOpen={rightPanelOpen}
									onToggleRightPanel={() => setRightPanelOpen(!rightPanelOpen)}
									shortcuts={shortcuts}
									onDraftChange={handleGroupChatDraftChange}
									onOpenPromptComposer={handleOpenGroupChatPromptComposer}
									draftFlushRef={groupChatDraftFlushRef}
									stagedImages={groupChatStagedImages}
									setStagedImages={setGroupChatStagedImages}
									readOnlyMode={groupChatReadOnlyMode}
									setReadOnlyMode={setGroupChatReadOnlyMode}
									inputRef={groupChatInputRef}
									handlePaste={handlePaste}
									handleDrop={handleGroupChatDrop}
									onUploadFiles={handleUploadFiles}
									onOpenLightbox={handleSetLightboxImage}
									queueState={groupChatQueues[activeGroupChat.id]}
									onRemoveQueuedItem={handleRemoveGroupChatQueueItem}
									onResumeQueue={handleResumeGroupChatQueue}
									onSteerQueuedItem={handleSteerGroupChatQueueItem}
									onEditQueuedItem={handleEditGroupChatQueueItem}
									onReorderQueuedItems={handleReorderGroupChatQueueItems}
									markdownEditMode={chatRawTextMode}
									onToggleMarkdownEditMode={handleToggleGroupChatMarkdownMode}
									maxOutputLines={maxOutputLines}
									enterToSendAI={enterToSendAI}
									setEnterToSendAI={setEnterToSendAI}
									showFlashNotification={handleGroupChatFlashNotification}
									participantColors={groupChatParticipantColors}
									moderatorOnly={groupChatModeratorOnly}
									onToggleModeratorOnly={toggleGroupChatModeratorOnly}
									messagesRef={groupChatMessagesRef}
									ghCliAvailable={ghCliAvailable}
									onPublishMessageGist={handlePublishGroupChatMessageGist}
								/>
							</div>
							<GroupChatRightPanel
								theme={theme}
								groupChatId={activeGroupChat.id}
								participants={activeGroupChat.participants || []}
								participantStates={participantStates}
								participantSessionPaths={participantSessionPaths}
								sessionSshRemoteNames={sessionSshRemoteNames}
								isOpen={rightPanelOpen}
								onToggle={() => setRightPanelOpen(!rightPanelOpen)}
								width={rightPanelWidth}
								setWidthState={setRightPanelWidth}
								shortcuts={shortcuts}
								moderatorAgentId={activeGroupChat.moderatorAgentId || 'claude-code'}
								moderatorSessionId={activeGroupChat.moderatorSessionId || ''}
								moderatorAgentSessionId={activeGroupChat.moderatorAgentSessionId}
								moderatorState={groupChatState === 'moderator-thinking' ? 'busy' : 'idle'}
								moderatorUsage={moderatorUsage}
								historyEntries={groupChatHistory.entries}
								isLoadingHistory={groupChatHistory.isLoading}
								costs={groupChatCosts}
								activeTab={groupChatRightTab}
								onTabChange={handleGroupChatRightTabChange}
								onJumpToMessage={handleJumpToGroupChatMessage}
								onColorsComputed={setGroupChatParticipantColors}
								moderatorOnly={groupChatModeratorOnly}
							/>
						</Suspense>
					) : null
				}
				modals={
					<AppModals
						// Common props (sessions/groups/groupChats + modal booleans self-sourced from stores - Tier 1B)
						theme={theme}
						shortcuts={shortcuts}
						tabShortcuts={tabShortcuts}
						// AppInfoModals props
						onCloseShortcutsHelp={modalCloser('shortcutsHelp')}
						hasNoAgents={hasNoAgents}
						keyboardMasteryStats={keyboardMasteryStats}
						onCloseAboutModal={modalCloser('about')}
						feedbackModalOpen={feedbackModalOpen}
						onCloseFeedbackModal={modalCloser('feedback')}
						autoRunStats={autoRunStats}
						usageStats={usageStats}
						handsOnTimeMs={totalActiveTimeMs}
						onOpenLeaderboardRegistration={modalOpener('leaderboard')}
						onSwitchToSession={setActiveSessionId}
						isLeaderboardRegistered={isLeaderboardRegistered}
						onCloseUpdateCheckModal={modalCloser('updateCheck')}
						onCloseProcessMonitor={modalCloser('processMonitor')}
						onNavigateToSession={handleProcessMonitorNavigateToSession}
						onNavigateToGroupChat={handleProcessMonitorNavigateToGroupChat}
						onCloseUsageDashboard={modalCloser('usageDashboard')}
						onCloseAgentRunDashboard={modalCloser('agentRunDashboard')}
						defaultStatsTimeRange={defaultStatsTimeRange}
						colorBlindMode={colorBlindMode}
						// AppConfirmModals props
						confirmModalMessage={confirmData?.message ?? ''}
						confirmModalOnConfirm={confirmData?.onConfirm ?? null}
						confirmModalTitle={confirmData?.title}
						confirmModalDestructive={confirmData?.destructive}
						onCloseConfirmModal={modalCloser('confirm')}
						onConfirmQuit={handleConfirmQuit}
						onCancelQuit={handleCancelQuit}
						onQuitWhenIdle={handleQuitWhenIdle}
						activeBatchSessionIds={activeBatchSessionIds}
						// AppSessionModals props
						onCloseNewInstanceModal={modalCloser('newInstance')}
						onCreateSession={createNewSession}
						duplicatingSessionId={newInstanceData?.duplicatingSessionId ?? null}
						newInstancePresetGroupId={newInstanceData?.presetGroupId ?? null}
						newInstancePresetWorkingDir={newInstanceData?.presetWorkingDir ?? null}
						newInstancePresetSshRemoteId={newInstanceData?.presetSshRemoteId ?? null}
						onCloseEditAgentModal={modalCloser('editAgent')}
						onSaveEditAgent={handleSaveEditAgent}
						editAgentSession={editAgentSession}
						renameSessionValue={renameInstanceData?.value ?? ''}
						setRenameSessionValue={setRenameInstanceValue}
						onCloseRenameSessionModal={modalCloser('renameInstance')}
						renameSessionTargetId={renameInstanceData?.sessionId ?? null}
						onAfterRename={flushSessionPersistence}
						renameTabId={renameTabData?.tabId ?? null}
						renameTabInitialName={renameTabData?.initialName ?? ''}
						onCloseRenameTabModal={modalCloser('renameTab')}
						onRenameTab={handleRenameTab}
						onAutoNameTab={handleAutoNameTab}
						// AppGroupModals props
						createGroupModalOpen={createGroupModalOpen}
						createGroupParentId={createGroupParentId}
						onCloseCreateGroupModal={handleCloseGroupCreation}
						onGroupCreated={handleGroupCreated}
						renameGroupId={renameGroupData?.groupId ?? null}
						renameGroupValue={renameGroupData?.value ?? ''}
						setRenameGroupValue={setRenameGroupValue}
						renameGroupEmoji={renameGroupData?.emoji ?? '📂'}
						setRenameGroupEmoji={setRenameGroupEmoji}
						renameGroupIcon={renameGroupData?.icon}
						setRenameGroupIcon={setRenameGroupIcon}
						renameGroupColor={renameGroupData?.color}
						setRenameGroupColor={setRenameGroupColor}
						onCloseRenameGroupModal={modalCloser('renameGroup')}
						// AppWorktreeModals props
						onCloseWorktreeConfigModal={handleCloseWorktreeConfigModal}
						onSaveWorktreeConfig={handleSaveWorktreeConfig}
						onCreateWorktreeFromConfig={handleCreateWorktreeFromConfig}
						onDisableWorktreeConfig={handleDisableWorktreeConfig}
						createWorktreeSession={createWorktreeSession}
						onCloseCreateWorktreeModal={handleCloseCreateWorktreeModal}
						onCreateWorktree={handleCreateWorktree}
						createPRSession={createPRData?.session ?? null}
						createPRSourceBranch={createPRData?.sourceBranch}
						onCloseCreatePRModal={modalCloser('createPR')}
						onPRCreated={handlePRCreated}
						deleteWorktreeSession={deleteWorktreeSession}
						onCloseDeleteWorktreeModal={handleCloseDeleteWorktreeModal}
						onConfirmDeleteWorktree={handleConfirmDeleteWorktree}
						onConfirmAndDeleteWorktreeOnDisk={handleConfirmAndDeleteWorktreeOnDisk}
						// AppUtilityModals props
						quickActionInitialMode={quickActionInitialMode}
						setActiveSessionId={setActiveSessionId}
						addNewSession={addNewSession}
						setCreateGroupModalOpen={setCreateGroupModalOpen}
						toggleInputMode={toggleInputMode}
						deleteSession={deleteSession}
						isAiMode={activeSession?.inputMode === 'ai'}
						onQuickActionsRenameTab={handleQuickActionsRenameTab}
						onQuickActionsToggleReadOnlyMode={handleQuickActionsToggleReadOnlyMode}
						onQuickActionsToggleTabShowThinking={handleQuickActionsToggleTabShowThinking}
						onQuickActionsToggleTabEnterToSend={handleQuickActionsToggleTabEnterToSend}
						onQuickActionsOpenTabSwitcher={handleQuickActionsOpenTabSwitcher}
						onCloseAllTabs={handleCloseAllTabs}
						onCloseOtherTabs={handleCloseOtherTabs}
						onCloseTabsLeft={handleCloseTabsLeft}
						onCloseTabsRight={handleCloseTabsRight}
						onCloseTabGroup={handleCloseTabGroup}
						onQuickActionsRefreshGitFileState={handleQuickActionsRefreshGitFileState}
						onQuickActionsDebugReleaseQueuedItem={handleQuickActionsDebugReleaseQueuedItem}
						markdownEditMode={activeSession?.activeFileTabId ? markdownEditMode : chatRawTextMode}
						onQuickActionsToggleMarkdownEditMode={handleQuickActionsToggleMarkdownEditMode}
						openWizard={openWizardModal}
						wizardGoToStep={wizardGoToStep}
						startTour={handleStartTour}
						onEditAgent={handleEditAgent}
						onNewGroupChat={handleNewGroupChat}
						onOpenGroupChat={handleOpenGroupChat}
						onCloseGroupChat={handleCloseGroupChat}
						onDeleteGroupChat={deleteGroupChatWithConfirmation}
						hasActiveSessionCapability={hasActiveSessionCapability}
						onOpenMergeSession={modalOpener('mergeSession')}
						onOpenSendToAgent={modalOpener('sendToAgent')}
						onQuickCreateWorktree={handleQuickCreateWorktree}
						onOpenCreatePR={handleOpenCreatePRSession}
						onSummarizeAndContinue={handleQuickActionsSummarizeAndContinue}
						onRunPromptMacro={handleRunPromptMacro}
						canSummarizeActiveTab={computeCanSummarizeActiveTab()}
						onToggleRemoteControl={handleQuickActionsToggleRemoteControl}
						autoRunSelectedDocument={activeSession?.autoRunSelectedFile ?? null}
						autoRunCompletedTaskCount={rightPanelRef.current?.getAutoRunCompletedTaskCount() ?? 0}
						onAutoRunResetTasks={handleQuickActionsAutoRunResetTasks}
						onToggleAutoRunExpanded={handleQuickActionsToggleAutoRunExpanded}
						onClearActiveTerminal={handleQuickActionsClearActiveTerminal}
						onCloseCurrentTab={handleQuickActionsCloseCurrentTab}
						onMoveTabToFirst={handleQuickActionsMoveTabToFirst}
						onMoveTabToLast={handleQuickActionsMoveTabToLast}
						onFocusActiveTab={handleQuickActionsFocusActiveTab}
						onCopyTabContext={handleQuickActionsCopyTabContext}
						onExportTabHtml={handleQuickActionsExportTabHtml}
						onPublishTabGist={handleQuickActionsPublishTabGist}
						mainPanelRef={mainPanelRef}
						isFilePreviewOpen={!!activeSession?.activeFileTabId}
						ghCliAvailable={ghCliAvailable}
						onPublishGist={() => setGistPublishModalOpen(true)}
						lastGraphFocusFile={lastGraphFocusFilePath}
						onOpenLastDocumentGraph={handleOpenLastDocumentGraph}
						currentGraphFile={currentGraphFileName}
						onOpenCurrentFileInGraph={mainPanelProps.onOpenInGraph}
						lightboxImage={lightboxImage}
						lightboxImages={lightboxImages}
						stagedImages={stagedImages}
						onCloseLightbox={handleCloseLightbox}
						onNavigateLightbox={handleNavigateLightbox}
						onDeleteLightboxImage={lightboxAllowDelete ? handleDeleteLightboxImage : undefined}
						onUpdateLightboxImage={lightboxAllowDelete ? handleUpdateLightboxImage : undefined}
						gitDiffPreview={gitDiffPreview}
						gitViewerCwd={gitViewerCwd}
						onCloseGitDiff={modalCloser('gitDiff')}
						onCloseGitLog={modalCloser('gitLog')}
						onOpenGitFile={handleOpenGitFile}
						onCloseAutoRunSetup={modalCloser('autoRunSetup')}
						onAutoRunFolderSelected={handleAutoRunFolderSelected}
						onCloseBatchRunner={modalCloser('batchRunner')}
						onStartBatchRun={handleStartBatchRun}
						onSaveBatchPrompt={handleSaveBatchPrompt}
						showConfirmation={showConfirmation}
						autoRunDocumentList={autoRunDocumentList}
						autoRunDocumentTree={autoRunDocumentTree}
						getDocumentTaskCount={getDocumentTaskCount}
						onAutoRunRefresh={handleAutoRunRefresh}
						onOpenMarketplace={modalOpener('marketplace')}
						onOpenSymphony={encoreFeatures.symphony ? modalOpener('symphony') : undefined}
						onOpenDirectorNotes={
							encoreFeatures.directorNotes ? modalOpener('directorNotes') : undefined
						}
						onOpenMaestroCue={encoreFeatures.maestroCue ? modalOpener('cueModal') : undefined}
						onOpenPianola={encoreFeatures.pianola ? openPianola : undefined}
						onConfigureCue={encoreFeatures.maestroCue ? handleConfigureCue : undefined}
						onCloseTabSwitcher={modalCloser('tabSwitcher')}
						onTabSelect={handleUtilityTabSelect}
						onFileTabSelect={handleUtilityFileTabSelect}
						onTerminalTabSelect={handleSelectTerminalTab}
						onBrowserTabSelect={handleSelectBrowserTab}
						onCloseTab={handleCloseTabRef}
						onNamedSessionSelect={handleNamedSessionSelect}
						filteredFileTree={filteredFileTree}
						onCloseFileSearch={modalCloser('fuzzyFileSearch')}
						onFileSearchSelect={handleFileSearchSelect}
						onClosePromptComposer={handleClosePromptComposer}
						onPromptComposerSubmit={handlePromptComposerSubmit}
						onPromptComposerSend={handlePromptComposerSend}
						promptComposerSessionName={activeGroupChat?.name ?? activeSession?.name}
						promptComposerStagedImages={
							activeGroupChatId ? groupChatStagedImages : canAttachImages ? stagedImages : []
						}
						setPromptComposerStagedImages={
							activeGroupChatId
								? roomCanAttachImages
									? setGroupChatStagedImages
									: undefined
								: canAttachImages
									? setStagedImages
									: undefined
						}
						onPromptImageAttachBlocked={
							activeGroupChatId && !roomCanAttachImages ? handlePromptImageAttachBlocked : undefined
						}
						onPromptOpenLightbox={handleSetLightboxImage}
						promptTabSaveToHistory={activeGroupChatId ? false : promptTabSaveToHistory}
						onPromptToggleTabSaveToHistory={
							activeGroupChatId ? undefined : handlePromptToggleTabSaveToHistory
						}
						promptTabReadOnlyMode={
							activeGroupChatId ? groupChatReadOnlyMode : promptTabReadOnlyMode
						}
						onPromptToggleTabReadOnlyMode={handlePromptToggleTabReadOnlyMode}
						promptTabShowThinking={activeGroupChatId ? 'off' : promptTabShowThinking}
						onPromptToggleTabShowThinking={
							activeGroupChatId ? undefined : handlePromptToggleTabShowThinking
						}
						promptSupportsThinking={
							!activeGroupChatId && hasActiveSessionCapability('supportsThinkingDisplay')
						}
						promptEnterToSend={enterToSendAIExpanded}
						onPromptToggleEnterToSend={handlePromptToggleEnterToSend}
						onOpenQueueBrowser={modalOpener('queueBrowser')}
						onCloseQueueBrowser={modalCloser('queueBrowser')}
						onQuickActionsNewTab={handleNewTab}
						onQuickActionsNewFileTab={handleNewFileTab}
						onQuickActionsNewBrowserTab={handleNewBrowserTab}
						onQuickActionsNewTerminalTab={handleOpenTerminalTab}
						onGoToNextUnread={goToNextUnreadTab}
						onGoToPreviousUnread={goToPreviousUnreadTab}
						onNavBack={handleNavBack}
						onNavForward={handleNavForward}
						onRemoveQueueItem={handleRemoveQueueItem}
						onSwitchQueueSession={handleSwitchQueueSession}
						onReorderQueueItems={handleReorderQueueItems}
						onTogglePauseQueueItem={handleTogglePauseQueueItem}
						onEditQueueItem={handleEditQueueItem}
						onForceSendQueueItem={handleForceSendQueueItem}
						onMergeQueueItem={handleMergeQueueItem}
						// AppGroupChatModals props
						onCloseNewGroupChatModal={handleCloseNewGroupChatModal}
						onCreateGroupChat={handleCreateGroupChat}
						showDeleteGroupChatModal={showDeleteGroupChatModal}
						onCloseDeleteGroupChatModal={handleCloseDeleteGroupChatModal}
						onConfirmDeleteGroupChat={handleConfirmDeleteGroupChat}
						showRenameGroupChatModal={showRenameGroupChatModal}
						onCloseRenameGroupChatModal={handleCloseRenameGroupChatModal}
						onRenameGroupChatFromModal={handleRenameGroupChatFromModal}
						showEditGroupChatModal={showEditGroupChatModal}
						onCloseEditGroupChatModal={handleCloseEditGroupChatModal}
						onUpdateGroupChat={handleUpdateGroupChat}
						groupChatMessages={groupChatMessages}
						onCloseGroupChatInfo={handleCloseGroupChatInfo}
						onOpenModeratorSession={handleOpenModeratorSession}
						// AppAgentModals props
						onCloseLeaderboardRegistration={modalCloser('leaderboard')}
						leaderboardRegistration={leaderboardRegistration}
						onSaveLeaderboardRegistration={handleSaveLeaderboardRegistration}
						onLeaderboardOptOut={handleLeaderboardOptOut}
						onSyncAutoRunStats={handleSyncAutoRunStats}
						errorSession={errorSession}
						effectiveAgentError={effectiveAgentError}
						recoveryActions={recoveryActions}
						onDismissAgentError={modalCloser('agentError')}
						onJumpToAgent={handleJumpToFailingAgent}
						groupChatError={groupChatError}
						groupChatRecoveryActions={groupChatRecoveryActions}
						onClearGroupChatError={handleClearGroupChatError}
						onCloseMergeSession={handleCloseMergeSession}
						onMerge={handleMerge}
						transferState={transferState}
						transferProgress={transferProgress}
						transferSourceAgent={transferSourceAgent}
						transferTargetAgent={transferTargetAgent}
						onCancelTransfer={handleCancelTransfer}
						onCompleteTransfer={handleCompleteTransfer}
						onCloseSendToAgent={handleCloseSendToAgent}
						onSendToAgent={handleSendToAgent}
					/>
				}
				standaloneModals={
					<AppStandaloneModals
						theme={theme}
						// Debug / Playground
						onCloseDebugPackage={modalCloser('debugPackage')}
						setSuppressWindowsWarning={setSuppressWindowsWarning}
						enableBetaUpdates={enableBetaUpdates}
						setEnableBetaUpdates={setEnableBetaUpdates}
						// AppOverlays
						autoRunStats={autoRunStats}
						onStandingOvationClose={handleStandingOvationClose}
						onOpenLeaderboardRegistration={modalOpener('leaderboard')}
						isLeaderboardRegistered={isLeaderboardRegistered}
						onFirstRunCelebrationClose={modalCloser('firstRunCelebration')}
						onKeyboardMasteryCelebrationClose={handleKeyboardMasteryCelebrationClose}
						// Marketplace
						onMarketplaceImportComplete={handleMarketplaceImportComplete}
						// Symphony
						setActiveSessionId={setActiveSessionId}
						onStartContribution={handleStartContribution}
						encoreFeatures={encoreFeatures}
						// Director's Notes
						onDirectorNotesResumeSession={handleDirectorNotesResumeSession}
						onFileClick={handleFileClick}
						// Cue
						shortcuts={shortcuts}
						// GistPublish
						gistPublishModalOpen={gistPublishModalOpen}
						setGistPublishModalOpen={setGistPublishModalOpen}
						activeFileTab={activeFileTab}
						saveFileGistUrl={saveFileGistUrl}
						fileGistUrls={fileGistUrls}
						// DocumentGraph
						onOpenFileTab={handleOpenFileTab}
						mainPanelRef={mainPanelRef}
						documentGraphShowExternalLinks={documentGraphShowExternalLinks}
						documentGraphConfirmClose={documentGraphConfirmClose}
						onExternalLinksChange={setDocumentGraphShowExternalLinks}
						documentGraphMaxNodes={documentGraphMaxNodes}
						documentGraphPreviewCharLimit={documentGraphPreviewCharLimit}
						onPreviewCharLimitChange={setDocumentGraphPreviewCharLimit}
						documentGraphLayoutType={documentGraphLayoutType}
						onLayoutTypeChange={setDocumentGraphLayoutType}
						// DeleteAgent
						onPerformDeleteSession={performDeleteSession}
						onCloseDeleteAgentModal={modalCloser('deleteAgent')}
						// Settings
						onCloseSettings={modalCloser('settings')}
						hasNoAgents={hasNoAgents}
						setFlashNotification={setFlashNotification}
						// Wizard
						wizardIsOpen={wizardState.isOpen}
						onWizardLaunchSession={handleWizardLaunchSession}
						recordWizardStart={recordWizardStart}
						recordWizardResume={recordWizardResume}
						recordWizardAbandon={recordWizardAbandon}
						recordWizardComplete={recordWizardComplete}
						onWizardResume={handleWizardResume}
						onWizardStartFresh={handleWizardStartFresh}
						onWizardResumeClose={handleWizardResumeClose}
						// Tour
						setTourCompleted={setTourCompleted}
						tabShortcuts={tabShortcuts}
						recordTourStart={recordTourStart}
						recordTourComplete={recordTourComplete}
						recordTourSkip={recordTourSkip}
					/>
				}
			/>
		</>
	);
}

/**
 * GitStatusProviderFromStore - reads sessions/activeSessionId from the store
 * so GitStatusProvider can sit ABOVE MaestroConsoleInner. Required because
 * useModalHandlers (called inside MaestroConsoleInner) consumes useGitDetail,
 * and a context provider must wrap its consumer.
 *
 * PERF: Uses gitPollSessionEquality so streaming log/token updates do not
 * re-render MaestroConsoleInner via this parent.
 */
function GitStatusProviderFromStore({ children }: { children: ReactNode }) {
	const storedSessions = useStoreWithEqualityFn(
		useSessionStore,
		(s) => s.sessions,
		gitPollSessionEquality
	);
	// Live agents only: a dormant Pianola's folder (flag off) is never polled.
	const pianolaEnabled = useSettingsStore((s) => s.encoreFeatures.pianola);
	const sessions = useMemo(
		() => filterLiveAgents(storedSessions, { pianola: pianolaEnabled }),
		[storedSessions, pianolaEnabled]
	);
	const activeSessionId = useSessionStore((s) => s.activeSessionId);
	return (
		<GitStatusProvider sessions={sessions} activeSessionId={activeSessionId}>
			{/* Renders nothing - holds the git-status subscription the keyboard
			    shortcuts for pull/push/branch/PR need, so App doesn't have to. */}
			<GitShortcutActionsBridge />
			{children}
		</GitStatusProvider>
	);
}

/**
 * MaestroConsole - Main application component with context providers
 *
 * Wraps MaestroConsoleInner with context providers for centralized state management.
 * WindowProvider - per-window identity (windowId/isMainWindow) and the agents
 *   scoped to this window. Outermost so every descendant can read its window
 *   identity; additive, so the primary window behaves exactly as before when
 *   only one window exists.
 * InputProvider - centralized input state management
 * InlineWizardProvider - inline /wizard command state management
 */
export default function MaestroConsole() {
	useEffect(() => {
		// Load prompts shortly after first paint so the 19 prompt IPC round-trips
		// never contend with settings:getAll / sessions:getAll during splash boot.
		// Over the web-desktop bridge (5G/Tailscale), give the active thread extra
		// breathing room before downloading wizard/groomer prompt templates.
		const timer = setTimeout(
			() => {
				void initializeRendererPrompts().catch((err) => {
					captureException(err instanceof Error ? err : new Error(String(err)), {
						extra: { context: 'MaestroConsole.initializeRendererPrompts' },
					});
				});
			},
			isWebDesktop() ? 3000 : 150
		);
		return () => clearTimeout(timer);
	}, []);

	return (
		<WindowProvider>
			<InlineWizardProvider>
				<InputProvider>
					<GitStatusProviderFromStore>
						<MaestroConsoleInner />
					</GitStatusProviderFromStore>
				</InputProvider>
			</InlineWizardProvider>
		</WindowProvider>
	);
}
