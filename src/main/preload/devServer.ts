/**
 * Preload API for automatic dev server setup and tunnel proxying.
 *
 * Exposes `window.maestro.devServer.*` to both the Electron desktop renderer
 * and the web-desktop browser bundle.
 */

import { ipcRenderer } from 'electron';
import type {
	DetectedDevCommand,
	DevServerEntry,
	ExposeDevServerRequest,
	ExposeDevServerResult,
	ResolveDevServerUrlResult,
	StartDevServerRequest,
	StartDevServerResult,
} from '../../shared/devServer';

export function createDevServerApi() {
	return {
		list: (sessionId?: string): Promise<DevServerEntry[]> =>
			ipcRenderer.invoke('devServer:list', sessionId),

		detect: (cwd: string): Promise<DetectedDevCommand | null> =>
			ipcRenderer.invoke('devServer:detect', cwd),

		start: (request: StartDevServerRequest): Promise<StartDevServerResult> =>
			ipcRenderer.invoke('devServer:start', request),

		expose: (request: ExposeDevServerRequest): Promise<ExposeDevServerResult> =>
			ipcRenderer.invoke('devServer:expose', request),

		stop: (idOrPort: string): Promise<{ success: boolean; error?: string }> =>
			ipcRenderer.invoke('devServer:stop', idOrPort),

		stopAll: (): Promise<{ success: boolean }> => ipcRenderer.invoke('devServer:stopAll'),

		resolveUrl: (
			rawUrl: string,
			meta?: { sessionId?: string; sessionName?: string; cwd?: string }
		): Promise<ResolveDevServerUrlResult> =>
			ipcRenderer.invoke('devServer:resolveUrl', rawUrl, meta),

		getLogs: (idOrPort: string, tail?: number): Promise<string[] | null> =>
			ipcRenderer.invoke('devServer:getLogs', idOrPort, tail),

		onChanged: (handler: (servers: DevServerEntry[]) => void): (() => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, servers: DevServerEntry[]) =>
				handler(servers);
			ipcRenderer.on('devServer:changed', wrapped);
			return () => {
				ipcRenderer.removeListener('devServer:changed', wrapped);
			};
		},
	};
}

export type DevServerApi = ReturnType<typeof createDevServerApi>;
