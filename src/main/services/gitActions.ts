import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { normalizeRootRelativePath } from '../../shared/pathContainment';
import type { SshRemoteConfig } from '../../shared/types';
import { execGit, execShellRemote } from '../utils/remote-git';
import { mapWithConcurrency } from '../utils/concurrency';
import { shellEscape } from '../utils/shell-escape';

export interface GitActionTarget {
	cwd: string;
	sshRemote?: SshRemoteConfig;
	remoteCwd?: string;
}

export interface GitActionResult {
	success: boolean;
	error?: string;
}

/** Windows takes 32 KB of command line, and an SSH command has to fit in one too. */
const PATH_ARGS_MAX_BYTES = 24 * 1024;

export type GitPathAction = 'stage' | 'unstage' | 'revert';

function run(target: GitActionTarget, args: string[]) {
	// Literal pathspecs prevent a filename such as '*' or ':(top)..' from
	// widening the explicitly selected set. Git also refuses symlink traversal.
	return execGit(
		['--literal-pathspecs', ...args],
		target.cwd,
		target.sshRemote,
		target.sshRemote ? target.remoteCwd || target.cwd : undefined
	);
}

function failure(result: { stderr: string; stdout: string }, operation: string): GitActionResult {
	return {
		success: false,
		error: result.stderr.trim() || result.stdout.trim() || `git ${operation} failed`,
	};
}

/** The paths as Git takes them, or why one was refused. */
function repositoryPaths(target: GitActionTarget, paths: string[]): string[] | string {
	if (!Array.isArray(paths) || paths.length === 0) {
		return 'Select at least one repository-relative path';
	}
	const normalized: string[] = [];
	for (const file of paths) {
		const relative = typeof file === 'string' ? normalizeRootRelativePath(file) : null;
		if (
			relative === null ||
			(!relative && file !== '.') ||
			file.split(/[/\\]/).includes('..') ||
			((target.sshRemote || process.platform !== 'win32') && file.includes('\\')) ||
			relative.split('/').some((part) => part.toLowerCase() === '.git')
		) {
			return `Invalid repository-relative path: ${String(file)}`;
		}
		normalized.push(relative || '.');
	}
	return [...new Set(normalized)];
}

export async function runGitPathAction(
	target: GitActionTarget,
	action: GitPathAction,
	paths: string[]
): Promise<GitActionResult> {
	const selected = repositoryPaths(target, paths);
	if (typeof selected === 'string') return { success: false, error: selected };
	if (action !== 'revert') {
		const result = await run(
			target,
			action === 'stage' ? ['add', '--', ...selected] : ['restore', '--staged', '--', ...selected]
		);
		return result.exitCode === 0 ? { success: true } : failure(result, action);
	}

	// Resolve the exact files before changing anything. New index entries have
	// no HEAD version, so restore cannot handle them alongside tracked files.
	const head = await run(target, ['rev-parse', '--verify', '--quiet', 'HEAD']);
	if (head.exitCode !== 0 && head.exitCode !== 1) return failure(head, 'rev-parse');
	const tracked =
		head.exitCode === 0
			? await run(target, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ...selected])
			: { exitCode: 0, stdout: '', stderr: '' };
	if (tracked.exitCode !== 0) return failure(tracked, 'ls-tree');
	const indexed = await run(target, ['ls-files', '--cached', '-z', '--', ...selected]);
	if (indexed.exitCode !== 0) return failure(indexed, 'ls-files');
	const untracked = await run(target, [
		'ls-files',
		'--others',
		'--exclude-standard',
		'-z',
		'--',
		...selected,
	]);
	if (untracked.exitCode !== 0) return failure(untracked, 'ls-files');
	const trackedPaths = tracked.stdout.split('\0').filter(Boolean);
	const headPaths = new Set(trackedPaths);
	const newIndexed = [
		...new Set(indexed.stdout.split('\0').filter((file) => file && !headPaths.has(file))),
	];
	const newFiles = untracked.stdout.split('\0').filter(Boolean);
	for (const args of [
		...(trackedPaths.length
			? [['restore', '--source=HEAD', '--staged', '--worktree', '--', ...trackedPaths]]
			: []),
		...(newIndexed.length ? [['rm', '-f', '--', ...newIndexed]] : []),
		...(newFiles.length ? [['clean', '-f', '--', ...newFiles]] : []),
	]) {
		const result = await run(target, args);
		if (result.exitCode !== 0) return failure(result, 'revert');
	}
	return { success: true };
}

