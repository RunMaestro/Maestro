/**
 * The one way the renderer tells main to go ahead with a quit.
 *
 * Session saves are debounced (`useDebouncedPersistence`, 2 s), and main exits less than a second
 * after `app:quitConfirmed`. A reply that finished moments before the quit is idle, so nothing
 * warns about it, and the debounce never fires: the reply and the message that asked for it were
 * both gone on the next launch. Every confirmed quit lands them first.
 */

import { useSessionStore } from '../stores/sessionStore';
import { captureException } from '../utils/sentry';
import { logger } from '../utils/logger';
import { flushBatchedOutputNow, flushSessionPersistenceNow } from './sessionPersistenceFlush';

/** How long a quit waits for the save. Long enough for a slow disk, but a stuck save cannot hold the app open. */
export const QUIT_SAVE_MAX_MS = 30_000;

/**
 * Save what the debounce still holds, then confirm the quit. The user already chose to quit, so a
 * failed or stuck save is reported and the quit still goes ahead.
 */
export async function saveSessionsAndConfirmQuit(): Promise<void> {
	// Main force-quits a window that has not answered in 5 s, which would cut off a slow save.
	window.maestro.app.quitConfirmationPending?.();
	let giveUp: ReturnType<typeof setTimeout> | undefined;
	try {
		// Output still in the batch is not in the store yet, so it has to land before the save.
		flushBatchedOutputNow();
		await Promise.race([
			flushSessionPersistenceNow(useSessionStore.getState().sessions),
			new Promise<never>((_, reject) => {
				giveUp = setTimeout(
					() => reject(new Error('Session save did not finish before quit')),
					QUIT_SAVE_MAX_MS
				);
			}),
		]);
	} catch (error) {
		logger.error('[Quit] Could not save sessions before quitting', undefined, {
			error: String(error),
		});
		captureException(error, { extra: { context: 'saveSessionsAndConfirmQuit' } });
	} finally {
		clearTimeout(giveUp);
	}
	window.maestro.app.confirmQuit();
}
