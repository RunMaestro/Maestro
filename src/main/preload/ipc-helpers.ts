/**
 * Shared IPC subscription helper for preload modules.
 *
 * Wraps the standard `ipcRenderer.on` / `ipcRenderer.removeListener` lifecycle
 * so preload factories do not repeat handler boilerplate per event channel.
 */

import { ipcRenderer, type IpcRendererEvent } from 'electron';

export function subscribeIpc<T extends unknown[]>(
	channel: string,
	callback: (...args: T) => void
): () => void {
	const handler = (_event: IpcRendererEvent, ...args: T) => callback(...args);
	ipcRenderer.on(channel, handler);
	return () => {
		ipcRenderer.removeListener(channel, handler);
	};
}
