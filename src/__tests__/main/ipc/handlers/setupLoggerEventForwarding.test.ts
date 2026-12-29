/**
 * Tests for setupLoggerEventForwarding.
 *
 * Verifies that log entries are coalesced into batches and forwarded over
 * the `logger:newLogBatch` IPC channel, instead of one IPC send per entry.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

// Replace the real logger with an EventEmitter so we can drive `newLog`
// events from the tests. Must be hoisted before importing the module under test.
vi.mock('../../../../main/utils/logger', () => {
	const emitter = new EventEmitter();
	return {
		logger: emitter,
	};
});

// Mock the web-desktop bridge fanout so we can assert log batches reach
// browser clients even when no desktop window is available.
const { mockBroadcastBridgeEvent } = vi.hoisted(() => ({
	mockBroadcastBridgeEvent: vi.fn(),
}));
vi.mock('../../../../main/web-server/handlers/bridgeHandlers', () => ({
	broadcastBridgeEvent: mockBroadcastBridgeEvent,
}));

// Lightweight mocks for unrelated modules pulled in transitively by system.ts.
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

vi.mock('../../../../main/utils/shellDetector', () => ({ detectShells: vi.fn() }));
vi.mock('../../../../main/utils/cliDetection', () => ({
	isCloudflaredInstalled: vi.fn(),
	resolveSshPath: vi.fn(),
}));
vi.mock('../../../../main/utils/execFile', () => ({ execFileNoThrow: vi.fn() }));
vi.mock('../../../../main/update-checker', () => ({ checkForUpdates: vi.fn() }));
vi.mock('../../../../main/auto-updater', () => ({ setAllowPrerelease: vi.fn() }));
vi.mock('../../../../main/tunnel-manager', () => ({
	tunnelManager: {
		start: vi.fn(),
		stop: vi.fn(),
		getStatus: vi.fn(),
		onEstablished: vi.fn(),
		onStateChanged: vi.fn(),
	},
}));
vi.mock('../../../../main/web-server', () => ({ WebServer: class {} }));
vi.mock('../../../../main/power-manager', () => ({
	powerManager: { keepAwake: vi.fn(), allowSleep: vi.fn() },
}));

import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import { setupLoggerEventForwarding } from '../../../../main/ipc/handlers/system';
import { logger } from '../../../../main/utils/logger';

const FLUSH_INTERVAL_MS = 50;
const ipc = createIpcMainHarness(ipcMain);

describe('setupLoggerEventForwarding', () => {
	let mainWindow: {
		isDestroyed: () => boolean;
		webContents: { isDestroyed: () => boolean; send: ReturnType<typeof vi.fn> };
	};

	const subscribeWindow = (id = 1) => {
		const destroyedListeners: Array<() => void> = [];
		const sender = {
			id,
			once: vi.fn((event: string, fn: () => void) => {
				if (event === 'destroyed') destroyedListeners.push(fn);
			}),
		};
		ipc.listeners.get('logger:subscribe')?.({ sender });
		return {
			unsubscribe: () => ipc.listeners.get('logger:unsubscribe')?.({ sender }),
			destroy: () => {
				for (const fn of destroyedListeners.splice(0)) fn();
			},
		};
	};

	beforeEach(() => {
		vi.useFakeTimers();
		ipc.clear();
		mockBroadcastBridgeEvent.mockClear();
		mainWindow = {
			isDestroyed: () => false,
			webContents: {
				isDestroyed: () => false,
				send: vi.fn(),
			},
		};
	});

	afterEach(() => {
		vi.useRealTimers();
		(logger as unknown as EventEmitter).removeAllListeners('newLog');
	});

	it('skips buffering and IPC completely when subscriber count is 0', () => {
		setupLoggerEventForwarding(() => mainWindow as never);

		(logger as unknown as EventEmitter).emit('newLog', { id: 1 });
		(logger as unknown as EventEmitter).emit('newLog', { id: 2 });
		vi.advanceTimersByTime(FLUSH_INTERVAL_MS);

		expect(mainWindow.webContents.send).not.toHaveBeenCalled();
		expect(mockBroadcastBridgeEvent).not.toHaveBeenCalled();
	});

	it('stops forwarding after unsubscribe and cleans up on webContents destroyed', () => {
		setupLoggerEventForwarding(() => mainWindow as never);
		const sub1 = subscribeWindow(1);
		const sub2 = subscribeWindow(2);

		(logger as unknown as EventEmitter).emit('newLog', { id: 'live' });
		vi.advanceTimersByTime(FLUSH_INTERVAL_MS);
		expect(mainWindow.webContents.send).toHaveBeenCalledTimes(1);

		// Unsubscribing one keeps forwarding while the second is active
		sub1.unsubscribe();
		mainWindow.webContents.send.mockClear();
		(logger as unknown as EventEmitter).emit('newLog', { id: 'still-live' });
		vi.advanceTimersByTime(FLUSH_INTERVAL_MS);
		expect(mainWindow.webContents.send).toHaveBeenCalledTimes(1);

		// Destroying the remaining subscriber drops count to 0 and stops forwarding
		sub2.destroy();
		mainWindow.webContents.send.mockClear();
		(logger as unknown as EventEmitter).emit('newLog', { id: 'dropped' });
		vi.advanceTimersByTime(FLUSH_INTERVAL_MS);
		expect(mainWindow.webContents.send).not.toHaveBeenCalled();
	});

	it('coalesces log entries into a single batch send within the flush window', () => {
		setupLoggerEventForwarding(() => mainWindow as never);
		subscribeWindow(1);

		(logger as unknown as EventEmitter).emit('newLog', { id: 1 });
		(logger as unknown as EventEmitter).emit('newLog', { id: 2 });
		(logger as unknown as EventEmitter).emit('newLog', { id: 3 });

		// Buffer is still pending - no IPC sends yet.
		expect(mainWindow.webContents.send).not.toHaveBeenCalled();

		vi.advanceTimersByTime(FLUSH_INTERVAL_MS);

		// All three entries should arrive as one batch.
		expect(mainWindow.webContents.send).toHaveBeenCalledTimes(1);
		expect(mainWindow.webContents.send).toHaveBeenCalledWith('logger:newLogBatch', [
			{ id: 1 },
			{ id: 2 },
			{ id: 3 },
		]);
	});

	it('flushes early once the size threshold (100 entries) is exceeded', () => {
		setupLoggerEventForwarding(() => mainWindow as never);
		subscribeWindow(1);

		for (let i = 0; i < 100; i++) {
			(logger as unknown as EventEmitter).emit('newLog', { id: i });
		}

		// Hit the 100-entry cap - flush must happen synchronously, no timer needed.
		expect(mainWindow.webContents.send).toHaveBeenCalledTimes(1);
		const [channel, batch] = mainWindow.webContents.send.mock.calls[0];
		expect(channel).toBe('logger:newLogBatch');
		expect((batch as unknown[]).length).toBe(100);
	});

	it('starts a fresh batch for entries arriving after a flush', () => {
		setupLoggerEventForwarding(() => mainWindow as never);
		subscribeWindow(1);

		(logger as unknown as EventEmitter).emit('newLog', { id: 'a' });
		vi.advanceTimersByTime(FLUSH_INTERVAL_MS);

		(logger as unknown as EventEmitter).emit('newLog', { id: 'b' });
		vi.advanceTimersByTime(FLUSH_INTERVAL_MS);

		expect(mainWindow.webContents.send).toHaveBeenCalledTimes(2);
		expect(mainWindow.webContents.send).toHaveBeenNthCalledWith(1, 'logger:newLogBatch', [
			{ id: 'a' },
		]);
		expect(mainWindow.webContents.send).toHaveBeenNthCalledWith(2, 'logger:newLogBatch', [
			{ id: 'b' },
		]);
	});

	it('skips sending when the main window is destroyed', () => {
		mainWindow.isDestroyed = () => true;
		setupLoggerEventForwarding(() => mainWindow as never);
		subscribeWindow(1);

		(logger as unknown as EventEmitter).emit('newLog', { id: 1 });
		vi.advanceTimersByTime(FLUSH_INTERVAL_MS);

		expect(mainWindow.webContents.send).not.toHaveBeenCalled();
	});

	it('skips sending when there is no main window', () => {
		setupLoggerEventForwarding(() => null);
		subscribeWindow(1);

		(logger as unknown as EventEmitter).emit('newLog', { id: 1 });
		// Should not throw despite the missing window.
		expect(() => vi.advanceTimersByTime(FLUSH_INTERVAL_MS)).not.toThrow();
	});

	it('fans the batch out to the web-desktop bridge even when there is no main window', () => {
		setupLoggerEventForwarding(() => null);
		subscribeWindow(1);

		(logger as unknown as EventEmitter).emit('newLog', { id: 1 });
		(logger as unknown as EventEmitter).emit('newLog', { id: 2 });
		vi.advanceTimersByTime(FLUSH_INTERVAL_MS);

		// No desktop renderer, but web-desktop clients still receive the batch.
		expect(mainWindow.webContents.send).not.toHaveBeenCalled();
		expect(mockBroadcastBridgeEvent).toHaveBeenCalledWith('logger:newLogBatch', [
			[{ id: 1 }, { id: 2 }],
		]);
	});

	it('replaces the previous listener when called more than once', () => {
		setupLoggerEventForwarding(() => mainWindow as never);
		subscribeWindow(1);
		setupLoggerEventForwarding(() => mainWindow as never);
		subscribeWindow(1);

		(logger as unknown as EventEmitter).emit('newLog', { id: 1 });
		vi.advanceTimersByTime(FLUSH_INTERVAL_MS);

		expect(logger.listenerCount('newLog')).toBe(1);
		expect(mainWindow.webContents.send).toHaveBeenCalledTimes(1);
		expect(mainWindow.webContents.send).toHaveBeenCalledWith('logger:newLogBatch', [{ id: 1 }]);
	});

	it('delivers entries emitted before a repeated setup once', () => {
		setupLoggerEventForwarding(() => mainWindow as never);
		subscribeWindow(1);
		(logger as unknown as EventEmitter).emit('newLog', { id: 1 });

		setupLoggerEventForwarding(() => mainWindow as never);
		vi.advanceTimersByTime(FLUSH_INTERVAL_MS);

		expect(mainWindow.webContents.send).toHaveBeenCalledTimes(1);
		expect(mainWindow.webContents.send).toHaveBeenCalledWith('logger:newLogBatch', [{ id: 1 }]);
		expect(mockBroadcastBridgeEvent).toHaveBeenCalledTimes(1);
		expect(mockBroadcastBridgeEvent).toHaveBeenCalledWith('logger:newLogBatch', [[{ id: 1 }]]);
	});
});
