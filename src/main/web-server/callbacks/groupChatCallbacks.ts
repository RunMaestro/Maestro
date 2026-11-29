import { randomUUID } from 'crypto';
import { ipcMain } from 'electron';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { logger } from '../../utils/logger';
import { isWebContentsAvailable } from '../../utils/safe-send';
import {
	editQueuedItem,
	steerNewMessage,
	steerQueuedItem,
} from '../../group-chat/group-chat-queue';
import { runDesktopGroupChatWorkflowAction } from '../../group-chat/group-chat-workflow';
import { requestFromRenderer } from './remoteRequest';

export function registerGroupChatCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const { getMainWindow } = deps;

	// Get all group chats - uses IPC request-response pattern
	server.setGetGroupChatsCallback(async () => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for getGroupChats', 'WebServer');
			return [];
		}

		return new Promise((resolve) => {
			const responseChannel = `remote:getGroupChats:response:${randomUUID()}`;
			let resolved = false;

			const handleResponse = (_event: Electron.IpcMainEvent, result: any) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve(result || []);
			};

			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				logger.warn('webContents is not available for getGroupChats', 'WebServer');
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve([]);
				return;
			}
			mainWindow.webContents.send('remote:getGroupChats', responseChannel);

			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn(`getGroupChats callback timed out`, 'WebServer');
				resolve([]);
			}, 10000);
		});
	});

	// Start a group chat - uses IPC request-response pattern
	server.setStartGroupChatCallback(async (topic, participantIds, options) => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for startGroupChat', 'WebServer');
			return null;
		}

		return new Promise((resolve) => {
			const responseChannel = `remote:startGroupChat:response:${randomUUID()}`;
			let resolved = false;

			const handleResponse = (_event: Electron.IpcMainEvent, result: any) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve(result || null);
			};

			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				logger.warn('webContents is not available for startGroupChat', 'WebServer');
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve(null);
				return;
			}
			mainWindow.webContents.send(
				'remote:startGroupChat',
				topic,
				participantIds,
				responseChannel,
				options
			);

			// Longer than the other group chat calls: the renderer creates the chat,
			// spawns its moderator, auto-adds every @mentioned participant, and hands
			// the opening message over before it answers.
			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn(`startGroupChat callback timed out`, 'WebServer');
				resolve(null);
			}, 60000);
		});
	});

	// Get group chat state - uses IPC request-response pattern
	server.setGetGroupChatStateCallback(async (chatId: string) => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for getGroupChatState', 'WebServer');
			return null;
		}

		return new Promise((resolve) => {
			const responseChannel = `remote:getGroupChatState:response:${randomUUID()}`;
			let resolved = false;

			const handleResponse = (_event: Electron.IpcMainEvent, result: any) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve(result || null);
			};

			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				logger.warn('webContents is not available for getGroupChatState', 'WebServer');
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve(null);
				return;
			}
			mainWindow.webContents.send('remote:getGroupChatState', chatId, responseChannel);

			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn(`getGroupChatState callback timed out for chat ${chatId}`, 'WebServer');
				resolve(null);
			}, 10000);
		});
	});

	// Stop group chat - uses IPC request-response pattern
	server.setStopGroupChatCallback(async (chatId: string) => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for stopGroupChat', 'WebServer');
			return false;
		}

		return new Promise((resolve) => {
			const responseChannel = `remote:stopGroupChat:response:${randomUUID()}`;
			let resolved = false;

			const handleResponse = (_event: Electron.IpcMainEvent, result: any) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve(result ?? false);
			};

			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				logger.warn('webContents is not available for stopGroupChat', 'WebServer');
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve(false);
				return;
			}
			mainWindow.webContents.send('remote:stopGroupChat', chatId, responseChannel);

			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn(`stopGroupChat callback timed out for chat ${chatId}`, 'WebServer');
				resolve(false);
			}, 10000);
		});
	});

	// Archive or restore a group chat - uses IPC request-response pattern, so
	// the renderer's store (the Left Bar list) changes with the file on disk.
	server.setArchiveGroupChatCallback(async (chatId: string, archived: boolean) => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for archiveGroupChat', 'WebServer');
			return false;
		}

		return new Promise((resolve) => {
			const responseChannel = `remote:archiveGroupChat:response:${randomUUID()}`;
			let resolved = false;

			const handleResponse = (_event: Electron.IpcMainEvent, result: any) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve(result ?? false);
			};

			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				logger.warn('webContents is not available for archiveGroupChat', 'WebServer');
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve(false);
				return;
			}
			mainWindow.webContents.send('remote:archiveGroupChat', chatId, archived, responseChannel);

			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn(`archiveGroupChat callback timed out for chat ${chatId}`, 'WebServer');
				resolve(false);
			}, 10000);
		});
	});

	// Set or clear a chat's unread dot. The flag lives only in the renderer's
	// group chat store (per-boot, like tab unread), so main just relays.
	server.setSetGroupChatUnreadCallback(async (chatId: string, unread: boolean) => {
		const mainWindow = getMainWindow();
		if (!mainWindow || !isWebContentsAvailable(mainWindow)) {
			logger.warn('mainWindow is not available for setGroupChatUnread', 'WebServer');
			return false;
		}
		return requestFromRenderer<boolean>(mainWindow, 'remote:setGroupChatUnread', {
			fallback: false,
			parse: (raw) => raw === true,
			timeoutMs: 10000,
			args: [chatId, unread],
		});
	});

	// Send message to group chat - uses IPC request-response pattern
	server.setSendGroupChatMessageCallback(async (chatId: string, message: string) => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for sendGroupChatMessage', 'WebServer');
			return false;
		}

		return new Promise((resolve) => {
			const responseChannel = `remote:sendGroupChatMessage:response:${randomUUID()}`;
			let resolved = false;

			const handleResponse = (_event: Electron.IpcMainEvent, result: any) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve(result ?? false);
			};

			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				logger.warn('webContents is not available for sendGroupChatMessage', 'WebServer');
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve(false);
				return;
			}
			mainWindow.webContents.send('remote:sendGroupChatMessage', chatId, message, responseChannel);

			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn(`sendGroupChatMessage callback timed out for chat ${chatId}`, 'WebServer');
				resolve(false);
			}, 10000);
		});
	});

	// Steer into a running round. Answered by MAIN directly, unlike the relays
	// above: the queue and the running turns both live here, so the CLI reaches
	// the same function the Steer button does.
	server.setSteerGroupChatCallback(async (chatId, request) =>
		request.itemId
			? steerQueuedItem(chatId, request.itemId)
			: steerNewMessage(chatId, request.message ?? '', request.readOnly)
	);

	// Edit a queued message's text. Answered by MAIN directly, like steering: the
	// queue lives here, so the CLI reaches the function the pencil on a card does.
	server.setEditGroupChatQueuedItemCallback(async (chatId, itemId, text) => {
		const { outcome } = await editQueuedItem(chatId, itemId, { text });
		return { outcome };
	});

	// A chat's staged workflow run. Answered by MAIN directly, as steering is: the
	// engine holds the run, so the CLI reaches the function the Stage Strip calls.
	server.setGroupChatWorkflowCallback(runDesktopGroupChatWorkflowAction);
}
