/**
 * Which conversations the token proxy holds out of compression, for the holdout
 * test (the method is in `src/shared/local-models/token-proxy-holdout.ts`).
 *
 * This module answers one question per request the proxy has read: which arm is
 * its conversation in, if any. The rules it keeps:
 *
 * - The first request of a conversation decides, once. A conversation the proxy
 *   has carried before, or whose first request already holds a model turn (a
 *   resume, a fork), never joins.
 * - The decision outlives the process: it is read back from the rows already
 *   recorded (`proxy_requests.holdout_arm`). Turning the test off stops new
 *   conversations from joining and leaves the ones in it where they are, because
 *   moving one would rewrite its prompt cache.
 * - The client's conversation id is never kept or stored, only a hash of it.
 */

import { createHash } from 'crypto';
import type { IncomingHttpHeaders } from 'http';
import type { ProxyHoldoutArm } from '../../../shared/local-models/token-proxy-holdout';

/**
 * Where a client names its conversation: Claude Code, then Codex. Both send it on
 * every request, subagents included. A client that sends neither is never enrolled.
 */
const CONVERSATION_HEADERS = ['x-claude-code-session-id', 'session-id'] as const;

/** Conversations remembered in memory. An evicted one is read back from its rows. */
const MAX_REMEMBERED = 4096;

/** The conversation a request belongs to, as a hash, or null when it names none. */
export function conversationKey(route: string, headers: IncomingHttpHeaders): string | null {
	for (const name of CONVERSATION_HEADERS) {
		const value = headers[name];
		if (typeof value !== 'string' || value.trim() === '') continue;
		return createHash('sha256')
			.update(`maestro-token-proxy:${route}:${value.trim()}`)
			.digest('hex')
			.slice(0, 32);
	}
	return null;
}

/** The arm a conversation gets if it joins: a coin that always lands the same way for it. */
export function holdoutArmFor(key: string): ProxyHoldoutArm {
	const coin = createHash('sha256').update(`holdout:${key}`).digest()[0] & 1;
	return coin === 0 ? 'compressed' : 'held-out';
}

/** What the stats rows say about a conversation the proxy may have carried before. */
export interface RecordedConversation {
	seen: boolean;
	arm: ProxyHoldoutArm | null;
}

export interface HoldoutEnrollmentDeps {
	/** Whether new conversations may join now. */
	isOn: () => boolean;
	/** Null when the rows cannot be read: nothing is decided then. */
	recorded: (key: string) => RecordedConversation | null;
}

export interface HoldoutEnrollment {
	/**
	 * The conversation's arm, or null when it is not in the test. `opens` says
	 * whether the request holds no model turn yet; it is asked only for a
	 * conversation nobody has seen.
	 */
	armOf(key: string, opens: () => boolean): ProxyHoldoutArm | null;
	reset(): void;
}

export function createHoldoutEnrollment(deps: HoldoutEnrollmentDeps): HoldoutEnrollment {
	// Also covers the gap between a request's decision and its row, which is
	// written only when the response has ended.
	const remembered = new Map<string, ProxyHoldoutArm | null>();

	return {
		armOf(key, opens) {
			const known = remembered.get(key);
			if (known !== undefined) {
				// Re-inserted, so the oldest entry is the least recently used one.
				remembered.delete(key);
				remembered.set(key, known);
				return known;
			}
			const recorded = deps.recorded(key);
			if (recorded === null) return null;
			const arm = recorded.seen ? recorded.arm : deps.isOn() && opens() ? holdoutArmFor(key) : null;
			remembered.set(key, arm);
			if (remembered.size > MAX_REMEMBERED) {
				remembered.delete(remembered.keys().next().value as string);
			}
			return arm;
		},
		reset: () => remembered.clear(),
	};
}
