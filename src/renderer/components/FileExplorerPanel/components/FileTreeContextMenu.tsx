import React, { useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
	Copy,
	ExternalLink,
	FileText,
	Target,
	Globe,
	Edit2,
	Trash2,
	FilePlus,
	FolderPlus,
	Network,
	FolderOpen,
	Files,
	Download,
	Bot,
	Mic,
	ListPlus,
	Play,
	PlayCircle,
	FileArchive,
	File,
	Folder,
	BookText,
} from 'lucide-react';
import { useCanOpenInObsidian } from '../../../hooks/file/useCanOpenInObsidian';
import { getRevealLabel } from '../../../utils/platformUtils';
import { usePhoneLayout } from '../../../hooks/ui/useViewportBreakpoint';
import { isMediaFile } from '../../../../shared/mediaTypes';
import { isTalkableDocumentPath } from '../../../../shared/fileKinds';
import { collectPreviewableFiles } from '../utils/pathHelpers';
import { isWebDesktop } from '../../../utils/runtimeContext';
import { hostShellAvailable } from '../../../services/hostShell';
import type { Theme } from '../../../types';
import type { ContextMenuState } from '../types';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';
import { getBasename } from '../../../../shared/formatters';
import { ContextMenuItem } from '../../ui/ContextMenu';
import { ContextMenuHeader, contextMenuIconStyle } from '../../ui/ContextMenuHeader';

interface FileTreeContextMenuProps {
	theme: Theme;
	contextMenu: ContextMenuState;
	contextMenuRef: React.RefObject<HTMLDivElement>;
	contextMenuPos: { top: number; left: number; maxHeight: number; ready?: boolean };
	/**
	 * Absolute path of the tree's root folder. Names the empty-space menu, whose
	 * actions target that root.
	 */
	rootPath?: string;
	onFocusFileInGraph?: (relativePath: string) => void;
	/** Graph every markdown file under the right-clicked folder. */
	onGraphFolder?: () => void;
	/** Graph exactly the markdown files in the current multi-selection. */
	onGraphSelection?: () => void;
	onOpenBrowserTabAt?: (url: string, options?: { title?: string }) => void;
	isMultiSelectionContext?: boolean;
	selectedCount?: number;
	/**
	 * Whether A Cappella is on. False hides "Talk with Document" entirely, which
	 * is the Encore rule: a feature nobody turned on adds no entries anywhere.
	 */
	voiceEnabled?: boolean;
	/**
	 * How many Auto Run documents the current menu context resolves to - a
	 * folder's subtree, one markdown file, or the whole selection. Zero for
	 * anything outside the agent's Auto Run folder, which hides the staging entry.
	 */
	autoRunStagedCount?: number;
	/** How many of the selected files are playable audio/video. */
	selectedMediaCount?: number;
	/** Markdown files in the current selection - what "Open N in Document Graph" graphs. */
	selectedMarkdownCount?: number;
	onCopyPath: () => void;
	onCopyFileName: () => void;
	onDownloadFile: () => void;
	onOpenInDefaultApp: () => void;
	onOpenInObsidian: () => void;
	onOpenInMaestroBrowser: () => void;
	onOpenInExplorer: () => void;
	onOpenNewFile: () => void;
	onOpenNewFolder: () => void;
	onNewAgentHere: () => void;
	onTalkWithDocument: () => void;
	onPreviewFile: () => void;
	onPreviewAllInFolder: () => void;
	onStageForAutoRun: () => void;
	onCompressFolder: () => void;
	onPreviewMulti: () => void;
	onQueueMedia: () => void;
	onOpenInDefaultAppMulti: () => void;
	onOpenDeleteMulti: () => void;
	onFocusInGraph: () => void;
	onOpenRename: () => void;
	onOpenDelete: () => void;
}

