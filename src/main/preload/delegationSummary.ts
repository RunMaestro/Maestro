/**
 * Preload API for delegation summaries (`window.maestro.delegationSummary`): the
 * prose of the card that closes a chat's hand-offs to other agents.
 */

import { ipcRenderer } from 'electron';
import type {
	DelegationSummaryInput,
	DelegationSummaryResult,
} from '../../shared/delegationSummary';
import type { HelperTurnLaunch } from '../../shared/helperTurnLaunch';

export interface DelegationSummaryWriteRequest {
	agentId: string;
	/** The tab that delegated. */
	tabId: string;
	input: DelegationSummaryInput;
	/** How the agent launches, for a model choice that is a provider. */
	launch: HelperTurnLaunch;
}

export function createDelegationSummaryApi() {
	return {
		/** `waiting` while work the tab is to hear back from is still running. */
		write: (request: DelegationSummaryWriteRequest): Promise<DelegationSummaryResult> =>
			ipcRenderer.invoke('delegationSummary:write', request),
	};
}

export type DelegationSummaryApi = ReturnType<typeof createDelegationSummaryApi>;
