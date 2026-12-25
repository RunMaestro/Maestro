/**
 * Sign in Everywhere WebSocket message handler: `maestro-cli account hosts`,
 * `host-add` and `host-remove`.
 *
 * Every action calls the service the desktop's `hostSignIn:*` channels call.
 * CLI sockets only: the answer names the user's accounts and hosts, and a check
 * makes this computer dial them, so no browser client gets it.
 */

import { logger } from '../../../utils/logger';
import { runHostSignInCommand } from '../../../host-sign-in';
import { HOST_SIGN_IN_RESULT, parseHostSignInCommand } from '../../../../shared/hostSignIn';
import { LOG_CONTEXT } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

export async function handleHostSignInCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const sendResult = (payload: Record<string, unknown>) => {
		ctx.send(client, { type: HOST_SIGN_IN_RESULT, ...payload, requestId: message.requestId });
	};

	if (!client.cli) {
		logger.warn(`Refused host_sign_in_command from non-CLI client ${client.id}`, LOG_CONTEXT);
		sendResult({
			success: false,
			error: 'Host sign-ins cannot be managed over the web interface',
		});
		return;
	}

	const parsed = parseHostSignInCommand(message as Record<string, unknown>);
	if (!parsed.ok) {
		sendResult({ success: false, error: parsed.error });
		return;
	}
	logger.info(`[Web] Received host_sign_in_command: action=${parsed.request.action}`, LOG_CONTEXT);
	try {
		sendResult({ success: true, ...(await runHostSignInCommand(parsed.request)) });
	} catch (error) {
		sendResult({ success: false, error: error instanceof Error ? error.message : String(error) });
	}
}
