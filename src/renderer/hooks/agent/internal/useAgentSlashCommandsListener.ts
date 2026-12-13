/**
 * useAgentSlashCommandsListener - registers `window.maestro.process.onSlashCommands`
 *
 * Routes the discovered slash commands to the matching session via
 * `parseSessionId` then writes them on `session.agentCommands` with
 * descriptions resolved via `getSlashCommandDescription`.
 *
 * No shared state with other listeners. Single setSessions write per event.
 * Performance: bails early when the session does not exist (orphan event).
 */

import { getSessionById, updateSessionWith } from '../../../stores/sessionStore';
import { parseSessionId } from '../../../utils/sessionIdParser';
import { getSlashCommandDescription } from '../../../constants/app';
import { useOwnedProcessEvent } from './useOwnedSessionGate';

export function useAgentSlashCommandsListener(): void {
	useOwnedProcessEvent('onSlashCommands', (sessionId: string, slashCommands: string[]) => {
		const actualSessionId = parseSessionId(sessionId).baseSessionId;
		// Perf: orphan event - skip the no-op map.
		if (!getSessionById(actualSessionId)) return;

		updateSessionWith(actualSessionId, (s) => ({
			...s,
			agentCommands: slashCommands.map((cmd) => ({
				command: cmd.startsWith('/') ? cmd : `/${cmd}`,
				description: getSlashCommandDescription(cmd, s.toolType),
			})),
		}));
	});
}
