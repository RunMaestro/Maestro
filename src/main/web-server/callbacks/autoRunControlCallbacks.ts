import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createRendererBridge } from './remoteRequest';
import type { AutoRunRemoteResult } from '../../../shared/autoRunRemote';
import {
	normalizeSteeringCommandResult,
	type SteeringCommandRequest,
	type SteeringCommandResult,
} from '../../../shared/autoRunSteeringCommands';

export function registerAutoRunControlCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow' | 'getWindowForSession'>
): void {
	const { getMainWindow, getWindowForSession } = deps;
	const mainBridge = createRendererBridge(getMainWindow);
	const sessionBridge = (sessionId: string) =>
		createRendererBridge(() => getWindowForSession?.(sessionId) ?? getMainWindow());

	const unavailable: AutoRunRemoteResult = {
		success: false,
		error: 'Host Auto Run owner did not acknowledge the command. Check host state before retrying.',
	};

	server.setStartAutoRunCallback((sessionId, config, folderPath) => {
		const targetSessionId =
			config.worktreeTarget?.mode === 'existing-open'
				? (config.worktreeTarget.sessionId ?? sessionId)
				: sessionId;
		return sessionBridge(targetSessionId).request<AutoRunRemoteResult>(
			'startAutoRun',
			'remote:startAutoRun',
			{
				args: [sessionId, config, folderPath],
				fallback: unavailable,
				timeoutMs: 60000,
			}
		);
	});

	server.setControlAutoRunCallback((sessionId, control) =>
		sessionBridge(sessionId).request<AutoRunRemoteResult>(
			'controlAutoRun',
			'remote:controlAutoRun',
			{
				args: [sessionId, control],
				fallback: unavailable,
				timeoutMs: 10000,
			}
		)
	);

	// Fire-and-forget stop (like interrupt)
	server.setStopAutoRunCallback(async (sessionId: string) =>
		mainBridge.send('stopAutoRun', 'remote:stopAutoRun', sessionId)
	);

	// Reset all `[x]` checkboxes back to `[ ]` for an Auto Run document.
	server.setResetAutoRunDocTasksCallback((sessionId, filename) =>
		mainBridge.request<boolean>('resetAutoRunDocTasks', 'remote:resetAutoRunDocTasks', {
			args: [sessionId, filename],
			fallback: false,
		})
	);

	// Resume / skip / abort an Auto Run that has been paused due to an agent error.
	server.setResumeAutoRunErrorCallback((sessionId) =>
		mainBridge.request<boolean>('resumeAutoRunError', 'remote:resumeAutoRunError', {
			args: [sessionId],
			fallback: false,
		})
	);

	server.setSkipAutoRunDocumentCallback((sessionId) =>
		mainBridge.request<boolean>('skipAutoRunDocument', 'remote:skipAutoRunDocument', {
			args: [sessionId],
			fallback: false,
		})
	);

	server.setAbortAutoRunErrorCallback((sessionId) =>
		mainBridge.request<boolean>('abortAutoRunError', 'remote:abortAutoRunError', {
			args: [sessionId],
			fallback: false,
		})
	);

	// Steering verbs go to the window that owns the agent, because the notes
	// live in that renderer's state and its run loop reads them.
	server.setAutoRunSteeringCommandCallback((request: SteeringCommandRequest) =>
		sessionBridge(request.sessionId).request<SteeringCommandResult>(
			'autoRunSteeringCommand',
			'remote:autoRunSteeringCommand',
			{
				args: [request],
				fallback: { success: false, error: 'Maestro did not answer the steering request' },
				unavailableFallback: { success: false, error: 'Maestro window is not available' },
				parse: normalizeSteeringCommandResult,
				timeoutMs: 3000,
			}
		)
	);
}
