/**
 * @file branch-switch-guard.ts
 * @description Refuses a branch switch while something depends on the working tree.
 *
 * A checkout rewrites every file that differs between the two branches. Two kinds
 * of work read those files while they run, and break when the files change under
 * them:
 *
 * - A push or pull Maestro started. The pre-push hook validates the WORKING TREE,
 *   not the commit it pushes. On 2026-10-03 a branch switch mid-push deleted ~130
 *   files that only main had, Prettier hit ENOENT on each, and the push failed.
 *   A switch that happens to pass is worse: it validates the other branch's files.
 * - An agent running a turn there. It reads and edits files of one branch, then
 *   finds itself on another.
 *
 * Scope is the git working tree, not the agent. Worktrees have their own trees, so
 * an agent busy in a worktree does not block a switch in the main checkout.
 *
 * This guards branch switches Maestro performs. A `git checkout` typed in a shell
 * does not pass through here.
 */

import fs from 'fs/promises';
import path from 'path';
import { execGit, READ_ONLY_GIT_TIMEOUT_MS } from './remote-git';
import type { ExecResult } from './execFile';
import type { SshRemoteConfig } from '../../shared/types';

/** Minimal slice of a ManagedProcess this module reads. */
export interface WorkTreeProcess {
	sessionId: string;
	cwd: string;
	isTerminal: boolean;
	projectPath?: string;
	sshRemoteId?: string;
}

/** Minimal slice of ProcessManager this module reads. */
export interface WorkTreeProcessSource {
	getAll(): WorkTreeProcess[];
}

export interface BranchSwitchGuardDeps {
	getProcessManager?: () => WorkTreeProcessSource | null | undefined;
	/** Agent name for an agent id, so the refusal can say who is working. */
	getAgentName?: (agentId: string) => string | undefined;
}

/** In-flight push/pull runs, keyed by work tree (see `workTreeKey`). */
const remoteSyncsInFlight = new Map<string, { operation: string; count: number }>();

function workTreeKey(sshRemoteId: string | undefined, root: string): string {
	return `${sshRemoteId ?? 'local'}:${root}`;
}

/** What `ssh` itself exits with when the connection fails, or when it is stopped. */
const SSH_CONNECTION_FAILED = 255;

/** Ask git for the top directory of the work tree that holds `dir`. */
function askWorkTreeRoot(dir: string, sshRemote?: SshRemoteConfig | null, timeout?: number) {
	return execGit(
		['rev-parse', '--show-toplevel'],
		dir,
		sshRemote,
		sshRemote ? dir : undefined,
		timeout ? { timeout } : undefined
	);
}

/**
 * Whether git on the SSH host answered. A timeout, a signal, or an `ssh` that did
 * not start (its exit code is a string) says nothing about the directory.
 */
function hostAnswered({ exitCode, signal }: ExecResult): boolean {
	return typeof exitCode === 'number' && exitCode !== SSH_CONNECTION_FAILED && !signal;
}

/** The directory in git's answer, or null when `dir` is in no work tree. */
function workTreeRootFrom(result: ExecResult): string | null {
	if (result.exitCode !== 0) return null;
	// Never `trim()`: a directory name may itself start or end with a space.
	return result.stdout.replace(/\r?\n$/, '') || null;
}

/** Top directory of the git work tree that holds `dir`, or null if none. */
async function resolveWorkTreeRoot(
	dir: string,
	sshRemote?: SshRemoteConfig | null
): Promise<string | null> {
	return workTreeRootFrom(await askWorkTreeRoot(dir, sshRemote));
}

/**
 * Mark a push/pull as running in the work tree that holds `cwd` until the
 * returned release function is called. Call release in a `finally`.
 */
export async function beginRemoteSync(
	operation: string,
	cwd: string,
	sshRemote?: SshRemoteConfig | null,
	remoteCwd?: string
): Promise<() => void> {
	const root = await resolveWorkTreeRoot(sshRemote ? remoteCwd || cwd : cwd, sshRemote);
	if (!root) return () => {};
	const key = workTreeKey(sshRemote?.id, root);
	const entry = remoteSyncsInFlight.get(key);
	if (entry) entry.count += 1;
	else remoteSyncsInFlight.set(key, { operation, count: 1 });

	let released = false;
	return () => {
		if (released) return;
		released = true;
		const current = remoteSyncsInFlight.get(key);
		if (!current) return;
		current.count -= 1;
		if (current.count <= 0) remoteSyncsInFlight.delete(key);
	};
}

function isWithin(child: string, parent: string, pathMod: typeof path.posix): boolean {
	const rel = pathMod.relative(parent, child);
	// Compare the whole first segment: a directory may be named `..cache`.
	return rel.split(pathMod.sep)[0] !== '..' && !pathMod.isAbsolute(rel);
}

async function realpathOrSelf(p: string): Promise<string> {
	try {
		return await fs.realpath(p);
	} catch {
		return p;
	}
}

/** A git work tree, and the questions a guard asks about it. */
export interface GuardedWorkTree {
	/** The push or pull Maestro is running here, or undefined. */
	remoteSync: string | undefined;
	/** Whether `dir` on that host (undefined for this machine) is in this work tree. */
	holds(dir: string, sshRemoteId: string | undefined): Promise<boolean>;
}

