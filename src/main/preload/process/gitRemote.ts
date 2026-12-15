import { ipcRenderer } from 'electron';
import { subscribeIpcWithFallback } from '../ipc-helpers';

export function createGitRemoteApi() {
	return {
		/** Subscribe to remote get git status from web interface */
		onRemoteGetGitStatus: (
			callback: (sessionId: string, responseChannel: string) => void
		): (() => void) =>
			subscribeIpcWithFallback(
				'remote:getGitStatus',
				{ branch: '', files: [], ahead: 0, behind: 0 },
				callback,
				{ rethrow: false }
			),

		/** Send response for remote get git status */
		sendRemoteGetGitStatusResponse: (responseChannel: string, result: any): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote get git diff from web interface */
		onRemoteGetGitDiff: (
			callback: (sessionId: string, filePath: string | undefined, responseChannel: string) => void
		): (() => void) =>
			subscribeIpcWithFallback('remote:getGitDiff', { diff: '', files: [] }, callback, {
				rethrow: false,
			}),

		/** Send response for remote get git diff */
		sendRemoteGetGitDiffResponse: (responseChannel: string, result: any): void => {
			ipcRenderer.send(responseChannel, result);
		},
	};
}
