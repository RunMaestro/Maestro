/**
 * GitChangeCounts - the `+206 −37 ~5` readout for a working tree.
 *
 * One component behind every surface that reports uncommitted changes: the
 * header git status widget, the header branch pill menu, and the Left Bar
 * right-click menu. Keeping it shared is what makes "is there a diff?" look the
 * same wherever it's asked.
 *
 * Line-level counts only exist for the active agent (git status polling skips
 * numstat for the others), so when they're all zero but files did change this
 * degrades to a plain changed-file count rather than rendering nothing.
 *
 * Counts are magnitudes here (`662K`); `formatGitChangeSummary()` carries the
 * exact figures for the tooltip.
 */

import { memo } from 'react';
import { FileDiff, FileEdit, Minus, Plus } from 'lucide-react';
import { formatNumberWhole } from '../../../shared/formatters';
import type { GitChangeTotals } from '../../../shared/gitUtils';
import type { Theme } from '../../types';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';

export interface GitChangeCountsProps {
	theme: Theme;
	/** Change totals for the agent's working tree. */
	totals: GitChangeTotals;
	/** Wrapper classes, for spacing/alignment at the call site. */
	className?: string;
	/** Icon sizing, so a menu badge can be smaller than the header widget. */
	iconClassName?: string;
	/** Show only changed files in a compact summary such as a submenu trigger. */
	filesOnly?: boolean;
}

export const GitChangeCounts = memo(function GitChangeCounts({
	theme,
	totals,
	className = 'flex items-center gap-2',
	iconClassName = 'w-3 h-3',
	filesOnly = false,
}: GitChangeCountsProps) {
	const { fileCount, additions, deletions, modified } = totals;
	const studio = useSettingsStore(selectStudioEnabled);
	if (fileCount <= 0) return null;

	// These line counts leave out new files, so in Studio they would disagree
	// with the review they open. The file count is the same in both.
	if (studio) {
		return (
			<span className={className} data-testid="git-change-counts">
				{formatNumberWhole(fileCount)} {fileCount === 1 ? 'file' : 'files'}
			</span>
		);
	}

	// Fallback readout: files changed, but nobody counted the lines.
	if (filesOnly || (additions === 0 && deletions === 0 && modified === 0)) {
		return (
			<span className={className} data-testid="git-change-counts">
				<span className="flex items-center gap-0.5" style={{ color: theme.colors.textDim }}>
					<FileDiff className={iconClassName} />
					{formatNumberWhole(fileCount)}
				</span>
			</span>
		);
	}

	return (
		<span className={className} data-testid="git-change-counts">
			{additions > 0 && (
				<span className="flex items-center gap-0.5" style={{ color: theme.colors.success }}>
					<Plus className={iconClassName} />
					{formatNumberWhole(additions)}
				</span>
			)}
			{deletions > 0 && (
				<span className="flex items-center gap-0.5" style={{ color: theme.colors.error }}>
					<Minus className={iconClassName} />
					{formatNumberWhole(deletions)}
				</span>
			)}
			{modified > 0 && (
				<span className="flex items-center gap-0.5" style={{ color: theme.colors.warning }}>
					<FileEdit className={iconClassName} />
					{formatNumberWhole(modified)}
				</span>
			)}
		</span>
	);
});

export default GitChangeCounts;
