import { memo, useMemo } from 'react';
import type React from 'react';
import type { MainPanelHandle } from '../MainPanel/types';
import type { QuitConfirmOptions } from '../QuitConfirmModal';
import { useShallow } from 'zustand/react/shallow';
import { useSessionStore, selectActiveSession } from '../../stores/sessionStore';
import { useGroupChatStore } from '../../stores/groupChatStore';
import { useModalStore } from '../../stores/modalStore';
import type { GitDiffModalData, GitLogModalData } from '../../stores/modalStore';
import type {
	Theme,
	Session,
	GroupChatMessage,
	ModeratorConfig,
	Shortcut,
	KeyboardMasteryStats,
	AutoRunStats,
	MaestroUsageStats,
	RightPanelTab,
	SettingsTab,
	BatchRunConfig,
	AgentError,
	ToolType,
	LeaderboardRegistration,
	ThinkingMode,
	AdditionalDirectory,
	SessionWorktreeConfig,
	ModalSaveOutcome,
	QueuedItemEditPatch,
} from '../../types';
import type { FileNode } from '../../types/fileTree';
import type { WizardStep } from '../Wizard/WizardContext';
import type { GroomingProgress, MergeResult } from '../../types/contextMerge';
import type { PRDetails } from '../CreatePRModal';
import type { FlatFileItem } from '../FileSearchModal';
import type { CrossTabSearchJumpTarget } from '../CrossTabSearchModal';
import type { RecoveryAction } from '../AgentErrorModal';
import type { MergeOptions } from '../MergeSessionModal';
import type { SendToAgentOptions } from '../SendToAgentModal';

// Group components
import { AppInfoModals } from './AppInfoModals';
import { AppConfirmModals } from './AppConfirmModals';
import { AppSessionModals } from './AppSessionModals';
import { AppGroupModals } from './AppGroupModals';
import { AppWorktreeModals } from './AppWorktreeModals';
import { AppUtilityModals } from './AppUtilityModals';
import { AppGroupChatModals } from './AppGroupChatModals';
import { AppAgentModals } from './AppAgentModals';
import type { GroupChatErrorInfo } from './AppAgentModals';
import { getPromptComposerInitialValue } from '../../hooks/modal/usePromptComposerHandlers';

/**
 * Combined props interface for the unified AppModals component.
 * This consolidates all modal group props into a single interface for simpler
 * usage in App.tsx.
 */
export interface AppModalsProps {
	// Common props (sessions/groups/groupChats/modal booleans self-sourced from stores - Tier 1B)
	theme: Theme;
	shortcuts: Record<string, Shortcut>;
	tabShortcuts: Record<string, Shortcut>;

	// --- AppInfoModals props ---
	onCloseShortcutsHelp: () => void;
	hasNoAgents: boolean;
	keyboardMasteryStats: KeyboardMasteryStats;
	onCloseAboutModal: () => void;
	feedbackModalOpen: boolean;
	onCloseFeedbackModal: () => void;
	autoRunStats: AutoRunStats;
	usageStats?: MaestroUsageStats | null;
	onSwitchToSession: (sessionId: string) => void;
	/** Global hands-on time in milliseconds (from settings) */
	handsOnTimeMs: number;
	onOpenLeaderboardRegistration: () => void;
	isLeaderboardRegistered: boolean;
	// leaderboardRegistration is provided via AppAgentModals props below
	onCloseUpdateCheckModal: () => void;
	onCloseProcessMonitor: () => void;
	onNavigateToSession: (sessionId: string, tabId?: string, processType?: string) => void;
	onNavigateToGroupChat: (groupChatId: string) => void;
	onCloseUsageDashboard: () => void;
	onCloseAgentRunDashboard: () => void;
	/** Default time range for the Usage Dashboard from settings */
	defaultStatsTimeRange?: 'day' | 'week' | 'month' | 'quarter' | 'year' | 'all';
	/** Enable colorblind-friendly colors for dashboard charts */
	colorBlindMode?: boolean;

	// --- AppConfirmModals props ---
	confirmModalMessage: string;
	confirmModalOnConfirm: (() => void) | null;
	confirmModalTitle?: string;
	confirmModalDestructive?: boolean;
	onCloseConfirmModal: () => void;
	onConfirmQuit: (options: QuitConfirmOptions) => void;
	onCancelQuit: () => void;
	onQuitWhenIdle: () => void;
	/** Session IDs with active auto-runs (batch processing) */
	activeBatchSessionIds?: string[];

	// --- AppSessionModals props ---
	onCloseNewInstanceModal: () => void;
	onCreateSession: (
		agentId: string,
		workingDir: string,
		name: string,
		nudgeMessage?: string,
		newSessionMessage?: string,
		customPath?: string,
		customArgs?: string,
		customEnvVars?: Record<string, string>,
		customModel?: string,
		customContextWindow?: number,
		customProviderPath?: string,
		sessionSshRemoteConfig?: {
			enabled: boolean;
			remoteId: string | null;
			workingDirOverride?: string;
		},
		customEffort?: string,
		groupId?: string,
		enableMaestroP?: boolean,
		maestroPPath?: string,
		maestroPMode?: 'interactive' | 'dynamic'
	) => void;
	duplicatingSessionId?: string | null; // Session ID to duplicate from
	newInstancePresetGroupId?: string | null; // Group to place the new agent in
	newInstancePresetWorkingDir?: string | null; // Working directory to seed the new agent with
	newInstancePresetSshRemoteId?: string | null; // SSH remote the seeded working directory is on
	onCloseEditAgentModal: () => void;
	onSaveEditAgent: (
		sessionId: string,
		name: string,
		toolType?: ToolType,
		nudgeMessage?: string,
		newSessionMessage?: string,
		customPath?: string,
		customArgs?: string,
		customEnvVars?: Record<string, string>,
		customModel?: string,
		customEffort?: string,
		customContextWindow?: number,
		sessionSshRemoteConfig?: {
			enabled: boolean;
			remoteId: string | null;
			workingDirOverride?: string;
		},
		enableMaestroP?: boolean,
		maestroPPath?: string,
		maestroPMode?: 'interactive' | 'dynamic',
		retryOnAvailabilityErrors?: boolean,
		retryOnTokenExhaustion?: boolean,
		additionalDirectories?: AdditionalDirectory[],
		/** Provenance of `customContextWindow` (finding AD1). */
		contextWindowSource?: 'user-edited'
	) => void;
	editAgentSession: Session | null;
	renameSessionValue: string;
	setRenameSessionValue: (value: string) => void;
	onCloseRenameSessionModal: () => void;
	renameSessionTargetId: string | null;
	onAfterRename?: () => void;
	renameTabId: string | null;
	renameTabInitialName: string;
	onCloseRenameTabModal: () => void;
	onRenameTab: (newName: string) => Promise<ModalSaveOutcome>;
	onAutoNameTab: () => void;

