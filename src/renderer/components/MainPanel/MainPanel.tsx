import React, {
	useRef,
	useCallback,
	useMemo,
	forwardRef,
	useImperativeHandle,
	lazy,
	Suspense,
} from 'react';
import { FilePreviewHandle } from '../FilePreview';
import {
	FuturisticWarpBackdrop,
	type WandTipState,
} from '../NewInstanceModal/FuturisticWarpBackdrop';
import { InteractiveConductorWand } from '../InteractiveConductorWand';
import { ErrorBoundary } from '../ErrorBoundary';
import { DataviewSourceProvider } from '../Markdown/components/DataviewSourceContext';

const LogViewer = lazy(() => import('../LogViewer').then((m) => ({ default: m.LogViewer })));
const AgentSessionsBrowser = lazy(() =>
	import('../AgentSessionsBrowser').then((m) => ({ default: m.AgentSessionsBrowser }))
);
const MemoryViewer = lazy(() =>
	import('../MemoryViewer').then((m) => ({ default: m.MemoryViewer }))
);
import { TabBar } from '../TabBar';
import type { BrowserTabViewHandle } from './BrowserTabView';
import { gitService } from '../../services/git';
import { jumpToAgent } from '../../services/agentNavigation';
import { signInAfterError } from '../../services/signInPrompt';
import { resendFailedMessage } from '../../services/failedMessageRetry';
import { isArchivedConversation } from '../../utils/studioThreads';
import { useAgentCapabilities } from '../../hooks/agent/useAgentCapabilities';
import {
	useAgentModelEffortOptions,
	resolveModelEffort,
	shownModelEffort,
} from '../../hooks/agent/useAgentModelEffortOptions';
import { useUIStore } from '../../stores/uiStore';
import { useSessionStore, selectActiveSession, updateSessionWith } from '../../stores/sessionStore';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import { mainPanelChromeEquality } from '../../stores/sessionEquality';
import { useTabStore } from '../../stores/tabStore';
import { useCodexDaybreak } from '../../hooks/agent/useCodexDaybreak';
import { pickTabModel, setTabDaybreak } from '../../services/codexDaybreak';
import { getTabDerivedState } from '../../hooks/tabs/useTabHandlers';
import {
	breakApartGroup,
	collectLeafTabRefs,
	generateGroupName,
	resolveModelEffortTabId,
	resolveTabRefTitle,
} from '../../utils/panelLayout';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { lastDefaultModel } from '../../utils/lastDefaultModel';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import { useTerminalMounting } from '../../hooks/terminal/useTerminalMounting';
import { useCoworkingBufferResponder } from '../../hooks/coworking/useCoworkingBufferResponder';
import { useCoworkingRegistrySync } from '../../hooks/coworking/useCoworkingRegistrySync';
import { useCoworkingBrowserResponder } from '../../hooks/coworking/useCoworkingBrowserResponder';
import { useRemoteTerminalBufferResponder } from '../../hooks/terminal/useRemoteTerminalBufferResponder';
import { getTerminalTabDisplayName } from '../../utils/terminalTabHelpers';
import {
	aiTabFocusFields,
	computeQueuedTabIds,
	computeUnreadGroupIds,
	focusAiTabInSession,
	groupFocusFields,
} from '../../utils/tabHelpers';
import { useStuckTabSignature } from '../../stores/retryStore';
import { useTabRetrying } from '../../hooks/agent/useTabRetrying';
import { resolveSnoozeTarget } from '../../utils/snoozeHelpers';
import { MAIN_PANEL_MIN_WIDTH } from '../../utils/sidePanelFit';
import { getModalActions, selectModalData, useModalStore } from '../../stores/modalStore';
import { useFilePreviewHandlers } from '../../hooks/mainPanel/useFilePreviewHandlers';
import { useGitInfo } from '../../hooks/mainPanel/useGitInfo';
import { useChatFileDropZone } from '../../hooks/ui/useChatFileDropZone';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { useStudioHeaderFit } from '../../hooks/ui/useStudioHeaderFit';
import { isConversationSession } from '../../utils/studioThreads';
import { MainPanelHeader } from './MainPanelHeader';
const OmpPowerStatusBar = lazy(() =>
	import('../OmpWorkbench/OmpPowerStatusBar').then((m) => ({ default: m.OmpPowerStatusBar }))
);
const OmpFleetRail = lazy(() =>
	import('../OmpWorkbench/OmpFleetRail').then((m) => ({ default: m.OmpFleetRail }))
);
const OmpMobileStudioNav = lazy(() =>
	import('../OmpWorkbench/OmpMobileStudioNav').then((m) => ({ default: m.OmpMobileStudioNav }))
);
import { MainPanelContent } from './MainPanelContent';
import { AgentErrorBanner } from './AgentErrorBanner';
const PianolaDashboard = lazy(() =>
	import('../PianolaDashboard').then((m) => ({ default: m.PianolaDashboard }))
);
const PianolaDashboardTab = lazy(() =>
	import('../PianolaDashboard/PianolaTabControls').then((m) => ({ default: m.PianolaDashboardTab }))
);
import { CoworkingApprovalHost } from '../coworking/CoworkingApprovalHost';
import { CoworkingBackgroundBrowsers } from '../coworking/CoworkingBackgroundBrowsers';
import { useHostBrowserRelayResponder } from '../../hooks/browser/useHostBrowserRelayResponder';
import { useWindowOwnsSession } from '../../contexts/WindowContext';
import type { PaneFileActions, PaneTabActions } from './TiledLayout';
import type { Theme, UnifiedTabRef } from '../../types';
import type { MainPanelHandle, MainPanelProps } from './types';
import { projectTabProvider, resolveTabNativeProvider } from '../../utils/providerTabSessions';
import { getSessionSshRemoteId } from '../../utils/sessionHelpers';
import { closeSketchTabInSession } from '../../services/sketchTabs';
import type { AgentDiscoveryRequest } from '../../../shared/types';

/**
 * Empty placeholder shown when this window has no agent to display - either no
 * agent is active, or the active agent now lives in another window (multi-window
 * scoping). Kept module-scope so both the "no active session" and "active agent
 * owned elsewhere" branches render the identical clean state.
 */
function EmptyMainPanel({ theme }: { theme: Theme }) {
	const wandTipRef = useRef<WandTipState | null>(null);
	return (
		<div
			className="flex-1 flex flex-col items-center justify-center min-w-0 relative overflow-hidden"
			style={{ backgroundColor: theme.colors.bgMain }}
		>
			<FuturisticWarpBackdrop
				accentColor={theme.colors.accent}
				contained
				wandTipRef={wandTipRef}
				interactiveMouse
			/>
			<div className="relative z-10 flex flex-col items-center text-center px-6 select-none">
				<div className="mb-3">
					<InteractiveConductorWand wandTipRef={wandTipRef} />
				</div>
				<p
					className="text-sm font-medium"
					style={{ color: '#e2e8f0', textShadow: '0 2px 14px rgba(0, 0, 0, 0.7)' }}
				>
					No agents selected. Create one to launch the loop.
				</p>
			</div>
		</div>
	);
}

