/**
 * FileContextMenu - Reusable right-click context menu for file references.
 *
 * Mirrors the file explorer panel's context menu for file items.
 * Used by MarkdownRenderer (AI chat file links) and can be adopted
 * by FileExplorerPanel in a future refactor.
 */

import { useCallback } from 'react';
import { File, FileText, Target, ExternalLink, FolderOpen, Copy, BookText } from 'lucide-react';
import type { Theme } from '../types';
import { safeClipboardWrite } from '../utils/clipboard';
import { getRevealLabel } from '../utils/platformUtils';
import { useFileExplorerStore } from '../stores/fileExplorerStore';
import {
	openFileInDefaultApp,
	openFileInObsidian,
	revealInFileManager,
} from '../services/fileActions';
import { useCanOpenInObsidian } from '../hooks/file/useCanOpenInObsidian';
import { ContextMenu, ContextMenuDivider, ContextMenuItem } from './ui/ContextMenu';
import { ContextMenuHeader, contextMenuIconStyle } from './ui/ContextMenuHeader';
import { hostShellAvailable, openFileForUserLabel } from '../services/hostShell';

export interface FileContextMenuState {
	x: number;
	y: number;
	/** Absolute path to the file */
	filePath: string;
	/** File name (basename) - used for conditional options like Document Graph */
	fileName: string;
}

interface FileContextMenuProps {
	menu: FileContextMenuState;
	theme: Theme;
	onDismiss: () => void;
	/** Open file in preview tab */
	onPreview?: (filePath: string) => void;
	/** Project root absolute path - used to derive relative path for Document Graph */
	projectRoot?: string;
	/**
	 * The SSH remote the file lives on, for an SSH or hosted agent. Changes only
	 * the transport: the actions fetch the file to this machine first.
	 */
	sshRemoteId?: string;
}

function isMarkdownFile(name: string): boolean {
	return name.endsWith('.md') || name.endsWith('.markdown');
}

export function FileContextMenu({
	menu,
	theme,
	onDismiss,
	onPreview,
	projectRoot,
	sshRemoteId,
}: FileContextMenuProps) {
	const handlePreview = useCallback(() => {
		onPreview?.(menu.filePath);
		onDismiss();
	}, [menu.filePath, onPreview, onDismiss]);

	const handleFocusInGraph = useCallback(() => {
		const relativePath =
			projectRoot && menu.filePath.startsWith(projectRoot)
				? menu.filePath.slice(projectRoot.length + 1)
				: menu.filePath;
		useFileExplorerStore.getState().focusFileInGraph(relativePath);
		onDismiss();
	}, [menu.filePath, projectRoot, onDismiss]);

	const handleOpenInDefaultApp = useCallback(() => {
		void openFileInDefaultApp({ path: menu.filePath, sshRemoteId });
		onDismiss();
	}, [menu.filePath, sshRemoteId, onDismiss]);

	const canOpenInObsidian = useCanOpenInObsidian(menu.fileName);
	const handleOpenInObsidian = useCallback(() => {
		void openFileInObsidian({ path: menu.filePath, sshRemoteId });
		onDismiss();
	}, [menu.filePath, sshRemoteId, onDismiss]);

	const handleCopyPath = useCallback(() => {
		safeClipboardWrite(menu.filePath);
		onDismiss();
	}, [menu.filePath, onDismiss]);

	const handleCopyFileName = useCallback(() => {
		safeClipboardWrite(menu.fileName);
		onDismiss();
	}, [menu.fileName, onDismiss]);

	const handleRevealInFinder = useCallback(() => {
		void revealInFileManager({ path: menu.filePath, sshRemoteId });
		onDismiss();
	}, [menu.filePath, sshRemoteId, onDismiss]);

	const showDocGraph = isMarkdownFile(menu.fileName);
	// Row icons in the accent; destructive rows keep their error color.
	const iconStyle = contextMenuIconStyle(theme);

	return (
		<ContextMenu
			x={menu.x}
			y={menu.y}
			theme={theme}
			onDismiss={onDismiss}
			minWidth="11.25rem"
			className="rounded-lg overflow-hidden whitespace-nowrap"
		>
			<ContextMenuHeader theme={theme} label={menu.fileName} icon={File} title={menu.filePath} />
			<div className="px-1 pb-1">
				{onPreview && (
					<ContextMenuItem
						theme={theme}
						variant="padded"
						icon={<FileText className="w-3.5 h-3.5" style={iconStyle} />}
						label="Preview"
						onClick={handlePreview}
					/>
				)}
				{showDocGraph && (
					<ContextMenuItem
						theme={theme}
						variant="padded"
						icon={<Target className="w-3.5 h-3.5" style={iconStyle} />}
						label="Document Graph"
						onClick={handleFocusInGraph}
					/>
				)}
				<ContextMenuItem
					theme={theme}
					variant="padded"
					icon={<ExternalLink className="w-3.5 h-3.5" style={iconStyle} />}
					label={openFileForUserLabel()}
					onClick={handleOpenInDefaultApp}
				/>
				{canOpenInObsidian && (
					<ContextMenuItem
						theme={theme}
						variant="padded"
						icon={<BookText className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />}
						label="Open in Obsidian"
						onClick={handleOpenInObsidian}
					/>
				)}
				<ContextMenuDivider theme={theme} />
				<ContextMenuItem
					theme={theme}
					variant="padded"
					icon={<Copy className="w-3.5 h-3.5" style={iconStyle} />}
					label="Copy Path"
					onClick={handleCopyPath}
				/>
				<ContextMenuItem
					theme={theme}
					variant="padded"
					icon={<Copy className="w-3.5 h-3.5" style={iconStyle} />}
					label="Copy File Name"
					onClick={handleCopyFileName}
				/>
				{/* The host's file manager, so desktop only */}
				{hostShellAvailable() && (
					<ContextMenuItem
						theme={theme}
						variant="padded"
						icon={<FolderOpen className="w-3.5 h-3.5" style={iconStyle} />}
						label={getRevealLabel(window.maestro?.platform ?? '')}
						onClick={handleRevealInFinder}
					/>
				)}
			</div>
		</ContextMenu>
	);
}
