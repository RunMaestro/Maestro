import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain } from 'electron';

// Track registered handlers
const registeredHandlers = new Map<string, Function>();

// Desktop windows the Auto Run mirror forward should reach. Mutated per test.
let mockBrowserWindows: any[] = [];

// Mock ipcMain
vi.mock('electron', () => ({
	ipcMain: {
		handle: vi.fn((channel: string, handler: Function) => {
			registeredHandlers.set(channel, handler);
		}),
	},
	app: {
		getVersion: vi.fn(() => '0.0.0-test'),
	},
	BrowserWindow: {
		getAllWindows: vi.fn(() => mockBrowserWindows),
	},
}));

// Mock logger
vi.mock('../../../../main/utils/logger', () => ({
	logger: {
		warn: vi.fn(),
		error: vi.fn(),
		info: vi.fn(),
		debug: vi.fn(),
	},
}));

// Mock WebServer class
vi.mock('../../../../main/web-server', () => ({
	WebServer: vi.fn(),
}));

// Mock cli-server-discovery so handlers don't touch the real filesystem.
// `readCliServerInfo` mirrors the last-written info so `ensureCliServer`'s
// verification step (added when we made the discovery file write retry on
// silent failures) can succeed in tests without doing real disk I/O.
let lastWrittenInfo: any = null;
vi.mock('../../../../shared/cli-server-discovery', () => ({
	writeCliServerInfo: vi.fn((info: any) => {
		lastWrittenInfo = info;
	}),
	deleteCliServerInfo: vi.fn(() => {
		lastWrittenInfo = null;
	}),
	readCliServerInfo: vi.fn(() => lastWrittenInfo),
}));

import {
	registerWebHandlers,
	ensureCliServer,
	startCliDiscoveryWatchdog,
	stopCliDiscoveryWatchdog,
} from '../../../../main/ipc/handlers/web';
import {
	writeCliServerInfo,
	deleteCliServerInfo,
	readCliServerInfo,
} from '../../../../shared/cli-server-discovery';
import { resetAutoRunStateTracker } from '../../../../main/autorun/autorun-state-tracker';

