/**
 * Tests for quit handler factory.
 *
 * Tests cover:
 * - Factory creates quit handler with setup, isQuitConfirmed, confirmQuit methods
 * - Setup registers IPC handlers and before-quit event
 * - Quit flow intercepts when not confirmed
 * - Quit flow performs cleanup when confirmed
 * - Cleanup handles all resources properly
 */

import { EventEmitter } from 'events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Track event handlers
let beforeQuitHandler: ((event: { preventDefault: () => void }) => void) | null = null;
const ipcHandlers = new Map<string, (...args: unknown[]) => void>();
const ipcInvokeHandlers = new Map<string, (...args: unknown[]) => unknown>();

// Mock app
const mockQuit = vi.fn();
const mockExit = vi.fn();
const mockReleaseSingleInstanceLock = vi.fn();
let mockIsPackaged = true;
const mockAppOn = vi.fn((event: string, handler: (e: { preventDefault: () => void }) => void) => {
	if (event === 'before-quit') {
		beforeQuitHandler = handler;
	}
});

// Mock ipcMain
const mockIpcMainOn = vi.fn((channel: string, handler: (...args: unknown[]) => void) => {
	ipcHandlers.set(channel, handler);
});
const mockIpcMainHandle = vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
	ipcInvokeHandlers.set(channel, handler);
});

vi.mock('electron', () => ({
	app: {
		get isPackaged() {
			return mockIsPackaged;
		},
		on: (...args: unknown[]) => mockAppOn(...args),
		quit: () => mockQuit(),
		exit: (...args: unknown[]) => mockExit(...args),
		releaseSingleInstanceLock: () => mockReleaseSingleInstanceLock(),
	},
	ipcMain: {
		on: (...args: unknown[]) => mockIpcMainOn(...args),
		handle: (...args: unknown[]) => mockIpcMainHandle(...args),
	},
	BrowserWindow: vi.fn(),
}));

// Mock logger
const mockLogger = {
	error: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	debug: vi.fn(),
};

vi.mock('../../../main/utils/logger', () => ({
	logger: mockLogger,
}));

// Mock tunnel-manager for the typeof import
vi.mock('../../../main/tunnel-manager', () => ({
	tunnelManager: {
		stop: vi.fn().mockResolvedValue(undefined),
	},
}));

const markStableLinkOffline = vi.hoisted(() => vi.fn());
vi.mock('../../../main/web-server/live-mode', () => ({
	getLiveModeController: () => ({ markStableLinkOffline }),
}));

// Mock power-manager for the typeof import
vi.mock('../../../main/power-manager', () => ({
	powerManager: {
		clearAllReasons: vi.fn(),
	},
}));

// Mock cue-executor to avoid pulling in agent/parser/SSH dependencies
const mockStopAllCueRuns = vi.fn();
vi.mock('../../../main/cue/cue-executor', () => ({
	stopAllCueRuns: (...args: unknown[]) => mockStopAllCueRuns(...args),
}));

const mockCancelAllGoalVerify = vi.fn();
vi.mock('../../../main/utils/goal-verify-runner', () => ({
	cancelAllGoalVerify: (...args: unknown[]) => mockCancelAllGoalVerify(...args),
}));

// Mock the multi-window persistence helper so we can assert the quit handler
// snapshots the layout during cleanup without exercising the helper internals
// (those are covered by window-state-persistence.test.ts).
const mockSaveAllWindowStates = vi.fn();
vi.mock('../../../main/window-state-persistence', () => ({
	saveAllWindowStates: (...args: unknown[]) => mockSaveAllWindowStates(...args),
}));

// The per-device state store saves behind a short timer, so the quit path has
// to land its last write. Mocked so the assertion is on the call, not on a
// store file (the store has its own tests).
const mockFlushDeviceState = vi.fn();
vi.mock('../../../main/cot-export/config-store', () => ({
	flushCotConfigStoreSync: (...args: unknown[]) => mockFlushDeviceState(...args),
}));

// Dataview indexes hold chokidar watchers and remote pollers; the quit path disposes them.
const mockShutdownDataview = vi.fn().mockResolvedValue(undefined);
vi.mock('../../../main/dataview/dataview-service', () => ({
	shutdownDataviewService: (...args: unknown[]) => mockShutdownDataview(...args),
}));

const mockCaptureMessage = vi.fn().mockResolvedValue(undefined);
const mockFlushSentry = vi.fn().mockResolvedValue(true);
vi.mock('../../../main/utils/sentry', () => ({
	captureException: vi.fn().mockResolvedValue(undefined),
	captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
	flushSentry: (...args: unknown[]) => mockFlushSentry(...args),
}));

// Platform is controllable per-test: the update-install hard-exit applies on
// macOS (Squirrel.Mac/ShipIt) and Linux, while Windows keeps the graceful path.
let mockIsMacOS = true;
let mockIsLinux = false;
vi.mock('../../../shared/platformDetection', () => ({
	isMacOS: () => mockIsMacOS,
	isWindows: () => !mockIsMacOS && !mockIsLinux,
	isLinux: () => mockIsLinux,
}));

