/**
 * Shared Electron module mock and ipcMain test harness.
 *
 * Use `createMockElectron(overrides?)` inside a hoisting-safe `vi.mock('electron', async () => ...)`
 * factory instead of repeating inline Electron stubs across test files.
 *
 * Use `createIpcMainHarness(existingIpcMain?)` to capture `ipcMain.handle` and
 * `ipcMain.on` registrations into Maps and invoke them cleanly in tests.
 */

import { EventEmitter } from 'events';
import * as os from 'os';
import { vi, type Mock } from 'vitest';

export type IpcHandler = (event: any, ...args: any[]) => any;

export interface MockIpcMain {
	handle: Mock;
	handleOnce: Mock;
	on: Mock;
	once: Mock;
	removeHandler: Mock;
	removeListener: Mock;
	removeAllListeners: Mock;
	listenerCount: Mock;
	emit: Mock;
	_invokeHandlers?: Map<string, IpcHandler>;
}

export interface IpcMainHarness {
	/** Captured `ipcMain.handle` / `ipcMain.handleOnce` handlers by channel. */
	readonly handlers: Map<string, IpcHandler>;
	/** Captured `ipcMain.on` / `ipcMain.once` listeners by channel. */
	readonly listeners: Map<string, IpcHandler>;
	/** Ready-to-spread `ipcMain` mock object wired to this harness. */
	readonly ipcMain: MockIpcMain;
	/** Invoke a captured handler with an empty mock event `{}`. */
	invoke: <T = any>(channel: string, ...args: unknown[]) => Promise<T>;
	/** Invoke a captured handler with an explicit IPC event object. */
	invokeWithEvent: <T = any>(channel: string, event: unknown, ...args: unknown[]) => Promise<T>;
	/** Return true if a handler or listener is registered for `channel`. */
	has: (channel: string) => boolean;
	/** Return the captured handler (or listener) for `channel`. */
	get: (channel: string) => IpcHandler | undefined;
	/** Clear all captured handlers and listeners and ensure mock implementations stay attached. */
	clear: () => void;
}

export type MockElectronOverrides = Record<string, any>;

function createBaseIpcMain(): MockIpcMain {
	return {
		handle: vi.fn(),
		handleOnce: vi.fn(),
		on: vi.fn(),
		once: vi.fn(),
		removeHandler: vi.fn(),
		removeListener: vi.fn(),
		removeAllListeners: vi.fn(),
		listenerCount: vi.fn(() => 0),
		emit: vi.fn(() => false),
	};
}

function attachMockImpl(fn: unknown, impl: (...args: any[]) => any): void {
	if (typeof fn === 'function' && 'mockImplementation' in fn) {
		(fn as Mock).mockImplementation(impl);
	}
}

/**
 * Create a harness that captures `ipcMain.handle` / `ipcMain.on` registrations
 * into Maps and exposes `invoke`, `invokeWithEvent`, `has`, `get`, `clear`,
 * and a ready-to-spread `ipcMain` mock object.
 *
 * When passed an existing mocked `ipcMain` (e.g. imported from `'electron'` after
 * `vi.mock('electron', ...)`), binds directly onto its Vitest mock methods so
 * callers do not need a separate `vi.hoisted` block.
 */
