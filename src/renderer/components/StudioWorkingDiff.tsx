import { useEffect, useMemo, useRef, useState } from 'react';
import type { Theme } from '../types';
import { parseGitDiff } from '../utils/gitDiffParser';
import { gitService } from '../services/git';
import { useGitDetail } from '../contexts/GitStatusContext';
import { StudioDiffStack, type StudioDiffReviewProps } from './StudioDiffStack';
import type { GitDiffViewType } from './GitDiffViewer';

/** Owns live refreshes without changing Classic or historical viewers' input. */
export function StudioWorkingDiff({
	diffText,
	cwd,
	sshRemoteId,
	theme,
	viewType,
	colorBlindMode,
	onOpenFile,
	review,
	onDiffChange,
}: {
	diffText: string;
	cwd: string;
	sshRemoteId?: string;
	theme: Theme;
	viewType: GitDiffViewType;
	colorBlindMode: boolean;
	onOpenFile?: (path: string) => void;
	review?: StudioDiffReviewProps;
	onDiffChange?: (nextDiff: string) => void;
}) {
	const [currentDiff, setCurrentDiff] = useState(diffText);
	const { refreshGitStatus } = useGitDetail();
	// Generation counter invalidated whenever the repository identity, incoming
	// diff snapshot, or mount lifecycle changes, preventing stale refresh
	// completions from applying one repository's diff under another's cwd.
	const repoGenRef = useRef(0);
	useEffect(() => {
		repoGenRef.current += 1;
		setCurrentDiff(diffText);
		return () => {
			repoGenRef.current += 1;
		};
	}, [diffText, cwd, sshRemoteId]);
	const files = useMemo(() => parseGitDiff(currentDiff, true), [currentDiff]);
	const refresh = async () => {
		const gen = repoGenRef.current;
		await Promise.all([
			gitService
				.getReviewDiff(cwd, sshRemoteId)
				.then(({ diff }) => {
					if (gen !== repoGenRef.current) return;
					setCurrentDiff(diff);
					onDiffChange?.(diff);
				})
				.catch(() => {
					// Preserve current diff on transient disconnect/error instead of rejecting unhandled.
				}),
			refreshGitStatus(),
		]);
	};
	return (
		<StudioDiffStack
			files={files}
			cwd={cwd}
			sshRemoteId={sshRemoteId}
			theme={theme}
			viewType={viewType}
			colorBlindMode={colorBlindMode}
			onOpenFile={onOpenFile}
			onRefresh={refresh}
			review={review}
		/>
	);
}
