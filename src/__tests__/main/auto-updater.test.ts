/**
 * @file auto-updater.test.ts
 * @description Tests for the electron-updater integration in src/main/auto-updater.ts.
 *
 * Focused on the `updates:install` IPC handler - specifically that it invokes
 * the optional `onBeforeQuitAndInstall` hook before calling
 * `autoUpdater.quitAndInstall()`. This hook is what lets the host bypass the
 * busy-agent quit confirmation gate so the Windows installer (which spawns
 * waiting on our PID) isn't orphaned by `before-quit` preventDefault.
 */

import path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Capture IPC handler registrations so we can invoke them from tests.
const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
const mockHandle = vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
	ipcHandlers.set(channel, fn);
});

const mockReleaseSingleInstanceLock = vi.fn();
const mockRequestSingleInstanceLock = vi.fn(() => true);
const mockGetAllWindows = vi.fn<() => unknown[]>(() => []);
vi.mock('electron', () => ({
	app: {
		getVersion: () => '1.0.4',
		releaseSingleInstanceLock: () => mockReleaseSingleInstanceLock(),
		requestSingleInstanceLock: () => mockRequestSingleInstanceLock(),
	},
	BrowserWindow: Object.assign(class {}, {
		getAllWindows: () => mockGetAllWindows(),
	}),
	ipcMain: {
		handle: (channel: string, fn: (...args: unknown[]) => unknown) => mockHandle(channel, fn),
	},
}));

let mockIsLinux = false;
vi.mock('../../shared/platformDetection', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../shared/platformDetection')>()),
	isLinux: () => mockIsLinux,
}));

let mockWebContentsAvailable = false;
vi.mock('../../main/utils/safe-send', () => ({
	isWebContentsAvailable: vi.fn((win: unknown) => Boolean(mockWebContentsAvailable && win)),
}));

// `/proc/self/status` and `resources/package-type` are Linux-only files; tests
// hand them in by path and every other read goes to the real file system.
const fakeFiles = new Map<string, string>();
vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	const readFileSync = ((file: unknown, ...rest: unknown[]) => {
		const fake = typeof file === 'string' ? fakeFiles.get(file) : undefined;
		if (fake !== undefined) return fake;
		return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
	}) as typeof actual.readFileSync;
	return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});

const mockCaptureException = vi.fn().mockResolvedValue(undefined);
vi.mock('../../main/utils/sentry', () => ({
	captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

const mockDiscardAutoRunRestartAttempt = vi.fn().mockResolvedValue(undefined);
vi.mock('../../main/autorun-restart-resume', () => ({
	discardAutoRunRestartAttempt: (...args: unknown[]) => mockDiscardAutoRunRestartAttempt(...args),
}));

const mockExecFileSync = vi.fn();
vi.mock('child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('child_process')>();
	const execFileSync = ((...args: unknown[]) =>
		mockExecFileSync(...args)) as typeof actual.execFileSync;
	return { ...actual, default: { ...actual, execFileSync }, execFileSync };
});

// The rollback guard looks the target release up on GitHub; tests decide the
// verdict instead of hitting the network.
const mockRollbackTargetRefusal =
	vi.fn<(tag: string, currentVersion: string) => Promise<string | null>>();
vi.mock('../../main/update-checker', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../main/update-checker')>()),
	rollbackTargetRefusal: (tag: string, currentVersion: string) =>
		mockRollbackTargetRefusal(tag, currentVersion),
}));

// electron-updater is loaded via dynamic `require` inside auto-updater.ts to
// defer electron.app access - that bypasses vitest's module mocker. We use the
// __setAutoUpdaterForTesting escape hatch instead.
const mockAutoUpdater = {
	autoDownload: false,
	autoInstallOnAppQuit: false,
	allowPrerelease: false,
	allowDowngrade: false,
	on: vi.fn(),
	once: vi.fn(),
	removeListener: vi.fn(),
	checkForUpdates: vi.fn(),
	downloadUpdate: vi.fn(),
	quitAndInstall: vi.fn(),
	setFeedURL: vi.fn(),
};

