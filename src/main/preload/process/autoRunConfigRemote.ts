import { ipcRenderer } from 'electron';
import { errorText } from '../../../shared/serializeError';
import { subscribeIpc, subscribeIpcWithFallback } from '../ipc-helpers';

export function createAutoRunConfigRemoteApi() {
	return {
		/** Subscribe to remote refresh auto-run docs from web interface */
		onRemoteRefreshAutoRunDocs: (
			callback: (sessionId: string, background?: boolean) => void
		): (() => void) => subscribeIpc('remote:refreshAutoRunDocs', callback),

		/** Subscribe to remote configure auto-run from CLI/web interface */
		onRemoteConfigureAutoRun: (
			callback: (sessionId: string, config: any, responseChannel: string) => void
		): (() => void) =>
			subscribeIpcWithFallback(
				'remote:configureAutoRun',
				(error) => ({ success: false, error: errorText(error) }),
				callback,
				{ rethrow: false }
			),

		/** Send response for remote configure auto-run */
		sendRemoteConfigureAutoRunResponse: (
			responseChannel: string,
			result: { success: boolean; playbookId?: string; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to a remote Goal-Driven Auto Run launch (`goal-run --visible`).
		 * Mirrors `onRemoteConfigureAutoRun`, but carries the goal config instead
		 * of a document list.
		 */
		onRemoteLaunchGoalRun: (
			callback: (
				sessionId: string,
				config: {
					goal: string;
					exitCriteria?: string;
					maxIterations?: number | null;
					model?: string;
					effort?: string;
				},
				responseChannel: string
			) => void
		): (() => void) =>
			subscribeIpcWithFallback(
				'remote:launchGoalRun',
				(error) => ({ success: false, code: 'LAUNCH_FAILED', error: errorText(error) }),
				callback
			),

		/** Send response for a remote Goal-Driven Auto Run launch */
		sendRemoteLaunchGoalRunResponse: (
			responseChannel: string,
			result: { success: boolean; tabId?: string; code?: string; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote set Auto Run folder from web interface
		 * (request-response). Web clients use this to repoint a session at a
		 * different `.maestro/` folder, mirroring desktop's `dialog.selectFolder`
		 * + `handleAutoRunFolderSelected` flow.
		 */
		onRemoteSetAutoRunFolder: (
			callback: (sessionId: string, folderPath: string, responseChannel: string) => void
		): (() => void) =>
			subscribeIpcWithFallback(
				'remote:setAutoRunFolder',
				(error) => ({ success: false, error: errorText(error) }),
				callback
			),

		/** Send response for remote set Auto Run folder */
		sendRemoteSetAutoRunFolderResponse: (
			responseChannel: string,
			result: { success: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote get auto-run docs from web interface (request-response) */
		onRemoteGetAutoRunDocs: (
			callback: (sessionId: string, responseChannel: string) => void
		): (() => void) =>
			subscribeIpcWithFallback('remote:getAutoRunDocs', [], callback, { rethrow: false }),

		/** Send response for remote get auto-run docs */
		sendRemoteGetAutoRunDocsResponse: (responseChannel: string, documents: any[]): void => {
			ipcRenderer.send(responseChannel, documents);
		},

		/** Subscribe to remote get auto-run doc content from web interface (request-response) */
		onRemoteGetAutoRunDocContent: (
			callback: (sessionId: string, filename: string, responseChannel: string) => void
		): (() => void) =>
			subscribeIpcWithFallback('remote:getAutoRunDocContent', '', callback, { rethrow: false }),

		/** Send response for remote get auto-run doc content */
		sendRemoteGetAutoRunDocContentResponse: (responseChannel: string, content: string): void => {
			ipcRenderer.send(responseChannel, content);
		},

		/** Subscribe to remote save auto-run doc from web interface (request-response) */
		onRemoteSaveAutoRunDoc: (
			callback: (
				sessionId: string,
				filename: string,
				content: string,
				responseChannel: string
			) => void
		): (() => void) =>
			subscribeIpcWithFallback('remote:saveAutoRunDoc', false, callback, { rethrow: false }),

		/** Send response for remote save auto-run doc */
		sendRemoteSaveAutoRunDocResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},
	};
}