export function createIpcMainHarness(existingIpcMain?: Partial<MockIpcMain>): IpcMainHarness {
	const handlers = new Map<string, IpcHandler>();
	const listeners = new Map<string, IpcHandler>();
	const ipcMain: MockIpcMain = existingIpcMain
		? (existingIpcMain as MockIpcMain)
		: createBaseIpcMain();

	const attach = (): void => {
		ipcMain._invokeHandlers = handlers;
		attachMockImpl(ipcMain.handle, (channel: string, handler: IpcHandler) => {
			handlers.set(channel, handler);
		});
		attachMockImpl(ipcMain.handleOnce, (channel: string, handler: IpcHandler) => {
			handlers.set(channel, handler);
		});
		attachMockImpl(ipcMain.on, (channel: string, listener: IpcHandler) => {
			listeners.set(channel, listener);
		});
		attachMockImpl(ipcMain.once, (channel: string, listener: IpcHandler) => {
			listeners.set(channel, listener);
		});
		attachMockImpl(ipcMain.removeHandler, (channel: string) => {
			handlers.delete(channel);
		});
		attachMockImpl(ipcMain.removeListener, (channel: string, listener?: IpcHandler) => {
			if (!listener || listeners.get(channel) === listener) {
				listeners.delete(channel);
			}
		});
		attachMockImpl(ipcMain.removeAllListeners, (channel?: string) => {
			if (channel !== undefined) {
				listeners.delete(channel);
			} else {
				listeners.clear();
			}
		});
		attachMockImpl(ipcMain.listenerCount, (channel: string) => (listeners.has(channel) ? 1 : 0));
		attachMockImpl(ipcMain.emit, (channel: string, ...args: unknown[]) => {
			const listener = listeners.get(channel);
			if (!listener) return false;
			listener(...args);
			return true;
		});
	};

	attach();

	const invokeWithEvent = <T = any>(
		channel: string,
		event: unknown,
		...args: unknown[]
	): Promise<T> => {
		const handler = handlers.get(channel) ?? listeners.get(channel);
		if (!handler) {
			throw new Error(`No IPC handler registered for channel: ${channel}`);
		}
		return handler(event, ...args) as Promise<T>;
	};

	const invoke = <T = any>(channel: string, ...args: unknown[]): Promise<T> =>
		invokeWithEvent<T>(channel, {}, ...args);

	const has = (channel: string): boolean => handlers.has(channel) || listeners.has(channel);

	const get = (channel: string): IpcHandler | undefined =>
		handlers.get(channel) ?? listeners.get(channel);

	const clear = (): void => {
		handlers.clear();
		listeners.clear();
		attach();
	};

	return {
		handlers,
		listeners,
		ipcMain,
		invoke,
		invokeWithEvent,
		has,
		get,
		clear,
	};
}

function mergeSection<T>(base: T, override: unknown): T {
	if (override === undefined) return base;
	if (typeof override === 'function' || override === null || typeof override !== 'object') {
		return override as T;
	}
	if (typeof base === 'function') {
		return Object.assign(base as unknown as Record<string, unknown>, override) as unknown as T;
	}
	if (base !== null && typeof base === 'object') {
		return { ...(base as Record<string, unknown>), ...(override as Record<string, unknown>) } as T;
	}
	return override as T;
}

/**
 * Create a full default Electron mock module with optional per-section overrides.
 * Plain-object overrides (e.g. `{ app: { getPath: ... } }`) are shallow-merged
 * into the corresponding default section so unmentioned stubs stay intact.
 * Function/class overrides (e.g. `{ Notification: MockNotification }`) replace
 * the default constructor directly.
 */
