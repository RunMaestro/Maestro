/**
 * Remote File System utilities for SSH remote execution.
 *
 * Provides functions to perform file system operations on remote hosts via SSH.
 * These utilities enable File Explorer, Auto Run, and other features to work
 * when a session is running on a remote host.
 *
 * All functions accept a SshRemoteConfig and execute the corresponding
 * Unix commands (ls, cat, stat, du) via SSH, parsing their output.
 */

import { spawn, type ChildProcess } from 'child_process';
import { createHash, randomBytes, randomUUID } from 'crypto';
import * as fsPromises from 'fs/promises';
import { isUtf8 } from 'node:buffer';
import { posix } from 'node:path';
import * as path from 'path';
import { SshRemoteConfig } from '../../shared/types';
import { normalizeRootRelativePath } from '../../shared/pathContainment';
import { STATION_FILE_TRANSFER_TIMEOUT_MS } from '../../shared/stationChatAttachments';
import { isWindows } from '../../shared/platformDetection';
import { execFileNoThrow, ExecResult } from './execFile';
import { shellEscape, shellEscapeRemotePath } from './shell-escape';
import { sshRemoteManager } from '../ssh-remote-manager';
import { logger } from './logger';
import { resolveSshPath } from './cliDetection';
import { describeSshUnreachable, isSshConnectionFailure } from '../../shared/sshConnection';
import {
	DEFAULT_SSH_CONTROL_PERSIST,
	resolveSshControlPath,
	withSshControlPool,
} from '../../shared/sshControlPool';
import { noteSshExit } from '../ssh-reachability';
import { runInSshHostSlot } from './ssh-host-limiter';
import { stopProcess } from '../../shared/maestro-lib/control/termination';

/**
 * File or directory entry returned from readDir operations.
 */
export interface RemoteDirEntry {
	/** File or directory name */
	name: string;
	/** Whether this entry is a directory */
	isDirectory: boolean;
	/** Whether this entry is a symbolic link */
	isSymlink: boolean;
	/**
	 * Resolved target kind for symbolic links, populated directly by
	 * `readDirRemote` in its single SSH round trip so callers do not need a
	 * follow-up `statRemote` per symlink.
	 */
	symlinkTarget?: 'directory' | 'file' | 'broken';
}

/**
 * File stat information returned from stat operations.
 */
export interface RemoteStatResult {
	/** File size in bytes */
	size: number;
	/** Whether this is a directory */
	isDirectory: boolean;
	/** Modification time as Unix timestamp (milliseconds) */
	mtime: number;
}

/** Metadata for the path itself, without following its final symbolic link. */
export interface RemoteLstatResult extends RemoteStatResult {
	type: 'file' | 'directory' | 'symlink' | 'other';
	/** Full POSIX mode, including file type and permission bits. */
	mode: number;
}

/**
 * Result wrapper for remote fs operations.
 * Includes success/failure status and optional error message.
 */
export interface RemoteFsResult<T> {
	/** Whether the operation succeeded */
	success: boolean;
	/** The result data (if success is true) */
	data?: T;
	/** Error message (if success is false) */
	error?: string;
	/** An exclusive create refused an existing path, including a dangling link. */
	code?: 'EEXIST';
	/** A bounded read rejected content exceeding its byte budget or invalid UTF-8. */
	errorCode?: 'too-large' | 'invalid-encoding' | 'identity-unavailable' | 'identity-mismatch';
	/** Descriptor ownership, independent of whether its content was readable. */
	observedIdentity?: RemotePathIdentity;
	/** The pinned descriptor changed size or timestamps while its bytes were read. */
	contentChanged?: boolean;
}

/**
 * Dependencies that can be injected for testing.
 */
export interface RemoteFsDeps {
	/**
	 * Function to execute SSH commands. An optional `input` is written to the
	 * remote command's stdin (forwarded by ssh), letting large payloads bypass
	 * the OS argv length limit (ARG_MAX) that inline command strings hit.
	 */
	execSsh: (
		command: string,
		args: string[],
		input?: string,
		timeoutMs?: number
	) => Promise<ExecResult>;
	/** Function to build SSH args from config */
	buildSshArgs: (config: SshRemoteConfig) => string[];
}

/**
 * Default dependencies using real implementations.
 */
const defaultDeps: RemoteFsDeps = {
	execSsh: (
		command: string,
		args: string[],
		input?: string,
		timeoutMs = SSH_COMMAND_TIMEOUT_MS
	): Promise<ExecResult> => {
		return execFileNoThrow(command, args, undefined, { timeout: timeoutMs, input });
	},
	buildSshArgs: (config: SshRemoteConfig): string[] => {
		return sshRemoteManager.buildSshArgs(config);
	},
};

/**
 * Patterns indicating transient SSH errors that should be retried.
 * These are network/connection issues that may resolve on retry.
 */
const RECOVERABLE_SSH_ERRORS = [
	/connection closed/i,
	/connection reset/i,
	/broken pipe/i,
	/network is unreachable/i,
	/connection timed out/i,
	/client_loop:\s*send disconnect/i,
	/packet corrupt/i,
	/protocol error/i,
	/ssh_exchange_identification/i,
	/connection unexpectedly closed/i,
	/kex_exchange_identification/i,
	/read: Connection reset by peer/i,
	/banner exchange/i, // SSH handshake failed - often due to stale ControlMaster sockets
	/socket is not connected/i, // Connection dropped before handshake
	/ETIMEDOUT/i, // Command timed out - SSH connection may be stale
];

/**
 * Check if an SSH error is recoverable (transient network issue).
 */
function isRecoverableSshError(stderr: string): boolean {
	return RECOVERABLE_SSH_ERRORS.some((pattern) => pattern.test(stderr));
}

/**
 * Default retry configuration for SSH operations.
 */
const DEFAULT_RETRY_CONFIG = {
	maxRetries: 3,
	baseDelayMs: 500,
	maxDelayMs: 5000,
};

/**
 * Timeout for individual SSH commands in milliseconds.
 * Prevents hung SSH connections (e.g., stale ControlMaster sockets)
 * from blocking the file tree load indefinitely.
 */
const SSH_COMMAND_TIMEOUT_MS = 30000;

/** `ExecResult.exitCode` when Node killed a command for printing too much. */
const MAX_BUFFER_EXIT_CODE = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

/**
 * Sleep for a specified duration with jitter.
 */
function sleep(ms: number): Promise<void> {
	// Add 0-20% jitter to prevent thundering herd
	const jitter = ms * (Math.random() * 0.2);
	return new Promise((resolve) => setTimeout(resolve, ms + jitter));
}

/**
 * Calculate exponential backoff delay.
 */
function getBackoffDelay(attempt: number, baseDelay: number, maxDelay: number): number {
	const delay = baseDelay * Math.pow(2, attempt);
	return Math.min(delay, maxDelay);
}

/**
 * When ssh itself failed (exit 255: host down, tunnel dead, auth refused),
 * replace its raw stderr with one message that says so and names the remote.
 * Every remote file operation reports `stderr` as its error, so without this a
 * save to an unreachable host failed with `Connection closed by UNKNOWN port
 * 65535` or, after a caller's own mapping, a misleading "Permission denied".
 */
function withConnectionFailureMessage(result: ExecResult, config: SshRemoteConfig): ExecResult {
	noteSshExit(config, result.exitCode);
	if (!isSshConnectionFailure(result.exitCode)) return result;
	return { ...result, stderr: describeSshUnreachable(config, result.stderr) };
}

/**
 * Splice OpenSSH ControlMaster options before the destination argument when a
 * POSIX control socket is available and `sshArgs` came from the real
 * `buildSshConnectionArgs` builder (starts with `-T`).
 */
function withControlMasterArgs(sshArgs: string[], controlPath: string | undefined): string[] {
	if (!controlPath || sshArgs.length === 0 || sshArgs[0] !== '-T') return sshArgs;
	const insertAt = sshArgs.length - 1;
	return [
		...sshArgs.slice(0, insertAt),
		'-o',
		'ControlMaster=auto',
		'-o',
		`ControlPath=${controlPath}`,
		'-o',
		`ControlPersist=${DEFAULT_SSH_CONTROL_PERSIST}`,
		sshArgs[insertAt],
	];
}

/**
 * Short-lived cache for remote `.gitignore` reads keyed by `(remoteId, filePath)`.
 * Tree loads and directory-size queries frequently read the same `.gitignore`
 * back-to-back within a single refresh cycle.
 */
const REMOTE_GITIGNORE_CACHE_TTL_MS = 10_000;
const remoteGitignoreCache = new Map<
	string,
	{ expiresAt: number; promise: Promise<RemoteFsResult<string>> }
>();

function isGitignorePath(filePath: string): boolean {
	return filePath === '.gitignore' || filePath.endsWith('/.gitignore');
}

function invalidateGitignoreCache(sshRemoteId: string, targetPath?: string): void {
	if (!targetPath) {
		const prefix = `${sshRemoteId}\0`;
		for (const key of remoteGitignoreCache.keys()) {
			if (key.startsWith(prefix)) remoteGitignoreCache.delete(key);
		}
		return;
	}
	if (isGitignorePath(targetPath)) {
		remoteGitignoreCache.delete(`${sshRemoteId}\0${targetPath}`);
	} else {
		// Renaming/deleting a parent folder could invalidate a nested `.gitignore`.
		const dirPrefix = `${sshRemoteId}\0${targetPath.replace(/\/+$/, '')}/`;
		for (const key of remoteGitignoreCache.keys()) {
			if (key.startsWith(dirPrefix)) remoteGitignoreCache.delete(key);
		}
	}
}

/** Test-only: clear the remote `.gitignore` TTL cache. */
export function __resetGitignoreCacheForTest(): void {
	remoteGitignoreCache.clear();
}

/**
 * Execute a command on a remote host via SSH with automatic retry for transient errors.
 *
 * Implements exponential backoff with jitter for recoverable SSH errors like
 * connection closed, connection reset, broken pipe, etc.
 *
 * @param config SSH remote configuration
 * @param remoteCommand The shell command to execute on the remote
 * @param deps Optional dependencies for testing
 * @param input Optional stdin for the remote command
 * @returns ExecResult with stdout, stderr, and exitCode
 */
async function execRemoteCommand(
	config: SshRemoteConfig,
	remoteCommand: string,
	deps: RemoteFsDeps = defaultDeps,
	input?: string,
	/**
	 * `retry: false` for a command that must not run twice: after a dropped
	 * connection the first run may still be going on the remote.
	 * `retryOnStale: true` opts in to one-shot stale ControlMaster socket replay
	 * for idempotent read-only operations only (defaults to `false`).
	 * `keepPartialOutput: true` returns a timed-out attempt as it is instead of
	 * retrying, for a caller that can use the output so far and resume after it.
	 */
	{
		retry = true,
		retryOnStale = false,
		keepPartialOutput = false,
		timeoutMs,
	}: {
		retry?: boolean;
		retryOnStale?: boolean;
		keepPartialOutput?: boolean;
		timeoutMs?: number;
	} = {}
): Promise<ExecResult> {
	const { baseDelayMs, maxDelayMs } = DEFAULT_RETRY_CONFIG;
	// A lost write acknowledgement leaves ownership uncertain. Replaying a
	// mutation could overwrite newer work or turn our own create into EEXIST.
	const maxRetries = retry ? DEFAULT_RETRY_CONFIG.maxRetries : 0;
	let lastResult: ExecResult | null = null;

	// Resolve SSH binary path (critical for Windows where spawn() doesn't search PATH)
	const sshPath = await resolveSshPath();

	const runOnce = (controlPath: string | undefined): Promise<ExecResult> => {
		const sshArgs = withControlMasterArgs(deps.buildSshArgs(config), controlPath);
		sshArgs.push(remoteCommand);
		return timeoutMs === undefined
			? deps.execSsh(sshPath, sshArgs, input)
			: deps.execSsh(sshPath, sshArgs, input, timeoutMs);
	};

	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		// One slot per attempt, so the backoff below does not hold one.
		const result = await runInSshHostSlot(config, () =>
			deps === defaultDeps
				? withSshControlPool(config, runOnce, { retryOnStale: retry && retryOnStale })
				: runOnce(undefined)
		);
		lastResult = result;

		// Success - return immediately
		if (result.exitCode === 0) {
			noteSshExit(config, 0);
			return result;
		}

		// The output is too big and will be again. Returned before the pattern
		// match below, which would otherwise search file contents.
		if (result.exitCode === MAX_BUFFER_EXIT_CODE) return result;

		if (keepPartialOutput && result.timedOut) {
			// Output proves the host answered, so only silence counts against it.
			return result.stdout ? result : withConnectionFailureMessage(result, config);
		}

		// Check if this is a recoverable error
		const combinedOutput = `${result.stderr} ${result.stdout}`;
		const isNodeTimeout = result.exitCode === 'ETIMEDOUT';
		if ((isRecoverableSshError(combinedOutput) || isNodeTimeout) && attempt < maxRetries) {
			const delay = getBackoffDelay(attempt, baseDelayMs, maxDelayMs);
			logger.debug(
				`[remote-fs] SSH transient error (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${delay}ms: ${result.stderr.slice(0, 100)}`
			);
			await sleep(delay);
			continue;
		}

		// Non-recoverable error or max retries reached - return the result
		return withConnectionFailureMessage(result, config);
	}

	// Should never reach here, but return last result as fallback
	return withConnectionFailureMessage(lastResult!, config);
}

/**
 * Read directory contents from a remote host via SSH.
 *
 * Executes `ls -la` on the remote and parses the output to extract
 * file names, types (directory, file, symlink), and other metadata.
 *
 * @param dirPath Path to the directory on the remote host
 * @param sshRemote SSH remote configuration
 * @param deps Optional dependencies for testing
 * @returns Array of directory entries
 *
 * @example
 * const entries = await readDirRemote('/home/user/project', sshConfig);
 * // => [{ name: 'src', isDirectory: true, isSymlink: false }, ...]
 */
export async function readDirRemote(
	dirPath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<RemoteDirEntry[]>> {
	// Use ls with specific options:
	// -1: One entry per line
	// -A: Show hidden files except . and ..
	// -F: Append indicator (/ for dirs, @ for symlinks, * for executables)
	// --color=never: Disable color codes in output
	// We avoid -l because parsing long format is complex and locale-dependent
	//
	// A second command identifies symlinks whose targets are directories so
	// that consumers can recurse into them.  The marker line __SYMDIR__
	// separates the two outputs.
	//
	// Implementation choices (both matter - each guards against a real failure
	// we hit in production):
	//
	// 1. `find -mindepth 1 -maxdepth 1 -type l` rather than shell globs,
	//    because zsh (default shell on modern macOS) errors on unmatched
	//    globs (NOMATCH), which would fail the whole SSH command for any
	//    directory missing dotfiles. `find` has no such failure mode.
	//
	// 2. `-exec test -d {} \; -exec basename {} \;` rather than a
	//    `| while read` pipeline, because the while loop's exit status is
	//    the exit status of its last body command. If `find` returns any
	//    symlink whose target is NOT a directory (e.g. a symlink to a file),
	//    `test -d` fails for that iteration and the pipeline leaks exit 1,
	//    which `readDirRemote`'s caller would then report as a failure even
	//    though `ls` succeeded. `find -exec` always reports success when
	//    find itself completed, regardless of -exec outcomes.
	//
	// Both `-mindepth`/`-maxdepth` and the POSIX `-exec … {} \;` form are
	// supported by GNU and BSD (macOS) find.
	const escapedPath = shellEscapeRemotePath(dirPath);
	// Classify every symlink in one batched sh invocation (D = directory target,
	// F = regular-file target, B = broken/missing target). Using `-exec ... +`
	// avoids spawning a process per symlink and eliminates follow-up `statRemote`
	// SSH round trips in `fs:readDir`.
	const symlinkScan =
		`find ${escapedPath} -mindepth 1 -maxdepth 1 -type l ` +
		`-exec sh -c 'for p; do b=\${p##*/}; if [ -d "$p" ]; then printf "D %s\\n" "$b"; elif [ -f "$p" ]; then printf "F %s\\n" "$b"; elif [ ! -e "$p" ]; then printf "B %s\\n" "$b"; fi; done; exit 0' _ {} + 2>/dev/null`;
	const remoteCommand =
		`ls -1AF --color=never ${escapedPath} 2>/dev/null || echo "__LS_ERROR__"; ` +
		`echo "__SYMDIR__"; ` +
		symlinkScan;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0 && !result.stdout.includes('__LS_ERROR__')) {
		return {
			success: false,
			error: result.stderr || `ls failed with exit code ${result.exitCode}`,
		};
	}

	// Split output at the marker to separate ls output from symlink-target list.
	// Strip ONLY record terminators (\r/\n), never `.trim()`, so filenames with
	// leading or trailing spaces survive intact.
	const parts = result.stdout.split('__SYMDIR__');
	const hasSymdirSection = parts.length > 1;
	const lsOutput = parts[0].replace(/^[\r\n]+|[\r\n]+$/g, '');
	const symlinkDirNames = new Set<string>();
	const symlinkFileNames = new Set<string>();
	const symlinkBrokenNames = new Set<string>();
	for (const rawSymLine of (parts[1] || '').split('\n')) {
		const symLine = rawSymLine.replace(/\r$/, '');
		if (!symLine) continue;
		if (symLine.startsWith('D ')) {
			symlinkDirNames.add(symLine.slice(2));
		} else if (symLine.startsWith('F ')) {
			symlinkFileNames.add(symLine.slice(2));
		} else if (symLine.startsWith('B ')) {
			symlinkBrokenNames.add(symLine.slice(2));
		} else {
			// Legacy format: bare directory symlink name.
			symlinkDirNames.add(symLine);
		}
	}

	// Check for our error marker
	if (lsOutput === '__LS_ERROR__') {
		return {
			success: false,
			error: `Directory not found or not accessible: ${dirPath}`,
		};
	}

	const entries: RemoteDirEntry[] = [];
	const lines = lsOutput
		.split('\n')
		.map((l) => l.replace(/\r$/, ''))
		.filter(Boolean);

	for (const line of lines) {
		if (!line || line === '__LS_ERROR__') continue;

		let name = line;
		let isDirectory = false;
		let isSymlink = false;
		let symlinkTarget: RemoteDirEntry['symlinkTarget'];

		// Parse the indicator suffix from -F flag
		if (name.endsWith('/')) {
			name = name.slice(0, -1);
			isDirectory = true;
		} else if (name.endsWith('@')) {
			name = name.slice(0, -1);
			isSymlink = true;
			// Resolve symlink target kind directly from the batched scan.
			// Unmatched entries stay unclassified (symlinkTarget undefined) rather
			// than being assumed broken, so callers can fall back to statRemote.
			if (symlinkDirNames.has(name)) {
				isDirectory = true;
				if (hasSymdirSection) symlinkTarget = 'directory';
			} else if (symlinkFileNames.has(name)) {
				if (hasSymdirSection) symlinkTarget = 'file';
			} else if (symlinkBrokenNames.has(name)) {
				if (hasSymdirSection) symlinkTarget = 'broken';
			}
		} else if (name.endsWith('*')) {
			// Executable file - remove the indicator
			name = name.slice(0, -1);
		} else if (name.endsWith('|')) {
			// Named pipe - remove the indicator
			name = name.slice(0, -1);
		} else if (name.endsWith('=')) {
			// Socket - remove the indicator
			name = name.slice(0, -1);
		}

		// Skip empty names (shouldn't happen, but be safe)
		if (!name) continue;

		entries.push(
			symlinkTarget !== undefined
				? { name, isDirectory, isSymlink, symlinkTarget }
				: { name, isDirectory, isSymlink }
		);
	}

	return {
		success: true,
		data: entries,
	};
}

