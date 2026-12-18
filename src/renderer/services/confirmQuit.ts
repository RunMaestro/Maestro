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

/**
 * How long a quit waits for the save. Long enough for a slow disk, but a stuck save cannot hold
 * the app open. Must stay smaller than main's `QUIT_SAVE_TIMEOUT_MS` (35 s) in
 * `src/main/app-lifecycle/quit-handler.ts` so this timer reports a stuck save before main forces
 * the quit.
 */
export const QUIT_SAVE_MAX_MS = 30_000;

export type FlushSessionsResult = { ok: true } | { ok: false; error: unknown };

/**
 * Flush debounced output and sessions before telling main to exit or relaunch.
 * Returns whether the save succeeded so a deferred restart can abort on
 * failure; `saveSessionsAndConfirmQuit` ignores the result so an explicit user
 * quit stays fail-open.
 *
 * `armQuitDeadline: false` saves without telling main a quit is pending. An
 * update install uses it: main quits through its own install path, so there is
 * no confirmation timer to extend, and arming one would leave a forced quit
 * pending if the install is then refused.
 */
export async function flushSessionsBeforeQuit(options?: {
	restartPrep?: boolean;
	armQuitDeadline?: boolean;
}): Promise<FlushSessionsResult> {
	// Ask main to switch its 5 s safety timer to the longer save deadline so a slow save can
	// finish, while a renderer crash during the save still lets main complete the quit.
	if (options?.armQuitDeadline !== false) {
		window.maestro.app.quitSavePending?.(
			options?.restartPrep === undefined ? undefined : { restartPrep: options.restartPrep }
		);
	}
	let giveUp: ReturnType<typeof setTimeout> | undefined;
	try {
		// Output still in the batch is not in the store yet, so it has to land before the save.
		flushBatchedOutputNow();
		const saved = await Promise.race([
			flushSessionPersistenceNow(useSessionStore.getState().sessions),
			new Promise<never>((_, reject) => {
				giveUp = setTimeout(
					() => reject(new Error('Session save did not finish before quit')),
					QUIT_SAVE_MAX_MS
				);
			}),
		]);
		if (!saved) {
			throw new Error('Session save failed before quit');
		}
		return { ok: true };
	} catch (error) {
		logger.error('[Quit] Could not save sessions before quitting', undefined, {
			error: String(error),
		});
		captureException(error, { extra: { context: 'flushSessionsBeforeQuit' } });
		return { ok: false, error };
	} finally {
		clearTimeout(giveUp);
	}
}

/**
 * Save what the debounce still holds, then confirm the quit. The user already chose to quit, so a
 * failed or stuck save is reported and the quit still goes ahead.
 */
export async function saveSessionsAndConfirmQuit(): Promise<void> {
	await flushSessionsBeforeQuit();
	window.maestro.app.confirmQuit();
}
