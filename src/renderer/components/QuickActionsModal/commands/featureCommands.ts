import type { Session } from '../../../types';
import type { ActiveTabInfo, QuickAction } from '../types';
import { editClipboardImage } from '../../ImageAnnotator/editClipboardImage';
import { requestEditLastQueuedMessage } from '../../../services/editQueuedMessage';
import { requestSteerSend } from '../../../services/chatSteering';
import { requestHoldSend } from '../../../hooks/input/useInputKeyDown';
import { useGroupChatStore } from '../../../stores/groupChatStore';
import { openConfirmModal, useModalStore } from '../../../stores/modalStore';
import { notifyToast } from '../../../stores/notificationStore';
import { isWebDesktop } from '../../../utils/runtimeContext';
import { getProviderProfileConfig } from '../../../../shared/providerProfiles';

interface BuildFeatureCommandsArgs {
	activeSession: Session | undefined;
	activeGroupChatId?: string | null;
	/** Resolved active tab type; AI-context commands only apply when this is 'ai'. */
	activeTabType?: ActiveTabInfo['activeTabType'];
	canSummarizeActiveTab?: boolean;
	markdownEditMode?: boolean;
	isFilePreviewOpen?: boolean;
	ghCliAvailable?: boolean;
	lastGraphFocusFile?: string;
	/** Name of the active markdown file, set only when one is open in the preview. */
	currentGraphFile?: string;
	hasActiveSessionCapability?: (
		capability:
			| 'supportsSessionStorage'
			| 'supportsSlashCommands'
			| 'supportsContextMerge'
			| 'supportsProjectMemory'
	) => boolean;
	setQuickActionOpen: (open: boolean) => void;
	setSuccessFlashNotification: (message: string | null) => void;
	setAgentSessionsOpen: (open: boolean) => void;
	setActiveAgentSessionId: (id: string | null) => void;
	setMemoryViewerOpen?: (open: boolean) => void;
	setFuzzyFileSearchOpen?: (open: boolean) => void;
	setUsageDashboardOpen?: (open: boolean) => void;
	setAgentRunDashboardOpen?: (open: boolean) => void;
	onSummarizeAndContinue?: () => void;
	onOpenMergeSession?: () => void;
	onOpenSendToAgent?: () => void;
	onOpenQueueBrowser?: () => void;
	onOpenPlaybookExchange?: () => void;
	onOpenSymphony?: () => void;
	onOpenDirectorNotes?: () => void;
	onOpenMaestroCue?: () => void;
	onOpenPianola?: () => void;
	/** Present only when Computer History can be opened here (Encore on, desktop). */
	onOpenComputerHistory?: () => void;
	/** Present only when the Dataview Encore Feature is on. */
	onOpenTaskBrowser?: () => void;
	onConfigureCue?: (session: Session) => void;
	onOpenLastDocumentGraph?: () => void;
	onOpenCurrentFileInGraph?: () => void;
	onPublishGist?: () => void;
	bionifyReadingMode: boolean;
	setBionifyReadingMode: (enabled: boolean) => void;
	audioFeedbackEnabled: boolean;
	setAudioFeedbackEnabled: (enabled: boolean) => void;
	idleNotificationEnabled: boolean;
	setIdleNotificationEnabled: (enabled: boolean) => void;
	showStarredSessionsSection: boolean;
	setShowStarredSessionsSection: (enabled: boolean) => void;
	shortcuts: {
		usageDashboard?: QuickAction['shortcut'];
		agentSessions?: QuickAction['shortcut'];
		openMemoryViewer?: QuickAction['shortcut'];
		switchAccount?: QuickAction['shortcut'];
		signInEverywhere?: QuickAction['shortcut'];
		executionQueue?: QuickAction['shortcut'];
		sendAllDrafts?: QuickAction['shortcut'];
		editLastQueuedMessage?: QuickAction['shortcut'];
		steerSend?: QuickAction['shortcut'];
		openSymphony?: QuickAction['shortcut'];
		directorNotes?: QuickAction['shortcut'];
		openCue?: QuickAction['shortcut'];
		computerHistory?: QuickAction['shortcut'];
		taskBrowser?: QuickAction['shortcut'];
		fuzzyFileSearch?: QuickAction['shortcut'];
		editClipboardImage?: QuickAction['shortcut'];
	};
}

