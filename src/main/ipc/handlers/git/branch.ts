import { execFileNoThrow } from '../../../utils/execFile';
import { execGit, execGitReadOnly, execShellRemote } from '../../../utils/remote-git';
import {
	invalidateLocalGitCache,
	localGitPathsOverlap,
	normalizeLocalGitCachePath,
	onLocalGitCacheInvalidate,
	readLocalGitBranch,
	statLocalGitRefsSignatureWithRoot,
} from '../../../utils/git-local';
import { gitRefArgProblem, parseGitBranches, parseGitTags } from '../../../../shared/gitUtils';
import { branchSwitchBlocker } from '../../../utils/branch-switch-guard';
import {
	readOnlyGitReply,
	registerGitHandler,
	requireSshRemote,
	resolveGitContext,
	type GitHandlerDependencies,
} from './shared';
import {
	commitGitAll,
	commitGitPaths,
	getGitReviewDiff,
	runGitPathAction,
} from '../../../services/gitActions';
import { invalidateGitRemoteCache } from './read';

const DEFAULT_BRANCH_CACHE_TTL_MS = 60_000;
const defaultBranchCache = new Map<string, { branch: string; expiresAt: number }>();

const LOCAL_REFS_CACHE_TTL_MS = 15_000;
const MAX_LOCAL_REFS_CACHE_ENTRIES = 256;

interface CachedLocalRefsEntry<T> {
	items: T[];
	signature: string;
	workTreeRoot: string | null;
	expiresAt: number;
}

const localBranchesCache = new Map<string, CachedLocalRefsEntry<string>>();
const localTagsCache = new Map<string, CachedLocalRefsEntry<string>>();

