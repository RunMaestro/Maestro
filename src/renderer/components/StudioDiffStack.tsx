import {
	memo,
	useEffect,
	useMemo,
	useRef,
	useState,
	type CSSProperties,
	type ReactNode,
} from 'react';
import type { EventMap, RenderGutter } from 'react-diff-view';
import { ChevronRight, List } from 'lucide-react';
import type { Theme } from '../types';
import { getDiffStats, type ParsedFileDiff } from '../utils/gitDiffParser';
import { ImageDiffViewer } from './ImageDiffViewer';
import type { GitDiffViewType } from './GitDiffViewer';
import { gitService } from '../services/git';
import { projectFolderDisplayName } from '../utils/studioThreads';
import { notifyToast } from '../stores/notificationStore';
import { ipcErrorMessage } from '../utils/ipcErrorMessage';
import { ConfirmModal } from './ConfirmModal';
import { StudioDiffMenu } from './StudioDiffMenu';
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

/** Which of the folder's changes are on screen. */
type DiffScope = 'all' | 'thread' | 'turn' | 'staged';

const SCOPE_LABELS: Record<DiffScope, string> = {
	all: 'All changes',
	thread: 'This thread',
	turn: 'Last turn',
	staged: 'Staged',
};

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
	branch?: string;
	/** Paths with something in the index, and whether all of the change is there. */
	staged?: ReadonlyMap<string, 'staged' | 'partly staged'>;
	/** Changed files this thread's own edits touched: in all of it, and in its last turn. */
	threadPaths?: ReadonlySet<string>;
	turnPaths?: ReadonlySet<string>;
	unsentComments?: number;
}

const pathOf = (file: ParsedFileDiff) => (file.isDeletedFile ? file.oldPath : file.newPath);

/**
 * Files marked viewed, per folder, with the change that was read: a file that
 * changes again is unread again. Kept for the app's run, so closing the review
 * does not lose the place in it.
 */
const viewedByFolder = new Map<string, ReadonlyMap<string, string>>();

/**
 * Studio's review surface for Git Diff: every changed file as one card, in a
 * single scrolling column, each with its path, its +/- counts, a collapse
 * chevron, and an open-file button, the way the reference review panes read.
 * Classic keeps one file at a time behind tabs. Only a working-tree viewer
 * supplies the refresh callback that enables mutation controls.
 */
