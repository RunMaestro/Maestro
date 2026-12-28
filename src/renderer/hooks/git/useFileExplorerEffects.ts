/**
 * useFileExplorerEffects - extracted from App.tsx (Phase 2.6)
 *
 * Owns all file-explorer side effects and keyboard navigation:
 *   - Scroll position restore on session switch
 *   - Flat file list computation (keyboard-navigable list)
 *   - Pending jump path handler (/jump command)
 *   - Scroll to selected file on keyboard navigation
 *   - File explorer keyboard navigation (arrow keys, enter, etc.)
 *   - handleMainPanelFileClick (open [[wiki]] and path links)
 *   - stableFileTree memo (prevents re-renders)
 *
 * Reads from: sessionStore, uiStore, fileExplorerStore
 */

import { useEffect, useMemo, useCallback } from 'react';
import type { Session } from '../../types';
import type { FileNode } from '../../types/fileTree';
import { useSessionStore, selectActiveSession } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { useFileExplorerStore } from '../../stores/fileExplorerStore';
import { workingDirectoryFileTree } from '../../utils/fileTreeRoot';
import { shouldOpenExternally, flattenTree, type FlatTreeNode } from '../../utils/fileExplorer';
import { useLayerStack } from '../../contexts/LayerStackContext';
import { captureException } from '../../utils/sentry';
import { resolveFileReference } from '../../utils/fileLinks/resolve';
import { getBasename } from '../../../shared/formatters';
import { isTextInputTarget } from '../../utils/messageScrollNavigation';
import { readPathForOpen, revealPathInFileTree } from '../../services/fileTreeReveal';
import {
	openFileInDefaultApp,
	openFolderInFileManager,
	resolveOpenSource,
} from '../../services/fileActions';
import type { FileLinkClickOptions } from '../../utils/fileLinks/clickOptions';
import { getSessionSshRemoteId } from '../../utils/sessionHelpers';

// ============================================================================
// Dependencies interface
// ============================================================================

export interface UseFileExplorerEffectsDeps {
	/** Sessions ref for non-reactive access in callbacks */
	sessionsRef: React.MutableRefObject<Session[]>;
	/** Active session ID ref for non-reactive access in callbacks */
	activeSessionIdRef: React.MutableRefObject<string>;
	/** File tree container ref for scroll position management */
	fileTreeContainerRef: React.RefObject<HTMLDivElement | null>;
	/** Keyboard navigation flag ref (shared with useInputHandlers) */
	fileTreeKeyboardNavRef: React.MutableRefObject<boolean>;
	/** Filtered file tree from useFileTreeManagement */
	filteredFileTree: FileNode[];
	/** Whether tab completion dropdown is open */
	tabCompletionOpen: boolean;
	/** Toggle folder expand/collapse in file tree */
	toggleFolder: (path: string, sessionId: string, setSessions: any) => void;
	/** Handle file click from file tree */
	handleFileClick: (item: FlatTreeNode, fullPath: string) => void;
	/** Open a file in a tab */
	handleOpenFileTab: (
		fileData: {
			path: string;
			name: string;
			content: string;
			sshRemoteId?: string;
			lastModified?: number;
			pendingScrollToHeading?: string;
		},
		options?: { openInNewTab?: boolean; targetSessionId?: string }
	) => void;
}

// ============================================================================
// Return type
// ============================================================================

export interface UseFileExplorerEffectsReturn {
	/** Stable file tree reference (prevents re-renders) */
	stableFileTree: FileNode[];
	/** Handle click on [[wiki]] links and file paths in markdown */
	handleMainPanelFileClick: (relativePath: string, options?: FileLinkClickOptions) => Promise<void>;
}

// ============================================================================
// Hook
// ============================================================================

