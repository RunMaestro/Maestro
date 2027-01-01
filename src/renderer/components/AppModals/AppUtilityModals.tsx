import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import { createRetryableLazy, LazyBoundary } from '../LazyBoundary';
import { useEventListener } from '../../hooks/utils/useEventListener';
import type React from 'react';
import type { ToolType } from '../../types';
import type {
	Theme,
	Session,
	SettingsTab,
	Group,
	GroupChat,
	Shortcut,
	BatchRunConfig,
	SnoozeContent,
	ThinkingMode,
	ModalSaveOutcome,
	QueuedItemEditPatch,
	UnifiedTabRef,
} from '../../types';
import type { FileNode } from '../../types/fileTree';
import type { MainPanelHandle } from '../MainPanel/types';
import type { WizardStep } from '../Wizard/WizardContext';
import type { FlatFileItem } from '../FileSearchModal';

// Modal & UI stores (for reading per-modal data and canonical setters)
import {
	modalCloser,
	modalSetter,
	useModalStore,
	selectModalData,
	selectModalOpen,
	type RenameGroupModalData,
	type RenameInstanceModalData,
} from '../../stores/modalStore';
import { useUIStore } from '../../stores/uiStore';
import { usePaletteCommandsWanted } from '../../services/paletteCommandRegistry';
import { useSettingsStore } from '../../stores/settingsStore';
import { VoiceSetupModal } from '../Settings/ACappella/VoiceSetupModal';
import { filterLiveAgents } from '../../../shared/agentVisibility';
import type { GitLogModalData } from '../../stores/modalStore';

// Utility Modal Components (lazy-loaded; QuickActionsModal is idle-prefetched after cold start)
const QuickActionsModal = createRetryableLazy(async () => ({
	default: (await import('../QuickActionsModal')).QuickActionsModal,
}));
import { useSessionStore, selectActiveSession } from '../../stores/sessionStore';
const AccountSwitcherModal = createRetryableLazy(async () => ({
	default: (await import('../AccountSwitcherModal')).AccountSwitcherModal,
}));
const OmpBackgroundJobsModal = createRetryableLazy(async () => ({
	default: (await import('../OmpWorkbench/OmpBackgroundJobsModal')).OmpBackgroundJobsModal,
}));
const OmpStackModal = createRetryableLazy(async () => ({
	default: (await import('../OmpWorkbench/OmpStackModal')).OmpStackModal,
}));
const OmpSessionTreeModal = createRetryableLazy(async () => ({
	default: (await import('../OmpWorkbench/OmpSessionTreeModal')).OmpSessionTreeModal,
}));
const OmpScratchpadLauncherModal = createRetryableLazy(async () => ({
	default: (await import('../OmpWorkbench/OmpScratchpadLauncherModal')).OmpScratchpadLauncherModal,
}));
const OmpImportSessionsModal = createRetryableLazy(async () => ({
	default: (await import('../OmpWorkbench/OmpImportSessionsModal')).OmpImportSessionsModal,
}));
import { useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { promptLinksAvailable } from '../../services/promptLinks';
const SketchBooksModal = createRetryableLazy(async () => ({
	default: (await import('../SketchBook/SketchBooksModal')).SketchBooksModal,
}));
import { canUseSketchBook } from '../../utils/sketchBookAvailability';
import { snoozeTabWithMirror } from '../../services/snoozeActions';
import { canReceiveReview } from '../../services/reviewDelivery';
import { pathPickerRemoteId } from '../../services/pathPicker';
import { getSessionSshRemoteId } from '../../utils/sessionHelpers';

// Lazy-loaded heavy/on-demand utility modals (never open at cold start)
const QuickChatModal = createRetryableLazy(async () => ({
	default: (await import('../../quickChat/QuickChatModal')).QuickChatModal,
}));
const LightboxModal = createRetryableLazy(async () => ({
	default: (await import('../LightboxModal')).LightboxModal,
}));
const TabSwitcherModal = createRetryableLazy(async () => ({
	default: (await import('../TabSwitcherModal')).TabSwitcherModal,
}));
const FileSearchModal = createRetryableLazy(async () => ({
	default: (await import('../FileSearchModal')).FileSearchModal,
}));
const SnoozeTabModal = createRetryableLazy(async () => ({
	default: (await import('../SnoozeTabModal')).SnoozeTabModal,
}));
const ModelEffortModal = createRetryableLazy(async () => ({
	default: (await import('../ModelEffortModal')).ModelEffortModal,
}));
const SnoozedTabsModal = createRetryableLazy(async () => ({
	default: (await import('../SnoozedTabsModal')).SnoozedTabsModal,
}));
const ContinuityPreviewModal = createRetryableLazy(async () => ({
	default: (await import('../ContinuityPreviewModal')).ContinuityPreviewModal,
}));
const TabCleanupModal = createRetryableLazy(async () => ({
	default: (await import('../TabCleanupModal')).TabCleanupModal,
}));
const PromptLinksModal = createRetryableLazy(async () => ({
	default: (await import('../PromptLinks/PromptLinksModal')).PromptLinksModal,
}));
const RecallModal = createRetryableLazy(async () => ({
	default: (await import('../Recall/RecallModal')).RecallModal,
}));
const GlobalAiSearchModal = createRetryableLazy(async () => ({
	default: (await import('../GlobalAiSearchModal')).GlobalAiSearchModal,
}));
const TaskBrowserModal = createRetryableLazy(async () => ({
	default: (await import('../TaskBrowser/TaskBrowserModal')).TaskBrowserModal,
}));
const PromptComposerModal = createRetryableLazy(async () => ({
	default: (await import('../PromptComposerModal')).PromptComposerModal,
}));
const ExecutionQueueBrowser = createRetryableLazy(async () => ({
	default: (await import('../ExecutionQueueBrowser')).ExecutionQueueBrowser,
}));
const BatchRunnerModal = createRetryableLazy(async () => ({
	default: (await import('../BatchRunnerModal')).BatchRunnerModal,
}));
const AutoRunSetupModal = createRetryableLazy(async () => ({
	default: (await import('../AutoRun/AutoRunSetupModal')).AutoRunSetupModal,
}));
const GitDiffViewer = createRetryableLazy(async () => ({
	default: (await import('../GitDiffViewer')).GitDiffViewer,
}));
const GitLogViewer = createRetryableLazy(async () => ({
	default: (await import('../GitLogViewer')).GitLogViewer,
}));

function renderLazyModalErrorFallback(theme: Theme, label: string, onDismiss: () => void) {
	return (retry: () => void) => (
		<div
			role="dialog"
			aria-label={`Failed to load ${label}`}
			className="fixed inset-0 z-[150] flex items-center justify-center bg-black/50 p-4"
			onClick={() => {
				retry();
				onDismiss();
			}}
		>
			<div
				className="flex flex-col items-center gap-3 rounded-lg border px-5 py-4 text-center text-xs shadow-lg max-w-xs"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
					color: theme.colors.textMain,
				}}
				onClick={(e) => e.stopPropagation()}
			>
				<span>Could not load {label}.</span>
				<div className="flex items-center gap-2">
					<button
						type="button"
						onClick={retry}
						className="px-2.5 py-1 rounded border text-xs font-medium hover:opacity-80 transition-opacity"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					>
						Retry
					</button>
					<button
						type="button"
						onClick={() => {
							retry();
							onDismiss();
						}}
						className="px-2.5 py-1 rounded text-xs font-medium hover:opacity-80 transition-opacity"
						style={{
							backgroundColor: theme.colors.bgActivity,
							color: theme.colors.textDim,
						}}
					>
						Dismiss
					</button>
				</div>
			</div>
		</div>
	);
}

