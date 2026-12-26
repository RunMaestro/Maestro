import { useState, useRef, useEffect, memo } from 'react';
import { createPortal } from 'react-dom';
import { GitBranch, FileDiff, History } from 'lucide-react';
import type { Theme } from '../types';
import { useGitFileStatus, useGitDetail, type GitFileChange } from '../contexts/GitStatusContext';
import { useAnchoredMenuPosition } from '../hooks/ui/useAnchoredMenuPosition';
import { GitChangeCounts } from './ui/GitChangeCounts';
import { StartTruncatedText } from './ui/StartTruncatedText';
import { selectStudioEnabled, useSettingsStore } from '../stores/settingsStore';
import { formatCount, formatNumberWhole } from '../../shared/formatters';
import { formatGitChangeSummary, type GitChangeTotals } from '../../shared/gitUtils';
import { elevatedSurfaceStyle } from '../utils/elevatedSurface';

interface GitStatusWidgetProps {
	/** Session ID to look up git status from context */
	sessionId: string;
	/** Whether this session is a git repo */
	isGitRepo: boolean;
	theme: Theme;
	onViewDiff: () => void;
	onViewLog?: () => void;
}

/**
 * GitStatusWidget - Displays git file changes with GitHub-style diff bars
 *
 * Consumes git status data from focused contexts to reduce cascade re-renders:
 * - useGitFileStatus for file counts (changes on file operations)
 * - useGitDetail for detailed file changes (only for active session)
 *
 * The context provides detailed file changes (with line additions/deletions)
 * only for the active session. Non-active sessions will show basic file counts.
 *
 * PERF: Memoized to prevent re-renders when parent re-renders with same props.
 */
export const GitStatusWidget = memo(function GitStatusWidget({
	sessionId,
	isGitRepo,
	theme,
	onViewDiff,
	onViewLog,
}: GitStatusWidgetProps) {
	// Tooltip hover state with timeout for smooth UX
	const [tooltipOpen, setTooltipOpen] = useState(false);
	const tooltipTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
	// The widget itself, used to position the portaled tooltip beneath it.
	const anchorRef = useRef<HTMLDivElement>(null);

	/** Cancel a pending close (pointer re-entered the widget or the tooltip). */
	const keepOpen = () => {
		if (tooltipTimeout.current) {
			clearTimeout(tooltipTimeout.current);
			tooltipTimeout.current = null;
		}
		setTooltipOpen(true);
	};

	/** Close after a grace period so the pointer can travel to the tooltip. */
	const scheduleClose = () => {
		if (tooltipTimeout.current) clearTimeout(tooltipTimeout.current);
		tooltipTimeout.current = setTimeout(() => {
			setTooltipOpen(false);
			tooltipTimeout.current = null;
		}, 150);
	};

	// Get git status from focused contexts
	const { getFileCount } = useGitFileStatus();
	const { getFileDetails } = useGitDetail();

	const studio = useSettingsStore(selectStudioEnabled);
	const fileCount = getFileCount(sessionId);
	const fileDetails = getFileDetails(sessionId);

	// Cleanup hover timeout on unmount
	useEffect(() => {
		return () => {
			if (tooltipTimeout.current) {
				clearTimeout(tooltipTimeout.current);
			}
		};
	}, []);

	// Don't render if not a git repo or no file count or no changes
	if (!isGitRepo || fileCount === 0) {
		return null;
	}

	// Use detailed file changes if available (active session), otherwise show basic counts
	const fileChanges = fileDetails?.fileChanges || [];
	const additions = fileDetails?.totalAdditions ?? 0;
	const deletions = fileDetails?.totalDeletions ?? 0;
	const modified = fileDetails?.modifiedCount ?? 0;
	const totalChanges = additions + deletions + modified;
	const totals: GitChangeTotals = { fileCount, additions, deletions, modified };

	return (
		<div
			ref={anchorRef}
			className="relative shrink-0"
			onMouseEnter={keepOpen}
			onMouseLeave={scheduleClose}
		>
			<button
				onClick={onViewDiff}
				className="flex items-center gap-2 px-2 py-1 rounded text-xs transition-colors hover:bg-white/5"
				// Styling hook only (studio.css): Studio joins it to the branch pill.
				data-header-git-changes
				style={{ color: theme.colors.textMain }}
				title={
					studio
						? `${fileCount} changed ${fileCount === 1 ? 'file' : 'files'}. Open the review`
						: formatGitChangeSummary(totals)
				}
			>
				{/* Compact mode: just show file count - shown at narrow widths via CSS */}
				<span className="header-git-status-compact flex items-center gap-1" aria-hidden="true">
					<FileDiff className="w-3 h-3" style={{ color: theme.colors.textDim }} />
					<span style={{ color: theme.colors.textDim }}>{formatNumberWhole(fileCount)}</span>
				</span>

				{/* Full mode: show breakdown by type - shown at wider widths via CSS.
				    Same readout the git menus badge their diff row with. */}
				<span className="header-git-status-full flex items-center gap-2">
					<GitBranch className="w-3 h-3" />
					<GitChangeCounts theme={theme} totals={totals} />
				</span>
			</button>

			{/* Changed-files tooltip. Portaled out of the header: the Main Panel
			    header clips its left cluster with overflow-hidden, which used to
			    swallow this entire panel. See useAnchoredMenuPosition. */}
			{tooltipOpen && fileChanges.length > 0 && (
				<GitStatusTooltip
					anchorRef={anchorRef}
					theme={theme}
					fileChanges={fileChanges}
					totalChanges={totalChanges}
					additions={additions}
					deletions={deletions}
					onViewDiff={onViewDiff}
					onViewLog={onViewLog}
					onKeepOpen={keepOpen}
					onScheduleClose={scheduleClose}
				/>
			)}
		</div>
	);
});

