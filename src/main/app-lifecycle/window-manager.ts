/**
 * Window manager for creating and managing BrowserWindows.
 * Handles window state persistence, DevTools, crash detection, and auto-updater initialization.
 *
 * Every window (the primary and any secondary windows) is built by the shared
 * `createBrowserWindow` factory so the navigation guards, webview security
 * hardening, permission handling, crash detection, and off-screen placement
 * guarding are identical for all of them. Registry registration and the
 * auto-updater (primary-only) are wired by the `createWindow` /
 * `createSecondaryWindow` callers around that factory.
 */

import { BrowserWindow, screen } from 'electron';
import type Store from 'electron-store';
import type { SettingsStoreInterface, WindowState } from '../stores/types';
import type { WindowState as SharedWindowState } from '../../shared/window-types';
import { WINDOW_STATE_DEFAULTS } from '../stores/defaults';
import { logger } from '../utils/logger';
// `initAutoUpdater` is lazy-loaded inside setImmediate so electron-updater
// (~100ms / 7.7MB heap) is kept off the critical BrowserWindow creation path.
import { generateUUID } from '../../shared/uuid';
import type { WindowRegistry } from '../window-registry';
import { saveWindowState, WINDOW_STATE_SAVE_DEBOUNCE_MS } from '../window-state-persistence';
import { debounce } from '../utils/debounce';
import { isWebContentsAvailable } from '../utils/safe-send';
import { attachGuestWebviewSecurity } from './guest-webview-security';
import { attachMainWindowNavigationGuards } from './main-window-navigation';
import { attachSpellCheckContextMenu } from './spell-check-menu';
import { attachWindowCrashHandlers } from './window-crash-handlers';
import { registerDevAutoUpdaterStubs } from './dev-auto-updater-stubs';
import { resolveVisibleWindowPosition, resolveWindowSizeConstraints } from './window-position';
import { resolveLinuxWindowIconPath } from './app-icon';
import { resolveBundledCliPathSync } from '../maestro-cli-manager';
import { MAESTRO_CLI_PATH_ARG_PREFIX } from '../../shared/maestro-cli';

/** Bounds/state used to size and position a window at creation time. */
interface WindowCreationBounds {
	x?: number;
	y?: number;
	width?: number;
	height?: number;
	isMaximized?: boolean;
	isFullScreen?: boolean;
}

/** Dependencies for window manager */
export interface WindowManagerDependencies {
	/** Store for window state persistence */
	windowStateStore: Store<WindowState>;
	/** Whether running in development mode */
	isDevelopment: boolean;
	/** Path to the preload script */
	preloadPath: string;
	/** Custom-protocol URL used to load the production renderer. */
	rendererProductionUrl: string;
	/** Development server URL */
	devServerUrl: string;
	/** Whether to use the native OS title bar instead of custom title bar */
	useNativeTitleBar: boolean;
	/** Whether to auto-hide the menu bar (Linux/Windows) */
	autoHideMenuBar: boolean;
	/**
	 * Lazy getter for the quit handler's confirmQuit function. Used by the
	 * auto-updater install path to bypass the busy-agent quit confirmation
	 * gate. Lazy because the quit handler is constructed after the window.
	 */
	getConfirmQuit?: () => (() => void) | null | undefined;
	getResetInstallConfirmation?: () => (() => void) | null | undefined;
	/** Optional main-side active work check (Cue or command-card runs), forwarded to `initAutoUpdater`. */
	getActiveWorkReason?: () => string | null;
	/**
	 * Registry that tracks every window and which agents (sessions) it owns.
	 * Injected (rather than reached for as a module global) so window creation
	 * registers the primary as `isMain` and every secondary window it builds.
	 * Optional during the phased rollout: the primary is only registered when a
	 * registry is provided.
	 */
	windowRegistry?: WindowRegistry;
	/**
	 * Runtime settings store. Injected (rather than reached for as a module
	 * global) for window-related preferences read by later multi-window phases
	 * (per-window panel/session persistence).
	 */
	settingsStore?: SettingsStoreInterface;
	/**
	 * Lazy "is the app quitting" signal. When true, a closing secondary window
	 * skips registry cleanup since the registry is discarded with the process.
	 */
	getIsQuitting?: () => boolean;
	/**
	 * Show every window with `showInactive()` instead of the default
	 * activating show. Only a demo instance sets it (`DEMO_SHOW_INACTIVE`).
	 */
	showInactive?: boolean;
}

