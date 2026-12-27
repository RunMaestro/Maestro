/**
 * Deleting a worktree folder, on this machine or on an SSH remote, and what
 * the deletion would destroy.
 *
 * Without `force`, git alone removes the folder, and only when nothing in it
 * would be lost. The recursive delete behind it (a folder git does not know, a
 * worktree with submodules) needs `force`, which only a person's explicit
 * choice may set.
 */

import fs from 'fs/promises';
import path from 'path';
import type { SshRemoteConfig } from '../../shared/types';
import {
	describeWorktreeRemovalRisks,
	worktreeRemovalNeedsForce,
	type WorktreeRemovalStatus,
} from '../../shared/worktreeRemoval';
import { execGit, removeWorktreeRemote } from './remote-git';

export interface WorktreeRemovalResult {
	success: boolean;
	error?: string;
	hasUncommittedChanges?: boolean;
}

/** The revisions that count as "somewhere else" for the commits of this folder. */
function unmergedCommitArgs(isLinkedWorktree: boolean, branch: string | null): string[] {
	// A repository of its own takes every branch with it: only a remote keeps them.
	if (!isLinkedWorktree) return ['HEAD', '--branches', '--not', '--remotes'];
	if (branch === null) return ['HEAD', '--not', '--branches', '--remotes', '--tags'];
	// The branch itself and its pushed copies do not make its commits merged.
	return [
		'HEAD',
		'--not',
		`--exclude=${branch}`,
		'--branches',
		`--exclude=*/${branch}`,
		'--remotes',
	];
}

/** What deleting the folder at `worktreePath` would destroy. Never throws. */
export async function getWorktreeRemovalStatus(
	worktreePath: string,
	sshRemote?: SshRemoteConfig | null
): Promise<WorktreeRemovalStatus> {
	const git = (args: string[]) =>
		execGit(args, worktreePath, sshRemote, worktreePath, { retryOnStale: true });

	const [dirs, head, changes] = await Promise.all([
		git(['rev-parse', '--git-dir', '--git-common-dir']),
		git(['symbolic-ref', '--short', '-q', 'HEAD']),
		git(['--no-optional-locks', 'status', '--porcelain']),
	]);
	const failed = [dirs, changes].find((result) => result.exitCode !== 0);
	if (failed) {
		return {
			isLinkedWorktree: false,
			branch: null,
			uncommittedChanges: 0,
			unmergedCommits: null,
			error: failed.stderr.trim() || 'git could not read it',
		};
	}

	const [gitDir, commonDir] = dirs.stdout.split('\n').map((line) => line.trim());
	const isLinkedWorktree = gitDir !== commonDir;
	const branch = head.exitCode === 0 ? head.stdout.trim() || null : null;
	const count = await git(['rev-list', '--count', ...unmergedCommitArgs(isLinkedWorktree, branch)]);
	const unmergedCommits = Number.parseInt(count.stdout.trim(), 10);
	return {
		isLinkedWorktree,
		branch,
		uncommittedChanges: changes.stdout.split('\n').filter((line) => line.trim()).length,
		unmergedCommits:
			count.exitCode === 0 && Number.isFinite(unmergedCommits) ? unmergedCommits : null,
	};
}

/** Delete the worktree folder. Refuses without `force` when that would destroy work. */
export async function removeWorktree(
	worktreePath: string,
	force: boolean,
	sshRemote?: SshRemoteConfig | null
): Promise<WorktreeRemovalResult> {
	if (!sshRemote) await fs.access(worktreePath);

	if (!force) {
		const status = await getWorktreeRemovalStatus(worktreePath, sshRemote);
		if (worktreeRemovalNeedsForce(status)) {
			return {
				success: false,
				error: describeWorktreeRemovalRisks(status).join(' '),
				...(status.uncommittedChanges > 0 ? { hasUncommittedChanges: true } : {}),
			};
		}
	}

	if (sshRemote) {
		const result = await removeWorktreeRemote(worktreePath, force, sshRemote);
		return result.success ? { success: true } : { success: false, error: result.error };
	}

	// Run from the shared git directory: Windows does not delete the folder a
	// process is running in.
	const commonDir = await execGit(['rev-parse', '--git-common-dir'], worktreePath);
	const removed = await execGit(
		['worktree', 'remove', ...(force ? ['--force'] : []), path.resolve(worktreePath)],
		commonDir.exitCode === 0
			? path.resolve(worktreePath, commonDir.stdout.trim())
			: path.dirname(path.resolve(worktreePath))
	);
	if (removed.exitCode === 0) return { success: true };
	if (!force) {
		return { success: false, error: removed.stderr.trim() || 'git could not remove the worktree' };
	}
	await fs.rm(worktreePath, { recursive: true, force: true });
	return { success: true };
}
