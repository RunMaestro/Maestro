import { execFileNoThrow } from '../../../utils/execFile';
import { execGit, execGitReadOnly } from '../../../utils/remote-git';
import { gitRefArgProblem, parseGitBranches, parseGitTags } from '../../../../shared/gitUtils';
import { branchSwitchBlocker } from '../../../utils/branch-switch-guard';
import {
	readOnlyGitReply,
	registerGitHandler,
	requireSshRemote,
	resolveGitContext,
	type GitHandlerDependencies,
} from './shared';
import { commitGitAll, getGitReviewDiff, runGitPathAction } from '../../../services/gitActions';
import { invalidateGitRemoteCache } from './read';

/**
 * Register branch/tag/repo-mutation Git IPC handlers: init, commitAll, branch,
 * branches, tags, switch, checkoutBranch, getDefaultBranch.
 */
export function registerBranchHandlers(deps: GitHandlerDependencies): void {
	for (const action of ['stage', 'unstage', 'revert'] as const) {
		registerGitHandler(
			action,
			async (cwd: string, paths: string[], sshRemoteId?: string, remoteCwd?: string) => {
				const { sshRemote, missingRemoteError } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
				if (missingRemoteError) return { success: false, error: missingRemoteError };
				return runGitPathAction({ cwd, sshRemote, remoteCwd }, action, paths);
			}
		);
	}
	registerGitHandler(
		'reviewDiff',
		async (cwd: string, sshRemoteId?: string, remoteCwd?: string) => {
			const { sshRemote, missingRemoteError } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
			if (missingRemoteError) return { stdout: '', error: missingRemoteError };
			return getGitReviewDiff({ cwd, sshRemote, remoteCwd });
		}
	);

	// Initialize a new git repository at the given directory.
	// Returns { success, error? }. Used by the agent-create UI to offer
	// `git init` when a chosen working directory isn't already a repo.
	registerGitHandler('init', async (cwd: string, sshRemoteId?: string, remoteCwd?: string) => {
		const { sshRemote, effectiveRemoteCwd, missingRemoteError } = resolveGitContext(
			cwd,
			sshRemoteId,
			remoteCwd
		);
		// Fail fast if an SSH remote was requested but can't be resolved -
		// otherwise we'd silently `git init` the wrong (local) directory.
		if (missingRemoteError) return { success: false, error: missingRemoteError };
		const result = await execGit(['init'], cwd, sshRemote, effectiveRemoteCwd);
		if (result.exitCode !== 0) {
			return {
				success: false,
				error: result.stderr?.trim() || 'git init failed',
			};
		}
		invalidateGitRemoteCache(cwd, sshRemote?.id, effectiveRemoteCwd);
		return { success: true };
	});

	// Stage every change (new, modified, deleted) and commit it in one shot.
	// Used by Auto Run to checkpoint each iteration. Returns
	// { success, committed, commitHash?, error? }. A clean tree is NOT an error:
	// it resolves { success: true, committed: false } so callers can no-op
	// quietly. Commit failures (e.g. missing git identity, failing hooks) surface
	// as { success: false } so the caller can log without aborting its run.
	registerGitHandler(
		'commitAll',
		async (cwd: string, message: string, sshRemoteId?: string, remoteCwd?: string) => {
			const { sshRemote, missingRemoteError } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
			// Fail fast if an SSH remote was requested but can't be resolved -
			// otherwise we'd silently commit in the wrong (local) directory.
			if (missingRemoteError) {
				return { success: false, committed: false, error: missingRemoteError };
			}
			return commitGitAll({ cwd, sshRemote, remoteCwd }, message);
		}
	);

	registerGitHandler('branch', async (cwd: string, sshRemoteId?: string, remoteCwd?: string) => {
		const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
		const result = await execGitReadOnly(
			['rev-parse', '--abbrev-ref', 'HEAD'],
			cwd,
			sshRemote,
			effectiveRemoteCwd
		);
		return readOnlyGitReply(result, { trim: true });
	});

	registerGitHandler('branches', async (cwd: string, sshRemoteId?: string, remoteCwd?: string) => {
		const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
		const result = await execGit(
			['branch', '-a', '--format=%(refname:short)'],
			cwd,
			sshRemote,
			effectiveRemoteCwd
		);
		if (result.exitCode !== 0) {
			return { branches: [], stderr: result.stderr };
		}
		return { branches: parseGitBranches(result.stdout) };
	});

	registerGitHandler('tags', async (cwd: string, sshRemoteId?: string, remoteCwd?: string) => {
		const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
		const result = await execGit(['tag', '--list'], cwd, sshRemote, effectiveRemoteCwd);
		if (result.exitCode !== 0) {
			return { tags: [], stderr: result.stderr };
		}
		return { tags: parseGitTags(result.stdout) };
	});

	// Switch to an existing branch in the current working tree.
	// Returns success=false with stderr text on failure (e.g., dirty working tree).
	registerGitHandler(
		'switch',
		async (cwd: string, branchName: string, sshRemoteId?: string, remoteCwd?: string) => {
			// Reject flag-like names so a caller can't pass e.g. "-c new-branch" or "-C"
			// and have git interpret it as a switch flag. execFile blocks shell
			// injection but not flag injection.
			const refProblem = gitRefArgProblem(branchName, 'branch name');
			if (refProblem) {
				return { success: false, stdout: '', stderr: refProblem };
			}
			const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
			const result = await execGit(['switch', branchName], cwd, sshRemote, effectiveRemoteCwd);
			if (result.exitCode === 0) {
				invalidateGitRemoteCache(cwd, sshRemote?.id, effectiveRemoteCwd);
			}
			return {
				success: result.exitCode === 0,
				stdout: result.stdout,
				stderr: result.stderr,
			};
		}
	);

	// Switch the working tree to another branch. `createTracking` checks out a
	// remote-only branch (`git checkout -b <name> --track origin/<name>`), which
	// is what the branch switcher needs for branches that exist only on origin.
	registerGitHandler(
		'checkoutBranch',
		async (
			cwd: string,
			branch: string,
			createTracking?: boolean,
			sshRemoteId?: string,
			remoteCwd?: string
		) => {
			// Same rule as git:switch: a branch of `-f` would be `git checkout -f`,
			// which throws away local changes.
			const refProblem = gitRefArgProblem(branch, 'branch name');
			if (refProblem) return { success: false, error: refProblem };
			const { sshRemote, effectiveRemoteCwd, missingRemoteError } = resolveGitContext(
				cwd,
				sshRemoteId,
				remoteCwd
			);
			// The user opted into SSH; silently checking out the local repo
			// instead would switch the wrong working tree.
			if (missingRemoteError) return { success: false, error: missingRemoteError };
			const blocker = await branchSwitchBlocker(deps, cwd, sshRemote, effectiveRemoteCwd);
			if (blocker) return { success: false, error: blocker };
			const args = createTracking
				? ['checkout', '-b', branch, '--track', `origin/${branch}`]
				: ['checkout', branch];
			const result = await execGit(args, cwd, sshRemote, effectiveRemoteCwd);
			if (result.exitCode !== 0) {
				return {
					success: false,
					error: result.stderr?.trim() || result.stdout?.trim() || 'git checkout failed',
				};
			}
			// git checkout reports "Switched to branch 'x'" on stderr.
			invalidateGitRemoteCache(cwd, sshRemote?.id, effectiveRemoteCwd);
			return { success: true, output: (result.stderr || result.stdout).trim() };
		}
	);

	// Get the default branch name (main or master)
	registerGitHandler(
		'getDefaultBranch',
		async (cwd: string, sshRemoteId?: string) => {
			const sshRemote = sshRemoteId ? requireSshRemote(sshRemoteId) : undefined;
			const git = (args: string[]) =>
				sshRemote ? execGit(args, cwd, sshRemote, cwd) : execFileNoThrow('git', args, cwd);

			// First query remote HEAD branch so default-branch renames on origin
			// are picked up immediately (preventing Auto Run PRs from targeting a
			// stale local origin/HEAD).
			const remoteResult = await git(['remote', 'show', 'origin']);
			if (remoteResult.exitCode === 0) {
				// Parse "HEAD branch: main" from the output
				const match = remoteResult.stdout.match(/HEAD branch:\s*(\S+)/);
				if (match) {
					return { branch: match[1] };
				}
			}

			// Fallback when offline or remote query fails: check local symbolic ref
			const symRefResult = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
			if (symRefResult.exitCode === 0) {
				const rawRef = symRefResult.stdout.trim();
				const branch = rawRef.replace(/^origin\//, '');
				if (branch) {
					return { branch };
				}
			}

			// Fallback: check if main or master exists locally
			const mainResult = await git(['rev-parse', '--verify', 'main']);
			if (mainResult.exitCode === 0) {
				return { branch: 'main' };
			}

			const masterResult = await git(['rev-parse', '--verify', 'master']);
			if (masterResult.exitCode === 0) {
				return { branch: 'master' };
			}

			throw new Error('Could not determine default branch');
		},
		'ipc'
	);
}
