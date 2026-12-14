import { ipcMain } from 'electron';
import { execFileStreaming } from '../../../utils/execFile';
import { execGit } from '../../../utils/remote-git';
import { buildSshCommand } from '../../../utils/ssh-command-builder';
import { logger } from '../../../utils/logger';
import { getSshRemoteById } from '../../../stores';
import { withIpcErrorLogging } from '../../../utils/ipcHandler';
import { getShellPath } from '../../../runtime/getShellPath';
import { captureMessage } from '../../../utils/sentry';
import { sendToInvoker, type InvokerEvent } from '../../../utils/safe-send';
import { processCarriageReturns, stripAnsiCodes } from '../../../../shared/stringUtils';
import type { GitRunCommandResult, GitStreamingOperation } from '../../../../shared/gitUtils';
import type { SshRemoteConfig } from '../../../../shared/types';
import { beginRemoteSync } from '../../../utils/branch-switch-guard';
import { LOG_CONTEXT, handlerOpts } from './shared';

// Cancel callbacks for in-flight streaming git commands, keyed by runId.
const streamingGitRuns = new Map<string, () => void>();

/** Coalesce git:commandOutput chunks per (runId, stream) for one frame before IPC. */
const GIT_OUTPUT_FLUSH_INTERVAL_MS = 16;
/** Hard cap on buffered git:commandOutput chunk size - flush early if exceeded. */
const GIT_OUTPUT_FLUSH_SIZE = 32 * 1024;

/**
 * runIds cancelled before their process existed.
 *
 * Startup is not instant - resolving the shell PATH, building the SSH command
 * and reading the branch for `--set-upstream` all await first - and Cancel is
 * clickable that whole time. Without this, an early Cancel found no handle,
 * silently did nothing, and the command then ran to completion anyway.
 */
const pendingGitCancels = new Set<string>();

/**
 * Build the argv for a streaming git operation.
 *
 * `--progress` is required because git suppresses transfer progress when stdout
 * isn't a TTY, which is exactly our case - without it the modal would sit blank
 * until the command finished.
 *
 * `-c color.ui=always` is the same story for color: git falls back to `auto`,
 * which means "only when stdout is a terminal", so a pipe gets plain text. The
 * runner modal renders ANSI, so forcing it on is what makes a rejected push read
 * red instead of reading like the rest of the transfer log.
 */
function buildStreamingGitArgs(
	operation: GitStreamingOperation,
	branch: string | null,
	setUpstream: boolean
): string[] {
	const color = ['-c', 'color.ui=always'];
	if (operation === 'push') {
		return setUpstream && branch
			? [...color, 'push', '--progress', '--set-upstream', 'origin', branch]
			: [...color, 'push', '--progress'];
	}
	return [...color, operation, '--progress'];
}

/**
 * Turn a failed run's stderr into text a plain-text surface can show.
 *
 * The run itself is asked for color (`-c color.ui=always` above, FORCE_COLOR for
 * the hooks), because the console renders ANSI. The `error` field does not go to
 * that console: it goes to the failure toast and the modal footer, both of which
 * are plain `<div>`s, so the escape bytes surface as literal `[33m` in front of
 * every word a pre-push hook colored.
 *
 * Carriage returns get the same treatment. `--progress` draws a counter by
 * overwriting one line, and without a terminal to overwrite, every intermediate
 * percentage would be concatenated into the message.
 */
function plainGitErrorText(stderr: string): string {
	return processCarriageReturns(stripAnsiCodes(stderr))
		.split('\n')
		.map((line) => line.trimEnd())
		.join('\n')
		.trim();
}

/**
 * Run a network git operation, forwarding output to the requesting window as it
 * arrives and resolving once the process exits.
 */
