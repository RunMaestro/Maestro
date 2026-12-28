import type { BrowserWindow } from 'electron';
import type { WebServer } from '../WebServer';
import type { AutoRunDocument, ConfigureAutoRunCallback } from '../types';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createBridgeCallbacks, createRendererBridge } from './remoteRequest';

const NO_RESPONSE_FALLBACKS = {
	fallback: { success: false, error: 'No response' },
	unavailableFallback: { success: false, error: 'Main window not available' },
	webContentsUnavailableFallback: { success: false, error: 'Web contents not available' },
	timeoutFallback: { success: false, error: 'Timeout' },
};

export function registerAutoRunConfigCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	server.registerCallbacks({
		configureAutoRun: createConfigureAutoRunBridge(deps.getMainWindow),
	});
	server.registerCallbacks(
		createBridgeCallbacks(bridge, {
			refreshAutoRunDocs: {
				send: true,
				mapArgs: (sessionId, background) => [sessionId, background],
			},
			// Goal-Driven Auto Run launched from the CLI (`goal-run --visible`). The
			// renderer only replies once the run has actually reached a running state, so
			// the timeout is generous: startGoalRun loads the `autorun-goal` prompt and
			// reads git status before dispatching START_BATCH.
			launchGoalRun: {
				fallback: {
					success: false,
					code: 'LAUNCH_TIMEOUT',
					error: 'Timed out waiting for the desktop app',
				},
				timeoutMs: 20000,
			},
			// Update the Auto Run folder on a session: renderer-side
			// `handleAutoRunFolderSelected` reloads docs and persists the choice through
			// normal session storage.
			setSessionAutoRunFolder: {
				channel: 'remote:setAutoRunFolder',
				...NO_RESPONSE_FALLBACKS,
				parse: (r) =>
					(r || { success: false, error: 'No response' }) as { success: boolean; error?: string },
				timeoutLogDetail: (sessionId) => `for session ${sessionId}`,
			},
			getAutoRunDocs: {
				fallback: [],
				parse: (r) => (r || []) as AutoRunDocument[],
				timeoutLogDetail: (sessionId) => `for session ${sessionId}`,
			},
			getAutoRunDocContent: {
				fallback: '',
				parse: (r) => (r ?? '') as string,
				timeoutLogDetail: (sessionId) => `for session ${sessionId}`,
			},
			saveAutoRunDoc: {
				fallback: false,
				parse: (r) => (r ?? false) as boolean,
				timeoutLogDetail: (sessionId) => `for session ${sessionId}`,
			},
		})
	);
}

/**
 * Hand a `configure_auto_run` request to the renderer and wait for its reply.
 * Shared by the CLI's WebSocket path and the main-process Auto Run launch queue
 * (`autorun-launch-queue.ts`), which replays a queued run through the same
 * renderer entry point a direct `auto-run --launch` uses.
 */
export function createConfigureAutoRunBridge(
	getMainWindow: () => BrowserWindow | null
): ConfigureAutoRunCallback {
	return createBridgeCallbacks(createRendererBridge(getMainWindow), {
		configureAutoRun: {
			...NO_RESPONSE_FALLBACKS,
			parse: (r) =>
				(r || { success: false, error: 'No response' }) as {
					success: boolean;
					playbookId?: string;
					error?: string;
				},
			timeoutLogDetail: (sessionId) => `for session ${sessionId}`,
		},
	}).configureAutoRun as ConfigureAutoRunCallback;
}
