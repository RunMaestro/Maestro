import { useEffect, useMemo, useState } from 'react';
import type { Theme } from '../types';
import { parseGitDiff } from '../utils/gitDiffParser';
import { gitService } from '../services/git';
import { useGitDetail } from '../contexts/GitStatusContext';
import { StudioDiffStack } from './StudioDiffStack';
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
}: {
	diffText: string;
	cwd: string;
	sshRemoteId?: string;
	theme: Theme;
	viewType: GitDiffViewType;
	colorBlindMode: boolean;
	onOpenFile?: (path: string) => void;
}) {
	const [currentDiff, setCurrentDiff] = useState(diffText);
	const { refreshGitStatus } = useGitDetail();
	useEffect(() => {
		setCurrentDiff(diffText);
	}, [diffText, cwd, sshRemoteId]);
	const files = useMemo(() => parseGitDiff(currentDiff, true), [currentDiff]);
	const refresh = async () => {
		await Promise.all([
			gitService.getReviewDiff(cwd, sshRemoteId).then(({ diff }) => setCurrentDiff(diff)),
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
		/>
	);
}
