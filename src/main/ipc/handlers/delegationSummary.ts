/**
 * Delegation summary IPC handler (`window.maestro.delegationSummary`).
 *
 * `write` answers `waiting` while any dispatch this tab is to hear back from is
 * still out. Only main knows that: the dispatch callback registry lives here.
 *
 * Not offered to web clients: the desktop that owns the agent writes the card,
 * and every client sees it in the transcript.
 */

import { ipcMain } from 'electron';
import type { DelegationSummaryResult } from '../../../shared/delegationSummary';
import { ipcErrorMessage } from '../../../shared/serializeError';
import {
	summarizeDelegations,
	type DelegationSummaryRequest,
} from '../../delegation-summary/summarize';
import { getDispatchCallbackRegistry } from '../../dispatch-callbacks';
import type { ProviderAnswerDependencies } from '../../local-models/provider-answer';
import { createHandlerOpts, withIpcErrorLogging } from '../../utils/ipcHandler';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';

const LOG_CONTEXT = '[DelegationSummary]';

const handlerOpts = createHandlerOpts(LOG_CONTEXT, false);

export interface DelegationSummaryWriteRequest extends DelegationSummaryRequest {
	/** The tab that delegated. */
	tabId: string;
}

export function registerDelegationSummaryHandlers(deps: ProviderAnswerDependencies): void {
	ipcMain.handle(
		'delegationSummary:write',
		withIpcErrorLogging(
			handlerOpts('write'),
			async (request: DelegationSummaryWriteRequest): Promise<DelegationSummaryResult> => {
				const { agentId, tabId } = request;
				if (getDispatchCallbackRegistry()?.isCallerWaiting(agentId, tabId)) {
					return { status: 'waiting' };
				}
				let result: DelegationSummaryResult;
				try {
					result = await summarizeDelegations(request, deps);
				} catch (error) {
					void captureException(error, { extra: { operation: 'delegation-summary-write' } });
					result = { status: 'unavailable', reason: ipcErrorMessage(error) };
				}
				logger.info('Delegations summarized', LOG_CONTEXT, {
					agentId,
					tabId,
					agents: request.input.agents.length,
					status: result.status,
					...('reason' in result ? { reason: result.reason } : {}),
				});
				return result;
			}
		)
	);
}
