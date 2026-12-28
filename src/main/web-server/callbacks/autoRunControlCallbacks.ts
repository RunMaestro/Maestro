import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createBridgeCallbacks, createRendererBridge } from './remoteRequest';
import type { AutoRunRemoteResult } from '../../../shared/autoRunRemote';
import type { WizardRemoteResult } from '../../../shared/wizardRemote';
import {
	normalizeSteeringCommandResult,
	type SteeringCommandRequest,
	type SteeringCommandResult,
} from '../../../shared/autoRunSteeringCommands';
import {
	normalizeProgrammeCommandResult,
	type ProgrammeCommandRequest,
	type ProgrammeCommandResult,
} from '../../../shared/autoRunProgrammeCommands';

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

	server.registerCallbacks({
		...createBridgeCallbacks(mainBridge, {
			stopAutoRun: { send: true },
			resetAutoRunDocTasks: { fallback: false },
			resumeAutoRunError: { fallback: false },
			skipAutoRunDocument: { fallback: false },
			abortAutoRunError: { fallback: false },
		}),

		startAutoRun: (sessionId, config, folderPath) => {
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
		},

		controlAutoRun: (sessionId, control) =>
			sessionBridge(sessionId).request<AutoRunRemoteResult>(
				'controlAutoRun',
				'remote:controlAutoRun',
				{
					args: [sessionId, control],
					fallback: unavailable,
					timeoutMs: 10000,
				}
			),

		// An inline wizard writes Auto Run documents, and runs in the window that owns its agent.
		controlWizard: (sessionId, tabId, action) =>
			sessionBridge(sessionId).request<WizardRemoteResult>(
				'controlWizard',
				'remote:controlWizard',
				{
					args: [sessionId, tabId, action],
					fallback: {
						success: false,
						error:
							'The desktop did not confirm the wizard action. Check the wizard before retrying.',
					},
					timeoutMs: 10000,
				}
			),

		// Steering verbs go to the window that owns the agent, because the notes
		// live in that renderer's state and its run loop reads them.
		autoRunSteeringCommand: (request: SteeringCommandRequest) =>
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
			),

		// The programme image is drawn on a canvas, which only a renderer has.
		// Loading the art and the fonts can take a moment on a cold window. The
		// review queue is renderer state as well: a request that names an agent
		// goes to that agent's window, the rest to the main window.
		autoRunProgrammeCommand: (request: ProgrammeCommandRequest) =>
			(request.sessionId
				? sessionBridge(request.sessionId)
				: mainBridge
			).request<ProgrammeCommandResult>(
				'autoRunProgrammeCommand',
				'remote:autoRunProgrammeCommand',
				{
					args: [request],
					fallback: { success: false, error: 'Maestro did not answer the programme request' },
					unavailableFallback: { success: false, error: 'Maestro window is not available' },
					parse: (raw) => normalizeProgrammeCommandResult(raw, request.action),
					timeoutMs: request.action === 'render' ? 20000 : 5000,
				}
			),
	});
}
