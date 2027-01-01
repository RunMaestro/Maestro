import React from 'react';

import { FileTabLoadStateView, isFileTabLoadBlocked } from './FileTabLoadStateView';
import { TerminalOutput } from '../TerminalOutput';
import {
	TerminalView,
	createTabStateChangeHandler,
	createTabPidChangeHandler,
	pickTerminalViewSessionSlice,
	type TerminalViewHandle,
	type TerminalViewSessionSlice,
} from '../TerminalView';
import { InputArea } from '../InputArea';
import type { FilePreviewHandle } from '../FilePreview';
import type { WizardConversationViewProps } from '../InlineWizard/WizardConversationView';
import { useWizardCrewToggle } from '../../hooks/wizard/useWizardCrewToggle';
const WizardConversationView = React.lazy(() =>
	import('../InlineWizard/WizardConversationView').then((m) => ({
		default: m.WizardConversationView,
	}))
);
const DocumentGenerationView = React.lazy(() =>
	import('../InlineWizard/DocumentGenerationView').then((m) => ({
		default: m.DocumentGenerationView,
	}))
);
import type { BrowserTabViewHandle } from './BrowserTabView';
const BrowserTabView = React.lazy(() =>
	import('./BrowserTabView').then((m) => ({ default: m.BrowserTabView }))
);
import type { PaneChatActions, PaneFileActions, PaneTabActions } from './TiledLayout';
const TiledLayout = React.lazy(() =>
	import('./TiledLayout').then((m) => ({ default: m.TiledLayout }))
);
import { SketchTabView } from '../SketchBook/SketchTab';
import { PaneDropZones } from './PaneDropZones';
import { PaneDragOverlay } from './PaneDragOverlay';
import {
	findLeafById,
	findLeafByTabRef,
	focusPaneInSession,
	normalizeTabGroups,
	resolveTabRefTitle,
	splitPaneRectsByKind,
} from '../../utils/panelLayout';
import { filePaneAttrs, focusPaneInputWhenReady } from '../../utils/paneFocus';
import { updateSessionWith, useSessionStore } from '../../stores/sessionStore';
import { useMountedBrowserTabs } from '../../hooks/browser/useBrowserTabMounting';
import { useUIStore } from '../../stores/uiStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { setChatRawTextModeFromUser } from '../../services/chatRawTextMode';
import { useSurfaceTypography } from '../../hooks/ui/useSurfaceTypography';
import { useToastAvoidZone } from '../../hooks/ui/useToastAvoidZone';
import { useTabStore } from '../../stores/tabStore';
import { useLayerSnapshot } from '../../contexts/LayerStackContext';
import { outputSearchKeyFor } from '../../utils/outputSearch';
import type { BrowserTab } from '../../../shared/browserPage';
import type { TypedMark } from '../../../shared/typedWords';
import {
	deliverDesignPick,
	designPickTargets,
	queueDesignPick,
} from '../../services/designModePick';
import type {
	Session,
	Theme,
	AITab,
	BatchRunState,
	FilePreviewTab,
	QueuedItem,
	UnifiedTabRef,
	PaneRects,
	ModalSaveOutcome,
	QueuedItemEditPatch,
} from '../../types';
import type { SlashCommand } from './types';
import type { CodexDaybreakControl } from '../../../shared/codexCyberAccess';
import type {
	TabCompletionSuggestion,
	TabCompletionFilter,
} from '../../hooks/input/useTabCompletion';
import type { FileNode } from '../../types/fileTree';
import { quoteIntoAgentComposer } from '../../services/quoteIntoComposer';
import type {
	SummarizeProgress,
	SummarizeResult,
	GroomingProgress,
	MergeResult,
} from '../../types/contextMerge';
import type { ForceSendEligibility, SteerEligibility } from '../../utils/executionQueue';
import type { FileLinkClickOptions } from '../../utils/fileLinks/clickOptions';

/**
 * Bridges per-tab Crew Playbook state from InlineWizardContext into WizardConversationView
 * without subscribing normal terminal renders to inline wizard context updates.
 */
function InlineWizardConversationHost({
	sessionId,
	tabId,
	...props
}: Omit<WizardConversationViewProps, 'crewCompatible' | 'onToggleCrewCompatible'> & {
	sessionId: string;
	tabId?: string;
}) {
	return <WizardConversationView {...props} {...useWizardCrewToggle(sessionId, tabId)} />;
}

// Lazy-loaded: FilePreview is the single aggregation point that pulls mermaid,
// react-syntax-highlighter, and the full react-markdown/remark/rehype stack into
// the bundle. None of it is needed until the user actually opens a file-preview
// tab (never on a fresh launch landing on an AI tab), so we code-split it behind
// first open to cut cold-start cost and idle memory. React.lazy preserves ref
// forwarding through FilePreview's memo()+forwardRef wrapper, so filePreviewRef
// keeps working once the chunk has mounted.
const FilePreview = React.lazy(() =>
	import('../FilePreview').then((m) => ({ default: m.FilePreview }))
);

/**
 * Delay before moving DOM focus into a newly focused tiled pane. Matches the
 * 50ms the rest of the app waits before a post-commit `.focus()` (see
 * FOCUS_AFTER_RENDER_DELAY_MS in useMainKeyboardHandler, and TerminalView's own
 * focus-on-tab-change): the pane has to render and unhide before xterm will
 * accept focus.
 */
const PANE_FOCUS_DELAY_MS = 50;

export interface MainPanelContentProps {
	// Core state (guaranteed by parent guard)
	activeSession: Session;
	activeTab: AITab | null;
	theme: Theme;
	onReviewChanges?: () => void;
	/** Studio: why the thread stopped, docked where the person types, or above the content without one. */
	failureNotice?: React.ReactNode;

	// File preview props (from useFilePreviewHandlers)
	activeFileTabId?: string | null;
	activeFileTab?: FilePreviewTab | null;
	activeBrowserTabId?: string | null;
	memoizedFilePreviewFile: { name: string; path: string; content: string } | null;
	filePreviewCwd: string;
	filePreviewSshRemoteId: string | undefined;
	filePreviewContainerRef: React.RefObject<HTMLDivElement>;
	filePreviewRef: React.RefObject<FilePreviewHandle>;
	handleFilePreviewClose: () => void;
	handleFilePreviewEditModeChange: (editMode: boolean) => void;
	handleFilePreviewSave: (path: string, content: string) => Promise<boolean | void>;
	handleFilePreviewEditContentChange: (content: string) => void;
	handleFilePreviewScrollPositionChange: (scrollTop: number) => void;
	handleFilePreviewSearchQueryChange: (searchQuery: string) => void;
	handleFilePreviewReload: () => void;
	handleBrowserTabUpdate?: (sessionId: string, tabId: string, updates: Partial<BrowserTab>) => void;
	/** Ref to the active (visible) BrowserTabView handle - used to extract the active tab's content. */
	browserViewRef?: React.MutableRefObject<BrowserTabViewHandle | null>;
	/** Per-tab BrowserTabView handle map for ALL mounted browser tabs of the active
	 *  agent. Lifted from MainPanel so the coworking browser responder can reach a
	 *  mounted (possibly hidden) tab's handle without stealing focus. */
	browserViewRefs?: React.MutableRefObject<Map<string, BrowserTabViewHandle>>;

	// Terminal mounting props
	terminalViewRefs: React.MutableRefObject<Map<string, TerminalViewHandle>>;
	mountedTerminalSessionIds: string[];
	mountedTerminalSessionsRef: React.MutableRefObject<Map<string, TerminalViewSessionSlice>>;
	terminalSearchOpen: boolean;
	setTerminalSearchOpen: (open: boolean) => void;
	/** Copy a highlighted terminal selection to the clipboard (right-click menu handler). */
	onTerminalCopySelection?: (text: string) => void;
	/** Send a highlighted terminal selection to another agent (right-click menu handler). */
	onTerminalSendSelectionToAgent?: (tabId: string, text: string) => void;
	/** "Send to Agent" on a file editor selection (opens the Send-to-Agent modal). */
	onFileSendSelectionToAgent?: (text: string, sourceName: string) => void;

	// Layout
	isMobileLandscape: boolean;

	// Context warnings
	activeTabContextUsage?: number;
	contextWarningsEnabled: boolean;
	contextWarningYellowThreshold: number;
	contextWarningRedThreshold: number;

