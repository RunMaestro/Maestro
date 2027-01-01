/**
 * Tests for window manager factory.
 *
 * Tests cover:
 * - Factory creates window manager with createWindow method
 * - Window creation uses saved state from store
 * - Window saves state on close
 * - DevTools and auto-updater initialization based on environment
 */

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
// Type-only import (erased at runtime, so it does not interfere with the
// per-test `vi.resetModules()` + dynamic `import()` pattern used below).
import type { WindowManagerDependencies } from '../../../main/app-lifecycle/window-manager';

// Track event handlers
let windowCloseHandler: (() => void) | null = null;
// The window's `moved` listener (drives the cross-display min-size re-clamp).
let windowMoveHandler: (() => void) | null = null;
// The factory registers several `closed` listeners; collect them all so a test
// can fire the full close sequence rather than guessing which one is last.
let windowClosedHandlers: Array<() => void> = [];
const webContentsEventHandlers = new Map<string, (...args: any[]) => void>();
const guestWebContentsEventHandlers = new Map<string, (...args: any[]) => void>();

const mockGuestNavigationHistory = {
	canGoBack: vi.fn(() => false),
	goBack: vi.fn(),
	canGoForward: vi.fn(() => false),
	goForward: vi.fn(),
};

const mockGuestWebContents = {
	getType: vi.fn(() => 'webview'),
	setWindowOpenHandler: vi.fn(),
	on: vi.fn((event: string, handler: (...args: any[]) => void) => {
		guestWebContentsEventHandlers.set(event, handler);
	}),
	executeJavaScript: vi.fn().mockResolvedValue(undefined),
	paste: vi.fn(),
	// Edit + navigation surface used by the browser-tab context menu (#1065)
	cut: vi.fn(),
	copy: vi.fn(),
	selectAll: vi.fn(),
	copyImageAt: vi.fn(),
	reload: vi.fn(),
	replaceMisspelling: vi.fn(),
	navigationHistory: mockGuestNavigationHistory,
	session: {
		addWordToSpellCheckerDictionary: vi.fn(),
	},
};

// Per-partition panel session double for the plugin render-host branch.
// fromPartition returns ONE object per partition string (Electron semantics),
// so the will-attach hardening and the did-attach branch see the same session.
interface MockPanelSession {
	protocol: { handle: Mock };
	webRequest: { onBeforeRequest: Mock };
	setPermissionRequestHandler: Mock;
	setPermissionCheckHandler: Mock;
}
const mockPanelSessions = new Map<string, MockPanelSession>();
function makePanelSession(): MockPanelSession {
	return {
		protocol: { handle: vi.fn() },
		webRequest: { onBeforeRequest: vi.fn() },
		setPermissionRequestHandler: vi.fn(),
		setPermissionCheckHandler: vi.fn(),
	};
}
const mockFromPartition = vi.fn((partition: string) => {
	let ses = mockPanelSessions.get(partition);
	if (!ses) {
		ses = makePanelSession();
		mockPanelSessions.set(partition, ses);
	}
	return ses;
});

// Mock BrowserWindow instance methods
const mockWebContents = {
	send: vi.fn(),
	openDevTools: vi.fn(),
	getType: vi.fn(() => 'window'),
	on: vi.fn((event: string, handler: (...args: any[]) => void) => {
		webContentsEventHandlers.set(event, handler);
	}),
	setWindowOpenHandler: vi.fn(),
	reload: vi.fn(),
	isDestroyed: vi.fn().mockReturnValue(false),
	session: {
		setPermissionRequestHandler: vi.fn(),
	},
};

const mockWindowInstance = {
	loadURL: vi.fn(),
	loadFile: vi.fn(),
	maximize: vi.fn(),
	showInactive: vi.fn(),
	setFullScreen: vi.fn(),
	setMinimumSize: vi.fn(),
	isMaximized: vi.fn().mockReturnValue(false),
	isFullScreen: vi.fn().mockReturnValue(false),
	isMinimized: vi.fn().mockReturnValue(false),
	isDestroyed: vi.fn().mockReturnValue(false),
	getBounds: vi.fn().mockReturnValue({ x: 100, y: 100, width: 1200, height: 800 }),
	webContents: mockWebContents,
	on: vi.fn((event: string, handler: () => void) => {
		if (event === 'close') windowCloseHandler = handler;
		if (event === 'closed') windowClosedHandlers.push(handler);
		if (event === 'moved') windowMoveHandler = handler;
	}),
	// The reclamp cleanup on 'closed' removes the window's own `moved` listener,
	// so the mock must expose removeListener to mirror Electron's EventEmitter.
	removeListener: vi.fn((event: string) => {
		if (event === 'moved') windowMoveHandler = null;
	}),
};

// Track constructor options for assertions
let lastBrowserWindowOptions: Record<string, unknown> | null = null;

// Create a class-based mock for BrowserWindow
class MockBrowserWindow {
	loadURL = mockWindowInstance.loadURL;
	loadFile = mockWindowInstance.loadFile;
	maximize = mockWindowInstance.maximize;
	showInactive = mockWindowInstance.showInactive;
	setFullScreen = mockWindowInstance.setFullScreen;
	setMinimumSize = mockWindowInstance.setMinimumSize;
	isMaximized = mockWindowInstance.isMaximized;
	isFullScreen = mockWindowInstance.isFullScreen;
	isMinimized = mockWindowInstance.isMinimized;
	isDestroyed = mockWindowInstance.isDestroyed;
	getBounds = mockWindowInstance.getBounds;
	webContents = mockWindowInstance.webContents;
	on = mockWindowInstance.on;
	removeListener = mockWindowInstance.removeListener;

	constructor(options: unknown) {
		lastBrowserWindowOptions = options as Record<string, unknown>;
	}
}

// Mock ipcMain
const mockHandle = vi.fn();

// Mutable, faithful mock of Electron's `screen`. Tests mutate `mockScreen.displays`
// to simulate display-configuration changes (e.g. a removed monitor) and the
// matcher mirrors Electron's behavior: getDisplayMatching returns the display
// the rect most overlaps, falling back to the first (primary) display.
type MockWorkAreaRect = { x: number; y: number; width: number; height: number };
const { mockScreen } = vi.hoisted(() => {
	const DEFAULT_DISPLAY = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
	const state: {
		displays: Array<{ workArea: MockWorkAreaRect }>;
		metricsListeners: Array<() => void>;
	} = {
		displays: [DEFAULT_DISPLAY],
		metricsListeners: [],
	};
	const intersectionArea = (a: MockWorkAreaRect, b: MockWorkAreaRect): number => {
		const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
		const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
		return ix * iy;
	};
	return {
		mockScreen: {
			state,
			reset: () => {
				state.displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
				state.metricsListeners = [];
			},
			getAllDisplays: () => state.displays,
			getPrimaryDisplay: () => state.displays[0],
			getDisplayMatching: (rect: MockWorkAreaRect) => {
				let best = state.displays[0];
				let bestArea = -1;
				for (const display of state.displays) {
					const area = intersectionArea(rect, display.workArea);
					if (area > bestArea) {
						bestArea = area;
						best = display;
					}
				}
				return best;
			},
			on: (event: string, handler: () => void) => {
				if (event === 'display-metrics-changed') state.metricsListeners.push(handler);
			},
			removeListener: (event: string, handler: () => void) => {
				if (event !== 'display-metrics-changed') return;
				state.metricsListeners = state.metricsListeners.filter((h) => h !== handler);
			},
			// Fire all registered display-metrics-changed listeners (test helper).
			emitDisplayMetricsChanged: () => {
				for (const h of [...state.metricsListeners]) h();
			},
		},
	};
});

// Mock Menu / shell / clipboard for the browser-tab context menu (#1065)
const mockMenuPopup = vi.fn();
const mockBuildFromTemplate = vi.fn(() => ({ popup: mockMenuPopup }));
const mockShellOpenExternal = vi.fn((..._args: unknown[]) => Promise.resolve());
const mockClipboardWriteText = vi.fn();