function pruneLocalRefsCache<T>(cache: Map<string, CachedLocalRefsEntry<T>>): void {
	if (cache.size <= MAX_LOCAL_REFS_CACHE_ENTRIES) return;
	const now = Date.now();
	for (const [k, entry] of cache) {
		if (entry.expiresAt <= now) cache.delete(k);
	}
	while (cache.size > MAX_LOCAL_REFS_CACHE_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
}

/** Clear local `git:branches` and `git:tags` mtime-revalidated caches. */
export function invalidateLocalGitRefsCache(cwd?: string): void {
	if (!cwd) {
		localBranchesCache.clear();
		localTagsCache.clear();
		return;
	}
	const target = normalizeLocalGitCachePath(cwd);
	for (const [key, entry] of [...localBranchesCache.entries()]) {
		if (
			localGitPathsOverlap(key, target) ||
			(entry.workTreeRoot !== null && localGitPathsOverlap(entry.workTreeRoot, target))
		) {
			localBranchesCache.delete(key);
		}
	}
	for (const [key, entry] of [...localTagsCache.entries()]) {
		if (
			localGitPathsOverlap(key, target) ||
			(entry.workTreeRoot !== null && localGitPathsOverlap(entry.workTreeRoot, target))
		) {
			localTagsCache.delete(key);
		}
	}
}

onLocalGitCacheInvalidate((cwd) => {
	invalidateLocalGitRefsCache(cwd);
});

/** Clear the default-branch TTL cache (for tests or after branch mutations). */
export function invalidateDefaultBranchCache(cwd?: string, sshRemoteId?: string): void {
	if (!cwd) {
		defaultBranchCache.clear();
		return;
	}
	defaultBranchCache.delete(`${sshRemoteId ?? 'local'}\0${cwd}`);
}

function parseLsRemoteSymrefHead(stdout: string): string | null {
	const match = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(stdout.replace(/\r/g, ''));
	return match?.[1] ?? null;
}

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
		if (!sshRemote) {
			invalidateLocalGitCache(cwd);
			invalidateLocalGitRefsCache(cwd);
		}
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
		async (
			cwd: string,
			message: string,
			sshRemoteId?: string,
			remoteCwd?: string,
			paths?: string[]
		) => {
			const { sshRemote, missingRemoteError } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
			// Fail fast if an SSH remote was requested but can't be resolved -
			// otherwise we'd silently commit in the wrong (local) directory.
			if (missingRemoteError) {
				return { success: false, committed: false, error: missingRemoteError };
			}
			const target = { cwd, sshRemote, remoteCwd };
			const result = paths
				? await commitGitPaths(target, message, paths)
				: await commitGitAll(target, message);
			if (!sshRemote && result.success) {
				invalidateLocalGitCache(cwd);
				invalidateLocalGitRefsCache(cwd);
			}
			return result;
		}
	);

	registerGitHandler('branch', async (cwd: string, sshRemoteId?: string, remoteCwd?: string) => {
		const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
		if (!sshRemote) {
			const localBranch = await readLocalGitBranch(cwd);
			if (localBranch !== null) {
				return { stdout: localBranch, stderr: '' };
			}
		}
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
		const cacheKey = !sshRemote ? normalizeLocalGitCachePath(cwd) : null;
		let preCallSignature: string | null = null;
		let preCallWorkTreeRoot: string | null = null;
		if (cacheKey) {
			const sigInfo = await statLocalGitRefsSignatureWithRoot(cwd);
			preCallSignature = sigInfo?.signature ?? null;
			preCallWorkTreeRoot = sigInfo?.workTreeRoot
				? normalizeLocalGitCachePath(sigInfo.workTreeRoot)
				: null;
			const cached = localBranchesCache.get(cacheKey);
			if (
				cached &&
				preCallSignature !== null &&
				cached.expiresAt > Date.now() &&
				cached.signature === preCallSignature
			) {
				return { branches: [...cached.items] };
			}
			if (cached) {
				localBranchesCache.delete(cacheKey);
			}
		}
		const result = await execGitReadOnly(
			['branch', '-a', '--format=%(refname:short)'],
			cwd,
			sshRemote,
			effectiveRemoteCwd
		);
		if (result.exitCode !== 0) {
			if (cacheKey) localBranchesCache.delete(cacheKey);
			return { branches: [], stderr: result.stderr };
		}
		const branches = parseGitBranches(result.stdout);
		if (cacheKey && preCallSignature !== null) {
			localBranchesCache.set(cacheKey, {
				items: branches,
				signature: preCallSignature,
				workTreeRoot: preCallWorkTreeRoot,
				expiresAt: Date.now() + LOCAL_REFS_CACHE_TTL_MS,
			});
			pruneLocalRefsCache(localBranchesCache);
		}
		return { branches: [...branches] };
	});

	registerGitHandler('tags', async (cwd: string, sshRemoteId?: string, remoteCwd?: string) => {
		const { sshRemote, effectiveRemoteCwd } = resolveGitContext(cwd, sshRemoteId, remoteCwd);
		const cacheKey = !sshRemote ? normalizeLocalGitCachePath(cwd) : null;
		let preCallSignature: string | null = null;
		let preCallWorkTreeRoot: string | null = null;
		if (cacheKey) {
			const sigInfo = await statLocalGitRefsSignatureWithRoot(cwd);
			preCallSignature = sigInfo?.signature ?? null;
			preCallWorkTreeRoot = sigInfo?.workTreeRoot
				? normalizeLocalGitCachePath(sigInfo.workTreeRoot)
				: null;
			const cached = localTagsCache.get(cacheKey);
			if (
				cached &&
				preCallSignature !== null &&
				cached.expiresAt > Date.now() &&
				cached.signature === preCallSignature
			) {
				return { tags: [...cached.items] };
			}
			if (cached) {
				localTagsCache.delete(cacheKey);
			}
		}
		const result = await execGitReadOnly(['tag', '--list'], cwd, sshRemote, effectiveRemoteCwd);
		if (result.exitCode !== 0) {
			if (cacheKey) localTagsCache.delete(cacheKey);
			return { tags: [], stderr: result.stderr };
		}
		const tags = parseGitTags(result.stdout);
		if (cacheKey && preCallSignature !== null) {
			localTagsCache.set(cacheKey, {
				items: tags,
				signature: preCallSignature,
				workTreeRoot: preCallWorkTreeRoot,
				expiresAt: Date.now() + LOCAL_REFS_CACHE_TTL_MS,
			});
			pruneLocalRefsCache(localTagsCache);
		}
		return { tags: [...tags] };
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
				if (!sshRemote) {
					invalidateLocalGitCache(cwd);
					invalidateLocalGitRefsCache(cwd);
				}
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
			if (!sshRemote) {
				invalidateLocalGitCache(cwd);
				invalidateLocalGitRefsCache(cwd);
			}
			return { success: true, output: (result.stderr || result.stdout).trim() };
		}
	);

	// Get the default branch name (main or master)
	registerGitHandler(
		'getDefaultBranch',
		async (cwd: string, sshRemoteId?: string, options?: { bypassCache?: boolean }) => {
			const sshRemote = sshRemoteId ? requireSshRemote(sshRemoteId) : undefined;
			const cacheKey = `${sshRemoteId ?? 'local'}\0${cwd}`;
			const bypassCache = Boolean(options?.bypassCache);
			const now = Date.now();
			const cached = defaultBranchCache.get(cacheKey);
			if (!bypassCache && cached && cached.expiresAt > now) {
				return { branch: cached.branch };
			}
			if (cached && (bypassCache || cached.expiresAt <= now)) {
				defaultBranchCache.delete(cacheKey);
			}

			const cacheAndReturn = (branch: string) => {
				defaultBranchCache.set(cacheKey, {
					branch,
					expiresAt: Date.now() + DEFAULT_BRANCH_CACHE_TTL_MS,
				});
				if (defaultBranchCache.size > 128) {
					const cutoff = Date.now();
					for (const [k, entry] of defaultBranchCache) {
						if (entry.expiresAt <= cutoff) defaultBranchCache.delete(k);
					}
				}
				return { branch };
			};

			const git = (args: string[]) =>
				sshRemote
					? execGit(args, cwd, sshRemote, cwd, { retryOnStale: true })
					: execFileNoThrow('git', args, cwd);

			// Fast remote HEAD lookup: `git ls-remote --symref origin HEAD` queries
			// only HEAD (instead of `git remote show origin`, which fetches all
			// branches/tracking info). Picks up default-branch renames on origin.
			// Only authoritative answers from origin are cached; offline guesses
			// below are returned uncached so reconnecting picks up the true remote
			// HEAD immediately.
			const symrefRemoteResult = await git(['ls-remote', '--symref', 'origin', 'HEAD']);
			if (symrefRemoteResult.exitCode === 0) {
				const remoteBranch = parseLsRemoteSymrefHead(symrefRemoteResult.stdout);
				if (remoteBranch) {
					return cacheAndReturn(remoteBranch);
				}
			}

			// Remote SSH offline fallback: collapse symbolic-ref + main + master into 1 SSH call.
			// Never cache offline fallback guesses so reconnecting immediately queries origin again.
			if (sshRemote) {
				const fallbackScript = [
					'ref=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || true)',
					'if [ -n "$ref" ]; then printf "SYM:%s\\n" "$ref"; exit 0; fi',
					'if git rev-parse --verify main >/dev/null 2>&1; then printf "MAIN\\n"; exit 0; fi',
					'if git rev-parse --verify master >/dev/null 2>&1; then printf "MASTER\\n"; exit 0; fi',
					'exit 1',
				].join('\n');
				const fallbackResult = await execShellRemote(fallbackScript, sshRemote, {
					cwd,
					includeNodeVersionManagers: false,
					retryOnStale: true,
				});
				if (fallbackResult.exitCode === 0) {
					const line = fallbackResult.stdout.trim();
					if (line.startsWith('SYM:')) {
						const branch = line
							.slice(4)
							.trim()
							.replace(/^origin\//, '');
						if (branch) return { branch };
					} else if (line === 'MAIN') {
						return { branch: 'main' };
					} else if (line === 'MASTER') {
						return { branch: 'master' };
					}
				}
				throw new Error('Could not determine default branch');
			}

			// Local offline fallback: check local symbolic ref, then main, then master (uncached).
			const symRefResult = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
			if (symRefResult.exitCode === 0) {
				const rawRef = symRefResult.stdout.trim();
				const branch = rawRef.replace(/^origin\//, '');
				if (branch) {
					return { branch };
				}
			}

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
