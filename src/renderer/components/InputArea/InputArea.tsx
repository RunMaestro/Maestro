import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef } from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import { useComposerVimMode } from '../../hooks/input/useComposerVimMode';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import {
	useComposerInputStore,
	selectAiComposerValue,
	selectAiCommandMode,
	selectTerminalComposerValue,
} from '../../stores/composerInputStore';
import { ThinkingStatusPill } from '../ThinkingStatusPill';
import { CrossAgentResponseIndicator } from '../CrossAgentResponseIndicator';
import { getActiveTab } from '../../utils/tabHelpers';
import { MergeProgressOverlay } from '../MergeProgressOverlay';
import { ExecutionQueueIndicator } from '../ExecutionQueueIndicator';
import { StudioRequestDock } from '../PermissionPrompt/StudioRequest';
import { StudioStart } from '../TerminalOutput/components/StudioStart';
import { AgentTaskListBar } from '../AgentTaskListBar';
import { ContextWarningSash } from '../ContextWarningSash';
import { SummarizeProgressOverlay } from '../SummarizeProgressOverlay';
import type { WizardInputPanelProps } from '../InlineWizard/WizardInputPanel';
import { useWizardCrewToggle } from '../../hooks/wizard/useWizardCrewToggle';
import { useImageAnnotatorStore } from '../ImageAnnotator/imageAnnotatorStore';
import { useAgentCapabilities } from '../../hooks/agent/useAgentCapabilities';
import { useContextWindow } from '../../hooks/mainPanel/useContextWindow';
import { useScrollIntoView } from '../../hooks/ui/useScrollIntoView';
import {
	TAB_VOICE_ACTIVE_LABEL,
	TAB_VOICE_LABEL,
	useComposerVoice,
} from '../../hooks/voice/useComposerVoice';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { useThinkingItems } from '../../hooks/session/useThinkingItems';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { useConcertoCreationActivityStore } from '../../stores/concertoCreationActivityStore';

const ConcertoCreationPipeline = lazy(() =>
	import('../ConcertoCreationPipeline').then((m) => ({ default: m.ConcertoCreationPipeline }))
);
const WizardInputPanel = lazy(() =>
	import('../InlineWizard/WizardInputPanel').then((m) => ({ default: m.WizardInputPanel }))
);
import { filterSlashCommands } from '../../utils/search';
import { controlledTextDictationTarget } from '../../utils/dictationTargets';
import { InputTextarea } from './components/InputTextarea';
import { useAiTabToolbarBinding } from './hooks/useAiTabToolbarBinding';
import { formatTerminalCwd } from './utils/terminalPath';
import {
	ChatComposerFrame,
	ComposerVoiceSessionButton,
	aiCanAttachImages,
	deriveAiComposerCapabilities,
	useChatComposerFold,
	type ChatComposerToolbarProps,
	type ChatComposerVoice,
} from '../ChatComposer';
import { useAiSendMenu } from './hooks/useAiSendMenu';
import { DesignPickChips } from './components/DesignPickChips';
import { useInputAreaAutosize } from './hooks/useInputAreaAutosize';
import { useInputAreaTextChange } from './hooks/useInputAreaTextChange';
import { useModelEffortMenus } from './hooks/useModelEffortMenus';
import { AtMentionPopover } from './overlays/AtMentionPopover';
import { CommandHistoryPopover } from './overlays/CommandHistoryPopover';
import { CrewSquadDraftPicker } from '../Crew/CrewSquadDraftPicker';
import { useCrewStore } from '../../stores/crewStore';
import { useResolvedCrewWorkspaceHash } from '../../utils/crewWorkspaceHash';
import { isSessionRemote } from '../../utils/sessionHelpers';
import { SlashCommandPopover } from './overlays/SlashCommandPopover';
import { TabCompletionPopover } from './overlays/TabCompletionPopover';
import type { InputAreaProps } from './types';
import { filterCommandHistory, getCurrentCommandHistory } from './utils/commandHistory';
import { resolveCommandCwd } from '../../services/shellCommand';
import { interruptTurnFromUI } from '../../services/turnInterrupt';
import { CommandModeBar } from './components/CommandModeBar';
import { MentionRoutingBar } from './components/MentionRoutingBar';
import { useMentionRouting } from './hooks/useMentionRouting';
import { AiCommandProposal } from './components/AiCommandProposal';
import { SideQuestionCard } from './components/SideQuestionCard';
import { selectSideQuestionEntry, useSideQuestionStore } from '../../stores/sideQuestionStore';
import { dismissSideQuestion } from '../../services/sideQuestion';
import { useAiCommandStore, selectAiCommandEntry, aiCommandKey } from '../../stores/aiCommandStore';
import {
	acceptAiCommand,
	dismissAiCommand,
	resolveAiCommandProvenance,
} from '../../services/aiCommand';
import { codifyTurnSettings, projectTabProvider } from '../../utils/providerTabSessions';
import { useComposerModelChoices } from './hooks/useComposerModelChoices';
import { hasStandardApprovalChannel, getAgentDisplayName } from '../../../shared/agentMetadata';
import { getSessionSshRemoteId } from '../../utils/sessionHelpers';
import { tabHasTranscript } from '../../../shared/parkedTranscript';
import { parseMaestroBuiltinCommand } from '../../../shared/maestroBuiltinCommands';
import { resolveWorkbenchCommand } from '../../slashCommands';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { updateAiTab, useSessionStore } from '../../stores/sessionStore';
import { Sparkles, X } from 'lucide-react';
import { removeStagedDesignPick, setStagedDesignPickNote } from '../../services/stagedDesignPicks';
import type {
	AITab,
	BatchRunState,
	Session,
	StagedDesignPick,
	Theme,
	UsageStats,
} from '../../types';

interface LiveContextUsageSlice {
	tabUsageStats: UsageStats | undefined;
	sessionContextUsage: number;
}

function liveContextUsageSliceEqual(
	a: LiveContextUsageSlice | null,
	b: LiveContextUsageSlice | null
): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (a.sessionContextUsage !== b.sessionContextUsage) return false;
	const ua = a.tabUsageStats;
	const ub = b.tabUsageStats;
	if (ua === ub) return true;
	if (!ua || !ub) return false;
	return (
		ua.inputTokens === ub.inputTokens &&
		ua.outputTokens === ub.outputTokens &&
		ua.cacheReadInputTokens === ub.cacheReadInputTokens &&
		ua.cacheCreationInputTokens === ub.cacheCreationInputTokens &&
		ua.contextWindow === ub.contextWindow &&
		ua.contextWindowResolved === ub.contextWindowResolved &&
		ua.absoluteUsage?.inputTokens === ub.absoluteUsage?.inputTokens &&
		ua.absoluteUsage?.cacheReadInputTokens === ub.absoluteUsage?.cacheReadInputTokens &&
		ua.absoluteUsage?.cacheCreationInputTokens === ub.absoluteUsage?.cacheCreationInputTokens
	);
}

