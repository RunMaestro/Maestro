import { memo, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useSessionStore, selectActiveSession } from '../../stores/sessionStore';
import { useGroupChatStore } from '../../stores/groupChatStore';
import { useModalStore } from '../../stores/modalStore';
import type { GitDiffModalData, GitLogModalData } from '../../stores/modalStore';
import type { Session } from '../../types';

// Group components and their prop interfaces
import { AppInfoModals, type AppInfoModalsProps } from './AppInfoModals';
import { AppConfirmModals, type AppConfirmModalsProps } from './AppConfirmModals';
import { AppSessionModals, type AppSessionModalsProps } from './AppSessionModals';
import { AppGroupModals, type AppGroupModalsProps } from './AppGroupModals';
import { AppWorktreeModals, type AppWorktreeModalsProps } from './AppWorktreeModals';
import { AppUtilityModals, type AppUtilityModalsProps } from './AppUtilityModals';
import { AppGroupChatModals, type AppGroupChatModalsProps } from './AppGroupChatModals';
import { AppAgentModals, type AppAgentModalsProps } from './AppAgentModals';
import { getPromptComposerInitialValue } from '../../hooks/modal/usePromptComposerHandlers';
import { usePaletteCommandsWanted } from '../../services/paletteCommandRegistry';

/**
 * Combined props interface for the unified AppModals component.
 * Composed from the eight modal group prop interfaces via intersection + Omit
 * for fields that AppModals self-sources from Zustand stores.
 */
export type AppModalsProps = Omit<
	AppInfoModalsProps,
	| 'shortcutsHelpOpen'
	| 'aboutModalOpen'
	| 'updateCheckModalOpen'
	| 'processMonitorOpen'
	| 'sessions'
	| 'groups'
	| 'groupChats'
	| 'usageDashboardOpen'
	| 'agentRunDashboardOpen'
	| 'leaderboardRegistration'
> &
	Omit<
		AppConfirmModalsProps,
		| 'theme'
		| 'sessions'
		| 'confirmModalOpen'
		| 'quitConfirmModalOpen'
		| 'activeTerminalTasks'
		| 'activeCueRunCount'
		| 'activeGroupChatCount'
	> &
	Omit<
		AppSessionModalsProps,
		| 'theme'
		| 'sessions'
		| 'activeSessionId'
		| 'activeSession'
		| 'newInstanceModalOpen'
		| 'existingSessions'
		| 'sourceSession'
		| 'editAgentModalOpen'
		| 'renameSessionModalOpen'
		| 'setSessions'
		| 'renameTabModalOpen'
		| 'onOpenManualSetup'
		| 'onOpenWizardSetup'
		| 'wizardAvailable'
	> & {
		/** Session ID to duplicate from (resolved to `sourceSession` via store). */
		duplicatingSessionId?: string | null;
	} & Omit<AppGroupModalsProps, 'theme' | 'groups' | 'setGroups' | 'renameGroupModalOpen'> &
	Omit<
		AppWorktreeModalsProps,
		| 'theme'
		| 'activeSession'
		| 'worktreeConfigModalOpen'
		| 'createWorktreeModalOpen'
		| 'createPRModalOpen'
		| 'deleteWorktreeModalOpen'
	> &
	Omit<
		AppUtilityModalsProps,
		| 'theme'
		| 'sessions'
		| 'setSessions'
		| 'activeSessionId'
		| 'activeSession'
		| 'groups'
		| 'setGroups'
		| 'shortcuts'
		| 'tabShortcuts'
		| 'colorBlindMode'
		| 'quickActionOpen'
		| 'groupChats'
		| 'activeGroupChatId'
		| 'gitDiffCwd'
		| 'gitDiffSessionId'
		| 'gitDiffSshRemoteId'
		| 'gitDiffPinned'
		| 'gitLogOpen'
		| 'gitLogTarget'
		| 'autoRunSetupModalOpen'
		| 'batchRunnerModalOpen'
		| 'tabSwitcherOpen'
		| 'fuzzyFileSearchOpen'
		| 'promptComposerOpen'
		| 'promptComposerInitialValue'
		| 'queueBrowserOpen'
	> &
	Omit<
		AppGroupChatModalsProps,
		| 'theme'
		| 'groupChats'
		| 'showNewGroupChatModal'
		| 'showGroupChatInfo'
		| 'activeGroupChatId'
		| 'onRenameGroupChat'
	> & {
		onRenameGroupChatFromModal: AppGroupChatModalsProps['onRenameGroupChat'];
	} & Omit<
		AppAgentModalsProps,
		| 'theme'
		| 'sessions'
		| 'activeSession'
		| 'groupChats'
		| 'autoRunStats'
		| 'keyboardMasteryStats'
		| 'leaderboardRegistrationOpen'
		| 'mergeSessionModalOpen'
		| 'sendToAgentModalOpen'
	>;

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