describe('app-lifecycle/quit-handler', () => {
	let mockMainWindow: {
		isDestroyed: ReturnType<typeof vi.fn>;
		webContents: EventEmitter & {
			send: ReturnType<typeof vi.fn>;
			isDestroyed: ReturnType<typeof vi.fn>;
		};
	};
	let mockProcessManager: {
		killAll: ReturnType<typeof vi.fn>;
	};
	let mockWebServer: {
		stop: ReturnType<typeof vi.fn>;
	};
	let mockHistoryManager: {
		stopWatching: ReturnType<typeof vi.fn>;
	};
	let mockTunnelManager: {
		stop: ReturnType<typeof vi.fn>;
	};

	let mockPowerManager: {
		clearAllReasons: ReturnType<typeof vi.fn>;
	};

	let deps: {
		getMainWindow: ReturnType<typeof vi.fn>;
		getProcessManager: ReturnType<typeof vi.fn>;
		getWebServer: ReturnType<typeof vi.fn>;
		getHistoryManager: ReturnType<typeof vi.fn>;
		tunnelManager: typeof mockTunnelManager;
		closeStatsDB: ReturnType<typeof vi.fn>;
		closeEmbeddingStore: ReturnType<typeof vi.fn>;
		stopCliWatcher: ReturnType<typeof vi.fn>;
		powerManager: typeof mockPowerManager;
		stopSessionCleanup: ReturnType<typeof vi.fn>;
	};

	beforeEach(() => {
		vi.clearAllMocks();
		beforeQuitHandler = null;
		ipcHandlers.clear();
		mockIsMacOS = true;
		mockIsLinux = false;

		// Stub process.kill so the production hardExit() (SIGKILL to self) never
		// actually terminates the test runner. Restored by vi.restoreAllMocks().
		vi.spyOn(process, 'kill').mockReturnValue(true);

		mockMainWindow = {
			isDestroyed: vi.fn().mockReturnValue(false),
			webContents: Object.assign(new EventEmitter(), {
				send: vi.fn(),
				isDestroyed: vi.fn().mockReturnValue(false),
			}),
		};
		mockProcessManager = {
			killAll: vi.fn(),
		};
		mockWebServer = {
			stop: vi.fn().mockResolvedValue(undefined),
		};
		mockHistoryManager = {
			stopWatching: vi.fn(),
		};
		mockTunnelManager = {
			stop: vi.fn().mockResolvedValue(undefined),
		};
		mockPowerManager = {
			clearAllReasons: vi.fn(),
		};

		deps = {
			getMainWindow: vi.fn().mockReturnValue(mockMainWindow),
			getProcessManager: vi.fn().mockReturnValue(mockProcessManager),
			getWebServer: vi.fn().mockReturnValue(mockWebServer),
			getHistoryManager: vi.fn().mockReturnValue(mockHistoryManager),
			tunnelManager: mockTunnelManager,
			closeStatsDB: vi.fn(),
			closeEmbeddingStore: vi.fn(),
			stopCliWatcher: vi.fn(),
			powerManager: mockPowerManager,
			stopSessionCleanup: vi.fn(),
		};
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('createQuitHandler', () => {
		it('should create quit handler with setup, isQuitConfirmed, confirmQuit methods', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);

			expect(quitHandler).toHaveProperty('setup');
			expect(quitHandler).toHaveProperty('isQuitConfirmed');
			expect(quitHandler).toHaveProperty('confirmQuit');
			expect(typeof quitHandler.setup).toBe('function');
			expect(typeof quitHandler.isQuitConfirmed).toBe('function');
			expect(typeof quitHandler.confirmQuit).toBe('function');
		});

		it('should start with quitConfirmed as false', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);

			expect(quitHandler.isQuitConfirmed()).toBe(false);
		});
	});

	describe('setup', () => {
		it('should register app:quitConfirmed IPC handler', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			expect(ipcHandlers.has('app:quitConfirmed')).toBe(true);
		});

		it('should register app:quitCancelled IPC handler', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			expect(ipcHandlers.has('app:quitCancelled')).toBe(true);
		});

		it('should register app:quitConfirmationPending IPC handler', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			expect(ipcHandlers.has('app:quitConfirmationPending')).toBe(true);
		});

		it('should register before-quit handler on app', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			expect(mockAppOn).toHaveBeenCalledWith('before-quit', expect.any(Function));
			expect(beforeQuitHandler).not.toBeNull();
		});
	});

	describe('quitConfirmed IPC handler', () => {
		it('should set quitConfirmed to true and call app.quit', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const handler = ipcHandlers.get('app:quitConfirmed')!;
			handler();

			expect(quitHandler.isQuitConfirmed()).toBe(true);
			expect(mockQuit).toHaveBeenCalled();
		});

		it('should log quit confirmation', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const handler = ipcHandlers.get('app:quitConfirmed')!;
			handler();

			expect(mockLogger.info).toHaveBeenCalledWith('Quit confirmed by renderer', 'Window');
		});
	});

	describe('quitCancelled IPC handler', () => {
		it('should log quit cancellation', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const handler = ipcHandlers.get('app:quitCancelled')!;
			handler();

			expect(mockLogger.info).toHaveBeenCalledWith('Quit cancelled by renderer', 'Window');
		});
	});

	describe('queue hold relay', () => {
		it('tells every window but the one that set it, and answers a window opened later', async () => {
			const windowOf = (id: number) => ({
				browserWindow: {
					isDestroyed: () => false,
					webContents: { id, isDestroyed: () => false, send: vi.fn() },
				},
			});
			const [setter, other] = [windowOf(1), windowOf(2)];
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			createQuitHandler({
				...deps,
				getWindowRegistry: () => ({ getAppWindows: () => [setter, other] }),
			} as unknown as Parameters<typeof createQuitHandler>[0]).setup();

			ipcHandlers.get('app:setQuitQueueHold')!({ sender: { id: 1 } }, true);

			expect(other.browserWindow.webContents.send).toHaveBeenCalledWith('app:quitQueueHold', true);
			expect(setter.browserWindow.webContents.send).not.toHaveBeenCalled();
			expect(ipcInvokeHandlers.get('app:getQuitQueueHold')!()).toBe(true);

			// Cancel in the other window goes to the owner alone, and releases nothing yet.
			const setHold = ipcHandlers.get('app:setQuitQueueHold')!;
			other.browserWindow.webContents.send.mockClear();
			setHold({ sender: { id: 2 } }, false);
			expect(setter.browserWindow.webContents.send).toHaveBeenCalledWith(
				'app:quitQueueHold',
				false
			);
			expect(other.browserWindow.webContents.send).not.toHaveBeenCalled();
			expect(ipcInvokeHandlers.get('app:getQuitQueueHold')!()).toBe(true);

			setHold({ sender: { id: 1 } }, false);
			expect(other.browserWindow.webContents.send).toHaveBeenCalledWith('app:quitQueueHold', false);
			expect(ipcInvokeHandlers.get('app:getQuitQueueHold')!()).toBe(false);
		});

		it('releases the hold for the window that asks when its owner is gone', async () => {
			const send = vi.fn();
			const left = {
				browserWindow: {
					isDestroyed: () => false,
					webContents: { id: 2, isDestroyed: () => false, send },
				},
			};
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			createQuitHandler({
				...deps,
				getWindowRegistry: () => ({ getAppWindows: () => [left] }),
			} as unknown as Parameters<typeof createQuitHandler>[0]).setup();
			const setHold = ipcHandlers.get('app:setQuitQueueHold')!;
			setHold({ sender: { id: 1 } }, true);

			setHold({ sender: { id: 2 } }, false);
			expect(send).toHaveBeenLastCalledWith('app:quitQueueHold', false);
			expect(ipcInvokeHandlers.get('app:getQuitQueueHold')!()).toBe(false);

			// Not once its save started: the save deadline still quits.
			setHold({ sender: { id: 1 } }, true);
			ipcHandlers.get('app:quitSavePending')!({ sender: { id: 1 } });
			setHold({ sender: { id: 2 } }, false);
			expect(ipcInvokeHandlers.get('app:getQuitQueueHold')!()).toBe(true);

			// Nor for the owner, which asks for it when it reloads during the save.
			setHold({ sender: { id: 1 } }, false);
			expect(ipcInvokeHandlers.get('app:getQuitQueueHold')!()).toBe(true);
		});
	});

	describe('main window close guard', () => {
		async function setupWithClosableWindow() {
			const close = vi.fn();
			deps.getMainWindow.mockReturnValue({ ...mockMainWindow, close });
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			return { quitHandler, close };
		}

		it('asks the renderer before closing, then closes only the window once confirmed', async () => {
			const { quitHandler, close } = await setupWithClosableWindow();

			const first = { preventDefault: vi.fn() };
			quitHandler.handleMainWindowClose(first);
			expect(first.preventDefault).toHaveBeenCalled();
			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('app:requestQuitConfirmation');

			ipcHandlers.get('app:quitConfirmed')!();
			expect(close).toHaveBeenCalledTimes(1);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);

			// The close that confirmation re-issued goes through.
			const confirmed = { preventDefault: vi.fn() };
			quitHandler.handleMainWindowClose(confirmed);
			expect(confirmed.preventDefault).not.toHaveBeenCalled();

			// The pass is one-shot: a later close (a reopened window) asks again.
			const later = { preventDefault: vi.fn() };
			quitHandler.handleMainWindowClose(later);
			expect(later.preventDefault).toHaveBeenCalled();
		});

		it('keeps the window open when the user cancels', async () => {
			const { quitHandler, close } = await setupWithClosableWindow();

			quitHandler.handleMainWindowClose({ preventDefault: vi.fn() });
			ipcHandlers.get('app:quitCancelled')!();
			expect(close).not.toHaveBeenCalled();

			const retry = { preventDefault: vi.fn() };
			quitHandler.handleMainWindowClose(retry);
			expect(retry.preventDefault).toHaveBeenCalled();
			expect(mockMainWindow.webContents.send).toHaveBeenCalledTimes(2);
		});

		it('quits when a quit arrives while a window close is pending', async () => {
			const { quitHandler, close } = await setupWithClosableWindow();

			quitHandler.handleMainWindowClose({ preventDefault: vi.fn() });
			beforeQuitHandler!({ preventDefault: vi.fn() });
			expect(mockMainWindow.webContents.send).toHaveBeenCalledTimes(1);

			ipcHandlers.get('app:quitConfirmed')!();
			expect(mockQuit).toHaveBeenCalled();
			expect(close).not.toHaveBeenCalled();
		});

		it.each(['render-process-gone', 'did-start-loading'])(
			'asks again after the renderer is lost to %s while its modal is open',
			async (rendererEvent) => {
				const { quitHandler } = await setupWithClosableWindow();

				beforeQuitHandler!({ preventDefault: vi.fn() });
				// The modal is up: the dead-renderer timeout is disarmed.
				ipcHandlers.get('app:quitConfirmationPending')!();
				mockMainWindow.webContents.emit(rendererEvent);

				// Without the reset this quit would be swallowed as a duplicate.
				const retry = { preventDefault: vi.fn() };
				beforeQuitHandler!(retry);
				expect(retry.preventDefault).toHaveBeenCalled();
				expect(mockMainWindow.webContents.send).toHaveBeenCalledTimes(2);
				expect(mockQuit).not.toHaveBeenCalled();
				expect(quitHandler.isQuitConfirmed()).toBe(false);
			}
		);

		it('stops watching the renderer once the user answers', async () => {
			await setupWithClosableWindow();

			beforeQuitHandler!({ preventDefault: vi.fn() });
			expect(mockMainWindow.webContents.listenerCount('render-process-gone')).toBe(1);
			expect(mockMainWindow.webContents.listenerCount('did-start-loading')).toBe(1);

			ipcHandlers.get('app:quitCancelled')!();
			expect(mockMainWindow.webContents.listenerCount('render-process-gone')).toBe(0);
			expect(mockMainWindow.webContents.listenerCount('did-start-loading')).toBe(0);
		});

		it('lets the window close during a confirmed quit', async () => {
			const { quitHandler } = await setupWithClosableWindow();

			ipcHandlers.get('app:quitConfirmed')!();
			const event = { preventDefault: vi.fn() };
			quitHandler.handleMainWindowClose(event);
			expect(event.preventDefault).not.toHaveBeenCalled();
		});
	});

	describe('before-quit handler', () => {
		it('should prevent default and ask renderer for confirmation when not confirmed', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			expect(mockEvent.preventDefault).toHaveBeenCalled();
			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('app:requestQuitConfirmation');
		});

		it('should auto-confirm and quit if window is null', async () => {
			deps.getMainWindow.mockReturnValue(null);

			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			expect(mockEvent.preventDefault).toHaveBeenCalled();
			expect(mockQuit).toHaveBeenCalled();
		});

		it('should auto-confirm and quit if window is destroyed', async () => {
			mockMainWindow.isDestroyed.mockReturnValue(true);

			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			expect(mockQuit).toHaveBeenCalled();
		});

		it('holds a Windows or Linux update install until opened remote copies have sent their saved changes, then quits again', async () => {
			mockIsMacOS = false;
			vi.useFakeTimers();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			let landWrites!: () => void;
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				flushPendingRemoteWrites: () => new Promise<void>((resolve) => (landWrites = resolve)),
			});
			quitHandler.setup();
			quitHandler.confirmQuit();

			const first = { preventDefault: vi.fn() };
			beforeQuitHandler!(first);
			expect(first.preventDefault).toHaveBeenCalled();
			// A second quit request while the writes go is held too.
			const reentrant = { preventDefault: vi.fn() };
			beforeQuitHandler!(reentrant);
			expect(reentrant.preventDefault).toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1000);
			expect(mockQuit).not.toHaveBeenCalled();

			landWrites();
			await vi.advanceTimersByTimeAsync(0);
			expect(mockQuit).toHaveBeenCalledTimes(1);
			// The quit it starts runs the graceful teardown the installer handoff needs.
			const again = { preventDefault: vi.fn() };
			beforeQuitHandler!(again);
			expect(again.preventDefault).not.toHaveBeenCalled();
			expect(process.kill).not.toHaveBeenCalled();
			expect(mockExit).not.toHaveBeenCalled();
			// Cleanup ran once, on the first before-quit.
			expect(mockHistoryManager.stopWatching).toHaveBeenCalledTimes(1);
			vi.useRealTimers();
		});

		it('lets a Windows or Linux update install go on after the remote-copy bound runs out', async () => {
			mockIsMacOS = false;
			vi.useFakeTimers();
			const { createQuitHandler, REMOTE_WRITE_FLUSH_MAX_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				flushPendingRemoteWrites: () => new Promise<void>(() => undefined),
			});
			quitHandler.setup();
			quitHandler.confirmQuit();
			beforeQuitHandler!({ preventDefault: vi.fn() });

			await vi.advanceTimersByTimeAsync(REMOTE_WRITE_FLUSH_MAX_MS - 1);
			expect(mockQuit).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(mockQuit).toHaveBeenCalledTimes(1);
			expect(process.kill).not.toHaveBeenCalled();
			vi.useRealTimers();
		});

		it('should hard-exit on the macOS update-install path after the grace window', async () => {
			mockIsMacOS = true;
			vi.useFakeTimers();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			// confirmQuit() is the auto-updater path. On macOS the bundle swap is done
			// by an external ShipIt helper that quitAndInstall already spawned, so we
			// hard-exit rather than risk the graceful-teardown finalizer deadlock that
			// left the app "not responding" after Restart to Update.
			quitHandler.confirmQuit();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			// We hold the loop open and SIGKILL ourselves once the helper has settled.
			expect(mockEvent.preventDefault).toHaveBeenCalled();
			expect(process.kill).not.toHaveBeenCalled();
			vi.advanceTimersByTime(2000);
			expect(process.kill).toHaveBeenCalledWith(process.pid, 'SIGKILL');
			expect(mockExit).not.toHaveBeenCalled();
			vi.useRealTimers();
		});

		it('should hard-exit on the Linux update-install path after the grace window', async () => {
			mockIsMacOS = false;
			mockIsLinux = true;
			vi.useFakeTimers();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			// The Linux updaters finish inside quitAndInstall (package manager run and
			// app.relaunch() armed, or the new AppImage spawned). The graceful quit
			// could be cancelled by a refused window close, leaving Maestro running
			// with the update modal open (#2223), so Linux hard-exits like macOS.
			quitHandler.confirmQuit();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			expect(mockEvent.preventDefault).toHaveBeenCalled();
			expect(mockProcessManager.killAll).toHaveBeenCalled();
			vi.advanceTimersByTime(1999);
			expect(process.kill).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(process.kill).toHaveBeenCalledWith(process.pid, 'SIGKILL');
			expect(mockExit).not.toHaveBeenCalled();
			vi.useRealTimers();
		});

		it('should perform cleanup on the update-install path without force-exiting on Windows', async () => {
			mockIsMacOS = false;
			mockIsLinux = false;
			vi.useFakeTimers();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			// confirmQuit() is the auto-updater path - on Windows the graceful
			// teardown must proceed so the NSIS installer handoff can run.
			quitHandler.confirmQuit();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			// On Windows we must NOT hold the loop open or hard-exit, so the native
			// will-quit/quit teardown can run the installer handoff.
			expect(mockEvent.preventDefault).not.toHaveBeenCalled();
			vi.advanceTimersByTime(60_000);
			expect(mockExit).not.toHaveBeenCalled();
			expect(process.kill).not.toHaveBeenCalled();
			vi.useRealTimers();

			// Should perform cleanup
			expect(mockHistoryManager.stopWatching).toHaveBeenCalled();
			expect(deps.stopCliWatcher).toHaveBeenCalled();
			expect(deps.stopSessionCleanup).toHaveBeenCalled();
			// Cue processes (tracked separately) must be killed before ProcessManager.killAll
			expect(mockStopAllCueRuns).toHaveBeenCalled();
			await vi.waitFor(() => expect(mockCancelAllGoalVerify).toHaveBeenCalled(), { interval: 5 });
			expect(mockProcessManager.killAll).toHaveBeenCalled();
			const cueOrder = mockStopAllCueRuns.mock.invocationCallOrder[0];
			const killOrder = mockProcessManager.killAll.mock.invocationCallOrder[0];
			expect(cueOrder).toBeLessThan(killOrder);
			// clearAllReasons must be called AFTER killAll to prevent late process
			// output from re-arming the sleep blocker
			expect(mockPowerManager.clearAllReasons).toHaveBeenCalled();
			const clearOrder = mockPowerManager.clearAllReasons.mock.invocationCallOrder[0];
			expect(killOrder).toBeLessThan(clearOrder);
			expect(mockTunnelManager.stop).toHaveBeenCalled();
			// The stable link relay hears "offline" before the tunnel goes down.
			expect(markStableLinkOffline).toHaveBeenCalled();
			expect(markStableLinkOffline.mock.invocationCallOrder[0]).toBeLessThan(
				mockTunnelManager.stop.mock.invocationCallOrder[0]
			);
			expect(mockWebServer.stop).toHaveBeenCalled();
			expect(deps.closeStatsDB).toHaveBeenCalled();
			expect(deps.closeEmbeddingStore).toHaveBeenCalled();
		});

		it('releases the data-dir lock last, after the stats database closes', async () => {
			mockIsMacOS = false;
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const releaseDataDirLock = vi.fn();
			const quitHandler = createQuitHandler({
				...deps,
				releaseDataDirLock,
			} as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			quitHandler.confirmQuit();
			beforeQuitHandler!({ preventDefault: vi.fn() });

			expect(releaseDataDirLock).toHaveBeenCalledTimes(1);
			expect(
				(deps.closeStatsDB as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
			).toBeLessThan(releaseDataDirLock.mock.invocationCallOrder[0]);
		});

		it('saves the multi-window layout during cleanup, before processes are torn down', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const fakeStore = { set: vi.fn() };
			const fakeRegistry = { getAll: vi.fn(() => []) };
			const quitHandler = createQuitHandler({
				...deps,
				windowStateStore: fakeStore,
				getWindowRegistry: () => fakeRegistry,
			} as unknown as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			quitHandler.confirmQuit();

			beforeQuitHandler!({ preventDefault: vi.fn() });

			// The layout is snapshotted with the injected store + registry...
			expect(mockSaveAllWindowStates).toHaveBeenCalledWith(fakeStore, fakeRegistry);
			// ...and it happens before ProcessManager.killAll() destroys the windows
			// (whose bounds the snapshot needs to still be valid).
			const saveOrder = mockSaveAllWindowStates.mock.invocationCallOrder[0];
			const killOrder = mockProcessManager.killAll.mock.invocationCallOrder[0];
			expect(saveOrder).toBeLessThan(killOrder);
		});

		it('skips the window-state save when the store/registry are not injected', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			// deps omits windowStateStore / getWindowRegistry (phased rollout).
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			quitHandler.confirmQuit();

			expect(() => beforeQuitHandler!({ preventDefault: vi.fn() })).not.toThrow();
			expect(mockSaveAllWindowStates).not.toHaveBeenCalled();
		});

		it('lands the pending device-state write before processes are torn down, and once more after', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			quitHandler.confirmQuit();

			beforeQuitHandler!({ preventDefault: vi.fn() });

			// Before: nothing further down cleanup can cost the write. After: a
			// line a process printed on its way out can have moved the store again.
			expect(mockFlushDeviceState).toHaveBeenCalledTimes(2);
			const [firstFlush, secondFlush] = mockFlushDeviceState.mock.invocationCallOrder;
			const killOrder = mockProcessManager.killAll.mock.invocationCallOrder[0];
			expect(firstFlush).toBeLessThan(killOrder);
			expect(secondFlush).toBeGreaterThan(killOrder);
		});

		it('takes the sketch rooms offline before any other cleanup', async () => {
			const notifySketchRoomsQuitting = vi.fn();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler({
				...deps,
				notifySketchRoomsQuitting,
			} as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			quitHandler.confirmQuit();

			beforeQuitHandler!({ preventDefault: vi.fn() });

			expect(notifySketchRoomsQuitting).toHaveBeenCalledTimes(1);
			const notified = notifySketchRoomsQuitting.mock.invocationCallOrder[0];
			expect(notified).toBeLessThan(mockHistoryManager.stopWatching.mock.invocationCallOrder[0]);
			expect(notified).toBeLessThan(mockProcessManager.killAll.mock.invocationCallOrder[0]);
		});

		it('finishes cleanup when taking the sketch rooms offline throws', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler({
				...deps,
				notifySketchRoomsQuitting: () => {
					throw new Error('window gone');
				},
			} as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			quitHandler.confirmQuit();

			expect(() => beforeQuitHandler!({ preventDefault: vi.fn() })).not.toThrow();
			expect(mockProcessManager.killAll).toHaveBeenCalled();
			expect(deps.closeStatsDB).toHaveBeenCalled();
		});

		it('disposes the Dataview indexes during cleanup', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			quitHandler.confirmQuit();

			beforeQuitHandler!({ preventDefault: vi.fn() });

			await vi.waitFor(() => {
				expect(mockShutdownDataview).toHaveBeenCalledTimes(1);
			});
		});

		it('finishes cleanup when the device-state write fails', async () => {
			mockFlushDeviceState.mockImplementationOnce(() => {
				throw new Error('ENOSPC');
			});

			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			quitHandler.confirmQuit();

			expect(() => beforeQuitHandler!({ preventDefault: vi.fn() })).not.toThrow();
			expect(mockProcessManager.killAll).toHaveBeenCalled();
			expect(deps.closeStatsDB).toHaveBeenCalled();
		});

		it('should handle null process manager gracefully', async () => {
			deps.getProcessManager.mockReturnValue(null);

			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			quitHandler.confirmQuit();

			const mockEvent = { preventDefault: vi.fn() };

			// Should not throw
			expect(() => beforeQuitHandler!(mockEvent)).not.toThrow();
		});

		it('should handle null web server gracefully', async () => {
			deps.getWebServer.mockReturnValue(null);

			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			quitHandler.confirmQuit();

			const mockEvent = { preventDefault: vi.fn() };

			// Should not throw
			expect(() => beforeQuitHandler!(mockEvent)).not.toThrow();
		});

		it('should force-quit after safety timeout if renderer never responds', async () => {
			vi.useFakeTimers();

			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			// Renderer was asked for confirmation
			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('app:requestQuitConfirmation');
			expect(mockQuit).not.toHaveBeenCalled();

			// Advance past the 5s timeout without renderer responding
			vi.advanceTimersByTime(5000);

			expect(mockQuit).toHaveBeenCalled();
			expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('timed out'), 'Window');

			vi.useRealTimers();
		});

		it('should clear safety timeout when renderer confirms quit', async () => {
			vi.useFakeTimers();

			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			// Renderer confirms before timeout
			const confirmHandler = ipcHandlers.get('app:quitConfirmed')!;
			confirmHandler();

			// mockQuit called once from confirmHandler
			expect(mockQuit).toHaveBeenCalledTimes(1);

			// Advance past timeout - should NOT trigger a second quit
			vi.advanceTimersByTime(5000);
			expect(mockQuit).toHaveBeenCalledTimes(1);

			vi.useRealTimers();
		});

		it('should disarm the safety timeout when the modal is pending without quitting', async () => {
			vi.useFakeTimers();

			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			// Renderer signals the confirmation modal is now showing.
			const pendingHandler = ipcHandlers.get('app:quitConfirmationPending')!;
			pendingHandler();

			// Advance well past the 5s timeout - the app must NOT force-quit while
			// the user is deciding at the open modal.
			vi.advanceTimersByTime(5000);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);

			vi.useRealTimers();
		});

		it('should extend the safety timeout for a pending save and still quit after the deadline', async () => {
			vi.useFakeTimers();

			const { createQuitHandler, QUIT_SAVE_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			// Renderer signals it is saving sessions before confirming quit.
			const savePendingHandler = ipcHandlers.get('app:quitSavePending')!;
			savePendingHandler();

			// Past the initial 5s timeout, past the renderer's 30s cap, and just before
			// main's 35s save deadline: still waiting so the renderer can report a stuck save first.
			vi.advanceTimersByTime(5000);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);

			vi.advanceTimersByTime(30_000 - 5000);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);

			vi.advanceTimersByTime(QUIT_SAVE_TIMEOUT_MS - 30_000 - 1);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);

			// Once the save deadline expires without confirmation, main completes the quit.
			vi.advanceTimersByTime(1);
			expect(mockQuit).toHaveBeenCalledTimes(1);
			expect(quitHandler.isQuitConfirmed()).toBe(true);

			vi.useRealTimers();
		});

		it('should start the save deadline after cancelQuit (Quit when idle) and quit if renderer never confirms', async () => {
			vi.useFakeTimers();

			const { createQuitHandler, QUIT_SAVE_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			// User picked "Quit when idle": modal closes and sends cancelQuit().
			const cancelHandler = ipcHandlers.get('app:quitCancelled')!;
			cancelHandler();

			// Later, the idle watcher invokes saveSessionsAndConfirmQuit().
			const savePendingHandler = ipcHandlers.get('app:quitSavePending')!;
			savePendingHandler();

			vi.advanceTimersByTime(QUIT_SAVE_TIMEOUT_MS - 1);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);

			vi.advanceTimersByTime(1);
			expect(mockQuit).toHaveBeenCalledTimes(1);
			expect(quitHandler.isQuitConfirmed()).toBe(true);

			vi.useRealTimers();
		});

		it('should not extend the save deadline on duplicate app:quitSavePending signals', async () => {
			vi.useFakeTimers();

			const { createQuitHandler, QUIT_SAVE_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const savePendingHandler = ipcHandlers.get('app:quitSavePending')!;
			savePendingHandler();

			vi.advanceTimersByTime(10_000);
			savePendingHandler();

			vi.advanceTimersByTime(QUIT_SAVE_TIMEOUT_MS - 10_000);
			expect(mockQuit).toHaveBeenCalledTimes(1);
			expect(quitHandler.isQuitConfirmed()).toBe(true);

			vi.useRealTimers();
		});

		it('should ignore app:quitSavePending after quit is already confirmed', async () => {
			vi.useFakeTimers();

			const { createQuitHandler, QUIT_SAVE_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			quitHandler.confirmQuit();

			const savePendingHandler = ipcHandlers.get('app:quitSavePending')!;
			savePendingHandler();

			vi.advanceTimersByTime(QUIT_SAVE_TIMEOUT_MS);
			expect(mockQuit).not.toHaveBeenCalled();

			vi.useRealTimers();
		});

		it('should keep the save deadline when a stale app:quitConfirmationPending arrives during save', async () => {
			vi.useFakeTimers();

			const { createQuitHandler, QUIT_SAVE_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const savePendingHandler = ipcHandlers.get('app:quitSavePending')!;
			const modalPendingHandler = ipcHandlers.get('app:quitConfirmationPending')!;
			savePendingHandler();
			modalPendingHandler();

			vi.advanceTimersByTime(QUIT_SAVE_TIMEOUT_MS - 1);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);

			vi.advanceTimersByTime(1);
			expect(mockQuit).toHaveBeenCalledTimes(1);
			expect(quitHandler.isQuitConfirmed()).toBe(true);

			vi.useRealTimers();
		});

		it('should keep the save deadline when a stale app:quitCancelled arrives during save', async () => {
			vi.useFakeTimers();

			const { createQuitHandler, QUIT_SAVE_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const savePendingHandler = ipcHandlers.get('app:quitSavePending')!;
			const cancelHandler = ipcHandlers.get('app:quitCancelled')!;
			savePendingHandler();
			cancelHandler();

			vi.advanceTimersByTime(QUIT_SAVE_TIMEOUT_MS - 1);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);

			vi.advanceTimersByTime(1);
			expect(mockQuit).toHaveBeenCalledTimes(1);
			expect(quitHandler.isQuitConfirmed()).toBe(true);

			vi.useRealTimers();
		});

		it('should clear safety timeout when renderer cancels quit', async () => {
			vi.useFakeTimers();

			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			// Renderer cancels
			const cancelHandler = ipcHandlers.get('app:quitCancelled')!;
			cancelHandler();

			// Advance past timeout - should NOT force quit
			vi.advanceTimersByTime(5000);
			expect(mockQuit).not.toHaveBeenCalled();

			vi.useRealTimers();
		});

		it('should work without stopCliWatcher dependency', async () => {
			const depsWithoutCliWatcher = { ...deps };
			delete depsWithoutCliWatcher.stopCliWatcher;

			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(
				depsWithoutCliWatcher as Parameters<typeof createQuitHandler>[0]
			);
			quitHandler.setup();
			quitHandler.confirmQuit();

			const mockEvent = { preventDefault: vi.fn() };

			// Should not throw
			expect(() => beforeQuitHandler!(mockEvent)).not.toThrow();
		});

		it('should hold the loop open and hard-exit after the grace window on a user quit', async () => {
			vi.useFakeTimers();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			// User-quit path: renderer confirms via the IPC handler (NOT confirmQuit,
			// which is reserved for the auto-updater). This sets quitConfirmed=true
			// and calls app.quit(), which re-emits before-quit.
			ipcHandlers.get('app:quitConfirmed')!();

			const mockEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(mockEvent);

			// Cleanup ran...
			expect(mockHistoryManager.stopWatching).toHaveBeenCalled();
			expect(mockProcessManager.killAll).toHaveBeenCalled();
			// ...the loop is held open so the watchdog timer can fire...
			expect(mockEvent.preventDefault).toHaveBeenCalled();
			expect(process.kill).not.toHaveBeenCalled();

			// ...and after the grace window we hard-exit via SIGKILL to self,
			// bypassing the native teardown that deadlocks on addon TSFN finalizers.
			vi.advanceTimersByTime(750);
			expect(process.kill).toHaveBeenCalledWith(process.pid, 'SIGKILL');
			// app.exit() must NOT be used on this path - it runs FreeEnvironment and
			// can deadlock; it is only the fallback if process.kill throws.
			expect(mockExit).not.toHaveBeenCalled();

			vi.useRealTimers();
		});

		it('holds the hard exit until opened remote copies have sent their saved changes', async () => {
			vi.useFakeTimers();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			let landWrites!: () => void;
			const flushPendingRemoteWrites = vi.fn(
				() => new Promise<void>((resolve) => (landWrites = resolve))
			);
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				flushPendingRemoteWrites,
			});
			quitHandler.setup();
			ipcHandlers.get('app:quitConfirmed')!();
			beforeQuitHandler!({ preventDefault: vi.fn() });

			await vi.advanceTimersByTimeAsync(750);
			expect(flushPendingRemoteWrites).toHaveBeenCalledTimes(1);
			expect(process.kill).not.toHaveBeenCalled();

			landWrites();
			await vi.advanceTimersByTimeAsync(0);
			expect(process.kill).toHaveBeenCalledWith(process.pid, 'SIGKILL');
			vi.useRealTimers();
		});

		it('holds a second quit request behind the remote-copy wait too', async () => {
			vi.useFakeTimers();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				flushPendingRemoteWrites: () => new Promise<void>(() => undefined),
			});
			quitHandler.setup();
			ipcHandlers.get('app:quitConfirmed')!();
			beforeQuitHandler!({ preventDefault: vi.fn() });
			await vi.advanceTimersByTimeAsync(1000);

			const again = { preventDefault: vi.fn() };
			beforeQuitHandler!(again);
			expect(again.preventDefault).toHaveBeenCalled();
			expect(process.kill).not.toHaveBeenCalled();
			vi.useRealTimers();
		});

		it('stops waiting for remote copy writes after the bound', async () => {
			vi.useFakeTimers();
			const { createQuitHandler, REMOTE_WRITE_FLUSH_MAX_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				// A dead connection: the writes never settle.
				flushPendingRemoteWrites: () => new Promise<void>(() => undefined),
			});
			quitHandler.setup();
			ipcHandlers.get('app:quitConfirmed')!();
			beforeQuitHandler!({ preventDefault: vi.fn() });

			await vi.advanceTimersByTimeAsync(REMOTE_WRITE_FLUSH_MAX_MS - 1);
			expect(process.kill).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(process.kill).toHaveBeenCalledWith(process.pid, 'SIGKILL');
			vi.useRealTimers();
		});

		it('names the remote copies still not sent when it stops waiting, and tells Sentry only how many', async () => {
			vi.useFakeTimers();
			const { createQuitHandler, REMOTE_WRITE_FLUSH_MAX_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			const unsent = ['/home/me/notes.md (SSH remote r1)'];
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				flushPendingRemoteWrites: () => new Promise<void>(() => undefined),
				listPendingRemoteWrites: () => unsent,
			});
			quitHandler.setup();
			ipcHandlers.get('app:quitConfirmed')!();
			beforeQuitHandler!({ preventDefault: vi.fn() });

			await vi.advanceTimersByTimeAsync(REMOTE_WRITE_FLUSH_MAX_MS);
			expect(mockLogger.warn).toHaveBeenCalledWith(
				'Quit stopped waiting for remote copy writes',
				'Shutdown',
				expect.objectContaining({ unsent })
			);
			// A message, not an exception, and never the user's paths.
			expect(mockCaptureMessage).toHaveBeenCalledWith(
				'Quit stopped waiting for remote copy writes',
				'warning',
				{ waitedMs: REMOTE_WRITE_FLUSH_MAX_MS, unsentCount: 1 }
			);
			vi.useRealTimers();
		});

		it('gives the Sentry report a bounded chance to be sent before the hard exit', async () => {
			vi.useFakeTimers();
			const { createQuitHandler, REMOTE_WRITE_FLUSH_MAX_MS, REMOTE_WRITE_REPORT_MAX_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			let sent!: (value: boolean) => void;
			mockFlushSentry.mockImplementationOnce(
				() => new Promise<boolean>((resolve) => (sent = resolve))
			);
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				flushPendingRemoteWrites: () => new Promise<void>(() => undefined),
				listPendingRemoteWrites: () => ['/home/me/notes.md (SSH remote r1)'],
			});
			quitHandler.setup();
			ipcHandlers.get('app:quitConfirmed')!();
			beforeQuitHandler!({ preventDefault: vi.fn() });

			await vi.advanceTimersByTimeAsync(REMOTE_WRITE_FLUSH_MAX_MS);
			// The report was queued and is being sent: the hard exit waits for it.
			expect(mockFlushSentry).toHaveBeenCalledWith(REMOTE_WRITE_REPORT_MAX_MS);
			expect(process.kill).not.toHaveBeenCalled();
			sent(true);
			await vi.advanceTimersByTimeAsync(0);
			expect(process.kill).toHaveBeenCalledWith(process.pid, 'SIGKILL');
			vi.useRealTimers();
		});

		it('keeps waiting for the Sentry report when the writes land while it is being sent', async () => {
			vi.useFakeTimers();
			const { createQuitHandler, REMOTE_WRITE_FLUSH_MAX_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			let sent!: (value: boolean) => void;
			mockFlushSentry.mockImplementationOnce(
				() => new Promise<boolean>((resolve) => (sent = resolve))
			);
			let landWrites!: () => void;
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				flushPendingRemoteWrites: () => new Promise<void>((resolve) => (landWrites = resolve)),
			});
			quitHandler.setup();
			ipcHandlers.get('app:quitConfirmed')!();
			beforeQuitHandler!({ preventDefault: vi.fn() });

			await vi.advanceTimersByTimeAsync(REMOTE_WRITE_FLUSH_MAX_MS);
			expect(mockFlushSentry).toHaveBeenCalled();
			// The writes land after the bound, while the report is still going out.
			landWrites();
			await vi.advanceTimersByTimeAsync(0);
			expect(process.kill).not.toHaveBeenCalled();
			sent(true);
			await vi.advanceTimersByTimeAsync(0);
			expect(process.kill).toHaveBeenCalledWith(process.pid, 'SIGKILL');
			vi.useRealTimers();
		});

		it('does not wait for the Sentry report past its own bound', async () => {
			vi.useFakeTimers();
			const { createQuitHandler, REMOTE_WRITE_FLUSH_MAX_MS, REMOTE_WRITE_REPORT_MAX_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			mockFlushSentry.mockImplementationOnce(() => new Promise<boolean>(() => undefined));
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				flushPendingRemoteWrites: () => new Promise<void>(() => undefined),
			});
			quitHandler.setup();
			ipcHandlers.get('app:quitConfirmed')!();
			beforeQuitHandler!({ preventDefault: vi.fn() });

			await vi.advanceTimersByTimeAsync(REMOTE_WRITE_FLUSH_MAX_MS + REMOTE_WRITE_REPORT_MAX_MS - 1);
			expect(process.kill).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(process.kill).toHaveBeenCalledWith(process.pid, 'SIGKILL');
			vi.useRealTimers();
		});

		it('says nothing to Sentry when the remote copy writes land in time', async () => {
			vi.useFakeTimers();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				flushPendingRemoteWrites: async () => undefined,
				listPendingRemoteWrites: () => [],
			});
			quitHandler.setup();
			ipcHandlers.get('app:quitConfirmed')!();
			beforeQuitHandler!({ preventDefault: vi.fn() });
			await vi.advanceTimersByTimeAsync(10_000);
			expect(mockCaptureMessage).not.toHaveBeenCalled();
			vi.useRealTimers();
		});

		it('should not run cleanup or arm the timer twice on a re-entrant before-quit', async () => {
			vi.useFakeTimers();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();
			ipcHandlers.get('app:quitConfirmed')!();

			beforeQuitHandler!({ preventDefault: vi.fn() });
			// A second before-quit emit (e.g. another path calling app.quit) must be a no-op.
			beforeQuitHandler!({ preventDefault: vi.fn() });

			expect(mockHistoryManager.stopWatching).toHaveBeenCalledTimes(1);
			expect(mockProcessManager.killAll).toHaveBeenCalledTimes(1);

			vi.advanceTimersByTime(750);
			// Only one timer was armed despite two emits.
			expect(process.kill).toHaveBeenCalledTimes(1);

			vi.useRealTimers();
		});
	});

	describe('confirmQuit', () => {
		it('should set quitConfirmed to true', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');

			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);

			expect(quitHandler.isQuitConfirmed()).toBe(false);
			quitHandler.confirmQuit();
			expect(quitHandler.isQuitConfirmed()).toBe(true);
		});
	});

	describe('resolveRelaunchCommand', () => {
		it('uses APPIMAGE on Linux when running as an AppImage', async () => {
			const { resolveRelaunchCommand } = await import('../../../main/app-lifecycle/quit-handler');
			expect(
				resolveRelaunchCommand({
					platform: 'linux',
					execPath: '/tmp/.mount_Maestro123/maestro',
					appImage: '/home/user/Applications/Maestro.AppImage',
					appDir: '/tmp/.mount_Maestro123',
					argv: ['--foo', '--updated'],
				})
			).toEqual({
				command: '/home/user/Applications/Maestro.AppImage',
				args: ['--foo'],
				targetPath: '/home/user/Applications/Maestro.AppImage',
			});
		});

		it('ignores APPIMAGE on Linux when APPDIR is missing or does not contain execPath', async () => {
			const { resolveRelaunchCommand } = await import('../../../main/app-lifecycle/quit-handler');
			expect(
				resolveRelaunchCommand({
					platform: 'linux',
					execPath: '/usr/bin/maestro',
					appImage: '/home/user/Applications/Other.AppImage',
					appDir: undefined,
					argv: ['--flag'],
				})
			).toEqual({
				command: '/usr/bin/maestro',
				args: ['--flag'],
				targetPath: '/usr/bin/maestro',
			});
			expect(
				resolveRelaunchCommand({
					platform: 'linux',
					execPath: '/usr/bin/maestro',
					appImage: '/home/user/Applications/Other.AppImage',
					appDir: '/tmp/.mount_Other123',
					argv: ['--flag'],
				})
			).toEqual({
				command: '/usr/bin/maestro',
				args: ['--flag'],
				targetPath: '/usr/bin/maestro',
			});
		});

		it('uses execPath on Linux when not running as an AppImage', async () => {
			const { resolveRelaunchCommand } = await import('../../../main/app-lifecycle/quit-handler');
			expect(
				resolveRelaunchCommand({
					platform: 'linux',
					execPath: '/usr/bin/maestro',
					appImage: '',
					argv: ['--flag'],
				})
			).toEqual({
				command: '/usr/bin/maestro',
				args: ['--flag'],
				targetPath: '/usr/bin/maestro',
			});
		});

		it('drops --attach-host, so restarting an attached app takes the host over', async () => {
			const { resolveRelaunchCommand } = await import('../../../main/app-lifecycle/quit-handler');
			expect(
				resolveRelaunchCommand({
					platform: 'linux',
					execPath: '/usr/bin/maestro',
					appImage: '',
					argv: ['--flag', '--attach-host'],
				}).args
			).toEqual(['--flag']);
		});

		it('drops maestro:// and maestro: deep link URLs from relaunch args while keeping persistent flags like --lite', async () => {
			const { resolveRelaunchCommand } = await import('../../../main/app-lifecycle/quit-handler');
			expect(
				resolveRelaunchCommand({
					platform: 'linux',
					execPath: '/usr/bin/maestro',
					appImage: '',
					argv: ['--lite', '--updated', 'maestro://run/secret-token-12345', 'maestro:session/abc'],
				})
			).toEqual({
				command: '/usr/bin/maestro',
				args: ['--lite'],
				targetPath: '/usr/bin/maestro',
			});
			expect(
				resolveRelaunchCommand({
					platform: 'darwin',
					execPath: '/Applications/Maestro.app/Contents/MacOS/Maestro',
					argv: ['--lite', 'maestro://run/secret-token-12345'],
				})
			).toEqual({
				command: '/usr/bin/open',
				args: ['-n', '/Applications/Maestro.app', '--args', '--lite'],
				targetPath: '/Applications/Maestro.app',
			});
		});

		it('uses PORTABLE_EXECUTABLE_FILE on Windows portable builds and execPath otherwise', async () => {
			const { resolveRelaunchCommand } = await import('../../../main/app-lifecycle/quit-handler');
			expect(
				resolveRelaunchCommand({
					platform: 'win32',
					execPath: 'C:\\Users\\user\\AppData\\Local\\Temp\\2xyz\\Maestro.exe',
					portableExecutableFile: 'C:\\Tools\\Maestro-Portable.exe',
					argv: ['--lite', '--updated', 'maestro:run/secret-token'],
				})
			).toEqual({
				command: 'C:\\Tools\\Maestro-Portable.exe',
				args: ['--lite'],
				targetPath: 'C:\\Tools\\Maestro-Portable.exe',
			});

			expect(
				resolveRelaunchCommand({
					platform: 'win32',
					execPath: 'C:\\Program Files\\Maestro\\Maestro.exe',
					portableExecutableFile: '',
					argv: ['--lite'],
				})
			).toEqual({
				command: 'C:\\Program Files\\Maestro\\Maestro.exe',
				args: ['--lite'],
				targetPath: 'C:\\Program Files\\Maestro\\Maestro.exe',
			});
		});

		it('uses open -n on the .app bundle on macOS', async () => {
			const { resolveRelaunchCommand } = await import('../../../main/app-lifecycle/quit-handler');
			expect(
				resolveRelaunchCommand({
					platform: 'darwin',
					execPath: '/Applications/Maestro.app/Contents/MacOS/Maestro',
					argv: [],
				})
			).toEqual({
				command: '/usr/bin/open',
				args: ['-n', '/Applications/Maestro.app'],
				targetPath: '/Applications/Maestro.app',
			});
			expect(
				resolveRelaunchCommand({
					platform: 'darwin',
					execPath: '/Applications/Maestro.app/Contents/MacOS/Maestro',
					argv: ['--updated', '--debug'],
				})
			).toEqual({
				command: '/usr/bin/open',
				args: ['-n', '/Applications/Maestro.app', '--args', '--debug'],
				targetPath: '/Applications/Maestro.app',
			});
		});
	});

	describe('app:relaunch', () => {
		beforeEach(() => {
			mockIsPackaged = true;
			mockReleaseSingleInstanceLock.mockReset();
			ipcInvokeHandlers.clear();
		});

		it('refuses to relaunch in an unpackaged dev build', async () => {
			mockIsPackaged = false;
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			const can = ipcInvokeHandlers.get('app:canRelaunch')!();
			expect(can).toEqual({
				success: false,
				error: 'Restarting Maestro into a new build is only available in packaged builds.',
			});

			const result = ipcInvokeHandlers.get('app:relaunch')!();
			expect(result).toEqual({
				success: false,
				error: 'Restarting Maestro into a new build is only available in packaged builds.',
			});
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);
		});

		it('clears the pending save timer when app:relaunch is refused so the app does not quit', async () => {
			vi.useFakeTimers();
			mockIsPackaged = false;
			const { createQuitHandler, QUIT_SAVE_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			ipcHandlers.get('app:quitSavePending')!();
			const result = ipcInvokeHandlers.get('app:relaunch')!();
			expect(result).toMatchObject({ success: false });

			vi.advanceTimersByTime(QUIT_SAVE_TIMEOUT_MS + 1000);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);
			vi.useRealTimers();
		});

		it('refuses before quitting and clears pending save timer when the launch target is missing', async () => {
			vi.useFakeTimers();
			const { createQuitHandler, QUIT_SAVE_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				checkRelaunchTarget: (targetPath) => ({
					success: false,
					error: `Cannot restart: launch target was not found (${targetPath}).`,
				}),
			});
			quitHandler.setup();

			expect(ipcInvokeHandlers.get('app:canRelaunch')!()).toMatchObject({
				success: false,
				error: expect.stringContaining('not found'),
			});

			ipcHandlers.get('app:quitSavePending')!();
			const result = ipcInvokeHandlers.get('app:relaunch')!();
			expect(result).toMatchObject({
				success: false,
				error: expect.stringContaining('not found'),
			});

			vi.advanceTimersByTime(QUIT_SAVE_TIMEOUT_MS + 1000);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);
			vi.useRealTimers();
		});

		it('releases the single-instance lock, spawns the replacement, then hard-exits', async () => {
			vi.useFakeTimers();
			const order: string[] = [];
			mockReleaseSingleInstanceLock.mockImplementation(() => order.push('release-lock'));
			const spawnRelaunch = vi.fn(() => order.push('spawn'));
			vi.mocked(process.kill).mockImplementation(() => {
				order.push('hard-exit');
				return true;
			});

			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				checkRelaunchTarget: () => ({ success: true }),
				spawnRelaunch,
			});
			quitHandler.setup();

			const result = ipcInvokeHandlers.get('app:relaunch')!();
			expect(result).toEqual({ success: true });
			expect(mockQuit).toHaveBeenCalledTimes(1);

			beforeQuitHandler!({ preventDefault: vi.fn() });
			expect(spawnRelaunch).not.toHaveBeenCalled();

			vi.advanceTimersByTime(750);
			expect(order).toEqual(['release-lock', 'spawn', 'hard-exit']);

			vi.useRealTimers();
		});

		it('quits without relaunching when a user quit arrived during restart preparation', async () => {
			vi.useFakeTimers();
			const spawnRelaunch = vi.fn();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				checkRelaunchTarget: () => ({ success: true }),
				spawnRelaunch,
			});
			quitHandler.setup();

			// Restart prep is saving when the user presses Cmd+Q: the quit is queued.
			ipcHandlers.get('app:quitSavePending')!({ sender: { id: 1 } }, { restartPrep: true });
			const queuedQuit = { preventDefault: vi.fn() };
			beforeQuitHandler!(queuedQuit);
			expect(queuedQuit.preventDefault).toHaveBeenCalledTimes(1);
			expect(mockMainWindow.webContents.send).not.toHaveBeenCalled();

			// The restart then commits: the queued quit wins, so the app quits only.
			const result = ipcInvokeHandlers.get('app:relaunch')!();
			expect(result).toEqual({ success: true });
			expect(mockQuit).toHaveBeenCalledTimes(1);
			expect(quitHandler.isQuitConfirmed()).toBe(true);

			beforeQuitHandler!({ preventDefault: vi.fn() });
			vi.advanceTimersByTime(750);
			expect(spawnRelaunch).not.toHaveBeenCalled();
			expect(mockReleaseSingleInstanceLock).not.toHaveBeenCalled();
			expect(process.kill).toHaveBeenCalled();
			expect(mockMainWindow.webContents.send).not.toHaveBeenCalled();

			vi.useRealTimers();
		});

		it('still relaunches when only a main-window close arrived during restart preparation', async () => {
			vi.useFakeTimers();
			const spawnRelaunch = vi.fn();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				checkRelaunchTarget: () => ({ success: true }),
				spawnRelaunch,
			});
			quitHandler.setup();

			ipcHandlers.get('app:quitSavePending')!({ sender: { id: 1 } }, { restartPrep: true });
			quitHandler.handleMainWindowClose({ preventDefault: vi.fn() });

			expect(ipcInvokeHandlers.get('app:relaunch')!()).toEqual({ success: true });
			beforeQuitHandler!({ preventDefault: vi.fn() });
			vi.advanceTimersByTime(750);
			expect(spawnRelaunch).toHaveBeenCalledTimes(1);

			vi.useRealTimers();
		});

		it('disarms the save deadline when app:quitSaveCancelled arrives', async () => {
			vi.useFakeTimers();
			const { createQuitHandler, QUIT_SAVE_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			ipcHandlers.get('app:quitSavePending')!({ sender: { id: 1 } }, { restartPrep: true });
			ipcHandlers.get('app:quitSaveCancelled')!({ sender: { id: 1 } });

			vi.advanceTimersByTime(QUIT_SAVE_TIMEOUT_MS + 1000);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(mockMainWindow.webContents.send).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);
			vi.useRealTimers();
		});

		it('replays a user quit or main-window close that arrived during the save when app:quitSaveCancelled arrives', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			// Deferred restart arms save pending, then user closes the main window and presses Cmd+Q.
			ipcHandlers.get('app:quitSavePending')!({ sender: { id: 1 } }, { restartPrep: true });
			const closeEvent = { preventDefault: vi.fn() };
			quitHandler.handleMainWindowClose(closeEvent);
			expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1);
			expect(mockMainWindow.webContents.send).not.toHaveBeenCalled();

			const quitEvent = { preventDefault: vi.fn() };
			beforeQuitHandler!(quitEvent);
			expect(quitEvent.preventDefault).toHaveBeenCalledTimes(1);

			ipcHandlers.get('app:quitSaveCancelled')!({ sender: { id: 1 } });
			expect(mockMainWindow.webContents.send).toHaveBeenCalledTimes(1);
			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('app:requestQuitConfirmation');

			// Confirming the replayed request quits the app (quit upgraded close-window).
			ipcHandlers.get('app:quitConfirmed')!();
			expect(mockQuit).toHaveBeenCalledTimes(1);
		});

		it('replays a main-window close intent when only close arrived during the save', async () => {
			const close = vi.fn();
			deps.getMainWindow.mockReturnValue({ ...mockMainWindow, close });
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			ipcHandlers.get('app:quitSavePending')!({ sender: { id: 1 } }, { restartPrep: true });
			const closeEvent = { preventDefault: vi.fn() };
			quitHandler.handleMainWindowClose(closeEvent);
			expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1);

			ipcHandlers.get('app:quitSaveCancelled')!({ sender: { id: 1 } });
			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('app:requestQuitConfirmation');

			ipcHandlers.get('app:quitConfirmed')!();
			expect(close).toHaveBeenCalledTimes(1);
			expect(mockQuit).not.toHaveBeenCalled();
		});

		it('replays a queued user quit when the final app:relaunch check refuses', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				checkRelaunchTarget: () => ({ success: false, error: 'Target missing.' }),
			});
			quitHandler.setup();

			ipcHandlers.get('app:quitSavePending')!();
			beforeQuitHandler!({ preventDefault: vi.fn() });
			expect(mockMainWindow.webContents.send).not.toHaveBeenCalled();

			const result = ipcInvokeHandlers.get('app:relaunch')!();
			expect(result).toMatchObject({ success: false });
			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('app:requestQuitConfirmation');
		});

		it('tracks isRestartCommitted and clears it on resetInstallConfirmation', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);

			expect(quitHandler.isRestartCommitted()).toBe(false);
			quitHandler.confirmQuit();
			expect(quitHandler.isRestartCommitted()).toBe(true);
			expect(quitHandler.isQuitConfirmed()).toBe(true);

			quitHandler.resetInstallConfirmation();
			expect(quitHandler.isRestartCommitted()).toBe(false);
			expect(quitHandler.isQuitConfirmed()).toBe(false);
		});

		it('app:restartPrepPending replaces the forced-quit deadline with an abort-only deadline and replays queued quit', async () => {
			vi.useFakeTimers();
			const { createQuitHandler, RESTART_PREP_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			ipcHandlers.get('app:quitSavePending')!({ sender: { id: 1 } }, { restartPrep: true });
			ipcHandlers.get('app:restartPrepPending')!({ sender: { id: 1 } });

			// User presses Cmd+Q while post-flush checks are still running.
			beforeQuitHandler!({ preventDefault: vi.fn() });
			expect(mockMainWindow.webContents.send).not.toHaveBeenCalled();

			// Advance past the prep deadline: Maestro must NOT force-quit without relaunching,
			// and the queued user quit must be replayed to the renderer.
			vi.advanceTimersByTime(RESTART_PREP_TIMEOUT_MS + 1000);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);
			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('app:requestQuitConfirmation');
			vi.useRealTimers();
		});

		it('refuses app:relaunch as busy when main-side work (Cue or command-card) is active and replays a queued user quit', async () => {
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler({
				...(deps as Parameters<typeof createQuitHandler>[0]),
				getActiveWorkReason: () => 'A shell command is currently active.',
			});
			quitHandler.setup();

			ipcHandlers.get('app:quitSavePending')!();
			beforeQuitHandler!({ preventDefault: vi.fn() });

			const result = ipcInvokeHandlers.get('app:relaunch')!();
			expect(result).toEqual({
				success: false,
				busy: true,
				work: true,
				error: 'A shell command is currently active.',
			});
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isRestartCommitted()).toBe(false);
			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('app:requestQuitConfirmation');
		});

		it('ignores app:restartPrepPending and app:quitSaveCancelled during an ordinary user quit save or from another sender', async () => {
			vi.useFakeTimers();
			const { createQuitHandler, QUIT_SAVE_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			// Ordinary user quit save (restartPrep is NOT set), owned by sender 1.
			ipcHandlers.get('app:quitSavePending')!({ sender: { id: 1 } });
			// Another window (sender 2) and even sender 1 cannot swap or cancel a user quit save.
			ipcHandlers.get('app:restartPrepPending')!({ sender: { id: 2 } });
			ipcHandlers.get('app:restartPrepPending')!({ sender: { id: 1 } });
			ipcHandlers.get('app:quitSaveCancelled')!({ sender: { id: 2 } });
			ipcHandlers.get('app:quitSaveCancelled')!({ sender: { id: 1 } });

			// The force-quit save deadline must still fire and quit the app.
			vi.advanceTimersByTime(QUIT_SAVE_TIMEOUT_MS + 100);
			expect(mockQuit).toHaveBeenCalledTimes(1);
			vi.useRealTimers();
		});

		it('does not force-quit when a restart-prep save times out before restartPrepPending', async () => {
			vi.useFakeTimers();
			const { createQuitHandler, QUIT_SAVE_TIMEOUT_MS, RESTART_PREP_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			ipcHandlers.get('app:quitSavePending')!({ sender: { id: 1 } }, { restartPrep: true });

			vi.advanceTimersByTime(Math.max(QUIT_SAVE_TIMEOUT_MS, RESTART_PREP_TIMEOUT_MS) + 1000);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(quitHandler.isQuitConfirmed()).toBe(false);
			expect(quitHandler.isRestartCommitted()).toBe(false);
			// Pending state was cleared so a subsequent quit prompts normally.
			beforeQuitHandler!({ preventDefault: vi.fn() });
			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('app:requestQuitConfirmation');
			vi.useRealTimers();
		});

		it('replays a queued quit when a restart-prep save times out before restartPrepPending', async () => {
			vi.useFakeTimers();
			const { createQuitHandler, RESTART_PREP_TIMEOUT_MS } =
				await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			ipcHandlers.get('app:quitSavePending')!({ sender: { id: 1 } }, { restartPrep: true });
			beforeQuitHandler!({ preventDefault: vi.fn() });
			expect(mockMainWindow.webContents.send).not.toHaveBeenCalled();

			vi.advanceTimersByTime(RESTART_PREP_TIMEOUT_MS + 1000);
			expect(mockQuit).not.toHaveBeenCalled();
			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('app:requestQuitConfirmation');
			vi.useRealTimers();
		});

		it('isolates restart-prep save signals to the owning sender', async () => {
			vi.useFakeTimers();
			const { createQuitHandler } = await import('../../../main/app-lifecycle/quit-handler');
			const quitHandler = createQuitHandler(deps as Parameters<typeof createQuitHandler>[0]);
			quitHandler.setup();

			ipcHandlers.get('app:quitSavePending')!({ sender: { id: 1 } }, { restartPrep: true });
			// Queue a user quit during the save.
			beforeQuitHandler!({ preventDefault: vi.fn() });
			expect(mockMainWindow.webContents.send).not.toHaveBeenCalled();

			// Sender 2 cannot advance or cancel sender 1's restart-prep save.
			ipcHandlers.get('app:restartPrepPending')!({ sender: { id: 2 } });
			ipcHandlers.get('app:quitSaveCancelled')!({ sender: { id: 2 } });
			expect(mockMainWindow.webContents.send).not.toHaveBeenCalled();

			// Sender 1 can advance and cancel its own restart-prep save, replaying the queued quit.
			ipcHandlers.get('app:restartPrepPending')!({ sender: { id: 1 } });
			ipcHandlers.get('app:quitSaveCancelled')!({ sender: { id: 1 } });
			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('app:requestQuitConfirmation');
			expect(quitHandler.isQuitConfirmed()).toBe(false);
			vi.useRealTimers();
		});
	});
});
