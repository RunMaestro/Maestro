/**
 * Recall WebSocket message handler.
 *
 * Handles `recall_command` - the CLI half of Recall (`maestro-cli recall
 * search` and `recall open`). The corpus lives in the renderer, so this
 * validates the request and forwards it there. A search spans every agent and
 * names none; an open names an agent, which must exist.
 */

import { logger } from '../../../utils/logger';
import { parseRecallCommandRequest } from '../../../../shared/recallCommands';
import { LOG_CONTEXT } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

export function handleRecallCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sendResult = (payload: Record<string, unknown>) => {
		ctx.send(client, {
			type: 'recall_command_result',
			...payload,
			requestId: message.requestId,
		});
	};

	const parsed = parseRecallCommandRequest(message as Record<string, unknown>);
	if (!parsed.ok) {
		sendResult({ success: false, error: parsed.error });
		return;
	}
	const request = parsed.request;

	logger.info(
		request.action === 'search'
			? `[Web] Received recall_command: action=search, agents=${request.agentIds?.length ?? 'all'}, limit=${request.limit ?? '-'}`
			: `[Web] Received recall_command: action=open, session=${request.agentId}, tab=${request.tabId}`,
		LOG_CONTEXT
	);

	if (request.action === 'open' && !ctx.callbacks.getSessionDetail?.(request.agentId)) {
		sendResult({ success: false, error: `Session not found: ${request.agentId}` });
		return;
	}

	if (!ctx.callbacks.recallCommand) {
		sendResult({ success: false, error: 'Recall is not configured' });
		return;
	}

	ctx.callbacks
		.recallCommand(request)
		.then((result) => sendResult({ ...result }))
		.catch((error) => {
			const detail = error instanceof Error ? error.message : String(error);
			sendResult({ success: false, error: `Recall ${request.action} failed: ${detail}` });
		});
}
