/**
 * Preload API for Auto Drive (`window.maestro.autoDrive`): ask what to do about
 * a turn that just ended. The send itself is the renderer's ordinary queue.
 */

import { ipcRenderer } from 'electron';
import type { AutoDriveResult, AutoDriveSettings, AutoDriveTurn } from '../../shared/autoDrive';
import type { AutoDriveFilterState } from '../../shared/autoDriveFilter';
import type { HelperTurnLaunch } from '../../shared/helperTurnLaunch';
import { subscribeIpc } from './ipc-helpers';

export interface AutoDriveEvaluateRequest {
	agentId: string;
	/** The tab whose turn ended. */
	tabId: string;
	settings: AutoDriveSettings;
	turn: AutoDriveTurn;
	/** How the agent launches, for a model choice that is a provider. */
	launch: HelperTurnLaunch;
}

export interface AutoDriveFilterWriteRequest {
	/** The agent whose own provider writes the filter. */
	agentId: string;
	instructions: string;
	launch: HelperTurnLaunch;
	/** Write another even when these instructions have a filter. */
	replace?: boolean;
}

export function createAutoDriveApi() {
	return {
		/** Decide the turn. A dispatch callback on the tab waits while this runs. */
		evaluate: (request: AutoDriveEvaluateRequest): Promise<AutoDriveResult> =>
			ipcRenderer.invoke('autoDrive:evaluate', request),
		/** The message `evaluate` picked will not be sent: stop holding the callback. */
		release: (agentId: string, tabId: string): void =>
			ipcRenderer.send('autoDrive:release', agentId, tabId),
		/** The filter written for exactly this text, if there is one. */
		getFilter: (instructions: string): Promise<AutoDriveFilterState> =>
			ipcRenderer.invoke('autoDrive:getFilter', instructions),
		/** Start writing the filter. Resolves at once; `onFilterChanged` tells when it is done. */
		writeFilter: (request: AutoDriveFilterWriteRequest): Promise<void> =>
			ipcRenderer.invoke('autoDrive:writeFilter', request),
		/** Some filter was written, or a try started or failed: read yours again. */
		onFilterChanged: (callback: () => void): (() => void) =>
			subscribeIpc('autoDrive:filterChanged', callback),
	};
}

export type AutoDriveApi = ReturnType<typeof createAutoDriveApi>;
