import { ipcRenderer } from 'electron';
import { errorText } from '../../../shared/serializeError';
import { subscribeIpcSyncFallback } from '../ipc-helpers';
import type {
	DesignPickCommandRequest,
	DesignPickCommandResult,
} from '../../../shared/designPickCommands';

/**
 * Remote Design Mode chip verbs (`maestro-cli browser-picks`), answered by the
 * renderer that holds the chips staged in the agent's composer.
 */
export function createDesignPickRemoteApi() {
	return {
		/**
		 * Subscribe to a remote Design Mode chip verb and answer it with the
		 * callback's result. A round trip rather than a fire-and-forget send: the
		 * caller is told which chips are staged, or which one it removed. A throw
		 * is answered as a failure first, so the CLI is not left waiting out its
		 * timeout, then rethrown for Sentry.
		 */
		onRemoteDesignPickCommand: (
			callback: (request: DesignPickCommandRequest) => DesignPickCommandResult
		): (() => void) =>
			subscribeIpcSyncFallback<[DesignPickCommandRequest, string]>(
				'remote:designPickCommand',
				(error) => ({ success: false, error: errorText(error) }),
				(request, responseChannel) => {
					ipcRenderer.send(responseChannel, callback(request));
				}
			),
	};
}
