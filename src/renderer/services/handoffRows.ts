/**
 * The renderer's side of the hand-off rows Maestro keeps for each conversation
 * (`src/shared/handoffRows.ts`): store them, forget deleted ones, read them back.
 *
 * Every call is best effort. A row that cannot be stored or read is reported and never stops the
 * delegation, the close, or the reopen it belongs to.
 */

import { isSettledHandoffRow } from '../../shared/handoffRows';
import type { AITab, LogEntry } from '../types';
import { captureException } from '../utils/sentry';

type ConversationTab = Pick<AITab, 'agentSessionId' | 'logs'>;

function report(error: unknown, operation: string, agentSessionId: string): void {
	captureException(error, { extra: { operation, agentSessionId } });
}

/**
 * Store a tab's hand-off rows (or just `rows`) under its provider session. A tab with no provider
 * session yet has nowhere to store them; its close stores them, by which time it has one.
 */
export function persistHandoffRows(tab: ConversationTab, rows: LogEntry[] = tab.logs): void {
	const { agentSessionId } = tab;
	const settled = rows.filter(isSettledHandoffRow);
	if (!agentSessionId || settled.length === 0) return;
	window.maestro.agentSessions
		.saveHandoffRows(agentSessionId, settled)
		.catch((error: unknown) => report(error, 'save-handoff-rows', agentSessionId));
}

/** Forget the hand-off rows among `entries`, which the user deleted from the tab. */
export function forgetHandoffRows(tab: ConversationTab, entries: LogEntry[]): void {
	const { agentSessionId } = tab;
	const ids = entries.filter(isSettledHandoffRow).map((entry) => entry.id);
	if (!agentSessionId || ids.length === 0) return;
	window.maestro.agentSessions
		.removeHandoffRows(agentSessionId, ids)
		.catch((error: unknown) => report(error, 'remove-handoff-rows', agentSessionId));
}

/** The hand-off rows stored for a conversation, oldest first. Empty when they cannot be read. */
export async function readHandoffRows(agentSessionId: string): Promise<LogEntry[]> {
	try {
		return (await window.maestro.agentSessions.readHandoffRows(agentSessionId)) as LogEntry[];
	} catch (error) {
		report(error, 'read-handoff-rows', agentSessionId);
		return [];
	}
}
