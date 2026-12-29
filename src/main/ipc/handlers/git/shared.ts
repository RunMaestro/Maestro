import { ipcMain, type BrowserWindow } from 'electron';
import {
	createHandlerOpts,
	createIpcHandler,
	withIpcErrorLogging,
} from '../../../utils/ipcHandler';
import type { BranchSwitchGuardDeps } from '../../../utils/branch-switch-guard';
import type { CheckpointRestoreGuardDeps } from '../../../git/checkpoint-restore-guard';
import type { ExecResult } from '../../../utils/execFile';
import { isGitTimeout } from '../../../utils/remote-git';
import { getSshRemoteById } from '../../../stores';
import type { SshRemoteConfig } from '../../../../shared/types';

export const LOG_CONTEXT = '[Git]';

/**
 * Dependencies for Git handlers
 */
export interface GitHandlerDependencies {
	/** Settings store for accessing SSH remote configurations */
	settingsStore: {
		get: (key: string, defaultValue?: unknown) => unknown;
	};
	/**
	 * Returns the current main window (or null). Used to route worktree
	 * watcher events through safeSend so web-desktop bridge clients receive
	 * them alongside the desktop renderer.
	 */
	getMainWindow: () => BrowserWindow | null;
	/** Live processes, so a branch switch can refuse while an agent works in the tree. */
	getProcessManager?: BranchSwitchGuardDeps['getProcessManager'];
	/** Agent name for an agent id, for the refusal message. */
	getAgentName?: BranchSwitchGuardDeps['getAgentName'];
	/** Live Cue agent processes, which the process manager does not list. */
	getCueRuns?: CheckpointRestoreGuardDeps['getCueRuns'];
}

/** Helper to create handler options with Git context */
export const handlerOpts = createHandlerOpts(LOG_CONTEXT, false);

/**
 * Reply shape for the polled read-only channels (status, numstat, branch).
 * `timedOut` is present only when git did not answer, so the renderer can keep
 * its last good value instead of reading the empty stdout as "no changes" or
 * "no branch".
 */
export function readOnlyGitReply(
	result: ExecResult,
	options: { trim?: boolean } = {}
): { stdout: string; stderr: string; timedOut?: boolean } {
	const reply = {
		stdout: options.trim ? result.stdout.trim() : result.stdout,
		stderr: result.stderr,
	};
	return isGitTimeout(result) ? { ...reply, timedOut: true } : reply;
}

export interface GitExecutionContext {
	sshRemote: SshRemoteConfig | undefined;
	effectiveRemoteCwd: string | undefined;
	missingRemoteError: string | undefined;
}

/**
 * Resolve optional SSH remote config and effective remote working directory
 * for a `git:*` handler call.
 */
export function resolveGitContext(
	cwd: string,
	sshRemoteId?: string,
	remoteCwd?: string
): GitExecutionContext {
	const sshRemote = sshRemoteId ? getSshRemoteById(sshRemoteId) : undefined;
	return {
		sshRemote,
		effectiveRemoteCwd: sshRemote ? remoteCwd || cwd : undefined,
		missingRemoteError:
			sshRemoteId && !sshRemote ? `SSH remote not found: ${sshRemoteId}` : undefined,
	};
}

/**
 * Resolve a required SSH remote by id, throwing if missing or disabled.
 */
export function requireSshRemote(sshRemoteId: string): SshRemoteConfig {
	const sshRemote = getSshRemoteById(sshRemoteId);
	if (!sshRemote) throw new Error(`SSH remote not found: ${sshRemoteId}`);
	return sshRemote;
}

/**
 * Register a `git:<operation>` IPC handler with standard Git error logging.
 */
export function registerGitHandler<
	TArgs extends unknown[],
	TResult extends Record<string, unknown>,
>(operation: string, handler: (...args: TArgs) => Promise<TResult>, mode: 'ipc'): void;
export function registerGitHandler<TArgs extends unknown[], TResult>(
	operation: string,
	handler: (...args: TArgs) => Promise<TResult>,
	mode?: 'logging'
): void;
export function registerGitHandler<TArgs extends unknown[], TResult>(
	operation: string,
	handler: (...args: TArgs) => Promise<TResult>,
	mode: 'logging' | 'ipc' = 'logging'
): void {
	const wrapped =
		mode === 'ipc'
			? createIpcHandler(
					handlerOpts(operation),
					handler as (...args: TArgs) => Promise<Record<string, unknown>>
				)
			: withIpcErrorLogging(handlerOpts(operation), handler);
	ipcMain.handle(`git:${operation}`, wrapped);
}
