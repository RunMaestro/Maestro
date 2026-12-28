/**
 * Debug Package IPC Handlers
 *
 * Provides IPC handlers for generating debug/support packages.
 * These packages contain sanitized diagnostic information for bug analysis.
 */

import { ipcMain, dialog, BrowserWindow, app } from 'electron';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import type Store from 'electron-store';
import { logger } from '../../utils/logger';
import { createIpcHandler, createHandlerOpts } from '../../utils/ipcHandler';
import { createSafeSend } from '../../utils/safe-send';
import type { DebugPackageOptions, DebugPackageDependencies } from '../../debug-package';
import type { AgentDetector } from '../../agents';
import type { ProcessManager } from '../../process-manager';
import type { WebServer } from '../../web-server';
import { requestNewAITabWithPrompt } from '../../utils/new-ai-tab-request';
import {
	readProfilingStartOptions,
	type ProfilingHandoffResult,
	type ProfilingSendTarget,
} from '../../../shared/profilingOptions';

type DebugPackageModule = typeof import('../../debug-package');
type ProfilingModule = typeof import('../../profiling');

let debugPackagePromise: Promise<DebugPackageModule> | null = null;
function loadDebugPackage(): Promise<DebugPackageModule> {
	if (!debugPackagePromise) {
		debugPackagePromise = import('../../debug-package').catch((err) => {
			debugPackagePromise = null;
			throw err;
		});
	}
	return debugPackagePromise;
}

let profilingPromise: Promise<ProfilingModule> | null = null;
function loadProfiling(): Promise<ProfilingModule> {
	if (!profilingPromise) {
		profilingPromise = import('../../profiling').catch((err) => {
			profilingPromise = null;
			throw err;
		});
	}
	return profilingPromise;
}

const execFileAsync = promisify(execFile);

const LOG_CONTEXT = '[DebugPackage]';

// Helper to create handler options with consistent context
const handlerOpts = createHandlerOpts(LOG_CONTEXT);

/**
 * Dependencies required for debug handler registration
 */
export interface DebugHandlerDependencies {
	getMainWindow: () => BrowserWindow | null;
	getAgentDetector: () => AgentDetector | null;
	getProcessManager: () => ProcessManager | null;
	getWebServer: () => WebServer | null;
	settingsStore: Store<any>;
	sessionsStore: Store<any>;
	groupsStore: Store<any>;
	bootstrapStore?: Store<any>;
}

/**
 * Register all Debug Package-related IPC handlers.
 *
 * These handlers provide:
 * - Generate debug package with user-selected save location
 * - Preview what will be included in the package
 */
