/**
 * Curtains WebSocket handler: `curtains_command`, for `maestro-cli curtains`.
 *
 * Calls the same controller the palette command and the hotkey reach over
 * `curtains:*` IPC (src/main/curtains.ts), so a CLI close is the same close:
 * every window and every browser client draws it, and the reply carries the
 * state after it.
 */

import { getCurtainsController } from '../../../curtains';
import {
	CURTAINS_COMMAND,
	CURTAINS_COMMAND_RESULT,
	parseCurtainsCommandRequest,
} from '../../../../shared/curtains';
import { logger } from '../../../utils/logger';
import { LOG_CONTEXT, type MessageHandlerFn } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

export function handleCurtainsCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sendResult = (payload: Record<string, unknown>) => {
		ctx.send(client, { type: CURTAINS_COMMAND_RESULT, ...payload, requestId: message.requestId });
	};

	const parsed = parseCurtainsCommandRequest(message as Record<string, unknown>);
	if (!parsed.ok) {
		sendResult({ success: false, error: parsed.error });
		return;
	}
	const controller = getCurtainsController();
	if (!controller) {
		sendResult({ success: false, error: 'The curtains are not ready yet' });
		return;
	}
	logger.info(`[Web] Received ${CURTAINS_COMMAND}: action=${parsed.request.action}`, LOG_CONTEXT);
	sendResult({ success: true, state: controller.run(parsed.request.action) });
}

export const CURTAINS_HANDLERS: Record<string, MessageHandlerFn> = {
	[CURTAINS_COMMAND]: handleCurtainsCommand,
};
