import type { TabConfigResult } from '../../../shared/desktopTabs';
import { ipcRenderer } from 'electron';
import type { GroupSeededCreateReport } from '../../../shared/groupAgentDefaults';
import { errorText } from '../../../shared/serializeError';
import { subscribeIpc } from '../ipc-helpers';

export function createSessionCrudRemoteApi() {
	return {
		/**
		 * Subscribe to remote create-worktree-agent from the CLI. Creates a new
		 * agent in a git worktree branched off a parent agent, without Auto Run.
		 */
		onRemoteCreateWorktreeSession: (
			callback: (
				parentSessionId: string,
				config: any,
				responseChannel: string,
				background?: boolean
			) => void
		): (() => void) =>
			subscribeIpc<Parameters<typeof callback>>(
				'remote:createWorktreeSession',
				(parentSessionId, config, responseChannel, background) => {
					const onFail = (error: unknown) => {
						ipcRenderer.send(responseChannel, { success: false, error: errorText(error) });
					};
					try {
						Promise.resolve(
							callback(parentSessionId, config, responseChannel, background === true)
						).catch(onFail);
					} catch (error) {
						onFail(error);
					}
				}
			),

		/** Send response for remote create-worktree-agent */
		sendRemoteCreateWorktreeSessionResponse: (
			responseChannel: string,
			result: { success: boolean; sessionId?: string; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote create session from web interface.
		 * `background` is the last argument and must be forwarded: the renderer
		 * gates its Left Bar switch on it (issue #1496).
		 */
		onRemoteCreateSession: (
			callback: (
				name: string,
				toolType: string,
				cwd: string,
				groupId: string | undefined,
				config: Record<string, unknown> | undefined,
				responseChannel: string,
				background?: boolean
			) => void
		): (() => void) => subscribeIpc('remote:createSession', callback),

		/** Send response for remote create session */
		sendRemoteCreateSessionResponse: (
			responseChannel: string,
			result: ({ sessionId: string } & Partial<GroupSeededCreateReport>) | null
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote delete session from web interface (fire-and-forget) */
		onRemoteDeleteSession: (callback: (sessionId: string) => void): (() => void) =>
			subscribeIpc('remote:deleteSession', callback),

		/** Subscribe to remote rename session from web interface */
		onRemoteRenameSession: (
			callback: (sessionId: string, newName: string, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:renameSession', callback),

		/** Send response for remote rename session */
		sendRemoteRenameSessionResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},

		/** Subscribe to remote update session cwd from CLI/web. */
		onRemoteUpdateSessionCwd: (
			callback: (sessionId: string, newCwd: string, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:updateSessionCwd', callback),

		/** Send response for remote update session cwd */
		sendRemoteUpdateSessionCwdResponse: (
			responseChannel: string,
			result: { success: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote requests to update an agent's SSH execution config. */
		onRemoteUpdateSessionSsh: (
			callback: (
				sessionId: string,
				sshPatch: Record<string, unknown>,
				responseChannel: string
			) => void
		): (() => void) => subscribeIpc('remote:updateSessionSsh', callback),

		/** Send response for remote update session SSH config */
		sendRemoteUpdateSessionSshResponse: (
			responseChannel: string,
			result: { success: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote requests to update an agent's editable per-session config. */
		onRemoteUpdateSessionConfig: (
			callback: (
				sessionId: string,
				configPatch: Record<string, unknown>,
				responseChannel: string
			) => void
		): (() => void) => subscribeIpc('remote:updateSessionConfig', callback),

		/** Send response for remote update session config */
		sendRemoteUpdateSessionConfigResponse: (
			responseChannel: string,
			result: TabConfigResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},
	};
}
