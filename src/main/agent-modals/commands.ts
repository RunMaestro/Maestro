/**
 * Runs one `agent_modal_command` for `maestro-cli modal`. The controller holds
 * the state; this adds `inspect`, the one verb that has to ask a window.
 */

import { BrowserWindow } from 'electron';
import {
	AGENT_MODAL_SNAPSHOT_CHANNEL,
	type AgentModalCommandRequest,
	type AgentModalCommandResult,
	type AgentModalInspection,
	type AgentModalSnapshot,
} from '../../shared/agentModal';
import { captureWindowRegion } from '../utils/capture-region';
import { isWebContentsAvailable } from '../utils/safe-send';
import { requestFromRenderer } from '../web-server/callbacks/remoteRequest';
import type { AgentModalController } from './controller';

/** Covers the page's load and the card's entrance, which the renderer waits out. */
const SNAPSHOT_TIMEOUT_MS = 5000;

/** Covers the entrance of a modal that could not animate until it was photographed. */
const WAKE_SETTLE_MS = 700;

/** Photograph a modal in whichever window draws it. Null when none does. */
async function inspectModal(id: string): Promise<AgentModalInspection | null> {
	const windows = BrowserWindow.getAllWindows().filter((win) => isWebContentsAvailable(win));
	// Windows that never draw a modal (the HUD, a widget) do not answer at all, so
	// take the first that does rather than wait for every one.
	const drawn = await new Promise<{ win: BrowserWindow; snapshot: AgentModalSnapshot } | null>(
		(resolve, reject) => {
			const asked = windows.map(async (win) => {
				const snapshot = await requestFromRenderer<AgentModalSnapshot | null>(
					win,
					AGENT_MODAL_SNAPSHOT_CHANNEL,
					{ fallback: null, timeoutMs: SNAPSHOT_TIMEOUT_MS, args: [id] }
				);
				if (snapshot) resolve({ win, snapshot });
			});
			Promise.all(asked).then(() => resolve(null), reject);
		}
	);
	if (!drawn) return null;
	const { win, snapshot } = drawn;
	const { rect, viewport, logs } = snapshot;
	// A covered window paints no frames, so a modal that opened there is still
	// faded out. The first capture wakes it, and the second one is the picture.
	await captureWindowRegion(win, rect);
	await new Promise((resolve) => setTimeout(resolve, WAKE_SETTLE_MS));
	return { ...(await captureWindowRegion(win, rect)), viewport, logs };
}

export async function runAgentModalCommand(
	controller: AgentModalController,
	request: AgentModalCommandRequest,
	isAlive: () => boolean
): Promise<AgentModalCommandResult> {
	switch (request.action) {
		case 'open':
			return { success: true, modal: controller.open(request) };
		case 'update':
			return { success: true, modal: controller.update(request.id, request.content) };
		case 'reopen':
			return { success: true, modal: controller.reopen(request.id, request.background) };
		case 'close':
			return { success: true, modal: controller.close(request.id) };
		case 'list':
			return {
				success: true,
				modals: controller.list(),
				...(request.recent ? { recent: controller.recent() } : {}),
			};
		case 'result':
		case 'wait': {
			const modal =
				request.action === 'wait'
					? await controller.wait(request.id, request.waitMs, isAlive)
					: controller.collect(request.id);
			return modal
				? { success: true, modal }
				: { success: false, error: `No modal called "${request.id}"` };
		}
		case 'inspect': {
			const modal = controller.get(request.id);
			if (modal?.status !== 'open') {
				return { success: false, error: `No open modal called "${request.id}"` };
			}
			const inspection = await inspectModal(request.id);
			return inspection
				? { success: true, modal, inspection }
				: {
						success: false,
						error: `The modal "${request.id}" is not on screen: it is waiting for the user, or set aside`,
					};
		}
	}
}
