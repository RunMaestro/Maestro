/**
 * Shared Git utilities for Maestro
 *
 * This module provides common git-related parsing and utility functions
 * used across main process, renderer, and CLI.
 *
 * Note: Actual git command execution differs by environment:
 * - Main process: Uses execFileNoThrow
 * - CLI: Uses execFileSync
 *
 * This module focuses on parsing and utility functions that can be shared.
 */

import { formatCount } from './formatters';

import type { SecretScreenFields } from './secretScan';

/**
 * What `git:createGist` and the `create_gist` bridge message answer with. A
 * publish refused by the secret screen carries `secretFindings` (see
 * `src/shared/secretScan.ts`); nothing was sent in that case.
 */
export interface CreateGistResult extends SecretScreenFields {
	success: boolean;
	gistUrl?: string;
	error?: string;
}

/**
 * Git operations that stream their output live to the renderer instead of
 * returning only a buffered result (see `git:runCommand`).
 */
export type GitStreamingOperation = 'pull' | 'push' | 'fetch';

/** One chunk of output from a streaming git command. */
export interface GitCommandOutputChunk {
	/** Correlates the chunk with the `runCommand` call that produced it. */
	runId: string;
	stream: 'stdout' | 'stderr';
	chunk: string;
}

/** Final result of a streaming git command. */
export interface GitRunCommandResult {
	success: boolean;
	exitCode: number | string;
	/** True when the run ended because the user hit Cancel. */
	cancelled: boolean;
	error?: string;
}

/**
 * Represents a file change from git status output
 */
interface GitFileStatus {
	/** For a rename or copy, the name it had before. */
	path: string;
	status: string;
	/** The name a rename or copy has now. */
	renamedTo?: string;
}

/**
 * Represents a file with numstat information (additions/deletions)
 */
interface GitNumstatFile {
	path: string;
	additions: number;
	deletions: number;
}

/**
 * Behind/ahead counts relative to upstream
 */
interface GitBehindAhead {
	behind: number;
	ahead: number;
}

/**
 * Parse git status --porcelain output into structured file statuses
 *
 * Porcelain format: XY PATH or XY PATH -> NEWPATH (for renames)
 * Where XY is the two-character status code
 *
 * @param stdout - Raw stdout from `git status --porcelain`
 * @returns Array of file statuses with path and status code
 *
 * @example
 * ```typescript
 * const files = parseGitStatusPorcelain(' M src/index.ts\n?? new-file.ts\n');
 * // Returns: [
 * //   { path: 'src/index.ts', status: ' M' },
 * //   { path: 'new-file.ts', status: '??' }
 * // ]
 * ```
 */
export function parseGitStatusPorcelain(stdout: string): GitFileStatus[] {
	if (!stdout || !stdout.trim()) {
		return [];
	}

	// Split on newlines but don't trim the whole string - leading spaces are significant!
	// Only trim trailing whitespace to remove the final newline
	const lines = stdout
		.replace(/\s+$/, '')
		.split('\n')
		.filter((line) => line.length > 0);
	const files: GitFileStatus[] = [];

	for (const line of lines) {
		// Porcelain format: XY PATH or XY PATH -> NEWPATH (for renames)
		// XY is exactly 2 characters, followed by a space, then the path
		const status = line.substring(0, 2);
		const names = line.substring(3);
		// Git quotes a name that has spaces, so one that contains the arrow is quoted whole.
		const renamed = /[RC]/.test(status) && /^("(?:[^"\\]|\\.)*"|.*?) -> (.+)$/.exec(names);

		files.push(
			renamed ? { path: renamed[1], status, renamedTo: renamed[2] } : { path: names, status }
		);
	}

	return files;
}

/**
 * Count uncommitted changes from git status --porcelain output
 *
 * @param stdout - Raw stdout from `git status --porcelain`
 * @returns Number of uncommitted changes
 */
