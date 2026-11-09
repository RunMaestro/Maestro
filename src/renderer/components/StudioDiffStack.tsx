import { memo, useState, type CSSProperties } from 'react';
import { Diff, Hunk } from 'react-diff-view';
import { ChevronRight, ExternalLink } from 'lucide-react';
import type { Theme } from '../types';
import { getDiffStats, type ParsedFileDiff } from '../utils/gitDiffParser';
import { ImageDiffViewer } from './ImageDiffViewer';
import type { GitDiffViewType } from './GitDiffViewer';

interface StudioDiffStackProps {
	files: ParsedFileDiff[];
	theme: Theme;
	cwd: string;
	viewType: GitDiffViewType;
	colorBlindMode: boolean;
	/** Opens a repo-relative path as a preview tab; omitted when the host has no file opener. */
	onOpenFile?: (relPath: string) => void;
}

/**
 * Studio's review surface for Git Diff: every changed file as one card, in a
 * single scrolling column, each with its path, its +/- counts, a collapse
 * chevron, and an open-file button, the way the reference review panes read.
 * Classic keeps one file at a time behind tabs. Read-only: nothing here
 * stages, reverts, or commits.
 */
export const StudioDiffStack = memo(function StudioDiffStack({
	files,
	theme,
	cwd,
	viewType,
	colorBlindMode,
	onOpenFile,
}: StudioDiffStackProps) {
	const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(() => new Set());
	const toggle = (index: number) =>
		setCollapsed((prev) => {
			const next = new Set(prev);
			if (next.has(index)) next.delete(index);
			else next.add(index);
			return next;
		});
	const addColor = colorBlindMode ? '#0077BB' : '#22c55e';
	const delColor = colorBlindMode ? '#CC3311' : '#ef4444';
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
				<span className="tabular-nums" style={{ color: addColor }}>
					+{totalAdded}
				</span>
				<span className="tabular-nums" style={{ color: delColor }}>
					-{totalRemoved}
				</span>
			</div>
			{files.map((file, index) => {
				const stats = fileStats[index];
				const open = !collapsed.has(index);
				const path = file.isDeletedFile ? file.oldPath : file.newPath;
				return (
					<section key={path || `file-${index}`} data-diff-file data-studio-diff-card>
						<div
							className="flex items-center gap-2 px-3 py-2 text-xs"
							data-studio-diff-header
							style={{ color: theme.colors.textMain }}
						>
							<button
								type="button"
								onClick={() => toggle(index)}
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
								<span className="font-mono truncate">{path}</span>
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
									<span style={{ color: addColor }}>+{stats.additions}</span>
									<span style={{ color: delColor }}>-{stats.deletions}</span>
								</span>
							)}
							{onOpenFile && !file.isDeletedFile && (
								<button
									type="button"
									onClick={() => onOpenFile(file.newPath)}
									className="shrink-0 p-1 rounded hover:bg-white/10"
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
								file.parsedDiff.map((diff, diffIndex) => (
									<Diff key={diffIndex} viewType={viewType} diffType={diff.type} hunks={diff.hunks}>
										{(hunks) => hunks.map((hunk) => <Hunk key={hunk.content} hunk={hunk} />)}
									</Diff>
								))
							))}
					</section>
				);
			})}
		</div>
	);
});
