import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createRendererBridge } from './remoteRequest';

export function registerGistCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	// Create gist - the renderer holds the AI-tab transcripts in memory, so we
	// forward to it and let it build the payload + call `git:createGist`.
	server.setCreateGistCallback(
		(sessionId: string, description: string, isPublic: boolean, agentSessionId?: string) =>
			bridge.request<{ success: boolean; gistUrl?: string; error?: string }>(
				'createGist',
				'remote:createGist',
				{
					args: [sessionId, description, isPublic, agentSessionId],
					fallback: { success: false, error: 'Empty response' },
					unavailableFallback: { success: false, error: 'Desktop app window is not available' },
					webContentsUnavailableFallback: {
						success: false,
						error: 'Desktop webContents not available',
					},
					timeoutFallback: { success: false, error: 'Timed out waiting for gist creation' },
					parse: (r) =>
						(r ?? { success: false, error: 'Empty response' }) as {
							success: boolean;
							gistUrl?: string;
							error?: string;
						},
					timeoutMs: 60000,
					timeoutLogDetail: `for session ${sessionId}`,
				}
			)
	);
}
