/**
 * Preload API for Auto Drive (`window.maestro.autoDrive`): ask what to do about
 * a turn that just ended. The send itself is the renderer's ordinary queue.
 */

import { ipcRenderer } from 'electron';
import type { AutoDriveResult, AutoDriveSettings, AutoDriveTurn } from '../../shared/autoDrive';
import type { ClaudeTokenSourceFields } from '../../shared/claudeTokenMode';

export interface AutoDriveEvaluateRequest {
	agentId: string;
	/** The tab whose turn ended. */
	tabId: string;
	settings: AutoDriveSettings;
	turn: AutoDriveTurn;
	/** How the agent launches, for a model choice that is a provider. */
	launch: {
		agentType: string;
		cwd: string;
		sessionSshRemoteConfig?: {
			enabled: boolean;
			remoteId: string | null;
			workingDirOverride?: string;
		};
		customPath?: string;
		customArgs?: string;
		customEnvVars?: Record<string, string>;
		customModel?: string;
		claudeTokenSource?: ClaudeTokenSourceFields;
	};
}

export function createAutoDriveApi() {
	return {
		/** Decide the turn. A dispatch callback on the tab waits while this runs. */
		evaluate: (request: AutoDriveEvaluateRequest): Promise<AutoDriveResult> =>
			ipcRenderer.invoke('autoDrive:evaluate', request),
		/** The message `evaluate` picked will not be sent: stop holding the callback. */
		release: (agentId: string, tabId: string): void =>
			ipcRenderer.send('autoDrive:release', agentId, tabId),
	};
}

export type AutoDriveApi = ReturnType<typeof createAutoDriveApi>;