export function createMockElectron(overrides: MockElectronOverrides = {}) {
	const BrowserWindow = Object.assign(
		vi.fn(function () {
			return {};
		}),
		{
			getAllWindows: vi.fn(() => []),
			getFocusedWindow: vi.fn(() => null),
			fromWebContents: vi.fn(() => null),
			fromId: vi.fn(() => null),
		}
	);

	const Menu = Object.assign(
		vi.fn(function () {
			return {
				popup: vi.fn(),
				append: vi.fn(),
				items: [],
			};
		}),
		{
			buildFromTemplate: vi.fn(() => ({ popup: vi.fn(), items: [] })),
			setApplicationMenu: vi.fn(),
			getApplicationMenu: vi.fn(() => null),
		}
	);

	const Tray = vi.fn(function () {
		return {
			setToolTip: vi.fn(),
			setContextMenu: vi.fn(),
			setImage: vi.fn(),
			on: vi.fn(),
			destroy: vi.fn(),
		};
	});

	const Notification = Object.assign(
		vi.fn(function () {
			return {
				show: vi.fn(),
				close: vi.fn(),
				on: vi.fn(),
			};
		}),
		{
			isSupported: vi.fn(() => true),
		}
	);

	const defaults: Record<string, any> = {
		app: {
			getPath: vi.fn(() => os.tmpdir()),
			getAppPath: vi.fn(() => os.tmpdir()),
			getVersion: vi.fn(() => '0.0.0-test'),
			getName: vi.fn(() => 'Maestro'),
			isPackaged: false,
			on: vi.fn(),
			once: vi.fn(),
			off: vi.fn(),
			removeListener: vi.fn(),
			whenReady: vi.fn(() => Promise.resolve()),
			quit: vi.fn(),
			relaunch: vi.fn(),
			exit: vi.fn(),
			isReady: vi.fn(() => true),
			getLocale: vi.fn(() => 'en-US'),
			setPath: vi.fn(),
			dock: {
				setBadge: vi.fn(),
				bounce: vi.fn(),
				hide: vi.fn(),
				show: vi.fn(),
			},
		},
		ipcMain: createBaseIpcMain(),
		BrowserWindow,
		shell: {
			openExternal: vi.fn(() => Promise.resolve()),
			openPath: vi.fn(() => Promise.resolve('')),
			showItemInFolder: vi.fn(),
			trashItem: vi.fn(() => Promise.resolve()),
			beep: vi.fn(),
		},
		dialog: {
			showOpenDialog: vi.fn(() => Promise.resolve({ canceled: true, filePaths: [] })),
			showSaveDialog: vi.fn(() => Promise.resolve({ canceled: true, filePath: undefined })),
			showMessageBox: vi.fn(() => Promise.resolve({ response: 0, checkboxChecked: false })),
			showErrorBox: vi.fn(),
		},
		clipboard: {
			readText: vi.fn(() => ''),
			writeText: vi.fn(),
			readImage: vi.fn(),
			writeImage: vi.fn(),
			clear: vi.fn(),
		},
		nativeTheme: {
			shouldUseDarkColors: true,
			themeSource: 'system',
			on: vi.fn(),
			off: vi.fn(),
			removeListener: vi.fn(),
		},
		powerMonitor: {
			on: vi.fn(),
			off: vi.fn(),
			removeListener: vi.fn(),
			getSystemIdleTime: vi.fn(() => 0),
			getSystemIdleState: vi.fn(() => 'active'),
			isOnBatteryPower: vi.fn(() => false),
		},
		safeStorage: {
			isEncryptionAvailable: vi.fn(() => false),
			encryptString: vi.fn((text: string) => Buffer.from(text, 'utf8')),
			decryptString: vi.fn((buf: Buffer) => buf.toString('utf8')),
		},
		screen: {
			getPrimaryDisplay: vi.fn(() => ({
				id: 1,
				bounds: { x: 0, y: 0, width: 1920, height: 1080 },
				workArea: { x: 0, y: 0, width: 1920, height: 1040 },
				workAreaSize: { width: 1920, height: 1040 },
				scaleFactor: 1,
			})),
			getAllDisplays: vi.fn(() => []),
			getDisplayNearestPoint: vi.fn(),
			getDisplayMatching: vi.fn(),
			getCursorScreenPoint: vi.fn(() => ({ x: 0, y: 0 })),
			on: vi.fn(),
			off: vi.fn(),
		},
		Menu,
		Tray,
		Notification,
		net: {
			request: vi.fn(),
			fetch: vi.fn(),
			isOnline: vi.fn(() => true),
			online: true,
		},
		session: {
			defaultSession: {
				webRequest: {
					onBeforeSendHeaders: vi.fn(),
					onHeadersReceived: vi.fn(),
				},
				cookies: {
					get: vi.fn(() => Promise.resolve([])),
					set: vi.fn(() => Promise.resolve()),
					remove: vi.fn(() => Promise.resolve()),
				},
				setPermissionRequestHandler: vi.fn(),
				clearCache: vi.fn(() => Promise.resolve()),
				clearStorageData: vi.fn(() => Promise.resolve()),
			},
			fromPartition: vi.fn(),
		},
		webContents: {
			fromId: vi.fn(() => undefined),
			getAllWebContents: vi.fn(() => []),
			getFocusedWebContents: vi.fn(() => null),
		},
		globalShortcut: {
			register: vi.fn(() => true),
			unregister: vi.fn(),
			unregisterAll: vi.fn(),
			isRegistered: vi.fn(() => false),
		},
		nativeImage: {
			createEmpty: vi.fn(() => ({
				isEmpty: vi.fn(() => true),
				toDataURL: vi.fn(() => ''),
				toPNG: vi.fn(() => Buffer.alloc(0)),
				getSize: vi.fn(() => ({ width: 0, height: 0 })),
				resize: vi.fn(),
			})),
			createFromPath: vi.fn(),
			createFromBuffer: vi.fn(),
			createFromDataURL: vi.fn(),
		},
		systemPreferences: {
			isDarkMode: vi.fn(() => true),
			getMediaAccessStatus: vi.fn(() => 'granted'),
			askForMediaAccess: vi.fn(() => Promise.resolve(true)),
			getAccentColor: vi.fn(() => '0078d7'),
			subscribeNotification: vi.fn(() => 0),
			unsubscribeNotification: vi.fn(),
		},
	};

	const result: Record<string, any> = {};
	for (const key of Object.keys(defaults)) {
		result[key] = mergeSection(defaults[key], overrides[key]);
	}
	for (const key of Object.keys(overrides)) {
		if (!(key in defaults)) {
			result[key] = overrides[key];
		}
	}
	return result;
}

