/**
 * Preload API for git operations
 *
 * Provides the window.maestro.git namespace for:
 * - Git status, diff, branch operations
 * - Git log and commit viewing
 * - Git worktree operations for Auto Run parallelization
 * - GitHub CLI integration (PR creation, gists)
 * - SSH remote support for all operations
 */

import { bindInvoke, subscribeIpc } from './ipc-helpers';
import type {
	GitCommandOutputChunk,
	GitRunCommandResult,
	GitStreamingOperation,
} from '../../shared/gitUtils';
import type { WorktreeRemovalStatus } from '../../shared/worktreeRemoval';
import type {
	CheckpointListResult,
	CheckpointResult,
	CreateCheckpointOptions,
	DeleteCheckpointResult,
	RestoreCheckpointResult,
} from '../../shared/gitCheckpoints';

/**
 * Git worktree information
 */
export interface WorktreeInfo {
	success: boolean;
	exists?: boolean;
	isWorktree?: boolean;
	currentBranch?: string;
	repoRoot?: string;
	error?: string;
}

/**
 * Git worktree list entry
 */
export interface WorktreeEntry {
	path: string;
	/** Physical identity for the raw registry path, including a missing leaf candidate. */
	resolvedPath?: string;
	/** The registry path's individual filesystem probe could not be completed. */
	pathUnresolved?: boolean;
	/** The directory was absent when its reachable parent was probed. */
	pathMissing?: boolean;
	/** Git retains a registration for a worktree that can be pruned. */
	isPrunable?: boolean;
	head: string;
	branch: string | null;
	isBare: boolean;
}

/**
 * Git subdirectory scan result
 */
export interface GitSubdirEntry {
	path: string;
	name: string;
	isWorktree: boolean;
	branch: string | null;
	repoRoot: string | null;
}

/**
 * Git log entry
 */
export interface GitLogEntry {
	hash: string;
	shortHash: string;
	author: string;
	date: string;
	refs: string[];
	subject: string;
}

/**
 * Git graph node - like GitLogEntry but with parent hashes for topology rendering.
 */
export interface GitGraphNode {
	hash: string;
	shortHash: string;
	parents: string[];
	author: string;
	date: string;
	refs: string[];
	subject: string;
}

/**
 * Discovered worktree event data
 */
export interface WorktreeDiscoveredData {
	sessionId: string;
	worktree: {
		path: string;
		name: string;
		branch: string | null;
	};
}

/**
 * Removed worktree event data
 */
export interface WorktreeRemovedData {
	sessionId: string;
	worktreePath: string;
}

/**
 * Result of the `git.worktreeSetup` IPC.
 *
 * Shared between the preload bridge and the renderer global declaration so
 * the contract stays in one place.
 *
 * Named `GitWorktreeSetupResult` to avoid colliding with the higher-level
 * `WorktreeSetupResult` exported from `renderer/hooks/batch/useWorktreeManager`.
 */
export interface GitWorktreeSetupResult {
	success: boolean;
	created?: boolean;
	currentBranch?: string;
	requestedBranch?: string;
	branchMismatch?: boolean;
	/** True when the branch was already attached to a worktree on disk. */
	alreadyExisted?: boolean;
	/** Path of the existing worktree when alreadyExisted is true. */
	existingPath?: string;
	error?: string;
}

/**
 * Context passed to the post-create setup script, surfaced to it as MAESTRO_*
 * environment variables.
 */
export interface WorktreeSetupScriptContext {
	/** Absolute path of the newly created worktree (the script's cwd) */
	worktreePath: string;
	/** Branch checked out in the new worktree */
	branchName: string;
	/** Absolute path of the main repository the worktree was created from */
	mainRepoPath: string;
	/** Branch the new branch was based on, when one was specified */
	baseBranch?: string;
}

/**
 * Result of the `git.worktreeRunSetup` IPC.
 */
export interface GitWorktreeRunSetupResult {
	/** True when the script ran and exited 0 (also true when nothing was configured) */
	success: boolean;
	/** False when no script was configured, so nothing was executed */
	ran: boolean;
	exitCode?: number | string;
	stdout: string;
	stderr: string;
	error?: string;
}

/**
 * Result of the `git.worktreeCheckout` IPC.
 */
export interface GitWorktreeCheckoutResult {
	success: boolean;
	hasUncommittedChanges: boolean;
	error?: string;
}

export interface GitStatusSummaryRequest {
	cwd: string;
	sshRemoteId?: string;
	remoteCwd?: string;
}

export interface GitStatusSummaryItem {
	branch?: string;
	fileCount: number;
	notARepo?: boolean;
	timedOut?: boolean;
}

