/**
 * Tests for the debug IPC handlers
 *
 * These tests verify the debug package generation and preview handlers.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain, dialog, BrowserWindow } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import Store from 'electron-store';
import path from 'path';
import {
	registerDebugHandlers,
	DebugHandlerDependencies,
} from '../../../../main/ipc/handlers/debug';
import * as debugPackage from '../../../../main/debug-package';
import * as profiling from '../../../../main/profiling';
import * as appStats from '../../../../main/app-stats';
import { requestNewAITabWithPrompt } from '../../../../main/utils/new-ai-tab-request';
import fs from 'fs';
import { AgentDetector } from '../../../../main/agents';
import { ProcessManager } from '../../../../main/process-manager';
import { WebServer } from '../../../../main/web-server';

// Mock electron's ipcMain and dialog
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron({
		app: { getPath: vi.fn().mockReturnValue('/Users/test/Desktop') },
	})
);

// Mock path module
vi.mock('path', () => ({
	default: {
		dirname: vi.fn(),
		join: vi.fn((...args: string[]) => args.join('/')),
	},
}));

// Mock debug-package module
vi.mock('../../../../main/debug-package', () => ({
	generateDebugPackage: vi.fn(),
	previewDebugPackage: vi.fn(),
}));

// Mock the profiling module (Chromium contentTracing state machine). The trace
// bundle check runs against the real file system in profiling/feedback-trace.test.ts.
vi.mock('../../../../main/profiling', () => ({
	startProfiling: vi.fn(),
	stopProfiling: vi.fn(),
	getProfilingStatus: vi.fn(),
	setProfilingAutoStopHandler: vi.fn(),
	finalizeCapture: vi.fn(),
	checkFeedbackTraceBundle: vi.fn(),
	recordFeedbackTraceBundle: vi.fn(),
	forgetFeedbackTraceBundle: vi.fn(),
	feedbackTraceBundlePath: vi.fn(
		(timestamp: string) => `/Users/test/Desktop/maestro-profile-${timestamp}.zip`
	),
	handOffProfileToAgent: vi.fn(),
}));

// The one main-process "new AI tab with prompt" path a profile hand-off rides.
vi.mock('../../../../main/utils/new-ai-tab-request', () => ({
	requestNewAITabWithPrompt: vi.fn(),
}));

// The snapshot itself is built by `collectAppStats()` (tested on its own); the
// handler only hands it the process manager.
vi.mock('../../../../main/app-stats', () => ({
	collectAppStats: vi.fn(),
}));

// Mock fs so temp-file cleanup (fs.promises.unlink) is observable
vi.mock('fs', () => {
	const unlink = vi.fn().mockResolvedValue(undefined);
	return { default: { promises: { unlink } }, promises: { unlink } };
});

describe('debug IPC handlers', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;
	let mockMainWindow: BrowserWindow;
	let mockAgentDetector: AgentDetector;
	let mockProcessManager: ProcessManager;
	let mockWebServer: WebServer;
	let mockSettingsStore: Store<any>;
	let mockSessionsStore: Store<any>;
	let mockGroupsStore: Store<any>;
	let mockBootstrapStore: Store<any>;
	let mockDeps: DebugHandlerDependencies;

	beforeEach(() => {
		vi.clearAllMocks();

		ipc.clear();

		// Setup mock main window
		mockMainWindow = {} as BrowserWindow;

		// Setup mock agent detector
		mockAgentDetector = {} as AgentDetector;

		// Setup mock process manager
		mockProcessManager = {} as ProcessManager;

		// Setup mock web server
		mockWebServer = {} as WebServer;

		// Setup mock stores
		mockSettingsStore = { get: vi.fn(), set: vi.fn() } as unknown as Store<any>;
		mockSessionsStore = { get: vi.fn(), set: vi.fn() } as unknown as Store<any>;
		mockGroupsStore = { get: vi.fn(), set: vi.fn() } as unknown as Store<any>;
		mockBootstrapStore = { get: vi.fn(), set: vi.fn() } as unknown as Store<any>;

		// Setup dependencies
		mockDeps = {
			getMainWindow: () => mockMainWindow,
			getAgentDetector: () => mockAgentDetector,
			getProcessManager: () => mockProcessManager,
			getWebServer: () => mockWebServer,
			settingsStore: mockSettingsStore,
			sessionsStore: mockSessionsStore,
			groupsStore: mockGroupsStore,
			bootstrapStore: mockBootstrapStore,
		};

		// Register handlers
		registerDebugHandlers(mockDeps);
	});

	afterEach(() => {
		handlers.clear();
	});

	describe('registration', () => {
		it('should register all debug handlers', () => {
			const expectedChannels = [
				'debug:createPackage',
				'debug:previewPackage',
				'debug:getAppStats',
				'debug:simulateAuthExpiry',
			];

			for (const channel of expectedChannels) {
				expect(handlers.has(channel)).toBe(true);
			}
		});
	});

	describe('debug:createPackage', () => {
		/**
		 * The generator is handed a destination FUNCTION (the save dialog) and
		 * calls it only once its secret screen has passed. Stand in for that:
		 * resolve the destination the way the real one does, record what it
		 * chose, then answer with `result`.
		 */
		let chosenOutputDir: string | null | undefined;
		const generateWith = (result: Record<string, unknown>) => {
			vi.mocked(debugPackage.generateDebugPackage).mockImplementation((async (
				destination: string | (() => Promise<string | null>)
			) => {
				chosenOutputDir = typeof destination === 'string' ? destination : await destination();
				if (!chosenOutputDir) {
					return { success: false, cancelled: true, filesIncluded: [], totalSizeBytes: 0 };
				}
				return result;
			}) as any);
		};

		beforeEach(() => {
			chosenOutputDir = undefined;
		});

		it('should create debug package with selected file path', async () => {
			const mockFilePath = '/export/path/maestro-debug-2024-01-01.zip';
			const mockOutputDir = '/export/path';

			vi.mocked(dialog.showSaveDialog).mockResolvedValue({
				canceled: false,
				filePath: mockFilePath,
			});

			vi.mocked(path.dirname).mockReturnValue(mockOutputDir);

			generateWith({
				success: true,
				path: mockFilePath,
				filesIncluded: ['system-info.json', 'settings.json', 'logs.json'],
				totalSizeBytes: 12345,
			});

			const handler = handlers.get('debug:createPackage');
			const result = await handler!({} as any);

			expect(dialog.showSaveDialog).toHaveBeenCalledWith(
				mockMainWindow,
				expect.objectContaining({
					title: 'Save Debug Package',
					filters: [{ name: 'Zip Files', extensions: ['zip'] }],
				})
			);
			expect(chosenOutputDir).toBe(mockOutputDir);
			expect(debugPackage.generateDebugPackage).toHaveBeenCalledWith(
				expect.any(Function),
				expect.objectContaining({
					getAgentDetector: expect.any(Function),
					getProcessManager: expect.any(Function),
					getWebServer: expect.any(Function),
					settingsStore: mockSettingsStore,
					sessionsStore: mockSessionsStore,
					groupsStore: mockGroupsStore,
					bootstrapStore: mockBootstrapStore,
				}),
				undefined
			);
			expect(result).toEqual({
				success: true,
				path: mockFilePath,
				filesIncluded: ['system-info.json', 'settings.json', 'logs.json'],
				totalSizeBytes: 12345,
				cancelled: false,
			});
		});

		it('should pass options to generateDebugPackage', async () => {
			const mockFilePath = '/export/path/maestro-debug.zip';
			const mockOutputDir = '/export/path';
			const options = {
				includeLogs: false,
				includeErrors: false,
				includeSessions: true,
			};

			vi.mocked(dialog.showSaveDialog).mockResolvedValue({
				canceled: false,
				filePath: mockFilePath,
			});

			vi.mocked(path.dirname).mockReturnValue(mockOutputDir);

			generateWith({
				success: true,
				path: mockFilePath,
				filesIncluded: ['system-info.json', 'settings.json'],
				totalSizeBytes: 5000,
			});

			const handler = handlers.get('debug:createPackage');
			await handler!({} as any, options);

			expect(chosenOutputDir).toBe(mockOutputDir);
			expect(debugPackage.generateDebugPackage).toHaveBeenCalledWith(
				expect.any(Function),
				expect.any(Object),
				options
			);
		});

		it('should return cancelled result when dialog is cancelled', async () => {
			vi.mocked(dialog.showSaveDialog).mockResolvedValue({
				canceled: true,
				filePath: undefined,
			});

			generateWith({ success: true, path: '/never', filesIncluded: [], totalSizeBytes: 0 });

			const handler = handlers.get('debug:createPackage');
			const result = await handler!({} as any);

			expect(result).toEqual({
				success: true,
				path: null,
				filesIncluded: [],
				totalSizeBytes: 0,
				cancelled: true,
			});
			expect(chosenOutputDir).toBeNull();
		});

		// The screen runs before the destination is asked for, so a refused
		// package never raises a save dialog. The renderer shows the findings and
		// asks again with `allowSecrets`.
		it('should return secret findings without raising the save dialog', async () => {
			const secretFindings = [
				{ kind: 'github-token', line: 7, preview: '••••••••abcd', source: 'logs.json' },
			];
			vi.mocked(dialog.showSaveDialog).mockClear();
			vi.mocked(debugPackage.generateDebugPackage).mockResolvedValue({
				success: false,
				error: 'Found 1 possible secret in the support package. Nothing was sent.',
				code: 'SECRETS_FOUND',
				secretFindings,
				secretScreenNote: 'Secret screen model did not run.',
				filesIncluded: [],
				totalSizeBytes: 0,
			});

			const handler = handlers.get('debug:createPackage');
			const result = await handler!({} as any);

			expect(result).toEqual({
				success: false,
				path: null,
				filesIncluded: [],
				totalSizeBytes: 0,
				cancelled: false,
				error: 'Found 1 possible secret in the support package. Nothing was sent.',
				code: 'SECRETS_FOUND',
				secretFindings,
				secretScreenNote: 'Secret screen model did not run.',
			});
			expect(dialog.showSaveDialog).not.toHaveBeenCalled();
		});

		it('should pass allowSecrets through on the confirmed retry', async () => {
			vi.mocked(dialog.showSaveDialog).mockResolvedValue({
				canceled: false,
				filePath: '/export/path/maestro-debug.zip',
			});
			vi.mocked(path.dirname).mockReturnValue('/export/path');
			generateWith({
				success: true,
				path: '/export/path/maestro-debug.zip',
				filesIncluded: ['logs.json'],
				totalSizeBytes: 10,
			});

			const handler = handlers.get('debug:createPackage');
			const result = await handler!({} as any, { allowSecrets: true });

			expect(vi.mocked(debugPackage.generateDebugPackage).mock.calls.at(-1)?.[2]).toEqual({
				allowSecrets: true,
			});
			expect(result.success).toBe(true);
			expect(result.path).toBe('/export/path/maestro-debug.zip');
		});

		it('should return error when main window is not available', async () => {
			const depsWithNoWindow: DebugHandlerDependencies = {
				...mockDeps,
				getMainWindow: () => null,
			};

			handlers.clear();
			registerDebugHandlers(depsWithNoWindow);

			const handler = handlers.get('debug:createPackage');
			const result = await handler!({} as any);

			expect(result.success).toBe(false);
			expect(result.error).toContain('No main window available');
		});

		it('should return error when generateDebugPackage fails', async () => {
			const mockFilePath = '/export/path/maestro-debug.zip';
			const mockOutputDir = '/export/path';

			vi.mocked(dialog.showSaveDialog).mockResolvedValue({
				canceled: false,
				filePath: mockFilePath,
			});

			vi.mocked(path.dirname).mockReturnValue(mockOutputDir);

			vi.mocked(debugPackage.generateDebugPackage).mockResolvedValue({
				success: false,
				error: 'Failed to create zip file',
				filesIncluded: [],
				totalSizeBytes: 0,
			});

			const handler = handlers.get('debug:createPackage');
			const result = await handler!({} as any);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Failed to create zip file');
		});

		it('should return error when generateDebugPackage throws', async () => {
			const mockFilePath = '/export/path/maestro-debug.zip';
			const mockOutputDir = '/export/path';

			vi.mocked(dialog.showSaveDialog).mockResolvedValue({
				canceled: false,
				filePath: mockFilePath,
			});

			vi.mocked(path.dirname).mockReturnValue(mockOutputDir);

			vi.mocked(debugPackage.generateDebugPackage).mockRejectedValue(
				new Error('Unexpected error during package generation')
			);

			const handler = handlers.get('debug:createPackage');
			const result = await handler!({} as any);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Unexpected error during package generation');
		});
	});

	describe('debug:getAppStats', () => {
		it('returns the collectAppStats snapshot, built over the process manager', async () => {
			const snapshot = { timestamp: 1, totals: { processCount: 3 } };
			vi.mocked(appStats.collectAppStats).mockResolvedValue(snapshot as any);

			const result = await handlers.get('debug:getAppStats')!({} as any);

			expect(result).toEqual({ success: true, ...snapshot });
			const deps = vi.mocked(appStats.collectAppStats).mock.calls[0][0];
			expect(deps.getProcessManager()).toBe(mockProcessManager);
		});
	});

	describe('debug:previewPackage', () => {
		it('should return preview categories', async () => {
			const mockPreview = {
				categories: [
					{ id: 'system', name: 'System Information', included: true, sizeEstimate: '< 1 KB' },
					{ id: 'settings', name: 'Settings', included: true, sizeEstimate: '< 5 KB' },
					{ id: 'agents', name: 'Agent Configurations', included: true, sizeEstimate: '< 2 KB' },
				],
			};

			vi.mocked(debugPackage.previewDebugPackage).mockReturnValue(mockPreview);

			const handler = handlers.get('debug:previewPackage');
			const result = await handler!({} as any);

			expect(debugPackage.previewDebugPackage).toHaveBeenCalled();
			expect(result).toEqual({
				success: true,
				categories: mockPreview.categories,
			});
		});

		it('should return all expected category types', async () => {
			const mockPreview = {
				categories: [
					{ id: 'system', name: 'System Information', included: true, sizeEstimate: '< 1 KB' },
					{ id: 'settings', name: 'Settings', included: true, sizeEstimate: '< 5 KB' },
					{ id: 'agents', name: 'Agent Configurations', included: true, sizeEstimate: '< 2 KB' },
					{ id: 'externalTools', name: 'External Tools', included: true, sizeEstimate: '< 2 KB' },
					{
						id: 'windowsDiagnostics',
						name: 'Windows Diagnostics',
						included: true,
						sizeEstimate: '< 10 KB',
					},
					{ id: 'sessions', name: 'Session Metadata', included: true, sizeEstimate: '~10-50 KB' },
					{ id: 'logs', name: 'System Logs', included: true, sizeEstimate: '~50-200 KB' },
					{ id: 'errors', name: 'Error States', included: true, sizeEstimate: '< 10 KB' },
					{ id: 'webServer', name: 'Web Server State', included: true, sizeEstimate: '< 2 KB' },
					{ id: 'storage', name: 'Storage Info', included: true, sizeEstimate: '< 2 KB' },
					{ id: 'groupChats', name: 'Group Chat Metadata', included: true, sizeEstimate: '< 5 KB' },
					{ id: 'batchState', name: 'Auto Run State', included: true, sizeEstimate: '< 5 KB' },
				],
			};

			vi.mocked(debugPackage.previewDebugPackage).mockReturnValue(mockPreview);

			const handler = handlers.get('debug:previewPackage');
			const result = await handler!({} as any);

			expect(result.success).toBe(true);
			expect(result.categories).toHaveLength(12);
			expect(
				result.categories.every((c: any) => c.id && c.name && c.sizeEstimate !== undefined)
			).toBe(true);
		});

		it('should handle errors from previewDebugPackage', async () => {
			vi.mocked(debugPackage.previewDebugPackage).mockImplementation(() => {
				throw new Error('Preview generation failed');
			});

			const handler = handlers.get('debug:previewPackage');
			const result = await handler!({} as any);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Preview generation failed');
		});
	});

	describe('profiling start options and hand-off', () => {
		const target = { agentId: 'agent-1', agentName: 'Maestro' };

		beforeEach(() => {
			mockMainWindow = {
				isDestroyed: () => false,
				webContents: { send: vi.fn(), isDestroyed: () => false },
			} as unknown as BrowserWindow;
			vi.mocked(profiling.getProfilingStatus).mockReturnValue({
				active: true,
				startedAt: 1,
				elapsedMs: 0,
				categories: [],
				bufferPercent: 0,
				peakBufferPercent: 0,
				bufferSizeKb: 1,
				autoStopRequested: false,
				autoStopReason: null,
				maxDurationMs: 60_000,
				remainingMs: 60_000,
				sendTo: target,
				unavailableReason: null,
			});
		});

		it('starts a desktop recording with the cap and target from the dialog', async () => {
			const result = await handlers.get('debug:startProfiling')!({} as any, {
				maxDurationMs: 60_000,
				sendTo: target,
			});

			expect(profiling.startProfiling).toHaveBeenCalledWith(undefined, 'desktop', {
				maxDurationMs: 60_000,
				sendTo: target,
			});
			expect(result).toMatchObject({ success: true, maxDurationMs: 60_000, sendTo: target });
		});

		it('returns the reason when a start is refused', async () => {
			vi.mocked(profiling.startProfiling).mockRejectedValueOnce(new Error('helper stopped'));
			const result = await handlers.get('debug:startProfiling')!({} as any);
			expect(result).toMatchObject({
				success: false,
				error: expect.stringContaining('helper stopped'),
			});
		});

		it('drops a malformed start payload to no cap and no target', async () => {
			await handlers.get('debug:startProfiling')!({} as any, { maxDurationMs: -5, sendTo: 'x' });

			expect(profiling.startProfiling).toHaveBeenCalledWith(undefined, 'desktop', {
				maxDurationMs: null,
				sendTo: null,
			});
		});

		it('hands the saved bundle to the target in a new background tab', async () => {
			vi.mocked(profiling.stopProfiling).mockResolvedValue({
				durationMs: 60_000,
				categories: [],
				peakBufferPercent: 0.4,
				autoStopped: true,
				autoStopReason: 'time-limit',
				bufferExhausted: false,
				sendTo: target,
			});
			vi.mocked(profiling.finalizeCapture).mockResolvedValue({
				path: '/Users/test/Desktop/maestro-profile-x.zip',
				bundleSizeBytes: 5000,
				traceSizeBytes: 9000,
			});
			const handoff = { ...target, delivered: true };
			vi.mocked(profiling.handOffProfileToAgent).mockResolvedValue(handoff);
			vi.mocked(requestNewAITabWithPrompt).mockResolvedValue({ success: true, tabId: 't1' });

			// A backgrounded run skips the save dialog, as an auto-stop does.
			const stop = handlers.get('debug:stopProfiling')!({} as any);
			await handlers.get('debug:profilingRunInBackground')!({} as any);
			const result = await stop;

			expect(profiling.handOffProfileToAgent).toHaveBeenCalledWith(
				'/Users/test/Desktop/maestro-profile-x.zip',
				target,
				expect.any(Function)
			);
			expect(result).toMatchObject({
				success: true,
				path: '/Users/test/Desktop/maestro-profile-x.zip',
				autoStopReason: 'time-limit',
				handoff,
			});

			// The sender is the canonical new-tab path, in the background.
			const send = vi.mocked(profiling.handOffProfileToAgent).mock.calls[0][2];
			await send('agent-1', 'Analyze this', true);
			expect(requestNewAITabWithPrompt).toHaveBeenCalledWith(
				expect.any(Function),
				'agent-1',
				'Analyze this',
				true
			);
		});

		it('hands nothing off when no target was chosen', async () => {
			vi.mocked(profiling.stopProfiling).mockResolvedValue({
				durationMs: 1000,
				categories: [],
				peakBufferPercent: 0.1,
				autoStopped: false,
				autoStopReason: null,
				bufferExhausted: false,
				sendTo: null,
			});
			vi.mocked(profiling.finalizeCapture).mockResolvedValue({
				path: '/Users/test/Desktop/maestro-profile-y.zip',
				bundleSizeBytes: 1,
				traceSizeBytes: 1,
			});

			const stop = handlers.get('debug:stopProfiling')!({} as any);
			await handlers.get('debug:profilingRunInBackground')!({} as any);
			const result = await stop;

			expect(profiling.handOffProfileToAgent).not.toHaveBeenCalled();
			expect(result).toMatchObject({ success: true, handoff: null });
		});
	});

	describe('debug:stopProfilingToFile', () => {
		it('bundles the trace to a temp zip without a save dialog', async () => {
			vi.mocked(profiling.stopProfiling).mockResolvedValue({
				durationMs: 1500,
				categories: ['devtools.timeline'],
			});
			vi.mocked(profiling.finalizeCapture).mockResolvedValue({
				path: '/Users/test/Desktop/maestro-profile-x.zip',
				bundleSizeBytes: 5000,
				traceSizeBytes: 9000,
			});

			const handler = handlers.get('debug:stopProfilingToFile');
			expect(handler).toBeDefined();
			const result = await handler!({} as any);

			expect(dialog.showSaveDialog).not.toHaveBeenCalled();
			expect(profiling.stopProfiling).toHaveBeenCalled();
			// The bundle is named by the profiling module, from the capture timestamp,
			// so it is a name the feedback trace check accepts.
			expect(profiling.feedbackTraceBundlePath).toHaveBeenCalledWith(
				expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/)
			);
			const bundlePath = vi.mocked(profiling.feedbackTraceBundlePath).mock.results[0].value;
			// finalizeCapture now takes the whole stop outcome, so the bundle's
			// metadata can record buffer pressure and whether the watchdog ended it.
			expect(profiling.finalizeCapture).toHaveBeenCalledWith(
				expect.stringContaining('maestro-trace-'),
				bundlePath,
				expect.objectContaining({ durationMs: 1500, categories: ['devtools.timeline'] })
			);
			// Raw trace temp file is cleaned up after bundling, and the bundle is registered.
			expect(fs.promises.unlink).toHaveBeenCalledWith(expect.stringContaining('maestro-trace-'));
			expect(profiling.recordFeedbackTraceBundle).toHaveBeenCalledWith(
				'/Users/test/Desktop/maestro-profile-x.zip'
			);
			expect(result).toMatchObject({
				success: true,
				path: '/Users/test/Desktop/maestro-profile-x.zip',
				bundleSizeBytes: 5000,
				traceSizeBytes: 9000,
				durationMs: 1500,
			});
		});
	});

	describe('debug:discardTrace', () => {
		it('deletes the real path of a trace bundle that passes the check', async () => {
			const handler = handlers.get('debug:discardTrace');
			expect(handler).toBeDefined();
			const target = '/Users/test/Desktop/maestro-profile-2026-11-24T12-34-56.zip';
			const realPath = '/private/Users/test/Desktop/maestro-profile-2026-11-24T12-34-56.zip';
			vi.mocked(profiling.checkFeedbackTraceBundle).mockResolvedValue({ ok: true, realPath });

			const result = await handler!({} as any, target);

			expect(profiling.checkFeedbackTraceBundle).toHaveBeenCalledWith(target);
			expect(fs.promises.unlink).toHaveBeenCalledWith(realPath);
			expect(fs.promises.unlink).toHaveBeenCalledTimes(1);
			expect(profiling.forgetFeedbackTraceBundle).toHaveBeenCalledWith(realPath);
			expect(result.success).toBe(true);
		});

		it('deletes nothing when the path fails the check', async () => {
			const handler = handlers.get('debug:discardTrace');
			vi.mocked(profiling.checkFeedbackTraceBundle).mockResolvedValue({
				ok: false,
				reason: 'not in the folder Maestro writes traces to',
			});
			// A `..` path that a prefix check on the temp folder would have let through.
			const climbing = '/Users/test/Desktop/../Documents/maestro-profile-2026-11-24T12-34-56.zip';

			const bad = await handler!({} as any, '/etc/passwd');
			const escaped = await handler!({} as any, climbing);

			expect(profiling.checkFeedbackTraceBundle).toHaveBeenCalledWith(climbing);
			expect(fs.promises.unlink).not.toHaveBeenCalled();
			expect(bad.success).toBe(false);
			expect(escaped.success).toBe(false);
		});

		it('retains registration and reports failure when unlink fails with a non-ENOENT error', async () => {
			const handler = handlers.get('debug:discardTrace');
			const target = '/Users/test/Desktop/maestro-profile-2026-11-24T12-34-56.zip';
			const realPath = '/private/Users/test/Desktop/maestro-profile-2026-11-24T12-34-56.zip';
			vi.mocked(profiling.checkFeedbackTraceBundle).mockResolvedValue({ ok: true, realPath });
			const eacces = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
			vi.mocked(fs.promises.unlink).mockRejectedValueOnce(eacces);

			const result = await handler!({} as any, target);

			expect(result.success).toBe(false);
			expect(profiling.forgetFeedbackTraceBundle).not.toHaveBeenCalled();
		});
	});

	// The simulated failure has to travel the REAL event channel, because the
	// whole point is to exercise classification, the outage grouping, the modal,
	// the login PTY, and the replay. A handler that reached into the renderer's
	// stores would prove nothing about any of it.
	describe('debug:simulateAuthExpiry', () => {
		let send: ReturnType<typeof vi.fn>;

		beforeEach(() => {
			send = vi.fn();
			mockMainWindow = {
				isDestroyed: () => false,
				webContents: { isDestroyed: () => false, send },
			} as unknown as BrowserWindow;
		});

		it('emits a recoverable auth_expired agent:error for an interactive tab', async () => {
			const handler = handlers.get('debug:simulateAuthExpiry');
			const result = await handler!({} as any, {
				processSessionId: 'sess-1-ai-tab-1',
				agentId: 'claude-code',
			});

			expect(result).toEqual({ success: true });
			expect(send).toHaveBeenCalledTimes(1);
			const [channel, processSessionId, error] = send.mock.calls[0];
			expect(channel).toBe('agent:error');
			// The full process id is how the failing tab is identified for replay.
			expect(processSessionId).toBe('sess-1-ai-tab-1');
			expect(error).toMatchObject({
				type: 'auth_expired',
				recoverable: true,
				agentId: 'claude-code',
			});
			expect(error.timestamp).toEqual(expect.any(Number));
		});

		// A Cue agent is spawned outside the ProcessManager, so its failure
		// arrives on its own channel carrying the base agent id.
		it('emits agent:authExpired on the pipeline channel instead', async () => {
			const handler = handlers.get('debug:simulateAuthExpiry');
			await handler!({} as any, {
				processSessionId: 'sess-1',
				agentId: 'codex',
				fromPipeline: true,
			});

			expect(send).toHaveBeenCalledTimes(1);
			const [channel, payload] = send.mock.calls[0];
			expect(channel).toBe('agent:authExpired');
			expect(payload).toMatchObject({
				sessionId: 'sess-1',
				agentId: 'codex',
				fromPipeline: true,
			});
		});

		it('carries the ssh remote through, so a remote login is exercised too', async () => {
			const handler = handlers.get('debug:simulateAuthExpiry');
			await handler!({} as any, {
				processSessionId: 'sess-1-ai-tab-1',
				agentId: 'claude-code',
				sshRemoteId: 'remote-7',
			});

			expect(send.mock.calls[0][2]).toMatchObject({ sshRemoteId: 'remote-7' });
		});

		// The message is what the user reads in the outage card, so it must say
		// the failure was faked rather than look like a real expired token.
		it('marks the message as simulated', async () => {
			const handler = handlers.get('debug:simulateAuthExpiry');
			await handler!({} as any, {
				processSessionId: 'sess-1-ai-tab-1',
				agentId: 'claude-code',
			});

			expect(send.mock.calls[0][2].message).toContain('[simulated]');
		});

		it('fails rather than sending into a torn-down window', async () => {
			mockMainWindow = {
				isDestroyed: () => true,
				webContents: { isDestroyed: () => true, send },
			} as unknown as BrowserWindow;

			const handler = handlers.get('debug:simulateAuthExpiry');
			const result = await handler!({} as any, {
				processSessionId: 'sess-1-ai-tab-1',
				agentId: 'claude-code',
			});

			expect(send).not.toHaveBeenCalled();
			expect(result.success).toBe(false);
		});
	});
});
