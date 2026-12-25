/**
 * Preload API for debug and document graph operations
 *
 * Provides the window.maestro.debug and window.maestro.documentGraph namespaces for:
 * - Debug package generation
 * - Document graph file watching
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import {
	AUTO_RUN_SNAPSHOT_REQUEST_CHANNEL,
	type AutoRunSnapshotReply,
	type DebugPackageOptions,
} from '../../shared/debugPackage';
import type {
	ProfilingAutoStopReason,
	ProfilingHandoffResult,
	ProfilingSendTarget,
	ProfilingStartOptions,
} from '../../shared/profilingOptions';

import type { AppStatsSnapshot } from '../../shared/appStats';
import type { VoiceSelfTestReport } from '../acappella/voice-self-test';

// Re-exported rather than re-declared: rc moved the canonical definition to
// `shared/debugPackage`, and a second local copy of the same shape is exactly
// how the two drift apart.
export type { DebugPackageOptions };

/**
 * The voice self-test response.
 *
 * `success` is the IPC envelope (did the handler run), `report.passed` is the
 * diagnosis (did the runtimes work). They are different questions and a caller
 * has to be able to tell "the self-test could not run" from "the self-test says
 * ONNX is broken".
 */
export interface VoiceSelfTestResponse {
	success: boolean;
	report?: VoiceSelfTestReport;
	error?: string;
}

/**
 * Document graph file change event
 */
export interface DocumentGraphChange {
	filePath: string;
	eventType: 'add' | 'change' | 'unlink';
}

/**
 * What debug:getAppStats answers: the snapshot inside the IPC envelope, or the
 * reason it could not be built. The shape lives in `shared/appStats` so the
 * modal and `maestro-cli app-stats` read one definition.
 */
export type AppStatsResponse =
	| ({ success: true } & AppStatsSnapshot)
	| { success: false; error: string };

/**
 * Live performance-profiling status (debug:getProfilingStatus / startProfiling).
 */
export interface ProfilingStatusResponse {
	success: boolean;
	active: boolean;
	startedAt: number;
	elapsedMs: number;
	categories: string[];
	/**
	 * Trace-buffer usage, 0-1. This - not elapsed time - is what limits a
	 * recording: Chromium drops events once the buffer fills, so the UI shows
	 * this so a capture's remaining headroom is visible rather than guessed at.
	 */
	bufferPercent: number;
	peakBufferPercent: number;
	bufferSizeKb: number;
	/** True once the watchdog or the time cap has asked for the recording to end. */
	autoStopRequested: boolean;
	/** Which of the two asked; null until one does. */
	autoStopReason?: ProfilingAutoStopReason | null;
	/** Time cap chosen at start, in ms; null runs until the buffer fills. */
	maxDurationMs?: number | null;
	/** Ms left before the cap ends the recording; null with no cap. */
	remainingMs?: number | null;
	/** Agent that receives the saved bundle; null when none was chosen. */
	sendTo?: ProfilingSendTarget | null;
	/** Why no new capture can start until the app restarts; null when one can. */
	unavailableReason?: string | null;
	error?: string;
}

/**
 * Emitted when the buffer watchdog or the time cap ends a recording
 * (debug:profilingAutoStopped). The renderer responds by running the ordinary
 * stop-and-save flow in the background.
 */
export interface ProfilingAutoStoppedEvent extends Omit<ProfilingStatusResponse, 'success'> {
	reason: ProfilingAutoStopReason;
}

/**
 * Result of stopping a recording and saving the bundle (debug:stopProfiling).
 */
export interface StopProfilingResponse {
	success: boolean;
	path: string | null;
	cancelled: boolean;
	bundleSizeBytes: number;
	traceSizeBytes: number;
	durationMs: number;
	/** Highest trace-buffer usage the recording reached, 0-1. */
	peakBufferPercent?: number;
	/** The buffer watchdog or the time cap ended the recording rather than the user. */
	autoStopped?: boolean;
	/** Which one ended it; null for a stop the user asked for. */
	autoStopReason?: ProfilingAutoStopReason | null;
	/** Usage hit the stop threshold; the trace may be missing events. */
	bufferExhausted?: boolean;
	/** What became of handing the bundle to the agent chosen at start; null when none was. */
	handoff?: ProfilingHandoffResult | null;
	error?: string;
}

/**
 * Result of stopping a recording and writing the bundle to a temp file without
 * a save dialog (debug:stopProfilingToFile). The path is a temp .zip the caller
 * must either submit with feedback or drop via debug:discardTrace.
 */
export interface StopProfilingToFileResponse {
	success: boolean;
	path: string;
	bundleSizeBytes: number;
	traceSizeBytes: number;
	durationMs: number;
	error?: string;
}

/**
 * Live phase updates emitted while a capture is being stopped and bundled
 * (debug:profilingProgress). Drives the progress modal so a slow zip compression
 * doesn't look like a frozen UI.
 */