/** Byte-preserving names for native migrations; never follow directory links or hide errors. */
export async function readDirNamesRemote(
	dirPath: string,
	sshRemote: SshRemoteConfig,
	options: { recursive?: boolean } = {},
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<string[]>> {
	const script =
		`cd "$1" || exit 1; ` +
		`find . -mindepth 1 ${options.recursive ? '' : '-maxdepth 1 '}` +
		`-exec printf '%s\\0' {} +`;
	const result = await execRemoteCommand(
		sshRemote,
		`sh -c ${shellEscape(script)} sh ${shellEscapeRemotePath(dirPath)}`,
		deps
	);
	if (result.exitCode !== 0)
		return { success: false, error: result.stderr || `Cannot list remote directory: ${dirPath}` };
	if (result.stdout && !result.stdout.endsWith('\0'))
		return { success: false, error: `Incomplete remote directory listing: ${dirPath}` };
	const names = result.stdout ? result.stdout.slice(0, -1).split('\0') : [];
	if (names.some((name) => !name.startsWith('./')))
		return { success: false, error: `Invalid remote directory listing: ${dirPath}` };
	return { success: true, data: names.map((name) => name.slice(2)) };
}

/**
 * Directory entry with stat metadata. Returned by {@link listDirWithStatsRemote}.
 */
export interface RemoteDirEntryWithStats {
	/** File name (basename, no leading directory) */
	name: string;
	/** File size in bytes */
	size: number;
	/** Modification time as Unix timestamp (milliseconds) */
	mtime: number;
	/** True when entry is a regular file after following symlinks, when explicitly provided */
	isFile?: boolean;
}

/**
 * List files in a remote directory along with their size and mtime in a **single**
 * SSH call.
 *
 * Why this exists: firing `statRemote` per file via `Promise.all` opens one SSH
 * connection per file, which is rejected by sshd's `MaxStartups` limit (default
 * 10:30:100) once you go past ~30 concurrent files. This utility runs `stat` on
 * all files in the directory in one round-trip so large session directories
 * (hundreds of entries) list reliably.
 *
 * Only regular files are returned (directories and symlinks are skipped). The
 * optional `nameSuffix` filters by extension (e.g. `.jsonl`).
 */
export async function listDirWithStatsRemote(
	dirPath: string,
	sshRemote: SshRemoteConfig,
	options?: { nameSuffix?: string },
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<RemoteDirEntryWithStats[]>> {
	// Use the tilde-aware variant: `~/foo` becomes `"$HOME/foo"` so $HOME
	// actually expands inside the `cd`. shellEscape() single-quotes the
	// argument and prevents that expansion, which silently sent the stat
	// loop to the wrong directory and made every home-relative listing
	// return zero rows.
	const escapedPath = shellEscapeRemotePath(dirPath);
	// Build a glob pattern passed to the remote shell. If no suffix is given,
	// match every non-hidden file in the directory.
	const glob = options?.nameSuffix ? `*${options.nameSuffix}` : '*';

	// Portable bulk stat of regular files (following symlinks via `-f` and `stat -L`):
	// GNU (`stat --printf`) falls back to BSD (`stat -f`).
	// Output format: <size>|<mtime-seconds>|<name>\n
	// Using `|` as a separator - both UUID-style session names and common
	// filenames never contain it, and neither does whitespace in tab form.
	// The leading `cd` scopes `*.jsonl` expansion to the target dir so file
	// names come back as basenames rather than full paths. Checking `[ -f "$__f" ]`
	// excludes directories (such as a directory named `*.jsonl`) and broken symlinks.
	const remoteCommand =
		`cd ${escapedPath} 2>/dev/null || exit 0; ` +
		`if stat --version >/dev/null 2>&1; then ` +
		`for __f in ${glob} ; do [ -f "$__f" ] && printf '%s\\0' "$__f"; done | ` +
		`xargs -0 sh -c '[ $# -gt 0 ] && stat -L --printf="%s|%Y|%n\\n" -- "$@"' _ 2>/dev/null || true; ` +
		`else ` +
		`for __f in ${glob} ; do [ -f "$__f" ] && printf '%s\\0' "$__f"; done | ` +
		`xargs -0 sh -c '[ $# -gt 0 ] && stat -L -f "%z|%m|%N" -- "$@"' _ 2>/dev/null || true; ` +
		`fi`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return {
			success: false,
			error: result.stderr || `Failed to list directory with stats: ${dirPath}`,
		};
	}

	const entries: RemoteDirEntryWithStats[] = [];
	const lines = result.stdout.split('\n');
	for (const line of lines) {
		if (!line) continue;
		// Name may contain `|` in pathological cases; split on first two pipes only.
		const firstPipe = line.indexOf('|');
		const secondPipe = firstPipe >= 0 ? line.indexOf('|', firstPipe + 1) : -1;
		if (firstPipe < 0 || secondPipe < 0) continue;
		const size = parseInt(line.slice(0, firstPipe), 10);
		const mtimeSeconds = parseInt(line.slice(firstPipe + 1, secondPipe), 10);
		const name = line.slice(secondPipe + 1);
		if (!name || isNaN(size) || isNaN(mtimeSeconds)) continue;
		entries.push({ name, size, mtime: mtimeSeconds * 1000 });
	}

	return { success: true, data: entries };
}

/**
 * Bulk-stat a fixed file name within every immediate subdirectory of
 * `parentDir`, in a single SSH round-trip.
 *
 * Why this exists: agents like Copilot store sessions as
 * `parentDir/<sessionId>/events.jsonl`. Listing N sessions naively means
 * one stat (or `du`) call per session, which fans out past sshd's
 * `MaxStartups` once N grows. This collapses the fan-out to one
 * shell-glob `stat` invocation.
 *
 * Returned entries use the parent subdirectory name (the session id, in
 * Copilot's case) as `name`. Subdirectories that lack the file are silently
 * omitted - the caller decides how to treat them.
 */
export async function bulkStatFileInSubdirsRemote(
	parentDir: string,
	fileName: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<RemoteDirEntryWithStats[]>> {
	// `fileName` is interpolated raw into a shell glob; reject any
	// metacharacters so a malicious caller can't inject extra commands.
	if (/[^\w.-]/.test(fileName)) {
		return { success: false, error: `Refusing unsafe fileName: ${fileName}` };
	}
	// Tilde-aware: `~/foo` becomes `"$HOME/foo"` so the `cd` actually lands
	// in the user's home directory on the remote. Plain shellEscape() would
	// single-quote the path and the tilde would never expand.
	const escapedParent = shellEscapeRemotePath(parentDir);
	// Output one line per matching file: `<size>|<mtime-seconds>|<subdir>/<fileName>`.
	// Same GNU-then-BSD probe used by `listDirWithStatsRemote`. The leading
	// `cd` scopes the glob so file names come back as relative paths.
	const remoteCommand =
		`cd ${escapedParent} 2>/dev/null || exit 0; ` +
		`if stat --version >/dev/null 2>&1; then ` +
		`stat --printf='%s|%Y|%n\\n' */${fileName} 2>/dev/null || true; ` +
		`else ` +
		`stat -f '%z|%m|%N' */${fileName} 2>/dev/null || true; ` +
		`fi`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return {
			success: false,
			error: result.stderr || `Failed to bulk-stat ${fileName} under: ${parentDir}`,
		};
	}

	const entries: RemoteDirEntryWithStats[] = [];
	const lines = result.stdout.split('\n');
	const suffix = `/${fileName}`;
	for (const line of lines) {
		if (!line) continue;
		const firstPipe = line.indexOf('|');
		const secondPipe = firstPipe >= 0 ? line.indexOf('|', firstPipe + 1) : -1;
		if (firstPipe < 0 || secondPipe < 0) continue;
		const size = parseInt(line.slice(0, firstPipe), 10);
		const mtimeSeconds = parseInt(line.slice(firstPipe + 1, secondPipe), 10);
		const fullName = line.slice(secondPipe + 1);
		if (!fullName || isNaN(size) || isNaN(mtimeSeconds)) continue;
		// Strip the trailing `/<fileName>` to recover the subdirectory name.
		if (!fullName.endsWith(suffix)) continue;
		const name = fullName.slice(0, -suffix.length);
		if (!name) continue;
		entries.push({ name, size, mtime: mtimeSeconds * 1000 });
	}

	return { success: true, data: entries };
}

/** Physical identity observed on the executing remote; never an endpoint identity. */
export interface RemotePathIdentity {
	canonicalPath: string;
	device: string;
	inode: string;
	kind: 'file' | 'directory';
}

/** Private launch receipt: path metadata only, never credentials or native content. */
export interface RemoteGrokLaunchIdentity {
	launchCwd: RemotePathIdentity;
	processCwd: RemotePathIdentity;
	cwd: RemotePathIdentity;
	account: RemotePathIdentity;
	inherited: { HOME: string | null; GROK_HOME: string | null };
	effective: { HOME: string | null; GROK_HOME: string | null };
}

// Python's descriptor APIs work on macOS and Linux without relying on /proc or
// platform-specific stat flags. Hosts without Python 3 cannot supply this proof.
// Isolated/no-site/no-bytecode mode avoids user modules and import cache writes.
const REMOTE_IDENTITY_SCRIPT = `import os, sys, stat, json, base64, signal, errno
signal.alarm(25)
class Changed(Exception): pass
def identity(p):
 c = os.path.realpath(p)
 s = os.stat(p)
 t = os.stat(c)
 if (s.st_dev, s.st_ino) != (t.st_dev, t.st_ino) or os.path.realpath(p) != c: raise Changed()
 kind = 'directory' if stat.S_ISDIR(s.st_mode) else 'file' if stat.S_ISREG(s.st_mode) else None
 if kind is None: raise ValueError('Not a regular file or directory')
 return dict(canonicalPath=c, device=str(s.st_dev), inode=str(s.st_ino), kind=kind)
def check(p, expected):
 if identity(p) != expected: raise Changed()
def grok_launch(options):
 # Match the pinned headless startup: shell cd, literal exports, native
 # apply_cwd, then headless canonicalize(--cwd) without another chdir.
 inherited = {key: os.environ.get(key) for key in ('HOME', 'GROK_HOME')}
 launch = identity('.')
 effective = dict(inherited, **options['env'])
 native_cwd = options.get('nativeCwd')
 process_path = os.path.join(launch['canonicalPath'], native_cwd) if native_cwd is not None else launch['canonicalPath']
 if native_cwd is not None: os.chdir(native_cwd)
 process_cwd = identity('.')
 cwd = identity(native_cwd if native_cwd is not None else '.')
 root = effective['GROK_HOME']
 home_identity = None
 if not root:
  home = effective['HOME']
  if not home:
   import pwd
   try: home = pwd.getpwuid(os.getuid()).pw_dir
   except KeyError: raise ValueError('Remote home unavailable')
  # Native xai-dirs canonicalizes HOME, then appends .grok; empty passwd
  # home is a relative fallback. Never expand a literal tilde in env/args.
  home_identity = identity(home) if home else None
  root = os.path.join(home_identity['canonicalPath'] if home_identity else '.', '.grok')
 account = identity(root)
 if any(item['kind'] != 'directory' for item in (launch, process_cwd, cwd, account)):
  raise ValueError('Remote launch path is not a directory')
 check('.', process_cwd)
 check(process_path, process_cwd)
 check(native_cwd if native_cwd is not None else '.', cwd)
 check(root, account)
 if home_identity: check(home, home_identity)
 print(json.dumps(dict(launchCwd=launch, processCwd=process_cwd, cwd=cwd,
  account=account, inherited=inherited, effective=effective), ensure_ascii=True))
try:
 p = sys.argv[1]
 if len(sys.argv) == 3 and p == '--grok-launch':
  grok_launch(json.loads(sys.argv[2]))
 elif len(sys.argv) == 2:
  print(json.dumps(identity(p), ensure_ascii=True))
 else:
  limit = int(sys.argv[2])
  expected = json.loads(sys.argv[3])
  paths = [(sys.argv[i], json.loads(sys.argv[i+1])) for i in range(4, len(sys.argv), 2)]
  check(p, expected)
  if not hasattr(os, 'O_NOFOLLOW'): raise ValueError('Descriptor identity unavailable')
  fd = os.open(expected['canonicalPath'], os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
  try:
   s = os.fstat(fd)
   if not stat.S_ISREG(s.st_mode) or str(s.st_dev) != expected['device'] or str(s.st_ino) != expected['inode']: raise Changed()
   check(p, expected)
   for path, observed in paths: check(path, observed)
   chunks, remaining = [], limit + 1
   if s.st_size <= limit:
    while remaining:
     chunk = os.read(fd, min(65536, remaining))
     if not chunk: break
     chunks.append(chunk)
     remaining -= len(chunk)
   check(p, expected)
   for path, observed in paths: check(path, observed)
   observed = dict(canonicalPath=os.path.realpath(p), device=str(s.st_dev), inode=str(s.st_ino), kind='file')
   after = os.fstat(fd)
   changed = (s.st_size, s.st_mtime_ns, s.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns)
   print(json.dumps(dict(identity=observed, contentChanged=changed), ensure_ascii=True), flush=True)
   if s.st_size > limit or after.st_size > limit or remaining == 0: sys.exit(72)
   sys.stdout.buffer.write(base64.b64encode(b''.join(chunks) + b'\\n0'))
  finally: os.close(fd)
except Changed:
 sys.stderr.write('Remote source identity changed')
 sys.exit(71)
except OSError as exc:
 sys.stderr.write('Remote path identity unavailable: ' + str(exc))
 sys.exit(70 if exc.errno in (errno.ENOENT, errno.ENOTDIR, errno.EACCES, errno.EPERM, errno.ELOOP, errno.ENOSYS, errno.ENOTSUP) else 73)
except ValueError as exc:
 sys.stderr.write('Remote path identity unavailable: ' + str(exc))
 sys.exit(70)
`;

function isRemotePathIdentity(value: unknown): value is RemotePathIdentity {
	if (!value || typeof value !== 'object' || Object.keys(value).length !== 4) return false;
	const v = value as RemotePathIdentity;
	return (
		typeof v.canonicalPath === 'string' &&
		v.canonicalPath.length <= 16384 &&
		v.canonicalPath.startsWith('/') &&
		!/[\x00-\x1f\x7f]/.test(v.canonicalPath) &&
		posix.normalize(v.canonicalPath) === v.canonicalPath &&
		typeof v.device === 'string' &&
		/^(0|[1-9][0-9]{0,19})$/.test(v.device) &&
		typeof v.inode === 'string' &&
		/^[1-9][0-9]{0,19}$/.test(v.inode) &&
		(v.kind === 'file' || v.kind === 'directory')
	);
}

/** Observe physical targets with the same admission, timeout and retry bounds as other reads. */
export function observePathRemote(
	filePath: string,
	sshRemote: SshRemoteConfig,
	deps?: RemoteFsDeps
): Promise<RemoteFsResult<RemotePathIdentity>>;
export function observePathRemote(
	filePath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps | undefined,
	grokLaunch: { env: NodeJS.ProcessEnv; nativeCwd?: string }
): Promise<RemoteFsResult<RemoteGrokLaunchIdentity>>;
export async function observePathRemote(
	filePath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps,
	grokLaunch?: { env: NodeJS.ProcessEnv; nativeCwd?: string }
): Promise<RemoteFsResult<RemotePathIdentity | RemoteGrokLaunchIdentity>> {
	if (
		typeof filePath !== 'string' ||
		!filePath ||
		filePath.length > 16384 ||
		/[\x00-\x1f\x7f]/.test(filePath)
	) {
		return { success: false, errorCode: 'identity-unavailable', error: 'Invalid remote path' };
	}
	let command = `python3 -I -S -B -c ${shellEscape(REMOTE_IDENTITY_SCRIPT)} ${shellEscapeRemotePath(filePath)}`;
	if (grokLaunch) {
		// Only these two keys affect native account selection. Do not transmit or
		// echo the rest of the launch environment (which can contain credentials).
		const env = Object.fromEntries(
			['HOME', 'GROK_HOME']
				.filter((key) => grokLaunch.env[key] !== undefined)
				.map((key) => [key, grokLaunch.env[key]])
		);
		if (
			[...Object.values(env), grokLaunch.nativeCwd].some(
				(value) =>
					value !== undefined &&
					(typeof value !== 'string' || value.length > 16384 || /[\x00-\x1f\x7f]/.test(value))
			)
		) {
			return { success: false, errorCode: 'identity-unavailable', error: 'Invalid launch path' };
		}
		const options = JSON.stringify({ env, nativeCwd: grokLaunch.nativeCwd });
		// Match the spawn wrapper's bash and cd BEFORE literal exports. No local
		// home expansion, shell evaluation of env values, or provider execution.
		const script = `cd ${shellEscapeRemotePath(filePath)} || exit 70; exec python3 -I -S -B -c ${shellEscape(REMOTE_IDENTITY_SCRIPT)} --grok-launch ${shellEscape(options)}`;
		command = `/bin/bash --norc --noprofile -c ${shellEscape(script)}`;
	}
	const result = await execRemoteCommand(sshRemote, command, deps, undefined, {
		retryOnStale: true,
	});
	if (result.exitCode === 0 && result.stdout.length <= 100000) {
		try {
			const observed: unknown = JSON.parse(result.stdout);
			if (!grokLaunch && isRemotePathIdentity(observed)) return { success: true, data: observed };
			if (grokLaunch && observed && typeof observed === 'object') {
				const launch = observed as RemoteGrokLaunchIdentity;
				if (
					Object.keys(launch).length === 6 &&
					[launch.launchCwd, launch.processCwd, launch.cwd, launch.account].every(
						(value) => isRemotePathIdentity(value) && value.kind === 'directory'
					) &&
					[launch.inherited, launch.effective].every(
						(env) =>
							env &&
							typeof env === 'object' &&
							Object.keys(env).length === 2 &&
							(['HOME', 'GROK_HOME'] as const).every((key) => {
								const value = env[key];
								return (
									value === null ||
									(typeof value === 'string' &&
										value.length <= 16384 &&
										!/[\x00-\x1f\x7f]/.test(value))
								);
							})
					)
				)
					return { success: true, data: launch };
			}
		} catch {
			/* An unsupported/malformed observer cannot establish ownership. */
		}
	}
	return {
		success: false,
		errorCode:
			result.exitCode === 71
				? 'identity-mismatch'
				: result.exitCode === 0 || result.exitCode === 70 || result.exitCode === 127
					? 'identity-unavailable'
					: undefined,
		error: result.stderr || 'Remote path identity unavailable',
	};
}

/**
 * Read file contents from a remote host via SSH.
 *
 * Executes `cat` on the remote, or a bounded `head` when maxBytes is supplied.
 * A bounded read transports original bytes as base64 and rejects overflow or
 * invalid UTF-8 rather than returning a truncated or lossy success.
 *
 * @param filePath Path to the file on the remote host
 * @param sshRemote SSH remote configuration
 * @param deps Optional dependencies for testing
 * @param options Optional positive byte budget, below 100 MiB
 * @returns File contents as a string
 *
 * @example
 * const content = await readFileRemote('/home/user/project/README.md', sshConfig);
 * // => '# My Project\n...'
 */
/**
 * Read the first line of a remote file, bounded to at most `maxBytes` bytes.
 *
 * Unlike `readFileRemote({ maxBytes })` (which rejects the entire file if its
 * total size exceeds `maxBytes`), this succeeds on arbitrarily large files and
 * returns only the first line (up to `maxBytes` bytes). Used for metadata header
 * inspection on legacy transcripts (e.g., Codex rollouts >64 KiB).
 */
export async function readFileFirstLineRemote(
	filePath: string,
	sshRemote: SshRemoteConfig,
	maxBytes = 64 * 1024,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<string>> {
	if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes >= 100 * 1024 * 1024) {
		throw new RangeError('Remote read maxBytes must be a positive integer below 100 MiB');
	}
	const escapedPath = shellEscapeRemotePath(filePath);
	const remoteCommand =
		`[ -f ${escapedPath} ] && [ -r ${escapedPath} ] && ` +
		`dd if=${escapedPath} bs=${maxBytes} count=1 2>/dev/null | head -n 1`;
	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});
	if (result.exitCode !== 0) {
		return {
			success: false,
			error: result.stderr?.trim() || `Failed to read header of: ${filePath}`,
		};
	}
	const raw = result.stdout;
	const nl = raw.indexOf('\n');
	const firstLine = (nl >= 0 ? raw.slice(0, nl) : raw).replace(/\r$/, '');
	return { success: true, data: firstLine };
}

export async function readFileRemote(
	filePath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps,
	options?: {
		maxBytes?: number;
		expectedIdentity?: RemotePathIdentity;
		expectedPaths?: Array<{ path: string; identity: RemotePathIdentity }>;
	}
): Promise<RemoteFsResult<string>> {
	// Cache plain `.gitignore` reads per (sshRemoteId, filePath) for 10s so
	// concurrent file-tree + directory-size refreshes share one SSH round trip.
	if (!options && deps === defaultDeps && isGitignorePath(filePath)) {
		const cacheKey = `${sshRemote.id}\0${filePath}`;
		const now = Date.now();
		const cached = remoteGitignoreCache.get(cacheKey);
		if (cached && cached.expiresAt > now) {
			return cached.promise;
		}
		const promise = readFileRemoteUncached(filePath, sshRemote, deps, options).then((res) => {
			// Do not cache transient SSH/transport failures; keep successes and "File not found".
			if (!res.success && !res.error?.startsWith('File not found:')) {
				remoteGitignoreCache.delete(cacheKey);
			}
			return res;
		});
		remoteGitignoreCache.set(cacheKey, {
			expiresAt: now + REMOTE_GITIGNORE_CACHE_TTL_MS,
			promise,
		});
		// Opportunistic expiry prune so long sessions stay bounded.
		if (remoteGitignoreCache.size > 64) {
			for (const [k, entry] of remoteGitignoreCache) {
				if (entry.expiresAt <= now) remoteGitignoreCache.delete(k);
			}
		}
		return promise;
	}
	return readFileRemoteUncached(filePath, sshRemote, deps, options);
}