// PERFORMANCE: Wrap with React.memo to prevent re-renders when parent (App.tsx) re-renders
// due to input value changes. The component will only re-render when its props actually change.
export const MainPanel = React.memo(
	forwardRef<MainPanelHandle, MainPanelProps>(function MainPanel(props, ref) {
		// PERF: Subscribe with mainPanelChromeEquality so per-chunk log streaming
		// (tab.logs, aiLogs, shellLogs, currentCycleBytes/Tokens, fileTree churn)
		// does 0 MainPanel chrome renders. TerminalOutput self-subscribes narrowly
		// to the live active tab's logs.
		const activeSession = useStoreWithEqualityFn(
			useSessionStore,
			selectActiveSession,
			mainPanelChromeEquality
		);

		const {
			logViewerOpen,
			agentSessionsOpen,
			memoryViewerOpen,
			activeAgentSessionId,
			theme,
			stagedImages,
			commandHistoryOpen,
			commandHistoryFilter,
			commandHistorySelectedIndex,
			slashCommandOpen,
			slashCommands,
			selectedSlashCommandIndex,
			tabCompletionOpen,
			tabCompletionSuggestions,
			selectedTabCompletionIndex,
			tabCompletionFilter,
			setTabCompletionOpen,
			setSelectedTabCompletionIndex,
			setTabCompletionFilter,
			atMentionOpen,
			atMentionFilter,
			atMentionStartIndex,
			atMentionItems,
			atMentionCounts,
			atMentionCategory,
			selectedAtMentionIndex,
			setAtMentionOpen,
			setAtMentionFilter,
			setAtMentionStartIndex,
			setSelectedAtMentionIndex,
			setAtMentionCategory,
			setGitDiffPreview,
			setLogViewerOpen,
			setAgentSessionsOpen,
			setMemoryViewerOpen,
			setActiveAgentSessionId,
			onResumeAgentSession,
			onNewAgentSession,
			setInputValue,
			setStagedImages,
			setLightboxImage,
			setCommandHistoryOpen,
			setCommandHistoryFilter,
			setCommandHistorySelectedIndex,
			setSlashCommandOpen,
			setSelectedSlashCommandIndex,
			setGitLogOpen,
			inputRef,
			logsEndRef,
			terminalOutputRef,
			toggleInputMode,
			processInput,
			handleInterrupt,
			handleInputKeyDown,
			handlePaste,
			handleDrop,
			onUploadFiles,
			getContextColor,
			setActiveSessionId,
			currentSessionBatchState,
			onStopBatchRun,
			onRemoveQueuedItem,
			onTogglePauseQueuedItem,
			onMergeQueuedItem,
			onEditQueuedItem,
			onReorderQueuedItem,
			onForceSendQueuedItem,
			forcedParallelEnabled,
			getForceSendContext,
			getSteerContext,
			onSteerQueuedItem,
			onOpenQueueBrowser,
			isMobileLandscape = false,
			showFlashNotification,
			onOpenWorktreeConfig,
			isWorktreeChild,
			onSummarizeAndContinue,
			onMergeWith,
			onSendToAgent,
			onCopyContext,
			onExportHtml,
			// Summarization progress props
			summarizeProgress,
			summarizeResult,
			summarizeStartTime = 0,
			isSummarizing = false,
			onCancelSummarize,
			// Merge progress props
			mergeProgress,
			mergeResult,
			mergeStartTime = 0,
			isMerging = false,
			mergeSourceName,
			mergeTargetName,
			onCancelMerge,
			// Inline wizard exit handler
			onExitWizard,
		} = props;

		// The panel's 400px floor keeps the header usable when the desktop layout
		// squeezes it between two sidebars. A phone is 390px wide with no sidebars
		// beside it, so the floor made the panel 10px wider than the screen and
		// pushed the header's last button past the edge.
		const phone = usePhoneLayout();
		// A rename (including automatic naming mid-turn) isn't a layout change.
		const studio = useSettingsStore(selectStudioEnabled);
		const headerTabsKey =
			studio && activeSession
				? [
						activeSession.id,
						activeSession.unifiedTabOrder?.length,
						activeSession.aiTabs.length,
						activeSession.filePreviewTabs?.length,
						activeSession.terminalTabs?.length,
						activeSession.browserTabs?.length,
					].join(':')
				: '';
		const unifyHeader = useStudioHeaderFit(studio && !phone && !isMobileLandscape, headerTabsKey);

		// Phase 3C: Direct store subscriptions (migrated from props)
		const logLevel = useSettingsStore((s) => s.logLevel);
		const logViewerSelectedLevels = useSettingsStore((s) => s.logViewerSelectedLevels);
		const logViewerSource = useModalStore(selectModalData('logViewer'))?.source;
		const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);
		const contextWarningsEnabled = useSettingsStore(
			(s) => s.contextManagementSettings.contextWarningsEnabled ?? false
		);
		const contextWarningYellowThreshold = useSettingsStore(
			(s) => s.contextManagementSettings.contextWarningYellowThreshold ?? 60
		);
		const contextWarningRedThreshold = useSettingsStore(
			(s) => s.contextManagementSettings.contextWarningRedThreshold ?? 80
		);
		const showUnreadOnly = useUIStore((s) => s.showUnreadOnly);

		// Pianola workspace: the pinned Chat/Dashboard view toggle.
		const pianolaView = useUIStore((s) => s.pianolaView);
		const setPianolaView = useUIStore((s) => s.setPianolaView);
		// Pianola's manager chrome is Encore-gated, and RENDER has to ask the same
		// question the navigable lists do. The agent persists in the session store
		// after the flag is switched off (so re-enabling restores the same chat) and
		// `filterSessionsVisibleInSidebar` drops it from the Left Bar and its keyboard
		// orders - but any path that still reaches it (the command palette's agent
		// switcher, a toast jump, `maestro-cli focus-agent`) would otherwise paint the
		// Pianola Dashboard over the main panel for a feature the user has switched
		// off, with no Left Bar row to click back from. Gated here it falls through to
		// the ordinary claude-code agent render.
		const pianolaEnabled = useSettingsStore((s) => s.encoreFeatures?.pianola);
		const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures?.ompWorkbench));
		const showPianolaWorkspace = Boolean(activeSession?.isPianola) && Boolean(pianolaEnabled);

		// isCurrentSessionAutoMode: THIS session has active batch run (for all UI indicators)
		const isCurrentSessionAutoMode = currentSessionBatchState?.isRunning || false;
		const isCurrentSessionStopping = currentSessionBatchState?.isStopping || false;

		// Pianola uses the standard multi-type TabBar. Selecting or creating ANY
		// tab must leave the pinned Dashboard view and show that tab's content, so
		// wrap the tab handlers to flip pianolaView→'chat' first. Memoized to keep
		// TabBar's React.memo effective (stable identities across renders).
		const pianolaTabHandlers = useMemo(() => {
			// Required handlers stay functions (safe no-op if the raw prop is
			// missing); optional handlers preserve `undefined` so NewTabPopover
			// doesn't show dead File/Browser/Terminal actions.
			const req =
				<A extends unknown[]>(fn?: (...a: A) => void) =>
				(...a: A) => {
					setPianolaView('chat');
					fn?.(...a);
				};
			const opt = <A extends unknown[]>(fn?: (...a: A) => void) =>
				fn
					? (...a: A) => {
							setPianolaView('chat');
							fn(...a);
						}
					: undefined;
			return {
				onTabSelect: req(props.onTabSelect),
				onNewTab: req(props.onNewTab),
				onNewFileTab: opt(props.onNewFileTab),
				onNewBrowserTab: opt(props.onNewBrowserTab),
				onNewTerminalTab: opt(props.onNewTerminalTab),
				onFileTabSelect: opt(props.onFileTabSelect),
				onBrowserTabSelect: opt(props.onBrowserTabSelect),
				onTerminalTabSelect: opt(props.onTerminalTabSelect),
			};
		}, [
			setPianolaView,
			props.onTabSelect,
			props.onNewTab,
			props.onNewFileTab,
			props.onNewBrowserTab,
			props.onNewTerminalTab,
			props.onFileTabSelect,
			props.onBrowserTabSelect,
			props.onTerminalTabSelect,
		]);

		const filePreviewContainerRef = useRef<HTMLDivElement>(null);
		const filePreviewRef = useRef<FilePreviewHandle>(null);
		// Imperative handle for the currently-mounted BrowserTabView. Only the active browser
		// tab is rendered, so this points to that one (or null if no browser tab is active).
		const browserViewRef = useRef<BrowserTabViewHandle | null>(null);
		// Per-tab BrowserTabView handle map for the active agent's mounted browser
		// tabs (visible + kept-alive hidden). Lifted here so the coworking browser
		// responder can reach a mounted tab's handle without stealing focus.
		const browserViewRefs = useRef<Map<string, BrowserTabViewHandle>>(new Map());
		// Terminal session mounting lifecycle (refs, state, effects)
		const {
			terminalViewRefs,
			mountedTerminalSessionIds,
			mountedTerminalSessionsRef,
			terminalSearchOpen,
			setTerminalSearchOpen,
		} = useTerminalMounting(activeSession);

		// Coworking - mirror active session's terminal tabs into the main-process registry
		// so the MCP `list_terminals` tool is accurate, and answer buffer-fetch requests
		// from main via the per-session TerminalView ref map. Both hooks no-op when the
		// `coworking` Encore flag is off.
		useCoworkingRegistrySync();
		useCoworkingBufferResponder(terminalViewRefs);

		// Serve CLI/web `read-terminal` requests. Lives here because the xterm
		// scrollback exists only in the mounted TerminalView, not in the store.
		useRemoteTerminalBufferResponder(terminalViewRefs);

		// Extract tab handlers from props
		const {
			onTabSelect,
			onTabClose,
			onNewTab,
			onRequestTabRename,
			onTabReorder,
			onUnifiedTabReorder,
			onTabStar,
			onTabMarkUnread,
			onToggleUnreadFilter,
			onOpenTabSearch,
			onOpenOutputSearch,
			onCloseAllTabs,
			onCloseOtherTabs,
			onCloseTabsLeft,
			onCloseTabsRight,
			onCloseTabGroup,
			// Unified tab system: paint state is derived below from self-sourced session
			onFileTabSelect,
			onFileTabClose,
			onFileTabRename,
			onNewFileTab,
			onNewBrowserTab,
			onBrowserTabSelect,
			onBrowserTabClose,
			onBrowserTabRename,
			onBrowserTabResetName,
			onBrowserTabUpdate,
			onFileTabEditModeChange,
			onFileTabEditContentChange,
			// Terminal tab callbacks (Phase 8)
			onNewTerminalTab,
			onTerminalTabSelect,
			onTerminalTabClose,
			onTerminalTabRename,
			onTerminalTabConfigureStartupCommand,
		} = props;

		// PERF: Tab strip / file-nav paint derived here from the full session this
		// panel already subscribes to - not from App chrome equality (which would
		// wake MaestroConsoleInner on every busy/tab-state flip).
		const {
			activeTab: derivedActiveTab,
			unifiedTabs,
			activeFileTab,
			fileTabBackHistory,
			fileTabForwardHistory,
			fileTabCanGoBack,
			fileTabCanGoForward,
			activeFileTabNavIndex,
		} = useMemo(() => getTabDerivedState(activeSession), [activeSession]);
		const activeFileTabId = activeSession?.activeFileTabId ?? null;
		const activeBrowserTabId = activeSession?.activeBrowserTabId ?? null;
		const fileGistUrls = useTabStore((s) => s.fileGistUrls);
		const hasGist = activeFileTab ? !!fileGistUrls[activeFileTab.path] : false;

		// Coworking browser responder - answers browser-op requests by resolving
		// the target tab's live (or kept-alive hidden) webview handle. It never
		// switches the user's visible tab. No-ops when the `coworking` Encore flag
		// is off.
		useCoworkingBrowserResponder(browserViewRefs);
		useHostBrowserRelayResponder();

		// Get the active tab for header display
		// Prefer local derivation from the full session (includes live usage/cost).
		const activeTab = useMemo(() => derivedActiveTab ?? null, [derivedActiveTab]);
		// Read once per conversation: a thread that has not run yet names the model its
		// CLI last reported, instead of leaving it open what will run.
		const inheritedModel = useMemo(() => {
			if (!studio || !activeTab?.id) return undefined;
			const { sessions } = useSessionStore.getState();
			const session = sessions.find((s) => s.id === activeSession?.id);
			return session && lastDefaultModel(sessions, session);
		}, [studio, activeSession?.id, activeSession?.toolType, activeTab?.id]);
		const activeTabError = activeTab?.agentError;
		const activeTabRetrying = useTabRetrying(activeSession?.id ?? '', activeTab?.id ?? '');
		const retryFailedMessage = useCallback(() => {
			if (activeSession?.id && activeTab?.id) resendFailedMessage(activeSession.id, activeTab.id);
		}, [activeSession?.id, activeTab?.id]);

		const { onShowAgentErrorModal, onClearAgentError: clearAgentError } = props;
		// An archived thread is at rest: its error stays in the transcript.
		const showsFailure = !!activeTabError && !(studio && isArchivedConversation(activeSession));
		const canSignIn = studio && activeTabError?.type === 'auth_expired';
		const failureNotice = useMemo(
			() =>
				showsFailure && activeTabError ? (
					<AgentErrorBanner
						error={activeTabError}
						theme={theme}
						retrying={activeTabRetrying}
						onShowDetails={onShowAgentErrorModal ? () => onShowAgentErrorModal() : undefined}
						onClear={clearAgentError}
						onRetry={studio && !activeTabRetrying ? retryFailedMessage : undefined}
						onSignIn={
							canSignIn && activeSession?.id && activeTab?.id
								? () => signInAfterError(activeSession.id, activeTab.id)
								: undefined
						}
					/>
				) : null,
			[
				showsFailure,
				activeTabError,
				theme,
				activeTabRetrying,
				onShowAgentErrorModal,
				clearAgentError,
				studio,
				retryFailedMessage,
				canSignIn,
				activeSession?.id,
				activeTab?.id,
			]
		);

		// Whether the agent has any tab at all. An agent is allowed to have zero AI
		// tabs as long as some other tab kind is still open, so the tab strip has to
		// key off the union rather than aiTabs alone.
		const hasAnyTab = useMemo(
			() =>
				(activeSession?.aiTabs?.length ?? 0) +
					(activeSession?.filePreviewTabs?.length ?? 0) +
					(activeSession?.terminalTabs?.length ?? 0) +
					(activeSession?.browserTabs?.length ?? 0) >
				0,
			[
				activeSession?.aiTabs,
				activeSession?.filePreviewTabs,
				activeSession?.terminalTabs,
				activeSession?.browserTabs,
			]
		);

		// Git info (branch, status, ahead/behind)
		const { gitInfo, refreshGitStatus } = useGitInfo(activeSession);

		const composerProvider = useMemo(
			() => (activeSession ? projectTabProvider(activeSession, activeTab ?? undefined) : undefined),
			[activeSession, activeTab]
		);

		// Get agent capabilities for conditional feature rendering
		const { hasCapability } = useAgentCapabilities(
			composerProvider?.agent.toolType,
			composerProvider?.agent.projectKnowledge?.memoryDirectory,
			getSessionSshRemoteId(activeSession)
		);

		// Model/Effort pills: available options, current values, and agent-level
		// defaults. Shared with the keyboard-only Model & Effort modal and with the
		// queued-message edit modal, so all three show the same truth.
		const modelEffortTabId = useMemo(() => resolveModelEffortTabId(activeSession), [activeSession]);
		// Grok discovers per tab context. The tab's own provider decides, since a
		// tab can run a provider other than the agent's default.
		const discoveryContext = useMemo<AgentDiscoveryRequest['context'] | undefined>(() => {
			const agent = composerProvider?.agent;
			const tab = composerProvider?.tab;
			if (agent?.toolType !== 'grok' || !agent.cwd?.trim() || !tab || modelEffortTabId !== tab.id)
				return;
			const { model, effort } = resolveModelEffort(tab, agent, {
				defaultModel: '',
				defaultEffort: '',
			});
			return {
				kind: 'draft',
				cwd: agent.cwd,
				customPath: agent.customPath,
				customEnvVars: agent.customEnvVars,
				model,
				effort,
				sessionSshRemoteConfig: agent.sessionSshRemoteConfig,
				sshRemoteId: agent.sshRemoteId,
			};
			// Field-level deps: a streaming flush replaces the agent object, and a new
			// context identity would restart Grok discovery.
		}, [
			composerProvider?.agent.id,
			composerProvider?.agent.toolType,
			composerProvider?.agent.cwd,
			composerProvider?.agent.customPath,
			composerProvider?.agent.customEnvVars,
			composerProvider?.agent.customModel,
			composerProvider?.agent.customEffort,
			composerProvider?.agent.sessionSshRemoteConfig,
			composerProvider?.agent.sshRemoteId,
			composerProvider?.tab?.id,
			composerProvider?.tab?.customModel,
			composerProvider?.tab?.customEffort,
			modelEffortTabId,
		]);
		const {
			models: pillModels,
			codexAccess: pillCodexAccess,
			efforts: pillEfforts,
			defaultModel: agentDefaultModel,
			defaultEffort: agentDefaultEffort,
			refreshModels: refreshPillModels,
			refreshingModels: refreshingPillModels,
			loaded: discoveryLoaded,
			modelStatus,
			effortStatus,
		} = useAgentModelEffortOptions(
			composerProvider?.agent.toolType,
			getSessionSshRemoteId(activeSession),
			discoveryContext,
			activeSession,
			{
				model: composerProvider?.tab?.customModel || composerProvider?.agent.customModel,
				effort: composerProvider?.tab?.customEffort || composerProvider?.agent.customEffort,
			}
		);
		const setSessions = useSessionStore((s) => s.setSessions);

		// Navigate to agent/tab when clicking an agent pill in the log viewer
		const handleLogSessionClick = useCallback(
			(sessionId: string, tabId?: string) => {
				setLogViewerOpen(false);
				setActiveSessionId(sessionId);
				setSessions((prev) =>
					prev.map((s) => {
						if (s.id !== sessionId) return s;
						const targetTabId = tabId && s.aiTabs?.some((t) => t.id === tabId) ? tabId : undefined;
						return { ...s, ...aiTabFocusFields(targetTabId) };
					})
				);
			},
			[setLogViewerOpen, setActiveSessionId, setSessions]
		);

		// Activate a tiled tab group (clicking its chip in the tab strip): render the
		// group's layout and clear the standalone active-tab ids so no single-view
		// content competes with it for the panel.
		//
		// Via groupFocusFields, which also points activeTabId at the group's focused AI
		// pane. This handler used to set activeGroupId alone, so the shared input area -
		// which always targets activeTabId - stayed aimed at the standalone tab that was
		// active before the click. Typing into a visible tile delivered the message to a
		// conversation that isn't even in the group.
		const handleGroupSelect = useCallback(
			(groupId: string) => {
				if (!activeSession) return;
				setSessions((prev) =>
					prev.map((s) => {
						if (s.id !== activeSession.id) return s;
						const group = s.tabGroups?.find((g) => g.id === groupId);
						return group ? { ...s, ...groupFocusFields(group) } : s;
					})
				);
			},
			[activeSession, setSessions]
		);

		// Rename a group chip. Delegates to the tab-store rename action, resolving the
		// auto-name fallback (used when the user clears the field) from the group's
		// first pane title via the shared resolver so it matches the drop-time name.
		const renameGroupAction = useTabStore((s) => s.renameGroup);
		const handleGroupRename = useCallback(
			(groupId: string, name: string) => {
				if (!activeSession) return;
				const group = activeSession.tabGroups?.find((g) => g.id === groupId);
				const firstRef = group ? collectLeafTabRefs(group.layout)[0] : undefined;
				const fallback = firstRef
					? generateGroupName(resolveTabRefTitle(activeSession, firstRef))
					: (group?.name ?? 'Group');
				renameGroupAction(groupId, name, fallback);
			},
			[activeSession, renameGroupAction]
		);

		// Set a group chip's emoji from the shared emoji selector. Empty string clears
		// it back to the default grid glyph. The tab-store action persists it.
		const setGroupEmojiAction = useTabStore((s) => s.setGroupEmoji);

		// Break a group apart into standalone tabs (the confirm dialog lives in the
		// group chip). Promotes every pane back to the tab bar in left-to-right order,
		// drops the group, and lands focus on the first promoted tab.
		const handleGroupBreakApart = useCallback(
			(groupId: string) => {
				if (!activeSession) return;
				updateSessionWith(activeSession.id, (s) => breakApartGroup(s, groupId));
			},
			[activeSession]
		);

		// Resolved current model/effort: tab override > session override > agent config > empty
		const { model: resolvedModel, effort: resolvedEffort } = shownModelEffort(
			composerProvider?.agent.toolType,
			resolveModelEffort(composerProvider?.tab, composerProvider?.agent, {
				defaultModel: agentDefaultModel,
				defaultEffort: agentDefaultEffort,
			})
		);

		const pillDaybreak = useCodexDaybreak(
			pillCodexAccess,
			activeTab?.cyberAccessProgram ?? activeSession?.cyberAccessProgram,
			activeSession?.cyberAccessProgram,
			activeSession?.customModel || agentDefaultModel
		);

		const setTabEffort = useTabStore((s) => s.setTabEffort);

		const handleModelChange = useCallback(
			(model: string) => {
				if (!activeTab) return;
				pickTabModel(activeTab.id, model, pillDaybreak);
			},
			[activeTab, pillDaybreak]
		);

		const handleDaybreakChange = useCallback(
			(on: boolean) => {
				if (activeTab && pillDaybreak) setTabDaybreak(activeTab.id, pillDaybreak, on);
			},
			[activeTab, pillDaybreak]
		);

		const handleEffortChange = useCallback(
			(effort: string) => {
				if (!activeTab) return;
				setTabEffort(activeTab.id, effort || undefined);
			},
			[activeTab, setTabEffort]
		);

		// Opening the snooze picker needs nothing from App.tsx, so it talks to the
		// modal store directly instead of adding another link to the
		// App -> useMainPanelProps -> MainPanel -> TabBar prop chain.
		//
		// Every chip in the strip routes here - AI, file, terminal, browser, and a
		// tiled group - so the id is resolved by `resolveSnoozeTarget` rather than
		// looked up in one array. It used to search `aiTabs` only and return early
		// for everything else, which made "Snooze Tab" on the other three chips and
		// "Snooze group" on a group chip silently do nothing.
		const handleOpenSnooze = useCallback((tabId: string) => {
			const session = selectActiveSession(useSessionStore.getState());
			const target = resolveSnoozeTarget(session, tabId);
			if (!target) return;
			useModalStore.getState().openModal('snoozeTab', target);
		}, []);

		// "Context: Preview Continuity" on a tab chip or a tiled pane menu. The modal
		// carries the agent and the tab it was opened for, so nothing is selected or
		// switched here: the preview is read only and leaves the tab as it was.
		const handleOpenContinuityPreview = useCallback((tabId: string) => {
			const session = selectActiveSession(useSessionStore.getState());
			if (!session) return;
			useModalStore.getState().openModal('continuityPreview', { sessionId: session.id, tabId });
		}, []);

		// Expose methods to parent via ref
		// Holds the latest terminal/browser buffer-action handlers. The imperative
		// handle only rebuilds on session-id change, so it reads these through a ref
		// (populated every render below) to avoid calling a stale closure after tabs
		// change within the same session.
		const tabBufferActionsRef = useRef<{
			copyTerminalBuffer: (tabId: string) => void;
			sendTerminalBufferToAgent: (tabId: string) => void;
			publishTerminalBufferGist: (tabId: string) => void;
			copyBrowserContent: (tabId: string) => void | Promise<void>;
			sendBrowserContentToAgent: (tabId: string) => void | Promise<void>;
		} | null>(null);

		useImperativeHandle(
			ref,
			() => ({
				refreshGitInfo: refreshGitStatus,
				focusFilePreview: () => {
					// Use the FilePreview's focus method if available, otherwise fallback to container
					if (filePreviewRef.current) {
						filePreviewRef.current.focus();
					} else {
						filePreviewContainerRef.current?.focus();
					}
				},
				clearActiveTerminal: () => {
					if (activeSession) {
						terminalViewRefs.current.get(activeSession.id)?.clearActiveTerminal();
					}
				},
				focusActiveTerminal: () => {
					if (activeSession) {
						terminalViewRefs.current.get(activeSession.id)?.focusActiveTerminal();
					}
				},
				focusBrowserAddressBar: () => {
					// Read fresh from the store: `useImperativeHandle` only rebuilds when
					// session ID changes, so opening a browser tab inside an existing
					// session leaves `activeBrowserTabId` stale in the captured closure.
					const session = selectActiveSession(useSessionStore.getState());
					if (!session?.activeBrowserTabId) return;
					const input = document.getElementById(
						`browser-tab-address-${session.activeBrowserTabId}`
					) as HTMLInputElement | null;
					input?.focus();
					input?.select();
				},
				openBrowserFind: () => {
					// Same fresh-from-store reasoning as `focusBrowserAddressBar`.
					const session = selectActiveSession(useSessionStore.getState());
					if (!session?.activeBrowserTabId) return;
					browserViewRef.current?.openFind();
				},
				toggleBrowserDesignMode: () => {
					// Same fresh-from-store reasoning as `focusBrowserAddressBar`.
					const session = selectActiveSession(useSessionStore.getState());
					if (!session?.activeBrowserTabId) return;
					browserViewRef.current?.toggleDesignMode();
				},
				setBrowserViewportPreset: (preset) => {
					// Same fresh-from-store reasoning as `focusBrowserAddressBar`.
					const session = selectActiveSession(useSessionStore.getState());
					if (!session?.activeBrowserTabId) return;
					browserViewRef.current?.setViewportPreset(preset);
				},
				browserBack: () => {
					const session = selectActiveSession(useSessionStore.getState());
					if (!session?.activeBrowserTabId) return;
					browserViewRef.current?.goBack();
				},
				browserForward: () => {
					const session = selectActiveSession(useSessionStore.getState());
					if (!session?.activeBrowserTabId) return;
					browserViewRef.current?.goForward();
				},
				focusActiveTab: () => {
					// Read fresh from the store: useImperativeHandle only rebuilds when
					// deps change, so the captured `activeSession` prop is stale if the
					// user switches tabs within the same session.
					const session = selectActiveSession(useSessionStore.getState());
					if (!session) return false;
					// Mirrors TabBar's targetTabId resolution so AI/terminal/file/browser
					// tabs all map to the right header element.
					const targetTabId =
						session.inputMode === 'terminal'
							? session.activeTerminalTabId || session.activeTabId
							: session.activeFileTabId || session.activeBrowserTabId || session.activeTabId;
					if (!targetTabId) return false;
					const container = document.querySelector(`[data-tour="tab-bar"]`) as HTMLElement | null;
					const tabElement = container?.querySelector(
						`[data-tab-id="${targetTabId}"]`
					) as HTMLElement | null;
					if (!container || !tabElement) return false;
					// Center the tab in the scrollable strip. We compute scrollLeft
					// directly because scrollIntoView({ inline: 'center' }) ignores the
					// sticky-left search/filter button and the sticky-right "+" button,
					// which leaves the tab partly hidden behind them.
					const STICKY_RIGHT_WIDTH = 48;
					const stickyLeft = container.querySelector(':scope > .sticky') as HTMLElement | null;
					const stickyLeftWidth = stickyLeft?.offsetWidth ?? 0;
					const containerRect = container.getBoundingClientRect();
					const tabRect = tabElement.getBoundingClientRect();
					const tabLeftInContent = tabRect.left - containerRect.left + container.scrollLeft;
					const visibleWidth = container.clientWidth - stickyLeftWidth - STICKY_RIGHT_WIDTH;
					// "Already there" means the header holds focus AND is fully in view.
					// Focus alone is not enough: the user can scroll the strip away
					// with the tab still focused, and in that case the press should
					// bring it back rather than escalate to unread navigation.
					const visibleLeft = container.scrollLeft + stickyLeftWidth;
					const visibleRight = container.scrollLeft + container.clientWidth - STICKY_RIGHT_WIDTH;
					const alreadyParked =
						document.activeElement === tabElement &&
						tabLeftInContent >= visibleLeft &&
						tabLeftInContent + tabRect.width <= visibleRight;
					if (alreadyParked) return true;
					const target =
						tabLeftInContent - stickyLeftWidth - Math.max(0, (visibleWidth - tabRect.width) / 2);
					container.scrollTo({ left: Math.max(0, target), behavior: 'smooth' });
					tabElement.focus({ preventScroll: true });
					return false;
				},
				reloadBrowserTab: () => {
					// Same stale-closure caveat as `focusBrowserAddressBar` - read fresh.
					const session = selectActiveSession(useSessionStore.getState());
					if (!session?.activeBrowserTabId) return;
					const host = document.querySelector('[data-testid="browser-tab-host"]');
					const webview = host?.querySelector('webview') as
						| (HTMLElement & { reload: () => void; stop: () => void; isLoading: () => boolean })
						| null;
					if (!webview) return;
					try {
						if (webview.isLoading()) {
							webview.stop();
						} else {
							webview.reload();
						}
					} catch {
						// webview not ready
					}
				},
				openTerminalSearch: () => {
					setTerminalSearchOpen(true);
				},
				copyActiveTerminalBuffer: () => {
					const session = selectActiveSession(useSessionStore.getState());
					if (session?.activeTerminalTabId)
						tabBufferActionsRef.current?.copyTerminalBuffer(session.activeTerminalTabId);
				},
				sendActiveTerminalBufferToAgent: () => {
					const session = selectActiveSession(useSessionStore.getState());
					if (session?.activeTerminalTabId)
						tabBufferActionsRef.current?.sendTerminalBufferToAgent(session.activeTerminalTabId);
				},
				publishActiveTerminalBufferGist: () => {
					const session = selectActiveSession(useSessionStore.getState());
					if (session?.activeTerminalTabId)
						tabBufferActionsRef.current?.publishTerminalBufferGist(session.activeTerminalTabId);
				},
				copyActiveBrowserContent: () => {
					const session = selectActiveSession(useSessionStore.getState());
					if (session?.activeBrowserTabId)
						void tabBufferActionsRef.current?.copyBrowserContent(session.activeBrowserTabId);
				},
				sendActiveBrowserContentToAgent: () => {
					const session = selectActiveSession(useSessionStore.getState());
					if (session?.activeBrowserTabId)
						void tabBufferActionsRef.current?.sendBrowserContentToAgent(session.activeBrowserTabId);
				},
			}),
			[refreshGitStatus, activeSession?.id]
		);

		// Terminal buffer action wrappers - resolve the terminal tab's scrollback to text,
		// then delegate to the App-level text handlers (copy / gist / send to agent).
		const resolveBuffer = useCallback(
			(tabId: string): { content: string; displayName: string } | null => {
				if (!activeSession) return null;
				const terminalTab = activeSession.terminalTabs?.find((t) => t.id === tabId);
				if (!terminalTab) return null;
				const handle = terminalViewRefs.current.get(activeSession.id);
				const content = handle?.getTerminalBuffer(tabId) ?? '';
				const terminalIndex = (activeSession.terminalTabs ?? []).findIndex((t) => t.id === tabId);
				const displayName = getTerminalTabDisplayName(
					terminalTab,
					terminalIndex >= 0 ? terminalIndex : 0
				);
				return { content, displayName };
			},
			[activeSession, terminalViewRefs]
		);

		const handleCopyTerminalBuffer = useCallback(
			(tabId: string) => {
				const resolved = resolveBuffer(tabId);
				if (!resolved) return;
				props.onCopyText?.(resolved.content, 'Terminal Buffer');
			},
			[resolveBuffer, props.onCopyText]
		);

		const handlePublishTerminalBufferGist = useCallback(
			(tabId: string) => {
				const resolved = resolveBuffer(tabId);
				if (!resolved) return;
				props.onPublishTextAsGist?.(resolved.content, resolved.displayName);
			},
			[resolveBuffer, props.onPublishTextAsGist]
		);

		// A file preview tab publishes under its own filename so the gist keeps the
		// extension GitHub highlights by, and reports its path so the published URL
		// is remembered against the file rather than the tab.
		const handlePublishFileTabGist = useCallback(
			(tabId: string) => {
				const fileTab = activeSession?.filePreviewTabs?.find((t) => t.id === tabId);
				if (!fileTab) return;
				const filename = fileTab.name + fileTab.extension;
				props.onPublishTextAsGist?.(fileTab.content, fileTab.name, {
					filename,
					filePath: fileTab.path,
				});
			},
			[activeSession?.filePreviewTabs, props.onPublishTextAsGist]
		);

		const handleSendTerminalBufferToAgent = useCallback(
			(tabId: string) => {
				const resolved = resolveBuffer(tabId);
				if (!resolved) return;
				props.onSendTextToAgent?.(resolved.content, resolved.displayName);
			},
			[resolveBuffer, props.onSendTextToAgent]
		);

		// Right-click "Copy to Clipboard" on highlighted text in XTerminal.
		const handleCopyTerminalSelection = useCallback(
			(text: string) => {
				props.onCopyText?.(text, 'Terminal Selection');
			},
			[props.onCopyText]
		);

		// Right-click "Send to Agent" on highlighted text - resolve the tab's display name
		// so the Send-to-Agent modal shows e.g. "Terminal 2 Selection" as the source.
		const handleSendTerminalSelectionToAgent = useCallback(
			(tabId: string, text: string) => {
				if (!activeSession) return;
				const tabIndex = (activeSession.terminalTabs ?? []).findIndex((t) => t.id === tabId);
				const tab = activeSession.terminalTabs?.[tabIndex];
				const baseName = tab
					? getTerminalTabDisplayName(tab, tabIndex >= 0 ? tabIndex : 0)
					: 'Terminal';
				props.onSendTextToAgent?.(text, `${baseName} Selection`);
			},
			[activeSession, props.onSendTextToAgent]
		);

		// Browser content action wrappers - extract the rendered text of a browser tab
		// (activating it first if necessary) and delegate to the App-level text handlers.
		const resolveBrowserContent = useCallback(
			async (
				tabId: string
			): Promise<{ content: string; displayName: string; url: string } | null> => {
				if (!activeSession) return null;
				const browserTab = activeSession.browserTabs?.find((t) => t.id === tabId);
				if (!browserTab) return null;
				const isAlreadyActive =
					activeSession.activeBrowserTabId === tabId &&
					activeSession.inputMode === 'ai' &&
					!activeSession.activeFileTabId;
				if (!isAlreadyActive) {
					// Switch to the requested browser tab so it gets mounted, then wait briefly
					// for the BrowserTabView to register its imperative handle on the next tick.
					onBrowserTabSelect?.(tabId);
					for (let i = 0; i < 20; i++) {
						await new Promise((r) => setTimeout(r, 50));
						if (browserViewRef.current?.getTabId() === tabId) break;
					}
				}
				const handle = browserViewRef.current;
				if (!handle || handle.getTabId() !== tabId) return null;
				const content = await handle.getContent();
				const displayName =
					(browserTab.customTitle && browserTab.customTitle.trim()) ||
					(browserTab.title && browserTab.title.trim()) ||
					(() => {
						try {
							return new URL(browserTab.url).host || browserTab.url;
						} catch {
							return browserTab.url || 'Browser Tab';
						}
					})();
				return { content, displayName, url: browserTab.url };
			},
			[activeSession, onBrowserTabSelect]
		);

		const handleCopyBrowserContent = useCallback(
			async (tabId: string) => {
				const resolved = await resolveBrowserContent(tabId);
				if (!resolved) return;
				props.onCopyText?.(resolved.content, 'Page Content');
			},
			[resolveBrowserContent, props.onCopyText]
		);

		const handleSendBrowserContentToAgent = useCallback(
			async (tabId: string) => {
				const resolved = await resolveBrowserContent(tabId);
				if (!resolved) return;
				props.onSendTextToAgent?.(resolved.content, resolved.displayName);
			},
			[resolveBrowserContent, props.onSendTextToAgent]
		);

		// Keep the imperative handle's buffer/content actions pointed at the latest
		// closures so Command K runs them against the current session's tabs.
		tabBufferActionsRef.current = {
			copyTerminalBuffer: handleCopyTerminalBuffer,
			sendTerminalBufferToAgent: handleSendTerminalBufferToAgent,
			publishTerminalBufferGist: handlePublishTerminalBufferGist,
			copyBrowserContent: handleCopyBrowserContent,
			sendBrowserContentToAgent: handleSendBrowserContentToAgent,
		};

		// Bundle the per-kind pane dropdown actions once so a single stable object
		// threads down to TiledLayout (instead of ~15 separate props). Mirrors the exact
		// handlers + availability gates the TabBar chips use, so a tiled tab's chevron
		// menu offers the same actions its strip chip would. Close dispatches per kind.
		const paneTabActions = useMemo<PaneTabActions>(
			() => ({
				onStar: onTabStar,
				onMarkUnread: onTabMarkUnread,
				onCopyContext,
				onExportHtml,
				onPublishGist: props.onPublishTabGist,
				onPreviewContinuity: handleOpenContinuityPreview,
				onMergeWith,
				onSendToAgent,
				onSummarizeAndContinue,
				onCopyTerminalBuffer: props.onCopyText ? handleCopyTerminalBuffer : undefined,
				onSendTerminalBufferToAgent: props.onSendTextToAgent
					? handleSendTerminalBufferToAgent
					: undefined,
				onPublishTerminalBufferGist: props.onPublishTextAsGist
					? handlePublishTerminalBufferGist
					: undefined,
				onConfigureTerminalStartup: onTerminalTabConfigureStartupCommand,
				onCopyBrowserContent: props.onCopyText ? handleCopyBrowserContent : undefined,
				onSendBrowserContentToAgent: props.onSendTextToAgent
					? handleSendBrowserContentToAgent
					: undefined,
				onCloseTab: (ref: UnifiedTabRef) => {
					if (ref.type === 'ai') onTabClose?.(ref.id);
					else if (ref.type === 'file') onFileTabClose?.(ref.id);
					else if (ref.type === 'terminal') onTerminalTabClose?.(ref.id);
					else if (ref.type === 'browser') onBrowserTabClose?.(ref.id);
					else if (ref.type === 'sketch') {
						const sessionId = selectActiveSession(useSessionStore.getState())?.id;
						if (sessionId) closeSketchTabInSession(sessionId, ref.id);
					}
				},
			}),
			[
				onTabStar,
				onTabMarkUnread,
				onCopyContext,
				onExportHtml,
				props.onPublishTabGist,
				handleOpenContinuityPreview,
				onMergeWith,
				onSendToAgent,
				onSummarizeAndContinue,
				props.onCopyText,
				props.onSendTextToAgent,
				props.onPublishTextAsGist,
				handleCopyTerminalBuffer,
				handleSendTerminalBufferToAgent,
				handlePublishTerminalBufferGist,
				onTerminalTabConfigureStartupCommand,
				handleCopyBrowserContent,
				handleSendBrowserContentToAgent,
				onTabClose,
				onFileTabClose,
				onTerminalTabClose,
				onBrowserTabClose,
			]
		);

		// The UNBOUND (tab-id-keyed) file handlers, bundled for tiled file panes. The
		// single view binds these to the active file tab via useFilePreviewHandlers; a
		// pane runs the same hook against its own tab id, so it needs them unbound.
		const paneFileActions = useMemo<PaneFileActions>(
			() => ({
				onFileTabClose,
				onFileTabEditModeChange,
				onFileTabEditContentChange,
				onFileTabScrollPositionChange: props.onFileTabScrollPositionChange,
				onFileTabSearchQueryChange: props.onFileTabSearchQueryChange,
				onReloadFileTab: props.onReloadFileTab,
				onFileTabNavigateToIndex: props.onNavigateToIndex,
				fileTree: props.fileTree,
				onFileClick: props.onFileClick,
				onOpenFuzzySearch: props.onOpenFuzzySearch,
				onShortcutUsed: props.onShortcutUsed,
				onSendTextToAgent: props.onSendTextToAgent,
			}),
			[
				onFileTabClose,
				onFileTabEditModeChange,
				onFileTabEditContentChange,
				props.onFileTabScrollPositionChange,
				props.onFileTabSearchQueryChange,
				props.onReloadFileTab,
				props.onNavigateToIndex,
				props.fileTree,
				props.onFileClick,
				props.onOpenFuzzySearch,
				props.onShortcutUsed,
				props.onSendTextToAgent,
			]
		);

		// Group ids that survive the unread filter (any collapsed member is unread), so
		// the TabBar can gate group chips the same way it gates AI tabs. Only computed
		// while the filter is active (undefined otherwise -> all groups shown).
		const stuckTabSignature = useStuckTabSignature(activeSession?.id ?? '');
		const showStarredInUnreadFilter = useSettingsStore((s) => s.showStarredInUnreadFilter);
		const unreadGroupIds = useMemo(
			() => (showUnreadOnly && activeSession ? computeUnreadGroupIds(activeSession) : undefined),
			// computeUnreadGroupIds reads the last two from their stores.
			[showUnreadOnly, activeSession, stuckTabSignature, showStarredInUnreadFilter]
		);

		// Ids of AI tabs with queued execution items, so the TabBar keeps them visible under
		// the unread filter (pending queued work needs attention). Undefined outside the filter.
		// Depend on the executionQueue array (not the full session) so streaming/token updates
		// that leave the queue untouched preserve the Set identity and TabBar's memoization.
		const executionQueue = activeSession?.executionQueue;
		const queuedTabIds = useMemo(
			() => (showUnreadOnly && executionQueue ? computeQueuedTabIds(executionQueue) : undefined),
			[showUnreadOnly, executionQueue]
		);

		// Handler for input focus - select session in sidebar
		// Memoized to avoid recreating on every render
		const handleInputFocus = useCallback(() => {
			props.onComposerFocus?.();
			if (activeSession) {
				setActiveSessionId(activeSession.id);
				useUIStore.getState().setActiveFocus('main');
			}
		}, [activeSession, setActiveSessionId, props.onComposerFocus]);

		// Memoized session click handler for InputArea's ThinkingStatusPill.
		// Targets the clicked session by ID rather than routing through onTabSelect
		// (which resolves whichever agent is active at event time) - the pill lists
		// thinking tabs across ALL agents, so a cross-agent jump must not depend on
		// the active-session switch having landed first.
		const handleSessionClick = useCallback(
			(sessionId: string, tabId?: string) => {
				setActiveSessionId(sessionId);
				updateSessionWith(sessionId, (s) => focusAiTabInSession(s, tabId));
			},
			[setActiveSessionId]
		);

		// File preview handlers (memos + callbacks)
		const {
			memoizedFilePreviewFile,
			filePreviewCwd,
			filePreviewSshRemoteId,
			handleFilePreviewClose,
			handleFilePreviewEditModeChange,
			handleFilePreviewSave,
			handleFilePreviewEditContentChange,
			handleFilePreviewScrollPositionChange,
			handleFilePreviewSearchQueryChange,
			handleFilePreviewReload,
		} = useFilePreviewHandlers({
			activeSession,
			activeFileTabId,
			activeFileTab,
			onFileTabClose,
			onFileTabEditModeChange,
			onFileTabEditContentChange,
			onFileTabScrollPositionChange: props.onFileTabScrollPositionChange,
			onFileTabSearchQueryChange: props.onFileTabSearchQueryChange,
			onReloadFileTab: props.onReloadFileTab,
		});

		// Handler to view git diff
		const handleViewGitDiff = useCallback(async () => {
			if (!activeSession || !activeSession.isGitRepo) return;

			const sessionId = activeSession.id;
			const cwd =
				activeSession.inputMode === 'terminal'
					? activeSession.shellCwd || activeSession.cwd
					: activeSession.cwd;
			const sshRemoteId = filePreviewSshRemoteId;
			const diff = selectStudioEnabled(useSettingsStore.getState())
				? await gitService.getReviewDiff(cwd, sshRemoteId)
				: await gitService.getDiff(cwd, undefined, sshRemoteId);

			if (diff.diff) {
				setGitDiffPreview(diff.diff, { cwd, sessionId, sshRemoteId });
			} else {
				notifyCenterFlash({ message: 'No diff to examine', color: 'theme' });
				// Polling cache said there were changes but `git diff` is empty -
				// repo state changed since the last poll. Re-sync so the widget
				// stops advertising stale stats.
				void refreshGitStatus();
			}
		}, [
			activeSession?.id,
			activeSession?.isGitRepo,
			activeSession?.inputMode,
			activeSession?.shellCwd,
			activeSession?.cwd,
			filePreviewSshRemoteId,
			setGitDiffPreview,
			refreshGitStatus,
		]);

		// Memoize header summarize callback so MainPanelHeader's React.memo stays intact.
		const activeTabIdForHeader = activeSession?.activeTabId;
		const handleHeaderSummarizeAndContinueCallback = useCallback(() => {
			if (activeTabIdForHeader) onSummarizeAndContinue?.(activeTabIdForHeader);
		}, [onSummarizeAndContinue, activeTabIdForHeader]);
		const handleHeaderSummarizeAndContinue = onSummarizeAndContinue
			? handleHeaderSummarizeAndContinueCallback
			: undefined;

		// Chat-attach drop zone, scoped to the main panel. Dropping an OS file (or
		// a Files-panel row) anywhere over the main panel attaches it to the chat;
		// other regions (left bar, Files/History/Auto Run) stay inert because they
		// don't mount this zone.
		const chatDropZone = useChatFileDropZone(theme, handleDrop);

		// Multi-window scoping: this window only renders an agent it owns. If the
		// store's active agent lives in (or has moved to) another window, fall back
		// to the clean empty state instead of showing a stale view (or that agent's
		// own session/memory overlays). Outside a WindowProvider (single-window /
		// isolation tests) this is always true, so behaviour is unchanged.
		const ownsActiveSession = useWindowOwnsSession(activeSession?.id);
		if (activeSession && !ownsActiveSession) {
			return <EmptyMainPanel theme={theme} />;
		}

		// Coworking hosts (approval dialog + background browser webviews) mount
		// OUTSIDE the branch switch below so an approval requested while the log,
		// sessions, or memory viewer (or the empty state) is showing still has a
		// mount point and the agent's browser tool call never hangs.
		const renderBranch = () => {
			// Show log viewer
			if (logViewerOpen) {
				return (
					<div
						data-gesture-area="main"
						className="flex-1 flex flex-col min-w-0 relative"
						style={{ backgroundColor: theme.colors.bgMain }}
					>
						<Suspense fallback={null}>
							<LogViewer
								theme={theme}
								onClose={getModalActions().closeLogViewer}
								initialSource={logViewerSource}
								logLevel={logLevel}
								savedSelectedLevels={logViewerSelectedLevels}
								onSelectedLevelsChange={useSettingsStore.getState().setLogViewerSelectedLevels}
								onShortcutUsed={props.onShortcutUsed}
								onSessionClick={handleLogSessionClick}
							/>
						</Suspense>
					</div>
				);
			}

			// Show agent sessions browser (only if agent supports session storage)
			if (agentSessionsOpen && hasCapability('supportsSessionStorage')) {
				return (
					<div
						data-gesture-area="main"
						className="flex-1 flex flex-col min-w-0 relative"
						style={{ backgroundColor: theme.colors.bgMain }}
					>
						<Suspense fallback={null}>
							<AgentSessionsBrowser
								key={`${activeSession?.id}:${activeSession ? resolveTabNativeProvider(activeTab ?? undefined, activeSession) : ''}`}
								theme={theme}
								activeSession={activeSession || undefined}
								activeAgentSessionId={activeAgentSessionId}
								onClose={() => setAgentSessionsOpen(false)}
								onResumeSession={onResumeAgentSession}
								onNewSession={onNewAgentSession}
								onUpdateTab={props.onUpdateTabByClaudeSessionId}
							/>
						</Suspense>
					</div>
				);
			}

			// Show memory viewer (only if agent supports per-project memory)
			if (memoryViewerOpen && hasCapability('supportsProjectMemory')) {
				return (
					<div
						data-gesture-area="main"
						className="flex-1 flex flex-col min-w-0 relative"
						style={{ backgroundColor: theme.colors.bgMain }}
					>
						<Suspense fallback={null}>
							<MemoryViewer
								theme={theme}
								activeSession={activeSession || undefined}
								onClose={() => setMemoryViewerOpen(false)}
							/>
						</Suspense>
					</div>
				);
			}

			// Show empty state when no active session
			if (!activeSession) {
				return <EmptyMainPanel theme={theme} />;
			}

			// File preview eligibility checked inline below
			// Pianola is a manager surface: it uses the standard multi-type TabBar
			// (chat/file/terminal/browser tabs, same "+" menu) with a pinned Dashboard
			// view button + a Clear-chat action slotted in. Elsewhere the tab bar shows
			// in AI and terminal modes when there are tabs of any kind: an agent can
			// sit at zero AI tabs while terminal/file/browser tabs are open, so gating
			// on aiTabs alone would hide the whole strip (and the "+" button).
			const hideSingleConversationTabs =
				studio &&
				isConversationSession(activeSession) &&
				(activeSession.aiTabs?.filter((t) => !t.hidden).length ?? 0) <= 1 &&
				(activeSession.filePreviewTabs?.length ?? 0) === 0 &&
				(activeSession.terminalTabs?.length ?? 0) === 0 &&
				(activeSession.browserTabs?.length ?? 0) === 0 &&
				(activeSession.tabGroups?.length ?? 0) === 0;
			const tabStrip = showPianolaWorkspace ? (
				onTabSelect && onTabClose && onNewTab ? (
					<TabBar
						tabs={activeSession.aiTabs}
						activeTabId={pianolaView === 'dashboard' ? '' : activeSession.activeTabId}
						theme={theme}
						sessionId={activeSession.id}
						sessionAgentSessionId={activeSession.agentSessionId}
						onTabSelect={pianolaTabHandlers.onTabSelect}
						onTabClose={onTabClose}
						onNewTab={pianolaTabHandlers.onNewTab}
						onRequestRename={onRequestTabRename}
						onTabReorder={onTabReorder}
						onUnifiedTabReorder={onUnifiedTabReorder}
						onTabStar={onTabStar}
						onTabMarkUnread={onTabMarkUnread}
						onPreviewContinuity={handleOpenContinuityPreview}
						onMergeWith={onMergeWith}
						onSendToAgent={onSendToAgent}
						onSummarizeAndContinue={onSummarizeAndContinue}
						onCopyContext={onCopyContext}
						onExportHtml={onExportHtml}
						onPublishGist={props.onPublishTabGist}
						ghCliAvailable={props.ghCliAvailable}
						showUnreadOnly={showUnreadOnly}
						queuedTabIds={queuedTabIds}
						unreadGroupIds={unreadGroupIds}
						onToggleUnreadFilter={onToggleUnreadFilter}
						onOpenTabSearch={onOpenTabSearch}
						onOpenOutputSearch={onOpenOutputSearch}
						onCloseAllTabs={onCloseAllTabs}
						onCloseOtherTabs={onCloseOtherTabs}
						onCloseTabsLeft={onCloseTabsLeft}
						onCloseTabsRight={onCloseTabsRight}
						unifiedTabs={unifiedTabs}
						activeFileTabId={pianolaView === 'dashboard' ? null : activeFileTabId}
						activeBrowserTabId={pianolaView === 'dashboard' ? null : activeBrowserTabId}
						activeSketchTabId={pianolaView === 'dashboard' ? null : activeSession.activeSketchTabId}
						onFileTabSelect={pianolaTabHandlers.onFileTabSelect}
						onFileTabClose={onFileTabClose}
						onFileTabRename={onFileTabRename}
						onPublishFileGist={props.onPublishTextAsGist ? handlePublishFileTabGist : undefined}
						onNewFileTab={pianolaTabHandlers.onNewFileTab}
						onNewBrowserTab={pianolaTabHandlers.onNewBrowserTab}
						onBrowserTabSelect={pianolaTabHandlers.onBrowserTabSelect}
						onBrowserTabClose={onBrowserTabClose}
						onBrowserTabRename={onBrowserTabRename}
						onBrowserTabResetName={onBrowserTabResetName}
						onNewTerminalTab={pianolaTabHandlers.onNewTerminalTab}
						activeTerminalTabId={
							pianolaView === 'dashboard' ? null : activeSession.activeTerminalTabId
						}
						inputMode={pianolaView === 'dashboard' ? 'ai' : activeSession.inputMode}
						onTerminalTabSelect={pianolaTabHandlers.onTerminalTabSelect}
						onTerminalTabClose={onTerminalTabClose}
						onTerminalTabRename={onTerminalTabRename}
						onTerminalTabConfigureStartupCommand={onTerminalTabConfigureStartupCommand}
						onCopyTerminalBuffer={props.onCopyText ? handleCopyTerminalBuffer : undefined}
						onPublishTerminalBufferGist={
							props.onPublishTextAsGist ? handlePublishTerminalBufferGist : undefined
						}
						onSendTerminalBufferToAgent={
							props.onSendTextToAgent ? handleSendTerminalBufferToAgent : undefined
						}
						onCopyBrowserContent={props.onCopyText ? handleCopyBrowserContent : undefined}
						onSendBrowserContentToAgent={
							props.onSendTextToAgent ? handleSendBrowserContentToAgent : undefined
						}
						colorBlindMode={colorBlindMode}
						sshRemoteId={filePreviewSshRemoteId}
						leadingSlot={
							<Suspense fallback={null}>
								<PianolaDashboardTab
									theme={theme}
									active={pianolaView === 'dashboard'}
									onClick={() => setPianolaView('dashboard')}
								/>
							</Suspense>
						}
					/>
				) : null
			) : (
				!hideSingleConversationTabs &&
				hasAnyTab &&
				onTabSelect &&
				onTabClose &&
				onNewTab && (
					<TabBar
						tabs={activeSession.aiTabs}
						activeTabId={activeSession.activeTabId}
						theme={theme}
						sessionId={activeSession.id}
						sessionAgentSessionId={activeSession.agentSessionId}
						onTabSelect={onTabSelect}
						onTabClose={onTabClose}
						onNewTab={onNewTab}
						onRequestRename={onRequestTabRename}
						onTabReorder={onTabReorder}
						onUnifiedTabReorder={onUnifiedTabReorder}
						onTabStar={onTabStar}
						onTabMarkUnread={onTabMarkUnread}
						onPreviewContinuity={handleOpenContinuityPreview}
						onMergeWith={onMergeWith}
						onSendToAgent={onSendToAgent}
						onSummarizeAndContinue={onSummarizeAndContinue}
						onCopyContext={onCopyContext}
						onExportHtml={onExportHtml}
						onSnooze={handleOpenSnooze}
						onPublishGist={props.onPublishTabGist}
						ghCliAvailable={props.ghCliAvailable}
						showUnreadOnly={showUnreadOnly}
						queuedTabIds={queuedTabIds}
						onToggleUnreadFilter={onToggleUnreadFilter}
						onOpenTabSearch={onOpenTabSearch}
						onOpenOutputSearch={onOpenOutputSearch}
						onCloseAllTabs={onCloseAllTabs}
						onCloseOtherTabs={onCloseOtherTabs}
						onCloseTabsLeft={onCloseTabsLeft}
						onCloseTabsRight={onCloseTabsRight}
						// Unified tab system props (Phase 4)
						unifiedTabs={unifiedTabs}
						activeFileTabId={activeFileTabId}
						activeBrowserTabId={activeBrowserTabId}
						activeSketchTabId={activeSession.activeSketchTabId}
						onFileTabSelect={onFileTabSelect}
						onFileTabClose={onFileTabClose}
						onFileTabRename={onFileTabRename}
						onPublishFileGist={props.onPublishTextAsGist ? handlePublishFileTabGist : undefined}
						onNewFileTab={onNewFileTab}
						onNewBrowserTab={onNewBrowserTab}
						onBrowserTabSelect={onBrowserTabSelect}
						onBrowserTabClose={onBrowserTabClose}
						onBrowserTabRename={onBrowserTabRename}
						onBrowserTabResetName={onBrowserTabResetName}
						// Terminal tab props (Phase 8)
						onNewTerminalTab={onNewTerminalTab}
						activeTerminalTabId={activeSession.activeTerminalTabId}
						inputMode={activeSession.inputMode}
						onTerminalTabSelect={onTerminalTabSelect}
						onTerminalTabClose={onTerminalTabClose}
						onTerminalTabRename={onTerminalTabRename}
						onTerminalTabConfigureStartupCommand={onTerminalTabConfigureStartupCommand}
						onCopyTerminalBuffer={props.onCopyText ? handleCopyTerminalBuffer : undefined}
						onPublishTerminalBufferGist={
							props.onPublishTextAsGist ? handlePublishTerminalBufferGist : undefined
						}
						onSendTerminalBufferToAgent={
							props.onSendTextToAgent ? handleSendTerminalBufferToAgent : undefined
						}
						onCopyBrowserContent={props.onCopyText ? handleCopyBrowserContent : undefined}
						onSendBrowserContentToAgent={
							props.onSendTextToAgent ? handleSendBrowserContentToAgent : undefined
						}
						// Tab tiling (split panes)
						tabGroups={activeSession.tabGroups}
						unreadGroupIds={unreadGroupIds}
						activeGroupId={activeSession.activeGroupId}
						onGroupSelect={handleGroupSelect}
						onGroupRename={handleGroupRename}
						onGroupSetEmoji={setGroupEmojiAction}
						onGroupBreakApart={handleGroupBreakApart}
						onGroupClose={onCloseTabGroup}
						// Accessibility
						colorBlindMode={colorBlindMode}
						// Hide local-only OS actions (Reveal in Finder) when the agent runs over SSH
						sshRemoteId={filePreviewSshRemoteId}
					/>
				)
			);

			// Show normal session view
			return (
				<ErrorBoundary>
					<div
						data-gesture-area="main"
						className="flex-1 h-full min-h-0 max-h-full flex flex-col relative isolate overflow-hidden"
						style={{
							minWidth: phone ? undefined : `${MAIN_PANEL_MIN_WIDTH}px`,
							backgroundColor: theme.colors.bgMain,
						}}
						onClick={() => useUIStore.getState().setActiveFocus('main')}
						{...chatDropZone.dragHandlers}
					>
						{/* Calm ambient cosmic warp canvas behind the chat workspace (omitted when
						    a full-panel browser or terminal tab covers the view for zero overhead). */}
						{activeSession.inputMode === 'ai' && !activeSession.activeBrowserTabId && (
							<div
								className="absolute inset-0 pointer-events-none z-0"
								style={{ opacity: theme.mode === 'light' ? 0.28 : 0.88 }}
							>
								<FuturisticWarpBackdrop
									accentColor={theme.colors.accent}
									contained
									variant="ambient"
									activeEnergy={activeSession.state === 'busy'}
									interactiveMouse
								/>
							</div>
						)}
						{chatDropZone.overlay}
						{/* Top Bar (hidden in mobile landscape for focused reading) */}
						{!isMobileLandscape && (
							<>
								<MainPanelHeader
									activeSession={activeSession}
									activeTab={activeTab}
									theme={theme}
									gitInfo={gitInfo}
									isCurrentSessionAutoMode={isCurrentSessionAutoMode}
									isCurrentSessionStopping={isCurrentSessionStopping}
									currentSessionBatchState={currentSessionBatchState}
									isWorktreeChild={isWorktreeChild}
									activeFileTabId={activeFileTabId}
									refreshGitStatus={refreshGitStatus}
									handleViewGitDiff={handleViewGitDiff}
									getContextColor={getContextColor}
									setGitLogOpen={setGitLogOpen}
									setAgentSessionsOpen={setAgentSessionsOpen}
									setMemoryViewerOpen={setMemoryViewerOpen}
									setActiveAgentSessionId={setActiveAgentSessionId}
									onStopBatchRun={onStopBatchRun}
									onOpenWorktreeConfig={onOpenWorktreeConfig}
									hasCapability={hasCapability}
									onSummarizeAndContinue={handleHeaderSummarizeAndContinue}
									tabStrip={unifyHeader ? tabStrip : undefined}
								/>
								{ompWorkbenchEnabled && (
									<Suspense fallback={null}>
										<OmpPowerStatusBar
											theme={theme}
											session={activeSession}
											activeTab={activeTab ?? undefined}
											gitBranch={gitInfo?.branch}
										/>
										{!studio && (
											<OmpFleetRail
												theme={theme}
												session={activeSession}
												activeTab={activeTab ?? undefined}
											/>
										)}
									</Suspense>
								)}
							</>
						)}

						{/* The tab strip, unless Studio's unified header holds it. */}
						{!unifyHeader && tabStrip}

						{/* Pianola's Dashboard view replaces the chat content while selected; the
						    Chat view (and every non-Pianola agent) renders the normal content. */}
						{showPianolaWorkspace && pianolaView === 'dashboard' ? (
							<ErrorBoundary>
								<Suspense fallback={null}>
									<PianolaDashboard
										theme={theme}
										onJumpToAgent={(sessionId, tabId) => jumpToAgent(sessionId, { tabId })}
									/>
								</Suspense>
							</ErrorBoundary>
						) : (
							<>
								{!studio && failureNotice}

								{/* Content area */}
								<MainPanelContent
									activeSession={activeSession}
									activeTab={activeTab}
									theme={theme}
									onReviewChanges={handleViewGitDiff}
									failureNotice={studio ? failureNotice : undefined}
									activeFileTabId={activeFileTabId}
									activeFileTab={activeFileTab}
									activeBrowserTabId={activeBrowserTabId}
									memoizedFilePreviewFile={memoizedFilePreviewFile}
									filePreviewCwd={filePreviewCwd}
									filePreviewSshRemoteId={filePreviewSshRemoteId}
									filePreviewContainerRef={filePreviewContainerRef}
									filePreviewRef={filePreviewRef}
									handleFilePreviewClose={handleFilePreviewClose}
									handleFilePreviewEditModeChange={handleFilePreviewEditModeChange}
									handleFilePreviewSave={handleFilePreviewSave}
									handleFilePreviewEditContentChange={handleFilePreviewEditContentChange}
									handleFilePreviewScrollPositionChange={handleFilePreviewScrollPositionChange}
									handleFilePreviewSearchQueryChange={handleFilePreviewSearchQueryChange}
									handleFilePreviewReload={handleFilePreviewReload}
									handleBrowserTabUpdate={onBrowserTabUpdate}
									browserViewRef={browserViewRef}
									browserViewRefs={browserViewRefs}
									terminalViewRefs={terminalViewRefs}
									mountedTerminalSessionIds={mountedTerminalSessionIds}
									mountedTerminalSessionsRef={mountedTerminalSessionsRef}
									terminalSearchOpen={terminalSearchOpen}
									setTerminalSearchOpen={setTerminalSearchOpen}
									onTerminalCopySelection={
										props.onCopyText ? handleCopyTerminalSelection : undefined
									}
									onTerminalSendSelectionToAgent={
										props.onSendTextToAgent ? handleSendTerminalSelectionToAgent : undefined
									}
									onFileSendSelectionToAgent={props.onSendTextToAgent}
									isMobileLandscape={isMobileLandscape}
									contextWarningsEnabled={contextWarningsEnabled}
									contextWarningYellowThreshold={contextWarningYellowThreshold}
									contextWarningRedThreshold={contextWarningRedThreshold}
									handleInputFocus={handleInputFocus}
									handleSessionClick={handleSessionClick}
									isCurrentSessionAutoMode={isCurrentSessionAutoMode}
									currentSessionBatchState={currentSessionBatchState}
									hasCapability={hasCapability}
									setInputValue={setInputValue}
									stagedImages={stagedImages}
									setStagedImages={setStagedImages}
									setLightboxImage={setLightboxImage}
									commandHistoryOpen={commandHistoryOpen}
									setCommandHistoryOpen={setCommandHistoryOpen}
									commandHistoryFilter={commandHistoryFilter}
									setCommandHistoryFilter={setCommandHistoryFilter}
									commandHistorySelectedIndex={commandHistorySelectedIndex}
									setCommandHistorySelectedIndex={setCommandHistorySelectedIndex}
									slashCommandOpen={slashCommandOpen}
									setSlashCommandOpen={setSlashCommandOpen}
									slashCommands={slashCommands}
									selectedSlashCommandIndex={selectedSlashCommandIndex}
									setSelectedSlashCommandIndex={setSelectedSlashCommandIndex}
									tabCompletionOpen={tabCompletionOpen}
									setTabCompletionOpen={setTabCompletionOpen}
									tabCompletionSuggestions={tabCompletionSuggestions}
									selectedTabCompletionIndex={selectedTabCompletionIndex}
									setSelectedTabCompletionIndex={setSelectedTabCompletionIndex}
									tabCompletionFilter={tabCompletionFilter}
									setTabCompletionFilter={setTabCompletionFilter}
									atMentionOpen={atMentionOpen}
									setAtMentionOpen={setAtMentionOpen}
									atMentionFilter={atMentionFilter}
									setAtMentionFilter={setAtMentionFilter}
									atMentionStartIndex={atMentionStartIndex}
									setAtMentionStartIndex={setAtMentionStartIndex}
									atMentionItems={atMentionItems}
									atMentionCounts={atMentionCounts}
									atMentionCategory={atMentionCategory}
									setAtMentionCategory={setAtMentionCategory}
									selectedAtMentionIndex={selectedAtMentionIndex}
									setSelectedAtMentionIndex={setSelectedAtMentionIndex}
									inputRef={inputRef}
									logsEndRef={logsEndRef}
									terminalOutputRef={terminalOutputRef}
									toggleInputMode={toggleInputMode}
									processInput={processInput}
									handleInterrupt={handleInterrupt}
									handleInputKeyDown={handleInputKeyDown}
									handlePaste={handlePaste}
									handleDrop={handleDrop}
									onUploadFiles={onUploadFiles}
									onStopBatchRun={onStopBatchRun}
									onRemoveQueuedItem={onRemoveQueuedItem}
									onTogglePauseQueuedItem={onTogglePauseQueuedItem}
									onMergeQueuedItem={onMergeQueuedItem}
									onEditQueuedItem={onEditQueuedItem}
									onReorderQueuedItem={onReorderQueuedItem}
									onForceSendQueuedItem={onForceSendQueuedItem}
									forcedParallelEnabled={forcedParallelEnabled}
									getForceSendContext={getForceSendContext}
									getSteerContext={getSteerContext}
									onSteerQueuedItem={onSteerQueuedItem}
									onOpenQueueBrowser={onOpenQueueBrowser}
									showFlashNotification={showFlashNotification}
									summarizeProgress={summarizeProgress}
									summarizeResult={summarizeResult}
									summarizeStartTime={summarizeStartTime}
									isSummarizing={isSummarizing}
									onCancelSummarize={onCancelSummarize}
									onSummarizeAndContinue={onSummarizeAndContinue}
									mergeProgress={mergeProgress}
									mergeResult={mergeResult}
									mergeStartTime={mergeStartTime}
									isMerging={isMerging}
									mergeSourceName={mergeSourceName}
									mergeTargetName={mergeTargetName}
									onCancelMerge={onCancelMerge}
									onExitWizard={onExitWizard}
									onStopWizardTurn={props.onStopWizardTurn}
									paneTabActions={paneTabActions}
									paneFileActions={paneFileActions}
									onDeleteLog={props.onDeleteLog}
									onScrollPositionChange={props.onScrollPositionChange}
									onAtBottomChange={props.onAtBottomChange}
									onInputBlur={props.onInputBlur}
									onOpenPromptComposer={props.onOpenPromptComposer}
									onReplayMessage={props.onReplayMessage}
									onForkConversation={props.onForkConversation}
									onSessionRecover={props.onSessionRecover}
									isRecoveringSession={props.isRecoveringSession}
									sessionRecoveryError={props.sessionRecoveryError}
									fileTree={props.fileTree}
									onFileClick={props.onFileClick}
									refreshFileTree={props.refreshFileTree}
									onOpenSavedFileInTab={props.onOpenSavedFileInTab}
									onShowAgentErrorModal={props.onShowAgentErrorModal}
									canGoBack={fileTabCanGoBack}
									canGoForward={fileTabCanGoForward}
									onNavigateBack={props.onNavigateBack}
									onNavigateForward={props.onNavigateForward}
									backHistory={fileTabBackHistory}
									forwardHistory={fileTabForwardHistory}
									currentHistoryIndex={activeFileTabNavIndex}
									onNavigateToIndex={props.onNavigateToIndex}
									onOpenFuzzySearch={props.onOpenFuzzySearch}
									onShortcutUsed={props.onShortcutUsed}
									ghCliAvailable={props.ghCliAvailable}
									onPublishGist={props.onPublishGist}
									hasGist={hasGist}
									onOpenInGraph={props.onOpenInGraph}
									onOpenInBrowser={props.onOpenInBrowser}
									onPublishMessageGist={props.onPublishMessageGist}
									onToggleTabReadOnlyMode={props.onToggleTabReadOnlyMode}
									onToggleTabSaveToHistory={props.onToggleTabSaveToHistory}
									onToggleTabShowThinking={props.onToggleTabShowThinking}
									onToggleTabEnterToSend={props.onToggleTabEnterToSend}
									onWizardComplete={props.onWizardComplete}
									onWizardCompleteAndStartAutoRun={props.onWizardCompleteAndStartAutoRun}
									onWizardDocumentSelect={props.onWizardDocumentSelect}
									onWizardContentChange={props.onWizardContentChange}
									onWizardLetsGo={props.onWizardLetsGo}
									onWizardRetry={props.onWizardRetry}
									onWizardClearError={props.onWizardClearError}
									onToggleWizardShowThinking={props.onToggleWizardShowThinking}
									onWizardCancelGeneration={props.onWizardCancelGeneration}
									// Model/Effort quick-change pills
									currentModel={resolvedModel}
									currentEffort={resolvedEffort}
									cliDefaultModel={pillCodexAccess?.defaultModel ?? inheritedModel}
									cliDefaultEffort={pillCodexAccess?.defaultEffort ?? undefined}
									// With the switch on screen every model is listed: it says what
									// picking one does, so nothing needs hiding.
									availableModels={pillDaybreak?.models ?? pillModels}
									daybreak={pillDaybreak}
									onDaybreakChange={handleDaybreakChange}
									availableEfforts={pillEfforts}
									loadingModelOptions={studio && !phone && !discoveryLoaded}
									onModelChange={handleModelChange}
									onEffortChange={handleEffortChange}
									onRefreshModels={refreshPillModels}
									refreshingModels={refreshingPillModels}
								/>
								{activeSession.toolType === 'grok' &&
									!isMobileLandscape &&
									activeTab &&
									!activeTab.wizardState?.isGeneratingDocs &&
									modelEffortTabId === activeTab.id && (
										<button
											type="button"
											className="card-button relative z-[3] shrink-0 px-3 py-1 text-xs text-left border-t hover:brightness-110"
											style={{
												color: theme.colors.textDim,
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.border,
											}}
											onClick={() =>
												useModalStore.getState().openModal('modelEffort', { tabId: activeTab.id })
											}
										>
											Model: {resolvedModel || 'default'} · Effort: {resolvedEffort || 'default'}.
											{!discoveryLoaded
												? ' Checking available options.'
												: modelStatus === 'configured-fallback' ||
													  effortStatus === 'configured-fallback'
													? ' Using configured values; available options could not be verified.'
													: modelStatus !== 'discovered' || effortStatus !== 'discovered'
														? ' Model or effort discovery is unavailable.'
														: ' Model and effort options available.'}
											{' Edit model and effort.'}
										</button>
									)}
								{ompWorkbenchEnabled && studio && phone && !isMobileLandscape && (
									<Suspense fallback={null}>
										<OmpMobileStudioNav
											theme={theme}
											session={activeSession}
											activeTab={activeTab ?? null}
											isMobileLandscape={isMobileLandscape}
											onInterrupt={handleInterrupt}
										/>
									</Suspense>
								)}
							</>
						)}
					</div>
				</ErrorBoundary>
			);
		};

		return (
			<>
				{/* Everything the agent's panel renders as markdown (chat, queue, side
				    questions, the wizard, memory) may query the agent's vault. */}
				<DataviewSourceProvider agentId={activeSession?.id}>
					{renderBranch()}
				</DataviewSourceProvider>
				<CoworkingApprovalHost theme={theme} />
				<CoworkingBackgroundBrowsers theme={theme} />
			</>
		);
	})
);
