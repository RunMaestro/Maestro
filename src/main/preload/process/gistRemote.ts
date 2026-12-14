import { ipcRenderer } from 'electron';
import { errorText } from '../../../shared/serializeError';
import { subscribeIpcSyncFallback } from '../ipc-helpers';

export function createGistRemoteApi() {
	return {
		/**
		 * Subscribe to remote create-gist requests from the web/CLI interface.
		 * Uses request-response pattern with a unique responseChannel. Ack a
		 * structured failure before rethrowing synchronous callback errors so
		 * the CLI doesn't wait for the 60s response timeout.
		 */
		onRemoteCreateGist: (
			callback: (
				sessionId: string,
				description: string,
				isPublic: boolean,
				agentSessionId: string | undefined,
				responseChannel: string
			) => void
		): (() => void) =>
			subscribeIpcSyncFallback(
				'remote:createGist',
				(error) => ({ success: false, error: errorText(error) }),
				callback
			),

		/** Send response for remote create-gist */
		sendRemoteCreateGistResponse: (
			responseChannel: string,
			result: { success: boolean; gistUrl?: string; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},
	};
}