async function readFileRemoteUncached(
	filePath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps,
	options?: {
		maxBytes?: number;
		expectedIdentity?: RemotePathIdentity;
		expectedPaths?: Array<{ path: string; identity: RemotePathIdentity }>;
	}
): Promise<RemoteFsResult<string>> {
	const maxBytes = options?.maxBytes;
	// Raw byte budgets are below execFileNoThrow's 100 MiB cap. Base64 expansion
	// can hit that transport cap sooner; max-buffer failures also reject the read.
	if (
		maxBytes !== undefined &&
		(!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes >= 100 * 1024 * 1024)
	) {
		throw new RangeError('Remote read maxBytes must be a positive integer below 100 MiB');
	}
	const expected = options?.expectedIdentity;
	const expectedPaths = options?.expectedPaths ?? [];
	if (options?.expectedIdentity !== undefined || options?.expectedPaths !== undefined) {
		if (
			maxBytes === undefined ||
			!isRemotePathIdentity(expected) ||
			expected.kind !== 'file' ||
			!Array.isArray(expectedPaths) ||
			expectedPaths.length > 16 ||
			typeof filePath !== 'string' ||
			!filePath ||
			filePath.length > 16384 ||
			/[\x00-\x1f\x7f]/.test(filePath) ||
			expectedPaths.some(
				(entry) =>
					!entry ||
					!isRemotePathIdentity(entry.identity) ||
					typeof entry.path !== 'string' ||
					!entry.path ||
					entry.path.length > 16384 ||
					/[\x00-\x1f\x7f]/.test(entry.path)
			)
		) {
			return {
				success: false,
				errorCode: 'identity-unavailable',
				error: 'Invalid remote read identity',
			};
		}
	}
	const escapedPath = shellEscapeRemotePath(filePath);
	// The remote byte ceiling also holds when a file grows after the caller's stat.
	// Redirection keeps leading dashes out of head's option parsing. The regular
	// file check avoids waiting on a provider path replaced with a pipe/device.
	// Base64 preserves bytes across the text-only exec transport. Encode head's
	// exit status after a newline too: a plain pipeline would hide read failures
	// behind a successful base64 exit. The trailer adds at most four bytes.
	const remoteCommand = expected
		? `python3 -I -S -B -c ${shellEscape(REMOTE_IDENTITY_SCRIPT)} ${escapedPath} ${maxBytes} ${shellEscape(JSON.stringify(expected))}` +
			expectedPaths
				.map(
					(entry) =>
						` ${shellEscapeRemotePath(entry.path)} ${shellEscape(JSON.stringify(entry.identity))}`
				)
				.join('')
		: maxBytes === undefined
			? `cat ${escapedPath}`
			: `if test -f ${escapedPath}; then { head -c ${maxBytes + 1} < ${escapedPath}; ` +
				`printf '\\n%s' "$?"; } | base64; ` +
				`else echo 'File not found or not a regular file' >&2; exit 1; fi`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});
	let exitCode = result.exitCode;
	let observedIdentity: RemotePathIdentity | undefined;
	let contentChanged: boolean | undefined;
	if (expected) {
		const separator = result.stdout.indexOf('\n');
		if ((exitCode === 0 || exitCode === 72) && separator > 0 && separator <= 100000) {
			try {
				const header = JSON.parse(result.stdout.slice(0, separator));
				const observed: unknown = header?.identity;
				if (
					isRemotePathIdentity(observed) &&
					typeof header.contentChanged === 'boolean' &&
					observed.canonicalPath === expected.canonicalPath &&
					observed.device === expected.device &&
					observed.inode === expected.inode &&
					observed.kind === 'file'
				) {
					observedIdentity = observed;
					contentChanged = header.contentChanged;
					result.stdout = result.stdout.slice(separator + 1);
				}
			} catch {
				/* A malformed descriptor observation must not authorize the content. */
			}
		}
		if (!observedIdentity)
			return {
				success: false,
				errorCode:
					exitCode === 71
						? 'identity-mismatch'
						: exitCode === 0 || exitCode === 70 || exitCode === 72 || exitCode === 127
							? 'identity-unavailable'
							: undefined,
				error: result.stderr || 'Remote descriptor identity unavailable',
			};
	}

	if (maxBytes !== undefined) {
		const tooLarge: RemoteFsResult<string> = {
			success: false,
			error: `File exceeds the ${maxBytes} byte read limit: ${filePath}`,
			errorCode: 'too-large',
			...(observedIdentity && { observedIdentity, contentChanged }),
		};
		if (result.exitCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || (expected && exitCode === 72))
			return tooLarge;
		if (result.exitCode === 0) {
			// GNU base64 wraps lines; BSD base64 does not. Bound decoded allocation
			// before Buffer.from, including the sentinel and exit-status trailer.
			const encoded = result.stdout.replace(/[\r\n]/g, '');
			if (encoded.length > 4 * Math.ceil((maxBytes + 1 + 4) / 3)) return tooLarge;
			if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
				return { success: false, error: `Invalid base64 file response: ${filePath}` };
			}
			const framed = Buffer.from(encoded, 'base64');
			const separator = framed.lastIndexOf(0x0a);
			if (separator < 0 || framed.length - separator > 4) {
				return { success: false, error: `Missing remote file read status: ${filePath}` };
			}
			const status = framed.subarray(separator + 1).toString('utf8');
			if (!/^(0|[1-9][0-9]{0,2})$/.test(status) || Number(status) > 255) {
				return { success: false, error: `Missing remote file read status: ${filePath}` };
			}
			if (status !== '0') {
				// Reuse the existing missing/permission/read error mapping below.
				exitCode = Number(status);
			} else {
				const bytes = framed.subarray(0, separator);
				if (bytes.length > maxBytes) return tooLarge;
				if (!isUtf8(bytes)) {
					return {
						success: false,
						error: `File is not valid UTF-8: ${filePath}`,
						errorCode: 'invalid-encoding',
						...(observedIdentity && { observedIdentity, contentChanged }),
					};
				}
				return {
					success: true,
					data: bytes.toString('utf8'),
					...(observedIdentity && { observedIdentity, contentChanged }),
				};
			}
		}
	}

	if (exitCode !== 0) {
		return remoteFsFailure(
			result.stderr,
			filePath,
			`Failed to read file: ${filePath}`,
			'file-read'
		);
	}

	return {
		success: true,
		data: result.stdout,
	};
}

type RemoteFsErrorKind =
	| 'file-read'
	| 'file-tail'
	| 'stat'
	| 'dir'
	| 'dir-size'
	| 'file-write'
	| 'permission-only'
	| 'mkdir'
	| 'path-mutate';

const REMOTE_FS_ERROR_RULES: Record<RemoteFsErrorKind, ReadonlyArray<readonly [string, string]>> = {
	'file-read': [
		['No such file', 'File not found'],
		['Is a directory', 'Path is a directory'],
		['Permission denied', 'Permission denied'],
	],
	'file-tail': [['No such file', 'File not found']],
	stat: [
		['No such file', 'Path not found'],
		['Permission denied', 'Permission denied'],
	],
	dir: [
		['Permission denied', 'Permission denied'],
		['No such file', 'Directory not found'],
	],
	'dir-size': [
		['No such file', 'Directory not found'],
		['Permission denied', 'Permission denied'],
	],
	'file-write': [
		['Permission denied', 'Permission denied'],
		['No such file', 'Parent directory not found'],
	],
	'permission-only': [['Permission denied', 'Permission denied']],
	mkdir: [
		['Permission denied', 'Permission denied'],
		['File exists', 'Directory already exists'],
	],
	'path-mutate': [
		['Permission denied', 'Permission denied'],
		['No such file', 'Path not found'],
	],
};

/**
 * Normalize common remote shell stderr strings into consistent user-facing errors.
 */
function classifyRemoteFsError(
	stderr: string,
	targetPath: string,
	fallback: string,
	kind: RemoteFsErrorKind
): string {
	const error = stderr || fallback;
	for (const [needle, label] of REMOTE_FS_ERROR_RULES[kind]) {
		if (error.includes(needle)) return `${label}: ${targetPath}`;
	}
	return error;
}

function remoteFsFailure(
	stderr: string,
	targetPath: string,
	fallback: string,
	kind: RemoteFsErrorKind
): { success: false; error: string } {
	return { success: false, error: classifyRemoteFsError(stderr, targetPath, fallback, kind) };
}

/** Exit codes of the {@link readFileInRootRemote} script, past the ones `sh` and ssh use for themselves. */
const IN_ROOT_EXIT = { missing: 3, outside: 4, tooLarge: 5, noRealpath: 6, excluded: 7 } as const;

/**
 * Read a text file inside a root on a remote host, in ONE SSH round trip, only if its REAL path stays inside
 * the root's real path: the remote's `realpath` resolves both, so a symlink inside the root that points out
 * of it is refused, and the file read is the resolved one. A real path with a segment that starts with `.` or
 * is `node_modules` is refused too, so a symlink cannot lead into `.obsidian/` or `.git/` (Dataview's
 * `isIndexedVaultPath()` rule; untrusted code is the only caller). `relPath` must already be a normalized,
 * root-relative POSIX path (`normalizeRootRelativePath()`); this adds the symlink check the lexical one cannot
 * make. Answers null for a path with no regular file behind it, and an error for a path outside the root or
 * in an excluded folder, a file over `maxBytes`, or a remote without `realpath`.
 *
 * @example
 * const text = await readFileInRootRemote('/home/u/vault', 'views/x/view.js', 1 << 20, sshConfig);
 */
export async function readFileInRootRemote(
	root: string,
	relPath: string,
	maxBytes: number,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<string | null>> {
	const rootArg = shellEscapeRemotePath(root);
	const fileArg = shellEscapeRemotePath(path.posix.join(root, relPath));
	const { missing, outside, tooLarge, noRealpath, excluded } = IN_ROOT_EXIT;
	const remoteCommand =
		`command -v realpath >/dev/null 2>&1 || exit ${noRealpath}; ` +
		`r=$(realpath ${rootArg}) || exit 1; ` +
		`f=$(realpath ${fileArg} 2>/dev/null) || exit ${missing}; ` +
		`[ "$r" = / ] || case "$f" in "$r"/*) ;; *) exit ${outside} ;; esac; ` +
		`rel=\${f#"$r"}; case "/$rel/" in */.*|*/node_modules/*) exit ${excluded} ;; esac; ` +
		`[ -f "$f" ] || exit ${missing}; ` +
		`s=$(wc -c < "$f" | tr -d ' ') || exit 1; ` +
		`[ "$s" -le ${Math.max(0, Math.floor(maxBytes))} ] || exit ${tooLarge}; ` +
		`cat "$f"`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});
	switch (result.exitCode) {
		case 0:
			return { success: true, data: result.stdout };
		case missing:
			return { success: true, data: null };
		case outside:
			return { success: false, error: `Path resolves outside ${root}: ${relPath}` };
		case tooLarge:
			return { success: false, error: `File is larger than ${maxBytes} bytes: ${relPath}` };
		case excluded:
			return {
				success: false,
				error: `Path resolves into a hidden folder or node_modules: ${relPath}`,
			};
		case noRealpath:
			return { success: false, error: 'The remote host has no realpath command' };
		default:
			return { success: false, error: result.stderr || `Failed to read file: ${relPath}` };
	}
}

/** Most files one {@link readManyFilesRemote} command reads. */
const REMOTE_READ_MAX_FILES_PER_COMMAND = 100;

/**
 * Commands in a row that may time out without finishing a single file before
 * {@link readManyFilesRemote} stops asking. One slow or hanging file must not
 * cost the files after it, and a dead host must not cost a timeout per file.
 */
const REMOTE_READ_MAX_STALLS = 3;

/**
 * Read many text files from a remote host in as few commands as possible.
 *
 * {@link readFileRemote} runs one ssh command per file, so a folder of 70
 * documents took 70 commands on every refresh. This passes the whole set to one
 * `cat` loop per batch.
 *
 * After each file the remote prints a line with a random marker and `cat`'s
 * exit status, so contents come back exactly as stored (with or without a final
 * newline) and an unreadable file fails alone.
 *
 * The files of a batch share one output buffer and one timeout. When either
 * cuts a command short, the finished files are kept and the next command
 * starts at the first unfinished one. If a command could not finish even its
 * first file, that file fails and the rest go on, so every command moves
 * forward. When the connection itself fails, the files left in that batch fail
 * with it: retrying them one by one would be the burst this exists to prevent.
 *
 * Results go to `onFile` as each command returns, so the caller decides what to
 * keep and a large folder is never in memory all at once.
 *
 * @param filePaths Paths to read
 * @param sshRemote SSH remote configuration
 * @param onFile Called once per input path, in input order, with its index
 * @param deps Optional dependencies for testing
 */
export async function readManyFilesRemote(
	filePaths: string[],
	sshRemote: SshRemoteConfig,
	onFile: (result: RemoteFsResult<string>, index: number) => void,
	deps: RemoteFsDeps = defaultDeps
): Promise<void> {
	const marker = `__MAESTRO_EOF_${randomUUID()}__`;
	// `sh -c` with the paths as arguments, because the login shell that parses
	// this line may not be a POSIX one.
	const script = `for f do cat "$f" 2>/dev/null; printf "\\n${marker}%s\\n" "$?"; done`;
	const commandPrefix = `sh -c '${script}' sh `;
	const prefixBytes = Buffer.byteLength(commandPrefix, 'utf8');
	const escapedPaths = filePaths.map((p) => shellEscapeRemotePath(p));

	let next = 0;
	const fail = (error?: string) => {
		onFile({ success: false, error: error || `Failed to read file: ${filePaths[next]}` }, next);
		next++;
	};

	let stalls = 0;
	while (next < filePaths.length) {
		const [batch] = chunkEscapedPaths(
			escapedPaths.slice(next, next + REMOTE_READ_MAX_FILES_PER_COMMAND),
			prefixBytes
		);
		const batchStart = next;
		const batchEnd = next + batch.length;
		const { stdout, stderr, exitCode, timedOut } = await execRemoteCommand(
			sshRemote,
			commandPrefix + batch.join(' '),
			deps,
			undefined,
			{ keepPartialOutput: true }
		);

		let cursor = 0;
		while (next < batchEnd) {
			const contentEnd = stdout.indexOf(`\n${marker}`, cursor);
			if (contentEnd < 0) break;
			const statusStart = contentEnd + 1 + marker.length;
			const statusEnd = stdout.indexOf('\n', statusStart);
			if (statusEnd < 0) break;
			if (stdout.slice(statusStart, statusEnd) === '0') {
				onFile({ success: true, data: stdout.slice(cursor, contentEnd) }, next);
				next++;
			} else {
				fail();
			}
			cursor = statusEnd + 1;
		}
		if (next > batchStart) stalls = 0;
		if (next === batchEnd) continue;

		if (exitCode === MAX_BUFFER_EXIT_CODE) {
			if (next === batchStart) fail(`File is too large to read: ${filePaths[next]}`);
		} else if (timedOut) {
			if (next > batchStart) continue;
			stalls++;
			if (stalls === REMOTE_READ_MAX_STALLS) {
				while (next < filePaths.length) fail(`Timed out reading file: ${filePaths[next]}`);
			} else if (stdout || stalls > 1) {
				fail(`Timed out reading file: ${filePaths[next]}`);
			}
			// Else nothing came back at all, which a stale connection also looks
			// like: ask for the same file once more.
		} else {
			// The connection failed, or the remote shell ended early.
			while (next < batchEnd) fail(exitCode !== 0 ? stderr : undefined);
		}
	}
}

/**
 * Read a remote binary file (image, PDF, archive, etc.) as base64 via SSH.
 *
 * {@link readFileRemote} runs `cat` and returns stdout decoded as TEXT, so any
 * non-UTF-8 bytes (i.e. every real binary) get mangled in transit and can't be
 * recovered locally - re-encoding that corrupted string yields a broken data URL
 * and a "Failed to load image" preview (or a corrupt download). Instead we run
 * `base64` ON THE REMOTE: its output is pure ASCII and passes through the SSH
 * text channel losslessly. GNU `base64` line-wraps at 76 columns and BSD
 * `base64` doesn't, so we strip all whitespace locally to get one contiguous
 * payload regardless of the remote OS.
 *
 * The file is fed via stdin redirect (`base64 < file`) rather than as a
 * positional argument. GNU `base64 FILE` works, but BSD/macOS `base64` rejects
 * a positional path ("base64: invalid argument") and only accepts input via
 * `-i` or stdin - so the redirect is the portable form that works everywhere.
 *
 * Used both for inline image previews and for the "Download File" action, which
 * decodes the returned base64 to bytes on the local disk.
 *
 * @param filePath Path to the file on the remote host
 * @param sshRemote SSH remote configuration
 * @param deps Optional dependencies for testing
 * @returns The file's contents as a whitespace-free base64 string
 */
export async function readBinaryFileRemoteAsBase64(
	filePath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<string>> {
	const escapedPath = shellEscapeRemotePath(filePath);
	const remoteCommand = `base64 < ${escapedPath}`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return remoteFsFailure(
			result.stderr,
			filePath,
			`Failed to read file: ${filePath}`,
			'file-read'
		);
	}

	return {
		success: true,
		data: result.stdout.replace(/\s+/g, ''),
	};
}

/**
 * Read one fixed-size block of a remote binary file as base64.
 *
 * The block-oriented shape is deliberate. `dd bs=<size> skip=<index>` seeks
 * directly to `index * size` rather than reading and discarding the leading
 * bytes, so fetching block 7 of a file costs the same as fetching block 0.
 * (Verified: a 6 MB block-aligned read off a 655 MB file returns in under a
 * millisecond.) Byte-exact ranges would need `bs=1`, which reads one byte per
 * syscall and is thousands of times slower, so callers align to blocks and
 * slice locally if they need something finer.
 *
 * Why this exists: the whole-file {@link readBinaryFileRemoteAsBase64} holds
 * the entire base64 payload AND the decoded buffer in memory at once, which
 * for a large file is several times the file size in the main process with no
 * way to report progress. Fetching block by block bounds that to one block and
 * gives the caller a natural place to report how far along it is.
 *
 * `count=1` keeps each call to exactly one block; a short final block is
 * returned as-is, and reading past EOF yields empty data rather than an error.
 * `2>/dev/null` suppresses dd's progress summary, which it writes to stderr
 * and which would otherwise be mistaken for a failure.
 *
 * @param filePath Path to the file on the remote host
 * @param sshRemote SSH remote configuration
 * @param blockIndex 0-based block number
 * @param blockSize Block size in bytes (the caller's chunk size)
 * @param deps Optional dependencies for testing
 * @returns The block's bytes as a whitespace-free base64 string
 */
export async function readBinaryFileBlockRemoteAsBase64(
	filePath: string,
	sshRemote: SshRemoteConfig,
	blockIndex: number,
	blockSize: number,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<string>> {
	if (!Number.isInteger(blockIndex) || blockIndex < 0) {
		return { success: false, error: `Invalid block index: ${blockIndex}` };
	}
	if (!Number.isInteger(blockSize) || blockSize <= 0) {
		return { success: false, error: `Invalid block size: ${blockSize}` };
	}

	const escapedPath = shellEscapeRemotePath(filePath);
	const remoteCommand = `dd if=${escapedPath} bs=${blockSize} skip=${blockIndex} count=1 2>/dev/null | base64`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return remoteFsFailure(
			result.stderr,
			filePath,
			`Failed to read file: ${filePath}`,
			'file-read'
		);
	}

	return {
		success: true,
		data: result.stdout.replace(/\s+/g, ''),
	};
}

/**
 * Read a remote file from a byte offset to EOF via `tail -c +N`.
 *
 * Built for incremental polling of an append-only log (e.g. Copilot's
 * `events.jsonl`): the caller tracks how many bytes it has already consumed
 * and re-fetches only the new tail each poll, instead of `cat`-ing the whole
 * file every time. For a long session polled over many minutes that turns
 * O(file size × poll count) of SSH traffic into O(file size) total.
 *
 * `fromByteOffset` is a 0-based byte count of already-consumed bytes; this
 * function reads everything after it. An offset of 0 returns the whole file.
 * `tail -c +N` is 1-indexed and POSIX, supported by both GNU and BSD tail.
 *
 * @param filePath Path to the file on the remote host
 * @param sshRemote SSH remote configuration
 * @param fromByteOffset Number of leading bytes to skip (already consumed)
 * @param deps Optional dependencies for testing
 * @returns The bytes from the offset to EOF (empty string when nothing new)
 */