/** Handle returned by `createWindowShell()` and consumed by `loadWindow()`. */
export interface WindowShellHandle {
	browserWindow: BrowserWindow;
	windowId: string;
	isMain: boolean;
}

/** Window manager instance */
export interface WindowManager {
	/**
	 * Create and show the main (primary) window shell immediately with its dark
	 * background, saved bounds, security/crash/lifecycle guards, and registry
	 * entry, WITHOUT calling `loadURL()` or starting auto-updater/DevTools yet.
	 * Pair with `loadWindow()` once critical IPC handlers are registered so the
	 * native window paints immediately while main finishes service/IPC setup.
	 */
	createWindowShell: (options?: {
		sessionIds?: string[];
		bounds?: Partial<SharedWindowState>;
	}) => WindowShellHandle;
	/**
	 * Begin loading the renderer URL into a previously created window shell and
	 * wire post-load hooks (React DevTools in dev, auto-updater or dev stubs on
	 * primary). Safe no-op if the window was already destroyed or loaded.
	 */
	loadWindow: (shell: WindowShellHandle) => void;
	/**
	 * Create and show the main (primary) window. With no options the window
	 * restores from the legacy single-window store (backward compatible). On a
	 * multi-window restore the caller passes the saved primary's `bounds` and the
	 * `sessionIds` it owns so the primary comes back exactly where it was.
	 */
	createWindow: (options?: {
		sessionIds?: string[];
		bounds?: Partial<SharedWindowState>;
	}) => BrowserWindow;
	/**
	 * Create a secondary window owning `sessionIds`, registered with the window
	 * registry. The window self-identifies via a `?windowId=<id>` query appended
	 * to the renderer URL (read by the renderer in a later phase).
	 */
	createSecondaryWindow: (
		sessionIds: string[],
		bounds?: Partial<SharedWindowState>
	) => BrowserWindow;
	/**
	 * Focus the window a layout restore selected. Skipped when windows show
	 * inactive, so a restored demo never takes the keyboard either.
	 */
	focusRestoredWindow: (browserWindow: BrowserWindow | undefined) => void;
}

/**
 * Creates a window manager for handling BrowserWindows.
 *
 * @param deps - Dependencies for window creation
 * @returns WindowManager instance
 */
