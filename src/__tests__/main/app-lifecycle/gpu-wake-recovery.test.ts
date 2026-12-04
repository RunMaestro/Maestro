/**
 * Tests for GPU wake recovery: the probe-and-restart that repaints a window
 * left black by a GPU process that wakes up mute.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BrowserWindow } from 'electron';

const { mockLogger, mockGetAppMetrics } = vi.hoisted(() => ({
	mockLogger: {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	},
	mockGetAppMetrics: vi.fn(() => [] as Array<{ pid: number; type: string }>),
}));

vi.mock('electron', () => ({
	app: { getAppMetrics: mockGetAppMetrics },
	powerMonitor: { getSystemIdleState: vi.fn(() => 'active') },
}));

vi.mock('../../../main/utils/logger', () => ({
	logger: mockLogger,
}));

import {
	createGpuWakeRecovery,
	isFlatBitmap,
	MAX_RESTARTS_PER_WINDOW,
	PRESENCE_POLL_MS,
	PROBE_DELAY_MS,
	PROBE_TIMEOUT_MS,
	RESTART_WINDOW_MS,
	VERIFY_DELAY_MS,
} from '../../../main/app-lifecycle/gpu-wake-recovery';

const METRICS = [
	{ pid: 100, type: 'Browser' },
	{ pid: 200, type: 'GPU' },
	{ pid: 300, type: 'Tab' },
];

function flatImage(width = 4, height = 4) {
	return {
		isEmpty: () => false,
		toBitmap: () => Buffer.alloc(width * height * 4, 0x0b),
	};
}

function paintedImage() {
	const bitmap = Buffer.alloc(16 * 4, 0x0b);
	bitmap[5 * 4] = 0xff;
	return {
		isEmpty: () => false,
		toBitmap: () => bitmap,
	};
}

function emptyImage() {
	return {
		isEmpty: () => true,
		toBitmap: () => Buffer.alloc(0),
	};
}

function fakeWindow(capturePage: ReturnType<typeof vi.fn>) {
	return {
		isDestroyed: () => false,
		webContents: {
			isDestroyed: () => false,
			capturePage,
		},
	} as unknown as BrowserWindow;
}

describe('isFlatBitmap', () => {
	it('treats an empty buffer as flat', () => {
		expect(isFlatBitmap(Buffer.alloc(0))).toBe(true);
	});

	it('is true when every pixel matches the first', () => {
		expect(isFlatBitmap(Buffer.alloc(8 * 4, 0x0b))).toBe(true);
	});

	it('is false when any channel of any pixel differs', () => {
		const bitmap = Buffer.alloc(8 * 4, 0x0b);
		bitmap[3 * 4 + 2] = 0x0c;
		expect(isFlatBitmap(bitmap)).toBe(false);
	});
});

describe('createGpuWakeRecovery', () => {
	let capturePage: ReturnType<typeof vi.fn>;
	let killProcess: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.useFakeTimers();
		capturePage = vi.fn();
		killProcess = vi.fn();
		mockGetAppMetrics.mockReset();
		mockGetAppMetrics.mockReturnValue(METRICS);
		Object.values(mockLogger).forEach((fn) => fn.mockReset());
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function build(overrides: Partial<Parameters<typeof createGpuWakeRecovery>[0]> = {}) {
		return createGpuWakeRecovery({
			getMainWindow: () => fakeWindow(capturePage),
			getAppMetrics: mockGetAppMetrics,
			killProcess,
			isAffectedPlatform: () => true,
			getIdleState: () => 'active',
			...overrides,
		});
	}

	it('does nothing on a platform that is not affected', async () => {
		const recovery = build({ isAffectedPlatform: () => false });
		recovery.onResume();
		await vi.advanceTimersByTimeAsync(PROBE_DELAY_MS + PROBE_TIMEOUT_MS);
		expect(capturePage).not.toHaveBeenCalled();
		expect(killProcess).not.toHaveBeenCalled();
	});

	it('waits for the compositor to settle, then probes the whole window', async () => {
		capturePage.mockResolvedValue(paintedImage());
		const recovery = build();
		recovery.onResume();
		await vi.advanceTimersByTimeAsync(PROBE_DELAY_MS - 1);
		expect(capturePage).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(capturePage).toHaveBeenCalledWith();
	});

	it('leaves a healthy window alone', async () => {
		capturePage.mockResolvedValue(paintedImage());
		const recovery = build();
		const result = await recovery.recoverNow();
		expect(result).toEqual({ verdict: 'healthy', restarted: false });
		expect(killProcess).not.toHaveBeenCalled();
	});

	it('restarts only the GPU process when the capture is one flat color', async () => {
		capturePage.mockResolvedValue(flatImage());
		const recovery = build();
		const result = await recovery.recoverNow();
		expect(result).toEqual({ verdict: 'blank', restarted: true });
		expect(killProcess).toHaveBeenCalledTimes(1);
		expect(killProcess).toHaveBeenCalledWith(200);
	});

	it('restarts the GPU process when the capture never answers', async () => {
		capturePage.mockReturnValue(new Promise(() => {}));
		const recovery = build();
		const pending = recovery.recoverNow();
		await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
		const result = await pending;
		expect(result).toEqual({ verdict: 'timeout', restarted: true });
		expect(killProcess).toHaveBeenCalledWith(200);
	});

	it('restarts the GPU process when the capture throws', async () => {
		capturePage.mockRejectedValue(new Error('compositor gone'));
		const recovery = build();
		const result = await recovery.recoverNow();
		expect(result).toEqual({ verdict: 'error', restarted: true });
		expect(killProcess).toHaveBeenCalledWith(200);
	});

	it('does not judge a window it cannot see', async () => {
		capturePage.mockResolvedValue(emptyImage());
		const recovery = build();
		const result = await recovery.recoverNow();
		expect(result).toEqual({ verdict: 'empty', restarted: false });
		expect(killProcess).not.toHaveBeenCalled();
	});

	it('skips a window that is gone', async () => {
		const recovery = build({ getMainWindow: () => null });
		const result = await recovery.recoverNow();
		expect(result).toEqual({ verdict: 'empty', restarted: false });
		expect(capturePage).not.toHaveBeenCalled();
	});

	it('reports when there is no GPU process to restart', async () => {
		capturePage.mockResolvedValue(flatImage());
		mockGetAppMetrics.mockReturnValue([{ pid: 100, type: 'Browser' }]);
		const recovery = build();
		const result = await recovery.recoverNow();
		expect(result).toEqual({ verdict: 'blank', restarted: false });
		expect(killProcess).not.toHaveBeenCalled();
		expect(mockLogger.warn).toHaveBeenCalledWith(
			'No GPU process found to restart',
			'GpuWakeRecovery'
		);
	});

	it('still checks the window when the GPU process is gone before the kill', async () => {
		capturePage.mockResolvedValueOnce(flatImage()).mockResolvedValueOnce(paintedImage());
		killProcess.mockImplementation(() => {
			throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
		});
		const recovery = build();
		await expect(recovery.recoverNow()).resolves.toEqual({ verdict: 'blank', restarted: true });
		await vi.advanceTimersByTimeAsync(VERIFY_DELAY_MS);
		expect(capturePage).toHaveBeenCalledTimes(2);
		expect(mockLogger.info).toHaveBeenCalledWith(
			'Window probe after GPU restart: healthy',
			'GpuWakeRecovery'
		);
	});

	it('collapses several resume events into one probe', async () => {
		capturePage.mockResolvedValue(paintedImage());
		const recovery = build();
		recovery.onResume();
		recovery.onResume();
		recovery.onResume();
		await vi.advanceTimersByTimeAsync(PROBE_DELAY_MS);
		expect(capturePage).toHaveBeenCalledTimes(1);
	});

	it('probes on a display wake that came with no system resume', async () => {
		capturePage.mockResolvedValue(flatImage());
		const recovery = build();
		recovery.onDisplayWake();
		await vi.advanceTimersByTimeAsync(PROBE_DELAY_MS);
		expect(capturePage).toHaveBeenCalledWith();
		expect(killProcess).toHaveBeenCalledTimes(1);
	});

	it('collapses a system resume and its display wake into one probe', async () => {
		capturePage.mockResolvedValue(paintedImage());
		const recovery = build();
		recovery.onResume();
		recovery.onDisplayWake();
		await vi.advanceTimersByTimeAsync(PROBE_DELAY_MS);
		expect(capturePage).toHaveBeenCalledTimes(1);
	});

	it('waits for a person before probing, however long the screen stays locked', async () => {
		capturePage.mockResolvedValue(flatImage());
		let state = 'locked';
		const recovery = build({ getIdleState: () => state });
		recovery.onResume();
		await vi.advanceTimersByTimeAsync(PROBE_DELAY_MS + PRESENCE_POLL_MS * 30);
		expect(capturePage).not.toHaveBeenCalled();
		expect(killProcess).not.toHaveBeenCalled();
		state = 'active';
		await vi.advanceTimersByTimeAsync(PRESENCE_POLL_MS);
		expect(capturePage).toHaveBeenCalledTimes(1);
		expect(killProcess).toHaveBeenCalledTimes(1);
	});

	it('does not probe an unlocked machine nobody is using', async () => {
		capturePage.mockResolvedValue(flatImage());
		const recovery = build({ getIdleState: () => 'idle' });
		recovery.onDisplayWake();
		await vi.advanceTimersByTimeAsync(PROBE_DELAY_MS + PRESENCE_POLL_MS * 5);
		expect(capturePage).not.toHaveBeenCalled();
	});

	it('kills nothing across lid-closed wakes that suspend again before anyone is there', async () => {
		capturePage.mockResolvedValue(flatImage());
		const recovery = build({ getIdleState: () => 'locked' });
		for (let wake = 0; wake < 6; wake++) {
			recovery.onResume();
			await vi.advanceTimersByTimeAsync(10_000);
			recovery.onSuspend();
			await vi.advanceTimersByTimeAsync(60_000);
		}
		expect(capturePage).not.toHaveBeenCalled();
		expect(killProcess).not.toHaveBeenCalled();
	});

	it('stops restarting once the budget for the window is spent', async () => {
		capturePage.mockResolvedValue(flatImage());
		let clock = 1_000_000;
		const recovery = build({ now: () => clock });
		for (let i = 0; i < MAX_RESTARTS_PER_WINDOW; i++) {
			await expect(recovery.recoverNow()).resolves.toEqual({ verdict: 'blank', restarted: true });
			clock += 60_000;
		}
		await expect(recovery.recoverNow()).resolves.toEqual({ verdict: 'blank', restarted: false });
		expect(killProcess).toHaveBeenCalledTimes(MAX_RESTARTS_PER_WINDOW);
		expect(mockLogger.warn).toHaveBeenCalledWith(
			expect.stringContaining('Leaving the GPU process alone'),
			'GpuWakeRecovery'
		);

		clock += RESTART_WINDOW_MS;
		await expect(recovery.recoverNow()).resolves.toEqual({ verdict: 'blank', restarted: true });
	});

	it('probes again after a restart and logs the outcome', async () => {
		capturePage.mockResolvedValueOnce(flatImage()).mockResolvedValueOnce(paintedImage());
		const recovery = build();
		await recovery.recoverNow();
		expect(capturePage).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(VERIFY_DELAY_MS);
		expect(capturePage).toHaveBeenCalledTimes(2);
		expect(mockLogger.info).toHaveBeenCalledWith(
			'Window probe after GPU restart: healthy',
			'GpuWakeRecovery'
		);
	});

	it('dispose cancels a pending probe', async () => {
		capturePage.mockResolvedValue(paintedImage());
		const recovery = build();
		recovery.onResume();
		recovery.dispose();
		await vi.advanceTimersByTimeAsync(PROBE_DELAY_MS);
		expect(capturePage).not.toHaveBeenCalled();
	});
});
