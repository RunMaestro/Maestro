/**
 * Window manager for creating and managing BrowserWindows.
 * Handles window state persistence, DevTools, crash detection, and auto-updater initialization.
 *
 * Every window (the primary and any secondary windows) is built by the shared
 * `createBrowserWindow` factory so the navigation guards, webview security
 * hardening, permission handling, crash detection, and off-screen placement
 * guarding are identical for all of them. Registry registration and the
 * auto-updater (primary-only) are wired by the `createWindow` /
 * `createSecondaryWindow` / `createTabWindow` callers around that factory.
 */

import { BrowserWindow, screen } from 'electron';
import type Store from 'electron-store';
import type { SettingsStoreInterface, WindowState } from '../stores/types';
import type { WindowState as SharedWindowState } from '../../shared/window-types';
import { WINDOW_STATE_DEFAULTS } from '../stores/defaults';
import { logger } from '../utils/logger';
import { initAutoUpdater } from '../auto-updater';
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
import {
	resolveTabWindowPlacement,
	resolveVisibleWindowPosition,
	resolveWindowSizeConstraints,
	TAB_WINDOW_DEFAULT_HEIGHT,
	TAB_WINDOW_DEFAULT_WIDTH,
	TAB_WINDOW_MIN_HEIGHT,
	TAB_WINDOW_MIN_WIDTH,
	type MinWindowSize,
} from './window-position';
import { resolveLinuxWindowIconPath } from './app-icon';
import { resolveBundledCliPathSync } from '../maestro-cli-manager';
import { MAESTRO_CLI_PATH_ARG_PREFIX } from '../../shared/maestro-cli';
import { TAB_WINDOW_QUERY_PARAM, type TabWindowTabRef } from '../../shared/tabWindowTypes';
import { expectTerminalHandoff } from '../terminal-handoff';

/** Which renderer a window boots: the primary app, a secondary app, or a tab window. */
type WindowEntryMode = 'main' | 'secondary' | 'tab';

const TAB_WINDOW_MIN_SIZE: MinWindowSize = {
	width: TAB_WINDOW_MIN_WIDTH,
	height: TAB_WINDOW_MIN_HEIGHT,
};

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
}

