import { useMemo, useCallback } from 'react';
import type { Session, FilePreviewTab } from '../../types';
import { selectSessionById, updateFileTab, useSessionStore } from '../../stores/sessionStore';
import { getFileTabFileName } from '../../utils/tabHelpers';
import { requestFileTreeRefresh } from '../../utils/fileTreeRefresh';
import { recordJourney } from '../../services/userJourney';
import { countLineChanges } from '../../../shared/lineChanges';
import { getBasename } from '../../../shared/formatters';
import { draftWrittenElsewhere } from '../tabs/internal/filePreviewTabHelpers';

/** How a save names a file in its refusal: the folder is noise, an untitled tab has no name. */
const fileLabel = (path: string): string => (path ? `"${getBasename(path)}"` : 'an untitled file');

interface UseFilePreviewHandlersParams {
	activeSession: Session | null;
	activeFileTabId: string | null | undefined;
	activeFileTab: FilePreviewTab | null | undefined;
	onFileTabClose?: (tabId: string) => void;
	onFileTabEditModeChange?: (tabId: string, editMode: boolean) => void;
	onFileTabEditContentChange?: (
		tabId: string,
		editContent: string | undefined,
		savedContent?: string,
		savedMtime?: number
	) => void;
	onFileTabScrollPositionChange?: (tabId: string, scrollTop: number) => void;
	onFileTabSearchQueryChange?: (tabId: string, searchQuery: string) => void;
	onReloadFileTab?: (tabId: string) => void;
}

/**
 * Memoized file preview callbacks and derived values.
 *
 * All callbacks delegate to parent-provided handlers with the active file tab ID
 * pre-applied, preventing unnecessary prop drilling of the tab ID.
 */
