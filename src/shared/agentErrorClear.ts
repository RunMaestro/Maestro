/**
 * Clear an agent's errors: the wire shape of `clear_agent_errors`.
 *
 * `maestro-cli clear-error` and the Left Bar's right-click **Clear Error** run one renderer
 * function, `clearAgentErrors()` in `src/renderer/services/agentErrors.ts`. The errors live in the
 * window that raised them, so main only validates the request and forwards it there.
 */

export const AGENT_ERROR_CLEAR_COMMAND = 'clear_agent_errors';
export const AGENT_ERROR_CLEAR_RESULT = 'clear_agent_errors_result';

/** One clear request, already validated. */
export interface AgentErrorClearRequest {
	/** The one verb, as every domain command names its own (`createDomainCommandHandler`). */
	action: 'clear';
	/** The agent whose errors go. */
	sessionId: string;
}

/** What a clear did. */
export interface AgentErrorClearResult {
	success: boolean;
	/** Why nothing was cleared, when `success` is false. */
	error?: string;
	/** Whether the agent had an error to clear. */
	cleared?: boolean;
	/** The AI tabs whose error was cleared. Empty for an error no tab owns. */
	tabIds?: string[];
}

/** Validate a raw `clear_agent_errors` message. */
export function parseAgentErrorClearRequest(
	message: Record<string, unknown>
): { ok: true; request: AgentErrorClearRequest } | { ok: false; error: string } {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId.trim() : '';
	if (!sessionId) return { ok: false, error: 'Clearing errors requires a sessionId' };
	return { ok: true, request: { action: 'clear', sessionId } };
}

/** Narrow whatever came back to a result. A malformed answer is a failed clear. */
export function normalizeAgentErrorClearResult(raw: unknown): AgentErrorClearResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'Invalid clear-error response' };
	}
	const candidate = raw as Partial<AgentErrorClearResult>;
	if (candidate.success !== true) {
		return {
			success: false,
			error: typeof candidate.error === 'string' ? candidate.error : 'The errors were not cleared',
		};
	}
	return {
		success: true,
		cleared: candidate.cleared === true,
		tabIds: Array.isArray(candidate.tabIds)
			? candidate.tabIds.filter((id): id is string => typeof id === 'string')
			: [],
	};
}
