/**
 * appQuit.ts
 *
 * The one way the renderer finishes a quit: save every resumable Auto Run so
 * the next launch continues it (services/autoRunRestartResume.ts), then tell
 * main to quit. Shared by the quit dialog, the "Quit when idle" watcher, and
 * the no-confirmation quit path, so none of them can skip the save.
 */

import { saveAutoRunsForRestart } from './autoRunRestartResume';
import { keepTurnsCutByQuit } from './turnInterrupt';
import { saveSessionsAndConfirmQuit } from './confirmQuit';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';

export interface QuitAppOptions {
	/**
	 * Save running Auto Runs so the next launch continues them. Defaults to
	 * true; false is the emergency stop that drops every run.
	 */
	resumeAutoRuns?: boolean;
}

/**
 * Quit the app, saving running Auto Runs first unless told not to. The user
 * already chose to quit, so a failed save is logged and the quit still goes
 * ahead.
 */
export async function quitApp({ resumeAutoRuns = true }: QuitAppOptions = {}): Promise<void> {
	if (resumeAutoRuns) {
		try {
			await saveAutoRunsForRestart('quit');
		} catch (error) {
			logger.error('[Quit] Could not save Auto Runs to resume', undefined, {
				error: String(error),
			});
		}
	}
	// Every running turn ends with the quit: keep what each one streamed, end it on the cut-turn
	// note, and save that before main kills the processes (F-H6-4).
	try {
		await keepTurnsCutByQuit();
	} catch (error) {
		logger.error('[Quit] Could not keep the turns the quit cuts', undefined, {
			error: String(error),
		});
		captureException(error, { extra: { context: 'quitApp.keepTurnsCutByQuit' } });
	}
	await saveSessionsAndConfirmQuit();
}
