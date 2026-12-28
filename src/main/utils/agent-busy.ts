/**
 * @file agent-busy.ts
 * @description Answers "is this agent doing work right now?" from the main process.
 *
 * The persisted session record is NOT a usable source for this: `useDebouncedPersistence`
 * forces every session and tab back to `state: 'idle'` before writing, so a stuck busy
 * state can't survive a restart. Liveness therefore has to come from what is actually
 * running: a managed process keyed by the desktop's compound AI id (`{agentId}-ai-{tabId}`),
 * plus the CLI activity registry for playbook runs the CLI drives on that agent.
 *
 * Two levels are exported because two questions get asked:
 * - `isAiTabProcessActive()` - is THIS tab running a turn? (per-tab state display)
 * - `isAgentBusy()`          - is ANY tab of this agent running a turn? (may I engage it?)
 */

import { hasHeadlessAgentActivity } from './headless-agent-activity';
import { isSessionBusyWithCli } from '../../shared/cli-activity';
import { isTurnProcessInScope } from '../../shared/turnInterrupt';

/**
 * Minimal slice of ProcessManager this module needs, so callers can pass a real
 * manager, the group chat's `IProcessManager`, or a test double.
 */
export interface ProcessLivenessProbe {
	get(sessionId: string): unknown;
}

/**
 * Minimal slice of a stored session: its id, which tab is active, and its AI tabs.
 */
export interface AgentBusyProbeSession {
	id: string;
	activeTabId?: string;
	aiTabs?: Array<{ id?: string } | null | undefined>;
}

/**
 * True when a live agent process is attached to a specific AI tab.
 *
 * The active tab also answers to the legacy bare `{agentId}-ai` id, which older
 * spawn paths still use, so it is checked for that tab only.
 */
export function isAiTabProcessActive(
	processManager: ProcessLivenessProbe | null | undefined,
	agentId: string,
	tabId: string,
	isActiveTab: boolean
): boolean {
	if (!processManager) return false;
	return Boolean(
		processManager.get(`${agentId}-ai-${tabId}`) ||
		(isActiveTab && processManager.get(`${agentId}-ai`))
	);
}

/**
 * The AI turns running on an agent, one entry per live process. Reads the
 * process list rather than the agent's tabs, so it also sees a forced-parallel
 * turn (`{agentId}-ai-{tabId}-fp-{ts}`) and a turn whose tab was just closed.
 */
export function listAgentAiProcesses<T extends { sessionId: string }>(
	processes: readonly T[],
	agentId: string
): T[] {
	const base = `${agentId}-ai`;
	return processes.filter((p) => p.sessionId === base || p.sessionId.startsWith(`${base}-`));
}

/**
 * True when any AI tab of this agent is running a turn, or the CLI is running a
 * playbook against it.
 *
 * Used to decide whether it is safe to hand the agent more work from somewhere
 * else (Group Chat delegation, for instance) - two processes in one working
 * directory conflict over the same files.
 */
export function isAgentBusy(
	session: AgentBusyProbeSession,
	processManager: ProcessLivenessProbe | null | undefined,
	cliBusySessionIds?: ReadonlySet<string>
): boolean {
	if (
		hasHeadlessAgentActivity(session.id) ||
		(cliBusySessionIds ? cliBusySessionIds.has(session.id) : isSessionBusyWithCli(session.id))
	)
		return true;
	if (!processManager) return false;

	const aiTabs = session.aiTabs ?? [];
	for (const tab of aiTabs) {
		if (!tab || typeof tab.id !== 'string') continue;
		if (isAiTabProcessActive(processManager, session.id, tab.id, tab.id === session.activeTabId)) {
			return true;
		}
	}
	return false;
}

/**
 * The state main reports for one AI tab: `busy` exactly while a turn process runs on it (or, on
 * the active tab, while the CLI drives a playbook), never because a stored record says so.
 *
 * A stored `busy` outlives its turn whenever a save skipped the renderer's persistence reset, and a
 * Federation client draws whatever a desktop host reports: a host that served the stored field
 * showed a finished tab "Thinking" for half a day, and a Stop found nothing to end. Without a
 * process table (startup, a test double) main cannot tell, so the stored state stands.
 */
export function reportedAiTabState<S>(
	processManager: ProcessLivenessProbe | null | undefined,
	agentId: string,
	tab: { id: string; state?: S },
	isActiveTab: boolean,
	cliBusy = false
): S | 'busy' | 'idle' | undefined {
	if (
		isAiTabProcessActive(processManager, agentId, tab.id, isActiveTab) ||
		(isActiveTab && cliBusy)
	)
		return 'busy';
	return processManager && tab.state === 'busy' ? 'idle' : tab.state;
}

/** The agent-level twin of `reportedAiTabState`: live work first, a stored `busy` never. */
export function reportedAgentState<S>(
	session: AgentBusyProbeSession,
	storedState: S,
	processManager: ProcessLivenessProbe | null | undefined,
	cliBusySessionIds?: ReadonlySet<string>
): S | 'busy' | 'idle' {
	if (isAgentBusy(session, processManager, cliBusySessionIds)) return 'busy';
	return processManager && storedState === 'busy' ? 'idle' : storedState;
}

/**
 * The slice of ProcessManager a stop needs to watch its turns exit: the whole
 * table to snapshot from, and a keyed read to poll.
 */
export interface TurnProcessTable {
	getAll(): Array<{ sessionId: string; startTime: number; isTerminal: boolean }>;
	get(sessionId: string): { startTime: number } | undefined;
}

/**
 * The live turn processes a stop is about to end, as `processId -> startTime`.
 *
 * Taken BEFORE the stop is forwarded, so `waitForAiTurnsToExit` can tell the
 * stopped process apart from a queued turn that starts on the same key right
 * after (same id, new start time). `tabId` null snapshots the whole agent.
 */
export function snapshotAiTurnProcesses(
	processManager: TurnProcessTable | null | undefined,
	agentId: string,
	tabId: string | null
): Map<string, number> {
	const snapshot = new Map<string, number>();
	if (!processManager) return snapshot;
	for (const proc of processManager.getAll()) {
		if (proc.isTerminal || !isTurnProcessInScope(proc.sessionId, agentId, tabId)) continue;
		snapshot.set(proc.sessionId, proc.startTime);
	}
	return snapshot;
}

/**
 * Wait, bounded, for every snapshotted process to leave the table (or be
 * replaced by a new turn on the same key). `session list` and `tab show` read
 * busy/idle from this same table, so true means they already read idle.
 *
 * @returns True when every process exited within `timeoutMs`.
 */
export async function waitForAiTurnsToExit(
	processManager: TurnProcessTable | null | undefined,
	snapshot: ReadonlyMap<string, number>,
	timeoutMs: number,
	pollMs = 100
): Promise<boolean> {
	if (!processManager || snapshot.size === 0) return true;
	const stillRunning = () =>
		[...snapshot].some(([id, startTime]) => processManager.get(id)?.startTime === startTime);
	const deadline = Date.now() + timeoutMs;
	while (stillRunning()) {
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
	return true;
}