/**
 * The work tree that holds the directory, or null when it is not in a repo.
 *
 * When the SSH host does not answer, its work trees cannot be told apart, so
 * everything Maestro runs on that host counts as being in this one.
 */
export async function openGuardedWorkTree(
	cwd: string,
	sshRemote?: SshRemoteConfig | null,
	remoteCwd?: string
): Promise<GuardedWorkTree | null> {
	const answer = await askWorkTreeRoot(
		sshRemote ? remoteCwd || cwd : cwd,
		sshRemote,
		sshRemote ? READ_ONLY_GIT_TIMEOUT_MS : undefined
	);
	const root = workTreeRootFrom(answer);
	if (!root) return sshRemote && !hostAnswered(answer) ? unansweredWorkTree(sshRemote.id) : null;
	const localRoot = sshRemote ? root : await realpathOrSelf(root);
	let hostAnswers = true;
	return {
		remoteSync: remoteSyncsInFlight.get(workTreeKey(sshRemote?.id, root))?.operation,
		holds: async (candidate, sshRemoteId) => {
			if (sshRemoteId !== (sshRemote?.id ?? undefined)) return false;
			if (sshRemote) {
				if (candidate === root) return true;
				// A host that stopped answering cannot say the directory is elsewhere, so
				// the caller has to wait. Asking about the next one would stall as well.
				if (!hostAnswers) return true;
				// Git resolves the symlinks on the host, which a path comparison here cannot.
				const found = await askWorkTreeRoot(candidate, sshRemote, READ_ONLY_GIT_TIMEOUT_MS);
				hostAnswers = hostAnswered(found);
				if (!hostAnswers) return true;
				const candidateRoot = workTreeRootFrom(found);
				return candidateRoot ? candidateRoot === root : isWithin(candidate, root, path.posix);
			}
			const dir = await realpathOrSelf(candidate);
			if (!isWithin(dir, localRoot, path)) return false;
			if (dir === localRoot) return true;
			// A worktree nested inside the repo is its own work tree.
			const ownRoot = await resolveWorkTreeRoot(dir);
			return !ownRoot || (await realpathOrSelf(ownRoot)) === localRoot;
		},
	};
}

/** Stands for every work tree on a host that did not answer. */
function unansweredWorkTree(hostId: string): GuardedWorkTree {
	const onHost = workTreeKey(hostId, '');
	return {
		remoteSync: [...remoteSyncsInFlight].find(([key]) => key.startsWith(onHost))?.[1].operation,
		holds: async (_dir, sshRemoteId) => sshRemoteId === hostId,
	};
}

/** Agent names as a sentence subject: "A", "A and B", "A, B and C". */
export function describeAgents(
	agentIds: Iterable<string>,
	getAgentName: BranchSwitchGuardDeps['getAgentName']
): { who: string; plural: boolean } {
	const unique = [...new Set([...agentIds].map((id) => getAgentName?.(id) || 'an agent'))];
	const who =
		unique.length === 1
			? unique[0]
			: `${unique.slice(0, -1).join(', ')} and ${unique[unique.length - 1]}`;
	return { who: who.charAt(0).toUpperCase() + who.slice(1), plural: unique.length > 1 };
}

/** `{agentId}-ai-{tabId}`, `{agentId}-batch-...`, etc. -> `{agentId}`. */
export function agentIdFromProcessId(processId: string): string {
	const match = /^(.+?)-(?:ai|batch|cue|synopsis)(?:-|$)/.exec(processId);
	return match ? match[1] : processId;
}

/**
 * Why a branch switch in the work tree that holds `cwd` must not happen now,
 * or null when it is safe.
 */
export async function branchSwitchBlocker(
	deps: BranchSwitchGuardDeps,
	cwd: string,
	sshRemote?: SshRemoteConfig | null,
	remoteCwd?: string
): Promise<string | null> {
	const tree = await openGuardedWorkTree(cwd, sshRemote, remoteCwd);
	// Not a repo: git checkout will fail with its own message.
	if (!tree) return null;
	if (tree.remoteSync) {
		return `A git ${tree.remoteSync} is running in this working tree. Wait for it to finish before you change branch.`;
	}

	const processes = deps.getProcessManager?.()?.getAll() ?? [];
	const busyAgentIds = new Set<string>();
	for (const proc of processes) {
		// Shell tabs stay open whether or not anything runs in them.
		if (proc.isTerminal) continue;
		const agentDir = proc.projectPath || proc.cwd;
		if (!agentDir || !(await tree.holds(agentDir, proc.sshRemoteId ?? undefined))) continue;
		busyAgentIds.add(agentIdFromProcessId(proc.sessionId));
	}
	if (busyAgentIds.size === 0) return null;

	const { who, plural } = describeAgents(busyAgentIds, deps.getAgentName);
	const running = plural ? 'have turns running' : 'has a turn running';
	return `${who} ${running} in this working tree. Wait for it to finish before you change branch.`;
}

/** Test-only: forget every in-flight push/pull. */
export function __resetBranchSwitchGuardForTests(): void {
	remoteSyncsInFlight.clear();
}
