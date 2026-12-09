/**
 * Account domain WebSocket message handler.
 *
 * Handles `account_command` - the CLI half of the Switch Account modal
 * (`maestro-cli account`). Validates the request and forwards it to the renderer,
 * which owns the account context and performs the switch.
 */

import { logger } from '../../../utils/logger';
import { parseAccountCommandRequest } from '../../../../shared/agentAccountCommands';
import { LOG_CONTEXT } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

export function handleAccountCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sendResult = (payload: Record<string, unknown>) => {
		ctx.send(client, { type: 'account_command_result', ...payload, requestId: message.requestId });
	};

	const parsed = parseAccountCommandRequest(message as Record<string, unknown>);
	if (!parsed.ok) {
		sendResult({ success: false, error: parsed.error });
		return;
	}
	const request = parsed.request;

	logger.info(
		`[Web] Received account_command: action=${request.action}, session=${request.sessionId}`,
		LOG_CONTEXT
	);

	if (!ctx.callbacks.getSessionDetail?.(request.sessionId)) {
		sendResult({ success: false, error: `Session not found: ${request.sessionId}` });
		return;
	}

	if (!ctx.callbacks.accountCommand) {
		sendResult({ success: false, error: 'Account switching is not configured' });
		return;
	}

	ctx.callbacks
		.accountCommand(request)
		.then((result) => sendResult({ ...result }))
		.catch((error) => {
			const detail = error instanceof Error ? error.message : String(error);
			sendResult({ success: false, error: `Account ${request.action} failed: ${detail}` });
		});
}