/**
 * Create an EventEmitter-backed MockBrowserWindow class for window-controller tests
 * (e.g. Quick Chat, Floating Widgets) that track bounds, visibility, and lifecycle events.
 */
export function createEventBrowserWindowClass(created?: unknown[]) {
	return class MockEventBrowserWindow extends EventEmitter {
		visible = false;
		destroyed = false;
		options: Record<string, unknown>;
		bounds: { x: number; y: number; width: number; height: number };
		minimumSize = [0, 0];
		maximumSize = [0, 0];
		webContents = Object.assign(new EventEmitter(), {
			send: vi.fn(),
			setWindowOpenHandler: vi.fn(),
			getZoomFactor: vi.fn(() => 1),
		});
		show = vi.fn(() => {
			this.visible = true;
		});
		showInactive = vi.fn(() => {
			this.visible = true;
		});
		hide = vi.fn(() => {
			this.visible = false;
			this.emit('hide');
		});
		focus = vi.fn();
		loadURL = vi.fn();
		setAlwaysOnTop = vi.fn();
		setVisibleOnAllWorkspaces = vi.fn();
		setMinimumSize = vi.fn((w: number, h: number) => {
			this.minimumSize = [w, h];
		});
		setMaximumSize = vi.fn((w: number, h: number) => {
			this.maximumSize = [w, h];
		});
		setBounds = vi.fn((b: { x: number; y: number; width: number; height: number }) => {
			this.bounds = { ...b };
			this.emit('move');
			this.emit('resize');
		});
		getBounds = () => ({ ...this.bounds });
		isVisible = () => this.visible;
		isFocused = () => this.visible;
		isDestroyed = () => this.destroyed;
		close = vi.fn(() => {
			this.emit('close');
			this.destroyed = true;
			this.emit('closed');
		});
		constructor(
			opts: Record<string, unknown> & { x: number; y: number; width: number; height: number }
		) {
			super();
			this.options = opts;
			this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
			created?.push(this);
		}
	};
}
