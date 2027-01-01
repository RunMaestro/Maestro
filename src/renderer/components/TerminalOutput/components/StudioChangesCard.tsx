import { memo, useEffect, useMemo, useState } from 'react';
import { FileDiff } from 'lucide-react';
import type { LogEntry, Session } from '../../../types';
import { useGitDetail } from '../../../contexts/GitStatusContext';
import { usePhoneLayout } from '../../../hooks/ui/useViewportBreakpoint';
import { resolveGitCwd, resolveGitSshRemoteId } from '../../../hooks/git/useGitAgentActions';
import { gitService } from '../../../services/git';
import { selectModalOpen, useModalStore } from '../../../stores/modalStore';
import { useSessionStore } from '../../../stores/sessionStore';
import { editedFiles, editedPaths, pathInFolder } from '../../../utils/threadChanges';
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
	const of = <T,>(read: (session: Session) => T) => {
		return (s: { sessions: Session[] }) => {
			const session = s.sessions.find((candidate) => candidate.id === sessionId);
			return session && read(session);
		};
	};
	const cwd = useSessionStore(of(resolveGitCwd));
	const sshRemoteId = useSessionStore(of(resolveGitSshRemoteId));
	const isGitRepo = useSessionStore(of((session) => session.isGitRepo));
	const folder = useSessionStore(
		of((session) => projectFolderDisplayName(session.worktreeOf || session.cwd))
	);
	const edited = useMemo(() => editedPaths(logs), [logs]);
	const [place, setPlace] = useState<{ root?: string; prefix?: string }>();
	useEffect(() => {
		setPlace(undefined);
		if (!cwd || !isGitRepo) return;
		let live = true;
		void gitService.getFolderPlace(cwd, sshRemoteId).then((next) => {
			if (live) setPlace(next);
		});
		return () => {
			live = false;
		};
	}, [cwd, sshRemoteId, isGitRepo]);
	// A phone browser polls no file list, to save its connection, so the list is
	// read here instead: when a turn rests, and again after the review closes.
	const readsItself = usePhoneLayout();
	const reviewing = useModalStore(selectModalOpen('gitDiff'));
	const [read, setRead] = useState<{ path: string; renamedTo?: string }[]>();
	// Another folder's files say nothing about this one.
	useEffect(() => setRead(undefined), [cwd, sshRemoteId]);
	useEffect(() => {
		if (!readsItself || reviewing || !cwd || !isGitRepo) return;
		let live = true;
		void gitService.getStatus(cwd, sshRemoteId).then((status) => {
			if (live) setRead(status.files);
		});
		return () => {
			live = false;
		};
	}, [readsItself, reviewing, edited, cwd, sshRemoteId, isGitRepo]);
	const changes: readonly { path: string; renamedTo?: string }[] | undefined = readsItself
		? read
		: getFileDetails(sessionId)?.fileChanges;
	// The files the review will list. A renamed one goes by the name it has now.
	const uncommitted = changes?.flatMap(
		(file) => pathInFolder(file.renamedTo ?? file.path, place?.prefix) ?? []
	);
	if (!cwd || !uncommitted?.length) return null;
	const own = [...editedFiles(edited, uncommitted, { cwd, ...place })];
	const others = uncommitted.length - own.length;

	return (
		<section data-studio-changes aria-label="Uncommitted changes">
			<FileDiff size={15} className="shrink-0" aria-hidden="true" />
			<p>
				{own.length > 0 ? (
					<>
						<span title={own.join('\n')}>Changed {own.map(nameOf).join(', ')}</span>
						{others > 0 && <small>{`${others} more uncommitted here`}</small>}
					</>
				) : (
					<small>{`All work in ${folder}: ${count(others)} uncommitted`}</small>
				)}
			</p>
			<button type="button" onClick={onReview}>
				Review changes
			</button>
		</section>
	);
});
