/**
 * Preload API for the refusal check (`window.maestro.refusalCheck`): whether the
 * model declined a step in a turn that ended normally.
 */

import { ipcRenderer } from 'electron';
import type { RefusalCheckTurn, RefusalCheckVerdict } from '../../shared/proseRefusal';

export interface RefusalCheckEvaluateRequest {
	agentId: string;
	tabId: string;
	turn: RefusalCheckTurn;
}

export function createRefusalCheckApi() {
	return {
		evaluate: (request: RefusalCheckEvaluateRequest): Promise<RefusalCheckVerdict> =>
			ipcRenderer.invoke('refusalCheck:evaluate', request),
	};
}

export type RefusalCheckApi = ReturnType<typeof createRefusalCheckApi>;
