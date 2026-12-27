/**
 * What the Delete Worktree dialog and the deletion behind it both ask before a
 * worktree folder goes away.
 */

import { ipcErrorMessage } from '../../shared/serializeError';
import type { WorktreeRemovalStatus } from '../../shared/worktreeRemoval';
import type { Session } from '../types';
import { getWorktreeSshRemoteId } from '../utils/worktreeSession';

/** Why the folder of this agent cannot be deleted from here at all, or null when it can. */
export function worktreeDeletionBlocker(session: Session): string | null {
	// The path names a folder on the host. This machine may hold another one there.
	return session.liftedTo ? 'This agent runs on its host. Delete the worktree folder there.' : null;
}

/** What deleting the agent's worktree folder would destroy, on whichever machine holds it. */
export async function checkWorktreeRemoval(session: Session): Promise<WorktreeRemovalStatus> {
	try {
		return await window.maestro.git.worktreeRemovalStatus(
			session.cwd,
			getWorktreeSshRemoteId(session, true)
		);
	} catch (error) {
		// Not knowing is not the same as nothing to lose: it needs the explicit choice.
		return {
			isLinkedWorktree: false,
			branch: null,
			uncommittedChanges: 0,
			unmergedCommits: null,
			error: ipcErrorMessage(error, 'the check failed'),
		};
	}
}