export async function readFileTailRemote(
	filePath: string,
	sshRemote: SshRemoteConfig,
	fromByteOffset: number,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<string>> {
	const escapedPath = shellEscapeRemotePath(filePath);
	// tail -c +N counts from byte N (1-indexed), so skipping `offset` bytes
	// means starting at byte offset+1.
	const startByte = Math.max(0, Math.floor(fromByteOffset)) + 1;
	const remoteCommand = `tail -c +${startByte} ${escapedPath}`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return remoteFsFailure(
			result.stderr,
			filePath,
			`Failed to read file: ${filePath}`,
			'file-tail'
		);
	}

	return {
		success: true,
		data: result.stdout,
	};
}

/** How long a cancelled read's ssh gets to exit on SIGTERM before SIGKILL. */
const ABORTED_READ_STOP_GRACE_MS = 1000;

/**
 * Read a remote file with abort support - used for user-initiated file previews
 * where the user may close the tab mid-load to cancel the SSH read.
 *
 * Unlike readFileRemote (which buffers via execFile), this spawns ssh+cat
 * directly so we can SIGTERM the child process when the AbortSignal fires.
 * No retries: a user-driven open that fails should surface the error, not
 * silently retry while the user waits. No timeout either, since a large file on
 * a slow link is still wanted; a read that stalls gives its host slot back when
 * the slot's lease ends.
 */
export async function readFileRemoteAbortable(
	filePath: string,
	sshRemote: SshRemoteConfig,
	signal: AbortSignal
): Promise<RemoteFsResult<string>> {
	if (signal.aborted) {
		return { success: false, error: 'Aborted' };
	}

	const escapedPath = shellEscapeRemotePath(filePath);
	const remoteCommand = `cat ${escapedPath}`;

	const sshPath = await resolveSshPath();
	const sshArgs = withControlMasterArgs(
		sshRemoteManager.buildSshArgs(sshRemote),
		await resolveSshControlPath(sshRemote)
	);
	sshArgs.push(remoteCommand);

	return runInSshHostSlot(sshRemote, () => {
		// Cancelled while waiting for a slot: the abort event has already fired.
		if (signal.aborted) {
			return Promise.resolve({ success: false, error: 'Aborted' });
		}
		return new Promise<RemoteFsResult<string>>((resolve) => {
			const child = spawn(sshPath, sshArgs, {
				stdio: ['ignore', 'pipe', 'pipe'],
			});

			let stdout = '';
			let stderr = '';
			let aborted = false;

			const onAbort = () => {
				aborted = true;
				// SIGTERM lets ssh tear down its connection cleanly; if the child
				// hasn't exited within a grace period, escalate to SIGKILL.
				// `child.killed` turns true as soon as SIGTERM is sent, so it cannot
				// decide the escalation; stopProcess checks whether the child exited.
				stopProcess(
					{ child },
					{ from: 'terminate', graceMs: ABORTED_READ_STOP_GRACE_MS, label: 'remote-fs-read' }
				);
			};

			signal.addEventListener('abort', onAbort, { once: true });

			child.stdout?.setEncoding('utf-8');
			child.stdout?.on('data', (chunk: string) => {
				stdout += chunk;
			});

			child.stderr?.setEncoding('utf-8');
			child.stderr?.on('data', (chunk: string) => {
				stderr += chunk;
			});

			child.on('error', (err) => {
				signal.removeEventListener('abort', onAbort);
				resolve({ success: false, error: err.message });
			});

			child.on('close', (code) => {
				signal.removeEventListener('abort', onAbort);
				if (aborted) {
					resolve({ success: false, error: 'Aborted' });
					return;
				}
				noteSshExit(sshRemote, code);
				if (code !== 0) {
					resolve(
						remoteFsFailure(stderr, filePath, `Failed to read file: ${filePath}`, 'file-read')
					);
					return;
				}
				resolve({ success: true, data: stdout });
			});
		});
	});
}

/**
 * Get file/directory stat information from a remote host via SSH.
 *
 * Executes `stat` on the remote with a specific format string to get
 * size, type, and modification time.
 *
 * @param filePath Path to the file or directory on the remote host
 * @param sshRemote SSH remote configuration
 * @param deps Optional dependencies for testing
 * @returns Stat information (size, isDirectory, mtime)
 *
 * @example
 * const stats = await statRemote('/home/user/project/package.json', sshConfig);
 * // => { size: 1234, isDirectory: false, mtime: 1703836800000 }
 */
export async function statRemote(
	filePath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<RemoteStatResult>> {
	const escapedPath = shellEscapeRemotePath(filePath);
	// Use stat with format string:
	// %s = size in bytes
	// %F = file type (regular file, directory, symbolic link, etc.)
	// %Y = modification time as Unix timestamp (seconds)
	// Note: GNU stat vs BSD stat have different format specifiers
	// We try GNU format first (Linux), then BSD format (macOS)
	// BSD stat requires $'...' ANSI-C quoting to interpret \n as newlines
	const remoteCommand = `stat --printf='%s\\n%F\\n%Y' ${escapedPath} 2>/dev/null || stat -f $'%z\\n%HT\\n%m' ${escapedPath}`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return remoteFsFailure(result.stderr, filePath, `Failed to stat: ${filePath}`, 'stat');
	}

	const lines = result.stdout.trim().split('\n');
	if (lines.length < 3) {
		return {
			success: false,
			error: `Invalid stat output for: ${filePath}`,
		};
	}

	const size = parseInt(lines[0], 10);
	const fileType = lines[1].toLowerCase();
	const mtimeSeconds = parseInt(lines[2], 10);

	if (isNaN(size) || isNaN(mtimeSeconds)) {
		return {
			success: false,
			error: `Failed to parse stat output for: ${filePath}`,
		};
	}

	// Determine if it's a directory from the file type string
	// GNU stat returns: "regular file", "directory", "symbolic link"
	// BSD stat returns: "Regular File", "Directory", "Symbolic Link"
	const isDirectory = fileType.includes('directory');

	return {
		success: true,
		data: {
			size,
			isDirectory,
			mtime: mtimeSeconds * 1000, // Convert to milliseconds
		},
	};
}

