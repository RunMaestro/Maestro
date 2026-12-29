import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentRun } from '../../../shared/agent-run/types';
import { execFileNoThrow } from '../../../shared/maestro-lib/launch/exec-file';
import {
	mergeReviewedRun,
	resolveMergeRepoLockKey,
	validateReviewedMergeEligibility,
} from '../../../shared/pianola/pianola-merge-reviewed';

const tempDirs: string[] = [];

function createTempRepo() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-merge-reviewed-'));
	tempDirs.push(dir);
	execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
	fs.writeFileSync(path.join(dir, 'file.txt'), 'base\n');
	execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['checkout', '-b', 'feat/work'], { cwd: dir, stdio: 'ignore' });
	fs.writeFileSync(path.join(dir, 'feature.txt'), 'reviewed\n');
	execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['commit', '-m', 'add feature'], { cwd: dir, stdio: 'ignore' });
	const reviewedCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
		cwd: dir,
		encoding: 'utf8',
	}).trim();
	execFileSync('git', ['checkout', 'main'], { cwd: dir, stdio: 'ignore' });
	return { dir, reviewedCommit };
}

function makeEligibleRun(
	dir: string,
	reviewedCommit: string,
	over: Partial<AgentRun> = {}
): AgentRun {
	return {
		id: 'pianola:plan-1:task-1',
		createdAt: 1000,
		updatedAt: 1000,
		provider: 'claude-code',
		status: 'completed',
		cwd: dir,
		repo: dir,
		branch: 'feat/work',
		baseBranch: 'main',
		artifacts: [],
		touchedFiles: ['feature.txt'],
		checks: [{ name: 'independent-validation', status: 'passed' }],
		reviews: [],
		metadata: { reviewedCommit },
		...over,
	};
}

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