export function useFileExplorerEffects(
	deps: UseFileExplorerEffectsDeps
): UseFileExplorerEffectsReturn {
	const {
		sessionsRef,
		activeSessionIdRef,
		fileTreeContainerRef,
		fileTreeKeyboardNavRef,
		filteredFileTree,
		tabCompletionOpen,
		toggleFolder,
		handleFileClick,
		handleOpenFileTab,
	} = deps;

	// --- Store subscriptions ---
	// PERF: Never useSessionStore(selectActiveSession). Streamed logs/tokens would
	// wake App via this hook. Subscribe only to file-explorer fields needed for
	// tree flatten / jump / keyboard expand state. Use the resolved agent id
	// (same fallback as selectActiveSession) so jump clear / toggleFolder match
	// the session those fields came from.
	const activeSessionId = useSessionStore((s) => selectActiveSession(s)?.id);
	// Chat links resolve against the working directory, so they read the tree
	// only while it describes that directory (not an additional one the Files
	// panel is browsing). See workingDirectoryFileTree().
	const fileTree = useSessionStore((s) => {
		const session = selectActiveSession(s);
		return session ? workingDirectoryFileTree(session) : undefined;
	});
	const fileExplorerExpanded = useSessionStore((s) => selectActiveSession(s)?.fileExplorerExpanded);
	const pendingJumpPath = useSessionStore((s) => selectActiveSession(s)?.pendingJumpPath);
	const setSessions = useMemo(() => useSessionStore.getState().setSessions, []);

	const activeFocus = useUIStore((s) => s.activeFocus);
	const activeRightTab = useUIStore((s) => s.activeRightTab);
	const setActiveFocus = useMemo(() => useUIStore.getState().setActiveFocus, []);
	const showHiddenFiles = useSettingsStore((s) => s.showHiddenFiles);

	const selectedFileIndex = useFileExplorerStore((s) => s.selectedFileIndex);
	const flatFileList = useFileExplorerStore((s) => s.flatFileList);
	const setSelectedFileIndex = useMemo(
		() => useFileExplorerStore.getState().setSelectedFileIndex,
		[]
	);
	const setFilteredFileTree = useMemo(
		() => useFileExplorerStore.getState().setFilteredFileTree,
		[]
	);
	const setFlatFileList = useMemo(() => useFileExplorerStore.getState().setFlatFileList, []);
	const setSelectedPaths = useMemo(() => useFileExplorerStore.getState().setSelectedPaths, []);
	const setSelectionAnchorIndex = useMemo(
		() => useFileExplorerStore.getState().setSelectionAnchorIndex,
		[]
	);

	const { hasOpenModal } = useLayerStack();

	// ====================================================================
	// stableFileTree - prevents FilePreview re-renders during agent activity
	// ====================================================================

	const stableFileTree = useMemo(() => fileTree || [], [fileTree]);

	// ====================================================================
	// handleMainPanelFileClick - open [[wiki]] and path links in markdown
	// ====================================================================

	const handleMainPanelFileClick = useCallback(
		async (relativePath: string, options?: FileLinkClickOptions) => {
			const currentSession = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
			if (!currentSession) return;
			const fullPath = resolveFileReference(currentSession.fullPath, relativePath);
			const filename = getBasename(fullPath);

			// Get SSH remote ID
			const sshRemoteId = getSessionSshRemoteId(currentSession);

			// A file Maestro cannot preview (PDF, etc.) opens in this machine's
			// default app in every mode; a remote one is fetched first.
			if (shouldOpenExternally(filename)) {
				await openFileInDefaultApp({ path: fullPath, sshRemoteId });
				return;
			}

			try {
				// Media plays from this disk only, so a remote media file is read
				// from its fetched local copy. Everything else reads in place.
				const source = await resolveOpenSource({ path: fullPath, sshRemoteId }, filename);
				const target = await readPathForOpen(source.path, source.sshRemoteId);
				if (!target) return;
				if (target.kind === 'directory') {
					// A folder has no preview: take the user to it in the Files panel.
					// One outside the tree can't be shown there, so it opens in the file
					// manager (a remote folder, which has none here, says so instead).
					if (!revealPathInFileTree(currentSession.id, fullPath, { focus: true })) {
						await openFolderInFileManager(
							{ path: fullPath, sshRemoteId },
							{ sessionId: currentSession.id }
						);
					}
					return;
				}
				const { content, lastModified } = target;
				handleOpenFileTab(
					{
						path: source.path,
						name: filename,
						content,
						sshRemoteId: source.sshRemoteId,
						lastModified,
						pendingScrollToHeading: options?.heading,
					},
					{ openInNewTab: options?.openInNewTab ?? false }
				);
				setActiveFocus('main');
			} catch (error) {
				captureException(error, {
					extra: {
						fullPath,
						filename,
						sshRemoteId,
						operation: 'file-open',
					},
				});
			}
		},
		[handleOpenFileTab, sessionsRef, activeSessionIdRef, setActiveFocus]
	);

	// ====================================================================
	// Effect: Restore file tree scroll position on session switch
	// ====================================================================

	useEffect(() => {
		const activeSession = selectActiveSession(useSessionStore.getState());
		const target = activeSession?.fileExplorerScrollPos;
		if (target === undefined) return;
		const rafId = requestAnimationFrame(() => {
			const el = fileTreeContainerRef.current;
			if (el && el.scrollTop !== target) {
				el.scrollTop = target;
			}
		});
		return () => cancelAnimationFrame(rafId);
	}, [activeSessionId]); // Only restore on session switch

	// ====================================================================
	// Effect: Update flat file list when tree/expanded/filter/hidden changes
	// ====================================================================

	useEffect(() => {
		if (!fileExplorerExpanded || filteredFileTree.length === 0) {
			const cur = useFileExplorerStore.getState();
			if (cur.filteredFileTree.length > 0) setFilteredFileTree([]);
			if (cur.flatFileList.length > 0) setFlatFileList([]);
			return;
		}
		const expandedSet = new Set(fileExplorerExpanded);

		// Structural-sharing hidden file filter: only allocate a new array/node
		// when a directory actually contains a hidden child to omit.
		const filterHiddenFiles = (nodes: FileNode[]): FileNode[] => {
			if (showHiddenFiles) return nodes;
			let changed = false;
			const out: FileNode[] = [];
			for (let i = 0; i < nodes.length; i++) {
				const node = nodes[i];
				if (node.name.startsWith('.') && node.name !== '.maestro') {
					changed = true;
					continue;
				}
				if (node.children) {
					const filteredChildren = filterHiddenFiles(node.children);
					if (filteredChildren !== node.children) {
						changed = true;
						out.push({ ...node, children: filteredChildren });
						continue;
					}
				}
				out.push(node);
			}
			return changed ? out : nodes;
		};

		const displayTree = filterHiddenFiles(filteredFileTree);
		const newFlatList = flattenTree(displayTree, expandedSet);

		// Preserve selection identity by path (not index)
		const { flatFileList: oldList, selectedFileIndex: oldIndex } = useFileExplorerStore.getState();
		const selectedPath = oldList[oldIndex]?.fullPath;
		if (selectedPath) {
			const newIndex = newFlatList.findIndex((item) => item.fullPath === selectedPath);
			if (newIndex >= 0) {
				setSelectedFileIndex(newIndex);
			} else {
				setSelectedFileIndex(Math.min(oldIndex, Math.max(0, newFlatList.length - 1)));
			}
		}

		setFilteredFileTree(filteredFileTree);
		setFlatFileList(newFlatList);
	}, [fileExplorerExpanded, filteredFileTree, showHiddenFiles]);

	// ====================================================================
	// Effect: Select the row a reveal asked for (revealPathInFileTree)
	// ====================================================================

	useEffect(() => {
		if (pendingJumpPath === undefined || flatFileList.length === 0 || !activeSessionId) return;

		const targetIndex =
			pendingJumpPath === ''
				? 0
				: flatFileList.findIndex((item) => item.fullPath === pendingJumpPath);
		// Not in the list yet: the reveal just expanded its ancestors, and a folder
		// past the scan depth cap only appears once the rescan that expansion
		// triggers lands. Keep the request until the row exists.
		if (targetIndex === -1) return;

		fileTreeKeyboardNavRef.current = true;
		setSelectedFileIndex(targetIndex);
		// A reveal that moved the app's focus to the Files tab moves real DOM focus
		// with it, so arrow keys and Enter drive the tree rather than the chat.
		const ui = useUIStore.getState();
		if (ui.activeFocus === 'right' && ui.activeRightTab === 'files') {
			requestAnimationFrame(() => fileTreeContainerRef.current?.focus());
		}

		// Clear the pending jump path
		setSessions((prev) =>
			prev.map((s) => (s.id === activeSessionId ? { ...s, pendingJumpPath: undefined } : s))
		);
	}, [pendingJumpPath, flatFileList, activeSessionId]);

	// ====================================================================
	// Effect: Scroll to selected file on keyboard navigation
	// ====================================================================

	useEffect(() => {
		if (!fileTreeKeyboardNavRef.current) return;
		fileTreeKeyboardNavRef.current = false;

		const shouldScroll =
			(activeFocus === 'right' && activeRightTab === 'files') ||
			(tabCompletionOpen && activeRightTab === 'files');
		if (!shouldScroll) return;

		requestAnimationFrame(() => {
			const container = fileTreeContainerRef.current;
			if (!container) return;

			const selectedElement = container.querySelector(
				`[data-file-index="${selectedFileIndex}"]`
			) as HTMLElement;

			if (selectedElement) {
				selectedElement.scrollIntoView({
					behavior: 'auto',
					block: 'center',
					inline: 'nearest',
				});
			}
		});
	}, [selectedFileIndex, activeFocus, activeRightTab, flatFileList, tabCompletionOpen]);

	// ====================================================================
	// Effect: File explorer keyboard navigation
	// ====================================================================

	useEffect(() => {
		const handleFileExplorerKeys = (e: KeyboardEvent) => {
			if (hasOpenModal()) return;

			// `activeFocus` is app state, not DOM focus, and the two can disagree:
			// a shortcut can point the app at the Files tab while the caret is still
			// in the markdown editor or a text field. Without this check, Enter typed
			// into that editor also opened whatever row the tree had selected, and
			// the arrow keys drove the tree alongside the caret. Real focus wins.
			if (isTextInputTarget(e.target)) return;

			if (activeFocus !== 'right' || activeRightTab !== 'files' || flatFileList.length === 0)
				return;
			if (!activeSessionId) return;

			const expandedFolders = new Set(fileExplorerExpanded || []);

			// Collapse the multi-selection and re-anchor at `index`. Called by every
			// non-extending move (plain/Cmd/Option arrows, ArrowLeft-to-parent) so the
			// next Shift+Arrow starts a fresh range from where the cursor now sits.
			const reanchorTo = (index: number) => {
				setSelectionAnchorIndex(index);
				if (useFileExplorerStore.getState().selectedPaths.size > 0) {
					setSelectedPaths(new Set());
				}
			};

			// Cmd+Arrow: jump to top/bottom
			if ((e.metaKey || e.ctrlKey) && e.key === 'ArrowUp') {
				e.preventDefault();
				fileTreeKeyboardNavRef.current = true;
				setSelectedFileIndex(0);
				reanchorTo(0);
			} else if ((e.metaKey || e.ctrlKey) && e.key === 'ArrowDown') {
				e.preventDefault();
				fileTreeKeyboardNavRef.current = true;
				const last = flatFileList.length - 1;
				setSelectedFileIndex(last);
				reanchorTo(last);
			}
			// Shift+Arrow: extend the multi-selection by one row (Finder/Explorer
			// range select). The anchor is the row focused when the extension began;
			// the cursor (selectedFileIndex) moves and the range [anchor, cursor] is
			// selected. Non-extending moves above re-anchor, so each Shift run pivots
			// from the cursor's resting position.
			else if (e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
				e.preventDefault();
				fileTreeKeyboardNavRef.current = true;
				const len = flatFileList.length;
				const storedAnchor = useFileExplorerStore.getState().selectionAnchorIndex;
				const anchor = storedAnchor >= 0 && storedAnchor < len ? storedAnchor : selectedFileIndex;
				if (anchor !== storedAnchor) setSelectionAnchorIndex(anchor);
				const cursor = Math.max(
					0,
					Math.min(len - 1, selectedFileIndex + (e.key === 'ArrowDown' ? 1 : -1))
				);
				setSelectedFileIndex(cursor);
				const start = Math.min(anchor, cursor);
				const end = Math.max(anchor, cursor);
				const next = new Set<string>();
				for (let i = start; i <= end; i++) {
					const item = flatFileList[i];
					if (item) next.add(item.fullPath);
				}
				setSelectedPaths(next);
			}
			// Option+Arrow: page up/down (10 items)
			else if (e.altKey && e.key === 'ArrowUp') {
				e.preventDefault();
				fileTreeKeyboardNavRef.current = true;
				const next = Math.max(0, selectedFileIndex - 10);
				setSelectedFileIndex(next);
				reanchorTo(next);
			} else if (e.altKey && e.key === 'ArrowDown') {
				e.preventDefault();
				fileTreeKeyboardNavRef.current = true;
				const next = Math.min(flatFileList.length - 1, selectedFileIndex + 10);
				setSelectedFileIndex(next);
				reanchorTo(next);
			}
			// Regular Arrow: move one item
			else if (e.key === 'ArrowUp') {
				e.preventDefault();
				fileTreeKeyboardNavRef.current = true;
				const next = Math.max(0, selectedFileIndex - 1);
				setSelectedFileIndex(next);
				reanchorTo(next);
			} else if (e.key === 'ArrowDown') {
				e.preventDefault();
				fileTreeKeyboardNavRef.current = true;
				const next = Math.min(flatFileList.length - 1, selectedFileIndex + 1);
				setSelectedFileIndex(next);
				reanchorTo(next);
			} else if (e.key === 'ArrowLeft') {
				e.preventDefault();
				const selectedItem = flatFileList[selectedFileIndex];
				if (selectedItem?.isFolder && expandedFolders.has(selectedItem.fullPath)) {
					toggleFolder(selectedItem.fullPath, activeSessionId, setSessions);
				} else if (selectedItem) {
					const parentPath = selectedItem.fullPath.substring(
						0,
						selectedItem.fullPath.lastIndexOf('/')
					);
					if (parentPath && expandedFolders.has(parentPath)) {
						toggleFolder(parentPath, activeSessionId, setSessions);
						const parentIndex = flatFileList.findIndex((item) => item.fullPath === parentPath);
						if (parentIndex >= 0) {
							fileTreeKeyboardNavRef.current = true;
							setSelectedFileIndex(parentIndex);
							reanchorTo(parentIndex);
						}
					}
				}
			} else if (e.key === 'ArrowRight') {
				e.preventDefault();
				const selectedItem = flatFileList[selectedFileIndex];
				if (selectedItem?.isFolder && !expandedFolders.has(selectedItem.fullPath)) {
					toggleFolder(selectedItem.fullPath, activeSessionId, setSessions);
				}
			} else if (e.key === 'Enter') {
				e.preventDefault();
				const selectedItem = flatFileList[selectedFileIndex];
				if (selectedItem) {
					if (selectedItem.isFolder) {
						toggleFolder(selectedItem.fullPath, activeSessionId, setSessions);
					} else {
						handleFileClick(selectedItem, selectedItem.fullPath);
					}
				}
			}
		};

		window.addEventListener('keydown', handleFileExplorerKeys);
		return () => window.removeEventListener('keydown', handleFileExplorerKeys);
	}, [
		activeFocus,
		activeRightTab,
		flatFileList,
		selectedFileIndex,
		activeSessionId,
		fileExplorerExpanded,
		setSessions,
		toggleFolder,
		handleFileClick,
		hasOpenModal,
		setSelectedPaths,
		setSelectionAnchorIndex,
	]);

	// ====================================================================
	// Return
	// ====================================================================

	return {
		stableFileTree,
		handleMainPanelFileClick,
	};
}