export function useFilePreviewHandlers({
	activeSession,
	activeFileTabId,
	activeFileTab,
	onFileTabClose,
	onFileTabEditModeChange,
	onFileTabEditContentChange,
	onFileTabScrollPositionChange,
	onFileTabSearchQueryChange,
	onReloadFileTab,
}: UseFilePreviewHandlersParams) {
	// Memoized props for FilePreview to prevent re-renders that cause image flickering
	// The file object must be stable - recreating it on each render causes the <img> to remount
	const memoizedFilePreviewFile = useMemo(() => {
		if (!activeFileTab) return null;
		return {
			name: getFileTabFileName(activeFileTab),
			content: activeFileTab.content,
			path: activeFileTab.path,
		};
	}, [activeFileTab?.name, activeFileTab?.extension, activeFileTab?.content, activeFileTab?.path]);

	const handleFilePreviewClose = useCallback(() => {
		if (activeFileTabId) {
			onFileTabClose?.(activeFileTabId);
		}
	}, [activeFileTabId, onFileTabClose]);

	const handleFilePreviewEditModeChange = useCallback(
		(editMode: boolean) => {
			if (activeFileTabId) {
				onFileTabEditModeChange?.(activeFileTabId, editMode);
			}
		},
		[activeFileTabId, onFileTabEditModeChange]
	);

	// Memoize sshRemoteId to prevent object recreation - defined early so save handler can use it
	const filePreviewSshRemoteId = useMemo(
		() =>
			activeSession?.sshRemoteId ||
			(activeSession?.sessionSshRemoteConfig?.enabled
				? activeSession.sessionSshRemoteConfig.remoteId
				: undefined) ||
			undefined,
		[
			activeSession?.sshRemoteId,
			activeSession?.sessionSshRemoteConfig?.enabled,
			activeSession?.sessionSshRemoteConfig?.remoteId,
		]
	);

	const handleFilePreviewSave = useCallback(
		async (path: string, content: string): Promise<boolean> => {
			// The tab as the store holds it right now. Read here, not a dep, so this
			// callback is not rebuilt on every keystroke.
			const readStoreTab = () =>
				activeSession?.id
					? selectSessionById(activeSession.id)(useSessionStore.getState())?.filePreviewTabs.find(
							(tab) => tab.id === activeFileTabId
						)
					: undefined;

			// Unsaved edits are typed for ONE file. If the tab shows another by now
			// (Back, then Cmd+S, once wrote the draft over the file just opened),
			// refuse before any dialog or write: the caller's catch raises the toast.
			const currentStoreTab = readStoreTab();
			if (
				currentStoreTab &&
				(currentStoreTab.loadError ||
					(currentStoreTab.contentEvicted === true && currentStoreTab.editContent === undefined))
			) {
				throw new Error('Cannot save while file content has not been loaded from disk.');
			}
			const draftFile = draftWrittenElsewhere(currentStoreTab, path);
			if (draftFile !== undefined) {
				throw new Error(
					`These edits were made in ${fileLabel(draftFile)}, not in ${fileLabel(path)}. Nothing was saved.`
				);
			}

			let savePath = path;

			// Untitled file - prompt for save location
			if (!path) {
				const chosen = await window.maestro.dialog.saveFile({
					title: 'Save File',
					defaultPath: activeSession?.fullPath ? `${activeSession.fullPath}/Untitled` : undefined,
				});
				if (!chosen) return false; // User cancelled
				savePath = chosen;
			} else {
				// Existing file: the cached path may be stale if the file was moved,
				// renamed, or deleted on disk since it was opened. A blind writeFile
				// would silently recreate a ghost at the old location. Stat first; if
				// it's gone, prompt for a destination instead of resurrecting it.
				// stat returns null for a missing path (ENOENT) and throws only on a
				// genuine error. Let a throw fail the save: over SSH it means the host
				// is unreachable ("Unable to connect to ... over SSH"), and reading that
				// as "file deleted" offered a LOCAL save dialog for a remote file.
				const st = await window.maestro.fs.stat(path, filePreviewSshRemoteId);
				if (!st) {
					const chosen = await window.maestro.dialog.saveFile({
						title: 'File moved or deleted on disk - choose where to save',
						defaultPath: path,
					});
					if (!chosen) return false; // User cancelled
					savePath = chosen;
				}
			}

			await window.maestro.fs.writeFile(savePath, content, filePreviewSshRemoteId);

			// The tab still holds the bytes it loaded or last saved, which is what
			// this save replaced on disk. Counts only: the journey never stores
			// content.
			if (activeSession?.id) {
				const previousContent = readStoreTab()?.content ?? '';
				recordJourney(activeSession.id, {
					kind: 'file.save',
					target: savePath,
					...(activeFileTabId ? { tabId: activeFileTabId } : {}),
					...countLineChanges(previousContent, content),
				});
			}

			// Stamp the tab with the mtime our own write just produced. The tab's
			// lastModified is what the change poller compares the disk against, so a
			// tab left holding its pre-save timestamp reports "File changed on disk"
			// for a change it made itself - every time FilePreview remounts.
			let savedMtime = Date.now();
			try {
				const st = await window.maestro.fs.stat(savePath, filePreviewSshRemoteId);
				if (st?.modifiedAt) savedMtime = new Date(st.modifiedAt).getTime();
			} catch {
				// Non-critical: the wall clock is never earlier than the write, so the
				// worst case is that a later external edit goes unnoticed for a moment.
			}

			if (activeFileTabId) {
				// Path changed (untitled save, or redirect after a move/delete): refresh
				// the tab's metadata so it now tracks the real on-disk location.
				if (savePath !== path) {
					const fileName = savePath.split('/').pop() || 'Untitled';
					const ext = fileName.includes('.') ? '.' + fileName.split('.').pop() : '';
					const nameWithoutExt = ext ? fileName.slice(0, -ext.length) : fileName;
					const sessionId = activeSession?.id;
					if (sessionId) {
						updateFileTab(sessionId, activeFileTabId, (tab) => ({
							...tab,
							path: savePath,
							name: nameWithoutExt,
							extension: ext,
							content,
							editContent: undefined,
							lastModified: savedMtime,
						}));
					}

					// A file just landed at a new on-disk location (untitled save, or
					// redirect after a move/delete). The Files panel won't show it until
					// its next refresh, so nudge the tree to pick it up now.
					requestFileTreeRefresh(sessionId);
				} else {
					onFileTabEditContentChange?.(activeFileTabId, undefined, content, savedMtime);
				}
			}
			return true;
		},
		[
			activeFileTabId,
			activeSession?.id,
			activeSession?.fullPath,
			onFileTabEditContentChange,
			filePreviewSshRemoteId,
		]
	);

	// Compute cwd for FilePreview - memoized to prevent recalculation on every render
	const filePreviewCwd = useMemo(() => {
		if (!activeSession?.fullPath || !activeFileTab?.path) return '';
		const fullPathWithSep = activeSession.fullPath.endsWith('/')
			? activeSession.fullPath
			: activeSession.fullPath + '/';
		if (
			!activeFileTab.path.startsWith(fullPathWithSep) &&
			activeFileTab.path !== activeSession.fullPath
		)
			return '';
		const relativePath = activeFileTab.path.slice(fullPathWithSep.length);
		const lastSlash = relativePath.lastIndexOf('/');
		return lastSlash > 0 ? relativePath.slice(0, lastSlash) : '';
	}, [activeSession?.fullPath, activeFileTab?.path]);

	const handleFilePreviewEditContentChange = useCallback(
		(content: string) => {
			if (activeFileTabId && activeFileTab) {
				const hasChanges = content !== activeFileTab.content;
				onFileTabEditContentChange?.(activeFileTabId, hasChanges ? content : undefined);
			}
		},
		[activeFileTabId, activeFileTab?.content, onFileTabEditContentChange]
	);

	const handleFilePreviewScrollPositionChange = useCallback(
		(scrollTop: number) => {
			if (activeFileTabId) {
				onFileTabScrollPositionChange?.(activeFileTabId, scrollTop);
			}
		},
		[activeFileTabId, onFileTabScrollPositionChange]
	);

	const handleFilePreviewSearchQueryChange = useCallback(
		(query: string) => {
			if (activeFileTabId) {
				onFileTabSearchQueryChange?.(activeFileTabId, query);
			}
		},
		[activeFileTabId, onFileTabSearchQueryChange]
	);

	const handleFilePreviewReload = useCallback(() => {
		if (activeFileTabId) {
			onReloadFileTab?.(activeFileTabId);
		}
	}, [activeFileTabId, onReloadFileTab]);

	return {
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
	};
}
