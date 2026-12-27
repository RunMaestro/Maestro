/**
 * The message view of a tab's transcript, as `maestro-cli session show` reports it.
 *
 * Two processes build it: the renderer, which holds the live transcript, and the
 * main process, which falls back to the persisted store. The renderer also
 * compares ids against it for `dispatch --if-last-message`, so the id a caller
 * reads and the id the guard checks must come from this one place.
 */

import { trimPersistedLogs } from './deferredSessionContent';

/**
 * One message in a session-history response.
 *
 * `role` is a coarse derived label intended for conversational consumers
 * (Discord bots etc.). `source` preserves the raw `LogEntry.source` so callers
 * that need finer detail (e.g. distinguishing tool output from assistant text)
 * can still discriminate.
 */
export interface SessionHistoryMessage {
	id: string;
	role: 'user' | 'assistant' | 'system' | 'tool' | 'thinking' | 'error' | 'unknown';
	source: string;
	content: string;
	/** ISO-8601 timestamp. */
	timestamp: string;
	/** A user message: the hostname of the computer it was sent from, when known. */
	sentFrom?: string;
	/** A user message that Pianola sent, by the decision it came from. */
	byPianola?: string;
	/** A user message a person typed, and which words (`typedFields()`). */
	typed?: true | string;
}

export interface GetSessionHistoryOptions {
	/** Drop messages with timestamp ≤ this epoch ms. Use for poll-friendly cursoring. */
	sinceMs?: number;
	/** After other filters, keep only the last N messages. */
	tail?: number;
}

/** The transcript fields this view reads. Loose, because a store file can hold anything. */
export interface HistoryLog {
	id?: unknown;
	source?: string;
	text?: unknown;
	timestamp?: unknown;
	sentFrom?: unknown;
	byPianola?: unknown;
	typed?: unknown;
}

/** `stdout` is `assistant`: legacy and non-AI flows store replies under it. */
const ROLE_BY_SOURCE: Readonly<Record<string, SessionHistoryMessage['role']>> = {
	user: 'user',
	ai: 'assistant',
	stdout: 'assistant',
	thinking: 'thinking',
	tool: 'tool',
	system: 'system',
	error: 'error',
	stderr: 'error',
};

function logTimestamp(log: HistoryLog): number {
	return typeof log.timestamp === 'number' ? log.timestamp : 0;
}

function messageId(tabId: string, log: HistoryLog): string {
	return typeof log.id === 'string' ? log.id : `${tabId}-${logTimestamp(log)}`;
}

/** A tab's transcript as messages, oldest first, over the same rows a save keeps. */
export function toSessionHistoryMessages(
	tabId: string,
	logs: readonly HistoryLog[],
	options: GetSessionHistoryOptions = {}
): SessionHistoryMessage[] {
	const { sinceMs, tail } = options;
	let rows = trimPersistedLogs([...logs]);
	if (sinceMs !== undefined) {
		rows = rows.filter((log) => typeof log.timestamp === 'number' && log.timestamp > sinceMs);
	}
	if (tail !== undefined && tail >= 0) {
		// Not `slice(-tail)`: `slice(-0)` returns everything when zero was asked for.
		rows = rows.slice(Math.max(rows.length - tail, 0));
	}
	return rows.map((log) => {
		const source = typeof log.source === 'string' ? log.source : 'unknown';
		return {
			id: messageId(tabId, log),
			role: ROLE_BY_SOURCE[source] ?? 'unknown',
			source,
			content: typeof log.text === 'string' ? log.text : '',
			timestamp: new Date(logTimestamp(log)).toISOString(),
			...(typeof log.sentFrom === 'string' && log.sentFrom ? { sentFrom: log.sentFrom } : {}),
			...(typeof log.byPianola === 'string' && log.byPianola ? { byPianola: log.byPianola } : {}),
			...(log.typed === true || (typeof log.typed === 'string' && log.typed)
				? { typed: log.typed }
				: {}),
		};
	});
}

/** Id of the last message `session show` lists for this tab, or null when it has none. */
export function lastSessionMessageId(tabId: string, logs: readonly HistoryLog[]): string | null {
	const last = trimPersistedLogs([...logs]).at(-1);
	return last ? messageId(tabId, last) : null;
}

/** Receipt reason when `dispatch --if-last-message` finds the tab has moved on. */
export const LAST_MESSAGE_CHANGED_REASON = 'last-message-changed';

/** Pianola was about to answer, and the person was writing in that very chat. */
export const PERSON_WRITING_REASON = 'person-is-writing';

/** When the newest row was written, for choosing the fresher of two copies. */
export function lastLogTimestamp(logs: readonly HistoryLog[]): number {
	const last = logs.at(-1);
	return last ? logTimestamp(last) : 0;
}

/** The renderer's answer to a live transcript read (`remote:readTabHistory`). */
export interface LiveTabHistory {
	agentId: string;
	agentSessionId: string | null;
	projectPath?: string;
	messages: SessionHistoryMessage[];
	/** `lastLogTimestamp` of the whole transcript, before `sinceMs` / `tail`. */
	lastTimestamp: number;
}
