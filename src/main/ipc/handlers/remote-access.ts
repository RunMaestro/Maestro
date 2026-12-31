/**
 * Remote Desktop Access controls for the desktop modal.
 *
 * These approve devices that can then drive this computer, so only the person
 * at a desktop window may use them. Every handler proves its sender, and every
 * channel is also kept off the web bridge.
 */

import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
	REMOTE_ACCESS_ACTION_CHANNEL,
	REMOTE_ACCESS_CLOSE_CHANNEL,
	REMOTE_ACCESS_DESKTOP_ONLY_CHANNELS,
	REMOTE_ACCESS_OPEN_CHANNEL,
	type RemoteAccessAction,
	type RemoteAccessPayload,
} from '../../../shared/remoteDesktopAccess';
import type { WebServer } from '../../web-server';
import { markDesktopOnlyChannel } from '../desktop-only-channels';
import { desktopWindowOf } from '../desktop-sender';

function requireDesktopWindow(event: IpcMainInvokeEvent): BrowserWindow {
	const window = desktopWindowOf(event);
	if (!window) throw new Error('Remote Desktop Access is available only in the desktop app.');
	return window;
}

export function registerRemoteAccessHandlers(getWebServer: () => WebServer | null): void {
	for (const channel of REMOTE_ACCESS_DESKTOP_ONLY_CHANNELS) markDesktopOnlyChannel(channel);

	const requireServer = (): WebServer => {
		const server = getWebServer();
		if (!server?.isActive()) throw new Error("Maestro's server is not running.");
		return server;
	};

	ipcMain.handle(REMOTE_ACCESS_OPEN_CHANNEL, async (event) => {
		const window = requireDesktopWindow(event);
		return requireServer().openRemoteAccess(window);
	});
	ipcMain.handle(
		REMOTE_ACCESS_ACTION_CHANNEL,
		async (event, action: RemoteAccessAction, payload?: RemoteAccessPayload) => {
			const window = requireDesktopWindow(event);
			return requireServer().remoteAccessAction(window, action, payload);
		}
	);
	ipcMain.handle(REMOTE_ACCESS_CLOSE_CHANNEL, async (event) => {
		getWebServer()?.closeRemoteAccess(requireDesktopWindow(event));
	});
}