export interface ProfilingProgressEvent {
	phase: 'stopping' | 'awaiting-save' | 'compressing' | 'done' | 'cancelled' | 'error';
	/** 0-100, present during 'compressing' and 'done'. */
	percent?: number;
	bytesProcessed?: number;
	totalBytes?: number;
	/** Saved bundle path, present on 'done'. */
	path?: string | null;
	bundleSizeBytes?: number;
	/** Present on 'error'. */
	error?: string;
}

/**
 * Creates the Debug API object for preload exposure
 */
export function createDebugApi() {
	return {
		createPackage: (options?: DebugPackageOptions) =>
			ipcRenderer.invoke('debug:createPackage', options),

		previewPackage: () => ipcRenderer.invoke('debug:previewPackage'),

		getAppStats: (): Promise<AppStatsResponse> => ipcRenderer.invoke('debug:getAppStats'),

		// A Cappella voice self-test: loads each native runtime, runs a trivial
		// operation, and reports per-runtime pass/fail with timings. Loads no model,
		// so it is safe to run at any time, including before anything is downloaded.
		voiceSelfTest: (): Promise<VoiceSelfTestResponse> => ipcRenderer.invoke('debug:voiceSelfTest'),

		// Performance profiling (Chromium contentTracing). Off by default with no
		// steady-state cost; see src/main/profiling.
		getProfilingStatus: (): Promise<ProfilingStatusResponse> =>
			ipcRenderer.invoke('debug:getProfilingStatus'),

		startProfiling: (options?: ProfilingStartOptions): Promise<ProfilingStatusResponse> =>
			ipcRenderer.invoke('debug:startProfiling', options),

		stopProfiling: (): Promise<StopProfilingResponse> => ipcRenderer.invoke('debug:stopProfiling'),

		// The user dismissed the progress modal mid-stop: skip the save dialog and
		// write to the default location instead.
		profilingRunInBackground: (): Promise<{ success: boolean }> =>
			ipcRenderer.invoke('debug:profilingRunInBackground'),

		// Stop the recording and bundle it to a temp .zip without a save dialog,
		// for attaching a trace to in-app feedback.
		stopProfilingToFile: (): Promise<StopProfilingToFileResponse> =>
			ipcRenderer.invoke('debug:stopProfilingToFile'),

		// Delete an abandoned temp trace zip produced by stopProfilingToFile.
		discardTrace: (filePath: string): Promise<{ success: boolean }> =>
			ipcRenderer.invoke('debug:discardTrace', filePath),
		/**
		 * Fire a synthetic provider credential failure through the real event
		 * channel, so the whole re-authentication flow can be exercised without
		 * waiting for a token to actually expire.
		 */
		simulateAuthExpiry: (payload: {
			processSessionId: string;
			agentId: string;
			sshRemoteId?: string;
			fromPipeline?: boolean;
		}): Promise<{ success: boolean }> => ipcRenderer.invoke('debug:simulateAuthExpiry', payload),

		// Subscribe to capture progress (stopping -> compressing -> done). Returns
		// an unsubscribe function. Mirrors the documentGraph:filesChanged pattern.
		onProfilingProgress: (handler: (event: ProfilingProgressEvent) => void) =>
			subscribeIpc('debug:profilingProgress', handler),

		/**
		 * Answer main's request for this window's Auto Run snapshots, made when a
		 * package is built with no renderer in the loop (`maestro-cli
		 * support-package`, Feedback's support package). Returns the unsubscribe.
		 */
		onAutoRunSnapshotRequest: (callback: (responseChannel: string) => void): (() => void) =>
			subscribeIpc(AUTO_RUN_SNAPSHOT_REQUEST_CHANNEL, callback),

		sendAutoRunSnapshotResponse: (responseChannel: string, reply: AutoRunSnapshotReply): void => {
			ipcRenderer.send(responseChannel, reply);
		},

		/**
		 * Subscribe to the buffer watchdog ending a recording. Returns an
		 * unsubscribe function.
		 */
		onProfilingAutoStopped: (handler: (event: ProfilingAutoStoppedEvent) => void) =>
			subscribeIpc('debug:profilingAutoStopped', handler),
	};
}

/**
 * Creates the Document Graph API object for preload exposure
 */
export function createDocumentGraphApi() {
	return {
		watchFolder: (rootPath: string) => ipcRenderer.invoke('documentGraph:watchFolder', rootPath),

		unwatchFolder: (rootPath: string) =>
			ipcRenderer.invoke('documentGraph:unwatchFolder', rootPath),

		onFilesChanged: (
			handler: (data: { rootPath: string; changes: DocumentGraphChange[] }) => void
		) => subscribeIpc('documentGraph:filesChanged', handler),
	};
}

export type DebugApi = ReturnType<typeof createDebugApi>;
export type DocumentGraphApi = ReturnType<typeof createDocumentGraphApi>;
