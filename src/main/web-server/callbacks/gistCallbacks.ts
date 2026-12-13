import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import type { CreateGistResult } from '../../../shared/gitUtils';
import { createBridgeCallbacks, createRendererBridge } from './remoteRequest';

export function registerGistCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	// Create gist - the renderer holds the AI-tab transcripts in memory, so we
	// forward to it and let it build the payload + call `git:createGist`.
	server.registerCallbacks(
		createBridgeCallbacks(bridge, {
			createGist: {
				mapArgs: (sessionId, description, isPublic, agentSessionId, allowSecrets) => [
					sessionId,
					description,
					isPublic,
					agentSessionId,
					allowSecrets === true,
				],
				fallback: { success: false, error: 'Empty response' },
				unavailableFallback: { success: false, error: 'Desktop app window is not available' },
				webContentsUnavailableFallback: {
					success: false,
					error: 'Desktop webContents not available',
				},
				timeoutFallback: { success: false, error: 'Timed out waiting for gist creation' },
				parse: (r) => (r ?? { success: false, error: 'Empty response' }) as CreateGistResult,
				timeoutMs: 60000,
				timeoutLogDetail: (sessionId) => `for session ${sessionId}`,
			},
		})
	);
}