/**
 * Isolated wrapper around ThinkingStatusPill, ConcertoCreationPipeline, and
 * CrossAgentResponseIndicator. Owns the `useThinkingItems` subscription so
 * background agent busy/idle transitions do 0 re-renders on `InputArea`.
 */
const InputAreaThinkingStrip = React.memo(function InputAreaThinkingStrip({
	theme,
	sessionId,
	activeTabId,
	sourceTabId,
	studio,
	phone,
	sendStop,
	namedSessions,
	onSessionClick,
	autoRunState,
	onStopAutoRun,
	onInterrupt,
}: {
	theme: Theme;
	sessionId: string;
	activeTabId: string;
	sourceTabId: string | undefined;
	studio: boolean;
	phone: boolean;
	sendStop: boolean;
	namedSessions?: Record<string, string>;
	onSessionClick?: (sessionId: string, tabId?: string) => void;
	autoRunState?: BatchRunState;
	onStopAutoRun?: () => void;
	onInterrupt: () => void;
}) {
	const ownsSession = useWindowContextOptional()?.ownsSession;
	const thinkingItems = useThinkingItems(ownsSession, studio);
	const hasConcertoTracks = useConcertoCreationActivityStore((s) => s.tracks.length > 0);
	const pillItems = useMemo(
		() =>
			studio && !phone
				? thinkingItems.filter(
						(item) =>
							item.session.id !== sessionId || (item.tab !== null && item.tab.id !== activeTabId)
					)
				: thinkingItems,
		[studio, phone, thinkingItems, sessionId, activeTabId]
	);

	return (
		<>
			{/* CrossAgentResponseIndicator - "N agents responding..." while consulted
			    agents stream replies into this tab. Only meaningful in AI mode. */}
			<CrossAgentResponseIndicator
				theme={theme}
				sourceSessionId={sessionId}
				sourceTabId={sourceTabId}
				onSessionClick={onSessionClick}
				// An unrelated running turn does not cover a mention-only consult.
				onInterrupt={
					studio
						? sendStop || !sourceTabId
							? undefined
							: () => void interruptTurnFromUI(sessionId, sourceTabId)
						: thinkingItems.length > 0 || autoRunState?.isRunning
							? undefined
							: onInterrupt
				}
			/>

			{/* Concerto creation tracks stay separate from the ordinary agent status. */}
			{hasConcertoTracks && thinkingItems.length > 0 && (
				<Suspense fallback={null}>
					<ConcertoCreationPipeline
						thinkingItems={thinkingItems}
						theme={theme}
						activeSessionId={sessionId}
						activeTabId={activeTabId}
					/>
				</Suspense>
			)}

			{/* ThinkingStatusPill - AI mode only. It renders nothing when no work is running: it also
			    watches Auto Runs on OTHER agents, which only it subscribes to. */}
			<ThinkingStatusPill
				thinkingItems={pillItems}
				theme={theme}
				onSessionClick={onSessionClick}
				namedSessions={namedSessions}
				autoRunState={autoRunState}
				activeSessionId={sessionId}
				activeTabId={activeTabId}
				onStopAutoRun={onStopAutoRun}
				onInterrupt={onInterrupt}
			/>
		</>
	);
});

/**
 * Narrowly subscribes to the active tab's live usageStats / session contextUsage
 * so streaming usage ticks update ContextWarningSash without re-rendering
 * MainPanel, TabBar, or InputArea. Falls back to `fallbackContextUsage` when
 * rendered standalone in unit tests without sessionStore.
 */
const LiveContextWarningSash = React.memo(function LiveContextWarningSash({
	session,
	activeTab,
	fallbackContextUsage,
	theme,
	yellowThreshold,
	redThreshold,
	enabled,
	onSummarizeClick,
	tabId,
}: {
	session: Session;
	activeTab: AITab | null;
	fallbackContextUsage: number;
	theme: Theme;
	yellowThreshold: number;
	redThreshold: number;
	enabled: boolean;
	onSummarizeClick: () => void;
	tabId?: string;
}) {
	const activeTabId = activeTab?.id;
	const liveUsage = useStoreWithEqualityFn(
		useSessionStore,
		useCallback(
			(s): LiveContextUsageSlice | null => {
				const liveSession = s.sessions.find((item) => item.id === session.id);
				if (!liveSession) return null;
				const liveTab = activeTabId
					? liveSession.aiTabs?.find((t) => t.id === activeTabId)
					: undefined;
				return {
					tabUsageStats: liveTab?.usageStats,
					sessionContextUsage: liveSession.contextUsage,
				};
			},
			[session.id, activeTabId]
		),
		liveContextUsageSliceEqual
	);
	const sessionForWindow = useMemo(
		() => (liveUsage ? { ...session, contextUsage: liveUsage.sessionContextUsage } : null),
		[session, liveUsage]
	);
	const tabForWindow = useMemo(
		() => (liveUsage && activeTab ? { ...activeTab, usageStats: liveUsage.tabUsageStats } : null),
		[activeTab, liveUsage]
	);
	const { activeTabContextUsage } = useContextWindow(sessionForWindow, tabForWindow);
	const effectiveUsage = liveUsage ? activeTabContextUsage : fallbackContextUsage;

	return (
		<ContextWarningSash
			theme={theme}
			contextUsage={effectiveUsage}
			yellowThreshold={yellowThreshold}
			redThreshold={redThreshold}
			enabled={enabled}
			onSummarizeClick={onSummarizeClick}
			tabId={tabId}
		/>
	);
});

/** localStorage key for the phone composer fold (see PhoneComposerHandle). */
export const PHONE_COMPOSER_COLLAPSED_KEY = 'phone.composer.collapsed';

// Stable fallbacks: a fresh `[]` default per render would hand the memoized
// toolbar a new array on every keystroke.
const NO_OPTIONS: string[] = [];

/**
 * Bridges per-tab Crew Playbook state from InlineWizardContext into WizardInputPanel
 * without subscribing ordinary non-wizard composer renders to wizard context updates.
 */
function InlineWizardInputPanelHost(
	props: Omit<WizardInputPanelProps, 'crewCompatible' | 'onToggleCrewCompatible'>
) {
	const crew = useWizardCrewToggle(props.session.id, props.session.activeTabId);
	return <WizardInputPanel {...props} {...crew} />;
}

/** One shared "no chips", so a tab without any never hands the strip a fresh []. */
const EMPTY_DESIGN_PICKS: StagedDesignPick[] = [];