export function FileTreeContextMenu({
	theme,
	contextMenu,
	contextMenuRef,
	contextMenuPos,
	rootPath,
	onFocusFileInGraph,
	onGraphFolder,
	onGraphSelection,
	onOpenBrowserTabAt,
	isMultiSelectionContext = false,
	selectedCount = 0,
	voiceEnabled = false,
	selectedMediaCount = 0,
	selectedMarkdownCount = 0,
	autoRunStagedCount = 0,
	onCopyPath,
	onCopyFileName,
	onDownloadFile,
	onOpenInDefaultApp,
	onOpenInObsidian,
	onOpenInMaestroBrowser,
	onOpenInExplorer,
	onOpenNewFile,
	onOpenNewFolder,
	onNewAgentHere,
	onTalkWithDocument,
	onPreviewFile,
	onPreviewAllInFolder,
	onStageForAutoRun,
	onCompressFolder,
	onPreviewMulti,
	onQueueMedia,
	onOpenInDefaultAppMulti,
	onOpenDeleteMulti,
	onFocusInGraph,
	onOpenRename,
	onOpenDelete,
}: FileTreeContextMenuProps) {
	// Row icons in the accent; destructive rows keep their error color.
	const iconStyle = contextMenuIconStyle(theme);
	// node === null is the empty-space / workspace-root menu (no row under the
	// cursor). It only offers "New Folder", targeting the workspace root.
	const node = contextMenu.node;
	const isRoot = node === null;
	const isFolder = node?.type === 'folder';
	const isFile = node?.type === 'file';
	const nodeName = node?.name.toLowerCase() ?? '';
	// Count previewable files under this folder (recursively, excluding ones that
	// open externally). Drives the dynamic label and lets us hide the option when
	// there's nothing to preview. Reuses the same collector the action runs.
	const previewableCount = useMemo(
		() =>
			node && node.type === 'folder' ? collectPreviewableFiles(node, contextMenu.path).length : 0,
		[node, contextMenu.path]
	);
	const platform = window.maestro?.platform ?? 'unknown';
	// The Document Graph is a pan-and-zoom canvas, so it needs room to be worth
	// opening at all. On a phone it renders correctly and is still useless: the
	// viewport holds a couple of nodes, which cannot show the shape of a document
	// set, and that shape is the whole reason to open it. So the three entries
	// that lead there are dropped rather than offered and then disappointing -
	// which also buys back rows in a menu that already runs past the bottom of a
	// 390px screen. This is a ROOM gate, not a capability gate: nothing about the
	// graph is broken on a phone, every other client still offers it, and the
	// palette and chord still reach it here for anyone who wants it anyway.
	const showDocumentGraph = !usePhoneLayout();
	const isHtml = isFile && (nodeName.endsWith('.html') || nodeName.endsWith('.htm'));
	const canOpenInObsidian = useCanOpenInObsidian(isFile ? nodeName : '');
	const isMarkdown = isFile && (nodeName.endsWith('.md') || nodeName.endsWith('.markdown'));
	// Media plays in the floating player. A file on the agent's remote is fetched
	// to this machine first (services/fileActions), so the actions are the same
	// in every mode.
	const isMedia = isFile && isMediaFile(nodeName);
	const queueableCount = selectedMediaCount;
	// Same entry in three branches (folder, file, multi-selection): the count is
	// already resolved per context, so the only thing that varies is the label.
	const stageForAutoRunButton =
		autoRunStagedCount > 0 ? (
			<button
				onClick={onStageForAutoRun}
				className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
				style={{ color: theme.colors.textMain }}
			>
				<PlayCircle className="w-3.5 h-3.5" style={iconStyle} />
				<span>
					{autoRunStagedCount === 1
						? 'Stage Document for Auto Run'
						: `Stage ${autoRunStagedCount} Documents for Auto Run`}
				</span>
			</button>
		) : null;

	// The band names what the menu acts on: the selection, the right-clicked
	// row, or (empty space) the tree root.
	const isMultiSelectionMenu = !isRoot && isMultiSelectionContext && selectedCount > 1;
	const header = !node
		? { label: (rootPath && getBasename(rootPath)) || 'Workspace', icon: Folder, title: rootPath }
		: isMultiSelectionMenu
			? { label: `${selectedCount} items selected`, icon: Files }
			: { label: node.name, icon: isFolder ? Folder : File, title: contextMenu.path };

	return createPortal(
		<div
			ref={contextMenuRef}
			className="fixed z-[10000] rounded-lg whitespace-nowrap"
			style={{
				...elevatedSurfaceStyle(theme),
				minWidth: '180px',
				top: contextMenuPos.top,
				left: contextMenuPos.left,
				// This menu carries up to ~27 entries, which is taller than a phone
				// in portrait and than a laptop in a short window. Clamped only by
				// POSITION it pinned to the top edge and ran off the bottom, and
				// `overflow-hidden` made everything past the fold unreachable - a
				// context menu does not scroll the page behind it. Scroll instead.
				maxHeight: contextMenuPos.maxHeight,
				overflowY: 'auto',
				opacity: contextMenuPos.ready ? 1 : 0,
			}}
		>
			<ContextMenuHeader
				theme={theme}
				label={header.label}
				icon={header.icon}
				title={header.title}
			/>
			<div className="px-1 pb-1">
				{isRoot ? (
					<>
						<button
							onClick={onOpenNewFile}
							className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textMain }}
						>
							<FilePlus className="w-3.5 h-3.5" style={iconStyle} />
							<span>New File</span>
						</button>
						<button
							onClick={onOpenNewFolder}
							className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textMain }}
						>
							<FolderPlus className="w-3.5 h-3.5" style={iconStyle} />
							<span>New Folder</span>
						</button>
					</>
				) : isMultiSelectionMenu ? (
					<>
						<button
							onClick={onPreviewMulti}
							className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textMain }}
						>
							<FileText className="w-3.5 h-3.5" style={iconStyle} />
							<span>Preview {selectedCount} items</span>
						</button>
						{/* Opening the selection already plays the first media file and
						    queues the rest. This is the other half: add everything to the
						    queue and leave what is playing alone. */}
						{queueableCount > 0 && (
							<button
								onClick={onQueueMedia}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<ListPlus className="w-3.5 h-3.5" style={iconStyle} />
								<span>Add {queueableCount} to Play Queue</span>
							</button>
						)}
						{/* The host's opener: a browser gets Download to This Client instead */}
						{hostShellAvailable() && (
							<button
								onClick={onOpenInDefaultAppMulti}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<ExternalLink className="w-3.5 h-3.5" style={iconStyle} />
								<span>Open {selectedCount} in Default App</span>
							</button>
						)}
						{showDocumentGraph && selectedMarkdownCount > 1 && onGraphSelection && (
							<button
								onClick={onGraphSelection}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<Network className="w-3.5 h-3.5" style={iconStyle} />
								<span>Open {selectedMarkdownCount} in Document Graph</span>
							</button>
						)}
						{stageForAutoRunButton}
						<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
						<ContextMenuItem
							theme={theme}
							tone="danger"
							variant="padded"
							onClick={onOpenDeleteMulti}
							icon={<Trash2 className="w-3.5 h-3.5" />}
						>
							<span>Delete {selectedCount} items</span>
						</ContextMenuItem>
					</>
				) : (
					<>
						{/* New File + Preview all - for folders only, top of the menu */}
						{isFolder && (
							<>
								<button
									onClick={onOpenNewFile}
									className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
									style={{ color: theme.colors.textMain }}
								>
									<FilePlus className="w-3.5 h-3.5" style={iconStyle} />
									<span>New File</span>
								</button>
								<button
									onClick={onOpenNewFolder}
									className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
									style={{ color: theme.colors.textMain }}
								>
									<FolderPlus className="w-3.5 h-3.5" style={iconStyle} />
									<span>New Folder</span>
								</button>
								{/* New Agent Here - opens the New Agent modal with this folder
								    pre-filled as the working directory. For an SSH or hosted
								    agent the folder is on its remote, so the new agent is
								    seeded with that remote too. */}
								<button
									onClick={onNewAgentHere}
									className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
									style={{ color: theme.colors.textMain }}
								>
									<Bot className="w-3.5 h-3.5" style={iconStyle} />
									<span>New Agent Here</span>
								</button>
								{showDocumentGraph && onGraphFolder && (
									<button
										onClick={onGraphFolder}
										className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
										style={{ color: theme.colors.textMain }}
									>
										<Network className="w-3.5 h-3.5" style={iconStyle} />
										<span>Open in Document Graph</span>
									</button>
								)}
								{previewableCount > 0 && (
									<button
										onClick={onPreviewAllInFolder}
										className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
										style={{ color: theme.colors.textMain }}
									>
										<Files className="w-3.5 h-3.5" style={iconStyle} />
										<span>
											Preview All {previewableCount} {previewableCount === 1 ? 'File' : 'Files'} in
											Folder
										</span>
									</button>
								)}
								{stageForAutoRunButton}
								<button
									onClick={onCompressFolder}
									className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
									style={{ color: theme.colors.textMain }}
								>
									<FileArchive className="w-3.5 h-3.5" style={iconStyle} />
									<span>Compress</span>
								</button>
								<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
							</>
						)}

						{/* New File / New Folder - for files too, so a sibling can be
						    created alongside the file (in its parent dir, i.e. the
						    workspace root for top-level files). Without this there is no
						    way to create a top-level file when the root has no folder to
						    right-click. Mirrors the folder menu's creation actions. */}
						{isFile && (
							<>
								<button
									onClick={onOpenNewFile}
									className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
									style={{ color: theme.colors.textMain }}
								>
									<FilePlus className="w-3.5 h-3.5" style={iconStyle} />
									<span>New File</span>
								</button>
								<button
									onClick={onOpenNewFolder}
									className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
									style={{ color: theme.colors.textMain }}
								>
									<FolderPlus className="w-3.5 h-3.5" style={iconStyle} />
									<span>New Folder</span>
								</button>
								<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
							</>
						)}

						{/* Preview option - for files only. Media has no tab to preview, so
						    it says what it actually does: play now, or line up behind
						    whatever is already playing. */}
						{isFile && (
							<button
								onClick={onPreviewFile}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								{isMedia ? (
									<Play className="w-3.5 h-3.5" style={iconStyle} />
								) : (
									<FileText className="w-3.5 h-3.5" style={iconStyle} />
								)}
								<span>{isMedia ? 'Play' : 'Preview'}</span>
							</button>
						)}

						{/* Talk with Document - a voice session about this file, held with
						    this agent. Hidden for anything with no text to read: an image,
						    a video, or a compiled binary. Note this asks about the file
						    itself, not about `isMedia`, which is false for a video sitting
						    on an SSH remote purely because there is no way to play it. */}
						{isFile && voiceEnabled && isTalkableDocumentPath(nodeName) && (
							<button
								onClick={onTalkWithDocument}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<Mic className="w-3.5 h-3.5" style={iconStyle} />
								<span>Talk with Document</span>
							</button>
						)}

						{isMedia && (
							<button
								onClick={onQueueMedia}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<ListPlus className="w-3.5 h-3.5" style={iconStyle} />
								<span>Add to Play Queue</span>
							</button>
						)}

						{isFile && stageForAutoRunButton}

						{/* Document Graph option - only for markdown files */}
						{showDocumentGraph && isMarkdown && onFocusFileInGraph && (
							<button
								onClick={onFocusInGraph}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<Target className="w-3.5 h-3.5" style={iconStyle} />
								<span>Document Graph</span>
							</button>
						)}

						{/* Open in Maestro Browser - HTML files only */}
						{isHtml && onOpenBrowserTabAt && (
							<button
								onClick={onOpenInMaestroBrowser}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<Globe className="w-3.5 h-3.5" style={iconStyle} />
								<span>Open in Maestro Browser</span>
							</button>
						)}

						{/* Open in Default App - files only; a remote file opens its fetched copy.
						    The host's opener: desktop only (a browser has Download to This Client below) */}
						{isFile && hostShellAvailable() && (
							<button
								onClick={onOpenInDefaultApp}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<ExternalLink className="w-3.5 h-3.5" style={iconStyle} />
								<span>Open in Default App</span>
							</button>
						)}
						{canOpenInObsidian && (
							<button
								onClick={onOpenInObsidian}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<BookText className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
								<span>Open in Obsidian</span>
							</button>
						)}

						{/* Save a copy where the user picks, the same in every mode (a remote
						    file is downloaded to that path). In browser/Lite it transfers
						    the file from the host to this client instead. */}
						{isFile && (
							<button
								onClick={onDownloadFile}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<Download className="w-3.5 h-3.5" style={iconStyle} />
								<span>{isWebDesktop() ? 'Download to This Client' : 'Save a Copy…'}</span>
							</button>
						)}

						{/* Divider after preview/graph options if any were shown */}
						{isFile && (
							<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
						)}

						{/* Copy Path option */}
						<button
							onClick={onCopyPath}
							className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textMain }}
						>
							<Copy className="w-3.5 h-3.5" style={iconStyle} />
							<span>Copy Path</span>
						</button>

						{/* Copy File Name option - just the leaf name, no directory */}
						<button
							onClick={onCopyFileName}
							className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textMain }}
						>
							<FileText className="w-3.5 h-3.5" style={iconStyle} />
							<span>Copy File Name</span>
						</button>

						{/* Reveal in Finder / Explorer - a remote file reveals its fetched copy; a
						    remote folder is shown in the Files panel. The host's: desktop only. */}
						{hostShellAvailable() && (
							<button
								onClick={onOpenInExplorer}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<FolderOpen className="w-3.5 h-3.5" style={iconStyle} />
								<span>{getRevealLabel(platform)}</span>
							</button>
						)}

						{/* Divider before destructive actions */}
						<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />

						{/* Rename option */}
						<button
							onClick={onOpenRename}
							className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textMain }}
						>
							<Edit2 className="w-3.5 h-3.5" style={iconStyle} />
							<span>Rename</span>
						</button>

						{/* Delete option */}
						<ContextMenuItem
							theme={theme}
							tone="danger"
							variant="padded"
							onClick={onOpenDelete}
							icon={<Trash2 className="w-3.5 h-3.5" />}
						>
							<span>Delete</span>
						</ContextMenuItem>
					</>
				)}
			</div>
		</div>,
		document.body
	);
}
