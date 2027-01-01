/**
 * Agent modal IPC (`agentModals:*`): what the renderer reads and answers.
 *
 * Opening a new modal and changing one is not here on purpose. Only
 * `maestro-cli modal` does that, over the WebSocket bridge, on the same controller.
 */

import { BrowserWindow, ipcMain } from 'electron';
import { createAgentModalController, setAgentModalController } from '../../agent-modals/controller';
import { composeAgentModalDocument } from '../../agent-modals/html-kit';
import { releaseConcertoHtmlDocument, restoreConcertoHtmlDocument } from '../../concerto-html';
import { createHandlerOpts, withIpcErrorLogging } from '../../utils/ipcHandler';
import { createSafeSend } from '../../utils/safe-send';
import {
	parseAgentModalResponse,
	type AgentModalRecord,
	type AgentModalRespondResult,
	type AgentModalSummary,
} from '../../../shared/agentModal';

const opts = createHandlerOpts('[AgentModals]');

export interface AgentModalHandlerDeps {
	/** An agent's display name, or undefined for an id that names none. */
	agentName: (agentId: string) => string | undefined;
}

export function registerAgentModalHandlers({ agentName }: AgentModalHandlerDeps): void {
	const controller = createAgentModalController({
		broadcast: createSafeSend(() => BrowserWindow.getAllWindows()),
		agentName,
		setDocument: (id, html) =>
			restoreConcertoHtmlDocument('agent-modal', id, composeAgentModalDocument(html)),
		releaseDocument: (id) => releaseConcertoHtmlDocument('agent-modal', id),
	});
	setAgentModalController(controller);

	ipcMain.handle(
		'agentModals:list',
		withIpcErrorLogging(opts('list'), async (): Promise<AgentModalRecord[]> => controller.list())
	);
	ipcMain.handle(
		'agentModals:recent',
		withIpcErrorLogging(
			opts('recent'),
			async (): Promise<AgentModalSummary[]> => controller.recent()
		)
	);
	ipcMain.handle(
		'agentModals:reopen',
		// In the background: the window that asked shows it, and no other client jumps to it.
		withIpcErrorLogging(
			opts('reopen'),
			async (id: unknown): Promise<AgentModalRecord> => controller.reopen(String(id), true)
		)
	);
	ipcMain.handle(
		'agentModals:respond',
		withIpcErrorLogging(
			opts('respond'),
			async (id: unknown, raw: unknown): Promise<AgentModalRespondResult> => {
				const response = parseAgentModalResponse(raw);
				if (typeof id !== 'string' || !response) {
					return { success: false, error: 'The answer is not valid, or it is too large' };
				}
				return controller.respond(id, response);
			}
		)
	);
}
