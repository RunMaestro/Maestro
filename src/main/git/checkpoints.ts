/**
 * Worktree checkpoints - the git mechanism.
 *
 * Read `src/shared/gitCheckpoints.ts` first for what a checkpoint IS and why it
 * is ref-backed rather than a shadow copy of the tree. This file is the half
 * that runs git.
 *
 * ## Creating
 *
 * A snapshot is built in a SCRATCH INDEX, never the repo's real one:
 *
 *   1. `rev-parse --absolute-git-dir` locates a private place to put it.
 *   2. The REAL index is written to a tree (the staged-only state), and that
 *      tree seeds the scratch index. `add -A` (plus `-f` when capturing ignored
 *      files) then folds in everything on disk. Seeding from the index rather
 *      than HEAD keeps a file the user force-added past `.gitignore` tracked,
 *      so the snapshot holds it even without `includeIgnored`.
 *   3. `write-tree` turns the scratch index into a tree object.
 *   4. `commit-tree` roots it at a commit whose second parent is a commit of
 *      the staged-only tree (the shape `git stash` uses), and `update-ref`
 *      anchors it. Both trees are then reachable from the ref, so `git gc` can
 *      collect neither.
 *
 * The scratch index matters more than it looks. The whole point of a checkpoint
 * is to be taken WHILE an agent is working, and `git add -A` against the real
 * index would silently stage that agent's in-progress edits. `GIT_INDEX_FILE`
 * is exactly how `git stash -u` builds its own untracked tree internally.
 *
 * ## Restoring
 *
 *   0. Check that both trees still exist, before anything is touched.
 *   1. Take a safety checkpoint first, so the restore is itself undoable. It
 *      also force-captures any ignored file the restore would overwrite.
 *   2. `read-tree --reset -u <treeSha>` rewrites the index AND the working tree
 *      to the snapshot. This is `reset --hard` minus the part that moves the
 *      branch - a checkpoint restores a TREE, it does not rewrite history.
 *   3. `clean -fd` removes files created after the checkpoint. Nothing in step 2
 *      deletes them: they are untracked, so no index entry ever referred to them.
 *   4. `read-tree <indexTreeSha>` rewinds the staging area, which puts the
 *      files that were untracked at checkpoint time back to untracked rather
 *      than leaving the user's `.env` staged.
 *
 * Step 3 is the one that can destroy data, which is why step 1 is not optional
 * in practice and why `-x` is only ever passed for a checkpoint that actually
 * captured ignored files. Passing `-x` against a checkpoint that did not would
 * delete the `.env` and `node_modules` the snapshot never contained. For the
 * same reason, every path ignored BEFORE the restore is passed to `clean` as an
 * `-e` exclude: step 2 can bring back an older `.gitignore` that no longer
 * ignores a file, and `clean -fd` would then delete it.
 *
 * Creating and restoring hold a per-tree lock (host plus worktree root), so two
 * windows, two CLI calls, or an Auto Run boundary can never interleave their
 * index resets and cleans on the same tree.
 */

import * as fsp from 'fs/promises';
import { execGit, execShellRemote } from '../utils/remote-git';
import { createKeyedWriteQueue } from '../utils/atomic-json-store';
import { normalizeWorktreePath } from '../../shared/worktreePaths';
import { shellEscape } from '../utils/shell-escape';
import { logger } from '../utils/logger';
import type { SshRemoteConfig } from '../../shared/types';
import type { ExecResult } from '../utils/execFile';
import {
	CHECKPOINT_REF_PREFIX,
	buildCheckpointId,
	checkpointRef,
	defaultCheckpointLabel,
	filterCheckpointsForWorktree,
	formatCheckpointCommitMessage,
	isValidCheckpointId,
	parseCheckpointRef,
	sanitizeCheckpointLabel,
	type CheckpointListResult,
	type CheckpointResult,
	type CreateCheckpointOptions,
	type DeleteCheckpointResult,
	type GitCheckpoint,
	type RestoreCheckpointResult,
} from '../../shared/gitCheckpoints';

const LOG_CONTEXT = '[GitCheckpoints]';

/**
 * Where a checkpoint operation runs. `remoteCwd` is only consulted when
 * `sshRemote` is set, matching every other git handler in this codebase.
 */
export interface CheckpointTarget {
	/** Working tree path (local path, or the local mirror for display). */
	cwd: string;
	sshRemote?: SshRemoteConfig | null;
	remoteCwd?: string;
}

