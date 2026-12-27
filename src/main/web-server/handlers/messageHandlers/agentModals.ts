/**
 * Agent modal WebSocket handler: `agent_modal_command`, for `maestro-cli modal`.
 *
 * Runs on the same controller the renderer answers over `agentModals:*` IPC
 * (src/main/agent-modals/controller.ts). A `wait` is held open until the user
 * answers or its slice ends, so this handler can take a while to reply.
 */

import { WebSocket } from 'ws';
import { runAgentModalCommand } from '../../../agent-modals/commands';
import { getAgentModalController } from '../../../agent-modals/controller';
import {
	AGENT_MODAL_COMMAND,
	AGENT_MODAL_COMMAND_RESULT,
	parseAgentModalCommand,
	type AgentModalCommandResult,
} from '../../../../shared/agentModal';
import { errorText } from '../../../../shared/serializeError';
import type { MessageHandlerFn } from './shared';
import type { MessageHandlerContext, WebClient, WebClientMessage } from './types';

export async function handleAgentModalCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const reply = (result: AgentModalCommandResult) =>
		ctx.send(client, {
			type: AGENT_MODAL_COMMAND_RESULT,
			...result,
			requestId: message.requestId,
		});

	const parsed = parseAgentModalCommand(message as Record<string, unknown>);
	if (!parsed.ok) return reply({ success: false, error: parsed.error });
	const controller = getAgentModalController();
	if (!controller) return reply({ success: false, error: 'Agent modals are not ready yet' });
	try {
		reply(
			await runAgentModalCommand(
				controller,
				parsed.value,
				() => client.socket.readyState === WebSocket.OPEN
			)
		);
	} catch (error) {
		// The controller refuses with a sentence written for the caller.
		reply({ success: false, error: errorText(error) });
	}
}

export const AGENT_MODAL_HANDLERS: Record<string, MessageHandlerFn> = {
	[AGENT_MODAL_COMMAND]: handleAgentModalCommand,
};