const COMMIT_ALL_MARKER = '__MAESTRO_COMMIT_ALL__';

function hasChangesOutsidePrefix(porcelainZ: string, prefix: string): boolean {
	const entries = porcelainZ.split('\0');
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (!entry) continue;
		const filePath = entry.slice(3);
		const isRenameOrCopy = entry[0] === 'R' || entry[0] === 'C';
		const origPath = isRenameOrCopy ? entries[++i] : undefined;
		if (!filePath.startsWith(prefix) || (origPath && !origPath.startsWith(prefix))) {
			return true;
		}
	}
	return false;
}

/**
 * Batch `commitGitAll` over SSH into 1 shell invocation for repo-root commits
 * (down from 5-6 sequential SSH round trips). For subdirectory commits where
 * `--show-prefix` is non-empty, streams the NUL-delimited status back for exact
 * out-of-scope verification before executing the batched add+commit+hash step.
 */
async function commitGitAllRemote(
	target: GitActionTarget & { sshRemote: SshRemoteConfig },
	message: string
): Promise<
	GitActionResult & {
		committed: boolean;
		commitHash?: string;
	}
> {
	const remoteCwd = target.remoteCwd || target.cwd;
	const escapedMsg = shellEscape(message);

	const runCommitBatch = async (checkPrefix: boolean) => {
		const script = [
			'__err=$(mktemp "${TMPDIR:-/tmp}/maestro-ca.XXXXXX" 2>/dev/null || mktemp) || { printf "' +
				COMMIT_ALL_MARKER +
				'\\nERR:rev-parse\\nFailed to allocate temp file\\n"; exit 0; }',
			'__zout=""',
			'trap \'rm -f "$__err" ${__zout:+"$__zout"}\' EXIT',
			...(checkPrefix
				? [
						'__prefix=$(git rev-parse --show-prefix 2>"$__err") || { printf "' +
							COMMIT_ALL_MARKER +
							'\\nERR:rev-parse\\n"; cat "$__err"; exit 0; }',
						'if [ -n "$__prefix" ]; then',
						'  __zout=$(mktemp "${TMPDIR:-/tmp}/maestro-ca-z.XXXXXX" 2>/dev/null || mktemp) || { printf "' +
							COMMIT_ALL_MARKER +
							'\\nERR:status\\nFailed to allocate temp file\\n"; exit 0; }',
						'  git status --porcelain -z --untracked-files=all >"$__zout" 2>"$__err" || { printf "' +
							COMMIT_ALL_MARKER +
							'\\nERR:status\\n"; cat "$__err"; exit 0; }',
						`  printf '${COMMIT_ALL_MARKER}\\nSUBDIR\\n%s\\n${COMMIT_ALL_MARKER}:Z\\n' "$__prefix"`,
						'  cat "$__zout" || exit 1',
						'  exit 0',
						'fi',
					]
				: []),
			'git add -A >/dev/null 2>"$__err" || { printf "' +
				COMMIT_ALL_MARKER +
				'\\nERR:add\\n"; cat "$__err"; exit 0; }',
			'__status=$(git status --porcelain 2>"$__err") || { printf "' +
				COMMIT_ALL_MARKER +
				'\\nERR:status\\n"; cat "$__err"; exit 0; }',
			'if [ -z "$__status" ]; then printf "' + COMMIT_ALL_MARKER + '\\nCLEAN\\n"; exit 0; fi',
			`__cout=$(git commit -m ${escapedMsg} 2>"$__err") || { printf '${COMMIT_ALL_MARKER}\\nERR:commit\\n'; cat "$__err"; printf '%s' "$__cout"; exit 0; }`,
			'__hash=$(git rev-parse --short HEAD 2>/dev/null || true)',
			`printf '${COMMIT_ALL_MARKER}\\nCOMMITTED\\n%s\\n' "$__hash"`,
		].join('\n');

		const res = await execShellRemote(script, target.sshRemote, {
			cwd: remoteCwd,
			includeNodeVersionManagers: false,
			retryOnStale: false,
		});
		if (res.exitCode !== 0) {
			return { ...failure(res, 'commit'), committed: false as const };
		}
		const marker = `${COMMIT_ALL_MARKER}\n`;
		const markerIdx = res.stdout.indexOf(marker);
		if (markerIdx < 0) {
			return { ...failure(res, 'commit'), committed: false as const };
		}
		const body = res.stdout.slice(markerIdx + marker.length);
		const nl = body.indexOf('\n');
		const statusLine = (nl >= 0 ? body.slice(0, nl) : body).trim();
		const rest = nl >= 0 ? body.slice(nl + 1) : '';

		if (statusLine === 'CLEAN') {
			return { success: true, committed: false as const };
		}
		if (statusLine === 'COMMITTED') {
			const commitHash = rest.trim() || undefined;
			return { success: true, committed: true as const, commitHash };
		}
		if (statusLine.startsWith('ERR:')) {
			const op = statusLine.slice(4) || 'commit';
			return {
				success: false,
				committed: false as const,
				error: rest.trim() || `git ${op} failed`,
			};
		}
		if (statusLine === 'SUBDIR') {
			const zMarker = `\n${COMMIT_ALL_MARKER}:Z\n`;
			const zIdx = rest.indexOf(zMarker);
			if (zIdx < 0) {
				return { success: false, committed: false as const, error: 'git status failed' };
			}
			const prefix = rest.slice(0, zIdx).trim();
			const porcelainZ = rest.slice(zIdx + zMarker.length);
			if (hasChangesOutsidePrefix(porcelainZ, prefix)) {
				return {
					success: false,
					committed: false as const,
					error: `Repository has pending changes outside ${target.cwd}. Review and commit from the repository root.`,
				};
			}
			return null; // Caller proceeds with add + commit + hash batch
		}
		return { ...failure(res, 'commit'), committed: false as const };
	};

	const firstPass = await runCommitBatch(true);
	if (firstPass !== null) return firstPass;
	const secondPass = await runCommitBatch(false);
	return secondPass ?? { success: false, committed: false, error: 'git commit failed' };
}

