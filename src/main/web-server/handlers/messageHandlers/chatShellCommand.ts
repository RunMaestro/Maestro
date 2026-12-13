/**
 * Chat shell domain WebSocket message handler.
 *
 * Handles `chat_shell_command` - the CLI half of command mode (`!`) in an AI
 * chat (`maestro-cli dispatch --shell`, `maestro-cli shell`). The renderer owns
 * the transcript card and the process, so this validates and forwards.
 */

import { logger } from '../../../utils/logger';
import { parseChatShellCommandRequest } from '../../../../shared/chatShellCommands';
import { LOG_CONTEXT } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

export function handleChatShellCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sendResult = (payload: Record<string, unknown>) => {
		ctx.send(client, {
			type: 'chat_shell_command_result',
			...payload,
			requestId: message.requestId,
		});
	};

	const parsed = parseChatShellCommandRequest(message as Record<string, unknown>);
	if (!parsed.ok) {
		sendResult({ success: false, error: parsed.error });
		return;
	}
	const request = parsed.request;

	// Command text can carry secrets (tokens in flags, env assignments) - log
	// its length only.
	logger.info(
		`[Web] Received chat_shell_command: action=${request.action}, session=${request.sessionId}, tab=${request.tabId ?? 'active'}, commandLength=${request.command?.length ?? 0}`,
		LOG_CONTEXT
	);

	if (!ctx.callbacks.getSessionDetail?.(request.sessionId)) {
		sendResult({
			success: false,
			error: `Session not found: ${request.sessionId}`,
			code: 'SESSION_NOT_FOUND',
		});
		return;
	}

	if (!ctx.callbacks.chatShellCommand) {
		sendResult({ success: false, error: 'Chat shell commands are not configured' });
		return;
	}

	ctx.callbacks
		.chatShellCommand(request)
		.then((result) => sendResult({ ...result }))
		.catch((error) => {
			const detail = error instanceof Error ? error.message : String(error);
			sendResult({ success: false, error: `Shell ${request.action} failed: ${detail}` });
		});
}
