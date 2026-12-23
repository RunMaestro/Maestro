/**
 * Refresh Session from Disk: reload an AI tab's conversation from the provider session it is
 * bound to, after turns that ran outside Maestro.
 *
 * The wire shape behind `maestro-cli tab refresh`. The CLI sends it, main validates it, and the
 * renderer that owns the agent runs the same refresh as the header menu and the command palette
 * (`refreshTabFromExternalSession()` in `src/renderer/services/ompSessionImporter.ts`).
 */

/** The wire message type, and the type of its answer. */
export const SESSION_REFRESH_COMMAND = 'refresh_session';
export const SESSION_REFRESH_RESULT = 'refresh_session_result';

/** How long a caller waits for the answer. Over SSH the transcript is read from the remote. */
export const SESSION_REFRESH_REPLY_MS = 30_000;

/** One refresh request, already validated. */
export interface SessionRefreshRequest {
	/** The one verb, as every domain command names its own (`createDomainCommandHandler`). */
	action: 'refresh';
	/** The agent that owns the tab. */
	sessionId: string;
	/** The AI tab to reload. */
	tabId: string;
}

/** What a refresh did. */
export interface SessionRefreshResult {
	success: boolean;
	/** Why nothing was reloaded, when `success` is false. */
	error?: string;
	/** Whether the tab's transcript changed. */
	changed?: boolean;
	/** How many messages were read from disk. */
	messageCount?: number;
}

function trimmedString(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

/** Validate a raw `refresh_session` message. */
export function parseSessionRefreshRequest(
	message: Record<string, unknown>
): { ok: true; request: SessionRefreshRequest } | { ok: false; error: string } {
	const sessionId = trimmedString(message.sessionId);
	if (!sessionId) return { ok: false, error: 'Refreshing a session requires a sessionId' };
	const tabId = trimmedString(message.tabId);
	if (!tabId) return { ok: false, error: 'Refreshing a session requires a tabId' };
	return { ok: true, request: { action: 'refresh', sessionId, tabId } };
}

/** Narrow whatever came back to a result. A malformed answer is a failed refresh. */
export function normalizeSessionRefreshResult(raw: unknown): SessionRefreshResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'Invalid refresh response' };
	}
	const candidate = raw as Partial<SessionRefreshResult>;
	if (candidate.success !== true) {
		return {
			success: false,
			error:
				typeof candidate.error === 'string' ? candidate.error : 'The session was not refreshed',
		};
	}
	return {
		success: true,
		changed: candidate.changed === true,
		messageCount: typeof candidate.messageCount === 'number' ? candidate.messageCount : 0,
	};
}
