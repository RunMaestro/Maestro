/**
 * collectActiveOperations.ts
 *
 * Single source of truth for "is Maestro busy right now?" across every kind of
 * in-flight work: thinking AI agents, Auto Run batches, running terminal tasks,
 * Maestro Cue runs, and active group chats.
 *
 * Used both by the quit-confirmation check (decide whether to warn) and by the
 * "Quit when idle" watcher (decide when everything has finally gone quiet).
 *
 * An agent on a Federation host is absent too: its turns and Auto Runs are the
 * host's, and they go on when this app quits.
 *
 * Feedback drafts are deliberately absent. They persist to disk and are
 * resumable, and every confirmed quit writes out the editor open in each window
 * first (`saveSessionsAndConfirmQuit`), so a draft is neither an operation to
 * wait for nor work at risk.
 */

import { useSessionStore } from '../stores/sessionStore';
import { useBatchStore, selectActiveBatchSessionIds } from '../stores/batchStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import { getBusyGroupChatIds } from './groupChatStatus';
import { getActiveShellCommandCount } from '../services/shellCommand';
import { hostedTargetOf } from '../services/hostedTurns';
import type { Session } from '../types';

/** The agents thinking on this computer, whose work a quit interrupts. */
export function busyAgentsHere(sessions: readonly Session[]): Session[] {
	return sessions.filter(
		(s) =>
			s.state === 'busy' && s.busySource === 'ai' && s.toolType !== 'terminal' && !hostedTargetOf(s)
	);
}

/** The Auto Runs working on this computer, out of `runIds`. */
export function autoRunsHere(sessions: readonly Session[], runIds: readonly string[]): string[] {
	const hosted = new Set(sessions.filter((s) => hostedTargetOf(s)).map((s) => s.id));
	return runIds.filter((id) => !hosted.has(id));
}

export interface ActiveOperationsSnapshot {
	/** Number of AI agents currently thinking (busySource 'ai', non-terminal). */
	busyAgentCount: number;
	/** Session IDs with an Auto Run batch in progress. */
	activeBatchSessionIds: string[];
	/** Human-readable running terminal tasks, e.g. "rc: npm test". */
	activeTerminalTasks: string[];
	/** Count of in-flight Maestro Cue runs (agent + shell + cli). */
	activeCueRunCount: number;
	/** Count of group chats that aren't idle (moderator thinking or agents working). */
	activeGroupChatCount: number;
	/** Count of in-flight command-card shell runs (`!` commands). */
	activeShellCommandCount: number;
	/**
	 * True when at least one real operation is in flight. This is the gate the
	 * idle-quit watcher waits to clear.
	 */
	hasActiveOperations: boolean;
}

export interface CollectActiveOperationsOptions {
	/**
	 * Agents whose Auto Run should not count as an active operation: neither the
	 * run itself nor the agent's busy state while it works a task. The
	 * "Quit when idle" watcher passes the runs it will save and resume, so it
	 * waits only for the rest.
	 */
	ignoreAutoRunSessionIds?: readonly string[];
}

/**
 * Query the main process for running child processes inside terminal tabs.
 *
 * When `failClosed` is false (the default, used by quit confirmation and Quit
 * when idle), an IPC failure degrades to `[]`. When `failClosed` is true (used
 * by unattended update/relaunch checks), the error is rethrown so the caller
 * holds the restart instead of guessing that nothing is running.
 */
export async function getActiveTerminalTasks(
	sessions: ReturnType<typeof useSessionStore.getState>['sessions'],
	options?: { failClosed?: boolean }
): Promise<string[]> {
	const failClosed = options?.failClosed === true;
	try {
		const activeProcesses = failClosed
			? await window.maestro.process.getActiveProcesses({
					bypassCache: true,
					includeRemoteTerminalWork: true,
				})
			: await window.maestro.process.getActiveProcesses();
		if (
			failClosed &&
			activeProcesses.some((p) => p.isTerminal && p.childProcessesUnknown === true)
		) {
			throw new Error('Could not inspect terminal child processes');
		}
		return activeProcesses
			.filter((p) => p.isTerminal && p.childProcesses && p.childProcesses.length > 0)
			.flatMap((p) => {
				const session = sessions.find((s) => p.sessionId.startsWith(s.id));
				const agentName = session?.name ?? 'Terminal';
				return p.childProcesses!.map((child) => {
					const cmdBasename = child.command.split('/').pop() || child.command;
					return `${agentName}: ${cmdBasename}`;
				});
			});
	} catch (error) {
		if (failClosed) throw error;
		// If we can't fetch processes, treat as no terminal tasks.
		return [];
	}
}

/**
 * Snapshots every active-operation source. Reads stores synchronously via
 * getState() and queries the main process for terminal/Cue activity. Never
 * throws - IPC failures degrade to "nothing running" for that source.
 */
export async function collectActiveOperations(
	options: CollectActiveOperationsOptions = {}
): Promise<ActiveOperationsSnapshot> {
	const sessions = useSessionStore.getState().sessions;
	const ignored = new Set(options.ignoreAutoRunSessionIds ?? []);

	// Thinking AI agents (terminal-driven busy state doesn't count here).
	const busyAgents = busyAgentsHere(sessions).filter((s) => !ignored.has(s.id));

	// Auto Run batches in progress (processor may sit between tasks with the
	// agent momentarily idle, so this is tracked independently of busy state).
	const activeBatchSessionIds = autoRunsHere(
		sessions,
		selectActiveBatchSessionIds(useBatchStore.getState())
	).filter((id) => !ignored.has(id));

	// Running terminal child processes (long builds, test runs, etc.).
	const activeTerminalTasks = await getActiveTerminalTasks(sessions);

	// In-flight Maestro Cue runs across all executors.
	let activeCueRunCount = 0;
	try {
		const runs = await window.maestro.cue.getActiveRuns();
		activeCueRunCount = runs.length;
	} catch {
		// Cue may be disabled or the engine not started; treat as none.
	}

	// Active group chats, via the shared predicate rather than a local reading of
	// `groupChatStates`. That map is keyed by every room ever seen and can outlive
	// a deleted one, so counting its values reported chats that no longer exist as
	// running - and it ignores `participantStates` entirely, so a room whose
	// moderator is idle while its agents are still working counted as finished.
	// `getBusyGroupChatIds` intersects with the live list and picks the right
	// state pair for the active room versus the rest.
	const gcStore = useGroupChatStore.getState();
	const activeGroupChatCount = getBusyGroupChatIds(gcStore.groupChats, gcStore).length;
	const activeShellCommandCount = getActiveShellCommandCount();

	const hasActiveOperations =
		busyAgents.length > 0 ||
		activeBatchSessionIds.length > 0 ||
		activeTerminalTasks.length > 0 ||
		activeCueRunCount > 0 ||
		activeGroupChatCount > 0 ||
		activeShellCommandCount > 0;

	return {
		busyAgentCount: busyAgents.length,
		activeBatchSessionIds,
		activeTerminalTasks,
		activeCueRunCount,
		activeGroupChatCount,
		activeShellCommandCount,
		hasActiveOperations,
	};
}
