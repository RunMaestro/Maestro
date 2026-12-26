import { useEffect, useState } from 'react';
import type { Theme } from '../types';
import { useGitBranch } from '../contexts/GitStatusContext';
import {
	resolveGitCwd,
	resolveGitSshRemoteId,
	useGitAgentActions,
} from '../hooks/git/useGitAgentActions';
import { useSessionStore } from '../stores/sessionStore';

const commits = (count: number) => `${count} ${count === 1 ? 'commit' : 'commits'}`;

/** Nothing left to review: where the committed work goes next, while the thread is still there. */
export function StudioCleanTree({
	theme,
	sessionId,
	reviewedCwd,
}: {
	theme: Theme;
	sessionId: string;
	/** The folder the review was opened on; its thread's terminal may have moved on since. */
	reviewedCwd: string;
}) {
	const session = useSessionStore((s) => s.sessions.find((x) => x.id === sessionId));
	const { branch, ahead, push, pushRunning, canCreatePR, createPR, prRunning, switchBranch } =
		useGitAgentActions(session);
	const hasRemote = Boolean(useGitBranch().getBranchInfo(sessionId)?.remote);
	const cwd = session && resolveGitCwd(session);
	const sshRemoteId = session && resolveGitSshRemoteId(session);
	// `undefined` until Git has answered: until then no branch is known to be another one.
	const [defaultBranch, setDefaultBranch] = useState<string | null>();
	useEffect(() => {
		setDefaultBranch(undefined);
		if (!cwd) return;
		let live = true;
		void window.maestro.git.getDefaultBranch(cwd, sshRemoteId).then((result) => {
			if (live) setDefaultBranch(result.branch ?? null);
		});
		return () => {
			live = false;
		};
	}, [cwd, sshRemoteId]);
	const onDefault = branch !== undefined && branch === defaultBranch;
	if (cwd !== reviewedCwd) {
		return (
			<div data-studio-clean-tree>
				<h3 style={{ color: theme.colors.textMain }}>Everything is committed</h3>
			</div>
		);
	}

	return (
		<div data-studio-clean-tree>
			<h3 style={{ color: theme.colors.textMain }}>Everything is committed</h3>
			<p style={{ color: theme.colors.textDim }}>
				{!hasRemote
					? 'This repository has no remote yet, so there is nowhere to push.'
					: ahead > 0
						? `${commits(ahead)} on ${branch} ${ahead === 1 ? 'is' : 'are'} not pushed yet.`
						: `Nothing left to review${branch ? ` on ${branch}` : ''}.`}
			</p>
			{hasRemote && defaultBranch !== undefined && (
				<div data-studio-diff-actions>
					{(ahead > 0 || !onDefault) && (
						<button type="button" onClick={push}>
							{pushRunning ? 'Pushing...' : ahead > 0 ? `Push ${commits(ahead)}` : 'Push'}
						</button>
					)}
					{onDefault ? (
						<button type="button" onClick={switchBranch}>
							Switch branch...
						</button>
					) : (
						canCreatePR && (
							<button type="button" onClick={createPR}>
								{prRunning ? 'Creating pull request...' : 'Create pull request'}
							</button>
						)
					)}
				</div>
			)}
			{hasRemote && onDefault && (
				<p style={{ color: theme.colors.textDim }}>
					A pull request needs a branch other than {branch}.
				</p>
			)}
		</div>
	);
}
