// Clear-error command - drop an agent's error state, the CLI path to the Left Bar's right-click
// "Clear Error".
//
// It clears every tab's error and the agent's ERR badge through the renderer's
// `clearAgentErrors()`. Nothing to clear is a success with `cleared: false`, so the verb is safe
// to re-run, and a second run is the read-back. A parked Auto Run is left alone.

import { failCommand, resolveAgentOrFail, runDesktopCommand } from '../services/session-command';
import { routeAgentTarget } from '../services/peer-resolver';
import { formatSuccess } from '../output/formatter';
import { isQuiet } from '../output/verbosity';
import {
	AGENT_ERROR_CLEAR_COMMAND,
	AGENT_ERROR_CLEAR_RESULT,
	normalizeAgentErrorClearResult,
	type AgentErrorClearResult,
} from '../../shared/agentErrorClear';

export async function clearError(agentId: string, options: { json?: boolean }): Promise<void> {
	const json = options.json;
	if (routeAgentTarget(agentId).kind === 'peer') {
		return failCommand(
			"Each computer clears its own errors. Use the agent's local id, or run `clear-error` on that host.",
			json
		);
	}
	const sessionId = resolveAgentOrFail(agentId, json);
	await runDesktopCommand<AgentErrorClearResult>({
		payload: { type: AGENT_ERROR_CLEAR_COMMAND, sessionId },
		responseType: AGENT_ERROR_CLEAR_RESULT,
		json,
		errorStyle: 'formatted',
		fallbackError: 'The errors were not cleared',
		onSuccess: (reply) => {
			const { cleared, tabIds = [] } = normalizeAgentErrorClearResult(reply);
			if (json) {
				console.log(JSON.stringify({ success: true, agentId: sessionId, cleared, tabIds }));
				return;
			}
			if (isQuiet()) return;
			if (!cleared) {
				console.log(`Nothing to clear: agent ${sessionId} has no errors`);
				return;
			}
			const where =
				tabIds.length > 0 ? ` (tab${tabIds.length === 1 ? '' : 's'} ${tabIds.join(', ')})` : '';
			console.log(formatSuccess(`Cleared errors on agent ${sessionId}${where}`));
		},
	});
}