export function registerDebugHandlers(deps: DebugHandlerDependencies): void {
	const {
		getMainWindow,
		getAgentDetector,
		getProcessManager,
		getWebServer,
		settingsStore,
		sessionsStore,
		groupsStore,
		bootstrapStore,
	} = deps;
	const safeSend = createSafeSend(getMainWindow);

	// Generate debug package with user-selected save location
	ipcMain.handle(
		'debug:createPackage',
		createIpcHandler(handlerOpts('createPackage'), async (options?: DebugPackageOptions) => {
			const mainWindow = getMainWindow();
			if (!mainWindow) {
				throw new Error('No main window available');
			}

			// Generate a default filename with timestamp
			const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
			const defaultFilename = `maestro-debug-${timestamp}.zip`;

			// Show save dialog
			const result = await dialog.showSaveDialog(mainWindow, {
				title: 'Save Debug Package',
				defaultPath: path.join(app.getPath('desktop'), defaultFilename),
				filters: [{ name: 'Zip Files', extensions: ['zip'] }],
			});

			if (result.canceled || !result.filePath) {
				return {
					path: null,
					filesIncluded: [],
					totalSizeBytes: 0,
					cancelled: true,
				};
			}

			const outputDir = path.dirname(result.filePath);

			// Create dependencies object for the debug package generator
			const debugDeps: DebugPackageDependencies = {
				getAgentDetector,
				getProcessManager,
				getWebServer,
				settingsStore,
				sessionsStore,
				groupsStore,
				bootstrapStore,
			};

			const { generateDebugPackage } = await loadDebugPackage();
			const packageResult = await generateDebugPackage(outputDir, debugDeps, options);

			if (!packageResult.success) {
				throw new Error(packageResult.error || 'Failed to generate debug package');
			}

			logger.info(`Debug package created: ${packageResult.path}`, LOG_CONTEXT);

			return {
				path: packageResult.path,
				filesIncluded: packageResult.filesIncluded,
				totalSizeBytes: packageResult.totalSizeBytes,
				cancelled: false,
			};
		})
	);

	// Preview what will be included (for UI)
	ipcMain.handle(
		'debug:previewPackage',
		createIpcHandler(handlerOpts('previewPackage', false), async () => {
			const { previewDebugPackage } = await loadDebugPackage();
			const preview = previewDebugPackage();
			return preview;
		})
	);

	// Snapshot of runtime memory / process info for the Debug: View Application Stats modal
	ipcMain.handle(
		'debug:getAppStats',
		createIpcHandler(handlerOpts('getAppStats', false), async () => {
			const mainMemory = process.memoryUsage();
			const electronProcesses = app.getAppMetrics().map((m) => ({
				pid: m.pid,
				type: m.type,
				name: m.name,
				serviceName: m.serviceName,
				cpuPercent: m.cpu?.percentCPUUsage,
				// memory.workingSetSize is in KB on Electron
				workingSetBytes:
					typeof m.memory?.workingSetSize === 'number' ? m.memory.workingSetSize * 1024 : undefined,
				peakWorkingSetBytes:
					typeof m.memory?.peakWorkingSetSize === 'number'
						? m.memory.peakWorkingSetSize * 1024
						: undefined,
			}));

			// Collect spawned agent/PTY PIDs so we can attribute memory to them
			const processManager = getProcessManager();
			const managedProcesses = processManager
				? processManager.getAll().map((p) => ({
						sessionId: p.sessionId,
						toolType: p.toolType,
						pid: p.pid,
						isTerminal: p.isTerminal,
						isBatchMode: p.isBatchMode || false,
						startTime: p.startTime,
					}))
				: [];

			// Try to attach RSS for each managed PID using `ps` on macOS/Linux.
			// Windows: leave rssBytes undefined (would require wmic/tasklist - not worth the dependency).
			const memoryByPid = new Map<number, number>();
			if (process.platform !== 'win32' && managedProcesses.length > 0) {
				const pids = managedProcesses.map((p) => p.pid).filter((pid): pid is number => !!pid);
				if (pids.length > 0) {
					try {
						const { stdout } = await execFileAsync('ps', ['-o', 'pid=,rss=', '-p', pids.join(',')]);
						for (const line of stdout.split('\n')) {
							const trimmed = line.trim();
							if (!trimmed) continue;
							const [pidStr, rssStr] = trimmed.split(/\s+/);
							const pid = Number(pidStr);
							const rssKb = Number(rssStr);
							if (Number.isFinite(pid) && Number.isFinite(rssKb)) {
								memoryByPid.set(pid, rssKb * 1024);
							}
						}
					} catch (err) {
						logger.debug(`${LOG_CONTEXT} ps lookup failed`, undefined, err);
					}
				}
			}

			const managedWithMemory = managedProcesses.map((p) => ({
				...p,
				rssBytes: p.pid ? memoryByPid.get(p.pid) : undefined,
			}));

			return {
				timestamp: Date.now(),
				platform: process.platform,
				main: {
					rss: mainMemory.rss,
					heapTotal: mainMemory.heapTotal,
					heapUsed: mainMemory.heapUsed,
					external: mainMemory.external,
					arrayBuffers: mainMemory.arrayBuffers,
				},
				electronProcesses,
				managedProcesses: managedWithMemory,
			};
		})
	);

	// --- Performance profiling (Chromium contentTracing) ---------------------
	// Off by default with zero steady-state cost: Chromium's trace points are
	// dormant until a recording enables their category.

	// After a bundle is saved, give it to the agent picked at start (if any) in a
	// new background tab. The file is kept whatever happens. Not done for the
	// Feedback flow's temp bundle below: feedback submission consumes and
	// deletes that file.
	const handOffSavedProfile = async (
		bundlePath: string,
		sendTo: ProfilingSendTarget | null
	): Promise<ProfilingHandoffResult | null> => {
		if (!sendTo) return null;
		const { handOffProfileToAgent } = await loadProfiling();
		return handOffProfileToAgent(bundlePath, sendTo, (sessionId, prompt, background) =>
			requestNewAITabWithPrompt(getMainWindow, sessionId, prompt, background)
		);
	};

	const profilingStatusPayload = async () => {
		const { getProfilingStatus } = await loadProfiling();
		const s = getProfilingStatus();
		return {
			active: s.active,
			startedAt: s.startedAt,
			elapsedMs: s.elapsedMs,
			categories: s.categories,
			bufferPercent: s.bufferPercent,
			peakBufferPercent: s.peakBufferPercent,
			bufferSizeKb: s.bufferSizeKb,
			autoStopRequested: s.autoStopRequested,
			autoStopReason: s.autoStopReason,
			maxDurationMs: s.maxDurationMs,
			remainingMs: s.remainingMs,
			sendTo: s.sendTo,
			unavailableReason: s.unavailableReason,
		};
	};

	// The buffer watchdog ends a recording before Chromium starts dropping
	// events. It deliberately does NOT stop the recording itself: it tells the
	// renderer, which opens the same capture modal the user's own "End
	// Performance Profiling" opens, so an automatic stop and a manual one run
	// the identical stop -> save -> bundle path. One flow, one set of bugs.
	let autoStopWired = false;
	const ensureAutoStopHandler = (profilingMod: ProfilingModule) => {
		if (autoStopWired) return;
		autoStopWired = true;
		profilingMod.setProfilingAutoStopHandler((reason) => {
			const mainWindow = getMainWindow();
			if (!mainWindow || mainWindow.isDestroyed()) {
				logger.warn(
					`${LOG_CONTEXT} Trace buffer full but no window is available to finish the capture`
				);
				return;
			}
			logger.info(`${LOG_CONTEXT} Auto-stopping capture (${reason})`);
			try {
				const s = profilingMod.getProfilingStatus();
				mainWindow.webContents.send('debug:profilingAutoStopped', {
					reason,
					active: s.active,
					startedAt: s.startedAt,
					elapsedMs: s.elapsedMs,
					categories: s.categories,
					bufferPercent: s.bufferPercent,
					peakBufferPercent: s.peakBufferPercent,
					bufferSizeKb: s.bufferSizeKb,
					autoStopRequested: s.autoStopRequested,
				});
			} catch {
				// window gone mid-capture; ignore
			}
		});
	};

	// Whether a recording is currently in flight (drives the palette toggle) and
	// how close it is to the buffer limit.
	ipcMain.handle(
		'debug:getProfilingStatus',
		createIpcHandler(handlerOpts('getProfilingStatus', false), async () => profilingStatusPayload())
	);

	// Begin capturing a trace across all Electron processes. The start dialog
	// passes a time cap and the agent that receives the bundle; both stay with the
	// recording in the main process so every stop path honors them.
	ipcMain.handle(
		'debug:startProfiling',
		createIpcHandler(handlerOpts('startProfiling'), async (options?: unknown) => {
			const profilingMod = await loadProfiling();
			ensureAutoStopHandler(profilingMod);
			await profilingMod.startProfiling(undefined, 'desktop', readProfilingStartOptions(options));
			return profilingStatusPayload();
		})
	);

	// Stop the recording, then prompt for a save location and write the bundle
	// (raw trace + capture metadata) as a compressed .zip. Analysis is a
	// development-time activity - see scripts/analyze-perf-trace.mjs.
	//
	// Flushing the trace and (especially) zip compression can take tens of
	// seconds for a large capture. We emit `debug:profilingProgress` phase events
	// throughout so the renderer can show a live progress modal instead of the UI
	// looking frozen after the user hits "End Performance Profiling".
	// Set when the user dismisses the progress modal while the stop is still
	// running. The save dialog is a sheet over the main window, so raising it
	// later would grab the app back from someone who deliberately walked away;
	// a backgrounded capture saves to the default location instead and reports
	// the path through a toast.
	let profilingRunInBackground = false;
	ipcMain.handle('debug:profilingRunInBackground', () => {
		profilingRunInBackground = true;
		return { success: true };
	});

	ipcMain.handle(
		'debug:stopProfiling',
		createIpcHandler(handlerOpts('stopProfiling'), async () => {
			profilingRunInBackground = false;
			const mainWindow = getMainWindow();
			if (!mainWindow) {
				throw new Error('No main window available');
			}

			// Best-effort progress ping; safeSend swallows closed/destroyed
			// windows and also fans out to web-desktop bridge clients.
			const sendProgress = (payload: Record<string, unknown>) => {
				safeSend('debug:profilingProgress', payload);
			};

			const profilingMod = await loadProfiling();
			const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
			// Flush the trace to a temp file first so recording (and its overhead)
			// ends immediately, before the user fiddles with the save dialog.
			const tracePath = path.join(app.getPath('temp'), `maestro-trace-${timestamp}.json`);
			sendProgress({ phase: 'stopping' });
			const outcome = await profilingMod.stopProfiling(tracePath);
			const { durationMs } = outcome;
			const stopFacts = {
				durationMs,
				peakBufferPercent: outcome.peakBufferPercent,
				autoStopped: outcome.autoStopped,
				autoStopReason: outcome.autoStopReason,
				bufferExhausted: outcome.bufferExhausted,
			};

			const defaultPath = path.join(app.getPath('desktop'), `maestro-profile-${timestamp}.zip`);
			let result: { canceled: boolean; filePath?: string };
			if (profilingRunInBackground) {
				result = { canceled: false, filePath: defaultPath };
			} else {
				sendProgress({ phase: 'awaiting-save' });
				result = await dialog.showSaveDialog(mainWindow, {
					title: 'Save Performance Profile',
					defaultPath,
					filters: [{ name: 'Zip Files', extensions: ['zip'] }],
				});
			}

			if (result.canceled || !result.filePath) {
				await fs.promises.unlink(tracePath).catch(() => {});
				sendProgress({ phase: 'cancelled' });
				return {
					path: null,
					cancelled: true,
					bundleSizeBytes: 0,
					traceSizeBytes: 0,
					...stopFacts,
					handoff: null,
				};
			}

			try {
				sendProgress({ phase: 'compressing', percent: 0 });
				const finalized = await profilingMod.finalizeCapture(
					tracePath,
					result.filePath,
					outcome,
					(percent, bytesProcessed, totalBytes) =>
						sendProgress({ phase: 'compressing', percent, bytesProcessed, totalBytes })
				);
				logger.info(`${LOG_CONTEXT} Performance profile saved: ${finalized.path}`);
				const handoff = await handOffSavedProfile(finalized.path, outcome.sendTo);
				sendProgress({
					phase: 'done',
					percent: 100,
					path: finalized.path,
					bundleSizeBytes: finalized.bundleSizeBytes,
				});
				return {
					path: finalized.path,
					cancelled: false,
					bundleSizeBytes: finalized.bundleSizeBytes,
					traceSizeBytes: finalized.traceSizeBytes,
					...stopFacts,
					handoff,
				};
			} catch (err) {
				sendProgress({
					phase: 'error',
					error: err instanceof Error ? err.message : 'Failed to save profile',
				});
				throw err;
			} finally {
				await fs.promises.unlink(tracePath).catch(() => {});
			}
		})
	);

	// Stop the recording and write the bundle to a temp file WITHOUT prompting
	// for a save location, returning the path. Used by the Feedback modal to
	// attach a performance trace directly to a report. The caller either hands
	// the path to feedback submission (which consumes and deletes it) or drops it
	// via debug:discardTrace so the (potentially large) zip never lingers.
	ipcMain.handle(
		'debug:stopProfilingToFile',
		createIpcHandler(handlerOpts('stopProfilingToFile'), async () => {
			const profilingMod = await loadProfiling();
			const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
			const tracePath = path.join(app.getPath('temp'), `maestro-trace-${timestamp}.json`);
			const outcome = await profilingMod.stopProfiling(tracePath);
			const { durationMs } = outcome;
			try {
				// Named and placed by the profiling module, whose check feedback submit
				// and debug:discardTrace run on the path the renderer hands back.
				const bundlePath = profilingMod.feedbackTraceBundlePath(timestamp);
				const finalized = await profilingMod.finalizeCapture(tracePath, bundlePath, outcome);
				await profilingMod.recordFeedbackTraceBundle(finalized.path);
				logger.info(`${LOG_CONTEXT} Performance profile captured for feedback: ${finalized.path}`);
				return {
					path: finalized.path,
					bundleSizeBytes: finalized.bundleSizeBytes,
					traceSizeBytes: finalized.traceSizeBytes,
					durationMs,
				};
			} finally {
				await fs.promises.unlink(tracePath).catch(() => {});
			}
		})
	);

	// Delete a temp trace bundle produced by debug:stopProfilingToFile that the
	// user abandoned (removed the attachment or discarded the report). Only a
	// path that passes the same check as feedback submit is deleted, so a `..`
	// path or a symlink cannot aim the unlink at another file.
	ipcMain.handle(
		'debug:discardTrace',
		createIpcHandler(handlerOpts('discardTrace', false), async (filePath?: string) => {
			const profilingMod = await loadProfiling();
			const trace = await profilingMod.checkFeedbackTraceBundle(filePath);
			if (!trace.ok) return { success: false };
			try {
				await fs.promises.unlink(trace.realPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
					return {
						success: false,
						error: error instanceof Error ? error.message : String(error),
					};
				}
			}
			profilingMod.forgetFeedbackTraceBundle(trace.realPath);
			return { success: true };
		})
	);

	/**
	 * Simulate a provider credential failure.
	 *
	 * Emits the REAL `agent:error` / `agent:authExpired` event rather than
	 * poking the renderer's stores, so everything downstream runs exactly as it
	 * does in production: classification, the provider-scoped outage grouping,
	 * the modal, the login PTY, and the resume that replays blocked turns.
	 * Anything that only works when a test reaches past the IPC boundary is a
	 * bug this is meant to catch, not hide.
	 *
	 * Expects the FULL process id (`{sessionId}-ai-{tabId}`) for the interactive
	 * path, because that is what a real agent error carries and it is how the
	 * failing tab is identified for replay.
	 */
	ipcMain.handle(
		'debug:simulateAuthExpiry',
		createIpcHandler(
			handlerOpts('simulateAuthExpiry'),
			async (payload: {
				processSessionId: string;
				agentId: string;
				sshRemoteId?: string;
				fromPipeline?: boolean;
			}) => {
				const mainWindow = getMainWindow();
				if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
					throw new Error('No main window available');
				}

				const message =
					'Session expired. Please run "claude /login" to re-authenticate. [simulated]';

				if (payload.fromPipeline) {
					// The Cue path: these agents are spawned outside the ProcessManager,
					// so they arrive on their own channel and carry the base agent id.
					mainWindow.webContents.send('agent:authExpired', {
						sessionId: payload.processSessionId,
						agentId: payload.agentId,
						sshRemoteId: payload.sshRemoteId,
						message,
						fromPipeline: true,
					});
				} else {
					mainWindow.webContents.send('agent:error', payload.processSessionId, {
						type: 'auth_expired',
						message,
						recoverable: true,
						agentId: payload.agentId,
						sshRemoteId: payload.sshRemoteId,
						timestamp: Date.now(),
					});
				}

				logger.info(`${LOG_CONTEXT} Simulated auth expiry`, undefined, {
					processSessionId: payload.processSessionId,
					agentId: payload.agentId,
					fromPipeline: !!payload.fromPipeline,
				});
				return { success: true };
			}
		)
	);

	logger.debug(`${LOG_CONTEXT} Debug IPC handlers registered`);
}