export function countUncommittedChanges(stdout: string): number {
	if (!stdout || !stdout.trim()) {
		return 0;
	}
	return stdout
		.trim()
		.split('\n')
		.filter((line) => line.length > 0).length;
}

/**
 * Check if git status output indicates any uncommitted changes
 *
 * @param stdout - Raw stdout from `git status --porcelain`
 * @returns True if there are any uncommitted changes
 */
export function hasUncommittedChanges(stdout: string): boolean {
	return stdout.trim().length > 0;
}

/**
 * Parse git diff --numstat output into structured file statistics
 *
 * Numstat format: ADDITIONS\tDELETIONS\tPATH
 * Binary files show '-' for additions/deletions
 *
 * @param stdout - Raw stdout from `git diff --numstat`
 * @returns Array of files with additions and deletions counts
 *
 * @example
 * ```typescript
 * const files = parseGitNumstat('10\t5\tsrc/index.ts\n-\t-\timage.png\n');
 * // Returns: [
 * //   { path: 'src/index.ts', additions: 10, deletions: 5 },
 * //   { path: 'image.png', additions: 0, deletions: 0 }
 * // ]
 * ```
 */
export function parseGitNumstat(stdout: string): GitNumstatFile[] {
	if (!stdout || !stdout.trim()) {
		return [];
	}

	const lines = stdout
		.trim()
		.split('\n')
		.filter((line) => line.length > 0);
	const files: GitNumstatFile[] = [];

	for (const line of lines) {
		const parts = line.split('\t');
		if (parts.length >= 3) {
			// Binary files show '-' for additions/deletions
			const additions = parts[0] === '-' ? 0 : parseInt(parts[0], 10);
			const deletions = parts[1] === '-' ? 0 : parseInt(parts[1], 10);
			const path = parts[2];

			files.push({ path, additions, deletions });
		}
	}

	return files;
}

/**
 * Parse git rev-list --left-right --count output for behind/ahead counts
 *
 * Format: BEHIND\tAHEAD (tab-separated)
 *
 * @param stdout - Raw stdout from `git rev-list --left-right --count @{upstream}...HEAD`
 * @returns Object with behind and ahead counts
 *
 * @example
 * ```typescript
 * const counts = parseGitBehindAhead('3\t5\n');
 * // Returns: { behind: 3, ahead: 5 }
 * ```
 */
export function parseGitBehindAhead(stdout: string): GitBehindAhead {
	if (!stdout || !stdout.trim()) {
		return { behind: 0, ahead: 0 };
	}

	const parts = stdout.trim().split(/\s+/);
	return {
		behind: parseInt(parts[0], 10) || 0,
		ahead: parseInt(parts[1], 10) || 0,
	};
}

/**
 * Parse branch list output into array of branch names
 *
 * Handles output from `git branch -a --format=%(refname:short)`
 * Cleans up remote branch names and removes duplicates
 *
 * @param stdout - Raw stdout from git branch command
 * @returns Array of unique branch names
 *
 * @example
 * ```typescript
 * const branches = parseGitBranches('main\norigin/main\nfeature/foo\norigin/feature/foo\n');
 * // Returns: ['main', 'feature/foo']
 * ```
 */