/** Read GNU/BSD stat metadata without dereferencing a symlink. */
export async function lstatRemote(
	filePath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<RemoteLstatResult>> {
	// GNU %f is hexadecimal; BSD %p is octal. Neither invocation uses -L.
	// A single-line format avoids ANSI-C quoting, which POSIX sh need not support.
	const script =
		`if stat --version >/dev/null 2>&1; then ` +
		`stat --printf='G|%s|%f|%Y\\n' -- "$1"; ` +
		`else stat -f 'B|%z|%p|%m' -- "$1"; fi`;
	const result = await execRemoteCommand(
		sshRemote,
		`sh -c ${shellEscape(script)} sh ${shellEscapeRemotePath(filePath)}`,
		deps
	);
	if (result.exitCode !== 0) {
		return { success: false, error: result.stderr || `Failed to lstat: ${filePath}` };
	}

	const match = /^(G|B)\|(\d+)\|([0-9a-fA-F]+)\|(-?\d+)\n?$/.exec(result.stdout);
	if (!match || (match[1] === 'B' && !/^[0-7]+$/.test(match[3]))) {
		return { success: false, error: `Invalid lstat output for: ${filePath}` };
	}
	const size = Number(match[2]);
	const mode = parseInt(match[3], match[1] === 'G' ? 16 : 8);
	const mtime = Number(match[4]) * 1000;
	if (!Number.isSafeInteger(size) || !Number.isSafeInteger(mtime) || mode > 0xffff) {
		return { success: false, error: `Invalid lstat output for: ${filePath}` };
	}
	const fileType = mode & 0xf000;
	const type =
		fileType === 0xa000
			? 'symlink'
			: fileType === 0x4000
				? 'directory'
				: fileType === 0x8000
					? 'file'
					: 'other';
	return { success: true, data: { size, mode, mtime, type, isDirectory: type === 'directory' } };
}

/** Resolve a physical path on the remote host, never against the local home. */
export async function realpathRemote(
	filePath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<string>> {
	const script =
		`if command -v realpath >/dev/null 2>&1; then realpath -- "$1"; ` +
		`elif command -v readlink >/dev/null 2>&1 && readlink -f / >/dev/null 2>&1; then ` +
		`readlink -f -- "$1"; else ` +
		`printf '%s\\n' 'Remote path resolution requires realpath or readlink with -f support' >&2; ` +
		`exit 127; fi`;
	const result = await execRemoteCommand(
		sshRemote,
		`sh -c ${shellEscape(script)} sh ${shellEscapeRemotePath(filePath)}`,
		deps
	);
	if (result.exitCode !== 0) {
		return { success: false, error: result.stderr || `Failed to resolve remote path: ${filePath}` };
	}
	// Remove only the tool's terminator: whitespace can belong to a filename.
	const resolved = result.stdout.replace(/\n$/, '');
	if (!resolved.startsWith('/')) {
		return { success: false, error: `Invalid realpath output for: ${filePath}` };
	}
	return { success: true, data: resolved };
}

/** Read the link's stored target, including a relative or dangling target. */
export async function readlinkRemote(
	filePath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<string>> {
	const result = await execRemoteCommand(
		sshRemote,
		`readlink -- ${shellEscapeRemotePath(filePath)}`,
		deps
	);
	if (result.exitCode !== 0) {
		return { success: false, error: result.stderr || `Failed to read symbolic link: ${filePath}` };
	}
	const target = result.stdout.replace(/\n$/, '');
	return target
		? { success: true, data: target }
		: { success: false, error: `Invalid readlink output for: ${filePath}` };
}

/** Create a link without replacing an existing file, directory or link. */
export async function symlinkRemote(
	targetPath: string,
	linkPath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<void>> {
	const script =
		`if [ -e "$2" ] || [ -L "$2" ]; then exit 73; fi; ` +
		// GNU -T and BSD -h prevent following a destination symlink to a directory.
		`if ln --version >/dev/null 2>&1; then ln -sT -- "$1" "$2"; ` +
		`else ln -sh -- "$1" "$2"; fi`;
	const result = await execRemoteCommand(
		sshRemote,
		`sh -c ${shellEscape(script)} sh ${shellEscapeRemotePath(targetPath)} ${shellEscapeRemotePath(linkPath)}`,
		deps,
		undefined,
		{ retry: false }
	);
	if (result.exitCode === 73) {
		return { success: false, code: 'EEXIST', error: `Path already exists: ${linkPath}` };
	}
	return result.exitCode === 0
		? { success: true }
		: { success: false, error: result.stderr || `Failed to create symbolic link: ${linkPath}` };
}

/**
 * Find the nearest ancestor of a remote directory (the directory itself
 * included) that contains a child directory named `markerDir`, in ONE SSH
 * round trip. One `stat` per ancestor would cost a round trip each.
 *
 * The remote `sh` loop walks up with `dirname` until it finds the marker or
 * reaches the filesystem root.
 *
 * @param startDir Directory on the remote host to start from
 * @param markerDir Name of the child directory to look for (e.g. `.obsidian`)
 * @param sshRemote SSH remote configuration
 * @param deps Optional dependencies for testing
 * @returns The matching ancestor, or `null` when no ancestor has the marker
 *
 * @example
 * const root = await findAncestorWithDirRemote('/home/u/vault/notes', '.obsidian', sshConfig);
 * // => { success: true, data: '/home/u/vault' }
 */
export async function findAncestorWithDirRemote(
	startDir: string,
	markerDir: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<string | null>> {
	const remoteCommand =
		`d=${shellEscapeRemotePath(startDir)}; m=${shellEscape(markerDir)}; ` +
		`while :; do ` +
		`if [ -d "$d/$m" ]; then printf '%s' "$d"; exit 0; fi; ` +
		`p=$(dirname "$d"); ` +
		`if [ "$p" = "$d" ]; then exit 0; fi; ` +
		`d=$p; ` +
		`done`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return {
			success: false,
			error: result.stderr || `Failed to search ancestors of: ${startDir}`,
		};
	}

	// printf adds no newline; strip only line endings so a path that ends in
	// a space survives.
	const found = result.stdout.replace(/[\r\n]+$/, '');
	return { success: true, data: found === '' ? null : found };
}

/**
 * Get total size of a directory from a remote host via SSH.
 *
 * Executes `du -sb` on the remote to calculate the total size
 * of all files in the directory.
 *
 * @param dirPath Path to the directory on the remote host
 * @param sshRemote SSH remote configuration
 * @param deps Optional dependencies for testing
 * @returns Total size in bytes
 *
 * @example
 * const size = await directorySizeRemote('/home/user/project', sshConfig);
 * // => 1234567890
 */
export async function directorySizeRemote(
	dirPath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<number>> {
	const escapedPath = shellEscapeRemotePath(dirPath);
	// Use du with:
	// -s: summarize (total only)
	// -b: apparent size in bytes (GNU)
	// If -b not available (BSD), use -k and multiply by 1024
	const remoteCommand = `du -sb ${escapedPath} 2>/dev/null || du -sk ${escapedPath} 2>/dev/null | awk '{print $1 * 1024}'`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return remoteFsFailure(
			result.stderr,
			dirPath,
			`Failed to get directory size: ${dirPath}`,
			'dir-size'
		);
	}

	// Parse the size from the output (first field)
	const output = result.stdout.trim();
	const match = output.match(/^(\d+)/);

	if (!match) {
		return {
			success: false,
			error: `Failed to parse du output for: ${dirPath}`,
		};
	}

	const size = parseInt(match[1], 10);

	if (isNaN(size)) {
		return {
			success: false,
			error: `Invalid size value for: ${dirPath}`,
		};
	}

	return {
		success: true,
		data: size,
	};
}

/**
 * Write file contents to a remote host via SSH.
 *
 * Uses cat with a heredoc to safely write content to a file on the remote.
 * This is safe for text content but not recommended for binary files.
 *
 * @param filePath Path to the file on the remote host
 * @param content Content to write
 * @param sshRemote SSH remote configuration
 * @param deps Optional dependencies for testing
 * @returns Success/failure result
 *
 * @example
 * const result = await writeFileRemote('/home/user/project/output.txt', 'Hello!', sshConfig);
 * // => { success: true }
 */
export async function writeFileRemote(
	filePath: string,
	content: string | Buffer,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<void>> {
	const escapedPath = shellEscapeRemotePath(filePath);

	// Use base64 encoding to safely transfer the content
	// This avoids issues with special characters, quotes, and newlines
	// Accept both string and Buffer for binary file support
	const base64Content = Buffer.isBuffer(content)
		? content.toString('base64')
		: Buffer.from(content, 'utf-8').toString('base64');

	// Decode base64 on remote and write to file. The base64 payload is streamed
	// over the remote command's stdin rather than embedded inline in the command
	// string: an inline `echo '<base64>'` makes the whole payload a single argv
	// entry, and large files blow past the OS argv limit (ARG_MAX), failing with
	// "/bin/bash: Argument list too long". stdin has no such limit.
	const remoteCommand = `base64 -d > ${escapedPath}`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, base64Content);

	if (result.exitCode !== 0) {
		return remoteFsFailure(
			result.stderr,
			filePath,
			`Failed to write file: ${filePath}`,
			'file-write'
		);
	}

	invalidateGitignoreCache(sshRemote.id, filePath);
	return { success: true };
}

/**
 * Write a chat attachment with private permissions. Project copies become
 * visible only after the whole file has arrived and never replace an entry.
 */
export async function uploadChatAttachmentRemote(
	name: string,
	bytes: Buffer,
	projectRoot: string | undefined,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<string>> {
	const script = [
		'umask 077',
		`name=${shellEscape(name)}`,
		projectRoot
			? `cd ${shellEscapeRemotePath(projectRoot)} || exit 1`
			: 'cd "${TMPDIR:-/tmp}" || exit 1',
		'root=$(pwd -P) || exit 1',
		'stage=$(mktemp -d ./.maestro-chat.XXXXXXXXXX) || exit 1',
		`trap 'rm -f "$stage/$name"; rmdir "$stage"' 0`,
		"trap 'exit 1' 1 2 15",
		'base64 -d > "$stage/$name" || exit 1',
		...(projectRoot
			? ['ln "$stage/$name" . || exit 1', 'printf "%s/%s" "${root%/}" "$name"']
			: ['trap - 0', 'printf "%s/%s/%s" "${root%/}" "${stage#./}" "$name"']),
	].join('\n');
	const result = await execRemoteCommand(
		sshRemote,
		`sh -c ${shellEscape(script)}`,
		deps,
		bytes.toString('base64'),
		{ retry: false, timeoutMs: STATION_FILE_TRANSFER_TIMEOUT_MS }
	);
	if (result.exitCode !== 0 || !result.stdout.startsWith('/')) {
		return remoteFsFailure(result.stderr, name, `Could not upload ${name}`, 'file-write');
	}
	if (projectRoot) invalidateGitignoreCache(sshRemote.id, result.stdout);
	return { success: true, data: result.stdout };
}

/** Exit status of {@link replaceFileRemoteIfUnchanged}'s script when the remote file is not the expected one. */
const REPLACE_IF_UNCHANGED_CHANGED = 3;
/** Exit status of a remote hash script when the remote has no SHA-256 tool. */
const REMOTE_SHA256_NO_TOOL = 5;

/**
 * The lines of a remote `/bin/sh` script that define `sum <file>` (the file's
 * SHA-256 in hex, from `sha256sum` or `shasum`), and exit
 * {@link REMOTE_SHA256_NO_TOOL} when the host has neither. The file goes in on
 * stdin, so its name never reaches the output (GNU `sha256sum` escapes a name
 * with a backslash by prefixing the line), and a file that cannot be read makes
 * `sum` fail instead of printing nothing.
 */
const REMOTE_SHA256_PRELUDE = [
	'sum() { if command -v sha256sum >/dev/null 2>&1; then __d=$(sha256sum < "$1") || return 1; else __d=$(shasum -a 256 < "$1") || return 1; fi; printf "%s\\n" "${__d%% *}"; }',
	'command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || exit ' +
		REMOTE_SHA256_NO_TOOL,
];

/**
 * The line of a remote `/bin/sh` script that defines `gone <path>`: succeeds
 * when the path is confirmed not to be a regular file (it is absent, or is
 * something else), and fails, saying so on stderr, when the path cannot be
 * looked up (a folder on the way cannot be searched). An access error is
 * retryable; only a confirmed absence reads as the remote file having changed.
 * The nearest folder above the path that can be stat-ed decides: if it can be
 * searched, the next name below it really is not there.
 */
const REMOTE_PATH_GONE_PRELUDE =
	'gone() { if [ -e "$1" ] || [ -L "$1" ]; then return 0; fi; __p=$1; while :; do __p=$(dirname -- "$__p"); if [ -d "$__p" ]; then [ -x "$__p" ] && return 0; echo "Permission denied: cannot reach $1" >&2; return 1; fi; case $__p in /|.) return 0;; esac; done; }';

function noRemoteSha256Message(filePath: string): string {
	return `The remote host has no sha256sum or shasum to check ${filePath}`;
}

/**
 * The SHA-256 (lowercase hex) of a remote file, taken ON the remote, so the
 * file's bytes never cross the connection. `null` when there is no regular
 * file at the path.
 */
export async function sha256FileRemote(
	filePath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<string | null>> {
	const script = [
		`f=${shellEscapeRemotePath(filePath)}`,
		...REMOTE_SHA256_PRELUDE,
		REMOTE_PATH_GONE_PRELUDE,
		'if [ ! -f "$f" ]; then gone "$f" && exit 0; exit 1; fi',
		'sum "$f" || exit 1',
	].join('\n');
	const result = await execRemoteCommand(
		sshRemote,
		`/bin/sh -c ${shellEscape(script)}`,
		deps,
		undefined,
		{ retryOnStale: true }
	);
	if (result.exitCode === REMOTE_SHA256_NO_TOOL) {
		return { success: false, error: noRemoteSha256Message(filePath) };
	}
	if (result.exitCode !== 0) {
		return remoteFsFailure(
			result.stderr,
			filePath,
			`Failed to read file: ${filePath}`,
			'permission-only'
		);
	}
	const digest = result.stdout.trim();
	if (digest === '') return { success: true, data: null };
	if (!/^[0-9a-f]{64}$/.test(digest)) {
		return { success: false, error: `Unexpected hash output for ${filePath}` };
	}
	return { success: true, data: digest };
}

/**
 * Write `content` over a remote file only if the file still holds the bytes
 * whose SHA-256 is `expectedSha256` (the write-back of a copy opened in another
 * app). One SSH round trip:
 *
 * 1. The bytes go to a temp file on the remote first, and are hashed there: an
 *    upload cut short (even at a base64 boundary) is refused before the
 *    target is touched.
 * 2. The target is hashed there and compared with `expectedSha256`; a target
 *    that changed, or is confirmed gone, is left alone and reported as
 *    `changed`. A target that cannot be read or reached is a failure, not a
 *    change, so the next save tries again.
 * 3. The temp file is copied INTO the target (not moved over it), which keeps
 *    the target's mode, owner, ACLs, and hard links, and needs no write
 *    permission on the folder. That copy truncates the target first, so the
 *    script ignores a hang-up from there on: a connection that drops mid-copy
 *    (sshd sends SIGHUP to the session) no longer kills it. A copy that fails
 *    (the target's disk is full) puts the target's earlier bytes back from a
 *    private temp copy (mode 0600), and reports the failure.
 *
 * Steps 2 and 3 run on the remote host with no SSH round trip between them,
 * but they are not back to back: the backup copy of the target (`cp "$f"
 * "$orig"`, up to the write-back's size cap) sits between the hash check and
 * the write, so another writer that changes the target in that time is
 * overwritten. What protects the data is the backup: a copy into the target
 * that fails puts the target's earlier bytes back. A target that already holds
 * `content` (a retried write that had landed) counts as written.
 */
export async function replaceFileRemoteIfUnchanged(
	filePath: string,
	content: Buffer,
	expectedSha256: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<void> & { changed?: boolean }> {
	if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
		throw new RangeError('expectedSha256 must be a lowercase SHA-256 hex digest');
	}
	const contentSha256 = createHash('sha256').update(content).digest('hex');
	const script = [
		`f=${shellEscapeRemotePath(filePath)}`,
		...REMOTE_SHA256_PRELUDE,
		REMOTE_PATH_GONE_PRELUDE,
		'tmp=$(mktemp "${TMPDIR:-/tmp}/maestro-write-back.XXXXXX") || exit 1',
		'trap \'rm -f "$tmp"\' EXIT',
		'base64 -d > "$tmp" || exit 1',
		'got=$(sum "$tmp") || exit 1',
		`[ "$got" = ${contentSha256} ] || { echo "The upload did not arrive whole" >&2; exit 1; }`,
		`if [ ! -f "$f" ]; then gone "$f" && exit ${REPLACE_IF_UNCHANGED_CHANGED}; exit 1; fi`,
		'cur=$(sum "$f") || exit 1',
		`[ "$cur" = ${contentSha256} ] && exit 0`,
		`[ "$cur" = ${expectedSha256} ] || exit ${REPLACE_IF_UNCHANGED_CHANGED}`,
		// The target's bytes now, to put back if the copy into it fails midway. The
		// backup is made by mktemp (mode 0600) and copied INTO, so it never takes
		// the target's mode where other users could read it.
		'orig=$(mktemp "${TMPDIR:-/tmp}/maestro-write-back.XXXXXX") || exit 1',
		'trap \'rm -f "$tmp" "$orig"\' EXIT',
		'cp "$f" "$orig" || exit 1',
		// Ignored signals are inherited, so the `cat` survives the hang-up too.
		"trap '' HUP PIPE",
		'if ! cat "$tmp" > "$f"; then',
		'  if cp "$orig" "$f"; then echo "Could not write the file (is the disk full?); it was left as it was" >&2; else echo "Could not write the file, and could not put it back as it was" >&2; fi',
		'  exit 1',
		'fi',
	].join('\n');
	// Never run twice: a retry after a dropped connection would hash the target
	// while the first run's copy (which survives the hang-up) is still writing it,
	// and read its own half-written bytes as a change by someone else. A failure
	// is reported instead; the next save finds the copy landed and counts it.
	const result = await execRemoteCommand(
		sshRemote,
		`/bin/sh -c ${shellEscape(script)}`,
		deps,
		content.toString('base64'),
		{ retry: false }
	);
	if (result.exitCode === 0) {
		invalidateGitignoreCache(sshRemote.id, filePath);
		return { success: true };
	}
	if (result.exitCode === REPLACE_IF_UNCHANGED_CHANGED) {
		return { success: false, changed: true, error: `The remote file changed: ${filePath}` };
	}
	if (result.exitCode === REMOTE_SHA256_NO_TOOL) {
		return { success: false, error: `${noRemoteSha256Message(filePath)} before writing` };
	}
	return remoteFsFailure(
		result.stderr,
		filePath,
		`Failed to write file: ${filePath}`,
		'permission-only'
	);
}

/**
 * Replace a remote file through a private temporary file in the same directory.
 * Payload bytes travel as base64 on stdin. Optional sync flushes before and
 * after rename using the portable, system-wide sync command. New files are 0600.
 * A transport failure is ambiguous and must be reconciled before another write.
 */
export async function writeFileAtomicRemote(
	filePath: string,
	content: string | Buffer,
	sshRemote: SshRemoteConfig,
	options: { sync?: boolean; mode?: number } = {},
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<void>> {
	const script =
		`umask 077; target=$1; ` +
		`if [ -d "$target" ]; then printf '%s\\n' 'Atomic write target is a directory' >&2; exit 1; fi; ` +
		`tmp=$(mktemp -- "$target.maestro-XXXXXX") || exit 1; ` +
		`trap 'rm -f -- "$tmp"' 0; trap 'exit 1' HUP INT TERM; ` +
		`base64 -d > "$tmp" || exit 1; ` +
		// A dropped SSH stdin can end on a valid base64 boundary. Never install
		// that truncated prefix just because the decoder exited successfully.
		`byte_count=$(wc -c < "$tmp") || exit 1; ` +
		`[ "$byte_count" -eq "$2" ] || { ` +
		`printf '%s\\n' 'Incomplete atomic write payload' >&2; exit 1; }; ` +
		`chmod ${((options.mode ?? 0o600) & 0o777).toString(8)} "$tmp" || exit 1; ` +
		(options.sync ? `sync || exit 1; ` : '') +
		// BSD mv follows directory symlinks unless -h is set; GNU uses -T.
		`if mv --version >/dev/null 2>&1; then mv -fT -- "$tmp" "$target"; ` +
		`else mv -fh -- "$tmp" "$target"; fi || exit 1; ` +
		(options.sync ? `sync || exit 1; ` : '') +
		`exit 0`;
	const result = await execRemoteCommand(
		sshRemote,
		`sh -c ${shellEscape(script)} sh ${shellEscapeRemotePath(filePath)} ${Buffer.byteLength(content)}`,
		deps,
		Buffer.from(content).toString('base64'),
		{ retry: false }
	);
	return result.exitCode === 0
		? { success: true }
		: { success: false, error: result.stderr || `Failed to write file atomically: ${filePath}` };
}

/**
 * Create a private remote file using noclobber on the writing descriptor.
 * A collision is EEXIST; decode/transport failures are not collisions. A failed
 * write may leave a partial file for recovery, so neither retry nor unlink it.
 */
export async function createExclusiveRemote(
	filePath: string,
	content: string | Buffer,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps,
	options: { sync?: boolean; mode?: number } = {}
): Promise<RemoteFsResult<void>> {
	const script =
		`umask 077; target=$1; ` +
		`if [ -e "$target" ] || [ -L "$target" ]; then exit 73; fi; ` +
		// Keep the acquired descriptor open; never reopen the path after claiming it.
		`if (set -C; { base64 -d >&3 || exit 74; } 3> "$target"); then ` +
		`byte_count=$(wc -c < "$target") || exit 1; ` +
		`[ "$byte_count" -eq "$2" ] || { ` +
		`printf '%s\\n' 'Incomplete exclusive create payload' >&2; exit 1; }; ` +
		`chmod ${((options.mode ?? 0o600) & 0o777).toString(8)} "$target" || exit 1; ` +
		(options.sync ? `sync || exit 1; ` : '') +
		`exit 0; ` +
		`else status=$?; ` +
		// Decode failed AFTER the open: the file's existence is not a collision.
		`if [ "$status" -eq 74 ]; then exit 1; fi; ` +
		`if [ -e "$target" ] || [ -L "$target" ]; then exit 73; fi; ` +
		`exit 1; fi`;
	const result = await execRemoteCommand(
		sshRemote,
		`sh -c ${shellEscape(script)} sh ${shellEscapeRemotePath(filePath)} ${Buffer.byteLength(content)}`,
		deps,
		Buffer.from(content).toString('base64'),
		{ retry: false }
	);
	if (result.exitCode === 73) {
		return { success: false, code: 'EEXIST', error: `Path already exists: ${filePath}` };
	}
	return result.exitCode === 0
		? { success: true }
		: { success: false, error: result.stderr || `Failed to create file exclusively: ${filePath}` };
}

/**
 * Check if a path exists on a remote host via SSH.
 *
 * @param remotePath Path to check
 * @param sshRemote SSH remote configuration
 * @param deps Optional dependencies for testing
 * @returns Whether the path exists
 */
export async function existsRemote(
	remotePath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<boolean>> {
	const escapedPath = shellEscapeRemotePath(remotePath);
	const remoteCommand = `test -e ${escapedPath} && echo "EXISTS" || echo "NOT_EXISTS"`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return {
			success: false,
			error: result.stderr || 'Failed to check path existence',
		};
	}

	return {
		success: true,
		data: result.stdout.trim() === 'EXISTS',
	};
}

/**
 * Create a directory on a remote host via SSH.
 *
 * @param dirPath Directory path to create
 * @param sshRemote SSH remote configuration
 * @param recursive Whether to create parent directories (mkdir -p)
 * @param deps Optional dependencies for testing
 * @returns Success/failure result
 */
export async function mkdirRemote(
	dirPath: string,
	sshRemote: SshRemoteConfig,
	recursive: boolean = true,
	deps: RemoteFsDeps = defaultDeps,
	options: { mode?: number } = {}
): Promise<RemoteFsResult<void>> {
	const escapedPath = shellEscapeRemotePath(dirPath);
	const mkdirFlag = recursive ? '-p' : '';
	const mode = options.mode === undefined ? '' : `-m ${(options.mode & 0o777).toString(8)} `;
	const remoteCommand = `${options.mode === undefined ? '' : 'umask 077; '}mkdir ${mkdirFlag} ${mode}${escapedPath}`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps);

	if (result.exitCode !== 0) {
		return remoteFsFailure(
			result.stderr,
			dirPath,
			`Failed to create directory: ${dirPath}`,
			'mkdir'
		);
	}

	return { success: true };
}

/**
 * Rename a file or directory on a remote host via SSH.
 *
 * @param oldPath Current path of the file/directory
 * @param newPath New path for the file/directory
 * @param sshRemote SSH remote configuration
 * @param deps Optional dependencies for testing
 * @returns Success/failure result
 */
export async function renameRemote(
	oldPath: string,
	newPath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<void>> {
	const escapedOldPath = shellEscapeRemotePath(oldPath);
	const escapedNewPath = shellEscapeRemotePath(newPath);
	const remoteCommand = `mv ${escapedOldPath} ${escapedNewPath}`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps);

	if (result.exitCode !== 0) {
		return remoteFsFailure(result.stderr, oldPath, `Failed to rename: ${oldPath}`, 'path-mutate');
	}

	invalidateGitignoreCache(sshRemote.id, oldPath);
	invalidateGitignoreCache(sshRemote.id, newPath);
	return { success: true };
}

/**
 * Delete a file or directory on a remote host via SSH.
 *
 * @param targetPath Path to delete
 * @param sshRemote SSH remote configuration
 * @param recursive Whether to recursively delete directories (default: true)
 * @param deps Optional dependencies for testing
 * @returns Success/failure result
 */
export async function deleteRemote(
	targetPath: string,
	sshRemote: SshRemoteConfig,
	recursive: boolean = true,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<void>> {
	const escapedPath = shellEscapeRemotePath(targetPath);
	// Use rm -rf for recursive delete (directories), rm -f for files
	// The -f flag prevents errors if file doesn't exist
	const rmFlags = recursive ? '-rf' : '-f';
	const remoteCommand = `rm ${rmFlags} ${escapedPath}`;

	// A lost reply may follow a successful unlink; retrying could delete a new owner's file.
	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retry: false,
	});

	if (result.exitCode !== 0) {
		return remoteFsFailure(
			result.stderr,
			targetPath,
			`Failed to delete: ${targetPath}`,
			'path-mutate'
		);
	}

	invalidateGitignoreCache(sshRemote.id, targetPath);
	return { success: true };
}

/**
 * Conservative cap on the byte length of a single batched `rm` or `cat` command
 * line.
 *
 * The command is executed by the remote login shell, so what actually bounds it
 * is the remote host's `ARG_MAX` (256 KB on macOS, typically 2 MB on Linux),
 * minus the environment. 32 KB sits far below the smallest of those on any host
 * we might land on, and still fits well over a thousand ordinary paths per
 * round trip, so the chunking never becomes the bottleneck.
 */
const REMOTE_BATCH_COMMAND_MAX_BYTES = 32 * 1024;

/**
 * Split escaped paths into chunks whose joined command line stays under
 * `REMOTE_BATCH_COMMAND_MAX_BYTES`. A single path longer than the cap still
 * gets its own chunk rather than being dropped: the remote shell is then the
 * one to reject it, with a real error, instead of us silently skipping it.
 */
function chunkEscapedPaths(escapedPaths: string[], prefixBytes: number): string[][] {
	const chunks: string[][] = [];
	let current: string[] = [];
	let currentBytes = prefixBytes;

	for (const escaped of escapedPaths) {
		// +1 for the space separating this argument from the previous one.
		const cost = Buffer.byteLength(escaped, 'utf8') + 1;
		if (current.length > 0 && currentBytes + cost > REMOTE_BATCH_COMMAND_MAX_BYTES) {
			chunks.push(current);
			current = [];
			currentBytes = prefixBytes;
		}
		current.push(escaped);
		currentBytes += cost;
	}

	if (current.length > 0) {
		chunks.push(current);
	}
	return chunks;
}

/**
 * Delete many files or directories on a remote host via SSH in as few round
 * trips as possible.
 *
 * `deleteRemote` opens one SSH connection per path. Deleting a multi-select of
 * 125 files that way means 125 handshakes, which is what made bulk delete take
 * over 30 seconds (issue #1423). This passes the whole set to a single `rm` per
 * chunk instead, so the usual case is one round trip regardless of count.
 *
 * `rm` reports failures on stderr but exits non-zero without saying WHICH
 * argument failed, so a failed chunk is retried one path at a time to recover
 * per-path attribution. That fallback only runs on the error path, so the happy
 * path stays at one connection.
 *
 * @param targetPaths Paths to delete
 * @param sshRemote SSH remote configuration
 * @param recursive Whether to recursively delete directories (default: true)
 * @param deps Optional dependencies for testing
 * @returns One result per input path, in input order
 */
export async function deleteManyRemote(
	targetPaths: string[],
	sshRemote: SshRemoteConfig,
	recursive: boolean = true,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<void>[]> {
	if (targetPaths.length === 0) return [];

	// Use rm -rf for recursive delete (directories), rm -f for files.
	// The -f flag prevents errors if a path doesn't exist.
	const rmFlags = recursive ? '-rf' : '-f';
	const commandPrefix = `rm ${rmFlags} `;

	// Escape once, then chunk on the escaped length - that is what the remote
	// shell actually has to fit, and escaping can grow a path substantially.
	const escapedPaths = targetPaths.map((p) => shellEscapeRemotePath(p));
	const indices = targetPaths.map((_, i) => i);
	const results: RemoteFsResult<void>[] = new Array(targetPaths.length);

	let cursor = 0;
	for (const chunk of chunkEscapedPaths(escapedPaths, Buffer.byteLength(commandPrefix, 'utf8'))) {
		const chunkIndices = indices.slice(cursor, cursor + chunk.length);
		cursor += chunk.length;

		const result = await execRemoteCommand(sshRemote, commandPrefix + chunk.join(' '), deps);

		if (result.exitCode === 0) {
			for (const index of chunkIndices) {
				invalidateGitignoreCache(sshRemote.id, targetPaths[index]);
				results[index] = { success: true };
			}
			continue;
		}

		// The chunk failed as a whole and `rm` won't tell us which path was at
		// fault, so fall back to per-path deletes to attribute the failure. Some
		// of these will succeed - `rm` keeps going past a bad argument, so a
		// non-zero exit does not mean nothing in the chunk was removed.
		for (const index of chunkIndices) {
			results[index] = await deleteRemote(targetPaths[index], sshRemote, recursive, deps);
		}
	}

	return results;
}

/**
 * Zip a directory on a remote host via SSH.
 *
 * Runs `zip -r` from the folder's parent so the archive contains the folder
 * itself as its single top-level entry (matching the local archiver path).
 * Symlinks are stored rather than followed, so a self-referencing link cannot
 * make the archive grow without bound.
 *
 * @param folderPath Absolute path of the folder to compress
 * @param destZipPath Absolute path the .zip should be written to
 * @param sshRemote SSH remote configuration
 * @param deps Optional dependencies for testing
 * @returns Success/failure result
 */
export async function compressFolderRemote(
	folderPath: string,
	destZipPath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<void>> {
	const trimmed = folderPath.replace(/\/+$/, '');
	const lastSlash = trimmed.lastIndexOf('/');
	const parentPath = lastSlash > 0 ? trimmed.slice(0, lastSlash) : lastSlash === 0 ? '/' : '.';
	const folderName = trimmed.slice(lastSlash + 1);

	const escapedParent = shellEscapeRemotePath(parentPath);
	const escapedDest = shellEscapeRemotePath(destZipPath);
	const escapedName = shellEscape(folderName);
	const remoteCommand = `cd ${escapedParent} && zip -r -q -y ${escapedDest} ${escapedName}`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps);

	if (result.exitCode !== 0) {
		const error = result.stderr || `Failed to compress: ${folderPath}`;
		// 127 is the shell's "command not found" - the remote host has no `zip`.
		if (result.exitCode === 127 || /zip: (command )?not found/i.test(error)) {
			return {
				success: false,
				error: 'The remote host does not have the `zip` command installed',
			};
		}
		return remoteFsFailure(
			result.stderr,
			destZipPath,
			`Failed to compress: ${folderPath}`,
			'permission-only'
		);
	}

	return { success: true };
}

const COMPRESS_DEST_MARKER = '__MAESTRO_ZIP_DEST__';

/**
 * Pick the next free `<parent>/<name>[-N].zip` path and compress `folderPath`
 * into it in a **single** SSH invocation, collapsing the N+1 `existsRemote`
 * suffix loop + `compressFolderRemote` round trips into 1 call.
 */
export async function compressFolderUniqueRemote(
	folderPath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<{ path: string; name: string }>> {
	const trimmed = folderPath.replace(/\/+$/, '');
	const lastSlash = trimmed.lastIndexOf('/');
	const parentPath = lastSlash > 0 ? trimmed.slice(0, lastSlash) : lastSlash === 0 ? '/' : '.';
	const folderName = trimmed.slice(lastSlash + 1);
	const destBase = parentPath === '/' ? `/${folderName}` : `${parentPath}/${folderName}`;

	const escapedParent = shellEscapeRemotePath(parentPath);
	const escapedName = shellEscape(folderName);

	const remoteCommand = [
		`parent_abs=$(cd -- ${escapedParent} && pwd) || exit $?`,
		`name=${escapedName}`,
		'if [ "$parent_abs" = "/" ]; then base="/${name}"; else base="${parent_abs}/${name}"; fi',
		'dest="${base}.zip"',
		'suffix=0',
		'while [ -e "$dest" ] || [ -L "$dest" ]; do',
		'  suffix=$((suffix + 1))',
		'  if [ "$suffix" -gt 9999 ]; then',
		'    printf "Could not find an unused archive name for %s.zip\\n" "$base" >&2',
		'    exit 2',
		'  fi',
		'  dest="${base}-${suffix}.zip"',
		'done',
		'{ cd -- "$parent_abs" && zip -r -q -y "$dest" "$name" >/dev/null; } || exit $?',
		`printf '${COMPRESS_DEST_MARKER}\\n%s\\n' "$dest"`,
	].join('\n');

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps);

	if (result.exitCode !== 0) {
		const error = result.stderr || `Failed to compress: ${folderPath}`;
		if (result.exitCode === 127 || /zip: (command )?not found/i.test(error)) {
			return {
				success: false,
				error: 'The remote host does not have the `zip` command installed',
			};
		}
		if (error.includes('Could not find an unused archive name')) {
			return { success: false, error: error.trim() };
		}
		return remoteFsFailure(
			result.stderr,
			`${destBase}.zip`,
			`Failed to compress: ${folderPath}`,
			'permission-only'
		);
	}

	const lines = result.stdout.replace(/\r/g, '').split('\n');
	const markerIdx = lines.lastIndexOf(COMPRESS_DEST_MARKER);
	const destPath = markerIdx >= 0 && markerIdx + 1 < lines.length ? lines[markerIdx + 1] : '';
	if (!destPath) {
		return {
			success: false,
			error: `Failed to resolve created archive path for: ${folderPath}`,
		};
	}

	return {
		success: true,
		data: {
			path: destPath,
			name: path.posix.basename(destPath),
		},
	};
}

/**
 * Count files and folders in a directory on a remote host via SSH.
 *
 * @param dirPath Directory path to count items in
 * @param sshRemote SSH remote configuration
 * @param deps Optional dependencies for testing
 * @returns File and folder counts
 */
export async function countItemsRemote(
	dirPath: string,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<{ fileCount: number; folderCount: number }>> {
	const escapedPath = shellEscapeRemotePath(dirPath);
	// Use find to count files and directories separately
	// -type f for files, -type d for directories (excluding the root dir itself)
	const remoteCommand = `echo "FILES:$(find ${escapedPath} -type f 2>/dev/null | wc -l)" && echo "DIRS:$(find ${escapedPath} -mindepth 1 -type d 2>/dev/null | wc -l)"`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return remoteFsFailure(result.stderr, dirPath, `Failed to count items: ${dirPath}`, 'dir');
	}

	// Parse output like:
	// FILES:123
	// DIRS:45
	const output = result.stdout.trim();
	const filesMatch = output.match(/FILES:\s*(\d+)/);
	const dirsMatch = output.match(/DIRS:\s*(\d+)/);

	const fileCount = filesMatch ? parseInt(filesMatch[1], 10) : 0;
	const folderCount = dirsMatch ? parseInt(dirsMatch[1], 10) : 0;

	return {
		success: true,
		data: { fileCount, folderCount },
	};
}

/**
 * Options for {@link listTreeRemote}.
 */
export interface ListTreeOptions {
	/** Maximum depth to recurse into (find -maxdepth). Default 5. */
	maxDepth?: number;
	/**
	 * Glob patterns whose names should be pruned (no recursion). Patterns containing
	 * a `/` are skipped (find -name matches base names only). Patterns are passed
	 * verbatim to `find -name`, which interprets `*`, `?`, and `[…]` as globs.
	 */
	ignorePatterns?: string[];
	/**
	 * Relative paths (from `rootPath`) to exclude entirely via `find -path`. Used by
	 * the renderer to skip `.maestro` in the "rest of tree" phase since `.maestro`
	 * is enumerated in its own phase with no entry cap.
	 */
	excludePaths?: string[];
	/**
	 * Soft cap on file entries. Files beyond the cap are dropped server-side via
	 * `head -n`. Directories are never capped - the structure is always complete
	 * to `maxDepth`. Omit for unlimited.
	 */
	maxFiles?: number;
	/**
	 * Fail instead of leaving out a part of the tree the walk cannot read. Without it an
	 * unreadable subfolder is skipped quietly (the file explorer's view: show what can be read).
	 * With it the listing fails with a message that names the first unreadable path, which is
	 * what a copy of the folder needs: a copy that silently lacks a subfolder is a wrong copy.
	 * The symlink-loop reports of `find -L` are not failures: the loop is listed once, as the
	 * walk without `strict` lists it.
	 */
	strict?: boolean;
	/**
	 * Also report each listed file's size in bytes (`ListTreeResult.fileSizes`), so a caller can
	 * refuse a tree that is too large before it fetches a byte. Read by a separate `stat` walk: a
	 * file `stat` cannot read keeps its place in `files` with an unknown (`null`) size.
	 */
	withSizes?: boolean;
}

/**
 * A `find -name` glob that matches exactly the names `shouldIgnore()` matches for `pattern`,
 * which compares case-insensitively and reads only `*` and `?` as wildcards: an ASCII letter
 * becomes a bracket of both cases (`[nN]`), and `[`, `]` and `\` are escaped so `find` reads
 * them as the literal characters `shouldIgnore()` sees. A non-ASCII letter keeps its case: a
 * bracket of multibyte characters means different things in different remote locales.
 */
export function caseFoldedFindGlob(pattern: string): string {
	let glob = '';
	for (const ch of pattern) {
		if (/^[a-z]$/i.test(ch)) glob += `[${ch.toLowerCase()}${ch.toUpperCase()}]`;
		else if (ch === '[' || ch === ']' || ch === '\\') glob += `\\${ch}`;
		else glob += ch;
	}
	return glob;
}

/**
 * The `find` expression that skips ignored names and excluded paths, ending in `-o` so the
 * action that follows runs only on what survives (empty when nothing is skipped). A pruned
 * directory is not entered, and a file whose name matches is not acted on.
 *
 * `ignorePatterns` go to `-name`, which matches base names only, so a pattern holding a `/` is
 * dropped. With `foldCase` each one is matched as `shouldIgnore()` matches it
 * ({@link caseFoldedFindGlob}); without it, verbatim and case-sensitively. `excludePaths` are
 * root-relative and go to `-path`.
 */
function findPruneClause(
	ignorePatterns: string[],
	excludePaths: string[] = [],
	options: { foldCase?: boolean } = {}
): string {
	const terms: string[] = [];
	for (const pattern of ignorePatterns) {
		if (!pattern || pattern.includes('/')) continue;
		terms.push(`-name ${shellEscape(options.foldCase ? caseFoldedFindGlob(pattern) : pattern)}`);
	}
	for (const excludePath of excludePaths) {
		// A leading `./`, so it matches the paths `find . -mindepth 1` produces.
		const cleaned = excludePath.replace(/^\.?\/+/, '');
		if (!cleaned) continue;
		terms.push(`-path ${shellEscape(`./${cleaned}`)}`);
	}
	return terms.length > 0 ? `\\( ${terms.join(' -o ')} \\) -prune -o` : '';
}

/**
 * Whether one `find -L` error line (under `LC_ALL=C`) is a symlink-loop report, which the walk
 * already skipped. Read from the line's structure, never from words anywhere in it: a path is
 * remote text, and a folder named "causes a cycle" must not hide its own permission error.
 * GNU opens the line with the diagnostic (every path in it starts with a quote or `./`); BSD and
 * the ELOOP case end it with the reason, after the final `: `, which a quoted path cannot reach.
 */
function isFindLoopReport(line: string): boolean {
	if (line.startsWith('find: File system loop detected; ')) return true;
	const reason = line.slice(line.lastIndexOf(': ') + 2);
	return reason === 'directory causes a cycle' || reason === 'Too many levels of symbolic links';
}

/**
 * The first real failure in a strict walk's `find` errors (run under `LC_ALL=C`), as a message
 * that names the path, or `null` when every report is a symlink loop. The path comes off the
 * remote, so it is only ever shown, quoted, and cut to a readable length.
 */
export function strictListingFailure(stderr: string, rootPath: string): string | null {
	for (const raw of stderr.split('\n')) {
		const line = raw.replace(/\r$/, '').trim();
		if (!line || isFindLoopReport(line)) continue;
		// GNU: find: './secret': Permission denied. BSD: find: ./secret: Permission denied.
		const match = /^find:\s*['\u2018`"]?(.*?)['\u2019`"]?:\s*([^:]+)$/.exec(line);
		const where = match ? match[1].replace(/^\.\/?/, '') : '';
		const why = match ? match[2].trim() : line;
		const shown = (where || rootPath).slice(0, 200);
		return `Cannot read "${shown}" in ${rootPath} (${why}), so the folder cannot be copied whole`;
	}
	return null;
}

/**
 * Result of {@link listTreeRemote}. Paths are relative to the root passed to
 * the function, with no leading `./` or `/`.
 */
export interface ListTreeResult {
	/** Relative directory paths (e.g. `src`, `src/components`). */
	directories: string[];
	/** Relative file paths (e.g. `package.json`, `src/index.ts`). */
	files: string[];
	/** True iff the file list was truncated by the `maxFiles` cap. */
	truncated: boolean;
	/**
	 * With `withSizes`: each file's size in bytes, in the order of `files`, or `null` when the
	 * remote could not report it.
	 */
	fileSizes?: (number | null)[];
}

/**
 * Enumerate a remote directory tree in a single SSH round-trip.
 *
 * Replaces N per-directory `ls` calls with two `find` invocations bundled into
 * one SSH command (one for directories, one for files). Used by the file
 * explorer to load remote trees in 1-2 round-trips total instead of one per
 * directory.
 *
 * Implementation notes:
 * - `find -L` follows symlinks, so symlinks-to-directories appear as their
 *   target directories (matching the prior `readDir + per-symlink test -d`
 *   resolution behavior). Loop detection in find prevents infinite recursion.
 * - `find . -mindepth 1 …` is run with `cd` into the root so output paths come
 *   back relative (`./foo/bar`), avoiding ambiguity when `rootPath` contains
 *   spaces or `~`.
 * - Two find calls (rather than one with `-printf '%y\t%p\n'`) keeps us
 *   portable: `-printf` is GNU-only.
 * - The file list is piped through `head -n maxFiles+1` server-side so we
 *   never transfer more than the cap allows. The `+1` lets us detect overflow.
 */
const MAX_REMOTE_TREE_DEPTH = 100;

/**
 * Validate `options.maxDepth` before interpolating it into a remote `find`
 * shell command. Rejects non-integers, strings, NaN, Infinity, negative values,
 * or values above the safe bound so untrusted IPC payloads can never inject
 * shell metacharacters.
 */
export function validateRemoteMaxDepth(value: unknown, fallback = 5): number {
	if (value === undefined) return fallback;
	if (
		typeof value !== 'number' ||
		!Number.isSafeInteger(value) ||
		value < 0 ||
		value > MAX_REMOTE_TREE_DEPTH
	) {
		throw new RangeError(
			`Invalid maxDepth: expected an integer between 0 and ${MAX_REMOTE_TREE_DEPTH}`
		);
	}
	return value;
}

/**
 * Validate `options.maxFiles` before interpolating it into remote `awk`/`sh`
 * capping clauses.
 */
export function validateRemoteMaxFiles(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		throw new RangeError('Invalid maxFiles: expected a non-negative safe integer');
	}
	return value;
}

export async function listTreeRemote(
	rootPath: string,
	options: ListTreeOptions,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<ListTreeResult>> {
	const maxDepth = validateRemoteMaxDepth(options?.maxDepth);
	const rawIgnore = options?.ignorePatterns ?? [];
	const rawExclude = options?.excludePaths ?? [];
	const maxFiles = validateRemoteMaxFiles(options?.maxFiles);

	const escapedRoot = shellEscapeRemotePath(rootPath);
	const pruneClause = findPruneClause(rawIgnore, rawExclude);

	// Single-pass `find -L` traversal emitting tagged lines (`D\t./...` for
	// directories, `F\t./...` for files, and optionally `S\t<bytes>\t./...` for
	// sizes). Eliminates the second/third full tree walk while staying 100%
	// POSIX-portable across GNU and BSD find (no GNU-only `-printf`).
	const strict = options.strict === true;
	const withSizes = options.withSizes === true;
	const capBeforeStat = withSizes && maxFiles !== undefined;
	const findErrors = strict ? '2>"$__maestro_err"' : '2>/dev/null';
	const V2_MARKER = '__MAESTRO_FIND_V2__';
	const SEP = '__MAESTRO_FIND_SEP__';
	const ERR_SEP = '__MAESTRO_FIND_ERR__';
	const SIZE_SEP = '__MAESTRO_FIND_SIZES__';

	const sizeSetup = withSizes
		? `if stat -c %s . >/dev/null 2>&1; then __o=-c; __f='S\t%s\t%n'; else __o=-f; __f='S\t%z\t%N'; fi; `
		: '';
	// When `maxFiles` is set together with `withSizes`, do NOT run `-exec stat`
	// inside `find`: cap files at `maxFiles + 1` in `awk` FIRST so oversized
	// trees never `stat` every file before reporting truncation.
	const fileAction =
		withSizes && !capBeforeStat
			? `-type f -exec printf 'F\\t%s\\n' {} + -exec stat -L "$__o" "$__f" {} +`
			: `-type f -exec printf 'F\\t%s\\n' {} +`;
	const singleFind =
		`${strict ? 'LC_ALL=C ' : ''}find -L . -mindepth 1 -maxdepth ${maxDepth} ${pruneClause} ` +
		`\\( -type d -exec printf 'D\\t%s\\n' {} + -o ${fileAction} \\) ${findErrors}`;
	// Cap files server-side at maxFiles + 1 while never capping directories.
	const capPipe =
		maxFiles !== undefined
			? capBeforeStat
				? ` | awk -F '\\t' '$1=="D" { print } $1=="F" { if (fc <= ${maxFiles}) { fc++; print } }' | ` +
					`__o="$__o" __f="$__f" sh -c '` +
					`t=$(printf "\\t"); fc=0; set --; ` +
					`while IFS= read -r l; do ` +
					`printf "%s\\n" "$l"; ` +
					`case "$l" in "F$t"*) ` +
					`fc=$((fc + 1)); ` +
					`if [ "$fc" -le ${maxFiles} ]; then ` +
					`set -- "$@" "\${l#F$t}"; ` +
					`if [ "$#" -ge 200 ]; then stat -L "$__o" "$__f" "$@" 2>/dev/null; set --; fi; ` +
					`fi ;; ` +
					`esac; ` +
					`done; ` +
					`if [ "$#" -gt 0 ]; then stat -L "$__o" "$__f" "$@" 2>/dev/null; fi; ` +
					`exit 0'`
				: ` | awk -F '\\t' '$1=="D" { print } $1=="F" { if (fc <= ${maxFiles}) { fc++; print } }'`
			: '';

	const remoteCommand =
		`cd ${escapedRoot} 2>/dev/null || { echo "__CD_ERROR__"; exit 0; }; ` +
		(strict ? `__maestro_err=$(mktemp 2>/dev/null) || { echo "__TMP_ERROR__"; exit 0; }; ` : '') +
		sizeSetup +
		`echo "${V2_MARKER}"; ` +
		`${singleFind}${capPipe}` +
		(strict ? `; echo "${ERR_SEP}"; cat "$__maestro_err"; rm -f "$__maestro_err"` : '');

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0 && !result.stdout.includes('__CD_ERROR__')) {
		return {
			success: false,
			error: result.stderr || `find failed with exit code ${result.exitCode}`,
		};
	}

	if (result.stdout.startsWith('__CD_ERROR__')) {
		return { success: false, error: `Directory not found or not accessible: ${rootPath}` };
	}
	if (strict && result.stdout.startsWith('__TMP_ERROR__')) {
		return { success: false, error: `Could not check every folder under ${rootPath} is readable` };
	}

	let stdout = result.stdout;
	if (strict) {
		// Every listed line starts with `D\t./`, `F\t./`, `S\t`, or `./`, so the
		// first bare marker line is always the real error delimiter.
		const errLine = `\n${ERR_SEP}\n`;
		const errIdx = `\n${stdout}`.indexOf(errLine);
		if (errIdx < 0) {
			return {
				success: false,
				error: `Could not check every folder under ${rootPath} is readable`,
			};
		}
		const failure = strictListingFailure(`\n${stdout}`.slice(errIdx + errLine.length), rootPath);
		if (failure) return { success: false, error: failure };
		stdout = `\n${stdout}`.slice(1, errIdx + 1);
	}

	const stripPrefix = (line: string): string => (line.startsWith('./') ? line.slice(2) : line);

	// Single-pass tagged format emitted by the current remote script.
	if (stdout.startsWith(`${V2_MARKER}\n`) || stdout.startsWith(`${V2_MARKER}\r\n`)) {
		const body = stdout.slice(stdout.indexOf('\n') + 1);
		const directories: string[] = [];
		const fileLinesRaw: string[] = [];
		const sizeOf = withSizes ? new Map<string, number>() : undefined;
		for (const rawLine of body.split('\n')) {
			const line = rawLine.replace(/\r$/, '');
			if (!line) continue;
			if (line.startsWith('D\t')) {
				const dir = stripPrefix(line.slice(2));
				if (dir) directories.push(dir);
			} else if (line.startsWith('F\t')) {
				const file = stripPrefix(line.slice(2));
				if (file) fileLinesRaw.push(file);
			} else if (sizeOf && line.startsWith('S\t')) {
				const secondTab = line.indexOf('\t', 2);
				if (secondTab > 2) {
					const bytes = parseInt(line.slice(2, secondTab), 10);
					const file = stripPrefix(line.slice(secondTab + 1));
					if (file && Number.isFinite(bytes)) sizeOf.set(file, bytes);
				}
			}
		}
		let truncated = false;
		let files = fileLinesRaw;
		if (maxFiles !== undefined && fileLinesRaw.length > maxFiles) {
			truncated = true;
			files = fileLinesRaw.slice(0, maxFiles);
		}
		if (!withSizes) return { success: true, data: { directories, files, truncated } };
		const fileSizes = files.map((file) => sizeOf!.get(file) ?? null);
		return { success: true, data: { directories, files, truncated, fileSizes } };
	}

	// Legacy two-pass separator format (kept for fixture compatibility).
	const output = `\n${stdout}`;
	const sepLine = `\n${SEP}\n`;
	const sepIdx = output.indexOf(sepLine);
	const dirSection = sepIdx >= 0 ? output.slice(0, sepIdx) : output;
	let fileSection = sepIdx >= 0 ? output.slice(sepIdx + sepLine.length) : '';
	let sizeSection = '';
	if (withSizes) {
		const sizeLine = `\n${SIZE_SEP}\n`;
		const padded = `\n${fileSection}`;
		const sizeIdx = padded.indexOf(sizeLine);
		if (sizeIdx >= 0) {
			sizeSection = padded.slice(sizeIdx + sizeLine.length);
			fileSection = padded.slice(1, sizeIdx + 1);
		}
	}

	const directories = dirSection.split('\n').filter(Boolean).map(stripPrefix).filter(Boolean);

	const fileLinesRaw = fileSection.split('\n').filter(Boolean);
	let truncated = false;
	let fileLines = fileLinesRaw;
	if (maxFiles !== undefined && fileLinesRaw.length > maxFiles) {
		truncated = true;
		fileLines = fileLinesRaw.slice(0, maxFiles);
	}
	const files = fileLines.map(stripPrefix).filter(Boolean);

	if (!withSizes) return { success: true, data: { directories, files, truncated } };
	const sizeOf = new Map<string, number>();
	for (const line of sizeSection.split('\n')) {
		const match = /^(\d+) \.\/(.+)$/.exec(line.replace(/\r$/, ''));
		if (match) sizeOf.set(match[2], parseInt(match[1], 10));
	}
	const fileSizes = files.map((file) => sizeOf.get(file) ?? null);
	return { success: true, data: { directories, files, truncated, fileSizes } };
}

/** Result of {@link treeTotalsRemote}. */
export interface RemoteTreeTotals {
	fileCount: number;
	folderCount: number;
	/** Sum of the counted files' sizes, in bytes. */
	totalSize: number;
}

/**
 * Count a remote tree's files and folders and sum the files' sizes, in one SSH round trip that
 * sends back two lines however large the tree is. No path crosses the wire.
 *
 * The walk is {@link listTreeRemote}'s (`find -L`, the same depth), with every ignore pattern
 * matched the way `shouldIgnore()` matches it, case-insensitively ({@link caseFoldedFindGlob}),
 * so the totals are the ones a client-side `shouldIgnore()` pass over the full listing would
 * give. Each entry is counted from a `stat` line of its own rather than from its path, so a name
 * holding a newline still counts once. GNU `stat -c` is tried first, then BSD `stat -f` (macOS),
 * as `listTreeRemote()` does; `awk` does the sums, and prints the byte total with `%.0f` so a
 * large one is not written in exponent form.
 */
export async function treeTotalsRemote(
	rootPath: string,
	options: Pick<ListTreeOptions, 'maxDepth' | 'ignorePatterns'>,
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<RemoteTreeTotals>> {
	const maxDepth = validateRemoteMaxDepth(options?.maxDepth);
	const prune = findPruneClause(options.ignorePatterns ?? [], [], { foldCase: true });
	const DIRS = '__MAESTRO_TREE_DIRS__';
	const FILES = '__MAESTRO_TREE_FILES__';
	// Single-pass `find -L` walk: directories are counted by argument batch count
	// (`$#`, zero `stat` syscalls on directories, safe for names with newlines),
	// and files are `stat -L`'d for byte sizes.
	const remoteCommand =
		`cd ${shellEscapeRemotePath(rootPath)} 2>/dev/null || { echo "__CD_ERROR__"; exit 0; }; ` +
		`if stat -c %s . >/dev/null 2>&1; then __o=-c; __f='F %s'; else __o=-f; __f='F %z'; fi; ` +
		`find -L . -mindepth 1 -maxdepth ${maxDepth} ${prune} ` +
		`\\( -type d -exec sh -c 'printf "D %d\\n" "$#"' _ {} + -o -type f -exec stat -L "$__o" "$__f" {} + \\) 2>/dev/null | ` +
		`awk '$1=="D" { d += $2 } $1=="F" { n++; s += $2 } END { printf "${DIRS} %d\\n${FILES} %d %.0f\\n", d, n, s }'`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.stdout.startsWith('__CD_ERROR__')) {
		return { success: false, error: `Directory not found or not accessible: ${rootPath}` };
	}
	if (result.exitCode !== 0) {
		return {
			success: false,
			error: result.stderr || `find failed with exit code ${result.exitCode}`,
		};
	}

	const dirs = new RegExp(`^${DIRS} (\\d+)\\r?$`, 'm').exec(result.stdout);
	const files = new RegExp(`^${FILES} (\\d+) (\\d+)\\r?$`, 'm').exec(result.stdout);
	if (!dirs || !files) {
		return { success: false, error: `Could not read the totals of ${rootPath}` };
	}
	return {
		success: true,
		data: {
			folderCount: parseInt(dirs[1], 10),
			fileCount: parseInt(files[1], 10),
			totalSize: Number(files[2]),
		},
	};
}

/** One regular file from {@link listFilesWithStatsRemote}. Times are milliseconds. */
export interface RemoteFileWithStats {
	/** Path relative to the listed root, `/`-separated, with no leading `./`. */
	path: string;
	size: number;
	mtime: number;
	/** Creation time, or 0 when the remote filesystem does not record one. */
	birthtime: number;
	/** Inode change time (the fallback when `birthtime` is 0). */
	ctime: number;
}

/**
 * List every regular file under a remote directory with its size, mtime,
 * birth time, and change time, in ONE SSH round trip. `statRemote()` per file
 * would cost a round trip each.
 *
 * Directories whose base name matches one of `pruneNames` (a `find -name`
 * pattern such as `.*` or `node_modules`) are skipped with everything under
 * them, and so are files with a matching name. Symlinks are followed, as in
 * {@link listTreeRemote}. GNU `stat -c` is tried first, then BSD `stat -f`
 * (macOS), the same dual form `statRemote()` uses. Both print a birth time of
 * 0 when the filesystem has none. Unreadable subdirectories are skipped.
 *
 * @param rootPath Directory on the remote host to list
 * @param pruneNames `find -name` patterns to skip
 * @param sshRemote SSH remote configuration
 * @param deps Optional dependencies for testing
 */
export async function listFilesWithStatsRemote(
	rootPath: string,
	pruneNames: string[],
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<RemoteFileWithStats[]>> {
	const prune = findPruneClause(pruneNames);
	const pruneClause = prune ? `${prune} ` : '';

	// Space-separated fields: the four numbers never contain a space, so the
	// path is everything after the fourth one, spaces included.
	const remoteCommand =
		`cd ${shellEscapeRemotePath(rootPath)} 2>/dev/null || { echo "__CD_ERROR__"; exit 0; }; ` +
		`if stat -c %s . >/dev/null 2>&1; then o=-c; f='%s %Y %W %Z %n'; ` +
		`else o=-f; f='%z %m %B %c %N'; fi; ` +
		`find -L . -mindepth 1 ${pruneClause}-type f -exec stat -L "$o" "$f" {} + 2>/dev/null; ` +
		`exit 0`;

	const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return {
			success: false,
			error: result.stderr || `Failed to list files under: ${rootPath}`,
		};
	}
	if (result.stdout.startsWith('__CD_ERROR__')) {
		return { success: false, error: `Directory not found or not accessible: ${rootPath}` };
	}

	const toMs = (field: string): number => {
		const seconds = parseInt(field, 10);
		return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
	};
	const files: RemoteFileWithStats[] = [];
	for (const line of result.stdout.split('\n')) {
		const match = /^(\d+) (\d+) (-?\d+|-) (\d+) (.+)$/.exec(line.replace(/\r$/, ''));
		if (!match) continue;
		const filePath = match[5].startsWith('./') ? match[5].slice(2) : match[5];
		if (!filePath) continue;
		files.push({
			path: filePath,
			size: parseInt(match[1], 10),
			mtime: toMs(match[2]),
			birthtime: toMs(match[3]),
			ctime: toMs(match[4]),
		});
	}
	return { success: true, data: files };
}

/**
 * Single directory request inside a {@link listTreeBatchRemote} call.
 */
export interface ListTreeBatchEntry {
	rootPath: string;
	options?: Pick<ListTreeOptions, 'maxDepth' | 'ignorePatterns' | 'excludePaths' | 'maxFiles'>;
}

/**
 * Per-path result inside a {@link listTreeBatchRemote} call.
 * Missing or unreadable directories fail individually without affecting siblings.
 */
export interface ListTreeBatchItemResult {
	success: boolean;
	data?: ListTreeResult;
	error?: string;
}

/** Conservative chunk ceiling for batched tree listing commands (below macOS/Linux ARG_MAX). */
const REMOTE_LIST_BATCH_MAX_BYTES = 24 * 1024;

/**
 * Parse the NUL-framed output of a {@link listTreeBatchRemote} invocation.
 *
 * Frame layout per directory (all tokens NUL-separated):
 *   `<sentinel>\0H\0<index>\0<base64(rootPath)>\0<OK|ERR>\0`
 * followed on `OK` by zero or more `D\t./...` or `F\t./...` tokens until the
 * next `<sentinel>` or end of stream. Because POSIX filenames cannot contain
 * NUL bytes and every entry is prefixed with `D\t` or `F\t`, filenames holding
 * spaces, quotes, tabs, newlines, or even the sentinel string itself cannot
 * corrupt framing.
 */
export function parseListTreeBatchOutput(
	stdout: string,
	sentinel: string,
	entries: readonly ListTreeBatchEntry[]
): ListTreeBatchItemResult[] {
	const results: Array<ListTreeBatchItemResult | undefined> = new Array(entries.length);
	const tokens = stdout.split('\0');
	const stripPrefix = (p: string): string => (p.startsWith('./') ? p.slice(2) : p);

	let cursor = 0;
	while (cursor < tokens.length) {
		if (tokens[cursor] !== sentinel) {
			cursor++;
			continue;
		}
		// Expect: <sentinel> H <index> <b64Path> <OK|ERR>
		if (cursor + 4 >= tokens.length || tokens[cursor + 1] !== 'H') {
			cursor++;
			continue;
		}
		const index = Number.parseInt(tokens[cursor + 2], 10);
		const b64Path = tokens[cursor + 3];
		const status = tokens[cursor + 4];
		cursor += 5;

		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= entries.length ||
			(status !== 'OK' && status !== 'ERR')
		) {
			continue;
		}

		const entry = entries[index];
		let decodedPath: string;
		try {
			decodedPath = Buffer.from(b64Path, 'base64').toString('utf8');
		} catch {
			continue;
		}
		if (decodedPath !== entry.rootPath) {
			continue;
		}

		if (status === 'ERR') {
			results[index] = {
				success: false,
				error: `Directory not found or not accessible: ${entry.rootPath}`,
			};
			continue;
		}

		const directories: string[] = [];
		const fileLinesRaw: string[] = [];
		while (cursor < tokens.length && tokens[cursor] !== sentinel) {
			const token = tokens[cursor++];
			if (!token) continue;
			if (token.startsWith('D\t')) {
				const dir = stripPrefix(token.slice(2));
				if (dir) directories.push(dir);
			} else if (token.startsWith('F\t')) {
				const file = stripPrefix(token.slice(2));
				if (file) fileLinesRaw.push(file);
			}
		}

		const maxFiles =
			entry.options?.maxFiles !== undefined
				? Math.max(0, Math.floor(entry.options.maxFiles))
				: undefined;
		let truncated = false;
		let files = fileLinesRaw;
		if (maxFiles !== undefined && fileLinesRaw.length > maxFiles) {
			truncated = true;
			files = fileLinesRaw.slice(0, maxFiles);
		}
		results[index] = {
			success: true,
			data: { directories, files, truncated },
		};
	}

	return Array.from(
		{ length: entries.length },
		(_, i) =>
			results[i] ?? {
				success: false,
				error: `Directory listing missing from batch output: ${entries[i].rootPath}`,
			}
	);
}

function buildListTreeBatchFragment(
	entry: ListTreeBatchEntry,
	index: number,
	sentinel: string
): string {
	const maxDepth = validateRemoteMaxDepth(entry.options?.maxDepth);
	const pruneClause = findPruneClause(
		entry.options?.ignorePatterns ?? [],
		entry.options?.excludePaths ?? []
	);
	const maxFiles = validateRemoteMaxFiles(entry.options?.maxFiles);
	const escapedRoot = shellEscapeRemotePath(entry.rootPath);
	const b64Path = Buffer.from(entry.rootPath, 'utf8').toString('base64');

	const findBody =
		maxFiles === undefined
			? `find -L . -mindepth 1 -maxdepth ${maxDepth} ${pruneClause} ` +
				`\\( -type d -exec printf 'D\\t%s\\000' {} + -o -type f -exec printf 'F\\t%s\\000' {} + \\) 2>/dev/null`
			: `__cf=$(mktemp 2>/dev/null || true); ` +
				`find -L . -mindepth 1 -maxdepth ${maxDepth} ${pruneClause} ` +
				`\\( -type d -exec printf 'D\\t%s\\000' {} + -o -type f -exec sh -c '` +
				`cf=$1; m=$2; shift 2; c=0; ` +
				`if [ -n "$cf" ] && [ -f "$cf" ]; then c=$(cat "$cf" 2>/dev/null || echo 0); fi; ` +
				`for f; do if [ "$c" -gt "$m" ]; then break; fi; c=$((c + 1)); printf "F\\t%s\\000" "$f"; done; ` +
				`if [ -n "$cf" ]; then printf "%s" "$c" > "$cf"; fi; exit 0' _ "$__cf" ${maxFiles} {} + \\) 2>/dev/null; ` +
				`if [ -n "$__cf" ]; then rm -f "$__cf" 2>/dev/null; fi`;

	return (
		`(printf '%s\\000H\\000%d\\000%s\\000' ${shellEscape(sentinel)} ${index} ${shellEscape(b64Path)}; ` +
		`if cd ${escapedRoot} 2>/dev/null; then printf 'OK\\000'; ${findBody}; ` +
		`else printf 'ERR\\000'; fi)`
	);
}

/**
 * Enumerate multiple remote directory trees in a single SSH shell invocation
 * (chunked only if the combined shell command would exceed a conservative
 * ARG_MAX budget).
 *
 * Uses base64 path headers and NUL-delimited records so filenames containing
 * spaces, quotes, tabs, or newlines never corrupt parsing. Missing or
 * unreadable paths fail individually while healthy paths still succeed.
 */
export async function listTreeBatchRemote(
	entries: readonly ListTreeBatchEntry[],
	sshRemote: SshRemoteConfig,
	deps: RemoteFsDeps = defaultDeps
): Promise<RemoteFsResult<ListTreeBatchItemResult[]>> {
	if (entries.length === 0) {
		return { success: true, data: [] };
	}

	// Validate every entry up front before building or executing any SSH chunk.
	for (const entry of entries) {
		validateRemoteMaxDepth(entry.options?.maxDepth);
		validateRemoteMaxFiles(entry.options?.maxFiles);
	}

	const sentinel = `__MAESTRO_BATCH_${randomBytes(8).toString('hex')}__`;
	const allResults: ListTreeBatchItemResult[] = new Array(entries.length);

	// Split entries into chunks so each SSH command stays well below ARG_MAX.
	let start = 0;
	while (start < entries.length) {
		const chunkEntries: ListTreeBatchEntry[] = [];
		const chunkFragments: string[] = [];
		let chunkBytes = 16; // room for trailing `; exit 0`

		while (start < entries.length) {
			const localIdx = chunkEntries.length;
			const fragment = buildListTreeBatchFragment(entries[start], localIdx, sentinel);
			const cost = Buffer.byteLength(fragment, 'utf8') + 2;
			if (chunkEntries.length > 0 && chunkBytes + cost > REMOTE_LIST_BATCH_MAX_BYTES) {
				break;
			}
			chunkEntries.push(entries[start]);
			chunkFragments.push(fragment);
			chunkBytes += cost;
			start++;
		}

		const chunkOffset = start - chunkEntries.length;
		const remoteCommand = `${chunkFragments.join('; ')}; exit 0`;
		const result = await execRemoteCommand(sshRemote, remoteCommand, deps, undefined, {
			retryOnStale: true,
		});

		if (result.exitCode !== 0) {
			return {
				success: false,
				error: result.stderr || `Batched find failed with exit code ${result.exitCode}`,
			};
		}

		const parsedChunk = parseListTreeBatchOutput(result.stdout, sentinel, chunkEntries);
		for (let i = 0; i < parsedChunk.length; i++) {
			allResults[chunkOffset + i] = parsedChunk[i];
		}
	}

	return { success: true, data: allResults };
}

/**
 * Thrown by {@link extractTarStreamSafely} when an archive attempts path
 * traversal, absolute paths, or unsafe link/device entry types. Callers must
 * surface this refusal rather than falling back to another transfer path.
 */
export class TarSecurityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'TarSecurityError';
	}
}

/**
 * Thrown by {@link extractTarStreamSafely} when an archive exceeds file count,
 * nesting depth, per-file byte, or total byte budgets.
 */
export class TarBudgetError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'TarBudgetError';
	}
}

/**
 * Thrown by {@link extractTarStreamSafely} when an archive's extracted file set
 * does not match the caller's expected manifest (missing, unexpected extra, or
 * duplicate regular file entry). Callers must not swap staging into place.
 */
export class TarManifestMismatchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'TarManifestMismatchError';
	}
}

