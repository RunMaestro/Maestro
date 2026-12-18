/**
 * Preload API for side questions (`/btw`)
 *
 * Provides the window.maestro.sideQuestion namespace: ask the tab's model a
 * question about its conversation through a throwaway fork of the session, so
 * the answer never lands in the tab's history.
 */

import { ipcRenderer } from 'electron';
import type { SideQuestionRequest, SideQuestionResult } from '../../shared/ipcContractTypes';

export type { SideQuestionRequest, SideQuestionResult };

export function createSideQuestionApi() {
	return {
		ask: (config: SideQuestionRequest): Promise<SideQuestionResult> =>
			ipcRenderer.invoke('sideQuestion:ask', config),
	};
}

export type SideQuestionApi = ReturnType<typeof createSideQuestionApi>;
