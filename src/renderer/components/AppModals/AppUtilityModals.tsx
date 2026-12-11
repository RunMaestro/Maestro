import { lazy, memo, useCallback, useEffect, useMemo } from 'react';
import { LazyBoundary } from '../LazyBoundary';
import type React from 'react';
import type { ToolType } from '../../types';
import type {
	Theme,
	Session,
	Group,
	GroupChat,
	Shortcut,
	RightPanelTab,
	SettingsTab,
	BatchRunConfig,
	SnoozeContent,
	ThinkingMode,
	ModalSaveOutcome,
	QueuedItemEditPatch,
} from '../../types';
import type { FileNode } from '../../types/fileTree';
import type { MainPanelHandle } from '../MainPanel/types';
import type { WizardStep } from '../Wizard/WizardContext';
import type { FlatFileItem } from '../FileSearchModal';

// Modal store (for reading per-modal data passed by callers)
import { useModalStore, selectModalData, selectModalOpen } from '../../stores/modalStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { VoiceSetupModal } from '../Settings/ACappella/VoiceSetupModal';
import { filterLiveAgents } from '../../../shared/agentVisibility';
import type { GitLogModalData } from '../../stores/modalStore';

// Utility Modal Components (keep QuickActionsModal eager for instant Cmd+K)
import { QuickActionsModal } from '../QuickActionsModal';
import type { CrossTabSearchJumpTarget } from '../CrossTabSearchModal';
import { useSessionStore, selectActiveSession } from '../../stores/sessionStore';
const AccountSwitcherModal = lazy(() =>
	import('../AccountSwitcherModal').then((m) => ({ default: m.AccountSwitcherModal }))
);
import { promptLinksAvailable } from '../../services/promptLinks';
import { snoozeTabWithMirror } from '../../services/snoozeActions';
import { canReceiveReview } from '../../services/reviewDelivery';
import { pathPickerRemoteId } from '../../services/pathPicker';

// Lazy-loaded heavy/on-demand utility modals (never open at cold start)
const LightboxModal = lazy(() =>
	import('../LightboxModal').then((m) => ({ default: m.LightboxModal }))
);
const TabSwitcherModal = lazy(() =>
	import('../TabSwitcherModal').then((m) => ({ default: m.TabSwitcherModal }))
);
const FileSearchModal = lazy(() =>
	import('../FileSearchModal').then((m) => ({ default: m.FileSearchModal }))
);
const SnoozeTabModal = lazy(() =>
	import('../SnoozeTabModal').then((m) => ({ default: m.SnoozeTabModal }))
);
const ModelEffortModal = lazy(() =>
	import('../ModelEffortModal').then((m) => ({ default: m.ModelEffortModal }))
);
const SnoozedTabsModal = lazy(() =>
	import('../SnoozedTabsModal').then((m) => ({ default: m.SnoozedTabsModal }))
);
const ContinuityPreviewModal = lazy(() =>
	import('../ContinuityPreviewModal').then((m) => ({ default: m.ContinuityPreviewModal }))
);
const TabCleanupModal = lazy(() =>
	import('../TabCleanupModal').then((m) => ({ default: m.TabCleanupModal }))
);
const CrossTabSearchModal = lazy(() =>
	import('../CrossTabSearchModal').then((m) => ({ default: m.CrossTabSearchModal }))
);
const PromptLinksModal = lazy(() =>
	import('../PromptLinks/PromptLinksModal').then((m) => ({ default: m.PromptLinksModal }))
);
const RecallModal = lazy(() =>
	import('../Recall/RecallModal').then((m) => ({ default: m.RecallModal }))
);
const PromptComposerModal = lazy(() =>
	import('../PromptComposerModal').then((m) => ({ default: m.PromptComposerModal }))
);
const ExecutionQueueBrowser = lazy(() =>
	import('../ExecutionQueueBrowser').then((m) => ({ default: m.ExecutionQueueBrowser }))
);
const BatchRunnerModal = lazy(() =>
	import('../BatchRunnerModal').then((m) => ({ default: m.BatchRunnerModal }))
);
const AutoRunSetupModal = lazy(() =>
	import('../AutoRun/AutoRunSetupModal').then((m) => ({ default: m.AutoRunSetupModal }))
);
const GitDiffViewer = lazy(() =>
	import('../GitDiffViewer').then((m) => ({ default: m.GitDiffViewer }))
);
const GitLogViewer = lazy(() =>
	import('../GitLogViewer').then((m) => ({ default: m.GitLogViewer }))
);

/**
 * Props for the AppUtilityModals component
 *
 * NOTE: This is a large props interface because it wraps 10 different modals,
 * each with their own prop requirements. The complexity is intentional to
 * consolidate all utility modals in one place.
 */
export interface AppUtilityModalsProps {
	theme: Theme;
	sessions: Session[];
	/** Left Bar draw order; the first ten own the Opt+Cmd+# slots */
	visibleSessions?: Session[];
	setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
	activeSessionId: string;
	activeSession: Session | null;
	groups: Group[];
	setGroups: React.Dispatch<React.SetStateAction<Group[]>>;
	shortcuts: Record<string, Shortcut>;
	tabShortcuts: Record<string, Shortcut>;

