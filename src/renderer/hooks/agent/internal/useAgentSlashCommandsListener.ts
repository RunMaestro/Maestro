/**
 * useAgentSlashCommandsListener - registers `window.maestro.process.onSlashCommands`
 *
 * Routes the discovered slash commands to the matching session via
 * `parseSessionId` then writes them on `session.agentCommands`. A command that
 * came with no description gets one from `getSlashCommandDescription`.
 *
 * No shared state with other listeners. Single setSessions write per event.
 * Performance: bails early when the session does not exist (orphan event).
 */

import type { AnnouncedSlashCommand } from '../../../../shared/maestro-lib/parsers/agent-output-parser';
import { getSessionById, updateSessionWith } from '../../../stores/sessionStore';
import { parseSessionId } from '../../../utils/sessionIdParser';
import { getSlashCommandDescription } from '../../../constants/app';
import { useOwnedProcessEvent } from './useOwnedSessionGate';

export function useAgentSlashCommandsListener(): void {
	useOwnedProcessEvent(
		'onSlashCommands',
		(sessionId: string, slashCommands: AnnouncedSlashCommand[]) => {
			const actualSessionId = parseSessionId(sessionId).baseSessionId;
			// Perf: orphan event - skip the no-op map.
			if (!getSessionById(actualSessionId)) return;

			updateSessionWith(actualSessionId, (s) => ({
				...s,
				agentCommands: slashCommands.map((announced) => {
					const { name, description } =
						typeof announced === 'string' ? { name: announced } : announced;
					return {
						command: name.startsWith('/') ? name : `/${name}`,
						description: description ?? getSlashCommandDescription(name, s.toolType),
					};
				}),
			}));
		}
	);
}
