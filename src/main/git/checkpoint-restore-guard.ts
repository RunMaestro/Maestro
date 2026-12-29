/**
 * Refuses a checkpoint restore while something else writes to the working tree.
 *
 * A restore saves the tree, deletes the untracked files, then writes the
 * checkpoint's files back. A file an agent creates after the save and before the
 * delete is in no checkpoint, and is gone.
 *
 * `branch-switch-guard.ts` holds the same line for a checkout. A restore has to
 * see more: Cue, plugin and `maestro-cli` playbook runs, which are not in the
 * process manager, and an Auto Run between two tasks, when no process runs at all.
 *
 * An agent may restore its own tree from its own turn, a playbook task that rolls
 * back a failed attempt for example. That turn is waiting for this command, so it
 * is not writing. A second turn of the same agent is. Cue and `maestro-cli`
 * playbook runs do not say which agent is calling, so those are refused.
 */

import { TAB_NAMING_SESSION_PREFIX } from '../constants';
import { getSessionsStore } from '../stores';
import { getAutoRunStateTracker } from '../autorun/autorun-state-tracker';
import { getHeadlessAgentActivity } from '../utils/headless-agent-activity';
import {
	agentIdFromProcessId,
	describeAgents,
	openGuardedWorkTree,
	type BranchSwitchGuardDeps,
	type WorkTreeProcess,
} from '../utils/branch-switch-guard';
import { getSessionIdsBusyWithCli } from '../../shared/cli-activity';
import { getSessionExecutionTarget, type ExecutionTarget } from '../../shared/executionTarget';
import type { StoredSession } from '../stores/types';
import type { CheckpointTarget, RestoreBlocker } from './checkpoints';

/** An agent process Cue started. */
export interface CueWorkTreeRun {
	/** Undefined when the engine no longer lists the run its process belongs to. */
	agentId?: string;
	cwd: string;
	overSsh: boolean;
}

export interface CheckpointRestoreGuardDeps extends BranchSwitchGuardDeps {
	getCueRuns?: () => CueWorkTreeRun[];
}

let guardDeps: CheckpointRestoreGuardDeps = {};

/** Give the guard the live process lists. Called once, with the git IPC handlers. */
export function configureCheckpointRestoreGuard(deps: CheckpointRestoreGuardDeps): void {
	guardDeps = deps;
}

/** Whether an agent's turns run here, over SSH, or on a paired machine. */
export function agentExecutionTarget(agent: StoredSession): ExecutionTarget {
	const { liftedTo, sshRemoteId, sessionSshRemoteConfig } = agent;
	return getSessionExecutionTarget({ liftedTo, sshRemoteId, sessionSshRemoteConfig });
}

/** The SSH remote an agent's turns run on, or undefined when they do not use SSH. */
export function agentSshRemoteId(agent: StoredSession): string | undefined {
	if (agentExecutionTarget(agent) !== 'ssh') return undefined;
	return agent.sshRemoteId || agent.sessionSshRemoteConfig?.remoteId || undefined;
}

/** The directory an agent's turns run in, on the host they run on. */
function agentTurnDir(agent: StoredSession): string {
	const override = agentSshRemoteId(agent) && agent.sessionSshRemoteConfig?.workingDirOverride;
	return override || agent.cwd;
}

/** Where a process works. An SSH spawn records the agent's `cwd`, not its remote override. */
function processDir(proc: WorkTreeProcess, agent: StoredSession | undefined): string {
	if (proc.sshRemoteId && agent?.sessionSshRemoteConfig?.workingDirOverride) {
		return agentTurnDir(agent);
	}
	return proc.projectPath || proc.cwd;
}

/**
 * The check `restoreCheckpoint` runs before it changes a file.
 *
 * `callerId` names the agent whose own turn asked for the restore, as its shell
 * does: the agent's id, or the process id of an Auto Run task.
 */
export function checkpointRestoreBlocker(
	target: CheckpointTarget,
	callerId?: string
): RestoreBlocker {
	const callerAgentId = callerId && agentIdFromProcessId(callerId);
	return async () => {
		const tree = await openGuardedWorkTree(target.cwd, target.sshRemote, target.remoteCwd);
		// Not a repo: the restore fails with its own message.
		if (!tree) return null;
		if (tree.remoteSync) {
			return `A git ${tree.remoteSync} is running in this working tree. Wait for it to finish before you restore a checkpoint.`;
		}

		const agents = new Map(
			getSessionsStore()
				.get('sessions', [])
				.map((agent) => [agent.id, agent])
		);
		const headlessRuns = getHeadlessAgentActivity().counts;
		const cliBusy = getSessionIdsBusyWithCli({ bypassCache: true });
		const autoRuns = getAutoRunStateTracker();

		/** Agent id -> how many of its runs work in this tree. */
		const runs = new Map<string, number>();
		const count = (agentId: string, by: number) => runs.set(agentId, (runs.get(agentId) ?? 0) + by);

		let callerIsAutoRunTask = false;
		for (const proc of guardDeps.getProcessManager?.()?.getAll() ?? []) {
			// Shell tabs stay open whether or not anything runs in them.
			if (proc.isTerminal) continue;
			// Naming a tab runs beside the tab's first turn, and never edits a file.
			if (proc.sessionId.startsWith(TAB_NAMING_SESSION_PREFIX)) continue;
			const agentId = agentIdFromProcessId(proc.sessionId);
			const dir = processDir(proc, agents.get(agentId));
			if (!dir || !(await tree.holds(dir, proc.sshRemoteId ?? undefined))) continue;
			count(agentId, 1);
			if (agentId === callerAgentId && proc.sessionId.startsWith(`${agentId}-batch-`)) {
				callerIsAutoRunTask = true;
			}
		}

		for (const run of guardDeps.getCueRuns?.() ?? []) {
			const agent = run.agentId ? agents.get(run.agentId) : undefined;
			// The process record of an SSH run holds a directory on this machine.
			const dir = run.overSsh ? agent && agentTurnDir(agent) : run.cwd;
			const host = run.overSsh ? agent && agentSshRemoteId(agent) : undefined;
			if (dir && (await tree.holds(dir, host))) count(run.agentId ?? 'cue', 1);
		}

		for (const agent of agents.values()) {
			// Its tree is on the paired machine, whatever its path is here.
			if (agentExecutionTarget(agent) === 'paired') continue;
			// A run paused on an error waits for the user, who may well want to
			// restore a checkpoint before resuming it.
			const autoRunning = autoRuns.isRunning(agent.id) && !autoRuns.getState(agent.id)?.errorPaused;
			const untracked = (headlessRuns[agent.id] ?? 0) + (cliBusy.has(agent.id) ? 1 : 0);
			if (!autoRunning && untracked === 0) continue;
			if (!(await tree.holds(agentTurnDir(agent), agentSshRemoteId(agent)))) continue;
			count(agent.id, untracked);
			// The run a calling task belongs to waits for that task. Any other
			// Auto Run can start its next one at any moment.
			if (autoRunning && !(agent.id === callerAgentId && callerIsAutoRunTask)) {
				count(agent.id, 1);
			}
		}

		// The caller is one of its agent's runs. Only another one is a writer.
		if (callerAgentId && runs.get(callerAgentId) === 1) runs.delete(callerAgentId);
		const busy = [...runs].filter(([, running]) => running > 0).map(([agentId]) => agentId);
		if (busy.length === 0) return null;

		const { who, plural } = describeAgents(busy, guardDeps.getAgentName);
		return `${who} ${plural ? 'are' : 'is'} working in this working tree. Wait for ${plural ? 'them' : 'it'} to finish before you restore a checkpoint.`;
	};
}