/** Window manager instance */
export interface WindowManager {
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
	 * Create the tab window for `agentId` holding `tabRefs` (at least one), and
	 * register it as `kind: 'tab'` (Tab Windows). The renderer URL carries
	 * `?tabWindow=<id>`. Throws when no registry is wired, when `tabRefs` is
	 * empty, or when the agent already has a tab window (TW-4): look it up with
	 * `getTabWindowForAgent` and add the tab to it instead.
	 *
	 * With no `bounds` the window opens at about 900x700 beside the agent's owner
	 * window, or centered on the cursor's display when that is another display.
	 * A restore passes the saved `bounds`. `at` (a chip dragged out of its
	 * window) opens it under that screen point instead. `background` shows it
	 * without taking focus.
	 *
	 * Closing the window docks its tabs (TW-9): their refs leave the registry,
	 * which broadcasts `tab-window-changed`, so the owner shows them again. When
	 * the last tab leaves, the window closes itself.
	 */
	createTabWindow: (options: {
		agentId: string;
		tabRefs: TabWindowTabRef[];
		activeTabRef?: TabWindowTabRef | null;
		bounds?: Partial<SharedWindowState>;
		background?: boolean;
		at?: { x: number; y: number };
	}) => BrowserWindow;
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
		windowRegistry,
		getIsQuitting,
	} = deps;
	const maestroCliPath = resolveBundledCliPathSync();
	const preloadAdditionalArguments = maestroCliPath
		? [`${MAESTRO_CLI_PATH_ARG_PREFIX}${maestroCliPath}`]
		: [];

	/**
	 * Builds the renderer URL for a window. Secondary windows get a
	 * `?windowId=<id>` query and tab windows a `?tabWindow=<id>` query so the
	 * renderer can self-identify; the primary loads the bare URL unchanged.
	 */
	const buildEntryUrl = (windowId: string, mode: WindowEntryMode): string => {
		const base = isDevelopment ? devServerUrl : rendererProductionUrl;
		if (mode === 'main') return base;
		const separator = base.includes('?') ? '&' : '?';
		const param = mode === 'tab' ? TAB_WINDOW_QUERY_PARAM : 'windowId';
		return `${base}${separator}${param}=${encodeURIComponent(windowId)}`;
	};

	/**
	 * Shared factory that builds and fully hardens a BrowserWindow. EVERY window
	 * (primary and secondary) goes through here so the security hardening,
	 * navigation guards, permission handling, crash detection, and off-screen
	 * placement guarding are identical. Registry registration and the
	 * auto-updater (primary-only) are wired by the callers below.
	 *
	 * `mode` defaults to `main` / `secondary` from `isMain`. `minSize` replaces
	 * the app window minimum (a tab window is smaller). `background` shows the
	 * window without focusing it.
	 */
	const createBrowserWindow = (options: {
		windowId: string;
		sessionIds: string[];
		bounds?: WindowCreationBounds;
		isMain: boolean;
		mode?: WindowEntryMode;
		minSize?: MinWindowSize;
		background?: boolean;
	}): BrowserWindow => {
		const { windowId, bounds, isMain, minSize, background } = options;
		const mode: WindowEntryMode = options.mode ?? (isMain ? 'main' : 'secondary');

		// Restore saved window state, discarding off-screen coordinates so the
		// window can never spawn invisible (saved while minimized -> -32000 on
		// Windows, or on an unplugged monitor); fall back to a centered window.
		const rawWidth = bounds?.width ?? WINDOW_STATE_DEFAULTS.width;
		const rawHeight = bounds?.height ?? WINDOW_STATE_DEFAULTS.height;
		// Clamp the size and the minimum size to the target display's work area so
		// the window fits (and can be maximized) on small or heavily-scaled
		// screens, where a fixed 1000x600 minimum can exceed the work area and make
		// native maximize silently no-op. See resolveWindowSizeConstraints.
		const { width, height, minWidth, minHeight } = resolveWindowSizeConstraints(
			{
				x: bounds?.x,
				y: bounds?.y,
				width: rawWidth,
				height: rawHeight,
			},
			minSize
		);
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
			...(useNativeTitleBar ? {} : { titleBarStyle: 'hiddenInset' as const }),
			...(autoHideMenuBar ? { autoHideMenuBar: true } : {}),
			...(background ? { show: false } : {}),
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

		// A background window is built hidden and shown without taking focus.
		if (background) browserWindow.showInactive();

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
				browserWindow.getBounds(),
				minSize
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
			entry: mode,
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
					if (!isMaximized && !isFullScreen && !isMinimized) {
						windowStateStore.set('x', savedBounds.x);
						windowStateStore.set('y', savedBounds.y);
						windowStateStore.set('width', savedBounds.width);
						windowStateStore.set('height', savedBounds.height);
					}
					windowStateStore.set('isMaximized', isMaximized);
					windowStateStore.set('isFullScreen', isFullScreen);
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

		// Load the app
		const entryUrl = buildEntryUrl(windowId, mode);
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

		// ================================================================
		// Navigation & Window Security Hardening
		// ================================================================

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
		// Initialize auto-updater (only in production, and only for the primary
		// window - update checks/installs are a single app-wide concern).
		if (isMain) {
			if (!isDevelopment) {
				initAutoUpdater(browserWindow, {
					onBeforeQuitAndInstall: () => {
						const confirmQuit = getConfirmQuit?.();
						confirmQuit?.();
					},
				});
				logger.info('Auto-updater initialized', 'Window');
			} else {
				// Register stub handlers in development mode so users get a helpful error
				registerDevAutoUpdaterStubs();
				logger.info(
					'Auto-updater disabled in development mode (stub handlers registered)',
					'Window'
				);
			}
		}

		return browserWindow;
	};

	return {
		createWindow: (options?: {
			sessionIds?: string[];
			bounds?: Partial<SharedWindowState>;
		}): BrowserWindow => {
			const sessionIds = options?.sessionIds ?? [];
			// Restore from the saved multi-window primary bounds when restoring a
			// layout; otherwise fall back to the legacy single-window store.
			const bounds = options?.bounds ?? windowStateStore.store;
			// Adopt the saved window id (multi-window restore) so ids stay STABLE
			// across restart and id-keyed state (e.g. a custom window name) reconnects;
			// mint a fresh one for a first-ever launch with no saved layout.
			const windowId = options?.bounds?.id ?? generateUUID();
			const browserWindow = createBrowserWindow({
				windowId,
				sessionIds,
				bounds,
				isMain: true,
			});

			if (windowRegistry) {
				windowRegistry.create({
					windowId,
					browserWindow,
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
				browserWindow.on('closed', () => {
					windowRegistry.remove(windowId);
				});
			}

			return browserWindow;
		},

		createSecondaryWindow: (
			sessionIds: string[],
			bounds?: Partial<SharedWindowState>
		): BrowserWindow => {
			// Adopt the saved id on restore so ids stay stable across restart and a
			// custom window name (keyed by id) reconnects; mint fresh otherwise.
			const windowId = bounds?.id ?? generateUUID();
			const browserWindow = createBrowserWindow({
				windowId,
				sessionIds,
				bounds,
				isMain: false,
			});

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

			return browserWindow;
		},

		createTabWindow: ({
			agentId,
			tabRefs,
			activeTabRef,
			bounds,
			background,
			at,
		}): BrowserWindow => {
			if (!windowRegistry) throw new Error('A tab window needs the window registry');
			if (tabRefs.length === 0) throw new Error('A tab window needs at least one tab');
			// Refuse BEFORE building a BrowserWindow, so a second window for the
			// same agent never flashes open (TW-4). The registry checks it again.
			if (windowRegistry.getTabWindowForAgent(agentId)) {
				throw new Error(`Agent ${agentId} already has a tab window`);
			}

			const windowId = bounds?.id ?? generateUUID();
			const browserWindow = createBrowserWindow({
				windowId,
				sessionIds: [],
				bounds: bounds ?? placeNewTabWindow(windowRegistry, agentId, at),
				isMain: false,
				mode: 'tab',
				minSize: TAB_WINDOW_MIN_SIZE,
				background,
			});

			windowRegistry.create({
				windowId,
				browserWindow,
				kind: 'tab',
				agentId,
				tabRefs,
				activeTabRef,
			});

			// Docking takes every tab out of the registry entry, one change each.
			// `closing` stops the auto close below from closing a window that is
			// already on its way out.
			let closing = false;
			const dockAllTabs = () => {
				const entry = windowRegistry.get(windowId);
				for (const ref of [...(entry?.tabRefs ?? [])]) {
					// A terminal's scrollback comes from this window's unload (D5).
					if (windowRegistry.removeTabFromTabWindow(windowId, ref)) {
						expectTerminalHandoff(agentId, ref);
					}
				}
			};

			// The last tab left (docked or closed): close the window.
			const unsubscribe = windowRegistry.onChange((change) => {
				if (closing || change.type !== 'tab-window-changed' || change.windowId !== windowId) {
					return;
				}
				if ((windowRegistry.get(windowId)?.tabRefs?.length ?? 0) > 0) return;
				if (!browserWindow.isDestroyed()) browserWindow.close();
			});

			// Closing a tab window docks its tabs (TW-9), never closes them. While
			// the app quits, keep them in the entry so the final window-state
			// snapshot saves them and the restart brings them back (TW-10).
			browserWindow.on('close', () => {
				closing = true;
				if (!getIsQuitting?.()) dockAllTabs();
			});
			browserWindow.on('closed', () => {
				closing = true;
				unsubscribe();
				if (getIsQuitting?.()) return;
				// `destroy()` skips 'close', so dock here as well (a no-op after it).
				dockAllTabs();
				windowRegistry.remove(windowId);
			});

			return browserWindow;
		},
	};
}

/**
 * Bounds for a new tab window: the default size, beside the agent's owner
 * window (the primary when no window owns it), or centered on the cursor's
 * display when that is another display. Under `dropPoint` when a chip was
 * dragged out to it.
 */
function placeNewTabWindow(
	registry: WindowRegistry,
	agentId: string,
	dropPoint?: { x: number; y: number }
): WindowCreationBounds {
	const owner = registry.getOwnerWindowForAgent(agentId);
	const ownerBounds =
		owner && !owner.browserWindow.isDestroyed() ? owner.browserWindow.getBounds() : undefined;
	return resolveTabWindowPlacement({
		ownerBounds,
		cursor: screen.getCursorScreenPoint(),
		dropPoint,
		width: TAB_WINDOW_DEFAULT_WIDTH,
		height: TAB_WINDOW_DEFAULT_HEIGHT,
	});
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