	// Callbacks
	handleInputFocus: () => void;
	handleSessionClick: (sessionId: string, tabId?: string) => void;

	// Auto mode
	isCurrentSessionAutoMode: boolean;
	currentSessionBatchState?: BatchRunState | null;

	// hasCapability function
	hasCapability: (
		cap: keyof import('../../hooks/agent/useAgentCapabilities').AgentCapabilities
	) => boolean;

	// Pass-through props from MainPanelProps
	// (grouped to avoid enumerating every single prop)
	setInputValue: (value: string) => void;
	stagedImages: string[];
	setStagedImages: React.Dispatch<React.SetStateAction<string[]>>;
	setLightboxImage: (
		image: string | null,
		contextImages?: string[],
		source?: 'staged' | 'history'
	) => void;
	commandHistoryOpen: boolean;
	setCommandHistoryOpen: (open: boolean) => void;
	commandHistoryFilter: string;
	setCommandHistoryFilter: (filter: string) => void;
	commandHistorySelectedIndex: number;
	setCommandHistorySelectedIndex: (index: number) => void;
	slashCommandOpen: boolean;
	setSlashCommandOpen: (open: boolean) => void;
	slashCommands: SlashCommand[];
	selectedSlashCommandIndex: number;
	setSelectedSlashCommandIndex: (index: number) => void;
	tabCompletionOpen?: boolean;
	setTabCompletionOpen?: (open: boolean) => void;
	tabCompletionSuggestions?: TabCompletionSuggestion[];
	selectedTabCompletionIndex?: number;
	setSelectedTabCompletionIndex?: (index: number) => void;
	tabCompletionFilter?: TabCompletionFilter;
	setTabCompletionFilter?: (filter: import('../../hooks').TabCompletionFilter) => void;
	atMentionOpen?: boolean;
	setAtMentionOpen?: (open: boolean) => void;
	atMentionFilter?: string;
	setAtMentionFilter?: (filter: string) => void;
	atMentionStartIndex?: number;
	setAtMentionStartIndex?: (index: number) => void;
	atMentionItems?: import('../../hooks/input/useMentionPicker').MentionPickerItem[];
	atMentionCounts?: Record<import('../../hooks/input/useMentionPicker').MentionCategory, number>;
	atMentionCategory?: import('../../hooks/input/useMentionPicker').MentionCategory;
	setAtMentionCategory?: (
		category: import('../../hooks/input/useMentionPicker').MentionCategory
	) => void;
	selectedAtMentionIndex?: number;
	setSelectedAtMentionIndex?: (index: number) => void;
	inputRef: React.RefObject<HTMLTextAreaElement>;
	logsEndRef: React.RefObject<HTMLDivElement>;
	terminalOutputRef: React.RefObject<HTMLDivElement>;
	toggleInputMode: () => void;
	processInput: () => void;
	handleInterrupt: () => void;
	handleInputKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
	handlePaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
	handleDrop: (e: React.DragEvent<HTMLElement>) => void;
	onUploadFiles?: (files: File[]) => void;
	onStopBatchRun?: (sessionId?: string) => void;
	onRemoveQueuedItem?: (itemId: string) => void;
	onTogglePauseQueuedItem?: (itemId: string) => void;
	onMergeQueuedItem?: (itemId: string) => void;
	onEditQueuedItem?: (itemId: string, patch: QueuedItemEditPatch) => Promise<ModalSaveOutcome>;
	onReorderQueuedItem?: (fromIndex: number, toIndex: number, tabId?: string) => void;
	onForceSendQueuedItem?: (itemId: string) => void;
	forcedParallelEnabled?: boolean;
	/**
	 * Force Send eligibility for a queued item: can it be dispatched now, why not
	 * if it can't, and which other tabs are working. Carries the FULL
	 * ForceSendEligibility so the inline card renders the same decision the
	 * Execution Queue modal does instead of re-deriving one from a subset.
	 */
	getForceSendContext?: (item: QueuedItem) => ForceSendEligibility | null;
	getSteerContext?: (item: QueuedItem) => SteerEligibility | null;
	onSteerQueuedItem?: (itemId: string) => void;
	onOpenQueueBrowser?: () => void;
	showFlashNotification?: (message: string) => void;

	// Summarization progress props
	summarizeProgress?: SummarizeProgress | null;
	summarizeResult?: SummarizeResult | null;
	summarizeStartTime?: number;
	isSummarizing?: boolean;
	onCancelSummarize?: () => void;
	onSummarizeAndContinue?: (tabId: string) => void;

	// Merge progress props
	mergeProgress?: GroomingProgress | null;
	mergeResult?: MergeResult | null;
	mergeStartTime?: number;
	isMerging?: boolean;
	mergeSourceName?: string;
	mergeTargetName?: string;
	onCancelMerge?: () => void;

	// Inline wizard exit handler
	onExitWizard?: () => void;
	onStopWizardTurn?: (tabId?: string) => void;

	// Per-kind action handlers for a tiled pane's chevron dropdown (bundled in
	// MainPanel where the same handlers already feed the TabBar). Forwarded to
	// TiledLayout so a hidden tiled tab still exposes its full menu.
	paneTabActions?: PaneTabActions;
	paneFileActions?: PaneFileActions;

	// Props forwarded to child components (from MainPanelProps)
	onDeleteLog?: (logId: string) => number | null | Promise<number | null>;
	onScrollPositionChange?: (scrollTop: number) => void;
	onAtBottomChange?: (isAtBottom: boolean) => void;
	onInputBlur?: () => void;
	onOpenPromptComposer?: () => void;
	onReplayMessage?: (text: string, images?: string[], typed?: TypedMark) => void;
	onForkConversation?: (logId: string) => void;
	onSessionRecover?: (opts: {
		sessionId: string;
		tabId: string;
		lastUserPrompt: string;
		groomContext: boolean;
	}) => void;
	isRecoveringSession?: boolean;
	sessionRecoveryError?: string | null;
	fileTree?: FileNode[];
	onFileClick?: (relativePath: string, options?: FileLinkClickOptions) => void;
	refreshFileTree?: (
		sessionId: string
	) => Promise<import('../../utils/fileExplorer').FileTreeChanges | undefined>;
	onOpenSavedFileInTab?: (file: {
		path: string;
		name: string;
		content: string;
		sshRemoteId?: string;
	}) => void;
	onShowAgentErrorModal?: (error?: import('../../types').AgentError) => void;
	canGoBack?: boolean;
	canGoForward?: boolean;
	onNavigateBack?: () => void;
	onNavigateForward?: () => void;
	backHistory?: { name: string; path: string; scrollTop?: number }[];
	forwardHistory?: { name: string; path: string; scrollTop?: number }[];
	currentHistoryIndex?: number;
	onNavigateToIndex?: (index: number, tabId?: string) => void;
	onOpenFuzzySearch?: () => void;
	onShortcutUsed?: (shortcutId: string) => void;
	ghCliAvailable?: boolean;
	onPublishGist?: () => void;
	hasGist?: boolean;
	onOpenInGraph?: () => void;
	/** Open the currently previewed file in a new Maestro browser tab. */
	onOpenInBrowser?: () => void;
	onPublishMessageGist?: (text: string, messageId?: string) => void;
	onToggleTabReadOnlyMode?: () => void;
	onToggleTabSaveToHistory?: () => void;
	onToggleTabShowThinking?: () => void;
	onToggleTabEnterToSend?: () => void;

	// Wizard callbacks
	onWizardComplete?: () => void;
	onWizardCompleteAndStartAutoRun?: () => void;
	onWizardDocumentSelect?: (index: number) => void;
	onWizardContentChange?: (content: string, docIndex: number) => void;
	onWizardLetsGo?: () => void;
	onWizardRetry?: () => void;
	onWizardClearError?: () => void;
	onToggleWizardShowThinking?: () => void;
	onWizardCancelGeneration?: () => void;

	// Model/Effort quick-change pills
	currentModel?: string;
	currentEffort?: string;
	cliDefaultModel?: string;
	cliDefaultEffort?: string;
	availableModels?: string[];
	daybreak?: CodexDaybreakControl | null;
	onDaybreakChange?: (on: boolean) => void;
	availableEfforts?: string[];
	loadingModelOptions?: boolean;
	onModelChange?: (model: string) => void;
	onEffortChange?: (effort: string) => void;
	onRefreshModels?: () => void;
	refreshingModels?: boolean;
}

