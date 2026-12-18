/**
 * useAgentSlashCommandsListener - registers `window.maestro.process.onSlashCommands`
 *
 * Routes commands from the captured turn owner to a matching discovery scope via
 * `parseSessionId` then writes them on `session.agentCommands` with
 * descriptions resolved via `getSlashCommandDescription`.
 *
 * Background scopes cannot overwrite the selected scope. Single setSessions write per event.
 * Performance: bails early when the session does not exist (orphan event).
 */

import { agentCommandScope } from '../../../utils/agentCommands';
import { projectTabProvider, resolveTurnProvider } from '../../../utils/providerTabSessions';
import { getSessionById, updateSessionWith } from '../../../stores/sessionStore';
import { parseSessionId } from '../../../utils/sessionIdParser';
import { getSlashCommandDescription } from '../../../constants/app';
import { useOwnedProcessEvent } from './useOwnedSessionGate';

export function useAgentSlashCommandsListener(): void {
	useOwnedProcessEvent('onSlashCommands', (sessionId: string, slashCommands: string[]) => {
		const actualSessionId = parseSessionId(sessionId).baseSessionId;
		// Perf: orphan event - skip the no-op map.
		if (!getSessionById(actualSessionId)) return;

		const { tabId } = parseSessionId(sessionId);
		updateSessionWith(actualSessionId, (s) => {
			const tab = s.aiTabs.find((candidate) => candidate.id === (tabId ?? s.activeTabId));
			if (tabId && !tab) return s;
			const projected = projectTabProvider(s, tab, resolveTurnProvider(tab, s));
			const selected = s.aiTabs.find((candidate) => candidate.id === s.activeTabId);
			const scope = agentCommandScope(projected.agent, projected.tab);
			// A background scope never overwrites the selected scope's commands.
			if (scope !== agentCommandScope(s, selected)) return s;
			return {
				...s,
				agentCommands: slashCommands.map((cmd) => ({
					command: cmd.startsWith('/') ? cmd : `/${cmd}`,
					description: getSlashCommandDescription(cmd, projected.agent.toolType),
				})),
				agentCommandsScope: scope,
			};
		});
	});
}
