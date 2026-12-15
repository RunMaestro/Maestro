import { ipcRenderer } from 'electron';
import { subscribeIpcWithFallback } from '../ipc-helpers';

/**
 * Subscribe to remote playbook CRUD from web interface (request-response).
 * Renderer forwards to window.maestro.playbooks.* IPC and replies on the channel.
 *
 * Failure handling: each handler acks the IPC channel with a neutral
 * fallback (`[]` / `null` / `false`) so the web client doesn't hang on a
 * regression, and rethrows the error so Sentry's global unhandled-rejection
 * hook still reports the cause. The web UI currently can't distinguish a
 * legitimate empty list from a transport failure with this shape - a
 * follow-up will move these to the structured `{ success, error }` payload
 * used by `onRemoteSetAutoRunFolder` (tracked in the AutoRun follow-up gist).
 */
export function createPlaybookRemoteApi() {
	return {
		onRemoteListPlaybooks: (
			callback: (sessionId: string, responseChannel: string) => void
		): (() => void) => subscribeIpcWithFallback('remote:listPlaybooks', [], callback),

		sendRemoteListPlaybooksResponse: (responseChannel: string, playbooks: unknown[]): void => {
			ipcRenderer.send(responseChannel, playbooks);
		},

		onRemoteCreatePlaybook: (
			callback: (sessionId: string, playbook: unknown, responseChannel: string) => void
		): (() => void) => subscribeIpcWithFallback('remote:createPlaybook', null, callback),

		sendRemoteCreatePlaybookResponse: (responseChannel: string, playbook: unknown): void => {
			ipcRenderer.send(responseChannel, playbook);
		},

		onRemoteUpdatePlaybook: (
			callback: (
				sessionId: string,
				playbookId: string,
				updates: unknown,
				responseChannel: string
			) => void
		): (() => void) => subscribeIpcWithFallback('remote:updatePlaybook', null, callback),

		sendRemoteUpdatePlaybookResponse: (responseChannel: string, playbook: unknown): void => {
			ipcRenderer.send(responseChannel, playbook);
		},

		onRemoteDeletePlaybook: (
			callback: (sessionId: string, playbookId: string, responseChannel: string) => void
		): (() => void) => subscribeIpcWithFallback('remote:deletePlaybook', false, callback),

		sendRemoteDeletePlaybookResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},
	};
}
