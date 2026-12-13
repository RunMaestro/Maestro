import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { useComposerVimMode } from '../../hooks/input/useComposerVimMode';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import {
	useComposerInputStore,
	selectAiComposerValue,
	selectAiCommandMode,
	selectTerminalComposerValue,
} from '../../stores/composerInputStore';
import { ThinkingStatusPill } from '../ThinkingStatusPill';
import { ConcertoCreationPipeline } from '../ConcertoCreationPipeline';
import { CrossAgentResponseIndicator } from '../CrossAgentResponseIndicator';
import { getActiveTab } from '../../utils/tabHelpers';
import { MergeProgressOverlay } from '../MergeProgressOverlay';
import { ExecutionQueueIndicator } from '../ExecutionQueueIndicator';
import { AgentTaskListBar } from '../AgentTaskListBar';
import { ContextWarningSash } from '../ContextWarningSash';
import { SummarizeProgressOverlay } from '../SummarizeProgressOverlay';
import { WizardInputPanel } from '../InlineWizard';
import type { WizardInputPanelProps } from '../InlineWizard/WizardInputPanel';
import { useInlineWizardContext } from '../../contexts/InlineWizardContext';
import { useImageAnnotatorStore } from '../ImageAnnotator/imageAnnotatorStore';
import { useAgentCapabilities } from '../../hooks/agent/useAgentCapabilities';
import { useScrollIntoView } from '../../hooks/ui/useScrollIntoView';
import { useVoiceInput } from '../../hooks/utils/useVoiceInput';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { useThinkingItems } from '../../hooks/session/useThinkingItems';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { filterSlashCommands } from '../../utils/search';
import { InputTextarea } from './components/InputTextarea';
import { useAiTabToolbarBinding } from './hooks/useAiTabToolbarBinding';
import { formatTerminalCwd } from './utils/terminalPath';
import {
	ChatComposerFrame,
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
import { acceptAiCommand, dismissAiCommand } from '../../services/aiCommand';
import { codifyTurnSettings } from '../../utils/providerTabSessions';
import { hasStandardApprovalChannel, getAgentDisplayName } from '../../../shared/agentMetadata';
import { parseMaestroBuiltinCommand } from '../../../shared/maestroBuiltinCommands';
import { resolveWorkbenchCommand } from '../../slashCommands';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { updateAiTab } from '../../stores/sessionStore';
import { Sparkles, X } from 'lucide-react';
import { removeStagedDesignPick, setStagedDesignPickNote } from '../../services/stagedDesignPicks';
import type { StagedDesignPick } from '../../types';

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
	const { getStateForTab, setCrewCompatible } = useInlineWizardContext();
	const tabId = props.session.activeTabId;
	const crewCompatible = tabId ? Boolean(getStateForTab(tabId)?.crewCompatible) : false;
	const handleToggleCrewCompatible = useCallback(() => {
		setCrewCompatible(!crewCompatible, tabId);
	}, [crewCompatible, setCrewCompatible, tabId]);

	return (
		<WizardInputPanel
			{...props}
			crewCompatible={crewCompatible}
			onToggleCrewCompatible={handleToggleCrewCompatible}
		/>
	);
}