export const StudioDiffStack = memo(function StudioDiffStack({
	files: allFiles,
	theme,
	cwd,
	viewType,
	colorBlindMode,
	onOpenFile,
	sshRemoteId,
	onRefresh,
	review,
	branch,
	staged,
	threadPaths,
	turnPaths,
	unsentComments = 0,
}: StudioDiffStackProps) {
	const stackRef = useRef<HTMLDivElement>(null);
	const [chosenScope, setScope] = useState<DiffScope>('all');
	const inScope: Record<DiffScope, (path: string) => boolean> = {
		all: () => true,
		thread: (path) => threadPaths?.has(path) ?? false,
		turn: (path) => turnPaths?.has(path) ?? false,
		staged: (path) => staged?.has(path) ?? false,
	};
	const scopes = (Object.keys(SCOPE_LABELS) as DiffScope[])
		.map((id) => ({ id, count: allFiles.filter((file) => inScope[id](pathOf(file))).length }))
		.filter(({ id, count }) => id === 'all' || count > 0);
	// A scope that emptied (its files were committed or unstaged) shows everything again.
	const scope = scopes.some(({ id }) => id === chosenScope) ? chosenScope : 'all';
	const files = allFiles.filter((file) => inScope[scope](pathOf(file)));
	const stagedCount = scopes.find(({ id }) => id === 'staged')?.count ?? 0;

	// Keyed by path: staging or reverting a file shifts every later index.
	// A deleted file starts folded: its header already says everything it changed.
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
		() => new Set(allFiles.filter((file) => file.isDeletedFile).map((file) => file.oldPath))
	);
	const setOpen = (path: string, open: boolean) =>
		setCollapsed((prev) => {
			if (prev.has(path) !== open) return prev;
			const next = new Set(prev);
			if (open) next.delete(path);
			else next.add(path);
			return next;
		});
	const editingTargetFile = review?.editingTarget?.file;
	const editingTargetSeq = review?.editingTarget?.seq;
	useEffect(() => {
		if (editingTargetFile && editingTargetSeq) setOpen(editingTargetFile, true);
	}, [editingTargetFile, editingTargetSeq]);

	const folderKey = `${sshRemoteId ?? ''}\0${cwd}`;
	const [viewed, setViewed] = useState<ReadonlyMap<string, string>>(
		() => viewedByFolder.get(folderKey) ?? new Map()
	);
	const isViewed = (file: ParsedFileDiff) => viewed.get(pathOf(file)) === file.diffText;
	const markViewed = (file: ParsedFileDiff, on: boolean) => {
		const next = new Map(viewed);
		if (on) next.set(pathOf(file), file.diffText);
		else next.delete(pathOf(file));
		viewedByFolder.set(folderKey, next);
		setViewed(next);
		setOpen(pathOf(file), !on);
	};
	// Only the working tree is compared with the last commit. A saved comparison
	// has two texts of its own, which it does not hand over.
	const live = !!onRefresh;
	const readBase = useMemo(
		() =>
			live
				? // `./`: the review names files from this folder, `HEAD:` from the repository's top.
					(path: string) => window.maestro.git.showFile(cwd, 'HEAD', `./${path}`, sshRemoteId)
				: undefined,
		[live, cwd, sshRemoteId]
	);
	const viewedCount = files.filter(isViewed).length;
	const [listOpen, setListOpen] = useState(false);
	const jumpTo = (path: string) => {
		setOpen(path, true);
		stackRef.current
			?.querySelector(`[data-studio-diff-card="${CSS.escape(path)}"]`)
			?.scrollIntoView({ block: 'start' });
	};

	const [busy, setBusy] = useState(false);
	const running = useRef(false);
	const [commitOpen, setCommitOpen] = useState(false);
	const [revertPaths, setRevertPaths] = useState<string[] | null>(null);
	const paths = [...new Set(files.map(pathOf))];
	const [notice, setNotice] = useState('');
	useEffect(() => {
		if (!notice) return;
		const timer = setTimeout(() => setNotice(''), 8000);
		return () => clearTimeout(timer);
	}, [notice]);
	const act = async (
		action: 'stage' | 'unstage' | 'revert' | 'commit',
		selected: string[],
		message?: string
	) => {
		if (running.current || !onRefresh) return;
		running.current = true;
		setBusy(true);
		try {
			const result =
				action === 'commit'
					? await gitService.commitAll(
							cwd,
							message!,
							sshRemoteId,
							// Always by name: a file that appeared since was never on this list.
							selected
						)
					: await gitService[action](cwd, selected, sshRemoteId);
			if (action === 'commit' && result.success) setCommitOpen(false);
			// What worked is said here, beside the changes; only a failure interrupts.
			if (!result.success) {
				notifyToast({
					color: 'red',
					title: `Git ${action} failed`,
					message: result.error || `git ${action} failed`,
				});
			} else if (action === 'revert') {
				setNotice(selected.length === 1 ? 'Reverted 1 file' : `Reverted ${selected.length} files`);
			} else if (action === 'commit') {
				const committed = 'committed' in result && result.committed;
				setNotice(
					!committed
						? 'Nothing to commit'
						: `Committed ${selected.length} ${selected.length === 1 ? 'file' : 'files'}`
				);
			}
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
	const notesOf = (file: ParsedFileDiff) =>
		[
			file.isNewFile && 'new',
			file.isDeletedFile && 'deleted',
			staged?.get(pathOf(file)) ?? false,
		].filter((note): note is string => Boolean(note));
	const addColor = colorBlindMode ? '#0077BB' : '#22c55e';
	const delColor = colorBlindMode ? '#CC3311' : '#ef4444';
	const statsByFile = useMemo(
		() => new Map(allFiles.map((file) => [file, getDiffStats(file.parsedDiff)])),
		[allFiles]
	);
	const statsOf = (file: ParsedFileDiff) => statsByFile.get(file)!;
	const totalAdded = files.reduce((sum, file) => sum + statsOf(file).additions, 0);
	const totalRemoved = files.reduce((sum, file) => sum + statsOf(file).deletions, 0);
	// Added and removed keep the colors they have in the code below.
	const codeColor = (color: string) => `color-mix(in srgb, ${color} 74%, ${theme.colors.textMain})`;
	const counts = (additions: number, deletions: number) => (
		<span data-studio-diff-counts>
			<span style={{ color: codeColor(theme.colors.success) }}>+{additions}</span>
			<span style={{ color: codeColor(theme.colors.error) }}>-{deletions}</span>
		</span>
	);

	// studio.css tints changed rows from these, so the colorblind palette reaches
	// the row tints and edges, not only the +/- counts.
	const diffColors = {
		'--studio-diff-add': addColor,
		'--studio-diff-del': delColor,
	} as CSSProperties;
	const bulk = scope === 'all' ? 'all' : 'these';

	return (
		<div data-studio-diff-stack ref={stackRef} style={diffColors}>
			<div data-studio-diff-summary>
				{scopes.length > 1 ? (
					<div role="group" aria-label="Changes to show" data-studio-diff-scopes>
						{scopes.map(({ id, count }) => (
							<button
								key={id}
								type="button"
								aria-pressed={scope === id}
								onClick={() => setScope(id)}
							>
								{SCOPE_LABELS[id]} {count}
							</button>
						))}
					</div>
				) : (
					<span>
						{files.length} {files.length === 1 ? 'file' : 'files'} changed
					</span>
				)}
				{counts(totalAdded, totalRemoved)}
				{branch && <span data-studio-diff-branch>on {branch}</span>}
				{viewedCount > 0 && (
					<span>
						{viewedCount} of {files.length} viewed
					</span>
				)}
				{notice && (
					<span role="status" data-studio-diff-notice>
						{notice}
					</span>
				)}
				<div data-studio-diff-actions>
					<button
						type="button"
						onClick={() => setListOpen((open) => !open)}
						aria-expanded={listOpen}
						aria-controls="studio-diff-files"
						aria-label={listOpen ? 'Hide the file list' : 'Show the file list'}
						title={listOpen ? 'Hide the file list' : 'Show the file list'}
						data-studio-diff-list-toggle
					>
						<List size={16} aria-hidden="true" />
					</button>
					{onRefresh && (
						<>
							<StudioDiffMenu
								theme={theme}
								label="More for these changes"
								items={[
									{
										label: `Stage ${bulk}`,
										disabled: busy || paths.length === 0,
										onSelect: () => void act('stage', paths),
									},
									{
										label: `Revert ${bulk}...`,
										disabled: busy || paths.length === 0,
										danger: true,
										onSelect: () => setRevertPaths(paths),
									},
								]}
							/>
							<button
								type="button"
								disabled={busy || paths.length === 0}
								data-primary
								onClick={() => setCommitOpen(true)}
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
							>
								Commit...
							</button>
						</>
					)}
				</div>
			</div>
			<div data-studio-diff-body>
				<nav
					id="studio-diff-files"
					aria-label="Changed files"
					data-open={listOpen}
					data-studio-diff-files
				>
					<p style={{ color: theme.colors.textDim }}>Check a file off once you have viewed it</p>
					<ul>
						{files.map((file) => {
							const path = pathOf(file);
							const stats = statsOf(file);
							return (
								<li key={path}>
									<label title="Viewed">
										<input
											type="checkbox"
											checked={isViewed(file)}
											onChange={(e) => markViewed(file, e.target.checked)}
											aria-label={`Viewed ${path}`}
											style={{ accentColor: theme.colors.accent }}
										/>
									</label>
									<button type="button" onClick={() => jumpTo(path)} title={path}>
										<span style={{ color: theme.colors.textMain }}>
											{path.slice(path.lastIndexOf('/') + 1)}
										</span>
										<span style={{ color: theme.colors.textDim }}>
											{path.slice(0, Math.max(0, path.lastIndexOf('/')))}
										</span>
									</button>
									{!file.isBinary && counts(stats.additions, stats.deletions)}
								</li>
							);
						})}
					</ul>
				</nav>
				<div className="min-w-0">
					{files.map((file, index) => {
						const stats = statsOf(file);
						const path = pathOf(file);
						const open = !collapsed.has(path);
						const fullyStaged = staged?.get(path) === 'staged';
						const stageAction = fullyStaged ? 'unstage' : 'stage';
						const stageLabel = fullyStaged ? 'Unstage' : 'Stage';
						return (
							<section key={path || `file-${index}`} data-diff-file data-studio-diff-card={path}>
								<div data-studio-diff-header data-viewed={isViewed(file) || undefined}>
									<button
										type="button"
										onClick={() => setOpen(path, !open)}
										aria-expanded={open}
										title={open ? 'Collapse' : 'Expand'}
									>
										<ChevronRight
											size={14}
											className="shrink-0"
											style={{ transform: open ? 'rotate(90deg)' : undefined }}
											aria-hidden="true"
										/>
										{/* The folder gives way first, so the file name is never the part cut. */}
										<span className="flex min-w-0" title={path}>
											<small className="truncate">{path.slice(0, path.lastIndexOf('/') + 1)}</small>
											<span className="shrink-0 max-w-full truncate">
												{path.slice(path.lastIndexOf('/') + 1)}
											</span>
										</span>
										{notesOf(file).map((note) => (
											<small key={note} className="shrink-0">
												{note}
											</small>
										))}
									</button>
									{!file.isBinary && counts(stats.additions, stats.deletions)}
									{onRefresh && (
										<button
											type="button"
											data-studio-diff-stage
											disabled={busy}
											aria-label={`${stageLabel} ${path}`}
											onClick={() => void act(stageAction, [path])}
										>
											{stageLabel}
										</button>
									)}
									<label data-studio-diff-viewed>
										<input
											type="checkbox"
											checked={isViewed(file)}
											onChange={(e) => markViewed(file, e.target.checked)}
											aria-label={`Viewed ${path}`}
											style={{ accentColor: theme.colors.accent }}
										/>
										<span>Viewed</span>
									</label>
									{(onRefresh || (onOpenFile && !file.isDeletedFile)) && (
										<StudioDiffMenu
											theme={theme}
											label={`More for ${path}`}
											items={[
												...(onOpenFile && !file.isDeletedFile
													? [{ label: 'Open file', onSelect: () => onOpenFile(file.newPath) }]
													: []),
												...(onRefresh
													? [
															{
																label: 'Revert changes...',
																disabled: busy,
																danger: true,
																onSelect: () => setRevertPaths([path]),
															},
														]
													: []),
											]}
										/>
									)}
								</div>
								{open &&
									// The image viewer reads this machine's files only.
									(file.isImage && !sshRemoteId ? (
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
									) : file.isBinary || file.isImage ? (
										<p className="px-3 py-2 text-xs" style={{ color: theme.colors.textDim }}>
											{file.isImage
												? 'Image changed. Images on a remote host cannot be shown here.'
												: 'Binary file changed'}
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
												readBase={readBase}
											/>
										))
									))}
							</section>
						);
					})}
				</div>
			</div>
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
					branch={branch}
					files={allFiles.map((file) => ({
						path: pathOf(file),
						notes: notesOf(file),
						own: threadPaths?.has(pathOf(file)),
					}))}
					initialSelection={
						new Set(
							scope !== 'all'
								? paths
								: allFiles
										.map(pathOf)
										.filter((path) =>
											stagedCount > 0 ? staged?.has(path) : (threadPaths?.has(path) ?? true)
										)
						)
					}
					unsentComments={unsentComments}
					busy={busy}
					onClose={() => setCommitOpen(false)}
					onCommit={(message, selected) => {
						void act('commit', selected, message);
					}}
				/>
			)}
		</div>
	);
});