const openManualSetupModal = () =>
	useModalStore.getState().openModal('newInstance', { duplicatingSessionId: null });

export const AppModals = memo(function AppModals(props: AppModalsProps) {
	// Gate reactive `sessions` subscription so AppModals does not re-render its entire
	// modal tree on every streaming chunk or lifecycle sync while all modals are closed.
	// The headless palette `maestro-cli nav` reads is a reader like any open modal: without
	// this data it lists no agent, tab or git command.
	const paletteCommandsWanted = usePaletteCommandsWanted();
	const modalDataWanted =
		useModalStore((s) => {
			for (const modal of s.modals.values()) {
				if (modal.open) return true;
			}
			return false;
		}) ||
		paletteCommandsWanted ||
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
			sessions: modalDataWanted ? s.sessions : EMPTY_MODAL_SESSIONS,
			activeSessionId: modalDataWanted ? s.activeSessionId : '',
			groups: s.groups,
			setSessions: s.setSessions,
			setGroups: s.setGroups,
		}))
	);
	const activeSession = useSessionStore((s) => (modalDataWanted ? selectActiveSession(s) : null));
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
		onTabSelect,
		onFileTabSelect,
		onTerminalTabSelect,
		onBrowserTabSelect,
		onCloseTab,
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
				onOpenManualSetup={openManualSetupModal}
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
				setActiveSessionId={setActiveSessionId}
				addNewSession={addNewSession}
				setCreateGroupModalOpen={setCreateGroupModalOpen}
				toggleInputMode={toggleInputMode}
				deleteSession={deleteSession}
				isAiMode={isAiMode}
				onQuickActionsRenameTab={onQuickActionsRenameTab}
				onQuickActionsToggleReadOnlyMode={onQuickActionsToggleReadOnlyMode}
				onQuickActionsToggleTabShowThinking={onQuickActionsToggleTabShowThinking}
				onQuickActionsToggleTabEnterToSend={onQuickActionsToggleTabEnterToSend}
				onQuickActionsOpenTabSwitcher={onQuickActionsOpenTabSwitcher}
				onCloseAllTabs={onCloseAllTabs}
				onCloseOtherTabs={onCloseOtherTabs}
				onCloseTabsLeft={onCloseTabsLeft}
				onCloseTabsRight={onCloseTabsRight}
				onCloseTabGroup={onCloseTabGroup}
				onQuickActionsRefreshGitFileState={onQuickActionsRefreshGitFileState}
				onQuickActionsDebugReleaseQueuedItem={onQuickActionsDebugReleaseQueuedItem}
				markdownEditMode={markdownEditMode}
				onQuickActionsToggleMarkdownEditMode={onQuickActionsToggleMarkdownEditMode}
				openWizard={openWizard}
				wizardGoToStep={wizardGoToStep}
				startTour={startTour}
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
				onTabSelect={onTabSelect}
				onFileTabSelect={onFileTabSelect}
				onTerminalTabSelect={onTerminalTabSelect}
				onBrowserTabSelect={onBrowserTabSelect}
				onCloseTab={onCloseTab}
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