/** One shared "no chips", so a tab without any never hands the strip a fresh []. */
const EMPTY_DESIGN_PICKS: StagedDesignPick[] = [];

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
		onUploadFiles,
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
		tabReadOnlyMode = false,
		tabSaveToHistory = false,
		onToggleTabSaveToHistory,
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
		availableModels = NO_OPTIONS,
		availableEfforts = NO_OPTIONS,
		loadingModelOptions,
		onModelChange,
		onEffortChange,
		onRefreshModels,
		refreshingModels,
	} = props;

	// Self-source thinking items with a narrow store equality so App/MainPanel
	// are not re-rendered on every streaming log flush.
	const ownsSession = useWindowContextOptional()?.ownsSession;
	const thinkingItems = useThinkingItems(ownsSession);
	// Studio shows the active tab's own progress inline in the transcript
	// (StudioWorkingLine), so the busy pill above the composer keeps only work
	// elsewhere: other tabs, other agents. On phone layouts ComposerSendColumn
	// is omitted and Stop lives in the thinking pill, so keep the active tab's
	// thinking item there.
	const studio = useSettingsStore(selectStudioEnabled);
	const phone = usePhoneLayout();
	const pillItems = useMemo(
		() =>
			studio && !phone
				? thinkingItems.filter(
						(item) =>
							item.session.id !== session.id ||
							(item.tab !== null && item.tab.id !== session.activeTabId)
					)
				: thinkingItems,
		[studio, phone, thinkingItems, session.id, session.activeTabId]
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

	// Get agent capabilities for conditional feature rendering
	const { hasCapability } = useAgentCapabilities(session.toolType);
	const hasStandardCapability =
		hasCapability('supportsStandardPermissionMode') &&
		hasStandardApprovalChannel({
			toolType: session.toolType,
			harnessControlMode: session.harnessControlMode,
			codexTransport: session.codexTransport,
			opencodeServer: encoreFeatures.opencodeServer === true,
			sshEnabled: session.sessionSshRemoteConfig?.enabled === true,
			hasImages: stagedImages.length > 0,
		});

	// PERF: Memoize activeTab lookup to avoid O(n) search on every render
	const activeTab = useMemo(
		() => session.aiTabs?.find((tab) => tab.id === session.activeTabId),
		[session.aiTabs, session.activeTabId]
	);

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
				supportsThinking,
			}),
		[session.inputMode, commandMode, isResumingSession, hasCapability, supportsThinking]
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
	const aiCommandModel = aiCommandEntry ? aiCommandEntry.model : turnModel;
	const aiCommandEffort = aiCommandEntry ? aiCommandEntry.effort : turnEffort;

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

	// Voice dictation (Web Speech API). Interim results live-update the draft via
	// setInputValue; the final transcript is appended to the value captured when
	// listening began. Disabled in terminal mode (the button only renders in AI
	// mode anyway). The hook is a no-op where the Web Speech API is unavailable.
	const voice = useVoiceInput({
		currentValue: inputValue,
		onTranscriptionChange: setInputValue,
		focusRef: inputRef,
		disabled: isTerminalMode,
	});
	// toggleVoiceInput's identity changes on every keystroke (it closes over the
	// live draft value), so wrap it in a stable callback. This keeps the memoized
	// ToolbarControls from re-rendering on each keystroke - it only re-renders
	// when isListening actually flips.
	const voiceToggleRef = useRef(voice.toggleVoiceInput);
	voiceToggleRef.current = voice.toggleVoiceInput;
	const handleToggleVoiceInput = useCallback(() => voiceToggleRef.current(), []);

	const voiceBinding = useMemo<ChatComposerVoice>(
		() => ({
			supported: voice.voiceSupported,
			listening: voice.isListening,
			onToggle: handleToggleVoiceInput,
		}),
		[voice.voiceSupported, voice.isListening, handleToggleVoiceInput]
	);

	const phoneHandleBusy = studio
		? !isShellInput &&
			!isAiCommandDraft &&
			(activeTab?.state === 'busy' || (!!autoRunState?.isRunning && !tabReadOnlyMode))
		: thinkingItems.length > 0 || !!autoRunState?.isRunning;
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
		agentId: session.toolType,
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
		currentEffort,
		lastReportedModel: activeTab?.lastReportedModel,
		availableModels,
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
		);
	}

	return (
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
					{/* CrossAgentResponseIndicator - "N agents responding…" while consulted
					    agents stream replies into this tab. Only meaningful in AI mode. */}
					{session.inputMode === 'ai' && (
						<CrossAgentResponseIndicator
							theme={theme}
							sourceSessionId={session.id}
							sourceTabId={getActiveTab(session)?.id}
							onSessionClick={onSessionClick}
							// An unrelated running turn does not cover a mention-only consult.
							onInterrupt={
								studio
									? sendStop || !activeTab
										? undefined
										: () => void interruptTurnFromUI(session.id, activeTab.id)
									: thinkingItems.length > 0 || autoRunState?.isRunning
										? undefined
										: handleInterrupt
							}
						/>
					)}

					{/* Concerto creation tracks stay separate from the ordinary agent status. */}
					{session.inputMode === 'ai' && thinkingItems.length > 0 && (
						<ConcertoCreationPipeline
							thinkingItems={thinkingItems}
							theme={theme}
							activeSessionId={session.id}
							activeTabId={session.activeTabId}
						/>
					)}

					{/* ThinkingStatusPill - AI mode only. It renders nothing when no work is running: it also
					    watches Auto Runs on OTHER agents, which only it subscribes to. */}
					{session.inputMode === 'ai' && (
						<ThinkingStatusPill
							thinkingItems={pillItems}
							theme={theme}
							onSessionClick={onSessionClick}
							namedSessions={namedSessions}
							autoRunState={autoRunState}
							activeSessionId={session.id}
							activeTabId={session.activeTabId}
							onStopAutoRun={onStopAutoRun}
							onInterrupt={handleInterrupt}
						/>
					)}

					{/* ExecutionQueueIndicator - show when items are queued in AI mode */}
					{session.inputMode === 'ai' && onOpenQueueBrowser && (
						<ExecutionQueueIndicator
							session={session}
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
							onSteerTodoEdits={(note) => {
								setInputValue(inputValue.trim() ? `${inputValue.trim()}\n\n${note}` : note);
								inputRef.current?.focus();
							}}
						/>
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
					toolType={session.toolType}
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
					<ContextWarningSash
						theme={theme}
						contextUsage={contextUsage}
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
		/>
	);
});
