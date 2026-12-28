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
	BookOpen,
} from 'lucide-react';
import { Spinner } from './ui/Spinner';
import type { Session, Theme, RightPanelTab, BatchRunState } from '../types';
import { getStatusForeground } from '../../shared/colorContrast';
import type { FileTreeChanges } from '../utils/fileExplorer';
import { FileExplorerPanel } from './FileExplorerPanel';
import type { HistoryPanelHandle } from './HistoryPanel';
import type { AutoRunHandle } from './AutoRun';
import type { SubagentsPanelHandle } from './SubagentsPanel';
import { useActiveTabHasSubagents } from '../hooks/subagents/useSubagents';

// Lazy-loaded RightPanel tabs & expanded modal: default tab is 'files', so
// HistoryPanel, AutoRun, and AutoRunExpandedModal stay off the cold-start bundle.
const HistoryPanel = lazy(() =>
	import('./HistoryPanel').then((m) => ({ default: m.HistoryPanel }))
);
const AutoRun = lazy(() => import('./AutoRun').then((m) => ({ default: m.AutoRun })));
const SubagentsPanel = lazy(() =>
	import('./SubagentsPanel').then((m) => ({ default: m.SubagentsPanel }))
);
const AutoRunExpandedModal = lazy(() =>
	import('./AutoRun/AutoRunExpandedModal').then((m) => ({ default: m.AutoRunExpandedModal }))
);
import { HoverTooltip } from './ui/HoverTooltip';
import { ConfirmModal } from './ConfirmModal';
import { useResizablePanel } from '../hooks/ui/useResizablePanel';
import { SIDE_PANEL_WIDTH_CSS_VAR } from '../utils/sidePanelWidth';
import { handleTablistKeyDown, isTablistKey } from '../utils/tablistKeys';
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
import { workingDirectoryFileTree } from '../utils/fileTreeRoot';
import { workingDirectoryOf } from '../../shared/fileTreeRoot';
import type { FileClickOptions } from '../hooks/ui/useAppHandlers';
import {
	RIGHT_PANEL_MIN_WIDTH,
	RIGHT_PANEL_MAX_WIDTH,
	RIGHT_PANEL_TAB_FONT_SIZE,
	RIGHT_PANEL_TAB_LINE_HEIGHT,
} from '../constants/rightPanel';
import { PluginUiItemsSlot } from './plugins/PluginUiItemsSlot';
import {
	AutoFollowToggle,
	AutoRunDocumentProgress,
	AutoRunOverallProgress,
} from './AutoRun/AutoRunRunProgress';
import { describePendingDelegations } from '../../shared/autoRunDelegation';
import { getSessionSshRemoteId } from '../utils/sessionHelpers';
import { goalLoopInFlight } from '../../shared/goalDriven/goalExitEvaluator';
import {
	MIRRORED_RUN_CONTROL_TITLE,
	useIsMirroredBatchRun,
} from '../hooks/batch/useAutoRunStateMirror';
import { STOP_BUTTON_TEXT_COLOR } from './ui/StopTurnButton';
import type { FileLinkClickOptions } from '../utils/fileLinks/clickOptions';

const RIGHT_TAB_LABELS: Record<RightPanelTab, string> = {
	files: 'Files',
	history: 'History',
	autorun: 'Auto Run',
	subagents: 'Subagents',
};
const RIGHT_TAB_SHORTCUTS: Record<RightPanelTab, string> = {
	files: 'goToFiles',
	history: 'goToHistory',
	autorun: 'goToAutoRun',
	subagents: 'goToSubagents',
};

/** The Right Bar views that take the focus when their tab is activated. */
type FocusableView = Exclude<RightPanelTab, 'files'>;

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
	/**
	 * Put real DOM focus on a view other than the file tree. Needed when its tab is already
	 * the active one: nothing changes then, so the switch effect does not run.
	 */
	focusView: (view: FocusableView) => void;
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
	onFileClick?: (path: string, options?: FileLinkClickOptions) => void;
	onOpenMarketplace?: () => void;
	onLaunchWizard?: () => void;

	// Document Graph handlers
	onFocusFileInGraph?: (relativePath: string) => void;

	// Browser tab handler - used by file-tree "Open in Maestro Browser"
	onOpenBrowserTabAt?: (url: string, options?: { title?: string }) => void;
}