/**
 * Thrown by {@link extractTarStreamSafely} when an archive contains a POSIX
 * hard-link entry (`typeFlag === '1'`). We never create local hard links, but
 * directories containing hard-linked files can still be downloaded safely via
 * per-file reads after cleaning up staging.
 */
export class TarHardLinkUnsupportedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'TarHardLinkUnsupportedError';
	}
}

/** Options controlling safety and size limits for {@link extractTarStreamSafely}. */
export interface TarStreamExtractOptions {
	maxFiles: number;
	maxDepth: number;
	maxTotalBytes: number;
	maxFileBytes: number;
	/** Optional segment validator; defaults to POSIX/Windows safe single-segment check. */
	validateSegment?: (segment: string) => boolean;
	/** Optional budget error message formatter matching caller copy rules. */
	formatBudgetError?: (
		totalBytes: number,
		largest: { name: string; size: number } | null
	) => string | null;
	/**
	 * Optional manifest of normalized POSIX relative file paths expected in the
	 * archive. When provided, every listed file must appear exactly once and no
	 * unexpected regular file may be present.
	 */
	expectedFiles?: ReadonlySet<string>;
	/** Optional transfer timeout in milliseconds (default: 5 minutes). */
	timeoutMs?: number;
}

/** Outcome of {@link uploadDirTarRemote} or {@link downloadDirTarRemote}. */
export interface TarTransferResult {
	success: boolean;
	/** True when tar was unavailable or failed in a way that should fall back to per-file copy. */
	fallback?: boolean;
	/** True when at least one file or directory was written to destDir before failure. */
	partialWrite?: boolean;
	/** Number of regular files extracted (set by downloadDirTarRemote on success). */
	fileCount?: number;
	/** Normalized POSIX relative paths of regular files extracted on success. */
	extractedFiles?: string[];
	error?: string;
}