describe('web handlers', () => {
	let mockWebServer: any;
	let webServerRef: { current: any };
	let mockCreateWebServer: any;
	let mockSettingsStore: any;

	beforeEach(() => {
		vi.clearAllMocks();
		registeredHandlers.clear();
		lastWrittenInfo = null;
		mockBrowserWindows = [];
		resetAutoRunStateTracker();
		// Re-wire the writeCliServerInfo / readCliServerInfo mocks after
		// clearAllMocks blew away their implementations.
		vi.mocked(writeCliServerInfo).mockImplementation((info: any) => {
			lastWrittenInfo = info;
		});
		vi.mocked(deleteCliServerInfo).mockImplementation(() => {
			lastWrittenInfo = null;
		});
		vi.mocked(readCliServerInfo).mockImplementation(() => lastWrittenInfo);

		// Create mock web server
		mockWebServer = {
			isActive: vi.fn().mockReturnValue(true),
			isSessionLive: vi.fn().mockReturnValue(false),
			setSessionLive: vi.fn(),
			setSessionOffline: vi.fn(),
			getSessionUrl: vi.fn().mockReturnValue('http://localhost:8080/session/123'),
			getSecureUrl: vi.fn().mockReturnValue('http://localhost:8080'),
			getLiveSessions: vi.fn().mockReturnValue([]),
			broadcastActiveSessionChange: vi.fn(),
			broadcastUserInput: vi.fn(),
			broadcastAutoRunState: vi.fn(),
			broadcastTabsChange: vi.fn(),
			requestNewTab: vi.fn().mockResolvedValue({ tabId: 'tab-2' }),
			requestCloseTab: vi.fn().mockResolvedValue(true),
			requestRenameTab: vi.fn().mockResolvedValue({ success: true }),
			requestStarTab: vi.fn().mockResolvedValue({ success: true }),
			requestMarkTabUnread: vi.fn().mockResolvedValue({ success: true }),
			broadcastSessionStateChange: vi.fn(),
			getWebClientCount: vi.fn().mockReturnValue(1),
			getSecurityToken: vi.fn().mockReturnValue('mock-security-token'),
			getPort: vi.fn().mockReturnValue(8080),
			// Models a Live Mode server by default; tests of the loopback-only
			// CLI server override it.
			isLanAccessible: vi.fn().mockReturnValue(true),
			start: vi.fn().mockResolvedValue({
				port: 8080,
				token: 'mock-security-token',
				url: 'http://localhost:8080',
			}),
			stop: vi.fn().mockResolvedValue(undefined),
		};

		webServerRef = { current: mockWebServer };
		mockCreateWebServer = vi.fn().mockReturnValue(mockWebServer);
		mockSettingsStore = {
			get: vi.fn(),
			set: vi.fn(),
		};

		registerWebHandlers({
			getWebServer: () => webServerRef.current,
			setWebServer: (server) => {
				webServerRef.current = server;
			},
			createWebServer: mockCreateWebServer,
			settingsStore: mockSettingsStore,
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('handler registration', () => {
		it('should register all web/live handlers', () => {
			expect(ipcMain.handle).toHaveBeenCalledWith('web:claimAutoRunStart', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith(
				'web:releaseAutoRunStartClaim',
				expect.any(Function)
			);
			expect(ipcMain.handle).toHaveBeenCalledWith('web:broadcastUserInput', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith(
				'web:broadcastAutoRunState',
				expect.any(Function)
			);
			expect(ipcMain.handle).toHaveBeenCalledWith('web:broadcastTabsChange', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith('web:requestNewTab', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith(
				'web:broadcastSessionState',
				expect.any(Function)
			);
			expect(ipcMain.handle).toHaveBeenCalledWith('live:toggle', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith('live:getStatus', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith('live:getDashboardUrl', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith('live:getLiveSessions', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith(
				'live:broadcastActiveSession',
				expect.any(Function)
			);
			expect(ipcMain.handle).toHaveBeenCalledWith('live:startServer', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith('live:stopServer', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith('live:persistCurrentToken', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith(
				'live:clearPersistentToken',
				expect.any(Function)
			);
			expect(ipcMain.handle).toHaveBeenCalledWith('live:disableAll', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith('webserver:getUrl', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith(
				'webserver:getConnectedClients',
				expect.any(Function)
			);
		});
	});

	describe('web:claimAutoRunStart', () => {
		it('serializes competing starts for the same agent', async () => {
			const handler = registeredHandlers.get('web:claimAutoRunStart');

			expect(await handler!({}, 'session-123')).toBe(true);
			expect(await handler!({}, 'session-123')).toBe(false);
			expect(await handler!({}, 'session-456')).toBe(true);
		});
	});

	describe('web:releaseAutoRunStartClaim', () => {
		it('releases only a start that is still provisional', async () => {
			const claim = registeredHandlers.get('web:claimAutoRunStart');
			const release = registeredHandlers.get('web:releaseAutoRunStartClaim');

			expect(await claim!({}, 'session-123')).toBe(true);
			expect(await release!({}, 'session-123')).toBe(true);
			expect(await release!({}, 'session-123')).toBe(false);
			expect(await claim!({}, 'session-123')).toBe(true);
		});
	});

	describe('web:requestNewTab', () => {
		it('creates the tab through the desktop callback registry', async () => {
			const handler = registeredHandlers.get('web:requestNewTab');
			const result = await handler!({}, 'session-123', false);

			expect(mockWebServer.requestNewTab).toHaveBeenCalledWith('session-123', false);
			expect(result).toEqual({ tabId: 'tab-2' });
		});

		it('returns null when the web server is unavailable', async () => {
			webServerRef.current = null;
			const handler = registeredHandlers.get('web:requestNewTab');

			expect(await handler!({}, 'session-123', false)).toBeNull();
		});
	});

	describe.each([
		['web:requestRenameTab', 'requestRenameTab', 'New name'],
		['web:requestStarTab', 'requestStarTab', true],
		['web:requestMarkTabUnread', 'requestMarkTabUnread', false],
	] as const)('%s', (channel, method, value) => {
		it('returns the answer of the desktop, a refusal included', async () => {
			const handler = registeredHandlers.get(channel);
			expect(await handler!({}, 'session-123', 'tab-1', value)).toEqual({ success: true });
			expect(mockWebServer[method]).toHaveBeenCalledWith('session-123', 'tab-1', value);

			const refusal = { success: false, error: 'Tab not found: tab-1' };
			mockWebServer[method].mockResolvedValue(refusal);
			expect(await handler!({}, 'session-123', 'tab-1', value)).toEqual(refusal);
		});

		it('fails when no web server is running', async () => {
			webServerRef.current = null;
			expect(
				await registeredHandlers.get(channel)!({}, 'session-123', 'tab-1', value)
			).toMatchObject({ success: false });
		});
	});

	describe('web:requestCloseTab', () => {
		it('routes the close through the desktop callback registry', async () => {
			const handler = registeredHandlers.get('web:requestCloseTab');
			expect(await handler!({}, 'session-123', 'tab-1')).toBe(true);
			expect(mockWebServer.requestCloseTab).toHaveBeenCalledWith('session-123', 'tab-1');
		});

		it('returns false when the desktop is unavailable', async () => {
			const handler = registeredHandlers.get('web:requestCloseTab');
			mockWebServer.requestCloseTab.mockResolvedValue(false);
			expect(await handler!({}, 'session-123', 'tab-1')).toBe(false);
			webServerRef.current = null;
			expect(await handler!({}, 'session-123', 'tab-1')).toBe(false);
		});
	});

	describe('web:broadcastUserInput', () => {
		it('should broadcast user input when web server has clients', async () => {
			const handler = registeredHandlers.get('web:broadcastUserInput');
			const result = await handler!({}, 'session-123', 'test command', 'ai');

			expect(mockWebServer.broadcastUserInput).toHaveBeenCalledWith(
				'session-123',
				'test command',
				'ai'
			);
			expect(result).toBe(true);
		});

		it('should return false when no clients connected', async () => {
			mockWebServer.getWebClientCount.mockReturnValue(0);

			const handler = registeredHandlers.get('web:broadcastUserInput');
			const result = await handler!({}, 'session-123', 'test', 'ai');

			expect(mockWebServer.broadcastUserInput).not.toHaveBeenCalled();
			expect(result).toBe(false);
		});

		it('should return false when web server is null', async () => {
			webServerRef.current = null;

			const handler = registeredHandlers.get('web:broadcastUserInput');
			const result = await handler!({}, 'session-123', 'test', 'ai');

			expect(result).toBe(false);
		});
	});

	describe('web:broadcastAutoRunState', () => {
		it('should broadcast auto run state', async () => {
			const state = {
				isRunning: true,
				totalTasks: 5,
				completedTasks: 2,
				currentTaskIndex: 2,
			};

			const handler = registeredHandlers.get('web:broadcastAutoRunState');
			const result = await handler!({}, 'session-123', state);

			expect(mockWebServer.broadcastAutoRunState).toHaveBeenCalledWith('session-123', state);
			expect(result).toBe(true);
		});
	});

	// Auto Run is renderer-owned, and `autorun_state` only ever reaches WebSocket
	// clients. A run started in a browser tab therefore had no path back to the
	// Electron app and the desktop drew the agent as idle for the whole run
	// (issue #1519). Main forwards a bridge-originated frame to the desktop
	// windows on the channel the mirror hook already consumes.
	describe('web:broadcastAutoRunState -> desktop mirror forward', () => {
		/** The synthetic event `handleBridgeInvoke` calls ipcMain handlers with. */
		const BRIDGE_EVENT = { senderFrame: null, frameId: -1, processId: -1, type: 'bridge' };

		const makeWindow = () => ({
			isDestroyed: vi.fn(() => false),
			webContents: { isDestroyed: vi.fn(() => false), send: vi.fn() },
		});

		const runningState = { isRunning: true, totalTasks: 3, completedTasks: 1 };

		it('forwards a web-owned run to every desktop window', async () => {
			const [a, b] = [makeWindow(), makeWindow()];
			mockBrowserWindows = [a, b];

			const handler = registeredHandlers.get('web:broadcastAutoRunState');
			await handler!(BRIDGE_EVENT, 'session-123', runningState);

			for (const win of [a, b]) {
				expect(win.webContents.send).toHaveBeenCalledWith(
					'remote:autoRunStateMirror',
					'session-123',
					runningState
				);
			}
		});

		// The echo that would break the owner: a desktop window receiving its own
		// state back can have its live run stamped `mirrored: true`, which disables
		// Stop/Skip/Resume/Abort on the very window driving the run.
		it('does not forward a run owned by a desktop renderer', async () => {
			const win = makeWindow();
			mockBrowserWindows = [win];

			const handler = registeredHandlers.get('web:broadcastAutoRunState');
			await handler!({ senderFrame: {} }, 'session-123', runningState);

			expect(win.webContents.send).not.toHaveBeenCalled();
		});

		// `null` is how the owner says the run ended. It has to reach the desktop
		// or the mirrored card outlives the run it describes.
		it('forwards a cleared run so the mirror can be torn down', async () => {
			const win = makeWindow();
			mockBrowserWindows = [win];

			const handler = registeredHandlers.get('web:broadcastAutoRunState');
			await handler!(BRIDGE_EVENT, 'session-123', null);

			expect(win.webContents.send).toHaveBeenCalledWith(
				'remote:autoRunStateMirror',
				'session-123',
				null
			);
		});

		it('skips a destroyed window and still reaches the live ones', async () => {
			const dead = makeWindow();
			dead.isDestroyed.mockReturnValue(true);
			const live = makeWindow();
			mockBrowserWindows = [dead, live];

			const handler = registeredHandlers.get('web:broadcastAutoRunState');
			await handler!(BRIDGE_EVENT, 'session-123', runningState);

			expect(dead.webContents.send).not.toHaveBeenCalled();
			expect(live.webContents.send).toHaveBeenCalled();
		});

		// A window closing mid-broadcast must not cost the others their frame, nor
		// fail the broadcast the web clients are also waiting on.
		it('keeps going when one window throws', async () => {
			const throwing = makeWindow();
			throwing.webContents.send.mockImplementation(() => {
				throw new Error('render frame disposed');
			});
			const healthy = makeWindow();
			mockBrowserWindows = [throwing, healthy];

			const handler = registeredHandlers.get('web:broadcastAutoRunState');
			const result = await handler!(BRIDGE_EVENT, 'session-123', runningState);

			expect(healthy.webContents.send).toHaveBeenCalled();
			expect(result).toBe(true);
		});

		// The forward must not depend on Live Mode having a server attached: the
		// tracker and the desktop mirror are both first-party main-process state.
		it('forwards even when no web server is attached', async () => {
			webServerRef.current = null;
			const win = makeWindow();
			mockBrowserWindows = [win];

			const handler = registeredHandlers.get('web:broadcastAutoRunState');
			const result = await handler!(BRIDGE_EVENT, 'session-123', runningState);

			expect(win.webContents.send).toHaveBeenCalled();
			expect(result).toBe(false);
		});
	});

	describe('live:toggle', () => {
		it('should enable live mode for offline session', async () => {
			mockWebServer.isSessionLive.mockReturnValue(false);

			const handler = registeredHandlers.get('live:toggle');
			const result = await handler!({}, 'session-123', 'agent-session-456');

			expect(mockWebServer.setSessionLive).toHaveBeenCalledWith('session-123', 'agent-session-456');
			expect(result).toEqual({ live: true, url: 'http://localhost:8080/session/123' });
		});

		it('should disable live mode for live session', async () => {
			mockWebServer.isSessionLive.mockReturnValue(true);

			const handler = registeredHandlers.get('live:toggle');
			const result = await handler!({}, 'session-123');

			expect(mockWebServer.setSessionOffline).toHaveBeenCalledWith('session-123');
			expect(result).toEqual({ live: false, url: null });
		});

		it('should throw when web server not initialized', async () => {
			webServerRef.current = null;

			const handler = registeredHandlers.get('live:toggle');
			await expect(handler!({}, 'session-123')).rejects.toThrow('Web server not initialized');
		});

		it('should wait for server to become active', async () => {
			// Server starts inactive, becomes active after 200ms
			let callCount = 0;
			mockWebServer.isActive.mockImplementation(() => {
				callCount++;
				return callCount > 2; // Returns true on 3rd call
			});
			mockWebServer.isSessionLive.mockReturnValue(false);

			const handler = registeredHandlers.get('live:toggle');
			const result = await handler!({}, 'session-123');

			expect(mockWebServer.isActive).toHaveBeenCalled();
			expect(result).toEqual({ live: true, url: 'http://localhost:8080/session/123' });
		});

		it('should throw if server fails to start within timeout', async () => {
			// Server never becomes active
			mockWebServer.isActive.mockReturnValue(false);

			const handler = registeredHandlers.get('live:toggle');

			// Use fake timers
			vi.useFakeTimers();

			// Start the promise and immediately attach the rejection handler
			const promise = handler!({}, 'session-123').catch((e: Error) => e);

			// Advance time past the 5000ms timeout
			await vi.runAllTimersAsync();

			// Now check the result
			const error = await promise;
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toBe('Web server failed to start');

			vi.useRealTimers();
		});
	});

	describe('live:getStatus', () => {
		it('should return live status for live session', async () => {
			mockWebServer.isSessionLive.mockReturnValue(true);

			const handler = registeredHandlers.get('live:getStatus');
			const result = await handler!({}, 'session-123');

			expect(result).toEqual({ live: true, url: 'http://localhost:8080/session/123' });
		});

		it('should return offline status for offline session', async () => {
			mockWebServer.isSessionLive.mockReturnValue(false);

			const handler = registeredHandlers.get('live:getStatus');
			const result = await handler!({}, 'session-123');

			expect(result).toEqual({ live: false, url: null });
		});

		it('should return offline when web server is null', async () => {
			webServerRef.current = null;

			const handler = registeredHandlers.get('live:getStatus');
			const result = await handler!({}, 'session-123');

			expect(result).toEqual({ live: false, url: null });
		});
	});

	describe('live:startServer', () => {
		it('should create and start web server if not exists', async () => {
			webServerRef.current = null;
			// Mock the created server to be inactive so start() is called
			mockWebServer.isActive.mockReturnValue(false);

			const handler = registeredHandlers.get('live:startServer');
			const result = await handler!({});

			expect(mockCreateWebServer).toHaveBeenCalledWith({ lanAccess: true });
			expect(webServerRef.current).toBe(mockWebServer); // Server was set
			expect(mockWebServer.start).toHaveBeenCalled();
			expect(result).toEqual({ success: true, url: 'http://localhost:8080' });
		});

		it('should push the new state to every window so the LIVE panel follows a CLI toggle', async () => {
			webServerRef.current = null;
			mockWebServer.isActive.mockReturnValue(false);
			mockWebServer.start.mockImplementation(async () => {
				mockWebServer.isActive.mockReturnValue(true);
				return { port: 8080, token: 'mock-security-token', url: 'http://localhost:8080' };
			});
			const win = {
				isDestroyed: () => false,
				webContents: { isDestroyed: () => false, send: vi.fn() },
			};
			mockBrowserWindows = [win];

			const handler = registeredHandlers.get('live:startServer');
			await handler!({});

			expect(win.webContents.send).toHaveBeenCalledWith('live:stateChanged', {
				live: true,
				url: 'http://localhost:8080',
				tunnel: { isRunning: false, url: null, error: null, health: null },
				namedTunnel: null,
				stableLink: null,
			});
		});

		it('should replace a loopback-only CLI server with a LAN server even when persistentWebLink is on', async () => {
			// The CLI server never listens on the LAN. Live ON must swap it for
			// one that does; the persistent token survives because the factory
			// reads it from settings, not from the old server.
			mockSettingsStore.get.mockImplementation((key: string, def: unknown) =>
				key === 'persistentWebLink' ? true : def
			);
			mockWebServer.isLanAccessible.mockReturnValue(false);
			const lanServer = {
				...mockWebServer,
				isActive: vi.fn().mockReturnValue(false),
				isLanAccessible: vi.fn().mockReturnValue(true),
				start: vi.fn().mockResolvedValue({
					port: 8080,
					token: 'mock-security-token',
					url: 'http://192.168.1.5:8080/mock-security-token',
				}),
			};
			mockCreateWebServer.mockReturnValueOnce(lanServer);

			const handler = registeredHandlers.get('live:startServer');
			const result = await handler!({});

			expect(mockWebServer.stop).toHaveBeenCalled();
			expect(mockCreateWebServer).toHaveBeenCalledWith({ lanAccess: true });
			expect(webServerRef.current).toBe(lanServer);
			expect(result).toEqual({
				success: true,
				url: 'http://192.168.1.5:8080/mock-security-token',
			});
		});

		it('should just start existing server if not active and persistentWebLink is on', async () => {
			mockSettingsStore.get.mockImplementation((key: string, def: unknown) =>
				key === 'persistentWebLink' ? true : def
			);
			mockWebServer.isActive.mockReturnValue(false);

			const handler = registeredHandlers.get('live:startServer');
			const result = await handler!({});

			expect(mockCreateWebServer).not.toHaveBeenCalled();
			expect(mockWebServer.start).toHaveBeenCalled();
			expect(result).toEqual({ success: true, url: 'http://localhost:8080' });
		});

		it('should return url for already running server when persistentWebLink is on', async () => {
			mockSettingsStore.get.mockImplementation((key: string, def: unknown) =>
				key === 'persistentWebLink' ? true : def
			);
			mockWebServer.isActive.mockReturnValue(true);

			const handler = registeredHandlers.get('live:startServer');
			const result = await handler!({});

			expect(mockWebServer.start).not.toHaveBeenCalled();
			expect(result).toEqual({ success: true, url: 'http://localhost:8080' });
		});

		it('should rotate the server (tear down + recreate) on Live ON when persistentWebLink is off', async () => {
			// Existing CLI-only server (e.g. spun up by ensureCliServer after a
			// previous live:stopServer). The next Live ON must mint a fresh
			// security token instead of reusing the prior one.
			mockSettingsStore.get.mockImplementation((key: string, def: unknown) =>
				key === 'persistentWebLink' ? false : def
			);
			const freshServer = {
				...mockWebServer,
				isActive: vi.fn().mockReturnValue(false),
				stop: vi.fn().mockResolvedValue(undefined),
				start: vi.fn().mockResolvedValue({
					port: 8080,
					token: 'fresh-token',
					url: 'http://localhost:8080',
				}),
				getSecurityToken: vi.fn().mockReturnValue('fresh-token'),
				getPort: vi.fn().mockReturnValue(8080),
				getSecureUrl: vi.fn().mockReturnValue('http://localhost:8080'),
			};
			mockCreateWebServer.mockReturnValueOnce(freshServer);

			const handler = registeredHandlers.get('live:startServer');
			const result = await handler!({});

			expect(mockWebServer.stop).toHaveBeenCalled();
			expect(mockCreateWebServer).toHaveBeenCalled();
			expect(freshServer.start).toHaveBeenCalled();
			expect(writeCliServerInfo).toHaveBeenCalledWith(
				expect.objectContaining({ token: 'fresh-token' })
			);
			expect(result).toEqual({ success: true, url: 'http://localhost:8080' });
		});

		it('should bail out and keep the existing server if stop() fails during rotation', async () => {
			// If stop() throws, the old server may still be bound to its port -
			// dropping the reference would leak it and the next start() would either
			// collide on a custom port or run a second server in parallel. The
			// handler must preserve the handle and surface the error.
			mockSettingsStore.get.mockImplementation((key: string, def: unknown) =>
				key === 'persistentWebLink' ? false : def
			);
			mockWebServer.stop.mockRejectedValueOnce(new Error('stop boom'));

			const handler = registeredHandlers.get('live:startServer');
			const result = await handler!({});

			expect(mockWebServer.stop).toHaveBeenCalled();
			expect(webServerRef.current).toBe(mockWebServer); // reference preserved
			expect(mockCreateWebServer).not.toHaveBeenCalled();
			expect(mockWebServer.start).not.toHaveBeenCalled();
			expect(writeCliServerInfo).not.toHaveBeenCalled();
			expect(result).toEqual({ success: false, error: 'stop boom' });
		});

		it('should reuse the server (no rotation) on Live ON when persistentWebLink is on', async () => {
			mockSettingsStore.get.mockImplementation((key: string, def: unknown) =>
				key === 'persistentWebLink' ? true : def
			);
			mockWebServer.isActive.mockReturnValue(true);

			const handler = registeredHandlers.get('live:startServer');
			await handler!({});

			expect(mockWebServer.stop).not.toHaveBeenCalled();
			expect(mockCreateWebServer).not.toHaveBeenCalled();
			expect(writeCliServerInfo).toHaveBeenCalledWith(
				expect.objectContaining({ token: 'mock-security-token' })
			);
		});

		it('should publish CLI discovery file after starting', async () => {
			mockWebServer.isActive.mockReturnValue(false);

			const handler = registeredHandlers.get('live:startServer');
			await handler!({});

			expect(writeCliServerInfo).toHaveBeenCalledWith(
				expect.objectContaining({
					port: 8080,
					token: 'mock-security-token',
					pid: expect.any(Number),
					startedAt: expect.any(Number),
				})
			);
		});

		it('should publish CLI discovery file even when server already running (persistent)', async () => {
			mockSettingsStore.get.mockImplementation((key: string, def: unknown) =>
				key === 'persistentWebLink' ? true : def
			);
			mockWebServer.isActive.mockReturnValue(true);

			const handler = registeredHandlers.get('live:startServer');
			await handler!({});

			expect(writeCliServerInfo).toHaveBeenCalledWith(
				expect.objectContaining({ port: 8080, token: 'mock-security-token' })
			);
		});

		it('should handle start errors', async () => {
			mockWebServer.isActive.mockReturnValue(false);
			mockWebServer.start.mockRejectedValue(new Error('Port in use'));

			const handler = registeredHandlers.get('live:startServer');
			const result = await handler!({});

			expect(result).toEqual({ success: false, error: 'Port in use' });
			expect(writeCliServerInfo).not.toHaveBeenCalled();
		});

		// Regression tests for #859: CLI discovery file must be refreshed so
		// `maestro-cli` can reconnect after a stop/start cycle.
		it('should refresh CLI discovery file after starting a freshly-created server', async () => {
			webServerRef.current = null;
			mockWebServer.isActive.mockReturnValue(false);

			const handler = registeredHandlers.get('live:startServer');
			await handler!({});

			expect(writeCliServerInfo).toHaveBeenCalledTimes(1);
			expect(writeCliServerInfo).toHaveBeenCalledWith(
				expect.objectContaining({
					port: 8080,
					token: 'mock-security-token',
					pid: process.pid,
				})
			);
		});

		it('should refresh CLI discovery file when the existing server is restarted (persistent)', async () => {
			mockSettingsStore.get.mockImplementation((key: string, def: unknown) =>
				key === 'persistentWebLink' ? true : def
			);
			mockWebServer.isActive.mockReturnValue(false);

			const handler = registeredHandlers.get('live:startServer');
			await handler!({});

			expect(writeCliServerInfo).toHaveBeenCalledTimes(1);
			expect(writeCliServerInfo).toHaveBeenCalledWith(
				expect.objectContaining({
					port: 8080,
					token: 'mock-security-token',
				})
			);
		});

		it('should refresh CLI discovery file when the server is already running (persistent)', async () => {
			mockSettingsStore.get.mockImplementation((key: string, def: unknown) =>
				key === 'persistentWebLink' ? true : def
			);
			mockWebServer.isActive.mockReturnValue(true);

			const handler = registeredHandlers.get('live:startServer');
			await handler!({});

			expect(writeCliServerInfo).toHaveBeenCalledTimes(1);
			expect(writeCliServerInfo).toHaveBeenCalledWith(
				expect.objectContaining({
					port: 8080,
					token: 'mock-security-token',
				})
			);
		});

		it('should not refresh CLI discovery file when start throws', async () => {
			mockWebServer.isActive.mockReturnValue(false);
			mockWebServer.start.mockRejectedValue(new Error('Port in use'));

			const handler = registeredHandlers.get('live:startServer');
			await handler!({});

			expect(writeCliServerInfo).not.toHaveBeenCalled();
		});

		// A discovery-file write failure (disk full, unwritable config dir, …)
		// must not mask a genuinely-running server - `ensureCliServer` treats
		// the write as non-fatal and `live:startServer` should too.
		it('should still report success when discovery write fails after a fresh start', async () => {
			mockWebServer.isActive.mockReturnValue(false);
			vi.mocked(writeCliServerInfo).mockImplementationOnce(() => {
				throw new Error('disk full');
			});

			const handler = registeredHandlers.get('live:startServer');
			const result = await handler!({});

			expect(mockWebServer.start).toHaveBeenCalled();
			expect(result).toEqual({ success: true, url: 'http://localhost:8080' });
		});

		it('should still report success when discovery write fails on an already-running server (persistent)', async () => {
			mockSettingsStore.get.mockImplementation((key: string, def: unknown) =>
				key === 'persistentWebLink' ? true : def
			);
			mockWebServer.isActive.mockReturnValue(true);
			vi.mocked(writeCliServerInfo).mockImplementationOnce(() => {
				throw new Error('permission denied');
			});

			const handler = registeredHandlers.get('live:startServer');
			const result = await handler!({});

			expect(mockWebServer.start).not.toHaveBeenCalled();
			expect(result).toEqual({ success: true, url: 'http://localhost:8080' });
		});
	});

	describe('live:getDashboardUrl', () => {
		it('returns the URL of a running Live Mode (LAN) server', async () => {
			const handler = registeredHandlers.get('live:getDashboardUrl');
			expect(await handler!({})).toBe('http://localhost:8080');
		});

		it('returns null for the loopback-only CLI server so auto-start still opens the LAN', async () => {
			mockWebServer.isLanAccessible.mockReturnValue(false);
			const handler = registeredHandlers.get('live:getDashboardUrl');
			expect(await handler!({})).toBeNull();
		});

		it('returns null when the server is not running', async () => {
			mockWebServer.isActive.mockReturnValue(false);
			const handler = registeredHandlers.get('live:getDashboardUrl');
			expect(await handler!({})).toBeNull();
		});
	});

	describe('live:stopServer', () => {
		it('should stop web server, delete discovery, and re-establish CLI server', async () => {
			const handler = registeredHandlers.get('live:stopServer');
			const result = await handler!({});

			expect(mockWebServer.stop).toHaveBeenCalled();
			expect(deleteCliServerInfo).toHaveBeenCalledTimes(1);
			// ensureCliServer recreates the server and republishes discovery so
			// maestro-cli keeps working after Live Mode is turned off.
			expect(webServerRef.current).toBe(mockWebServer);
			expect(writeCliServerInfo).toHaveBeenCalled();
			expect(result).toEqual({ success: true });
		});

		it('should still re-establish CLI server when no server existed', async () => {
			webServerRef.current = null;

			const handler = registeredHandlers.get('live:stopServer');
			const result = await handler!({});

			expect(mockCreateWebServer).toHaveBeenCalled();
			expect(writeCliServerInfo).toHaveBeenCalled();
			expect(result).toEqual({ success: true });
		});
	});

	describe('live:disableAll', () => {
		it('should disable all live sessions, stop server, and re-establish CLI', async () => {
			mockWebServer.getLiveSessions.mockReturnValue([
				{ sessionId: 'session-1' },
				{ sessionId: 'session-2' },
			]);

			const handler = registeredHandlers.get('live:disableAll');
			const result = await handler!({});

			expect(mockWebServer.setSessionOffline).toHaveBeenCalledWith('session-1');
			expect(mockWebServer.setSessionOffline).toHaveBeenCalledWith('session-2');
			expect(mockWebServer.stop).toHaveBeenCalled();
			expect(deleteCliServerInfo).toHaveBeenCalledTimes(1);
			// Same as stopServer: CLI must remain reachable.
			expect(writeCliServerInfo).toHaveBeenCalled();
			expect(result).toEqual({ success: true, count: 2 });
		});

		it('should push live: false once the loopback CLI server is back', async () => {
			const cliServer = {
				...mockWebServer,
				isActive: vi.fn().mockReturnValue(false),
				isLanAccessible: vi.fn().mockReturnValue(false),
				getPort: vi.fn().mockReturnValue(9090),
				getSecurityToken: vi.fn().mockReturnValue('cli-token'),
				start: vi.fn().mockResolvedValue({
					port: 9090,
					token: 'cli-token',
					url: 'http://127.0.0.1:9090/cli-token',
				}),
			};
			mockCreateWebServer.mockReturnValueOnce(cliServer);
			const win = {
				isDestroyed: () => false,
				webContents: { isDestroyed: () => false, send: vi.fn() },
			};
			mockBrowserWindows = [win];

			const handler = registeredHandlers.get('live:disableAll');
			await handler!({});

			expect(win.webContents.send).toHaveBeenCalledWith('live:stateChanged', {
				live: false,
				url: null,
				tunnel: { isRunning: false, url: null, error: null, health: null },
				namedTunnel: null,
				stableLink: null,
			});
		});

		it('should return count 0 when no live sessions', async () => {
			mockWebServer.getLiveSessions.mockReturnValue([]);

			const handler = registeredHandlers.get('live:disableAll');
			const result = await handler!({});

			expect(mockWebServer.stop).toHaveBeenCalled();
			expect(deleteCliServerInfo).toHaveBeenCalledTimes(1);
			expect(result).toEqual({ success: true, count: 0 });
		});
	});

	describe('live:persistCurrentToken', () => {
		it('should write flag before token for crash safety', async () => {
			const handler = registeredHandlers.get('live:persistCurrentToken');
			const result = await handler!({});

			expect(mockWebServer.getSecurityToken).toHaveBeenCalled();
			expect(mockSettingsStore.set).toHaveBeenCalledWith('persistentWebLink', true);
			expect(mockSettingsStore.set).toHaveBeenCalledWith('webAuthToken', 'mock-security-token');
			expect(result).toEqual({ success: true });

			// Verify crash-safe write order: flag enabled before token.
			// A crash between the two writes leaves persistentWebLink=true with
			// a missing token, which the factory handles by generating a fresh UUID.
			const setCalls = vi.mocked(mockSettingsStore.set).mock.calls;
			const flagIndex = setCalls.findIndex(([key]) => key === 'persistentWebLink');
			const tokenIndex = setCalls.findIndex(([key]) => key === 'webAuthToken');
			expect(flagIndex).toBeLessThan(tokenIndex);
		});

		it('should return failure when web server is null', async () => {
			webServerRef.current = null;

			const handler = registeredHandlers.get('live:persistCurrentToken');
			const result = await handler!({});

			expect(result).toEqual({ success: false, message: 'Web server is not running.' });
		});

		it('should return failure when web server is not active', async () => {
			mockWebServer.isActive.mockReturnValue(false);

			const handler = registeredHandlers.get('live:persistCurrentToken');
			const result = await handler!({});

			expect(result).toEqual({ success: false, message: 'Web server is not running.' });
			expect(mockWebServer.getSecurityToken).not.toHaveBeenCalled();
		});

		it('should return failure when settings write throws', async () => {
			mockSettingsStore.set.mockImplementationOnce(() => {
				throw new Error('disk full');
			});

			const handler = registeredHandlers.get('live:persistCurrentToken');
			const result = await handler!({});

			expect(result).toEqual({ success: false, message: 'disk full' });
		});
	});

	describe('live:clearPersistentToken', () => {
		it('should clear flag before token for crash safety', async () => {
			const handler = registeredHandlers.get('live:clearPersistentToken');
			const result = await handler!({});

			// Verify both writes are made
			expect(mockSettingsStore.set).toHaveBeenCalledWith('persistentWebLink', false);
			expect(mockSettingsStore.set).toHaveBeenCalledWith('webAuthToken', null);
			expect(result).toEqual({ success: true });

			// Verify crash-safe write order: flag cleared before token.
			// A crash between the two writes must leave persistentWebLink=false
			// so the factory ignores the stale token on next startup.
			const setCalls = vi.mocked(mockSettingsStore.set).mock.calls;
			const flagIndex = setCalls.findIndex(([key]) => key === 'persistentWebLink');
			const tokenIndex = setCalls.findIndex(([key]) => key === 'webAuthToken');
			expect(flagIndex).toBeLessThan(tokenIndex);
		});

		it('should return failure when settings write throws', async () => {
			mockSettingsStore.set.mockImplementationOnce(() => {
				throw new Error('disk full');
			});

			const handler = registeredHandlers.get('live:clearPersistentToken');
			const result = await handler!({});

			expect(result).toEqual({ success: false, message: 'disk full' });
		});
	});

	describe('webserver:getUrl', () => {
		it('should return web server URL', async () => {
			const handler = registeredHandlers.get('webserver:getUrl');
			const result = await handler!({});

			expect(result).toBe('http://localhost:8080');
		});

		it('should return undefined when server is null', async () => {
			webServerRef.current = null;

			const handler = registeredHandlers.get('webserver:getUrl');
			const result = await handler!({});

			expect(result).toBeUndefined();
		});
	});

	describe('webserver:getConnectedClients', () => {
		it('should return client count', async () => {
			mockWebServer.getWebClientCount.mockReturnValue(5);

			const handler = registeredHandlers.get('webserver:getConnectedClients');
			const result = await handler!({});

			expect(result).toBe(5);
		});

		it('should return 0 when server is null', async () => {
			webServerRef.current = null;

			const handler = registeredHandlers.get('webserver:getConnectedClients');
			const result = await handler!({});

			expect(result).toBe(0);
		});
	});

	describe('ensureCliServer', () => {
		// Helper to build the deps object the way main/index.ts does.
		function buildDeps() {
			return {
				getWebServer: () => webServerRef.current,
				setWebServer: (server: any) => {
					webServerRef.current = server;
				},
				createWebServer: mockCreateWebServer,
				settingsStore: mockSettingsStore,
			};
		}

		it('publishes the discovery file on first try when the server starts cleanly', async () => {
			webServerRef.current = null;
			mockWebServer.isActive.mockReturnValue(false);

			const ok = await ensureCliServer(buildDeps());

			expect(ok).toBe(true);
			expect(mockWebServer.start).toHaveBeenCalledTimes(1);
			expect(writeCliServerInfo).toHaveBeenCalledWith(
				expect.objectContaining({ port: 8080, token: 'mock-security-token', pid: process.pid })
			);
		});

		it('creates the CLI server without LAN access', async () => {
			webServerRef.current = null;
			mockWebServer.isActive.mockReturnValue(false);

			await ensureCliServer(buildDeps());

			expect(mockCreateWebServer).toHaveBeenCalledTimes(1);
			expect(mockCreateWebServer.mock.calls[0]).toEqual([]);
		});

		it('refreshes the discovery file when an already-running server is reused', async () => {
			mockWebServer.isActive.mockReturnValue(true);

			const ok = await ensureCliServer(buildDeps());

			expect(ok).toBe(true);
			expect(mockWebServer.start).not.toHaveBeenCalled();
			expect(writeCliServerInfo).toHaveBeenCalledWith(
				expect.objectContaining({ port: 8080, token: 'mock-security-token' })
			);
		});

		it('retries when start() throws and succeeds on a subsequent attempt', async () => {
			webServerRef.current = null;
			const failingServer = {
				...mockWebServer,
				isActive: vi.fn().mockReturnValue(false),
				start: vi.fn().mockRejectedValue(new Error('EADDRINUSE')),
				stop: vi.fn().mockResolvedValue(undefined),
				getPort: vi.fn().mockReturnValue(8080),
				getSecurityToken: vi.fn().mockReturnValue('mock-security-token'),
			};
			const succeedingServer = {
				...mockWebServer,
				isActive: vi.fn().mockReturnValue(false),
				start: vi.fn().mockResolvedValue({
					port: 9090,
					token: 'retry-token',
					url: 'http://localhost:9090',
				}),
				getPort: vi.fn().mockReturnValue(9090),
				getSecurityToken: vi.fn().mockReturnValue('retry-token'),
			};
			mockCreateWebServer.mockReturnValueOnce(failingServer).mockReturnValueOnce(succeedingServer);

			const ok = await ensureCliServer(buildDeps());

			expect(ok).toBe(true);
			expect(failingServer.start).toHaveBeenCalled();
			expect(succeedingServer.start).toHaveBeenCalled();
			expect(writeCliServerInfo).toHaveBeenCalledWith(
				expect.objectContaining({ port: 9090, token: 'retry-token' })
			);
		});

		it('returns false after exhausting retries when start() keeps failing', async () => {
			webServerRef.current = null;
			mockCreateWebServer.mockImplementation(() => ({
				...mockWebServer,
				isActive: vi.fn().mockReturnValue(false),
				start: vi.fn().mockRejectedValue(new Error('persistent failure')),
				stop: vi.fn().mockResolvedValue(undefined),
				getPort: vi.fn().mockReturnValue(8080),
				getSecurityToken: vi.fn().mockReturnValue('mock-security-token'),
			}));

			const ok = await ensureCliServer(buildDeps());

			expect(ok).toBe(false);
			// Up to 3 attempts, each creating a fresh server.
			expect(mockCreateWebServer).toHaveBeenCalledTimes(3);
			expect(writeCliServerInfo).not.toHaveBeenCalled();
		});

		it('retries when the discovery file is missing after a successful write', async () => {
			webServerRef.current = null;
			mockWebServer.isActive.mockReturnValue(false);
			// First write looks like it succeeded but readback finds nothing
			// (simulating the silent-failure case the retry guards against).
			let writeCount = 0;
			vi.mocked(writeCliServerInfo).mockImplementation((info: any) => {
				writeCount++;
				// First attempt: pretend the file vanished. Second+: persist.
				if (writeCount > 1) {
					lastWrittenInfo = info;
				}
			});

			const ok = await ensureCliServer(buildDeps());

			expect(ok).toBe(true);
			expect(writeCount).toBeGreaterThanOrEqual(2);
		});
	});

	describe('cli discovery watchdog', () => {
		function buildDeps() {
			return {
				getWebServer: () => webServerRef.current,
				setWebServer: (server: any) => {
					webServerRef.current = server;
				},
				createWebServer: mockCreateWebServer,
				settingsStore: mockSettingsStore,
			};
		}

		afterEach(() => {
			stopCliDiscoveryWatchdog();
			vi.useRealTimers();
		});

		it('rewrites the discovery file when it goes missing while the server is running', () => {
			vi.useFakeTimers();
			mockWebServer.isActive.mockReturnValue(true);
			// Prime the file as if a previous write succeeded.
			lastWrittenInfo = {
				port: 8080,
				token: 'mock-security-token',
				pid: process.pid,
				startedAt: Date.now(),
			};

			startCliDiscoveryWatchdog(buildDeps(), 1000);

			// Simulate external deletion of the discovery file.
			lastWrittenInfo = null;
			vi.mocked(writeCliServerInfo).mockClear();

			vi.advanceTimersByTime(1000);

			expect(writeCliServerInfo).toHaveBeenCalledWith(
				expect.objectContaining({ port: 8080, token: 'mock-security-token' })
			);
		});

		it('does nothing when the discovery file already matches the running server', () => {
			vi.useFakeTimers();
			mockWebServer.isActive.mockReturnValue(true);
			lastWrittenInfo = {
				port: 8080,
				token: 'mock-security-token',
				pid: process.pid,
				startedAt: Date.now(),
			};

			startCliDiscoveryWatchdog(buildDeps(), 1000);
			vi.mocked(writeCliServerInfo).mockClear();
			vi.advanceTimersByTime(1000);

			expect(writeCliServerInfo).not.toHaveBeenCalled();
		});

		it('brings up the server when none is running, so the discovery file appears without a Live Mode toggle', async () => {
			vi.useFakeTimers();
			webServerRef.current = null;
			// Start with no live server so the watchdog falls back to ensureCliServer.
			mockWebServer.isActive.mockReturnValue(false);

			startCliDiscoveryWatchdog(buildDeps(), 1000);
			await vi.advanceTimersByTimeAsync(1000);

			expect(mockCreateWebServer).toHaveBeenCalled();
			expect(writeCliServerInfo).toHaveBeenCalled();
		});

		it('skips work when a server exists but is not yet active', () => {
			vi.useFakeTimers();
			mockWebServer.isActive.mockReturnValue(false);

			startCliDiscoveryWatchdog(buildDeps(), 1000);
			vi.advanceTimersByTime(2000);

			expect(writeCliServerInfo).not.toHaveBeenCalled();
		});

		it('stops firing after stopCliDiscoveryWatchdog is called', () => {
			vi.useFakeTimers();
			mockWebServer.isActive.mockReturnValue(true);
			lastWrittenInfo = null; // missing - would normally trigger a write

			startCliDiscoveryWatchdog(buildDeps(), 1000);
			stopCliDiscoveryWatchdog();
			vi.advanceTimersByTime(5000);

			expect(writeCliServerInfo).not.toHaveBeenCalled();
		});
	});
});
