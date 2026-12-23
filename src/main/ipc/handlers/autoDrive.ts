/**
 * Auto Drive IPC handlers (`window.maestro.autoDrive`).
 *
 * `evaluate` asks the model what to do about a turn that just ended. While it
 * runs, and while the message it picked is on its way to the agent, a dispatch
 * callback armed on that tab is held: the agent that delegated the work hears
 * back when the whole exchange is over, not after its first turn. `release`
 * drops that hold for a message the renderer decided not to send after all.
 *
 * Neither is offered to web clients: the desktop owns a turn's side effects.
 */

import { ipcMain } from 'electron';
import {
	boundAutoDriveTurn,
	activeAutoDrive,
	type AutoDriveResult,
} from '../../../shared/autoDrive';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { evaluateAutoDrive, type AutoDriveRequest } from '../../auto-drive/evaluate';
import { buildProcessSessionId } from '../../dispatch-callbacks/dispatch-callback-registry';
import { getDispatchCallbackRegistry } from '../../dispatch-callbacks';
import type { ProviderAnswerDependencies } from '../../local-models/provider-answer';
import { getTurnConsultChain } from '../../peer-consults/running-chains';
import { createHandlerOpts, withIpcErrorLogging } from '../../utils/ipcHandler';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';

const LOG_CONTEXT = '[AutoDrive]';

const handlerOpts = createHandlerOpts(LOG_CONTEXT, false);

export interface AutoDriveEvaluateRequest extends AutoDriveRequest {
	tabId: string;
}

export function registerAutoDriveHandlers(deps: ProviderAnswerDependencies): void {
	ipcMain.handle(
		'autoDrive:evaluate',
		withIpcErrorLogging(
			handlerOpts('evaluate'),
			async (request: AutoDriveEvaluateRequest): Promise<AutoDriveResult> => {
				const settings = activeAutoDrive(request.settings);
				if (!settings) return { action: 'off' };

				const { agentId, tabId } = request;
				const callbacks = getDispatchCallbackRegistry();
				callbacks?.noteAutoDriveState(agentId, tabId, true);
				let result: AutoDriveResult;
				try {
					result = await evaluateAutoDrive(
						{ ...request, settings, turn: boundAutoDriveTurn(request.turn) },
						deps
					);
				} catch (error) {
					void captureException(error, { extra: { operation: 'auto-drive-evaluate' } });
					result = { action: 'unavailable', reason: ipcErrorMessage(error) };
				}
				logger.info('Turn checked', LOG_CONTEXT, {
					agentId,
					tabId,
					action: result.action,
					...('reason' in result ? { reason: result.reason } : {}),
				});
				if (result.action !== 'send') {
					callbacks?.noteAutoDriveState(agentId, tabId, false);
					return result;
				}
				const consultChain = getTurnConsultChain(buildProcessSessionId(agentId, tabId));
				return { ...result, ...(consultChain ? { consultChain } : {}) };
			}
		)
	);

	ipcMain.on('autoDrive:release', (_event, agentId: unknown, tabId: unknown) => {
		if (typeof agentId !== 'string' || typeof tabId !== 'string') return;
		getDispatchCallbackRegistry()?.noteAutoDriveState(agentId, tabId, false);
	});
}
