/**
 * What deleting a worktree folder would destroy, and how to say it.
 *
 * Main measures it (`src/main/utils/worktree-removal.ts`), the Delete Worktree
 * dialog shows it, and both decide with the one rule here whether the deletion
 * needs an explicit "delete it anyway".
 */

export interface WorktreeRemovalStatus {
	/** False for a folder that is a repository of its own, not a linked worktree. */
	isLinkedWorktree: boolean;
	/** The checked-out branch, or null on a detached HEAD. */
	branch: string | null;
	/** Modified, staged and untracked entries (`git status --porcelain` lines). */
	uncommittedChanges: number;
	/**
	 * Commits held nowhere else: on no other branch for a linked worktree, on no
	 * remote for a repository of its own. Null when git could not count them.
	 */
	unmergedCommits: number | null;
	/** Set when the folder could not be checked. The counts then mean nothing. */
	error?: string;
}

/**
 * Whether the unmerged commits go away with the folder. A linked worktree on a
 * branch leaves the branch, and so its commits, in the repository.
 */
function commitsDieWithFolder(status: WorktreeRemovalStatus): boolean {
	return !status.isLinkedWorktree || status.branch === null;
}

/** Whether deleting the folder destroys work, or might, so it needs an explicit choice. */
export function worktreeRemovalNeedsForce(status: WorktreeRemovalStatus): boolean {
	if (status.error !== undefined || status.uncommittedChanges > 0) return true;
	return commitsDieWithFolder(status) && status.unmergedCommits !== 0;
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** One sentence or two per finding, empty when there is nothing to report. */
export function describeWorktreeRemovalRisks(status: WorktreeRemovalStatus): string[] {
	if (status.error !== undefined) {
		return [`Could not check this folder for uncommitted work: ${status.error}`];
	}
	const risks: string[] = [];
	if (status.uncommittedChanges > 0) {
		risks.push(
			`${plural(status.uncommittedChanges, 'uncommitted change')}. Deleting the folder destroys this work.`
		);
	}
	const count = status.unmergedCommits;
	if (count === null) {
		risks.push('Could not check for unmerged commits.');
	} else if (count > 0) {
		const commits = plural(count, 'commit');
		if (!status.isLinkedWorktree) {
			risks.push(`${commits} not pushed to a remote. Deleting the folder destroys this work.`);
		} else if (status.branch === null) {
			risks.push(`${commits} on no branch. Deleting the folder destroys this work.`);
		} else {
			risks.push(
				`${commits} on ${status.branch} not merged into another branch. The branch stays in the repository.`
			);
		}
	}
	return risks;
}
