import { memo } from 'react';
import type { Theme } from '../../../types';
import { useGitDetail, useGitFileStatus } from '../../../contexts/GitStatusContext';
import { GitChangeCounts } from '../../ui/GitChangeCounts';

const LISTED_FILES = 3;

/**
 * What a resting thread leaves to review: the folder's uncommitted files, with
 * the way into Git Diff. It counts the whole working tree, not only this turn.
 */
export const StudioChangesCard = memo(function StudioChangesCard({
	theme,
	sessionId,
	onReview,
}: {
	theme: Theme;
	sessionId: string;
	onReview: () => void;
}) {
	const { getFileCount } = useGitFileStatus();
	const { getFileDetails } = useGitDetail();
	const fileCount = getFileCount(sessionId);
	const details = getFileDetails(sessionId);
	if (!fileCount || !details?.fileChanges?.length) return null;
	const hidden = details.fileChanges.length - LISTED_FILES;

	return (
		<section data-studio-changes aria-label="Uncommitted changes">
			<div className="flex items-center gap-3">
				<span style={{ color: theme.colors.textMain }} data-studio-changes-title>
					{fileCount} uncommitted {fileCount === 1 ? 'file' : 'files'}
				</span>
				<GitChangeCounts
					theme={theme}
					totals={{
						fileCount,
						additions: details.totalAdditions,
						deletions: details.totalDeletions,
						modified: details.modifiedCount,
					}}
				/>
				<button type="button" onClick={onReview} style={{ color: theme.colors.textMain }}>
					Review
				</button>
			</div>
			<ul style={{ color: theme.colors.textDim }}>
				{details.fileChanges.slice(0, LISTED_FILES).map((file) => (
					<li key={file.path} title={file.path} className="flex min-w-0">
						<span className="truncate">{file.path.slice(0, file.path.lastIndexOf('/') + 1)}</span>
						<span className="shrink-0 max-w-full truncate" style={{ color: theme.colors.textMain }}>
							{file.path.slice(file.path.lastIndexOf('/') + 1)}
						</span>
					</li>
				))}
				{hidden > 0 && <li>{hidden} more</li>}
			</ul>
		</section>
	);
});
