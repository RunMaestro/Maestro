/**
 * Commit-pinned local merge for reviewed Pianola AgentRuns.
 *
 * Refuses to merge unless the run has passing checks, zero open review findings,
 * a recorded 40-char `reviewedCommit` SHA, a clean target repository, and the
 * branch HEAD strictly equals `reviewedCommit`. Never pushes to any remote.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFileNoThrow } from '../maestro-lib/launch/exec-file';
import type { AgentRun } from '../agent-run/types';

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const GIT_TIMEOUT_MS = 30_000;

export interface ReviewedMergeEligibility {
	eligible: boolean;
	error?: string;
	reviewedCommit?: string;
	branch?: string;
	baseBranch?: string;
	repoDir?: string;
}

export interface MergeReviewedResult {
	ok: boolean;
	status: 'merged' | 'conflict' | 'failed';
	mergeCommit?: string;
	reviewedCommit?: string;
	branch?: string;
	baseBranch?: string;
	error?: string;
	recordingWarning?: string;
}

export function isCommitSha(value: unknown): value is string {
	return typeof value === 'string' && COMMIT_SHA_RE.test(value.trim());
}

/** Reject leading-dash option injection, whitespace, control characters, and ref-traversal tokens. */
export function isSafeBranchName(value: unknown): value is string {
	if (typeof value !== 'string') return false;
	const name = value.trim();
	if (!name || name.startsWith('-') || name.endsWith('/') || name.endsWith('.')) return false;
	if (/[\s~^:?*[\]\\\x00-\x1f\x7f]/.test(name)) return false;
	if (name.includes('..') || name.includes('@{') || name.includes('//')) return false;
	return true;
}

/** Pure eligibility validation for a reviewed AgentRun before any git operation runs. */
export function validateReviewedMergeEligibility(
	run: AgentRun | null | undefined
): ReviewedMergeEligibility {
	if (!run) return { eligible: false, error: 'Agent run not found.' };
	if (run.merge?.status === 'merged') {
		return { eligible: false, error: `Run ${run.id} was already merged.` };
	}
	const reviewStatus =
		typeof run.metadata?.reviewStatus === 'string' ? run.metadata.reviewStatus : undefined;
	if (run.metadata?.reviewRequired === true && reviewStatus !== 'accepted') {
		return {
			eligible: false,
			error: 'Independent cross-family review is required and has not accepted this commit yet.',
		};
	}
	if (
		reviewStatus === 'pending' ||
		reviewStatus === 'unavailable' ||
		reviewStatus === 'changes_requested'
	) {
		return {
			eligible: false,
			error: `Cannot merge while independent review status is "${reviewStatus}".`,
		};
	}
	const reviewedCommit =
		typeof run.metadata?.reviewedCommit === 'string'
			? run.metadata.reviewedCommit.trim()
			: undefined;
	if (!isCommitSha(reviewedCommit)) {
		return {
			eligible: false,
			error: 'This run has no verified reviewedCommit SHA recorded.',
		};
	}
	if (run.checks.length === 0 || !run.checks.every((check) => check.status === 'passed')) {
		return {
			eligible: false,
			error: 'All recorded checks must pass before merging.',
		};
	}
	const openFindings = (run.reviews ?? []).filter((finding) => finding.status === 'open');
	if (openFindings.length > 0) {
		return {
			eligible: false,
			error: `Cannot merge with ${openFindings.length} open review finding(s).`,
		};
	}
	const branch = run.branch?.trim();
	const baseBranch = run.baseBranch?.trim();
	const repoDir = (run.repo || run.cwd)?.trim();
	if (!branch || !baseBranch) {
		return {
			eligible: false,
			error: 'Run is missing branch or baseBranch metadata required for merge.',
		};
	}
	if (!isSafeBranchName(branch) || !isSafeBranchName(baseBranch)) {
		return {
			eligible: false,
			error: 'Run contains an invalid branch or baseBranch name.',
		};
	}
	if (branch === baseBranch) {
		return {
			eligible: false,
			error: `Branch "${branch}" is already the base branch.`,
		};
	}
	if (!repoDir) {
		return { eligible: false, error: 'Run has no repository directory recorded.' };
	}
	return {
		eligible: true,
		reviewedCommit,
		branch,
		baseBranch,
		repoDir,
	};
}

async function gitLocal(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS) {
	return execFileNoThrow('git', args, cwd, {
		timeout: timeoutMs,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
	});
}

export type MergeGitRunner = typeof gitLocal;

interface GitWorktreeEntry {
	path: string;
	branchRef?: string;
}

