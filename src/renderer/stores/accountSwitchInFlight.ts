/**
 * Agents whose provider account is being switched right now.
 *
 * A switch copies the agent's transcripts to the new account and then rewrites
 * its env. A turn that starts during the copy writes to the account being left,
 * and its transcript is missed. Scheduled auto-retries check this set and wait
 * until the switch settles. Kept apart from `agentAccountSwitch.ts` so the
 * retry store can read it without importing the switch service back.
 */

/** How long a held retry waits before it looks again. */
export const ACCOUNT_SWITCH_HOLD_MS = 1000;

const inFlight = new Map<string, number>();

/** Mark `sessionId` as switching. The returned function releases the mark once. */
export function beginAccountSwitch(sessionId: string): () => void {
	inFlight.set(sessionId, (inFlight.get(sessionId) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const remaining = (inFlight.get(sessionId) ?? 1) - 1;
		if (remaining > 0) inFlight.set(sessionId, remaining);
		else inFlight.delete(sessionId);
	};
}

export function isAccountSwitchInFlight(sessionId: string): boolean {
	return inFlight.has(sessionId);
}