	// QuickActionsModal
	quickActionOpen: boolean;
	quickActionInitialMode: 'main' | 'move-to-group' | 'agents';
	setQuickActionOpen: (open: boolean) => void;
	setActiveSessionId: (id: string) => void;
	addNewSession: () => void;
	setRenameInstanceValue: (value: string) => void;
	setRenameInstanceModalOpen: (open: boolean) => void;
	setRenameGroupId: (id: string) => void;
	setRenameGroupValue: (value: string) => void;
	setRenameGroupEmoji: (emoji: string) => void;
	setRenameGroupIcon: (icon: string | undefined) => void;
	setRenameGroupColor: (color: string | undefined) => void;
	setRenameGroupModalOpen: (open: boolean) => void;
	setCreateGroupModalOpen: (open: boolean) => void;
	setLeftSidebarOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
	setRightPanelOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
	toggleInputMode: () => void;
	deleteSession: (id: string) => void;
	setSettingsModalOpen: (open: boolean) => void;
	setSettingsTab: (tab: SettingsTab) => void;
	setShortcutsHelpOpen: (open: boolean) => void;
	setAboutModalOpen: (open: boolean) => void;
	setFeedbackModalOpen: (open: boolean) => void;
	setLogViewerOpen: (open: boolean) => void;
	setProcessMonitorOpen: (open: boolean) => void;
	setUsageDashboardOpen?: (open: boolean) => void;
	setAgentRunDashboardOpen?: (open: boolean) => void;
	setActiveRightTab: (tab: RightPanelTab) => void;
	setAgentSessionsOpen: (open: boolean) => void;
	setMemoryViewerOpen?: (open: boolean) => void;
	setActiveAgentSessionId: (id: string | null) => void;
	isAiMode: boolean;
	onRenameTab: () => void;
	onToggleReadOnlyMode: () => void;
	onToggleTabShowThinking: () => void;
	onToggleTabEnterToSend: () => void;
	onOpenTabSwitcher: () => void;
	// Bulk tab close operations
	onCloseAllTabs?: () => void;
	onCloseOtherTabs?: (pivotTabId?: string) => void;
	onCloseTabsLeft?: (pivotTabId?: string) => void;
	onCloseTabsRight?: (pivotTabId?: string) => void;
	onCloseTabGroup?: (groupId: string) => void;
	setPlaygroundOpen?: (open: boolean) => void;
	onRefreshGitFileState: () => Promise<void>;
	onDebugReleaseQueuedItem: () => void;
	markdownEditMode: boolean;
	onToggleMarkdownEditMode: () => void;
	setUpdateCheckModalOpen?: (open: boolean) => void;
	openWizard: () => void;
	wizardGoToStep: (step: WizardStep) => void;
	setDebugPackageModalOpen?: (open: boolean) => void;
	setDebugApplicationStatsOpen?: (open: boolean) => void;
	startTour: () => void;
	setFuzzyFileSearchOpen: (open: boolean) => void;
	onEditAgent: (session: Session) => void;
	groupChats: GroupChat[];
	onNewGroupChat: () => void;
	onOpenGroupChat: (id: string) => void;
	onCloseGroupChat: () => void;
	onDeleteGroupChat: (id: string) => void;
	activeGroupChatId: string | null;
	hasActiveSessionCapability: (
		capability:
			| 'supportsSessionStorage'
			| 'supportsSlashCommands'
			| 'supportsContextMerge'
			| 'supportsThinkingDisplay'
			| 'supportsProjectMemory'
	) => boolean;
	onOpenMergeSession: () => void;
	onOpenSendToAgent: () => void;
	onQuickCreateWorktree: (session: Session) => void;
	onOpenCreatePR: (session: Session) => void;
	onSummarizeAndContinue: () => void;
	/** Send a plugin command-macro's templated prompt to the active agent. */
	onRunPromptMacro?: (prompt: string) => void;
	canSummarizeActiveTab: boolean;
	onToggleRemoteControl: () => Promise<void>;
	autoRunSelectedDocument: string | null;
	autoRunCompletedTaskCount: number;
	onAutoRunResetTasks: () => void;
	onToggleAutoRunExpanded?: () => void;
	onClearActiveTerminal?: () => void;

	// Tab-level actions (for QuickActionsModal)
	onCloseCurrentTab?: () => void;
	onMoveTabToFirst?: () => void;
	onMoveTabToLast?: () => void;
	onFocusActiveTab?: () => void;
	onCopyTabContext?: (tabId: string) => void;
	onExportTabHtml?: (tabId: string) => void;
	onPublishTabGist?: (tabId: string) => void;
	mainPanelRef?: React.RefObject<MainPanelHandle | null>;

	// Gist publishing (for QuickActionsModal)
	isFilePreviewOpen: boolean;
	ghCliAvailable: boolean;
	onPublishGist?: () => void;

	// Document Graph - quick re-open last graph
	lastGraphFocusFile?: string;
	onOpenLastDocumentGraph?: () => void;
	// Document Graph - view the active markdown file
	currentGraphFile?: string;
	onOpenCurrentFileInGraph?: () => void;

	// Symphony
	onOpenSymphony?: () => void;

	// Director's Notes
	onOpenDirectorNotes?: () => void;

	// Maestro Cue
	onOpenMaestroCue?: () => void;
	// Pianola
	onOpenPianola?: () => void;
	onConfigureCue?: (session: Session) => void;

	// LightboxModal
	lightboxImage: string | null;
	lightboxImages: string[];
	stagedImages: string[];
	onCloseLightbox: () => void;
	onNavigateLightbox: (img: string) => void;
	onDeleteLightboxImage?: (img: string) => void;
	onUpdateLightboxImage?: (oldImg: string, newDataUrl: string) => void;

	// GitDiffViewer
	gitDiffPreview: string | null;
	/** Repo the diff came from, when taken for a non-active agent. */
	gitDiffCwd?: string | null;
	/** Agent the diff was taken for, so the viewer can name it. */
	gitDiffSessionId?: string | null;
	gitViewerCwd: string;
	onCloseGitDiff: () => void;

	// GitLogViewer
	gitLogOpen: boolean;
	/** Explicit repo to show, when opened for a non-active agent. */
	gitLogTarget?: GitLogModalData | null;
	onCloseGitLog: () => void;

	// Shared by both git viewers: open a clicked file path as a preview tab.
	onOpenGitFile?: (absolutePath: string, fileName: string) => void;

