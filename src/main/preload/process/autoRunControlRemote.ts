import { ipcRenderer } from 'electron';
import { subscribeIpc, subscribeIpcWithFallback } from '../ipc-helpers';
import type { AutoRunBroadcastState } from '../../../shared/autoRunBroadcast';
import type { BatchRunConfig } from '../../../shared/types';
import type { AutoRunRemoteControl, AutoRunRemoteResult } from '../../../shared/autoRunRemote';
import type { WizardRemoteAction } from '../../../shared/wizardRemote';
import type {
	SteeringCommandRequest,
	SteeringCommandResult,
} from '../../../shared/autoRunSteeringCommands';
import type {
	ProgrammeCommandRequest,
	ProgrammeCommandResult,
} from '../../../shared/autoRunProgrammeCommands';

export function createAutoRunControlRemoteApi() {
	return {
		onRemoteStartAutoRun: (
			callback: (
				sessionId: string,
				config: BatchRunConfig,
				folderPath: string,
				responseChannel: string
			) => void
		): (() => void) => subscribeIpc('remote:startAutoRun', callback),
		onRemoteControlAutoRun: (
			callback: (sessionId: string, control: AutoRunRemoteControl, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:controlAutoRun', callback),
		/** Answered through `sendRemoteAutoRunResponse`, which carries the same result. */
		onRemoteControlWizard: (
			callback: (
				sessionId: string,
				tabId: string,
				action: WizardRemoteAction,
				responseChannel: string
			) => void
		): (() => void) => subscribeIpc('remote:controlWizard', callback),
		sendRemoteAutoRunResponse: (responseChannel: string, result: AutoRunRemoteResult): void => {
			if (
				/^remote:(startAutoRun|controlAutoRun|controlWizard):response:[a-f0-9-]+$/i.test(
					responseChannel
				)
			) {
				ipcRenderer.send(responseChannel, result);
			}
		},
		/** Host Auto Run broadcasts mapped by the web-desktop bridge. */
		onRemoteAutoRunStateMirror: (
			callback: (sessionId: string, state: AutoRunBroadcastState | null) => void
		): (() => void) => subscribeIpc('remote:autoRunStateMirror', callback),

		/** Subscribe to remote stop auto-run from web interface (fire-and-forget) */
		onRemoteStopAutoRun: (callback: (sessionId: string) => void): (() => void) =>
			subscribeIpc('remote:stopAutoRun', callback),

		/**
		 * Subscribe to remote reset auto-run document tasks
		 * (request-response - renderer reads/writes the document via existing autorun IPC).
		 *
		 * On failure we ack the channel with a fallback (so the web client doesn't hang)
		 * and then rethrow so the unhandled rejection reaches Sentry via the global handler.
		 */
		onRemoteResetAutoRunDocTasks: (
			callback: (sessionId: string, filename: string, responseChannel: string) => void
		): (() => void) => subscribeIpcWithFallback('remote:resetAutoRunDocTasks', false, callback),

		sendRemoteResetAutoRunDocTasksResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},

		/**
		 * Subscribe to remote auto-run error-recovery actions (resume / skip-document / abort).
		 * Each action mirrors the desktop AutoRunErrorBanner buttons.
		 */
		onRemoteResumeAutoRunError: (
			callback: (sessionId: string, responseChannel: string) => void
		): (() => void) => subscribeIpcWithFallback('remote:resumeAutoRunError', false, callback),

		sendRemoteResumeAutoRunErrorResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},

		onRemoteSkipAutoRunDocument: (
			callback: (sessionId: string, responseChannel: string) => void
		): (() => void) => subscribeIpcWithFallback('remote:skipAutoRunDocument', false, callback),

		sendRemoteSkipAutoRunDocumentResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},

		onRemoteAbortAutoRunError: (
			callback: (sessionId: string, responseChannel: string) => void
		): (() => void) => subscribeIpcWithFallback('remote:abortAutoRunError', false, callback),

		sendRemoteAbortAutoRunErrorResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},

		/**
		 * Subscribe to a remote Auto Run steering verb (`maestro-cli steer-auto-run`).
		 *
		 * A round trip rather than a fire-and-forget send: every verb answers the
		 * caller with the note it parked or took back, or with the run's notes
		 * and replies, so the response channel is part of the contract.
		 */
		onRemoteAutoRunSteeringCommand: (
			callback: (request: SteeringCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:autoRunSteeringCommand', callback),

		sendRemoteAutoRunSteeringCommandResponse: (
			responseChannel: string,
			result: SteeringCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** `maestro-cli autorun programme --output`: draw a run's programme as a PNG. */
		onRemoteAutoRunProgrammeCommand: (
			callback: (request: ProgrammeCommandRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:autoRunProgrammeCommand', callback),

		sendRemoteAutoRunProgrammeCommandResponse: (
			responseChannel: string,
			result: ProgrammeCommandResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},
	};
}
