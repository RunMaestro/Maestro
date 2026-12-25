import { memo, useMemo } from 'react';
import type { LogEntry, Theme } from '../../../types';
import { useGitDetail } from '../../../contexts/GitStatusContext';
import { editedPaths, isEditedPath } from '../../../utils/threadChanges';

const LISTED_FILES = 3;

const split = (path: string) => path.lastIndexOf('/') + 1;

/**
 * What a resting thread leaves to review: the files its own edits touched that
 * are still uncommitted. Other changes in the folder are only counted, and
 * named as someone else's.
 */
export const StudioChangesCard = memo(function StudioChangesCard({
	theme,
	sessionId,
	logs,
	onReview,
}: {
	theme: Theme;
	sessionId: string;
	logs: readonly LogEntry[];
	onReview: () => void;
}) {
	const { getFileDetails } = useGitDetail();
	const uncommitted = getFileDetails(sessionId)?.fileChanges;
	const edited = useMemo(() => editedPaths(logs), [logs]);
	const changed = uncommitted?.filter((file) => isEditedPath(edited, file.path)) ?? [];
	if (!uncommitted || changed.length === 0) return null;
	const hidden = changed.length - LISTED_FILES;
	const others = uncommitted.length - changed.length;

	return (
		<section data-studio-changes aria-label="Changes from this thread">
			<div className="flex items-center gap-3">
				<span style={{ color: theme.colors.textMain }} data-studio-changes-title>
					This thread changed {changed.length} {changed.length === 1 ? 'file' : 'files'}
				</span>
				<button type="button" onClick={onReview} style={{ color: theme.colors.textMain }}>
					Review
				</button>
			</div>
			<ul style={{ color: theme.colors.textDim }}>
				{changed.slice(0, LISTED_FILES).map((file) => (
					<li key={file.path} title={file.path} className="flex min-w-0">
						<span className="truncate">{file.path.slice(0, split(file.path))}</span>
						<span className="shrink-0 max-w-full truncate" style={{ color: theme.colors.textMain }}>
							{file.path.slice(split(file.path))}
						</span>
					</li>
				))}
				{hidden > 0 && <li>{hidden} more</li>}
			</ul>
			{others > 0 && (
				<p style={{ color: theme.colors.textDim }}>
					{others} other uncommitted {others === 1 ? 'file' : 'files'} in this folder
				</p>
			)}
		</section>
	);
});