vi.mock('electron', () => ({
	BrowserWindow: MockBrowserWindow,
	ipcMain: {
		handle: (...args: unknown[]) => mockHandle(...args),
	},
	Menu: {
		buildFromTemplate: (...args: unknown[]) => mockBuildFromTemplate(...(args as [])),
	},
	shell: {
		openExternal: (...args: unknown[]) => mockShellOpenExternal(...args),
	},
	clipboard: {
		writeText: (...args: unknown[]) => mockClipboardWriteText(...args),
	},
	screen: {
		getAllDisplays: () => mockScreen.getAllDisplays(),
		getPrimaryDisplay: () => mockScreen.getPrimaryDisplay(),
		getDisplayMatching: (rect: MockWorkAreaRect) => mockScreen.getDisplayMatching(rect),
		on: (event: string, handler: () => void) => mockScreen.on(event, handler),
		removeListener: (event: string, handler: () => void) =>
			mockScreen.removeListener(event, handler),
	},
	session: {
		fromPartition: (partition: string) => mockFromPartition(partition),
	},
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

// Mock auto-updater
const mockInitAutoUpdater = vi.fn();
vi.mock('../../../main/browser-tunnel', () => ({
	browserPartitionAttachProblem: () => null,
	applyBrowserTunnelGuestPolicy: vi.fn(),
}));
vi.mock('../../../main/auto-updater', () => ({
	initAutoUpdater: (...args: unknown[]) => mockInitAutoUpdater(...args),
}));

vi.mock('../../../main/maestro-cli-manager', () => ({
	resolveBundledCliPathSync: vi.fn(() => '/resolved/maestro-cli.js'),
}));

// Linux window icon resolution (fs + platform) is covered by app-icon.test.ts.
const { mockResolveLinuxWindowIconPath } = vi.hoisted(() => ({
	mockResolveLinuxWindowIconPath: vi.fn((): string | undefined => undefined),
}));
vi.mock('../../../main/app-lifecycle/app-icon', () => ({
	resolveLinuxWindowIconPath: mockResolveLinuxWindowIconPath,
}));

// Mock electron-devtools-installer (for development mode)
vi.mock('electron-devtools-installer', () => ({
	default: vi.fn().mockResolvedValue('React DevTools'),
	REACT_DEVELOPER_TOOLS: 'REACT_DEVELOPER_TOOLS',
}));

// Mock Sentry main so we can assert which renderer terminations get reported.
const { sentryCaptureMessageMock } = vi.hoisted(() => ({
	sentryCaptureMessageMock: vi.fn(),
}));
vi.mock('@sentry/electron/main', () => ({
	captureMessage: sentryCaptureMessageMock,
}));

describe('app-lifecycle/window-manager', () => {
	let mockWindowStateStore: {
		store: {
			x: number;
			y: number;
			width: number;
			height: number;
			isMaximized: boolean;
			isFullScreen: boolean;
		};
		set: ReturnType<typeof vi.fn>;
	};

	beforeEach(() => {
		vi.clearAllMocks();
		vi.resetModules(); // Reset module cache to clear devStubsRegistered flag
		windowCloseHandler = null;
		windowMoveHandler = null;
		lastBrowserWindowOptions = null;
		webContentsEventHandlers.clear();
		guestWebContentsEventHandlers.clear();
		// Fresh per-partition sessions so the render-host module's WeakSet marker
		// never bleeds between tests (a reused object would skip re-hardening).
		mockPanelSessions.clear();
		mockScreen.reset();
		// Browser-tab context menu (#1065): restore default nav state + popup shape
		// after clearAllMocks / restoreAllMocks strip the vi.fn implementations.
		mockGuestNavigationHistory.canGoBack.mockReturnValue(false);
		mockGuestNavigationHistory.canGoForward.mockReturnValue(false);
		mockBuildFromTemplate.mockReturnValue({ popup: mockMenuPopup });

		mockWindowStateStore = {
			store: {
				x: 50,
				y: 50,
				width: 1400,
				height: 900,
				isMaximized: false,
				isFullScreen: false,
			},
			set: vi.fn(),
		};

		// Reset mock implementations
		mockWindowInstance.isMaximized.mockReturnValue(false);
		mockWindowInstance.isFullScreen.mockReturnValue(false);
		mockWindowInstance.isMinimized.mockReturnValue(false);
		mockWindowInstance.isDestroyed.mockReturnValue(false);
		mockWebContents.isDestroyed.mockReturnValue(false);
		mockWindowInstance.setMinimumSize.mockClear();
		mockWindowInstance.getBounds.mockReturnValue({ x: 100, y: 100, width: 1200, height: 800 });
		mockWebContents.getType.mockReturnValue('window');
		mockGuestWebContents.getType.mockReturnValue('webview');
		windowClosedHandlers = [];
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	type Deps = WindowManagerDependencies;

	async function makeWindowManager(overrides: Partial<Deps> = {}) {
		const { createWindowManager } = await import('../../../main/app-lifecycle/window-manager');
		return createWindowManager({
			windowStateStore: mockWindowStateStore as unknown as Deps['windowStateStore'],
			isDevelopment: false,
			preloadPath: '/path/to/preload.js',
			rendererProductionUrl: 'app://app/index.html',
			devServerUrl: 'http://localhost:5173',
			useNativeTitleBar: false,
			autoHideMenuBar: false,
			...overrides,
		});
	}

	async function createManagedWindow(overrides: Partial<Deps> = {}) {
		const windowManager = await makeWindowManager(overrides);
		return { windowManager, window: windowManager.createWindow() };
	}

	async function attachBrowserGuest(overrides: Partial<Deps> = {}) {
		await createManagedWindow(overrides);
		webContentsEventHandlers.get('did-attach-webview')?.({} as any, mockGuestWebContents as any);
	}

	function keyDownInput(key: string, overrides: Record<string, unknown> = {}) {
		return {
			type: 'keyDown',
			key,
			code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
			meta: false,
			control: false,
			alt: false,
			shift: false,
			...overrides,
		};
	}

	describe('createWindowManager', () => {
		it('should create a window manager with createWindow method', async () => {
			const windowManager = await makeWindowManager();

			expect(windowManager).toHaveProperty('createWindow');
			expect(typeof windowManager.createWindow).toBe('function');
		});
	});

	describe('demo show-inactive switch', () => {
		const build = (showInactive?: boolean) =>
			makeWindowManager(showInactive === undefined ? {} : { showInactive });

		it('creates the window hidden and shows it without activating when set', async () => {
			(await build(true)).createWindow();
			expect(lastBrowserWindowOptions?.show).toBe(false);
			expect(mockWindowInstance.showInactive).toHaveBeenCalledTimes(1);
		});

		it('shows inactive before a restored maximize, which would otherwise activate it', async () => {
			mockWindowStateStore.store.isMaximized = true;
			(await build(true)).createWindow();
			const showOrder = mockWindowInstance.showInactive.mock.invocationCallOrder[0];
			const maximizeOrder = mockWindowInstance.maximize.mock.invocationCallOrder[0];
			expect(showOrder).toBeLessThan(maximizeOrder);
		});

		it('keeps the default activating show when not set', async () => {
			(await build()).createWindow();
			expect(lastBrowserWindowOptions).not.toHaveProperty('show');
			expect(mockWindowInstance.showInactive).not.toHaveBeenCalled();
		});

		const restoredWindow = (destroyed = false) => ({
			focus: vi.fn(),
			isDestroyed: vi.fn(() => destroyed),
		});
		type RestoredWindow = Parameters<Awaited<ReturnType<typeof build>>['focusRestoredWindow']>[0];

		it.each([
			['does not focus the window a layout restore selected when set', true, 0],
			['focuses the window a layout restore selected when not set', undefined, 1],
		])('%s', async (_label, showInactive, expectedCalls) => {
			const win = restoredWindow();
			(await build(showInactive)).focusRestoredWindow(win as unknown as RestoredWindow);
			expect(win.focus).toHaveBeenCalledTimes(expectedCalls);
		});

		it('skips a destroyed or missing restored window', async () => {
			const win = restoredWindow(true);
			const manager = await build();
			manager.focusRestoredWindow(win as unknown as RestoredWindow);
			manager.focusRestoredWindow(undefined);
			expect(win.focus).not.toHaveBeenCalled();
		});
	});

	describe('createWindow', () => {
		it('should create BrowserWindow and return it', async () => {
			const { window: result } = await createManagedWindow();

			expect(result).toBeInstanceOf(MockBrowserWindow);
		});

		it('enables webviewTag while keeping sandboxed renderer prefs', async () => {
			await createManagedWindow();

			expect(lastBrowserWindowOptions?.webPreferences).toMatchObject({
				additionalArguments: ['--maestro-cli-path=/resolved/maestro-cli.js'],
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
				webviewTag: true,
			});
		});

		it('restores on-screen saved coordinates as-is', async () => {
			await createManagedWindow();

			expect(lastBrowserWindowOptions?.x).toBe(50);
			expect(lastBrowserWindowOptions?.y).toBe(50);
		});

		it('restores the primary from passed bounds + sessionIds (multi-window restore)', async () => {
			const { WindowRegistry } = await import('../../../main/window-registry');
			const registry = new WindowRegistry();
			const windowManager = await makeWindowManager({ windowRegistry: registry });

			// The saved primary's bounds win over the legacy store (50,50), and its
			// agents are registered so the renderer can scope its tab strips.
			windowManager.createWindow({
				sessionIds: ['agent-a', 'agent-b'],
				bounds: { x: 300, y: 400, width: 1280, height: 720 },
			});

			expect(lastBrowserWindowOptions?.x).toBe(300);
			expect(lastBrowserWindowOptions?.y).toBe(400);
			const primary = registry.getPrimary();
			expect(primary?.isMain).toBe(true);
			expect(primary?.sessionIds).toEqual(['agent-a', 'agent-b']);
		});

		it('repositions off-screen saved coordinates onto the primary display', async () => {
			// -32000,-32000 is what Windows reports for a minimized window. If it
			// ever lands in the store it must not be restored verbatim - the window
			// is brought back centered on the primary display instead.
			mockWindowStateStore.store = {
				x: -32000,
				y: -32000,
				width: 1000,
				height: 600,
				isMaximized: false,
				isFullScreen: false,
			};

			await createManagedWindow();

			// Centered on the primary 1920x1080 work area for a 1000x600 window.
			expect(lastBrowserWindowOptions?.x).toBe(460);
			expect(lastBrowserWindowOptions?.y).toBe(240);
		});

		describe('window size constraints', () => {
			it.each([
				[
					'keeps the design minimum on a display large enough to hold it',
					null,
					{ minWidth: 1000, minHeight: 600, width: 1400, height: 900 },
				],
				[
					'relaxes the minimum height to the work area on a small scaled display',
					{ x: 0, y: 0, width: 1093, height: 593 },
					{ minWidth: 1000, minHeight: 593, width: 1093, height: 593 },
				],
				[
					'relaxes both minimums on a display smaller than the design minimum',
					{ x: 0, y: 0, width: 900, height: 500 },
					{ minWidth: 900, minHeight: 500 },
				],
			] as const)('%s', async (_label, workArea, expected) => {
				if (workArea) mockScreen.state.displays = [{ workArea }];
				await createManagedWindow();
				expect(lastBrowserWindowOptions).toMatchObject(expected);
			});

			it('re-clamps the minimum size when the display metrics change', async () => {
				await createManagedWindow();
				mockWindowInstance.setMinimumSize.mockClear();

				// Simulate the user rescaling their display so the work area shrinks
				// below the design minimum while the app is running.
				mockScreen.state.displays = [{ workArea: { x: 0, y: 0, width: 1093, height: 593 } }];
				mockWindowInstance.getBounds.mockReturnValue({ x: 0, y: 0, width: 1093, height: 593 });
				mockScreen.emitDisplayMetricsChanged();

				expect(mockWindowInstance.setMinimumSize).toHaveBeenCalledWith(1000, 593);
			});

			it.each([
				['re-clamps the minimum size when the window moves onto a smaller display', 1],
				['re-asserts the minimum only once while the same-bounds move repeats', 2],
			])('%s', async (_label, moveCount) => {
				await createManagedWindow();
				expect(windowMoveHandler).not.toBeNull();
				mockWindowInstance.setMinimumSize.mockClear();

				mockScreen.state.displays = [
					{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
					{ workArea: { x: 1920, y: 0, width: 1093, height: 593 } },
				];
				mockWindowInstance.getBounds.mockReturnValue({ x: 1920, y: 0, width: 1093, height: 593 });

				for (let i = 0; i < moveCount; i++) windowMoveHandler!();

				expect(mockWindowInstance.setMinimumSize).toHaveBeenCalledTimes(1);
				expect(mockWindowInstance.setMinimumSize).toHaveBeenCalledWith(1000, 593);
			});

			it('re-clamps the minimum size once immediately after window creation', async () => {
				await createManagedWindow();

				expect(mockWindowInstance.setMinimumSize).toHaveBeenCalledTimes(1);
				expect(mockWindowInstance.setMinimumSize).toHaveBeenCalledWith(1000, 600);
			});

			it('stops re-clamping after the window is closed', async () => {
				await createManagedWindow();
				expect(windowClosedHandlers.length).toBeGreaterThan(0);

				for (const handler of windowClosedHandlers) handler();
				mockWindowInstance.setMinimumSize.mockClear();
				mockScreen.state.displays = [{ workArea: { x: 0, y: 0, width: 800, height: 500 } }];
				mockScreen.emitDisplayMetricsChanged();

				expect(mockWindowInstance.setMinimumSize).not.toHaveBeenCalled();
			});
		});

		it('does not persist bounds while the window is minimized', async () => {
			await createManagedWindow();

			mockWindowInstance.isMinimized.mockReturnValue(true);
			mockWindowInstance.getBounds.mockReturnValue({
				x: -32000,
				y: -32000,
				width: 1000,
				height: 600,
			});

			windowCloseHandler?.();

			expect(mockWindowStateStore.set).toHaveBeenCalledTimes(1);
			const savedState = mockWindowStateStore.set.mock.calls[0][0] as Record<string, unknown>;
			expect(savedState).not.toHaveProperty('x');
			expect(savedState).not.toHaveProperty('y');
			expect(savedState).not.toHaveProperty('width');
			expect(savedState).not.toHaveProperty('height');
			expect(savedState).toEqual({ isMaximized: false, isFullScreen: false });
		});

		it('blocks unsafe webview attachments that use disallowed partitions or URLs', async () => {
			await createManagedWindow();

			const handler = webContentsEventHandlers.get('will-attach-webview');
			expect(handler).toBeTruthy();

			const preventDefault = vi.fn();
			const webPreferences: Record<string, unknown> = {
				partition: 'persist:unexpected',
				preload: '/tmp/preload.js',
			};

			handler?.({ preventDefault } as any, webPreferences, {
				src: 'file:///tmp/escape.html',
			} as any);

			expect(preventDefault).toHaveBeenCalled();
			expect(webPreferences.preload).toBeUndefined();
			expect(webPreferences.nodeIntegration).toBe(false);
			expect(mockLogger.warn).toHaveBeenCalled();
		});

		it('gates webview attachment on the two minted browser-tab partition schemes', async () => {
			await createManagedWindow();

			const handler = webContentsEventHandlers.get('will-attach-webview');
			expect(handler).toBeTruthy();

			const cases: Array<{ name: string; partition: string; allowed: boolean }> = [
				{
					name: 'persistent browser-tab partition',
					partition: 'persist:maestro-browser-session-sess-1',
					allowed: true,
				},
				{
					name: 'ephemeral (incognito) partition',
					partition: 'maestro-ephemeral-sess-1-a1b2c3d4',
					allowed: true,
				},
				{ name: 'foreign persist partition', partition: 'persist:evil', allowed: false },
				{ name: 'ephemeral-lookalike prefix', partition: 'maestro-evil-sess-1', allowed: false },
				{
					// Correct `maestro-ephemeral-` prefix but missing the `-<random8>`
					// suffix: the old startsWith gate allowed this, the full regex must
					// now reject it so an attacker cannot attach with a lookalike prefix.
					name: 'ephemeral prefix without the random-8 suffix',
					partition: 'maestro-ephemeral-x',
					allowed: false,
				},
				{
					name: 'default session (empty partition)',
					partition: '',
					allowed: false,
				},
			];

			for (const c of cases) {
				const preventDefault = vi.fn();
				handler?.(
					{ preventDefault },
					{ partition: c.partition },
					{
						src: 'https://example.com/',
					}
				);
				if (c.allowed) {
					expect(preventDefault, c.name).not.toHaveBeenCalled();
				} else {
					expect(preventDefault, c.name).toHaveBeenCalled();
				}
			}
		});

		it('hardens attached browser-tab guests with popup and navigation restrictions', async () => {
			await attachBrowserGuest();

			expect(mockGuestWebContents.setWindowOpenHandler).toHaveBeenCalledWith(expect.any(Function));
			expect(mockGuestWebContents.on).toHaveBeenCalledWith('will-navigate', expect.any(Function));
			expect(mockGuestWebContents.on).toHaveBeenCalledWith('will-redirect', expect.any(Function));
		});

		it('blocks unsafe browser-tab guest navigations after attachment', async () => {
			await attachBrowserGuest();

			const navigateHandler = guestWebContentsEventHandlers.get('will-navigate');
			expect(navigateHandler).toBeTruthy();

			// `chrome:` is not in the allowlist (only http/https/file/about:blank are).
			const blockedEvent = { preventDefault: vi.fn() };
			navigateHandler?.(blockedEvent as any, 'chrome://settings');
			expect(blockedEvent.preventDefault).toHaveBeenCalled();

			const allowedEvent = { preventDefault: vi.fn() };
			navigateHandler?.(allowedEvent as any, 'http://localhost:7100/');
			expect(allowedEvent.preventDefault).not.toHaveBeenCalled();

			// `file:` is explicitly allowed so users can open locally-generated HTML
			// (Plotly dashboards, etc.) inside Maestro instead of the system browser.
			const allowedFileEvent = { preventDefault: vi.fn() };
			navigateHandler?.(allowedFileEvent as any, 'file:///tmp/dashboard.html');
			expect(allowedFileEvent.preventDefault).not.toHaveBeenCalled();
		});

		it('denies browser-tab guest popup requests in the main process', async () => {
			await attachBrowserGuest();

			const handler = mockGuestWebContents.setWindowOpenHandler.mock.calls[0][0];
			expect(handler({ url: 'https://popup.example.com' })).toEqual({ action: 'deny' });
		});

		it('attaches a plugin panel webview on its own partition with forced broker-only prefs', async () => {
			await createManagedWindow({ preloadPath: '/dist/main/preload.js' });

			const handler = webContentsEventHandlers.get('will-attach-webview');
			const preventDefault = vi.fn();
			const webPreferences: Record<string, unknown> = {
				partition: 'plugin:acme.tools',
				preload: '/tmp/renderer-supplied.js',
				nodeIntegration: true,
			};

			handler?.({ preventDefault } as any, webPreferences, {
				src: 'plugin-panel://panel/acme.tools%2Fboard',
			} as any);

			expect(preventDefault).not.toHaveBeenCalled();
			// Renderer-supplied prefs are overridden: broker-only preload, no Node,
			// isolation + sandbox on.
			expect(String(webPreferences.preload)).toMatch(/plugin-panel-preload\.js$/);
			expect(webPreferences.nodeIntegration).toBe(false);
			expect(webPreferences.contextIsolation).toBe(true);
			expect(webPreferences.sandbox).toBe(true);

			// The per-plugin session got its protocol + egress + permission lockdown.
			const ses = mockPanelSessions.get('plugin:acme.tools');
			expect(ses).toBeDefined();
			expect(ses!.protocol.handle).toHaveBeenCalledWith('plugin-panel', expect.any(Function));
			expect(ses!.webRequest.onBeforeRequest).toHaveBeenCalled();
			expect(ses!.setPermissionRequestHandler).toHaveBeenCalled();
			expect(ses!.setPermissionCheckHandler).toHaveBeenCalled();
		});

		it('blocks a plugin panel attachment whose document belongs to ANOTHER plugin', async () => {
			await createManagedWindow({ preloadPath: '/dist/main/preload.js' });

			const handler = webContentsEventHandlers.get('will-attach-webview');

			// Cross-plugin document reuse.
			const crossPlugin = vi.fn();
			handler?.({ preventDefault: crossPlugin } as any, { partition: 'plugin:acme.tools' }, {
				src: 'plugin-panel://panel/evil.corp%2Fboard',
			} as any);
			expect(crossPlugin).toHaveBeenCalled();

			// Arbitrary URL on a panel partition.
			const arbitraryUrl = vi.fn();
			handler?.({ preventDefault: arbitraryUrl } as any, { partition: 'plugin:acme.tools' }, {
				src: 'https://evil.example/',
			} as any);
			expect(arbitraryUrl).toHaveBeenCalled();
			expect(mockLogger.warn).toHaveBeenCalled();
		});

		it('locks down an attached plugin panel guest and skips ALL browser-tab conveniences', async () => {
			await createManagedWindow({ preloadPath: '/dist/main/preload.js' });

			// Attach the partition first so the session is marked as panel-owned.
			const willAttach = webContentsEventHandlers.get('will-attach-webview');
			willAttach?.({ preventDefault: vi.fn() } as any, { partition: 'plugin:acme.tools' }, {
				src: 'plugin-panel://panel/acme.tools%2Fboard',
			} as any);

			const panelGuest = {
				...mockGuestWebContents,
				session: mockPanelSessions.get('plugin:acme.tools'),
				setWindowOpenHandler: vi.fn(),
				on: vi.fn((event: string, handler: (...args: any[]) => void) => {
					guestWebContentsEventHandlers.set(event, handler);
				}),
				executeJavaScript: vi.fn(),
			};

			const didAttach = webContentsEventHandlers.get('did-attach-webview');
			didAttach?.({} as any, panelGuest as any);

			// Panel lockdown: popups denied, every navigation prevented.
			const openHandler = panelGuest.setWindowOpenHandler.mock.calls[0][0];
			expect(openHandler({ url: 'https://popup.example/' })).toEqual({ action: 'deny' });

			const navigate = guestWebContentsEventHandlers.get('will-navigate');
			const navEvent = { preventDefault: vi.fn() };
			navigate?.(navEvent as any, 'plugin-panel://panel/acme.tools%2Fboard');
			expect(navEvent.preventDefault).toHaveBeenCalled();

			// None of the browser-tab machinery may touch plugin content: no
			// shortcut forwarding, no JS injection, no dom-ready hook.
			expect(guestWebContentsEventHandlers.has('before-input-event')).toBe(false);
			expect(guestWebContentsEventHandlers.has('dom-ready')).toBe(false);
			expect(panelGuest.executeJavaScript).not.toHaveBeenCalled();
			// will-redirect IS registered, but as the panel deny-all, which blocks
			// even URLs the browser-tab allowlist would pass.
			const redirect = guestWebContentsEventHandlers.get('will-redirect');
			const redirectEvent = { preventDefault: vi.fn() };
			redirect?.(redirectEvent as any, 'https://allowed-for-browser-tabs.example/');
			expect(redirectEvent.preventDefault).toHaveBeenCalled();
		});

		describe('DataviewJS guests (D4)', () => {
			const DATAVIEW_URL = 'dataview-guest://sandbox/guest.html';

			async function createDataviewWindow(serving: boolean) {
				// Same module registry as the window manager, so this wires the check it reads.
				const guestHost = await import('../../../main/dataview/guest-host');
				const { dataviewGuestPartition } = await import('../../../shared/dataview/sandboxHost');
				guestHost.setDataviewJsServingCheck(() => serving);
				await createManagedWindow({ preloadPath: '/dist/main/preload.js' });
				return { partition: dataviewGuestPartition('/vault', null) };
			}

			it('attaches the guest document with forced bridge-only prefs and a hardened per-root session', async () => {
				const { partition } = await createDataviewWindow(true);
				const handler = webContentsEventHandlers.get('will-attach-webview');
				const preventDefault = vi.fn();
				const webPreferences: Record<string, unknown> = {
					partition,
					preload: '/tmp/renderer-supplied.js',
					nodeIntegration: true,
					contextIsolation: false,
					sandbox: false,
				};

				handler?.({ preventDefault } as any, webPreferences, { src: DATAVIEW_URL } as any);

				expect(preventDefault).not.toHaveBeenCalled();
				expect(String(webPreferences.preload)).toMatch(/dataview-guest-preload\.js$/);
				expect(webPreferences.nodeIntegration).toBe(false);
				expect(webPreferences.nodeIntegrationInSubFrames).toBe(false);
				expect(webPreferences.contextIsolation).toBe(true);
				expect(webPreferences.sandbox).toBe(true);
				expect(webPreferences.webSecurity).toBe(true);
				expect(webPreferences.webviewTag).toBe(false);

				const ses = mockPanelSessions.get(partition);
				expect(ses).toBeDefined();
				expect(ses!.protocol.handle).toHaveBeenCalledWith('dataview-guest', expect.any(Function));
				expect(ses!.webRequest.onBeforeRequest).toHaveBeenCalled();
				expect(ses!.setPermissionRequestHandler).toHaveBeenCalled();
				expect(ses!.setPermissionCheckHandler).toHaveBeenCalled();
			});

			it('blocks any other document, a malformed partition, and every guest while DataviewJS is off', async () => {
				const { partition } = await createDataviewWindow(true);
				const handler = webContentsEventHandlers.get('will-attach-webview');
				const attempts: Array<[string, string]> = [
					[partition, 'https://example.com/'],
					[partition, 'file:///etc/passwd'],
					[partition, `${DATAVIEW_URL}?x=1`],
					['dataview-guest:nothex', DATAVIEW_URL],
				];
				for (const [attemptPartition, src] of attempts) {
					const preventDefault = vi.fn();
					handler?.({ preventDefault } as any, { partition: attemptPartition }, { src } as any);
					expect(preventDefault, `${attemptPartition} ${src}`).toHaveBeenCalled();
				}
				expect(mockPanelSessions.size).toBe(0);
				expect(mockLogger.warn).toHaveBeenCalledWith(
					expect.stringContaining('Blocked Dataview guest attachment'),
					'Window',
					expect.anything()
				);

				const guestHost = await import('../../../main/dataview/guest-host');
				guestHost.setDataviewJsServingCheck(() => false);
				const preventDefault = vi.fn();
				handler?.({ preventDefault } as any, { partition }, { src: DATAVIEW_URL } as any);
				expect(preventDefault).toHaveBeenCalled();
				expect(mockPanelSessions.size).toBe(0);
			});

			it('locks an attached guest down and forwards real app shortcuts, with no paste, injection, or menu', async () => {
				const { partition } = await createDataviewWindow(true);
				webContentsEventHandlers.get('will-attach-webview')?.(
					{ preventDefault: vi.fn() } as any,
					{ partition },
					{ src: DATAVIEW_URL } as any
				);
				const guest = {
					...mockGuestWebContents,
					session: mockPanelSessions.get(partition),
					setWindowOpenHandler: vi.fn(),
					setAudioMuted: vi.fn(),
					executeJavaScript: vi.fn(),
					paste: vi.fn(),
					on: vi.fn((event: string, handler: (...args: any[]) => void) => {
						guestWebContentsEventHandlers.set(event, handler);
					}),
				};

				webContentsEventHandlers.get('did-attach-webview')?.({} as any, guest as any);

				expect(guest.setWindowOpenHandler.mock.calls[0][0]({ url: 'https://x/' })).toEqual({
					action: 'deny',
				});
				for (const eventName of ['will-navigate', 'will-redirect']) {
					const event = { preventDefault: vi.fn() };
					guestWebContentsEventHandlers.get(eventName)?.(event, 'https://example.com/');
					expect(event.preventDefault, eventName).toHaveBeenCalled();
				}
				expect(guest.setAudioMuted).toHaveBeenCalledWith(true);
				expect(guestWebContentsEventHandlers.has('dom-ready')).toBe(false);
				expect(guestWebContentsEventHandlers.has('console-message')).toBe(false);
				expect(guestWebContentsEventHandlers.has('context-menu')).toBe(false);
				expect(guest.executeJavaScript).not.toHaveBeenCalled();

				const input = (key: string, extra: Record<string, unknown> = {}) => ({
					type: 'keyDown',
					key,
					code: `Key${key.toUpperCase()}`,
					meta: true,
					control: false,
					alt: false,
					shift: false,
					...extra,
				});
				const beforeInput = guestWebContentsEventHandlers.get('before-input-event')!;
				const paste = { preventDefault: vi.fn() };
				beforeInput(paste, input('v'));
				expect(paste.preventDefault).not.toHaveBeenCalled();
				expect(guest.paste).not.toHaveBeenCalled();

				const copy = { preventDefault: vi.fn() };
				beforeInput(copy, input('c'));
				expect(copy.preventDefault).not.toHaveBeenCalled();

				const appShortcut = { preventDefault: vi.fn() };
				beforeInput(appShortcut, input('k'));
				expect(appShortcut.preventDefault).toHaveBeenCalled();
				expect(mockWebContents.send).toHaveBeenCalledWith('browser-tab:shortcutKey', {
					key: 'k',
					code: 'KeyK',
					meta: true,
					control: false,
					alt: false,
					shift: false,
				});
			});
		});

		it('should maximize window if saved state is maximized', async () => {
			mockWindowStateStore.store.isMaximized = true;
			await createManagedWindow();

			expect(mockWindowInstance.maximize).toHaveBeenCalled();
		});

		it('should set fullscreen if saved state is fullscreen', async () => {
			mockWindowStateStore.store.isFullScreen = true;
			await createManagedWindow();

			expect(mockWindowInstance.setFullScreen).toHaveBeenCalledWith(true);
			expect(mockWindowInstance.maximize).not.toHaveBeenCalled();
		});

		it.each([
			[
				'production renderer via the app:// protocol in production mode',
				false,
				'app://app/index.html',
			],
			['dev server URL in development mode', true, 'http://localhost:5173'],
		])('should load %s', async (_label, isDevelopment, expectedUrl) => {
			await createManagedWindow({ isDevelopment });

			expect(mockWindowInstance.loadURL).toHaveBeenCalledWith(expectedUrl);
			expect(mockWindowInstance.loadFile).not.toHaveBeenCalled();
		});

		it('should initialize auto-updater in production mode', async () => {
			await createManagedWindow();

			await vi.waitFor(() => expect(mockInitAutoUpdater).toHaveBeenCalled());
		});

		it('passes onBeforeQuitAndInstall to auto-updater that invokes confirmQuit', async () => {
			const confirmQuit = vi.fn();
			const getConfirmQuit = vi.fn(() => confirmQuit);
			await createManagedWindow({ getConfirmQuit });

			// initAutoUpdater(window, options)
			await vi.waitFor(() =>
				expect(mockInitAutoUpdater).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({ onBeforeQuitAndInstall: expect.any(Function) })
				)
			);

			const options = mockInitAutoUpdater.mock.calls[0][1] as {
				onBeforeQuitAndInstall: () => void;
			};
			options.onBeforeQuitAndInstall();

			expect(getConfirmQuit).toHaveBeenCalled();
			expect(confirmQuit).toHaveBeenCalledTimes(1);
		});

		it('onBeforeQuitAndInstall is a no-op when quit handler is not yet wired', async () => {
			await createManagedWindow({ getConfirmQuit: () => null });

			await vi.waitFor(() => expect(mockInitAutoUpdater).toHaveBeenCalled());
			const options = mockInitAutoUpdater.mock.calls[0][1] as {
				onBeforeQuitAndInstall: () => void;
			};
			expect(() => options.onBeforeQuitAndInstall()).not.toThrow();
		});

		it('should register stub handlers in development mode', async () => {
			await createManagedWindow({ isDevelopment: true });

			expect(mockInitAutoUpdater).not.toHaveBeenCalled();
			expect(mockHandle).toHaveBeenCalled();
		});

		it('should save window state on close in a single batched write', async () => {
			await createManagedWindow();

			expect(windowCloseHandler).not.toBeNull();
			windowCloseHandler!();

			expect(mockWindowStateStore.set).toHaveBeenCalledTimes(1);
			expect(mockWindowStateStore.set).toHaveBeenCalledWith({
				x: 100,
				y: 100,
				width: 1200,
				height: 800,
				isMaximized: false,
				isFullScreen: false,
			});
		});

		it('should not save bounds when maximized', async () => {
			mockWindowInstance.isMaximized.mockReturnValue(true);
			await createManagedWindow();
			windowCloseHandler!();

			expect(mockWindowStateStore.set).toHaveBeenCalledTimes(1);
			expect(mockWindowStateStore.set).toHaveBeenCalledWith({
				isMaximized: true,
				isFullScreen: false,
			});
		});

		it('should log window creation details', async () => {
			await createManagedWindow();

			expect(mockLogger.info).toHaveBeenCalledWith(
				'Browser window created',
				'Window',
				expect.objectContaining({
					size: '1400x900',
					maximized: false,
					fullScreen: false,
					mode: 'production',
				})
			);
		});

		it('should set up window open handler to deny all popups', async () => {
			await createManagedWindow();

			expect(mockWebContents.setWindowOpenHandler).toHaveBeenCalledWith(expect.any(Function));
			const handler = mockWebContents.setWindowOpenHandler.mock.calls[0][0];
			expect(handler({ url: 'https://evil.example.com' })).toEqual({ action: 'deny' });
		});

		it('should set up will-navigate handler', async () => {
			await createManagedWindow();

			expect(mockWebContents.on).toHaveBeenCalledWith('will-navigate', expect.any(Function));
		});

		it.each([
			[
				'should block navigation to external URLs in production',
				false,
				[['https://evil.example.com', true]],
			],
			[
				'should allow navigation to the renderer entry URL in production',
				false,
				[['app://app/index.html', false]],
			],
			[
				'should block navigation outside the renderer origin in production',
				false,
				[['file:///etc/passwd', true]],
			],
			[
				'regression: should block file:// navigation to other files inside the renderer directory in production',
				false,
				[['file:///path/to/TEST-PLAN-0.16.15-RC.md', true]],
			],
			[
				'should block file:// navigation with a query string or fragment appended to the entry HTML',
				false,
				[
					['file:///path/to/index.html?foo=bar', true],
					['file:///path/to/index.html#hash', true],
					['file:///path/to/index.htmlx', true],
				],
			],
			[
				'should block dev server navigation in production mode',
				false,
				[['http://localhost:5173/', true]],
			],
			[
				'should allow only the dev server entry document in development mode',
				true,
				[
					['http://localhost:5173/', false],
					['http://localhost:5173/some/path', true],
				],
			],
			[
				'should block file:// navigation in development mode',
				true,
				[['file:///path/to/index.html', true]],
			],
		] as const)('%s', async (_label, isDevelopment, cases) => {
			await createManagedWindow({ isDevelopment });
			const navigateHandler = webContentsEventHandlers.get('will-navigate');
			expect(navigateHandler).toBeDefined();

			for (const [url, shouldBlock] of cases) {
				const mockEvent = { preventDefault: vi.fn() };
				navigateHandler!(mockEvent, url);
				if (shouldBlock) expect(mockEvent.preventDefault).toHaveBeenCalled();
				else expect(mockEvent.preventDefault).not.toHaveBeenCalled();
			}
		});

		it('should register a single will-navigate handler regardless of how many navigation events fire', async () => {
			await createManagedWindow();

			const willNavigateCalls = mockWebContents.on.mock.calls.filter(
				(call: unknown[]) => call[0] === 'will-navigate'
			);
			expect(willNavigateCalls).toHaveLength(1);

			const navigateHandler = willNavigateCalls[0][1];
			for (let i = 0; i < 5; i++) {
				const allowed = { preventDefault: vi.fn() };
				navigateHandler(allowed, 'app://app/index.html');
				expect(allowed.preventDefault).not.toHaveBeenCalled();

				const blocked = { preventDefault: vi.fn() };
				navigateHandler(blocked, 'app://app/other.md');
				expect(blocked.preventDefault).toHaveBeenCalled();
			}
		});

		it('should omit titleBarStyle when useNativeTitleBar is true', async () => {
			await createManagedWindow({ useNativeTitleBar: true });

			expect(lastBrowserWindowOptions).not.toHaveProperty('titleBarStyle');
		});

		it('should include autoHideMenuBar when autoHideMenuBar is true', async () => {
			await createManagedWindow({ autoHideMenuBar: true });

			expect(lastBrowserWindowOptions).toHaveProperty('autoHideMenuBar', true);
		});

		it.each([
			['should set the window icon when a Linux icon resolves', '/opt/Maestro/resources/icon.png'],
			['should omit the window icon when no Linux icon resolves', undefined],
		])('%s', async (_label, resolvedIcon) => {
			if (resolvedIcon) mockResolveLinuxWindowIconPath.mockReturnValueOnce(resolvedIcon);
			await createManagedWindow();

			if (resolvedIcon) expect(lastBrowserWindowOptions).toHaveProperty('icon', resolvedIcon);
			else expect(lastBrowserWindowOptions).not.toHaveProperty('icon');
		});

		it('should allow clipboard permissions and deny all others', async () => {
			await createManagedWindow();

			expect(mockWebContents.session.setPermissionRequestHandler).toHaveBeenCalledWith(
				expect.any(Function)
			);

			const handler = mockWebContents.session.setPermissionRequestHandler.mock.calls[0][0];

			for (const perm of ['clipboard-read', 'clipboard-sanitized-write']) {
				const cb = vi.fn();
				handler(mockWebContents, perm, cb);
				expect(cb).toHaveBeenCalledWith(true);
			}

			for (const perm of ['camera', 'microphone', 'geolocation', 'notifications', 'midi']) {
				const cb = vi.fn();
				handler(null, perm, cb);
				expect(cb).toHaveBeenCalledWith(false);
			}
		});

		it('injects shortcut listener into browser-tab guests on dom-ready and did-navigate', async () => {
			await attachBrowserGuest();

			expect(mockGuestWebContents.on).toHaveBeenCalledWith('dom-ready', expect.any(Function));
			expect(mockGuestWebContents.on).toHaveBeenCalledWith('did-navigate', expect.any(Function));

			guestWebContentsEventHandlers.get('dom-ready')?.();
			expect(mockGuestWebContents.executeJavaScript).toHaveBeenCalled();
		});

		it.each([
			[
				'forwards keyboard shortcuts from browser-tab guest via console-message',
				`__MAESTRO_KEY__${JSON.stringify({ key: 't', code: 'KeyT', meta: true, control: false, alt: false, shift: false })}`,
				true,
			],
			['ignores console-message events without the __MAESTRO_KEY__ prefix', 'Hello world', false],
		])('%s', async (_label, message, shouldForward) => {
			await attachBrowserGuest();

			const consoleHandler = guestWebContentsEventHandlers.get('console-message');
			expect(consoleHandler).toBeDefined();
			consoleHandler?.({}, 1, message, 0, '');

			if (shouldForward) {
				expect(mockWebContents.send).toHaveBeenCalledWith(
					'browser-tab:shortcutKey',
					expect.objectContaining({ key: 't', meta: true })
				);
			} else {
				expect(mockWebContents.send).not.toHaveBeenCalledWith(
					'browser-tab:shortcutKey',
					expect.anything()
				);
			}
		});

		it('denies clipboard permission requests from browser-tab guests', async () => {
			await createManagedWindow();

			const handler = mockWebContents.session.setPermissionRequestHandler.mock.calls[0][0];
			const callback = vi.fn();
			handler(mockGuestWebContents, 'clipboard-read', callback);

			expect(callback).toHaveBeenCalledWith(false);
			expect(mockLogger.warn).toHaveBeenCalledWith(
				'Blocked browser-tab permission request: clipboard-read',
				'Window',
				expect.objectContaining({
					permission: 'clipboard-read',
					type: 'webview',
				})
			);
		});

		it('pastes into browser-tab form fields via guest.paste() on Cmd/Ctrl+V (#1063)', async () => {
			await attachBrowserGuest();

			const beforeInputHandler = guestWebContentsEventHandlers.get('before-input-event');
			expect(beforeInputHandler).toBeDefined();

			// Cmd+V (macOS) and Ctrl+V (Windows/Linux)
			for (const [idx, mods] of [{ meta: true }, { control: true }].entries()) {
				const ev = { preventDefault: vi.fn() };
				beforeInputHandler?.(ev, keyDownInput('v', mods));
				expect(ev.preventDefault).toHaveBeenCalled();
				expect(mockGuestWebContents.paste).toHaveBeenCalledTimes(idx + 1);
			}

			expect(mockWebContents.send).not.toHaveBeenCalledWith(
				'browser-tab:shortcutKey',
				expect.objectContaining({ key: 'v' })
			);

			guestWebContentsEventHandlers.get('dom-ready')?.();
			const injectedScript = mockGuestWebContents.executeJavaScript.mock.calls.at(-1)?.[0];
			expect(injectedScript).toContain("'acxz'.indexOf(k)");
			expect(injectedScript).not.toContain("'acvxz'.indexOf(k)");
		});

		it('does not hijack non-paste edit chords or plain "v" on browser-tab guests', async () => {
			await attachBrowserGuest();

			const beforeInputHandler = guestWebContentsEventHandlers.get('before-input-event');

			// Plain "v" (no modifier) is normal typing - must pass through untouched.
			const plainEvent = { preventDefault: vi.fn() };
			beforeInputHandler?.(plainEvent, keyDownInput('v'));
			expect(plainEvent.preventDefault).not.toHaveBeenCalled();

			// Cmd+Shift+V is not the plain paste chord; forwarded as app shortcut.
			const shiftEvent = { preventDefault: vi.fn() };
			beforeInputHandler?.(shiftEvent, keyDownInput('v', { meta: true, shift: true }));

			expect(mockGuestWebContents.paste).not.toHaveBeenCalled();
			expect(shiftEvent.preventDefault).toHaveBeenCalled();
			expect(mockWebContents.send).toHaveBeenCalledWith(
				'browser-tab:shortcutKey',
				expect.objectContaining({ key: 'v', shift: true })
			);
		});

		it('does not forward bare modifier keydowns, so Cmd+V still reaches the page', async () => {
			await attachBrowserGuest();

			const beforeInputHandler = guestWebContentsEventHandlers.get('before-input-event');

			const modifierPresses = [
				{ key: 'Meta', code: 'MetaLeft', meta: true },
				{ key: 'Control', code: 'ControlLeft', control: true },
				{ key: 'Alt', code: 'AltLeft', alt: true },
				{ key: 'Shift', code: 'ShiftLeft', meta: true, shift: true },
			];
			for (const press of modifierPresses) {
				const event = { preventDefault: vi.fn() };
				beforeInputHandler?.(event, keyDownInput(press.key, press));
				expect(event.preventDefault).not.toHaveBeenCalled();
			}
			expect(mockWebContents.send).not.toHaveBeenCalledWith(
				'browser-tab:shortcutKey',
				expect.anything()
			);

			guestWebContentsEventHandlers.get('dom-ready')?.();
			const injectedScript = mockGuestWebContents.executeJavaScript.mock.calls.at(-1)?.[0];
			expect(injectedScript).toContain('/^(Meta|Control|Alt|Shift)$/.test(e.key)');
		});

		// Electron 41 removed the legacy `'crashed'` event in favor of
		// `'render-process-gone'`. These tests pin the wiring so a future
		// revert can't silently drop renderer-crash reporting.
		describe('webContents crash event wiring', () => {
			beforeEach(() => {
				vi.useFakeTimers();
			});
			afterEach(() => {
				vi.useRealTimers();
			});

			it.each([
				['registers a render-process-gone listener', 'render-process-gone', true],
				['does not register the deprecated crashed listener', 'crashed', false],
			])('%s', async (_label, eventName, expected) => {
				await createManagedWindow();
				expect(webContentsEventHandlers.has(eventName)).toBe(expected);
			});

			async function fireRenderProcessGone(
				reason: string,
				exitCode: number,
				getIsQuitting?: () => boolean
			) {
				await createManagedWindow({ getIsQuitting });
				webContentsEventHandlers.get('render-process-gone')?.({}, { reason, exitCode });
			}

			// MAESTRO-4X/4Y: intentional terminations (signal-killed / clean exit)
			// must not be reported as fatal crashes - that buries real crashes.
			it.each([
				['an intentionally killed renderer (MAESTRO-4X)', 'killed', 15],
				['a clean-exit renderer', 'clean-exit', 0],
			])('does not report Sentry for %s', async (_label, reason, exitCode) => {
				await fireRenderProcessGone(reason, exitCode);
				await Promise.resolve();
				expect(sentryCaptureMessageMock).not.toHaveBeenCalled();
			});

			describe('renderer console errors', () => {
				async function fireConsoleError(message: string, sourceId: string) {
					await createManagedWindow();
					// console-message args: (event, level, message, line, sourceId); 3 = error
					webContentsEventHandlers.get('console-message')?.({}, 3, message, 424, sourceId);
				}

				const capturedMessages = () =>
					(sentryCaptureMessageMock.mock.calls as unknown[][]).map(([m]) => m);

				it('reports an uncaught error from the app renderer', async () => {
					await fireConsoleError(
						'Uncaught TypeError: v is not a function',
						'app://app/assets/index.js'
					);
					await vi.waitFor(() =>
						expect(capturedMessages()).toContain(
							'Renderer error: Uncaught TypeError: v is not a function'
						)
					);
				});

				// MAESTRO-18D: an agent-written Concerto page threw in its own frame and
				// the error was filed as a Maestro renderer bug.
				it('does not report an error thrown inside a Concerto document', async () => {
					await fireConsoleError(
						'Uncaught TypeError: v is not a function',
						'maestro-concerto://render/?surface=movement&id=kb-dash&revision=1'
					);
					// An app error after it proves the lazy Sentry import has settled.
					await fireConsoleError(
						'Uncaught ReferenceError: x is not defined',
						'app://app/index.html'
					);
					await vi.waitFor(() =>
						expect(capturedMessages()).toContain(
							'Renderer error: Uncaught ReferenceError: x is not defined'
						)
					);
					expect(capturedMessages()).not.toContain(
						'Renderer error: Uncaught TypeError: v is not a function'
					);
				});
			});

			describe('reload after the renderer exits', () => {
				beforeEach(() => {
					mockWebContents.reload.mockClear();
				});

				it.each([
					['reloads after a crash', 'crashed', 139, false, 1],
					['reloads a renderer killed while the app keeps running', 'killed', 15, false, 1],
					['does not reload a renderer killed by the app quitting', 'killed', 15, true, 0],
					['does not reload after a clean exit', 'clean-exit', 0, false, 0],
				])('%s', async (_label, reason, exitCode, quitting, expectedReloads) => {
					await fireRenderProcessGone(reason, exitCode, () => quitting);
					vi.advanceTimersByTime(1000);
					expect(mockWebContents.reload).toHaveBeenCalledTimes(expectedReloads);
				});

				it('does not reload when the app starts quitting before the reload fires', async () => {
					let quitting = false;
					await fireRenderProcessGone('killed', 15, () => quitting);
					quitting = true;
					vi.advanceTimersByTime(1000);
					expect(mockWebContents.reload).not.toHaveBeenCalled();
				});

				// MAESTRO-164/165: a renderer that cannot launch dies on every reload.
				// The uncapped reload looped forever, one fatal Sentry event per pass.
				it('stops the quick reloads of a renderer that keeps failing to launch', async () => {
					const { MAX_RENDERER_RELOADS } =
						await import('../../../main/app-lifecycle/window-crash-handlers');
					await fireRenderProcessGone('launch-failed', 1002, () => false);
					const handler = webContentsEventHandlers.get('render-process-gone')!;
					for (let i = 0; i < 10; i++) {
						vi.advanceTimersByTime(1000);
						handler({}, { reason: 'launch-failed', exitCode: 1002 });
					}
					vi.advanceTimersByTime(1000);
					expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS);
				});

				// Two exits for one death share the queued reload and one budget slot,
				// so the renderer still gets every reload it is owed afterwards.
				it('shares one queued reload between exits that arrive before it fires', async () => {
					const { MAX_RENDERER_RELOADS } =
						await import('../../../main/app-lifecycle/window-crash-handlers');
					await fireRenderProcessGone('crashed', 139, () => false);
					const handler = webContentsEventHandlers.get('render-process-gone')!;
					handler({}, { reason: 'crashed', exitCode: 139 });
					vi.advanceTimersByTime(1000);
					expect(mockWebContents.reload).toHaveBeenCalledTimes(1);

					for (let i = 1; i < MAX_RENDERER_RELOADS; i++) {
						handler({}, { reason: 'crashed', exitCode: 139 });
						vi.advanceTimersByTime(1000);
					}
					expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS);

					handler({}, { reason: 'crashed', exitCode: 139 });
					vi.advanceTimersByTime(1000);
					expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS);
				});

				it.each([
					['window', () => mockWindowInstance.isDestroyed.mockReturnValue(true)],
					['webContents', () => mockWebContents.isDestroyed.mockReturnValue(true)],
				])(
					'does not reload a %s destroyed while its reload was pending',
					async (_target, markDestroyed) => {
						await fireRenderProcessGone('crashed', 139, () => false);
						markDestroyed();
						vi.advanceTimersByTime(1000);
						expect(mockWebContents.reload).not.toHaveBeenCalled();
					}
				);

				it('keeps reloading crashes that are spread out in time', async () => {
					const { MAX_RENDERER_RELOADS, RENDERER_RELOAD_WINDOW_MS } =
						await import('../../../main/app-lifecycle/window-crash-handlers');
					await fireRenderProcessGone('crashed', 139, () => false);
					const handler = webContentsEventHandlers.get('render-process-gone')!;
					for (let i = 0; i < MAX_RENDERER_RELOADS + 2; i++) {
						vi.advanceTimersByTime(RENDERER_RELOAD_WINDOW_MS);
						handler({}, { reason: 'crashed', exitCode: 139 });
					}
					vi.advanceTimersByTime(1000);
					expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS + 3);
				});

				// A headless host never sees the dead window, so giving up for good left
				// Maestro looking connected while every renderer request timed out.
				describe('recovery after the crash-loop give-up', () => {
					const messagesFor = (text: string) =>
						(sentryCaptureMessageMock.mock.calls as unknown[][]).filter(([m]) => m === text);

					// Drives a launch-failed crash loop to the give-up. Returns the handler;
					// the clock ends 10 s after the first exit, 7 s after the give-up.
					async function driveCrashLoop(getIsQuitting: () => boolean = () => false) {
						await fireRenderProcessGone('launch-failed', 1002, getIsQuitting);
						// Let the lazily imported Sentry module load before the burst.
						await vi.waitFor(() => expect(sentryCaptureMessageMock).toHaveBeenCalled());
						const handler = webContentsEventHandlers.get('render-process-gone')!;
						for (let i = 0; i < 10; i++) {
							vi.advanceTimersByTime(1000);
							handler({}, { reason: 'launch-failed', exitCode: 1002 });
						}
						return handler;
					}

					it('retries the reload on a doubling backoff', async () => {
						const { MAX_RENDERER_RELOADS, RENDERER_RECOVERY_BASE_DELAY_MS } =
							await import('../../../main/app-lifecycle/window-crash-handlers');
						const handler = await driveCrashLoop();
						expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS);

						// First retry lands one base delay after the give-up.
						vi.advanceTimersByTime(RENDERER_RECOVERY_BASE_DELAY_MS - 10_000);
						expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS);
						vi.advanceTimersByTime(10_000);
						expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS + 1);

						// That reload dies too: the next retry waits twice as long.
						handler({}, { reason: 'launch-failed', exitCode: 1002 });
						vi.advanceTimersByTime(2 * RENDERER_RECOVERY_BASE_DELAY_MS - 1);
						expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS + 1);
						vi.advanceTimersByTime(1);
						expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS + 2);
					});

					// MAESTRO-164/165: the give-up is reported once; retries add no events.
					it('sends no Sentry event for a failed retry', async () => {
						const { MAX_RENDERER_RELOADS, rendererRecoveryDelayMs } =
							await import('../../../main/app-lifecycle/window-crash-handlers');
						const handler = await driveCrashLoop();
						// Each retry's reload dies as soon as it runs.
						for (let i = 0; i < 5; i++) {
							vi.advanceTimersByTime(rendererRecoveryDelayMs(i));
							handler({}, { reason: 'launch-failed', exitCode: 1002 });
						}
						expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS + 5);
						await Promise.resolve();

						expect(
							messagesFor('Renderer crash loop, stopped reloading: launch-failed')
						).toHaveLength(1);
						expect(messagesFor('Renderer process gone: launch-failed')).toHaveLength(
							MAX_RENDERER_RELOADS
						);
					});

					it('treats a crash after the renderer recovered as a new crash', async () => {
						const {
							MAX_RENDERER_RELOADS,
							RENDERER_RECOVERY_BASE_DELAY_MS,
							RENDERER_RELOAD_WINDOW_MS,
						} = await import('../../../main/app-lifecycle/window-crash-handlers');
						const handler = await driveCrashLoop();
						vi.advanceTimersByTime(RENDERER_RECOVERY_BASE_DELAY_MS);
						expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS + 1);

						// The recovered renderer stays up a full window, then crashes.
						vi.advanceTimersByTime(RENDERER_RELOAD_WINDOW_MS);
						handler({}, { reason: 'crashed', exitCode: 139 });
						vi.advanceTimersByTime(1000);
						expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS + 2);
						await vi.waitFor(() =>
							expect(messagesFor('Renderer process gone: crashed')).toHaveLength(1)
						);
					});

					it('does not run a recovery reload once the app is quitting', async () => {
						const { MAX_RENDERER_RELOADS, RENDERER_RECOVERY_BASE_DELAY_MS } =
							await import('../../../main/app-lifecycle/window-crash-handlers');
						let quitting = false;
						await driveCrashLoop(() => quitting);
						quitting = true;
						vi.advanceTimersByTime(RENDERER_RECOVERY_BASE_DELAY_MS);
						expect(mockWebContents.reload).toHaveBeenCalledTimes(MAX_RENDERER_RELOADS);
					});

					it('caps the backoff at one hour', async () => {
						const {
							rendererRecoveryDelayMs,
							RENDERER_RECOVERY_BASE_DELAY_MS,
							RENDERER_RECOVERY_MAX_DELAY_MS,
						} = await import('../../../main/app-lifecycle/window-crash-handlers');
						expect(RENDERER_RECOVERY_BASE_DELAY_MS).toBe(5 * 60_000);
						expect(RENDERER_RECOVERY_MAX_DELAY_MS).toBe(60 * 60_000);
						expect(rendererRecoveryDelayMs(0)).toBe(RENDERER_RECOVERY_BASE_DELAY_MS);
						expect(rendererRecoveryDelayMs(1)).toBe(2 * RENDERER_RECOVERY_BASE_DELAY_MS);
						expect(rendererRecoveryDelayMs(3)).toBe(8 * RENDERER_RECOVERY_BASE_DELAY_MS);
						expect(rendererRecoveryDelayMs(4)).toBe(RENDERER_RECOVERY_MAX_DELAY_MS);
						expect(rendererRecoveryDelayMs(40)).toBe(RENDERER_RECOVERY_MAX_DELAY_MS);
					});
				});
			});

			it('reports Sentry for a genuine renderer crash', async () => {
				await fireRenderProcessGone('crashed', 139);
				await vi.waitFor(() =>
					expect(sentryCaptureMessageMock).toHaveBeenCalledWith(
						'Renderer process gone: crashed',
						expect.objectContaining({ level: 'fatal' })
					)
				);
			});

			// MAESTRO-164/165: report a crash loop once, not once per failed launch.
			it('reports a crash loop once instead of every failed launch', async () => {
				const { MAX_RENDERER_RELOADS } =
					await import('../../../main/app-lifecycle/window-crash-handlers');
				await fireRenderProcessGone('launch-failed', 1002, () => false);
				// Let the lazily imported Sentry module load before the burst.
				await vi.waitFor(() => expect(sentryCaptureMessageMock).toHaveBeenCalled());
				const handler = webContentsEventHandlers.get('render-process-gone')!;
				// Each relaunch dies again once its reload fires.
				for (let i = 0; i < 10; i++) {
					vi.advanceTimersByTime(1000);
					handler({}, { reason: 'launch-failed', exitCode: 1002 });
				}

				const messagesFor = (text: string) =>
					(sentryCaptureMessageMock.mock.calls as unknown[][]).filter(([m]) => m === text);
				await vi.waitFor(() =>
					expect(messagesFor('Renderer crash loop, stopped reloading: launch-failed')).toHaveLength(
						1
					)
				);
				expect(messagesFor('Renderer process gone: launch-failed')).toHaveLength(
					MAX_RENDERER_RELOADS
				);
			});
		});
	});

	// Browser-tab right-click context menu (#1065). The guest <webview> gets no
	// default context menu from Electron, so guest-webview-security wires one onto
	// the attached guest webContents. All actions target the guest, not the host.
	describe('browser-tab context menu (#1065)', () => {
		async function attachGuestAndGetContextMenuHandler() {
			await attachBrowserGuest();
			return guestWebContentsEventHandlers.get('context-menu');
		}

		function makeParams(overrides: Record<string, unknown> = {}): any {
			return {
				isEditable: false,
				editFlags: {
					canCut: true,
					canCopy: true,
					canPaste: true,
					canSelectAll: true,
					canUndo: false,
					canRedo: false,
					canDelete: true,
					canEditRichly: true,
				},
				misspelledWord: '',
				dictionarySuggestions: [],
				linkURL: '',
				srcURL: '',
				mediaType: 'none',
				selectionText: '',
				x: 0,
				y: 0,
				...overrides,
			};
		}

		// Pull the template handed to Menu.buildFromTemplate on the latest popup.
		function lastTemplate(): any[] {
			const calls = mockBuildFromTemplate.mock.calls;
			return calls[calls.length - 1][0] as unknown as any[];
		}

		function findItem(template: any[], label: string): any {
			return template.find((item) => item.label === label);
		}

		it('registers a context-menu handler on the attached browser-tab guest', async () => {
			const handler = await attachGuestAndGetContextMenuHandler();
			expect(handler).toBeTruthy();
		});

		it('builds Cut/Copy/Paste/Select All for editable fields and acts on the guest', async () => {
			const handler = await attachGuestAndGetContextMenuHandler();
			handler?.({} as any, makeParams({ isEditable: true }));

			const template = lastTemplate();
			expect(findItem(template, 'Cut')).toBeTruthy();
			expect(findItem(template, 'Copy')).toBeTruthy();
			expect(findItem(template, 'Paste')).toBeTruthy();
			expect(findItem(template, 'Select All')).toBeTruthy();

			// Actions target the guest webContents, not the host window.
			findItem(template, 'Paste').click();
			expect(mockGuestWebContents.paste).toHaveBeenCalledTimes(1);
			findItem(template, 'Cut').click();
			expect(mockGuestWebContents.cut).toHaveBeenCalledTimes(1);
			findItem(template, 'Select All').click();
			expect(mockGuestWebContents.selectAll).toHaveBeenCalledTimes(1);

			// The menu is popped over the host window.
			expect(mockMenuPopup).toHaveBeenCalledWith(
				expect.objectContaining({ window: expect.any(MockBrowserWindow) })
			);
		});

		it('disables edit items when editFlags forbid the action', async () => {
			const handler = await attachGuestAndGetContextMenuHandler();
			handler?.(
				{} as any,
				makeParams({
					isEditable: true,
					editFlags: {
						canCut: false,
						canCopy: false,
						canPaste: false,
						canSelectAll: false,
						canUndo: false,
						canRedo: false,
						canDelete: false,
						canEditRichly: false,
					},
				})
			);

			const template = lastTemplate();
			expect(findItem(template, 'Cut').enabled).toBe(false);
			expect(findItem(template, 'Copy').enabled).toBe(false);
			expect(findItem(template, 'Paste').enabled).toBe(false);
			expect(findItem(template, 'Select All').enabled).toBe(false);
		});

		it('offers spellcheck suggestions and Add to Dictionary for a misspelled word', async () => {
			const handler = await attachGuestAndGetContextMenuHandler();
			handler?.(
				{} as any,
				makeParams({
					isEditable: true,
					misspelledWord: 'teh',
					dictionarySuggestions: ['the', 'ten'],
				})
			);

			const template = lastTemplate();
			findItem(template, 'the').click();
			expect(mockGuestWebContents.replaceMisspelling).toHaveBeenCalledWith('the');

			findItem(template, 'Add to Dictionary').click();
			expect(mockGuestWebContents.session.addWordToSpellCheckerDictionary).toHaveBeenCalledWith(
				'teh'
			);
		});

		it('shows "No suggestions" (disabled) when a misspelled word has none', async () => {
			const handler = await attachGuestAndGetContextMenuHandler();
			handler?.(
				{} as any,
				makeParams({ isEditable: true, misspelledWord: 'zzxq', dictionarySuggestions: [] })
			);

			const template = lastTemplate();
			expect(findItem(template, 'No suggestions').enabled).toBe(false);
		});

		it('copies a link via clipboard and opens allowed http/https/mailto links externally', async () => {
			const handler = await attachGuestAndGetContextMenuHandler();

			for (const url of ['https://example.com/', 'http://example.com/', 'mailto:a@b.com']) {
				mockShellOpenExternal.mockClear();
				mockClipboardWriteText.mockClear();
				handler?.({} as any, makeParams({ linkURL: url }));
				const template = lastTemplate();

				findItem(template, 'Copy Link').click();
				expect(mockClipboardWriteText).toHaveBeenCalledWith(url);

				const openItem = findItem(template, 'Open Link in Browser');
				expect(openItem).toBeTruthy();
				openItem.click();
				expect(mockShellOpenExternal).toHaveBeenCalledWith(url);
			}
		});

		it('never routes dangerous link schemes to shell.openExternal', async () => {
			const handler = await attachGuestAndGetContextMenuHandler();

			for (const url of [
				'file:///etc/passwd',
				'javascript:alert(1)',
				'data:text/html,<script>1</script>',
				'chrome://settings',
				'not-a-url',
			]) {
				mockShellOpenExternal.mockClear();
				handler?.({} as any, makeParams({ linkURL: url }));
				const template = lastTemplate();

				// Copy Link is still offered, but Open Link in Browser is withheld.
				expect(findItem(template, 'Copy Link')).toBeTruthy();
				expect(findItem(template, 'Open Link in Browser')).toBeUndefined();
				expect(mockShellOpenExternal).not.toHaveBeenCalled();
			}
		});

		it('offers Copy Image and Copy Image Address for images', async () => {
			const handler = await attachGuestAndGetContextMenuHandler();
			handler?.(
				{} as any,
				makeParams({ mediaType: 'image', srcURL: 'https://example.com/a.png', x: 12, y: 34 })
			);

			const template = lastTemplate();
			findItem(template, 'Copy Image').click();
			expect(mockGuestWebContents.copyImageAt).toHaveBeenCalledWith(12, 34);

			findItem(template, 'Copy Image Address').click();
			expect(mockClipboardWriteText).toHaveBeenCalledWith('https://example.com/a.png');
		});

		it('offers Copy for a text selection and acts on the guest', async () => {
			const handler = await attachGuestAndGetContextMenuHandler();
			handler?.({} as any, makeParams({ selectionText: 'hello world' }));

			const template = lastTemplate();
			findItem(template, 'Copy').click();
			expect(mockGuestWebContents.copy).toHaveBeenCalledTimes(1);
		});

		it('always offers navigation and reflects back/forward availability', async () => {
			const handler = await attachGuestAndGetContextMenuHandler();
			mockGuestNavigationHistory.canGoBack.mockReturnValue(true);
			mockGuestNavigationHistory.canGoForward.mockReturnValue(false);
			handler?.({} as any, makeParams());

			const template = lastTemplate();
			const back = findItem(template, 'Back');
			const forward = findItem(template, 'Forward');
			expect(back.enabled).toBe(true);
			expect(forward.enabled).toBe(false);

			back.click();
			expect(mockGuestNavigationHistory.goBack).toHaveBeenCalledTimes(1);
			findItem(template, 'Reload').click();
			expect(mockGuestWebContents.reload).toHaveBeenCalledTimes(1);
		});

		it('joins sections with separators without leading/trailing/doubled dividers', async () => {
			const handler = await attachGuestAndGetContextMenuHandler();
			handler?.(
				{} as any,
				makeParams({
					linkURL: 'https://example.com/',
					mediaType: 'image',
					srcURL: 'https://example.com/a.png',
					selectionText: 'sel',
				})
			);

			const template = lastTemplate();
			expect(template[0].type).not.toBe('separator');
			expect(template[template.length - 1].type).not.toBe('separator');
			for (let i = 1; i < template.length; i++) {
				if (template[i].type === 'separator') {
					expect(template[i - 1].type).not.toBe('separator');
				}
			}
		});
	});

	// Registry-backed creation (multi-window). The primary registers as isMain
	// and keeps its bare renderer URL ("exactly as before"); secondary windows
	// self-identify via a ?windowId= query and are tracked in the registry.
	describe('registry-backed creation', () => {
		function makeRegistry() {
			return {
				create: vi.fn(),
				remove: vi.fn(),
				get: vi.fn(),
				getAll: vi.fn(() => []),
				getPrimary: vi.fn(),
				reclaimSessionsToPrimary: vi.fn(),
			};
		}

		/** A fake primary window whose webContents records `remote:notifyToast` sends. */
		function makePrimaryWithSend() {
			const send = vi.fn();
			const browserWindow = {
				isDestroyed: () => false,
				webContents: { isDestroyed: () => false, send },
			};
			return { send, browserWindow };
		}

		async function makeRegistryManager(overrides: Partial<Deps> = {}) {
			const registry = makeRegistry();
			const windowManager = await makeWindowManager({
				windowRegistry: registry as unknown as Deps['windowRegistry'],
				...overrides,
			});
			return { registry, windowManager };
		}

		/** The most recently registered 'closed' handler on the created window. */
		function lastClosedHandler(): (() => void) | undefined {
			return mockWindowInstance.on.mock.calls
				.filter((call: unknown[]) => call[0] === 'closed')
				.at(-1)?.[1] as (() => void) | undefined;
		}

		it('exposes createSecondaryWindow on the window manager', async () => {
			const windowManager = await makeWindowManager();
			expect(typeof windowManager.createSecondaryWindow).toBe('function');
		});

		it('registers the primary window as isMain when a registry is provided', async () => {
			const { registry, windowManager } = await makeRegistryManager();

			windowManager.createWindow();

			expect(registry.create).toHaveBeenCalledTimes(1);
			expect(registry.create).toHaveBeenCalledWith(
				expect.objectContaining({ isMain: true, sessionIds: [] })
			);
		});

		it('keeps the primary renderer URL free of a windowId query (exactly as before)', async () => {
			const { windowManager } = await makeRegistryManager();

			windowManager.createWindow();

			expect(mockWindowInstance.loadURL).toHaveBeenCalledWith('app://app/index.html');
		});

		it('works without a registry (primary is simply not tracked)', async () => {
			const windowManager = await makeWindowManager();
			expect(() => windowManager.createWindow()).not.toThrow();
		});

		it('appends ?windowId= to a secondary renderer URL and registers it (isMain:false)', async () => {
			const { registry, windowManager } = await makeRegistryManager();

			windowManager.createSecondaryWindow(['agent-1', 'agent-2']);

			const loadedUrl = mockWindowInstance.loadURL.mock.calls.at(-1)?.[0] as string;
			expect(loadedUrl).toMatch(/^app:\/\/app\/index\.html\?windowId=.+/);

			expect(registry.create).toHaveBeenCalledTimes(1);
			const createArg = registry.create.mock.calls[0][0] as {
				windowId: string;
				isMain: boolean;
				sessionIds: string[];
			};
			expect(createArg).toMatchObject({ isMain: false, sessionIds: ['agent-1', 'agent-2'] });
			expect(loadedUrl).toContain(`windowId=${createArg.windowId}`);
		});

		it('off-screen guards a secondary window the same as the primary', async () => {
			const { windowManager } = await makeRegistryManager();

			windowManager.createSecondaryWindow(['agent-1'], { x: -32000, y: -32000 });

			expect(lastBrowserWindowOptions?.x).toBe(260);
			expect(lastBrowserWindowOptions?.y).toBe(90);
		});

		it('restores a secondary window onto its still-connected secondary display', async () => {
			mockScreen.state.displays = [
				{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
				{ workArea: { x: 1920, y: 0, width: 1920, height: 1080 } },
			];
			const { windowManager } = await makeRegistryManager();

			windowManager.createSecondaryWindow(['agent-1'], {
				x: 2000,
				y: 100,
				width: 800,
				height: 600,
			});

			expect(lastBrowserWindowOptions?.x).toBe(2000);
			expect(lastBrowserWindowOptions?.y).toBe(100);
		});

		it('falls back the primary window to the primary display when its saved monitor is gone', async () => {
			const { windowManager } = await makeRegistryManager();

			windowManager.createWindow({ bounds: { x: 2000, y: 100, width: 800, height: 600 } });

			expect(lastBrowserWindowOptions?.x).toBe(560);
			expect(lastBrowserWindowOptions?.y).toBe(240);
		});

		it('allows reloading a secondary window to its own windowId URL, blocks others', async () => {
			const { windowManager } = await makeRegistryManager();

			windowManager.createSecondaryWindow(['agent-1']);
			const loadedUrl = mockWindowInstance.loadURL.mock.calls.at(-1)?.[0] as string;
			const navigateHandler = webContentsEventHandlers.get('will-navigate')!;

			const allowed = { preventDefault: vi.fn() };
			navigateHandler(allowed, loadedUrl);
			expect(allowed.preventDefault).not.toHaveBeenCalled();

			const blocked = { preventDefault: vi.fn() };
			navigateHandler(blocked, 'app://app/index.html');
			expect(blocked.preventDefault).toHaveBeenCalled();
		});

		it('removes a secondary window from the registry when it closes', async () => {
			const { registry, windowManager } = await makeRegistryManager();

			windowManager.createSecondaryWindow(['agent-1']);
			const createArg = registry.create.mock.calls[0][0] as { windowId: string };

			const closedHandler = lastClosedHandler();
			expect(closedHandler).toBeDefined();
			closedHandler!();

			expect(registry.remove).toHaveBeenCalledWith(createArg.windowId);
		});

		it('skips secondary-window registry cleanup on close while the app is quitting', async () => {
			const { registry, windowManager } = await makeRegistryManager({
				getIsQuitting: () => true,
			});

			windowManager.createSecondaryWindow(['agent-1']);
			lastClosedHandler()?.();

			expect(registry.remove).not.toHaveBeenCalled();
			expect(registry.reclaimSessionsToPrimary).not.toHaveBeenCalled();
		});

		it('reclaims a closing secondary window agents into the primary BEFORE removing it', async () => {
			const { registry, windowManager } = await makeRegistryManager();
			registry.reclaimSessionsToPrimary.mockReturnValue({
				movedSessionIds: ['agent-1'],
				primaryWindowId: 'main',
			});

			windowManager.createSecondaryWindow(['agent-1']);
			const createArg = registry.create.mock.calls[0][0] as { windowId: string };

			lastClosedHandler()?.();

			expect(registry.reclaimSessionsToPrimary).toHaveBeenCalledWith(createArg.windowId);
			expect(registry.remove).toHaveBeenCalledWith(createArg.windowId);
			const reclaimOrder = registry.reclaimSessionsToPrimary.mock.invocationCallOrder[0];
			const removeOrder = registry.remove.mock.invocationCallOrder[0];
			expect(reclaimOrder).toBeLessThan(removeOrder);
		});

		it.each([
			[
				'toasts the primary window when a closing secondary window had agents reclaimed',
				['agent-1', 'agent-2'],
				'2 agents moved to main window',
			],
			[
				'uses the singular noun when exactly one agent is reclaimed',
				['agent-1'],
				'1 agent moved to main window',
			],
			['does not toast when the closing secondary window owned no agents', [], null],
		])('%s', async (_label, movedSessionIds, expectedMessage) => {
			const { registry, windowManager } = await makeRegistryManager();
			const primary = makePrimaryWithSend();
			registry.reclaimSessionsToPrimary.mockReturnValue({
				movedSessionIds,
				primaryWindowId: 'main',
			});
			registry.getPrimary.mockReturnValue(primary as never);

			windowManager.createSecondaryWindow(movedSessionIds);
			lastClosedHandler()?.();

			if (expectedMessage) {
				expect(primary.send).toHaveBeenCalledWith(
					'remote:notifyToast',
					expect.objectContaining({ message: expectedMessage })
				);
			} else {
				expect(registry.remove).toHaveBeenCalled();
				expect(primary.send).not.toHaveBeenCalled();
			}
		});

		it('does not initialize the auto-updater for secondary windows', async () => {
			const { windowManager } = await makeRegistryManager();

			windowManager.createSecondaryWindow(['agent-1']);

			expect(mockInitAutoUpdater).not.toHaveBeenCalled();
		});
	});

	describe('window-shell-first creation (createWindowShell + loadWindow)', () => {
		it('creates and hardens the primary dark shell without calling loadURL until loadWindow()', async () => {
			const { WindowRegistry } = await import('../../../main/window-registry');
			const registry = new WindowRegistry();
			const windowManager = await makeWindowManager({ windowRegistry: registry });

			const shell = windowManager.createWindowShell({
				sessionIds: ['agent-1'],
				bounds: { id: 'win-primary', x: 120, y: 140, width: 1300, height: 850 },
			});

			expect(shell.windowId).toBe('win-primary');
			expect(shell.isMain).toBe(true);
			expect(lastBrowserWindowOptions).toMatchObject({
				x: 120,
				y: 140,
				width: 1300,
				height: 850,
				backgroundColor: '#0b0b0d',
			});
			// Security and lifecycle guards are wired immediately on shell creation.
			expect(webContentsEventHandlers.has('will-attach-webview')).toBe(true);
			expect(webContentsEventHandlers.has('will-navigate')).toBe(true);
			// Registry knows about the primary immediately.
			expect(registry.getPrimary()?.id).toBe('win-primary');
			// Neither loadURL nor auto-updater has fired yet.
			expect(mockWindowInstance.loadURL).not.toHaveBeenCalled();
			expect(mockInitAutoUpdater).not.toHaveBeenCalled();

			// Calling loadWindow() triggers loadURL once; repeated calls are idempotent.
			windowManager.loadWindow(shell);
			windowManager.loadWindow(shell);
			expect(mockWindowInstance.loadURL).toHaveBeenCalledTimes(1);
			expect(mockWindowInstance.loadURL).toHaveBeenCalledWith('app://app/index.html');
		});

		it('preserves showInactive demo behavior in createWindowShell()', async () => {
			mockWindowStateStore.store.isMaximized = true;
			const windowManager = await makeWindowManager({ showInactive: true });

			windowManager.createWindowShell();

			expect(lastBrowserWindowOptions?.show).toBe(false);
			expect(mockWindowInstance.showInactive).toHaveBeenCalledTimes(1);
			expect(mockWindowInstance.maximize).toHaveBeenCalledTimes(1);
			expect(mockWindowInstance.loadURL).not.toHaveBeenCalled();
		});

		it('skips loadURL when the window shell was destroyed before loadWindow()', async () => {
			const windowManager = await makeWindowManager();
			const shell = windowManager.createWindowShell();
			mockWindowInstance.isDestroyed.mockReturnValue(true);

			windowManager.loadWindow(shell);

			expect(mockWindowInstance.loadURL).not.toHaveBeenCalled();
		});
	});

	// Display-configuration handling: saved bounds are validated against the
	// current displays (via screen.getDisplayMatching) and an off-screen window
	// (removed monitor / minimized sentinel) is repositioned onto the primary.
	describe('resolveVisibleWindowPosition', () => {
		const PRIMARY = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } };

		it.each([
			[
				'returns undefined x/y when no position was saved (Electron places it)',
				null,
				{ width: 800, height: 600 },
				{},
			],
			[
				'keeps on-screen saved coordinates as-is',
				null,
				{ x: 100, y: 100, width: 800, height: 600 },
				{ x: 100, y: 100 },
			],
			[
				'keeps coordinates on a secondary monitor that is still connected',
				[PRIMARY, { workArea: { x: 1920, y: 0, width: 1920, height: 1080 } }],
				{ x: 2000, y: 100, width: 800, height: 600 },
				{ x: 2000, y: 100 },
			],
			[
				'keeps coordinates on a monitor positioned to the left of primary (negative origin)',
				[PRIMARY, { workArea: { x: -1920, y: 0, width: 1920, height: 1080 } }],
				{ x: -1800, y: 100, width: 800, height: 600 },
				{ x: -1800, y: 100 },
			],
			[
				'repositions onto the primary display when the saved monitor was removed',
				null,
				{ x: 2000, y: 100, width: 800, height: 600 },
				{ x: 560, y: 240 },
			],
			[
				'repositions the Windows minimized sentinel (-32000) onto the primary',
				null,
				{ x: -32000, y: -32000, width: 1000, height: 600 },
				{ x: 460, y: 240 },
			],
			[
				'repositions a window whose title bar sits below the work area bottom margin',
				null,
				{ x: 100, y: 1050, width: 800, height: 600 },
				{ x: 560, y: 240 },
			],
		])('%s', async (_label, displays, bounds, expected) => {
			if (displays) mockScreen.state.displays = displays;
			const { resolveVisibleWindowPosition } =
				await import('../../../main/app-lifecycle/window-position');
			expect(resolveVisibleWindowPosition(bounds)).toEqual(expected);
		});
	});
});