/** Injectable dependencies for testing streaming tar transfers without spawning real ssh. */
export interface TarTransferDeps {
	spawn: typeof spawn;
	resolveSshPath: () => Promise<string>;
	buildSshArgs: (config: SshRemoteConfig) => string[];
	resolveControlPath: (config: SshRemoteConfig) => Promise<string | undefined>;
	tarBinary?: string;
}

const defaultTarTransferDeps: TarTransferDeps = {
	spawn,
	resolveSshPath,
	buildSshArgs: (config: SshRemoteConfig): string[] => sshRemoteManager.buildSshArgs(config),
	resolveControlPath: (config: SshRemoteConfig): Promise<string | undefined> =>
		resolveSshControlPath(config),
	tarBinary: 'tar',
};

const DEFAULT_TAR_TRANSFER_TIMEOUT_MS = 5 * 60 * 1000;
const TAR_BLOCK_SIZE = 512;
const MAX_PAX_HEADER_BYTES = 1024 * 1024;
const MAX_GNU_LONGNAME_BYTES = 64 * 1024;

function defaultValidateTarSegment(segment: string): boolean {
	if (segment === '' || segment === '.' || segment === '..') return false;
	if (segment.includes('/') || segment.includes('\0')) return false;
	return !isWindows() || normalizeRootRelativePath(segment) === segment;
}

function isAllZeroBlock(block: Buffer): boolean {
	for (let i = 0; i < block.length; i++) {
		if (block[i] !== 0) return false;
	}
	return true;
}

function readNullTerminatedUtf8(buf: Buffer, start: number, end: number): string {
	let nul = start;
	while (nul < end && buf[nul] !== 0) nul++;
	return buf.subarray(start, nul).toString('utf8');
}

function parseTarNumber(buf: Buffer, start: number, length: number): number {
	// GNU base-256 extension: high bit set on first byte.
	if ((buf[start] & 0x80) !== 0) {
		// Reject negative values (second highest bit set).
		if ((buf[start] & 0x40) !== 0) return Number.NaN;
		let value = buf[start] & 0x7f;
		for (let i = 1; i < length; i++) {
			value = value * 256 + buf[start + i];
			if (!Number.isSafeInteger(value)) return Number.NaN;
		}
		return value;
	}
	const raw = readNullTerminatedUtf8(buf, start, start + length).trim();
	if (!raw) return 0;
	if (!/^[0-7]+$/.test(raw)) return Number.NaN;
	return Number.parseInt(raw, 8);
}

function verifyTarChecksum(header: Buffer): boolean {
	const expected = parseTarNumber(header, 148, 8);
	if (!Number.isFinite(expected)) return false;
	let unsignedSum = 0;
	let signedSum = 0;
	for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
		const byte = i >= 148 && i < 156 ? 0x20 : header[i];
		unsignedSum += byte;
		signedSum += byte > 127 ? byte - 256 : byte;
	}
	return expected === unsignedSum || expected === signedSum;
}

function parsePaxRecords(data: Buffer): { path?: string; size?: number; hasLinkpath?: boolean } {
	const result: { path?: string; size?: number; hasLinkpath?: boolean } = {};
	let byteOffset = 0;
	while (byteOffset < data.length) {
		const spaceIdx = data.indexOf(0x20, byteOffset);
		if (spaceIdx < 0) break;
		const lenStr = data.subarray(byteOffset, spaceIdx).toString('ascii');
		const len = Number.parseInt(lenStr, 10);
		if (!Number.isInteger(len) || len <= 0 || byteOffset + len > data.length) break;
		const recordStr = data.subarray(spaceIdx + 1, byteOffset + len).toString('utf8');
		const eqIdx = recordStr.indexOf('=');
		if (eqIdx > 0) {
			const key = recordStr.slice(0, eqIdx);
			const value = recordStr.slice(eqIdx + 1).replace(/\n$/, '');
			if (key === 'path') {
				result.path = value;
			} else if (key === 'size') {
				const parsed = Number.parseInt(value, 10);
				if (Number.isSafeInteger(parsed) && parsed >= 0) result.size = parsed;
			} else if (key === 'linkpath') {
				result.hasLinkpath = true;
			}
		}
		byteOffset += len;
	}
	return result;
}

/**
 * Buffered async reader over a Node.js ReadableStream allowing exact byte reads
 * and direct chunked streaming into a file handle without whole-file buffering.
 */
class TarStreamReader {
	private chunks: Buffer[] = [];
	private bufferedBytes = 0;
	private ended = false;
	private streamError: Error | null = null;
	private waiter: (() => void) | null = null;

	constructor(private readonly stream: NodeJS.ReadableStream) {
		stream.on('data', (chunk: Buffer | string) => {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			if (buf.length === 0) return;
			this.chunks.push(buf);
			this.bufferedBytes += buf.length;
			if (this.bufferedBytes >= 256 * 1024 && typeof stream.pause === 'function') {
				stream.pause();
			}
			this.wake();
		});
		stream.on('end', () => {
			this.ended = true;
			this.wake();
		});
		stream.on('close', () => {
			this.ended = true;
			this.wake();
		});
		stream.on('error', (err: Error) => {
			this.streamError = err;
			this.ended = true;
			this.wake();
		});
	}

	private wake(): void {
		if (this.waiter) {
			const fn = this.waiter;
			this.waiter = null;
			fn();
		}
	}

	private async waitForData(): Promise<void> {
		if (this.bufferedBytes > 0 || this.ended) return;
		if (typeof this.stream.resume === 'function') {
			this.stream.resume();
		}
		await new Promise<void>((resolve) => {
			this.waiter = resolve;
		});
	}

	private shiftChunk(maxBytes: number): Buffer {
		const head = this.chunks[0];
		if (head.length <= maxBytes) {
			this.chunks.shift();
			this.bufferedBytes -= head.length;
			if (this.bufferedBytes < 128 * 1024 && typeof this.stream.resume === 'function') {
				this.stream.resume();
			}
			return head;
		}
		const slice = head.subarray(0, maxBytes);
		this.chunks[0] = head.subarray(maxBytes);
		this.bufferedBytes -= maxBytes;
		return slice;
	}