function flash(
	setSuccessFlashNotification: (message: string | null) => void,
	message: string
): void {
	setSuccessFlashNotification(message);
	setTimeout(() => setSuccessFlashNotification(null), 2000);
}

export function buildFeatureCommands({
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
	onOpenComputerHistory,
	onOpenTaskBrowser,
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
	shortcuts,
}: BuildFeatureCommandsArgs): QuickAction[] {
	const commands: QuickAction[] = [
		{
			id: 'editClipboardImage',
			label: 'Edit Image from Clipboard',
			subtext: 'Open the image annotator on the current clipboard image',
			shortcut: shortcuts.editClipboardImage,
			action: () => {
				setQuickActionOpen(false);
				void editClipboardImage();
			},
		},
		{
			id: 'toggleBionifyReadingMode',
			label: bionifyReadingMode ? 'Turn Off Bionify Emphasis' : 'Turn On Bionify Emphasis',
			subtext: `Bionify emphasis: ${bionifyReadingMode ? 'enabled' : 'disabled'}`,
			action: () => {
				const newState = !bionifyReadingMode;
				setBionifyReadingMode(newState);
				flash(setSuccessFlashNotification, newState ? 'Bionify: ON' : 'Bionify: OFF');
				setQuickActionOpen(false);
			},
		},
		{
			id: 'toggleCustomNotification',
			label: audioFeedbackEnabled
				? 'Turn Off Custom Notifications'
				: 'Turn On Custom Notifications',
			subtext: `Custom notifications: ${audioFeedbackEnabled ? 'enabled' : 'disabled'}`,
			action: () => {
				const newState = !audioFeedbackEnabled;
				setAudioFeedbackEnabled(newState);
				flash(
					setSuccessFlashNotification,
					newState ? 'Custom Notifications: ON' : 'Custom Notifications: OFF'
				);
				setQuickActionOpen(false);
			},
		},
		{
			id: 'toggleIdleNotification',
			label: idleNotificationEnabled ? 'Turn Off Idle Notifications' : 'Turn On Idle Notifications',
			subtext: `Idle notifications: ${idleNotificationEnabled ? 'enabled' : 'disabled'}`,
			action: () => {
				const newState = !idleNotificationEnabled;
				setIdleNotificationEnabled(newState);
				flash(
					setSuccessFlashNotification,
					newState ? 'Idle Notifications: ON' : 'Idle Notifications: OFF'
				);
				setQuickActionOpen(false);
			},
		},
		{
			id: 'toggleStarredSessionsSection',
			label: showStarredSessionsSection
				? 'Hide Starred Sessions Section'
				: 'Show Starred Sessions Section',
			subtext: `Starred Sessions section: ${showStarredSessionsSection ? 'visible' : 'hidden'}`,
			action: () => {
				const newState = !showStarredSessionsSection;
				setShowStarredSessionsSection(newState);
				flash(
					setSuccessFlashNotification,
					newState ? 'Starred Sessions: SHOWN' : 'Starred Sessions: HIDDEN'
				);
				setQuickActionOpen(false);
			},
		},
	];

	if (onOpenQueueBrowser) {
		commands.push({
			id: 'executionQueue',
			label: 'View Execution Queue',
			shortcut: shortcuts.executionQueue,
			subtext: 'Browse and manage queued prompts across agents',
			action: () => {
				onOpenQueueBrowser();
				setQuickActionOpen(false);
			},
		});
	}

	// Listed even with no drafts, for the reason the queue editor below gives: a
	// command hunted for by name has to be findable. The review says when it is empty.
	commands.push({
		id: 'sendAllDrafts',
		label: 'Review All Draft Messages',
		shortcut: shortcuts.sendAllDrafts,
		subtext: 'Review, edit, send or delete unsent drafts across agents',
		action: () => {
			setQuickActionOpen(false);
			useModalStore.getState().openModal('draftMessages');
		},
	});

	if (activeGroupChatId) {
		// The room's own queue, drawn above its composer. Same two entries and the same
		// services as a tab's: each routes to the room while one is on screen.
		const roomQueue = useGroupChatStore.getState().groupChatQueues[activeGroupChatId]?.items ?? [];
		commands.push(
			{
				id: 'editLastQueuedMessage',
				label: 'Edit Last Queued Message',
				subtext:
					roomQueue.length > 0
						? `Edit the newest of ${roomQueue.length} queued message${
								roomQueue.length === 1 ? '' : 's'
							} in this room`
						: 'Nothing is queued in this room',
				shortcut: shortcuts.editLastQueuedMessage,
				action: () => {
					setQuickActionOpen(false);
					requestEditLastQueuedMessage();
				},
			},
			{
				id: 'steerSend',
				label: 'Steer Running Turn',
				subtext: 'Send the draft, or the newest queued message, into the round in progress',
				shortcut: shortcuts.steerSend,
				action: () => {
					setQuickActionOpen(false);
					requestSteerSend();
				},
			}
		);
	} else if (activeSession) {
		// Listed even with an empty queue, and deliberately not hidden: a command a
		// user goes hunting for by name has to be findable, and the service says
		// which empty it hit ("Nothing queued to edit" vs "Only commands are
		// queued") rather than the palette guessing here.
		const editableQueuedCount = (activeSession.executionQueue ?? []).filter(
			(item) => item.type !== 'command'
		).length;
		commands.push({
			id: 'editLastQueuedMessage',
			label: 'Edit Last Queued Message',
			subtext:
				editableQueuedCount > 0
					? `Edit the newest of ${editableQueuedCount} queued message${
							editableQueuedCount === 1 ? '' : 's'
						}`
					: 'Nothing is queued on this agent',
			shortcut: shortcuts.editLastQueuedMessage,
			action: () => {
				setQuickActionOpen(false);
				requestEditLastQueuedMessage();
			},
		});
		// Listed for every AI-mode agent rather than only a steerable one, for the
		// same reason as the entry above: the service says why a steer cannot run
		// (wrong transport, nothing queued), which a hidden entry never could.
		if (activeSession.inputMode === 'ai') {
			commands.push({
				id: 'steerSend',
				label: 'Steer Running Turn',
				subtext: 'Send the draft, or the newest queued message, into the turn in progress',
				shortcut: shortcuts.steerSend,
				action: () => {
					setQuickActionOpen(false);
					requestSteerSend();
				},
			});
			// The Send menu's fourth row. No chord of its own, so the palette is
			// its only keyboard path.
			commands.push({
				id: 'holdSend',
				label: 'Queue Held',
				subtext: 'Queue the draft paused; it waits on its card until you resume it',
				action: () => {
					setQuickActionOpen(false);
					requestHoldSend();
				},
			});
		}
	}

	if (setUsageDashboardOpen) {
		commands.push({
			id: 'usageDashboard',
			label: 'Usage Dashboard',
			shortcut: shortcuts.usageDashboard,
			action: () => {
				setUsageDashboardOpen(true);
				setQuickActionOpen(false);
			},
		});
	}

	if (activeSession && hasActiveSessionCapability?.('supportsSessionStorage')) {
		commands.push({
			id: 'agentSessions',
			label: `View Agent Sessions for ${activeSession.name}`,
			shortcut: shortcuts.agentSessions,
			action: () => {
				setActiveAgentSessionId(null);
				setAgentSessionsOpen(true);
				setQuickActionOpen(false);
			},
		});
	}

	if (
		activeSession &&
		setMemoryViewerOpen &&
		hasActiveSessionCapability?.('supportsProjectMemory')
	) {
		commands.push({
			id: 'openMemoryViewer',
			label: `View Agent Memories for ${activeSession.name}`,
			shortcut: shortcuts.openMemoryViewer,
			action: () => {
				setMemoryViewerOpen(true);
				setQuickActionOpen(false);
			},
		});
	}

	if (activeSession && getProviderProfileConfig(activeSession.toolType)) {
		commands.push({
			id: 'switchAccount',
			label: 'Switch Provider Account',
			subtext: `Move ${activeSession.name} onto another signed-in account`,
			shortcut: shortcuts.switchAccount,
			action: () => {
				setQuickActionOpen(false);
				useModalStore.getState().openModal('accountSwitcher', { sessionId: activeSession.id });
			},
		});
	}

	if (!isWebDesktop()) {
		commands.push({
			id: 'signInEverywhere',
			label: 'Sign in Everywhere',
			subtext: 'See which SSH hosts each provider account is signed in on, and sign in the rest',
			shortcut: shortcuts.signInEverywhere,
			action: () => {
				setQuickActionOpen(false);
				useModalStore.getState().openModal('signInEverywhere');
			},
		});
	}

	if (activeTabType === 'ai' && canSummarizeActiveTab && onSummarizeAndContinue) {
		commands.push({
			id: 'summarizeAndContinue',
			label: 'Context: Compact',
			subtext: 'Compact context into a fresh tab',
			action: () => {
				onSummarizeAndContinue();
				setQuickActionOpen(false);
			},
		});
	}

	// Context: Preview Continuity. Read only, so it is offered for any AI tab that
	// has an entry to read, with no capability gate: it asks no provider anything.
	// Opened straight on the modal store (the tab menu does the same), carrying the
	// tab it was opened for. The palette closes first so it does not take the new
	// modal's layer down with it.
	const activeAiTab =
		activeTabType === 'ai'
			? activeSession?.aiTabs.find((t) => t.id === activeSession.activeTabId)
			: undefined;
	if (activeSession && activeAiTab && (activeAiTab.logs?.length ?? 0) >= 1) {
		commands.push({
			id: 'continuityPreview',
			label: 'Context: Preview Continuity',
			subtext: 'Read what a continuation of this tab would have to keep (read only)',
			action: () => {
				setQuickActionOpen(false);
				useModalStore
					.getState()
					.openModal('continuityPreview', { sessionId: activeSession.id, tabId: activeAiTab.id });
			},
		});
	}

	if (
		activeTabType === 'ai' &&
		activeSession &&
		hasActiveSessionCapability?.('supportsContextMerge') &&
		onOpenMergeSession
	) {
		commands.push({
			id: 'mergeSession',
			label: 'Context: Merge Into',
			subtext: 'Merge current context into another session',
			action: () => {
				onOpenMergeSession();
				setQuickActionOpen(false);
			},
		});
	}

	if (
		activeTabType === 'ai' &&
		activeSession &&
		hasActiveSessionCapability?.('supportsContextMerge') &&
		onOpenSendToAgent
	) {
		commands.push({
			id: 'sendToAgent',
			label: 'Context: Send to Agent',
			subtext: 'Transfer context to a different AI agent',
			action: () => {
				onOpenSendToAgent();
				setQuickActionOpen(false);
			},
		});
	}

	if (onOpenPlaybookExchange) {
		commands.push({
			id: 'openPlaybookExchange',
			label: 'Playbook Exchange',
			subtext: 'Browse and import community playbooks',
			action: () => {
				onOpenPlaybookExchange();
				setQuickActionOpen(false);
			},
		});
	}

	if (onOpenSymphony) {
		commands.push({
			id: 'openSymphony',
			label: 'Maestro Symphony',
			shortcut: shortcuts.openSymphony,
			subtext: 'Contribute to open source projects',
			action: () => {
				onOpenSymphony();
				setQuickActionOpen(false);
			},
		});
	}

	if (onOpenDirectorNotes) {
		commands.push({
			id: 'directorNotes',
			label: "Director's Notes",
			shortcut: shortcuts.directorNotes,
			subtext: 'View unified history and AI synopsis across all sessions',
			action: () => {
				onOpenDirectorNotes();
				setQuickActionOpen(false);
			},
		});
	}

	if (onOpenMaestroCue) {
		commands.push({
			id: 'maestro-cue',
			label: 'Maestro Cue',
			shortcut: shortcuts.openCue,
			subtext: 'Event-driven automation dashboard',
			action: () => {
				onOpenMaestroCue();
				setQuickActionOpen(false);
			},
		});
		commands.push({
			id: 'maestro-cue-safety',
			label: 'Maestro Cue: Safety & Active Overrides',
			subtext: 'Inspect boundary presets, active overrides, and pending escalations',
			action: () => {
				useModalStore.getState().openModal('cueModal', { initialTab: 'safety' });
				setQuickActionOpen(false);
			},
		});
		if (!isWebDesktop()) {
			commands.push({
				id: 'maestro-cue-revert-overrides',
				label: 'Maestro Cue: Revert All Safety Overrides',
				subtext: 'Revoke all active policy waivers and return Cue to safe defaults',
				action: () => {
					setQuickActionOpen(false);
					openConfirmModal(
						'Revoke all active Maestro Cue policy waivers and revert to safe defaults?',
						async () => {
							try {
								const revoked = await window.maestro.cuePolicy.revokeAllWaivers({
									reason: 'Reverted all overrides from command palette',
								});
								notifyToast({
									color: 'green',
									title: 'Cue safety overrides reverted',
									message:
										revoked.length > 0
											? `Revoked ${revoked.length} active ${revoked.length === 1 ? 'waiver' : 'waivers'}.`
											: 'No active waivers to revoke.',
								});
							} catch (err) {
								notifyToast({
									color: 'red',
									title: 'Failed to revert Cue overrides',
									message: err instanceof Error ? err.message : 'Could not revoke waivers.',
								});
							}
						}
					);
				},
			});
		}
	}

	if (setAgentRunDashboardOpen) {
		commands.push({
			id: 'agent-run-dashboard',
			label: 'AgentRun Dashboard',
			subtext: 'Inspect agent runs, campaigns, events, reviews, and Pianola-linked work',
			action: () => {
				setAgentRunDashboardOpen(true);
				setQuickActionOpen(false);
			},
		});
	}

	if (onOpenPianola) {
		commands.push({
			id: 'pianola',
			label: 'Pianola',
			subtext: 'What needs you, watched agents, rules, history and memory',
			action: () => {
				onOpenPianola();
				setQuickActionOpen(false);
			},
		});
	}

	if (onOpenComputerHistory) {
		commands.push({
			id: 'computer-history',
			label: 'Computer History',
			shortcut: shortcuts.computerHistory,
			subtext: 'Browse and search what you saw and typed across apps',
			action: () => {
				onOpenComputerHistory();
				setQuickActionOpen(false);
			},
		});
	}

	if (onOpenTaskBrowser) {
		commands.push({
			id: 'task-browser',
			label: 'Tasks',
			shortcut: shortcuts.taskBrowser,
			subtext: "Browse and filter the tasks in this agent's vault",
			action: () => {
				onOpenTaskBrowser();
				setQuickActionOpen(false);
			},
		});
	}

	if (onConfigureCue && activeSession) {
		commands.push({
			id: 'configure-cue',
			label: `Configure Maestro Cue: ${activeSession.name}`,
			subtext: 'Open YAML editor for event-driven automation',
			action: () => {
				onConfigureCue(activeSession);
				setQuickActionOpen(false);
			},
		});
	}

	if (currentGraphFile && onOpenCurrentFileInGraph) {
		commands.push({
			id: 'viewInDocumentGraph',
			label: 'View in Document Graph',
			subtext: `Focus the graph on ${currentGraphFile}`,
			// No chord. This used to advertise Cmd+Shift+G, which belongs to View
			// Git Log - the File Preview handled the key itself, so the graph
			// silently won whenever a markdown preview had focus. The key was in no
			// registry, so it could not be seen in Settings or rebound out of the
			// way. The graph keeps its toolbar button and this entry.
			action: () => {
				onOpenCurrentFileInGraph();
				setQuickActionOpen(false);
			},
		});
	}

	if (lastGraphFocusFile && onOpenLastDocumentGraph) {
		commands.push({
			id: 'lastDocumentGraph',
			label: 'Open Last Document Graph',
			subtext: `Re-open: ${lastGraphFocusFile}`,
			action: () => {
				onOpenLastDocumentGraph();
				setQuickActionOpen(false);
			},
		});
	}

	if (setFuzzyFileSearchOpen) {
		commands.push({
			id: 'fuzzyFileSearch',
			label: 'Fuzzy File Search',
			shortcut: shortcuts.fuzzyFileSearch,
			action: () => {
				setFuzzyFileSearchOpen(true);
				setQuickActionOpen(false);
			},
		});
	}

	if (isFilePreviewOpen && ghCliAvailable && onPublishGist && !markdownEditMode) {
		commands.push({
			id: 'publishGist',
			label: 'Publish Document as GitHub Gist',
			subtext: 'Share current file as a public or secret gist',
			action: () => {
				onPublishGist();
				setQuickActionOpen(false);
			},
		});
	}

	return commands;
}
