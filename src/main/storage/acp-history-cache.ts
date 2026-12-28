/**
 * What ACP agents told about their earlier conversations, kept in memory for a few minutes.
 *
 * Each question starts a process, so opening the session browser again, or reading the next
 * page of a conversation, must not ask again. A turn can add to a conversation, so the end
 * of a turn drops what its directory has.
 *
 * Apart from the storage that fills it, so that a turn can drop entries without loading it.
 */

import { comparablePath } from '../../shared/sameDirectory';
import type { AgentSessionInfo, SessionMessage } from '../agents/session-storage';
import { createTtlPromiseCache } from '../utils/ttl-promise-cache';
import type { SearchableMessage } from './base-session-storage';

const HISTORY_TTL_MS = 5 * 60_000;

/** One entry for each launch and directory. */
export const acpListings = createTtlPromiseCache<AgentSessionInfo[]>(HISTORY_TTL_MS, undefined, {
	maxEntries: 20,
});
/** The text of the newest conversations of one launch and directory, by session id. */
export const acpSearchTexts = createTtlPromiseCache<Map<string, SearchableMessage[]>>(
	HISTORY_TTL_MS,
	undefined,
	{ maxEntries: 4 }
);
/** One entry for each conversation. It can hold images, so only a few are kept. */
export const acpConversations = createTtlPromiseCache<SessionMessage[]>(HISTORY_TTL_MS, undefined, {
	maxEntries: 12,
});

const generations = new Map<string, number>();

/** A part of every cache key. It changes when a turn ends in the directory. */
export function acpHistoryGeneration(cwd: string): number {
	return generations.get(comparablePath(cwd)) ?? 0;
}

/** The conversations of this directory changed. */
export function forgetAcpHistory(cwd: string): void {
	generations.set(comparablePath(cwd), acpHistoryGeneration(cwd) + 1);
}

export function resetAcpHistoryForTests(): void {
	generations.clear();
	for (const cache of [acpListings, acpSearchTexts, acpConversations]) cache.clear();
}