export const FILE_EXPLORER_SCROLL_DEBOUNCE_MS = 300;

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

		// The Subagents tab is there only while the active AI tab has a subagent. When it
		// goes away under the user, the Right Bar shows a view that always exists.
		const hasSubagents = useActiveTabHasSubagents();
		useEffect(() => {
			if (activeRightTab !== 'subagents' || hasSubagents) return;
			setActiveRightTab('files');
			// The row that had the focus went with the panel. Files does not take the focus on
			// its own, so without this the Right Bar's keys stop working.
			if (activeFocus === 'right' && document.activeElement === document.body) {
				fileTreeContainerRef.current?.focus();
			}
		}, [activeRightTab, activeFocus, hasSubagents, setActiveRightTab, fileTreeContainerRef]);

		const historyPanelRef = useRef<HistoryPanelHandle | null>(null);
		const subagentsPanelRef = useRef<SubagentsPanelHandle | null>(null);
		const autoRunRef = useRef<AutoRunHandle | null>(null);
		const {
			panelRef,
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
		// Run Book: the expanded view scoped to the running Auto Run's documents.
		// Opened only from the Auto Run card; any other way in opens the plain view.
		const [autoRunRunBook, setAutoRunRunBook] = useState(false);
		const handleExpandAutoRun = useCallback(() => {
			setAutoRunRunBook(false);
			setAutoRunExpanded(true);
		}, []);
		const handleOpenRunBook = useCallback(() => {
			// Land on the document the run is working, not whatever the panel last
			// showed: that document may not be in the run at all.
			const runDocs = currentSessionBatchState?.documents ?? [];
			const activeDoc = runDocs[currentSessionBatchState?.currentDocumentIndex ?? -1];
			const selected = session?.autoRunSelectedFile ?? null;
			if (activeDoc && (!selected || !runDocs.includes(selected))) {
				onAutoRunSelectDocument(activeDoc);
			}
			setAutoRunRunBook(true);
			setAutoRunExpanded(true);
		}, [currentSessionBatchState, session?.autoRunSelectedFile, onAutoRunSelectDocument]);
		const handleCollapseAutoRun = useCallback(() => {
			setAutoRunExpanded(false);
			setAutoRunRunBook(false);
			// Refocus the AutoRun panel after modal closes
			requestAnimationFrame(() => {
				autoRunRef.current?.focus();
			});
		}, []);
		const toggleAutoRunExpanded = useCallback(() => {
			setAutoRunRunBook(false);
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
		// Track pending focus when switching to a lazy-loaded right-panel tab whose
		// chunk has not finished mounting by the time the focus animation frame runs.
		const pendingHistoryFocusRef = useRef(false);
		const pendingAutoRunFocusRef = useRef(false);
		const pendingSubagentsFocusRef = useRef(false);
		// True while arrow keys walk the tab strip: the panel a tab opens must not take the
		// focus, or the next arrow never reaches the strip.
		const walkingTabStripRef = useRef(false);

		// Give a view the focus once it is rendered. One request at a
		// time: a new one, or leaving the view, cancels the last. Returns the cancel.
		const cancelViewFocusRef = useRef<() => void>(() => {});
		const requestViewFocus = useCallback((view: FocusableView) => {
			cancelViewFocusRef.current();
			const [panelRef, pendingRef] = {
				history: [historyPanelRef, pendingHistoryFocusRef] as const,
				autorun: [autoRunRef, pendingAutoRunFocusRef] as const,
				subagents: [subagentsPanelRef, pendingSubagentsFocusRef] as const,
			}[view];
			pendingRef.current = true;
			const rafId = requestAnimationFrame(() => {
				if (panelRef.current) {
					pendingRef.current = false;
					panelRef.current.focus();
				}
			});
			cancelViewFocusRef.current = () => {
				cancelAnimationFrame(rafId);
				pendingRef.current = false;
			};
			return cancelViewFocusRef.current;
		}, []);

		// Focus the view when switching to its tab
		useEffect(() => {
			if (!rightPanelOpen || activeFocus !== 'right' || walkingTabStripRef.current) {
				cancelViewFocusRef.current();
				return;
			}
			if (activeRightTab !== 'files') return requestViewFocus(activeRightTab);
		}, [activeRightTab, rightPanelOpen, activeFocus, requestViewFocus]);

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
				focusView: requestViewFocus,
				toggleAutoRunExpanded,
				openAutoRunResetTasksModal: () => {
					autoRunRef.current?.openResetTasksModal();
				},
				getAutoRunCompletedTaskCount: () => {
					return autoRunRef.current?.getCompletedTaskCount() ?? 0;
				},
			}),
			[toggleAutoRunExpanded, requestViewFocus]
		);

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

		const rightTabs: RightPanelTab[] = ['files', 'history'];
		if (!autoRunDisabled) rightTabs.push('autorun');
		if (hasSubagents) rightTabs.push('subagents');

		const toggleLabel = isPhone
			? 'Close panel'
			: `${rightPanelOpen ? 'Collapse' : 'Expand'} Right Panel`;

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
					<div
						className="resize-handle absolute top-0 left-0 w-3 h-full cursor-col-resize border-l-4 border-transparent hover:border-blue-500 transition-colors z-20"
						onPointerDown={onRightPanelResizeStart}
					/>
				)}

				{/* Tab Header */}
				{/* `data-panel-header` is a styling hook only (studio.css). */}
				<div
					className="flex border-b h-16"
					style={{ borderColor: theme.colors.border }}
					data-panel-header
				>
					<div
						role="tablist"
						aria-label="Right panel views"
						className="flex flex-1 min-w-0"
						onKeyDown={(e) => {
							// Any other key hands the view the focus: a jump shortcut, or Enter
							// or Space on a tab, which activates it like a click.
							walkingTabStripRef.current = isTablistKey(e);
							handleTablistKeyDown(e);
						}}
						onMouseDown={() => {
							walkingTabStripRef.current = false;
						}}
						onBlur={(e) => {
							if (!e.currentTarget.contains(e.relatedTarget)) walkingTabStripRef.current = false;
						}}
					>
						{rightTabs.map((tab) => {
							const label = RIGHT_TAB_LABELS[tab];
							// Each of these tabs has its own chord. Surfacing it on the
							// header the user is already clicking is the cheapest place to
							// teach it.
							const jumpShortcut = shortcuts[RIGHT_TAB_SHORTCUTS[tab]];
							return (
								<HoverTooltip
									key={tab}
									theme={theme}
									label={label}
									shortcut={jumpShortcut?.keys}
									triggerClassName="flex flex-1"
									closeOnClick
								>
									<button
										type="button"
										role="tab"
										aria-selected={activeRightTab === tab}
										tabIndex={activeRightTab === tab ? 0 : -1}
										onClick={() => {
											setActiveRightTab(tab);
											if (
												tab === activeRightTab &&
												tab !== 'files' &&
												!walkingTabStripRef.current
											) {
												requestViewFocus(tab);
											}
										}}
										// This is the panel's HEADING - it names which of the views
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
										data-tour={`${tab}-tab`}
									>
										{label}
									</button>
								</HoverTooltip>
							);
						})}
					</div>

					<PluginUiItemsSlot surface="rightPanelTab" className="px-1 shrink-0" />

					{(!studio || isPhone) && (
						<HoverTooltip
							theme={theme}
							label={toggleLabel}
							shortcut={isPhone ? undefined : shortcuts.toggleRightPanel.keys}
							triggerClassName="flex shrink-0"
							closeOnClick
						>
							<button
								type="button"
								onClick={() => setRightPanelOpen(!rightPanelOpen)}
								className="flex items-center justify-center p-2 rounded hover:bg-[var(--bg-hover-wash)] transition-colors w-11 h-11 shrink-0"
								aria-label={toggleLabel}
							>
								{studio && isPhone ? (
									<X className="w-4 h-4 opacity-70" />
								) : rightPanelOpen ? (
									<PanelRightClose className="w-4 h-4 opacity-50" />
								) : (
									<PanelRightOpen className="w-4 h-4 opacity-50" />
								)}
							</button>
						</HoverTooltip>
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
											!walkingTabStripRef.current &&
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
											!walkingTabStripRef.current &&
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

					{activeRightTab === 'subagents' && hasSubagents && (
						<Suspense fallback={null}>
							<SubagentsPanel
								ref={(handle) => {
									subagentsPanelRef.current = handle;
									if (handle && pendingSubagentsFocusRef.current && !walkingTabStripRef.current) {
										pendingSubagentsFocusRef.current = false;
										requestAnimationFrame(() => subagentsPanelRef.current?.focus());
									}
								}}
								theme={theme}
								onFileClick={onFileClick}
							/>
						</Suspense>
					)}
				</div>

				{/* Auto Run Expanded Modal */}
				{autoRunExpanded && session && !autoRunDisabled && (
					<Suspense fallback={null}>
						<AutoRunExpandedModal
							{...autoRunSharedProps}
							onClose={handleCollapseAutoRun}
							runBook={
								autoRunRunBook && currentSessionBatchState?.isRunning
									? { errorPaused, onAutoFollowChange: setAutoFollowEnabled }
									: undefined
							}
						/>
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
						{/* Header with the run status */}
						<div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-2">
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

						{/* Progress / Elapsed / Remaining strip and the overall bar under it.
						    It owns the 1s Elapsed tick, so ticking never re-renders this panel. */}
						<AutoRunOverallProgress
							theme={theme}
							batchState={currentSessionBatchState}
							errorPaused={errorPaused}
							tickActive={rightPanelOpen}
						/>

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

						{/* The document the run is on (with its own bar for multi-document runs) */}
						<AutoRunDocumentProgress theme={theme} batchState={currentSessionBatchState} />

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

						{/* Action row - left: Run Book and the (spec-only) follow-task toggle;
						    right: the action links + Stop, all on one plane to keep the card
						    compact.
						    Kept off the status-line row so a long rationale can't clip it.
						    Every control here is whitespace-nowrap and must stay legible, so
						    the row wraps instead of overflowing when the Right Panel is
						    narrow: `justify-end` + `mr-auto` on the left group keeps the controls
						    hard against the right edge on one line, and drops them onto their
						    own right-aligned line once they no longer fit beside it. */}
						<div className="mt-1.5 flex flex-wrap items-center justify-end gap-x-2 gap-y-1.5">
							<div className="mr-auto flex flex-wrap items-center gap-x-2 gap-y-1.5 min-w-0">
								{/* Run Book: the expanded Auto Run view scoped to this run's
								    documents. This card is its only way in. */}
								{!autoRunDisabled && (
									<button
										onClick={handleOpenRunBook}
										className="flex items-center gap-1 px-2 py-0.5 rounded text-2xs font-medium whitespace-nowrap transition-colors hover:opacity-80"
										style={{
											color: theme.colors.accent,
											border: `1px solid ${theme.colors.accent}40`,
											backgroundColor: `${theme.colors.accent}15`,
										}}
										title="Open the Run Book: this run's documents, progress, and active task"
									>
										<BookOpen className="w-3 h-3" />
										Run Book
									</button>
								)}
								{/* "Follow active task" only applies to task-based runs that step
								    through a document. Goal mode iterates a single goal with no
								    discrete task list to follow, so hide the checkbox there. */}
								{!currentSessionBatchState.goalMode && (
									<AutoFollowToggle
										theme={theme}
										checked={autoFollowEnabled}
										onChange={setAutoFollowEnabled}
									/>
								)}
							</div>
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
													color: STOP_BUTTON_TEXT_COLOR,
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
												color: STOP_BUTTON_TEXT_COLOR,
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
