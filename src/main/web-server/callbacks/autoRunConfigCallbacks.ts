import type { WebServer } from '../WebServer';
import type { AutoRunDocument } from '../types';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createRendererBridge } from './remoteRequest';

export function registerAutoRunConfigCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	server.setRefreshAutoRunDocsCallback(async (sessionId: string, background?: boolean) =>
		bridge.send('refreshAutoRunDocs', 'remote:refreshAutoRunDocs', sessionId, background)
	);

	server.setConfigureAutoRunCallback((sessionId, config) =>
		bridge.request<{ success: boolean; playbookId?: string; error?: string }>(
			'configureAutoRun',
			'remote:configureAutoRun',
			{
				args: [sessionId, config],
				fallback: { success: false, error: 'No response' },
				unavailableFallback: { success: false, error: 'Main window not available' },
				webContentsUnavailableFallback: { success: false, error: 'Web contents not available' },
				timeoutFallback: { success: false, error: 'Timeout' },
				parse: (r) =>
					(r || { success: false, error: 'No response' }) as {
						success: boolean;
						playbookId?: string;
						error?: string;
					},
				timeoutLogDetail: `for session ${sessionId}`,
			}
		)
	);

	// Goal-Driven Auto Run launched from the CLI (`goal-run --visible`). The
	// renderer only replies once the run has actually reached a running state, so
	// the timeout is generous: startGoalRun loads the `autorun-goal` prompt and
	// reads git status before dispatching START_BATCH.
	server.setLaunchGoalRunCallback((sessionId, config) =>
		bridge.request<{ success: boolean; tabId?: string; code?: string; error?: string }>(
			'launchGoalRun',
			'remote:launchGoalRun',
			{
				args: [sessionId, config],
				fallback: {
					success: false,
					code: 'LAUNCH_TIMEOUT',
					error: 'Timed out waiting for the desktop app',
				},
				timeoutMs: 20000,
			}
		)
	);

	// Update the Auto Run folder on a session: renderer-side
	// `handleAutoRunFolderSelected` reloads docs and persists the choice through
	// normal session storage.
	server.setSessionAutoRunFolderCallback((sessionId: string, folderPath: string) =>
		bridge.request<{ success: boolean; error?: string }>(
			'setSessionAutoRunFolder',
			'remote:setAutoRunFolder',
			{
				args: [sessionId, folderPath],
				fallback: { success: false, error: 'No response' },
				unavailableFallback: { success: false, error: 'Main window not available' },
				webContentsUnavailableFallback: { success: false, error: 'Web contents not available' },
				timeoutFallback: { success: false, error: 'Timeout' },
				parse: (r) =>
					(r || { success: false, error: 'No response' }) as { success: boolean; error?: string },
				timeoutLogDetail: `for session ${sessionId}`,
			}
		)
	);

	server.setGetAutoRunDocsCallback((sessionId: string) =>
		bridge.request<AutoRunDocument[]>('getAutoRunDocs', 'remote:getAutoRunDocs', {
			args: [sessionId],
			fallback: [],
			parse: (r) => (r || []) as AutoRunDocument[],
			timeoutLogDetail: `for session ${sessionId}`,
		})
	);

	server.setGetAutoRunDocContentCallback((sessionId: string, filename: string) =>
		bridge.request<string>('getAutoRunDocContent', 'remote:getAutoRunDocContent', {
			args: [sessionId, filename],
			fallback: '',
			parse: (r) => (r ?? '') as string,
			timeoutLogDetail: `for session ${sessionId}`,
		})
	);

	server.setSaveAutoRunDocCallback((sessionId: string, filename: string, content: string) =>
		bridge.request<boolean>('saveAutoRunDoc', 'remote:saveAutoRunDoc', {
			args: [sessionId, filename, content],
			fallback: false,
			parse: (r) => (r ?? false) as boolean,
			timeoutLogDetail: `for session ${sessionId}`,
		})
	);
}