export function createWindowManager(deps: WindowManagerDependencies): WindowManager {
	const {
		windowStateStore,
		isDevelopment,
		preloadPath,
		rendererProductionUrl,
		devServerUrl,
		useNativeTitleBar,
		autoHideMenuBar,
		getConfirmQuit,
		getResetInstallConfirmation,
		windowRegistry,
		getIsQuitting,
		showInactive = false,
	} = deps;
	const maestroCliPath = resolveBundledCliPathSync();
	const preloadAdditionalArguments = maestroCliPath
		? [`${MAESTRO_CLI_PATH_ARG_PREFIX}${maestroCliPath}`]
		: [];

	/**
	 * Builds the renderer URL for a window. Secondary windows get a
	 * `?windowId=<id>` query so the renderer can self-identify; the primary
	 * loads the bare URL unchanged.
	 */
	const buildEntryUrl = (windowId: string, isMain: boolean): string => {
		const base = isDevelopment ? devServerUrl : rendererProductionUrl;
		if (isMain) return base;
		const separator = base.includes('?') ? '&' : '?';
		return `${base}${separator}windowId=${encodeURIComponent(windowId)}`;
	};

	const loadedWindows = new WeakSet<BrowserWindow>();

	/**
	 * Shared factory that builds and fully hardens a BrowserWindow shell
	 * (visible dark frame, bounds/constraints, persistence, navigation/webview
	 * security, spell-check menu, crash detection) WITHOUT calling `loadURL()`.
	 * EVERY window (primary and secondary) goes through here so security
	 * hardening and placement guarding are identical for all of them.
	 */
	const createBrowserWindowShell = (options: {
		windowId: string;
		sessionIds: string[];
		bounds?: WindowCreationBounds;
		isMain: boolean;
	}): WindowShellHandle => {
		const { windowId, bounds, isMain } = options;

		// Restore saved window state, discarding off-screen coordinates so the
		// window can never spawn invisible (saved while minimized -> -32000 on
		// Windows, or on an unplugged monitor); fall back to a centered window.
		const rawWidth = bounds?.width ?? WINDOW_STATE_DEFAULTS.width;
		const rawHeight = bounds?.height ?? WINDOW_STATE_DEFAULTS.height;
		// Clamp the size and the minimum size to the target display's work area so
		// the window fits (and can be maximized) on small or heavily-scaled
		// screens, where a fixed 1000x600 minimum can exceed the work area and make
		// native maximize silently no-op. See resolveWindowSizeConstraints.
		const { width, height, minWidth, minHeight } = resolveWindowSizeConstraints({
			x: bounds?.x,
			y: bounds?.y,
			width: rawWidth,
			height: rawHeight,
		});
		const position = resolveVisibleWindowPosition({ x: bounds?.x, y: bounds?.y, width, height });
		const linuxWindowIcon = resolveLinuxWindowIconPath();

		const browserWindow = new BrowserWindow({
			x: position.x,
			y: position.y,
			width,
			height,
			minWidth,
			minHeight,
			backgroundColor: '#0b0b0d',
			// Linux binaries carry no icon; without this the window and taskbar
			// entry draw the generic Electron icon (always for an AppImage).
			...(linuxWindowIcon ? { icon: linuxWindowIcon } : {}),
			...(useNativeTitleBar
				? {}
				: {
						titleBarStyle: 'hiddenInset' as const,
						...(process.platform === 'darwin' ? { trafficLightPosition: { x: 12, y: 11 } } : {}),
					}),
			...(autoHideMenuBar ? { autoHideMenuBar: true } : {}),
			...(showInactive ? { show: false } : {}),
			webPreferences: {
				preload: preloadPath,
				additionalArguments: preloadAdditionalArguments,
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
				spellcheck: true,
				// Embedded browser tabs use Electron's guest webview surface in the renderer.
				webviewTag: true,
			},
		});

		// Created hidden above; show it before any maximize, which would
		// otherwise show (and activate) it.
		if (showInactive) browserWindow.showInactive();

		// Restore maximized/fullscreen state after window is created
		if (bounds?.isFullScreen) {
			browserWindow.setFullScreen(true);
		} else if (bounds?.isMaximized) {
			browserWindow.maximize();
		}

		// Electron caches the minimum size set at creation, so a display change
		// while the app runs (the user rescales their display, or drags the window
		// to a smaller monitor) would leave a stale minimum that can again exceed
		// the new work area and block maximize. Re-clamp against the window's
		// current display, read from getBounds() which is authoritative once the
		// window exists, so the fix survives live changes.
		//
		// Track the last-applied minimum and only re-assert it when it actually
		// changes. On GTK the `moved` event fires repeatedly through a single drag,
		// so calling setMinimumSize with the same values every tick would be pure
		// churn; the guard collapses it to one call per real change.
		let lastAppliedMinWidth: number | undefined;
		let lastAppliedMinHeight: number | undefined;
		const reclampMinimumSize = () => {
			if (browserWindow.isDestroyed()) return;
			const { minWidth: nextMinWidth, minHeight: nextMinHeight } = resolveWindowSizeConstraints(
				browserWindow.getBounds()
			);
			if (nextMinWidth === lastAppliedMinWidth && nextMinHeight === lastAppliedMinHeight) return;
			lastAppliedMinWidth = nextMinWidth;
			lastAppliedMinHeight = nextMinHeight;
			browserWindow.setMinimumSize(nextMinWidth, nextMinHeight);
		};
		// display-metrics-changed fires only when a display's OWN geometry or scale
		// changes, NOT when the window is dragged from a large monitor onto an
		// already-connected smaller one - in that case the stale (larger) minimum
		// would linger and keep blocking maximize on the destination display. So
		// re-clamp on the window's own `moved` event too. The change-guard above
		// absorbs the flood of `moved` events a live drag produces.
		//
		// createBrowserWindow is shared by createSecondaryWindow, so each window
		// registers its own per-window `display-metrics-changed` listener here
		// (removed on 'closed' below). This is intentional: past ~10 concurrent
		// windows Node emits a MaxListenersExceededWarning, which is acceptable.
		screen.on('display-metrics-changed', reclampMinimumSize);
		browserWindow.on('moved', reclampMinimumSize);
		browserWindow.on('closed', () => {
			screen.removeListener('display-metrics-changed', reclampMinimumSize);
			browserWindow.removeListener('moved', reclampMinimumSize);
		});
		// Re-clamp once now that the window exists. The constraints computed above
		// come from the raw saved x/y, which can resolve against a different display
		// than the window actually opens on (e.g. the Windows -32000 minimized
		// sentinel matches the leftmost display); getBounds() is the truth once the
		// window is real, so this corrects the minimum for the true opening display.
		reclampMinimumSize();

		logger.info('Browser window created', 'Window', {
			size: `${width}x${height}`,
			maximized: bounds?.isMaximized ?? false,
			fullScreen: bounds?.isFullScreen ?? false,
			mode: isDevelopment ? 'development' : 'production',
			isMain,
		});

		// Save window state before closing. Only the primary window backs the
		// legacy single-window store; secondary-window persistence rides on the
		// multi-window state wired below.
		if (isMain) {
			const saveLegacySingleWindowState = () => {
				try {
					const isMaximized = browserWindow.isMaximized();
					const isFullScreen = browserWindow.isFullScreen();
					const isMinimized = browserWindow.isMinimized();
					const savedBounds = browserWindow.getBounds();

					// Only save bounds when the window is in its normal state. While
					// minimized, Windows reports bounds of (-32000, -32000), which would
					// otherwise persist and make the window spawn off-screen next launch.
					// Persist all fields in a single object write instead of 6 sequential writes.
					const stateUpdate: Partial<WindowState> = {
						isMaximized,
						isFullScreen,
					};
					if (!isMaximized && !isFullScreen && !isMinimized) {
						stateUpdate.x = savedBounds.x;
						stateUpdate.y = savedBounds.y;
						stateUpdate.width = savedBounds.width;
						stateUpdate.height = savedBounds.height;
					}
					windowStateStore.set(stateUpdate);
				} catch {
					// Ignore ENFILE/ENOSPC errors during window close - non-critical
				}
			};

			browserWindow.on('close', saveLegacySingleWindowState);
		}

		// Multi-window persistence: keep this window's entry in the persisted
		// MultiWindowState current as the user drags, resizes, or toggles
		// maximize/fullscreen. Debounced so a live drag/resize (which fires a
		// flood of move/resize events) collapses into one store write once the
		// user settles. Each window gets its own debounced closure, so one
		// window's activity never delays another's save. Only wired when a
		// registry is present (the window-state blob is keyed off registered
		// windows); the quit handler still takes the authoritative final snapshot.
		if (windowRegistry) {
			const persistWindowState = debounce(() => {
				saveWindowState(windowStateStore, windowRegistry, windowId);
			}, WINDOW_STATE_SAVE_DEBOUNCE_MS);

			const PERSIST_EVENTS = [
				'move',
				'resize',
				'maximize',
				'unmaximize',
				'enter-full-screen',
				'leave-full-screen',
			] as const;
			// Electron types `.on` with a distinct overload per event name, so a
			// union loop variable matches none of them. The cast is safe: every
			// listed event delivers a listener compatible with our `() => void`.
			for (const eventName of PERSIST_EVENTS) {
				browserWindow.on(eventName as 'resize', persistWindowState);
			}

			// Drop any queued save when the window goes away. The quit handler and
			// later removal-driven saves own the post-close layout; a debounced
			// callback firing after the window left the registry would just no-op.
			browserWindow.on('closed', () => persistWindowState.cancel());
		}

		// ================================================================
		// Navigation & Window Security Hardening
		// ================================================================
		// Attached before loadURL() runs so no navigation can race the guards.
		const entryUrl = buildEntryUrl(windowId, isMain);
		attachGuestWebviewSecurity(browserWindow, preloadPath);
		attachMainWindowNavigationGuards(browserWindow, {
			isDevelopment,
			devServerUrl,
			rendererProductionUrl,
			entryUrl,
		});
		attachSpellCheckContextMenu(browserWindow);

		browserWindow.on('closed', () => {
			logger.info('Browser window closed', 'Window');
		});

		// ================================================================
		// Renderer Process Crash Detection
		// ================================================================
		// These handlers capture crashes that Sentry in the renderer cannot
		// report (because the renderer process is dead or broken).

		attachWindowCrashHandlers(browserWindow, getIsQuitting);

		return { browserWindow, windowId, isMain };
	};

	/**
	 * Load the renderer URL into a previously created window shell and wire
	 * primary-only post-load hooks (React DevTools in dev, auto-updater or dev
	 * stubs). Idempotent and safe if the window was closed before load.
	 */
	const loadBrowserWindow = (shell: WindowShellHandle): void => {
		const { browserWindow, windowId, isMain } = shell;
		if (browserWindow.isDestroyed() || loadedWindows.has(browserWindow)) return;
		loadedWindows.add(browserWindow);

		const entryUrl = buildEntryUrl(windowId, isMain);
		if (isDevelopment) {
			// Install React DevTools extension in development mode. The extension
			// installs into the shared session, so doing it once for the primary
			// window covers every window.
			if (isMain) {
				import('electron-devtools-installer')
					.then(({ default: installExtension, REACT_DEVELOPER_TOOLS }) => {
						installExtension(REACT_DEVELOPER_TOOLS)
							.then(() => logger.info('React DevTools extension installed', 'Window'))
							.catch((err: Error) =>
								logger.warn(`Failed to install React DevTools: ${err.message}`, 'Window')
							);
					})
					.catch((err: Error) =>
						logger.warn(`Failed to load electron-devtools-installer: ${err.message}`, 'Window')
					);
			}

			browserWindow.loadURL(entryUrl);
			// DevTools can be opened via Command-K menu instead of automatically on startup
			logger.info('Loading development server', 'Window');
		} else {
			browserWindow.loadURL(entryUrl);
			logger.info('Loading production build', 'Window');
			// Open DevTools in production if DEBUG env var is set
			if (process.env.DEBUG === 'true') {
				browserWindow.webContents.openDevTools();
			}
		}

		// Initialize auto-updater (only in production, and only for the primary
		// window - update checks/installs are a single app-wide concern).
		if (isMain) {
			if (!isDevelopment) {
				setImmediate(() => {
					if (browserWindow.isDestroyed() || getIsQuitting?.()) return;
					void import('../auto-updater')
						.then(({ initAutoUpdater }) => {
							if (browserWindow.isDestroyed() || getIsQuitting?.()) return;
							initAutoUpdater(browserWindow, {
								onBeforeQuitAndInstall: () => {
									const confirmQuit = getConfirmQuit?.();
									confirmQuit?.();
								},
								onInstallFailed: () => {
									const resetInstallConfirmation = getResetInstallConfirmation?.();
									resetInstallConfirmation?.();
								},
								getActiveWorkReason: deps.getActiveWorkReason,
							});
							logger.info('Auto-updater initialized', 'Window');
						})
						.catch((err) => {
							logger.error(`Failed to initialize auto-updater: ${err}`, 'Window');
						});
				});
			} else {
				// Register stub handlers in development mode so users get a helpful error
				registerDevAutoUpdaterStubs();
				logger.info(
					'Auto-updater disabled in development mode (stub handlers registered)',
					'Window'
				);
			}
		}
	};

	const createWindowShell = (options?: {
		sessionIds?: string[];
		bounds?: Partial<SharedWindowState>;
	}): WindowShellHandle => {
		const sessionIds = options?.sessionIds ?? [];
		// Restore from the saved multi-window primary bounds when restoring a
		// layout; otherwise fall back to the legacy single-window store.
		const bounds = options?.bounds ?? windowStateStore.store;
		// Adopt the saved window id (multi-window restore) so ids stay STABLE
		// across restart and id-keyed state (e.g. a custom window name) reconnects;
		// mint a fresh one for a first-ever launch with no saved layout.
		const windowId = options?.bounds?.id ?? generateUUID();
		const shell = createBrowserWindowShell({
			windowId,
			sessionIds,
			bounds,
			isMain: true,
		});

		if (windowRegistry) {
			windowRegistry.create({
				windowId,
				browserWindow: shell.browserWindow,
				sessionIds,
				isMain: true,
				name: options?.bounds?.name,
				// Restore the saved per-window panel-collapse state (undefined on a
				// fresh launch -> registry defaults to expanded).
				leftPanelCollapsed: options?.bounds?.leftPanelCollapsed,
				rightPanelCollapsed: options?.bounds?.rightPanelCollapsed,
			});
			// Keep the registry consistent if the primary closes. On macOS the
			// app stays alive after all windows close and a later `activate`
			// rebuilds a fresh primary, so the stale entry must not linger.
			shell.browserWindow.on('closed', () => {
				windowRegistry.remove(windowId);
			});
		}

		return shell;
	};

	return {
		focusRestoredWindow: (browserWindow) => {
			if (showInactive || !browserWindow || browserWindow.isDestroyed()) return;
			browserWindow.focus();
		},
		createWindowShell,
		loadWindow: loadBrowserWindow,
		createWindow: (options?: {
			sessionIds?: string[];
			bounds?: Partial<SharedWindowState>;
		}): BrowserWindow => {
			const shell = createWindowShell(options);
			loadBrowserWindow(shell);
			return shell.browserWindow;
		},

		createSecondaryWindow: (
			sessionIds: string[],
			bounds?: Partial<SharedWindowState>
		): BrowserWindow => {
			// Adopt the saved id on restore so ids stay stable across restart and a
			// custom window name (keyed by id) reconnects; mint fresh otherwise.
			const windowId = bounds?.id ?? generateUUID();
			const shell = createBrowserWindowShell({
				windowId,
				sessionIds,
				bounds,
				isMain: false,
			});
			const { browserWindow } = shell;

			windowRegistry?.create({
				windowId,
				browserWindow,
				sessionIds,
				isMain: false,
				name: bounds?.name,
				// Restore the saved per-window panel-collapse state on layout restore.
				leftPanelCollapsed: bounds?.leftPanelCollapsed,
				rightPanelCollapsed: bounds?.rightPanelCollapsed,
			});

			browserWindow.on('closed', () => {
				// Skip registry work while the app is quitting - the registry is
				// discarded with the process, so reclaiming ownership or emitting a
				// change then is pointless.
				if (getIsQuitting?.() || !windowRegistry) return;

				// Reclaim any agents still owned by this window into the primary so
				// none are ever orphaned, THEN drop the closed window. The reclaim
				// moves broadcast `session-moved` to every live renderer (Phase 5),
				// so the primary's tab strip picks the agents up; a brief toast tells
				// the user where they went.
				const reclaimed = windowRegistry.reclaimSessionsToPrimary(windowId);
				windowRegistry.remove(windowId);
				if (reclaimed && reclaimed.movedSessionIds.length > 0) {
					notifySessionsReclaimedToPrimary(windowRegistry, reclaimed.movedSessionIds.length);
				}
			});

			loadBrowserWindow(shell);

			return browserWindow;
		},
	};
}

/**
 * Toast the primary window's renderer that agents from a just-closed secondary
 * window were reclaimed into it. Reuses the existing `remote:notifyToast`
 * pipeline (preload `onRemoteNotifyToast` -> renderer `notifyToast`) rather than
 * a bespoke channel. Advisory only: a missing or destroyed primary renderer is
 * a silent no-op.
 */
function notifySessionsReclaimedToPrimary(registry: WindowRegistry, count: number): void {
	const primary = registry.getPrimary();
	if (!primary || !isWebContentsAvailable(primary.browserWindow)) return;
	const noun = count === 1 ? 'agent' : 'agents';
	primary.browserWindow.webContents.send('remote:notifyToast', {
		title: 'Window closed',
		message: `${count} ${noun} moved to main window`,
		color: 'theme' as const,
	});
}
