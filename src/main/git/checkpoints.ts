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
 *   2. `clean -fd` removes the untracked files. Nothing in step 3 would delete
 *      a file created after the checkpoint: it is untracked, so no index entry
 *      ever referred to it. A file the snapshot also holds is written back by
 *      step 3.
 *   3. `read-tree --reset -u <treeSha>` rewrites the index AND the working tree
 *      to the snapshot. This is `reset --hard` minus the part that moves the
 *      branch - a checkpoint restores a TREE, it does not rewrite history.
 *   4. `read-tree <indexTreeSha>` rewinds the staging area, which puts the
 *      files that were untracked at checkpoint time back to untracked rather
 *      than leaving the user's `.env` staged.
 *
 * Step 2 is the one that can destroy data, which is why step 1 is not optional
 * in practice and why `-x` is only ever passed for a checkpoint that actually
 * captured ignored files. Passing `-x` against a checkpoint that did not would
 * delete the `.env` and `node_modules` the snapshot never contained. Step 2
 * runs BEFORE step 3 on purpose: it then reads the `.gitignore` the user has
 * now, so a file ignored before the restore stays, even when the snapshot
 * brings back an older `.gitignore` that no longer ignores it. Cleaning after
 * step 3 would need every such path passed as an exclude, and that argument
 * list has no upper bound.
 *
 * Creating and restoring hold a per-tree lock (host plus worktree root), so two
 * windows, two CLI calls, or an Auto Run boundary can never interleave their
 * index resets and cleans on the same tree.
 */

import * as fsp from 'fs/promises';
import { execGit, execShellRemote, isGitTimeout } from '../utils/remote-git';
import { createKeyedWriteQueue } from '../utils/atomic-json-store';
import { normalizeWorktreePath } from '../../shared/worktreePaths';
import { isWindows } from '../../shared/platformDetection';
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
	/** How long taking a snapshot may run. Defaults to `SNAPSHOT_TIME_LIMIT_MS`. */
	timeLimitMs?: number;
}

/**
 * A snapshot reads every file in the tree, and one file git cannot read in time
 * (a stalled clean filter, a cloud folder still downloading) would hold the
 * tree's lock, and an Auto Run waiting on it, for good. Below the CLI's own ten
 * minute wait, so the CLI reports this failure and not a timeout of its own.
 */
const SNAPSHOT_TIME_LIMIT_MS = 9 * 60 * 1000;

/**
 * For the two quick commands around a snapshot: finding the tree's root, and
 * removing the scratch index. Over SSH, a server that stops answering would
 * otherwise keep them waiting for good.
 */
const SHORT_COMMAND_TIME_LIMIT_MS = 30 * 1000;

/** A target whose git commands all have to finish by `deadline` (epoch ms). */
interface TimedTarget extends CheckpointTarget {
	deadline?: number;
}

/**
 * Why a restore must not run now, or null when it may. Asked under the tree's
 * lock, so the answer describes the moment the files are about to change.
 */
export type RestoreBlocker = () => Promise<string | null>;

async function run(
	target: TimedTarget,
	args: string[],
	env?: Record<string, string>
): Promise<ExecResult> {
	const { deadline } = target;
	const effectiveRemoteCwd = target.sshRemote ? target.remoteCwd || target.cwd : undefined;
	const result = await execGit(args, target.cwd, target.sshRemote, effectiveRemoteCwd, {
		...(env ? { env } : {}),
		...(deadline ? { timeout: Math.max(1, deadline - Date.now()) } : {}),
	});
	// Stopped at its time limit, ssh still exits with a code of its own (255), so
	// the result alone reads as an ordinary failure.
	const ranOutOfTime = deadline !== undefined && result.exitCode !== 0 && Date.now() >= deadline;
	return ranOutOfTime ? { ...result, exitCode: 'ETIMEDOUT' } : result;
}

/** git's stderr is the useful half of a failure; fall back to stdout, then a label. */
function failureText(result: ExecResult, fallback: string): string {
	if (isGitTimeout(result)) {
		return 'Git did not finish reading the working tree in time, so no checkpoint was saved';
	}
	return result.stderr?.trim() || result.stdout?.trim() || fallback;
}