	// AutoRunSetupModal
	autoRunSetupModalOpen: boolean;
	onCloseAutoRunSetup: () => void;
	onAutoRunFolderSelected: (folderPath: string) => void;

	// BatchRunnerModal
	batchRunnerModalOpen: boolean;
	onCloseBatchRunner: () => void;
	onStartBatchRun: (config: BatchRunConfig) => void | Promise<void>;
	onSaveBatchPrompt: (prompt: string) => void;
	showConfirmation: (message: string, onConfirm: () => void) => void;
	autoRunDocumentList: string[];
	autoRunDocumentTree?: Array<{
		name: string;
		type: 'file' | 'folder';
		path: string;
		children?: unknown[];
	}>;
	getDocumentTaskCount: (filename: string) => Promise<number>;
	onAutoRunRefresh: () => Promise<void>;
	onOpenMarketplace?: () => void;

	// TabSwitcherModal
	tabSwitcherOpen: boolean;
	onCloseTabSwitcher: () => void;
	onTabSelect: (tabId: string) => void;
	onFileTabSelect?: (tabId: string) => void;
	onTerminalTabSelect?: (tabId: string) => void;
	onBrowserTabSelect?: (tabId: string) => void;
	onNamedSessionSelect: (
		agentSessionId: string,
		projectPath: string,
		sessionName: string,
		starred?: boolean,
		provider?: ToolType
	) => void;
	/** Whether colorblind-friendly colors should be used for extension badges */
	colorBlindMode?: boolean;

	// CrossTabSearchModal
	crossTabSearchOpen: boolean;
	onCloseCrossTabSearch: () => void;
	onCrossTabSearchJump: (target: CrossTabSearchJumpTarget) => void;

	// FileSearchModal
	fuzzyFileSearchOpen: boolean;
	filteredFileTree: FileNode[];
	onCloseFileSearch: () => void;
	onFileSearchSelect: (file: FlatFileItem) => void;

	// PromptComposerModal
	promptComposerOpen: boolean;
	onClosePromptComposer: () => void;
	promptComposerInitialValue: string;
	onPromptComposerSubmit: (value: string) => void;
	onPromptComposerSend: (value: string) => void;
	promptComposerSessionName?: string;
	promptComposerStagedImages: string[];
	setPromptComposerStagedImages?: React.Dispatch<React.SetStateAction<string[]>>;
	onPromptImageAttachBlocked?: () => void;
	onPromptOpenLightbox: (
		image: string,
		contextImages?: string[],
		source?: 'staged' | 'history'
	) => void;
	promptTabSaveToHistory: boolean;
	onPromptToggleTabSaveToHistory?: () => void;
	promptTabReadOnlyMode: boolean;
	onPromptToggleTabReadOnlyMode: () => void;
	promptComposerAgentId?: string;
	promptTabShowThinking: ThinkingMode;
	onPromptToggleTabShowThinking?: () => void;
	promptSupportsThinking: boolean;
	promptEnterToSend: boolean;
	onPromptToggleEnterToSend: () => void;

	// ExecutionQueueBrowser
	queueBrowserOpen: boolean;
	onOpenQueueBrowser: () => void;
	onCloseQueueBrowser: () => void;
	onRemoveQueueItem: (sessionId: string, itemId: string) => void;
	onSwitchQueueSession: (sessionId: string, tabId?: string) => void;
	onReorderQueueItems: (sessionId: string, fromIndex: number, toIndex: number) => void;
	onTogglePauseQueueItem: (sessionId: string, itemId: string) => void;
	onEditQueueItem: (
		sessionId: string,
		itemId: string,
		patch: QueuedItemEditPatch
	) => Promise<ModalSaveOutcome>;
	onForceSendQueueItem: (sessionId: string, itemId: string) => void;
	onMergeQueueItem: (sessionId: string, itemId: string) => void;
	// New tab creation (for QuickActionsModal)
	onQuickActionsNewTab?: () => void;
	onQuickActionsNewFileTab?: () => void;
	onQuickActionsNewBrowserTab?: () => void;
	onQuickActionsNewTerminalTab?: () => void;
	// Next unread / draft tab navigation (shared with Alt+Cmd+Down)
	onGoToNextUnread?: () => void;
	// Previous unread / draft tab navigation (shared with a second Alt+Cmd+Up)
	onGoToPreviousUnread?: () => void;
	// Session/tab history navigation (shared with Cmd+Shift+, / Cmd+Shift+.)
	onNavBack?: () => void;
	onNavForward?: () => void;
}

/**
 * AppUtilityModals - Renders utility and workflow modals
 *
 * Contains:
 * - QuickActionsModal: Command palette (Cmd+K)
 * - TabSwitcherModal: Switch between conversation tabs
 * - FileSearchModal: Fuzzy file search
 * - PromptComposerModal: Full-screen prompt editor
 * - ExecutionQueueBrowser: View and manage execution queue
 * - BatchRunnerModal: Configure batch/Auto Run execution
 * - AutoRunSetupModal: Set up Auto Run folder
 * - LightboxModal: Image lightbox/carousel
 * - GitDiffViewer: View git diffs
 * - GitLogViewer: View git log
 */
