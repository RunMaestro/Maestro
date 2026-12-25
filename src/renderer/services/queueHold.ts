import { useSessionStore } from '../stores/sessionStore';
import { setQueuedItemPaused, setQueuedItemPausedSettled } from './queuedPrompt';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';

/** The longest a Stop waits for the hold to be saved. Stopping matters more than the queue. */
const HOLD_SAVE_WAIT_MS = 1500;

function queueOf(sessionId: string, tabId: string | undefined, paused: boolean): string[] {
	const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	return (session?.executionQueue ?? [])
		.filter((item) => (!tabId || item.tabId === tabId) && !!item.paused === paused)
		.map((item) => item.id);
}

/**
 * Hold every message waiting on the tab (or the agent), so stopping its turn starts none of them.
 * Saved before it resolves: the window that drains the queue may be a browser's host.
 */
export async function holdQueue(sessionId: string, tabId?: string): Promise<void> {
	const waiting = queueOf(sessionId, tabId, false);
	if (waiting.length === 0) return;
	const saved = Promise.all(
		waiting.map((itemId) => setQueuedItemPausedSettled(sessionId, itemId, true))
	).then(() => flushSessionPersistenceNow());
	await Promise.race([
		saved.catch(() => undefined),
		new Promise((resolve) => setTimeout(resolve, HOLD_SAVE_WAIT_MS)),
	]);
}

/** Let the tab's held messages run again, in their order. */
export function resumeQueue(sessionId: string, tabId?: string): void {
	for (const itemId of queueOf(sessionId, tabId, true)) {
		setQueuedItemPaused(sessionId, itemId, false);
	}
}