/**
 * A path git printed, without its line ending. Never `trim()`: a directory name
 * may itself start or end with a space.
 */
function pathFromGit(stdout: string): string | null {
	return stdout.replace(/\r?\n$/, '') || null;
}

/** Whether a backslash is an ordinary character in this target's paths. */
function hasPosixPaths(target: CheckpointTarget): boolean {
	return Boolean(target.sshRemote) || !isWindows();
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
async function resolveScratchIndexPath(target: TimedTarget): Promise<string | null> {
	const result = await run(target, ['rev-parse', '--absolute-git-dir']);
	if (result.exitCode !== 0) return null;
	const gitDir = pathFromGit(result.stdout);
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
				timeoutMs: SHORT_COMMAND_TIME_LIMIT_MS,
			});
			return;
		}
		await fsp.rm(indexPath, { force: true });
	} catch (error) {
		logger.debug('Failed to remove checkpoint scratch index', LOG_CONTEXT, { indexPath, error });
	}
}

/** Read the current branch, or null when HEAD is detached or unborn. */
async function readBranch(target: TimedTarget): Promise<string | null> {
	const result = await run(target, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
	if (result.exitCode !== 0) return null;
	return result.stdout.trim() || null;
}

/** Read HEAD's commit, or null in a repo with no commits yet. */
async function readHead(target: TimedTarget): Promise<string | null> {
	const result = await run(target, ['rev-parse', '--verify', '--quiet', 'HEAD']);
	if (result.exitCode !== 0) return null;
	return result.stdout.trim() || null;
}

/** Absolute path of the working tree, as git sees it, or why it is not known. */
async function readWorktreeRoot(
	target: CheckpointTarget
): Promise<{ root: string; error?: undefined } | { root?: undefined; error: string }> {
	const deadline = Date.now() + SHORT_COMMAND_TIME_LIMIT_MS;
	const result = await run({ ...target, deadline }, ['rev-parse', '--show-toplevel']);
	if (isGitTimeout(result)) return { error: 'Git did not answer in time' };
	const root = result.exitCode === 0 ? pathFromGit(result.stdout) : null;
	return root ? { root } : { error: 'Not a git repository' };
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
	return `${host}\0${normalizeWorktreePath(worktreeRoot, hasPosixPaths(target))}`;
}

/**
 * Write a tree from the CURRENT (real) index without disturbing it.
 *
 * `write-tree` is a pure read of the index, so this is safe to run beside a
 * working agent. It is what lets a restore put the staging area back exactly as
 * the user left it.
 */
async function writeIndexTree(target: TimedTarget): Promise<string | null> {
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
	const { root: worktreePath, error } = await readWorktreeRoot(target);
	if (!worktreePath) return { success: false, error };
	return treeLocks.enqueue(treeLockKey(target, worktreePath), () =>
		createCheckpointAtRoot(atWorktreeRoot(target, worktreePath), worktreePath, options)
	);
}

/**
 * The body of `createCheckpoint`, for a caller that already holds the tree's
 * lock and has re-anchored at its root (a restore taking its safety snapshot).
 *
 * `restoringTree` is the tree a restore is about to write. The ignored files it
 * overwrites are captured even when `includeIgnored` is off: they would otherwise
 * be lost with nothing to undo it from.
 */
async function createCheckpointAtRoot(
	target: CheckpointTarget,
	worktreePath: string,
	options: CreateCheckpointOptions,
	restoringTree?: string
): Promise<CheckpointResult> {
	const includeIgnored = options.includeIgnored === true;
	const origin = options.origin ?? 'manual';
	const createdAt = Date.now();
	// Safe to cut short at any point: these commands write new objects and the
	// scratch index, never the user's files or their staging area.
	const root: TimedTarget = {
		...target,
		deadline: createdAt + (target.timeLimitMs ?? SNAPSHOT_TIME_LIMIT_MS),
	};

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

		const intentToAdd = await captureIntentToAdd(root, env);
		if ('error' in intentToAdd) return { success: false, error: intentToAdd.error };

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
				...(intentToAdd.commitSha ? ['-p', intentToAdd.commitSha] : []),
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
		const omitted = await editsOutsideSparseCheckout(root, env);
		if (omitted === null || omitted.length > 0) {
			return {
				success: false,
				error: omitted
					? `A checkpoint cannot hold changes to files outside the sparse checkout: ${omitted.join(', ')}. Stage them with "git add --sparse" or undo them, then try again.`
					: 'Could not list the changes outside the sparse checkout',
			};
		}
		// The seed has no entry for a file marked with `git add -N`, so the add
		// above skips the ignored ones.
		const marked = await addPaths(root, ['-f'], intentToAdd.paths, env);
		if (marked) return { success: false, error: failureText(marked, 'git add -f failed') };
		// An ignored-inclusive checkpoint already holds them all.
		if (restoringTree && !includeIgnored) {
			// Listed from the scratch index, now that it matches the disk. The real
			// one can still hold a file whose place an ignored directory took, and
			// git leaves that directory out of the listing.
			const ignored = await listIgnoredPaths(root, env);
			if (ignored === null) return { success: false, error: 'Could not list ignored files' };
			const overwritten = await ignoredPathsInTree(root, restoringTree, ignored);
			if (overwritten === null) {
				return { success: false, error: 'Could not read the checkpoint tree' };
			}
			const forced = await addPaths(root, ['-f'], overwritten, env);
			if (forced) return { success: false, error: failureText(forced, 'git add -f failed') };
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
			intentToAddTreeSha: intentToAdd.treeSha,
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
				...(intentToAdd.treeSha ? { intentToAddTreeSha: intentToAdd.treeSha } : {}),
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
		: filterCheckpointsForWorktree(
				checkpoints,
				(await readWorktreeRoot(target)).root || target.cwd,
				hasPosixPaths(target)
			);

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
 *
 * `blocker` is required for the same reason. A file written after the safety
 * checkpoint and before the cleanup is in neither, so a restore must not run
 * beside anything that writes to the tree.
 */
export async function restoreCheckpoint(
	target: CheckpointTarget,
	id: string,
	blocker: RestoreBlocker
): Promise<RestoreCheckpointResult> {
	if (!isValidCheckpointId(id)) {
		return { success: false, error: `Invalid checkpoint id: ${id}` };
	}

	// `git clean` below is cwd-relative, so the whole restore runs from the
	// worktree root. Restoring from a subdirectory would leave every file added
	// outside it in place - a partial restore reported as a complete one.
	const { root: worktreeRoot, error } = await readWorktreeRoot(target);
	if (!worktreeRoot) return { success: false, error };
	return treeLocks.enqueue(treeLockKey(target, worktreeRoot), () =>
		restoreAtRoot(atWorktreeRoot(target, worktreeRoot), worktreeRoot, id, blocker)
	);
}

/** The body of `restoreCheckpoint`, run under the tree's lock from its root. */
async function restoreAtRoot(
	root: CheckpointTarget,
	worktreeRoot: string,
	id: string,
	blocker: RestoreBlocker
): Promise<RestoreCheckpointResult> {
	const blocked = await blocker();
	if (blocked) return { success: false, error: blocked };

	const checkpoint = await getCheckpoint(root, id);
	if (!checkpoint) {
		return { success: false, error: `Checkpoint not found: ${id}` };
	}

	// Both trees have to exist BEFORE anything is overwritten. A checkpoint
	// taken by an older build anchored only its full tree, and a missing
	// staging tree found at the last step would leave the tree replaced and
	// cleaned with no way to finish.
	for (const tree of [
		checkpoint.treeSha,
		checkpoint.indexTreeSha,
		...(checkpoint.intentToAddTreeSha ? [checkpoint.intentToAddTreeSha] : []),
	]) {
		const present = await run(root, ['cat-file', '-e', `${tree}^{tree}`]);
		if (present.exitCode !== 0) {
			return {
				success: false,
				error: `Checkpoint ${id} is incomplete: git no longer has tree ${tree}. Nothing was changed.`,
			};
		}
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
		checkpoint.treeSha
	);
	if (!safety.success || !safety.checkpoint) {
		return {
			success: false,
			error: `Could not take a safety checkpoint before restoring: ${safety.error ?? 'unknown error'}`,
		};
	}
	const safetyCheckpoint: GitCheckpoint = safety.checkpoint;
	// For a restore that stops while nothing has changed: there is nothing to undo.
	const dropSafetyCheckpoint = () =>
		run(root, ['update-ref', '-d', checkpointRef(safetyCheckpoint.id), safetyCheckpoint.commitSha]);

	// A checkpoint records a nested repository or a submodule only as a commit
	// id, never its files or history. Where the restore would write over one, the
	// safety checkpoint could not bring it back, so stop while nothing has
	// changed.
	const nested = await compareNestedRepositories(
		root,
		checkpoint.treeSha,
		safetyCheckpoint.treeSha
	);
	if (nested === null || nested.overwritten.length > 0) {
		await dropSafetyCheckpoint();
		return {
			success: false,
			error: nested
				? `The checkpoint has files where a nested git repository or submodule is now: ${nested.overwritten.join(', ')}. Restoring would delete work in it that no checkpoint can hold. Move it out of the working tree and restore again. Nothing was changed.`
				: 'Could not compare the checkpoint with the working tree; nothing was changed.',
		};
	}

	const hidden = await hiddenFilesInTheWay(root, checkpoint, safetyCheckpoint);
	if (!hidden) {
		await dropSafetyCheckpoint();
		return {
			success: false,
			error:
				'Could not list the files marked skip-worktree or assume-unchanged; nothing was changed.',
		};
	}

	// Asked again because the safety checkpoint can take minutes on a large tree,
	// long enough for an agent to have started a turn since the first answer.
	const blockedSince = await blocker();
	if (blockedSince) {
		await dropSafetyCheckpoint();
		return { success: false, error: blockedSince };
	}

	const failure = (await unhideFiles(root, hidden)) ?? (await writeSnapshot(root, checkpoint));
	const hideFailure = await hideFilesAgain(root, hidden);
	const error = failure ?? hideFailure;
	if (error) return { success: false, safetyCheckpoint, error };

	// One added after the checkpoint stays: `clean -fd` skips nested repositories
	// (removing one takes a second `-f`), and `read-tree` leaves a submodule's
	// files behind. Report them, so the result never claims an exact match it did
	// not achieve.
	const keptNestedRepositories = nested.kept;
	if (keptNestedRepositories.length > 0) {
		logger.warn('Restore left nested repositories in place', LOG_CONTEXT, {
			checkpointId: id,
			keptNestedRepositories,
		});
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
 * Make the files and the staging area what the checkpoint recorded. Returns an
 * error, or null.
 */
async function writeSnapshot(
	root: CheckpointTarget,
	checkpoint: GitCheckpoint
): Promise<string | null> {
	// Remove the untracked files, before the snapshot comes back: the
	// `.gitignore` read here is the user's current one, so what is ignored now
	// stays. `-x` ONLY when the checkpoint captured ignored files - otherwise
	// this would delete the .env and build output the snapshot never contained
	// and cannot put back. The argument list is fixed, so no repository can
	// grow it past the command-line limit.
	const cleanFlags = checkpoint.includesIgnored ? ['-x'] : [];
	const clean = await run(root, ['clean', '-fd', ...cleanFlags]);
	if (clean.exitCode !== 0) return failureText(clean, 'git clean failed');

	// Index + working tree to the snapshot. `--reset` discards conflicting
	// entries instead of refusing, which is what makes this work on a dirty tree
	// (the only kind anyone ever restores). `--no-recurse-submodules` overrides a
	// `submodule.recurse` config, which would reset the files inside submodules
	// too, and the safety checkpoint does not hold those.
	const readTree = await run(root, [
		'read-tree',
		'--reset',
		'-u',
		'--no-recurse-submodules',
		checkpoint.treeSha,
	]);
	if (readTree.exitCode !== 0) return failureText(readTree, 'git read-tree failed');

	// Rewind the staging area. Without this every file that was untracked at
	// checkpoint time comes back STAGED, because the snapshot tree necessarily
	// tracks everything it contains. `--reset` keeps the marks on the entries it
	// does not change. Without them, git reports every file outside a sparse
	// checkout as deleted. `-i` leaves the files alone.
	const restoreIndex = await run(root, ['read-tree', '--reset', '-i', checkpoint.indexTreeSha]);
	if (restoreIndex.exitCode !== 0) {
		return failureText(restoreIndex, 'git read-tree (index) failed');
	}
	return restoreIntentToAdd(root, checkpoint.intentToAddTreeSha);
}

/** Files whose changes git was told to overlook, by the mark that does it. */
interface HiddenFiles {
	'assume-unchanged': string[];
	'skip-worktree': string[];
}

/**
 * The hidden files a restore has to write or stage, or that hold local edits.
 * Git stops at them halfway through a restore, or drops their marks, so the
 * marks have to come off first. Null when git could not list them.
 */
async function hiddenFilesInTheWay(
	root: CheckpointTarget,
	checkpoint: GitCheckpoint,
	safety: GitCheckpoint
): Promise<HiddenFiles | null> {
	const listing = await run(root, ['ls-files', '-v', '-z']);
	if (listing.exitCode !== 0) return null;
	const hidden: HiddenFiles = { 'assume-unchanged': [], 'skip-worktree': [] };
	// `<tag> <path>`: the tag is `S` for skip-worktree, and lower case for
	// assume-unchanged.
	for (const entry of listing.stdout.split('\0')) {
		const tag = entry.charAt(0);
		const path = entry.slice(2);
		if (tag !== tag.toUpperCase()) hidden['assume-unchanged'].push(path);
		if (tag.toUpperCase() === 'S') hidden['skip-worktree'].push(path);
	}
	if (hidden['assume-unchanged'].length + hidden['skip-worktree'].length === 0) return hidden;

	// The safety checkpoint holds the files as they are on disk, marks or not.
	const changed = new Set<string>();
	for (const tree of [checkpoint.treeSha, checkpoint.indexTreeSha, safety.indexTreeSha]) {
		const diff = await run(root, [
			'diff-tree',
			'-r',
			'-z',
			'--no-renames',
			'--name-only',
			tree,
			safety.treeSha,
		]);
		if (diff.exitCode !== 0) return null;
		for (const path of diff.stdout.split('\0')) changed.add(path);
	}
	return {
		'assume-unchanged': hidden['assume-unchanged'].filter((path) => changed.has(path)),
		'skip-worktree': hidden['skip-worktree'].filter((path) => changed.has(path)),
	};
}

/** Take the marks off, so git sees and writes these files. Returns an error, or null. */
async function unhideFiles(root: CheckpointTarget, hidden: HiddenFiles): Promise<string | null> {
	const failed =
		(await runOnPaths(
			root,
			['update-index', '--no-assume-unchanged'],
			hidden['assume-unchanged']
		)) ?? (await runOnPaths(root, ['update-index', '--no-skip-worktree'], hidden['skip-worktree']));
	return failed && failureText(failed, 'git update-index failed');
}

/** Mark the files the staging area still has again. Returns an error, or null. */
async function hideFilesAgain(root: CheckpointTarget, hidden: HiddenFiles): Promise<string | null> {
	if (hidden['assume-unchanged'].length + hidden['skip-worktree'].length === 0) return null;
	const listing = await run(root, ['ls-files', '-z']);
	if (listing.exitCode !== 0) return failureText(listing, 'git ls-files failed');
	const tracked = new Set(listing.stdout.split('\0'));
	const stillTracked = (paths: string[]) => paths.filter((path) => tracked.has(path));
	const failed =
		(await runOnPaths(
			root,
			['update-index', '--assume-unchanged'],
			stillTracked(hidden['assume-unchanged'])
		)) ??
		(await runOnPaths(
			root,
			['update-index', '--skip-worktree'],
			stillTracked(hidden['skip-worktree'])
		));
	return failed && failureText(failed, 'git update-index failed');
}

/**
 * Paths git ignores right now and `env`'s index does not track, relative to the
 * root. `--directory` collapses a wholly ignored directory to one `dir/` entry,
 * so `node_modules` is one line, not a hundred thousand. Null when git could not
 * answer.
 */
async function listIgnoredPaths(
	root: TimedTarget,
	env: Record<string, string>
): Promise<string[] | null> {
	const result = await run(
		root,
		['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
		env
	);
	if (result.exitCode !== 0) return null;
	return result.stdout.split('\0').filter((entry) => entry.length > 0);
}

/**
 * Files that exist outside a sparse checkout and differ from the staging area.
 * `git add` passes over them without an error, so they are in no checkpoint, and
 * a restore would delete them. `env`'s index holds the finished add, so nothing
 * else differs from the disk. Null when git could not list them.
 */
async function editsOutsideSparseCheckout(
	root: TimedTarget,
	env: Record<string, string>
): Promise<string[] | null> {
	const sparse = await run(root, ['config', '--type=bool', '--get', 'core.sparseCheckout']);
	if (sparse.stdout.trim() !== 'true') return [];
	// Not `diff-files`: it also lists a file whose content is the same. Work inside
	// a submodule is in no checkpoint either, and a restore leaves it alone.
	const edits = await run(
		root,
		['diff', '--name-only', '-z', '--diff-filter=MT', '--ignore-submodules=dirty'],
		env
	);
	if (edits.exitCode !== 0) return null;
	return edits.stdout.split('\0').filter((entry) => entry.length > 0);
}

/** How to compare paths here: where the filesystem folds case, `Lib` lands on `lib`. */
async function readPathFold(root: TimedTarget): Promise<(path: string) => string> {
	const ignoreCase = await run(root, ['config', '--type=bool', '--get', 'core.ignorecase']);
	return ignoreCase.stdout.trim() === 'true' ? (path) => path.toLowerCase() : (path) => path;
}

/**
 * The ignored entries a tree would overwrite: a file the tree also holds, a
 * directory with a path of the tree inside it, or an entry under a path the
 * tree holds as a FILE (the restore replaces that directory with the file, and
 * the ignored files in it go too). Null when the tree could not be listed.
 */
async function ignoredPathsInTree(
	root: TimedTarget,
	treeSha: string,
	ignored: string[]
): Promise<string[] | null> {
	if (ignored.length === 0) return [];
	const listing = await run(root, ['ls-tree', '-r', '-z', '--name-only', treeSha]);
	if (listing.exitCode !== 0) return null;
	const fold = await readPathFold(root);
	const treePaths = listing.stdout
		.split('\0')
		.filter((entry) => entry.length > 0)
		.map(fold);
	const treeSet = new Set(treePaths);
	return ignored.filter((entry) => {
		const bare = fold(entry.replace(/\/$/, ''));
		if (treeSet.has(bare)) return true;
		for (let slash = bare.indexOf('/'); slash !== -1; slash = bare.indexOf('/', slash + 1)) {
			if (treeSet.has(bare.slice(0, slash))) return true;
		}
		const prefix = `${bare}/`;
		return treePaths.some((treePath) => treePath.startsWith(prefix));
	});
}

/** A path as a pathspec that git reads literally (no globbing), slash dropped. */
function literalPathspec(entry: string): string {
	return `:(literal)${entry.replace(/\/$/, '')}`;
}

/** Well under Windows' 32,767 character limit for a whole command line. */
const MAX_PATH_ARGS_LENGTH = 16_000;

/** `git add` the paths. Returns the first failure, or null when every path was added. */
function addPaths(
	root: TimedTarget,
	flags: string[],
	paths: string[],
	env?: Record<string, string>
): Promise<ExecResult | null> {
	return runOnPaths(root, ['add', ...flags], paths.map(literalPathspec), env);
}

/**
 * Run a command on the paths, as often as their combined length needs. Returns
 * the first failure, or null when every run worked.
 */
async function runOnPaths(
	root: TimedTarget,
	command: string[],
	paths: string[],
	env?: Record<string, string>
): Promise<ExecResult | null> {
	let batch: string[] = [];
	let length = 0;
	const flush = async (): Promise<ExecResult | null> => {
		if (batch.length === 0) return null;
		const result = await run(root, [...command, '--', ...batch], env);
		batch = [];
		length = 0;
		return result.exitCode === 0 ? null : result;
	};
	for (const path of paths) {
		if (length + path.length > MAX_PATH_ARGS_LENGTH) {
			const failed = await flush();
			if (failed) return failed;
		}
		batch.push(path);
		length += path.length + 1;
	}
	return flush();
}

/**
 * Record which files are marked with `git add -N`, as a tree that names them.
 * The commit around it keeps that tree out of reach of `git gc`. Uses the
 * scratch index before the snapshot seeds it. No tree when no file is marked.
 */
async function captureIntentToAdd(
	root: TimedTarget,
	env: Record<string, string>
): Promise<{ paths: string[]; treeSha?: string; commitSha?: string } | { error: string }> {
	const listing = await run(root, [
		'diff-files',
		'--ita-invisible-in-index',
		'--diff-filter=A',
		'--name-only',
		'-z',
	]);
	if (listing.exitCode !== 0) {
		return { error: failureText(listing, 'Could not list files marked with git add -N') };
	}
	const paths = listing.stdout.split('\0').filter((entry) => entry.length > 0);
	if (paths.length === 0) return { paths };

	const failed = await addPaths(root, ['-f'], paths, env);
	if (failed) return { error: failureText(failed, 'git add (intent to add) failed') };
	const tree = await run(root, ['write-tree'], env);
	const treeSha = tree.stdout.trim();
	if (tree.exitCode !== 0 || !treeSha) {
		return { error: failureText(tree, 'git write-tree (intent to add) failed') };
	}
	const commit = await run(
		root,
		['commit-tree', treeSha, '-m', 'Maestro checkpoint: intent to add'],
		CHECKPOINT_IDENTITY_ENV
	);
	const commitSha = commit.stdout.trim();
	if (commit.exitCode !== 0 || !commitSha) {
		return { error: failureText(commit, 'git commit-tree (intent to add) failed') };
	}
	return { paths, treeSha, commitSha };
}

/** Mark the recorded files with `git add -N` again. Returns an error, or null. */
async function restoreIntentToAdd(
	root: CheckpointTarget,
	treeSha: string | undefined
): Promise<string | null> {
	if (!treeSha) return null;
	const listing = await run(root, ['ls-tree', '-r', '-z', '--name-only', treeSha]);
	if (listing.exitCode !== 0) {
		return failureText(listing, 'Could not read the files marked with git add -N');
	}
	const paths = listing.stdout.split('\0').filter((entry) => entry.length > 0);
	const failed = await addPaths(root, ['-N', '-f'], paths);
	return failed ? failureText(failed, 'git add -N failed') : null;
}

/** The tree-entry mode of a nested repository or submodule. */
const GITLINK_MODE = '160000';
const NO_ENTRY_MODE = '000000';

/**
 * The nested repositories and submodules in `currentTree` that `targetTree`
 * does not have: the ones a restore of `targetTree` would write over, and the
 * ones it leaves alone. Null when git could not compare the trees.
 */
async function compareNestedRepositories(
	root: CheckpointTarget,
	targetTree: string,
	currentTree: string
): Promise<{ overwritten: string[]; kept: string[] } | null> {
	const diff = await run(root, [
		'diff-tree',
		'-r',
		'-z',
		'--no-renames',
		'--ignore-submodules=none',
		targetTree,
		currentTree,
	]);
	if (diff.exitCode !== 0) return null;

	// `-z` alternates `:<old mode> <new mode> <old sha> <new sha> <status>` and path.
	const fields = diff.stdout.split('\0');
	const nested: string[] = [];
	const restoredFiles: string[] = [];
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const [oldMode, newMode] = fields[i].slice(1).split(' ');
		if (oldMode === GITLINK_MODE) continue;
		if (newMode === GITLINK_MODE) nested.push(fields[i + 1]);
		if (oldMode !== NO_ENTRY_MODE) restoredFiles.push(fields[i + 1]);
	}
	if (nested.length === 0) return { overwritten: [], kept: [] };

	const fold = await readPathFold(root);
	const files = restoredFiles.map(fold);
	const isOverwritten = (repository: string) => {
		const path = fold(repository);
		return files.some(
			(file) => file === path || file.startsWith(`${path}/`) || path.startsWith(`${file}/`)
		);
	};
	return {
		overwritten: nested.filter(isOverwritten),
		kept: nested.filter((repository) => !isOverwritten(repository)),
	};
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
