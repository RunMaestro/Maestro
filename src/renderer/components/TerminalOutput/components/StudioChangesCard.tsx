import { memo, useEffect, useMemo, useState } from 'react';
import type { LogEntry } from '../../../types';
import { useGitDetail } from '../../../contexts/GitStatusContext';
import { usePhoneLayout } from '../../../hooks/ui/useViewportBreakpoint';
import { resolveGitCwd, resolveGitSshRemoteId } from '../../../hooks/git/useGitAgentActions';
import { gitService } from '../../../services/git';
import { selectModalOpen, useModalStore } from '../../../stores/modalStore';
import { useSessionStore } from '../../../stores/sessionStore';
import { editedPaths, isEditedPath } from '../../../utils/threadChanges';
import { projectFolderDisplayName } from '../../../utils/studioThreads';

const NO_LOGS: readonly LogEntry[] = [];

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const count = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;

/**
 * What is there to review, in one line: the files this thread's own edits
 * touched that are not committed, by name, and how many more the folder holds.
 * It is the one place that counts changed files.
 */
export const StudioChangesCard = memo(function StudioChangesCard({
	sessionId,
	logs = NO_LOGS,
	onReview,
}: {
	sessionId: string;
	/** The thread's transcript; absent before its first message. */
	logs?: readonly LogEntry[];
	onReview: () => void;
}) {
	const { getFileDetails } = useGitDetail();
	const edited = useMemo(() => editedPaths(logs), [logs]);
	const folder = useSessionStore((s) => {
		const session = s.sessions.find((candidate) => candidate.id === sessionId);
		return session && projectFolderDisplayName(session.worktreeOf || session.cwd);
	});
	// A phone browser polls no file list, to save its connection, so the list is
	// read here instead: when a turn rests, and again after the review closes.
	const readsItself = usePhoneLayout();
	const reviewing = useModalStore(selectModalOpen('gitDiff'));
	const [read, setRead] = useState<{ path: string; renamedTo?: string }[]>();
	useEffect(() => {
		if (!readsItself || reviewing) return;
		const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
		if (!session?.isGitRepo) return;
		let live = true;
		void gitService
			.getStatus(resolveGitCwd(session), resolveGitSshRemoteId(session))
			.then((status) => {
				if (live) setRead(status.files);
			});
		return () => {
			live = false;
		};
	}, [readsItself, reviewing, edited, sessionId]);
	const changes: readonly { path: string; renamedTo?: string }[] | undefined = readsItself
		? read
		: getFileDetails(sessionId)?.fileChanges;
	// A renamed file goes by the name it has now.
	const uncommitted = changes?.map((file) => ({ path: file.renamedTo ?? file.path }));
	if (!uncommitted?.length) return null;
	const own = uncommitted.filter((file) => isEditedPath(edited, file.path));
	const others = uncommitted.length - own.length;

	return (
		<section data-studio-changes aria-label="Uncommitted changes">
			<p>
				{own.length > 0 ? (
					<>
						<span title={own.map((file) => file.path).join('\n')}>
							Changed {own.map((file) => nameOf(file.path)).join(', ')}
						</span>
						{others > 0 && <small>{`${others} more uncommitted here`}</small>}
					</>
				) : (
					<small>{`All work in ${folder}: ${count(others)} uncommitted`}</small>
				)}
			</p>
			<button type="button" onClick={onReview}>
				Review
			</button>
		</section>
	);
});