/** What a commit takes with it: a list too long for a command line goes through a file. */
async function commitSelected(target: GitActionTarget, message: string, selected: string[]) {
	const chunks = chunkFilesByShellBytes(selected, PATH_ARGS_MAX_BYTES);
	if (chunks.length === 1) return run(target, ['commit', '-m', message, '--', ...selected]);
	const name = `maestro-commit-${randomUUID()}`;
	const { sshRemote } = target;
	const file = sshRemote ? `/tmp/${name}` : path.join(os.tmpdir(), name);
	const remove = () =>
		sshRemote
			? execShellRemote(`rm -f ${file}`, sshRemote, { includeNodeVersionManagers: false })
			: fs.rm(file, { force: true });
	try {
		if (sshRemote) {
			for (const chunk of chunks) {
				const written = await execShellRemote(
					`printf '%s\\0' ${chunk.map(shellEscape).join(' ')} >> ${file}`,
					sshRemote,
					{ includeNodeVersionManagers: false, retryOnStale: false }
				);
				if (written.exitCode !== 0) return written;
			}
		} else {
			await fs.writeFile(file, selected.join('\0'));
		}
		return await run(target, [
			'commit',
			'-m',
			message,
			`--pathspec-from-file=${file}`,
			'--pathspec-file-nul',
		]);
	} finally {
		await remove();
	}
}