export type ActiveSessionCapability =
	| 'supportsSessionStorage'
	| 'supportsSlashCommands'
	| 'supportsContextMerge'
	| 'supportsThinkingDisplay'
	| 'supportsProjectMemory';

export type NamedSessionSelectHandler = (
	agentSessionId: string,
	projectPath: string,
	sessionName: string,
	starred?: boolean,
	provider?: ToolType
) => void;

export type PromptOpenLightboxHandler = (
	image: string,
	contextImages?: string[],
	source?: 'staged' | 'history'
) => void;

export type EditQueueItemHandler = (
	sessionId: string,
	itemId: string,
	patch: QueuedItemEditPatch
) => Promise<ModalSaveOutcome>;

export interface AutoRunDocumentTreeNode {
	name: string;
	type: 'file' | 'folder';
	path: string;
	children?: unknown[];
}

/**
 * Props for the AppUtilityModals component
 *
 * NOTE: Canonical modal/UI store setters are read directly from `modalStore` and
 * `uiStore` inside this component rather than prop-drilled through `App.tsx` and
 * `AppModals.tsx`.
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
	setActiveSessionId: (id: string) => void;
	addNewSession: () => void;
	setCreateGroupModalOpen: (open: boolean) => void;
	toggleInputMode: () => void;
	deleteSession: (id: string) => void;
	isAiMode: boolean;
	onQuickActionsRenameTab: () => void;
	onQuickActionsToggleReadOnlyMode: () => void;
	onQuickActionsToggleTabShowThinking: () => void;
	onQuickActionsToggleTabEnterToSend: () => void;
	onQuickActionsOpenTabSwitcher: () => void;
	// Bulk tab close operations
	onCloseAllTabs?: () => void;
	onCloseOtherTabs?: (pivotTabId?: string) => void;
	onCloseTabsLeft?: (pivotTabId?: string) => void;
	onCloseTabsRight?: (pivotTabId?: string) => void;
	onCloseTabGroup?: (groupId: string) => void;
	onQuickActionsRefreshGitFileState: () => Promise<void>;
	onQuickActionsDebugReleaseQueuedItem: () => void;
	markdownEditMode: boolean;
	onQuickActionsToggleMarkdownEditMode: () => void;
	openWizard: () => void;
	wizardGoToStep: (step: WizardStep) => void;
	startTour: () => void;
	onEditAgent: (session: Session) => void;
	groupChats: GroupChat[];
	onNewGroupChat: () => void;
	onOpenGroupChat: (id: string) => void;
	onCloseGroupChat: () => void;
	onDeleteGroupChat: (id: string) => void;
	activeGroupChatId: string | null;
	hasActiveSessionCapability: (capability: ActiveSessionCapability) => boolean;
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
	/** Repo the diff came from, pinned when the diff was fetched. */
	gitDiffCwd?: string | null;
	/** Agent the diff was taken for, so the viewer can name it and send reviews to it. */
	gitDiffSessionId?: string | null;
	/** Pinned SSH remote identity captured when the diff was fetched. */
	gitDiffSshRemoteId?: string | null;
	/** True when the modal captured an explicit repository target (local or SSH). */
	gitDiffPinned?: boolean;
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
	autoRunDocumentTree?: AutoRunDocumentTreeNode[];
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
	/** Close any kind of tab of the active agent, with its usual confirmations. */
	onCloseTab?: (ref: UnifiedTabRef) => void;
	onNamedSessionSelect: NamedSessionSelectHandler;
	/** Whether colorblind-friendly colors should be used for extension badges */
	colorBlindMode?: boolean;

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
	onPromptOpenLightbox: PromptOpenLightboxHandler;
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
	onEditQueueItem: EditQueueItemHandler;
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
// Stable modal-store adapters for QuickActionsModal command builders
const RENAME_INSTANCE_DEFAULT: RenameInstanceModalData = { sessionId: '', value: '' };
const RENAME_GROUP_DEFAULT: RenameGroupModalData = { groupId: '', value: '', emoji: '📂' };

