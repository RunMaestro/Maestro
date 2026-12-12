/**
 * Draft domain WebSocket message handler.
 *
 * Handles `draft_command` - the CLI half of the Draft Messages review
 * (`maestro-cli drafts`): list, edit, send, delete. One message carrying an
 * `action`, like `snooze_command`.
 *
 * Nothing is decided here: the drafts live in the renderer's session store, so
 * this validates the request and forwards it. Validation still matters at this
 * hop - a `send` that lost its tab ids must fail, never become "send all".
 */

import { logger } from '../../../utils/logger';
import { parseDraftCommandRequest } from '../../../../shared/draftCommands';
import { LOG_CONTEXT } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

export function handleDraftCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sendResult = (payload: Record<string, unknown>) => {
		ctx.send(client, { type: 'draft_command_result', ...payload, requestId: message.requestId });
	};

	const parsed = parseDraftCommandRequest(message as Record<string, unknown>);
	if (!parsed.ok) {
		sendResult({ success: false, error: parsed.error });
		return;
	}
	const request = parsed.request;

	logger.info(
		`[Web] Received draft_command: action=${request.action}, session=${request.sessionId ?? 'all'}, tabs=${request.all ? 'all' : (request.tabIds?.length ?? 0)}`,
		LOG_CONTEXT
	);

	// A request scoped to an agent must name one that exists, rather than letting
	// the renderer answer "no drafts" for an agent that was never addressable.
	if (request.sessionId && !ctx.callbacks.getSessionDetail?.(request.sessionId)) {
		sendResult({ success: false, error: `Session not found: ${request.sessionId}` });
		return;
	}

	if (!ctx.callbacks.draftCommand) {
		sendResult({ success: false, error: 'Drafts are not configured' });
		return;
	}

	ctx.callbacks
		.draftCommand(request)
		.then((result) => sendResult({ ...result }))
		.catch((error) => {
			const detail = error instanceof Error ? error.message : String(error);
			sendResult({ success: false, error: `Draft ${request.action} failed: ${detail}` });
		});
}
