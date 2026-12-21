/**
 * Tests for notification IPC handlers
 *
 * IMPORTANT: Custom notification commands have NO WHITELIST and NO VALIDATION.
 * Users have full control to specify ANY command, ANY path, ANY arguments.
 * This is by design - the feature supports arbitrary shell pipelines for
 * maximum flexibility (e.g., fabric | 11s, tee ~/log.txt | say, etc.)
 *
 * Note: Notification command tests are simplified due to the complexity of mocking
 * child_process spawn with all the event listeners and stdin handling.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain, BrowserWindow } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import { spawn } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Create hoisted mocks for more reliable mocking
const mocks = vi.hoisted(() => ({
	mockNotificationShow: vi.fn(),
	mockNotificationIsSupported: vi.fn().mockReturnValue(true),
	mockNotificationOn: vi.fn(),
}));

// Mock electron with a proper class for Notification
vi.mock('electron', async () => {
	const { createMockElectron } = await import('../../../helpers/mockElectron');
	class MockNotification {
		constructor(_options: { title: string; body: string; silent?: boolean }) {}
		show() {
			mocks.mockNotificationShow();
		}
		on(event: string, handler: () => void) {
			mocks.mockNotificationOn(event, handler);
		}
		static isSupported() {
			return mocks.mockNotificationIsSupported();
		}
	}

	return createMockElectron({ Notification: MockNotification });
});

// Mock deep-links module (used by notification click handler)
vi.mock('../../../../main/deep-links', () => ({
	parseDeepLink: vi.fn((url: string) => {
		if (url.includes('session/')) return { action: 'session', sessionId: 'test-session' };
		return { action: 'focus' };
	}),
	dispatchDeepLink: vi.fn(),
}));

// Mock the web-desktop bridge fan-out leaf so we can assert completion events
// reach web/mobile clients. safeSend (real) calls this before touching the
// desktop renderer, so the bridge fires even when there is no desktop window.
const broadcastBridgeEventMock = vi.fn();
vi.mock('../../../../main/web-server/handlers/bridgeHandlers', () => ({
	broadcastBridgeEvent: (...args: unknown[]) => broadcastBridgeEventMock(...args),
}));

// Mock child_process - must include default export
vi.mock('child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('child_process')>();

	const mockProcess = {
		stdin: {
			write: vi.fn((_data: string, _encoding: string, cb?: () => void) => {
				if (cb) cb();
			}),
			end: vi.fn(),
			on: vi.fn(),
		},
		stderr: {
			on: vi.fn(),
		},
		on: vi.fn(),
		kill: vi.fn(),
	};

	const mockSpawn = vi.fn(() => mockProcess);

	return {
		...actual,
		default: {
			...actual,
			spawn: mockSpawn,
		},
		spawn: mockSpawn,
	};
});

import {
	registerNotificationsHandlers,
	resetNotificationState,
	getNotificationQueueLength,
	getActiveNotificationCount,
	clearNotificationQueue,
	getNotificationMaxQueueSize,
	parseNotificationCommand,
	resolveNotificationClickWindow,
	buildNotificationEnv,
} from '../../../../main/ipc/handlers/notifications';
import type { WindowRegistry } from '../../../../main/window-registry';
import { requestFromRenderer } from '../../../../main/web-server/callbacks/remoteRequest';

vi.mock('../../../../main/web-server/callbacks/remoteRequest', () => ({
	requestFromRenderer: vi.fn().mockResolvedValue(true),
}));

/**
 * Build a minimal fake BrowserWindow shared by routing and queued-delivery tests.
 */
function makeFakeWindow(destroyed = false): Electron.BrowserWindow {
	return {
		isDestroyed: () => destroyed,
		isMinimized: () => false,
		show: vi.fn(),
		focus: vi.fn(),
		webContents: { send: vi.fn(), once: vi.fn(), isDestroyed: () => destroyed },
	} as unknown as Electron.BrowserWindow;
}

/** Build a fake WindowRegistry exposing just the two methods the resolver uses. */
function makeFakeRegistry(
	sessionToWindow: Record<string, string>,
	windows: Record<string, Electron.BrowserWindow>
): WindowRegistry {
	return {
		getWindowForSession: vi.fn((sessionId: string) => sessionToWindow[sessionId] ?? null),
		get: vi.fn((windowId: string) =>
			windows[windowId] ? { browserWindow: windows[windowId] } : undefined
		),
	} as unknown as WindowRegistry;
}

