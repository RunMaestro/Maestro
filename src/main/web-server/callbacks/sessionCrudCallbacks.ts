import type { TranslationReport } from '../../../shared/maestro-lib/translation/types';
import { randomUUID } from 'crypto';
import { AGENT_CREATION_REPLY_MS } from '../../../shared/agentConstants';
import {
	isStationPointer,
	STATION_AGENT_REMOVAL_REFUSAL,
} from '../../../shared/maestro-lib/agents/lift-pointer';
import { ipcMain } from 'electron';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { logger } from '../../utils/logger';
import { isWebContentsAvailable } from '../../utils/safe-send';
import type { StoredSession } from '../../stores/types';

export function registerSessionCrudCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow' | 'sessionsStore'>
): void {
	const { getMainWindow, sessionsStore } = deps;

	// Set up callback for web server to create a session
	// Uses IPC request-response pattern - renderer creates the session and responds with sessionId
	//
	// `background` has to reach the renderer for `create-agent --background` to
	// mean anything: the renderer's gate reads it off the event detail, so an
	// argument dropped here is indistinguishable from a foreground create and
	// the new agent takes the window from whoever is working (issue #1496).
	server.setCreateSessionCallback(async (name, toolType, cwd, groupId, config, background) => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for createSession', 'WebServer');
			return null;
		}

		return new Promise((resolve, reject) => {
			const newAgentId = randomUUID();
			const responseChannel = `remote:createSession:response:${newAgentId}`;
			let resolved = false;

			const handleResponse = (_event: Electron.IpcMainEvent, result: any) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve(result || null);
			};

			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				logger.warn('webContents is not available for createSession', 'WebServer');
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve(null);
				return;
			}
			mainWindow.webContents.send(
				'remote:createSession',
				name,
				toolType,
				cwd,
				groupId,
				{ ...config, newAgentId },
				responseChannel,
				background === true
			);

			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn(`createSession callback timed out`, 'WebServer');
				reject(
					new Error(
						`Creation of agent ${newAgentId} is unconfirmed. Check that ID before retrying.`
					)
				);
			}, AGENT_CREATION_REPLY_MS);
		});
	});

	// Set up callback for web server to create a worktree agent off a parent.
	// Mirrors the createSession bridge: hand off to the renderer (which owns
	// the worktree-spawn helper) and resolve with the new agent's session id.
	server.setCreateWorktreeSessionCallback(
		async (parentSessionId: string, config: any, background?: boolean) => {
			const mainWindow = getMainWindow();
			if (!mainWindow) {
				logger.warn('mainWindow is null for createWorktreeSession', 'WebServer');
				return { success: false, error: 'Main window not available' };
			}

			return new Promise((resolve) => {
				const responseChannel = `remote:createWorktreeSession:response:${randomUUID()}`;
				let resolved = false;

				const handleResponse = (_event: Electron.IpcMainEvent, result: any) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(timeoutId);
					resolve(result || { success: false, error: 'No response' });
				};

				ipcMain.once(responseChannel, handleResponse);
				if (!isWebContentsAvailable(mainWindow)) {
					logger.warn('webContents is not available for createWorktreeSession', 'WebServer');
					ipcMain.removeListener(responseChannel, handleResponse);
					resolve({ success: false, error: 'Web contents not available' });
					return;
				}
				mainWindow.webContents.send(
					'remote:createWorktreeSession',
					parentSessionId,
					config,
					responseChannel,
					background === true
				);

				const timeoutId = setTimeout(() => {
					if (resolved) return;
					resolved = true;
					ipcMain.removeListener(responseChannel, handleResponse);
					logger.warn(
						`createWorktreeSession callback timed out for parent ${parentSessionId}`,
						'WebServer'
					);
					resolve({
						success: false,
						error: `Creation of worktree ${config.branchName} is unconfirmed. Check that branch before retrying.`,
					});
				}, AGENT_CREATION_REPLY_MS);
			});
		}
	);

	// Refuse station-owned rows before dispatching ordinary removals to the renderer.
	server.setDeleteSessionCallback(async (sessionId: string) => {
		const session = sessionsStore
			.get<StoredSession[]>('sessions', [])
			.find((row) => row.id === sessionId);
		if (!session) return { success: false, error: 'Agent not found' };
		if (isStationPointer(session.liftedTo)) {
			return { success: false, error: STATION_AGENT_REMOVAL_REFUSAL };
		}
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for deleteSession', 'WebServer');
			return { success: false, error: 'Desktop window unavailable' };
		}

		if (!isWebContentsAvailable(mainWindow)) {
			logger.warn('webContents is not available for deleteSession', 'WebServer');
			return { success: false, error: 'Desktop renderer unavailable' };
		}
		mainWindow.webContents.send('remote:deleteSession', sessionId);
		return { success: true };
	});

	// Set up callback for web server to rename a session
	// Uses IPC request-response pattern
	server.setRenameSessionCallback(async (sessionId: string, newName: string) => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for renameSession', 'WebServer');
			return false;
		}

		return new Promise((resolve) => {
			const responseChannel = `remote:renameSession:response:${randomUUID()}`;
			let resolved = false;

			const handleResponse = (_event: Electron.IpcMainEvent, result: any) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve(result ?? false);
			};

			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				logger.warn('webContents is not available for renameSession', 'WebServer');
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve(false);
				return;
			}
			mainWindow.webContents.send('remote:renameSession', sessionId, newName, responseChannel);

			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn(`renameSession callback timed out for session ${sessionId}`, 'WebServer');
				resolve(false);
			}, 5000);
		});
	});

	// Set up callback for web server to update a session's working directory.
	// Mirrors renameSession's IPC request-response shape but returns a
	// structured result so the renderer can refuse mid-flight updates (e.g.
	// while the agent process is alive) without losing the reason.
	server.setUpdateSessionCwdCallback(async (sessionId: string, newCwd: string) => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for updateSessionCwd', 'WebServer');
			return { success: false, error: 'Desktop window unavailable' };
		}

		return new Promise((resolve) => {
			const responseChannel = `remote:updateSessionCwd:response:${randomUUID()}`;
			let resolved = false;

			const handleResponse = (
				_event: Electron.IpcMainEvent,
				result: { success?: boolean; error?: string } | undefined
			) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve({
					success: Boolean(result?.success),
					error: result?.error,
				});
			};

			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				logger.warn('webContents is not available for updateSessionCwd', 'WebServer');
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve({ success: false, error: 'Desktop renderer unavailable' });
				return;
			}
			mainWindow.webContents.send('remote:updateSessionCwd', sessionId, newCwd, responseChannel);

			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn(`updateSessionCwd callback timed out for session ${sessionId}`, 'WebServer');
				resolve({ success: false, error: 'Renderer did not respond in time' });
			}, 5000);
		});
	});

	// Set up callback for web server to update a session's SSH execution
	// config. Mirrors updateSessionCwd's IPC request-response shape; the
	// renderer merges the partial patch and refuses while the agent process
	// is alive (the spawn target is fixed at launch time).
	server.setUpdateSessionSshCallback(
		async (sessionId: string, sshPatch: Record<string, unknown>) => {
			const mainWindow = getMainWindow();
			if (!mainWindow) {
				logger.warn('mainWindow is null for updateSessionSsh', 'WebServer');
				return { success: false, error: 'Desktop window unavailable' };
			}

			return new Promise((resolve) => {
				const responseChannel = `remote:updateSessionSsh:response:${randomUUID()}`;
				let resolved = false;

				const handleResponse = (
					_event: Electron.IpcMainEvent,
					result: { success?: boolean; error?: string } | undefined
				) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(timeoutId);
					resolve({
						success: Boolean(result?.success),
						error: result?.error,
					});
				};

				ipcMain.once(responseChannel, handleResponse);
				if (!isWebContentsAvailable(mainWindow)) {
					logger.warn('webContents is not available for updateSessionSsh', 'WebServer');
					ipcMain.removeListener(responseChannel, handleResponse);
					resolve({ success: false, error: 'Desktop renderer unavailable' });
					return;
				}
				mainWindow.webContents.send(
					'remote:updateSessionSsh',
					sessionId,
					sshPatch,
					responseChannel
				);

				const timeoutId = setTimeout(() => {
					if (resolved) return;
					resolved = true;
					ipcMain.removeListener(responseChannel, handleResponse);
					logger.warn(`updateSessionSsh callback timed out for session ${sessionId}`, 'WebServer');
					resolve({ success: false, error: 'Renderer did not respond in time' });
				}, 5000);
			});
		}
	);

	// Set up callback for web server to update an agent's editable per-session
	// config (nudge/new-session message, custom path/args/env, model, effort,
	// context window, Claude token source). Same IPC request-response shape as
	// updateSessionSsh; the renderer merges the partial patch and flushes to
	// disk. Applied even while the agent runs (these are spawn-time settings).
	server.setUpdateSessionConfigCallback(
		async (sessionId: string, configPatch: Record<string, unknown>) => {
			const migration =
				typeof configPatch.toolType === 'string' || typeof configPatch.migrationAction === 'string';
			const mainWindow = getMainWindow();
			if (!mainWindow) {
				logger.warn('mainWindow is null for updateSessionConfig', 'WebServer');
				return { success: false, error: 'Desktop window unavailable' };
			}

			return new Promise((resolve) => {
				const responseChannel = `remote:updateSessionConfig:response:${randomUUID()}`;
				let resolved = false;

				const handleResponse = (
					_event: Electron.IpcMainEvent,
					result: TranslationReport | undefined
				) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(timeoutId);
					resolve({
						success: Boolean(result?.success),
						error: result?.error,
						plan: result?.plan,
						result: result?.result,
					});
				};

				ipcMain.once(responseChannel, handleResponse);
				if (!isWebContentsAvailable(mainWindow)) {
					logger.warn('webContents is not available for updateSessionConfig', 'WebServer');
					ipcMain.removeListener(responseChannel, handleResponse);
					resolve({ success: false, error: 'Desktop renderer unavailable' });
					return;
				}
				mainWindow.webContents.send(
					'remote:updateSessionConfig',
					sessionId,
					configPatch,
					responseChannel
				);

				const timeoutId = setTimeout(
					() => {
						if (resolved) return;
						resolved = true;
						ipcMain.removeListener(responseChannel, handleResponse);
						logger.warn(
							`updateSessionConfig callback timed out for session ${sessionId}`,
							'WebServer'
						);
						resolve({
							success: false,
							error: migration
								? 'Provider migration response timed out. The operation may still be running; query --migration status before retrying.'
								: 'Renderer did not respond in time',
						});
						// Leave time for this report to reach the CLI before its migration deadline.
					},
					migration ? 110000 : 5000
				);
			});
		}
	);
}
