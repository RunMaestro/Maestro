/**
 * useAgentStderrListener - registers `window.maestro.process.onStderr`
 *
 * Routes stderr chunks to the matching session/tab via the batched updater
 * with the `isStderr` flag set so the renderer can style them differently
 * from stdout. Empty / whitespace-only chunks are dropped at the source.
 *
 * No shared state with other listeners.
 */

import { REGEX_AI_TAB } from '../../../utils/sessionIdParser';
import { useOwnedProcessEvent } from './useOwnedSessionGate';
import type { BatchedUpdater } from './types';

export interface UseAgentStderrListenerDeps {
	batchedUpdater: BatchedUpdater;
}

export function useAgentStderrListener(deps: UseAgentStderrListenerDeps): void {
	useOwnedProcessEvent(
		'onStderr',
		(sessionId: string, data: string) => {
			if (!data.trim()) return;

			const aiTabMatch = sessionId.match(REGEX_AI_TAB);
			if (aiTabMatch) {
				deps.batchedUpdater.appendLog(aiTabMatch[1], aiTabMatch[2], true, data, true);
			} else if (!sessionId.includes('-batch-')) {
				deps.batchedUpdater.appendLog(sessionId, null, false, data, true);
			}
		},
		{ sideEffectOnly: true }
	);
}