describe('Notification IPC Handlers', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;

	const mockGetMainWindow = vi.fn().mockReturnValue(null);

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
		mockGetMainWindow.mockReturnValue(null);
		resetNotificationState();
		ipc.clear();

		// Reset mocks
		mocks.mockNotificationIsSupported.mockReturnValue(true);
		mocks.mockNotificationShow.mockClear();
		mocks.mockNotificationOn.mockClear();

		registerNotificationsHandlers({ getMainWindow: mockGetMainWindow });
	});

	afterEach(() => {
		vi.clearAllMocks();
		resetNotificationState();
	});

	describe('handler registration', () => {
		it('should register all notification handlers', () => {
			expect(handlers.has('notification:show')).toBe(true);
			expect(handlers.has('notification:speak')).toBe(true);
			expect(handlers.has('notification:stopSpeak')).toBe(true);
		});
	});

	describe('notification:show', () => {
		it('should show OS notification when supported', async () => {
			mocks.mockNotificationIsSupported.mockReturnValue(true);

			const handler = handlers.get('notification:show')!;
			const result = await handler({}, 'Test Title', 'Test Body');

			expect(result.success).toBe(true);
			expect(mocks.mockNotificationShow).toHaveBeenCalled();
		});

		it('should return error when notifications not supported', async () => {
			mocks.mockNotificationIsSupported.mockReturnValue(false);

			const handler = handlers.get('notification:show')!;
			const result = await handler({}, 'Test Title', 'Test Body');

			expect(result.success).toBe(false);
			expect(result.error).toBe('Notifications not supported');
		});

		it('should handle empty strings', async () => {
			const handler = handlers.get('notification:show')!;
			const result = await handler({}, '', '');

			expect(result.success).toBe(true);
			expect(mocks.mockNotificationShow).toHaveBeenCalled();
		});

		it('should handle special characters', async () => {
			const handler = handlers.get('notification:show')!;
			const result = await handler({}, 'Title with "quotes"', "Body with 'apostrophes' & symbols");

			expect(result.success).toBe(true);
		});

		it('should handle unicode', async () => {
			const handler = handlers.get('notification:show')!;
			const result = await handler({}, '通知タイトル', '通知本文 🎉');

			expect(result.success).toBe(true);
		});

		it('should handle exceptions gracefully', async () => {
			// Make mockNotificationShow throw an error
			mocks.mockNotificationShow.mockImplementation(() => {
				throw new Error('Notification failed');
			});

			const handler = handlers.get('notification:show')!;
			const result = await handler({}, 'Test Title', 'Test Body');

			expect(result.success).toBe(false);
			expect(result.error).toBe('Error: Notification failed');
		});
	});

	describe('notification:show click-to-navigate', () => {
		it('opens the named terminal only after a native notification click', async () => {
			const send = vi.fn();
			const focus = vi.fn();
			const show = vi.fn();
			const target = {
				isDestroyed: () => false,
				isMinimized: () => false,
				show,
				focus,
				webContents: { send, isDestroyed: () => false, once: vi.fn() },
			} as unknown as Electron.BrowserWindow;
			mockGetMainWindow.mockReturnValue(target);
			handlers.get('notification:ready')!({ sender: target.webContents });
			const action = { kind: 'open-terminal' as const, sessionId: 'session-123', tabRef: 'term-1' };
			await handlers.get('notification:show')!(
				{},
				'Input needed',
				'Sudo',
				'session-123',
				undefined,
				action
			);
			expect(focus).not.toHaveBeenCalled();
			const click = mocks.mockNotificationOn.mock.calls.find((call: any[]) => call[0] === 'click');
			click![1]();
			expect(focus).toHaveBeenCalledOnce();
			expect(show).toHaveBeenCalledOnce();
			expect(send).toHaveBeenCalledWith('notification:clickAction', action);
		});

		it.each(['absent', 'destroyed'] as const)(
			'replays a clicked action only after the replacement renderer is ready (%s window)',
			async (state) => {
				const ensureMainWindow = vi.fn();
				registerNotificationsHandlers({ getMainWindow: mockGetMainWindow, ensureMainWindow });
				mockGetMainWindow.mockReturnValue(state === 'absent' ? null : { isDestroyed: () => true });
				const action = {
					kind: 'open-terminal' as const,
					sessionId: 'session-123',
					tabRef: 'term-1',
				};
				await handlers.get('notification:show')!(
					{},
					'Input needed',
					'Sudo',
					'session-123',
					undefined,
					action
				);
				mocks.mockNotificationOn.mock.calls.find((call: any[]) => call[0] === 'click')![1]();
				expect(ensureMainWindow).toHaveBeenCalledOnce();
				const send = vi.fn();
				const once = vi.fn();
				const target = {
					isDestroyed: () => false,
					isMinimized: () => false,
					show: vi.fn(),
					focus: vi.fn(),
					webContents: { send, once, isDestroyed: () => false },
				};
				mockGetMainWindow.mockReturnValue(target);
				expect(send).not.toHaveBeenCalled();
				handlers.get('notification:ready')!({ sender: {} });
				expect(send).not.toHaveBeenCalled();
				handlers.get('notification:ready')!({ sender: target.webContents });
				expect(send).toHaveBeenCalledExactlyOnceWith('notification:clickAction', action);
				handlers.get('notification:ready')!({ sender: target.webContents });
				expect(send).toHaveBeenCalledOnce();
				// A renderer reload must queue another click until the new listener exists.
				once.mock.calls[0][1]();
				mocks.mockNotificationOn.mock.calls.find((call: any[]) => call[0] === 'click')![1]();
				expect(send).toHaveBeenCalledOnce();
				handlers.get('notification:ready')!({ sender: target.webContents });
				expect(send).toHaveBeenCalledTimes(2);
			}
		);

		it.each([true, false])(
			'routes terminal clicks to the owning renderer (already ready: %s)',
			async (alreadyReady) => {
				const mainWindow = makeFakeWindow();
				const ownerWindow = makeFakeWindow();
				const registry = makeFakeRegistry({ 'agent-7': 'win-owner' }, { 'win-owner': ownerWindow });
				registerNotificationsHandlers({
					getMainWindow: () => mainWindow,
					getWindowRegistry: () => registry,
				});
				vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mainWindow, ownerWindow]);
				handlers.get('notification:ready')!({ sender: mainWindow.webContents });
				if (alreadyReady) handlers.get('notification:ready')!({ sender: ownerWindow.webContents });
				const action = { kind: 'open-terminal' as const, sessionId: 'agent-7', tabRef: 'input' };
				await handlers.get('notification:show')!(
					{},
					'Input needed',
					'Prompt',
					'agent-7',
					undefined,
					action
				);
				mocks.mockNotificationOn.mock.calls.find((call: any[]) => call[0] === 'click')![1]();
				if (!alreadyReady) {
					expect(ownerWindow.webContents.send).not.toHaveBeenCalled();
					handlers.get('notification:ready')!({ sender: {} });
					expect(ownerWindow.webContents.send).not.toHaveBeenCalled();
					handlers.get('notification:ready')!({ sender: ownerWindow.webContents });
				}
				expect(ownerWindow.webContents.send).toHaveBeenCalledExactlyOnceWith(
					'notification:clickAction',
					action
				);
				expect(ownerWindow.focus).toHaveBeenCalledOnce();
				expect(mainWindow.focus).not.toHaveBeenCalled();
				expect(mainWindow.webContents.send).not.toHaveBeenCalled();
			}
		);

		it('does not let an unready secondary window block a ready primary action', async () => {
			const mainWindow = makeFakeWindow();
			const ownerWindow = makeFakeWindow();
			const registry = makeFakeRegistry({ 'agent-7': 'win-owner' }, { 'win-owner': ownerWindow });
			registerNotificationsHandlers({
				getMainWindow: () => mainWindow,
				getWindowRegistry: () => registry,
			});
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mainWindow, ownerWindow]);
			handlers.get('notification:ready')!({ sender: mainWindow.webContents });
			const remoteAction = {
				kind: 'open-terminal' as const,
				sessionId: 'agent-7',
				tabRef: 'input',
			};
			const mainAction = {
				kind: 'open-terminal' as const,
				sessionId: 'main-agent',
				tabRef: 'other',
			};
			for (const action of [remoteAction, mainAction]) {
				await handlers.get('notification:show')!(
					{},
					'Input needed',
					'Prompt',
					action.sessionId,
					undefined,
					action
				);
				mocks.mockNotificationOn.mock.calls
					.filter((call: any[]) => call[0] === 'click')
					.at(-1)![1]();
			}
			expect(mainWindow.webContents.send).toHaveBeenCalledExactlyOnceWith(
				'notification:clickAction',
				mainAction
			);
			expect(ownerWindow.webContents.send).not.toHaveBeenCalled();
			handlers.get('notification:ready')!({ sender: ownerWindow.webContents });
			expect(ownerWindow.webContents.send).toHaveBeenCalledExactlyOnceWith(
				'notification:clickAction',
				remoteAction
			);
		});

		it('should register close handler to prevent GC on all notifications', async () => {
			const handler = handlers.get('notification:show')!;
			await handler({}, 'Title', 'Body');

			expect(mocks.mockNotificationOn).toHaveBeenCalledWith('close', expect.any(Function));
		});

		it('should register click handler when sessionId is provided', async () => {
			const handler = handlers.get('notification:show')!;
			await handler({}, 'Title', 'Body', 'session-123');

			expect(mocks.mockNotificationOn).toHaveBeenCalledWith('close', expect.any(Function));
			expect(mocks.mockNotificationOn).toHaveBeenCalledWith('click', expect.any(Function));
		});

		it('should register click handler when sessionId and tabId are provided', async () => {
			const handler = handlers.get('notification:show')!;
			await handler({}, 'Title', 'Body', 'session-123', 'tab-456');

			expect(mocks.mockNotificationOn).toHaveBeenCalledWith('click', expect.any(Function));
		});

		it('should URI-encode sessionId and tabId in deep link URL', async () => {
			const { parseDeepLink } = await import('../../../../main/deep-links');
			const handler = handlers.get('notification:show')!;
			await handler({}, 'Title', 'Body', 'id/with/slashes', 'tab?special');

			// Find the click handler (not the close handler)
			const clickCall = mocks.mockNotificationOn.mock.calls.find(
				(call: any[]) => call[0] === 'click'
			);
			expect(clickCall).toBeDefined();
			clickCall![1]();

			expect(parseDeepLink).toHaveBeenCalledWith(
				`maestro://session/${encodeURIComponent('id/with/slashes')}/tab/${encodeURIComponent('tab?special')}`
			);
		});

		it('should not register click handler when sessionId is not provided', async () => {
			const handler = handlers.get('notification:show')!;
			await handler({}, 'Title', 'Body');

			// close handler is registered, but not click
			const clickCalls = mocks.mockNotificationOn.mock.calls.filter(
				(call: any[]) => call[0] === 'click'
			);
			expect(clickCalls).toHaveLength(0);
		});

		it('should not register click handler when sessionId is undefined', async () => {
			const handler = handlers.get('notification:show')!;
			await handler({}, 'Title', 'Body', undefined, undefined);

			const clickCalls = mocks.mockNotificationOn.mock.calls.filter(
				(call: any[]) => call[0] === 'click'
			);
			expect(clickCalls).toHaveLength(0);
		});
	});

	it('delivers an inbox terminal action to its owning window', async () => {
		const owner = makeFakeWindow();
		registerNotificationsHandlers({
			getWindowRegistry: () => makeFakeRegistry({ 'agent-7': 'secondary' }, { secondary: owner }),
		});
		const action = { kind: 'open-terminal', sessionId: 'agent-7', tabRef: 'terminal-9' };
		expect(
			await handlers.get('notification:navigateToSource')!({}, 'agent-7', undefined, action)
		).toEqual({ success: true });
		expect(requestFromRenderer).toHaveBeenCalledWith(
			owner,
			'notification:activateAction',
			expect.objectContaining({ args: [action], fallback: false })
		);
	});

	it('reports a missing destination acknowledged by the owning renderer', async () => {
		const owner = makeFakeWindow();
		registerNotificationsHandlers({ getMainWindow: () => owner });
		vi.mocked(requestFromRenderer).mockResolvedValueOnce(false);
		expect(
			await handlers.get('notification:navigateToSource')!({}, 'agent-7', undefined, {
				kind: 'open-terminal',
				sessionId: 'agent-7',
				tabRef: 'closed-terminal',
			})
		).toEqual({ success: false });
	});

	it('rejects inbox navigation when the owner renderer has been disposed', async () => {
		const owner = makeFakeWindow();
		owner.webContents.isDestroyed = () => true;
		registerNotificationsHandlers({ getMainWindow: () => owner });
		expect(
			await handlers.get('notification:navigateToSource')!({}, 'agent-7', undefined, {
				kind: 'open-terminal',
				sessionId: 'agent-7',
				tabRef: 'terminal-9',
			})
		).toEqual({ success: false });
		expect(owner.webContents.send).not.toHaveBeenCalled();
	});

	it('routes inbox source navigation to the source owner and requested tab', async () => {
		const { dispatchDeepLink } = await import('../../../../main/deep-links');
		const owner = makeFakeWindow();
		const registry = makeFakeRegistry({ 'agent-7': 'secondary' }, { secondary: owner });
		registerNotificationsHandlers({
			getMainWindow: () => makeFakeWindow(),
			getWindowRegistry: () => registry,
		});
		expect(await handlers.get('notification:navigateToSource')!({}, 'agent-7', 'tab-9')).toEqual({
			success: true,
		});
		const windowGetter = vi.mocked(dispatchDeepLink).mock.calls[0][1];
		expect(windowGetter()).toBe(owner);
	});

	describe('resolveNotificationClickWindow (multi-window routing)', () => {
		it('returns the window that owns the agent when the registry is wired', () => {
			const ownerWindow = makeFakeWindow();
			const mainWindow = makeFakeWindow();
			const registry = makeFakeRegistry({ 'agent-7': 'win-owner' }, { 'win-owner': ownerWindow });

			const resolved = resolveNotificationClickWindow('agent-7', {
				getMainWindow: () => mainWindow,
				getWindowRegistry: () => registry,
			});

			expect(resolved).toBe(ownerWindow);
			expect(registry.getWindowForSession).toHaveBeenCalledWith('agent-7');
		});

		it('falls back to the main window when no sessionId is provided', () => {
			const mainWindow = makeFakeWindow();
			const registry = makeFakeRegistry({}, {});

			const resolved = resolveNotificationClickWindow(undefined, {
				getMainWindow: () => mainWindow,
				getWindowRegistry: () => registry,
			});

			expect(resolved).toBe(mainWindow);
			expect(registry.getWindowForSession).not.toHaveBeenCalled();
		});

		it('falls back to the main window when the registry is not wired', () => {
			const mainWindow = makeFakeWindow();

			const resolved = resolveNotificationClickWindow('agent-7', {
				getMainWindow: () => mainWindow,
			});

			expect(resolved).toBe(mainWindow);
		});

		it('falls back to the main window when the agent is untracked', () => {
			const mainWindow = makeFakeWindow();
			const registry = makeFakeRegistry({}, {});

			const resolved = resolveNotificationClickWindow('ghost', {
				getMainWindow: () => mainWindow,
				getWindowRegistry: () => registry,
			});

			expect(resolved).toBe(mainWindow);
		});

		it('falls back to the main window when the owning window was destroyed', () => {
			const mainWindow = makeFakeWindow();
			const destroyedOwner = makeFakeWindow(true);
			const registry = makeFakeRegistry(
				{ 'agent-7': 'win-owner' },
				{ 'win-owner': destroyedOwner }
			);

			const resolved = resolveNotificationClickWindow('agent-7', {
				getMainWindow: () => mainWindow,
				getWindowRegistry: () => registry,
			});

			expect(resolved).toBe(mainWindow);
		});

		it('falls back to the main window when the resolved windowId is no longer registered', () => {
			const mainWindow = makeFakeWindow();
			// getWindowForSession resolves an id, but get() returns undefined (stale).
			const registry = makeFakeRegistry({ 'agent-7': 'win-stale' }, {});

			const resolved = resolveNotificationClickWindow('agent-7', {
				getMainWindow: () => mainWindow,
				getWindowRegistry: () => registry,
			});

			expect(resolved).toBe(mainWindow);
		});

		it('returns null when neither a registry match nor a main window is available', () => {
			const registry = makeFakeRegistry({}, {});

			const resolved = resolveNotificationClickWindow('agent-7', {
				getMainWindow: () => null,
				getWindowRegistry: () => registry,
			});

			expect(resolved).toBeNull();
		});

		it('routes the notification click handler through the owning window', async () => {
			const { dispatchDeepLink } = await import('../../../../main/deep-links');
			const ownerWindow = makeFakeWindow();
			const mainWindow = makeFakeWindow();
			const registry = makeFakeRegistry({ 'agent-7': 'win-owner' }, { 'win-owner': ownerWindow });

			// Re-register the handlers with a registry-aware dependency set; this
			// overwrites the channel entries captured in beforeEach.
			registerNotificationsHandlers({
				getMainWindow: () => mainWindow,
				getWindowRegistry: () => registry,
			});

			const handler = handlers.get('notification:show')!;
			await handler({}, 'Title', 'Body', 'agent-7');

			const clickCall = mocks.mockNotificationOn.mock.calls.find(
				(call: unknown[]) => call[0] === 'click'
			);
			expect(clickCall).toBeDefined();
			// Invoke the click handler the way the OS would.
			(clickCall![1] as () => void)();

			expect(dispatchDeepLink).toHaveBeenCalledTimes(1);
			// The second argument is the lazy window getter; it must resolve to the
			// owning window, not the primary.
			const windowGetter = vi.mocked(dispatchDeepLink).mock.calls[0][1];
			expect(windowGetter()).toBe(ownerWindow);
			expect(registry.getWindowForSession).toHaveBeenCalledWith('agent-7');
		});
	});

	describe('notification:stopSpeak', () => {
		it('should return error when no active notification process', async () => {
			const handler = handlers.get('notification:stopSpeak')!;
			const result = await handler({}, 999);

			expect(result.success).toBe(false);
			expect(result.error).toBe('No active notification process with that ID');
		});

		// A notification command runs in a shell, and users chain commands with
		// pipes ("tee ~/log.txt | say"). SIGTERM to the shell alone leaves the
		// pipeline running: the speech goes on, and the queue waits for it.
		it.skipIf(process.platform === 'win32')(
			'should stop every process in a piped command, not just the shell',
			async () => {
				const actual = await vi.importActual<typeof import('child_process')>('child_process');
				let closed: Promise<unknown> | undefined;
				vi.mocked(spawn).mockImplementationOnce(((...args: Parameters<typeof actual.spawn>) => {
					const child = actual.spawn(...args);
					closed = once(child, 'close');
					return child;
				}) as typeof spawn);

				const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-notification-stop-'));
				const pidFile = path.join(dir, 'speaker.pid');
				// A killed process still answers kill(pid, 0) as a zombie until its new
				// parent reaps it, which some hosts do late. A zombie has stopped, so
				// ask ps for the state instead. ps exits non-zero once the pid is gone.
				const isRunning = (pid: number): boolean => {
					try {
						return !actual
							.execFileSync('ps', ['-o', 'stat=', '-p', String(pid)])
							.toString()
							.trim()
							.startsWith('Z');
					} catch {
						return false;
					}
				};
				const waitFor = async (check: () => boolean, timeoutMs: number): Promise<boolean> => {
					const deadline = Date.now() + timeoutMs;
					while (!check()) {
						if (Date.now() > deadline) return false;
						await new Promise((resolve) => setTimeout(resolve, 20));
					}
					return true;
				};
				let pid: number | undefined;

				try {
					// The second stage stands in for a speaker: it records its pid and runs on.
					const speak = handlers.get('notification:speak')!;
					const response = await speak(
						{},
						'Task finished',
						`cat | sh -c 'echo $$ > "$1"; exec sleep 30' sh '${pidFile}'`
					);
					expect(response.success).toBe(true);
					expect(
						await waitFor(
							() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '',
							3000
						)
					).toBe(true);
					pid = Number(fs.readFileSync(pidFile, 'utf8').trim());

					const stop = handlers.get('notification:stopSpeak')!;
					expect(await stop({}, response.notificationId)).toEqual({ success: true });

					await waitFor(() => !isRunning(pid!), 4000);
					expect(isRunning(pid)).toBe(false);
				} finally {
					if (pid !== undefined && isRunning(pid)) process.kill(pid, 'SIGKILL');
					// Let the queue see the command finish before the next test resets it.
					await closed;
					fs.rmSync(dir, { recursive: true, force: true });
				}
			}
		);
	});

	describe('notification state utilities', () => {
		it('should track notification queue length', () => {
			expect(getNotificationQueueLength()).toBe(0);
		});

		it('should track active notification count', () => {
			expect(getActiveNotificationCount()).toBe(0);
		});

		it('should clear notification queue', () => {
			clearNotificationQueue();
			expect(getNotificationQueueLength()).toBe(0);
		});

		it('should reset notification state', () => {
			resetNotificationState();
			expect(getNotificationQueueLength()).toBe(0);
			expect(getActiveNotificationCount()).toBe(0);
		});

		it('should return max queue size', () => {
			expect(getNotificationMaxQueueSize()).toBe(10);
		});
	});

	/**
	 * Custom notification command parsing tests
	 *
	 * CRITICAL: These tests verify that there is NO WHITELIST and NO VALIDATION
	 * on custom notification commands. Users have FULL CONTROL to specify:
	 * - ANY executable path (absolute or relative)
	 * - ANY binary name
	 * - ANY arguments and flags
	 * - ANY shell pipeline (pipes, redirects, etc.)
	 *
	 * This design allows maximum flexibility for users to integrate with
	 * any tooling they prefer (TTS engines, AI summarizers, logging, etc.)
	 */
	describe('custom notification command parsing - NO WHITELIST, ANY COMMAND ALLOWED', () => {
		it('should return default command (say) when none provided', () => {
			const result = parseNotificationCommand();
			expect(result).toBe('say');
		});

		it('should return default command for empty string', () => {
			const result = parseNotificationCommand('');
			expect(result).toBe('say');
		});

		it('should return default command for whitespace-only string', () => {
			const result = parseNotificationCommand('   ');
			expect(result).toBe('say');
		});

		// Explicit NO WHITELIST tests - any command should be passed through unchanged
		it('should NOT validate or whitelist commands - any binary name is allowed', () => {
			// These would have been blocked by a whitelist - verify they pass through
			expect(parseNotificationCommand('my-custom-binary')).toBe('my-custom-binary');
			expect(parseNotificationCommand('totally-unknown-command')).toBe('totally-unknown-command');
			expect(parseNotificationCommand('arbitrary_executable')).toBe('arbitrary_executable');
		});

		it('should NOT validate or whitelist paths - any absolute path is allowed', () => {
			expect(parseNotificationCommand('/usr/local/bin/my-custom-tool')).toBe(
				'/usr/local/bin/my-custom-tool'
			);
			expect(parseNotificationCommand('/Users/pedram/go/bin/fabric')).toBe(
				'/Users/pedram/go/bin/fabric'
			);
			expect(parseNotificationCommand('/opt/homebrew/bin/anything')).toBe(
				'/opt/homebrew/bin/anything'
			);
			expect(parseNotificationCommand('/some/deeply/nested/path/to/binary')).toBe(
				'/some/deeply/nested/path/to/binary'
			);
		});

		it('should NOT validate or whitelist arguments - any arguments are allowed', () => {
			expect(parseNotificationCommand('say -v Alex')).toBe('say -v Alex');
			expect(parseNotificationCommand('cmd --flag1 --flag2=value -x -y -z')).toBe(
				'cmd --flag1 --flag2=value -x -y -z'
			);
			expect(parseNotificationCommand('binary arg1 arg2 arg3 "quoted arg"')).toBe(
				'binary arg1 arg2 arg3 "quoted arg"'
			);
		});

		it('should allow shell pipelines with any commands', () => {
			expect(parseNotificationCommand('tee ~/log.txt | say')).toBe('tee ~/log.txt | say');
			expect(parseNotificationCommand('cmd1 | cmd2 | cmd3')).toBe('cmd1 | cmd2 | cmd3');
		});

		it('should allow complex command chains with redirects and pipes', () => {
			const complexCommand =
				'/Users/pedram/go/bin/fabric --pattern ped_summarize_conversational --model gpt-5-mini --raw 2>/dev/null | /Users/pedram/.local/bin/11s --voice NFQv27BRKPFgprCm0xgr';
			expect(parseNotificationCommand(complexCommand)).toBe(complexCommand);
		});

		it('should trim leading and trailing whitespace only', () => {
			expect(parseNotificationCommand('  say  ')).toBe('say');
			expect(parseNotificationCommand('\t/path/to/cmd\n')).toBe('/path/to/cmd');
		});

		// Common TTS commands work, but are NOT special-cased or whitelisted
		it('should accept common TTS commands (not because whitelisted, but because any command works)', () => {
			expect(parseNotificationCommand('say')).toBe('say');
			expect(parseNotificationCommand('espeak')).toBe('espeak');
			expect(parseNotificationCommand('espeak-ng')).toBe('espeak-ng');
			expect(parseNotificationCommand('festival --tts')).toBe('festival --tts');
			expect(parseNotificationCommand('flite')).toBe('flite');
			expect(parseNotificationCommand('spd-say')).toBe('spd-say');
		});

		// Non-TTS commands are equally valid
		it('should accept non-TTS commands for logging, processing, or other purposes', () => {
			expect(parseNotificationCommand('tee ~/notifications.log')).toBe('tee ~/notifications.log');
			expect(parseNotificationCommand('cat >> ~/log.txt')).toBe('cat >> ~/log.txt');
			expect(parseNotificationCommand('curl -X POST https://webhook.example.com')).toBe(
				'curl -X POST https://webhook.example.com'
			);
		});
	});

	describe('buildNotificationEnv', () => {
		it('inherits the parent environment so PATH etc. survive', () => {
			const env = buildNotificationEnv();
			expect(env.PATH).toBe(process.env.PATH);
		});

		it('adds no MAESTRO_NOTIFY_* vars when no context is provided', () => {
			const env = buildNotificationEnv();
			expect(env.MAESTRO_NOTIFY_AGENT).toBeUndefined();
			expect(env.MAESTRO_NOTIFY_TAB).toBeUndefined();
			expect(env.MAESTRO_NOTIFY_GROUP).toBeUndefined();
			expect(env.MAESTRO_NOTIFY_TASK).toBeUndefined();
		});

		it('maps provided context onto MAESTRO_NOTIFY_* vars', () => {
			const env = buildNotificationEnv({
				agent: 'refactor-auth',
				tab: 'main',
				group: 'Backend',
				task: 'Fix the login bug',
			});
			expect(env.MAESTRO_NOTIFY_AGENT).toBe('refactor-auth');
			expect(env.MAESTRO_NOTIFY_TAB).toBe('main');
			expect(env.MAESTRO_NOTIFY_GROUP).toBe('Backend');
			expect(env.MAESTRO_NOTIFY_TASK).toBe('Fix the login bug');
		});

		it('omits empty-string fields so commands can test for presence', () => {
			const env = buildNotificationEnv({ agent: 'solo', tab: '', group: undefined });
			expect(env.MAESTRO_NOTIFY_AGENT).toBe('solo');
			expect(env.MAESTRO_NOTIFY_TAB).toBeUndefined();
			expect(env.MAESTRO_NOTIFY_GROUP).toBeUndefined();
		});
	});

	describe('notification:speak empty content handling', () => {
		it('should skip notification when text is empty', async () => {
			const handler = handlers.get('notification:speak')!;
			const result = await handler({}, '', 'say');

			expect(result.success).toBe(true);
			expect(getNotificationQueueLength()).toBe(0); // Should not be queued
		});

		it('should skip notification when text is only whitespace', async () => {
			const handler = handlers.get('notification:speak')!;
			const result = await handler({}, '   \t\n   ', 'say');

			expect(result.success).toBe(true);
			expect(getNotificationQueueLength()).toBe(0); // Should not be queued
		});

		it('should skip notification when text is null/undefined', async () => {
			const handler = handlers.get('notification:speak')!;

			// Test with undefined
			let result = await handler({}, undefined, 'say');
			expect(result.success).toBe(true);
			expect(getNotificationQueueLength()).toBe(0);

			// Test with null
			result = await handler({}, null, 'say');
			expect(result.success).toBe(true);
			expect(getNotificationQueueLength()).toBe(0);
		});
	});

	describe('notification queue size limit', () => {
		it('should reject requests when queue is full', async () => {
			const handler = handlers.get('notification:speak')!;
			const maxSize = getNotificationMaxQueueSize();

			// The flow is:
			// 1. First call: item added to queue, processNextNotification() shifts it out to process
			// 2. executeNotificationCommand() creates a spawn that never completes, so isNotificationProcessing stays true
			// 3. Subsequent calls: items are added to queue but not processed (isNotificationProcessing is true)
			// 4. Queue accumulates items 2 through maxSize (first one was shifted out)
			// 5. We need maxSize + 1 calls total to fill the queue to maxSize items

			// First call - this item gets shifted out of queue immediately for processing
			handler({}, 'Message 0');

			// Allow the async processNextNotification to start (shifts item from queue)
			await new Promise((resolve) => setTimeout(resolve, 10));

			// Now isNotificationProcessing is true, so subsequent items stay in queue
			// Add maxSize more items - this should fill the queue to maxSize
			for (let i = 1; i <= maxSize; i++) {
				handler({}, `Message ${i}`);
			}

			// Small delay to ensure all are queued
			await new Promise((resolve) => setTimeout(resolve, 10));

			// Verify queue is at capacity
			expect(getNotificationQueueLength()).toBe(maxSize);

			// Now try to add one more - should be rejected immediately
			// This will resolve immediately with error because queue >= maxSize check triggers
			const result = await handler({}, 'One more message');

			expect(result.success).toBe(false);
			expect(result.error).toContain('queue is full');
			expect(result.error).toContain(`max ${maxSize}`);

			// Clean up - reset all notification state including clearing the queue
			resetNotificationState();
		});
	});

	describe('notification:commandCompleted web-desktop bridge fanout', () => {
		it('routes completion through safeSend so web clients see it with no desktop window', async () => {
			// mockGetMainWindow returns null, so there is no desktop renderer to
			// reach. Before the safeSend migration this used BrowserWindow.getAllWindows()
			// (empty in tests), so web/mobile clients silently missed the event. Now
			// the completion must still fan out to the bridge.
			const handler = handlers.get('notification:speak')!;
			const speakResult = await handler({}, 'hello world');
			expect(speakResult.success).toBe(true);
			const notificationId = speakResult.notificationId as number;

			// Grab the spawned child and fire its 'close' handler to drive completion.
			const child = vi.mocked(spawn).mock.results[0].value as unknown as {
				on: ReturnType<typeof vi.fn>;
			};
			const closeCall = child.on.mock.calls.find((c: unknown[]) => c[0] === 'close');
			expect(closeCall).toBeDefined();
			(closeCall![1] as (code: number, signal: string | null) => void)(0, null);

			expect(broadcastBridgeEventMock).toHaveBeenCalledWith('notification:commandCompleted', [
				notificationId,
			]);

			resetNotificationState();
		});
	});
});