/**
 * Allocation-free equivalent of `buildThinkingItems(sessions, ownsSession).length > 0`
 * (see `utils/thinkingItems.ts`). Counts an owned session only when it is actively
 * busy in AI mode OR has a busy orphaned tab (never idle parked orphans).
 */
export function hasAnyThinkingSessionForPhone(
	sessions: Session[],
	ownsSession?: (sessionId: string) => boolean
): boolean {
	for (let i = 0; i < sessions.length; i++) {
		const ses = sessions[i];
		if (ownsSession && !ownsSession(ses.id)) continue;
		if (ses.state === 'busy' && ses.busySource === 'ai') return true;
		const orphans = ses.orphanedThinkingTabs;
		if (orphans) {
			for (let j = 0; j < orphans.length; j++) {
				if (orphans[j].state === 'busy') return true;
			}
		}
	}
	return false;
}

export const InputArea = React.memo(function InputArea(props: InputAreaProps) {
	const {
		session,
		theme,
		setInputValue,
		enterToSend,
		setEnterToSend,
		stagedImages,
		setStagedImages,
		setLightboxImage,
		commandHistoryOpen,
		setCommandHistoryOpen,
		commandHistoryFilter,
		setCommandHistoryFilter,
		commandHistorySelectedIndex,
		setCommandHistorySelectedIndex,
		slashCommandOpen,
		setSlashCommandOpen,
		slashCommands,
		selectedSlashCommandIndex,
		setSelectedSlashCommandIndex,
		inputRef,
		handleInputKeyDown,
		handlePaste,
		handleDrop,
		toggleInputMode,
		processInput,
		handleInterrupt,
		onInputFocus,
		onInputBlur,
		isAutoModeActive = false,
		tabCompletionOpen = false,
		setTabCompletionOpen,
		tabCompletionSuggestions = [],
		selectedTabCompletionIndex = 0,
		setSelectedTabCompletionIndex,
		tabCompletionFilter = 'all',
		setTabCompletionFilter,
		atMentionOpen = false,
		setAtMentionOpen,
		atMentionFilter = '',
		setAtMentionFilter,
		atMentionStartIndex = -1,
		setAtMentionStartIndex,
		atMentionItems = [],
		atMentionCounts,
		atMentionCategory = 'all',
		setAtMentionCategory,
		selectedAtMentionIndex = 0,
		setSelectedAtMentionIndex,
		namedSessions,
		onSessionClick,
		autoRunState,
		onStopAutoRun,
		onOpenQueueBrowser,
		failureNotice,
		onReviewChanges,
		tabReadOnlyMode = false,
		tabSaveToHistory = false,
		onToggleTabSaveToHistory,
		onUploadFiles,
		onOpenPromptComposer,
		shortcuts,
		showFlashNotification,
		tabShowThinking = 'off',
		onToggleTabShowThinking,
		supportsThinking = false,
		// Context warning sash props (Phase 6)
		contextUsage = 0,
		contextWarningsEnabled = false,
		contextWarningYellowThreshold = 60,
		contextWarningRedThreshold = 80,
		onSummarizeAndContinue,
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
		// Inline wizard mode props
		onExitWizard,
		onStopWizardTurn,
		// Wizard thinking toggle
		wizardShowThinking = false,
		onToggleWizardShowThinking,
		// Model/Effort quick-change pills
		currentModel,
		currentEffort,
		cliDefaultModel,
		cliDefaultEffort,
		availableModels = NO_OPTIONS,
		daybreak,
		onDaybreakChange,
		availableEfforts = NO_OPTIONS,
		loadingModelOptions,
		onModelChange,
		onEffortChange,
		onRefreshModels,
		refreshingModels,
	} = props;

	const ownsSession = useWindowContextOptional()?.ownsSession;
	const studio = useSettingsStore(selectStudioEnabled);
	const phone = usePhoneLayout();
	// Studio lists this thread's own queue at the end of its transcript; the strip above the
	// composer is left for messages waiting in the agent's other tabs.
	const queueStripSession = useMemo(
		() =>
			studio
				? {
						...session,
						executionQueue: session.executionQueue?.filter(
							(item) => item.tabId !== session.activeTabId
						),
					}
				: session,
		[studio, session]
	);
	// Narrow boolean subscription used ONLY for the non-Studio phone fold handle
	// dot. Returns false immediately on desktop / Studio so background streaming
	// causes 0 re-renders on InputArea.
	const hasAnyThinkingForPhone = useSessionStore(
		useCallback(
			(s) => {
				if (studio || !phone) return false;
				return hasAnyThinkingSessionForPhone(s.sessions, ownsSession);
			},
			[studio, phone, ownsSession]
		)
	);

	const spellCheckEnabled = useSettingsStore((state) => state.spellCheck);
	const encoreFeatures = useSettingsStore((state) => state.encoreFeatures);
	const openAnnotator = useImageAnnotatorStore((state) => state.openAnnotator);
	const {
		modelMenuOpen,
		setModelMenuOpen,
		modelMenuRef,
		effortMenuOpen,
		setEffortMenuOpen,
		effortMenuRef,
	} = useModelEffortMenus();

	// PERF: Memoize activeTab lookup to avoid O(n) search on every render
	const activeTab = useMemo(
		() => session.aiTabs?.find((tab) => tab.id === session.activeTabId),
		[session.aiTabs, session.activeTabId]
	);

	const composerProvider = useMemo(
		() => projectTabProvider(session, activeTab),
		[session, activeTab]
	);
	const { hasCapability } = useAgentCapabilities(
		composerProvider.agent.toolType,
		composerProvider.agent.projectKnowledge?.memoryDirectory,
		getSessionSshRemoteId(session)
	);
	const hasStandardCapability =
		hasCapability('supportsStandardPermissionMode') &&
		hasStandardApprovalChannel({
			toolType: composerProvider.agent.toolType,
			harnessControlMode: composerProvider.agent.harnessControlMode,
			codexTransport: composerProvider.agent.codexTransport,
			opencodeServer: encoreFeatures.opencodeServer === true,
			sshEnabled: session.sessionSshRemoteConfig?.enabled === true,
			hasImages: stagedImages.length > 0,
		});

	// Get wizardState from active tab (not session level - wizard state is per-tab)
	const wizardState = activeTab?.wizardState;

	// PERF: Memoize derived state to avoid recalculation on every render
	const isResumingSession = !!activeTab?.agentSessionId;
	const commandMode = useComposerInputStore(selectAiCommandMode);
	// Hide the attach affordance rather than leaving a button that stages an
	// attachment the send path drops on the floor (see aiCanAttachImages).
	const canAttachImages = useMemo(
		() => aiCanAttachImages({ commandMode, isResumingSession, hasCapability }),
		[isResumingSession, hasCapability, commandMode]
	);
	// What the toolbar offers. Memoized on its sources so a keystroke, which
	// re-renders this component, hands the memoized toolbar the same object.
	const composerCapabilities = useMemo(
		() =>
			deriveAiComposerCapabilities({
				inputMode: session.inputMode,
				commandMode,
				isResumingSession,
				hasCapability,
				// The flag says the agent can think; the capability says this tab's
				// provider can stream it.
				supportsThinking: supportsThinking && hasCapability('supportsThinkingDisplay'),
			}),
		[session.inputMode, commandMode, isResumingSession, hasCapability, supportsThinking]
	);

	// The model pill's choices for the tab's provider: Auto where it can act,
	// and the model source in place of a named model.
	const modelChoices = useComposerModelChoices(
		composerProvider.agent,
		availableModels,
		currentModel,
		{ session, tabId: activeTab?.id }
	);
	const toolbarBinding = useAiTabToolbarBinding(session.id, activeTab);

	// PERF: Memoize mode-related derived state
	// `isReadOnlyMode` stays off the destructure: rc's ToolbarControls reads the
	// read-only state itself rather than taking it as a prop, so main's binding
	// has no consumer here and would only be an unused local.
	const { showQueueingBorder } = useMemo(() => {
		// Check if we're in read-only mode (manual toggle only - Claude will be in plan mode)
		// NOTE: Auto Run no longer forces read-only mode. Instead:
		// - Yellow border shows during Auto Run to indicate queuing will happen for write messages
		// - User can freely toggle read-only mode during Auto Run
		// - If read-only is ON: message sends immediately (parallel read-only operations allowed)
		// - If read-only is OFF: message queues until Auto Run completes (prevents file conflicts)
		const readOnly = tabReadOnlyMode && session.inputMode === 'ai';
		// Check if Auto Run is active - used for yellow border indication (queuing will happen for write messages)
		const autoRunActive = isAutoModeActive && session.inputMode === 'ai';
		// Show yellow border when: read-only mode is on OR Auto Run is active (both indicate special input handling)
		return {
			isReadOnlyMode: readOnly,
			showQueueingBorder: readOnly || autoRunActive,
		};
	}, [tabReadOnlyMode, isAutoModeActive, session.inputMode]);

	// Filter slash commands based on input and current mode
	const isTerminalMode = session.inputMode === 'terminal';

	// Live composer text. This is the SOLE subscriber to the draft store: a
	// keystroke re-renders only this (memoized) leaf, not App. See
	// useComposerInputStore / CLAUDE-PERFORMANCE.md.
	const inputValue = useComposerInputStore(
		isTerminalMode ? selectTerminalComposerValue : selectAiComposerValue
	);

	// Command mode: the AI composer is holding a shell command line, so it picks
	// up the terminal's CLI affordances (the `$` prefix, the mode bar, and Tab
	// completion over files, dirs, branches, tags, and prior commands). Read from
	// the store rather than sniffed from the text - the `!` is consumed on entry,
	// so the draft looks like any other string.
	const isShellCommandDraft = !isTerminalMode && commandMode === 'shell';
	// AI command mode holds prose, not a command line, so it gets NONE of those
	// shell affordances - completing a branch name into an English sentence is
	// noise, and a `$` in front of "delete the build output" is a lie.
	const isAiCommandDraft = !isTerminalMode && commandMode === 'ai';
	const isShellInput = isTerminalMode || isShellCommandDraft;
	// How the draft's @agent mentions would run if sent now. Plain AI messages
	// only: a command-mode draft is a shell line, not a message to route.
	const mentionRouting = useMentionRouting(
		inputValue,
		session.id,
		session.inputMode === 'ai' && !isTerminalMode && !isShellCommandDraft && !isAiCommandDraft
	);

	// The in-flight suggestion / proposed command for THIS tab, if any. Parked
	// per tab, so switching away and back finds the same card waiting.
	const aiCommandEntry = useAiCommandStore(selectAiCommandEntry(session.id, session.activeTabId));
	const sideQuestionEntry = useSideQuestionStore(
		selectSideQuestionEntry(session.id, session.activeTabId)
	);
	const setAiCommandChoice = useAiCommandStore((s) => s.setAiCommandChoice);
	// What the bar advertises. While a request is in flight the entry's stamp
	// wins: settings are codified at send time, so changing the model mid-request
	// applies from the NEXT one, and the bar must not claim otherwise.
	const { turnModel, turnEffort } = useMemo(
		() => codifyTurnSettings(activeTab, session),
		[activeTab, session]
	);
	// Before a request, the bar names whatever the `ai-command` Local Models
	// assignment would ask: the tab's own model by default, or the assigned
	// local model or endpoint.
	const localModelAssignments = useSettingsStore((s) => s.localModelAssignments);
	const localModelEndpoints = useSettingsStore((s) => s.localModelEndpoints);
	const modelMap = useSettingsStore((s) => s.modelMap);
	const draftProvenance = useMemo(
		() =>
			resolveAiCommandProvenance(
				{ turnModel, turnEffort },
				localModelAssignments,
				localModelEndpoints,
				modelMap
			),
		[turnModel, turnEffort, localModelAssignments, localModelEndpoints, modelMap]
	);
	const aiCommandModel = aiCommandEntry ? aiCommandEntry.model : draftProvenance.model;
	const aiCommandEffort = aiCommandEntry ? aiCommandEntry.effort : draftProvenance.effort;

	// thinkingItems self-sourced via useThinkingItems (narrow store equality)
	// Non-reactive store handles for the change handler below.
	const setAiCommandMode = useMemo(() => useComposerInputStore.getState().setAiCommandMode, []);
	const setMentionRoutingOverride = useMemo(
		() => useComposerInputStore.getState().setMentionRoutingOverride,
		[]
	);
	const getAiValueAtCallTime = useMemo(() => () => useComposerInputStore.getState().aiValue, []);

	// The Design Mode chips staged on the tab this composer drafts for. They live
	// on the tab, so the strip edits them there, by id, and a tab switch shows
	// the next tab's chips.
	const activeTabId = activeTab?.id;
	const tabDesignPicks = activeTab?.stagedDesignPicks;
	const stagedDesignPicks =
		tabDesignPicks && tabDesignPicks.length > 0 ? tabDesignPicks : EMPTY_DESIGN_PICKS;
	const handleDesignPickNoteChange = useCallback(
		(pickId: string, note: string) => {
			if (activeTabId) setStagedDesignPickNote(session.id, activeTabId, pickId, note);
		},
		[session.id, activeTabId]
	);
	const handleRemoveDesignPick = useCallback(
		(pickId: string) => {
			if (activeTabId) removeStagedDesignPick(session.id, activeTabId, pickId);
		},
		[session.id, activeTabId]
	);

	// thinkingItems is now passed directly from App.tsx (pre-filtered) for better performance

	const currentCommandHistory = useMemo(
		() => getCurrentCommandHistory(session, isTerminalMode),
		[session, isTerminalMode]
	);

	// Use the slash commands passed from App.tsx (already includes custom + Claude commands)
	// PERF: Memoize both the lowercase conversion and filtered results to avoid
	// recalculating on every render - inputValue changes on every keystroke
	const inputValueLower = useMemo(() => inputValue.toLowerCase(), [inputValue]);
	const filteredSlashCommands = useMemo(() => {
		// PERF: only scan the (potentially large) command list while the popover is
		// actually open. Otherwise this ran filterSlashCommands over every built-in +
		// custom + speckit/openspec + agent command on every single keystroke, even
		// for normal typing that never opens the menu. The consumers of this array
		// (index clamping and SlashCommandPopover, which renders null when closed)
		// are all no-ops when the menu is shut, so returning [] is safe.
		if (!slashCommandOpen) return [];
		const query = inputValueLower.replace(/^\//, '');
		return filterSlashCommands(slashCommands, query, isTerminalMode);
	}, [slashCommands, isTerminalMode, inputValueLower, slashCommandOpen]);

	// Reset the highlighted item to the top whenever the query changes or the
	// menu opens. Without this, the index lingers from prior arrow navigation
	// and gets clamped to the (often shorter) filtered list, leaving a non-top
	// item highlighted by default.
	useEffect(() => {
		if (slashCommandOpen) {
			setSelectedSlashCommandIndex(0);
		}
	}, [inputValueLower, slashCommandOpen, setSelectedSlashCommandIndex]);

	// Ensure selectedSlashCommandIndex is valid for the filtered list
	const safeSelectedIndex = Math.min(
		Math.max(0, selectedSlashCommandIndex),
		Math.max(0, filteredSlashCommands.length - 1)
	);

	// Use scroll-into-view hooks for all dropdown lists
	const slashCommandItemRefs = useScrollIntoView<HTMLButtonElement>(
		slashCommandOpen,
		safeSelectedIndex,
		filteredSlashCommands.length
	);
	const tabCompletionItemRefs = useScrollIntoView<HTMLButtonElement>(
		tabCompletionOpen,
		selectedTabCompletionIndex,
		tabCompletionSuggestions.length
	);
	const atMentionItemRefs = useScrollIntoView<HTMLButtonElement>(
		atMentionOpen,
		selectedAtMentionIndex,
		atMentionItems.length
	);

	const filteredCommandHistory = useMemo(
		() => filterCommandHistory(currentCommandHistory, commandHistoryFilter),
		[currentCommandHistory, commandHistoryFilter]
	);

	const handleComposerKeyDown = useComposerVimMode({
		inputRef,
		inputValue,
		setInputValue,
		isPopoverOpen: slashCommandOpen || commandHistoryOpen || tabCompletionOpen || atMentionOpen,
		fallbackOnKeyDown: handleInputKeyDown,
	});

	// PERF: shared handoff flag so the keystroke path and the autosize effect don't
	// both reflow the textarea on the same keystroke. onChange sets it and schedules
	// a single deferred (rAF) resize; the effect, which fires synchronously in the
	// commit phase, skips its own (blocking) resize when a keystroke resize is
	// already pending, leaving one reflow per keystroke instead of two. The effect
	// still owns resizing for tab switches and programmatic value changes (draft
	// restore, slash/template insertion) that never fire onChange.
	const keystrokeResizeScheduledRef = useRef(false);

	// Phone: the whole composer folds away behind a slim handle so the transcript
	// gets the screen; the user pulls it up to type. Remembered across reloads,
	// and it starts folded - on a handheld the composer is in the way far more
	// often than it is in use. The handle keeps a busy dot, since Stop lives in
	// the folded thinking pill, and a pencil for an unsent draft. Called here,
	// above the early returns, so the fold survives them like every other hook,
	// and above the autosize, which re-measures the textarea an unfold mounts.
	const composerFold = useChatComposerFold(PHONE_COMPOSER_COLLAPSED_KEY);

	useInputAreaAutosize({
		inputRef,
		inputValue,
		activeTabId: session.activeTabId,
		isFolded: composerFold.isFolded,
		keystrokeResizeScheduledRef,
	});

	const handleTextChange = useInputAreaTextChange({
		isTerminalMode,
		slashCommandOpen,
		atMentionOpen,
		commandMode,
		setCommandMode: setAiCommandMode,
		// Read at call time, not from the `inputValue` closure: onChange fires
		// before setInputValue lands, so the store still holds the pre-edit text -
		// which is exactly what "was the composer empty?" needs to test.
		getPreviousValue: getAiValueAtCallTime,
		keystrokeResizeScheduledRef,
		setInputValue,
		setSlashCommandOpen,
		setSelectedSlashCommandIndex,
		setAtMentionOpen,
		setAtMentionFilter,
		setAtMentionStartIndex,
		setSelectedAtMentionIndex,
		setAtMentionCategory,
	});

	// The composer microphone. With the A Cappella Encore Feature on it opens a
	// voice session bound to this tab; with it off it is the Web Speech
	// dictation this button has always been, unchanged. See `useComposerVoice`.
	// Disabled in terminal mode (the button only renders in AI mode anyway).
	const voice = useComposerVoice({
		session,
		currentValue: inputValue,
		onTranscriptionChange: setInputValue,
		focusRef: inputRef,
		disabled: isTerminalMode,
	});
	// The Web Speech toggle's identity changes on every keystroke (it closes over
	// the live draft value), so wrap it in a stable callback. This keeps the
	// memoized ToolbarControls from re-rendering on each keystroke - it only
	// re-renders when isListening actually flips.
	const voiceToggleRef = useRef(voice.toggle);
	voiceToggleRef.current = voice.toggle;
	const handleToggleVoiceInput = useCallback(() => voiceToggleRef.current(), []);

	// Dictation types into the draft through `setInputValue`, the same setter a
	// restored draft and the Web Speech path use, and never through the
	// textarea's onChange: that handler is where the `!` gesture, the slash
	// popover and the mention picker live, and none of them may fire for words
	// nobody typed. Dictated text therefore never changes the command mode.
	const setInputValueRef = useRef(setInputValue);
	setInputValueRef.current = setInputValue;
	const dictationTarget = useMemo(
		() =>
			controlledTextDictationTarget({
				getElement: () => inputRef.current,
				setValue: (value) => setInputValueRef.current(value),
			}),
		[inputRef]
	);

	const voiceBinding = useMemo<ChatComposerVoice>(
		() => ({
			supported: voice.voiceSupported,
			listening: voice.isListening,
			onToggle: handleToggleVoiceInput,
			handledElsewhere: voice.usesACappella,
		}),
		[voice.voiceSupported, voice.isListening, handleToggleVoiceInput, voice.usesACappella]
	);

	const phoneHandleBusy = studio
		? !isShellInput &&
			!isAiCommandDraft &&
			(activeTab?.state === 'busy' || (!!autoRunState?.isRunning && !tabReadOnlyMode))
		: hasAnyThinkingForPhone || !!autoRunState?.isRunning;
	// Chips are an AI draft, like staged images (which read empty in terminal mode).
	const phoneHandleHasDraft =
		inputValue.trim().length > 0 ||
		stagedImages.length > 0 ||
		(!isTerminalMode && stagedDesignPicks.length > 0);

	// Studio: while the active tab works, Stop sits in the composer corner. With
	// nothing to send it takes the Send slot; once there is a draft (or staged
	// images), Send returns beside it, so typing ahead never stops the agent.
	const sendStop = studio && !isTerminalMode && activeTab?.state === 'busy';
	const sendVisible = !sendStop || phoneHandleHasDraft;
	// Provider commands and prompt macros queue like ordinary messages. Only
	// commands handled before dispatch should keep the immediate Send action.
	const busyDraft = sendStop && commandMode === 'off';
	const slash = busyDraft && inputValue.trimStart().startsWith('/') ? inputValue.trim() : '';
	const workbench =
		slash && encoreFeatures.ompWorkbench ? resolveWorkbenchCommand(slash, session) : null;
	const warmCompact = useOmpWorkbenchStore(
		(s) =>
			workbench === '/compact' &&
			!!selectOmpRuntimeForTab(s.sessions, session.id, activeTab?.id)?.warm
	);
	const immediate =
		(slash && parseMaestroBuiltinCommand(slash, session.toolType)) ||
		(workbench === '/compact' ? warmCompact : workbench);
	const queueMessage = busyDraft && !immediate;
	const sendTitle = isShellInput
		? 'Run command (Enter)'
		: isAiCommandDraft
			? 'Generate command'
			: queueMessage
				? 'Queue a message'
				: 'Send message';

	const sendMenu = useAiSendMenu(theme, isTerminalMode, processInput);

	// Keep stable memoized Crew Squad Draft extras so typing in the composer
	// NEVER triggers ToolbarControls re-renders (preserves InputArea render budget).
	// The selected squad's directive is attached seamlessly at send time in useInputProcessing.
	// Key workspace resolution strictly to the session's current directory path so changing
	// working directory never reuses a cached Crew task's workspace hash from an old checkout.
	const crewEnabled = useSettingsStore((s) => s.encoreFeatures.crew === true);
	const composerWorkspacePath = session.cwd || session.projectRoot || null;
	const composerWorkspaceScopeKey = `${session.id}::${composerWorkspacePath ?? ''}`;
	const composerSessionIsRemote = isSessionRemote(session);
	const { hash: resolvedComposerWorkspaceHash } = useResolvedCrewWorkspaceHash({
		path: composerWorkspacePath,
		isRemote: composerSessionIsRemote,
		enabled: crewEnabled && !isTerminalMode,
	});
	const composerWorkspaceHash = resolvedComposerWorkspaceHash ?? null;

	// Invalidate any stale or in-flight composer squad draft when the session or workspace changes.
	const prevComposerScopeRef = useRef<string>(composerWorkspaceScopeKey);
	useEffect(() => {
		if (prevComposerScopeRef.current === composerWorkspaceScopeKey) return;
		prevComposerScopeRef.current = composerWorkspaceScopeKey;
		if (crewEnabled) {
			useCrewStore.getState().clearActiveDraft();
		}
	}, [crewEnabled, composerWorkspaceScopeKey]);

	const crewToolbarExtra = useMemo(
		() =>
			crewEnabled && !isTerminalMode ? (
				<CrewSquadDraftPicker
					theme={theme}
					surface="toolbar"
					workspaceHash={composerWorkspaceHash}
					workspacePath={composerWorkspacePath}
					isRemote={composerSessionIsRemote}
					workspaceScopeKey={composerWorkspaceScopeKey}
				/>
			) : undefined,
		[
			crewEnabled,
			isTerminalMode,
			theme,
			composerWorkspaceHash,
			composerWorkspacePath,
			composerSessionIsRemote,
			composerWorkspaceScopeKey,
		]
	);

	const crewSheetExtra = useMemo(
		() =>
			crewEnabled && !isTerminalMode ? (
				<CrewSquadDraftPicker
					theme={theme}
					surface="phone-sheet"
					workspaceHash={composerWorkspaceHash}
					workspacePath={composerWorkspacePath}
					isRemote={composerSessionIsRemote}
					workspaceScopeKey={composerWorkspaceScopeKey}
				/>
			) : undefined,
		[
			crewEnabled,
			isTerminalMode,
			theme,
			composerWorkspaceHash,
			composerWorkspacePath,
			composerSessionIsRemote,
			composerWorkspaceScopeKey,
		]
	);

	// The AI-only toolbar fields. The toolbar is memoized field by field, so this
	// bag's identity does not matter, only that each field is stable.
	const toolbarProps: ChatComposerToolbarProps = {
		isTerminalMode,
		terminalCwd: isTerminalMode ? formatTerminalCwd(session) : undefined,
		// The active tab's provider, so the permission pill reads in its words.
		agentId: composerProvider.agent.toolType,
		session,
		hasStandardCapability,
		permissionMode: toolbarBinding.permissionMode,
		onPermissionModeChange: toolbarBinding.onPermissionModeChange,
		onThinkingModeChange: toolbarBinding.onThinkingModeChange,
		tabSaveToHistory,
		onToggleTabSaveToHistory,
		tabShowThinking,
		onToggleTabShowThinking,
		currentModel,
		runOn: modelChoices.runOn,
		modelSources: modelChoices.modelSources,
		autoModelTitle: modelChoices.autoModelTitle,
		currentEffort,
		lastReportedModel: activeTab?.lastReportedModel,
		cliDefaultModel,
		cliDefaultEffort,
		availableModels: modelChoices.modelOptions,
		daybreak,
		onDaybreakChange,
		availableEfforts,
		loadingModelOptions,
		onModelChange,
		onEffortChange,
		onRefreshModels,
		refreshingModels,
		modelMenuOpen,
		setModelMenuOpen,
		modelMenuRef,
		effortMenuOpen,
		setEffortMenuOpen,
		effortMenuRef,
	};

	// Stable callback for AgentTaskListBar so keystrokes never bust its memo.
	const handleSteerTodoEdits = useCallback(
		(note: string) => {
			const current = useComposerInputStore.getState().aiValue.trim();
			setInputValue(current ? `${current}\n\n${note}` : note);
			inputRef.current?.focus();
		},
		[setInputValue, inputRef]
	);

	// Show summarization progress overlay when active for this tab
	if (isSummarizing && session.inputMode === 'ai' && onCancelSummarize) {
		return (
			<SummarizeProgressOverlay
				theme={theme}
				progress={summarizeProgress || null}
				result={summarizeResult || null}
				onCancel={onCancelSummarize}
				startTime={summarizeStartTime}
			/>
		);
	}

	// Show merge progress overlay when active for this tab
	if (isMerging && session.inputMode === 'ai' && onCancelMerge) {
		return (
			<MergeProgressOverlay
				theme={theme}
				progress={mergeProgress || null}
				result={mergeResult || null}
				sourceName={mergeSourceName}
				targetName={mergeTargetName}
				onCancel={onCancelMerge}
				startTime={mergeStartTime}
			/>
		);
	}

	// Show WizardInputPanel when wizard is active AND in AI mode (wizardState is per-tab)
	// When in terminal mode, show the normal terminal input even if wizard is active
	if (wizardState?.isActive && onExitWizard && session.inputMode === 'ai') {
		return (
			<Suspense fallback={null}>
				<InlineWizardInputPanelHost
					session={session}
					theme={theme}
					inputValue={inputValue}
					setInputValue={setInputValue}
					inputRef={inputRef}
					handleInputKeyDown={handleInputKeyDown}
					handlePaste={handlePaste}
					processInput={processInput}
					stagedImages={stagedImages}
					setStagedImages={setStagedImages}
					onOpenPromptComposer={onOpenPromptComposer}
					toggleInputMode={toggleInputMode}
					confidence={wizardState.confidence}
					canAttachImages={canAttachImages}
					isInitializing={wizardState.isInitializing ?? false}
					isBusy={wizardState.isWaiting || activeTab?.state === 'busy'}
					onExitWizard={onExitWizard}
					onStopTurn={onStopWizardTurn}
					enterToSend={enterToSend}
					setEnterToSend={setEnterToSend}
					onInputFocus={onInputFocus}
					onInputBlur={onInputBlur}
					showFlashNotification={showFlashNotification}
					setLightboxImage={setLightboxImage}
					showThinking={wizardShowThinking}
					onToggleShowThinking={onToggleWizardShowThinking}
					designPicks={stagedDesignPicks}
					onDesignPickNoteChange={handleDesignPickNoteChange}
					onRemoveDesignPick={handleRemoveDesignPick}
				/>
			</Suspense>
		);
	}

	const isFresh =
		studio &&
		!phone &&
		session.inputMode === 'ai' &&
		!!activeTab &&
		!tabHasTranscript(activeTab) &&
		!session.executionQueue?.length &&
		!session.deferredContent?.tabIds.includes(activeTab.id);

	return (
		<>
			<ChatComposerFrame
				theme={theme}
				capabilities={composerCapabilities}
				fold={composerFold}
				isBusy={phoneHandleBusy}
				hasDraft={phoneHandleHasDraft}
				warningBorder={showQueueingBorder}
				sendStop={sendStop}
				queueMessage={queueMessage}
				onInterrupt={
					sendStop ? () => void interruptTurnFromUI(session.id, activeTab.id) : handleInterrupt
				}
				sendVisible={sendVisible}
				// MainPanelContent registers the toast avoid zone around all of InputArea.
				avoidToasts={false}
				raised
				aboveComposer={
					<>
						{session.inputMode === 'ai' && (
							<InputAreaThinkingStrip
								theme={theme}
								sessionId={session.id}
								activeTabId={session.activeTabId}
								sourceTabId={activeTab?.id ?? getActiveTab(session)?.id}
								studio={studio}
								phone={phone}
								sendStop={sendStop}
								namedSessions={namedSessions}
								onSessionClick={onSessionClick}
								autoRunState={autoRunState}
								onStopAutoRun={onStopAutoRun}
								onInterrupt={handleInterrupt}
							/>
						)}

						{/* ExecutionQueueIndicator - show when items are queued in AI mode */}
						{session.inputMode === 'ai' && onOpenQueueBrowser && (
							<ExecutionQueueIndicator
								session={queueStripSession}
								theme={theme}
								onClick={onOpenQueueBrowser}
								onSwitchTab={onSessionClick}
							/>
						)}

						{/* AgentTaskListBar - the agent's current checklist, pinned above the
					    composer so it doesn't scroll away with the conversation. */}
						{session.inputMode === 'ai' && (
							<AgentTaskListBar
								theme={theme}
								logs={activeTab?.logs}
								tabKey={`${session.id}:${activeTab?.id ?? 'default'}`}
								onSteerTodoEdits={handleSteerTodoEdits}
							/>
						)}

						{studio && session.inputMode === 'ai' && (
							<>
								{failureNotice}
								<StudioRequestDock theme={theme} session={session} tabId={activeTab?.id} />
							</>
						)}

						{/* Mid-thread CLI handoff notice - docked cleanly above the composer until sent or cleared. */}
						{session.inputMode === 'ai' &&
							activeTab?.pendingProviderHandoff?.toProvider === session.toolType && (
								<div className="flex items-center">
									<div
										data-studio-handoff-strip
										className="inline-flex items-center gap-2 text-xs px-3 py-1 rounded-t-lg border border-b-0 ml-5 -mb-px relative z-[1]"
										style={{
											borderColor: theme.colors.border,
											backgroundColor: theme.colors.bgSidebar,
											color: theme.colors.textDim,
										}}
									>
										<Sparkles className="w-3 h-3 shrink-0" style={{ color: theme.colors.accent }} />
										<span>
											Continuing in{' '}
											<strong style={{ color: theme.colors.textMain }}>
												{getAgentDisplayName(session.toolType)}
											</strong>{' '}
											with prior thread context
										</span>
										<button
											type="button"
											data-studio-handoff-clear
											onClick={() =>
												updateAiTab(session.id, activeTab.id, (t) => ({
													...t,
													pendingProviderHandoff: undefined,
												}))
											}
											title="Start fresh without prior thread context"
											aria-label="Clear pending CLI handoff context"
											className="p-0.5 rounded transition-colors"
											style={{ color: theme.colors.textDim }}
										>
											<X className="w-3 h-3" />
										</button>
									</div>
								</div>
							)}
					</>
				}
				overlays={
					<>
						<SlashCommandPopover
							isOpen={slashCommandOpen}
							commands={filteredSlashCommands}
							inputValueLower={inputValueLower}
							selectedIndex={safeSelectedIndex}
							itemRefs={slashCommandItemRefs}
							theme={theme}
							setInputValue={setInputValue}
							setSlashCommandOpen={setSlashCommandOpen}
							setSelectedSlashCommandIndex={setSelectedSlashCommandIndex}
							inputRef={inputRef}
						/>

						<CommandHistoryPopover
							isOpen={commandHistoryOpen}
							isTerminalMode={isTerminalMode}
							filter={commandHistoryFilter}
							selectedIndex={commandHistorySelectedIndex}
							filteredHistory={filteredCommandHistory}
							theme={theme}
							setFilter={setCommandHistoryFilter}
							setOpen={setCommandHistoryOpen}
							setSelectedIndex={setCommandHistorySelectedIndex}
							setInputValue={setInputValue}
							inputRef={inputRef}
						/>

						<TabCompletionPopover
							isOpen={tabCompletionOpen}
							isShellInput={isShellInput}
							isGitRepo={session.isGitRepo}
							suggestions={tabCompletionSuggestions}
							selectedIndex={selectedTabCompletionIndex}
							filter={tabCompletionFilter}
							itemRefs={tabCompletionItemRefs}
							theme={theme}
							setInputValue={setInputValue}
							setOpen={setTabCompletionOpen}
							setFilter={setTabCompletionFilter}
							setSelectedIndex={setSelectedTabCompletionIndex}
							inputRef={inputRef}
						/>

						<AtMentionPopover
							isOpen={atMentionOpen}
							isTerminalMode={isTerminalMode}
							items={atMentionItems}
							counts={atMentionCounts}
							category={atMentionCategory}
							setCategory={setAtMentionCategory}
							selectedIndex={selectedAtMentionIndex}
							filter={atMentionFilter}
							startIndex={atMentionStartIndex}
							inputValue={inputValue}
							itemRefs={atMentionItemRefs}
							theme={theme}
							setInputValue={setInputValue}
							setOpen={setAtMentionOpen}
							setFilter={setAtMentionFilter}
							setStartIndex={setAtMentionStartIndex}
							setSelectedIndex={setSelectedAtMentionIndex}
							inputRef={inputRef}
						/>
					</>
				}
				inputHeader={
					<>
						{(isShellCommandDraft || isAiCommandDraft) && (
							<CommandModeBar
								theme={theme}
								mode={isAiCommandDraft ? 'ai' : 'shell'}
								cwd={resolveCommandCwd(session)}
								isGitRepo={session.isGitRepo}
								model={aiCommandModel}
								effort={aiCommandEffort}
							/>
						)}

						{mentionRouting && (
							<MentionRoutingBar
								theme={theme}
								routing={mentionRouting.routing}
								inferredRouting={mentionRouting.inferredRouting}
								explicit={mentionRouting.explicit}
								agentNames={mentionRouting.agentNames}
								onRoutingChange={setMentionRoutingOverride}
							/>
						)}

						{sideQuestionEntry && (
							<SideQuestionCard
								theme={theme}
								entry={sideQuestionEntry}
								onDismiss={() => dismissSideQuestion(session.id, sideQuestionEntry.tabId)}
							/>
						)}

						{isAiCommandDraft && aiCommandEntry && (
							<AiCommandProposal
								theme={theme}
								entry={aiCommandEntry}
								onAccept={() => acceptAiCommand(session, aiCommandEntry)}
								onDismiss={() => {
									// Hand the request back so the user can refine it, and put the
									// caret where they can: declining is nearly always "that is not
									// what I meant", not "never mind".
									setInputValue(dismissAiCommand(aiCommandEntry));
									inputRef.current?.focus();
								}}
								onChoose={(choice) =>
									setAiCommandChoice(aiCommandKey(session.id, aiCommandEntry.tabId), choice)
								}
							/>
						)}
					</>
				}
				textarea={
					<InputTextarea
						agentId={session.id}
						agentName={session.name}
						toolType={composerProvider.agent.toolType}
						theme={theme}
						isTerminalMode={isTerminalMode}
						isCommandModeDraft={isShellCommandDraft}
						isAiCommandDraft={isAiCommandDraft}
						awaitingAiCommand={!!aiCommandEntry}
						inputValue={inputValue}
						spellCheckEnabled={spellCheckEnabled}
						inputRef={inputRef}
						onInputFocus={onInputFocus}
						onInputBlur={onInputBlur}
						onChange={handleTextChange}
						handleInputKeyDown={handleComposerKeyDown}
						handlePaste={handlePaste}
						handleDrop={handleDrop}
					/>
				}
				// Context Warning Sash - AI mode only, appears below input when context usage is high
				belowInput={
					session.inputMode === 'ai' &&
					contextWarningsEnabled &&
					onSummarizeAndContinue && (
						<LiveContextWarningSash
							session={session}
							activeTab={activeTab ?? null}
							fallbackContextUsage={contextUsage}
							theme={theme}
							yellowThreshold={contextWarningYellowThreshold}
							redThreshold={contextWarningRedThreshold}
							enabled={contextWarningsEnabled}
							onSummarizeClick={onSummarizeAndContinue}
							tabId={session.activeTabId}
						/>
					)
				}
				stagedImages={stagedImages}
				stagedImagesVisible={session.inputMode === 'ai'}
				belowStagedImages={
					<DesignPickChips
						isVisible={session.inputMode === 'ai'}
						picks={stagedDesignPicks}
						theme={theme}
						onNoteChange={handleDesignPickNoteChange}
						onRemove={handleRemoveDesignPick}
					/>
				}
				setStagedImages={setStagedImages}
				draftValue={inputValue}
				onDraftChange={setInputValue}
				setLightboxImage={setLightboxImage}
				openAnnotator={openAnnotator}
				enterToSend={enterToSend}
				setEnterToSend={setEnterToSend}
				voice={voiceBinding}
				dictationTarget={isTerminalMode ? undefined : dictationTarget}
				onUploadFiles={onUploadFiles}
				// The prompt composer is an AI-mode affordance; terminal mode offers none.
				onOpenPromptComposer={session.inputMode === 'ai' ? onOpenPromptComposer : undefined}
				shortcuts={shortcuts}
				showFlashNotification={showFlashNotification}
				toolbarProps={toolbarProps}
				toolbarExtras={crewToolbarExtra}
				sheetExtras={crewSheetExtra}
				onSend={processInput}
				sendTitle={sendTitle}
				sendMenu={sendMenu}
				// Only when A Cappella owns the microphone. With it off, the button stays
				// the Web Speech dictation one in the toolbar row, which is touch-only -
				// so there is never a second microphone on screen.
				sendColumnExtras={
					!isTerminalMode && voice.usesACappella ? (
						<ComposerVoiceSessionButton
							theme={theme}
							active={voice.isListening}
							onToggle={handleToggleVoiceInput}
							label={TAB_VOICE_LABEL}
							activeLabel={TAB_VOICE_ACTIVE_LABEL}
							testId="composer-voice-button"
						/>
					) : undefined
				}
			/>
			{isFresh && <StudioStart sessionId={session.id} onReview={onReviewChanges} />}
		</>
	);
});