/**
 * A merge or cherry-pick in progress is committed as a whole: Git takes no list of
 * files then. So the list has to name all of it, or the commit is refused.
 */
async function missingFromMerge(
	target: GitActionTarget,
	selected: string[]
): Promise<{ error?: string }> {
	const [prefix, staged] = await Promise.all([
		run(target, ['rev-parse', '--show-prefix']),
		run(target, ['diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD']),
	]);
	if (prefix.exitCode !== 0) return failure(prefix, 'rev-parse');
	if (staged.exitCode !== 0) return failure(staged, 'diff');
	const chosen = new Set(selected.map((file) => prefix.stdout.trim() + file));
	const missing = staged.stdout.split('\0').filter((file) => file && !chosen.has(file));
	if (missing.length === 0) return {};
	const named =
		missing.slice(0, 5).join(', ') + (missing.length > 5 ? ` and ${missing.length - 5} more` : '');
	return {
		error: `A merge is in progress, and Git commits a merge as a whole. Not selected: ${named}`,
	};
}

/**
 * Commit exactly these files, each as it is on disk now. Whatever else is staged
 * stays staged and out of the commit.
 */
export async function commitGitPaths(
	target: GitActionTarget,
	message: string,
	paths: string[]
): Promise<GitActionResult & { committed: boolean; commitHash?: string }> {
	if (typeof message !== 'string' || !message.trim()) {
		return { success: false, committed: false, error: 'A commit message is required' };
	}
	const selected = repositoryPaths(target, paths);
	if (typeof selected === 'string') return { success: false, committed: false, error: selected };
	const chunks = chunkFilesByShellBytes(selected, PATH_ARGS_MAX_BYTES);
	const inProgress = await Promise.all(
		['MERGE_HEAD', 'CHERRY_PICK_HEAD'].map((ref) =>
			run(target, ['rev-parse', '--quiet', '--verify', ref])
		)
	);
	const merging = inProgress.some(({ exitCode }) => exitCode === 0);
	if (merging) {
		const { error } = await missingFromMerge(target, selected);
		if (error) return { success: false, committed: false, error };
	}
	// `commit -- paths` takes tracked files straight from disk, but Git has to be
	// told about new ones first, and in a merge about every change. Adding only
	// those also keeps a staged deletion working: its path no longer matches
	// anything `add` could find.
	const toAdd = new Set<string>();
	for (const chunk of chunks) {
		const lists = await Promise.all([
			run(target, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...chunk]),
			...(merging
				? [run(target, ['diff', '--name-only', '--relative', '--no-renames', '-z', '--', ...chunk])]
				: []),
		]);
		for (const list of lists) {
			if (list.exitCode !== 0) return { ...failure(list, 'ls-files'), committed: false };
			for (const file of list.stdout.split('\0')) if (file) toAdd.add(file);
		}
	}
	for (const chunk of chunkFilesByShellBytes([...toAdd], PATH_ARGS_MAX_BYTES)) {
		const add = await run(target, ['add', '-A', '--', ...chunk]);
		if (add.exitCode !== 0) return { ...failure(add, 'add'), committed: false };
	}
	if (merging) {
		// Somebody may have staged another file since the first look.
		const { error } = await missingFromMerge(target, selected);
		if (error) return { success: false, committed: false, error };
	}
	const commit = merging
		? await run(target, ['commit', '-m', message])
		: await commitSelected(target, message, selected);
	if (commit.exitCode !== 0) {
		// Somebody else may have committed these files while the dialog was open.
		for (const chunk of chunks) {
			const left = await run(target, ['status', '--porcelain', '--', ...chunk]);
			if (left.exitCode !== 0 || left.stdout.trim()) {
				return { ...failure(commit, 'commit'), committed: false };
			}
		}
		return { success: true, committed: false };
	}
	const hash = await run(target, ['rev-parse', '--short', 'HEAD']);
	return {
		success: true,
		committed: true,
		commitHash: hash.exitCode === 0 ? hash.stdout.trim() : undefined,
	};
}

