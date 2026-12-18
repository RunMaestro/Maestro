import React, {
	useRef,
	useEffect,
	useImperativeHandle,
	forwardRef,
	useState,
	useCallback,
	useMemo,
	lazy,
	memo,
	Suspense,
} from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import {
	PanelRightClose,
	PanelRightOpen,
	GitBranch,
	Skull,
	AlertTriangle,
	Play,
	X,
	XCircle,
	Square,
	Brain,
	ScrollText,
} from 'lucide-react';
import { Spinner } from './ui/Spinner';
import type { Session, Theme, RightPanelTab, BatchRunState } from '../types';
import { getStatusForeground } from '../../shared/colorContrast';
import type { FileTreeChanges } from '../utils/fileExplorer';
import { FileExplorerPanel } from './FileExplorerPanel';
import type { HistoryPanelHandle } from './HistoryPanel';
import type { AutoRunHandle } from './AutoRun';

// Lazy-loaded RightPanel tabs & expanded modal: default tab is 'files', so
// HistoryPanel, AutoRun, and AutoRunExpandedModal stay off the cold-start bundle.
const HistoryPanel = lazy(() =>
	import('./HistoryPanel').then((m) => ({ default: m.HistoryPanel }))
);
const AutoRun = lazy(() => import('./AutoRun').then((m) => ({ default: m.AutoRun })));
const AutoRunExpandedModal = lazy(() =>
	import('./AutoRun/AutoRunExpandedModal').then((m) => ({ default: m.AutoRunExpandedModal }))
);
import { formatShortcutKeys } from '../utils/shortcutFormatter';
import { shortcutSuffix } from './ui/ShortcutHint';
import { ConfirmModal } from './ConfirmModal';
import { useResizablePanel } from '../hooks/ui/useResizablePanel';
import { SIDE_PANEL_WIDTH_CSS_VAR } from '../utils/sidePanelWidth';
import { useAutoRunAutoFollow } from '../hooks/batch/useAutoRunAutoFollow';
import { useUIStore } from '../stores/uiStore';
import { selectStudioEnabled, useSettingsStore } from '../stores/settingsStore';
import { usePhoneLayout } from '../hooks/ui/useViewportBreakpoint';
import { useFileExplorerStore } from '../stores/fileExplorerStore';
import { useBatchStore } from '../stores/batchStore';
import { useThoughtStreamStore, selectActivityCount } from '../stores/thoughtStreamStore';
import { useSessionStore, selectActiveSession } from '../stores/sessionStore';
import { rightPanelSessionEquality } from '../stores/sessionEquality';
import { useWindowOwnsSession } from '../contexts/WindowContext';
import { notifyToast } from '../stores/notificationStore';
import { isAutoRunDocumentLocked, reconcileDiskContent } from '../utils/autoRunDraft';
import type { FileNode } from '../types/fileTree';
import { PanelResizeHandle } from './ui/PanelResizeHandle';
import { workingDirectoryFileTree } from '../utils/fileTreeRoot';
import { workingDirectoryOf } from '../../shared/fileTreeRoot';
import { StartTruncatedText } from './ui/StartTruncatedText';
import type { FileClickOptions } from '../hooks/ui/useAppHandlers';
import {
	RIGHT_PANEL_MIN_WIDTH,
	RIGHT_PANEL_MAX_WIDTH,
	RIGHT_PANEL_TAB_FONT_SIZE,
	RIGHT_PANEL_TAB_LINE_HEIGHT,
} from '../constants/rightPanel';
import { PluginUiItemsSlot } from './plugins/PluginUiItemsSlot';
import { autoRunActiveElapsedMs } from '../hooks/batch/useTimeTracking';
import { AutoRunProgressStats } from './AutoRun/AutoRunProgressStats';
import { autoRunProgressPercent } from '../../shared/autorunProgress';
import { describePendingDelegations } from '../../shared/autoRunDelegation';
import { getSessionSshRemoteId } from '../utils/sessionHelpers';
import { goalLoopInFlight } from '../../shared/goalDriven/goalExitEvaluator';
import {
	MIRRORED_RUN_CONTROL_TITLE,
	useIsMirroredBatchRun,
} from '../hooks/batch/useAutoRunStateMirror';

export interface RightPanelHandle {
	refreshHistoryPanel: () => void;
	focusAutoRun: () => void;
	/**
	 * Put real DOM focus on the file tree. The History and Auto Run tabs take
	 * focus when they become active; Files did not, so "go to files" left the
	 * caret behind in whatever editor the user came from while the app believed
	 * the Files tab was focused.
	 */
	focusFileTree: () => void;
	toggleAutoRunExpanded: () => void;
	openAutoRunResetTasksModal: () => void;
	getAutoRunCompletedTaskCount: () => number;
}

interface RightPanelProps {
	// Theme (computed from settingsStore by App.tsx)
	theme: Theme;

	// Tab state (custom handler with setup modal logic)
	setActiveRightTab: (tab: RightPanelTab) => void;

	// Refs
	fileTreeContainerRef: React.RefObject<HTMLDivElement>;
	fileTreeFilterInputRef: React.RefObject<HTMLInputElement>;

	// File explorer handlers
	toggleFolder: (
		path: string,
		activeSessionId: string,
		setSessions: React.Dispatch<React.SetStateAction<Session[]>>
	) => void;
	toggleFolderRecursive: (
		path: string,
		activeSessionId: string,
		setSessions: React.Dispatch<React.SetStateAction<Session[]>>
	) => void;
	handleFileClick: (node: FileNode, path: string, options?: FileClickOptions) => Promise<void>;
	expandAllFolders: (
		activeSessionId: string,
		activeSession: Session,
		setSessions: React.Dispatch<React.SetStateAction<Session[]>>
	) => void;
	collapseAllFolders: (
		activeSessionId: string,
		setSessions: React.Dispatch<React.SetStateAction<Session[]>>
	) => void;
	updateSessionWorkingDirectory: (
		activeSessionId: string,
		setSessions: React.Dispatch<React.SetStateAction<Session[]>>
	) => Promise<void>;
	refreshFileTree: (sessionId: string) => Promise<FileTreeChanges | undefined>;
	cancelFileTreeLoad: (sessionId: string) => void;
	onAutoRefreshChange?: (interval: number) => void;
	onShowFlash?: (message: string) => void;

	// Auto Run handlers
	onAutoRunContentChange: (content: string) => void;
	onAutoRunModeChange: (mode: 'edit' | 'preview') => void;
	onAutoRunStateChange: (state: {
		mode: 'edit' | 'preview';
		cursorPosition: number;
		editScrollPos: number;
		previewScrollPos: number;
	}) => void;
	onAutoRunSelectDocument: (filename: string) => void;
	onAutoRunCreateDocument: (filename: string) => Promise<boolean>;
	onAutoRunRefresh: () => void;
	onAutoRunOpenSetup: () => void;

