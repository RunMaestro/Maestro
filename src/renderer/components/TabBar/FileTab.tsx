import React, { useState, useCallback, useEffect, useRef, memo, useMemo } from 'react';
import {
	Pencil,
	Edit2,
	Copy,
	Clipboard,
	ExternalLink,
	FolderOpen,
	FileText,
	BookText,
	Share2,
} from 'lucide-react';
import type { FilePreviewTab, Theme } from '../../types';
import { getExtensionColor } from '../../utils/extensionColors';
import { getRevealLabel } from '../../utils/platformUtils';
import { safeClipboardWrite } from '../../utils/clipboard';
import { getTabKindColor } from './tabBarUtils';
import { useSettingsStore } from '../../stores/settingsStore';
import { useTabStore } from '../../stores/tabStore';
import { isGistPublishableFile } from '../FilePreview/filePreviewUtils';
import { hostShellAvailable, openFileForUserLabel } from '../../services/hostShell';
import {
	openFileInDefaultApp,
	openFileInObsidian,
	revealInFileManager,
} from '../../services/fileActions';
import { useCanOpenInObsidian } from '../../hooks/file/useCanOpenInObsidian';
import { TabChipShell } from './TabChipShell';
import {
	TabOverlayDivider,
	TabOverlayMenu,
	TabOverlayMenuItem,
	TabStandardOverlayActions,
} from './TabOverlayMenu';

/**
 * Props for the FileTab component.
 * Similar to TabProps but tailored for file preview tabs.
 */
export interface FileTabProps {
	tab: FilePreviewTab;
	isActive: boolean;
	theme: Theme;
	/** Stable callback - receives tabId as first argument */
	onSelect: (tabId: string) => void;
	/** Stable callback - receives tabId as first argument */
	onClose: (tabId: string) => void;
	/** Stable callback - receives tabId and event */
	onDragStart: (tabId: string, e: React.DragEvent) => void;
	/** Stable callback - receives tabId and event */
	onDragOver: (tabId: string, e: React.DragEvent) => void;
	onDragEnd: () => void;
	/** Stable callback - receives tabId and event */
	onDrop: (tabId: string, e: React.DragEvent) => void;
	isDragging: boolean;
	isDragOver: boolean;
	registerRef?: (el: HTMLDivElement | null) => void;
	/** Stable callback - receives tabId - opens the rename modal for this file tab */
	onRename?: (tabId: string) => void;
	/** Stable callback - receives tabId */
	/** Park this tab until a chosen moment. Omitted when snoozing is unavailable. */
	onSnooze?: (tabId: string) => void;
	onMoveToFirst?: (tabId: string) => void;
	/** Stable callback - receives tabId */
	onMoveToLast?: (tabId: string) => void;
	/** Is this the first tab? */
	isFirstTab?: boolean;
	/** Is this the last tab? */
	isLastTab?: boolean;
	/**
	 * Publish this file's contents as a GitHub Gist. Omitted when the gh CLI is
	 * unavailable; the entry hides itself for files a gist cannot carry.
	 */
	onPublishGist?: (tabId: string) => void;
	/** Stable callback - receives tabId - closes all tabs except this one */
	onCloseOtherTabs?: (tabId: string) => void;
	/** Stable callback - receives tabId - closes tabs to the left */
	onCloseTabsLeft?: (tabId: string) => void;
	/** Stable callback - receives tabId - closes tabs to the right */
	onCloseTabsRight?: (tabId: string) => void;
	/** Total number of unified tabs */
	totalTabs?: number;
	/** Tab index in the full unified list (0-based) */
	tabIndex?: number;
	/** Whether colorblind-friendly colors should be used for extension badges */
	colorBlindMode?: boolean;
	/** Shortcut hint badge number (1-9 for Cmd+1-9, 0 for Cmd+0/last tab) */
	shortcutHint?: number | null;
	/**
	 * The SSH remote the owning agent's files live on. Changes only the transport:
	 * the tab's OS actions fetch the file to this machine first.
	 */
	sshRemoteId?: string;
	/**
	 * Disambiguated label to show instead of the bare filename, e.g. `ioc/service`
	 * when another open tab shares the same name. Falls back to `tab.name`.
	 */
	displayName?: string;
}

/**
 * Individual file tab component for file preview tabs.
 * Similar to AI Tab but with file-specific rendering:
 * - Shows filename without extension as label
 * - Displays extension as a colored badge
 * - Shows pencil icon when tab has unsaved edits
 * - Includes hover overlay with file-specific actions
 *
 * Wrapped with React.memo to prevent unnecessary re-renders when sibling tabs change.
 */
