/**
 * Telling this Maestro's Federation clients that a tab's transcript changed outside a turn (a
 * built-in command's rows, a `!command` card), so they draw it now instead of at the tab's next
 * turn. A client reads the stored tab, so the store is flushed first.
 */

import { logger } from '../utils/logger';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';

export function announceTranscriptChanged(target: { sessionId: string; tabId: string }): void {
	void flushSessionPersistenceNow()
		.then(() =>
			window.maestro?.process?.broadcastTranscriptChanged?.(target.sessionId, target.tabId)
		)
		.catch((error: unknown) => {
			// The rows are written either way: a client that misses this reads them at the next turn.
			logger.warn('[transcriptAnnounce] could not tell clients the tab changed', undefined, {
				error: error instanceof Error ? error.message : String(error),
			});
		});
}
