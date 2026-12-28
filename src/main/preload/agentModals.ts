/**
 * Preload API for agent modals (`window.maestro.agentModals`).
 *
 * Mirrors the `agentModals:*` channels in `src/main/ipc/handlers/agentModals.ts`.
 * Remote-safe: a browser client draws and answers them like any window.
 */

import { ipcRenderer } from 'electron';
import {
	AGENT_MODAL_SNAPSHOT_CHANNEL,
	AGENT_MODALS_CHANGED_CHANNEL,
	type AgentModalRecord,
	type AgentModalRespondResult,
	type AgentModalResponse,
	type AgentModalSnapshot,
	type AgentModalSummary,
} from '../../shared/agentModal';
import { bindInvoke, subscribeIpc, subscribeIpcWithFallback } from './ipc-helpers';

const invoke = bindInvoke('agentModals');

export function createAgentModalsApi() {
	return {
		/** Every open modal, oldest first. */
		list: invoke<[], AgentModalRecord[]>('list'),
		/** The ended ones that can still be reopened, newest first. */
		recent: invoke<[], AgentModalSummary[]>('recent'),
		/** Bring an ended modal back. Rejects when it is no longer kept. */
		reopen: invoke<[id: string], AgentModalRecord>('reopen'),
		/** Send the user's answer. The first one, from any window, wins. */
		respond: invoke<[id: string, response: AgentModalResponse], AgentModalRespondResult>('respond'),
		/** The open modals, after every change. Returns the unsubscribe. */
		onChanged: (callback: (modals: AgentModalRecord[]) => void): (() => void) =>
			subscribeIpc(AGENT_MODALS_CHANGED_CHANNEL, callback),
		/** `modal inspect` asks where a modal is drawn. Answer null when it is not. */
		onRequestSnapshot: (
			callback: (id: string) => Promise<AgentModalSnapshot | null>
		): (() => void) =>
			subscribeIpcWithFallback<[id: string, responseChannel: string]>(
				AGENT_MODAL_SNAPSHOT_CHANNEL,
				null,
				async (id, responseChannel) => ipcRenderer.send(responseChannel, await callback(id))
			),
	};
}

export type AgentModalsApi = ReturnType<typeof createAgentModalsApi>;