describe('main/auto-updater', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.resetModules();
		ipcHandlers.clear();
		fakeFiles.clear();
		mockAutoUpdater.quitAndInstall.mockReset();
		mockIsLinux = false;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	describe('updates:install handler', () => {
		it('invokes onBeforeQuitAndInstall before quitAndInstall', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			const callOrder: string[] = [];
			const onBeforeQuitAndInstall = vi.fn(() => {
				callOrder.push('onBeforeQuitAndInstall');
			});
			mockAutoUpdater.quitAndInstall.mockImplementation(() => {
				callOrder.push('quitAndInstall');
			});

			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], {
				onBeforeQuitAndInstall,
			});

			const installHandler = ipcHandlers.get('updates:install');
			expect(installHandler).toBeTruthy();

			await installHandler!();

			expect(onBeforeQuitAndInstall).toHaveBeenCalledTimes(1);
			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
			expect(callOrder).toEqual(['onBeforeQuitAndInstall', 'quitAndInstall']);
		});

		it('puts the platform in the log message, not the data argument the debug package drops', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			const { logger } = await import('../../main/utils/logger');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);

			await ipcHandlers.get('updates:install')!();

			const installCall = vi
				.mocked(logger.info)
				.mock.calls.find(([message]) => String(message).startsWith('Installing update'));
			expect(installCall).toBeTruthy();
			expect(installCall![0]).toContain(process.platform);
			expect(installCall).toHaveLength(2);
		});

		it('still calls quitAndInstall when no onBeforeQuitAndInstall is provided', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);

			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);

			const installHandler = ipcHandlers.get('updates:install');
			expect(installHandler).toBeTruthy();

			await installHandler!();

			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
		});

		it('still calls quitAndInstall if onBeforeQuitAndInstall throws and reports to Sentry', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			const hookError = new Error('hook blew up');
			const onBeforeQuitAndInstall = vi.fn(() => {
				throw hookError;
			});

			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], {
				onBeforeQuitAndInstall,
			});

			const installHandler = ipcHandlers.get('updates:install');
			expect(installHandler).toBeTruthy();

			expect(() => installHandler!()).not.toThrow();

			expect(onBeforeQuitAndInstall).toHaveBeenCalledTimes(1);
			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
			expect(mockCaptureException).toHaveBeenCalledWith(
				hookError,
				expect.objectContaining({
					module: 'AutoUpdater',
					hook: 'onBeforeQuitAndInstall',
					operation: 'updates:install',
				})
			);
		});

		it('wraps non-Error throws from onBeforeQuitAndInstall before reporting to Sentry', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			const onBeforeQuitAndInstall = vi.fn(() => {
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw 'string-thrown';
			});

			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], {
				onBeforeQuitAndInstall,
			});

			const installHandler = ipcHandlers.get('updates:install');
			installHandler!();

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({ message: 'string-thrown' }),
				expect.any(Object)
			);
			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
		});

		it('reports synchronous quitAndInstall throws to Sentry and resets install confirmation', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			const installError = new Error('installer binary missing');
			mockAutoUpdater.quitAndInstall.mockImplementation(() => {
				throw installError;
			});
			const onInstallFailed = vi.fn();

			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], {
				onInstallFailed,
			});

			const installHandler = ipcHandlers.get('updates:install')!;
			const result = installHandler();

			expect(result).toEqual({ accepted: false, error: 'installer binary missing' });
			expect(onInstallFailed).toHaveBeenCalledTimes(1);
			expect(mockCaptureException).toHaveBeenCalledWith(
				installError,
				expect.objectContaining({
					module: 'AutoUpdater',
					operation: 'updates:install',
				})
			);
		});

		it('captures synchronous updater error events on non-Linux platforms and resets install confirmation', async () => {
			mockIsLinux = false;
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			let errorListener: ((err: Error) => void) | null = null;
			mockAutoUpdater.once.mockImplementation((event: string, fn: (err: Error) => void) => {
				if (event === 'error') errorListener = fn;
			});
			mockAutoUpdater.removeListener.mockImplementation(
				(event: string, fn: (err: Error) => void) => {
					if (event === 'error' && errorListener === fn) errorListener = null;
				}
			);
			mockAutoUpdater.quitAndInstall.mockImplementation(() => {
				errorListener?.(new Error('No downloaded installer path'));
			});
			const onInstallFailed = vi.fn();

			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], {
				onInstallFailed,
			});

			const installHandler = ipcHandlers.get('updates:install')!;
			const result = installHandler();

			expect(result).toEqual({ accepted: false, error: 'No downloaded installer path' });
			expect(onInstallFailed).toHaveBeenCalledTimes(1);
			expect(mockAutoUpdater.removeListener).toHaveBeenCalledWith('error', expect.any(Function));
		});

		it('refuses updates:install as busy when requireCueIdle is set and main-side work is active', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			const onBeforeQuitAndInstall = vi.fn();

			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], {
				onBeforeQuitAndInstall,
				getActiveWorkReason: () => 'A shell command is currently active.',
			});

			const installHandler = ipcHandlers.get('updates:install')!;
			const result = installHandler({}, { requireCueIdle: true });

			expect(result).toEqual({
				accepted: false,
				busy: true,
				work: true,
				error: 'A shell command is currently active.',
			});
			expect(onBeforeQuitAndInstall).not.toHaveBeenCalled();
			expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();
		});

		it('refuses updates:install as busy when expectedVersion does not match the downloaded package', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			const listeners = new Map<string, (...args: unknown[]) => void>();
			mockAutoUpdater.on.mockImplementation((event: string, fn: (...args: unknown[]) => void) => {
				listeners.set(event, fn);
			});
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			const onBeforeQuitAndInstall = vi.fn();
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], { onBeforeQuitAndInstall });

			// Simulate a rollback finishing download after the watcher approved 1.2.0.
			listeners.get('update-downloaded')?.({ version: '1.0.0' });

			const installHandler = ipcHandlers.get('updates:install')!;
			const mismatch = installHandler({}, { expectedVersion: '1.2.0' });
			expect(mismatch).toEqual({
				accepted: false,
				busy: true,
				error: 'Downloaded update changed before installation.',
			});
			expect(onBeforeQuitAndInstall).not.toHaveBeenCalled();
			expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();

			// Matching version proceeds normally.
			const match = installHandler({}, { expectedVersion: '1.0.0' });
			expect(match).toEqual({ accepted: true });
			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
		});

		it('keeps a downloaded package approved and installable after a Connection check', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting, connectionUpdateAction } =
				await import('../../main/auto-updater');
			const listeners = new Map<string, (...args: unknown[]) => void>();
			mockAutoUpdater.on.mockImplementation((event: string, fn: (...args: unknown[]) => void) => {
				listeners.set(event, fn);
			});
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);
			listeners.get('update-downloaded')?.({ version: '1.2.0' });

			// The check reports a newer release through electron-updater's events,
			// as a real check does; the 1.2.0 package is still on disk.
			mockAutoUpdater.checkForUpdates.mockImplementationOnce(async () => {
				listeners.get('update-available')?.({ version: '1.3.0' });
				return { updateInfo: { version: '1.3.0' } };
			});
			await connectionUpdateAction('check');

			const status = (await ipcHandlers.get('updates:getStatus')!()) as {
				status: string;
				info?: { version: string };
			};
			expect(status.status).toBe('downloaded');
			expect(status.info?.version).toBe('1.2.0');
			const result = ipcHandlers.get('updates:install')!({}, { expectedVersion: '1.2.0' });
			expect(result).toEqual({ accepted: true });
		});

		it("clears Squirrel's staged-package mark before every download so a stale package never installs", async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting, connectionUpdateAction } =
				await import('../../main/auto-updater');
			// MacUpdater keeps this set once Squirrel.Mac staged any package.
			const macUpdater = { ...mockAutoUpdater, squirrelDownloadedUpdate: true };
			const markAtDownload: boolean[] = [];
			mockAutoUpdater.downloadUpdate.mockImplementation(async () => {
				markAtDownload.push(macUpdater.squirrelDownloadedUpdate);
				macUpdater.squirrelDownloadedUpdate = true; // Squirrel staged it
			});
			mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '1.3.0' } });
			__setAutoUpdaterForTesting(
				macUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);

			await ipcHandlers.get('updates:download')!({}, 'v1.3.0');
			await connectionUpdateAction('check');
			await connectionUpdateAction('download');

			expect(markAtDownload).toEqual([false, false]);
		});

		it('records a late Connection install failure in the Connection status, and only that one', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting, connectionUpdateAction } =
				await import('../../main/auto-updater');
			const listeners = new Map<string, (...args: unknown[]) => void>();
			mockAutoUpdater.on.mockImplementation((event: string, fn: (...args: unknown[]) => void) => {
				listeners.set(event, fn);
			});
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);
			mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '9.9.9' } });
			mockAutoUpdater.downloadUpdate.mockResolvedValue(undefined);
			await connectionUpdateAction('check');
			await connectionUpdateAction('download');

			// A desktop install that fails late leaves Connection's status alone.
			expect(ipcHandlers.get('updates:install')!({}, {})).toEqual({ accepted: true });
			listeners.get('error')?.(new Error('desktop install failed'));
			expect((await connectionUpdateAction('status')).status).toBe('downloaded');

			// A Connection install that fails after the handoff says so in Connection.
			expect((await connectionUpdateAction('install')).status).toBe('downloaded');
			listeners.get('error')?.(new Error('Squirrel could not apply the update'));
			const after = await connectionUpdateAction('status');
			expect(after.status).toBe('error');
			expect(after.message).toContain('Squirrel could not apply the update');
		});

		it('resets install confirmation when a late asynchronous updater error arrives after quitAndInstall returns', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			const listeners = new Map<string, (...args: unknown[]) => void>();
			mockAutoUpdater.on.mockImplementation((event: string, fn: (...args: unknown[]) => void) => {
				listeners.set(event, fn);
			});
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			const onInstallFailed = vi.fn();
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], { onInstallFailed });

			// macOS MacUpdater returns without throwing, then emits 'error' asynchronously.
			const installHandler = ipcHandlers.get('updates:install')!;
			expect(installHandler({}, { attemptId: 'att-mac' })).toEqual({ accepted: true });
			expect(onInstallFailed).not.toHaveBeenCalled();

			listeners.get('error')?.(new Error('Native updater failed to apply'));
			expect(onInstallFailed).toHaveBeenCalledTimes(1);
		});

		it('reports unexpected late install errors to Sentry while filtering expected ones', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			const listeners = new Map<string, (...args: unknown[]) => void>();
			mockAutoUpdater.on.mockImplementation((event: string, fn: (...args: unknown[]) => void) => {
				listeners.set(event, fn);
			});
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);

			const installHandler = ipcHandlers.get('updates:install')!;
			expect(installHandler({}, { attemptId: 'att-expected' })).toEqual({ accepted: true });
			listeners.get('error')?.(new Error('ETIMEDOUT connection timed out'));
			expect(mockCaptureException).not.toHaveBeenCalled();

			expect(installHandler({}, { attemptId: 'att-unexpected' })).toEqual({ accepted: true });
			const unexpected = new Error('Native updater failed to apply');
			listeners.get('error')?.(unexpected);
			expect(mockCaptureException).toHaveBeenCalledTimes(1);
			expect(mockCaptureException).toHaveBeenCalledWith(
				unexpected,
				expect.objectContaining({
					module: 'AutoUpdater',
					operation: 'updates:install',
					attemptId: 'att-unexpected',
				})
			);
		});

		it('broadcasts updates:status to every live window including secondary windows', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			const listeners = new Map<string, (...args: unknown[]) => void>();
			mockAutoUpdater.on.mockImplementation((event: string, fn: (...args: unknown[]) => void) => {
				listeners.set(event, fn);
			});
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			const primarySend = vi.fn();
			const secondarySend = vi.fn();
			const primaryWin = { webContents: { send: primarySend } };
			const secondaryWin = { webContents: { send: secondarySend } };
			mockWebContentsAvailable = true;
			mockGetAllWindows.mockReturnValue([primaryWin, secondaryWin]);

			try {
				initAutoUpdater(primaryWin as unknown as Parameters<typeof initAutoUpdater>[0]);
				listeners.get('update-downloaded')?.({ version: '1.2.0' });

				expect(primarySend).toHaveBeenCalledWith(
					'updates:status',
					expect.objectContaining({ status: 'downloaded', info: { version: '1.2.0' } })
				);
				expect(secondarySend).toHaveBeenCalledWith(
					'updates:status',
					expect.objectContaining({ status: 'downloaded', info: { version: '1.2.0' } })
				);
			} finally {
				mockWebContentsAvailable = false;
				mockGetAllWindows.mockReturnValue([]);
			}
		});

		it('refuses unrelated updater operations while an install handoff is pending', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting, connectionUpdateAction } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);

			// Hand off install (returns accepted: true, setting pendingInstallActive).
			const installHandler = ipcHandlers.get('updates:install')!;
			expect(installHandler({}, { attemptId: 'att-pending' })).toEqual({ accepted: true });

			const checkHandler = ipcHandlers.get('updates:checkAutoUpdater')!;
			const downloadHandler = ipcHandlers.get('updates:download')!;
			const rollbackHandler = ipcHandlers.get('updates:rollback')!;

			expect(await checkHandler()).toEqual({
				success: false,
				error: 'An update installation is already in progress.',
			});
			expect(await downloadHandler({}, 'v1.2.0')).toEqual({
				success: false,
				error: 'An update installation is already in progress.',
			});
			expect(await rollbackHandler({}, 'v1.0.3')).toEqual({
				success: false,
				error: 'An update installation is already in progress.',
			});
			expect(await connectionUpdateAction('check')).toEqual({
				status: 'error',
				message: 'An update installation is already in progress.',
			});
			expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
			expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
		});

		it('refuses updates:install while an updater check or download is already in flight', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			const listeners = new Map<string, (...args: unknown[]) => void>();
			mockAutoUpdater.on.mockImplementation((event: string, fn: (...args: unknown[]) => void) => {
				listeners.set(event, fn);
			});
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			const onInstallFailed = vi.fn();
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], { onInstallFailed });

			let rejectCheck!: (err: Error) => void;
			mockAutoUpdater.checkForUpdates.mockImplementationOnce(
				() =>
					new Promise((_resolve, reject) => {
						rejectCheck = reject;
					})
			);

			const checkHandler = ipcHandlers.get('updates:checkAutoUpdater')!;
			const installHandler = ipcHandlers.get('updates:install')!;

			const checkPromise = checkHandler();
			const refused = installHandler({}, { attemptId: 'att-overlap' });
			expect(refused).toEqual({
				accepted: false,
				busy: true,
				error: expect.stringContaining('in progress'),
			});
			expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();

			// If the in-flight check fails and emits an updater error, no install was accepted.
			const checkErr = new Error('Non-transient check failure');
			listeners.get('error')?.(checkErr);
			rejectCheck(checkErr);
			await checkPromise;
			expect(onInstallFailed).not.toHaveBeenCalled();

			// Once the in-flight operation settles, install is accepted.
			expect(installHandler({}, { attemptId: 'att-after' })).toEqual({ accepted: true });
			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
		});

		it('refuses a second updates:install while one is pending and preserves the first attemptId', async () => {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			const listeners = new Map<string, (...args: unknown[]) => void>();
			mockAutoUpdater.on.mockImplementation((event: string, fn: (...args: unknown[]) => void) => {
				listeners.set(event, fn);
			});
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			const onInstallFailed = vi.fn();
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], { onInstallFailed });

			const installHandler = ipcHandlers.get('updates:install')!;
			expect(installHandler({}, { attemptId: 'att-first' })).toEqual({ accepted: true });
			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);

			// Second install while first is pending must be refused without touching the updater or attemptId.
			expect(installHandler({})).toEqual({
				accepted: false,
				error: 'An update installation is already in progress.',
			});
			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);

			// A late updater error must still discard the first attempt's checkpoints.
			listeners.get('error')?.(new Error('Native updater failed to apply'));
			expect(onInstallFailed).toHaveBeenCalledTimes(1);
			expect(mockDiscardAutoRunRestartAttempt).toHaveBeenCalledTimes(1);
			expect(mockDiscardAutoRunRestartAttempt).toHaveBeenCalledWith('att-first');
		});

		it('clears restart commitment and reports error when connectionUpdateAction("install") fails via error event', async () => {
			const { initAutoUpdater, connectionUpdateAction, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			let errorListener: ((err: Error) => void) | null = null;
			mockAutoUpdater.once.mockImplementation((event: string, fn: (err: Error) => void) => {
				if (event === 'error') errorListener = fn;
			});
			mockAutoUpdater.removeListener.mockImplementation(
				(event: string, fn: (err: Error) => void) => {
					if (event === 'error' && errorListener === fn) errorListener = null;
				}
			);
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			const onBeforeQuitAndInstall = vi.fn();
			const onInstallFailed = vi.fn();
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], {
				onBeforeQuitAndInstall,
				onInstallFailed,
			});

			// Prepare downloaded state in connectionUpdateAction.
			mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '9.9.9' } });
			mockAutoUpdater.downloadUpdate.mockResolvedValueOnce(undefined);
			await connectionUpdateAction('check');
			await connectionUpdateAction('download');

			// First test: error event emitted during quitAndInstall clears commitment and sets error status.
			mockAutoUpdater.quitAndInstall.mockImplementationOnce(() => {
				errorListener?.(new Error('NSIS failed'));
			});
			const failedResult = await connectionUpdateAction('install');
			expect(onBeforeQuitAndInstall).toHaveBeenCalledTimes(1);
			expect(onInstallFailed).toHaveBeenCalledTimes(1);
			expect(failedResult.status).toBe('error');
			expect(failedResult.message).toContain('NSIS failed');

			// Second test: successful handoff keeps commitment set (does not call onInstallFailed).
			mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '9.9.9' } });
			mockAutoUpdater.downloadUpdate.mockResolvedValueOnce(undefined);
			await connectionUpdateAction('check');
			await connectionUpdateAction('download');
			mockAutoUpdater.quitAndInstall.mockImplementationOnce(() => {});
			const okResult = await connectionUpdateAction('install');
			expect(onInstallFailed).toHaveBeenCalledTimes(1);
			expect(okResult.status).toBe('downloaded');
		});

		it('releases and retakes the AppImage single-instance lock for connectionUpdateAction("install")', async () => {
			mockIsLinux = true;
			vi.stubEnv('APPIMAGE', '/tmp/Maestro.AppImage');
			const { initAutoUpdater, connectionUpdateAction, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			let errorListener: ((err: Error) => void) | null = null;
			mockAutoUpdater.once.mockImplementation((event: string, fn: (err: Error) => void) => {
				if (event === 'error') errorListener = fn;
			});
			mockAutoUpdater.removeListener.mockImplementation(
				(event: string, fn: (err: Error) => void) => {
					if (event === 'error' && errorListener === fn) errorListener = null;
				}
			);
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);

			mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '9.9.9' } });
			mockAutoUpdater.downloadUpdate.mockResolvedValueOnce(undefined);
			await connectionUpdateAction('check');
			await connectionUpdateAction('download');

			mockAutoUpdater.quitAndInstall.mockImplementationOnce(() => {
				expect(mockReleaseSingleInstanceLock).toHaveBeenCalledTimes(1);
				expect(mockRequestSingleInstanceLock).not.toHaveBeenCalled();
				errorListener?.(new Error('AppImage spawn failed'));
			});
			const res = await connectionUpdateAction('install');
			expect(res.status).toBe('error');
			expect(mockReleaseSingleInstanceLock).toHaveBeenCalledTimes(1);
			expect(mockRequestSingleInstanceLock).toHaveBeenCalledTimes(1);
		});

		it('marks install pending after connectionUpdateAction("install") succeeds so updates:install is refused', async () => {
			const { initAutoUpdater, connectionUpdateAction, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);

			mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '9.9.9' } });
			mockAutoUpdater.downloadUpdate.mockResolvedValueOnce(undefined);
			await connectionUpdateAction('check');
			await connectionUpdateAction('download');

			await connectionUpdateAction('install');

			const installHandler = ipcHandlers.get('updates:install')!;
			expect(installHandler({}, { attemptId: 'att-after-conn' })).toEqual({
				accepted: false,
				error: 'An update installation is already in progress.',
			});
			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
		});

		it('refuses connectionUpdateAction("install") while an updater check or download is in flight', async () => {
			const { initAutoUpdater, connectionUpdateAction, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			const onBeforeQuitAndInstall = vi.fn();
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], { onBeforeQuitAndInstall });

			mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '9.9.9' } });
			mockAutoUpdater.downloadUpdate.mockResolvedValueOnce(undefined);
			await connectionUpdateAction('check');
			await connectionUpdateAction('download');

			let resolveCheck!: (val: unknown) => void;
			mockAutoUpdater.checkForUpdates.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveCheck = resolve;
					})
			);
			const checkPromise = ipcHandlers.get('updates:checkAutoUpdater')!();

			const res = await connectionUpdateAction('install');
			expect(res).toEqual({
				status: 'error',
				message: expect.stringContaining('in progress'),
			});
			expect(onBeforeQuitAndInstall).not.toHaveBeenCalled();
			expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();

			resolveCheck({ updateInfo: { version: '9.9.9' } });
			await checkPromise;
		});

		it('refuses updates:install while downloadRelease() is pending and accepts again after rejection', async () => {
			const { initAutoUpdater, downloadRelease, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);

			let rejectCheck!: (err: Error) => void;
			mockAutoUpdater.checkForUpdates.mockImplementationOnce(
				() =>
					new Promise((_resolve, reject) => {
						rejectCheck = reject;
					})
			);

			const installHandler = ipcHandlers.get('updates:install')!;
			const downloadPromise = downloadRelease('v1.2.0');

			expect(installHandler({}, { attemptId: 'att-dl-pending' })).toEqual({
				accepted: false,
				busy: true,
				error: expect.stringContaining('in progress'),
			});
			expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();

			rejectCheck(new Error('Non-transient download check failure'));
			await expect(downloadPromise).resolves.toEqual({
				success: false,
				error: 'Non-transient download check failure',
			});

			expect(installHandler({}, { attemptId: 'att-dl-after' })).toEqual({ accepted: true });
			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
		});

		it('refuses updates:install while connectionUpdateAction("check") is pending and accepts again after', async () => {
			const { initAutoUpdater, connectionUpdateAction, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);

			let resolveCheck!: (val: unknown) => void;
			mockAutoUpdater.checkForUpdates.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveCheck = resolve;
					})
			);

			const installHandler = ipcHandlers.get('updates:install')!;
			const connPromise = connectionUpdateAction('check');

			expect(installHandler({}, { attemptId: 'att-conn-pending' })).toEqual({
				accepted: false,
				busy: true,
				error: expect.stringContaining('in progress'),
			});
			expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();

			resolveCheck({ updateInfo: { version: '1.0.4' } });
			await connPromise;

			expect(installHandler({}, { attemptId: 'att-conn-after' })).toEqual({ accepted: true });
			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
		});

		it('accepts updates:install again after getAutoUpdater() throws inside downloadRelease()', async () => {
			const Module = await import('node:module');
			const modAny = Module.default as unknown as {
				_load: (request: string, parent: unknown, isMain: boolean) => unknown;
			};
			const origLoad = modAny._load;
			modAny._load = function (request: string, parent: unknown, isMain: boolean) {
				if (request === 'electron-updater') {
					throw new Error('electron-updater failed to load');
				}
				return origLoad.call(this, request, parent, isMain);
			};

			try {
				const { initAutoUpdater, downloadRelease, __setAutoUpdaterForTesting } =
					await import('../../main/auto-updater');
				initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);

				await expect(downloadRelease('v1.2.0')).resolves.toEqual({
					success: false,
					error: 'electron-updater failed to load',
				});

				__setAutoUpdaterForTesting(
					mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
				);
				const installHandler = ipcHandlers.get('updates:install')!;
				expect(installHandler({}, { attemptId: 'att-after-throw' })).toEqual({
					accepted: true,
				});
				expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
			} finally {
				modAny._load = origLoad;
			}
		});
	});

	describe('updates:install on a Linux AppImage (#2223)', () => {
		/** Wire the mock's once/removeListener to a real 'error' listener slot. */
		function trackErrorListener() {
			let errorListener: (() => void) | null = null;
			mockAutoUpdater.once.mockImplementation((event: string, fn: () => void) => {
				if (event === 'error') errorListener = fn;
			});
			mockAutoUpdater.removeListener.mockImplementation((event: string, fn: () => void) => {
				if (event === 'error' && errorListener === fn) errorListener = null;
			});
			return () => errorListener?.();
		}

		async function installHandlerFor() {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);
			return ipcHandlers.get('updates:install')!;
		}

		it('releases the single-instance lock before quitAndInstall spawns the new AppImage', async () => {
			mockIsLinux = true;
			vi.stubEnv('APPIMAGE', '/home/user/Maestro-1.1.2.AppImage');
			trackErrorListener();
			const callOrder: string[] = [];
			mockReleaseSingleInstanceLock.mockImplementation(() => callOrder.push('release'));
			mockAutoUpdater.quitAndInstall.mockImplementation(() => callOrder.push('quitAndInstall'));

			await (
				await installHandlerFor()
			)();

			expect(callOrder).toEqual(['release', 'quitAndInstall']);
			expect(mockRequestSingleInstanceLock).not.toHaveBeenCalled();
			expect(mockAutoUpdater.removeListener).toHaveBeenCalledWith('error', expect.any(Function));
		});

		it('takes the lock back when the AppImage install fails and Maestro keeps running', async () => {
			mockIsLinux = true;
			vi.stubEnv('APPIMAGE', '/home/user/Maestro-1.1.2.AppImage');
			const emitError = trackErrorListener();
			// electron-updater reports an install failure by emitting 'error'
			// synchronously inside quitAndInstall, and then does not quit.
			mockAutoUpdater.quitAndInstall.mockImplementation(() => emitError());

			await (
				await installHandlerFor()
			)();

			expect(mockReleaseSingleInstanceLock).toHaveBeenCalledTimes(1);
			expect(mockRequestSingleInstanceLock).toHaveBeenCalledTimes(1);
		});

		it('keeps the lock for a Linux package install, which relaunches after this process exits', async () => {
			mockIsLinux = true;
			vi.stubEnv('APPIMAGE', '');

			await (
				await installHandlerFor()
			)();

			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
			expect(mockReleaseSingleInstanceLock).not.toHaveBeenCalled();
			expect(mockRequestSingleInstanceLock).not.toHaveBeenCalled();
		});

		it('keeps the lock off Linux even when APPIMAGE is set', async () => {
			mockIsLinux = false;
			vi.stubEnv('APPIMAGE', '/home/user/Maestro-1.1.2.AppImage');

			await (
				await installHandlerFor()
			)();

			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
			expect(mockReleaseSingleInstanceLock).not.toHaveBeenCalled();
		});
	});

	describe('updates:install for a Linux system package (#2349)', () => {
		const DEB = '/home/user/.cache/maestro-updater/pending/maestro_1.1.4-RC_amd64.deb';
		const RESOURCES = '/opt/Maestro/resources';
		const originalResourcesPath = process.resourcesPath;
		const originalGetuid = Object.getOwnPropertyDescriptor(process, 'getuid');

		beforeEach(() => {
			mockIsLinux = true;
			vi.stubEnv('APPIMAGE', '');
			Object.defineProperty(process, 'resourcesPath', { value: RESOURCES, configurable: true });
			fakeFiles.set(path.join(RESOURCES, 'package-type'), 'deb\n');
			// Default to a runner that allows elevation, so these tests do not depend on the
			// real sandbox. The no_new_privs refusal test overrides it.
			fakeFiles.set('/proc/self/status', 'NoNewPrivs:\t0\n');
			// process.getuid is undefined on Windows, so define it even when absent.
			Object.defineProperty(process, 'getuid', {
				value: vi.fn(() => 1000),
				configurable: true,
				writable: true,
			});
		});

		afterEach(() => {
			Object.defineProperty(process, 'resourcesPath', {
				value: originalResourcesPath,
				configurable: true,
			});
			if (originalGetuid) {
				Object.defineProperty(process, 'getuid', originalGetuid);
			} else {
				Reflect.deleteProperty(process, 'getuid');
			}
		});

		/** Init the updater, report a downloaded .deb, and return the IPC handlers. */
		async function setup(onBeforeQuitAndInstall = vi.fn(), onInstallFailed?: () => void) {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0], {
				onBeforeQuitAndInstall,
				onInstallFailed,
			});
			const downloaded = mockAutoUpdater.on.mock.calls.find(
				([event]) => event === 'update-downloaded'
			)?.[1] as (info: unknown) => void;
			downloaded({ version: '1.1.4-RC', downloadedFile: DEB });
			return {
				install: ipcHandlers.get('updates:install')!,
				getStatus: ipcHandlers.get('updates:getStatus')! as () => {
					status: string;
					error?: string;
				},
			};
		}

		it('refuses to quit under no_new_privs and says how to install the kept package', async () => {
			fakeFiles.set('/proc/self/status', 'Name:\tmaestro\nNoNewPrivs:\t1\nSeccomp:\t0\n');
			const onBeforeQuitAndInstall = vi.fn();
			const { install, getStatus } = await setup(onBeforeQuitAndInstall);

			const result = await install();

			expect(result).toMatchObject({
				accepted: false,
				error: expect.stringContaining('no_new_privs'),
			});
			expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();
			expect(onBeforeQuitAndInstall).not.toHaveBeenCalled();
			const status = getStatus();
			expect(status.status).toBe('error');
			expect(status.error).toContain('no_new_privs');
			expect(status.error).toContain(`kept at ${DEB}`);
			expect(status.error).toContain(`sudo apt install '${DEB}'`);
		});

		it('installs as usual when no_new_privs is off', async () => {
			fakeFiles.set('/proc/self/status', 'Name:\tmaestro\nNoNewPrivs:\t0\n');
			const { install } = await setup();

			const result = await install();

			expect(result).toEqual({ accepted: true });
			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
		});

		it('installs as usual when Maestro already runs as root', async () => {
			fakeFiles.set('/proc/self/status', 'NoNewPrivs:\t1\n');
			vi.mocked(process.getuid!).mockReturnValue(0);
			const { install } = await setup();

			const result = await install();

			expect(result).toEqual({ accepted: true });
			expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
		});

		it('replaces the bare package-manager error with the manual install steps', async () => {
			fakeFiles.set('/proc/self/status', 'NoNewPrivs:\t0\n');
			const errorListeners: Array<(err: Error) => void> = [];
			mockAutoUpdater.once.mockImplementation((event: string, fn: (err: Error) => void) => {
				if (event === 'error') errorListeners.push(fn);
			});
			const onInstallFailed = vi.fn();
			const { install, getStatus } = await setup(vi.fn(), onInstallFailed);
			const onError = mockAutoUpdater.on.mock.calls.find(([event]) => event === 'error')?.[1] as (
				err: Error
			) => void;
			// electron-updater emits 'error' synchronously inside quitAndInstall and does not quit.
			mockAutoUpdater.quitAndInstall.mockImplementation(() => {
				const err = new Error('Command sudo exited with code 1');
				onError(err);
				errorListeners.forEach((fn) => fn(err));
			});

			const result = await install();

			expect(result).toMatchObject({
				accepted: false,
				error: expect.stringContaining('Command sudo exited with code 1'),
			});
			expect(onInstallFailed).toHaveBeenCalledTimes(1);
			const status = getStatus();
			expect(status.status).toBe('error');
			expect(status.error).toContain('Command sudo exited with code 1');
			expect(status.error).toContain(`sudo apt install '${DEB}'`);
		});

		it('catches a synchronous throw from quitAndInstall and resets install confirmation', async () => {
			fakeFiles.set('/proc/self/status', 'NoNewPrivs:\t0\n');
			const onInstallFailed = vi.fn();
			const { install } = await setup(vi.fn(), onInstallFailed);
			mockAutoUpdater.quitAndInstall.mockImplementation(() => {
				throw new Error('installer boom');
			});

			const result = await install();

			expect(result).toMatchObject({
				accepted: false,
				error: expect.stringContaining('installer boom'),
			});
			expect(onInstallFailed).toHaveBeenCalledTimes(1);
		});
	});

	describe('Linux install helpers', () => {
		it('reads the no_new_privs flag from /proc status text', async () => {
			const { statusHasNoNewPrivs } = await import('../../main/auto-updater');
			expect(statusHasNoNewPrivs('Name:\tx\nNoNewPrivs:\t1\n')).toBe(true);
			expect(statusHasNoNewPrivs('Name:\tx\nNoNewPrivs:\t0\n')).toBe(false);
			expect(statusHasNoNewPrivs('Name:\tx\n')).toBe(false);
		});

		it('names the manual install command per package type, shell-quoted', async () => {
			const { manualLinuxInstallCommand } = await import('../../main/auto-updater');
			expect(manualLinuxInstallCommand('deb', "/tmp/it's.deb")).toBe(
				"sudo apt install '/tmp/it'\\''s.deb'"
			);
			expect(manualLinuxInstallCommand('rpm', '/tmp/m.rpm')).toBe("sudo rpm -U '/tmp/m.rpm'");
			expect(manualLinuxInstallCommand('pacman', '/tmp/m.pacman')).toBe(
				"sudo pacman -U '/tmp/m.pacman'"
			);
			expect(manualLinuxInstallCommand('unknown', '/tmp/m')).toBeNull();
		});
	});

	describe('updates:download handler - transient retry + error sanitization', () => {
		// The raw blob electron-updater throws on a GitHub 504: an HTTP status,
		// an HTML error page, and a dump of response headers + cookies.
		const raw504 =
			'504 "method: GET url: https://github.com/RunMaestro/Maestro/releases.atom\n\n' +
			' Data:\n <html><body><h1>504 Gateway Time-out</h1>\nThe server didn\'t respond in time.\n</body></html>\n\n " ' +
			'Headers: { "set-cookie": [ "_gh_sess=secret-cookie-value", "logged_in=no" ] }';

		beforeEach(() => {
			vi.useFakeTimers();
			mockAutoUpdater.checkForUpdates.mockReset();
			mockAutoUpdater.downloadUpdate.mockReset();
			mockAutoUpdater.setFeedURL.mockReset();
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		async function getDownloadHandler() {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);
			const handler = ipcHandlers.get('updates:download');
			expect(handler).toBeTruthy();
			return handler!;
		}

		it('retries a transient 504 on the pre-download check and then succeeds', async () => {
			mockAutoUpdater.checkForUpdates
				.mockRejectedValueOnce(new Error(raw504))
				.mockResolvedValueOnce({ updateInfo: { version: '1.2.3' } });
			mockAutoUpdater.downloadUpdate.mockResolvedValue(undefined);

			const handler = await getDownloadHandler();
			const resultPromise = handler();
			await vi.runAllTimersAsync();
			const result = await resultPromise;

			expect(result).toEqual({ success: true, version: '1.2.3' });
			expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
			expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
		});

		it('gives up after max attempts and returns a friendly, sanitized error', async () => {
			mockAutoUpdater.checkForUpdates.mockRejectedValue(new Error(raw504));

			const handler = await getDownloadHandler();
			const resultPromise = handler();
			await vi.runAllTimersAsync();
			const result = (await resultPromise) as { success: boolean; error: string };

			expect(result.success).toBe(false);
			// Three attempts: 1 initial + 2 retries.
			expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
			// Friendly message, not the raw HTML/header/cookie blob.
			expect(result.error).toContain('GitHub is temporarily unavailable');
			expect(result.error).toContain('HTTP 504');
			expect(result.error).not.toContain('<html>');
			expect(result.error).not.toContain('set-cookie');
			expect(result.error).not.toContain('_gh_sess');
		});

		it('points electron-updater at the CDN release assets when given a target tag', async () => {
			mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '1.2.3' } });
			mockAutoUpdater.downloadUpdate.mockResolvedValue(undefined);

			const handler = await getDownloadHandler();
			const resultPromise = handler({}, 'v1.2.3');
			await vi.runAllTimersAsync();
			const result = await resultPromise;

			expect(result).toEqual({ success: true, version: '1.2.3' });
			// Generic provider pointed at the release's CDN-served asset directory,
			// bypassing releases.atom entirely.
			expect(mockAutoUpdater.setFeedURL).toHaveBeenCalledWith({
				provider: 'generic',
				url: 'https://github.com/RunMaestro/Maestro/releases/download/v1.2.3/',
			});
		});

		it('falls back to the default GitHub provider when no tag is supplied', async () => {
			mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '1.2.3' } });
			mockAutoUpdater.downloadUpdate.mockResolvedValue(undefined);

			const handler = await getDownloadHandler();
			const resultPromise = handler();
			await vi.runAllTimersAsync();
			await resultPromise;

			expect(mockAutoUpdater.setFeedURL).not.toHaveBeenCalled();
		});

		it('does not retry a non-transient error', async () => {
			mockAutoUpdater.checkForUpdates.mockRejectedValue(
				new Error('ENOSPC: no space left on device')
			);

			const handler = await getDownloadHandler();
			const resultPromise = handler();
			await vi.runAllTimersAsync();
			const result = (await resultPromise) as { success: boolean; error: string };

			expect(result.success).toBe(false);
			expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
			expect(result.error).toContain('ENOSPC');
		});

		it('does not download when the check reports no update', async () => {
			mockAutoUpdater.checkForUpdates.mockResolvedValue({
				isUpdateAvailable: false,
				updateInfo: { version: '1.0.4' },
			});

			const handler = await getDownloadHandler();
			const resultPromise = handler({}, 'v1.0.4');
			await vi.runAllTimersAsync();
			const result = (await resultPromise) as { success: boolean; error: string };

			expect(result).toEqual({ success: false, error: 'No update available to download' });
			expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
		});
	});

	describe('updates:download handler - macOS architecture compatibility (#2437)', () => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
		const originalArch = Object.getOwnPropertyDescriptor(process, 'arch');

		beforeEach(() => {
			mockAutoUpdater.checkForUpdates.mockReset();
			mockAutoUpdater.downloadUpdate.mockReset();
			mockAutoUpdater.setFeedURL.mockReset();
			mockExecFileSync.mockReset();
		});

		afterEach(() => {
			if (originalPlatform) {
				Object.defineProperty(process, 'platform', originalPlatform);
			}
			if (originalArch) {
				Object.defineProperty(process, 'arch', originalArch);
			}
		});

		function setMacArch(arch: 'x64' | 'arm64') {
			Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
			Object.defineProperty(process, 'arch', { value: arch, configurable: true });
		}

		async function getDownloadHandler() {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);
			return ipcHandlers.get('updates:download')!;
		}

		const arm64OnlyInfo = {
			version: '1.1.4-RC',
			files: [{ url: 'maestro-1.1.4-RC-arm64-mac.zip' }, { url: 'maestro-1.1.4-RC-arm64-mac.dmg' }],
		};
		const bothArchInfo = {
			version: '1.1.4-RC',
			files: [{ url: 'maestro-1.1.4-RC-arm64-mac.zip' }, { url: 'maestro-1.1.4-RC-x64-mac.zip' }],
		};

		it('explains that no Intel build is available instead of downloading an arm64-only release', async () => {
			setMacArch('x64');
			mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: arm64OnlyInfo });

			const handler = await getDownloadHandler();
			const result = (await handler({}, 'v1.1.4-RC')) as { success: boolean; error: string };

			expect(result.success).toBe(false);
			expect(result.error).toContain('v1.1.4-RC has no macOS Intel (x64) build available');
			expect(result.error).toContain('https://github.com/RunMaestro/Maestro/releases');
			expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
		});

		it('downloads when the manifest lists an x64 build for an Intel Mac', async () => {
			setMacArch('x64');
			mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: bothArchInfo });
			mockAutoUpdater.downloadUpdate.mockResolvedValue(undefined);

			const handler = await getDownloadHandler();
			const result = (await handler({}, 'v1.1.4-RC')) as { success: boolean; version: string };

			expect(result).toEqual({ success: true, version: '1.1.4-RC' });
			expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
		});

		it('allows an arm64-only manifest on Apple Silicon', async () => {
			setMacArch('arm64');
			mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: arm64OnlyInfo });
			mockAutoUpdater.downloadUpdate.mockResolvedValue(undefined);

			const handler = await getDownloadHandler();
			const result = (await handler({}, 'v1.1.4-RC')) as { success: boolean; version: string };

			expect(result).toEqual({ success: true, version: '1.1.4-RC' });
			expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
		});

		it('reads the legacy path field when files is absent', async () => {
			setMacArch('x64');
			mockAutoUpdater.checkForUpdates.mockResolvedValue({
				updateInfo: { version: '1.1.4-RC', path: 'maestro-1.1.4-RC-arm64-mac.zip' },
			});

			const handler = await getDownloadHandler();
			const result = (await handler({}, 'v1.1.4-RC')) as { success: boolean; error: string };

			expect(result.success).toBe(false);
			expect(result.error).toContain('no macOS Intel (x64) build available');
			expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
		});

		it('allows an arm64-only manifest for an x64 build running under Rosetta', async () => {
			setMacArch('x64');
			mockExecFileSync.mockReturnValue('1\n');
			mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: arm64OnlyInfo });
			mockAutoUpdater.downloadUpdate.mockResolvedValue(undefined);

			const handler = await getDownloadHandler();
			const result = (await handler({}, 'v1.1.4-RC')) as { success: boolean; version: string };

			expect(result).toEqual({ success: true, version: '1.1.4-RC' });
			expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
			expect(mockExecFileSync).toHaveBeenCalledWith(
				'sysctl',
				['-n', 'sysctl.proc_translated'],
				expect.any(Object)
			);
		});

		it('refuses an x64 .dmg whose only .zip is arm64', async () => {
			setMacArch('x64');
			mockExecFileSync.mockReturnValue('0\n');
			const { incompatibleMacUpdateMessage } = await import('../../main/auto-updater');
			const message = incompatibleMacUpdateMessage({
				version: '1.1.4-RC',
				files: [{ url: 'maestro-1.1.4-RC-x64-mac.dmg' }, { url: 'maestro-1.1.4-RC-arm64-mac.zip' }],
			});

			expect(message).toContain('no macOS Intel (x64) build available');
		});

		it('allows a native Intel x64 .zip', async () => {
			setMacArch('x64');
			mockExecFileSync.mockReturnValue('0\n');
			const { incompatibleMacUpdateMessage } = await import('../../main/auto-updater');

			expect(
				incompatibleMacUpdateMessage({
					version: '1.1.4-RC',
					files: [{ url: 'maestro-1.1.4-RC-x64-mac.zip' }],
				})
			).toBeNull();
		});

		it('allows a native Intel x64 non-pkg/non-dmg fallback file', async () => {
			setMacArch('x64');
			mockExecFileSync.mockReturnValue('0\n');
			const { incompatibleMacUpdateMessage } = await import('../../main/auto-updater');

			expect(
				incompatibleMacUpdateMessage({
					version: '1.1.4-RC',
					files: [{ url: 'maestro-1.1.4-RC-x64-mac.tar.gz' }],
				})
			).toBeNull();
		});
	});

	describe('updates:rollback handler', () => {
		beforeEach(() => {
			vi.useFakeTimers();
			mockAutoUpdater.checkForUpdates.mockReset();
			mockAutoUpdater.downloadUpdate.mockReset();
			mockAutoUpdater.setFeedURL.mockReset();
			mockAutoUpdater.allowDowngrade = false;
			mockRollbackTargetRefusal.mockReset();
			mockRollbackTargetRefusal.mockResolvedValue(null);
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		async function getRollbackHandler() {
			const { initAutoUpdater, __setAutoUpdaterForTesting } =
				await import('../../main/auto-updater');
			__setAutoUpdaterForTesting(
				mockAutoUpdater as unknown as Parameters<typeof __setAutoUpdaterForTesting>[0]
			);
			initAutoUpdater({} as Parameters<typeof initAutoUpdater>[0]);
			const handler = ipcHandlers.get('updates:rollback');
			expect(handler).toBeTruthy();
			return handler!;
		}

		it('downloads an older release with allowDowngrade on, then switches it back off', async () => {
			let downgradeDuringCheck: boolean | undefined;
			mockAutoUpdater.checkForUpdates.mockImplementation(async () => {
				downgradeDuringCheck = mockAutoUpdater.allowDowngrade;
				return { isUpdateAvailable: true, updateInfo: { version: '1.0.3' } };
			});
			mockAutoUpdater.downloadUpdate.mockResolvedValue(undefined);

			const handler = await getRollbackHandler();
			const resultPromise = handler({}, '1.0.3');
			await vi.runAllTimersAsync();
			const result = await resultPromise;

			expect(result).toEqual({ success: true, version: '1.0.3' });
			expect(mockAutoUpdater.setFeedURL).toHaveBeenCalledWith({
				provider: 'generic',
				url: 'https://github.com/RunMaestro/Maestro/releases/download/v1.0.3/',
			});
			expect(downgradeDuringCheck).toBe(true);
			expect(mockAutoUpdater.allowDowngrade).toBe(false);
		});

		it('switches allowDowngrade back off when the download fails', async () => {
			mockAutoUpdater.checkForUpdates.mockResolvedValue({
				isUpdateAvailable: true,
				updateInfo: { version: '1.0.3' },
			});
			mockAutoUpdater.downloadUpdate.mockRejectedValue(new Error('ENOSPC: disk full'));

			const handler = await getRollbackHandler();
			const resultPromise = handler({}, 'v1.0.3');
			await vi.runAllTimersAsync();
			const result = (await resultPromise) as { success: boolean; error: string };

			expect(result.success).toBe(false);
			expect(result.error).toContain('ENOSPC');
			expect(mockAutoUpdater.allowDowngrade).toBe(false);
		});

		it.each([
			['the running version', 'v1.0.4'],
			['a newer version', 'v1.1.0'],
			['a malformed tag', '../../evil'],
		])('refuses %s without touching the updater', async (_label, tag) => {
			const handler = await getRollbackHandler();
			const result = (await handler({}, tag)) as { success: boolean; error: string };

			expect(result.success).toBe(false);
			expect(result.error).toContain('is not an earlier release');
			expect(mockAutoUpdater.setFeedURL).not.toHaveBeenCalled();
			expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
			expect(mockRollbackTargetRefusal).not.toHaveBeenCalled();
		});

		it('refuses a release the rollback rules reject, before anything downloads', async () => {
			mockRollbackTargetRefusal.mockResolvedValue(
				'v1.0.3 predates Windows code signing, and the installed Maestro only installs signed builds'
			);

			const handler = await getRollbackHandler();
			const result = (await handler({}, '1.0.3')) as { success: boolean; error: string };

			expect(mockRollbackTargetRefusal).toHaveBeenCalledWith('v1.0.3', '1.0.4');
			expect(result).toEqual({
				success: false,
				error:
					'v1.0.3 predates Windows code signing, and the installed Maestro only installs signed builds',
			});
			expect(mockAutoUpdater.setFeedURL).not.toHaveBeenCalled();
			expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
		});
	});
});
