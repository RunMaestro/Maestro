/**
 * appQuit.ts
 *
 * The one way the renderer finishes a quit: save every resumable Auto Run so
 * the next launch continues it (services/autoRunRestartResume.ts), then tell
 * main to quit. Shared by the quit dialog, the "Quit when idle" watcher, and
 * the no-confirmation quit path, so none of them can skip the save.
 */

import { saveAutoRunsForRestart } from './autoRunRestartResume';
import { logger } from '../utils/logger';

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
	window.maestro.app.confirmQuit();
}
