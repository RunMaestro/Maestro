/**
 * agentErrors - every error an agent shows, cleared in one step.
 *
 * The Left Bar's right-click **Clear Error** and `maestro-cli clear-error` both call
 * `clearAgentErrors()`. An agent can hold one error per tab, while the ERR badge names only the
 * latest, so this clears each failed tab through the store's `clearAgentError()`, the same action
 * a banner's own dismiss runs.
 *
 * An Auto Run parked on an error is not cleared here: it waits for Resume, Skip, or Abort.
 */

import type { Session } from '../types';
import type { AgentErrorClearRequest, AgentErrorClearResult } from '../../shared/agentErrorClear';
import { useAgentStore } from '../stores/agentStore';
import { useModalStore } from '../stores/modalStore';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';

type AgentErrorState = Pick<Session, 'agentError' | 'aiTabs'>;

/** How many errors the agent shows: one per failed tab, or one that no tab owns. */
export function countAgentErrors(session: AgentErrorState): number {
	const failedTabs = session.aiTabs.filter((tab) => tab.agentError).length;
	return failedTabs || (session.agentError ? 1 : 0);
}

/** Clear every error on the agent, and close the error dialog if it is showing one of them. */
export function clearAgentErrors(sessionId: string): AgentErrorClearResult {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	if (!session) return { success: false, error: 'That agent is no longer open.' };
	if (countAgentErrors(session) === 0) return { success: true, cleared: false, tabIds: [] };

	const { clearAgentError } = useAgentStore.getState();
	const tabIds = session.aiTabs.filter((tab) => tab.agentError).map((tab) => tab.id);
	for (const tabId of tabIds) clearAgentError(sessionId, tabId);
	// An error no failed tab owns, such as one whose tab was closed.
	if (selectSessionById(sessionId)(useSessionStore.getState())?.agentError) {
		clearAgentError(sessionId);
	}

	const modals = useModalStore.getState();
	const shown = modals.isOpen('agentError') ? modals.getData('agentError') : undefined;
	// A past error opened from the transcript is a record to read, not a live error.
	if (shown?.sessionId === sessionId && !shown.historicalError) modals.closeModal('agentError');

	return { success: true, cleared: true, tabIds };
}

/** The renderer end of `clear_agent_errors` (`maestro-cli clear-error`). */
export async function runRemoteClearAgentErrors(
	request: AgentErrorClearRequest
): Promise<AgentErrorClearResult> {
	return clearAgentErrors(request.sessionId);
}