const setQuickActionOpen = (isOpen: boolean, mode?: 'main' | 'move-to-group' | 'agents') => {
	const store = useModalStore.getState();
	if (isOpen) store.openModal('quickAction', { initialMode: mode ?? 'main' });
	else store.closeModal('quickAction');
};
const setSettingsModalOpen = (isOpen: boolean) => {
	const store = useModalStore.getState();
	if (isOpen) store.openModal('settings', { tab: undefined });
	else store.closeModal('settings');
};
const setSettingsTab = (tab: SettingsTab) =>
	useModalStore.getState().updateModalData('settings', { tab });
const setAgentSessionsOpen = (isOpen: boolean) => {
	const store = useModalStore.getState();
	if (isOpen) store.openModal('agentSessions', { activeAgentSessionId: null });
	else store.closeModal('agentSessions');
};
const setActiveAgentSessionId = (activeAgentSessionId: string | null) =>
	useModalStore.getState().updateModalData('agentSessions', { activeAgentSessionId });
const patchRenameInstance = (patch: Partial<RenameInstanceModalData>) => {
	const store = useModalStore.getState();
	if (store.getData('renameInstance')) store.updateModalData('renameInstance', patch);
	else store.openModal('renameInstance', { ...RENAME_INSTANCE_DEFAULT, ...patch });
};
const setRenameInstanceValue = (value: string) => patchRenameInstance({ value });
const setRenameInstanceModalOpen = (isOpen: boolean) => {
	const store = useModalStore.getState();
	if (!isOpen) store.closeModal('renameInstance');
	else
		store.openModal('renameInstance', store.getData('renameInstance') ?? RENAME_INSTANCE_DEFAULT);
};
const patchRenameGroup = (patch: Partial<RenameGroupModalData>) => {
	const store = useModalStore.getState();
	if (store.getData('renameGroup')) store.updateModalData('renameGroup', patch);
	else store.openModal('renameGroup', { ...RENAME_GROUP_DEFAULT, ...patch });
};
const setRenameGroupId = (groupId: string) => patchRenameGroup({ groupId });
const setRenameGroupValue = (value: string) => patchRenameGroup({ value });
const setRenameGroupEmoji = (emoji: string) => patchRenameGroup({ emoji });
const setRenameGroupIcon = (icon: string | undefined) => patchRenameGroup({ icon });
const setRenameGroupColor = (color: string | undefined) => patchRenameGroup({ color });
const setRenameGroupModalOpen = (isOpen: boolean) => {
	const store = useModalStore.getState();
	if (!isOpen) store.closeModal('renameGroup');
	else store.openModal('renameGroup', store.getData('renameGroup') ?? RENAME_GROUP_DEFAULT);
};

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
	setActiveSessionId,
	addNewSession,
	setCreateGroupModalOpen,
	toggleInputMode,
	deleteSession,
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
	onQuickActionsRefreshGitFileState,
	onQuickActionsDebugReleaseQueuedItem,
	markdownEditMode,
	onQuickActionsToggleMarkdownEditMode,
	openWizard,
	wizardGoToStep,
	startTour,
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
	gitDiffSshRemoteId,
	gitDiffPinned,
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
	onTabSelect,
	onFileTabSelect,
	onTerminalTabSelect,
	onBrowserTabSelect,
	onCloseTab,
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
	// Canonical store setters (stable references; avoids prop-drilling 27 setters through AppModals)
	const { setLeftSidebarOpen, setRightPanelOpen, setActiveRightTab } = useUIStore.getState();

	// Live agents only: a dormant Pianola (flag off) is not offered as a prompt
	// target and its queue is not browsed.
	const pianolaEnabled = useSettingsStore((s) => s.encoreFeatures.pianola);
	const usageStatsEnabled = useSettingsStore((s) => s.encoreFeatures.usageStats);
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
	// Sketch Books reads the sketch store itself; switching the Encore Feature
	// off unmounts it, since every `sketch:*` call would be refused.
	const sketchBooksOpen = useModalStore(selectModalOpen('sketchBooks'));
	const sketchBooksData = useModalStore(selectModalData('sketchBooks'));
	const sketchBookAvailable = useSettingsStore((state) => canUseSketchBook(state.encoreFeatures));
	const closeSketchBooks = useCallback(
		() => useModalStore.getState().closeModal('sketchBooks'),
		[]
	);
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
	const closeAccountSwitcher = modalCloser('accountSwitcher');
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
	const closeModelEffort = modalCloser('modelEffort');
	// Continuity preview: it reads the tab it was opened for and draws it, so it
	// needs only the theme and the target the opener put in the store.
	const continuityPreviewOpen = useModalStore(selectModalOpen('continuityPreview'));
	const continuityPreviewData = useModalStore(selectModalData('continuityPreview'));
	const closeContinuityPreview = modalCloser('continuityPreview');
	const closeSnoozeTab = modalCloser('snoozeTab');
	// Prompt Links window. Rendered only while its Encore Feature is on, so
	// turning the feature off with the window open also closes it.
	const promptLinksOpen = useModalStore(selectModalOpen('promptLinks'));
	const promptLinksData = useModalStore(selectModalData('promptLinks'));
	const promptLinksEnabled = useSettingsStore((s) =>
		promptLinksAvailable(s.encoreFeatures.promptLinks)
	);
	const recallOpen = useModalStore(selectModalOpen('recall'));
	const globalAiSearchOpen = useModalStore(selectModalOpen('globalAiSearch'));
	// Quick Chat in a browser. The desktop opens its own window for it.
	const quickChatEnabled = useSettingsStore((s) => s.encoreFeatures.quickChat !== false);
	const quickChatOpen = useModalStore(selectModalOpen('quickChat')) && quickChatEnabled;
	const taskBrowserOpen = useModalStore(selectModalOpen('taskBrowser'));
	const dataviewEnabled = useSettingsStore((s) => s.encoreFeatures.dataview === true);
	const ompWorkbenchEnabled = useSettingsStore((s) => s.encoreFeatures.ompWorkbench === true);
	const ompBgJobsOpen = useOmpWorkbenchStore((s) => s.bgJobsOpen);
	const ompStackOpen = useOmpWorkbenchStore((s) => s.stackPopoverOpen);
	const ompTreeOpen = useOmpWorkbenchStore((s) => s.treeModalOpen);
	const ompScratchpadOpen = useOmpWorkbenchStore((s) => s.scratchpadLauncherOpen);
	const ompImportSessionsOpen = useOmpWorkbenchStore((s) => s.importSessionsOpen);
	const closeOmpBgJobs = useCallback(
		() => useOmpWorkbenchStore.getState().setBgJobsOpen(false),
		[]
	);
	const closeOmpStack = useCallback(
		() => useOmpWorkbenchStore.getState().setStackPopoverOpen(false),
		[]
	);
	const closeOmpTree = useCallback(
		() => useOmpWorkbenchStore.getState().setTreeModalOpen(false),
		[]
	);
	const closeOmpScratchpad = useCallback(
		() => useOmpWorkbenchStore.getState().setScratchpadLauncherOpen(false),
		[]
	);
	const closeOmpImportSessions = useCallback(
		() => useOmpWorkbenchStore.getState().setImportSessionsOpen(false),
		[]
	);
	const activeOmpTab = activeSession?.aiTabs?.find((t) => t.id === activeSession.activeTabId);
	const closeRecall = modalCloser('recall');
	const closeGlobalAiSearch = modalCloser('globalAiSearch');
	const closeQuickChat = modalCloser('quickChat');
	const closeTaskBrowser = modalCloser('taskBrowser');
	const closePromptLinks = modalCloser('promptLinks');
	const closeSnoozedTabs = modalCloser('snoozedTabs');

	const handleSnoozeConfirm = useCallback(
		(tabId: string, wakeAt: number, content: SnoozeContent) => {
			// The transcript mirror and the ack ride along inside the service, which
			// `maestro-cli snooze` shares, so a scripted snooze and a clicked one
			// leave the same state behind.
			snoozeTabWithMirror(tabId, wakeAt, content);
		},
		[]
	);

	const shouldPrefetchModals =
		typeof window !== 'undefined' &&
		!(typeof process !== 'undefined' && Boolean(process.env?.VITEST));
	const quickActionsPrefetchedRef = useRef(false);
	const modifierPrefetchTriggeredRef = useRef(false);
	const prefetchQuickActions = useCallback(() => {
		if (quickActionsPrefetchedRef.current) return;
		quickActionsPrefetchedRef.current = true;
		void import('../QuickActionsModal').catch(() => {
			quickActionsPrefetchedRef.current = false;
		});
	}, []);

	useEventListener(
		'keydown',
		(event) => {
			if (modifierPrefetchTriggeredRef.current || quickActionsPrefetchedRef.current) return;
			const e = event as KeyboardEvent;
			if (e.metaKey || e.ctrlKey || e.key === 'Meta' || e.key === 'Control') {
				modifierPrefetchTriggeredRef.current = true;
				prefetchQuickActions();
			}
		},
		{ enabled: shouldPrefetchModals, capture: true }
	);

	// Prefetch QuickActionsModal right after first paint (and on Ctrl/Meta
	// keydown intent), then idle-prefetch the remaining keyboard-first utility
	// modals after cold start settles so Cmd+K / Cmd+P / Cmd+Shift+F open
	// immediately on first keypress without dynamic chunk fetch latency.
	useEffect(() => {
		if (!shouldPrefetchModals) {
			return;
		}

		let idleHandle: number | null = null;
		let fallbackTimer: number | null = null;
		const rafId = window.requestAnimationFrame(() => {
			if (typeof window.requestIdleCallback === 'function') {
				idleHandle = window.requestIdleCallback(() => prefetchQuickActions(), { timeout: 250 });
			} else {
				fallbackTimer = window.setTimeout(prefetchQuickActions, 50);
			}
		});

		const timer = window.setTimeout(() => {
			prefetchQuickActions();
			void import('../FileSearchModal').catch(() => {});
			void import('../TabSwitcherModal').catch(() => {});
			void import('../ModelEffortModal').catch(() => {});
		}, 1500);

		return () => {
			window.cancelAnimationFrame(rafId);
			if (idleHandle !== null && typeof window.cancelIdleCallback === 'function') {
				window.cancelIdleCallback(idleHandle);
			}
			if (fallbackTimer !== null) {
				window.clearTimeout(fallbackTimer);
			}
			window.clearTimeout(timer);
		};
	}, [shouldPrefetchModals, prefetchQuickActions]);

	// The palette the user sees, and a second one that renders nothing and only
	// publishes its command list while a script or a voice is driving the app
	// (`paletteCommandRegistry`). Two instances of one component, so the commands
	// `maestro-cli nav run` reaches are built by the code that draws Cmd+K.
	const paletteCommandsWanted = usePaletteCommandsWanted();
	const quickActionInstances = useMemo(
		() => [
			...(quickActionOpen ? (['palette'] as const) : []),
			...(paletteCommandsWanted ? (['headless'] as const) : []),
		],
		[quickActionOpen, paletteCommandsWanted]
	);

	return (
		<>
			{/* --- QUICK ACTIONS MODAL (Cmd+K) --- */}
			<LazyBoundary
				errorFallback={
					quickActionOpen
						? renderLazyModalErrorFallback(theme, 'Quick Actions', () => setQuickActionOpen(false))
						: null
				}
			>
				{quickActionInstances.map((instance) => (
					<QuickActionsModal
						key={instance}
						headless={instance === 'headless'}
						theme={theme}
						sessions={sessions}
						visibleSessions={visibleSessions}
						setSessions={setSessions}
						activeSessionId={activeSessionId}
						groups={groups}
						setGroups={setGroups}
						shortcuts={shortcuts}
						initialMode={instance === 'headless' ? 'main' : quickActionInitialMode}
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
						setShortcutsHelpOpen={modalSetter('shortcutsHelp')}
						setAboutModalOpen={modalSetter('about')}
						setFeedbackModalOpen={modalSetter('feedback')}
						setLogViewerOpen={modalSetter('logViewer')}
						setProcessMonitorOpen={modalSetter('processMonitor')}
						setUsageDashboardOpen={usageStatsEnabled ? modalSetter('usageDashboard') : undefined}
						setAgentRunDashboardOpen={pianolaEnabled ? modalSetter('agentRunDashboard') : undefined}
						setActiveRightTab={setActiveRightTab}
						setAgentSessionsOpen={setAgentSessionsOpen}
						setMemoryViewerOpen={modalSetter('memoryViewer')}
						setActiveAgentSessionId={setActiveAgentSessionId}
						isAiMode={isAiMode}
						tabShortcuts={tabShortcuts}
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
						setPlaygroundOpen={modalSetter('playground')}
						onRefreshGitFileState={onQuickActionsRefreshGitFileState}
						onDebugReleaseQueuedItem={onQuickActionsDebugReleaseQueuedItem}
						markdownEditMode={markdownEditMode}
						onToggleMarkdownEditMode={onQuickActionsToggleMarkdownEditMode}
						setUpdateCheckModalOpen={modalSetter('updateCheck')}
						openWizard={openWizard}
						wizardGoToStep={wizardGoToStep}
						setDebugPackageModalOpen={modalSetter('debugPackage')}
						setDebugApplicationStatsOpen={modalSetter('debugApplicationStats')}
						startTour={startTour}
						setFuzzyFileSearchOpen={modalSetter('fuzzyFileSearch')}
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
				))}
			</LazyBoundary>

			{/* --- LIGHTBOX MODAL --- */}
			<LazyBoundary
				errorFallback={
					lightboxImage
						? renderLazyModalErrorFallback(theme, 'Image Viewer', onCloseLightbox)
						: null
				}
			>
				{lightboxImage && (
					<LightboxModal
						image={lightboxImage}
						stagedImages={lightboxImages.length > 0 ? lightboxImages : stagedImages}
						onClose={onCloseLightbox}
						onNavigate={onNavigateLightbox}
						onDelete={onDeleteLightboxImage}
						onUpdateImage={onUpdateLightboxImage}
						theme={theme}
					/>
				)}
			</LazyBoundary>

			{/* --- GIT DIFF VIEWER (lazy-loaded) ---
			    `gitDiffCwd` / `gitDiffSessionId` / `gitDiffSshRemoteId` pin the repo
			    captured when the diff was fetched so switching the active agent
			    while the viewer is open cannot retarget Stage/Revert/Commit. */}
			<LazyBoundary
				errorFallback={
					gitDiffPreview && (gitDiffCwd || activeSession)
						? renderLazyModalErrorFallback(theme, 'Git Diff Viewer', onCloseGitDiff)
						: null
				}
			>
				{gitDiffPreview && (gitDiffCwd || activeSession) && (
					<GitDiffViewer
						diffText={gitDiffPreview}
						workingTree
						cwd={gitDiffCwd ?? gitViewerCwd}
						// Falls back to the active agent only when opened without a pinned target.
						sessionId={gitDiffSessionId ?? activeSession?.id}
						pinnedSshRemoteId={gitDiffPinned ? (gitDiffSshRemoteId ?? null) : undefined}
						// Line comments go back to that same agent as one review.
						enableReview={canReceiveReview(
							gitDiffSessionId ? sessions.find((s) => s.id === gitDiffSessionId) : activeSession
						)}
						theme={theme}
						onClose={onCloseGitDiff}
						onOpenFile={onOpenGitFile}
					/>
				)}
			</LazyBoundary>

			{/* --- GIT LOG VIEWER (lazy-loaded) ---
			    `gitLogTarget` is set when the log was opened for a specific agent
			    (Left Bar right-click); otherwise it follows the active agent. */}
			<LazyBoundary
				errorFallback={
					gitLogOpen && (gitLogTarget || activeSession)
						? renderLazyModalErrorFallback(theme, 'Git Log Viewer', onCloseGitLog)
						: null
				}
			>
				{gitLogOpen && (gitLogTarget || activeSession) && (
					<GitLogViewer
						cwd={gitLogTarget?.cwd ?? gitViewerCwd}
						sessionId={gitLogTarget?.sessionId ?? activeSession?.id}
						theme={theme}
						onClose={onCloseGitLog}
						onOpenFile={onOpenGitFile}
						sshRemoteId={
							gitLogTarget ? gitLogTarget.sshRemoteId : getSessionSshRemoteId(activeSession)
						}
					/>
				)}
			</LazyBoundary>

			{/* --- AUTO RUN SETUP MODAL --- */}
			<LazyBoundary
				errorFallback={
					autoRunSetupModalOpen
						? renderLazyModalErrorFallback(theme, 'Auto Run Setup', onCloseAutoRunSetup)
						: null
				}
			>
				{autoRunSetupModalOpen && (
					<AutoRunSetupModal
						theme={theme}
						onClose={onCloseAutoRunSetup}
						onFolderSelected={onAutoRunFolderSelected}
						currentFolder={activeSession?.autoRunFolderPath}
						sessionName={activeSession?.name}
						sshRemoteId={pathPickerRemoteId(activeSession)}
					/>
				)}
			</LazyBoundary>

			{/* --- BATCH RUNNER MODAL --- */}
			<LazyBoundary
				errorFallback={
					batchRunnerModalOpen && activeSession && activeSession.autoRunFolderPath
						? renderLazyModalErrorFallback(theme, 'Batch Runner', onCloseBatchRunner)
						: null
				}
			>
				{batchRunnerModalOpen && activeSession && activeSession.autoRunFolderPath && (
					<BatchRunnerModal
						// One dialog per agent: its inputs, the verify command among them, must
						// never carry over to the agent that becomes active while it is open.
						key={activeSession.id}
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
				)}
			</LazyBoundary>

			{/* --- TAB SWITCHER MODAL --- */}
			<LazyBoundary
				errorFallback={
					tabSwitcherOpen && activeSession?.aiTabs
						? renderLazyModalErrorFallback(theme, 'Tab Switcher', onCloseTabSwitcher)
						: null
				}
			>
				{tabSwitcherOpen && activeSession?.aiTabs && (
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
						onCloseTab={onCloseTab}
						closeTabShortcut={tabShortcuts.closeTab}
						onClose={onCloseTabSwitcher}
						colorBlindMode={colorBlindMode}
					/>
				)}
			</LazyBoundary>

			{/* --- FUZZY FILE SEARCH MODAL --- */}
			<LazyBoundary
				errorFallback={
					fuzzyFileSearchOpen && activeSession
						? renderLazyModalErrorFallback(theme, 'File Search', onCloseFileSearch)
						: null
				}
			>
				{fuzzyFileSearchOpen && activeSession && (
					<FileSearchModal
						theme={theme}
						fileTree={filteredFileTree}
						shortcut={shortcuts.fuzzyFileSearch}
						onFileSelect={onFileSearchSelect}
						onClose={onCloseFileSearch}
					/>
				)}
			</LazyBoundary>

			{/* --- PROMPT COMPOSER MODAL --- */}
			<LazyBoundary
				errorFallback={
					promptComposerOpen
						? renderLazyModalErrorFallback(theme, 'Prompt Composer', onClosePromptComposer)
						: null
				}
			>
				{promptComposerOpen && (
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
				)}
			</LazyBoundary>

			{/* --- EXECUTION QUEUE BROWSER --- */}
			<LazyBoundary
				errorFallback={
					queueBrowserOpen
						? renderLazyModalErrorFallback(theme, 'Execution Queue', onCloseQueueBrowser)
						: null
				}
			>
				{queueBrowserOpen && (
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
				)}
			</LazyBoundary>

			{/* --- SNOOZE TAB (pick a wake time) --- */}
			<LazyBoundary
				errorFallback={
					snoozeTabOpen && snoozeTabData
						? renderLazyModalErrorFallback(theme, 'Snooze Tab dialog', closeSnoozeTab)
						: null
				}
			>
				{snoozeTabOpen && snoozeTabData && (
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
				)}
			</LazyBoundary>

			{/* --- SEARCH (every agent's conversations; modal id `recall`) --- */}
			<LazyBoundary
				errorFallback={
					recallOpen ? renderLazyModalErrorFallback(theme, 'Search', closeRecall) : null
				}
			>
				{recallOpen && <RecallModal theme={theme} onClose={closeRecall} />}
			</LazyBoundary>

			{/* --- GLOBAL AI SEARCH ANYTHING (modal id `globalAiSearch`) --- */}
			<LazyBoundary
				errorFallback={
					globalAiSearchOpen
						? renderLazyModalErrorFallback(theme, 'AI Search', closeGlobalAiSearch)
						: null
				}
			>
				{globalAiSearchOpen && (
					<GlobalAiSearchModal
						theme={theme}
						onClose={closeGlobalAiSearch}
						onOpenGroupChat={onOpenGroupChat}
					/>
				)}
			</LazyBoundary>

			{/* --- QUICK CHAT (browser only) --- */}
			<LazyBoundary
				errorFallback={
					quickChatOpen ? renderLazyModalErrorFallback(theme, 'Quick Chat', closeQuickChat) : null
				}
			>
				{quickChatOpen && <QuickChatModal theme={theme} onClose={closeQuickChat} />}
			</LazyBoundary>

			{/* --- TASKS (every task in the active agent's vault; Dataview Encore Feature) --- */}
			<LazyBoundary
				errorFallback={
					taskBrowserOpen && dataviewEnabled
						? renderLazyModalErrorFallback(theme, 'Tasks', closeTaskBrowser)
						: null
				}
			>
				{taskBrowserOpen && dataviewEnabled && (
					<TaskBrowserModal theme={theme} onClose={closeTaskBrowser} />
				)}
			</LazyBoundary>
			<LazyBoundary
				errorFallback={
					ompBgJobsOpen && ompWorkbenchEnabled
						? renderLazyModalErrorFallback(theme, 'Background Jobs', closeOmpBgJobs)
						: null
				}
			>
				{ompBgJobsOpen && ompWorkbenchEnabled && (
					<OmpBackgroundJobsModal
						theme={theme}
						isOpen={ompBgJobsOpen}
						activeSessionId={activeSession?.id}
						onClose={closeOmpBgJobs}
					/>
				)}
			</LazyBoundary>
			<LazyBoundary
				errorFallback={
					ompStackOpen && ompWorkbenchEnabled
						? renderLazyModalErrorFallback(theme, 'OMP Stack', closeOmpStack)
						: null
				}
			>
				{ompStackOpen && ompWorkbenchEnabled && (
					<OmpStackModal
						theme={theme}
						isOpen={ompStackOpen}
						session={activeSession ?? undefined}
						activeTab={activeOmpTab}
						onClose={closeOmpStack}
					/>
				)}
			</LazyBoundary>
			<LazyBoundary
				errorFallback={
					ompTreeOpen && ompWorkbenchEnabled
						? renderLazyModalErrorFallback(theme, 'Session Tree', closeOmpTree)
						: null
				}
			>
				{ompTreeOpen && ompWorkbenchEnabled && (
					<OmpSessionTreeModal
						theme={theme}
						isOpen={ompTreeOpen}
						session={activeSession ?? undefined}
						activeTab={activeOmpTab}
						onClose={closeOmpTree}
					/>
				)}
			</LazyBoundary>
			<LazyBoundary
				errorFallback={
					ompScratchpadOpen && ompWorkbenchEnabled
						? renderLazyModalErrorFallback(theme, 'Scratchpad Launcher', closeOmpScratchpad)
						: null
				}
			>
				{ompScratchpadOpen && ompWorkbenchEnabled && (
					<OmpScratchpadLauncherModal
						theme={theme}
						isOpen={ompScratchpadOpen}
						currentCwd={activeSession?.cwd}
						defaultToolType={activeSession?.toolType}
						onClose={closeOmpScratchpad}
					/>
				)}
			</LazyBoundary>
			<LazyBoundary
				errorFallback={
					ompImportSessionsOpen && ompWorkbenchEnabled
						? renderLazyModalErrorFallback(theme, 'Import Sessions', closeOmpImportSessions)
						: null
				}
			>
				{ompImportSessionsOpen && ompWorkbenchEnabled && (
					<OmpImportSessionsModal
						theme={theme}
						isOpen={ompImportSessionsOpen}
						onClose={closeOmpImportSessions}
					/>
				)}
			</LazyBoundary>
			<LazyBoundary
				errorFallback={
					promptLinksOpen && promptLinksEnabled
						? renderLazyModalErrorFallback(theme, 'Prompt Links', closePromptLinks)
						: null
				}
			>
				{promptLinksOpen && promptLinksEnabled && (
					<PromptLinksModal theme={theme} data={promptLinksData} onClose={closePromptLinks} />
				)}
			</LazyBoundary>

			{/* --- MODEL & EFFORT (keyboard-only per-tab tuning) --- */}
			<LazyBoundary
				errorFallback={
					modelEffortOpen && modelEffortData
						? renderLazyModalErrorFallback(theme, 'Model & Effort', closeModelEffort)
						: null
				}
			>
				{modelEffortOpen && modelEffortData && (
					<ModelEffortModal
						theme={theme}
						tabId={modelEffortData.tabId}
						onClose={closeModelEffort}
					/>
				)}
			</LazyBoundary>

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
			<LazyBoundary
				errorFallback={
					snoozedTabsOpen
						? renderLazyModalErrorFallback(theme, 'Snoozed Tabs', closeSnoozedTabs)
						: null
				}
			>
				{snoozedTabsOpen && (
					<SnoozedTabsModal
						theme={theme}
						onClose={closeSnoozedTabs}
						onJumpToTab={onSwitchQueueSession}
					/>
				)}
			</LazyBoundary>
			{/* --- TAB CLEANUP SUGGESTIONS (Local Models, across all agents) --- */}
			{tabCleanupOpen && (
				<LazyBoundary>
					<TabCleanupModal theme={theme} onClose={closeTabCleanup} />
				</LazyBoundary>
			)}
			{/* --- SKETCH BOOKS (every sketch across all agents) --- */}
			{sketchBooksOpen && sketchBookAvailable && (
				<LazyBoundary>
					<SketchBooksModal
						theme={theme}
						agentId={sketchBooksData?.agentId}
						onClose={closeSketchBooks}
					/>
				</LazyBoundary>
			)}
			{voiceSetupOpen && aCappellaEnabled && (
				<VoiceSetupModal
					theme={theme}
					enabled={aCappellaEnabled}
					onClose={closeVoiceSetup}
					onOpenSettings={openACappellaSettings}
				/>
			)}

			{/* --- SWITCH ACCOUNT (provider account for one agent) --- */}
			<LazyBoundary
				errorFallback={
					accountSwitcherOpen && accountSwitcherSession
						? renderLazyModalErrorFallback(theme, 'Account Switcher', closeAccountSwitcher)
						: null
				}
			>
				{accountSwitcherOpen && accountSwitcherSession && (
					<AccountSwitcherModal
						theme={theme}
						session={accountSwitcherSession}
						onClose={closeAccountSwitcher}
					/>
				)}
			</LazyBoundary>
		</>
	);
});
