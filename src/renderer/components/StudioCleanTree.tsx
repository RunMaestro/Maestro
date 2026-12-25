import type { Theme } from '../types';
import { useSessionStore } from '../stores/sessionStore';
import { useGitAgentActions } from '../hooks/git/useGitAgentActions';

/** Nothing left to review: where the committed work goes next. */
export function StudioCleanTree({ theme, sessionId }: { theme: Theme; sessionId: string }) {
	const session = useSessionStore((s) => s.sessions.find((x) => x.id === sessionId));
	const { branch, ahead, push, pushRunning, canCreatePR, createPR, prRunning } =
		useGitAgentActions(session);

	return (
		<div data-studio-clean-tree>
			<h3 style={{ color: theme.colors.textMain }}>Everything is committed</h3>
			<p style={{ color: theme.colors.textDim }}>
				{branch ? `Nothing left to review on ${branch}.` : 'Nothing left to review.'}
				{ahead > 0 &&
					` ${ahead} ${ahead === 1 ? 'commit is' : 'commits are'} not on the remote yet.`}
			</p>
			<div data-studio-diff-actions>
				<button type="button" onClick={push}>
					{pushRunning ? 'Pushing...' : 'Push'}
				</button>
				{canCreatePR && (
					<button type="button" onClick={createPR}>
						{prRunning ? 'Creating pull request...' : 'Create pull request'}
					</button>
				)}
			</div>
		</div>
	);
}