export const MainPanelContent = React.memo(function MainPanelContent(props: MainPanelContentProps) {
	const {
		activeSession,
		activeTab,
		theme,
		onReviewChanges,
		failureNotice,
		activeFileTabId,
		activeFileTab,
		activeBrowserTabId,
		memoizedFilePreviewFile,
		filePreviewCwd,
		filePreviewSshRemoteId,
		filePreviewContainerRef,
		filePreviewRef,
		handleFilePreviewClose,
		handleFilePreviewEditModeChange,
		handleFilePreviewSave,
		handleFilePreviewEditContentChange,
		handleFilePreviewScrollPositionChange,
		handleFilePreviewSearchQueryChange,
		handleFilePreviewReload,
		handleBrowserTabUpdate,
		browserViewRef,
		browserViewRefs: browserViewRefsProp,
		terminalViewRefs,
		mountedTerminalSessionIds,
		mountedTerminalSessionsRef,
		terminalSearchOpen,
		setTerminalSearchOpen,
		onTerminalCopySelection,
		onTerminalSendSelectionToAgent,
		onFileSendSelectionToAgent,
		isMobileLandscape,
		activeTabContextUsage,
		contextWarningsEnabled,
		contextWarningYellowThreshold,
		contextWarningRedThreshold,
		handleInputFocus,
		handleSessionClick,
		isCurrentSessionAutoMode,
		currentSessionBatchState,
		hasCapability,
		setInputValue,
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
		tabCompletionOpen,
		setTabCompletionOpen,
		tabCompletionSuggestions,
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
		atMentionItems,
		atMentionCounts,
		atMentionCategory,
		setAtMentionCategory,
		selectedAtMentionIndex,
		setSelectedAtMentionIndex,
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
		showFlashNotification,
		summarizeProgress,
		summarizeResult,
		summarizeStartTime = 0,
		isSummarizing = false,
		onCancelSummarize,
		onSummarizeAndContinue,
		mergeProgress,
		mergeResult,
		mergeStartTime = 0,
		isMerging = false,
		mergeSourceName,
		mergeTargetName,
		onCancelMerge,
		onExitWizard,
		paneTabActions,
		paneFileActions,
		onStopWizardTurn,
		onDeleteLog,
		onScrollPositionChange,
		onAtBottomChange,
		onInputBlur,
		onOpenPromptComposer,
		onReplayMessage,
		onForkConversation,
		onSessionRecover,
		isRecoveringSession,
		sessionRecoveryError,
		fileTree,
		onFileClick,
		refreshFileTree,
		onOpenSavedFileInTab,
		onShowAgentErrorModal,
		canGoBack,
		canGoForward,
		onNavigateBack,
		onNavigateForward,
		backHistory,
		forwardHistory,
		currentHistoryIndex,
		onNavigateToIndex,
		onOpenFuzzySearch,
		onShortcutUsed,
		ghCliAvailable,
		onPublishGist,
		hasGist,
		onOpenInGraph,
		onOpenInBrowser,
		onPublishMessageGist,
		onToggleTabReadOnlyMode,
		onToggleTabSaveToHistory,
		onToggleTabShowThinking,
		onToggleTabEnterToSend,
		onWizardComplete,
		onWizardCompleteAndStartAutoRun,
		onWizardDocumentSelect,
		onWizardContentChange,
		onWizardLetsGo,
		onWizardRetry,
		onWizardClearError,
		onToggleWizardShowThinking,
		onWizardCancelGeneration,
		// Model/Effort quick-change pills
		currentModel,
		currentEffort,
		cliDefaultModel,
		cliDefaultEffort,
		availableModels,
		daybreak,
		onDaybreakChange,
		availableEfforts,
		loadingModelOptions,
		onModelChange,
		onEffortChange,
		onRefreshModels,
		refreshingModels,
	} = props;

	// Chat and terminal each carry their own font and size; an unset value means
	// "inherit the interface setting". Resolved through useSurfaceTypography so
	// these agree with the CSS custom properties the rest of the app reads -
	// xterm paints to a canvas and cannot use a CSS variable.
	const chat = useSurfaceTypography('chat');
	const chatFontFamily = chat.fontFamily;
	// The command terminal can use its own font (issue #1228).
	const terminal = useSurfaceTypography('terminal');
	const terminalFontFamily = terminal.fontFamily;
	const enterToSendAI = useSettingsStore((s) => s.enterToSendAI);
	const chatRawTextMode = useSettingsStore((s) => s.chatRawTextMode);
	const userMessageAlignment = useSettingsStore((s) => s.userMessageAlignment);
	const shortcuts = useSettingsStore((s) => s.shortcuts);
	const maxOutputLines = useSettingsStore((s) => s.maxOutputLines);
	// Self-sourced from uiStore
	const activeFocus = useUIStore((s) => s.activeFocus);
	// Output ("Find") search is scoped per agent+AI-tab. Read this window's slot
	// by its key so the Find bar doesn't follow the user to other agents/tabs.
	const outputSearchKey = outputSearchKeyFor(activeSession.id, activeSession.activeTabId);
	const outputSearchSlot = useUIStore((s) => s.outputSearchByKey?.[outputSearchKey]);
	const outputSearchOpen = outputSearchSlot?.open ?? false;
	const outputSearchQuery = outputSearchSlot?.query ?? '';
	const outputSearchRegex = outputSearchSlot?.regex ?? false;
	const setOutputSearchOpen = React.useCallback(
		(v: boolean | ((prev: boolean) => boolean)) =>
			useUIStore.getState().setOutputSearchOpen(outputSearchKey, v),
		[outputSearchKey]
	);
	const setOutputSearchQuery = React.useCallback(
		(v: string | ((prev: string) => string)) =>
			useUIStore.getState().setOutputSearchQuery(outputSearchKey, v),
		[outputSearchKey]
	);
	const setOutputSearchRegex = React.useCallback(
		(v: boolean | ((prev: boolean) => boolean)) =>
			useUIStore.getState().setOutputSearchRegex(outputSearchKey, v),
		[outputSearchKey]
	);

	// Browser tab keep-alive: which browser tabs stay mounted (including recently
	// used tabs from other agents under the default dynamic 'idle' policy, which
	// unloads inactive tabs after browserTabKeepAliveIdleMinutes of inactivity).
	const allSessions = useSessionStore((s) => s.sessions);
	const mountedBrowserTabs = useMountedBrowserTabs(activeSession, allSessions);
	// The AI tabs a Design Mode pick card can send a pick to (its "To" dropdown).
	const browserDesignTargets = React.useMemo(
		() => designPickTargets(activeSession),
		[activeSession]
	);

	// Self-heal tiled groups when a member tab is closed. Closing a tab removes it
	// from aiTabs/filePreviewTabs/etc. but the per-kind close paths don't touch group
	// layouts, so the pane's leaf is left referencing a now-dead tab (rendering the
	// "no longer available" fallback or an empty webview). normalizeTabGroups prunes
	// the dangling leaf, collapses the split, and dissolves the group if it drops
	// below two panes - the same cleanup it does on restore. It is idempotent by
	// reference (returns the same session when nothing dangles), so this only commits
	// when a group actually needs healing, and never loops. Covers EVERY close path
	// (single, close-all, bulk, pane-menu) in one place instead of patching each.
	// useLayoutEffect (not useEffect) so the prune commits before paint - otherwise
	// the dead pane flashes "no longer available" for one frame before healing.
	React.useLayoutEffect(() => {
		if (!activeSession.tabGroups?.length) return;
		if (normalizeTabGroups(activeSession) === activeSession) return;
		updateSessionWith(activeSession.id, (s) => normalizeTabGroups(s));
	}, [
		activeSession.id,
		activeSession.tabGroups,
		activeSession.aiTabs,
		activeSession.filePreviewTabs,
		activeSession.terminalTabs,
		activeSession.browserTabs,
		activeSession.sketchTabs,
	]);

	// Tab tiling (split panes): when a tab group is active, it takes over the
	// panel and renders its tiled layout instead of the single-view content. This
	// branch is ahead of the file/terminal/browser routing below so the group wins.
	const activeGroup =
		activeSession.activeGroupId != null
			? activeSession.tabGroups?.find((g) => g.id === activeSession.activeGroupId)
			: undefined;
	// The Sketch Book tab the single view shows. A browser tab outranks it (the
	// render precedence is terminal > file > browser > sketch > ai).
	const activeSketchTab = activeSession.activeSketchTabId
		? activeSession.sketchTabs?.find((t) => t.id === activeSession.activeSketchTabId)
		: undefined;
	// Current single-view tab ref (used only when no group is active): a tab drop
	// onto the panel then pairs this tab with the dragged one into a new group. The
	// precedence mirrors the single-view routing below (terminal mode -> terminal;
	// else file, else browser, else the AI tab). Null when nothing tileable is
	// showing (an empty agent) so a drop is a no-op.
	const singleViewRef: UnifiedTabRef | null = React.useMemo(() => {
		if (activeSession.inputMode === 'terminal' && activeSession.activeTerminalTabId) {
			return { type: 'terminal', id: activeSession.activeTerminalTabId };
		}
		if (activeFileTabId) return { type: 'file', id: activeFileTabId };
		if (activeBrowserTabId) return { type: 'browser', id: activeBrowserTabId };
		if (activeSketchTab) return { type: 'sketch', id: activeSketchTab.id };
		if (activeTab) return { type: 'ai', id: activeTab.id };
		return null;
	}, [
		activeSession.inputMode,
		activeSession.activeTerminalTabId,
		activeFileTabId,
		activeBrowserTabId,
		activeSketchTab,
		activeTab,
	]);
	// Title of the single-view tab (the first tab placed into a new group), resolved
	// across all four kinds via the shared resolver so auto-naming a group off a
	// terminal/browser view uses its real title, not a generic "Tabs".
	const singleViewTitle = singleViewRef ? resolveTabRefTitle(activeSession, singleViewRef) : 'Tabs';
	// Transient maximize/zoom (Ctrl+Cmd+Z): id of the pane rendered full-panel.
	const zoomedPaneId = useUIStore((s) => s.zoomedPaneId);
	// When a group is active, input routes to the tab its focused pane references
	// (the focus handlers keep activeTabId in sync). A non-AI focused pane hides
	// the AI input, matching how single-view suppresses it for non-AI tabs.
	const groupFocusedLeaf =
		activeGroup && activeGroup.focusedPaneId
			? findLeafById(activeGroup.layout, activeGroup.focusedPaneId)
			: null;
	const groupFocusedIsNonAi =
		!!groupFocusedLeaf && groupFocusedLeaf.kind === 'leaf' && groupFocusedLeaf.tab.type !== 'ai';
	// The browser tab id of the group's focused pane (if the focused pane is a
	// browser), so only that tiled webview holds Chromium keyboard input.
	const groupFocusedBrowserTabId =
		groupFocusedLeaf && groupFocusedLeaf.kind === 'leaf' && groupFocusedLeaf.tab.type === 'browser'
			? groupFocusedLeaf.tab.id
			: null;
	// Tiling geometry published by TiledLayout: pane content-box rects keyed by
	// `tabRefKey` (e.g. `terminal:<id>` / `browser:<id>`) relative to this panel.
	// The keep-alive terminal/browser overlays below reposition onto these rects
	// so those guests tile without unmount/remount. Empty when no group / no such
	// leaves; TiledLayout clears it on unmount so no stale geometry lingers.
	const [paneRects, setPaneRects] = React.useState<PaneRects>(() => new Map());
	// Split the published rects by kind (bare tab id keys) so each overlay can look
	// its tab up directly. Recomputed only when the map changes.
	const { terminals: terminalPaneRects, browsers: browserPaneRects } = React.useMemo(
		() => splitPaneRectsByKind(paneRects),
		[paneRects]
	);
	// Click-to-focus for tiled terminal/browser panes: their live overlay sits on
	// top of the transparent PaneFrame slot, so a click lands on the overlay (not
	// the frame's own onMouseDown). This routes the click back to the owning leaf
	// so focusedPaneId updates and the focus ring / AI-input suppression follow.
	const focusTiledPaneByTab = React.useCallback(
		(ref: UnifiedTabRef) => {
			if (!activeGroup) return;
			const leaf = findLeafByTabRef(activeGroup.layout, ref);
			if (!leaf || leaf.kind !== 'leaf') return;
			if (activeGroup.focusedPaneId === leaf.id) return;
			const groupId = activeGroup.id;
			const leafId = leaf.id;
			updateSessionWith(activeSession.id, (s) => focusPaneInSession(s, groupId, leafId));
		},
		[activeGroup, activeSession.id]
	);
	// Creating or moving to a tab moves the focus RING (`focusedPaneId`, or just the
	// active-tab ids), but the caret stays wherever it was - so tiling a terminal and
	// typing sent the keystrokes to the previous pane. The commands publish a one-shot
	// `focusRequest` and this consumes it, putting DOM focus inside the tab's real
	// input:
	//   - terminal -> that tab's xterm, by id. `focusActiveTerminal()` is NOT usable
	//     here: a tiled terminal pane never sets `activeTerminalTabId`.
	//   - ai       -> the shared chat textarea, which is already scoped to the
	//     focused pane's tab (focusPaneInSession syncs activeTabId for AI panes).
	//   - browser  -> that tab's address bar, selected.
	//   - file     -> that tab's editor (or the preview container in preview mode).
	// The per-kind routing lives in utils/paneFocus so it stays testable and so the
	// two DOM-resolved kinds (browser overlay, CodeMirror editor) are described in
	// one place rather than inline here.
	//
	// The retry is owned by a REF, not by the effect's cleanup. Consuming the request
	// sets store state this effect subscribes to, so returning the canceller made the
	// effect tear itself down: clear -> deps change -> React runs the cleanup ->
	// cancel() -> the re-run sees a null request and does nothing. The retry was
	// killed a few ms in, always before its first 50ms attempt, so NO pane ever took
	// focus. A ref survives that re-run; a superseded request still cancels the one
	// before it, which is all the cleanup was there for.
	const focusRequest = useUIStore((s) => s.focusRequest);
	const focusRetryRef = React.useRef<(() => void) | null>(null);
	React.useEffect(() => () => focusRetryRef.current?.(), []);
	React.useEffect(() => {
		if (!focusRequest) return;
		// Consume immediately so a stale request can never re-steal focus on a later
		// remount, even if the lookups below bail out.
		useUIStore.getState().clearFocusRequest();
		// Whatever the previous request was still chasing, it is stale now.
		focusRetryRef.current?.();
		focusRetryRef.current = null;
		// A pane request addresses a leaf in the active group; a tab request names the
		// tab outright (a plain "new tab" never belongs to a group).
		let tab: UnifiedTabRef;
		if ('tab' in focusRequest) {
			tab = focusRequest.tab;
		} else {
			if (!activeGroup) return;
			const leaf = findLeafById(activeGroup.layout, focusRequest.leafId);
			if (!leaf || leaf.kind !== 'leaf') return;
			tab = leaf.tab;
		}
		const sessionId = activeSession.id;
		// The pane shortcuts are not gated on activeFocus, so they can fire while the
		// Left Bar or Right Bar owns it. Land it back on 'main' for EVERY pane kind or
		// the arrow keys keep navigating that other region while the caret sits in a
		// pane. Set synchronously - it is plain state, nothing to wait for.
		useUIStore.getState().setActiveFocus('main');
		// Retried rather than fired once: a tab created and tiled in the same commit
		// has not rendered yet, and the file editor (lazy CodeMirror) and browser
		// address bar (keep-alive overlay) can take several frames to exist.
		focusRetryRef.current = focusPaneInputWhenReady(
			tab,
			{
				focusTerminal: (tabId) =>
					terminalViewRefs.current.get(sessionId)?.focusTerminal(tabId) ?? false,
				focusAiInput: () => {
					if (!inputRef.current) return false;
					inputRef.current.focus();
					return true;
				},
			},
			{ intervalMs: PANE_FOCUS_DELAY_MS }
		);
	}, [focusRequest, activeGroup, activeSession.id, terminalViewRefs, inputRef]);
	// Toasts lift above the composer instead of covering it (Right Bar closed).
	const inputAreaAvoidRef = useToastAvoidZone();
	// Per-tab BrowserTabView handles. The single browserViewRef passed from MainPanel must
	// point at the active (visible) tab's handle so resolveBrowserContent reads that webview.
	const fallbackBrowserViewRefs = React.useRef<Map<string, BrowserTabViewHandle>>(new Map());
	const browserViewRefs = browserViewRefsProp ?? fallbackBrowserViewRefs;
	React.useEffect(() => {
		if (!browserViewRef) return;
		const activeId = activeSession.activeBrowserTabId;
		browserViewRef.current =
			activeSession.inputMode === 'ai' && activeId
				? (browserViewRefs.current.get(activeId) ?? null)
				: null;
	}, [
		browserViewRef,
		activeSession.inputMode,
		activeSession.activeBrowserTabId,
		mountedBrowserTabs,
	]);

	// The shared AI input renders exactly once, below whichever content the panel is
	// showing - the single-view routing OR a tiled group. It targets
	// activeSession.activeTabId, which focusPaneInSession keeps synced to a tiled
	// group's focused AI pane, so inside a group it drives that pane's conversation.
	// Hidden: mobile landscape, wizard doc generation, terminal mode (xterm owns
	// input), and when a group's focused pane is a non-AI tab. In single view it also
	// hides while a browser, file or sketch tab owns the panel (those have no AI input); a
	// group ignores those stale single-view ids.
	const shouldShowInputArea =
		!isMobileLandscape &&
		!activeTab?.wizardState?.isGeneratingDocs &&
		!groupFocusedIsNonAi &&
		activeSession.inputMode !== 'terminal' &&
		(!!activeGroup || (!activeBrowserTabId && !activeFileTabId && !activeSketchTab));

	// The same chat handlers the single-view TerminalOutput below gets, bundled for
	// the tiled AI panes so a tiled AI tab is a FULL chat, not a read-only mirror:
	// Force Send / remove / pause / edit / reorder on queued items, delete message,
	// replay, fork, session recovery, error details, file links, and the lightbox.
	// See PaneChatActions for why every one of these is safe to fire from any pane.
	const paneChatActions = React.useMemo<PaneChatActions>(
		() => ({
			onDeleteLog,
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
			onInterrupt: handleInterrupt,
			setLightboxImage,
			setMarkdownEditMode: setChatRawTextModeFromUser,
			onReplayMessage,
			onForkConversation,
			onSessionRecover,
			isRecoveringSession,
			sessionRecoveryError,
			fileTree,
			cwd: activeSession.cwd?.startsWith(activeSession.fullPath)
				? activeSession.cwd.slice(activeSession.fullPath.length + 1)
				: '',
			onFileClick,
			onFileSaved: refreshFileTree ? () => refreshFileTree(activeSession.id) : undefined,
			onShowErrorDetails: onShowAgentErrorModal,
			userMessageAlignment,
			ghCliAvailable,
			onPublishMessageGist,
			onOpenInTab: onOpenSavedFileInTab,
			// Escape inside a pane returns the caret to the shared composer, and
			// "Jump to Bottom" scrolls logsEndRef's parent - both need the app's real
			// refs. Only the FOCUSED pane claims logsEndRef (see TiledAiPane).
			inputRef,
			logsEndRef,
		}),
		[
			onDeleteLog,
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
			handleInterrupt,
			setLightboxImage,
			onReplayMessage,
			onForkConversation,
			onSessionRecover,
			isRecoveringSession,
			sessionRecoveryError,
			fileTree,
			activeSession.cwd,
			activeSession.fullPath,
			activeSession.id,
			onFileClick,
			refreshFileTree,
			onShowAgentErrorModal,
			userMessageAlignment,
			ghCliAvailable,
			onPublishMessageGist,
			onOpenSavedFileInTab,
			inputRef,
			logsEndRef,
		]
	);

	// Memoized narrow session slice for TerminalView so AI streaming updates
	// do not invalidate TerminalView's React.memo or retain full Session trees.
	const activeTerminalSessionSlice = React.useMemo<TerminalViewSessionSlice>(
		() => pickTerminalViewSessionSlice(activeSession),
		[
			activeSession.id,
			activeSession.cwd,
			activeSession.remoteCwd,
			activeSession.shellCwd,
			activeSession.fullPath,
			activeSession.projectRoot,
			activeSession.toolType,
			activeSession.inputMode,
			activeSession.terminalTabs,
			activeSession.activeTerminalTabId,
			activeSession.sshRemoteId,
			activeSession.sessionSshRemoteConfig,
			activeSession.customEnvVars,
		]
	);

	// Cache per-session TerminalView state/pid handlers so mounted TerminalViews
	// receive stable callback references across MainPanelContent re-renders.
	const tabStateHandlersRef = React.useRef<
		Map<string, ReturnType<typeof createTabStateChangeHandler>>
	>(new Map());
	const tabPidHandlersRef = React.useRef<Map<string, ReturnType<typeof createTabPidChangeHandler>>>(
		new Map()
	);
	React.useEffect(() => {
		const live = new Set(mountedTerminalSessionIds);
		for (const id of tabStateHandlersRef.current.keys()) {
			if (!live.has(id)) tabStateHandlersRef.current.delete(id);
		}
		for (const id of tabPidHandlersRef.current.keys()) {
			if (!live.has(id)) tabPidHandlersRef.current.delete(id);
		}
	}, [mountedTerminalSessionIds]);

	const getTabStateChangeHandler = React.useCallback((sid: string) => {
		let fn = tabStateHandlersRef.current.get(sid);
		if (!fn) {
			fn = createTabStateChangeHandler(sid);
			tabStateHandlersRef.current.set(sid, fn);
		}
		return fn;
	}, []);

	const getTabPidChangeHandler = React.useCallback((sid: string) => {
		let fn = tabPidHandlersRef.current.get(sid);
		if (!fn) {
			fn = createTabPidChangeHandler(sid);
			tabPidHandlersRef.current.set(sid, fn);
		}
		return fn;
	}, []);

	// Stabilized callbacks for FilePreview, InputArea, and TerminalView so
	// memoized children avoid unnecessary re-renders during streaming.
	const handleTerminalSearchClose = React.useCallback(
		() => setTerminalSearchOpen(false),
		[setTerminalSearchOpen]
	);
	const handleTerminalPaneMouseDown = React.useCallback(
		(tid: string) => focusTiledPaneByTab({ type: 'terminal', id: tid }),
		[focusTiledPaneByTab]
	);
	const handlePreviewTierChange = React.useCallback(
		(tier: 'rich' | 'fast' | 'giant' | undefined) => {
			if (activeFileTabId) {
				useTabStore.getState().setFileTabPreviewTier(activeFileTabId, tier);
			}
		},
		[activeFileTabId]
	);
	const handleHtmlRenderModeChange = React.useCallback(
		(value: boolean) => {
			if (activeFileTabId) {
				useTabStore.getState().setFileTabHtmlRenderMode(activeFileTabId, value);
			}
		},
		[activeFileTabId]
	);
	const handleQuoteSelection = React.useCallback(
		(text: string) => quoteIntoAgentComposer(activeSession.id, text),
		[activeSession.id]
	);
	const handlePendingScrollToLineConsumed = React.useCallback(() => {
		if (activeFileTabId) {
			useTabStore.getState().clearFileTabPendingScrollToLine(activeFileTabId);
		}
	}, [activeFileTabId]);
	const handlePendingScrollToHeadingConsumed = React.useCallback(() => {
		if (activeFileTabId) {
			useTabStore.getState().clearFileTabPendingScrollToHeading(activeFileTabId);
		}
	}, [activeFileTabId]);
	const handleSetEnterToSend = React.useCallback(
		(value: boolean) => {
			if (onToggleTabEnterToSend) {
				onToggleTabEnterToSend();
			} else {
				useSettingsStore.getState().setEnterToSendAI(value);
			}
		},
		[onToggleTabEnterToSend]
	);
	const handleStopAutoRun = React.useCallback(
		() => onStopBatchRun?.(activeSession.id),
		[onStopBatchRun, activeSession.id]
	);
	const handleSummarizeAndContinueCallback = React.useCallback(() => {
		onSummarizeAndContinue?.(activeSession.activeTabId);
	}, [onSummarizeAndContinue, activeSession.activeTabId]);
	const handleSummarizeAndContinue = onSummarizeAndContinue
		? handleSummarizeAndContinueCallback
		: undefined;
	const handleTerminalFileSavedCallback = React.useCallback(() => {
		void refreshFileTree?.(activeSession.id);
	}, [refreshFileTree, activeSession.id]);
	const handleTerminalFileSaved = refreshFileTree ? handleTerminalFileSavedCallback : undefined;

	const content = (
		/* Content area: Show FilePreview when file tab is active, otherwise show terminal output */
		/* Content wrapper: always-rendered relative container so terminal overlay covers
		     only the content area. Terminal sessions are mounted here regardless of whether
		     file preview, AI output, or terminal is active. */
		<div className="flex-1 min-h-0 overflow-hidden relative flex flex-col">
			{/* Tiling drop-zone overlay: inert (click-through) until a tab drag begins,
			    then hit-tests the panel to tile the dropped tab. Sits above the content
			    (z-30) and below modal layers. Reads/writes only the tiling dataTransfer
			    channel, so it never disturbs tab-bar reorder or multi-window drag-out. */}
			<PaneDropZones
				session={activeSession}
				activeGroup={activeGroup ?? null}
				activeStandaloneRef={singleViewRef}
				activeStandaloneTitle={singleViewTitle}
				theme={theme}
			/>
			{/* Pointer-driven pane REARRANGE highlight (swap/move/pop-out). Separate from
			    PaneDropZones, which handles the native-DnD tab-bar -> panel tiling. */}
			<PaneDragOverlay theme={theme} />
			{/* Tab tiling: an active tab group takes over the panel (ahead of the
			    file/terminal/browser routing). The keep-alive terminal/browser overlays
			    below still mount so their guests survive; they stay hidden while a group
			    is active because no terminal/browser tab is the active single view. */}
			{activeGroup ? (
				<React.Suspense fallback={null}>
					<TiledLayout
						group={activeGroup}
						session={activeSession}
						theme={theme}
						zoomedPaneId={zoomedPaneId}
						onPaneRectsChange={setPaneRects}
						paneTabActions={paneTabActions}
						paneChatActions={paneChatActions}
						paneFileActions={paneFileActions}
					/>
				</React.Suspense>
			) : /* Browser tabs render through the persistent keep-alive overlay block below (not
			    inline) so their <webview> never remounts when switching tabs. Skip rendering
			    inline content when loading a remote file - loading state takes over the area. */
			activeSession.inputMode === 'ai' && activeFileTab && isFileTabLoadBlocked(activeFileTab) ? (
				<FileTabLoadStateView
					tab={activeFileTab}
					theme={theme}
					onRetry={handleFilePreviewReload}
					onClose={handleFilePreviewClose}
				/>
			) : activeSession.inputMode === 'ai' &&
			  activeFileTabId &&
			  activeFileTab &&
			  memoizedFilePreviewFile ? (
				// New file tab system - FilePreview rendered as tab content (no close button, tab handles closing)
				// Note: All props are memoized to prevent unnecessary re-renders that cause image flickering
				<div
					ref={filePreviewContainerRef}
					tabIndex={-1}
					className="flex-1 overflow-hidden outline-none"
					// Same marker the tiled file pane carries, so the focus router can put
					// the caret in THIS tab's editor. A standalone file tab needs it just
					// as much as a tiled one: "new file tab" should land you in the text.
					{...filePaneAttrs(activeFileTabId)}
				>
					<React.Suspense fallback={null}>
						<FilePreview
							ref={filePreviewRef}
							file={memoizedFilePreviewFile}
							onClose={handleFilePreviewClose}
							isTabMode={true}
							theme={theme}
							markdownEditMode={activeFileTab.editMode}
							setMarkdownEditMode={handleFilePreviewEditModeChange}
							onSave={handleFilePreviewSave}
							shortcuts={shortcuts}
							fileTree={fileTree}
							cwd={filePreviewCwd}
							onFileClick={onFileClick}
							// Per-tab navigation history for breadcrumb navigation
							canGoBack={canGoBack}
							canGoForward={canGoForward}
							onNavigateBack={onNavigateBack}
							onNavigateForward={onNavigateForward}
							backHistory={backHistory}
							forwardHistory={forwardHistory}
							currentHistoryIndex={currentHistoryIndex}
							onNavigateToIndex={onNavigateToIndex}
							onOpenFuzzySearch={onOpenFuzzySearch}
							onShortcutUsed={onShortcutUsed}
							ghCliAvailable={ghCliAvailable}
							onPublishGist={onPublishGist}
							hasGist={hasGist}
							onOpenInGraph={onOpenInGraph}
							onOpenInBrowser={onOpenInBrowser}
							sshRemoteId={filePreviewSshRemoteId}
							sessionId={activeSession.id}
							// Pass external edit content for persistence across tab switches
							externalEditContent={activeFileTab.editContent}
							onEditContentChange={handleFilePreviewEditContentChange}
							// Pass scroll position props for persistence across tab switches
							initialScrollTop={activeFileTab.scrollTop}
							onScrollPositionChange={handleFilePreviewScrollPositionChange}
							// Pass search query props for persistence across tab switches
							initialSearchQuery={activeFileTab.searchQuery}
							onSearchQueryChange={handleFilePreviewSearchQueryChange}
							// File change detection
							lastModified={activeFileTab.lastModified}
							onReloadFile={handleFilePreviewReload}
							// Phase 2: per-tab preview tier override.
							previewTierOverride={activeFileTab.previewTierOverride}
							onPreviewTierChange={handlePreviewTierChange}
							// HTML render mode (per-tab, persists across tab switches).
							htmlRenderMode={activeFileTab.htmlRenderMode}
							onHtmlRenderModeChange={handleHtmlRenderModeChange}
							// Transient deep-link scroll target. FilePreview clears this
							// via onPendingScrollToLineConsumed once the editor has
							// jumped, so subsequent re-renders don't re-scroll.
							onSendSelectionToAgent={onFileSendSelectionToAgent}
							onQuoteSelection={handleQuoteSelection}
							// Line review comments go to the agent this file tab belongs to.
							reviewSessionId={activeSession.id}
							pendingScrollToLine={activeFileTab.pendingScrollToLine}
							onPendingScrollToLineConsumed={handlePendingScrollToLineConsumed}
							pendingScrollToHeading={activeFileTab.pendingScrollToHeading}
							onPendingScrollToHeadingConsumed={handlePendingScrollToHeadingConsumed}
						/>
					</React.Suspense>
				</div>
			) : activeSession.inputMode === 'ai' && !activeBrowserTabId && activeSketchTab ? (
				<SketchTabView
					key={activeSketchTab.sketchId}
					sketchId={activeSketchTab.sketchId}
					theme={theme}
				/>
			) : (
				<>
					{/* Logs Area - Show DocumentGenerationView while generating OR when docs exist (waiting for user to click Exit Wizard), WizardConversationView when wizard is active, otherwise show TerminalOutput */}
					{/* Note: wizardState is per-tab (stored on activeTab), not per-session */}
					{/* User clicks "Exit Wizard" button in DocumentGenerationView which calls onWizardComplete to convert tab to normal session */}
					{/* Establish an isolated stacking context (`isolate`) so TerminalOutput's internal overlays
					    (e.g. z-20 "Loading conversation..." scrim) stay under the keep-alive
					    TerminalView (z-1) or BrowserTabView (z-2) overlays beside it. */}
					<div
						className="flex-1 overflow-hidden flex flex-col relative isolate"
						data-tour="main-terminal"
					>
						{activeSession.inputMode === 'ai' &&
						(activeTab?.wizardState?.isGeneratingDocs ||
							(activeTab?.wizardState?.generatedDocuments?.length ?? 0) > 0) ? (
							<React.Suspense fallback={null}>
								<DocumentGenerationView
									key={`wizard-gen-${activeSession.id}-${activeSession.activeTabId}`}
									theme={theme}
									documents={activeTab?.wizardState?.generatedDocuments ?? []}
									currentDocumentIndex={activeTab?.wizardState?.currentDocumentIndex ?? 0}
									isGenerating={activeTab?.wizardState?.isGeneratingDocs ?? false}
									streamingContent={activeTab?.wizardState?.streamingContent}
									onComplete={onWizardComplete || (() => {})}
									onCompleteAndStartAutoRun={onWizardCompleteAndStartAutoRun}
									onDocumentSelect={onWizardDocumentSelect || (() => {})}
									folderPath={
										activeTab?.wizardState?.subfolderPath ??
										activeTab?.wizardState?.autoRunFolderPath
									}
									onContentChange={onWizardContentChange}
									progressMessage={activeTab?.wizardState?.progressMessage}
									currentGeneratingIndex={activeTab?.wizardState?.currentGeneratingIndex}
									totalDocuments={activeTab?.wizardState?.totalDocuments}
									onCancel={onWizardCancelGeneration}
									subfolderName={activeTab?.wizardState?.subfolderName}
									startedAt={activeTab?.wizardState?.docGenerationStartedAt}
								/>
							</React.Suspense>
						) : activeSession.inputMode === 'ai' && activeTab?.wizardState?.isActive ? (
							<React.Suspense fallback={null}>
								<InlineWizardConversationHost
									key={`wizard-${activeSession.id}-${activeSession.activeTabId}`}
									sessionId={activeSession.id}
									tabId={activeSession.activeTabId}
									theme={theme}
									conversationHistory={activeTab.wizardState.conversationHistory}
									isLoading={activeTab.wizardState.isWaiting ?? false}
									agentName={activeSession.name}
									confidence={activeTab.wizardState.confidence}
									ready={activeTab.wizardState.ready}
									onLetsGo={onWizardLetsGo}
									error={activeTab.wizardState.error}
									onRetry={onWizardRetry}
									onClearError={onWizardClearError}
									showThinking={activeTab.wizardState.showWizardThinking ?? false}
									thinkingContent={activeTab.wizardState.thinkingContent ?? ''}
									toolExecutions={activeTab.wizardState.toolExecutions ?? []}
									hasStartedGenerating={
										activeTab.wizardState.isGeneratingDocs ||
										(activeTab.wizardState.generatedDocuments?.length ?? 0) > 0
									}
									setLightboxImage={setLightboxImage}
								/>
							</React.Suspense>
						) : (
							<TerminalOutput
								key={`${activeSession.id}-${activeSession.activeTabId}`}
								ref={terminalOutputRef}
								session={activeSession}
								theme={theme}
								onReviewChanges={onReviewChanges}
								fontFamily={chatFontFamily}
								activeFocus={activeFocus}
								outputSearchOpen={outputSearchOpen}
								outputSearchQuery={outputSearchQuery}
								outputSearchRegex={outputSearchRegex}
								setOutputSearchOpen={setOutputSearchOpen}
								setOutputSearchQuery={setOutputSearchQuery}
								setOutputSearchRegex={setOutputSearchRegex}
								setActiveFocus={useUIStore.getState().setActiveFocus}
								setLightboxImage={setLightboxImage}
								inputRef={inputRef}
								logsEndRef={logsEndRef}
								maxOutputLines={maxOutputLines}
								onDeleteLog={onDeleteLog}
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
								onInterrupt={handleInterrupt}
								onScrollPositionChange={onScrollPositionChange}
								onAtBottomChange={onAtBottomChange}
								initialScrollTop={activeTab?.scrollTop}
								initialIsAtBottom={activeTab?.isAtBottom}
								markdownEditMode={chatRawTextMode}
								setMarkdownEditMode={setChatRawTextModeFromUser}
								onReplayMessage={onReplayMessage}
								onForkConversation={onForkConversation}
								onSessionRecover={onSessionRecover}
								isRecoveringSession={isRecoveringSession}
								sessionRecoveryError={sessionRecoveryError}
								fileTree={fileTree}
								cwd={
									activeSession.cwd?.startsWith(activeSession.fullPath)
										? activeSession.cwd.slice(activeSession.fullPath.length + 1)
										: ''
								}
								projectRoot={activeSession.fullPath}
								onFileClick={onFileClick}
								onShowErrorDetails={onShowAgentErrorModal}
								onFileSaved={handleTerminalFileSaved}
								userMessageAlignment={userMessageAlignment}
								onOpenInTab={onOpenSavedFileInTab}
								ghCliAvailable={ghCliAvailable}
								onPublishMessageGist={onPublishMessageGist}
							/>
						)}
					</div>
				</>
			)}
			{/* Shared AI input: one bar below whichever content the panel shows - the
			    single-view routing above OR a tiled group - targeting the focused AI
			    tab. See shouldShowInputArea for the visibility rules.

			    `relative z-[3]` lifts the input above the terminal (z-1) and browser
			    (z-2) keep-alive overlays. Those overlays are `absolute inset-0` on this
			    panel, so they span over the input's area; during the reflow after focus
			    moves to an AI pane in a tiled group (the input appears, the tiled region
			    shrinks, but a positioned terminal/browser layer still holds its pre-shrink
			    rect for a frame), the layer would otherwise paint over the input. The
			    input's own opaque chrome, stacked above, hides that transient bleed. Stays
			    below the z-30 tiling drop overlay so drags still hit-test on top. */}
			{shouldShowInputArea && (
				<div data-tour="input-area" ref={inputAreaAvoidRef} className="relative z-[25] shrink-0">
					<InputArea
						failureNotice={failureNotice}
						onReviewChanges={onReviewChanges}
						session={activeSession}
						theme={theme}
						setInputValue={setInputValue}
						enterToSend={activeTab?.enterToSend ?? enterToSendAI}
						setEnterToSend={handleSetEnterToSend}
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
						handleInputKeyDown={handleInputKeyDown}
						handlePaste={handlePaste}
						handleDrop={handleDrop}
						onUploadFiles={onUploadFiles}
						toggleInputMode={toggleInputMode}
						processInput={processInput}
						handleInterrupt={handleInterrupt}
						onInputFocus={handleInputFocus}
						onInputBlur={onInputBlur}
						isAutoModeActive={isCurrentSessionAutoMode}
						onSessionClick={handleSessionClick}
						autoRunState={currentSessionBatchState || undefined}
						onStopAutoRun={handleStopAutoRun}
						onOpenQueueBrowser={onOpenQueueBrowser}
						tabReadOnlyMode={
							(activeTab?.readOnlyMode ?? false) || activeTab?.permissionMode === 'readonly'
						}
						onToggleTabReadOnlyMode={onToggleTabReadOnlyMode}
						tabSaveToHistory={activeTab?.saveToHistory ?? false}
						onToggleTabSaveToHistory={onToggleTabSaveToHistory}
						tabShowThinking={activeTab?.showThinking ?? 'off'}
						onToggleTabShowThinking={onToggleTabShowThinking}
						supportsThinking={hasCapability('supportsThinkingDisplay')}
						onOpenPromptComposer={onOpenPromptComposer}
						shortcuts={shortcuts}
						showFlashNotification={showFlashNotification}
						// Context warning sash props (Phase 6) - use tab-level context usage
						contextUsage={activeTabContextUsage}
						contextWarningsEnabled={contextWarningsEnabled}
						contextWarningYellowThreshold={contextWarningYellowThreshold}
						contextWarningRedThreshold={contextWarningRedThreshold}
						onSummarizeAndContinue={handleSummarizeAndContinue}
						// Summarization progress props
						summarizeProgress={summarizeProgress}
						summarizeResult={summarizeResult}
						summarizeStartTime={summarizeStartTime}
						isSummarizing={isSummarizing}
						onCancelSummarize={onCancelSummarize}
						// Merge progress props
						mergeProgress={mergeProgress}
						mergeResult={mergeResult}
						mergeStartTime={mergeStartTime}
						isMerging={isMerging}
						mergeSourceName={mergeSourceName}
						mergeTargetName={mergeTargetName}
						onCancelMerge={onCancelMerge}
						// Inline wizard mode
						onExitWizard={onExitWizard}
						onStopWizardTurn={onStopWizardTurn}
						wizardShowThinking={activeTab?.wizardState?.showWizardThinking ?? false}
						onToggleWizardShowThinking={onToggleWizardShowThinking}
						// Model/Effort quick-change pills
						currentModel={currentModel}
						currentEffort={currentEffort}
						cliDefaultModel={cliDefaultModel}
						cliDefaultEffort={cliDefaultEffort}
						availableModels={availableModels}
						daybreak={daybreak}
						onDaybreakChange={onDaybreakChange}
						availableEfforts={availableEfforts}
						loadingModelOptions={loadingModelOptions}
						onModelChange={onModelChange}
						onEffortChange={onEffortChange}
						onRefreshModels={onRefreshModels}
						refreshingModels={refreshingModels}
					/>
				</div>
			)}
			{/* TerminalView is kept alive for every session that has terminal tabs so that
		     switching between sessions (or to AI mode) does not destroy the xterm.js
		     scrollback buffer. visibility:hidden (not display:none) keeps the canvas
		     at non-zero dimensions so the WebGL context is never lost or cleared. */}
			{mountedTerminalSessionIds.map((sessionId) => {
				const isCurrentSession = sessionId === activeSession.id;
				const session = isCurrentSession
					? activeTerminalSessionSlice
					: mountedTerminalSessionsRef.current.get(sessionId);
				if (!session) return null;
				// Tiling: this session has terminal tabs that are leaves in the active
				// group. Each such tab's layer is positioned onto its pane rect (below,
				// inside TerminalView), so the overlay must be shown even though inputMode
				// isn't 'terminal'. Only the current session can own the active group.
				const hasTerminalPanes = isCurrentSession && terminalPaneRects.size > 0;
				const isTerminalVisible = isCurrentSession && session.inputMode === 'terminal';
				// Overlay shows for standalone terminal mode OR when tiling terminal panes.
				// It always spans the full panel (inset-0) so the pane rects - which are
				// panel-relative - map straight onto the absolutely-positioned tab layers.
				const overlayShown = isTerminalVisible || hasTerminalPanes;
				return (
					<div
						key={sessionId}
						className={`absolute inset-0 flex flex-col${overlayShown ? '' : ' terminal-hidden'}`}
						style={{
							visibility: overlayShown ? 'visible' : 'hidden',
							// Standalone terminal captures input across the whole panel. The tiled
							// overlay wrapper is click-through (none) so clicks on other panes and
							// dividers land; its positioned pane layers re-enable pointerEvents:auto
							// over their own rects (set inside TerminalView).
							pointerEvents: isTerminalVisible ? 'auto' : 'none',
							zIndex: overlayShown ? 1 : -1,
						}}
					>
						<TerminalView
							ref={(handle) => {
								if (handle) terminalViewRefs.current.set(sessionId, handle);
								else terminalViewRefs.current.delete(sessionId);
							}}
							session={session}
							theme={theme}
							fontFamily={terminalFontFamily}
							// The terminal's own resolved size. This used to be a
							// hard-coded 0.85 of the interface size, which is exactly
							// the per-surface ratio the terminal size setting now
							// expresses explicitly and lets the user change.
							fontSize={terminal.fontSize}
							onTabStateChange={getTabStateChangeHandler(sessionId)}
							onTabPidChange={getTabPidChangeHandler(sessionId)}
							searchOpen={isCurrentSession ? terminalSearchOpen : false}
							onSearchClose={isCurrentSession ? handleTerminalSearchClose : undefined}
							paneRects={hasTerminalPanes ? terminalPaneRects : undefined}
							onPaneMouseDown={hasTerminalPanes ? handleTerminalPaneMouseDown : undefined}
							// Visible in standalone terminal mode OR when tiling terminal panes,
							// so XTerminal keeps its WebGL renderer alive and repaints on show.
							isVisible={isTerminalVisible || hasTerminalPanes}
							onCopySelection={onTerminalCopySelection}
							onSendSelectionToAgent={onTerminalSendSelectionToAgent}
						/>
					</div>
				);
			})}
			{/* Browser tabs are kept alive as persistent overlays so their <webview> or live
			    dev-site <iframe> contents survive switching tabs (and switching agents under
			    the default time-based 'idle' policy). Unused tabs automatically unmount once
			    their idle timeout expires. visibility:hidden preserves JS heap and DOM. */}
			{mountedBrowserTabs.map(({ session: ownerSession, tab: browserTab }) => {
				const tabId = browserTab.id;
				const isOwnedByActiveSession = ownerSession.id === activeSession.id;
				// Tiling: this browser tab is a leaf in the active group. Position its
				// overlay onto the published pane rect (multiple browsers visible at
				// once); BrowserTabView is untouched so the per-agent <webview> partition
				// isolation stays intact. Falls back to standalone when no rect.
				const browserPaneRect = isOwnedByActiveSession ? browserPaneRects.get(tabId) : undefined;
				const isBrowserTiled = browserPaneRect != null;
				// A tiled browser pane is only visible while the group is the active view
				// (inputMode 'ai'). Gating on inputMode is defensive: if a standalone
				// terminal is showing but pane rects haven't cleared yet, the tiled webview
				// (z-index 2) would otherwise bleed over the terminal overlay (z-index 1).
				const isBrowserVisible =
					isOwnedByActiveSession &&
					(isBrowserTiled
						? activeSession.inputMode === 'ai'
						: activeSession.inputMode === 'ai' && activeSession.activeBrowserTabId === tabId);
				// Hold keyboard focus only when no blocking layer is above the
				// page. Layer blocking is subscribed inside BrowserTabFocusGate so
				// opening/closing modals only re-renders mounted browser overlays,
				// never MainPanelContent, FilePreview, or TerminalOutput.
				const wantsBrowserFocus =
					isOwnedByActiveSession &&
					(isBrowserTiled ? groupFocusedBrowserTabId === tabId : isBrowserVisible);
				// The browser tab the user is looking at, whether or not a dialog is open
				// over it: visible, and when tiled the group's focused browser pane.
				const isBrowserCurrent =
					isBrowserVisible && (!isBrowserTiled || groupFocusedBrowserTabId === tabId);
				return (
					<div
						key={tabId}
						className={`absolute flex flex-col${isBrowserTiled ? '' : ' inset-0'}`}
						// Tiling: pressing this browser pane focuses it (its overlay sits over
						// the transparent PaneFrame slot). Capture phase so focus lands before
						// the toolbar/webview handles the press.
						onMouseDownCapture={
							isBrowserTiled ? () => focusTiledPaneByTab({ type: 'browser', id: tabId }) : undefined
						}
						style={
							isBrowserTiled
								? {
										top: browserPaneRect.top,
										left: browserPaneRect.left,
										width: browserPaneRect.width,
										height: browserPaneRect.height,
										// Hidden (and click-through, sent behind) when the group isn't the
										// active view, so a stale pane rect can't bleed over a terminal.
										visibility: isBrowserVisible ? 'visible' : 'hidden',
										pointerEvents: isBrowserVisible ? 'auto' : 'none',
										zIndex: isBrowserVisible ? 2 : -1,
									}
								: {
										visibility: isBrowserVisible ? 'visible' : 'hidden',
										pointerEvents: isBrowserVisible ? 'auto' : 'none',
										zIndex: isBrowserVisible ? 2 : -1,
									}
						}
					>
						<React.Suspense fallback={null}>
							<BrowserTabFocusGate wantsFocus={wantsBrowserFocus}>
								{(isBrowserFocusActive) => (
									<BrowserTabView
										ref={(handle) => {
											if (handle) browserViewRefs.current.set(tabId, handle);
											else browserViewRefs.current.delete(tabId);
											if (
												browserViewRef &&
												isOwnedByActiveSession &&
												activeSession.inputMode === 'ai' &&
												activeSession.activeBrowserTabId === tabId
											) {
												browserViewRef.current = handle;
											}
										}}
										tab={browserTab}
										theme={theme}
										isActive={isBrowserFocusActive}
										isCurrent={isBrowserCurrent}
										onUpdateTab={(tid, updates) =>
											handleBrowserTabUpdate?.(ownerSession.id, tid, updates)
										}
										onDesignPick={async (capture) =>
											(
												await deliverDesignPick({
													...capture,
													sessionId: ownerSession.id,
													browserTabId: tabId,
												})
											)?.aiTabId ?? null
										}
										onDesignQueue={(capture) =>
											queueDesignPick({
												...capture,
												sessionId: ownerSession.id,
												browserTabId: tabId,
											})
										}
										designTargets={browserDesignTargets}
									/>
								)}
							</BrowserTabFocusGate>
						</React.Suspense>
					</div>
				);
			})}
		</div>
	);

	return (
		<>
			{/* Without a message box to stand above, it stands above the content, where a browser
			    tab or a terminal cannot cover it. */}
			{!(shouldShowInputArea && activeSession.inputMode === 'ai') && failureNotice}
			{content}
		</>
	);
});

/**
 * Isolates reactive layer-stack subscription to mounted browser `<webview>` overlays
 * so opening/closing modals never forces MainPanelContent / FilePreview / TerminalOutput
 * to re-render while still yielding webview keyboard focus immediately.
 */
function BrowserTabFocusGate({
	wantsFocus,
	children,
}: {
	wantsFocus: boolean;
	children: (isFocusActive: boolean) => React.ReactNode;
}) {
	const layers = useLayerSnapshot();
	const isBrowserFocusBlocked = layers.some((layer) => layer.blocksLowerLayers !== false);
	return <>{children(wantsFocus && !isBrowserFocusBlocked)}</>;
}
