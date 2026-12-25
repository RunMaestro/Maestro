import { memo, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { EventMap, RenderGutter } from 'react-diff-view';
import { ChevronRight, ExternalLink } from 'lucide-react';
import type { Theme } from '../types';
import { getDiffStats, type ParsedFileDiff } from '../utils/gitDiffParser';
import { ImageDiffViewer } from './ImageDiffViewer';
import type { GitDiffViewType } from './GitDiffViewer';
import { gitService } from '../services/git';
import { projectFolderDisplayName } from '../utils/studioThreads';
import { notifyToast } from '../stores/notificationStore';
import { ipcErrorMessage } from '../utils/ipcErrorMessage';
import { ConfirmModal } from './ConfirmModal';
import { StudioFileDiff } from './StudioFileDiff';
import { StudioCommitModal } from './StudioCommitModal';

export interface StudioDiffReviewProps {
	getWidgets: (file: ParsedFileDiff) => Record<string, ReactNode>;
	getSelectedChanges: (file: ParsedFileDiff) => string[];
	getGutterEvents: (file: ParsedFileDiff) => EventMap;
	renderGutter: RenderGutter;
	/** Explicit signal when Edit opens an inline review editor on a file, expanding it if collapsed. */
	editingTarget?: { file: string; seq: number };
}

interface StudioDiffStackProps {
	files: ParsedFileDiff[];
	theme: Theme;
	cwd: string;
	viewType: GitDiffViewType;
	colorBlindMode: boolean;
	/** Opens a repo-relative path as a preview tab; omitted when the host has no file opener. */
	onOpenFile?: (relPath: string) => void;
	sshRemoteId?: string;
	/** Only a live working-tree viewer supplies this; historical diffs remain read-only. */
	onRefresh?: () => Promise<void>;
	/** Optional line-comment review handlers passed down from GitDiffViewer. */
	review?: StudioDiffReviewProps;
}

/**
 * Studio's review surface for Git Diff: every changed file as one card, in a
 * single scrolling column, each with its path, its +/- counts, a collapse
 * chevron, and an open-file button, the way the reference review panes read.
 * Classic keeps one file at a time behind tabs. Only a working-tree viewer
 * supplies the refresh callback that enables mutation controls.
 */
export const StudioDiffStack = memo(function StudioDiffStack({
	files,
	theme,
	cwd,
	viewType,
	colorBlindMode,
	onOpenFile,
	sshRemoteId,
	onRefresh,
	review,
}: StudioDiffStackProps) {
	// Keyed by path: staging or reverting a file shifts every later index.
	// A deleted file starts folded: its header already says everything it changed.
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
		() => new Set(files.filter((file) => file.isDeletedFile).map((file) => file.oldPath))
	);
	const editingTargetFile = review?.editingTarget?.file;
	const editingTargetSeq = review?.editingTarget?.seq;
	useEffect(() => {
		if (!editingTargetFile || !editingTargetSeq) return;
		setCollapsed((prev) => {
			if (!prev.has(editingTargetFile)) return prev;
			const next = new Set(prev);
			next.delete(editingTargetFile);
			return next;
		});
	}, [editingTargetFile, editingTargetSeq]);
	const [busy, setBusy] = useState(false);
	const running = useRef(false);
	const [commitOpen, setCommitOpen] = useState(false);
	const [revertPaths, setRevertPaths] = useState<string[] | null>(null);
	const paths = [
		...new Set(files.map((file) => (file.isDeletedFile ? file.oldPath : file.newPath))),
	];
	const act = async (
		action: 'stage' | 'revert' | 'commit',
		selected: string[],
		message?: string
	) => {
		if (running.current || !onRefresh) return;
		running.current = true;
		setBusy(true);
		try {
			const result =
				action === 'commit'
					? await gitService.commitAll(cwd, message!, sshRemoteId)
					: await gitService[action](cwd, selected, sshRemoteId);
			if (action === 'commit' && result.success) setCommitOpen(false);
			const committed = 'committed' in result ? result.committed : undefined;
			notifyToast({
				color: result.success ? 'green' : 'red',
				title: result.success
					? action === 'commit'
						? committed
							? 'Committed'
							: 'Nothing to commit'
						: action === 'stage'
							? 'Staged'
							: 'Reverted'
					: `Git ${action} failed`,
				message: result.success
					? action === 'commit'
						? message!
						: selected.join('\n')
					: result.error || `git ${action} failed`,
			});
		} catch (error) {
			notifyToast({ color: 'red', title: `Git ${action} failed`, message: ipcErrorMessage(error) });
		} finally {
			try {
				// A failed hook or partially completed revert can still change the index.
				await onRefresh();
			} catch (error) {
				notifyToast({ color: 'red', title: 'Git refresh failed', message: ipcErrorMessage(error) });
			} finally {
				running.current = false;
				setBusy(false);
			}
		}
	};
	const toggle = (path: string) =>
		setCollapsed((prev) => {
			const next = new Set(prev);
			if (next.has(path)) next.delete(path);
			else next.add(path);
			return next;
		});
	const addColor = colorBlindMode ? '#0077BB' : '#22c55e';
	const delColor = colorBlindMode ? '#CC3311' : '#ef4444';
	// Small counts need more contrast than the row tints: the theme's own pair
	// is picked for its canvas.
	const addText = colorBlindMode ? addColor : theme.colors.success;
	const delText = colorBlindMode ? delColor : theme.colors.error;
	const fileStats = files.map((file) => getDiffStats(file.parsedDiff));
	const totalAdded = fileStats.reduce((sum, s) => sum + s.additions, 0);
	const totalRemoved = fileStats.reduce((sum, s) => sum + s.deletions, 0);

	// studio.css tints changed rows from these, so the colorblind palette reaches
	// the row tints and edges, not only the +/- counts.
	const diffColors = {
		'--studio-diff-add': addColor,
		'--studio-diff-del': delColor,
	} as CSSProperties;

	return (
		<div className="flex flex-col gap-3" data-studio-diff-stack style={diffColors}>
			<div
				className="flex items-center gap-2 text-xs"
				data-studio-diff-summary
				style={{ color: theme.colors.textDim }}
			>
				<span style={{ color: theme.colors.textMain }}>
					{files.length} {files.length === 1 ? 'file' : 'files'} changed
				</span>
				<span className="tabular-nums" style={{ color: addText }}>
					+{totalAdded}
				</span>
				<span className="tabular-nums" style={{ color: delText }}>
					-{totalRemoved}
				</span>
				{onRefresh && (
					<div className="ml-auto flex items-center gap-2" data-studio-diff-actions>
						<button
							type="button"
							disabled={busy || paths.length === 0}
							onClick={() => setRevertPaths(paths)}
						>
							Revert all
						</button>
						<button
							type="button"
							disabled={busy || paths.length === 0}
							onClick={() => {
								void act('stage', paths);
							}}
						>
							Stage all
						</button>
						<button
							type="button"
							disabled={busy || paths.length === 0}
							data-primary
							onClick={() => setCommitOpen(true)}
							style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
						>
							Commit...
						</button>
					</div>
				)}
			</div>
			{files.map((file, index) => {
				const stats = fileStats[index];
				const path = file.isDeletedFile ? file.oldPath : file.newPath;
				const open = !collapsed.has(path);
				return (
					<section key={path || `file-${index}`} data-diff-file data-studio-diff-card>
						<div
							className="flex items-center gap-2 px-3 py-2 text-xs"
							data-studio-diff-header
							style={{ color: theme.colors.textMain }}
						>
							<button
								type="button"
								onClick={() => toggle(path)}
								aria-expanded={open}
								className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
								title={open ? 'Collapse' : 'Expand'}
							>
								<ChevronRight
									className="w-3.5 h-3.5 shrink-0 transition-transform"
									style={{
										color: theme.colors.textDim,
										transform: open ? 'rotate(90deg)' : undefined,
									}}
								/>
								{/* The folder gives way first, so the file name is never the part cut. */}
								<span className="font-mono flex min-w-0" title={path}>
									<span className="truncate" style={{ color: theme.colors.textDim }}>
										{path.slice(0, path.lastIndexOf('/') + 1)}
									</span>
									<span className="shrink-0 max-w-full truncate">
										{path.slice(path.lastIndexOf('/') + 1)}
									</span>
								</span>
								{file.isNewFile && (
									<span className="shrink-0" style={{ color: theme.colors.textDim }}>
										new
									</span>
								)}
								{file.isDeletedFile && (
									<span className="shrink-0" style={{ color: theme.colors.textDim }}>
										deleted
									</span>
								)}
							</button>
							{!file.isBinary && (
								<span className="shrink-0 flex items-center gap-1.5 tabular-nums">
									<span style={{ color: addText }}>+{stats.additions}</span>
									<span style={{ color: delText }}>-{stats.deletions}</span>
								</span>
							)}
							{onRefresh && (
								<div className="flex items-center gap-2 shrink-0" data-studio-diff-actions>
									<button
										type="button"
										disabled={busy}
										aria-label={`Revert ${path}`}
										onClick={() => setRevertPaths([path])}
									>
										Revert
									</button>
									<button
										type="button"
										disabled={busy}
										aria-label={`Stage ${path}`}
										onClick={() => {
											void act('stage', [path]);
										}}
									>
										Stage
									</button>
								</div>
							)}
							{onOpenFile && !file.isDeletedFile && (
								<button
									type="button"
									onClick={() => onOpenFile(file.newPath)}
									className="shrink-0 p-1 rounded hover:bg-[var(--bg-hover-wash)]"
									title={`Open ${file.newPath} in a preview tab`}
									aria-label={`Open ${file.newPath} in a preview tab`}
								>
									<ExternalLink className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								</button>
							)}
						</div>
						{open &&
							(file.isImage ? (
								<div className="p-3">
									<ImageDiffViewer
										oldPath={file.oldPath}
										newPath={file.newPath}
										cwd={cwd}
										theme={theme}
										isNewFile={file.isNewFile}
										isDeletedFile={file.isDeletedFile}
									/>
								</div>
							) : file.isBinary ? (
								<p className="px-3 py-2 text-xs" style={{ color: theme.colors.textDim }}>
									Binary file changed
								</p>
							) : (
								file.parsedDiff.map((_, diffIndex) => (
									<StudioFileDiff
										key={diffIndex}
										file={file}
										diffIndex={diffIndex}
										theme={theme}
										viewType={viewType}
										review={review}
									/>
								))
							))}
					</section>
				);
			})}
			{revertPaths && (
				<ConfirmModal
					portal
					theme={theme}
					title="Revert changes?"
					message={`Discard every change to ${
						revertPaths.length === 1 ? 'this file' : `these ${revertPaths.length} files`
					} in ${projectFolderDisplayName(cwd)}?`}
					confirmLabel={revertPaths.length === 1 ? 'Revert file' : 'Revert files'}
					initialFocus="cancel"
					onConfirm={() => {
						void act('revert', revertPaths);
					}}
					onClose={() => setRevertPaths(null)}
				>
					<ul
						className="my-3 max-h-48 overflow-y-auto scrollbar-thin space-y-1 text-xs font-mono"
						style={{ color: theme.colors.textMain }}
					>
						{revertPaths.map((path) => (
							<li key={path} className="[overflow-wrap:anywhere]">
								{path}
							</li>
						))}
					</ul>
					<p className="text-sm" style={{ color: theme.colors.textMain }}>
						Staged and unstaged changes are discarded, and new files are deleted. You cannot undo
						this.
					</p>
				</ConfirmModal>
			)}
			{commitOpen && (
				<StudioCommitModal
					theme={theme}
					cwd={cwd}
					busy={busy}
					onClose={() => setCommitOpen(false)}
					onCommit={(message) => {
						void act('commit', [], message);
					}}
				/>
			)}
		</div>
	);
});
