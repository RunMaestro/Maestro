/**
 * Remote Git Execution Utilities
 *
 * Provides functionality to execute git commands on remote hosts via SSH
 * when a session is configured for remote execution.
 *
 * These utilities enable worktree management and other git operations
 * when a session is running on a remote host.
 */

import { SshRemoteConfig } from '../../shared/types';
import { execFileNoThrow, ExecResult } from './execFile';
import { buildSshCommand, execSshCommand, RemoteCommandOptions } from './ssh-command-builder';
import { logger } from './logger';
import { isWorktreeAlreadyUsedError, parseWorktreePathForBranch } from '../../shared/gitUtils';
import { shellEscape, shellEscapeRemotePath } from './shell-escape';
import { createKeyedWriteQueue } from '../../shared/keyedWriteQueue';
import { yieldToEventLoop } from './concurrency';
import { withSshControlPool } from '../../shared/sshControlPool';

const LOG_CONTEXT = '[RemoteGit]';

/**
 * Options for remote git execution
 */
export interface RemoteGitOptions {
	/** SSH remote configuration */
	sshRemote: SshRemoteConfig;
	/** Working directory on the remote host */
	remoteCwd?: string;
	/** Kill the SSH invocation after this many milliseconds */
	timeout?: number;
	/** Extra environment for the remote git, merged over the remote's `remoteEnv` */
	env?: Record<string, string>;
	/**
	 * Retry once if the OpenSSH ControlMaster socket is stale.
	 * Defaults to `false` so arbitrary git mutations are never replayed.
	 * Pass `true` only for idempotent read-only git queries.
	 */
	retryOnStale?: boolean;
}

/**
 * Result wrapper for remote git operations.
 * Includes success/failure status and optional error message.
 */
export interface RemoteGitResult<T> {
	/** Whether the operation succeeded */
	success: boolean;
	/** The result data (if success is true) */
	data?: T;
	/** Error message (if success is false) */
	error?: string;
}

/**
 * Execute a git command on a remote host via SSH.
 *
 * @param args Git command arguments (e.g., ['status', '--porcelain'])
 * @param options SSH remote configuration and optional remote working directory
 * @returns Execution result with stdout, stderr, and exit code
 */
export async function execGitRemote(
	args: string[],
	options: RemoteGitOptions
): Promise<ExecResult> {
	const { sshRemote, remoteCwd, timeout, env, retryOnStale } = options;

	if (!remoteCwd) {
		logger.warn('No remote working directory specified for git command', LOG_CONTEXT);
	}

	return withSshControlPool(
		sshRemote,
		async (controlPath) => {
			// Build the remote command options (skip nvm/fnm scan: git does not live in nvm)
			const remoteOptions: RemoteCommandOptions = {
				command: 'git',
				args,
				cwd: remoteCwd,
				// Pass any remote environment variables from the SSH config
				env: env ? { ...(sshRemote.remoteEnv ?? {}), ...env } : sshRemote.remoteEnv,
				includeNodeVersionManagers: false,
				...(controlPath ? { controlPath } : {}),
			};

			// Build the SSH command
			const sshCommand = await buildSshCommand(sshRemote, remoteOptions);

			logger.debug(`Executing remote git command: ${args.join(' ')}`, LOG_CONTEXT, {
				host: sshRemote.host,
				cwd: remoteCwd,
			});

			// Execute the SSH command
			const result = await execSshCommand(sshRemote, sshCommand, timeout ? { timeout } : undefined);

			if (result.exitCode !== 0) {
				logger.debug(`Remote git command failed: ${result.stderr}`, LOG_CONTEXT, {
					exitCode: result.exitCode,
					args,
				});
			}

			return result;
		},
		{ retryOnStale: retryOnStale === true }
	);
}

/**
 * Execute a git command either locally or remotely based on the SSH configuration.
 *
 * This is a convenience function that dispatches to either local or remote execution.
 *
 * @param args Git command arguments
 * @param localCwd Local working directory (used for local execution)
 * @param sshRemote Optional SSH remote configuration (triggers remote execution if provided)
 * @param remoteCwd Remote working directory (required for remote execution)
 * @returns Execution result
 */
/**
 * Git repository-location environment variables exported to hooks and child
 * processes that would override `cwd` repository discovery and redirect git
 * commands to a different repository.
 */
const GIT_REPO_LOCATION_ENV_VARS = [
	'GIT_DIR',
	'GIT_WORK_TREE',
	'GIT_COMMON_DIR',
	'GIT_INDEX_FILE',
	'GIT_OBJECT_DIRECTORY',
	'GIT_ALTERNATE_OBJECT_DIRECTORIES',
	'GIT_IMPLICIT_WORK_TREE',
	'GIT_GRAFT_FILE',
	'GIT_SHALLOW_FILE',
	'GIT_PREFIX',
	'GIT_SUPER_PREFIX',
	'GIT_NAMESPACE',
	'GIT_QUARANTINE_PATH',
] as const;

const GIT_REPO_LOCATION_ENV_SET: ReadonlySet<string> = new Set(GIT_REPO_LOCATION_ENV_VARS);

// Memoized clean env snapshots for hot-path local git spawns. Avoids cloning
// `Object.entries(process.env)` on every background `execGitReadOnly` poll.
// Invalidated whenever PATH changes, a TTL expires, or any GIT_* repo var is
// present in `process.env` (e.g. git hook invocations or tests mutating env).
const ENV_MEMO_TTL_MS = 10_000;
let memoizedEnvAt = 0;
let memoizedPathValue: string | undefined;
let memoizedBaseScrubbedEnv: NodeJS.ProcessEnv | null = null;
let memoizedBaseReadOnlyEnv: NodeJS.ProcessEnv | null = null;

function hasInheritedGitRepoEnv(): boolean {
	for (let i = 0; i < GIT_REPO_LOCATION_ENV_VARS.length; i++) {
		if (process.env[GIT_REPO_LOCATION_ENV_VARS[i]] !== undefined) {
			return true;
		}
	}
	return false;
}

function getMemoizedLocalGitEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
	const now = Date.now();
	const currentPath = process.env.PATH;
	if (
		!memoizedBaseScrubbedEnv ||
		!memoizedBaseReadOnlyEnv ||
		currentPath !== memoizedPathValue ||
		now - memoizedEnvAt >= ENV_MEMO_TTL_MS
	) {
		const scrubbed = scrubGitRepoEnv(process.env);
		memoizedBaseScrubbedEnv = scrubbed;
		memoizedBaseReadOnlyEnv = { ...scrubbed, ...NO_OPTIONAL_LOCKS_ENV };
		memoizedPathValue = currentPath;
		memoizedEnvAt = now;
	}
	if (extraEnv === NO_OPTIONAL_LOCKS_ENV) return memoizedBaseReadOnlyEnv;
	if (!extraEnv) return memoizedBaseScrubbedEnv;
	return { ...memoizedBaseScrubbedEnv, ...extraEnv };
}

/**
 * Copy `baseEnv` with inherited Git repository-location variables removed so
 * local `git` commands always discover the repository from their explicit `cwd`.
 */
export function scrubGitRepoEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	extraEnv?: Record<string, string>
): NodeJS.ProcessEnv {
	const cleaned: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (!GIT_REPO_LOCATION_ENV_SET.has(key.toUpperCase())) {
			cleaned[key] = value;
		}
	}
	if (extraEnv) {
		Object.assign(cleaned, extraEnv);
	}
	return cleaned;
}

export async function execGit(
	args: string[],
	localCwd: string,
	sshRemote?: SshRemoteConfig | null,
	remoteCwd?: string,
	options: { timeout?: number; env?: Record<string, string>; retryOnStale?: boolean } = {}
): Promise<ExecResult> {
	const { timeout, env, retryOnStale } = options;
	if (sshRemote) {
		return execGitRemote(args, {
			sshRemote,
			remoteCwd,
			...(timeout ? { timeout } : {}),
			...(env ? { env } : {}),
			...(retryOnStale ? { retryOnStale } : {}),
		});
	}

	// Local execution. Strip inherited repository-location variables (such as
	// GIT_DIR / GIT_WORK_TREE from a git hook) so git always resolves `localCwd`.
	const hasInheritedRepoEnv = hasInheritedGitRepoEnv();
	if (!timeout && !env && !hasInheritedRepoEnv) return execFileNoThrow('git', args, localCwd);
	const resolvedEnv = hasInheritedRepoEnv
		? scrubGitRepoEnv(process.env, env)
		: env
			? getMemoizedLocalGitEnv(env)
			: undefined;
	return execFileNoThrow('git', args, localCwd, {
		...(timeout ? { timeout } : {}),
		...(resolvedEnv ? { env: resolvedEnv } : {}),
	});
}

/**
 * How long a background read-only git query (the git indicator's status,
 * branch and numstat polls) may run before the caller gets a timeout instead
 * of an answer. A repo in an iCloud Drive / file-provider folder blocks every
 * `git status` on the OS downloading offloaded files, which can take minutes.
 */
export const READ_ONLY_GIT_TIMEOUT_MS = 20_000;

/** Same text `execFileNoThrow` appends to stderr when it kills a timed-out child. */
const timeoutResult = (timeoutMs: number): ExecResult => ({
	stdout: '',
	stderr: `ETIMEDOUT: process timed out after ${timeoutMs}ms`,
	exitCode: 'ETIMEDOUT',
});