	// --- AppGroupModals props ---
	createGroupModalOpen: boolean;
	createGroupParentId?: string;
	onCloseCreateGroupModal: () => void;
	onGroupCreated?: (groupId: string) => void;
	renameGroupId: string | null;
	renameGroupValue: string;
	setRenameGroupValue: (value: string) => void;
	renameGroupEmoji: string;
	setRenameGroupEmoji: (emoji: string) => void;
	renameGroupIcon?: string;
	setRenameGroupIcon: (icon: string | undefined) => void;
	renameGroupColor?: string;
	setRenameGroupColor: (color: string | undefined) => void;
	onCloseRenameGroupModal: () => void;

	// --- AppWorktreeModals props ---
	onCloseWorktreeConfigModal: () => void;
	onSaveWorktreeConfig: (config: SessionWorktreeConfig) => void;
	onCreateWorktreeFromConfig: (branchName: string, basePath: string) => void;
	onDisableWorktreeConfig: () => void;
	createWorktreeSession: Session | null;
	onCloseCreateWorktreeModal: () => void;
	onCreateWorktree: (branchName: string) => Promise<void>;
	createPRSession: Session | null;
	createPRSourceBranch?: string;
	onCloseCreatePRModal: () => void;
	onPRCreated: (prDetails: PRDetails) => void;
	deleteWorktreeSession: Session | null;
	onCloseDeleteWorktreeModal: () => void;
	onConfirmDeleteWorktree: () => void;
	onConfirmAndDeleteWorktreeOnDisk: () => Promise<void>;

	// --- AppUtilityModals props ---
	/** Left Bar draw order; the first ten own the Opt+Cmd+# slots */
	visibleSessions?: Session[];
	quickActionInitialMode: 'main' | 'move-to-group' | 'agents';
	setQuickActionOpen: (open: boolean) => void;
	setActiveSessionId: (id: string) => void;
	addNewSession: () => void;
	setRenameInstanceValue: (value: string) => void;
	setRenameInstanceModalOpen: (open: boolean) => void;
	setRenameGroupId: (id: string) => void;
	setRenameGroupValueForQuickActions: (value: string) => void;
	setRenameGroupEmojiForQuickActions: (emoji: string) => void;
	setRenameGroupIconForQuickActions: (icon: string | undefined) => void;
	setRenameGroupColorForQuickActions: (color: string | undefined) => void;
	setRenameGroupModalOpenForQuickActions: (open: boolean) => void;
	setCreateGroupModalOpenForQuickActions: (open: boolean) => void;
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
	onQuickActionsRenameTab: () => void;
	onQuickActionsToggleReadOnlyMode: () => void;
	onQuickActionsToggleTabShowThinking: () => void;
	onQuickActionsToggleTabEnterToSend: () => void;
	onQuickActionsOpenTabSwitcher: () => void;
	// Bulk tab close operations (for QuickActionsModal)
	onCloseAllTabs?: () => void;
	onCloseOtherTabs?: (pivotTabId?: string) => void;
	onCloseTabsLeft?: (pivotTabId?: string) => void;
	onCloseTabsRight?: (pivotTabId?: string) => void;
	onCloseTabGroup?: (groupId: string) => void;
	setPlaygroundOpen?: (open: boolean) => void;
	onQuickActionsRefreshGitFileState: () => Promise<void>;
	onQuickActionsDebugReleaseQueuedItem: () => void;
	markdownEditMode: boolean;
	onQuickActionsToggleMarkdownEditMode: () => void;
	setUpdateCheckModalOpenForQuickActions?: (open: boolean) => void;
	openWizard: () => void;
	wizardGoToStep: (step: WizardStep) => void;
	setDebugPackageModalOpen?: (open: boolean) => void;
	setDebugApplicationStatsOpen?: (open: boolean) => void;
	startTour: () => void;
	setFuzzyFileSearchOpen: (open: boolean) => void;
	onEditAgent: (session: Session) => void;
	onNewGroupChat: () => void;
	onOpenGroupChat: (id: string) => void;
	onCloseGroupChat: () => void;
	onDeleteGroupChat: (id: string) => void;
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
	// Tab-level actions
	onCloseCurrentTab?: () => void;
	onMoveTabToFirst?: () => void;
	onMoveTabToLast?: () => void;
	onFocusActiveTab?: () => void;
	onCopyTabContext?: (tabId: string) => void;
	onExportTabHtml?: (tabId: string) => void;
	onPublishTabGist?: (tabId: string) => void;
	mainPanelRef?: React.RefObject<MainPanelHandle | null>;
	// Gist publishing
	isFilePreviewOpen: boolean;
	ghCliAvailable: boolean;
	onPublishGist?: () => void;
	// Document Graph - quick re-open last graph
	lastGraphFocusFile?: string;
	onOpenLastDocumentGraph?: () => void;
	// Document Graph - view the active markdown file
	currentGraphFile?: string;
	onOpenCurrentFileInGraph?: () => void;
	lightboxImage: string | null;
	lightboxImages: string[];
	stagedImages: string[];
	onCloseLightbox: () => void;
	onNavigateLightbox: (img: string) => void;
	onDeleteLightboxImage?: (img: string) => void;
	onUpdateLightboxImage?: (oldImg: string, newDataUrl: string) => void;
	gitDiffPreview: string | null;
	gitViewerCwd: string;
	onCloseGitDiff: () => void;
	/** Open a file clicked in either git viewer as a preview tab. */
	onOpenGitFile?: (absolutePath: string, fileName: string) => void;
	onCloseGitLog: () => void;
	onCloseAutoRunSetup: () => void;
	onAutoRunFolderSelected: (folderPath: string) => void;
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
	// Symphony
	onOpenSymphony?: () => void;
	// Director's Notes
	onOpenDirectorNotes?: () => void;
	// Maestro Cue
	onOpenMaestroCue?: () => void;
	// Pianola
	onOpenPianola?: () => void;
	onConfigureCue?: (session: Session) => void;
	onCloseTabSwitcher: () => void;
	onCloseCrossTabSearch: () => void;
	onCrossTabSearchJump: (target: CrossTabSearchJumpTarget) => void;
	onTabSelect: (tabId: string) => void;
	onFileTabSelect?: (tabId: string) => void;
	onTerminalTabSelect?: (tabId: string) => void;
	onBrowserTabSelect?: (tabId: string) => void;
	onNamedSessionSelect: (
		agentSessionId: string,
		projectPath: string,
		sessionName: string,
		starred?: boolean
	) => void;
	filteredFileTree: FileNode[];
	onCloseFileSearch: () => void;
	onFileSearchSelect: (file: FlatFileItem) => void;
	onClosePromptComposer: () => void;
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
	onGoToPreviousUnread?: () => void;
	// Session/tab history navigation (shared with Cmd+Shift+, / Cmd+Shift+.)
	onNavBack?: () => void;
	onNavForward?: () => void;