	// Batch processing
	currentSessionBatchState?: BatchRunState | null;
	onOpenBatchRunner?: () => void;
	onStopBatchRun?: (sessionId?: string) => void;
	onKillBatchRun?: (sessionId: string) => void;
	onSkipCurrentDocument?: () => void;
	onAbortBatchOnError?: () => void;
	onResumeAfterError?: () => void;
	onJumpToAgentSession?: (agentSessionId: string) => void;
	onResumeSession?: React.ComponentProps<typeof HistoryPanel>['onResumeSession'];
	onOpenSessionAsTab?: React.ComponentProps<typeof HistoryPanel>['onOpenSessionAsTab'];

	// Modal handlers
	onOpenAboutModal?: () => void;
	onFileClick?: (path: string, options?: { openInNewTab?: boolean }) => void;
	onOpenMarketplace?: () => void;
	onLaunchWizard?: () => void;

	// Document Graph handlers
	onFocusFileInGraph?: (relativePath: string) => void;

	// Browser tab handler - used by file-tree "Open in Maestro Browser"
	onOpenBrowserTabAt?: (url: string, options?: { title?: string }) => void;
}

export const FILE_EXPLORER_SCROLL_DEBOUNCE_MS = 300;

interface AutoRunElapsedBadgeProps {
	theme: Theme;
	batchState: BatchRunState;
	halted: boolean;
	errorPaused: boolean;
	rightPanelOpen: boolean;
}

/**
 * Isolated 1s elapsed-time ticker for the Auto Run progress card so ticking
 * does not re-render RightPanel, FileExplorerPanel, HistoryPanel, or AutoRun.
 * Pauses its interval when the window is hidden or the right panel is collapsed,
 * while staying active across Files, History, and Auto Run tabs since the
 * progress card renders below all tabs.
 */
const AutoRunElapsedBadge = memo(function AutoRunElapsedBadge({
	theme,
	batchState,
	halted,
	errorPaused,
	rightPanelOpen,
}: AutoRunElapsedBadgeProps) {
	const runStartTime = batchState.startTime;
	const runAccumulatedMs = batchState.accumulatedElapsedMs;
	const runActiveSince = batchState.lastActiveTimestamp;
	const isRunning = batchState.isRunning;

	const computeElapsed = useCallback((): number | null => {
		if (!isRunning || !runStartTime) return null;
		return autoRunActiveElapsedMs({
			startTime: runStartTime,
			accumulatedElapsedMs: runAccumulatedMs,
			lastActiveTimestamp: runActiveSince,
		});
	}, [isRunning, runStartTime, runAccumulatedMs, runActiveSince]);

	const [elapsedMs, setElapsedMs] = useState<number | null>(computeElapsed);

	useEffect(() => {
		if (!isRunning || !runStartTime) {
			setElapsedMs(null);
			return;
		}

		// Always compute immediately so the stat strip stays fresh on state/panel changes.
		setElapsedMs(computeElapsed());

		const shouldTick = () => rightPanelOpen && !document.hidden;

		let interval: ReturnType<typeof setInterval> | null = null;
		const startTimer = () => {
			if (interval === null && shouldTick()) {
				interval = setInterval(() => {
					setElapsedMs(computeElapsed());
				}, 1000);
			}
		};
		const stopTimer = () => {
			if (interval !== null) {
				clearInterval(interval);
				interval = null;
			}
		};

		const handleVisibilityChange = () => {
			if (shouldTick()) {
				setElapsedMs(computeElapsed());
				startTimer();
			} else {
				stopTimer();
			}
		};

		startTimer();
		document.addEventListener('visibilitychange', handleVisibilityChange);
		return () => {
			stopTimer();
			document.removeEventListener('visibilitychange', handleVisibilityChange);
		};
	}, [isRunning, runStartTime, computeElapsed, rightPanelOpen]);

	return (
		<AutoRunProgressStats
			theme={theme}
			batchState={batchState}
			elapsedMs={elapsedMs}
			halted={halted}
			errorPaused={errorPaused}
		/>
	);
});