export const FileTab = memo(function FileTab({
	tab,
	isActive,
	theme,
	onSelect,
	onClose,
	onDragStart,
	onDragOver,
	onDragEnd,
	onDrop,
	isDragging,
	isDragOver,
	registerRef,
	onRename,
	onSnooze,
	onMoveToFirst,
	onMoveToLast,
	isFirstTab,
	isLastTab,
	onPublishGist,
	onCloseOtherTabs,
	onCloseTabsLeft,
	onCloseTabsRight,
	totalTabs,
	tabIndex,
	colorBlindMode,
	shortcutHint,
	sshRemoteId,
	displayName,
}: FileTabProps) {
	const [showCopied, setShowCopied] = useState<'path' | 'name' | null>(null);
	const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
		};
	}, []);

	const renameTabKeys = useSettingsStore((s) => s.tabShortcuts.renameTab?.keys);

	const handleCopyFilePath = useCallback(() => {
		safeClipboardWrite(tab.path);
		setShowCopied('path');
		if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
		copyTimeoutRef.current = setTimeout(() => setShowCopied(null), 1500);
	}, [tab.path]);

	const handleCopyFileName = useCallback(() => {
		safeClipboardWrite(tab.name + tab.extension);
		setShowCopied('name');
		if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
		copyTimeoutRef.current = setTimeout(() => setShowCopied(null), 1500);
	}, [tab.name, tab.extension]);

	const extensionColors = useMemo(
		() => getExtensionColor(tab.extension, theme, colorBlindMode),
		[tab.extension, theme, colorBlindMode]
	);

	// An Untitled tab (New File, not saved yet) has an empty path. Every action
	// that hands the path to the OS has nothing to act on there: Open in Default
	// App sent '' to `shell:openPath`, which rejects it (MAESTRO-17Q). Same rule
	// as the File Preview toolbar (MAESTRO-YS); the actions return once saved.
	const hasDiskPath = !!tab.path;
	const canOpenInObsidian = useCanOpenInObsidian(tab.path);

	// A gist body is plain text, so the action is offered only for files whose
	// contents can survive the trip (see isGistPublishableFile).
	const canPublishGist = useMemo(
		() => !!onPublishGist && isGistPublishableFile(tab.name + tab.extension, tab.content),
		[onPublishGist, tab.name, tab.extension, tab.content]
	);
	// Already published? The modal opens on its existing-gist view, so the label
	// has to say so rather than promising a fresh publish.
	const publishedGist = useTabStore((s) => s.fileGistUrls[tab.path]);
	const hasUnsavedEdits = tab.editContent !== undefined;

	return (
		<TabChipShell
			tabId={tab.id}
			isActive={isActive}
			theme={theme}
			onSelect={onSelect}
			onClose={onClose}
			onDragStart={onDragStart}
			onDragOver={onDragOver}
			onDragEnd={onDragEnd}
			onDrop={onDrop}
			isDragging={isDragging}
			isDragOver={isDragOver}
			registerRef={registerRef}
			shortcutHint={shortcutHint}
			leadingIndicators={
				hasUnsavedEdits && (
					<span title="Has unsaved changes">
						<Pencil className="w-3 h-3 shrink-0" style={{ color: theme.colors.warning }} />
					</span>
				)
			}
			renderOverlay={(closeOverlay) => (
				<TabOverlayMenu theme={theme} onClose={closeOverlay}>
					{onRename && (
						<>
							<TabOverlayMenuItem
								icon={Edit2}
								label="Rename Tab"
								shortcutKeys={renameTabKeys}
								onClick={() => onRename(tab.id)}
							/>
							<TabOverlayDivider />
						</>
					)}

					{hasDiskPath && (
						<TabOverlayMenuItem
							icon={Copy}
							label={showCopied === 'path' ? 'Copied!' : 'Copy File Path'}
							title={tab.path}
							closeOnClick={false}
							onClick={handleCopyFilePath}
						/>
					)}

					<TabOverlayMenuItem
						icon={Clipboard}
						label={showCopied === 'name' ? 'Copied!' : 'Copy File Name'}
						closeOnClick={false}
						onClick={handleCopyFileName}
					/>

					{/* A remote file opens its fetched copy; a browser downloads it */}
					{hasDiskPath && (
						<TabOverlayMenuItem
							icon={ExternalLink}
							label={openFileForUserLabel()}
							onClick={() => {
								void openFileInDefaultApp({ path: tab.path, sshRemoteId });
							}}
						/>
					)}

					{canOpenInObsidian && (
						<TabOverlayMenuItem
							icon={BookText}
							label="Open in Obsidian"
							onClick={() => {
								void openFileInObsidian({ path: tab.path, sshRemoteId });
							}}
						/>
					)}

					{/* A remote file reveals its fetched copy; the host's file manager, so desktop only */}
					{hasDiskPath && hostShellAvailable() && (
						<TabOverlayMenuItem
							icon={FolderOpen}
							label={getRevealLabel(window.maestro.platform)}
							onClick={() => {
								void revealInFileManager({ path: tab.path, sshRemoteId });
							}}
						/>
					)}

					{canPublishGist && onPublishGist && (
						<TabOverlayMenuItem
							icon={Share2}
							iconColor={publishedGist ? theme.colors.accent : undefined}
							label={publishedGist ? 'View Published Gist' : 'Publish as GitHub Gist'}
							onClick={() => onPublishGist(tab.id)}
						/>
					)}

					<TabStandardOverlayActions
						tabId={tab.id}
						onSnooze={onSnooze}
						onMoveToFirst={onMoveToFirst}
						onMoveToLast={onMoveToLast}
						isFirstTab={isFirstTab}
						isLastTab={isLastTab}
						onClose={onClose}
						onSelect={onSelect}
						onCloseOtherTabs={onCloseOtherTabs}
						onCloseTabsLeft={onCloseTabsLeft}
						onCloseTabsRight={onCloseTabsRight}
						totalTabs={totalTabs}
						tabIndex={tabIndex}
					/>
				</TabOverlayMenu>
			)}
		>
			<FileText
				className="w-3.5 h-3.5 shrink-0"
				style={{ color: getTabKindColor('file', theme) }}
				aria-hidden="true"
			/>

			<span
				data-tab-label
				className="text-xs font-medium whitespace-nowrap"
				style={{ color: isActive ? theme.colors.textMain : theme.colors.textDim }}
			>
				{tab.customName || displayName || tab.name}
			</span>

			<span
				className="px-1 rounded text-3xs font-semibold uppercase leading-none shrink-0"
				style={{
					backgroundColor: extensionColors.bg,
					color: extensionColors.text,
					paddingTop: '2px',
					paddingBottom: '2px',
				}}
			>
				{tab.extension.replace(/^\./, '').toUpperCase()}
			</span>
		</TabChipShell>
	);
});
