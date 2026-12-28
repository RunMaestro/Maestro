import { useSessionStore } from '../stores/sessionStore';
import { moveQueuedItemSettled } from './queuedPrompt';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';
import { interruptTurnFromUI } from './turnInterrupt';

/**
 * Send a queued message whose own tab is mid-turn: put it first in line, then stop that turn, so
 * the usual end-of-turn drain starts it. The new order is saved before the stop, because the
 * window that drains the queue may not be this one (a browser's host).
 */
export async function stopTurnAndSendQueued(sessionId: string, itemId: string): Promise<void> {
	const item = useSessionStore
		.getState()
		.sessions.find((session) => session.id === sessionId)
		?.executionQueue.find((queued) => queued.id === itemId);
	if (!item || !(await moveQueuedItemSettled(sessionId, itemId, 0))) return;
	if (!(await flushSessionPersistenceNow())) return;
	// The turn may have ended meanwhile, and this message be the one that runs now.
	const waits = useSessionStore
		.getState()
		.sessions.find((session) => session.id === sessionId)
		?.executionQueue.some((queued) => queued.id === itemId);
	if (!waits) return;
	await interruptTurnFromUI(sessionId, item.tabId, { sendNext: true });
}