function run(
	target: CheckpointTarget,
	args: string[],
	env?: Record<string, string>
): Promise<ExecResult> {
	const effectiveRemoteCwd = target.sshRemote ? target.remoteCwd || target.cwd : undefined;
	return execGit(args, target.cwd, target.sshRemote, effectiveRemoteCwd, env ? { env } : {});
}

/** git's stderr is the useful half of a failure; fall back to stdout, then a label. */
function failureText(result: ExecResult, fallback: string): string {
	return result.stderr?.trim() || result.stdout?.trim() || fallback;
}

/**
 * A short random tail for checkpoint ids.
 *
 * Not `generateUUID()`: the id is a ref path segment and shows up in CLI output
 * the user has to type back, so it stays short. Collisions only matter within
 * one second (the id is timestamp-prefixed), and `update-ref` would fail loudly
 * on a duplicate rather than silently overwriting a checkpoint.
 */
function randomTail(): string {
	return Math.random().toString(36).slice(2, 8).padEnd(6, '0');
}

/**
 * Locate the scratch index path.
 *
 * It goes inside the git dir rather than the OS temp dir for two reasons: it is
 * on the same filesystem as the objects being written, and over SSH it needs no
 * second round trip to `mktemp`. `--absolute-git-dir` resolves a linked
 * worktree's own git dir, so two worktrees checkpointing at once never share a
 * scratch file.
 */
async function resolveScratchIndexPath(target: CheckpointTarget): Promise<string | null> {
	const result = await run(target, ['rev-parse', '--absolute-git-dir']);
	if (result.exitCode !== 0) return null;
	const gitDir = result.stdout.trim();
	if (!gitDir) return null;
	// Always POSIX-joined: this string is handed to git, which accepts forward
	// slashes on every platform, and over SSH the remote is POSIX regardless of
	// what the desktop is running on.
	return `${gitDir.replace(/[\\/]+$/, '')}/maestro-checkpoint-${randomTail()}.index`;
}

async function removeScratchIndex(target: CheckpointTarget, indexPath: string): Promise<void> {
	// Best effort. A leftover scratch index is inert - git only ever reads it
	// when GIT_INDEX_FILE points at it, and every path here generates a fresh
	// name - so failing to clean one up must never turn a successful checkpoint
	// into a reported failure.
	try {
		if (target.sshRemote) {
			await execShellRemote(`rm -f ${shellEscape(indexPath)}`, target.sshRemote, {
				cwd: target.remoteCwd || target.cwd,
			});
			return;
		}
		await fsp.rm(indexPath, { force: true });
	} catch (error) {
		logger.debug('Failed to remove checkpoint scratch index', LOG_CONTEXT, { indexPath, error });
	}
}

