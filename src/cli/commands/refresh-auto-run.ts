// Refresh auto-run command - refresh Auto Run documents in the Maestro desktop app

import { resolveTargetSessionId } from '../services/maestro-client';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import { runDesktopCommand } from '../services/session-command';

interface RefreshAutoRunOptions {
	agent?: string;
	background?: boolean;
	focus?: boolean;
	json?: boolean;
}

export async function refreshAutoRun(options: RefreshAutoRunOptions): Promise<void> {
	const sessionId = resolveTargetSessionId(options.agent);
	// Background unless `--focus`: the documents are re-read either way, and an
	// unflagged refresh from a Cue script or agent turn must not take the user
	// to the target agent. `--focus` switches there and flashes the count.
	const background = resolveBackgroundFlag(options, 'refresh-auto-run');

	await runDesktopCommand({
		payload: { type: 'refresh_auto_run_docs', sessionId, background },
		responseType: 'refresh_auto_run_docs_result',
		json: options.json,
		fallbackError: 'Failed to refresh Auto Run documents',
		onSuccess: () => {
			if (options.json) console.log(JSON.stringify({ success: true, sessionId, background }));
			else console.log('Auto Run documents refreshed');
		},
	});
}