	// --- AppGroupChatModals props ---
	onCloseNewGroupChatModal: () => void;
	onCreateGroupChat: (
		name: string,
		moderatorAgentId: string,
		moderatorConfig?: ModeratorConfig,
		requireIdleParticipants?: boolean
	) => void;
	showDeleteGroupChatModal: string | null;
	onCloseDeleteGroupChatModal: () => void;
	onConfirmDeleteGroupChat: () => void;
	showRenameGroupChatModal: string | null;
	onCloseRenameGroupChatModal: () => void;
	onRenameGroupChatFromModal: (newName: string) => void;
	showEditGroupChatModal: string | null;
	onCloseEditGroupChatModal: () => void;
	onUpdateGroupChat: (
		id: string,
		name: string,
		moderatorAgentId: string,
		moderatorConfig?: ModeratorConfig,
		requireIdleParticipants?: boolean
	) => void;
	groupChatMessages: GroupChatMessage[];
	onCloseGroupChatInfo: () => void;
	onOpenModeratorSession: (moderatorSessionId: string) => void;

	// --- AppAgentModals props ---
	onCloseLeaderboardRegistration: () => void;
	leaderboardRegistration: LeaderboardRegistration | null;
	onSaveLeaderboardRegistration: (registration: LeaderboardRegistration) => void;
	onLeaderboardOptOut: () => void;
	onSyncAutoRunStats?: (stats: {
		cumulativeTimeMs: number;
		totalRuns: number;
		currentBadgeLevel: number;
		longestRunMs: number;
		longestRunTimestamp: number;
	}) => void;
	errorSession: Session | null | undefined;
	/** The effective error to display - live or historical from chat log */
	effectiveAgentError: AgentError | null;
	recoveryActions: RecoveryAction[];
	onDismissAgentError: () => void;
	onJumpToAgent?: () => void;
	groupChatError: GroupChatErrorInfo | null;
	groupChatRecoveryActions: RecoveryAction[];
	onClearGroupChatError: () => void;
	onCloseMergeSession: () => void;
	onMerge: (
		targetSessionId: string,
		targetTabId: string | undefined,
		options: MergeOptions
	) => Promise<MergeResult>;
	transferState: 'idle' | 'grooming' | 'creating' | 'complete' | 'error';
	transferProgress: GroomingProgress | null;
	transferSourceAgent: ToolType | null;
	transferTargetAgent: ToolType | null;
	onCancelTransfer: () => void;
	onCompleteTransfer: () => void;
	onCloseSendToAgent: () => void;
	onSendToAgent: (targetSessionId: string, options: SendToAgentOptions) => Promise<MergeResult>;
}

/**
 * AppModals - Unified component that renders all modal groups
 *
 * This is the single entry point for all modals in App.tsx, consolidating:
 * - AppInfoModals: Info/display modals
 * - AppConfirmModals: Confirmation modals
 * - AppSessionModals: Session management modals
 * - AppGroupModals: Group management modals
 * - AppWorktreeModals: Worktree/PR modals
 * - AppUtilityModals: Utility and workflow modals
 * - AppGroupChatModals: Group Chat modals
 * - AppAgentModals: Agent error and transfer modals
 */
const EMPTY_MODAL_SESSIONS: Session[] = [];