function parseWorktreeListPorcelain(output: string): GitWorktreeEntry[] {
	const entries: GitWorktreeEntry[] = [];
	let current: GitWorktreeEntry | null = null;
	for (const rawLine of output.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) {
			if (current) entries.push(current);
			current = null;
			continue;
		}
		if (line.startsWith('worktree ')) {
			if (current) entries.push(current);
			current = { path: line.slice('worktree '.length).trim() };
		} else if (current && line.startsWith('branch ')) {
			current.branchRef = line.slice('branch '.length).trim();
		}
	}
	if (current) entries.push(current);
	return entries;
}

/**
 * Resolve the worktree directory where `baseBranch` can be checked out and merged.
 * When `repoDir` is a linked worktree (e.g. a Pianola-isolated task branch) and
 * `baseBranch` is already checked out in the primary worktree, git refuses
 * `git checkout baseBranch` in the linked worktree; targeting the worktree that
 * owns `refs/heads/${baseBranch}` makes worktree-isolated merges work cleanly.
 */
async function resolveMergeCheckoutDir(repoDir: string, baseBranch: string): Promise<string> {
	const wtRes = await gitLocal(repoDir, ['worktree', 'list', '--porcelain']);
	if (wtRes.exitCode !== 0) return repoDir;
	const entries = parseWorktreeListPorcelain(wtRes.stdout);
	const expectedRef = `refs/heads/${baseBranch}`;
	const matching = entries.find(
		(entry) => entry.branchRef === expectedRef && fs.existsSync(entry.path)
	);
	return matching?.path ?? repoDir;
}