export async function commitGitAll(
	target: GitActionTarget,
	message: string
): Promise<
	GitActionResult & {
		committed: boolean;
		commitHash?: string;
	}
> {
	if (typeof message !== 'string' || !message.trim()) {
		return { success: false, committed: false, error: 'A commit message is required' };
	}
	if (target.sshRemote) {
		return commitGitAllRemote({ ...target, sshRemote: target.sshRemote }, message);
	}
	const execute = (args: string[]) => execGit(args, target.cwd, undefined, undefined);
	// When running inside a repository subdirectory, refuse whole-repo commit-all
	// if pending changes exist outside `target.cwd` (which Studio's review diff
	// scoped to `.` did not display).
	const prefixResult = await execute(['rev-parse', '--show-prefix']);
	if (prefixResult.exitCode !== 0) {
		return { ...failure(prefixResult, 'rev-parse'), committed: false };
	}
	const prefix = prefixResult.stdout.trim();
	if (prefix) {
		const allStatus = await execute(['status', '--porcelain', '-z', '--untracked-files=all']);
		if (allStatus.exitCode !== 0) {
			return { ...failure(allStatus, 'status'), committed: false };
		}
		if (hasChangesOutsidePrefix(allStatus.stdout, prefix)) {
			return {
				success: false,
				committed: false,
				error: `Repository has pending changes outside ${target.cwd}. Review and commit from the repository root.`,
			};
		}
	}
	const add = await execute(['add', '-A']);
	if (add.exitCode !== 0) return { ...failure(add, 'add'), committed: false };
	const status = await execute(['status', '--porcelain']);
	if (status.exitCode !== 0) return { ...failure(status, 'status'), committed: false };
	if (!status.stdout.trim()) return { success: true, committed: false };
	const commit = await execute(['commit', '-m', message]);
	if (commit.exitCode !== 0) return { ...failure(commit, 'commit'), committed: false };
	const hash = await execute(['rev-parse', '--short', 'HEAD']);
	return {
		success: true,
		committed: true,
		commitHash: hash.exitCode === 0 ? hash.stdout.trim() : undefined,
	};
}

const LOCAL_UNTRACKED_DIFF_CONCURRENCY = 6;
const REMOTE_DIFF_BATCH_MAX_BYTES = 24 * 1024;

function chunkFilesByShellBytes(files: string[], maxBytes: number): string[][] {
	const chunks: string[][] = [];
	let current: string[] = [];
	let bytes = 0;
	for (const file of files) {
		const cost = Buffer.byteLength(shellEscape(file), 'utf8') + 1;
		if (current.length > 0 && bytes + cost > maxBytes) {
			chunks.push(current);
			current = [];
			bytes = 0;
		}
		current.push(file);
		bytes += cost;
	}
	if (current.length > 0) chunks.push(current);
	return chunks;
}