export const AppModals = memo(function AppModals(props: AppModalsProps) {
	// Gate reactive `sessions` subscription so AppModals does not re-render its entire
	// modal tree on every streaming chunk or lifecycle sync while all modals are closed.
	const anyModalOpen =
		useModalStore((s) => {
			for (const modal of s.modals.values()) {
				if (modal.open) return true;
			}
			return false;
		}) ||
		Boolean(
			props.errorSession ||
			(props.transferState && props.transferState !== 'idle') ||
			props.duplicatingSessionId ||
			props.editAgentSession ||
			props.feedbackModalOpen ||
			props.groupChatError ||
			props.showDeleteGroupChatModal ||
			props.showRenameGroupChatModal ||
			props.showEditGroupChatModal
		);

	// Self-source data from stores (Tier 1B)
	const { sessions, activeSessionId, groups, setSessions, setGroups } = useSessionStore(
		useShallow((s) => ({
			sessions: anyModalOpen ? s.sessions : EMPTY_MODAL_SESSIONS,
			activeSessionId: anyModalOpen ? s.activeSessionId : '',
			groups: anyModalOpen ? s.groups : s.groups,
			setSessions: s.setSessions,
			setGroups: s.setGroups,
		}))
	);
	const activeSession = useSessionStore((s) => (anyModalOpen ? selectActiveSession(s) : null));
	const { groupChats, activeGroupChatId } = useGroupChatStore(
		useShallow((s) => ({
			groupChats: s.groupChats,
			activeGroupChatId: s.activeGroupChatId,
		}))
	);
	const promptComposerInitialValue = getPromptComposerInitialValue({
		activeGroupChatId,
		groupChats,
		activeInputMode: activeSession?.inputMode,
	});

	// Self-source modal boolean states from modalStore (Tier 1B)
	const {
		shortcutsHelpOpen,
		aboutModalOpen,
		updateCheckModalOpen,
		processMonitorOpen,
		usageDashboardOpen,
		agentRunDashboardOpen,
		confirmModalOpen,
		quitConfirmModalOpen,
		activeTerminalTasks,
		activeCueRunCount,
		activeGroupChatCount,
		newInstanceModalOpen,
		editAgentModalOpen,
		renameSessionModalOpen,
		renameTabModalOpen,
		renameGroupModalOpen,
		worktreeConfigModalOpen,
		createWorktreeModalOpen,
		createPRModalOpen,
		deleteWorktreeModalOpen,
		quickActionOpen,
		tabSwitcherOpen,
		crossTabSearchOpen,
		fuzzyFileSearchOpen,
		promptComposerOpen,
		queueBrowserOpen,
		autoRunSetupModalOpen,
		batchRunnerModalOpen,
		gitLogOpen,
		gitLogTarget,
		gitDiffCwd,
		gitDiffSessionId,
		gitDiffSshRemoteId,
		gitDiffPinned,
		showNewGroupChatModal,
		showGroupChatInfo,
		leaderboardRegistrationOpen,
		mergeSessionModalOpen,
		sendToAgentModalOpen,
	} = useModalStore(
		useShallow((s) => ({
			shortcutsHelpOpen: s.modals.get('shortcutsHelp')?.open ?? false,
			aboutModalOpen: s.modals.get('about')?.open ?? false,
			updateCheckModalOpen: s.modals.get('updateCheck')?.open ?? false,
			processMonitorOpen: s.modals.get('processMonitor')?.open ?? false,
			usageDashboardOpen: s.modals.get('usageDashboard')?.open ?? false,
			agentRunDashboardOpen: s.modals.get('agentRunDashboard')?.open ?? false,
			confirmModalOpen: s.modals.get('confirm')?.open ?? false,
			quitConfirmModalOpen: s.modals.get('quitConfirm')?.open ?? false,
			activeTerminalTasks: (
				s.modals.get('quitConfirm')?.data as
					| {
							activeTerminalTasks?: string[];
							activeCueRunCount?: number;
							activeGroupChatCount?: number;
					  }
					| undefined
			)?.activeTerminalTasks,
			activeCueRunCount:
				(
					s.modals.get('quitConfirm')?.data as
						| {
								activeTerminalTasks?: string[];
								activeCueRunCount?: number;
								activeGroupChatCount?: number;
						  }
						| undefined
				)?.activeCueRunCount ?? 0,
			activeGroupChatCount:
				(
					s.modals.get('quitConfirm')?.data as
						| {
								activeTerminalTasks?: string[];
								activeCueRunCount?: number;
								activeGroupChatCount?: number;
						  }
						| undefined
				)?.activeGroupChatCount ?? 0,
			newInstanceModalOpen: s.modals.get('newInstance')?.open ?? false,
			editAgentModalOpen: s.modals.get('editAgent')?.open ?? false,
			renameSessionModalOpen: s.modals.get('renameInstance')?.open ?? false,
			renameTabModalOpen: s.modals.get('renameTab')?.open ?? false,
			renameGroupModalOpen: s.modals.get('renameGroup')?.open ?? false,
			worktreeConfigModalOpen: s.modals.get('worktreeConfig')?.open ?? false,
			createWorktreeModalOpen: s.modals.get('createWorktree')?.open ?? false,
			createPRModalOpen: s.modals.get('createPR')?.open ?? false,
			deleteWorktreeModalOpen: s.modals.get('deleteWorktree')?.open ?? false,
			quickActionOpen: s.modals.get('quickAction')?.open ?? false,
			tabSwitcherOpen: s.modals.get('tabSwitcher')?.open ?? false,
			crossTabSearchOpen: s.modals.get('crossTabSearch')?.open ?? false,
			fuzzyFileSearchOpen: s.modals.get('fuzzyFileSearch')?.open ?? false,
			promptComposerOpen: s.modals.get('promptComposer')?.open ?? false,
			queueBrowserOpen: s.modals.get('queueBrowser')?.open ?? false,
			autoRunSetupModalOpen: s.modals.get('autoRunSetup')?.open ?? false,
			batchRunnerModalOpen: s.modals.get('batchRunner')?.open ?? false,
			gitLogOpen: s.modals.get('gitLog')?.open ?? false,
			gitLogTarget: (s.modals.get('gitLog')?.data as GitLogModalData | undefined) ?? null,
			gitDiffCwd: (s.modals.get('gitDiff')?.data as GitDiffModalData | undefined)?.cwd ?? null,
			gitDiffSessionId:
				(s.modals.get('gitDiff')?.data as GitDiffModalData | undefined)?.sessionId ?? null,
			gitDiffSshRemoteId:
				(s.modals.get('gitDiff')?.data as GitDiffModalData | undefined)?.sshRemoteId ?? null,
			gitDiffPinned: Boolean(
				(s.modals.get('gitDiff')?.data as GitDiffModalData | undefined)?.cwd !== undefined ||
				(s.modals.get('gitDiff')?.data as GitDiffModalData | undefined)?.sessionId !== undefined
			),
			showNewGroupChatModal: s.modals.get('newGroupChat')?.open ?? false,
			showGroupChatInfo: s.modals.get('groupChatInfo')?.open ?? false,
			leaderboardRegistrationOpen: s.modals.get('leaderboard')?.open ?? false,
			mergeSessionModalOpen: s.modals.get('mergeSession')?.open ?? false,
			sendToAgentModalOpen: s.modals.get('sendToAgent')?.open ?? false,
		}))
	);

	const {
		// Common props
		theme,
		shortcuts,
		tabShortcuts,
		// Info modals
		onCloseShortcutsHelp,
		hasNoAgents,
		keyboardMasteryStats,
		onCloseAboutModal,
		feedbackModalOpen,
		onCloseFeedbackModal,
		autoRunStats,
		usageStats,
		onSwitchToSession,
		handsOnTimeMs,
		onOpenLeaderboardRegistration,
		isLeaderboardRegistered,
		// leaderboardRegistration is destructured below in Agent modals section
		onCloseUpdateCheckModal,
		onCloseProcessMonitor,
		onNavigateToSession,
		onNavigateToGroupChat,
		onCloseUsageDashboard,
		onCloseAgentRunDashboard,
		defaultStatsTimeRange,
		colorBlindMode,
		// Confirm modals
		confirmModalMessage,
		confirmModalOnConfirm,
		confirmModalTitle,
		confirmModalDestructive,
		onCloseConfirmModal,
		onConfirmQuit,
		onCancelQuit,
		onQuitWhenIdle,
		activeBatchSessionIds,
		// Session modals
		onCloseNewInstanceModal,
		onCreateSession,
		duplicatingSessionId,
		newInstancePresetGroupId,
		newInstancePresetWorkingDir,
		newInstancePresetSshRemoteId,
		onCloseEditAgentModal,
		onSaveEditAgent,
		editAgentSession,
		renameSessionValue,
		setRenameSessionValue,
		onCloseRenameSessionModal,
		renameSessionTargetId,
		onAfterRename,
		renameTabId,
		renameTabInitialName,
		onCloseRenameTabModal,
		onRenameTab,
		onAutoNameTab,
		// Group modals
		createGroupModalOpen,
		createGroupParentId,
		onCloseCreateGroupModal,
		onGroupCreated,
		renameGroupId,
		renameGroupValue,
		setRenameGroupValue,
		renameGroupEmoji,
		setRenameGroupEmoji,
		renameGroupIcon,
		setRenameGroupIcon,
		renameGroupColor,
		setRenameGroupColor,
		onCloseRenameGroupModal,
		// Worktree modals
		onCloseWorktreeConfigModal,
		onSaveWorktreeConfig,
		onCreateWorktreeFromConfig,
		onDisableWorktreeConfig,
		createWorktreeSession,
		onCloseCreateWorktreeModal,
		onCreateWorktree,
		createPRSession,
		createPRSourceBranch,
		onCloseCreatePRModal,
		onPRCreated,
		deleteWorktreeSession,
		onCloseDeleteWorktreeModal,
		onConfirmDeleteWorktree,
		onConfirmAndDeleteWorktreeOnDisk,
		// Utility modals
		visibleSessions,
		quickActionInitialMode,
		setQuickActionOpen,
		setActiveSessionId,
		addNewSession,
		setRenameInstanceValue,
		setRenameInstanceModalOpen,
		setRenameGroupId,
		setRenameGroupValueForQuickActions,
		setRenameGroupEmojiForQuickActions,
		setRenameGroupIconForQuickActions,
		setRenameGroupColorForQuickActions,
		setRenameGroupModalOpenForQuickActions,
		setCreateGroupModalOpenForQuickActions,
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
		onQuickActionsRenameTab,
		onQuickActionsToggleReadOnlyMode,
		onQuickActionsToggleTabShowThinking,
		onQuickActionsToggleTabEnterToSend,
		onQuickActionsOpenTabSwitcher,
		// Bulk tab close operations
		onCloseAllTabs,
		onCloseOtherTabs,
		onCloseTabsLeft,
		onCloseTabsRight,
		onCloseTabGroup,
		setPlaygroundOpen,
		onQuickActionsRefreshGitFileState,
		onQuickActionsDebugReleaseQueuedItem,
		markdownEditMode,
		onQuickActionsToggleMarkdownEditMode,
		setUpdateCheckModalOpenForQuickActions,
		openWizard,
		wizardGoToStep,
		setDebugPackageModalOpen,
		setDebugApplicationStatsOpen,
		startTour,
		setFuzzyFileSearchOpen,
		onEditAgent,
		onNewGroupChat,
		onOpenGroupChat,
		onCloseGroupChat,
		onDeleteGroupChat,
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
		lightboxImage,
		lightboxImages,
		stagedImages,
		onCloseLightbox,
		onNavigateLightbox,
		onDeleteLightboxImage,
		onUpdateLightboxImage,
		gitDiffPreview,
		gitViewerCwd,
		onCloseGitDiff,
		onCloseGitLog,
		onOpenGitFile,
		onCloseAutoRunSetup,
		onAutoRunFolderSelected,
		onCloseBatchRunner,
		onStartBatchRun,
		onSaveBatchPrompt,
		showConfirmation,
		autoRunDocumentList,
		autoRunDocumentTree,
		getDocumentTaskCount,
		onAutoRunRefresh,
		onOpenMarketplace,
		// Symphony
		onOpenSymphony,
		// Director's Notes
		onOpenDirectorNotes,
		// Maestro Cue
		onOpenMaestroCue,
		// Pianola
		onOpenPianola,
		onConfigureCue,
		onCloseTabSwitcher,
		onCloseCrossTabSearch,
		onCrossTabSearchJump,
		onTabSelect,
		onFileTabSelect,
		onTerminalTabSelect,
		onBrowserTabSelect,
		onNamedSessionSelect,
		filteredFileTree,
		onCloseFileSearch,
		onFileSearchSelect,
		onClosePromptComposer,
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
		onOpenQueueBrowser,
		onCloseQueueBrowser,
		onRemoveQueueItem,
		onSwitchQueueSession,
		onReorderQueueItems,
		onTogglePauseQueueItem,
		onEditQueueItem,
		onForceSendQueueItem,
		onMergeQueueItem,
		onQuickActionsNewTab,
		onQuickActionsNewFileTab,
		onQuickActionsNewBrowserTab,
		onQuickActionsNewTerminalTab,
		onGoToNextUnread,
		onGoToPreviousUnread,
		onNavBack,
		onNavForward,
		// Group Chat modals
		onCloseNewGroupChatModal,
		onCreateGroupChat,
		showDeleteGroupChatModal,
		onCloseDeleteGroupChatModal,
		onConfirmDeleteGroupChat,
		showRenameGroupChatModal,
		onCloseRenameGroupChatModal,
		onRenameGroupChatFromModal,
		showEditGroupChatModal,
		onCloseEditGroupChatModal,
		onUpdateGroupChat,
		groupChatMessages,
		onCloseGroupChatInfo,
		onOpenModeratorSession,
		// Agent modals
		onCloseLeaderboardRegistration,
		leaderboardRegistration,
		onSaveLeaderboardRegistration,
		onLeaderboardOptOut,
		onSyncAutoRunStats,
		errorSession,
		effectiveAgentError,
		recoveryActions,
		onDismissAgentError,
		onJumpToAgent,
		groupChatError,
		groupChatRecoveryActions,
		onClearGroupChatError,
		onCloseMergeSession,
		onMerge,
		transferState,
		transferProgress,
		transferSourceAgent,
		transferTargetAgent,
		onCancelTransfer,
		onCompleteTransfer,
		onCloseSendToAgent,
		onSendToAgent,
	} = props;

	const sourceSession = useMemo(
		() => (duplicatingSessionId ? sessions.find((s) => s.id === duplicatingSessionId) : undefined),
		[duplicatingSessionId, sessions]
	);

	return (
		<>
			{/* Info/Display Modals */}
			<AppInfoModals
				theme={theme}
				shortcutsHelpOpen={shortcutsHelpOpen}
				onCloseShortcutsHelp={onCloseShortcutsHelp}
				shortcuts={shortcuts}
				tabShortcuts={tabShortcuts}
				hasNoAgents={hasNoAgents}
				keyboardMasteryStats={keyboardMasteryStats}
				aboutModalOpen={aboutModalOpen}
				onCloseAboutModal={onCloseAboutModal}
				feedbackModalOpen={feedbackModalOpen}
				onCloseFeedbackModal={onCloseFeedbackModal}
				autoRunStats={autoRunStats}
				usageStats={usageStats}
				onSwitchToSession={onSwitchToSession}
				handsOnTimeMs={handsOnTimeMs}
				onOpenLeaderboardRegistration={onOpenLeaderboardRegistration}
				isLeaderboardRegistered={isLeaderboardRegistered}
				leaderboardRegistration={leaderboardRegistration}
				updateCheckModalOpen={updateCheckModalOpen}
				onCloseUpdateCheckModal={onCloseUpdateCheckModal}
				processMonitorOpen={processMonitorOpen}
				onCloseProcessMonitor={onCloseProcessMonitor}
				sessions={sessions}
				groups={groups}
				groupChats={groupChats}
				onNavigateToSession={onNavigateToSession}
				onNavigateToGroupChat={onNavigateToGroupChat}
				usageDashboardOpen={usageDashboardOpen}
				onCloseUsageDashboard={onCloseUsageDashboard}
				defaultStatsTimeRange={defaultStatsTimeRange}
				colorBlindMode={colorBlindMode}
				agentRunDashboardOpen={agentRunDashboardOpen}
				onCloseAgentRunDashboard={onCloseAgentRunDashboard}
			/>

			{/* Confirmation Modals */}
			<AppConfirmModals
				theme={theme}
				sessions={sessions}
				confirmModalOpen={confirmModalOpen}
				confirmModalMessage={confirmModalMessage}
				confirmModalOnConfirm={confirmModalOnConfirm}
				confirmModalTitle={confirmModalTitle}
				confirmModalDestructive={confirmModalDestructive}
				onCloseConfirmModal={onCloseConfirmModal}
				quitConfirmModalOpen={quitConfirmModalOpen}
				onConfirmQuit={onConfirmQuit}
				onCancelQuit={onCancelQuit}
				onQuitWhenIdle={onQuitWhenIdle}
				activeBatchSessionIds={activeBatchSessionIds}
				activeTerminalTasks={activeTerminalTasks ?? []}
				activeCueRunCount={activeCueRunCount}
				activeGroupChatCount={activeGroupChatCount}
			/>

			{/* Session Management Modals */}
			<AppSessionModals
				theme={theme}
				sessions={sessions}
				activeSessionId={activeSessionId}
				activeSession={activeSession}
				newInstanceModalOpen={newInstanceModalOpen}
				onCloseNewInstanceModal={onCloseNewInstanceModal}
				onCreateSession={onCreateSession}
				existingSessions={sessions}
				sourceSession={sourceSession}
				newInstancePresetGroupId={newInstancePresetGroupId}
				newInstancePresetWorkingDir={newInstancePresetWorkingDir}
				newInstancePresetSshRemoteId={newInstancePresetSshRemoteId}
				editAgentModalOpen={editAgentModalOpen}
				onCloseEditAgentModal={onCloseEditAgentModal}
				onSaveEditAgent={onSaveEditAgent}
				editAgentSession={editAgentSession}
				renameSessionModalOpen={renameSessionModalOpen}
				renameSessionValue={renameSessionValue}
				setRenameSessionValue={setRenameSessionValue}
				onCloseRenameSessionModal={onCloseRenameSessionModal}
				setSessions={setSessions}
				renameSessionTargetId={renameSessionTargetId}
				onAfterRename={onAfterRename}
				renameTabModalOpen={renameTabModalOpen}
				renameTabId={renameTabId}
				renameTabInitialName={renameTabInitialName}
				onCloseRenameTabModal={onCloseRenameTabModal}
				onRenameTab={onRenameTab}
				onAutoNameTab={onAutoNameTab}
				onOpenManualSetup={() =>
					useModalStore.getState().openModal('newInstance', { duplicatingSessionId: null })
				}
				onOpenWizardSetup={openWizard}
				wizardAvailable={Boolean(openWizard)}
			/>

			{/* Group Management Modals */}
			<AppGroupModals
				theme={theme}
				groups={groups}
				setGroups={setGroups}
				createGroupModalOpen={createGroupModalOpen}
				createGroupParentId={createGroupParentId}
				onCloseCreateGroupModal={onCloseCreateGroupModal}
				onGroupCreated={onGroupCreated}
				renameGroupModalOpen={renameGroupModalOpen}
				renameGroupId={renameGroupId}
				renameGroupValue={renameGroupValue}
				setRenameGroupValue={setRenameGroupValue}
				renameGroupEmoji={renameGroupEmoji}
				setRenameGroupEmoji={setRenameGroupEmoji}
				renameGroupIcon={renameGroupIcon}
				setRenameGroupIcon={setRenameGroupIcon}
				renameGroupColor={renameGroupColor}
				setRenameGroupColor={setRenameGroupColor}
				onCloseRenameGroupModal={onCloseRenameGroupModal}
			/>

			{/* Worktree/PR Modals */}
			<AppWorktreeModals
				theme={theme}
				activeSession={activeSession}
				worktreeConfigModalOpen={worktreeConfigModalOpen}
				onCloseWorktreeConfigModal={onCloseWorktreeConfigModal}
				onSaveWorktreeConfig={onSaveWorktreeConfig}
				onCreateWorktreeFromConfig={onCreateWorktreeFromConfig}
				onDisableWorktreeConfig={onDisableWorktreeConfig}
				createWorktreeModalOpen={createWorktreeModalOpen}
				createWorktreeSession={createWorktreeSession}
				onCloseCreateWorktreeModal={onCloseCreateWorktreeModal}
				onCreateWorktree={onCreateWorktree}
				createPRModalOpen={createPRModalOpen}
				createPRSession={createPRSession}
				createPRSourceBranch={createPRSourceBranch}
				onCloseCreatePRModal={onCloseCreatePRModal}
				onPRCreated={onPRCreated}
				deleteWorktreeModalOpen={deleteWorktreeModalOpen}
				deleteWorktreeSession={deleteWorktreeSession}
				onCloseDeleteWorktreeModal={onCloseDeleteWorktreeModal}
				onConfirmDeleteWorktree={onConfirmDeleteWorktree}
				onConfirmAndDeleteWorktreeOnDisk={onConfirmAndDeleteWorktreeOnDisk}
			/>

			{/* Utility/Workflow Modals */}
			<AppUtilityModals
				theme={theme}
				sessions={sessions}
				setSessions={setSessions}
				activeSessionId={activeSessionId}
				activeSession={activeSession}
				groups={groups}
				setGroups={setGroups}
				shortcuts={shortcuts}
				tabShortcuts={tabShortcuts}
				quickActionOpen={quickActionOpen}
				visibleSessions={visibleSessions}
				quickActionInitialMode={quickActionInitialMode}
				setQuickActionOpen={setQuickActionOpen}
				setActiveSessionId={setActiveSessionId}
				addNewSession={addNewSession}
				setRenameInstanceValue={setRenameInstanceValue}
				setRenameInstanceModalOpen={setRenameInstanceModalOpen}
				setRenameGroupId={setRenameGroupId}
				setRenameGroupValue={setRenameGroupValueForQuickActions}
				setRenameGroupEmoji={setRenameGroupEmojiForQuickActions}
				setRenameGroupIcon={setRenameGroupIconForQuickActions}
				setRenameGroupColor={setRenameGroupColorForQuickActions}
				setRenameGroupModalOpen={setRenameGroupModalOpenForQuickActions}
				setCreateGroupModalOpen={setCreateGroupModalOpenForQuickActions}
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
				onRenameTab={onQuickActionsRenameTab}
				onToggleReadOnlyMode={onQuickActionsToggleReadOnlyMode}
				onToggleTabShowThinking={onQuickActionsToggleTabShowThinking}
				onToggleTabEnterToSend={onQuickActionsToggleTabEnterToSend}
				onOpenTabSwitcher={onQuickActionsOpenTabSwitcher}
				onCloseAllTabs={onCloseAllTabs}
				onCloseOtherTabs={onCloseOtherTabs}
				onCloseTabsLeft={onCloseTabsLeft}
				onCloseTabsRight={onCloseTabsRight}
				onCloseTabGroup={onCloseTabGroup}
				setPlaygroundOpen={setPlaygroundOpen}
				onRefreshGitFileState={onQuickActionsRefreshGitFileState}
				onDebugReleaseQueuedItem={onQuickActionsDebugReleaseQueuedItem}
				markdownEditMode={markdownEditMode}
				onToggleMarkdownEditMode={onQuickActionsToggleMarkdownEditMode}
				setUpdateCheckModalOpen={setUpdateCheckModalOpenForQuickActions}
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
				lastGraphFocusFile={lastGraphFocusFile}
				onOpenLastDocumentGraph={onOpenLastDocumentGraph}
				currentGraphFile={currentGraphFile}
				onOpenCurrentFileInGraph={onOpenCurrentFileInGraph}
				onOpenSymphony={onOpenSymphony}
				onOpenDirectorNotes={onOpenDirectorNotes}
				onOpenMaestroCue={onOpenMaestroCue}
				onOpenPianola={onOpenPianola}
				onConfigureCue={onConfigureCue}
				lightboxImage={lightboxImage}
				lightboxImages={lightboxImages}
				stagedImages={stagedImages}
				onCloseLightbox={onCloseLightbox}
				onNavigateLightbox={onNavigateLightbox}
				onDeleteLightboxImage={onDeleteLightboxImage}
				onUpdateLightboxImage={onUpdateLightboxImage}
				gitDiffPreview={gitDiffPreview}
				gitDiffCwd={gitDiffCwd}
				gitDiffSessionId={gitDiffSessionId}
				gitDiffSshRemoteId={gitDiffSshRemoteId}
				gitDiffPinned={gitDiffPinned}
				gitViewerCwd={gitViewerCwd}
				onCloseGitDiff={onCloseGitDiff}
				gitLogOpen={gitLogOpen}
				gitLogTarget={gitLogTarget}
				onCloseGitLog={onCloseGitLog}
				onOpenGitFile={onOpenGitFile}
				autoRunSetupModalOpen={autoRunSetupModalOpen}
				onCloseAutoRunSetup={onCloseAutoRunSetup}
				onAutoRunFolderSelected={onAutoRunFolderSelected}
				batchRunnerModalOpen={batchRunnerModalOpen}
				onCloseBatchRunner={onCloseBatchRunner}
				onStartBatchRun={onStartBatchRun}
				onSaveBatchPrompt={onSaveBatchPrompt}
				showConfirmation={showConfirmation}
				autoRunDocumentList={autoRunDocumentList}
				autoRunDocumentTree={autoRunDocumentTree}
				getDocumentTaskCount={getDocumentTaskCount}
				onAutoRunRefresh={onAutoRunRefresh}
				onOpenMarketplace={onOpenMarketplace}
				tabSwitcherOpen={tabSwitcherOpen}
				onCloseTabSwitcher={onCloseTabSwitcher}
				crossTabSearchOpen={crossTabSearchOpen}
				onCloseCrossTabSearch={onCloseCrossTabSearch}
				onCrossTabSearchJump={onCrossTabSearchJump}
				onTabSelect={onTabSelect}
				onFileTabSelect={onFileTabSelect}
				onTerminalTabSelect={onTerminalTabSelect}
				onBrowserTabSelect={onBrowserTabSelect}
				onNamedSessionSelect={onNamedSessionSelect}
				colorBlindMode={colorBlindMode}
				fuzzyFileSearchOpen={fuzzyFileSearchOpen}
				filteredFileTree={filteredFileTree}
				onCloseFileSearch={onCloseFileSearch}
				onFileSearchSelect={onFileSearchSelect}
				promptComposerOpen={promptComposerOpen}
				onClosePromptComposer={onClosePromptComposer}
				promptComposerInitialValue={promptComposerInitialValue}
				onPromptComposerSubmit={onPromptComposerSubmit}
				onPromptComposerSend={onPromptComposerSend}
				promptComposerSessionName={promptComposerSessionName}
				promptComposerStagedImages={promptComposerStagedImages}
				setPromptComposerStagedImages={setPromptComposerStagedImages}
				onPromptImageAttachBlocked={onPromptImageAttachBlocked}
				onPromptOpenLightbox={onPromptOpenLightbox}
				promptTabSaveToHistory={promptTabSaveToHistory}
				onPromptToggleTabSaveToHistory={onPromptToggleTabSaveToHistory}
				promptTabReadOnlyMode={promptTabReadOnlyMode}
				onPromptToggleTabReadOnlyMode={onPromptToggleTabReadOnlyMode}
				promptComposerAgentId={promptComposerAgentId}
				promptTabShowThinking={promptTabShowThinking}
				onPromptToggleTabShowThinking={onPromptToggleTabShowThinking}
				promptSupportsThinking={promptSupportsThinking}
				promptEnterToSend={promptEnterToSend}
				onPromptToggleEnterToSend={onPromptToggleEnterToSend}
				queueBrowserOpen={queueBrowserOpen}
				onOpenQueueBrowser={onOpenQueueBrowser}
				onCloseQueueBrowser={onCloseQueueBrowser}
				onQuickActionsNewTab={onQuickActionsNewTab}
				onQuickActionsNewFileTab={onQuickActionsNewFileTab}
				onQuickActionsNewBrowserTab={onQuickActionsNewBrowserTab}
				onQuickActionsNewTerminalTab={onQuickActionsNewTerminalTab}
				onGoToNextUnread={onGoToNextUnread}
				onGoToPreviousUnread={onGoToPreviousUnread}
				onNavBack={onNavBack}
				onNavForward={onNavForward}
				onRemoveQueueItem={onRemoveQueueItem}
				onSwitchQueueSession={onSwitchQueueSession}
				onReorderQueueItems={onReorderQueueItems}
				onTogglePauseQueueItem={onTogglePauseQueueItem}
				onEditQueueItem={onEditQueueItem}
				onForceSendQueueItem={onForceSendQueueItem}
				onMergeQueueItem={onMergeQueueItem}
			/>

			{/* Group Chat Modals */}
			<AppGroupChatModals
				theme={theme}
				groupChats={groupChats}
				showNewGroupChatModal={showNewGroupChatModal}
				onCloseNewGroupChatModal={onCloseNewGroupChatModal}
				onCreateGroupChat={onCreateGroupChat}
				showDeleteGroupChatModal={showDeleteGroupChatModal}
				onCloseDeleteGroupChatModal={onCloseDeleteGroupChatModal}
				onConfirmDeleteGroupChat={onConfirmDeleteGroupChat}
				showRenameGroupChatModal={showRenameGroupChatModal}
				onCloseRenameGroupChatModal={onCloseRenameGroupChatModal}
				onRenameGroupChat={onRenameGroupChatFromModal}
				showEditGroupChatModal={showEditGroupChatModal}
				onCloseEditGroupChatModal={onCloseEditGroupChatModal}
				onUpdateGroupChat={onUpdateGroupChat}
				showGroupChatInfo={showGroupChatInfo}
				activeGroupChatId={activeGroupChatId}
				groupChatMessages={groupChatMessages}
				onCloseGroupChatInfo={onCloseGroupChatInfo}
				onOpenModeratorSession={onOpenModeratorSession}
			/>

			{/* Agent/Transfer Modals */}
			<AppAgentModals
				theme={theme}
				sessions={sessions}
				activeSession={activeSession}
				groupChats={groupChats}
				leaderboardRegistrationOpen={leaderboardRegistrationOpen}
				onCloseLeaderboardRegistration={onCloseLeaderboardRegistration}
				autoRunStats={autoRunStats}
				keyboardMasteryStats={keyboardMasteryStats}
				leaderboardRegistration={leaderboardRegistration}
				onSaveLeaderboardRegistration={onSaveLeaderboardRegistration}
				onLeaderboardOptOut={onLeaderboardOptOut}
				onSyncAutoRunStats={onSyncAutoRunStats}
				errorSession={errorSession}
				effectiveAgentError={effectiveAgentError}
				recoveryActions={recoveryActions}
				onDismissAgentError={onDismissAgentError}
				onJumpToAgent={onJumpToAgent}
				groupChatError={groupChatError}
				groupChatRecoveryActions={groupChatRecoveryActions}
				onClearGroupChatError={onClearGroupChatError}
				mergeSessionModalOpen={mergeSessionModalOpen}
				onCloseMergeSession={onCloseMergeSession}
				onMerge={onMerge}
				transferState={transferState}
				transferProgress={transferProgress}
				transferSourceAgent={transferSourceAgent}
				transferTargetAgent={transferTargetAgent}
				onCancelTransfer={onCancelTransfer}
				onCompleteTransfer={onCompleteTransfer}
				sendToAgentModalOpen={sendToAgentModalOpen}
				onCloseSendToAgent={onCloseSendToAgent}
				onSendToAgent={onSendToAgent}
			/>
		</>
	);
});