function canonicalLockPath(target: string): string {
	let resolved = path.resolve(target);
	try {
		resolved = fs.realpathSync.native(resolved);
	} catch {
		// Fall back to path.resolve if the path cannot be canonicalized.
	}
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Resolve the canonical shared repository lock key for a reviewed merge.
 * Linked worktrees and the primary checkout share one Git common directory,
 * so locking on `--git-common-dir` prevents concurrent merges into the same
 * target checkout from interleaving git commands or aborting each other.
 */
export async function resolveMergeRepoLockKey(
	repoDir: string,
	baseBranch?: string
): Promise<string> {
	const commonRes = await gitLocal(repoDir, ['rev-parse', '--git-common-dir']);
	if (commonRes.exitCode === 0 && commonRes.stdout.trim()) {
		const rawCommon = commonRes.stdout.trim();
		const fullCommon = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(repoDir, rawCommon);
		return canonicalLockPath(fullCommon);
	}
	if (baseBranch) {
		const targetDir = await resolveMergeCheckoutDir(repoDir, baseBranch);
		return canonicalLockPath(targetDir);
	}
	return canonicalLockPath(repoDir);
}

/**
 * Merge the exact `reviewedCommit` SHA of `run` locally into `run.baseBranch`.
 * Refuses if the target checkout is dirty or if `run.branch` moved past `reviewedCommit`.
 * Restores the previous branch/HEAD on merge conflict or error. Never pushes to any remote.
 */
export async function mergeReviewedRun(
	run: AgentRun,
	options?: { repoDirOverride?: string; gitTimeoutMs?: number; gitRunner?: MergeGitRunner }
): Promise<MergeReviewedResult> {
	const gitTimeoutMs = options?.gitTimeoutMs ?? GIT_TIMEOUT_MS;
	const runGit: MergeGitRunner = options?.gitRunner ?? gitLocal;
	const check = validateReviewedMergeEligibility(run);
	if (!check.eligible) {
		return { ok: false, status: 'failed', error: check.error };
	}
	const repoDir = options?.repoDirOverride?.trim() || check.repoDir!;
	const { reviewedCommit, branch, baseBranch } = check;
	if (!fs.existsSync(repoDir)) {
		return { ok: false, status: 'failed', error: `Repository path not found: ${repoDir}` };
	}

	const [branchValid, baseValid] = await Promise.all([
		gitLocal(repoDir, ['check-ref-format', '--branch', branch!]),
		gitLocal(repoDir, ['check-ref-format', '--branch', baseBranch!]),
	]);
	if (branchValid.exitCode !== 0 || baseValid.exitCode !== 0) {
		return {
			ok: false,
			status: 'failed',
			error: `Invalid git branch name: "${branch}" or "${baseBranch}".`,
		};
	}

	const mergeDir = await resolveMergeCheckoutDir(repoDir, baseBranch!);
	const statusRes = await gitLocal(mergeDir, ['status', '--porcelain']);
	if (statusRes.exitCode !== 0) {
		return {
			ok: false,
			status: 'failed',
			error: `Not a readable git repository: ${statusRes.stderr.trim() || mergeDir}`,
		};
	}
	if (statusRes.stdout.trim().length > 0) {
		return {
			ok: false,
			status: 'failed',
			error: `Target checkout (${mergeDir}) has uncommitted changes. Commit or stash them before merging.`,
		};
	}

	// Strictly resolve local branch heads (never tags, remote refs, or option flags).
	const branchTipRes = await gitLocal(mergeDir, [
		'rev-parse',
		'--verify',
		`refs/heads/${branch}^{commit}`,
	]);
	if (branchTipRes.exitCode !== 0) {
		return {
			ok: false,
			status: 'failed',
			error: `Reviewed branch "${branch}" was not found locally in ${mergeDir}.`,
		};
	}
	const actualTip = branchTipRes.stdout.trim();
	if (actualTip.toLowerCase() !== reviewedCommit!.toLowerCase()) {
		return {
			ok: false,
			status: 'failed',
			error: `Branch "${branch}" moved since review (expected ${reviewedCommit!.slice(0, 12)}, found ${actualTip.slice(0, 12)}). Re-verify before merging.`,
		};
	}

	const baseVerify = await gitLocal(mergeDir, [
		'rev-parse',
		'--verify',
		`refs/heads/${baseBranch}^{commit}`,
	]);
	if (baseVerify.exitCode !== 0) {
		return {
			ok: false,
			status: 'failed',
			error: `Base branch "${baseBranch}" was not found locally.`,
		};
	}

	const HEADS_PREFIX = 'refs/heads/';
	const readCurrentLocalBranch = async (): Promise<string> => {
		const res = await gitLocal(mergeDir, ['symbolic-ref', '-q', 'HEAD']);
		if (res.exitCode !== 0) return '';
		const fullRef = res.stdout.trim();
		return fullRef.startsWith(HEADS_PREFIX) ? fullRef.slice(HEADS_PREFIX.length) : '';
	};

	const priorBranch = await readCurrentLocalBranch();
	const priorHeadRes = priorBranch ? null : await gitLocal(mergeDir, ['rev-parse', 'HEAD']);
	const priorDetachedHead =
		priorHeadRes && priorHeadRes.exitCode === 0 ? priorHeadRes.stdout.trim() : '';

	const describeCurrentHead = async (): Promise<string> => {
		const currentBranch = await readCurrentLocalBranch();
		if (currentBranch) return `branch "${currentBranch}"`;
		const headRes = await gitLocal(mergeDir, ['rev-parse', '--short', 'HEAD']);
		if (headRes.exitCode === 0 && headRes.stdout.trim()) {
			return `detached HEAD (${headRes.stdout.trim()})`;
		}
		return 'detached HEAD';
	};

	const restorePriorCheckout = async (): Promise<string | null> => {
		if (priorBranch) {
			const nowBranch = await readCurrentLocalBranch();
			if (nowBranch !== priorBranch) {
				const switchRes = await gitLocal(mergeDir, ['switch', priorBranch]);
				if (switchRes.exitCode !== 0) {
					const detail = [switchRes.stderr.trim(), switchRes.stdout.trim()]
						.filter(Boolean)
						.join(' ');
					const currentHead = await describeCurrentHead();
					return `Could not restore branch "${priorBranch}" (checkout remains on ${currentHead})${detail ? `: ${detail}` : ''}`;
				}
			}
		} else if (priorDetachedHead) {
			const nowHeadRes = await gitLocal(mergeDir, ['rev-parse', 'HEAD']);
			const nowHead = nowHeadRes.exitCode === 0 ? nowHeadRes.stdout.trim() : '';
			const nowBranch = await readCurrentLocalBranch();
			if (nowBranch || nowHead !== priorDetachedHead) {
				const switchRes = await gitLocal(mergeDir, ['switch', '--detach', priorDetachedHead]);
				if (switchRes.exitCode !== 0) {
					const detail = [switchRes.stderr.trim(), switchRes.stdout.trim()]
						.filter(Boolean)
						.join(' ');
					const currentHead = await describeCurrentHead();
					return `Could not restore detached HEAD ${priorDetachedHead.slice(0, 12)} (checkout remains on ${currentHead})${detail ? `: ${detail}` : ''}`;
				}
			}
		}
		return null;
	};

	const abortMergeAndRestore = async (): Promise<string[]> => {
		const notes: string[] = [];
		const mergeHeadRes = await gitLocal(mergeDir, ['rev-parse', '--verify', '-q', 'MERGE_HEAD']);
		if (mergeHeadRes.exitCode === 0) {
			const abortRes = await gitLocal(mergeDir, ['merge', '--abort']);
			if (abortRes.exitCode !== 0) {
				const detail = [abortRes.stderr.trim(), abortRes.stdout.trim()].filter(Boolean).join(' ');
				notes.push(`git merge --abort failed${detail ? `: ${detail}` : ''}`);
			}
		}
		if (switchedToBase) {
			const restoreErr = await restorePriorCheckout();
			if (restoreErr) notes.push(restoreErr);
		}
		return notes;
	};

	let switchedToBase = false;
	if (priorBranch !== baseBranch) {
		const checkoutRes = await gitLocal(mergeDir, ['switch', baseBranch!]);
		if (checkoutRes.exitCode !== 0) {
			// A post-checkout hook can exit nonzero after Git has already switched HEAD;
			// inspect and restore the prior branch/detached HEAD before reporting failure.
			const restoreErr = await restorePriorCheckout();
			return {
				ok: false,
				status: 'failed',
				error: [
					`Could not switch to base branch "${baseBranch}": ${checkoutRes.stderr.trim()}`,
					restoreErr,
				]
					.filter(Boolean)
					.join('; '),
			};
		}
		switchedToBase = true;
	}

	// Confirm the active branch is still baseBranch immediately before merging:
	// a post-checkout hook can switch HEAD elsewhere and still exit 0.
	const activeBeforeMerge = await readCurrentLocalBranch();
	if (activeBeforeMerge !== baseBranch) {
		const restoreErr = await restorePriorCheckout();
		return {
			ok: false,
			status: 'failed',
			reviewedCommit,
			branch,
			baseBranch,
			error: [
				`Expected base branch "${baseBranch}" before merge, found "${activeBeforeMerge || 'detached HEAD'}".`,
				restoreErr,
			]
				.filter(Boolean)
				.join('; '),
		};
	}

	const baseRef = `refs/heads/${baseBranch}`;
	const verifyCompletedMerge = async (): Promise<{ completed: boolean; mergeCommit?: string }> => {
		const mergeHeadRes = await gitLocal(mergeDir, ['rev-parse', '--verify', '-q', 'MERGE_HEAD']);
		if (mergeHeadRes.exitCode === 0) return { completed: false };
		const ancestorRes = await gitLocal(mergeDir, [
			'merge-base',
			'--is-ancestor',
			reviewedCommit!,
			baseRef,
		]);
		if (ancestorRes.exitCode !== 0) return { completed: false };
		const baseTipRes = await gitLocal(mergeDir, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
		const mergeCommit = baseTipRes.exitCode === 0 ? baseTipRes.stdout.trim() : '';
		if (!isCommitSha(mergeCommit)) return { completed: false };
		return { completed: true, mergeCommit };
	};

	// Merge the exact reviewed commit SHA with explicit `--commit` (overriding any
	// `branch.<name>.mergeOptions=--no-commit`), never a moving branch ref.
	const mergeRes = await runGit(
		mergeDir,
		[
			'merge',
			'--no-ff',
			'--commit',
			'-m',
			`Merge reviewed ${branch} (${reviewedCommit!.slice(0, 12)}) into ${baseBranch}`,
			reviewedCommit!,
		],
		gitTimeoutMs
	);
	if (mergeRes.exitCode !== 0) {
		// A post-merge hook can fail or time out after Git has already committed the
		// merge on baseBranch; reconcile before aborting or reporting failure.
		const reconciled = await verifyCompletedMerge();
		if (reconciled.completed && reconciled.mergeCommit) {
			return {
				ok: true,
				status: 'merged',
				mergeCommit: reconciled.mergeCommit,
				reviewedCommit,
				branch,
				baseBranch,
			};
		}
		const cleanupNotes = await abortMergeAndRestore();
		const combined = [mergeRes.stdout.trim(), mergeRes.stderr.trim()].filter(Boolean).join('\n');
		const detail = combined.slice(0, 400);
		return {
			ok: false,
			status: /conflict/i.test(combined) ? 'conflict' : 'failed',
			reviewedCommit,
			branch,
			baseBranch,
			error: [detail || 'git merge failed', ...cleanupNotes].join('; '),
		};
	}

	const verified = await verifyCompletedMerge();
	if (!verified.completed || !verified.mergeCommit) {
		const cleanupNotes = await abortMergeAndRestore();
		return {
			ok: false,
			status: 'failed',
			reviewedCommit,
			branch,
			baseBranch,
			error: [
				'Git merge did not produce a completed merge commit on the base branch.',
				...cleanupNotes,
			].join('; '),
		};
	}
	return {
		ok: true,
		status: 'merged',
		mergeCommit: verified.mergeCommit,
		reviewedCommit,
		branch,
		baseBranch,
	};
}