/** Read the current branch, or null when HEAD is detached or unborn. */
async function readBranch(target: CheckpointTarget): Promise<string | null> {
	const result = await run(target, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
	if (result.exitCode !== 0) return null;
	return result.stdout.trim() || null;
}

/** Read HEAD's commit, or null in a repo with no commits yet. */
async function readHead(target: CheckpointTarget): Promise<string | null> {
	const result = await run(target, ['rev-parse', '--verify', '--quiet', 'HEAD']);
	if (result.exitCode !== 0) return null;
	return result.stdout.trim() || null;
}

/** Absolute path of the working tree, as git sees it. */
async function readWorktreeRoot(target: CheckpointTarget): Promise<string | null> {
	const result = await run(target, ['rev-parse', '--show-toplevel']);
	if (result.exitCode !== 0) return null;
	return result.stdout.trim() || null;
}

/**
 * Re-anchor a target at the worktree ROOT.
 *
 * Two of the commands here are cwd-relative in a way that silently truncates
 * the operation: `git add -A -- .` stages only the current directory's subtree,
 * and `git clean -fd` only cleans below the cwd. A terminal-mode agent's
 * `resolveGitCwd` returns its live shell cwd, so an agent that has `cd`-ed into
 * `src/` would otherwise checkpoint a third of its repo and restore over the
 * rest - a snapshot that looks like it worked and silently isn't one.
 *
 * Index-level commands (`read-tree`, `write-tree`) are repo-global and don't
 * care, but running everything from the root keeps that distinction from being
 * something the next caller has to remember.
 */
function atWorktreeRoot(target: CheckpointTarget, root: string): CheckpointTarget {
	// Over SSH, `--show-toplevel` already reported a REMOTE path, so it belongs
	// in remoteCwd; `cwd` stays as the local handle the caller passed.
	return target.sshRemote ? { ...target, remoteCwd: root } : { ...target, cwd: root };
}

/**
 * Checkpoints are Maestro's bookkeeping, not the user's authorship, and a repo
 * with no configured identity would otherwise fail `commit-tree` outright -
 * which would make checkpoints unavailable exactly on the throwaway clones
 * where they are most useful.
 */
const CHECKPOINT_IDENTITY_ENV = {
	GIT_AUTHOR_NAME: 'Maestro',
	GIT_AUTHOR_EMAIL: 'checkpoints@runmaestro.ai',
	GIT_COMMITTER_NAME: 'Maestro',
	GIT_COMMITTER_EMAIL: 'checkpoints@runmaestro.ai',
};

/**
 * One lock per working tree. Every caller (IPC, the CLI's WebSocket handlers,
 * Auto Run) runs in this process, so an in-process queue covers them all; git's
 * own `index.lock` only guards one command, never the multi-command sequence a
 * restore is.
 */
const treeLocks = createKeyedWriteQueue();

function treeLockKey(target: CheckpointTarget, worktreeRoot: string): string {
	const host = target.sshRemote ? `ssh:${target.sshRemote.id}` : 'local';
	return `${host}\0${normalizeWorktreePath(worktreeRoot, Boolean(target.sshRemote))}`;
}

/**
 * Write a tree from the CURRENT (real) index without disturbing it.
 *
 * `write-tree` is a pure read of the index, so this is safe to run beside a
 * working agent. It is what lets a restore put the staging area back exactly as
 * the user left it.
 */
async function writeIndexTree(target: CheckpointTarget): Promise<string | null> {
	const result = await run(target, ['write-tree']);
	if (result.exitCode !== 0) return null;
	return result.stdout.trim() || null;
}

/**
 * Create a checkpoint of the working tree.
 *
 * Succeeds on a clean tree too. That is deliberate: "nothing has changed yet"
 * is precisely the state most worth being able to return to, and refusing here
 * would make the Auto Run boundary hook skip the checkpoint before the first
 * task - the single most valuable one in the whole run.
 */
export async function createCheckpoint(
	target: CheckpointTarget,
	options: CreateCheckpointOptions = {}
): Promise<CheckpointResult> {
	const worktreePath = await readWorktreeRoot(target);
	if (!worktreePath) {
		return { success: false, error: 'Not a git repository' };
	}
	return treeLocks.enqueue(treeLockKey(target, worktreePath), () =>
		createCheckpointAtRoot(atWorktreeRoot(target, worktreePath), worktreePath, options, [])
	);
}

/**
 * The body of `createCheckpoint`, for a caller that already holds the tree's
 * lock and has re-anchored at its root (a restore taking its safety snapshot).
 *
 * `forceInclude` names ignored paths to capture even when `includeIgnored` is
 * off: the ones a restore is about to overwrite, which would otherwise be lost
 * with nothing to undo it from.
 */
async function createCheckpointAtRoot(
	root: CheckpointTarget,
	worktreePath: string,
	options: CreateCheckpointOptions,
	forceInclude: string[]
): Promise<CheckpointResult> {
	const includeIgnored = options.includeIgnored === true;
	const origin = options.origin ?? 'manual';
	const createdAt = Date.now();

	const scratchIndex = await resolveScratchIndexPath(root);
	if (!scratchIndex) {
		return { success: false, error: 'Could not resolve the git directory' };
	}

	const env = { GIT_INDEX_FILE: scratchIndex };

	try {
		const headSha = await readHead(root);
		const branch = await readBranch(root);

		// The staged-only tree comes from the REAL index, so it is written before
		// the scratch index exists and without the env override.
		const indexTreeSha = await writeIndexTree(root);
		if (!indexTreeSha) {
			// Overwhelmingly this is an index with unmerged entries - a conflicted
			// merge or rebase in progress. Say so, because "write-tree failed" sends
			// the user looking for a Maestro bug instead of at their own repo state.
			return {
				success: false,
				error:
					'Could not read the staging area. A conflicted merge or rebase in progress has to be resolved or aborted before this tree can be checkpointed.',
			};
		}

		// Keep the staged-only tree reachable. A tree named only in the commit
		// message is invisible to `git gc`, which would collect it (and any
		// staged-only blob) once the real index moves on, leaving a checkpoint
		// that fails its last restore step. Wrapping it in a commit and making
		// that the checkpoint's second parent is how `git stash` keeps its index.
		const indexCommit = await run(
			root,
			[
				'commit-tree',
				indexTreeSha,
				...(headSha ? ['-p', headSha] : []),
				'-m',
				'Maestro checkpoint: staging area',
			],
			CHECKPOINT_IDENTITY_ENV
		);
		const indexCommitSha = indexCommit.stdout.trim();
		if (indexCommit.exitCode !== 0 || !indexCommitSha) {
			return { success: false, error: failureText(indexCommit, 'git commit-tree (index) failed') };
		}

		// Seed the scratch index from the REAL index, not HEAD. Tracked-but-
		// unmodified files carry their existing blobs either way, but a file
		// force-added past `.gitignore` is tracked only in the index: seeded from
		// HEAD, `add -A` would skip it as ignored and the restore would delete it.
		const seed = await run(root, ['read-tree', indexTreeSha], env);
		if (seed.exitCode !== 0) {
			return { success: false, error: failureText(seed, 'git read-tree failed') };
		}

		// `--` then `.` scopes the add explicitly, so a path that happens to look
		// like a flag can't be reinterpreted. `.` is the worktree ROOT here because
		// `root` re-anchored the cwd. `-f` is what lets ignored files in; without
		// it `add -A` honors .gitignore.
		const addArgs = ['add', '-A', ...(includeIgnored ? ['-f'] : []), '--', '.'];
		const add = await run(root, addArgs, env);
		if (add.exitCode !== 0) {
			return { success: false, error: failureText(add, 'git add failed') };
		}
		if (forceInclude.length > 0) {
			const forced = await run(
				root,
				['add', '-f', '--', ...forceInclude.map(literalPathspec)],
				env
			);
			if (forced.exitCode !== 0) {
				return { success: false, error: failureText(forced, 'git add -f failed') };
			}
		}

		const writeTree = await run(root, ['write-tree'], env);
		if (writeTree.exitCode !== 0) {
			return { success: false, error: failureText(writeTree, 'git write-tree failed') };
		}
		const treeSha = writeTree.stdout.trim();
		if (!treeSha) {
			return { success: false, error: 'git write-tree produced no tree' };
		}

		const id = buildCheckpointId(createdAt, randomTail());
		const label = sanitizeCheckpointLabel(options.label || defaultCheckpointLabel(createdAt));
		const message = formatCheckpointCommitMessage({
			label,
			id,
			createdAt,
			indexTreeSha,
			headSha,
			branch,
			worktreePath,
			includesIgnored: includeIgnored,
			origin,
		});

		// Parented on HEAD so the checkpoint reads as "the tree as of this point
		// in history" in `git log --graph` and so its objects share history's
		// deltas. An unborn HEAD leaves the staging-area commit as the only parent.
		//
		// `-m` rather than stdin: `commit-tree` reads the message from stdin when
		// no `-m` is given, and the SSH path has no stdin to write to, so a stdin
		// message would hang the remote command instead of failing.
		const commitArgs = [
			'commit-tree',
			treeSha,
			...(headSha ? ['-p', headSha] : []),
			'-p',
			indexCommitSha,
			'-m',
			message,
		];
		const commit = await run(root, commitArgs, { ...env, ...CHECKPOINT_IDENTITY_ENV });
		if (commit.exitCode !== 0) {
			return { success: false, error: failureText(commit, 'git commit-tree failed') };
		}
		const commitSha = commit.stdout.trim();
		if (!commitSha) {
			return { success: false, error: 'git commit-tree produced no commit' };
		}

		const ref = checkpointRef(id);
		const update = await run(root, ['update-ref', ref, commitSha]);
		if (update.exitCode !== 0) {
			return { success: false, error: failureText(update, 'git update-ref failed') };
		}

		logger.info(`Created checkpoint ${id} (${origin})`, LOG_CONTEXT, {
			worktreePath,
			includeIgnored,
		});

		return {
			success: true,
			checkpoint: {
				id,
				label,
				commitSha,
				treeSha,
				indexTreeSha,
				headSha,
				branch,
				worktreePath,
				includesIgnored: includeIgnored,
				origin,
				createdAt,
			},
		};
	} finally {
		await removeScratchIndex(root, scratchIndex);
	}
}

/**
 * Separator between `for-each-ref` fields.
 *
 * A commit message can contain literally any character sequence, including
 * newlines, so the record separator has to be something that cannot appear in
 * one. NUL is the only such byte, and `%00` emits it.
 */
const FIELD_SEP = '\0';
const RECORD_SEP = '\0\0\0';

/**
 * List checkpoints, newest first.
 *
 * Scoped to one working tree by default - refs are shared across every worktree
 * of a repo, so an unfiltered list would offer to restore a sibling worktree's
 * snapshot over the tree on screen.
 */
export async function listCheckpoints(
	target: CheckpointTarget,
	options: { allWorktrees?: boolean } = {}
): Promise<CheckpointListResult> {
	const format = [
		'%(refname)',
		'%(objectname)',
		'%(tree)',
		'%(committerdate:unix)',
		'%(contents)',
	].join('%00');

	const result = await run(target, [
		'for-each-ref',
		`--format=${format}%00%00%00`,
		CHECKPOINT_REF_PREFIX,
	]);

	// No refs yet is an empty list, not a failure - `for-each-ref` exits 0 with
	// no output for a namespace nothing has written to.
	if (result.exitCode !== 0) {
		return {
			success: false,
			checkpoints: [],
			error: failureText(result, 'git for-each-ref failed'),
		};
	}

	const checkpoints: GitCheckpoint[] = [];
	for (const record of result.stdout.split(RECORD_SEP)) {
		if (!record.trim()) continue;
		const [refname, objectname, tree, committerdate, ...messageParts] = record.split(FIELD_SEP);
		if (!refname || !objectname || !tree) continue;
		// `%(contents)` is last in the format and can itself contain NULs only if
		// the commit message does, which git forbids - so rejoining is lossless.
		const parsed = parseCheckpointRef({
			ref: refname.trim(),
			commitSha: objectname.trim(),
			treeSha: tree.trim(),
			message: messageParts.join(FIELD_SEP),
			committedAtSeconds: Number(committerdate) || 0,
		});
		if (parsed) checkpoints.push(parsed);
	}

	const scoped = options.allWorktrees
		? checkpoints
		: filterCheckpointsForWorktree(checkpoints, (await readWorktreeRoot(target)) || target.cwd);

	// Newest first, tie-broken by id (itself timestamp-prefixed) so the order is
	// deterministic rather than whatever `for-each-ref` emitted.
	scoped.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
	return { success: true, checkpoints: scoped };
}

/** Find one checkpoint by id, scoped to this working tree. */
export async function getCheckpoint(
	target: CheckpointTarget,
	id: string
): Promise<GitCheckpoint | null> {
	if (!isValidCheckpointId(id)) return null;
	const { checkpoints } = await listCheckpoints(target);
	return checkpoints.find((c) => c.id === id) ?? null;
}

/**
 * Restore the working tree to a checkpoint.
 *
 * HEAD and the branch pointer are left exactly where they are: a checkpoint
 * restores a TREE. Rewinding the branch too would turn "undo the last six hours
 * of edits" into "throw away six hours of commits", which is a different and
 * far more destructive operation than the one the user asked for.
 *
 * A safety checkpoint is ALWAYS taken first and there is no way to skip it:
 * every restore is undoable, with no internal exception for a caller to grow
 * into later.
 */
export async function restoreCheckpoint(
	target: CheckpointTarget,
	id: string
): Promise<RestoreCheckpointResult> {
	if (!isValidCheckpointId(id)) {
		return { success: false, error: `Invalid checkpoint id: ${id}` };
	}

	// `git clean` below is cwd-relative, so the whole restore runs from the
	// worktree root. Restoring from a subdirectory would leave every file added
	// outside it in place - a partial restore reported as a complete one.
	const worktreeRoot = await readWorktreeRoot(target);
	if (!worktreeRoot) {
		return { success: false, error: 'Not a git repository' };
	}
	return treeLocks.enqueue(treeLockKey(target, worktreeRoot), () =>
		restoreAtRoot(atWorktreeRoot(target, worktreeRoot), worktreeRoot, id)
	);
}

/** The body of `restoreCheckpoint`, run under the tree's lock from its root. */
async function restoreAtRoot(
	root: CheckpointTarget,
	worktreeRoot: string,
	id: string
): Promise<RestoreCheckpointResult> {
	const checkpoint = await getCheckpoint(root, id);
	if (!checkpoint) {
		return { success: false, error: `Checkpoint not found: ${id}` };
	}

	// Both trees have to exist BEFORE anything is overwritten. A checkpoint
	// taken by an older build anchored only its full tree, and a missing
	// staging tree found at the last step would leave the tree replaced and
	// cleaned with no way to finish.
	for (const tree of [checkpoint.treeSha, checkpoint.indexTreeSha]) {
		const present = await run(root, ['cat-file', '-e', `${tree}^{tree}`]);
		if (present.exitCode !== 0) {
			return {
				success: false,
				error: `Checkpoint ${id} is incomplete: git no longer has tree ${tree}. Nothing was changed.`,
			};
		}
	}

	// What is ignored NOW. Step 2 can bring back an older `.gitignore`, and a
	// file it no longer ignores would look like an ordinary new file to
	// `clean -fd`, which would delete it. A checkpoint that captured ignored
	// files runs `clean -x` and its safety snapshot holds them, so it needs none.
	const ignoredNow = checkpoint.includesIgnored ? [] : await listIgnoredPaths(root);
	if (ignoredNow === null) {
		return { success: false, error: 'Could not list ignored files; nothing was changed.' };
	}
	const overwritten = await ignoredPathsInTree(root, checkpoint.treeSha, ignoredNow);
	if (overwritten === null) {
		return { success: false, error: 'Could not read the checkpoint tree; nothing was changed.' };
	}

	// Taken BEFORE anything is overwritten. If this fails the restore does not
	// proceed: an irreversible restore is not the feature that was asked for.
	const safety = await createCheckpointAtRoot(
		root,
		worktreeRoot,
		{
			label: `Before restoring "${checkpoint.label}"`,
			// Match the checkpoint being restored. Restoring an ignored-inclusive
			// checkpoint runs `clean -fdx` below, so the safety snapshot has to hold
			// the ignored files that step is about to delete.
			includeIgnored: checkpoint.includesIgnored,
			origin: 'pre-restore',
		},
		// An ignored file the checkpoint tree also holds is overwritten by step 2,
		// and nothing else would keep its current contents.
		overwritten
	);
	if (!safety.success || !safety.checkpoint) {
		return {
			success: false,
			error: `Could not take a safety checkpoint before restoring: ${safety.error ?? 'unknown error'}`,
		};
	}
	const safetyCheckpoint: GitCheckpoint = safety.checkpoint;

	// Index + working tree to the snapshot. `--reset` discards conflicting
	// entries instead of refusing, which is what makes this work on a dirty tree
	// (the only kind anyone ever restores).
	const readTree = await run(root, ['read-tree', '--reset', '-u', checkpoint.treeSha]);
	if (readTree.exitCode !== 0) {
		return {
			success: false,
			safetyCheckpoint,
			error: failureText(readTree, 'git read-tree failed'),
		};
	}

	// Remove files created since the checkpoint. `-x` ONLY when the checkpoint
	// captured ignored files - otherwise this would delete the .env and build
	// output the snapshot never contained and cannot put back. The `-e` excludes
	// keep what was ignored before the restore, whatever `.gitignore` says now.
	const cleanFlags = [
		...(checkpoint.includesIgnored ? ['-x'] : []),
		...ignoredNow.flatMap((entry) => ['-e', literalIgnorePattern(entry)]),
	];
	const clean = await run(root, ['clean', '-fd', ...cleanFlags]);
	if (clean.exitCode !== 0) {
		return { success: false, safetyCheckpoint, error: failureText(clean, 'git clean failed') };
	}

	// A nested repository created after the checkpoint survives `clean -fd`:
	// removing one takes a second `-f`. That is deliberately NOT passed. The
	// safety checkpoint above recorded the nested repository only as a gitlink,
	// so deleting it would destroy its files and history with nothing left to
	// restore them from. List what a double-force clean WOULD remove (after the
	// clean above, that is exactly the nested repositories) and report them, so
	// the result never claims an exact match it did not achieve.
	const nested = await run(root, ['clean', '-n', '-ffd', ...cleanFlags]);
	const keptNestedRepositories = nested.exitCode === 0 ? parseCleanDryRun(nested.stdout) : [];
	if (keptNestedRepositories.length > 0) {
		logger.warn('Restore left nested repositories in place', LOG_CONTEXT, {
			checkpointId: id,
			keptNestedRepositories,
		});
	}

	// Rewind the staging area. Without this every file that was untracked at
	// checkpoint time comes back STAGED, because the snapshot tree necessarily
	// tracks everything it contains.
	const restoreIndex = await run(root, ['read-tree', checkpoint.indexTreeSha]);
	if (restoreIndex.exitCode !== 0) {
		return {
			success: false,
			safetyCheckpoint,
			error: failureText(restoreIndex, 'git read-tree (index) failed'),
		};
	}

	logger.info(`Restored checkpoint ${id}`, LOG_CONTEXT, {
		worktreePath: checkpoint.worktreePath,
		safetyCheckpointId: safetyCheckpoint.id,
	});

	return {
		success: true,
		safetyCheckpoint,
		...(keptNestedRepositories.length > 0 ? { keptNestedRepositories } : {}),
	};
}

/**
 * Untracked paths git ignores right now, relative to the root. `--directory`
 * collapses a wholly ignored directory to one `dir/` entry, so `node_modules`
 * is one line, not a hundred thousand. Null when git could not answer.
 */
async function listIgnoredPaths(root: CheckpointTarget): Promise<string[] | null> {
	const result = await run(root, [
		'ls-files',
		'-z',
		'--others',
		'--ignored',
		'--exclude-standard',
		'--directory',
	]);
	if (result.exitCode !== 0) return null;
	return result.stdout.split('\0').filter((entry) => entry.length > 0);
}

/**
 * The ignored entries a tree would overwrite: a file the tree also holds, or a
 * directory with a path of the tree inside it (or the reverse: a file where
 * the tree has a directory). Null when the tree could not be listed.
 */
async function ignoredPathsInTree(
	root: CheckpointTarget,
	treeSha: string,
	ignored: string[]
): Promise<string[] | null> {
	if (ignored.length === 0) return [];
	const listing = await run(root, ['ls-tree', '-r', '-z', '--name-only', treeSha]);
	if (listing.exitCode !== 0) return null;
	const treePaths = listing.stdout.split('\0').filter((entry) => entry.length > 0);
	const treeSet = new Set(treePaths);
	return ignored.filter((entry) => {
		const bare = entry.replace(/\/$/, '');
		if (treeSet.has(bare)) return true;
		const prefix = `${bare}/`;
		return treePaths.some((treePath) => treePath.startsWith(prefix));
	});
}

/**
 * A path as a gitignore pattern that matches exactly that path: anchored at
 * the root, with every wildcard and escape character escaped, and trailing
 * spaces kept. A `dir/` entry stays a directory-only pattern.
 */
export function literalIgnorePattern(entry: string): string {
	const isDir = entry.endsWith('/');
	const body = isDir ? entry.slice(0, -1) : entry;
	const escaped = body
		.replace(/[\\*?[\]!#]/g, '\\$&')
		.replace(/ +$/, (spaces) => spaces.replace(/ /g, '\\ '));
	return `/${escaped}${isDir ? '/' : ''}`;
}

/** A path as a pathspec that git reads literally (no globbing), slash dropped. */
function literalPathspec(entry: string): string {
	return `:(literal)${entry.replace(/\/$/, '')}`;
}

/** Paths from `git clean -n` output (`Would remove <path>`), trailing slash dropped. */
function parseCleanDryRun(stdout: string): string[] {
	const prefix = 'Would remove ';
	return stdout
		.split('\n')
		.filter((line) => line.startsWith(prefix))
		.map((line) => line.slice(prefix.length).replace(/\/$/, ''))
		.filter((path) => path.length > 0);
}

/**
 * Delete a checkpoint.
 *
 * Only the ref goes. The objects it anchored become unreachable and are
 * collected by git's own `gc` on its own schedule, which is the correct owner
 * of that decision - they may still be shared with reachable history.
 */
export async function deleteCheckpoint(
	target: CheckpointTarget,
	id: string
): Promise<DeleteCheckpointResult> {
	if (!isValidCheckpointId(id)) {
		return { success: false, error: `Invalid checkpoint id: ${id}` };
	}
	const checkpoint = await getCheckpoint(target, id);
	if (!checkpoint) {
		return { success: false, error: `Checkpoint not found: ${id}` };
	}
	// Passing the expected sha makes this a compare-and-swap: a checkpoint that
	// moved between the read above and here is not deleted blindly.
	const result = await run(target, ['update-ref', '-d', checkpointRef(id), checkpoint.commitSha]);
	if (result.exitCode !== 0) {
		return { success: false, error: failureText(result, 'git update-ref -d failed') };
	}
	return { success: true };
}