const invoke = bindInvoke('git');

type GitRemoteArgs = [cwd: string, sshRemoteId?: string, remoteCwd?: string];
type GitResult = { success: boolean; error?: string };

/**
 * Creates the git API object for preload exposure
 */
export function createGitApi() {
	return {
		status: invoke<GitRemoteArgs, { stdout: string; stderr: string; timedOut?: boolean }>('status'),
		statusSummaryBatch: invoke<[requests: GitStatusSummaryRequest[]], GitStatusSummaryItem[]>(
			'statusSummaryBatch'
		),
		diff: invoke<
			[cwd: string, file?: string, sshRemoteId?: string, remoteCwd?: string],
			{ stdout: string; stderr: string }
		>('diff'),
		isRepo: invoke<GitRemoteArgs, boolean>('isRepo'),
		init: invoke<GitRemoteArgs, GitResult>('init'),
		commitAll: invoke<
			[cwd: string, message: string, sshRemoteId?: string, remoteCwd?: string, paths?: string[]],
			{ success: boolean; committed: boolean; commitHash?: string; error?: string }
		>('commitAll'),
		stage: invoke<
			[cwd: string, paths: string[], sshRemoteId?: string, remoteCwd?: string],
			GitResult
		>('stage'),
		unstage: invoke<
			[cwd: string, paths: string[], sshRemoteId?: string, remoteCwd?: string],
			GitResult
		>('unstage'),
		revert: invoke<
			[cwd: string, paths: string[], sshRemoteId?: string, remoteCwd?: string],
			GitResult
		>('revert'),
		reviewDiff: invoke<GitRemoteArgs, { stdout: string; error?: string }>('reviewDiff'),
		numstat: invoke<GitRemoteArgs, { stdout: string; stderr: string; timedOut?: boolean }>(
			'numstat'
		),
		branch: invoke<GitRemoteArgs, { stdout: string; stderr: string; timedOut?: boolean }>('branch'),
		branches: invoke<GitRemoteArgs, { branches: string[]; stderr?: string }>('branches'),
		tags: invoke<GitRemoteArgs, { tags: string[]; stderr?: string }>('tags'),
		remote: invoke<GitRemoteArgs, { stdout: string; stderr: string }>('remote'),
		info: invoke<
			[
				cwd: string,
				sshRemoteId?: string,
				remoteCwd?: string,
				options?: { includeNumstat?: boolean },
			],
			{
				branch: string;
				remote: string;
				behind: number;
				ahead: number;
				uncommittedChanges: number;
				statusStdout?: string;
				numstatStdout?: string;
				notARepo?: boolean;
				timedOut?: boolean;
			}
		>('info'),
		log: invoke<
			[cwd: string, options?: { limit?: number; search?: string }, sshRemoteId?: string],
			{ entries: GitLogEntry[]; error: string | null }
		>('log'),
		graph: invoke<
			[cwd: string, options?: { limit?: number }, sshRemoteId?: string, remoteCwd?: string],
			{ nodes: GitGraphNode[]; error: string | null }
		>('graph'),
		switchBranch: invoke<
			[cwd: string, branchName: string, sshRemoteId?: string, remoteCwd?: string],
			{ success: boolean; stdout: string; stderr: string }
		>('switch'),
		runCommand: invoke<
			[
				options: {
					runId: string;
					operation: GitStreamingOperation;
					cwd: string;
					sshRemoteId?: string;
					remoteCwd?: string;
					setUpstream?: boolean;
				},
			],
			GitRunCommandResult
		>('runCommand'),
		cancelCommand: invoke<[runId: string], { success: boolean }>('cancelCommand'),
		onCommandOutput: (callback: (data: GitCommandOutputChunk) => void): (() => void) =>
			subscribeIpc('git:commandOutput', callback),
		checkoutBranch: invoke<
			[
				cwd: string,
				branch: string,
				createTracking?: boolean,
				sshRemoteId?: string,
				remoteCwd?: string,
			],
			{ success: boolean; output?: string; error?: string }
		>('checkoutBranch'),
		commitCount: invoke<
			[cwd: string, sshRemoteId?: string],
			{ count: number; error: string | null }
		>('commitCount'),
		show: invoke<
			[cwd: string, hash: string, sshRemoteId?: string],
			{ stdout: string; stderr: string }
		>('show'),
		showFile: invoke<
			[cwd: string, ref: string, filePath: string, sshRemoteId?: string],
			{ content?: string; error?: string }
		>('showFile'),

		// Git worktree operations
		worktreeInfo: invoke<[worktreePath: string, sshRemoteId?: string], WorktreeInfo>(
			'worktreeInfo'
		),
		getRepoRoot: invoke<
			[cwd: string, sshRemoteId?: string],
			{ success: boolean; root?: string; prefix?: string; error?: string }
		>('getRepoRoot'),
		worktreeSetup: invoke<
			[
				mainRepoCwd: string,
				worktreePath: string,
				branchName: string,
				sshRemoteId?: string,
				baseBranch?: string,
			],
			GitWorktreeSetupResult
		>('worktreeSetup'),
		worktreeRunSetup: invoke<
			[script: string, context: WorktreeSetupScriptContext, sshRemoteId?: string],
			GitWorktreeRunSetupResult
		>('worktreeRunSetup'),
		worktreeCheckout: invoke<
			[worktreePath: string, branchName: string, createIfMissing: boolean, sshRemoteId?: string],
			GitWorktreeCheckoutResult
		>('worktreeCheckout'),
		// Worktree checkpoints. See src/shared/gitCheckpoints.ts for the model.
		checkpointCreate: invoke<
			[cwd: string, options?: CreateCheckpointOptions, sshRemoteId?: string, remoteCwd?: string],
			CheckpointResult
		>('checkpointCreate'),
		/** Newest first. `allWorktrees` lists every worktree's: refs are shared repo-wide. */
		checkpointList: invoke<
			[cwd: string, options?: { allWorktrees?: boolean }, sshRemoteId?: string, remoteCwd?: string],
			CheckpointListResult
		>('checkpointList'),
		/** Takes a safety checkpoint first and returns it. Leaves HEAD and the branch alone. */
		checkpointRestore: invoke<
			[cwd: string, checkpointId: string, sshRemoteId?: string, remoteCwd?: string],
			RestoreCheckpointResult
		>('checkpointRestore'),
		/** Deletes the ref. Its objects are left to `git gc`. */
		checkpointDelete: invoke<
			[cwd: string, checkpointId: string, sshRemoteId?: string, remoteCwd?: string],
			DeleteCheckpointResult
		>('checkpointDelete'),
		createPR: invoke<
			[
				worktreePath: string,
				baseBranch: string,
				title: string,
				body: string,
				ghPath?: string,
				sshRemoteId?: string,
			],
			{ success: boolean; prUrl?: string; error?: string }
		>('createPR'),
		getDefaultBranch: invoke<
			[cwd: string, sshRemoteId?: string],
			{ success: boolean; branch?: string; error?: string }
		>('getDefaultBranch'),
		checkGhCli: invoke<
			[ghPath?: string, sshRemoteId?: string],
			{ installed: boolean; authenticated: boolean }
		>('checkGhCli'),
		createGist: invoke<
			[filename: string, content: string, description: string, isPublic: boolean, ghPath?: string],
			{ success: boolean; gistUrl?: string; error?: string }
		>('createGist'),
		listWorktrees: invoke<
			[cwd: string, sshRemoteId?: string, basePath?: string, sessionPaths?: string[]],
			{
				worktrees: WorktreeEntry[];
				resolvedCwd?: string;
				resolvedBasePath?: string;
				resolvedSessionPaths?: Record<string, string>;
				missingSessionPaths?: string[];
				unresolvedSessionPaths?: string[];
			}
		>('listWorktrees'),
		scanWorktreeDirectory: invoke<
			[parentPath: string, sshRemoteId?: string],
			{ gitSubdirs: GitSubdirEntry[]; scanFailed?: boolean; unresolvedPaths?: string[] }
		>('scanWorktreeDirectory'),
		watchWorktreeDirectory: invoke<
			[sessionId: string, worktreePath: string, sshRemoteId?: string],
			{ success: boolean; error?: string; isRemote?: boolean; message?: string }
		>('watchWorktreeDirectory'),
		unwatchWorktreeDirectory: invoke<[sessionId: string], { success: boolean }>(
			'unwatchWorktreeDirectory'
		),
		removeWorktree: invoke<
			[worktreePath: string, force?: boolean, sshRemoteId?: string],
			{ success: boolean; error?: string; hasUncommittedChanges?: boolean }
		>('removeWorktree'),
		worktreeRemovalStatus: invoke<
			[worktreePath: string, sshRemoteId?: string],
			WorktreeRemovalStatus
		>('worktreeRemovalStatus'),
		onWorktreeDiscovered: (callback: (data: WorktreeDiscoveredData) => void): (() => void) =>
			subscribeIpc('worktree:discovered', callback),
		onWorktreeRemoved: (callback: (data: WorktreeRemovedData) => void): (() => void) =>
			subscribeIpc('worktree:removed', callback),
	};
}

/**
 * TypeScript type for the git API
 */
export type GitApi = ReturnType<typeof createGitApi>;
