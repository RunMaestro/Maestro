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

export async function runGitPathAction(
	target: GitActionTarget,
	action: GitPathAction,
	paths: string[]
): Promise<GitActionResult> {
	if (!Array.isArray(paths) || paths.length === 0) {
		return { success: false, error: 'Select at least one repository-relative path' };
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
			return { success: false, error: `Invalid repository-relative path: ${String(file)}` };
		}
		normalized.push(relative || '.');
	}
	const selected = [...new Set(normalized)];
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
	const execute = (args: string[]) =>
		execGit(
			args,
			target.cwd,
			target.sshRemote,
			target.sshRemote ? target.remoteCwd || target.cwd : undefined
		);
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
		const entries = allStatus.stdout.split('\0');
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			if (!entry) continue;
			const filePath = entry.slice(3);
			const isRenameOrCopy = entry[0] === 'R' || entry[0] === 'C';
			const origPath = isRenameOrCopy ? entries[++i] : undefined;
			if (!filePath.startsWith(prefix) || (origPath && !origPath.startsWith(prefix))) {
				return {
					success: false,
					committed: false,
					error: `Repository has pending changes outside ${target.cwd}. Review and commit from the repository root.`,
				};
			}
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
