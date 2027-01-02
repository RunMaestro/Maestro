/**
 * Refusal check IPC handler (`window.maestro.refusalCheck`): whether the model
 * declined a step in a turn that just ended. Not offered to web clients: the
 * desktop that owns the agent checks its turns.
 */

import { ipcMain } from 'electron';
import type { RefusalCheckVerdict } from '../../../shared/proseRefusal';
import { checkReplyForRefusal, type RefusalCheckRequest } from '../../refusal-check/evaluate';
import { createHandlerOpts, withIpcErrorLogging } from '../../utils/ipcHandler';

const handlerOpts = createHandlerOpts('[RefusalCheck]', false);

export function registerRefusalCheckHandlers(): void {
	ipcMain.handle(
		'refusalCheck:evaluate',
		withIpcErrorLogging(
			handlerOpts('evaluate'),
			(request: RefusalCheckRequest): Promise<RefusalCheckVerdict> => checkReplyForRefusal(request)
		)
	);
}