/** Studio reviews the entire pending tree, not only the unstaged subset Classic shows. */
export async function getGitReviewDiff(
	target: GitActionTarget
): Promise<{ stdout: string; error?: string }> {
	// Run `diff HEAD` and `ls-files --others` in parallel right away to avoid
	// serializing 3 git spawns in the common case where HEAD already exists.
	const [diffAttempt, othersResult] = await Promise.all([
		run(target, [
			'diff',
			'--no-color',
			'--relative',
			'--no-ext-diff',
			'--no-renames',
			'--src-prefix=a/',
			'--dst-prefix=b/',
			'HEAD',
			'--',
			'.',
		]),
		run(target, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']),
	]);

	let headDiffStdout = '';
	let extraCachedFilesStdout = '';

	if (diffAttempt.exitCode === 0) {
		headDiffStdout = diffAttempt.stdout;
	} else {
		// Distinguish an unborn HEAD (new repo before first commit) from a real error.
		const head = await run(target, ['rev-parse', '--verify', '--quiet', 'HEAD']);
		if (head.exitCode === 1) {
			const cachedFiles = await run(target, ['ls-files', '--cached', '-z', '--', '.']);
			if (cachedFiles.exitCode !== 0) {
				return { stdout: '', error: failure(cachedFiles, 'ls-files').error };
			}
			extraCachedFilesStdout = cachedFiles.stdout;
		} else if (head.exitCode !== 0) {
			return { stdout: '', error: failure(head, 'rev-parse').error };
		} else {
			return { stdout: '', error: failure(diffAttempt, 'diff').error };
		}
	}

	if (othersResult.exitCode !== 0) {
		return { stdout: '', error: failure(othersResult, 'ls-files').error };
	}

	const newFiles = [
		...new Set([
			...extraCachedFilesStdout.split('\0').filter(Boolean),
			...othersResult.stdout.split('\0').filter(Boolean),
		]),
	];
	const patches = [headDiffStdout];

	if (newFiles.length === 0) {
		return { stdout: patches.join('\n') };
	}

	if (target.sshRemote) {
		// Over SSH, batch all untracked file diffs into 1 shell loop per chunk
		// instead of N sequential SSH dials.
		const remoteCwd = target.remoteCwd || target.cwd;
		for (const chunk of chunkFilesByShellBytes(newFiles, REMOTE_DIFF_BATCH_MAX_BYTES)) {
			const escapedList = chunk.map(shellEscape).join(' ');
			const script = [
				'__err=$(mktemp) || { printf "Failed to create temporary file for git diff\\n" >&2; exit 1; }',
				'[ -n "$__err" ] || { printf "Failed to create temporary file for git diff\\n" >&2; exit 1; }',
				'trap \'rm -f "$__err"\' EXIT',
				`for f in ${escapedList}; do`,
				'  out=$(git --literal-pathspecs diff --no-color --no-ext-diff --no-index --src-prefix=a/ --dst-prefix=b/ -- /dev/null "$f" 2>"$__err")',
				'  rc=$?',
				'  if [ "$rc" -ne 0 ] && [ "$rc" -ne 1 ]; then',
				'    cat "$__err" >&2',
				'    exit "$rc"',
				'  fi',
				'  if [ "$rc" -eq 1 ] && [ -z "$out" ] && [ -s "$__err" ]; then',
				'    cat "$__err" >&2',
				'    exit 2',
				'  fi',
				'  printf "%s\\n" "$out"',
				'done',
			].join('\n');
			const batchResult = await execShellRemote(script, target.sshRemote, {
				cwd: remoteCwd,
				includeNodeVersionManagers: false,
				retryOnStale: true,
			});
			if (batchResult.exitCode !== 0) {
				return { stdout: '', error: failure(batchResult, 'diff').error };
			}
			patches.push(batchResult.stdout);
		}
		return { stdout: patches.join('\n') };
	}

	// Local: parallelize untracked file diffs with bounded concurrency while
	// preserving deterministic file order.
	const diffResults = await mapWithConcurrency(newFiles, LOCAL_UNTRACKED_DIFF_CONCURRENCY, (file) =>
		// Git recognizes /dev/null on Windows too. --no-index returns 1 when
		// there is a difference, which is the expected result for a new file.
		run(target, [
			'diff',
			'--no-color',
			'--no-ext-diff',
			'--no-index',
			'--src-prefix=a/',
			'--dst-prefix=b/',
			'--',
			'/dev/null',
			file,
		])
	);
	for (const patch of diffResults) {
		// Git returns exit code 1 with stdout for a normal diff, but can also return
		// exit code 1 with empty stdout and stderr (e.g. an untracked directory symlink).
		if (
			(patch.exitCode !== 0 && patch.exitCode !== 1) ||
			(patch.exitCode === 1 && !patch.stdout.trim() && patch.stderr.trim())
		) {
			return { stdout: '', error: failure(patch, 'diff').error };
		}
		patches.push(patch.stdout);
	}
	return { stdout: patches.join('\n') };
}