describe('pianola-merge-reviewed', () => {
	it('merges the exact reviewed commit locally into baseBranch', async () => {
		const { dir, reviewedCommit } = createTempRepo();
		const run = makeEligibleRun(dir, reviewedCommit);
		expect(validateReviewedMergeEligibility(run).eligible).toBe(true);

		const res = await mergeReviewedRun(run);
		expect(res.ok).toBe(true);
		expect(res.status).toBe('merged');
		expect(res.reviewedCommit).toBe(reviewedCommit);
		expect(fs.existsSync(path.join(dir, 'feature.txt'))).toBe(true);
	});

	it('refuses to merge if the branch moved past the reviewedCommit SHA', async () => {
		const { dir, reviewedCommit } = createTempRepo();
		execFileSync('git', ['checkout', 'feat/work'], { cwd: dir, stdio: 'ignore' });
		fs.writeFileSync(path.join(dir, 'unreviewed.txt'), 'sneaky\n');
		execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
		execFileSync('git', ['commit', '-m', 'unreviewed commit'], { cwd: dir, stdio: 'ignore' });
		execFileSync('git', ['checkout', 'main'], { cwd: dir, stdio: 'ignore' });

		const res = await mergeReviewedRun(makeEligibleRun(dir, reviewedCommit));
		expect(res.ok).toBe(false);
		expect(res.error).toMatch(/moved since review/i);
		expect(fs.existsSync(path.join(dir, 'unreviewed.txt'))).toBe(false);
	});

	it('refuses when checks fail, open review findings remain, or working tree is dirty', async () => {
		const { dir, reviewedCommit } = createTempRepo();
		expect(
			validateReviewedMergeEligibility(
				makeEligibleRun(dir, reviewedCommit, {
					reviews: [
						{ severity: 'high', category: 'independent-review', message: 'bug', status: 'open' },
					],
				})
			).eligible
		).toBe(false);

		fs.writeFileSync(path.join(dir, 'dirty.txt'), 'uncommitted\n');
		const dirtyRes = await mergeReviewedRun(makeEligibleRun(dir, reviewedCommit));
		expect(dirtyRes.ok).toBe(false);
		expect(dirtyRes.error).toMatch(/uncommitted changes/i);
	});

	it('rejects unsafe/option-injection branch names', () => {
		const { dir, reviewedCommit } = createTempRepo();
		expect(
			validateReviewedMergeEligibility(makeEligibleRun(dir, reviewedCommit, { branch: '--force' }))
				.eligible
		).toBe(false);
		expect(
			validateReviewedMergeEligibility(
				makeEligibleRun(dir, reviewedCommit, { baseBranch: 'main..bad' })
			).eligible
		).toBe(false);
	});

	it('merges a linked worktree branch cleanly when baseBranch is checked out in the primary worktree', async () => {
		const { dir } = createTempRepo();
		const wtDir = path.join(
			os.tmpdir(),
			`maestro-wt-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
		);
		tempDirs.push(wtDir);
		execFileSync('git', ['worktree', 'add', '-b', 'pianola/wt-task', wtDir, 'main'], {
			cwd: dir,
			stdio: 'ignore',
		});
		fs.writeFileSync(path.join(wtDir, 'wt-feature.txt'), 'from worktree\n');
		execFileSync('git', ['add', '.'], { cwd: wtDir, stdio: 'ignore' });
		execFileSync('git', ['commit', '-m', 'worktree commit'], { cwd: wtDir, stdio: 'ignore' });
		const wtSha = execFileSync('git', ['rev-parse', 'HEAD'], {
			cwd: wtDir,
			encoding: 'utf8',
		}).trim();

		const run = makeEligibleRun(wtDir, wtSha, { branch: 'pianola/wt-task', baseBranch: 'main' });
		const res = await mergeReviewedRun(run);
		expect(res.ok).toBe(true);
		expect(res.status).toBe('merged');
		expect(fs.existsSync(path.join(dir, 'wt-feature.txt'))).toBe(true);
	});

	it('restores the previous branch cleanly when a merge conflicts', async () => {
		const { dir, reviewedCommit } = createTempRepo();
		// Create a conflicting edit on main and switch back to feat/work before merging.
		fs.writeFileSync(path.join(dir, 'feature.txt'), 'conflicting main edit\n');
		execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
		execFileSync('git', ['commit', '-m', 'conflicting main'], { cwd: dir, stdio: 'ignore' });
		execFileSync('git', ['checkout', 'feat/work'], { cwd: dir, stdio: 'ignore' });

		const res = await mergeReviewedRun(makeEligibleRun(dir, reviewedCommit));
		expect(res.ok).toBe(false);
		expect(res.status).toBe('conflict');
		const activeBranch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
			cwd: dir,
			encoding: 'utf8',
		}).trim();
		expect(activeBranch).toBe('feat/work');
	});

	it('refuses merge when independent review is required or pending/unavailable and accepts once accepted', () => {
		const { dir, reviewedCommit } = createTempRepo();
		expect(
			validateReviewedMergeEligibility(
				makeEligibleRun(dir, reviewedCommit, {
					metadata: { reviewedCommit, reviewRequired: true, reviewStatus: 'pending' },
				})
			).eligible
		).toBe(false);
		expect(
			validateReviewedMergeEligibility(
				makeEligibleRun(dir, reviewedCommit, {
					metadata: { reviewedCommit, reviewRequired: true, reviewStatus: 'unavailable' },
				})
			).eligible
		).toBe(false);
		expect(
			validateReviewedMergeEligibility(
				makeEligibleRun(dir, reviewedCommit, {
					metadata: { reviewedCommit, reviewRequired: true },
				})
			).eligible
		).toBe(false);
		expect(
			validateReviewedMergeEligibility(
				makeEligibleRun(dir, reviewedCommit, {
					metadata: { reviewedCommit, reviewStatus: 'changes_requested' },
				})
			).eligible
		).toBe(false);
		expect(
			validateReviewedMergeEligibility(
				makeEligibleRun(dir, reviewedCommit, {
					metadata: { reviewedCommit, reviewRequired: true, reviewStatus: 'accepted' },
				})
			).eligible
		).toBe(true);
	});

	it('resolves the same canonical merge lock key for primary checkout and multiple linked worktrees', async () => {
		const { dir } = createTempRepo();
		const wt1 = path.join(os.tmpdir(), `maestro-wt-lock1-${Date.now()}`);
		const wt2 = path.join(os.tmpdir(), `maestro-wt-lock2-${Date.now()}`);
		tempDirs.push(wt1, wt2);
		execFileSync('git', ['worktree', 'add', '-b', 'pianola/wt-1', wt1, 'main'], {
			cwd: dir,
			stdio: 'ignore',
		});
		execFileSync('git', ['worktree', 'add', '-b', 'pianola/wt-2', wt2, 'main'], {
			cwd: dir,
			stdio: 'ignore',
		});
		const [mainKey, wt1Key, wt2Key] = await Promise.all([
			resolveMergeRepoLockKey(dir, 'main'),
			resolveMergeRepoLockKey(wt1, 'main'),
			resolveMergeRepoLockKey(wt2, 'main'),
		]);
		expect(wt1Key).toBe(mainKey);
		expect(wt2Key).toBe(mainKey);
	});

	it('creates a real merge commit even when branch.main.mergeOptions=--no-commit is configured', async () => {
		const { dir, reviewedCommit } = createTempRepo();
		execFileSync('git', ['config', 'branch.main.mergeOptions', '--no-commit'], {
			cwd: dir,
			stdio: 'ignore',
		});
		const beforeHead = execFileSync('git', ['rev-parse', 'main'], {
			cwd: dir,
			encoding: 'utf8',
		}).trim();

		const res = await mergeReviewedRun(makeEligibleRun(dir, reviewedCommit));
		expect(res.ok).toBe(true);
		expect(res.status).toBe('merged');
		expect(res.mergeCommit).not.toBe(beforeHead);
		const afterHead = execFileSync('git', ['rev-parse', 'main'], {
			cwd: dir,
			encoding: 'utf8',
		}).trim();
		expect(afterHead).toBe(res.mergeCommit);
		expect(fs.existsSync(path.join(dir, 'feature.txt'))).toBe(true);
	});

	it('restores the prior branch if a post-checkout hook fails after switching to baseBranch', async () => {
		const { dir, reviewedCommit } = createTempRepo();
		execFileSync('git', ['checkout', 'feat/work'], { cwd: dir, stdio: 'ignore' });
		// Hook fails when switching onto main, succeeds when restoring feat/work
		const hookPath = path.join(dir, '.git', 'hooks', 'post-checkout');
		fs.writeFileSync(
			hookPath,
			'#!/bin/sh\nbranch=$(git symbolic-ref --short HEAD 2>/dev/null || true)\nif [ "$branch" = "main" ]; then exit 1; fi\nexit 0\n',
			{ mode: 0o755 }
		);

		const res = await mergeReviewedRun(makeEligibleRun(dir, reviewedCommit));
		expect(res.ok).toBe(false);
		expect(res.status).toBe('failed');
		const activeBranch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
			cwd: dir,
			encoding: 'utf8',
		}).trim();
		expect(activeBranch).toBe('feat/work');
	});

	it('reconciles a completed merge commit when a post-merge hook fails or times out after git committed', async () => {
		const { dir, reviewedCommit } = createTempRepo();
		const res = await mergeReviewedRun(makeEligibleRun(dir, reviewedCommit), {
			gitRunner: async (cwd, args, timeoutMs) => {
				const real = await execFileNoThrow('git', args, cwd, {
					timeout: timeoutMs,
					env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
				});
				if (args[0] === 'merge') {
					return { ...real, exitCode: 1, stderr: 'post-merge hook timed out after commit' };
				}
				return real;
			},
		});
		expect(res.ok).toBe(true);
		expect(res.status).toBe('merged');
		const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
			cwd: dir,
			encoding: 'utf8',
		}).trim();
		expect(res.mergeCommit).toBe(headSha);
		expect(fs.existsSync(path.join(dir, 'feature.txt'))).toBe(true);
	});

	it('refuses to merge onto the wrong branch when a post-checkout hook switches HEAD and exits 0', async () => {
		const { dir, reviewedCommit } = createTempRepo();
		execFileSync('git', ['branch', 'decoy', 'main'], { cwd: dir, stdio: 'ignore' });
		execFileSync('git', ['checkout', 'feat/work'], { cwd: dir, stdio: 'ignore' });
		const mainBefore = execFileSync('git', ['rev-parse', 'refs/heads/main'], {
			cwd: dir,
			encoding: 'utf8',
		}).trim();
		const hookPath = path.join(dir, '.git', 'hooks', 'post-checkout');
		// Move HEAD to decoy branch whenever checkout lands on main, exiting 0
		fs.writeFileSync(
			hookPath,
			'#!/bin/sh\nbranch=$(git symbolic-ref --short HEAD 2>/dev/null || true)\nif [ "$branch" = "main" ]; then git symbolic-ref HEAD refs/heads/decoy; fi\nexit 0\n',
			{ mode: 0o755 }
		);

		const res = await mergeReviewedRun(makeEligibleRun(dir, reviewedCommit));
		expect(res.ok).toBe(false);
		expect(res.status).toBe('failed');
		expect(res.error).toMatch(/expected base branch "main"/i);
		const mainAfter = execFileSync('git', ['rev-parse', 'refs/heads/main'], {
			cwd: dir,
			encoding: 'utf8',
		}).trim();
		expect(mainAfter).toBe(mainBefore);
		const decoyAfter = execFileSync('git', ['rev-parse', 'refs/heads/decoy'], {
			cwd: dir,
			encoding: 'utf8',
		}).trim();
		expect(decoyAfter).toBe(mainBefore);
	});

	it('restores the local branch without detaching HEAD when a tag shares the branch name', async () => {
		const { dir, reviewedCommit } = createTempRepo();
		// Create a conflicting edit on main, switch back to feat/work, and add a same-named tag
		fs.writeFileSync(path.join(dir, 'feature.txt'), 'conflicting main edit\n');
		execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
		execFileSync('git', ['commit', '-m', 'conflicting main'], { cwd: dir, stdio: 'ignore' });
		execFileSync('git', ['checkout', 'feat/work'], { cwd: dir, stdio: 'ignore' });
		execFileSync('git', ['tag', 'feat/work', 'HEAD'], { cwd: dir, stdio: 'ignore' });

		const res = await mergeReviewedRun(makeEligibleRun(dir, reviewedCommit));
		expect(res.ok).toBe(false);
		expect(res.status).toBe('conflict');
		// HEAD must remain attached to refs/heads/feat/work, NOT detached at the tag
		const fullRef = execFileSync('git', ['symbolic-ref', '-q', 'HEAD'], {
			cwd: dir,
			encoding: 'utf8',
		}).trim();
		expect(fullRef).toBe('refs/heads/feat/work');
	});

	it('reports failed merge abort and failed branch restore with current branch when index.lock blocks cleanup', async () => {
		const { dir, reviewedCommit } = createTempRepo();
		// Create a conflicting edit on main, then switch back to feat/work so merge switches to main first
		fs.writeFileSync(path.join(dir, 'feature.txt'), 'conflicting main edit\n');
		execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
		execFileSync('git', ['commit', '-m', 'conflicting main'], { cwd: dir, stdio: 'ignore' });
		execFileSync('git', ['checkout', 'feat/work'], { cwd: dir, stdio: 'ignore' });

		const indexLockPath = path.join(dir, '.git', 'index.lock');
		try {
			const res = await mergeReviewedRun(makeEligibleRun(dir, reviewedCommit), {
				gitRunner: async (cwd, args) => {
					// Run the real conflicting merge so MERGE_HEAD is created on main, then hold index.lock
					// so `git merge --abort` fails and `git switch feat/work` refuses while merging.
					let stdout = '';
					let stderr = '';
					let exitCode = 0;
					try {
						stdout = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
					} catch (error) {
						const err = error as { status?: number; stdout?: string; stderr?: string };
						exitCode = typeof err.status === 'number' ? err.status : 1;
						stdout = String(err.stdout ?? '');
						stderr = String(err.stderr ?? '');
					}
					fs.writeFileSync(indexLockPath, 'locked');
					return { exitCode, stdout, stderr };
				},
			});
			expect(res.ok).toBe(false);
			expect(res.status).toBe('conflict');
			expect(res.error).toMatch(/git merge --abort failed/i);
			expect(res.error).toMatch(
				/Could not restore branch "feat\/work" \(checkout remains on branch "main"\)/i
			);
		} finally {
			fs.rmSync(indexLockPath, { force: true });
		}
	});
});
