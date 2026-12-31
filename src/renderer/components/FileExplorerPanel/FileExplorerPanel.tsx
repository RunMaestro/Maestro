import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
	ChevronUp,
	ChevronDown,
	Folder,
	RefreshCw,
	Eye,
	EyeOff,
	Search,
	FolderOpen,
	Copy,
	FolderInput,
	FolderUp,
	FileText,
	HardDrive,
	AlertTriangle,
	ExternalLink,
} from 'lucide-react';
import { formatCount, formatNumber, formatSize, getBasename } from '../../../shared/formatters';
import {
	selectACappellaEnabled,
	selectStudioEnabled,
	useSettingsStore,
} from '../../stores/settingsStore';
import { useGitDetail } from '../../contexts/GitStatusContext';
import { buildChangedAncestors, buildFileChangeMap } from '../../utils/gitChangeMap';
import { RIGHT_PANEL_COMPACT_THRESHOLD } from '../../constants/rightPanel';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { usePersistedToggle } from '../../hooks/ui/usePersistedToggle';
import { getOpenInLabel, fileManagerName } from '../../utils/platformUtils';
import { safeClipboardWrite } from '../../utils/clipboard';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { formatShortcutKeys, formatKey, formatAltKeyName } from '../../utils/shortcutFormatter';
import { dragHasOsFiles } from '../../utils/osFileDrop';
import { withFileTreeRoot } from '../../utils/fileTreeRoot';
import { isBrowsingAdditionalDirectory, resolveFileTreeRoot } from '../../../shared/fileTreeRoot';
import {
	getSessionSshRemoteId,
	isPairedStationSession,
	PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
} from '../../utils/sessionHelpers';

import type { Session } from '../../types';
import type { FileExplorerPanelProps } from './types';
import { isMediaFile } from '../../../shared/mediaTypes';
import { FILE_TREE_SINGLE_MIME, FILE_TREE_MULTI_MIME } from './types';

// Sub-components
import { RetryCountdown } from './components/RetryCountdown';
import { FILE_TREE_RETRY_DELAY_MS } from '../../hooks/git/useFileTreeManagement';
import { FileTreeLoadingProgress } from './components/FileTreeLoadingProgress';
import {
	FileTreeTruncatedBanner,
	resolveNextTruncationCap,
} from './components/FileTreeTruncatedBanner';
import { AutoRefreshOverlay } from './components/AutoRefreshOverlay';
import { NewFileModal } from './components/NewFileModal';
import { RenameFileModal } from './components/RenameFileModal';
import { DeleteFileModal } from './components/DeleteFileModal';
import { MultiDeleteModal } from './components/MultiDeleteModal';
import { MoveConflictModal } from './components/MoveConflictModal';
import { FileTreeRow } from './components/FileTreeRow';
import { EscCloseButton } from '../ui/EscCloseButton';
import { Spinner } from '../ui/Spinner';
import { FileTreeContextMenu } from './components/FileTreeContextMenu';
import { FileTreeRootBanner, FileTreeRootSwitcher } from './components/FileTreeRootSwitcher';

// Hooks
import { useFileTreeFlatten } from './hooks/useFileTreeFlatten';
import { useFileTreeSelection } from './hooks/useFileTreeSelection';
import { useFileTreeFilter } from './hooks/useFileTreeFilter';
import { fileTreeAutoRefreshSeconds, useAutoRefresh } from './hooks/useAutoRefresh';
import { useFileOperations } from './hooks/useFileOperations';
import { useDragToMove } from './hooks/useDragToMove';
import { useOsFileDragOut } from './hooks/useOsFileDragOut';
import { useFileContextMenu } from './hooks/useFileContextMenu';
import { openFolderInFileManager } from '../../services/fileActions';

// Utils
import { hostShellAvailable } from '../../services/hostShell';
/** localStorage key remembering that the user dismissed the "not all files loaded" banner. */
export const TRUNCATION_BANNER_DISMISSED_KEY = 'fileExplorer.truncationBanner.dismissed';