/** True when a git result is a timeout rather than an answer from git. */
export function isGitTimeout(result: ExecResult): boolean {
	return result.exitCode === 'ETIMEDOUT';
}

// One live process per (host, folder, command). Entries are removed when the
// git process actually exits, not when a caller gives up on it, so a process
// that ignores its kill signal still blocks new spawns for that folder.
const readOnlyGitInFlight = new Map<string, Promise<ExecResult>>();
const readOnlyGitStarts = createKeyedWriteQueue();

/**
 * Disables git's optional locks (the index refresh `git status` writes back).
 * Equivalent to `git --no-optional-locks`, but set through the environment
 * because the flag is a hard "unknown option" error before git 2.15, which an
 * older SSH host would turn into an empty status (a false "clean"), while the
 * variable is simply ignored there.
 */
const NO_OPTIONAL_LOCKS_ENV = { GIT_OPTIONAL_LOCKS: '0' } as const;

/**
 * Run a read-only git query that the UI polls in the background.
 *
 * Three things `execGit` does not do, each of which a slow folder needs:
 * - No optional locks (`GIT_OPTIONAL_LOCKS=0`), so the query never takes
 *   `.git/index.lock` and cannot fight the agent's own git commands for it.
 * - A timeout: the child is killed and the caller gets an `ETIMEDOUT` result.
 * - Single-flight per folder: a caller that arrives while the same query is
 *   still running joins it instead of spawning another. Without this, every
 *   poll tick on a folder where git hangs adds one more stuck process.
 *
 * Callers always settle within `timeoutMs`, even if the child has not exited
 * yet; later callers keep joining that child until it does.
 */