	/** Read `count` bytes, or `null` on clean EOF before any bytes were read. */
	async readExact(count: number, allowCleanEof = false): Promise<Buffer | null> {
		if (count === 0) return Buffer.alloc(0);
		const parts: Buffer[] = [];
		let remaining = count;
		while (remaining > 0) {
			while (this.bufferedBytes === 0) {
				if (this.streamError) throw this.streamError;
				if (this.ended) {
					if (allowCleanEof && remaining === count) return null;
					throw new Error('Unexpected end of tar stream');
				}
				await this.waitForData();
			}
			const take = this.shiftChunk(remaining);
			parts.push(take);
			remaining -= take.length;
		}
		return parts.length === 1 ? parts[0] : Buffer.concat(parts, count);
	}

	/** Stream `count` bytes directly to a sink callback without buffering the whole payload. */
	async pipeExact(count: number, onChunk: (chunk: Buffer) => Promise<void>): Promise<void> {
		let remaining = count;
		while (remaining > 0) {
			while (this.bufferedBytes === 0) {
				if (this.streamError) throw this.streamError;
				if (this.ended) throw new Error('Unexpected end of tar stream');
				await this.waitForData();
			}
			const take = this.shiftChunk(remaining);
			remaining -= take.length;
			await onChunk(take);
		}
	}

	/** Skip `count` bytes (used for 512-byte tar padding). */
	async skipExact(count: number): Promise<void> {
		let remaining = count;
		while (remaining > 0) {
			while (this.bufferedBytes === 0) {
				if (this.streamError) throw this.streamError;
				if (this.ended) throw new Error('Unexpected end of tar stream');
				await this.waitForData();
			}
			const take = this.shiftChunk(remaining);
			remaining -= take.length;
		}
	}
}

/**
 * Safely extract a POSIX USTAR/PAX/GNU-LongName tar stream into `destDir`.
 *
 * Security & budget guarantees:
 * - Rejects absolute paths (`/etc/passwd`), `..` traversal, NUL bytes, and
 *   hostile Windows segments (`C:`, `\`) BEFORE creating any directory or file.
 * - Rejects symlinks, hardlinks, FIFOs, and device nodes outright so a hostile
 *   remote archive can never escape `destDir` via link indirection.
 * - Verifies every 512-byte tar header checksum so stray SSH banners or errors
 *   are never misinterpreted as archive entries.
 * - Enforces `maxFiles`, `maxDepth`, `maxFileBytes`, and `maxTotalBytes` while
 *   streaming directly to disk (no whole-file buffering in RAM).
 */
export async function extractTarStreamSafely(
	stream: NodeJS.ReadableStream,
	destDir: string,
	options: TarStreamExtractOptions,
	state?: { wroteAny: boolean }
): Promise<{ fileCount: number; totalBytes: number; extractedFiles: string[] }> {
	const validateSegment = options.validateSegment ?? defaultValidateTarSegment;
	const resolvedDest = path.resolve(destDir);
	const resolvedDestPrefix = resolvedDest.endsWith(path.sep)
		? resolvedDest
		: `${resolvedDest}${path.sep}`;
	const reader = new TarStreamReader(stream);

	let fileCount = 0;
	let totalBytes = 0;
	let largest: { name: string; size: number } | null = null;
	let seenValidHeader = false;
	const seenFiles = new Set<string>();
	let globalPax: { path?: string; size?: number } = {};
	let nextPax: { path?: string; size?: number; hasLinkpath?: boolean } | null = null;
	let nextGnuLongName: string | null = null;

	const checkBudget = (entryName: string, entrySize: number): void => {
		if (!largest || entrySize > largest.size) {
			largest = { name: entryName, size: entrySize };
		}
		if (options.formatBudgetError) {
			const customError = options.formatBudgetError(totalBytes, largest);
			if (customError) throw new TarBudgetError(customError);
		}
		if (entrySize > options.maxFileBytes) {
			throw new TarBudgetError(
				`Archive entry ${entryName} (${entrySize} bytes) exceeds per-file limit (${options.maxFileBytes} bytes)`
			);
		}
		if (totalBytes > options.maxTotalBytes) {
			throw new TarBudgetError(
				`Archive size (${totalBytes} bytes) exceeds total limit (${options.maxTotalBytes} bytes)`
			);
		}
	};

	while (true) {
		const header = await reader.readExact(TAR_BLOCK_SIZE, true);
		if (!header) {
			if (!seenValidHeader) {
				throw new Error('Empty tar stream');
			}
			break;
		}
		if (isAllZeroBlock(header)) {
			// Standard tar trailer is two 512-byte zero blocks; consume optional second block.
			const second = await reader.readExact(TAR_BLOCK_SIZE, true);
			if (second && !isAllZeroBlock(second)) {
				throw new Error('Malformed tar archive trailer');
			}
			break;
		}
		if (!verifyTarChecksum(header)) {
			throw new Error('Invalid tar header checksum');
		}
		seenValidHeader = true;

		const headerSize = parseTarNumber(header, 124, 12);
		if (!Number.isSafeInteger(headerSize) || headerSize < 0) {
			throw new Error('Invalid tar entry size');
		}
		const typeByte = header[156];
		const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
		const padding = (TAR_BLOCK_SIZE - (headerSize % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;

		if (typeFlag === 'x' || typeFlag === 'g') {
			if (headerSize > MAX_PAX_HEADER_BYTES) {
				throw new TarSecurityError('Refusing oversized PAX extended header');
			}
			const paxBuf = (await reader.readExact(headerSize))!;
			await reader.skipExact(padding);
			const parsed = parsePaxRecords(paxBuf);
			if (typeFlag === 'g') {
				globalPax = { ...globalPax, ...parsed };
			} else {
				nextPax = parsed;
			}
			continue;
		}

		if (typeFlag === 'L') {
			if (headerSize > MAX_GNU_LONGNAME_BYTES) {
				throw new TarSecurityError('Refusing oversized GNU LongName header');
			}
			const nameBuf = (await reader.readExact(headerSize))!;
			await reader.skipExact(padding);
			nextGnuLongName = readNullTerminatedUtf8(nameBuf, 0, nameBuf.length);
			continue;
		}

		if (typeFlag === '1') {
			throw new TarHardLinkUnsupportedError(
				'Hard-link entry in remote archive requires per-file fallback'
			);
		}

		if (typeFlag === 'K' || typeFlag === '2') {
			throw new TarSecurityError(
				`Refusing unsafe link entry in remote archive (type '${typeFlag}')`
			);
		}

		if (typeFlag !== '0' && typeFlag !== '5') {
			throw new TarSecurityError(`Refusing unsupported entry type '${typeFlag}' in remote archive`);
		}

		const activePax = nextPax;
		const activeLongName = nextGnuLongName;
		nextPax = null;
		nextGnuLongName = null;

		if (activePax?.hasLinkpath) {
			throw new TarSecurityError('Refusing linkpath PAX entry in remote archive');
		}

		const magic = header.subarray(257, 262).toString('ascii');
		const rawHeaderName = readNullTerminatedUtf8(header, 0, 100);
		const rawPrefix = magic === 'ustar' ? readNullTerminatedUtf8(header, 345, 500) : '';
		const headerPath = rawPrefix ? `${rawPrefix}/${rawHeaderName}` : rawHeaderName;
		const rawPath = activePax?.path ?? activeLongName ?? headerPath;
		const entrySize = activePax?.size ?? globalPax.size ?? headerSize;

		if (!Number.isSafeInteger(entrySize) || entrySize < 0) {
			throw new Error('Invalid tar entry size');
		}
		if (rawPath.includes('\0') || rawPath.startsWith('/')) {
			throw new TarSecurityError(`Refusing unsafe tar entry path: ${rawPath}`);
		}

		let normalized = rawPath;
		while (normalized.startsWith('./')) {
			normalized = normalized.slice(2);
		}
		if (typeFlag === '5') {
			normalized = normalized.replace(/\/+$/, '');
		}

		// Root directory entry `.` or `./` is expected from `tar -cf - .`.
		if (normalized === '' || normalized === '.') {
			if (typeFlag !== '5') {
				throw new TarSecurityError(`Refusing non-directory root entry: ${rawPath}`);
			}
			if (entrySize > 0) {
				await reader.skipExact(entrySize);
				await reader.skipExact((TAR_BLOCK_SIZE - (entrySize % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE);
			}
			continue;
		}

		if (normalized.endsWith('/')) {
			throw new TarSecurityError(`Refusing trailing slash on file entry: ${rawPath}`);
		}

		const segments = normalized.split('/');
		if (!segments.every(validateSegment)) {
			throw new TarSecurityError(`Refusing a remote path outside the folder: ${normalized}`);
		}
		if (typeFlag === '5' && segments.length >= options.maxDepth) {
			throw new TarBudgetError(
				`The folder is nested ${options.maxDepth} folders deep or more, too deep to copy to this computer`
			);
		}
		if (typeFlag === '0' && segments.length - 1 >= options.maxDepth) {
			throw new TarBudgetError(
				`The folder is nested ${options.maxDepth} folders deep or more, too deep to copy to this computer`
			);
		}

		const targetPath = path.resolve(resolvedDest, ...segments);
		if (!targetPath.startsWith(resolvedDestPrefix)) {
			throw new TarSecurityError(`Refusing a remote path outside the folder: ${normalized}`);
		}

		const entryPadding = (TAR_BLOCK_SIZE - (entrySize % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;

		if (typeFlag === '5') {
			if (state) state.wroteAny = true;
			await fsPromises.mkdir(targetPath, { recursive: true });
			if (entrySize > 0) {
				await reader.skipExact(entrySize);
				await reader.skipExact(entryPadding);
			}
			continue;
		}

		// Regular file ('0')
		if (options.expectedFiles) {
			if (!options.expectedFiles.has(normalized)) {
				throw new TarManifestMismatchError(`Unexpected file in remote archive: ${normalized}`);
			}
			if (seenFiles.has(normalized)) {
				throw new TarManifestMismatchError(`Duplicate file in remote archive: ${normalized}`);
			}
		}
		seenFiles.add(normalized);

		fileCount++;
		if (fileCount > options.maxFiles) {
			throw new TarBudgetError(
				`The folder has more than ${options.maxFiles} files, too many to copy to this computer`
			);
		}
		totalBytes += entrySize;
		checkBudget(normalized, entrySize);

		if (state) state.wroteAny = true;
		await fsPromises.mkdir(path.dirname(targetPath), { recursive: true });
		const handle = await fsPromises.open(targetPath, 'w');
		try {
			await reader.pipeExact(entrySize, async (chunk) => {
				let offset = 0;
				while (offset < chunk.length) {
					const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
					offset += bytesWritten;
				}
			});
		} finally {
			await handle.close();
		}
		await reader.skipExact(entryPadding);
	}

	if (options.expectedFiles && seenFiles.size !== options.expectedFiles.size) {
		for (const expected of options.expectedFiles) {
			if (!seenFiles.has(expected)) {
				throw new TarManifestMismatchError(`Remote archive is missing expected file: ${expected}`);
			}
		}
	}

	return { fileCount, totalBytes, extractedFiles: Array.from(seenFiles) };
}

const TAR_STOP_GRACE_MS = 1000;

function stopTarChild(child: ChildProcess): void {
	stopProcess(
		{ child },
		{
			from: 'terminate',
			graceMs: TAR_STOP_GRACE_MS,
			label: 'remote-fs-tar',
		}
	);
}

/**
 * Stream a remote POSIX directory to `localDestDir` over a single SSH pipe
 * (`tar -chf - .` on the remote -> safe in-process tar validator/extractor).
 *
 * Returns `{ success: false, fallback: true }` when `tar` is unavailable on the
 * remote or fails (e.g., Windows/non-POSIX remote, broken symlink), allowing
 * callers to fall back transparently to per-file downloads. Security and budget
 * violations return `{ success: false, fallback: false }` and are never retried.
 */
export async function downloadDirTarRemote(
	remoteDir: string,
	localDestDir: string,
	sshRemote: SshRemoteConfig,
	options: TarStreamExtractOptions,
	deps: TarTransferDeps = defaultTarTransferDeps
): Promise<TarTransferResult> {
	const sshPath = await deps.resolveSshPath();
	const controlPath = await deps.resolveControlPath(sshRemote);
	const sshArgs = withControlMasterArgs(deps.buildSshArgs(sshRemote), controlPath);
	const escapedDir = shellEscapeRemotePath(remoteDir);
	// Probe `tar` availability first (exit 127 if absent / Windows cmd.exe),
	// dereference symlinks (-h) to match `find -L` + per-file copy semantics,
	// and suppress macOS AppleDouble `._*` sidecar entries.
	const remoteCommand =
		`command -v tar >/dev/null 2>&1 || exit 127; ` +
		`cd ${escapedDir} 2>/dev/null || exit 2; ` +
		`COPYFILE_DISABLE=1 tar -chf - .`;
	sshArgs.push(remoteCommand);

	return runInSshHostSlot(sshRemote, async () => {
		const child = deps.spawn(sshPath, sshArgs, {
			stdio: ['ignore', 'pipe', 'pipe'],
		});

		let stderr = '';
		let spawnError: Error | null = null;
		let timedOut = false;

		child.stderr?.setEncoding('utf8');
		child.stderr?.on('data', (chunk: string) => {
			if (stderr.length < 16384) stderr += chunk;
		});

		const exitPromise = new Promise<number | null>((resolve) => {
			child.on('error', (err) => {
				spawnError = err;
				resolve(null);
			});
			child.on('close', (code) => {
				resolve(code);
			});
		});

		const timeoutMs = options.timeoutMs ?? DEFAULT_TAR_TRANSFER_TIMEOUT_MS;
		const timer = setTimeout(() => {
			timedOut = true;
			if (!spawnError) {
				stopTarChild(child);
			}
		}, timeoutMs);
		timer.unref();

		let extractResult: { fileCount: number; totalBytes: number; extractedFiles: string[] } | null =
			null;
		let extractError: unknown = null;
		const extractState = { wroteAny: false };
		try {
			if (!child.stdout) {
				throw new Error('SSH stdout pipe unavailable');
			}
			extractResult = await extractTarStreamSafely(
				child.stdout,
				localDestDir,
				options,
				extractState
			);
		} catch (err) {
			extractError = err;
			if (!spawnError) {
				stopTarChild(child);
			}
		}

		const exitCode = await exitPromise;
		clearTimeout(timer);

		if (extractError instanceof TarHardLinkUnsupportedError) {
			return {
				success: false,
				fallback: true,
				...(extractState.wroteAny ? { partialWrite: true } : {}),
				error: extractError.message,
			};
		}

		if (
			extractError instanceof TarSecurityError ||
			extractError instanceof TarBudgetError ||
			extractError instanceof TarManifestMismatchError
		) {
			return {
				success: false,
				fallback: false,
				...(extractState.wroteAny ? { partialWrite: true } : {}),
				error: extractError.message,
			};
		}

		if (spawnError) {
			return {
				success: false,
				fallback: true,
				error: (spawnError as Error).message,
			};
		}

		if (timedOut) {
			return {
				success: false,
				fallback: true,
				...(extractState.wroteAny ? { partialWrite: true } : {}),
				error: `Remote tar download timed out after ${timeoutMs}ms`,
			};
		}

		noteSshExit(sshRemote, exitCode);

		if (exitCode !== null && isSshConnectionFailure(exitCode)) {
			return {
				success: false,
				fallback: false,
				...(extractState.wroteAny ? { partialWrite: true } : {}),
				error: describeSshUnreachable(sshRemote, stderr),
			};
		}

		if (exitCode !== 0 || extractError || !extractResult) {
			const msg =
				stderr.trim() ||
				(extractError instanceof Error ? extractError.message : undefined) ||
				`Remote tar failed with exit code ${exitCode}`;
			return {
				success: false,
				fallback: true,
				...(extractState.wroteAny ? { partialWrite: true } : {}),
				error: msg,
			};
		}

		return {
			success: true,
			fileCount: extractResult.fileCount,
			extractedFiles: extractResult.extractedFiles,
		};
	});
}

/**
 * Stream a local directory to a remote POSIX directory over a single SSH pipe
 * (`tar -chf - -C <localDir> .` | `ssh ... "tar -xf - -C <remoteDir>"`).
 *
 * Automatically signals `{ success: false, fallback: true }` when either local
 * or remote `tar` is unavailable or exits non-zero (e.g., Windows remote), so
 * callers can fall back seamlessly to the existing per-file upload path.
 */
export async function uploadDirTarRemote(
	localDir: string,
	remoteDir: string,
	sshRemote: SshRemoteConfig,
	deps: TarTransferDeps = defaultTarTransferDeps,
	timeoutMs: number = DEFAULT_TAR_TRANSFER_TIMEOUT_MS
): Promise<TarTransferResult> {
	const sshPath = await deps.resolveSshPath();
	const controlPath = await deps.resolveControlPath(sshRemote);
	const sshArgs = withControlMasterArgs(deps.buildSshArgs(sshRemote), controlPath);
	const escapedDir = shellEscapeRemotePath(remoteDir);
	const remoteCommand =
		`command -v tar >/dev/null 2>&1 || exit 127; ` +
		`mkdir -p ${escapedDir} && tar -xf - -C ${escapedDir}`;
	sshArgs.push(remoteCommand);

	return runInSshHostSlot(sshRemote, async () => {
		const tarBin = deps.tarBinary ?? 'tar';
		const tarProc = deps.spawn(tarBin, ['-chf', '-', '-C', localDir, '.'], {
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, COPYFILE_DISABLE: '1' },
		});
		const sshProc = deps.spawn(sshPath, sshArgs, {
			stdio: ['pipe', 'ignore', 'pipe'],
		});

		let tarStderr = '';
		let sshStderr = '';
		let tarSpawnError: Error | null = null;
		let sshSpawnError: Error | null = null;
		let timedOut = false;

		tarProc.stderr?.setEncoding('utf8');
		tarProc.stderr?.on('data', (chunk: string) => {
			if (tarStderr.length < 16384) tarStderr += chunk;
		});
		sshProc.stderr?.setEncoding('utf8');
		sshProc.stderr?.on('data', (chunk: string) => {
			if (sshStderr.length < 16384) sshStderr += chunk;
		});

		// Ignore EPIPE when the remote ssh exits early (e.g., exit 127 when remote lacks tar).
		sshProc.stdin?.on('error', () => {
			if (!tarSpawnError) {
				stopTarChild(tarProc);
			}
		});
		tarProc.stdout?.on('error', () => {
			if (!sshSpawnError) {
				stopTarChild(sshProc);
			}
		});

		if (tarProc.stdout && sshProc.stdin) {
			tarProc.stdout.pipe(sshProc.stdin);
		}

		const tarExitPromise = new Promise<number | null>((resolve) => {
			tarProc.on('error', (err) => {
				tarSpawnError = err;
				sshProc.stdin?.end();
				if (!sshSpawnError) {
					stopTarChild(sshProc);
				}
				resolve(null);
			});
			tarProc.on('close', (code) => {
				if (code !== 0) {
					sshProc.stdin?.end();
				}
				resolve(code);
			});
		});

		const sshExitPromise = new Promise<number | null>((resolve) => {
			sshProc.on('error', (err) => {
				sshSpawnError = err;
				if (!tarSpawnError) {
					stopTarChild(tarProc);
				}
				resolve(null);
			});
			sshProc.on('close', (code) => {
				if (code !== 0 && !tarSpawnError) {
					stopTarChild(tarProc);
				}
				resolve(code);
			});
		});

		const timer = setTimeout(() => {
			timedOut = true;
			if (!tarSpawnError) {
				stopTarChild(tarProc);
			}
			if (!sshSpawnError) {
				stopTarChild(sshProc);
			}
		}, timeoutMs);
		timer.unref();

		const [tarCode, sshCode] = await Promise.all([tarExitPromise, sshExitPromise]);
		clearTimeout(timer);

		if (timedOut) {
			return {
				success: false,
				fallback: true,
				error: `Remote tar upload timed out after ${timeoutMs}ms`,
			};
		}

		const spawnErr = (tarSpawnError ?? sshSpawnError) as Error | null;
		if (spawnErr) {
			return {
				success: false,
				fallback: true,
				error: spawnErr.message,
			};
		}

		noteSshExit(sshRemote, sshCode);

		if (sshCode !== null && isSshConnectionFailure(sshCode)) {
			return {
				success: false,
				fallback: false,
				error: describeSshUnreachable(sshRemote, sshStderr),
			};
		}

		if (tarCode !== 0 || sshCode !== 0) {
			return {
				success: false,
				fallback: true,
				error:
					sshStderr.trim() ||
					tarStderr.trim() ||
					`Streaming tar upload failed (tar=${tarCode}, ssh=${sshCode})`,
			};
		}

		invalidateGitignoreCache(sshRemote.id, remoteDir);
		return { success: true };
	});
}
