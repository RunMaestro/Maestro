/**
 * Deleting one message the person sent, with the reply that followed it, from an AI tab.
 *
 * One rule for every place that deletes: the message's Delete button, `maestro-cli tab
 * delete-message`, a desktop host answering a Federation client, and a headless host
 * (`maestro-cli host`). The wire shape of the `delete_message` request lives here too, because
 * all of them build or answer it: the CLI and the Federation client send it, main validates it on
 * its way to the renderer, and a headless host answers it itself.
 *
 * A hosted agent's tab is drawn on every client from the host's record. A client keeps the
 * entries it already drew, and a host's read of the transcript is a bounded tail (a desktop host
 * stores even fewer rows), so an entry missing from a read is not proof that it was deleted. The
 * host therefore names what it deleted on the tab record (`deletedEntryIds`), and every client
 * drops those ids from what it draws (`withoutDeletedEntries()`).
 */

/** The wire message type, and the type of its answer. */
export const MESSAGE_DELETE_COMMAND = 'delete_message';
export const MESSAGE_DELETE_RESULT = 'delete_message_result';

/**
 * How long a caller waits for the answer. The owner edits the provider transcript before it
 * answers, which over SSH is a read and a write of the whole file.
 */
export const MESSAGE_DELETE_REPLY_MS = 30_000;

/** One delete request, already validated. */
export interface MessageDeleteRequest {
	/** The one verb, as every domain command names its own (`createDomainCommandHandler`). */
	action: 'delete';
	/** The agent that owns the tab. */
	sessionId: string;
	/** The AI tab the message is in. */
	tabId: string;
	/** The transcript entry id of the person's message. */
	messageId: string;
}

/** What the owner of the tab answers. */
export interface MessageDeleteResult {
	success: boolean;
	error?: string;
	/** The transcript entry ids that left the tab: the message, then its reply. */
	removedIds?: string[];
}

function trimmedString(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

/** Validate a raw `delete_message` message. Runs in main and on a headless host. */
export function parseMessageDeleteRequest(
	message: Record<string, unknown>
): { ok: true; request: MessageDeleteRequest } | { ok: false; error: string } {
	const sessionId = trimmedString(message.sessionId);
	if (!sessionId) return { ok: false, error: 'Deleting a message requires a sessionId' };
	const tabId = trimmedString(message.tabId);
	if (!tabId) return { ok: false, error: 'Deleting a message requires a tabId' };
	const messageId = trimmedString(message.messageId);
	if (!messageId) return { ok: false, error: 'Deleting a message requires a messageId' };
	return { ok: true, request: { action: 'delete', sessionId, tabId, messageId } };
}

/**
 * Narrow whatever came back to a result. A malformed answer is a failed delete, never a
 * `success: undefined` a caller would report as done.
 */
export function normalizeMessageDeleteResult(raw: unknown): MessageDeleteResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'Invalid delete response' };
	}
	const candidate = raw as Partial<MessageDeleteResult>;
	if (candidate.success !== true) {
		return {
			success: false,
			error: typeof candidate.error === 'string' ? candidate.error : 'The message was not deleted',
		};
	}
	return { success: true, removedIds: readDeletedEntryIds(candidate.removedIds) };
}

/**
 * The entries a delete of the message at `index` removes, `from` (inclusive) to `to`
 * (exclusive): the message and everything after it up to the next message the person sent. The
 * provider edit (`removeClaudeMessagePair()`) removes the same turn from the agent's context.
 */
export function messageDeletionSpan(
	logs: readonly { source?: unknown }[],
	index: number
): { from: number; to: number } {
	for (let i = index + 1; i < logs.length; i += 1) {
		if (logs[i]?.source === 'user') return { from: index, to: i };
	}
	return { from: index, to: logs.length };
}

/**
 * How many deleted entry ids a tab record keeps. A delete adds the message and every row of its
 * reply (tool and thinking rows too), so the bound counts rows, not deletes; the oldest go first.
 * A client that missed more deletes than this keeps the older ones it drew.
 */
export const MAX_DELETED_ENTRY_IDS = 1000;

/** The deleted entry ids a tab record holds, read defensively (a record from any host version). */
export function readDeletedEntryIds(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/** `existing` with `ids` added at the end, each once, bounded by `MAX_DELETED_ENTRY_IDS`. */
export function withDeletedEntryIds(existing: unknown, ids: readonly string[]): string[] {
	const added = new Set(ids);
	const merged = [...readDeletedEntryIds(existing).filter((id) => !added.has(id)), ...added];
	return merged.length > MAX_DELETED_ENTRY_IDS
		? merged.slice(merged.length - MAX_DELETED_ENTRY_IDS)
		: merged;
}

/**
 * `logs` without the entries a tab record says were deleted. Returns `logs` itself when none of
 * them is there, so a caller that compares arrays by identity sees no change.
 */
export function withoutDeletedEntries<T extends { id: string }>(
	logs: T[],
	deletedEntryIds: unknown
): T[] {
	const deleted = readDeletedEntryIds(deletedEntryIds);
	if (deleted.length === 0) return logs;
	const set = new Set(deleted);
	return logs.some((entry) => set.has(entry.id))
		? logs.filter((entry) => !set.has(entry.id))
		: logs;
}