export async function execGitReadOnly(
	args: string[],
	localCwd: string,
	sshRemote?: SshRemoteConfig | null,
	remoteCwd?: string,
	timeoutMs: number = READ_ONLY_GIT_TIMEOUT_MS
): Promise<ExecResult> {
	const key = [sshRemote?.id ?? '', sshRemote ? (remoteCwd ?? '') : localCwd, ...args].join('\0');
	let run = readOnlyGitInFlight.get(key);
	if (!run) {
		const capturedArgs = [...args];
		// Serialize only synchronous starts, yielding between them so a large
		// poll fan-out cannot monopolize the main thread that serves tab actions.
		// Wrapping the promise releases the queue before slow git/SSH I/O ends.
		run = readOnlyGitStarts
			.enqueue('start', async () => {
				await yieldToEventLoop();
				return {
					pending: execGit(capturedArgs, localCwd, sshRemote, remoteCwd, {
						timeout: timeoutMs,
						env: NO_OPTIONAL_LOCKS_ENV,
						retryOnStale: true,
					}),
				};
			})
			.then(({ pending }) => pending)
			.finally(() => {
				readOnlyGitInFlight.delete(key);
			});
		readOnlyGitInFlight.set(key, run);
	}

	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<ExecResult>((resolve) => {
		timer = setTimeout(() => resolve(timeoutResult(timeoutMs)), timeoutMs);
	});
	try {
		return await Promise.race([run, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Options for `execShellRemote`.
 */
export interface RemoteShellOptions {
	/** Working directory on the remote host */
	cwd?: string;
	/** Extra environment variables, merged over the SSH config's `remoteEnv` */
	env?: Record<string, string>;
	/** Timeout in milliseconds for the whole SSH invocation */
	timeoutMs?: number;
	/**
	 * Whether to run the dynamic Node version-manager PATH scan (`nvm`/`fnm`).
	 * Defaults to `true` so user-authored scripts (such as worktree setup
	 * scripts running `npm ci`) keep nvm/fnm on PATH. Pass `false` explicitly
	 * at system-only probe callers.
	 */
	includeNodeVersionManagers?: boolean;
	/**
	 * Retry once if the OpenSSH ControlMaster socket is stale.
	 * Defaults to `false` so arbitrary shell mutations are never replayed.
	 * Pass `true` only for idempotent read-only shell probes.
	 */
	retryOnStale?: boolean;
}

/**
 * Execute a shell command on a remote host via SSH.
 *
 * @param shellCommand The shell command to execute on the remote
 * @param sshRemote SSH remote configuration
 * @param options Optional remote cwd, extra env, timeout, PATH scan, and stale-socket retry
 * @returns Execution result
 */
export async function execShellRemote(
	shellCommand: string,
	sshRemote: SshRemoteConfig,
	options?: RemoteShellOptions
): Promise<ExecResult> {
	// Keep `env` undefined when there's nothing to set so the SSH command builder
	// doesn't prepend an empty `env` prefix to the remote command.
	const mergedEnv = options?.env
		? { ...(sshRemote.remoteEnv ?? {}), ...options.env }
		: sshRemote.remoteEnv;

	return withSshControlPool(
		sshRemote,
		async (controlPath) => {
			const remoteOptions: RemoteCommandOptions = {
				command: 'sh',
				args: ['-c', shellCommand],
				cwd: options?.cwd,
				env: mergedEnv,
				includeNodeVersionManagers: options?.includeNodeVersionManagers ?? true,
				...(controlPath ? { controlPath } : {}),
			};

			const sshCommand = await buildSshCommand(sshRemote, remoteOptions);
			return execSshCommand(
				sshRemote,
				sshCommand,
				options?.timeoutMs ? { timeout: options.timeoutMs } : undefined
			);
		},
		{ retryOnStale: options?.retryOnStale === true }
	);
}

/**
 * Internal wrapper for system-only remote shell probes in this module.
 * Explicitly skips Node version-manager PATH scanning (`nvm`/`fnm`) and lets
 * read-only callers opt in to `retryOnStale`.
 */
async function execRemoteShellCommand(
	shellCommand: string,
	sshRemote: SshRemoteConfig,
	options?: { retryOnStale?: boolean }
): Promise<ExecResult> {
	return execShellRemote(shellCommand, sshRemote, {
		includeNodeVersionManagers: false,
		retryOnStale: options?.retryOnStale === true,
	});
}

/**
 * Unambiguous section marker separating sub-command outputs in a single
 * batched {@link pollGitStatusRemote} SSH invocation.
 */
export const REMOTE_GIT_POLL_MARKER = '__MAESTRO_GIT_POLL_7F3A9C__';

/**
 * Combined result of a single batched remote git poll (`status --porcelain=v1 -b`,
 * `remote get-url origin`, and optionally `diff --numstat`).
 */
export interface RemoteGitPollResult {
	statusStdout: string;
	statusStderr: string;
	statusExitCode: number;
	remoteStdout: string;
	remoteExitCode: number;
	numstatStdout?: string;
	numstatExitCode?: number;
	timedOut?: boolean;
}

/**
 * Parse the sentinel-delimited stdout produced by {@link pollGitStatusRemote}.
 */
export function parseRemoteGitPollOutput(
	stdout: string,
	includeNumstat: boolean
): RemoteGitPollResult | null {
	const normalized = stdout.replace(/\r\n/g, '\n');
	const statusRcTag = `\n${REMOTE_GIT_POLL_MARKER}:STATUS_RC:`;
	const remoteTag = `\n${REMOTE_GIT_POLL_MARKER}:REMOTE\n`;
	const remoteRcTag = `\n${REMOTE_GIT_POLL_MARKER}:REMOTE_RC:`;

	const statusRcIdx = normalized.indexOf(statusRcTag);
	if (statusRcIdx < 0) return null;

	const statusStdout = normalized.slice(0, statusRcIdx);
	const statusRcEnd = normalized.indexOf('\n', statusRcIdx + statusRcTag.length);
	if (statusRcEnd < 0) return null;
	const statusExitCode = Number.parseInt(
		normalized.slice(statusRcIdx + statusRcTag.length, statusRcEnd).trim(),
		10
	);

	const remoteIdx = normalized.indexOf(remoteTag, statusRcEnd);
	if (remoteIdx < 0) return null;
	// Text between STATUS_RC line and REMOTE marker is captured status stderr (only populated when s_rc != 0).
	const statusStderr = normalized.slice(statusRcEnd + 1, remoteIdx);

	const remoteStart = remoteIdx + remoteTag.length;
	const remoteRcIdx = normalized.indexOf(remoteRcTag, remoteStart);
	if (remoteRcIdx < 0) return null;
	const remoteStdout = normalized.slice(remoteStart, remoteRcIdx);
	const remoteRcEnd = normalized.indexOf('\n', remoteRcIdx + remoteRcTag.length);
	const remoteRcSlice =
		remoteRcEnd >= 0
			? normalized.slice(remoteRcIdx + remoteRcTag.length, remoteRcEnd)
			: normalized.slice(remoteRcIdx + remoteRcTag.length);
	const remoteExitCode = Number.parseInt(remoteRcSlice.trim(), 10);

	const result: RemoteGitPollResult = {
		statusStdout,
		statusStderr,
		statusExitCode: Number.isFinite(statusExitCode) ? statusExitCode : 1,
		remoteStdout,
		remoteExitCode: Number.isFinite(remoteExitCode) ? remoteExitCode : 1,
	};

	if (includeNumstat) {
		const numstatTag = `\n${REMOTE_GIT_POLL_MARKER}:NUMSTAT\n`;
		const numstatRcTag = `\n${REMOTE_GIT_POLL_MARKER}:NUMSTAT_RC:`;
		const searchFrom = remoteRcEnd >= 0 ? remoteRcEnd : remoteRcIdx + remoteRcTag.length;
		const numstatIdx = normalized.indexOf(numstatTag, searchFrom);
		if (numstatIdx < 0) return null;
		const numstatStart = numstatIdx + numstatTag.length;
		const numstatRcIdx = normalized.indexOf(numstatRcTag, numstatStart);
		if (numstatRcIdx < 0) return null;
		const numstatStdout = normalized.slice(numstatStart, numstatRcIdx);
		const numstatRcEnd = normalized.indexOf('\n', numstatRcIdx + numstatRcTag.length);
		const numstatRcSlice =
			numstatRcEnd >= 0
				? normalized.slice(numstatRcIdx + numstatRcTag.length, numstatRcEnd)
				: normalized.slice(numstatRcIdx + numstatRcTag.length);
		const numstatExitCode = Number.parseInt(numstatRcSlice.trim(), 10);
		result.numstatStdout = numstatStdout;
		result.numstatExitCode = Number.isFinite(numstatExitCode) ? numstatExitCode : 1;
	}

	return result;
}

const readOnlyGitPollInFlight = new Map<string, Promise<RemoteGitPollResult>>();

/**
 * Build the POSIX `/bin/sh` script executed by {@link pollGitStatusRemote}.
 *
 * Runs `git status --porcelain=v1 -b`, `git remote get-url origin`, and
 * optionally `git diff --numstat` concurrently inside background subshells,
 * capturing stdout, stderr, and exit codes into a temporary directory cleaned
 * up by `trap`, then emits the framed sentinel output after `wait`.
 */
export function buildRemoteGitPollScript(includeNumstat: boolean): string {
	const parts = [
		'__d=$(mktemp -d "${TMPDIR:-/tmp}/maestro-gp.XXXXXX" 2>/dev/null || mktemp -d) || exit 1',
		'trap \'rm -rf "$__d"\' EXIT',
		"trap 'exit 129' HUP",
		"trap 'exit 130' INT",
		"trap 'exit 143' TERM",
		'( git status --porcelain=v1 -b >"$__d/s.out" 2>"$__d/s.err"; printf \'%d\' "$?" >"$__d/s.rc" ) &',
		'( git remote get-url origin >"$__d/r.out" 2>/dev/null; printf \'%d\' "$?" >"$__d/r.rc" ) &',
	];
	if (includeNumstat) {
		parts.push(
			'( git diff --numstat >"$__d/n.out" 2>/dev/null; printf \'%d\' "$?" >"$__d/n.rc" ) &'
		);
	}
	parts.push(
		'wait',
		'__s_rc=$(cat "$__d/s.rc" 2>/dev/null || printf 1)',
		'__r_rc=$(cat "$__d/r.rc" 2>/dev/null || printf 1)',
		'cat "$__d/s.out" 2>/dev/null',
		`printf '\\n${REMOTE_GIT_POLL_MARKER}:STATUS_RC:%s\\n' "$__s_rc"`,
		'if [ "$__s_rc" -ne 0 ]; then cat "$__d/s.err" 2>/dev/null; fi',
		`printf '\\n${REMOTE_GIT_POLL_MARKER}:REMOTE\\n'`,
		'cat "$__d/r.out" 2>/dev/null',
		`printf '\\n${REMOTE_GIT_POLL_MARKER}:REMOTE_RC:%s\\n' "$__r_rc"`
	);
	if (includeNumstat) {
		parts.push(
			'__n_rc=$(cat "$__d/n.rc" 2>/dev/null || printf 1)',
			`printf '\\n${REMOTE_GIT_POLL_MARKER}:NUMSTAT\\n'`,
			'cat "$__d/n.out" 2>/dev/null',
			`printf '\\n${REMOTE_GIT_POLL_MARKER}:NUMSTAT_RC:%s\\n' "$__n_rc"`
		);
	}
	parts.push('exit 0');
	return parts.join('\n');
}

/**
 * Poll git status (`--porcelain=v1 -b`), `origin` remote URL, and optionally
 * `diff --numstat` on a remote host in a **single** batched SSH invocation.
 *
 * Uses `GIT_OPTIONAL_LOCKS=0`, single-flight coalescing, stale ControlMaster
 * replay, and the same timeout deadline as {@link execGitReadOnly}.
 */
export async function pollGitStatusRemote(
	remoteCwd: string,
	sshRemote: SshRemoteConfig,
	options: { includeNumstat?: boolean; timeoutMs?: number } = {}
): Promise<RemoteGitPollResult> {
	const includeNumstat = options.includeNumstat === true;
	const timeoutMs = options.timeoutMs ?? READ_ONLY_GIT_TIMEOUT_MS;
	const key = [sshRemote.id, remoteCwd, includeNumstat ? '1' : '0'].join('\0');

	let run = readOnlyGitPollInFlight.get(key);
	if (!run) {
		const pollScript = buildRemoteGitPollScript(includeNumstat);

		run = readOnlyGitStarts
			.enqueue('start', async () => {
				await yieldToEventLoop();
				return {
					pending: execShellRemote(pollScript, sshRemote, {
						cwd: remoteCwd,
						env: NO_OPTIONAL_LOCKS_ENV,
						timeoutMs,
						includeNodeVersionManagers: false,
						retryOnStale: true,
					}).then((res): RemoteGitPollResult => {
						if (isGitTimeout(res)) {
							return {
								statusStdout: '',
								statusStderr: res.stderr,
								statusExitCode: 1,
								remoteStdout: '',
								remoteExitCode: 1,
								...(includeNumstat ? { numstatStdout: '', numstatExitCode: 1 } : {}),
								timedOut: true,
							};
						}
						if (res.exitCode === 0) {
							const parsed = parseRemoteGitPollOutput(res.stdout, includeNumstat);
							if (parsed) return parsed;
						}
						return {
							statusStdout: '',
							statusStderr: res.stderr || 'Failed to poll remote git status',
							statusExitCode: typeof res.exitCode === 'number' ? res.exitCode : 1,
							remoteStdout: '',
							remoteExitCode: 1,
							...(includeNumstat ? { numstatStdout: '', numstatExitCode: 1 } : {}),
						};
					}),
				};
			})
			.then(({ pending }) => pending)
			.finally(() => {
				readOnlyGitPollInFlight.delete(key);
			});
		readOnlyGitPollInFlight.set(key, run);
	}

	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<RemoteGitPollResult>((resolve) => {
		timer = setTimeout(
			() =>
				resolve({
					statusStdout: '',
					statusStderr: `ETIMEDOUT: process timed out after ${timeoutMs}ms`,
					statusExitCode: 1,
					remoteStdout: '',
					remoteExitCode: 1,
					...(includeNumstat ? { numstatStdout: '', numstatExitCode: 1 } : {}),
					timedOut: true,
				}),
			timeoutMs
		);
	});
	try {
		return await Promise.race([run, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Worktree info result from remote host.
 */
export interface RemoteWorktreeInfo extends Record<string, unknown> {
	exists: boolean;
	isWorktree: boolean;
	currentBranch?: string;
	repoRoot?: string;
}

/**
 * Get information about a worktree at a given path on a remote host.
 *
 * @param worktreePath Path to the worktree on the remote host
 * @param sshRemote SSH remote configuration
 * @returns Worktree information
 */
export async function worktreeInfoRemote(
	worktreePath: string,
	sshRemote: SshRemoteConfig
): Promise<RemoteGitResult<RemoteWorktreeInfo>> {
	// Single batched SSH probe replacing 6 sequential round trips (test -d,
	// --is-inside-work-tree, --git-dir, --git-common-dir, --abbrev-ref HEAD,
	// and repoRoot resolution).
	const escapedPath = shellEscapeRemotePath(worktreePath);
	const probeScript = [
		`wt=${escapedPath}`,
		'if [ ! -d "$wt" ]; then printf "NOT_EXISTS\\n"; exit 0; fi',
		'cd "$wt" 2>/dev/null || { printf "NOT_EXISTS\\n"; exit 0; }',
		'inside=$(git rev-parse --is-inside-work-tree 2>/dev/null) || { printf "NOT_GIT\\n"; exit 0; }',
		'[ "$inside" = "true" ] || { printf "NOT_GIT\\n"; exit 0; }',
		'gdir=$(git rev-parse --git-dir 2>/dev/null) || { printf "GIT_DIR_ERR\\n"; exit 0; }',
		'gcommon=$(git rev-parse --git-common-dir 2>/dev/null) || gcommon="$gdir"',
		'branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)',
		'if [ "$gdir" != "$gcommon" ] && [ -n "$gcommon" ]; then',
		'  root=$(dirname "$(cd "$gcommon" && pwd)" 2>/dev/null || true)',
		'else',
		'  root=$(git rev-parse --show-toplevel 2>/dev/null || true)',
		'fi',
		'printf "OK\\n%s\\n%s\\n%s\\n%s\\n" "$gdir" "$gcommon" "$branch" "$root"',
	].join('\n');

	const result = await execRemoteShellCommand(probeScript, sshRemote, { retryOnStale: true });

	if (result.exitCode !== 0) {
		return {
			success: false,
			error: result.stderr || 'Failed to check path existence',
		};
	}

	const lines = result.stdout.replace(/\r/g, '').split('\n');
	const status = lines[0]?.trim();

	if (status === 'NOT_EXISTS') {
		return {
			success: true,
			data: { exists: false, isWorktree: false },
		};
	}

	if (status === 'NOT_GIT') {
		return {
			success: true,
			data: { exists: true, isWorktree: false },
		};
	}

	if (status === 'GIT_DIR_ERR' || status !== 'OK') {
		return {
			success: false,
			error: 'Failed to get git directory',
		};
	}

	const gitDir = lines[1]?.trim() ?? '';
	const gitCommonDir = lines[2]?.trim() || gitDir;
	const rawBranch = lines[3]?.trim();
	const rawRepoRoot = lines[4]?.trim();
	const isWorktree = gitDir !== gitCommonDir;

	return {
		success: true,
		data: {
			exists: true,
			isWorktree,
			currentBranch: rawBranch || undefined,
			repoRoot: rawRepoRoot || undefined,
		},
	};
}

/**
 * Worktree setup result.
 */
export interface RemoteWorktreeSetupResult extends Record<string, unknown> {
	success: boolean;
	error?: string;
	created?: boolean;
	currentBranch?: string;
	requestedBranch?: string;
	branchMismatch?: boolean;
	/** True when the branch was already attached to a worktree on disk. */
	alreadyExisted?: boolean;
	/** Path of the existing worktree when alreadyExisted is true. */
	existingPath?: string;
}

/** Section markers for {@link worktreeSetupRemote} single-call pre-flight probe. */
export const WORKTREE_SETUP_STATUS_MARKER = '__MAESTRO_WT_STATUS__';
export const WORKTREE_SETUP_BRANCH_MARKER = '__MAESTRO_WT_BRANCH__';
export const WORKTREE_SETUP_BRANCH_EXISTS_MARKER = '__MAESTRO_WT_BRANCH_EXISTS__';
const WORKTREE_EXISTS_MARKER = '__MAESTRO_WT_EXISTS__';

export type WorktreeSetupPreFlightProbe =
	| { kind: 'nested' }
	| { kind: 'different-repo' }
	| { kind: 'non-empty-non-git' }
	| { kind: 'existing-worktree'; currentBranch: string }
	| { kind: 'empty-dir'; branchExists: boolean }
	| { kind: 'create'; branchExists: boolean };

/**
 * Parse section-delimited output from the {@link worktreeSetupRemote} batched
 * pre-flight probe script.
 *
 * Uses fixed-record positional parsing after each section marker so a branch
 * literally named `__MAESTRO_WT_BRANCH__` (or any other marker string) is read
 * verbatim as the branch record rather than mistaken for a section header.
 */
export function parseWorktreeSetupPreFlightOutput(
	stdout: string
): WorktreeSetupPreFlightProbe | null {
	const lines = stdout.replace(/\r/g, '').split('\n');
	const statusMarkerIdx = lines.indexOf(WORKTREE_SETUP_STATUS_MARKER);
	if (statusMarkerIdx < 0 || statusMarkerIdx + 1 >= lines.length) {
		return null;
	}

	const status = lines[statusMarkerIdx + 1].trim();
	switch (status) {
		case 'NESTED':
			return { kind: 'nested' };
		case 'DIFFERENT_REPO':
			return { kind: 'different-repo' };
		case 'NON_EMPTY_NON_GIT':
			return { kind: 'non-empty-non-git' };
		case 'EXISTING_WORKTREE': {
			const branchMarkerIdx = lines.indexOf(WORKTREE_SETUP_BRANCH_MARKER, statusMarkerIdx + 2);
			const currentBranch =
				branchMarkerIdx >= 0 && branchMarkerIdx + 1 < lines.length
					? lines[branchMarkerIdx + 1].trim()
					: '';
			return {
				kind: 'existing-worktree',
				currentBranch,
			};
		}
		case 'EMPTY_DIR': {
			const existsMarkerIdx = lines.indexOf(
				WORKTREE_SETUP_BRANCH_EXISTS_MARKER,
				statusMarkerIdx + 2
			);
			const rawExists =
				existsMarkerIdx >= 0 && existsMarkerIdx + 1 < lines.length
					? lines[existsMarkerIdx + 1].trim()
					: '';
			return {
				kind: 'empty-dir',
				branchExists: rawExists === '1',
			};
		}
		case 'CREATE': {
			const existsMarkerIdx = lines.indexOf(
				WORKTREE_SETUP_BRANCH_EXISTS_MARKER,
				statusMarkerIdx + 2
			);
			const rawExists =
				existsMarkerIdx >= 0 && existsMarkerIdx + 1 < lines.length
					? lines[existsMarkerIdx + 1].trim()
					: '';
			return {
				kind: 'create',
				branchExists: rawExists === '1',
			};
		}
		default:
			return null;
	}
}

/**
 * Look up the worktree path currently checked out on the given branch by
 * running `git worktree list --porcelain` and verifying directory existence
 * in a single batched SSH shell invocation.
 *
 * Stale registrations (where the directory was removed manually without
 * `git worktree prune`) are filtered out by the in-script `[ -d ]` check so
 * callers never get a path that points at nothing.
 *
 * @returns Absolute worktree path on the remote, or null if not found / stale
 */
async function findRemoteWorktreeForBranch(
	mainRepoCwd: string,
	branchName: string,
	sshRemote: SshRemoteConfig
): Promise<string | null> {
	const escapedMain = shellEscapeRemotePath(mainRepoCwd);
	const probeScript = [
		`cd ${escapedMain} 2>/dev/null || exit 1`,
		'porcelain=$(git worktree list --porcelain 2>/dev/null) || exit 1',
		`printf '%s\\n${WORKTREE_EXISTS_MARKER}\\n' "$porcelain"`,
		'printf "%s\\n" "$porcelain" | while IFS= read -r line; do',
		'  case "$line" in',
		'    "worktree "*)',
		'      p=${line#worktree }',
		'      if [ -d "$p" ]; then printf "1\\t%s\\n" "$p"; else printf "0\\t%s\\n" "$p"; fi',
		'      ;;',
		'  esac',
		'done',
	].join('\n');

	const result = await execRemoteShellCommand(probeScript, sshRemote, { retryOnStale: true });
	if (result.exitCode !== 0) return null;

	const normalized = result.stdout.replace(/\r\n/g, '\n');
	const markerTag = `\n${WORKTREE_EXISTS_MARKER}\n`;
	const markerIdx = normalized.indexOf(markerTag);
	const porcelain = markerIdx >= 0 ? normalized.slice(0, markerIdx) : normalized;

	const existingPath = parseWorktreePathForBranch(porcelain, branchName, {
		linkedOnly: true,
	});
	if (!existingPath) return null;

	if (markerIdx >= 0) {
		const existsSection = normalized.slice(markerIdx + markerTag.length);
		for (const line of existsSection.split('\n')) {
			if (line === `1\t${existingPath}`) {
				return existingPath;
			}
			if (line === `0\t${existingPath}`) {
				return null;
			}
		}
		return null;
	}

	return existingPath;
}

/**
 * Create or reuse a worktree on a remote host.
 *
 * Collapses the pre-flight probes (nested check, target existence, git repo
 * check, empty-dir check, repo common-dir match, current branch, and branch
 * existence) into a single batched SSH shell invocation using unambiguous
 * section markers, cutting setup from up to 7 sequential SSH calls to 1-2.
 *
 * @param mainRepoCwd Path to the main repository on the remote
 * @param worktreePath Path where the worktree should be created
 * @param branchName Branch name for the worktree
 * @param sshRemote SSH remote configuration
 * @param baseBranch When the branch does not exist, the ref to branch from
 *                   (passed to `git worktree add -b <new> <path> <base>`).
 *                   Defaults to the remote main repo's HEAD when omitted.
 * @returns Setup result with success/failure and branch info
 */
export async function worktreeSetupRemote(
	mainRepoCwd: string,
	worktreePath: string,
	branchName: string,
	sshRemote: SshRemoteConfig,
	baseBranch?: string
): Promise<RemoteGitResult<RemoteWorktreeSetupResult>> {
	const escapedMain = shellEscapeRemotePath(mainRepoCwd);
	const escapedWorktree = shellEscapeRemotePath(worktreePath);
	const escapedBranch = shellEscape(branchName);

	const preFlightScript = [
		`main=${escapedMain}`,
		`wt=${escapedWorktree}`,
		`branch=${escapedBranch}`,
		'rmain=$(realpath "$main" 2>/dev/null || true)',
		'rwt=$(realpath --canonicalize-missing "$wt" 2>/dev/null || true)',
		'if [ -n "$rmain" ] && [ -n "$rwt" ]; then',
		'  case "$rwt" in',
		'    "$rmain"/*)',
		`      printf '${WORKTREE_SETUP_STATUS_MARKER}\\nNESTED\\n'`,
		'      exit 0',
		'      ;;',
		'  esac',
		'fi',
		'check_branch() {',
		'  case "$branch" in',
		'    ""|-*) printf "0" ;;',
		'    *)',
		'      if (cd "$main" 2>/dev/null && git rev-parse --verify "$branch" >/dev/null 2>&1); then',
		'        printf "1"',
		'      else',
		'        printf "0"',
		'      fi',
		'      ;;',
		'  esac',
		'}',
		'if [ -d "$wt" ]; then',
		'  if (cd "$wt" 2>/dev/null && git rev-parse --is-inside-work-tree >/dev/null 2>&1); then',
		'    wt_common=$(cd "$wt" 2>/dev/null && git rev-parse --git-common-dir 2>/dev/null || true)',
		'    main_gdir=$(cd "$main" 2>/dev/null && git rev-parse --git-dir 2>/dev/null || true)',
		'    if [ -n "$wt_common" ] && [ -n "$main_gdir" ]; then',
		'      wt_common_abs=$(cd "$wt" 2>/dev/null && cd "$wt_common" 2>/dev/null && pwd || true)',
		'      main_gdir_abs=$(cd "$main" 2>/dev/null && cd "$main_gdir" 2>/dev/null && pwd || true)',
		'      if [ -n "$wt_common_abs" ] && [ -n "$main_gdir_abs" ] && [ "$wt_common_abs" != "$main_gdir_abs" ]; then',
		`        printf '${WORKTREE_SETUP_STATUS_MARKER}\\nDIFFERENT_REPO\\n'`,
		'        exit 0',
		'      fi',
		'    fi',
		'    cur_branch=$(cd "$wt" 2>/dev/null && git rev-parse --abbrev-ref HEAD 2>/dev/null || true)',
		`    printf '${WORKTREE_SETUP_STATUS_MARKER}\\nEXISTING_WORKTREE\\n${WORKTREE_SETUP_BRANCH_MARKER}\\n%s\\n' "$cur_branch"`,
		'    exit 0',
		'  else',
		'    first_entry=$(ls -A "$wt" 2>/dev/null | head -1)',
		'    if [ -n "$first_entry" ]; then',
		`      printf '${WORKTREE_SETUP_STATUS_MARKER}\\nNON_EMPTY_NON_GIT\\n'`,
		'      exit 0',
		'    fi',
		'    b_exists=$(check_branch)',
		`    printf '${WORKTREE_SETUP_STATUS_MARKER}\\nEMPTY_DIR\\n${WORKTREE_SETUP_BRANCH_EXISTS_MARKER}\\n%s\\n' "$b_exists"`,
		'    exit 0',
		'  fi',
		'fi',
		'b_exists=$(check_branch)',
		`printf '${WORKTREE_SETUP_STATUS_MARKER}\\nCREATE\\n${WORKTREE_SETUP_BRANCH_EXISTS_MARKER}\\n%s\\n' "$b_exists"`,
	].join('\n');

	const preFlightResult = await execRemoteShellCommand(preFlightScript, sshRemote, {
		retryOnStale: true,
	});

	if (preFlightResult.exitCode !== 0) {
		return {
			success: false,
			error: preFlightResult.stderr || 'Failed to check path existence',
		};
	}

	const probe = parseWorktreeSetupPreFlightOutput(preFlightResult.stdout);
	if (!probe) {
		return {
			success: false,
			error: preFlightResult.stderr || 'Failed to check path existence',
		};
	}

	if (probe.kind === 'nested') {
		return {
			success: true,
			data: {
				success: false,
				error:
					'Worktree path cannot be inside the main repository. Please use a sibling directory.',
			},
		};
	}

	if (probe.kind === 'non-empty-non-git') {
		return {
			success: true,
			data: {
				success: false,
				error: 'Path exists but is not a git worktree or repository (and is not empty)',
			},
		};
	}

	if (probe.kind === 'different-repo') {
		return {
			success: true,
			data: {
				success: false,
				error: 'Worktree path belongs to a different repository',
			},
		};
	}

	if (probe.kind === 'existing-worktree') {
		return {
			success: true,
			data: {
				success: true,
				created: false,
				currentBranch: probe.currentBranch,
				requestedBranch: branchName,
				branchMismatch: probe.currentBranch !== branchName && branchName !== '',
			},
		};
	}

	if (probe.kind === 'empty-dir') {
		// Remove empty directory before creating the worktree.
		await execRemoteShellCommand(`rmdir ${escapedWorktree}`, sshRemote);
	}

	const branchExists = probe.branchExists;

	let createResult: ExecResult;
	if (branchExists) {
		// baseBranch is irrelevant when the branch already exists.
		createResult = await execGitRemote(['worktree', 'add', worktreePath, branchName], {
			sshRemote,
			remoteCwd: mainRepoCwd,
		});
	} else if (baseBranch) {
		createResult = await execGitRemote(
			['worktree', 'add', '-b', branchName, worktreePath, baseBranch],
			{
				sshRemote,
				remoteCwd: mainRepoCwd,
			}
		);
	} else {
		createResult = await execGitRemote(['worktree', 'add', '-b', branchName, worktreePath], {
			sshRemote,
			remoteCwd: mainRepoCwd,
		});
	}

	if (createResult.exitCode !== 0) {
		// Recover from "already used / already checked out" - the branch is
		// attached to another worktree on the remote. Resolve that path so
		// callers can open it instead of surfacing an opaque error.
		const errMsg = createResult.stderr || '';
		if (isWorktreeAlreadyUsedError(errMsg)) {
			const existingPath = await findRemoteWorktreeForBranch(mainRepoCwd, branchName, sshRemote);
			logger.debug(
				`Worktree-already-used recovery: branch=${branchName} host=${sshRemote.host} existingPath=${existingPath ?? '<none>'}`,
				LOG_CONTEXT
			);
			if (existingPath) {
				return {
					success: true,
					data: {
						success: true,
						created: false,
						alreadyExisted: true,
						existingPath,
						currentBranch: branchName,
						requestedBranch: branchName,
						branchMismatch: false,
					},
				};
			}
		}
		return {
			success: true,
			data: {
				success: false,
				error: createResult.stderr || 'Failed to create worktree',
			},
		};
	}

	return {
		success: true,
		data: {
			success: true,
			created: true,
			currentBranch: branchName,
			requestedBranch: branchName,
			branchMismatch: false,
		},
	};
}

/**
 * Delete a worktree folder on a remote host.
 *
 * git removes it. With `force`, a folder git will not remove is deleted
 * recursively, as the local path does (`src/main/utils/worktree-removal.ts`).
 *
 * @param worktreePath Path to the worktree on the remote
 * @param force Discard uncommitted work, and delete a folder git will not remove
 * @param sshRemote SSH remote configuration
 */
export async function removeWorktreeRemote(
	worktreePath: string,
	force: boolean,
	sshRemote: SshRemoteConfig
): Promise<RemoteGitResult<void>> {
	const script = [
		`cd ${shellEscapeRemotePath(worktreePath)} || exit 1`,
		'wt=$(pwd -P)',
		...(force
			? [
					'git worktree remove --force "$wt" 2>/dev/null && exit 0',
					// Never the root or the home folder, whatever path the agent carries.
					'case "$wt" in "/"|"$(cd ~ && pwd -P)") echo "Refusing to delete $wt" >&2; exit 1;; esac',
					'cd / && rm -rf -- "$wt"',
				]
			: ['git worktree remove "$wt"']),
	].join('\n');

	const result = await execRemoteShellCommand(script, sshRemote);
	if (result.exitCode !== 0) {
		return { success: false, error: result.stderr.trim() || 'Failed to remove remote worktree' };
	}
	return { success: true };
}

/**
 * Worktree checkout result.
 */
export interface RemoteWorktreeCheckoutResult extends Record<string, unknown> {
	success: boolean;
	hasUncommittedChanges: boolean;
	error?: string;
}

/**
 * Checkout a branch in a worktree on a remote host.
 *
 * @param worktreePath Path to the worktree on the remote
 * @param branchName Branch to checkout
 * @param createIfMissing Whether to create the branch if it doesn't exist
 * @param sshRemote SSH remote configuration
 * @returns Checkout result
 */
export async function worktreeCheckoutRemote(
	worktreePath: string,
	branchName: string,
	createIfMissing: boolean,
	sshRemote: SshRemoteConfig
): Promise<RemoteGitResult<RemoteWorktreeCheckoutResult>> {
	// Single batched SSH shell invocation replacing 3 sequential round trips
	// (`git status --porcelain`, `git rev-parse --verify`, `git checkout`).
	const escapedPath = shellEscapeRemotePath(worktreePath);
	const escapedBranch = shellEscape(branchName);
	const createFlag = createIfMissing ? '1' : '0';
	const CHECKOUT_MARKER = '__MAESTRO_WT_CHECKOUT__';

	const script = [
		`cd ${escapedPath} 2>/dev/null || { printf '${CHECKOUT_MARKER}\\nSTATUS_ERR\\n'; exit 0; }`,
		"__status=$(git status --porcelain 2>/dev/null) || { printf '" +
			CHECKOUT_MARKER +
			"\\nSTATUS_ERR\\n'; exit 0; }",
		'if [ -n "$__status" ]; then printf \'' + CHECKOUT_MARKER + "\\nDIRTY\\n'; exit 0; fi",
		`__branch=${escapedBranch}`,
		'__err=$(mktemp "${TMPDIR:-/tmp}/maestro-wtco.XXXXXX" 2>/dev/null || mktemp) || { printf \'' +
			CHECKOUT_MARKER +
			"\\nCHECKOUT_ERR\\nFailed to allocate temp file\\n'; exit 0; }",
		'trap \'rm -f "$__err"\' EXIT',
		'if git rev-parse --verify "$__branch" >/dev/null 2>&1; then',
		'  if git checkout "$__branch" >/dev/null 2>"$__err"; then',
		`    printf '${CHECKOUT_MARKER}\\nOK\\n'`,
		'  else',
		`    printf '${CHECKOUT_MARKER}\\nCHECKOUT_ERR\\n'`,
		'    cat "$__err"',
		'  fi',
		`elif [ "${createFlag}" = "1" ]; then`,
		'  if git checkout -b "$__branch" >/dev/null 2>"$__err"; then',
		`    printf '${CHECKOUT_MARKER}\\nOK\\n'`,
		'  else',
		`    printf '${CHECKOUT_MARKER}\\nCHECKOUT_ERR\\n'`,
		'    cat "$__err"',
		'  fi',
		'else',
		`  printf '${CHECKOUT_MARKER}\\nNO_BRANCH\\n'`,
		'fi',
	].join('\n');

	const result = await execRemoteShellCommand(script, sshRemote);
	if (result.exitCode !== 0) {
		return {
			success: true,
			data: {
				success: false,
				hasUncommittedChanges: false,
				error: 'Failed to check git status',
			},
		};
	}

	const normalized = result.stdout.replace(/\r\n/g, '\n');
	const markerIdx = normalized.indexOf(`${CHECKOUT_MARKER}\n`);
	if (markerIdx < 0) {
		return {
			success: true,
			data: {
				success: false,
				hasUncommittedChanges: false,
				error: 'Failed to check git status',
			},
		};
	}

	const payload = normalized.slice(markerIdx + CHECKOUT_MARKER.length + 1);
	const firstNl = payload.indexOf('\n');
	const status = (firstNl >= 0 ? payload.slice(0, firstNl) : payload).trim();
	const detail = firstNl >= 0 ? payload.slice(firstNl + 1).trim() : '';

	if (status === 'OK') {
		return {
			success: true,
			data: {
				success: true,
				hasUncommittedChanges: false,
			},
		};
	}
	if (status === 'DIRTY') {
		return {
			success: true,
			data: {
				success: false,
				hasUncommittedChanges: true,
				error: 'Worktree has uncommitted changes. Please commit or stash them first.',
			},
		};
	}
	if (status === 'NO_BRANCH') {
		return {
			success: true,
			data: {
				success: false,
				hasUncommittedChanges: false,
				error: `Branch '${branchName}' does not exist`,
			},
		};
	}
	if (status === 'CHECKOUT_ERR') {
		return {
			success: true,
			data: {
				success: false,
				hasUncommittedChanges: false,
				error: detail || 'Checkout failed',
			},
		};
	}
	return {
		success: true,
		data: {
			success: false,
			hasUncommittedChanges: false,
			error: 'Failed to check git status',
		},
	};
}

/**
 * Worktree entry from list.
 */
export interface RemoteWorktreeEntry extends Record<string, unknown> {
	path: string;
	head: string;
	branch: string | null;
	isBare: boolean;
	/** Retained registry entries whose worktree directory is no longer reachable. */
	isPrunable?: boolean;
}

/** Resolve configured worktree directories on the remote host before comparing Git paths. */
export async function resolveWorktreePathsRemote(
	cwd: string,
	basePath: string,
	sshRemote: SshRemoteConfig,
	sessionPaths: string[] = []
): Promise<
	RemoteGitResult<{
		resolvedCwd: string;
		resolvedBasePath: string;
		resolvedSessionPaths?: Record<string, string>;
		missingSessionPaths?: string[];
		unresolvedSessionPaths?: string[];
	}>
> {
	if (!cwd || !basePath) {
		return { success: false, error: 'Missing remote worktree directory' };
	}
	// The line-based protocol cannot preserve these characters. Command
	// substitution also strips trailing line feeds from physical path output.
	if ([cwd, basePath].some((p) => /[\r\n\0]/.test(p))) {
		return { success: false, error: 'Invalid remote worktree path characters' };
	}
	// Subshells keep relative paths relative to the same SSH login directory.
	// pwd -P follows symlinks without depending on GNU realpath flags.
	const result = await execShellRemote(
		`(cd -P -- ${shellEscapeRemotePath(cwd)} && pwd -P) && (cd -P -- ${shellEscapeRemotePath(basePath)} && pwd -P)`,
		sshRemote,
		{ includeNodeVersionManagers: false, retryOnStale: true }
	);
	if (result.exitCode !== 0) {
		return {
			success: false,
			error: result.stderr?.trim() || 'Could not resolve remote worktree paths',
		};
	}
	const paths = result.stdout.replace(/\n$/, '').split('\n');
	if (paths.length !== 2 || paths.some((p) => !p.startsWith('/') || /[\r\0]/.test(p))) {
		return { success: false, error: 'Invalid resolved remote worktree paths' };
	}
	const aliases = await resolveWorktreeAliasesRemote(sessionPaths, sshRemote);
	if (!aliases.success || !aliases.data) {
		return { success: false, error: aliases.error || 'Could not resolve remote worktree aliases' };
	}
	return {
		success: true,
		data: { resolvedCwd: paths[0], resolvedBasePath: paths[1], ...aliases.data },
	};
}

/** Resolve saved or registered worktree aliases independently, preserving individual probe failures. */
export async function resolveWorktreeAliasesRemote(
	sessionPaths: string[],
	sshRemote: SshRemoteConfig
): Promise<
	RemoteGitResult<{
		resolvedSessionPaths?: Record<string, string>;
		missingSessionPaths?: string[];
		unresolvedSessionPaths?: string[];
	}>
> {
	// A matching lexical base prefix does not establish physical identity:
	// leaf or group symlinks can point elsewhere, including registry paths.
	const uniqueSessionPaths = [...new Set(sessionPaths)];
	const unresolvedSessionPaths = new Set(
		uniqueSessionPaths.filter((p) => !p || /[\r\n\0]/.test(p))
	);
	const aliases = uniqueSessionPaths.filter((candidate) => !unresolvedSessionPaths.has(candidate));
	let resolvedSessionPaths: Record<string, string> | undefined;
	const missingSessionPaths: string[] = [];
	if (aliases.length > 0) {
		// A failed cd alone does not prove deletion: it may be a permission
		// failure, an inaccessible alias ancestor, or a dangling symlink. Only
		// derive a missing leaf's physical candidate from a reachable parent.
		// Each path produces its own status, including unresolved errors. NUL
		// framing keeps an invalid physical filename from corrupting sibling
		// records. The marker retains filename-final line feeds across shell
		// command substitution; those paths are preserved as unresolved below.
		const probe = `for p in ${aliases.map(shellEscapeRemotePath).join(' ')}; do
if physical=$(cd -P -- "$p" >/dev/null 2>&1 && pwd -P && printf '.'); then
	physical=\${physical%.}; physical=\${physical%?}
	printf 'resolved\\000%s\\000' "$physical"
else
	trimmed=$p
	while [ "\${trimmed%/}" != "$trimmed" ]; do trimmed=\${trimmed%/}; done
	leaf=\${trimmed##*/}
	case "$leaf" in ''|.|..) printf 'unresolved\\000-\\000'; continue ;; esac
	parent=\${trimmed%/*}
	if [ "$parent" = "$trimmed" ]; then parent=.; fi
	if [ -z "$parent" ]; then parent=/; fi
	if physical=$(cd -P -- "$parent" >/dev/null 2>&1 || exit 1
		if [ -e "./$leaf" ] || [ -L "./$leaf" ]; then exit 1; fi
		pwd -P && printf '.'); then
		physical=\${physical%.}; physical=\${physical%?}
		printf 'missing\\000%s/%s\\000' "\${physical%/}" "$leaf"
	else
		printf 'unresolved\\000-\\000'
	fi
fi
done`;
		const resolved = await execShellRemote(probe, sshRemote, {
			includeNodeVersionManagers: false,
			retryOnStale: true,
		});
		const resolvedAliases = resolved.stdout.split('\0').slice(0, -1);
		if (
			resolved.exitCode !== 0 ||
			!resolved.stdout.endsWith('\0') ||
			resolvedAliases.length !== aliases.length * 2
		) {
			return {
				success: false,
				error: resolved.stderr?.trim() || 'Could not resolve existing remote worktree paths',
			};
		}
		const resolvedEntries: [string, string][] = [];
		aliases.forEach((alias, index) => {
			const status = resolvedAliases[index * 2];
			const path = resolvedAliases[index * 2 + 1];
			if (!['resolved', 'missing'].includes(status) || !/^\/[^\r\n\0]*$/.test(path)) {
				unresolvedSessionPaths.add(alias);
				return;
			}
			if (status === 'missing') missingSessionPaths.push(alias);
			resolvedEntries.push([alias, path]);
		});
		if (resolvedEntries.length > 0) resolvedSessionPaths = Object.fromEntries(resolvedEntries);
	}
	return {
		success: true,
		data: {
			...(resolvedSessionPaths ? { resolvedSessionPaths } : {}),
			...(missingSessionPaths.length > 0 ? { missingSessionPaths } : {}),
			...(unresolvedSessionPaths.size > 0
				? { unresolvedSessionPaths: [...unresolvedSessionPaths] }
				: {}),
		},
	};
}

function parseWorktreeListPorcelain(stdout: string): RemoteWorktreeEntry[] {
	const worktrees: RemoteWorktreeEntry[] = [];
	const lines = stdout.split('\n');
	let current: {
		path?: string;
		head?: string;
		branch?: string | null;
		isBare?: boolean;
		isPrunable?: boolean;
	} = {};

	for (const line of lines) {
		if (line.startsWith('worktree ')) {
			current.path = line.substring(9);
		} else if (line.startsWith('HEAD ')) {
			current.head = line.substring(5);
		} else if (line.startsWith('branch ')) {
			const branchRef = line.substring(7);
			current.branch = branchRef.replace('refs/heads/', '');
		} else if (line === 'bare') {
			current.isBare = true;
		} else if (line === 'detached') {
			current.branch = null;
		} else if (line === 'prunable' || line.startsWith('prunable ')) {
			current.isPrunable = true;
		} else if (line === '' && current.path) {
			worktrees.push({
				path: current.path,
				head: current.head || '',
				branch: current.branch ?? null,
				isBare: current.isBare || false,
				...(current.isPrunable ? { isPrunable: true } : {}),
			});
			current = {};
		}
	}

	// Handle last entry if no trailing newline
	if (current.path) {
		worktrees.push({
			path: current.path,
			head: current.head || '',
			branch: current.branch ?? null,
			isBare: current.isBare || false,
			...(current.isPrunable ? { isPrunable: true } : {}),
		});
	}
	return worktrees;
}

/**
 * List all worktrees for a git repository on a remote host.
 *
 * @param cwd Path to the repository on the remote
 * @param sshRemote SSH remote configuration
 * @returns Array of worktree entries
 */
export async function listWorktreesRemote(
	cwd: string,
	sshRemote: SshRemoteConfig
): Promise<RemoteGitResult<RemoteWorktreeEntry[]>> {
	const result = await execGitRemote(['worktree', 'list', '--porcelain'], {
		sshRemote,
		remoteCwd: cwd,
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return {
			success: false,
			error: result.stderr?.trim() || `git worktree list failed: ${result.exitCode}`,
		};
	}
	if (!result.stdout.trim()) {
		return { success: false, error: 'git worktree list returned no worktrees' };
	}

	const worktrees = parseWorktreeListPorcelain(result.stdout);
	if (worktrees.length === 0) {
		return { success: false, error: 'git worktree list returned no valid worktrees' };
	}

	return {
		success: true,
		data: worktrees,
	};
}

/**
 * Combined result of {@link listWorktreesWithPathsRemote}: resolves `cwd` and
 * `basePath`, runs `git worktree list --porcelain`, and probes every session
 * and registry path alias in a **single** batched SSH invocation (replacing 3
 * sequential SSH calls).
 */
export interface RemoteWorktreesWithPathsResult extends Record<string, unknown> {
	worktrees: Array<
		RemoteWorktreeEntry & {
			resolvedPath?: string;
			pathMissing?: boolean;
			pathUnresolved?: boolean;
		}
	>;
	resolvedCwd: string;
	resolvedBasePath: string;
	resolvedSessionPaths?: Record<string, string>;
	missingSessionPaths?: string[];
	unresolvedSessionPaths?: string[];
}

export async function listWorktreesWithPathsRemote(
	cwd: string,
	basePath: string,
	sessionPaths: string[],
	sshRemote: SshRemoteConfig
): Promise<RemoteGitResult<RemoteWorktreesWithPathsResult>> {
	if (!cwd || !basePath) {
		return { success: false, error: 'Missing remote worktree directory' };
	}
	if ([cwd, basePath].some((p) => /[\r\n\0]/.test(p))) {
		return { success: false, error: 'Invalid remote worktree path characters' };
	}

	const uniqueSessionPaths = [...new Set(sessionPaths)];
	const invalidSessionPaths = new Set(uniqueSessionPaths.filter((p) => !p || /[\r\n\0]/.test(p)));
	const validSessionPaths = uniqueSessionPaths.filter((p) => !invalidSessionPaths.has(p));

	const escapedSessionArgs = validSessionPaths.map(shellEscapeRemotePath).join(' ');
	const script = [
		'__err=$(mktemp "${TMPDIR:-/tmp}/maestro-wtlist.XXXXXX" 2>/dev/null || mktemp) || { printf "ERR_PATHS\\000Could not allocate temp file\\000"; exit 0; }',
		'trap \'rm -f "$__err"\' EXIT',
		`__rcwd=$(cd -P -- ${shellEscapeRemotePath(cwd)} 2>"$__err" && pwd -P) || { printf 'ERR_PATHS\\000%s\\000' "$(cat "$__err" 2>/dev/null)"; exit 0; }`,
		`__rbase=$(cd -P -- ${shellEscapeRemotePath(basePath)} 2>"$__err" && pwd -P) || { printf 'ERR_PATHS\\000%s\\000' "$(cat "$__err" 2>/dev/null)"; exit 0; }`,
		'__porcelain=$(git -C "$__rcwd" worktree list --porcelain 2>"$__err") || { printf \'ERR_LIST\\000%s\\000\' "$(cat "$__err" 2>/dev/null)"; exit 0; }',
		'if [ -z "$__porcelain" ]; then printf "ERR_LIST\\000git worktree list returned no worktrees\\000"; exit 0; fi',
		'printf "HEADER\\000%s\\000%s\\000%s\\000" "$__rcwd" "$__rbase" "$__porcelain"',
		'probe_alias() {',
		'  kind=$1',
		'  key=$2',
		'  p=$3',
		'  if physical=$(cd -P -- "$p" >/dev/null 2>&1 && pwd -P && printf "."); then',
		'    physical=${physical%.}; physical=${physical%?}',
		'    printf "%s\\000%s\\000resolved\\000%s\\000" "$kind" "$key" "$physical"',
		'  else',
		'    trimmed=$p',
		'    while [ "${trimmed%/}" != "$trimmed" ]; do trimmed=${trimmed%/}; done',
		'    leaf=${trimmed##*/}',
		'    case "$leaf" in ""|.|..) printf "%s\\000%s\\000unresolved\\000-\\000" "$kind" "$key"; return ;; esac',
		'    parent=${trimmed%/*}',
		'    if [ "$parent" = "$trimmed" ]; then parent=.; fi',
		'    if [ -z "$parent" ]; then parent=/; fi',
		'    if physical=$(cd -P -- "$parent" >/dev/null 2>&1 || exit 1',
		'      if [ -e "./$leaf" ] || [ -L "./$leaf" ]; then exit 1; fi',
		'      pwd -P && printf "."); then',
		'      physical=${physical%.}; physical=${physical%?}',
		'      printf "%s\\000%s\\000missing\\000%s/%s\\000" "$kind" "$key" "${physical%/}" "$leaf"',
		'    else',
		'      printf "%s\\000%s\\000unresolved\\000-\\000" "$kind" "$key"',
		'    fi',
		'  fi',
		'}',
		...(escapedSessionArgs
			? [
					'__si=0',
					`for __sp in ${escapedSessionArgs}; do probe_alias SESSION "$__si" "$__sp"; __si=$((__si + 1)); done`,
				]
			: []),
		'printf "%s\\n" "$__porcelain" | while IFS= read -r __line; do',
		'  case "$__line" in',
		'    "worktree "*) probe_alias ALIAS "${__line#worktree }" "${__line#worktree }" ;;',
		'  esac',
		'done',
		'printf "END\\000"',
	].join('\n');

	const res = await execShellRemote(script, sshRemote, {
		includeNodeVersionManagers: false,
		retryOnStale: true,
	});

	if (res.exitCode !== 0 || !res.stdout.endsWith('\0')) {
		return {
			success: false,
			error: res.stderr?.trim() || 'Could not resolve remote worktree paths',
		};
	}

	const tokens = res.stdout.split('\0').slice(0, -1);
	if (tokens.length === 0) {
		return { success: false, error: 'Could not resolve remote worktree paths' };
	}

	if (tokens[0] === 'ERR_PATHS') {
		return {
			success: false,
			error: tokens[1]?.trim() || 'Could not resolve remote worktree paths',
		};
	}
	if (tokens[0] === 'ERR_LIST') {
		return {
			success: false,
			error: tokens[1]?.trim() || 'Remote listWorktrees failed',
		};
	}
	if (tokens[0] !== 'HEADER' || tokens.length < 5 || tokens[tokens.length - 1] !== 'END') {
		return { success: false, error: 'Invalid resolved remote worktree paths' };
	}

	const resolvedCwd = tokens[1];
	const resolvedBasePath = tokens[2];
	const porcelain = tokens[3];
	if (
		!resolvedCwd.startsWith('/') ||
		!resolvedBasePath.startsWith('/') ||
		/[\r\n\0]/.test(resolvedCwd) ||
		/[\r\n\0]/.test(resolvedBasePath)
	) {
		return { success: false, error: 'Invalid resolved remote worktree paths' };
	}

	const rawWorktrees = parseWorktreeListPorcelain(porcelain);
	if (rawWorktrees.length === 0) {
		return { success: false, error: 'git worktree list returned no valid worktrees' };
	}

	const resolvedSessionPaths: Record<string, string> = {};
	const sessionMissing = new Set<string>();
	const sessionUnresolved = new Set<string>(invalidSessionPaths);

	const registryPhysicalPaths: Record<string, string> = {};
	const registryMissingPaths = new Set<string>();
	const registryUnresolvedPaths = new Set<string>();

	let idx = 4;
	while (idx < tokens.length - 1) {
		const kind = tokens[idx];
		if ((kind !== 'SESSION' && kind !== 'ALIAS') || idx + 3 >= tokens.length - 1) {
			return { success: false, error: 'Could not resolve remote worktree aliases' };
		}
		const key = tokens[idx + 1];
		const status = tokens[idx + 2];
		const physical = tokens[idx + 3];
		idx += 4;
		if (kind === 'SESSION') {
			const sessionIdx = /^\d+$/.test(key) ? Number(key) : -1;
			if (sessionIdx < 0 || sessionIdx >= validSessionPaths.length) {
				return { success: false, error: 'Could not resolve remote worktree aliases' };
			}
			const originalPath = validSessionPaths[sessionIdx];
			if (!['resolved', 'missing'].includes(status) || !/^\/[^\r\n\0]*$/.test(physical)) {
				sessionUnresolved.add(originalPath);
				continue;
			}
			if (status === 'missing') sessionMissing.add(originalPath);
			resolvedSessionPaths[originalPath] = physical;
			continue;
		}
		if (!['resolved', 'missing'].includes(status) || !/^\/[^\r\n\0]*$/.test(physical)) {
			registryUnresolvedPaths.add(key);
			continue;
		}
		if (status === 'missing') registryMissingPaths.add(key);
		registryPhysicalPaths[key] = physical;
	}

	const missingSessionPaths = [...sessionMissing];
	const unresolvedSessionPaths = [...sessionUnresolved];

	const worktrees = rawWorktrees.map((entry) => {
		if (entry.isBare) return entry;
		return {
			...entry,
			...(registryPhysicalPaths[entry.path]
				? { resolvedPath: registryPhysicalPaths[entry.path] }
				: {}),
			...(registryMissingPaths.has(entry.path) ? { pathMissing: true } : {}),
			...(registryUnresolvedPaths.has(entry.path) ? { pathUnresolved: true } : {}),
		};
	});

	return {
		success: true,
		data: {
			worktrees,
			resolvedCwd,
			resolvedBasePath,
			...(Object.keys(resolvedSessionPaths).length > 0 ? { resolvedSessionPaths } : {}),
			...(missingSessionPaths.length > 0 ? { missingSessionPaths } : {}),
			...(unresolvedSessionPaths.length > 0 ? { unresolvedSessionPaths } : {}),
		},
	};
}

export interface RemoteScannedWorktreeEntry {
	path: string;
	name: string;
	isWorktree: boolean;
	branch: string | null;
	repoRoot: string | null;
}

export interface RemoteWorktreeScanResult extends Record<string, unknown> {
	gitSubdirs: RemoteScannedWorktreeEntry[];
	unresolvedPaths?: string[];
	scanFailed?: boolean;
}

/**
 * Scan a remote parent directory (depth 0 + 1 level into non-git group folders)
 * for git repositories and worktrees in a **single** batched POSIX shell SSH
 * invocation with NUL framing, replacing 25-80+ sequential/parallel SSH calls.
 */
export async function scanWorktreeDirectoryRemote(
	parentPath: string,
	sshRemote: SshRemoteConfig
): Promise<RemoteWorktreeScanResult> {
	if (!parentPath || /[\r\n\0]/.test(parentPath)) {
		return { gitSubdirs: [], scanFailed: true };
	}

	const escapedBase = shellEscapeRemotePath(parentPath);
	const script = [
		`__base=${escapedBase}`,
		'__base=${__base%/}',
		'[ -n "$__base" ] || __base=/',
		'if [ ! -d "$__base" ] || [ ! -r "$__base" ] || [ ! -x "$__base" ]; then printf "ERR_ROOT\\000"; exit 0; fi',
		'__tmp=$(mktemp -d "${TMPDIR:-/tmp}/maestro-wtscan.XXXXXX" 2>/dev/null || mktemp -d) || { printf "ERR_ROOT\\000"; exit 0; }',
		'trap \'rm -rf "$__tmp"\' EXIT',
		'scan_one() {',
		'  __dir=$1',
		'  __name=$2',
		'  __depth=$3',
		'  if [ -e "$__dir/.git" ]; then',
		'    __out=$(git -C "$__dir" rev-parse --is-inside-work-tree --show-toplevel --git-dir --git-common-dir --abbrev-ref HEAD 2>"$__tmp/err")',
		'    __rc=$?',
		'    __err=$(cat "$__tmp/err" 2>/dev/null)',
		'    __phys=$(cd -P -- "$__dir" 2>/dev/null && pwd -P || true)',
		'    printf "PROBE\\000%s\\000%s\\000%s\\000%s\\000%s\\000%s\\000" "$__dir" "$__name" "$__rc" "$__out" "$__err" "$__phys"',
		'    if [ "$__rc" -eq 0 ]; then return; fi',
		'    case "$__err" in',
		'      *"not a git repository"*) ;;',
		'      *) return ;;',
		'    esac',
		'  fi',
		'  if [ "$__depth" -gt 0 ]; then',
		'    if [ ! -r "$__dir" ] || [ ! -x "$__dir" ]; then',
		'      printf "UNRESOLVED\\000%s\\000" "$__dir"',
		'      return',
		'    fi',
		'    for __sub in "$__dir"/*; do',
		'      [ -d "$__sub" ] || continue',
		'      __subname=${__sub##*/}',
		'      case "$__subname" in .*|"") continue ;; esac',
		'      scan_one "$__sub" "$__subname" $((__depth - 1))',
		'    done',
		'  fi',
		'}',
		'for __entry in "$__base"/*; do',
		'  [ -d "$__entry" ] || continue',
		'  __ename=${__entry##*/}',
		'  case "$__ename" in .*|"") continue ;; esac',
		'  scan_one "$__entry" "$__ename" 1',
		'done',
		'printf "DONE\\000"',
	].join('\n');

	const res = await execShellRemote(script, sshRemote, {
		includeNodeVersionManagers: false,
		retryOnStale: true,
	});

	if (res.exitCode !== 0 || !res.stdout.endsWith('\0')) {
		return { gitSubdirs: [], scanFailed: true };
	}

	const tokens = res.stdout.split('\0').slice(0, -1);
	if (tokens.length === 0 || tokens[0] === 'ERR_ROOT' || tokens[tokens.length - 1] !== 'DONE') {
		return { gitSubdirs: [], scanFailed: true };
	}

	const gitSubdirs: RemoteScannedWorktreeEntry[] = [];
	const unresolvedPaths = new Set<string>();
	const notARepoPattern = /not a git repository/i;

	let i = 0;
	while (i < tokens.length - 1) {
		const tag = tokens[i];
		if (tag === 'UNRESOLVED') {
			if (i + 1 >= tokens.length - 1) return { gitSubdirs: [], scanFailed: true };
			unresolvedPaths.add(tokens[i + 1]);
			i += 2;
			continue;
		}
		if (tag === 'PROBE') {
			if (i + 6 >= tokens.length - 1) return { gitSubdirs: [], scanFailed: true };
			const subdirPath = tokens[i + 1];
			const name = tokens[i + 2];
			const exitCode = Number.parseInt(tokens[i + 3], 10);
			const stdout = tokens[i + 4];
			const stderr = tokens[i + 5];
			const physicalDir = tokens[i + 6];
			i += 7;

			const rawLines = stdout
				.replace(/\r/g, '')
				.split('\n')
				.map((l) => l.trim())
				.filter((l) => l.length > 0);
			const isUnbornHeadOnly =
				exitCode !== 0 &&
				rawLines.length >= 4 &&
				rawLines[0] === 'true' &&
				/ambiguous argument|unknown revision|HEAD/i.test(stderr);

			if (exitCode !== 0 && !isUnbornHeadOnly) {
				if (notARepoPattern.test(stderr)) continue;
				unresolvedPaths.add(subdirPath);
				continue;
			}

			const isInside = rawLines[0];
			if (isInside === 'false') continue;
			if (isInside !== 'true') {
				unresolvedPaths.add(subdirPath);
				continue;
			}

			const toplevel = rawLines[1];
			if (!toplevel) {
				unresolvedPaths.add(subdirPath);
				continue;
			}

			const normalizedToplevel = toplevel.replace(/\/+$/, '') || '/';
			const normalizedSubdir = subdirPath.replace(/\/+$/, '') || '/';
			const normalizedPhys = physicalDir.replace(/\/+$/, '') || '/';
			if (normalizedSubdir !== normalizedToplevel && normalizedPhys !== normalizedToplevel) {
				continue; // Subdirectory inside a repo, not a repo/worktree root
			}

			const gitDir = rawLines[2];
			const gitCommonDir = rawLines[3];
			if (!gitDir || !gitCommonDir) {
				unresolvedPaths.add(subdirPath);
				continue;
			}

			const isWorktree = gitDir !== gitCommonDir;
			const branch = !isUnbornHeadOnly && rawLines[4] ? rawLines[4] : null;
			let repoRoot: string | null = null;
			if (isWorktree && gitCommonDir) {
				const commonDirAbs = gitCommonDir.startsWith('/')
					? gitCommonDir
					: `${subdirPath}/${gitCommonDir}`.replace(/\/+/g, '/');
				repoRoot = commonDirAbs.split('/').slice(0, -1).join('/') || '/';
			} else {
				repoRoot = toplevel;
			}

			gitSubdirs.push({
				path: subdirPath,
				name,
				isWorktree,
				branch,
				repoRoot,
			});
			continue;
		}
		return { gitSubdirs: [], scanFailed: true };
	}

	return {
		gitSubdirs,
		...(unresolvedPaths.size > 0 ? { unresolvedPaths: [...unresolvedPaths] } : {}),
	};
}

/**
 * Get the repository root on a remote host.
 *
 * @param cwd Path to check on the remote
 * @param sshRemote SSH remote configuration
 * @returns Repository root path
 */
export async function getRepoRootRemote(
	cwd: string,
	sshRemote: SshRemoteConfig
): Promise<RemoteGitResult<string>> {
	const result = await execGitRemote(['rev-parse', '--show-toplevel'], {
		sshRemote,
		remoteCwd: cwd,
		retryOnStale: true,
	});

	if (result.exitCode !== 0) {
		return {
			success: false,
			error: result.stderr || 'Not a git repository',
		};
	}

	return {
		success: true,
		data: result.stdout.trim(),
	};
}