export function parseGitBranches(stdout: string): string[] {
	if (!stdout || !stdout.trim()) {
		return [];
	}

	return (
		stdout
			.split('\n')
			.map((b) => b.trim())
			.filter((b) => b.length > 0)
			// Clean up remote branch names (origin/main -> main for remotes)
			.map((b) => b.replace(/^origin\//, ''))
			// Remove duplicates (local and remote might have same name)
			.filter((b, i, arr) => arr.indexOf(b) === i)
			// Filter out HEAD pointer
			.filter((b) => b !== 'HEAD')
	);
}

/**
 * Parse tags list output into array of tag names
 *
 * @param stdout - Raw stdout from `git tag --list`
 * @returns Array of tag names
 */
export function parseGitTags(stdout: string): string[] {
	if (!stdout || !stdout.trim()) {
		return [];
	}

	return stdout
		.split('\n')
		.map((t) => t.trim())
		.filter((t) => t.length > 0);
}

/**
 * Convert a git remote URL to a browser-friendly URL
 * Supports GitHub, GitLab, Bitbucket, and other common hosts
 *
 * @param remoteUrl - Git remote URL (SSH or HTTPS format)
 * @returns Browser-friendly URL or null if cannot be parsed
 *
 * @example
 * ```typescript
 * remoteUrlToBrowserUrl('git@github.com:user/repo.git')
 * // Returns: 'https://github.com/user/repo'
 *
 * remoteUrlToBrowserUrl('https://github.com/user/repo.git')
 * // Returns: 'https://github.com/user/repo'
 * ```
 */
export function remoteUrlToBrowserUrl(remoteUrl: string): string | null {
	if (!remoteUrl) return null;

	let url = remoteUrl.trim();

	// Handle SSH format: git@github.com:user/repo.git
	if (url.startsWith('git@')) {
		url = url
			.replace(/^git@/, 'https://')
			.replace(/:([^/])/, '/$1') // Replace first : with / (but not :// from https)
			.replace(/\.git$/, '');
		return url;
	}

	// Handle malformed HTTPS+SSH hybrid: https://git@github.com:user/repo
	// This can happen with misconfigured remotes
	if (url.match(/^https?:\/\/git@/)) {
		url = url
			.replace(/^https?:\/\/git@/, 'https://')
			.replace(/:([^/])/, '/$1') // Replace SSH-style : with /
			.replace(/\.git$/, '');
		return url;
	}

	// Handle HTTPS format: https://github.com/user/repo.git
	if (url.startsWith('https://') || url.startsWith('http://')) {
		url = url.replace(/\.git$/, '');
		return url;
	}

	// Handle SSH format without git@: ssh://git@github.com/user/repo.git
	if (url.startsWith('ssh://')) {
		url = url
			.replace(/^ssh:\/\/git@/, 'https://')
			.replace(/^ssh:\/\//, 'https://')
			.replace(/\.git$/, '');
		return url;
	}

	return null;
}

/**
 * Detect git's "branch is already used / already checked out" stderr message
 * emitted by `git worktree add` when the requested branch is already attached
 * to another worktree on disk.
 *
 * Modern git: `fatal: '<branch>' is already checked out at '<path>'`
 * Older git:  `fatal: '<branch>' is already used by worktree at '<path>'`
 *
 * @param stderr - Raw stderr from `git worktree add`
 * @returns True if the error indicates the branch is already attached elsewhere
 */
export function isWorktreeAlreadyUsedError(stderr: string): boolean {
	if (!stderr) return false;
	return /is already (used by worktree|checked out) at/i.test(stderr);
}

/**
 * Whether git refused a command because the directory is not inside a repo:
 * `fatal: not a git repository (or any of the parent directories): .git`.
 *
 * This is the one failure that proves the directory stopped being a repo
 * (its `.git` was removed). An SSH drop, a missing directory, or a timeout
 * prints something else, so none of them is mistaken for "not a repo".
 * Git localizes the message; on a non-English git this returns false, which
 * errs on the side of keeping the agent marked as a repo.
 *
 * @param stderr - Raw stderr from any git command run in the directory
 */
export function isNotAGitRepositoryError(stderr: string | undefined): boolean {
	if (!stderr) return false;
	return /not a git repository/i.test(stderr);
}

/**
 * Parse `git worktree list --porcelain` output and return the absolute path
 * of the worktree currently checked out on the given branch, or null.
 *
 * Porcelain blocks look like:
 *   worktree /abs/path
 *   HEAD <sha>
 *   branch refs/heads/<branch>
 *
 * Detached worktrees lack a `branch` line and are skipped.
 *
 * Git always lists the main worktree first. Pass `linkedOnly` to skip it: a
 * branch checked out in the main repository is not a worktree a caller can
 * open as a separate checkout, and reusing that path would put a "worktree"
 * agent in the parent's own checkout (#2189).
 *
 * @param stdout - Raw stdout from `git worktree list --porcelain`
 * @param branchName - Branch to look up (without refs/heads/ prefix)
 * @param options.linkedOnly - Ignore the main worktree (the first block)
 * @returns Absolute worktree path, or null if no match
 */
export function parseWorktreePathForBranch(
	stdout: string,
	branchName: string,
	options: { linkedOnly?: boolean } = {}
): string | null {
	if (!stdout || !branchName) return null;
	const blocks = stdout.split(/\r?\n\r?\n/);
	const candidates = options.linkedOnly ? blocks.slice(1) : blocks;
	for (const block of candidates) {
		const lines = block.split(/\r?\n/);
		let wtPath: string | null = null;
		let branch: string | null = null;
		for (const line of lines) {
			if (line.startsWith('worktree ')) {
				wtPath = line.slice('worktree '.length).trim();
			} else if (line.startsWith('branch ')) {
				branch = line
					.slice('branch '.length)
					.trim()
					.replace(/^refs\/heads\//, '');
			}
		}
		if (wtPath && branch === branchName) return wtPath;
	}
	return null;
}

/**
 * Sanitize a user-entered string into a valid git branch name.
 *
 * Applies the rules `git check-ref-format` enforces: spaces and other illegal
 * characters become hyphens; leading/trailing invalid ref suffixes are trimmed.
 * Returns an empty string when nothing usable remains (caller should treat that
 * as invalid).
 *
 * `allowIncomplete` is for controlled inputs. It keeps incomplete trailing
 * characters like `/` or `.` while the user is still typing so branch names can
 * be entered left-to-right without cursor backtracking.
 *
 * Used by both the WorktreeRunSection (Auto Run "Create New Worktree") and the
 * CreateWorktreeModal so the same input - e.g. "Cue Dashboard" - produces the
 * same sanitized branch ("Cue-Dashboard") regardless of entry point.
 */
// Built from string form so the source file doesn't carry raw control bytes.
// Matches ASCII control characters (U+0000-U+001F, U+007F) which git rejects in refs.
const GIT_REF_CONTROL_CHARS_RE = new RegExp('[\\u0000-\\u001f\\u007f]', 'g');

export interface SanitizeGitBranchNameOptions {
	allowIncomplete?: boolean;
}

export function sanitizeGitBranchName(
	input: string,
	options: SanitizeGitBranchNameOptions = {}
): string {
	if (!input) return '';
	const { allowIncomplete = false } = options;
	let s = input.normalize('NFKC');
	// Strip ASCII control chars first so they can't survive later substitutions.
	s = s.replace(GIT_REF_CONTROL_CHARS_RE, '');
	if (!allowIncomplete) {
		s = s.trim();
	}
	// Replace any whitespace run with a single hyphen
	s = s.replace(/\s+/g, '-');
	// Replace characters git forbids in ref names
	s = s.replace(/[~^:?*[\\]/g, '-');
	// `..` and `@{` are illegal sequences - flatten them
	s = s.replace(/\.\.+/g, '.');
	s = s.replace(/@\{/g, '-');
	// No consecutive slashes
	s = s.replace(/\/+/g, '/');
	// Collapse hyphen runs that the substitutions above may have produced
	s = s.replace(/-+/g, '-');
	// Refs cannot begin with `-`, `/`, or `.`
	s = s.replace(/^[-/.]+/, '');
	if (!allowIncomplete) {
		// Refs cannot end with `/`, `.`, or `.lock`. A trailing `-` is valid.
		s = s.replace(/\.lock$/i, '');
		s = s.replace(/[/.]+$/, '');
	}
	return s;
}

/**
 * Why a ref, branch name or revision that a caller handed in cannot go into
 * git's argv, or `null` when it can.
 *
 * `execFile` stops shell injection, not option injection. git reads an
 * argument that starts with `-` as an option, so a "revision" of
 * `--output=/tmp/x` makes `git show` write its output to that file, and a
 * "branch" of `-f` makes `git checkout` throw away local changes. `git branch`
 * and `git tag` refuse a name that starts with `-`, and no revision expression
 * starts with one (`HEAD~1`, `^main`, `@{-1}`, `:/fix`), so a real caller
 * loses nothing. A bare `-` (git's "previous branch") is refused too; `@{-1}`
 * names the same branch.
 *
 * Paths are different: a file can be named `-notes.txt`. Put a path after
 * `--` instead of passing it through this check.
 */
export function gitRefArgProblem(value: unknown, label = 'ref'): string | null {
	if (typeof value !== 'string' || value.length === 0) {
		return `Invalid ${label}: expected a non-empty string`;
	}
	if (value.startsWith('-')) {
		return `Invalid ${label}: ${value} (it starts with "-", so git would read it as an option)`;
	}
	return null;
}

/**
 * Uncommitted-change totals for one repo, as the renderer's git status polling
 * reports them. Line-level counts are only collected for the active agent, so
 * `additions`/`deletions`/`modified` are all 0 for every other agent even when
 * `fileCount` is not - anything rendering these must fall back to the count.
 */
export interface GitChangeTotals {
	/** Number of changed files in the working tree. */
	fileCount: number;
	/** Added lines (0 when line-level detail was not collected). */
	additions: number;
	/** Removed lines (0 when line-level detail was not collected). */
	deletions: number;
	/** Modified files (0 when line-level detail was not collected). */
	modified: number;
}

/**
 * One-line readout of a working tree's uncommitted changes, for tooltips and
 * command-palette subtext.
 *
 * @param totals - Change totals from git status polling
 * @returns e.g. `+206 −37 ~5 in 5 files`, `5 files changed`, or `No uncommitted changes`
 */
export function formatGitChangeSummary(totals: GitChangeTotals): string {
	const { fileCount, additions, deletions, modified } = totals;
	if (fileCount <= 0) return 'No uncommitted changes';

	const files = `${formatCount(fileCount)} file${fileCount === 1 ? '' : 's'}`;
	const parts: string[] = [];
	if (additions > 0) parts.push(`+${formatCount(additions)}`);
	if (deletions > 0) parts.push(`−${formatCount(deletions)}`);
	if (modified > 0) parts.push(`~${formatCount(modified)}`);

	// No line-level detail (a non-active agent, or untracked files only).
	if (parts.length === 0) return `${files} changed`;
	return `${parts.join(' ')} in ${files}`;
}

/**
 * Common image file extensions for git file handling and image preview classification
 */
const GIT_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'avif', 'svg', 'ico'];

/**
 * Check if a file path is an image based on extension
 *
 * @param filePath - File path to check
 * @returns True if the file is an image
 */
export function isImageFile(filePath: string): boolean {
	const ext = filePath.split('.').pop()?.toLowerCase() || '';
	return GIT_IMAGE_EXTENSIONS.includes(ext);
}

/**
 * Get MIME type for an image extension.
 *
 * The mapping has to be exact, not `image/${ext}`: `image/jpg` and `image/ico`
 * are not real MIME types, and Electron's `nativeImage.createFromDataURL()`
 * matches the declared type literally, so a JPEG labeled `image/jpg` decodes to
 * an empty image and cannot be copied to the clipboard.
 *
 * @param ext - File extension, with or without a leading dot
 * @returns MIME type string
 */
export function getImageMimeType(ext: string): string {
	const normalized = ext.replace(/^\./, '').toLowerCase();
	if (normalized === 'svg') return 'image/svg+xml';
	if (normalized === 'jpg' || normalized === 'jpeg') return 'image/jpeg';
	if (normalized === 'ico') return 'image/x-icon';
	return `image/${normalized}`;
}