function FileExplorerPanelInner(props: FileExplorerPanelProps) {
	const {
		session,
		theme,
		fileTreeFilter,
		setFileTreeFilter,
		fileTreeFilterOpen,
		setFileTreeFilterOpen,
		filteredFileTree,
		selectedFileIndex,
		setSelectedFileIndex,
		activeFocus,
		activeRightTab,
		setActiveFocus,
		fileTreeFilterInputRef,
		toggleFolder,
		toggleFolderRecursive,
		handleFileClick,
		expandAllFolders,
		collapseAllFolders,
		updateSessionWorkingDirectory,
		refreshFileTree,
		cancelFileTreeLoad,
		setSessions,
		onAutoRefreshChange,
		onShowFlash,
		showHiddenFiles,
		fileExplorerIconTheme,
		setShowHiddenFiles,
		onFocusFileInGraph,
		onOpenBrowserTabAt,
		fileTreeContainerRef,
	} = props;

	const shortcuts = useSettingsStore((s) => s.shortcuts);
	const rightPanelWidth = useSettingsStore((s) => s.rightPanelWidth);
	const dotfilesToggleHidden = useSettingsStore((s) => s.dotfilesToggleHidden);
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);
	const voiceEnabled = useSettingsStore(selectACappellaEnabled);
	const htmlDoubleClickOpensInBrowser = useSettingsStore((s) => s.htmlDoubleClickOpensInBrowser);
	// Two ways to fit the toolbar in a narrow panel, by what is scarce: a narrow
	// DESKTOP panel (`compact`) drops the icons and keeps the words for a mouse
	// user; a PHONE (`iconOnly`) drops the words and keeps the icons, with the
	// label living on in each button's title.
	const phone = usePhoneLayout();
	const studio = useSettingsStore(selectStudioEnabled);
	const iconOnly = phone && !studio;
	const compact = !phone && rightPanelWidth < RIGHT_PANEL_COMPACT_THRESHOLD;

	const [isTouchPointer, setIsTouchPointer] = useState<boolean>(() =>
		typeof window !== 'undefined' && window.matchMedia
			? window.matchMedia('(pointer: coarse)').matches
			: false
	);
	const longPressTimerRef = useRef<number | null>(null);
	const longPressFiredRef = useRef(false);

	useEffect(() => {
		if (typeof window === 'undefined' || !window.matchMedia) return;
		const mql = window.matchMedia('(pointer: coarse)');
		const handler = (e: MediaQueryListEvent) => setIsTouchPointer(e.matches);
		mql.addEventListener?.('change', handler);
		return () => mql.removeEventListener?.('change', handler);
	}, []);

	useEffect(() => {
		return () => {
			if (longPressTimerRef.current) {
				window.clearTimeout(longPressTimerRef.current);
			}
		};
	}, []);

	const isPairedStation = isPairedStationSession(session);
	// Live git status comes from GitStatusProvider, which polls per session via
	// useGitStatusPolling. The legacy session.changedFiles field is never
	// populated, so consume the context directly here (#611).
	const { getFileDetails } = useGitDetail();
	// The directory the panel lists: the working directory, or an additional
	// directory picked from the switcher beside the path.
	const treeRoot = resolveFileTreeRoot(session);
	// Git status describes the working directory's repo. Its paths would mark
	// the wrong files in an additional directory, so none are shown there.
	const browsingAdditional = isBrowsingAdditionalDirectory(session);
	const fileChanges =
		isPairedStation || browsingAdditional ? undefined : getFileDetails(session.id)?.fileChanges;
	const handleSelectRoot = useCallback(
		(root: string | null) => {
			setSessions((prev) => prev.map((s) => (s.id === session.id ? withFileTreeRoot(s, root) : s)));
		},
		[session.id, setSessions]
	);
	const changeMap = useMemo(() => buildFileChangeMap(fileChanges), [fileChanges]);
	const changedAncestors = useMemo(() => buildChangedAncestors(changeMap.keys()), [changeMap]);

	// Coordinator refs with ≥3 cross-hook readers
	// The truncation warning is tall enough to swallow the top of the tree, so
	// it collapses down to the hazard icon beside the path. Dismissing it once
	// is final: the choice is remembered across agents, remounts, and restarts,
	// and the icon alone signals the truncation from then on. Clicking the icon
	// reopens the banner (and un-remembers the dismissal) on purpose.
	const { value: truncationCollapsed, setValue: setTruncationCollapsed } = usePersistedToggle(
		TRUNCATION_BANNER_DISMISSED_KEY
	);
	const showTruncationWarning = !session.fileTreeLoading && !!session.fileTreeTruncated;
	// "Load more" / "Load all" call refreshFileTree directly, which never sets
	// fileTreeLoading or isRefreshing, so the banner tracks its own scan. Keyed
	// by session id so a scan running for one agent does not show as running for
	// another when the panel re-renders.
	const [pendingTreeLoad, setPendingTreeLoad] = useState<{
		sessionId: string;
		kind: 'more' | 'all';
	} | null>(null);
	const pendingLoad = pendingTreeLoad?.sessionId === session.id ? pendingTreeLoad.kind : null;
	const startTruncatedTreeLoad = (kind: 'more' | 'all', maxEntriesOverride: number) => {
		const sessionId = session.id;
		setPendingTreeLoad({ sessionId, kind });
		void refreshFileTree(sessionId, { maxEntriesOverride }).finally(() => {
			setPendingTreeLoad((prev) =>
				prev?.sessionId === sessionId && prev.kind === kind ? null : prev
			);
		});
	};

	const refreshFileTreeRef = useRef(refreshFileTree);
	const sessionIdRef = useRef(session.id);
	const lastClickedUnderFilterRef = useRef<string | null>(null);

	useEffect(() => {
		refreshFileTreeRef.current = refreshFileTree;
	}, [refreshFileTree]);

	useEffect(() => {
		sessionIdRef.current = session.id;
	}, [session.id]);

	// SSH remote ID - use getSessionSshRemoteId so paired Zero-SSH stations
	// and disabled SSH configs never fall back to stale or invalid remote IDs.
	const sshRemoteId = getSessionSshRemoteId(session);

	// Narrow memoized session slice for FileTreeRow so unrelated session updates
	// (state, autoRun, changedFiles, stats, other tabs) keep the same reference
	// and preserve FileTreeRow's React.memo.
	const activeFileTabPath = session.activeFileTabId
		? session.filePreviewTabs?.find((t) => t.id === session.activeFileTabId)?.path
		: undefined;
	const fileTreeRowSession = useMemo(
		() =>
			({
				id: session.id,
				cwd: session.cwd,
				projectRoot: session.projectRoot,
				fileTreeRoot: session.fileTreeRoot,
				additionalDirectories: session.additionalDirectories,
				fileExplorerExpanded: session.fileExplorerExpanded,
				activeFileTabId: session.activeFileTabId,
				filePreviewTabs:
					session.activeFileTabId && activeFileTabPath !== undefined
						? [{ id: session.activeFileTabId, path: activeFileTabPath }]
						: undefined,
			}) as Session,
		[
			session.id,
			session.cwd,
			session.projectRoot,
			session.fileTreeRoot,
			session.additionalDirectories,
			session.fileExplorerExpanded,
			session.activeFileTabId,
			activeFileTabPath,
		]
	);

	// Current auto-refresh interval (180s default for unmigrated sessions), disabled for paired Zero-SSH stations
	const autoRefreshInterval = isPairedStation ? 0 : fileTreeAutoRefreshSeconds(session);

	// ── Flatten + Selection ────────────────────────────────────────────────────

	const { flattenedTree } = useFileTreeFlatten({
		filteredFileTree,
		fileTreeFilter,
		fileExplorerExpanded: session.fileExplorerExpanded,
		showHiddenFiles,
	});

	// Ref mirror so the memoized row renderer reads the latest tree shape
	// without being listed as a dep (avoids re-rendering every row on change).
	const flattenedTreeRef = useRef(flattenedTree);
	useEffect(() => {
		flattenedTreeRef.current = flattenedTree;
	}, [flattenedTree]);

	const { selectedPaths, selectedPathsRef, setSelectedPaths, handleRowSelectionClick } =
		useFileTreeSelection({
			sessionId: session.id,
			selectedFileIndex,
			setSelectedFileIndex,
			flattenedTreeRef,
		});

	// Drives the context menu's "Add N to Play Queue" entry. Judged by extension,
	// which is all the menu needs to decide whether to offer the action.
	const selectedMediaCount = useMemo(
		() => Array.from(selectedPaths).filter((path) => isMediaFile(path)).length,
		[selectedPaths]
	);

	// Drives the context menu's "Open N in Document Graph" entry. Counts only
	// markdown, because that is all the graph can parse - labelling the action
	// with the raw selection size would promise to graph files it will drop.
	const selectedMarkdownCount = useMemo(
		() =>
			Array.from(selectedPaths).filter((path) => {
				const lower = path.toLowerCase();
				return lower.endsWith('.md') || lower.endsWith('.markdown');
			}).length,
		[selectedPaths]
	);

	// ── Virtualizer ───────────────────────────────────────────────────────────

	const parentRef = useRef<HTMLDivElement>(null);
	const ROW_HEIGHT = phone && studio ? 42 : 28;

	const virtualizer = useVirtualizer({
		count: flattenedTree.length,
		getScrollElement: () => parentRef.current,
		estimateSize: () => ROW_HEIGHT,
		overscan: 10,
	});

	// Re-sync the virtualizer when the Files tab becomes visible (or the tree
	// repopulates). The panel is kept mounted under `display:none` so the
	// auto-refresh timer survives tab switches (see RightPanel), but while hidden
	// the scroll element measures 0×0 and the still-running auto-refresh rebuilds
	// the tree, changing row count and clamping scrollTop without emitting a
	// scroll event. TanStack only refreshes its cached scrollOffset from a real
	// scroll event, so on show the offset is stale and it paints a blank gap at
	// the top until the user scrolls.
	//
	// scrollToOffset() can't fix this: it just sets element.scrollTop, and when
	// that value is unchanged (a short tree already clamped to 0) the browser
	// emits no scroll event, so the offset never refreshes. Assign scrollOffset
	// directly to the DOM's (clamped) truth instead - it persists, so the next
	// range recompute (here via measure(), or a later ResizeObserver tick once
	// the element has real size) uses the correct offset and repaints the right
	// window immediately.
	useEffect(() => {
		if (activeRightTab !== 'files') return;
		const el = parentRef.current;
		if (!el) return;
		const raf = requestAnimationFrame(() => {
			virtualizer.scrollOffset = el.scrollTop;
			virtualizer.measure();
		});
		return () => cancelAnimationFrame(raf);
	}, [activeRightTab, flattenedTree.length, virtualizer]);

	// ── Filter ────────────────────────────────────────────────────────────────

	const { handleFilterEscape } = useFileTreeFilter({
		fileTreeFilterOpen,
		setFileTreeFilterOpen,
		setFileTreeFilter,
		lastClickedUnderFilterRef,
		setActiveFocus,
		sessionId: session.id,
		setSessions,
		flattenedTree,
		setSelectedFileIndex,
		fileTreeContainerRef,
		virtualizer,
	});

	// ── Auto-refresh ──────────────────────────────────────────────────────────

	const {
		isRefreshing,
		overlayOpen,
		overlayPosition,
		refreshButtonRef,
		handleRefresh,
		handleRefreshMouseEnter,
		handleRefreshMouseLeave,
		handleOverlayMouseEnter,
		handleOverlayMouseLeave,
		handleIntervalSelect,
	} = useAutoRefresh({
		sessionId: session.id,
		autoRefreshInterval,
		refreshFileTree,
		onAutoRefreshChange,
		onShowFlash,
		setSessions,
	});

	// ── expandFolder - shared between file ops and drag-to-move ───────────────

	const expandFolder = useCallback(
		(relativePath: string) => {
			if (!relativePath) return;
			setSessions((prev) =>
				prev.map((s) => {
					if (s.id !== session.id) return s;
					const expanded = s.fileExplorerExpanded || [];
					if (expanded.includes(relativePath)) return s;
					return { ...s, fileExplorerExpanded: [...expanded, relativePath] };
				})
			);
		},
		[session.id, setSessions]
	);

	// ── File operations (rename / create / delete) ────────────────────────────

	const {
		renameModal,
		renameValue,
		renameError,
		newFileModal,
		newFileValue,
		newFileError,
		isCreatingFile,
		deleteModal,
		isDeleting,
		openRenameModal,
		closeRenameModal,
		setRenameValue,
		handleRename,
		openNewFileModal,
		openNewFolderModal,
		closeNewFileModal,
		setNewFileValue,
		handleCreateNewFile,
		openDeleteModal,
		closeDeleteModal,
		handleDelete,
	} = useFileOperations({
		session,
		sshRemoteId,
		setSessions,
		refreshFileTree,
		expandFolder,
		onShowFlash,
	});

	// ── Drag-to-move ──────────────────────────────────────────────────────────

	const {
		dragOverFolder,
		isExternalDrag,
		internalDragActive,
		showRootReceptacle,
		moveConflict,
		isMoving,
		handleFolderDrop,
		handleFolderDragOver,
		handleFolderDragEnter,
		handleFolderDragLeave,
		handleMoveOverwriteAll,
		handleMoveAutoRenameAll,
		handleMoveSkipConflicts,
		closeMoveConflict,
		handleInternalDragStart,
		handleInternalDragEnd,
	} = useDragToMove({
		session,
		sshRemoteId,
		refreshFileTree,
		expandFolder,
		onShowFlash,
		setSelectedPaths,
	});

	// Option/Alt-drag a row out to Finder/Explorer to retrieve the real file
	// (downloads first over SSH). Separate from the in-app move/@mention drag.
	const { handleOsDragStart } = useOsFileDragOut({ session, sshRemoteId, onShowFlash });

	// ── Context menu ──────────────────────────────────────────────────────────

	const {
		contextMenu,
		multiDeleteModal,
		isMultiDeleting,
		contextMenuRef,
		contextMenuPos,
		openContextMenuAt,
		openContextMenu,
		openRootContextMenu,
		handleCopyPath,
		handleCopyFileName,
		handleDownloadFile,
		handleOpenInDefaultApp,
		handleOpenInObsidian,
		handleOpenInMaestroBrowser,
		handleOpenInExplorer,
		handleOpenNewFile,
		handleOpenNewFolder,
		handleNewAgentHere,
		handleTalkWithDocument,
		handleOpenRename,
		handleOpenDelete,
		handleFocusInGraph,
		handleGraphFolder,
		handleGraphSelection,
		autoRunStagedDocs,
		handleStageForAutoRun,
		handlePreviewFile,
		handlePreviewAllInFolder,
		handleCompressFolder,
		handlePreviewMulti,
		handleQueueMedia,
		handleOpenInDefaultAppMulti,
		handleOpenDeleteMulti,
		handleDeleteMulti,
		closeMultiDeleteModal,
	} = useFileContextMenu({
		session,
		theme,
		onShowFlash,
		onFocusFileInGraph,
		onOpenBrowserTabAt,
		handleFileClick,
		openRenameModal,
		openDeleteModal,
		openNewFileModal,
		openNewFolderModal,
		setSelectedFileIndex,
		selectedPathsRef,
		setSelectedPaths,
		refreshFileTree,
		sshRemoteId,
	});

	// ── Drag-out hint ─────────────────────────────────────────────────────────
	// True once the user presses Option/Alt with an in-tree drag already in
	// flight. The OS hand-off has to be claimed in `dragstart` (Electron's
	// startDrag cancels the HTML5 drag, so the choice is made before anyone knows
	// where the drop lands), which means pressing the key now does nothing. Rather
	// than leave the user holding a dead key, the hint says so and tells them how
	// to recover. Read from `dragover` because a keydown during a drag doesn't
	// reach us - the drag session swallows key events, but every dragover carries
	// the live modifier state.
	const [altPressedMidDrag, setAltPressedMidDrag] = useState(false);
	const handleDragOverCapture = useCallback(
		(e: React.DragEvent) => {
			// Capture phase: row and folder handlers stopPropagation, so a bubbling
			// listener would never see a drag over the tree itself.
			if (!internalDragActive) return;
			setAltPressedMidDrag(e.altKey);
		},
		[internalDragActive]
	);
	const handleRowDragEnd = useCallback(() => {
		setAltPressedMidDrag(false);
		handleInternalDragEnd();
	}, [handleInternalDragEnd]);

	const altKeySymbol = formatKey('Alt');
	const altKeyName = formatAltKeyName();

	// ── Internal drag bubble suppression ──────────────────────────────────────
	// Swallow drag-enter/leave that propagate to the app-level overlay handler
	// while a Files-panel drag is moving WITHIN the panel itself.

	const handleInternalDragBubble = (e: React.DragEvent) => {
		if (
			e.dataTransfer.types.includes(FILE_TREE_SINGLE_MIME) ||
			e.dataTransfer.types.includes(FILE_TREE_MULTI_MIME)
		) {
			e.stopPropagation();
		}
	};

	// ── Render ────────────────────────────────────────────────────────────────

	if (isPairedStation) {
		return (
			<div
				className="flex flex-col h-full relative"
				data-file-explorer
				data-paired-station-unavailable="true"
			>
				<div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center">
					<Folder className="w-8 h-8 opacity-30" style={{ color: theme.colors.textDim }} />
					<div className="text-xs leading-relaxed" style={{ color: theme.colors.textDim }}>
						{PAIRED_STATION_LOCAL_OP_UNAVAILABLE}
					</div>
				</div>
			</div>
		);
	}

	// Panel-root drop zone: OS files dropped on empty space or a file row (i.e.
	// not on a folder row, which stops propagation) import into the tree root.
	// Internal tree drags fall through to the existing bubble-suppression so we
	// don't accidentally add a move-to-root path. For a remote session the import
	// uploads the dropped local files to the remote host over SSH.
	const externalImportEnabled = true;
	const handleRootDragEnter = (e: React.DragEvent) => {
		if (externalImportEnabled && dragHasOsFiles(e.dataTransfer)) {
			handleFolderDragEnter(e, '');
			return;
		}
		handleInternalDragBubble(e);
	};
	const handleRootDragOver = (e: React.DragEvent) => {
		if (externalImportEnabled && dragHasOsFiles(e.dataTransfer)) {
			handleFolderDragOver(e, '');
		}
	};
	const handleRootDragLeave = (e: React.DragEvent) => {
		if (dragHasOsFiles(e.dataTransfer)) {
			handleFolderDragLeave(e);
			return;
		}
		handleInternalDragBubble(e);
	};
	const handleRootDrop = (e: React.DragEvent) => {
		if (externalImportEnabled && dragHasOsFiles(e.dataTransfer)) {
			handleFolderDrop(e, '');
		}
	};
	// `dragOverFolder === ''` flags "drop into the tree root". It's set both by an
	// OS-file drag over the panel background and by an in-tree drag hovering the
	// "move to root" receptacle - gate on isExternalDrag so the whole-panel import
	// outline fires only for the former; the receptacle highlights itself.
	const isRootDropTarget = dragOverFolder === '' && isExternalDrag;

	return (
		<div
			className="flex flex-col h-full relative"
			data-file-explorer
			onDragEnter={handleRootDragEnter}
			onDragOver={handleRootDragOver}
			onDragOverCapture={handleDragOverCapture}
			onDragLeave={handleRootDragLeave}
			onDrop={handleRootDrop}
			style={
				isRootDropTarget
					? {
							outline: `2px dashed ${theme.colors.accent}`,
							outlineOffset: '-4px',
							borderRadius: '6px',
							backgroundColor: `${theme.colors.accent}0d`,
						}
					: undefined
			}
		>
			{/* File Tree Filter */}
			{fileTreeFilterOpen && (
				<div className="mb-3 pt-4">
					<div className="relative">
						<input
							ref={fileTreeFilterInputRef}
							autoFocus
							type="text"
							placeholder="Filter files..."
							value={fileTreeFilter}
							onChange={(e) => setFileTreeFilter(e.target.value)}
							className="w-full pl-3 pr-14 py-2 rounded border bg-transparent outline-none text-sm"
							style={{ borderColor: theme.colors.accent, color: theme.colors.textMain }}
						/>
						<EscCloseButton
							theme={theme}
							variant="adornment"
							label="Close filter (Esc)"
							onClose={handleFilterEscape}
						/>
					</div>
				</div>
			)}

			{/* Header with CWD */}
			<div
				className="sticky top-0 z-10 text-xs font-bold pt-4 pb-2 mb-2"
				style={{ backgroundColor: theme.colors.bgSidebar }}
			>
				{/* Toolbar row */}
				<div className="flex gap-1 mb-2">
					{/* Find files */}
					<button
						onClick={() => {
							if (fileTreeFilterOpen) {
								if (fileTreeFilter.length === 0) {
									setFileTreeFilterOpen(false);
								} else {
									fileTreeFilterInputRef?.current?.focus();
								}
							} else {
								setFileTreeFilterOpen(true);
								setTimeout(() => fileTreeFilterInputRef?.current?.focus(), 0);
							}
						}}
						className="fx-btn fx-primary flex-1 flex items-center justify-center gap-1 py-0.5 px-2 rounded text-xs font-medium transition-colors hover:bg-white/10"
						style={{
							color: fileTreeFilterOpen ? theme.colors.accent : theme.colors.accent,
							border: `1px solid ${theme.colors.accent}40`,
							backgroundColor: fileTreeFilterOpen
								? `${theme.colors.accent}25`
								: `${theme.colors.accent}15`,
						}}
						title={`Find Files (${formatShortcutKeys(shortcuts.filterFiles?.keys ?? ['Meta', 'f'])})`}
					>
						{!compact && <Search className="w-3 h-3" />}
						{!iconOnly && 'Find'}
					</button>
					{/* Open in file manager. Hidden on phone Studio (no desktop file manager)
					    and where no host shell can open it. */}
					{!(phone && studio) && hostShellAvailable() && (
						<button
							onClick={() =>
								void openFolderInFileManager(
									{ path: treeRoot, sshRemoteId },
									{ sessionId: session.id }
								)
							}
							className="fx-btn flex-1 flex items-center justify-center gap-1 py-0.5 px-2 rounded text-xs font-medium transition-colors hover:bg-white/10"
							style={{
								color: theme.colors.accent,
								border: `1px solid ${theme.colors.accent}40`,
								backgroundColor: `${theme.colors.accent}15`,
							}}
							title={getOpenInLabel(window.maestro?.platform || 'darwin')}
						>
							{!compact && <FolderOpen className="w-3 h-3" />}
							{!iconOnly && 'Open'}
						</button>
					)}
					{/* Show/hide dotfiles */}
					{!dotfilesToggleHidden && (
						<button
							onClick={() => setShowHiddenFiles(!showHiddenFiles)}
							aria-pressed={showHiddenFiles}
							data-fx-active={showHiddenFiles ? 'true' : undefined}
							className="fx-btn flex-1 flex items-center justify-center gap-1 py-0.5 px-2 rounded text-xs font-medium transition-colors hover:bg-white/10"
							style={{
								color: theme.colors.accent,
								border: `1px solid ${theme.colors.accent}40`,
								backgroundColor: showHiddenFiles
									? `${theme.colors.accent}25`
									: `${theme.colors.accent}15`,
							}}
							title={showHiddenFiles ? 'Hide dotfiles' : 'Show dotfiles'}
						>
							{!compact &&
								(showHiddenFiles ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />)}
							{!iconOnly && (studio ? 'Dotfiles' : '.files')}
						</button>
					)}
					{/* Refresh */}
					<button
						ref={refreshButtonRef}
						onClick={handleRefresh}
						onMouseEnter={handleRefreshMouseEnter}
						onMouseLeave={handleRefreshMouseLeave}
						className="fx-btn flex-1 flex items-center justify-center gap-1 py-0.5 px-2 rounded text-xs font-medium transition-colors hover:bg-white/10"
						style={{
							color: theme.colors.accent,
							border: `1px solid ${theme.colors.accent}40`,
							backgroundColor:
								autoRefreshInterval > 0 ? `${theme.colors.accent}25` : `${theme.colors.accent}15`,
						}}
						title={
							autoRefreshInterval > 0
								? `Auto-refresh every ${autoRefreshInterval}s`
								: 'Refresh file tree'
						}
					>
						{!compact && <Spinner icon={RefreshCw} size={12} spinning={isRefreshing} decorative />}
						{!iconOnly && 'Refresh'}
					</button>
					{/* Expand / Collapse all - hidden on phone Studio to keep 44px labeled buttons clean. */}
					{!(phone && studio) && (
						<>
							<button
								onClick={() => expandAllFolders(session.id, session, setSessions)}
								className="flex items-center justify-center py-0.5 px-0.5 rounded text-xs font-medium transition-colors hover:bg-white/10"
								style={{
									color: theme.colors.accent,
									border: `1px solid ${theme.colors.accent}40`,
									backgroundColor: `${theme.colors.accent}15`,
								}}
								title="Expand all folders"
							>
								<div className="flex flex-col items-center -space-y-1.5">
									<ChevronUp className="w-3 h-3" />
									<ChevronDown className="w-3 h-3" />
								</div>
							</button>
							<button
								onClick={() => collapseAllFolders(session.id, setSessions)}
								className="flex items-center justify-center py-0.5 px-0.5 rounded text-xs font-medium transition-colors hover:bg-white/10"
								style={{
									color: theme.colors.accent,
									border: `1px solid ${theme.colors.accent}40`,
									backgroundColor: `${theme.colors.accent}15`,
								}}
								title="Collapse all folders"
							>
								<div className="flex flex-col items-center -space-y-1.5">
									<ChevronDown className="w-3 h-3" />
									<ChevronUp className="w-3 h-3" />
								</div>
							</button>
						</>
					)}
				</div>
				{/* Path row - doubles as a drop target for the workspace root. The path
				    points at the root working directory, so dropping a tree item (or an
				    OS file) here moves/imports it to the root, same as the bottom
				    receptacle. Uses '' as the destination, mirroring handleFolderDrop. */}
				<div
					data-file-tree-path-row
					className={`flex items-center gap-1.5 min-w-0 overflow-hidden rounded transition-colors ${phone && studio ? 'justify-start px-0.5' : 'justify-center'}`}
					onDragEnter={(e) => handleFolderDragEnter(e, '')}
					onDragOver={(e) => handleFolderDragOver(e, '')}
					onDragLeave={handleFolderDragLeave}
					onDrop={(e) => handleFolderDrop(e, '')}
					style={
						dragOverFolder === '' && !isExternalDrag
							? {
									outline: `1px dashed ${theme.colors.accent}`,
									outlineOffset: '-2px',
									backgroundColor: `${theme.colors.accent}20`,
								}
							: undefined
					}
				>
					{showTruncationWarning && truncationCollapsed && (
						<button
							type="button"
							className="flex-shrink-0 opacity-70 hover:opacity-100 transition-opacity"
							style={{ color: theme.colors.warning }}
							onClick={() => setTruncationCollapsed(false)}
							aria-label="Show file scan warning"
							title="Not all files were loaded into the file panel. Click for options."
						>
							<AlertTriangle className="w-3.5 h-3.5" />
						</button>
					)}
					<span
						className="flex-shrink-0 cursor-pointer opacity-30 hover:opacity-70 transition-opacity"
						style={{ color: theme.colors.accent }}
						onClick={async () => {
							if (await safeClipboardWrite(treeRoot)) {
								flashCopiedToClipboard(treeRoot, 'Path Copied');
							}
						}}
						title="Copy path to clipboard"
					>
						<Copy className="w-3 h-3" />
					</span>
					<FileTreeRootSwitcher session={session} theme={theme} onSelectRoot={handleSelectRoot} />
					<span
						className={`${phone && studio ? 'font-mono font-normal opacity-75' : 'opacity-50'} min-w-0 overflow-hidden whitespace-nowrap cursor-pointer`}
						style={{
							direction: 'rtl',
							textOverflow: 'ellipsis',
							textAlign: phone && studio ? 'left' : 'center',
						}}
						title={treeRoot}
						onDoubleClick={async () => {
							if (await safeClipboardWrite(treeRoot)) {
								flashCopiedToClipboard(treeRoot, 'Path Copied');
							}
						}}
					>
						<bdi>{treeRoot}</bdi>
					</span>
				</div>
				<FileTreeRootBanner session={session} theme={theme} onSelectRoot={handleSelectRoot} />
			</div>

			{/* File tree content */}
			{session.fileTreeError ? (
				<div className="flex flex-col items-center justify-center gap-3 py-8">
					<div className="text-xs text-center px-4" style={{ color: theme.colors.error }}>
						{session.fileTreeError}
					</div>
					{session.fileTreeRetryAt && session.fileTreeRetryAt > Date.now() ? (
						<RetryCountdown
							retryAt={session.fileTreeRetryAt}
							retryArmedAt={session.fileTreeRetryAt - FILE_TREE_RETRY_DELAY_MS}
							theme={theme}
							onRetryNow={() => {
								setSessions((prev) =>
									prev.map((s) => (s.id === session.id ? { ...s, fileTreeRetryAt: undefined } : s))
								);
							}}
						/>
					) : (
						<>
							{session.toolType === 'terminal' && (
								<button
									onClick={() => updateSessionWorkingDirectory(session.id, setSessions)}
									className="flex items-center gap-2 px-3 py-2 rounded border hover:bg-white/5 transition-colors text-xs"
									style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								>
									<Folder className="w-4 h-4" />
									Select New Directory
								</button>
							)}
							{session.toolType !== 'terminal' && (
								<button
									onClick={handleRefresh}
									disabled={isRefreshing}
									className="flex items-center gap-2 px-3 py-2 rounded border hover:bg-white/5 transition-colors text-xs disabled:opacity-50 disabled:cursor-not-allowed"
									style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								>
									<Spinner icon={RefreshCw} size={16} spinning={isRefreshing} decorative />
									{isRefreshing ? 'Connecting...' : 'Retry Connection'}
								</button>
							)}
						</>
					)}
				</div>
			) : (
				<>
					{session.fileTreeLoading && (
						<FileTreeLoadingProgress
							theme={theme}
							progress={session.fileTreeLoadingProgress}
							onCancel={cancelFileTreeLoad ? () => cancelFileTreeLoad(session.id) : undefined}
						/>
					)}
					{showTruncationWarning && !truncationCollapsed && (
						<FileTreeTruncatedBanner
							theme={theme}
							previousCap={session.fileTreeLoadedCap}
							maestroTruncatedCap={session.fileTreeMaestroTruncatedCap}
							isRefreshing={isRefreshing}
							pendingLoad={pendingLoad}
							onLoadMore={() =>
								startTruncatedTreeLoad(
									'more',
									resolveNextTruncationCap(
										session.fileTreeLoadedCap,
										session.fileTreeMaestroTruncatedCap
									) ?? 200_000
								)
							}
							onLoadAll={() => startTruncatedTreeLoad('all', Number.POSITIVE_INFINITY)}
							onCollapse={() => setTruncationCollapsed(true)}
						/>
					)}
					{session.fileTreeLoadStopped && !session.fileTreeLoading && (
						<div role="status" className="flex items-center justify-center gap-2 py-3 text-sm">
							File scan stopped
							<button
								type="button"
								onClick={handleRefresh}
								disabled={isRefreshing}
								style={{ color: theme.colors.accent }}
							>
								Refresh
							</button>
						</div>
					)}
					{!session.fileTreeLoading &&
						!session.fileTreeLoadStopped &&
						(!session.fileTree || session.fileTree.length === 0) &&
						!fileTreeFilter && (
							<div
								className="flex flex-col items-center justify-center gap-2 py-8"
								onContextMenu={openRootContextMenu}
							>
								<Folder className="w-8 h-8 opacity-30" style={{ color: theme.colors.textDim }} />
								<div
									className="text-xs opacity-50 text-center"
									style={{ color: theme.colors.textDim }}
								>
									No files found
								</div>
							</div>
						)}
					{flattenedTree.length > 0 && (
						<div
							ref={parentRef}
							data-file-list-scroll
							className="flex-1 min-h-0 overflow-auto"
							onContextMenu={openRootContextMenu}
						>
							<div
								style={{
									height: `${virtualizer.getTotalSize()}px`,
									width: '100%',
									position: 'relative',
								}}
							>
								{virtualizer.getVirtualItems().map((virtualRow) => {
									const item = flattenedTree[virtualRow.index];
									// Render as a stable memo'd component (identity defined at module
									// level, not inside a render), so React never sees a new component
									// type on each parent render - prevents remounting every visible row.
									return (
										<FileTreeRow
											key={item.path}
											item={item}
											virtualRow={virtualRow}
											session={fileTreeRowSession}
											theme={theme}
											activeFocus={activeFocus}
											activeRightTab={activeRightTab}
											selectedFileIndex={selectedFileIndex}
											changeMap={changeMap}
											changedAncestors={changedAncestors}
											colorBlindMode={colorBlindMode}
											dragOverFolder={dragOverFolder}
											selectedPaths={selectedPaths}
											selectedPathsRef={selectedPathsRef}
											setSelectedPaths={setSelectedPaths}
											fileExplorerIconTheme={fileExplorerIconTheme}
											fileTreeFilter={fileTreeFilter}
											htmlDoubleClickOpensInBrowser={htmlDoubleClickOpensInBrowser}
											sshRemoteId={sshRemoteId}
											isTouchPointer={isTouchPointer}
											longPressTimerRef={longPressTimerRef}
											longPressFiredRef={longPressFiredRef}
											lastClickedUnderFilterRef={lastClickedUnderFilterRef}
											setActiveFocus={setActiveFocus}
											handleRowSelectionClick={handleRowSelectionClick}
											openContextMenuAt={openContextMenuAt}
											handleContextMenu={openContextMenu}
											handleFolderDragEnter={handleFolderDragEnter}
											handleFolderDragOver={handleFolderDragOver}
											handleFolderDragLeave={handleFolderDragLeave}
											handleFolderDrop={handleFolderDrop}
											onInternalDragStart={handleInternalDragStart}
											onInternalDragEnd={handleRowDragEnd}
											onOsDragOut={handleOsDragStart}
											toggleFolder={toggleFolder}
											toggleFolderRecursive={toggleFolderRecursive}
											setSessions={setSessions}
											handleFileClick={handleFileClick}
											onOpenBrowserTabAt={onOpenBrowserTabAt}
										/>
									);
								})}
							</div>
						</div>
					)}
					{fileTreeFilter && flattenedTree.length === 0 && (
						<div className="text-xs opacity-50 italic text-center py-4">
							No files match your search
						</div>
					)}
				</>
			)}

			{/* Auto-refresh overlay */}
			{overlayOpen && overlayPosition && (
				<AutoRefreshOverlay
					theme={theme}
					position={overlayPosition}
					currentInterval={autoRefreshInterval}
					onIntervalSelect={handleIntervalSelect}
					onMouseEnter={handleOverlayMouseEnter}
					onMouseLeave={handleOverlayMouseLeave}
				/>
			)}

			{/* Mid-drag footer - mounts on the deferred dragstart tick (see
			    handleInternalDragStart: a synchronous reflow aborts the drag) and
			    unmounts on dragend. Holds the move-to-root receptacle, when the drag
			    has anywhere to land, above the drag-out hint. */}
			{internalDragActive && (
				<div className="flex-shrink-0 mt-2 flex flex-col gap-1.5 animate-in">
					{/* Move-to-root receptacle - gives items buried in subfolders a
					    target to land back at the workspace root. Mirrors the Left Bar's
					    "Drop here to ungroup" zone for UI consistency. Items already at
					    root never trigger it (the dragstart handler suppresses it when
					    every dragged item is already at root). */}
					{showRootReceptacle && (
						<div
							className="px-3 py-2 rounded border-2 border-dashed text-center text-xs flex items-center justify-center gap-1.5 transition-colors"
							onDragEnter={(e) => handleFolderDragEnter(e, '')}
							onDragOver={(e) => handleFolderDragOver(e, '')}
							onDragLeave={handleFolderDragLeave}
							onDrop={(e) => handleFolderDrop(e, '')}
							style={{
								borderColor: theme.colors.accent,
								color: theme.colors.textDim,
								backgroundColor:
									dragOverFolder === '' && !isExternalDrag
										? `${theme.colors.accent}25`
										: `${theme.colors.accent}10`,
							}}
						>
							<FolderUp className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
							Drop here to move to root
						</div>
					)}

					{/* Drag-out hint - a plain drag only reaches targets inside Maestro
					    (a folder row, the AI composer), so the one gesture that leaves
					    the app is worth saying out loud while the drag is live. Not a
					    drop target: pointer-events-none keeps it out of the way of the
					    receptacle above it and of anything the drag passes over. */}
					<div
						className="px-2.5 py-1.5 rounded text-xs-plus flex items-center justify-center gap-1.5 transition-colors pointer-events-none"
						style={{
							// Borderless and faintly tinted so it doesn't read as another
							// bordered bar next to the stats strip right below it. The
							// accent lifts when the key is pressed too late, so the hint
							// visibly answers rather than sitting there as wallpaper.
							backgroundColor: `${theme.colors.accent}${altPressedMidDrag ? '1f' : '0d'}`,
							color: altPressedMidDrag ? theme.colors.textMain : theme.colors.textDim,
						}}
					>
						{altPressedMidDrag ? (
							<>
								<AlertTriangle
									className="w-3 h-3 flex-shrink-0"
									style={{ color: theme.colors.accent }}
								/>
								<span>
									Hold {altKeyName} <strong>before</strong> the drag - drop and try again
								</span>
							</>
						) : (
							<>
								<ExternalLink
									className="w-3 h-3 flex-shrink-0"
									style={{ color: theme.colors.accent }}
								/>
								<span className="flex items-center gap-1.5">
									{altKeySymbol !== altKeyName && (
										<kbd
											className="px-1 py-px rounded text-2xs font-semibold leading-none"
											style={{
												border: `1px solid ${theme.colors.border}`,
												color: theme.colors.textMain,
											}}
										>
											{altKeySymbol}
										</kbd>
									)}
									<span>
										{altKeyName}-drag to copy out to {fileManagerName()}
									</span>
								</span>
							</>
						)}
					</div>
				</div>
			)}

			{/* Status bar. `file-stats-container` enables the container query in index.css
			    that swaps the label words for icons on narrow widths so the bar never wraps.
			    Counts show in short form (222.4K); each tooltip carries the exact number. */}
			{/* Totals arrive independently of the tree. Keep the row in the
			    desktop layout even when the first count is still in flight. */}
			{(session.fileTreeStats || (studio && !phone)) && (
				<div
					aria-hidden={!session.fileTreeStats || undefined}
					className="file-stats-container flex-shrink-0 flex items-center justify-center gap-3 px-3 py-1.5 text-xs rounded mt-3 mb-[7px] whitespace-nowrap"
					style={{
						backgroundColor: theme.colors.bgActivity,
						border: `1px solid ${theme.colors.border}`,
						color: theme.colors.textDim,
					}}
				>
					{session.fileTreeStats && (
						<>
							<span
								className="flex items-center gap-1"
								title={`${formatCount(session.fileTreeStats.fileCount)} file${session.fileTreeStats.fileCount !== 1 ? 's' : ''}`}
							>
								<FileText className="file-stats-icon w-3 h-3 shrink-0 opacity-60" />
								<span style={{ color: theme.colors.accent }}>
									{formatNumber(session.fileTreeStats.fileCount)}
								</span>
								<span className="file-stats-label opacity-60">
									file{session.fileTreeStats.fileCount !== 1 ? 's' : ''},
								</span>
							</span>
							<span
								className="flex items-center gap-1"
								title={`${formatCount(session.fileTreeStats.folderCount)} folder${session.fileTreeStats.folderCount !== 1 ? 's' : ''}`}
							>
								<Folder className="file-stats-icon w-3 h-3 shrink-0 opacity-60" />
								<span style={{ color: theme.colors.accent }}>
									{formatNumber(session.fileTreeStats.folderCount)}
								</span>
								<span className="file-stats-label opacity-60">
									folder{session.fileTreeStats.folderCount !== 1 ? 's' : ''}
								</span>
							</span>
							<span
								className="flex items-center gap-1"
								title={`Total size: ${formatSize(session.fileTreeStats.totalSize)}`}
							>
								<HardDrive className="file-stats-icon w-3 h-3 shrink-0 opacity-60" />
								<span className="file-stats-label opacity-60">Size:</span>
								<span style={{ color: theme.colors.accent }}>
									{formatSize(session.fileTreeStats.totalSize)}
								</span>
							</span>
						</>
					)}
				</div>
			)}

			{/* Context menu portal */}
			{contextMenu && (
				<FileTreeContextMenu
					theme={theme}
					contextMenu={contextMenu}
					contextMenuRef={contextMenuRef}
					contextMenuPos={contextMenuPos}
					rootPath={session.projectRoot}
					onFocusFileInGraph={onFocusFileInGraph}
					onGraphFolder={handleGraphFolder}
					onGraphSelection={handleGraphSelection}
					onOpenBrowserTabAt={onOpenBrowserTabAt}
					isMultiSelectionContext={selectedPaths.size > 1 && selectedPaths.has(contextMenu.path)}
					selectedCount={selectedPaths.size}
					selectedMediaCount={selectedMediaCount}
					selectedMarkdownCount={selectedMarkdownCount}
					onCopyPath={handleCopyPath}
					onCopyFileName={handleCopyFileName}
					onDownloadFile={handleDownloadFile}
					onOpenInDefaultApp={handleOpenInDefaultApp}
					onOpenInObsidian={handleOpenInObsidian}
					onOpenInMaestroBrowser={handleOpenInMaestroBrowser}
					onOpenInExplorer={handleOpenInExplorer}
					onOpenNewFile={handleOpenNewFile}
					onOpenNewFolder={handleOpenNewFolder}
					onNewAgentHere={handleNewAgentHere}
					voiceEnabled={voiceEnabled}
					onTalkWithDocument={handleTalkWithDocument}
					onPreviewFile={handlePreviewFile}
					onPreviewAllInFolder={handlePreviewAllInFolder}
					autoRunStagedCount={autoRunStagedDocs.length}
					onStageForAutoRun={handleStageForAutoRun}
					onCompressFolder={handleCompressFolder}
					onPreviewMulti={handlePreviewMulti}
					onQueueMedia={handleQueueMedia}
					onOpenInDefaultAppMulti={handleOpenInDefaultAppMulti}
					onOpenDeleteMulti={handleOpenDeleteMulti}
					onFocusInGraph={handleFocusInGraph}
					onOpenRename={handleOpenRename}
					onOpenDelete={handleOpenDelete}
				/>
			)}

			{/* Rename Modal */}
			{renameModal && (
				<RenameFileModal
					theme={theme}
					node={renameModal.node}
					value={renameValue}
					setValue={setRenameValue}
					error={renameError}
					onClose={closeRenameModal}
					onRename={handleRename}
				/>
			)}

			{/* Delete Confirmation Modal */}
			{deleteModal && (
				<DeleteFileModal
					theme={theme}
					node={deleteModal.node}
					itemCount={deleteModal.itemCount}
					isDeleting={isDeleting}
					onClose={closeDeleteModal}
					onDelete={handleDelete}
				/>
			)}

			{/* Multi-delete Confirmation Modal */}
			{multiDeleteModal && (
				<MultiDeleteModal
					theme={theme}
					modal={multiDeleteModal}
					isDeleting={isMultiDeleting}
					onClose={closeMultiDeleteModal}
					onDelete={handleDeleteMulti}
				/>
			)}

			{/* New File Modal */}
			{newFileModal && (
				<NewFileModal
					theme={theme}
					kind={newFileModal.kind}
					parentFolderLabel={
						newFileModal.parentFolderPath
							? `"${newFileModal.parentFolderPath}"`
							: 'the project root'
					}
					value={newFileValue}
					setValue={setNewFileValue}
					error={newFileError}
					isCreating={isCreatingFile}
					onClose={closeNewFileModal}
					onCreate={handleCreateNewFile}
				/>
			)}

			{/* Move Name-Conflict Modal */}
			{moveConflict && (
				<MoveConflictModal
					theme={theme}
					destFolderLabel={
						moveConflict.destFolderRelativePath
							? `"${moveConflict.destFolderRelativePath}"`
							: 'the project root'
					}
					conflicts={moveConflict.conflicts}
					nonConflictingCount={moveConflict.nonConflicting.length}
					isMoving={isMoving}
					operation={moveConflict.operation}
					onCancel={closeMoveConflict}
					onOverwriteAll={handleMoveOverwriteAll}
					onAutoRenameAll={handleMoveAutoRenameAll}
					onSkipConflicts={handleMoveSkipConflicts}
				/>
			)}

			{/* OS-file import overlay - explains what dropping a Finder/Explorer file
			    does, mirroring the main panel's chat-drop hint. Shown only for
			    external drags (isExternalDrag); in-tree moves get row highlighting
			    instead. `pointer-events-none` lets dragover/drop pass through to the
			    folder rows underneath so the target still resolves. */}
			{isExternalDrag && dragOverFolder !== null && (
				<div
					className="absolute inset-0 z-50 flex items-center justify-center pointer-events-none"
					style={{ backgroundColor: `${theme.colors.accent}20` }}
				>
					<div
						className="rounded-xl border-2 border-dashed p-6 flex flex-col items-center gap-2 mx-4 text-center"
						style={{
							borderColor: theme.colors.accent,
							backgroundColor: `${theme.colors.bgMain}ee`,
						}}
					>
						<FolderInput className="w-12 h-12" style={{ color: theme.colors.accent }} />
						<span className="text-base font-medium" style={{ color: theme.colors.textMain }}>
							Drop to import
						</span>
						<span className="text-sm" style={{ color: theme.colors.textDim }}>
							{dragOverFolder
								? `Copies into "${getBasename(dragOverFolder)}".`
								: 'Copies into this workspace.'}{' '}
							Originals stay where they are.
						</span>
					</div>
				</div>
			)}
		</div>
	);
}

export const FileExplorerPanel = memo(FileExplorerPanelInner);
