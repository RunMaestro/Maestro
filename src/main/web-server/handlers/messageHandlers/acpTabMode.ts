/**
 * The mode of an ACP Agent tab over the WebSocket bridge: `acp_tab_mode`.
 *
 * The CLI half of the composer's mode picker (`maestro-cli tab mode <tab-id> [mode]`).
 * Without a `modeId` it only reads. Both use the service the picker's IPC uses.
 */

import { changeAcpTabMode, readAcpTabMode } from '../../../agents/acp-tab-mode';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

export async function handleAcpTabMode(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const type = 'acp_tab_mode_result';
	const { requestId } = message;
	try {
		const { sessionId, tabId, modeId } = message;
		if (typeof sessionId !== 'string' || typeof tabId !== 'string' || !sessionId || !tabId) {
			throw new Error('An agent id and a tab id are required.');
		}
		const mode =
			typeof modeId === 'string' && modeId
				? await changeAcpTabMode(sessionId, tabId, modeId)
				: readAcpTabMode(sessionId, tabId);
		ctx.send(client, { type, success: true, ...mode, requestId });
	} catch (error) {
		ctx.send(client, {
			type,
			success: false,
			error: error instanceof Error ? error.message : String(error),
			requestId,
		});
	}
}
