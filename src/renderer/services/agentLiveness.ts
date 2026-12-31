/**
 * @file agentLiveness.ts
 * @description Renderer side of `AGENT_LIVENESS_EVENTS` (src/main/utils/agent-liveness.ts).
 *
 * The wizard's document generators supervise an agent from the renderer, and the
 * trap is the one main documents: a stream-json run emits `data` only with its
 * final result, so an inactivity timer fed by `onData` alone is a hard deadline
 * that kills an agent which has been thinking and running tools all along.
 */

import type { AgentLivenessEvent } from '../../main/utils/agent-liveness';

/** `data` is left out: a caller that reads the output already listens to it. */
type ActivityEvent = Exclude<AgentLivenessEvent, 'data'>;

/**
 * Keyed by the main-process event names, so an event added to that list does not
 * compile here until its bridge listener is named.
 */
const ACTIVITY_LISTENERS: Record<ActivityEvent, 'onThinkingChunk' | 'onToolExecution' | 'onUsage'> =
	{
		'thinking-chunk': 'onThinkingChunk',
		'tool-execution': 'onToolExecution',
		usage: 'onUsage',
	};

/**
 * Call `onAlive` whenever `sessionId` thinks, runs a tool, or reports usage.
 * Normal output is NOT included: the caller must also call `onAlive` from its own
 * `onData` listener. Returns one cleanup for every listener it registered.
 */
export function subscribeToAgentActivity(sessionId: string, onAlive: () => void): () => void {
	const notify = (sid: string): void => {
		if (sid === sessionId) onAlive();
	};
	const cleanups = Object.values(ACTIVITY_LISTENERS).map((listener) =>
		window.maestro.process[listener](notify)
	);
	return () => cleanups.forEach((cleanup) => cleanup());
}