export const AppUtilityModals = memo(function AppUtilityModals({
	theme,
	sessions,
	visibleSessions,
	setSessions,
	activeSessionId,
	activeSession,
	groups,
	setGroups,
	shortcuts,
	tabShortcuts,
	// QuickActionsModal
	quickActionOpen,
	quickActionInitialMode,
	setQuickActionOpen,
	setActiveSessionId,
	addNewSession,
	setRenameInstanceValue,
	setRenameInstanceModalOpen,
	setRenameGroupId,
	setRenameGroupValue,
	setRenameGroupEmoji,
	setRenameGroupIcon,
	setRenameGroupColor,
	setRenameGroupModalOpen,
	setCreateGroupModalOpen,
	setLeftSidebarOpen,
	setRightPanelOpen,
	toggleInputMode,
	deleteSession,
	setSettingsModalOpen,
	setSettingsTab,
	setShortcutsHelpOpen,
	setAboutModalOpen,
	setFeedbackModalOpen,
	setLogViewerOpen,
	setProcessMonitorOpen,
	setUsageDashboardOpen,
	setAgentRunDashboardOpen,
	setActiveRightTab,
	setAgentSessionsOpen,
	setMemoryViewerOpen,
	setActiveAgentSessionId,
	isAiMode,
	onRenameTab,
	onToggleReadOnlyMode,
	onToggleTabShowThinking,
	onToggleTabEnterToSend,
	onOpenTabSwitcher,
	// Bulk tab close operations
	onCloseAllTabs,
	onCloseOtherTabs,
	onCloseTabsLeft,
	onCloseTabsRight,
	onCloseTabGroup,
	setPlaygroundOpen,
	onRefreshGitFileState,
	onDebugReleaseQueuedItem,
	markdownEditMode,
	onToggleMarkdownEditMode,
	setUpdateCheckModalOpen,
	openWizard,
	wizardGoToStep,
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
	onToggleRemoteControl,
	autoRunSelectedDocument,
	autoRunCompletedTaskCount,
	onAutoRunResetTasks,
	onToggleAutoRunExpanded,
	onClearActiveTerminal,
	// Tab-level actions
	onCloseCurrentTab,
	onMoveTabToFirst,
	onMoveTabToLast,
	onFocusActiveTab,
	onCopyTabContext,
	onExportTabHtml,
	onPublishTabGist,
	mainPanelRef,
	// Gist publishing
	isFilePreviewOpen,
	ghCliAvailable,
	onPublishGist,
	// Document Graph - quick re-open last graph
	lastGraphFocusFile,
	onOpenLastDocumentGraph,
	// Document Graph - view the active markdown file
	currentGraphFile,
	onOpenCurrentFileInGraph,
	// Symphony
	onOpenSymphony,
	// Director's Notes
	onOpenDirectorNotes,
	// Maestro Cue
	onOpenMaestroCue,
	// Pianola
	onOpenPianola,
	onConfigureCue,
	// LightboxModal
	lightboxImage,
	lightboxImages,
	stagedImages,
	onCloseLightbox,
	onNavigateLightbox,
	onUpdateLightboxImage,
	onDeleteLightboxImage,
	// GitDiffViewer
	gitDiffPreview,
	gitDiffCwd,
	gitDiffSessionId,
	gitViewerCwd,
	onCloseGitDiff,
	// GitLogViewer
	gitLogOpen,
	gitLogTarget,
	onCloseGitLog,
	onOpenGitFile,
	// AutoRunSetupModal
	autoRunSetupModalOpen,
	onCloseAutoRunSetup,
	onAutoRunFolderSelected,
	// BatchRunnerModal
	batchRunnerModalOpen,
	onCloseBatchRunner,
	onStartBatchRun,
	onSaveBatchPrompt,
	showConfirmation,
	autoRunDocumentList,
	autoRunDocumentTree,
	getDocumentTaskCount,
	onAutoRunRefresh,
	onOpenMarketplace,
	// TabSwitcherModal
	tabSwitcherOpen,
	onCloseTabSwitcher,
	crossTabSearchOpen,
	onCloseCrossTabSearch,
	onCrossTabSearchJump,
	onTabSelect,
	onFileTabSelect,
	onTerminalTabSelect,
	onBrowserTabSelect,
	onNamedSessionSelect,
	colorBlindMode,
	// FileSearchModal
	fuzzyFileSearchOpen,
	filteredFileTree,
	onCloseFileSearch,
	onFileSearchSelect,
	// PromptComposerModal
	promptComposerOpen,
	onClosePromptComposer,
	promptComposerInitialValue,
	onPromptComposerSubmit,
	onPromptComposerSend,
	promptComposerSessionName,
	promptComposerStagedImages,
	setPromptComposerStagedImages,
	onPromptImageAttachBlocked,
	onPromptOpenLightbox,
	promptTabSaveToHistory,
	onPromptToggleTabSaveToHistory,
	promptTabReadOnlyMode,
	onPromptToggleTabReadOnlyMode,
	promptComposerAgentId,
	promptTabShowThinking,
	onPromptToggleTabShowThinking,
	promptSupportsThinking,
	promptEnterToSend,
	onPromptToggleEnterToSend,
	// ExecutionQueueBrowser
	queueBrowserOpen,
	onOpenQueueBrowser,
	onCloseQueueBrowser,
	onRemoveQueueItem,
	onSwitchQueueSession,
	onReorderQueueItems,
	onTogglePauseQueueItem,
	onEditQueueItem,
	onForceSendQueueItem,
	onMergeQueueItem,
	// New tab creation (for QuickActionsModal)
	onQuickActionsNewTab,
	onQuickActionsNewFileTab,
	onQuickActionsNewBrowserTab,
	onQuickActionsNewTerminalTab,
	onGoToNextUnread,
	onGoToPreviousUnread,
	onNavBack,
	onNavForward,
}: AppUtilityModalsProps) {
	// Live agents only: a dormant Pianola (flag off) is not offered as a prompt
	// target and its queue is not browsed.
	const pianolaEnabled = useSettingsStore((s) => s.encoreFeatures.pianola);
	const liveSessions = useMemo(
		() => filterLiveAgents(sessions, { pianola: pianolaEnabled }),
		[sessions, pianolaEnabled]
	);
	// Read per-modal data from the modal store for modals that support it.
	// `presetDocuments` is set by the inline wizard's "Start Auto Run" button so
	// the BatchRunnerModal opens with all freshly generated docs pre-selected.
	const batchRunnerData = useModalStore(selectModalData('batchRunner'));
	const batchRunnerPresetDocuments = batchRunnerData?.presetDocuments;

	// Snooze modals subscribe to the modal store directly rather than taking
	// open/close props - they need no state from App.tsx beyond the theme.
	const snoozeTabOpen = useModalStore(selectModalOpen('snoozeTab'));
	const snoozeTabData = useModalStore(selectModalData('snoozeTab'));
	const snoozedTabsOpen = useModalStore(selectModalOpen('snoozedTabs'));
	// Tab Cleanup Suggestions asks main for its list itself; it needs the theme.
	const tabCleanupOpen = useModalStore(selectModalOpen('tabCleanup'));
	const closeTabCleanup = useCallback(() => useModalStore.getState().closeModal('tabCleanup'), []);
	const accountSwitcherOpen = useModalStore(selectModalOpen('accountSwitcher'));
	const accountSwitcherData = useModalStore(selectModalData('accountSwitcher'));
	// Named agent when the opener passed one (a quota outage card names the agent
	// it belongs to), otherwise whichever agent is in front of the user.
	const accountSwitcherSession = useSessionStore((s) =>
		accountSwitcherOpen
			? accountSwitcherData?.sessionId
				? s.sessions.find((session) => session.id === accountSwitcherData.sessionId)
				: selectActiveSession(s)
			: undefined
	);
	const closeAccountSwitcher = useCallback(
		() => useModalStore.getState().closeModal('accountSwitcher'),
		[]
	);
	// Model & effort picker (Opt+Cmd+.) - same deal: it resolves the tab, agent,
	// and option lists itself, so all it needs from here is the theme.
	// Voice Setup walkthrough. Same deal: it reads the model catalog itself, so
	// all it needs from here is the theme and the Encore flag.
	const voiceSetupOpen = useModalStore(selectModalOpen('voiceSetup'));
	const closeVoiceSetup = useCallback(() => useModalStore.getState().closeModal('voiceSetup'), []);
	// "More options" hands the user to the full Voice Setup panel. Closing this
	// first, rather than stacking, because Settings renders above every modal.
	const openACappellaSettings = useCallback(() => {
		const store = useModalStore.getState();
		store.closeModal('voiceSetup');
		store.openModal('settings', { tab: 'encore' });
	}, []);
	const aCappellaEnabled = useSettingsStore((state) => state.encoreFeatures.aCappella === true);
	const modelEffortOpen = useModalStore(selectModalOpen('modelEffort'));
	const modelEffortData = useModalStore(selectModalData('modelEffort'));
	const closeModelEffort = useCallback(
		() => useModalStore.getState().closeModal('modelEffort'),
		[]
	);
	// Continuity preview: it reads the tab it was opened for and draws it, so it
	// needs only the theme and the target the opener put in the store.
	const continuityPreviewOpen = useModalStore(selectModalOpen('continuityPreview'));
	const continuityPreviewData = useModalStore(selectModalData('continuityPreview'));
	const closeContinuityPreview = useCallback(
		() => useModalStore.getState().closeModal('continuityPreview'),
		[]
	);
	const closeSnoozeTab = useCallback(() => useModalStore.getState().closeModal('snoozeTab'), []);
	// Prompt Links window. Rendered only while its Encore Feature is on, so
	// turning the feature off with the window open also closes it.
	const promptLinksOpen = useModalStore(selectModalOpen('promptLinks'));
	const promptLinksData = useModalStore(selectModalData('promptLinks'));
	const promptLinksEnabled = useSettingsStore((s) =>
		promptLinksAvailable(s.encoreFeatures.promptLinks)
	);
	const recallOpen = useModalStore(selectModalOpen('recall'));
	// Zero footprint while the Encore Feature is off: nothing renders, even if
	// the modal id was left open when the flag flipped.
	const recallEnabled = useSettingsStore((s) => s.encoreFeatures.recall === true);
	const closeRecall = useCallback(() => useModalStore.getState().closeModal('recall'), []);
	const closePromptLinks = useCallback(
		() => useModalStore.getState().closeModal('promptLinks'),
		[]
	);
	const closeSnoozedTabs = useCallback(
		() => useModalStore.getState().closeModal('snoozedTabs'),
		[]
	);

	const handleSnoozeConfirm = useCallback(
		(tabId: string, wakeAt: number, content: SnoozeContent) => {
			// The transcript mirror and the ack ride along inside the service, which
			// `maestro-cli snooze` shares, so a scripted snooze and a clicked one
			// leave the same state behind.
			snoozeTabWithMirror(tabId, wakeAt, content);
		},
		[]
	);

	// Idle-prefetch keyboard-first utility modals after cold start settles so
	// Cmd+P, Cmd+Shift+F, tab switcher, and model effort open immediately on
	// first keypress without dropping muscle-memory keystrokes into the input.
	useEffect(() => {
		if (
			typeof window === 'undefined' ||
			(typeof process !== 'undefined' && Boolean(process.env?.VITEST))
		) {
			return;
		}
		const timer = window.setTimeout(() => {
			void import('../FileSearchModal').catch(() => {});
			void import('../TabSwitcherModal').catch(() => {});
			void import('../CrossTabSearchModal').catch(() => {});
			void import('../ModelEffortModal').catch(() => {});
		}, 1500);
		return () => window.clearTimeout(timer);
	}, []);

	return (
		<>
			{/* --- QUICK ACTIONS MODAL (Cmd+K) --- */}
			{quickActionOpen && (
				<QuickActionsModal
					theme={theme}
					sessions={sessions}
					visibleSessions={visibleSessions}
					setSessions={setSessions}
					activeSessionId={activeSessionId}
					groups={groups}
					setGroups={setGroups}
					shortcuts={shortcuts}
					initialMode={quickActionInitialMode}
					setQuickActionOpen={setQuickActionOpen}
					setActiveSessionId={setActiveSessionId}
					addNewSession={addNewSession}
					setRenameInstanceValue={setRenameInstanceValue}
					setRenameInstanceModalOpen={setRenameInstanceModalOpen}
					setRenameGroupId={setRenameGroupId}
					setRenameGroupValue={setRenameGroupValue}
					setRenameGroupEmoji={setRenameGroupEmoji}
					setRenameGroupIcon={setRenameGroupIcon}
					setRenameGroupColor={setRenameGroupColor}
					setRenameGroupModalOpen={setRenameGroupModalOpen}
					setCreateGroupModalOpen={setCreateGroupModalOpen}
					setLeftSidebarOpen={setLeftSidebarOpen}
					setRightPanelOpen={setRightPanelOpen}
					toggleInputMode={toggleInputMode}
					deleteSession={deleteSession}
					setSettingsModalOpen={setSettingsModalOpen}
					setSettingsTab={setSettingsTab}
					setShortcutsHelpOpen={setShortcutsHelpOpen}
					setAboutModalOpen={setAboutModalOpen}
					setFeedbackModalOpen={setFeedbackModalOpen}
					setLogViewerOpen={setLogViewerOpen}
					setProcessMonitorOpen={setProcessMonitorOpen}
					setUsageDashboardOpen={setUsageDashboardOpen}
					setAgentRunDashboardOpen={setAgentRunDashboardOpen}
					setActiveRightTab={setActiveRightTab}
					setAgentSessionsOpen={setAgentSessionsOpen}
					setMemoryViewerOpen={setMemoryViewerOpen}
					setActiveAgentSessionId={setActiveAgentSessionId}
					isAiMode={isAiMode}
					tabShortcuts={tabShortcuts}
					onRenameTab={onRenameTab}
					onToggleReadOnlyMode={onToggleReadOnlyMode}
					onToggleTabShowThinking={onToggleTabShowThinking}
					onToggleTabEnterToSend={onToggleTabEnterToSend}
					onOpenTabSwitcher={onOpenTabSwitcher}
					onCloseAllTabs={onCloseAllTabs}
					onCloseOtherTabs={onCloseOtherTabs}
					onCloseTabsLeft={onCloseTabsLeft}
					onCloseTabsRight={onCloseTabsRight}
					onCloseTabGroup={onCloseTabGroup}
					setPlaygroundOpen={setPlaygroundOpen}
					onRefreshGitFileState={onRefreshGitFileState}
					onDebugReleaseQueuedItem={onDebugReleaseQueuedItem}
					markdownEditMode={markdownEditMode}
					onToggleMarkdownEditMode={onToggleMarkdownEditMode}
					setUpdateCheckModalOpen={setUpdateCheckModalOpen}
					openWizard={openWizard}
					wizardGoToStep={wizardGoToStep}
					setDebugPackageModalOpen={setDebugPackageModalOpen}
					setDebugApplicationStatsOpen={setDebugApplicationStatsOpen}
					startTour={startTour}
					setFuzzyFileSearchOpen={setFuzzyFileSearchOpen}
					onEditAgent={onEditAgent}
					groupChats={groupChats}
					onNewGroupChat={onNewGroupChat}
					onOpenGroupChat={onOpenGroupChat}
					onCloseGroupChat={onCloseGroupChat}
					onDeleteGroupChat={onDeleteGroupChat}
					activeGroupChatId={activeGroupChatId}
					hasActiveSessionCapability={hasActiveSessionCapability}
					onOpenMergeSession={onOpenMergeSession}
					onOpenSendToAgent={onOpenSendToAgent}
					onQuickCreateWorktree={onQuickCreateWorktree}
					onOpenCreatePR={onOpenCreatePR}
					onSummarizeAndContinue={onSummarizeAndContinue}
					onRunPromptMacro={onRunPromptMacro}
					canSummarizeActiveTab={canSummarizeActiveTab}
					onToggleRemoteControl={onToggleRemoteControl}
					autoRunSelectedDocument={autoRunSelectedDocument}
					autoRunCompletedTaskCount={autoRunCompletedTaskCount}
					onAutoRunResetTasks={onAutoRunResetTasks}
					onToggleAutoRunExpanded={onToggleAutoRunExpanded}
					onClearActiveTerminal={onClearActiveTerminal}
					onCloseCurrentTab={onCloseCurrentTab}
					onMoveTabToFirst={onMoveTabToFirst}
					onMoveTabToLast={onMoveTabToLast}
					onFocusActiveTab={onFocusActiveTab}
					onCopyTabContext={onCopyTabContext}
					onExportTabHtml={onExportTabHtml}
					onPublishTabGist={onPublishTabGist}
					mainPanelRef={mainPanelRef}
					isFilePreviewOpen={isFilePreviewOpen}
					ghCliAvailable={ghCliAvailable}
					onPublishGist={onPublishGist}
					onOpenPlaybookExchange={onOpenMarketplace}
					lastGraphFocusFile={lastGraphFocusFile}
					onOpenLastDocumentGraph={onOpenLastDocumentGraph}
					currentGraphFile={currentGraphFile}
					onOpenCurrentFileInGraph={onOpenCurrentFileInGraph}
					onOpenSymphony={onOpenSymphony}
					onOpenDirectorNotes={onOpenDirectorNotes}
					onOpenMaestroCue={onOpenMaestroCue}
					onOpenPianola={onOpenPianola}
					onConfigureCue={onConfigureCue}
					onOpenQueueBrowser={onOpenQueueBrowser}
					onNewTab={onQuickActionsNewTab}
					onNewFileTab={onQuickActionsNewFileTab}
					onNewBrowserTab={onQuickActionsNewBrowserTab}
					onNewTerminalTab={onQuickActionsNewTerminalTab}
					onGoToNextUnread={onGoToNextUnread}
					onGoToPreviousUnread={onGoToPreviousUnread}
					onNavBack={onNavBack}
					onNavForward={onNavForward}
				/>
			)}

			{/* --- LIGHTBOX MODAL --- */}
			{lightboxImage && (
				<LazyBoundary>
					<LightboxModal
						image={lightboxImage}
						stagedImages={lightboxImages.length > 0 ? lightboxImages : stagedImages}
						onClose={onCloseLightbox}
						onNavigate={onNavigateLightbox}
						onDelete={onDeleteLightboxImage}
						onUpdateImage={onUpdateLightboxImage}
						theme={theme}
					/>
				</LazyBoundary>
			)}

			{/* --- GIT DIFF VIEWER (lazy-loaded) ---
			    `gitDiffCwd` is set when the diff was taken for a specific agent
			    (Left Bar right-click); otherwise it follows the active agent. */}
			{gitDiffPreview && (gitDiffCwd || activeSession) && (
				<LazyBoundary>
					<GitDiffViewer
						diffText={gitDiffPreview}
						cwd={gitDiffCwd ?? gitViewerCwd}
						// Falls back to the active agent, matching the cwd fallback
						// above: the header names whichever agent's repo is on screen.
						sessionId={gitDiffSessionId ?? activeSession?.id}
						// Line comments go back to that same agent as one review.
						enableReview={canReceiveReview(
							gitDiffSessionId ? sessions.find((s) => s.id === gitDiffSessionId) : activeSession
						)}
						theme={theme}
						onClose={onCloseGitDiff}
						onOpenFile={onOpenGitFile}
					/>
				</LazyBoundary>
			)}

			{/* --- GIT LOG VIEWER (lazy-loaded) ---
			    `gitLogTarget` is set when the log was opened for a specific agent
			    (Left Bar right-click); otherwise it follows the active agent. */}
			{gitLogOpen && (gitLogTarget || activeSession) && (
				<LazyBoundary>
					<GitLogViewer
						cwd={gitLogTarget?.cwd ?? gitViewerCwd}
						sessionId={gitLogTarget?.sessionId ?? activeSession?.id}
						theme={theme}
						onClose={onCloseGitLog}
						onOpenFile={onOpenGitFile}
						sshRemoteId={
							gitLogTarget
								? gitLogTarget.sshRemoteId
								: activeSession?.sshRemoteId ||
									(activeSession?.sessionSshRemoteConfig?.enabled
										? activeSession.sessionSshRemoteConfig.remoteId
										: undefined) ||
									undefined
						}
					/>
				</LazyBoundary>
			)}

			{/* --- AUTO RUN SETUP MODAL --- */}
			{autoRunSetupModalOpen && (
				<LazyBoundary>
					<AutoRunSetupModal
						theme={theme}
						onClose={onCloseAutoRunSetup}
						onFolderSelected={onAutoRunFolderSelected}
						currentFolder={activeSession?.autoRunFolderPath}
						sessionName={activeSession?.name}
						sshRemoteId={pathPickerRemoteId(activeSession)}
					/>
				</LazyBoundary>
			)}

			{/* --- BATCH RUNNER MODAL --- */}
			{batchRunnerModalOpen && activeSession && activeSession.autoRunFolderPath && (
				<LazyBoundary>
					<BatchRunnerModal
						theme={theme}
						onClose={onCloseBatchRunner}
						onGo={onStartBatchRun}
						onSave={onSaveBatchPrompt}
						initialPrompt={activeSession.batchRunnerPrompt || ''}
						lastModifiedAt={activeSession.batchRunnerPromptModifiedAt}
						showConfirmation={showConfirmation}
						folderPath={activeSession.autoRunFolderPath}
						presetDocuments={batchRunnerPresetDocuments}
						allDocuments={autoRunDocumentList}
						documentTree={autoRunDocumentTree}
						getDocumentTaskCount={getDocumentTaskCount}
						onRefreshDocuments={onAutoRunRefresh}
						sessionId={activeSession.id}
						onOpenMarketplace={onOpenMarketplace}
					/>
				</LazyBoundary>
			)}

			{/* --- TAB SWITCHER MODAL --- */}
			{tabSwitcherOpen && activeSession?.aiTabs && (
				<LazyBoundary>
					<TabSwitcherModal
						theme={theme}
						tabs={activeSession.aiTabs}
						fileTabs={activeSession.filePreviewTabs}
						terminalTabs={activeSession.terminalTabs}
						browserTabs={activeSession.browserTabs}
						activeTabId={activeSession.activeTabId}
						activeFileTabId={activeSession.activeFileTabId}
						activeTerminalTabId={activeSession.activeTerminalTabId}
						activeBrowserTabId={activeSession.activeBrowserTabId}
						projectRoot={activeSession.projectRoot}
						agentId={activeSession.toolType}
						shortcut={tabShortcuts.tabSwitcher}
						onTabSelect={onTabSelect}
						onFileTabSelect={onFileTabSelect}
						onTerminalTabSelect={onTerminalTabSelect}
						onBrowserTabSelect={onBrowserTabSelect}
						onNamedSessionSelect={onNamedSessionSelect}
						onClose={onCloseTabSwitcher}
						colorBlindMode={colorBlindMode}
					/>
				</LazyBoundary>
			)}

			{/* --- CROSS-TAB MESSAGE SEARCH MODAL --- */}
			{crossTabSearchOpen && activeSession?.aiTabs && (
				<LazyBoundary>
					<CrossTabSearchModal
						theme={theme}
						tabs={activeSession.aiTabs}
						activeTabId={activeSession.activeTabId}
						agentId={activeSession.id}
						shortcut={shortcuts.searchAllTabs}
						onJump={onCrossTabSearchJump}
						onClose={onCloseCrossTabSearch}
					/>
				</LazyBoundary>
			)}

			{/* --- FUZZY FILE SEARCH MODAL --- */}
			{fuzzyFileSearchOpen && activeSession && (
				<LazyBoundary>
					<FileSearchModal
						theme={theme}
						fileTree={filteredFileTree}
						shortcut={shortcuts.fuzzyFileSearch}
						onFileSelect={onFileSearchSelect}
						onClose={onCloseFileSearch}
					/>
				</LazyBoundary>
			)}

			{/* --- PROMPT COMPOSER MODAL --- */}
			{promptComposerOpen && (
				<LazyBoundary>
					<PromptComposerModal
						isOpen={promptComposerOpen}
						onClose={onClosePromptComposer}
						theme={theme}
						initialValue={promptComposerInitialValue}
						onSubmit={onPromptComposerSubmit}
						onSend={onPromptComposerSend}
						sessionName={promptComposerSessionName}
						stagedImages={promptComposerStagedImages}
						setStagedImages={setPromptComposerStagedImages}
						onImageAttachBlocked={onPromptImageAttachBlocked}
						onOpenLightbox={onPromptOpenLightbox}
						tabSaveToHistory={promptTabSaveToHistory}
						onToggleTabSaveToHistory={onPromptToggleTabSaveToHistory}
						tabReadOnlyMode={promptTabReadOnlyMode}
						onToggleTabReadOnlyMode={onPromptToggleTabReadOnlyMode}
						agentId={promptComposerAgentId}
						tabShowThinking={promptTabShowThinking}
						onToggleTabShowThinking={onPromptToggleTabShowThinking}
						supportsThinking={promptSupportsThinking}
						enterToSend={promptEnterToSend}
						onToggleEnterToSend={onPromptToggleEnterToSend}
						activeSession={activeGroupChatId ? undefined : activeSession}
						sessions={activeGroupChatId ? liveSessions : undefined}
						groups={activeGroupChatId ? groups : undefined}
					/>
				</LazyBoundary>
			)}

			{/* --- EXECUTION QUEUE BROWSER --- */}
			{queueBrowserOpen && (
				<LazyBoundary>
					<ExecutionQueueBrowser
						isOpen={queueBrowserOpen}
						onClose={onCloseQueueBrowser}
						sessions={liveSessions}
						activeSessionId={activeSessionId}
						theme={theme}
						onRemoveItem={onRemoveQueueItem}
						onSwitchSession={onSwitchQueueSession}
						onReorderItems={onReorderQueueItems}
						onToggleItemPause={onTogglePauseQueueItem}
						onEditItem={onEditQueueItem}
						onForceSendItem={onForceSendQueueItem}
						onMergeItem={onMergeQueueItem}
					/>
				</LazyBoundary>
			)}

			{/* --- SNOOZE TAB (pick a wake time) --- */}
			{snoozeTabOpen && snoozeTabData && (
				<LazyBoundary>
					<SnoozeTabModal
						theme={theme}
						tabLabel={snoozeTabData.tabLabel}
						canRunWakePrompt={snoozeTabData.canRunWakePrompt}
						onClose={closeSnoozeTab}
						onConfirm={(wakeAt, content) => {
							handleSnoozeConfirm(snoozeTabData.tabId, wakeAt, content);
							closeSnoozeTab();
						}}
					/>
				</LazyBoundary>
			)}

			{/* --- PROMPT LINKS (create, copy, revoke maestro://run links) --- */}
			{recallOpen && recallEnabled && (
				<LazyBoundary>
					<RecallModal theme={theme} onClose={closeRecall} />
				</LazyBoundary>
			)}
			{promptLinksOpen && promptLinksEnabled && (
				<LazyBoundary>
					<PromptLinksModal theme={theme} data={promptLinksData} onClose={closePromptLinks} />
				</LazyBoundary>
			)}

			{/* --- MODEL & EFFORT (keyboard-only per-tab tuning) --- */}
			{modelEffortOpen && modelEffortData && (
				<LazyBoundary>
					<ModelEffortModal
						theme={theme}
						tabId={modelEffortData.tabId}
						onClose={closeModelEffort}
					/>
				</LazyBoundary>
			)}

			{/* --- CONTINUITY PREVIEW (read-only evidence digest of one tab) --- */}
			{continuityPreviewOpen && continuityPreviewData && (
				<LazyBoundary>
					<ContinuityPreviewModal
						key={`${continuityPreviewData.sessionId}:${continuityPreviewData.tabId}`}
						theme={theme}
						sessionId={continuityPreviewData.sessionId}
						tabId={continuityPreviewData.tabId}
						onClose={closeContinuityPreview}
					/>
				</LazyBoundary>
			)}

			{/* --- SNOOZED TABS (list across all agents) --- */}
			{snoozedTabsOpen && (
				<LazyBoundary>
					<SnoozedTabsModal
						theme={theme}
						onClose={closeSnoozedTabs}
						onJumpToTab={onSwitchQueueSession}
					/>
				</LazyBoundary>
			)}
			{/* --- TAB CLEANUP SUGGESTIONS (Local Models, across all agents) --- */}
			{tabCleanupOpen && (
				<LazyBoundary>
					<TabCleanupModal theme={theme} onClose={closeTabCleanup} />
				</LazyBoundary>
			)}
			{voiceSetupOpen && (
				<VoiceSetupModal
					theme={theme}
					enabled={aCappellaEnabled}
					onClose={closeVoiceSetup}
					onOpenSettings={openACappellaSettings}
				/>
			)}

			{/* --- SWITCH ACCOUNT (provider account for one agent) --- */}
			{accountSwitcherOpen && accountSwitcherSession && (
				<LazyBoundary>
					<AccountSwitcherModal
						theme={theme}
						session={accountSwitcherSession}
						onClose={closeAccountSwitcher}
					/>
				</LazyBoundary>
			)}
		</>
	);
});