export const RightPanel = memo(
	forwardRef<RightPanelHandle, RightPanelProps>(function RightPanel(props, ref) {
		// === State from stores (direct subscriptions - no prop drilling) ===
		const session = useStoreWithEqualityFn(
			useSessionStore,
			selectActiveSession,
			rightPanelSessionEquality
		);
		const setSessions = useSessionStore((s) => s.setSessions);
		// Multi-window scoping: only surface an agent this window owns. If the active
		// agent lives in (or has moved to) another window, render nothing - the same
		// clean empty state as having no active agent - rather than a stale
		// Files/History/Auto Run view. Outside a WindowProvider (single-window /
		// isolation tests) this is always true, so behaviour is unchanged.
		const ownsActiveSession = useWindowOwnsSession(session?.id);

		const rightPanelOpen = useUIStore((s) => s.rightPanelOpen);
		const activeRightTab = useUIStore((s) => s.activeRightTab);
		const activeFocus = useUIStore((s) => s.activeFocus);
		const setRightPanelOpen = useUIStore((s) => s.setRightPanelOpen);
		const setActiveFocus = useUIStore((s) => s.setActiveFocus);

		const rightPanelWidth = useSettingsStore((s) => s.rightPanelWidth);
		const shortcuts = useSettingsStore((s) => s.shortcuts);
		const showHiddenFiles = useSettingsStore((s) => s.showHiddenFiles);
		const fileExplorerIconTheme = useSettingsStore((s) => s.fileExplorerIconTheme);
		const setRightPanelWidth = useSettingsStore((s) => s.setRightPanelWidth);
		const setShowHiddenFiles = useSettingsStore((s) => s.setShowHiddenFiles);
		const autoRunDisabled = useSettingsStore((s) => s.autoRunDisabled);

		const fileTreeFilter = useFileExplorerStore((s) => s.fileTreeFilter);
		const fileTreeFilterOpen = useFileExplorerStore((s) => s.fileTreeFilterOpen);
		const filteredFileTree = useFileExplorerStore((s) => s.filteredFileTree);
		const selectedFileIndex = useFileExplorerStore((s) => s.selectedFileIndex);
		const setFileTreeFilter = useFileExplorerStore((s) => s.setFileTreeFilter);
		const setFileTreeFilterOpen = useFileExplorerStore((s) => s.setFileTreeFilterOpen);
		const setSelectedFileIndex = useFileExplorerStore((s) => s.setSelectedFileIndex);

		const autoRunDocumentList = useBatchStore((s) => s.documentList);
		const autoRunDocumentTree = useBatchStore((s) => s.documentTree);
		const autoRunIsLoadingDocuments = useBatchStore((s) => s.isLoadingDocuments);
		const autoRunDocumentTaskCounts = useBatchStore((s) => s.documentTaskCounts);

		// Direct store subscription for error state - the prop chain passes error state
		// through updateBatchStateAndBroadcast/UPDATE_PROGRESS which drops error fields.
		const sessionId = session?.id;
		const errorPaused = useBatchStore(
			useCallback((s) => s.batchRunStates[sessionId ?? '']?.errorPaused ?? false, [sessionId])
		);
		const batchError = useBatchStore(
			useCallback((s) => s.batchRunStates[sessionId ?? '']?.error, [sessionId])
		);
		// A run mirrored from another Maestro window renders in full but is not
		// steerable from here - its loop and the refs these controls poke live in
		// the window that started it.
		const isMirroredRun = useIsMirroredBatchRun(sessionId);

		// Thought Stream: brain button on the Auto Run card opens a persistent,
		// searchable view of the agent's thinking stream for this session.
		// Capture is ambient, so the button reports how much reasoning is already
		// buffered and waiting to be read - clicking opens (or re-expands) the
		// panel on that history. There is no separate floating pill.
		const openThoughtStream = useThoughtStreamStore((s) => s.openPanel);
		// Reasoning AND tool calls - a run that only acted and never narrated still
		// has a feed worth opening, so the label must not promise thoughts alone.
		const bufferedActivity = useThoughtStreamStore(selectActivityCount(sessionId));

		// === Props (domain-hook handlers + theme + batch state + refs) ===
		const {
			theme,
			setActiveRightTab,
			fileTreeContainerRef,
			fileTreeFilterInputRef,
			toggleFolder,
			toggleFolderRecursive,
			handleFileClick,
			expandAllFolders,
			collapseAllFolders,
			updateSessionWorkingDirectory,
			refreshFileTree,
			cancelFileTreeLoad,
			onAutoRefreshChange,
			onShowFlash,
			onAutoRunContentChange,
			onAutoRunModeChange,
			onAutoRunStateChange,
			onAutoRunSelectDocument,
			onAutoRunCreateDocument,
			onAutoRunRefresh,
			onAutoRunOpenSetup,
			currentSessionBatchState,
			onOpenBatchRunner,
			onStopBatchRun,
			onKillBatchRun,
			onSkipCurrentDocument,
			onAbortBatchOnError,
			onResumeAfterError,
			onJumpToAgentSession,
			onResumeSession,
			onOpenSessionAsTab,
			onOpenAboutModal,
			onFileClick,
			onOpenMarketplace,
			onLaunchWizard,
			onFocusFileInGraph,
			onOpenBrowserTabAt,
		} = props;

		// === Values derived from session ===
		const autoRunContent = session?.autoRunContent ?? '';
		const autoRunContentVersion = session?.autoRunContentVersion ?? 0;

		const historyPanelRef = useRef<HistoryPanelHandle | null>(null);
		const autoRunRef = useRef<AutoRunHandle | null>(null);
		const {
			panelRef,
			isResizing: isRightPanelResizing,
			onResizeStart: onRightPanelResizeStart,
			transitionClass: rightPanelTransitionClass,
		} = useResizablePanel({
			width: rightPanelWidth,
			minWidth: RIGHT_PANEL_MIN_WIDTH,
			maxWidth: RIGHT_PANEL_MAX_WIDTH,
			setWidth: setRightPanelWidth,
			side: 'right',
			widthCssVar: SIDE_PANEL_WIDTH_CSS_VAR,
		});

		// Buffer fileExplorerScrollPos in a ref and debounce-commit after 300ms idle
		// (flushing on session switch or unmount) instead of calling setSessions at 60Hz.
		const pendingScrollPosRef = useRef<Map<string, number>>(new Map());
		const scrollCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

		const flushPendingScrollPositions = useCallback(() => {
			if (scrollCommitTimerRef.current !== null) {
				clearTimeout(scrollCommitTimerRef.current);
				scrollCommitTimerRef.current = null;
			}
			const pending = pendingScrollPosRef.current;
			if (pending.size === 0) return;
			const toCommit = new Map(pending);
			pending.clear();
			useSessionStore.getState().setSessions((prev) => {
				let changed = false;
				const next = prev.map((s) => {
					const pos = toCommit.get(s.id);
					if (pos === undefined || s.fileExplorerScrollPos === pos) return s;
					changed = true;
					return { ...s, fileExplorerScrollPos: pos };
				});
				return changed ? next : prev;
			});
		}, []);

		useEffect(() => {
			return () => {
				flushPendingScrollPositions();
			};
		}, [session?.id, flushPendingScrollPositions]);

		// Flush pending fileExplorerScrollPos synchronously in the capture phase of
		// beforeunload so useSessionStore holds the latest scroll offset BEFORE
		// useDebouncedPersistence's bubble-phase beforeunload listener snapshots it.
		useEffect(() => {
			const handleBeforeUnload = () => {
				flushPendingScrollPositions();
			};
			window.addEventListener('beforeunload', handleBeforeUnload, { capture: true });
			return () => {
				window.removeEventListener('beforeunload', handleBeforeUnload, { capture: true });
			};
		}, [flushPendingScrollPositions]);

		// Kill confirmation modal for force-killing during Auto Run stop
		const [showKillConfirm, setShowKillConfirm] = useState(false);

		// Shared draft state for Auto Run (shared between panel and expanded modal)
		// This ensures edits in one view are immediately visible in the other
		const [sharedLocalContent, setSharedLocalContent] = useState(autoRunContent);
		const [sharedSavedContent, setSharedSavedContent] = useState(autoRunContent);

		// Sync shared state when the source content changes (e.g., document switch, external file change)
		const prevAutoRunContentRef = useRef(autoRunContent);
		const prevAutoRunContentVersionRef = useRef(autoRunContentVersion);
		const prevSessionIdRef = useRef(session?.id);
		const prevSelectedFileRef = useRef(session?.autoRunSelectedFile);

		// A run driving the document owns it: disk replaces the draft outright.
		const autoRunDiskWins = isAutoRunDocumentLocked(
			currentSessionBatchState,
			session?.autoRunSelectedFile ?? null,
			errorPaused
		);

		useEffect(() => {
			const contentChanged = autoRunContent !== prevAutoRunContentRef.current;
			const versionChanged = autoRunContentVersion !== prevAutoRunContentVersionRef.current;
			const sessionChanged = session?.id !== prevSessionIdRef.current;
			const fileChanged = session?.autoRunSelectedFile !== prevSelectedFileRef.current;
			if (!contentChanged && !versionChanged && !sessionChanged && !fileChanged) return;

			prevAutoRunContentRef.current = autoRunContent;
			prevAutoRunContentVersionRef.current = autoRunContentVersion;
			prevSessionIdRef.current = session?.id;
			prevSelectedFileRef.current = session?.autoRunSelectedFile;

			if (sessionChanged || fileChanged) {
				setSharedLocalContent(autoRunContent);
				setSharedSavedContent(autoRunContent);
				return;
			}

			// Same document re-read from disk. This layer holds the draft while the
			// Auto Run tab is hidden, so it applies the same rule the editor does,
			// and it is the one place that tells the user about a conflict.
			const next = reconcileDiskContent({
				draft: sharedLocalContent,
				saved: sharedSavedContent,
				incoming: autoRunContent,
				diskWins: autoRunDiskWins,
			});
			setSharedLocalContent(next.draft);
			setSharedSavedContent(next.saved);
			if (next.conflict) {
				notifyToast({
					color: 'orange',
					title: 'Auto Run document changed on disk',
					message:
						'Your unsaved edits were kept. Save to overwrite it, or Revert to load the new version.',
				});
			}
		}, [
			autoRunContent,
			autoRunContentVersion,
			session?.id,
			session?.autoRunSelectedFile,
			sharedLocalContent,
			sharedSavedContent,
			autoRunDiskWins,
		]);

		// Auto-follow: automatically select the active document during batch runs
		const { autoFollowEnabled, setAutoFollowEnabled } = useAutoRunAutoFollow({
			currentSessionBatchState,
			onAutoRunSelectDocument,
			selectedFile: session?.autoRunSelectedFile ?? null,
			setActiveRightTab,
			rightPanelOpen,
			setRightPanelOpen,
			onAutoRunModeChange,
			currentMode: session?.autoRunMode,
		});

		// Expanded modal state for Auto Run
		const [autoRunExpanded, setAutoRunExpanded] = useState(false);
		const handleExpandAutoRun = useCallback(() => setAutoRunExpanded(true), []);
		const handleCollapseAutoRun = useCallback(() => {
			setAutoRunExpanded(false);
			// Refocus the AutoRun panel after modal closes
			requestAnimationFrame(() => {
				autoRunRef.current?.focus();
			});
		}, []);
		const toggleAutoRunExpanded = useCallback(() => {
			setAutoRunExpanded((prev) => {
				const newValue = !prev;
				// If collapsing, refocus the AutoRun panel
				if (!newValue) {
					requestAnimationFrame(() => {
						autoRunRef.current?.focus();
					});
				}
				return newValue;
			});
		}, []);

		// Expose methods to parent
		useImperativeHandle(
			ref,
			() => ({
				refreshHistoryPanel: () => {
					historyPanelRef.current?.refreshHistory();
				},
				focusAutoRun: () => {
					autoRunRef.current?.focus();
				},
				focusFileTree: () => {
					// Deferred a frame so the panel is open and the tree is mounted
					// before we reach for it, matching the history/autorun effects.
					requestAnimationFrame(() => {
						fileTreeContainerRef.current?.focus();
					});
				},
				toggleAutoRunExpanded,
				openAutoRunResetTasksModal: () => {
					autoRunRef.current?.openResetTasksModal();
				},
				getAutoRunCompletedTaskCount: () => {
					return autoRunRef.current?.getCompletedTaskCount() ?? 0;
				},
			}),
			[toggleAutoRunExpanded]
		);

		// Track pending focus when switching to a lazy-loaded right-panel tab whose
		// chunk has not finished mounting by the time the focus animation frame runs.
		const pendingHistoryFocusRef = useRef(false);
		const pendingAutoRunFocusRef = useRef(false);

		// Focus the history panel when switching to history tab
		useEffect(() => {
			if (activeRightTab === 'history' && rightPanelOpen && activeFocus === 'right') {
				pendingHistoryFocusRef.current = true;
				// Small delay to ensure the panel is rendered
				const rafId = requestAnimationFrame(() => {
					if (historyPanelRef.current) {
						pendingHistoryFocusRef.current = false;
						historyPanelRef.current.focus();
					}
				});
				return () => {
					cancelAnimationFrame(rafId);
					pendingHistoryFocusRef.current = false;
				};
			}
			pendingHistoryFocusRef.current = false;
		}, [activeRightTab, rightPanelOpen, activeFocus]);

		// Focus the auto run panel when switching to autorun tab
		useEffect(() => {
			if (activeRightTab === 'autorun' && rightPanelOpen && activeFocus === 'right') {
				pendingAutoRunFocusRef.current = true;
				// Small delay to ensure the panel is rendered
				const rafId = requestAnimationFrame(() => {
					if (autoRunRef.current) {
						pendingAutoRunFocusRef.current = false;
						autoRunRef.current.focus();
					}
				});
				return () => {
					cancelAnimationFrame(rafId);
					pendingAutoRunFocusRef.current = false;
				};
			}
			pendingAutoRunFocusRef.current = false;
		}, [activeRightTab, rightPanelOpen, activeFocus]);

		const studio = useSettingsStore(selectStudioEnabled);
		const isPhone = usePhoneLayout();

		// Shared props for AutoRun and AutoRunExpandedModal to avoid duplication;
		// memoized so unrelated RightPanel renders do not churn AutoRun props.
		const sessionSshRemoteId = session ? getSessionSshRemoteId(session) : undefined;
		const projectFileTree = session ? workingDirectoryFileTree(session) : undefined;
		const projectRoot = session ? workingDirectoryOf(session) : '';
		const sessionAutoRunFolderPath = session?.autoRunFolderPath || null;
		const sessionAutoRunSelectedFile = session?.autoRunSelectedFile || null;
		const sessionAutoRunMode = session?.autoRunMode || ('edit' as const);
		const sessionAutoRunCursorPosition = session?.autoRunCursorPosition || 0;
		const sessionAutoRunEditScrollPos = session?.autoRunEditScrollPos || 0;
		const sessionAutoRunPreviewScrollPos = session?.autoRunPreviewScrollPos || 0;
		const sessionState = session?.state;

		const autoRunSharedProps = useMemo(() => {
			if (!sessionId || !sessionState) return null;
			return {
				theme,
				sessionId,
				sshRemoteId: sessionSshRemoteId,
				folderPath: sessionAutoRunFolderPath,
				selectedFile: sessionAutoRunSelectedFile,
				documentList: autoRunDocumentList,
				documentTree: autoRunDocumentTree,
				// A playbook links to notes all over the project, not just to its
				// sibling playbooks - resolve both, and hand project hits to the same
				// handler the Files panel uses so they open as preview tabs.
				// Only while the tree describes the working directory: when the Files
				// panel browses an additional directory, its tree would resolve these
				// project links against the wrong folder.
				projectFileTree,
				projectRoot,
				onOpenProjectFile: onFileClick,
				content: autoRunContent,
				contentVersion: autoRunContentVersion,
				onContentChange: onAutoRunContentChange,
				externalLocalContent: sharedLocalContent,
				onExternalLocalContentChange: setSharedLocalContent,
				externalSavedContent: sharedSavedContent,
				onExternalSavedContentChange: setSharedSavedContent,
				mode: sessionAutoRunMode,
				onModeChange: onAutoRunModeChange,
				initialCursorPosition: sessionAutoRunCursorPosition,
				initialEditScrollPos: sessionAutoRunEditScrollPos,
				initialPreviewScrollPos: sessionAutoRunPreviewScrollPos,
				onStateChange: onAutoRunStateChange,
				onOpenSetup: onAutoRunOpenSetup,
				onRefresh: onAutoRunRefresh,
				onSelectDocument: onAutoRunSelectDocument,
				onCreateDocument: onAutoRunCreateDocument,
				isLoadingDocuments: autoRunIsLoadingDocuments,
				documentTaskCounts: autoRunDocumentTaskCounts,
				batchRunState: currentSessionBatchState || undefined,
				onOpenBatchRunner,
				onStopBatchRun,
				onSkipCurrentDocument,
				onAbortBatchOnError,
				onResumeAfterError,
				sessionState,
				shortcuts,
				onOpenMarketplace,
				onLaunchWizard,
				onShowFlash,
				autoFollowEnabled,
			};
		}, [
			theme,
			sessionId,
			sessionSshRemoteId,
			sessionAutoRunFolderPath,
			sessionAutoRunSelectedFile,
			autoRunDocumentList,
			autoRunDocumentTree,
			projectFileTree,
			projectRoot,
			onFileClick,
			autoRunContent,
			autoRunContentVersion,
			onAutoRunContentChange,
			sharedLocalContent,
			sharedSavedContent,
			sessionAutoRunMode,
			onAutoRunModeChange,
			sessionAutoRunCursorPosition,
			sessionAutoRunEditScrollPos,
			sessionAutoRunPreviewScrollPos,
			onAutoRunStateChange,
			onAutoRunOpenSetup,
			onAutoRunRefresh,
			onAutoRunSelectDocument,
			onAutoRunCreateDocument,
			autoRunIsLoadingDocuments,
			autoRunDocumentTaskCounts,
			currentSessionBatchState,
			onOpenBatchRunner,
			onStopBatchRun,
			onSkipCurrentDocument,
			onAbortBatchOnError,
			onResumeAfterError,
			sessionState,
			shortcuts,
			onOpenMarketplace,
			onLaunchWizard,
			onShowFlash,
			autoFollowEnabled,
		]);

		if (!session || !ownsActiveSession || !autoRunSharedProps) return null;

		return (
			<div
				ref={panelRef}
				tabIndex={0}
				data-panel="right"
				data-open={rightPanelOpen ? 'true' : 'false'}
				className={`chrome-sheen border-l flex flex-col ${rightPanelTransitionClass} outline-none relative ${rightPanelOpen ? '' : 'w-0 overflow-hidden opacity-0'} maestro-side-panel maestro-side-panel--right`}
				style={
					{
						width: rightPanelOpen ? `${rightPanelWidth}px` : '0',
						// The drawer rule reads the width from here; set while closed
						// too, so the drawer slides out at its real size.
						[SIDE_PANEL_WIDTH_CSS_VAR]: `${rightPanelWidth}px`,
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						boxShadow:
							activeFocus === 'right'
								? `inset 1px 0 0 ${theme.colors.accent}, inset -1px 0 0 ${theme.colors.accent}, inset 0 -1px 0 ${theme.colors.accent}`
								: undefined,
					} as React.CSSProperties
				}
				onClick={() => setActiveFocus('right')}
				onFocus={() => setActiveFocus('right')}
				onBlur={(e) => {
					const panel = e.currentTarget;
					const next = e.relatedTarget as Node | null;
					// Focus moved to another node still inside this panel (tab button,
					// file row, filter input). Keep the Right Bar focused.
					if (next && panel.contains(next)) return;
					// relatedTarget is null when the click landed on a non-focusable
					// child (padding, file-tree row). That is NOT "left the panel" -
					// React fires blur anyway, and treating null as outside handed
					// focus to Main on a second click. Check after the click: only
					// drop the ring when the caret actually left.
					requestAnimationFrame(() => {
						if (!panel.isConnected) return;
						if (panel.contains(document.activeElement)) return;
						if (useUIStore.getState().activeFocus === 'right') {
							setActiveFocus('main');
						}
					});
				}}
			>
				{/* Resize Handle */}
				{rightPanelOpen && (
					<PanelResizeHandle
						theme={theme}
						edge="left"
						isResizing={isRightPanelResizing}
						onResizeStart={onRightPanelResizeStart}
						label="Resize the Right Bar"
					/>
				)}

				{/* Tab Header */}
				{/* `data-panel-header` is a styling hook only (studio.css). */}
				<div
					className="flex border-b h-16"
					style={{ borderColor: theme.colors.border }}
					data-panel-header
				>
					{(['files', 'history', ...(autoRunDisabled ? [] : ['autorun'])] as const).map((tab) => {
						const label =
							tab === 'autorun' ? 'Auto Run' : tab.charAt(0).toUpperCase() + tab.slice(1);
						// Each of these three tabs has its own chord. Surfacing it on the
						// header the user is already clicking is the cheapest place to
						// teach it.
						const jumpShortcut =
							tab === 'files'
								? shortcuts.goToFiles
								: tab === 'history'
									? shortcuts.goToHistory
									: shortcuts.goToAutoRun;
						return (
							<button
								key={tab}
								onClick={() => setActiveRightTab(tab as RightPanelTab)}
								// This is the panel's HEADING - it names which of three views
								// you are looking at - so it is the largest thing in the Right
								// Bar header, not the smallest. Deliberately a different
								// constant from the filter pills below it: a heading sits above
								// its content, a control that labels rows sits below them.
								className="flex-1 font-bold border-b-2 transition-colors"
								style={{
									fontSize: RIGHT_PANEL_TAB_FONT_SIZE,
									lineHeight: RIGHT_PANEL_TAB_LINE_HEIGHT,
									borderColor: activeRightTab === tab ? theme.colors.accent : 'transparent',
									color: activeRightTab === tab ? theme.colors.textMain : theme.colors.textDim,
								}}
								title={`${label}${shortcutSuffix(jumpShortcut?.keys)}`}
								data-tour={`${tab}-tab`}
							>
								{label}
							</button>
						);
					})}

					<PluginUiItemsSlot surface="rightPanelTab" className="px-1 shrink-0" />

					{(!studio || isPhone) && (
						<button
							onClick={() => setRightPanelOpen(!rightPanelOpen)}
							className="flex items-center justify-center p-2 rounded hover:bg-white/5 transition-colors w-11 h-11 shrink-0"
							aria-label={
								isPhone ? 'Close panel' : `${rightPanelOpen ? 'Collapse' : 'Expand'} Right Panel`
							}
							title={
								isPhone
									? 'Close panel'
									: `${rightPanelOpen ? 'Collapse' : 'Expand'} Right Panel (${formatShortcutKeys(shortcuts.toggleRightPanel.keys)})`
							}
						>
							{studio && isPhone ? (
								<X className="w-4 h-4 opacity-70" />
							) : rightPanelOpen ? (
								<PanelRightClose className="w-4 h-4 opacity-50" />
							) : (
								<PanelRightOpen className="w-4 h-4 opacity-50" />
							)}
						</button>
					)}
				</div>

				{/* Tab Content */}
				<div
					ref={fileTreeContainerRef}
					className="flex-1 px-4 pb-4 overflow-y-auto overflow-x-hidden outline-none scrollbar-thin"
					tabIndex={-1}
					onClick={(e) => {
						setActiveFocus('right');
						// Only focus the container for file explorer, not for autorun (which has its own focus management)
						// Skip when the filter input is focused - otherwise the container steals focus from it
						if (activeRightTab === 'files' && e.target !== fileTreeFilterInputRef.current) {
							fileTreeContainerRef.current?.focus();
						}
					}}
					onScroll={(e) => {
						// Only track scroll position for file explorer tab
						if (activeRightTab === 'files') {
							const scrollTop = e.currentTarget.scrollTop;
							pendingScrollPosRef.current.set(session.id, scrollTop);
							if (scrollCommitTimerRef.current !== null) {
								clearTimeout(scrollCommitTimerRef.current);
							}
							scrollCommitTimerRef.current = setTimeout(
								flushPendingScrollPositions,
								FILE_EXPLORER_SCROLL_DEBOUNCE_MS
							);
						}
					}}
				>
					{/* FileExplorerPanel stays mounted so auto-refresh timer persists across tab switches */}
					<div
						data-tour="files-panel"
						className="h-full"
						style={{ display: activeRightTab === 'files' ? undefined : 'none' }}
					>
						<FileExplorerPanel
							session={session}
							theme={theme}
							fileTreeFilter={fileTreeFilter}
							setFileTreeFilter={setFileTreeFilter}
							fileTreeFilterOpen={fileTreeFilterOpen}
							setFileTreeFilterOpen={setFileTreeFilterOpen}
							filteredFileTree={filteredFileTree}
							selectedFileIndex={selectedFileIndex}
							setSelectedFileIndex={setSelectedFileIndex}
							activeFocus={activeFocus}
							activeRightTab={activeRightTab}
							setActiveFocus={setActiveFocus}
							fileTreeFilterInputRef={fileTreeFilterInputRef}
							toggleFolder={toggleFolder}
							toggleFolderRecursive={toggleFolderRecursive}
							handleFileClick={handleFileClick}
							expandAllFolders={expandAllFolders}
							collapseAllFolders={collapseAllFolders}
							updateSessionWorkingDirectory={updateSessionWorkingDirectory}
							refreshFileTree={refreshFileTree}
							cancelFileTreeLoad={cancelFileTreeLoad}
							setSessions={setSessions}
							onAutoRefreshChange={onAutoRefreshChange}
							onShowFlash={onShowFlash}
							showHiddenFiles={showHiddenFiles}
							fileExplorerIconTheme={fileExplorerIconTheme}
							setShowHiddenFiles={setShowHiddenFiles}
							onFocusFileInGraph={onFocusFileInGraph}
							onOpenBrowserTabAt={onOpenBrowserTabAt}
						/>
					</div>

					{activeRightTab === 'history' && (
						<div data-tour="history-panel" className="h-full">
							<Suspense fallback={null}>
								<HistoryPanel
									ref={(handle) => {
										historyPanelRef.current = handle;
										if (
											handle &&
											pendingHistoryFocusRef.current &&
											activeRightTab === 'history' &&
											rightPanelOpen &&
											activeFocus === 'right'
										) {
											pendingHistoryFocusRef.current = false;
											requestAnimationFrame(() => {
												historyPanelRef.current?.focus();
											});
										}
									}}
									session={session}
									theme={theme}
									onJumpToAgentSession={onJumpToAgentSession}
									onResumeSession={onResumeSession}
									onOpenSessionAsTab={onOpenSessionAsTab}
									onOpenAboutModal={onOpenAboutModal}
									fileTree={filteredFileTree}
									onFileClick={onFileClick}
								/>
							</Suspense>
						</div>
					)}

					{activeRightTab === 'autorun' && !autoRunDisabled && (
						<div data-tour="autorun-panel" className="h-full">
							<Suspense fallback={null}>
								<AutoRun
									ref={(handle) => {
										autoRunRef.current = handle;
										if (
											handle &&
											pendingAutoRunFocusRef.current &&
											activeRightTab === 'autorun' &&
											rightPanelOpen &&
											activeFocus === 'right'
										) {
											pendingAutoRunFocusRef.current = false;
											requestAnimationFrame(() => {
												autoRunRef.current?.focus();
											});
										}
									}}
									{...autoRunSharedProps}
									onExpand={handleExpandAutoRun}
								/>
							</Suspense>
						</div>
					)}
				</div>

				{/* Auto Run Expanded Modal */}
				{autoRunExpanded && session && !autoRunDisabled && (
					<Suspense fallback={null}>
						<AutoRunExpandedModal {...autoRunSharedProps} onClose={handleCollapseAutoRun} />
					</Suspense>
				)}

				{/* Batch Run Progress - shown at bottom of all tabs (only for current session) */}
				{currentSessionBatchState && currentSessionBatchState.isRunning && (
					<div
						className="mx-4 mb-4 px-4 py-3 rounded border flex-shrink-0"
						style={{
							backgroundColor: errorPaused ? `${theme.colors.error}15` : theme.colors.bgActivity,
							borderColor: errorPaused ? theme.colors.error : theme.colors.warning,
						}}
					>
						{/* Header with status and elapsed time */}
						<div className="flex items-center justify-between mb-2">
							<div className="flex items-center gap-2">
								{errorPaused ? (
									<AlertTriangle className="w-4 h-4" style={{ color: theme.colors.error }} />
								) : (
									<Spinner size={16} color={theme.colors.warning} />
								)}
								{errorPaused ? (
									<button
										onClick={() => setActiveRightTab('autorun')}
										className="text-xs font-bold uppercase cursor-pointer hover:underline"
										style={{ color: theme.colors.error }}
										title="View error details in Auto Run tab"
									>
										Auto Run Paused
									</button>
								) : (
									<span
										className="text-xs font-bold uppercase"
										style={{ color: theme.colors.textMain }}
									>
										{currentSessionBatchState.isStopping ? 'Stopping' : 'Auto Run Active'}
									</span>
								)}
								{currentSessionBatchState.worktreeActive && (
									<span title={`Worktree: ${currentSessionBatchState.worktreeBranch || 'active'}`}>
										<GitBranch className="w-4 h-4" style={{ color: theme.colors.warning }} />
									</span>
								)}
								{currentSessionBatchState.isStopping && !isMirroredRun && (
									<button
										onClick={() => setShowKillConfirm(true)}
										className="flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-bold uppercase transition-colors hover:opacity-90"
										style={{
											backgroundColor: theme.colors.error,
											color: getStatusForeground(theme.colors, 'error'),
										}}
										title="Force kill the running process"
									>
										<Skull className="w-3 h-3" />
										Kill
									</button>
								)}
							</div>
						</div>

						{/* Progress / Elapsed / Remaining. Elapsed lived in this header row
						    before; it moved into the strip beside the ETA it feeds. */}
						<AutoRunElapsedBadge
							theme={theme}
							batchState={currentSessionBatchState}
							halted={currentSessionBatchState.isStopping || errorPaused}
							errorPaused={errorPaused}
							rightPanelOpen={rightPanelOpen}
						/>

						{/* Overall progress bar - same percent as the strip above it */}
						<div
							className="h-1.5 rounded-full overflow-hidden mb-2"
							style={{ backgroundColor: theme.colors.border }}
						>
							<div
								className="h-full transition-all duration-500 ease-out"
								style={{
									width: `${autoRunProgressPercent(currentSessionBatchState)}%`,
									backgroundColor:
										currentSessionBatchState.isStopping || errorPaused
											? theme.colors.error
											: theme.colors.warning,
								}}
							/>
						</div>

						{/* Live playbook status from .maestro/STATUS.json */}
						{currentSessionBatchState.playbookStatus && (
							<div
								className="mb-2 px-2 py-1.5 rounded text-xs-plus leading-relaxed"
								style={{
									backgroundColor: theme.colors.accent + '10',
									borderLeft: `2px solid ${theme.colors.accent}`,
								}}
							>
								<div className="flex items-center gap-2 flex-wrap">
									{currentSessionBatchState.playbookStatus.feature && (
										<span className="font-mono font-bold" style={{ color: theme.colors.accent }}>
											{currentSessionBatchState.playbookStatus.feature}
										</span>
									)}
									{currentSessionBatchState.playbookStatus.phase && (
										<span
											className="px-1 py-0.5 rounded text-2xs font-medium uppercase"
											style={{
												backgroundColor: theme.colors.accent + '20',
												color: theme.colors.accent,
											}}
										>
											{currentSessionBatchState.playbookStatus.phase}
										</span>
									)}
									{currentSessionBatchState.playbookStatus.tests && (
										<span
											className="text-2xs font-mono"
											style={{
												color:
													currentSessionBatchState.playbookStatus.tests.fail > 0
														? theme.colors.error
														: theme.colors.success,
											}}
										>
											{currentSessionBatchState.playbookStatus.tests.pass}✓
											{currentSessionBatchState.playbookStatus.tests.fail > 0 &&
												` ${currentSessionBatchState.playbookStatus.tests.fail}✗`}
										</span>
									)}
								</div>
								{currentSessionBatchState.playbookStatus.summary && (
									<div
										className="mt-1 truncate"
										style={{ color: theme.colors.textDim }}
										title={currentSessionBatchState.playbookStatus.summary}
									>
										{currentSessionBatchState.playbookStatus.summary}
									</div>
								)}
							</div>
						)}

						{/* Current document name - for single document runs */}
						{currentSessionBatchState.documents &&
							currentSessionBatchState.documents.length === 1 && (
								<div>
									<StartTruncatedText
										className="text-xs block"
										style={{ color: theme.colors.textDim }}
										title={`${currentSessionBatchState.documents[0]}.md`}
									>
										{currentSessionBatchState.documents[0]}.md
									</StartTruncatedText>
								</div>
							)}

						{/* Document progress with inline progress bar - only for multi-document runs */}
						{currentSessionBatchState.documents &&
							currentSessionBatchState.documents.length > 1 && (
								<div>
									{/* Document name with progress bar */}
									<div className="flex items-center gap-2 min-w-0">
										<StartTruncatedText
											className="text-xs font-medium"
											style={{ color: theme.colors.textMain }}
											title={`Document ${currentSessionBatchState.currentDocumentIndex + 1}/${currentSessionBatchState.documents.length}: ${currentSessionBatchState.documents[currentSessionBatchState.currentDocumentIndex]}.md`}
										>
											Document {currentSessionBatchState.currentDocumentIndex + 1}/
											{currentSessionBatchState.documents.length}:{' '}
											{
												currentSessionBatchState.documents[
													currentSessionBatchState.currentDocumentIndex
												]
											}
										</StartTruncatedText>
										<div
											className="flex-1 h-1 rounded-full overflow-hidden shrink-0"
											style={{ backgroundColor: theme.colors.border, minWidth: '60px' }}
										>
											<div
												className="h-full transition-all duration-300 ease-out"
												style={{
													width: `${
														currentSessionBatchState.currentDocTasksTotal > 0
															? (currentSessionBatchState.currentDocTasksCompleted /
																	currentSessionBatchState.currentDocTasksTotal) *
																100
															: 0
													}%`,
													backgroundColor: theme.colors.accent,
												}}
											/>
										</div>
									</div>
								</div>
							)}

						{/* Status line on its own row so it can use the full card width and
						    truncate cleanly, without competing with the controls row below
						    (which must always show "View History" / "View Thoughts" intact).
						    Counts and percent live in the stat strip, so this row only
						    appears when there is something the strip cannot say: an error,
						    a pending stop, or the goal agent's rationale. */}
						{(errorPaused ||
							currentSessionBatchState.isStopping ||
							(currentSessionBatchState.pendingDelegations?.length ?? 0) > 0 ||
							(currentSessionBatchState.goalMode && currentSessionBatchState.goalRationale)) && (
							<div className="mt-2">
								<span
									className="block text-2xs truncate"
									style={{
										color: errorPaused ? theme.colors.error : theme.colors.textDim,
									}}
									// The inline line is kept terse (one row). The full context -
									// iteration count + complete rationale - lives on hover so
									// nothing is lost to truncation.
									title={
										(currentSessionBatchState.pendingDelegations?.length ?? 0) > 0
											? currentSessionBatchState
													.pendingDelegations!.map((d) => `${d.targetName}: ${d.subject}`)
													.join('\n')
											: currentSessionBatchState.goalMode
												? [
														`Loop ${goalLoopInFlight(
															currentSessionBatchState.goalIteration,
															currentSessionBatchState.goalLoops?.maxIterations
														)}`,
														currentSessionBatchState.goalRationale || undefined,
													]
														.filter(Boolean)
														.join(' - ') || undefined
												: undefined
									}
								>
									{errorPaused
										? batchError?.message || 'Paused due to error'
										: currentSessionBatchState.isStopping
											? 'Waiting for current task to complete before stopping...'
											: (currentSessionBatchState.pendingDelegations?.length ?? 0) > 0
												? describePendingDelegations(currentSessionBatchState.pendingDelegations!)
												: currentSessionBatchState.goalRationale}
								</span>
							</div>
						)}

						{/* Action row - left: the (spec-only) follow-task toggle; right: the
						    action links + Stop, all on one plane to keep the card compact.
						    Kept off the status-line row so a long rationale can't clip it.
						    Every control here is whitespace-nowrap and must stay legible, so
						    the row wraps instead of overflowing when the Right Panel is
						    narrow: `justify-end` + `mr-auto` on the toggle keeps the controls
						    hard against the right edge on one line, and drops them onto their
						    own right-aligned line once they no longer fit beside the toggle. */}
						<div className="mt-1.5 flex flex-wrap items-center justify-end gap-x-2 gap-y-1.5">
							{/* "Follow active task" only applies to task-based runs that step
							    through a document. Goal mode iterates a single goal with no
							    discrete task list to follow, so hide the checkbox there. */}
							{!currentSessionBatchState.goalMode && (
								<label className="flex items-center gap-1.5 cursor-pointer shrink-0 mr-auto">
									<input
										type="checkbox"
										checked={autoFollowEnabled}
										onChange={(e) => setAutoFollowEnabled(e.target.checked)}
										className="w-3 h-3 rounded cursor-pointer accent-current"
										style={{ accentColor: theme.colors.accent }}
									/>
									<span className="text-2xs" style={{ color: theme.colors.textDim }}>
										Follow active task
									</span>
								</label>
							)}
							{/* Wraps internally too, so the links/Stop stay inside the card even
							    at the narrowest panel width where they alone can't fit a line. */}
							<div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1.5 min-w-0">
								{/* Loop iteration indicator */}
								{currentSessionBatchState.loopEnabled && (
									<span
										className="text-2xs px-1.5 py-0.5 rounded whitespace-nowrap"
										style={{
											backgroundColor: theme.colors.accent + '20',
											color: theme.colors.accent,
										}}
									>
										Loop {currentSessionBatchState.loopIteration + 1} of{' '}
										{currentSessionBatchState.maxLoops ?? '∞'}
									</span>
								)}
								{/* Thought Stream - peer into the agent's live reasoning. Opens a
								    persistent, searchable panel; works for goal and task runs. */}
								{sessionId && (
									<button
										className="flex items-center gap-1 text-2xs whitespace-nowrap bg-transparent border-none p-0 cursor-pointer hover:opacity-80"
										style={{
											color: bufferedActivity > 0 ? theme.colors.accent : theme.colors.textDim,
											textDecoration: 'underline',
										}}
										onClick={() => openThoughtStream(sessionId)}
										title={
											bufferedActivity > 0
												? `${bufferedActivity} buffered thought${bufferedActivity === 1 ? '' : 's'} and tool call${bufferedActivity === 1 ? '' : 's'} - click to read`
												: "Peer into the agent's reasoning and tool calls"
										}
									>
										<Brain className="w-3 h-3" />
										View Thoughts
									</button>
								)}
								{/* View history link - shown on all tabs except history */}
								{activeRightTab !== 'history' && (
									<button
										className="flex items-center gap-1 text-2xs whitespace-nowrap bg-transparent border-none p-0 cursor-pointer hover:opacity-80"
										style={{
											color: theme.colors.textDim,
											textDecoration: 'underline',
										}}
										onClick={() => setActiveRightTab('history')}
									>
										<ScrollText className="w-3 h-3" />
										View History
									</button>
								)}
								{/* Resume/Abort when error-paused; otherwise the Stop button -
								    all share this row with the action links. */}
								{errorPaused ? (
									<>
										{batchError?.recoverable && onResumeAfterError && (
											<button
												onClick={onResumeAfterError}
												disabled={isMirroredRun}
												className={`flex items-center gap-1 px-2 py-0.5 rounded text-2xs font-medium transition-colors ${isMirroredRun ? 'cursor-not-allowed' : 'hover:opacity-80'}`}
												style={{
													backgroundColor: theme.colors.accent,
													color: theme.colors.accentForeground,
													opacity: isMirroredRun ? 0.6 : 1,
												}}
												title={
													isMirroredRun
														? MIRRORED_RUN_CONTROL_TITLE
														: 'Resume Auto Run after re-authenticating'
												}
											>
												<Play className="w-3 h-3" />
												Resume
											</button>
										)}
										{onAbortBatchOnError && (
											<button
												onClick={onAbortBatchOnError}
												disabled={isMirroredRun}
												className={`flex items-center gap-1 px-2 py-0.5 rounded text-2xs font-medium transition-colors ${isMirroredRun ? 'cursor-not-allowed' : 'hover:opacity-80'}`}
												style={{
													backgroundColor: theme.colors.error,
													color: getStatusForeground(theme.colors, 'error'),
													opacity: isMirroredRun ? 0.6 : 1,
												}}
												title={
													isMirroredRun ? MIRRORED_RUN_CONTROL_TITLE : 'Stop Auto Run completely'
												}
											>
												<XCircle className="w-3 h-3" />
												Abort
											</button>
										)}
									</>
								) : (
									!currentSessionBatchState.isStopping &&
									onStopBatchRun && (
										<button
											onClick={() => onStopBatchRun(session.id)}
											disabled={isMirroredRun}
											className={`flex items-center gap-1 px-2 py-0.5 rounded text-2xs font-medium transition-colors ${isMirroredRun ? 'cursor-not-allowed' : 'hover:opacity-80'}`}
											style={{
												backgroundColor: theme.colors.error,
												color: getStatusForeground(theme.colors, 'error'),
												border: `1px solid ${theme.colors.error}`,
												opacity: isMirroredRun ? 0.6 : 1,
											}}
											title={
												isMirroredRun
													? MIRRORED_RUN_CONTROL_TITLE
													: 'Stop auto-run after the current task finishes'
											}
										>
											<Square className="w-3 h-3" />
											Stop
										</button>
									)
								)}
							</div>
						</div>
					</div>
				)}

				{/* Kill confirmation modal */}
				{showKillConfirm && (
					<ConfirmModal
						theme={theme}
						title="Force Kill Process"
						message="This will immediately terminate the running agent process. The current task will be interrupted mid-execution and may leave incomplete changes. Are you sure?"
						headerIcon={<Skull className="w-4 h-4" style={{ color: theme.colors.error }} />}
						icon={<Skull className="w-5 h-5" style={{ color: theme.colors.error }} />}
						confirmLabel="Kill Process"
						destructive
						onConfirm={() => {
							if (session?.id) {
								onKillBatchRun?.(session.id);
							}
						}}
						onClose={() => setShowKillConfirm(false)}
					/>
				)}
			</div>
		);
	})
);
