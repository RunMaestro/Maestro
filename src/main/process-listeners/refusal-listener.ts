/**
 * Refusal listener.
 *
 * Writes every refused turn the process manager reports (`'turn-refused'`) into
 * `refusal_events`, with the surface it ran on. Cue spawns its agents outside
 * the process manager and records its own.
 */

import type { ProcessManager } from '../process-manager';
import { REGEX_MODERATOR_SESSION } from '../constants';
import {
	classifyCotSessionId,
	peekCotAgentId,
	type CotResolverDeps,
} from '../cot-export/resolve-agent';
import { modelDeclinedEvent } from '../../shared/maestro-lib/stats/refusal-event-insert';
import { recordRefusal } from '../stats/record-refusal';
import type { StatsSettingsStore } from '../stats/utils';
import type { RefusalSurface } from '../../shared/stats-types';

/** The surface a process ran on, read from its id. */
export function refusalSurfaceOf(processSessionId: string): RefusalSurface {
	// A moderator is no agent, but its turn is part of the group chat all the same.
	if (REGEX_MODERATOR_SESSION.test(processSessionId)) return 'group-chat';
	const shape = classifyCotSessionId(processSessionId);
	switch (shape.kind) {
		case 'agent-turn':
			return shape.origin === 'auto-run' ? 'auto-run' : 'chat';
		case 'group-chat-participant':
			return 'group-chat';
		case 'consult':
			return 'consult';
		case 'internal':
			return 'background';
		case 'unknown':
			return 'unknown';
	}
}

export function setupRefusalListener(
	processManager: ProcessManager,
	settingsStore: StatsSettingsStore,
	agents: Pick<CotResolverDeps, 'getSessions' | 'getConsultParties'>
): void {
	processManager.on('turn-refused', (sessionId, agentType, turn, turnStartedAt) => {
		recordRefusal(
			modelDeclinedEvent(turn, {
				sessionId: peekCotAgentId(sessionId, agents) ?? '',
				agentType,
				surface: refusalSurfaceOf(sessionId),
				turnStartedAt,
			}),
			settingsStore
		);
	});
}