async function runStreamingGitCommand(
	event: InvokerEvent,
	options: {
		runId: string;
		operation: GitStreamingOperation;
		cwd: string;
		sshRemoteId?: string;
		remoteCwd?: string;
		setUpstream?: boolean;
	}
): Promise<GitRunCommandResult> {
	const { runId, operation, cwd, sshRemoteId, remoteCwd, setUpstream = false } = options;

	const sshRemote = sshRemoteId ? getSshRemoteById(sshRemoteId) : undefined;
	// The user explicitly opted into SSH - running against the local repo instead
	// would push/pull the wrong tree, so fail loudly.
	if (sshRemoteId && !sshRemote) {
		return {
			success: false,
			exitCode: 1,
			cancelled: false,
			error: `SSH remote not found: ${sshRemoteId}`,
		};
	}
	const effectiveRemoteCwd = sshRemote ? remoteCwd || cwd : undefined;

	// `--set-upstream` needs the branch name spelled out.
	let branch: string | null = null;
	if (operation === 'push' && setUpstream) {
		const branchResult = await execGit(
			['rev-parse', '--abbrev-ref', 'HEAD'],
			cwd,
			sshRemote,
			effectiveRemoteCwd
		);
		branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : null;
		if (!branch) {
			return {
				success: false,
				exitCode: 1,
				cancelled: false,
				error: 'Could not determine the current branch to set upstream for',
			};
		}
	}

	const gitArgs = buildStreamingGitArgs(operation, branch, setUpstream);

	// Push and pull read (pre-push hook) or write (merge) the working tree, so a
	// branch switch must wait for them. Fetch only touches refs.
	const releaseSync =
		operation === 'fetch'
			? () => {}
			: await beginRemoteSync(operation, cwd, sshRemote, effectiveRemoteCwd);
	try {
		return await spawnStreamingGitCommand(event, {
			runId,
			operation,
			cwd,
			sshRemote,
			effectiveRemoteCwd,
			gitArgs,
		});
	} finally {
		releaseSync();
	}
}

async function spawnStreamingGitCommand(
	event: InvokerEvent,
	options: {
		runId: string;
		operation: GitStreamingOperation;
		cwd: string;
		sshRemote: SshRemoteConfig | undefined;
		effectiveRemoteCwd: string | undefined;
		gitArgs: string[];
	}
): Promise<GitRunCommandResult> {
	const { runId, operation, cwd, sshRemote, effectiveRemoteCwd, gitArgs } = options;

	// Full shell PATH so git hooks (Husky pre-push running npm, etc.) resolve
	// their tooling, and GIT_TERMINAL_PROMPT=0 so a missing credential fails
	// fast with a readable error instead of hanging on a prompt nobody can see.
	//
	// FORCE_COLOR / CLICOLOR_FORCE are for what those hooks run. A pre-push suite
	// is usually the longest, densest thing in this console, and every one of
	// those tools checks `isTTY` before coloring - which we are not - so without
	// these the failing test is the same gray as the 400 passing ones.
	let env: NodeJS.ProcessEnv = {
		...process.env,
		GIT_TERMINAL_PROMPT: '0',
		FORCE_COLOR: '1',
		CLICOLOR_FORCE: '1',
	};
	try {
		const shellPath = await getShellPath();
		if (shellPath) env = { ...env, PATH: shellPath };
	} catch (error) {
		captureMessage(
			`git:runCommand falling back to default PATH: ${error instanceof Error ? error.message : String(error)}`,
			'warning'
		);
	}

	let command = 'git';
	let args = gitArgs;
	let spawnCwd: string | undefined = cwd;
	if (sshRemote) {
		const sshCommand = await buildSshCommand(sshRemote, {
			command: 'git',
			args: gitArgs,
			cwd: effectiveRemoteCwd,
			env: sshRemote.remoteEnv,
		});
		command = sshCommand.command;
		args = sshCommand.args;
		// The remote cwd is applied inside the SSH payload; the local process
		// shouldn't inherit a path that may not exist on this machine.
		spawnCwd = undefined;
	}

	let bufferedStream: 'stdout' | 'stderr' | null = null;
	let bufferedChunk = '';
	let flushTimer: ReturnType<typeof setTimeout> | null = null;

	const flushOutput = () => {
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = null;
		}
		if (!bufferedStream || !bufferedChunk) {
			bufferedStream = null;
			bufferedChunk = '';
			return;
		}
		const stream = bufferedStream;
		const chunk = bufferedChunk;
		bufferedStream = null;
		bufferedChunk = '';
		sendToInvoker(event, 'git:commandOutput', { runId, stream, chunk });
	};

	const send = (chunk: string, stream: 'stdout' | 'stderr') => {
		if (!chunk) return;
		if (bufferedStream && bufferedStream !== stream) {
			flushOutput();
		}
		bufferedStream = stream;
		bufferedChunk += chunk;
		if (bufferedChunk.length >= GIT_OUTPUT_FLUSH_SIZE) {
			flushOutput();
			return;
		}
		if (!flushTimer) {
			flushTimer = setTimeout(flushOutput, GIT_OUTPUT_FLUSH_INTERVAL_MS);
		}
	};

	const handle = execFileStreaming(command, args, {
		cwd: spawnCwd,
		env,
		onChunk: send,
	});
	streamingGitRuns.set(runId, handle.cancel);
	// Cancel may have arrived while we were still setting up.
	if (pendingGitCancels.delete(runId)) handle.cancel();

	try {
		const result = await handle.result;
		flushOutput();
		const cancelled = result.exitCode === 'SIGTERM';
		return {
			success: result.exitCode === 0,
			exitCode: result.exitCode,
			cancelled,
			error:
				result.exitCode === 0 || cancelled
					? undefined
					: plainGitErrorText(result.stderr) || `git ${operation} exited with ${result.exitCode}`,
		};
	} finally {
		flushOutput();
		streamingGitRuns.delete(runId);
		pendingGitCancels.delete(runId);
	}
}

