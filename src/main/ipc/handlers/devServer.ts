/**
 * Dev Server IPC Handlers
 *
 * Exposes `devServer:*` channels to desktop and web-desktop renderers, and
 * pushes live state changes over `devServer:changed` via `safeSend`.
 */

import { ipcMain } from 'electron';
import { logger } from '../../utils/logger';
import type { SafeSendFn } from '../../utils/safe-send';
import { devServerManager } from '../../dev-server';
import {
	getLiveModeDependencies,
	isLiveModeOn,
	startLiveServer,
	startTunnel,
} from '../../web-server/live-mode';
import { tunnelManager } from '../../tunnel-manager';
import type { ExposeDevServerRequest, StartDevServerRequest } from '../../../shared/devServer';

const LOG_CONTEXT = 'DevServerHandlers';

export interface DevServerHandlerDependencies {
	safeSend: SafeSendFn;
}

function isBridgeOriginatedInvoke(event: unknown): boolean {
	return (event as { type?: unknown } | null)?.type === 'bridge';
}

async function ensureLiveAndTunnelForDesktop(): Promise<{ ok: boolean; error?: string }> {
	const liveDeps = getLiveModeDependencies();
	if (!liveDeps) {
		return { ok: false, error: 'Live mode is not initialized yet' };
	}

	if (!isLiveModeOn(liveDeps.getWebServer())) {
		const liveRes = await startLiveServer(liveDeps);
		if (!liveRes.success) {
			return { ok: false, error: liveRes.error ?? 'Failed to start Live Mode web server' };
		}
	}

	const webServer = liveDeps.getWebServer();
	if (!tunnelManager.getStatus().isRunning) {
		const tunnelRes = await startTunnel(webServer, tunnelManager, liveDeps.machineLocalStore);
		if (!tunnelRes.success) {
			return { ok: false, error: tunnelRes.error ?? 'Failed to start Cloudflare tunnel' };
		}
	}

	return { ok: true };
}

let unsubscribeDevServerChanges: (() => void) | null = null;

export function registerDevServerHandlers(deps: DevServerHandlerDependencies): void {
	const { safeSend } = deps;

	// Subscribe once so every desktop window and web-desktop browser stays live-synced.
	unsubscribeDevServerChanges?.();
	unsubscribeDevServerChanges = devServerManager.onChange((servers) => {
		safeSend('devServer:changed', servers);
	});

	ipcMain.handle('devServer:list', async (_event, sessionId?: string) => {
		return devServerManager.list(sessionId);
	});

	ipcMain.handle('devServer:detect', async (_event, cwd: string) => {
		return devServerManager.detect(cwd);
	});

	ipcMain.handle('devServer:start', async (event, request: StartDevServerRequest) => {
		if (request.ensureTunnel) {
			if (isBridgeOriginatedInvoke(event)) {
				logger.warn('Refused ensureTunnel from web-desktop bridge', LOG_CONTEXT);
				return {
					success: false,
					error:
						'Starting the public Cloudflare tunnel must be triggered from the desktop app or maestro-cli',
				};
			}
			const tunnelCheck = await ensureLiveAndTunnelForDesktop();
			if (!tunnelCheck.ok) {
				return { success: false, error: tunnelCheck.error };
			}
		}
		return devServerManager.start(request);
	});

	ipcMain.handle('devServer:expose', async (event, request: ExposeDevServerRequest) => {
		if (request.ensureTunnel) {
			if (isBridgeOriginatedInvoke(event)) {
				logger.warn('Refused ensureTunnel from web-desktop bridge', LOG_CONTEXT);
				return {
					success: false,
					error:
						'Starting the public Cloudflare tunnel must be triggered from the desktop app or maestro-cli',
				};
			}
			const tunnelCheck = await ensureLiveAndTunnelForDesktop();
			if (!tunnelCheck.ok) {
				return { success: false, error: tunnelCheck.error };
			}
		}
		return devServerManager.exposePort(request);
	});

	ipcMain.handle('devServer:stop', async (_event, idOrPort: string) => {
		return devServerManager.stop(idOrPort);
	});

	ipcMain.handle('devServer:stopAll', async () => {
		await devServerManager.stopAll();
		return { success: true };
	});

	ipcMain.handle(
		'devServer:resolveUrl',
		async (_event, rawUrl: string, meta?: { sessionId?: string; sessionName?: string }) => {
			return devServerManager.resolveLoopbackUrl(rawUrl, meta);
		}
	);

	ipcMain.handle('devServer:getLogs', async (_event, idOrPort: string, tail?: number) => {
		return devServerManager.getLogs(idOrPort, tail);
	});
}
