import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Theme } from '../types';
import { parseGitDiff } from '../utils/gitDiffParser';
import { editedFiles, editedPaths, pathInFolder } from '../utils/threadChanges';
import { gitService, type GitStatus } from '../services/git';
import { useGitDetail } from '../contexts/GitStatusContext';
import { useSessionStore } from '../stores/sessionStore';
import { StudioDiffStack, type StudioDiffReviewProps } from './StudioDiffStack';
import type { GitDiffViewType } from './GitDiffViewer';

/** Owns live refreshes without changing Classic or historical viewers' input. */
export function StudioWorkingDiff({
	diffText,
	cwd,
	sshRemoteId,
	sessionId,
	theme,
	viewType,
	colorBlindMode,
	onOpenFile,
	review,
	unsentComments,
	onDiffChange,
}: {
	diffText: string;
	cwd: string;
	sshRemoteId?: string;
	/** The thread reviewing, whose own edits can be shown apart from the rest. */
	sessionId?: string;
	theme: Theme;
	viewType: GitDiffViewType;
	colorBlindMode: boolean;
	onOpenFile?: (path: string) => void;
	review?: StudioDiffReviewProps;
	unsentComments?: number;
	onDiffChange?: (nextDiff: string) => void;
}) {
	const [currentDiff, setCurrentDiff] = useState(diffText);
	const [status, setStatus] = useState<GitStatus | null>(null);
	const [place, setPlace] = useState<{ root?: string; prefix?: string }>();
	const { refreshGitStatus } = useGitDetail();
	// Generation counter invalidated whenever the repository identity, incoming
	// diff snapshot, or mount lifecycle changes, preventing stale refresh
	// completions from applying one repository's diff under another's cwd.
	const repoGenRef = useRef(0);
	const readStatus = useCallback(async () => {
		const gen = repoGenRef.current;
		const [next, folder] = await Promise.all([
			gitService.getStatus(cwd, sshRemoteId),
			gitService.getFolderPlace(cwd, sshRemoteId),
		]);
		if (gen !== repoGenRef.current) return;
		setPlace(folder);
		if (!next.timedOut) setStatus(next);
	}, [cwd, sshRemoteId]);
	useEffect(() => {
		repoGenRef.current += 1;
		setCurrentDiff(diffText);
		void readStatus();
		return () => {
			repoGenRef.current += 1;
		};
	}, [diffText, readStatus]);
	const files = useMemo(() => parseGitDiff(currentDiff, true), [currentDiff]);

	const staged = useMemo(() => {
		const map = new Map<string, 'staged' | 'partly staged'>();
		for (const file of status?.files ?? []) {
			if (file.status[0] === ' ' || file.status[0] === '?') continue;
			// The review lists both names of a rename, and a commit needs both.
			const was = file.status[0] === 'R' && pathInFolder(file.path, place?.prefix);
			if (was) map.set(was, 'staged');
			const name = pathInFolder(file.renamedTo ?? file.path, place?.prefix);
			if (name) map.set(name, file.status[1] === ' ' ? 'staged' : 'partly staged');
		}
		return map;
	}, [status, place]);

	const logs = useSessionStore((s) => {
		const session = s.sessions.find((x) => x.id === sessionId);
		return session?.aiTabs.find((tab) => tab.id === session.activeTabId)?.logs;
	});
	const [threadPaths, turnPaths] = useMemo(() => {
		// Without the folder's place nobody knows what is staged, and a commit takes the thread's
		// files only when nothing is. Nothing is chosen for the person then.
		if (place?.prefix === undefined) return [new Set<string>(), new Set<string>()];
		const changed = files.map((file) => (file.isDeletedFile ? file.oldPath : file.newPath));
		return [false, true].map((lastTurnOnly) => {
			return editedFiles(editedPaths(logs ?? [], lastTurnOnly), changed, { cwd, ...place });
		});
	}, [files, logs, cwd, place]);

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
			readStatus(),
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
			branch={status?.branch}
			staged={staged}
			threadPaths={threadPaths}
			turnPaths={turnPaths}
			unsentComments={unsentComments}
		/>
	);
}