/**
 * Register the streaming remote-sync Git IPC handlers: runCommand, cancelCommand.
 *
 * These are the only git operations the user watches happen: they hit the
 * network, can take a while, and their progress output is the point. Instead
 * of buffering, the child's stdout/stderr are forwarded chunk-by-chunk to the
 * requesting window on `git:commandOutput` so the Git command modal can
 * render a live console.
 */
export function registerStreamingHandlers(): void {
	ipcMain.handle(
		'git:runCommand',
		async (
			event,
			options: {
				runId: string;
				operation: GitStreamingOperation;
				cwd: string;
				sshRemoteId?: string;
				remoteCwd?: string;
				/** push only: also set the upstream to origin/<current branch>. */
				setUpstream?: boolean;
			}
		): Promise<GitRunCommandResult> => {
			const { runId, operation, cwd, sshRemoteId, remoteCwd, setUpstream } = options;
			try {
				return await runStreamingGitCommand(event, {
					runId,
					operation,
					cwd,
					sshRemoteId,
					remoteCwd,
					setUpstream,
				});
			} catch (error) {
				logger.error('runCommand error', LOG_CONTEXT, {
					operation,
					message: error instanceof Error ? error.message : String(error),
				});
				return {
					success: false,
					exitCode: 1,
					cancelled: false,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		}
	);

	// Terminate an in-flight `git:runCommand` (the modal's Cancel button).
	ipcMain.handle(
		'git:cancelCommand',
		withIpcErrorLogging(handlerOpts('cancelCommand'), async (runId: string) => {
			const cancel = streamingGitRuns.get(runId);
			if (!cancel) {
				// The run has not spawned yet, so remember the cancel and apply it
				// the moment it does. (A runId is single-use, so at worst this
				// records a cancel for a run that already finished.)
				pendingGitCancels.add(runId);
				return { success: true };
			}
			cancel();
			return { success: true };
		})
	);
}
