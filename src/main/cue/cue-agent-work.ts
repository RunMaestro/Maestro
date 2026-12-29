/**
 * Everything an agent is doing or has waiting, as one list for the idle monitor.
 *
 * Pure apart from the CLI activity registry it reads, so the wiring in
 * `src/main/index.ts` stays a list of sources and this stays testable.
 */

import { isSessionBusyWithCli } from '../../shared/cli-activity';
import { listAgentAiProcesses } from '../utils/agent-busy';
import type { AgentWorkItem } from './cue-idle-monitor';

export interface AgentWorkSources {
	/** Every managed process, any agent. */
	processes: ReadonlyArray<{ sessionId: string; startTime: number }>;
	/** The agent's queued messages (`executionQueue`). */
	queuedMessages: ReadonlyArray<{ id?: unknown }>;
	isAutoRunning: boolean;
	/** The agent's active and queued Cue runs. */
	cueWork: readonly AgentWorkItem[];
}

export function collectAgentWork(agentId: string, sources: AgentWorkSources): AgentWorkItem[] {
	const work: AgentWorkItem[] = listAgentAiProcesses(sources.processes, agentId).map((p) => ({
		// A tab reuses its process id for every turn; the start time tells them apart.
		key: `turn:${p.sessionId}:${p.startTime}`,
	}));
	for (const message of sources.queuedMessages) work.push({ key: `queued:${String(message.id)}` });
	if (sources.isAutoRunning) work.push({ key: 'autorun' });
	if (isSessionBusyWithCli(agentId)) work.push({ key: 'cli-playbook' });
	work.push(...sources.cueWork);
	return work;
}