interface GitStatusTooltipProps {
	anchorRef: React.RefObject<HTMLDivElement | null>;
	theme: Theme;
	fileChanges: GitFileChange[];
	totalChanges: number;
	additions: number;
	deletions: number;
	onViewDiff: () => void;
	onViewLog?: () => void;
	onKeepOpen: () => void;
	onScheduleClose: () => void;
}

/**
 * The changed-files panel, portaled to document.body.
 *
 * Split into its own component so the positioning hook runs on mount (hooks
 * can't be called conditionally). The old inline version also carried an
 * invisible "bridge" div to cover the gap between widget and panel; that's
 * unnecessary here because the 150ms close delay already covers the few pixels,
 * and the bridge itself was clipped and therefore never worked.
 */
function GitStatusTooltip({
	anchorRef,
	theme,
	fileChanges,
	totalChanges,
	additions,
	deletions,
	onViewDiff,
	onViewLog,
	onKeepOpen,
	onScheduleClose,
}: GitStatusTooltipProps) {
	const tooltipRef = useRef<HTMLDivElement>(null);
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(tooltipRef, anchorRef);

	return createPortal(
		<div
			ref={tooltipRef}
			className="fixed flex flex-col w-max max-w-[min(560px,calc(100vw-16px))] rounded z-[100] pointer-events-auto"
			style={{
				left,
				top,
				maxHeight,
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
			}}
			onMouseEnter={onKeepOpen}
			onMouseLeave={onScheduleClose}
			data-testid="git-status-tooltip"
		>
			<div
				className="shrink-0 text-2xs uppercase font-bold p-3 border-b"
				style={{
					color: theme.colors.textDim,
					borderColor: theme.colors.border,
				}}
			>
				Changed Files ({formatCount(totalChanges)}) • +{formatCount(additions)} −
				{formatCount(deletions)}
			</div>
			<div className="min-h-0 max-h-96 overflow-y-auto scrollbar-thin">
				{fileChanges.map((file: GitFileChange, idx: number) => {
					const total = file.additions + file.deletions;
					const maxBarWidth = 60; // Max width in pixels for the bar
					const additionsWidth = total > 0 ? (file.additions / total) * maxBarWidth : 0;
					const deletionsWidth = total > 0 ? (file.deletions / total) * maxBarWidth : 0;

					return (
						<div
							key={idx}
							className="px-3 py-2 text-xs border-b last:border-b-0"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
						>
							<div className="flex items-center justify-between gap-3 mb-1">
								<StartTruncatedText className="font-mono flex-1">{file.path}</StartTruncatedText>
								<div className="flex items-center gap-2 shrink-0 text-2xs">
									{file.additions > 0 && (
										<span style={{ color: theme.colors.success }}>
											+{formatCount(file.additions)}
										</span>
									)}
									{file.deletions > 0 && (
										<span style={{ color: theme.colors.error }}>
											−{formatCount(file.deletions)}
										</span>
									)}
								</div>
							</div>
							{/* GitHub-style diff bar */}
							{total > 0 && (
								<div className="flex gap-0.5 h-2">
									{file.additions > 0 && (
										<div
											className="bg-green-500 rounded-sm"
											style={{ width: `${additionsWidth}px` }}
										/>
									)}
									{file.deletions > 0 && (
										<div
											className="bg-red-500 rounded-sm"
											style={{ width: `${deletionsWidth}px` }}
										/>
									)}
								</div>
							)}
						</div>
					);
				})}
			</div>
			<button
				onClick={onViewDiff}
				className="flex items-center justify-center gap-2 text-xs p-2 border-t w-full hover:bg-white/10 transition-colors cursor-pointer"
				style={{
					color: theme.colors.textDim,
					borderColor: theme.colors.border,
				}}
			>
				<FileDiff className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
				View Full Diff
			</button>
			{onViewLog && (
				<button
					onClick={onViewLog}
					className="flex items-center justify-center gap-2 text-xs p-2 border-t w-full hover:bg-white/10 transition-colors cursor-pointer"
					style={{
						color: theme.colors.textDim,
						borderColor: theme.colors.border,
					}}
				>
					<History className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
					View Git Log
				</button>
			)}
		</div>,
		document.body
	);
}
