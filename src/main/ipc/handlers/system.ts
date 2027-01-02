/**
 * System IPC Handlers
 *
 * This module handles IPC calls for system-level operations:
 * - Dialog: folder selection
 * - Fonts: system font detection
 * - Shells: available shell detection, open external URLs
 * - Tunnel: Cloudflare tunnel management
 * - DevTools: developer tools control
 * - Updates: update checking
 * - Logger: logging operations
 * - Sync: iCloud/custom sync path management
 *
 * Extracted from main/index.ts to improve code organization.
 */

import { ipcMain, dialog, shell, clipboard, nativeImage, BrowserWindow, App } from 'electron';
import * as path from 'path';
import * as fsSync from 'fs';
import Store from 'electron-store';
import { execFileNoThrow } from '../../utils/execFile';
import { peekShellPath } from '../../runtime/getShellPath';
import { fallbackFontResult, type FontDetectionResult } from '../../../shared/fontDetection';
import { logger } from '../../utils/logger';
import { readLogSource } from '../../log-sources';
import { clearSystemLogs } from '../../system-logs';
import type { LogSourceReadOptions } from '../../../shared/logSources';
import { detectShells } from '../../utils/shellDetector';
import { isCloudflaredInstalled } from '../../utils/cliDetection';
import { checkForUpdates, listRollbackTargets } from '../../update-checker';
import { sendCheckin } from '../../checkin';
import { setAllowPrerelease } from '../../auto-updater';
import { getLiveModeController } from '../../web-server/live-mode';
import type { StableLinkAction } from '../../../shared/stableLink';
import { powerManager } from '../../power-manager';
import { setMenuShortcutKeys } from '../../app-menu';
import { MaestroSettings, SessionsData } from './persistence';
import { captureException } from '../../utils/sentry';
import { createSafeSend } from '../../utils/safe-send';
import type { BootstrapSettings } from '../../stores/types';
import {
	INSTALL_DIR_SYNC_PATH_ERROR,
	isInsideInstallDir,
	PARKED_TRANSCRIPTS_DIR,
} from '../../../shared/syncPath';
import { isMacOS } from '../../../shared/platformDetection';
import { openLocalPath } from '../../utils/open-local-path';
import { getAppDiagnostics } from '../../utils/app-diagnostics';
import { getAppStartedAt } from '../../utils/app-uptime';
import { evaluateHostDeletePathSafety } from './ompWorkbench';
import * as os from 'os';

/** Answered while startup has not registered the Live mode controller yet. */
const LIVE_MODE_NOT_READY = 'Live mode is not available yet. Try again in a moment.';

/**
 * Dependencies required for system handlers
 */
export interface SystemHandlerDependencies {
	getMainWindow: () => BrowserWindow | null;
	app: App;
	settingsStore: Store<MaestroSettings>;
	sessionsStore?: Store<SessionsData>;
	bootstrapStore?: Store<BootstrapSettings>;
}

/**
 * The directory an update replaces: the folder holding the executable, or on
 * macOS the `.app` bundle around it (the updater swaps the whole bundle).
 */
function getInstallDir(app: App): string {
	const exeDir = path.dirname(app.getPath('exe'));
	if (isMacOS()) {
		const bundle = /^(.*?\.app)(?:\/|$)/.exec(exeDir);
		if (bundle) return bundle[1];
	}
	return exeDir;
}

/**
 * Decode a data URL into a NativeImage for the clipboard.
 *
 * `nativeImage.createFromDataURL()` trusts the DECLARED media type and accepts
 * only `image/png` and `image/jpeg`, so a JPEG announced as `image/jpg` decodes
 * to an empty image and the copy silently degrades to pasting the data URL as
 * text. Every producer here should emit a canonical type (see
 * `getImageMimeType`), but the clipboard follows the BYTES rather than the
 * label: on an empty decode the base64 payload is handed to
 * `createFromBuffer`, which sniffs the PNG/JPEG magic itself.
 *
 * Formats Chromium's image decoder does not expose to nativeImage (webp, gif)
 * still come back empty - the renderer rasterizes those to PNG before it gets
 * here.
 */
function decodeClipboardImage(dataUrl: string): Electron.NativeImage {
	const direct = nativeImage.createFromDataURL(dataUrl);
	if (!direct.isEmpty()) return direct;

	const comma = dataUrl.indexOf(',');
	if (comma < 0 || !/^data:[^,]*;base64$/i.test(dataUrl.slice(0, comma))) {
		return direct;
	}
	return nativeImage.createFromBuffer(Buffer.from(dataUrl.slice(comma + 1), 'base64'));
}

/**
 * Register all system-related IPC handlers.
 */
export function registerSystemHandlers(deps: SystemHandlerDependencies): void {
	const { getMainWindow, app, settingsStore, sessionsStore } = deps;
	const broadcastToAllWindows = createSafeSend(() => BrowserWindow.getAllWindows?.() ?? []);

	// ============ Dialog Handlers ============

	// Folder selection dialog
	// Wrapped in try-catch to ensure a reply is always sent, even if the window
	// is closed while the dialog is open or other unexpected errors occur.
	// Fixes MAESTRO-58: "reply was never sent"
	ipcMain.handle('dialog:selectFolder', async () => {
		try {
			const mainWindow = getMainWindow();
			if (!mainWindow || mainWindow.isDestroyed()) return null;

			const result = await dialog.showOpenDialog(mainWindow, {
				properties: ['openDirectory', 'createDirectory'],
				title: 'Select Working Directory',
			});

			if (result.canceled || result.filePaths.length === 0) {
				return null;
			}

			return result.filePaths[0];
		} catch (error) {
			void captureException(error);
			// Log the error but return null to ensure IPC reply is sent
			logger.error('dialog:selectFolder failed', 'Dialog', { error });
			return null;
		}
	});

	// File selection stays separate from folder selection: some native dialogs
	// cannot select both files and directories in one picker.
	let lastFileDirectory: string | undefined;
	ipcMain.handle(
		'dialog:selectFile',
		async (
			_event,
			options: {
				filters?: Array<{ name: string; extensions: string[] }>;
				title?: string;
			} = {}
		) => {
			const mainWindow = getMainWindow();
			if (!mainWindow || mainWindow.isDestroyed()) return null;
			const result = await dialog.showOpenDialog(mainWindow, {
				properties: ['openFile'],
				defaultPath:
					lastFileDirectory && fsSync.existsSync(lastFileDirectory) ? lastFileDirectory : undefined,
				filters: options.filters,
				title: options.title ?? 'Select File',
			});
			const selected = result.canceled ? null : (result.filePaths[0] ?? null);
			if (selected && fsSync.existsSync(selected) && fsSync.lstatSync(selected).isFile()) {
				lastFileDirectory = path.dirname(selected);
			}
			return selected;
		}
	);

	// File save dialog
	ipcMain.handle(
		'dialog:saveFile',
		async (
			_event,
			options: {
				defaultPath?: string;
				filters?: Array<{ name: string; extensions: string[] }>;
				title?: string;
			}
		) => {
			const mainWindow = getMainWindow();
			if (!mainWindow) return null;

			const result = await dialog.showSaveDialog(mainWindow, {
				defaultPath: options.defaultPath,
				filters: options.filters,
				title: options.title ?? 'Save File',
			});

			if (result.canceled || !result.filePath) {
				return null;
			}

			return result.filePath;
		}
	);

	// ============ Font Detection Handlers ============

	// Font detection
	ipcMain.handle('fonts:detect', async (): Promise<FontDetectionResult> => {
		// fc-list is fontconfig, which ships with essentially no macOS or Windows
		// install - it is present on a dev Mac only because Homebrew pulled it in
		// as a dependency. It was also being executed with the GUI process PATH,
		// which does not include /opt/homebrew/bin, so even a machine that HAS it
		// failed once the app was packaged. Both failures returned the hard-coded
		// list silently, and the picker then annotated genuinely-installed fonts
		// "(Not Found)".
		//
		// The renderer now tries Chromium's Local Font Access API first (native,
		// cross-platform, no external binary) and only falls back to here. This
		// handler keeps fc-list for Linux, where fontconfig IS the system font
		// database, and now runs it with the login-shell PATH.
		try {
			const shellPath = peekShellPath();
			const env = shellPath ? { ...process.env, PATH: shellPath } : undefined;
			const result = await execFileNoThrow('fc-list', [':', 'family'], undefined, { env });

			if (result.exitCode === 0 && result.stdout) {
				// fc-list prints comma-separated aliases per family ("DejaVu Sans,
				// DejaVu Sans Book"). Splitting on the comma recovers each real name;
				// the previous parse kept the whole line, so a family with aliases
				// never matched a picker entry by name.
				const fonts = new Set<string>();
				for (const line of result.stdout.split('\n')) {
					for (const alias of line.split(',')) {
						const name = alias.trim();
						if (name) fonts.add(name);
					}
				}
				if (fonts.size > 0) {
					return { fonts: [...fonts], source: 'fc-list', reliable: true };
				}
			}

			logger.info('Font detection: fc-list unavailable, availability unknown', 'Fonts', {
				exitCode: result.exitCode,
				hadShellPath: Boolean(shellPath),
			});
			return fallbackFontResult('fontconfig (fc-list) is not installed on this system');
		} catch (error) {
			// Not reported to Sentry: on macOS and Windows a missing fc-list is the
			// EXPECTED path, not an anomaly, and the renderer has already tried the
			// native API by the time it asks us.
			logger.info('Font detection: fc-list threw, availability unknown', 'Fonts', {
				reason: error instanceof Error ? error.message : String(error),
			});
			return fallbackFontResult('the system font list could not be read');
		}
	});

	// ============ Shell Detection Handlers ============

	// Shell detection
	ipcMain.handle('shells:detect', async () => {
		try {
			logger.info('Detecting available shells', 'ShellDetector');
			const shells = await detectShells();
			logger.info(
				`Detected ${shells.filter((s) => s.available).length} available shells`,
				'ShellDetector',
				{
					shells: shells.filter((s) => s.available).map((s) => s.id),
				}
			);
			return shells;
		} catch (error) {
			void captureException(error);
			logger.error('Shell detection error', 'ShellDetector', error);
			// Return default shell list with all marked as unavailable
			return [
				{ id: 'zsh', name: 'Zsh', available: false },
				{ id: 'bash', name: 'Bash', available: false },
				{ id: 'sh', name: 'Bourne Shell (sh)', available: false },
				{ id: 'fish', name: 'Fish', available: false },
				{ id: 'tcsh', name: 'Tcsh', available: false },
			];
		}
	});

	// Shell operations - open external URLs
	//
	// `clickup:` lets a ClickUp task link open the native desktop app instead of a browser tab. ClickUp
	// registers the scheme (CFBundleURLSchemes) but declares no associated-domains, so macOS universal links
	// never redirect app.clickup.com on their own - the scheme is the only route to the app, and this
	// allowlist was the one thing standing in the way.
	//
	// Safe on the same grounds that already admit `mailto:`: the OS hands the URL to whichever app claims the
	// scheme, with no code execution here, and unlike `file:` (handled above) it cannot reach the filesystem.
	// The vectors this list exists to stop, `javascript:` and `data:`, remain blocked.
	const ALLOWED_PROTOCOLS = ['http:', 'https:', 'mailto:', 'clickup:'];
	ipcMain.handle('shell:openExternal', async (_event, url: string) => {
		// Validate URL before opening - Fixes MAESTRO-1S
		if (!url || typeof url !== 'string') {
			throw new Error('Invalid URL: URL must be a non-empty string');
		}
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			// Detect absolute file paths and redirect to openPath - Fixes MAESTRO-FN/FA/F4.
			// An app, script or installer is revealed instead (openLocalPath).
			if (path.isAbsolute(url)) {
				if (fsSync.existsSync(url)) {
					const errorMessage = await openLocalPath(url);
					if (errorMessage) {
						throw new Error(errorMessage);
					}
					return;
				}
				throw new Error(`Path does not exist: ${url}`);
			}
			// Relative paths (LICENSE, ./README.md, vscode/**) are not actionable - log and return
			logger.warn(`Ignored non-URL string passed to openExternal: "${url}"`, 'Shell');
			return;
		}
		// Redirect file:// URLs to shell.openPath instead of rejecting - Fixes MAESTRO-9M.
		// An app, script or installer is revealed instead (openLocalPath).
		if (parsed.protocol === 'file:') {
			const filePath = decodeURIComponent(parsed.pathname);
			if (!fsSync.existsSync(filePath)) {
				throw new Error(`Path does not exist: ${filePath}`);
			}
			const errorMessage = await openLocalPath(filePath);
			if (errorMessage) {
				throw new Error(errorMessage);
			}
			return;
		}
		if (!ALLOWED_PROTOCOLS.includes(parsed.protocol)) {
			throw new Error(`Protocol not allowed: ${parsed.protocol}`);
		}
		try {
			await shell.openExternal(url);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (message.includes('Launch Services') || message.includes('No application')) {
				// Fixes MAESTRO-3Q: macOS has no handler for this URL scheme/file type.
				logger.warn(`No application found to open "${url}"`, 'Shell', { error: message });
				return;
			}
			throw err;
		}
	});

	// Shell operations - move item to system trash
	ipcMain.handle('shell:trashItem', async (_event, itemPath: string) => {
		if (!itemPath || typeof itemPath !== 'string') {
			throw new Error('Invalid path: path must be a non-empty string');
		}
		// Resolve to absolute path and verify it exists
		const absolutePath = path.resolve(itemPath);
		// OMP Workbench safety guard: enforce full host verdict (protected roots,
		// shared agent directories, non-worktree agent roots, and nested git repos)
		// even if a caller bypasses DeleteAgentConfirmModal.
		const verdict = evaluateHostDeletePathSafety(settingsStore, sessionsStore, {
			targetPath: absolutePath,
			inferFromSessions: true,
		});
		if (!verdict.allowed) {
			throw new Error(verdict.reason ?? `Refused to trash protected path: ${absolutePath}`);
		}
		// Path missing → user's intent (delete) is already satisfied; no-op gracefully
		// rather than rejecting the IPC promise, which surfaces as an unhandled
		// rejection in the renderer. Fixes MAESTRO-JD/JC.
		if (!fsSync.existsSync(absolutePath)) {
			logger.warn(`shell:trashItem - path does not exist: ${absolutePath}`, 'Shell');
			return;
		}
		try {
			await shell.trashItem(absolutePath);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// User or system cancelled the trash operation - not a real error
			// Fixes MAESTRO-A4
			if (
				message.includes('aborted') ||
				message.includes('cancelled') ||
				message.includes('canceled')
			) {
				logger.debug(`Trash operation cancelled for ${absolutePath}`, 'Shell');
				return;
			}
			throw error;
		}
	});

	// Shell operations - reveal item in system file manager (Finder on macOS, Explorer on Windows)
	ipcMain.handle('shell:showItemInFolder', async (_event, itemPath: string) => {
		if (!itemPath || typeof itemPath !== 'string') {
			throw new Error('Invalid path: path must be a non-empty string');
		}
		// Resolve to absolute path and verify it exists
		const absolutePath = path.resolve(itemPath);
		// Stale path → log + return rather than rejecting the IPC, which produces
		// noisy unhandled rejections from fire-and-forget callers in the renderer.
		// Mirrors the shell:openPath fix (MAESTRO-B3). Fixes MAESTRO-K1/HN/HS.
		if (!fsSync.existsSync(absolutePath)) {
			logger.warn(`shell:showItemInFolder - path does not exist: ${absolutePath}`, 'Shell');
			return;
		}
		shell.showItemInFolder(absolutePath);
	});

	// Shell operations - open file/folder in default application. An app,
	// script or installer is revealed in the file manager instead (openLocalPath).
	ipcMain.handle('shell:openPath', async (_event, itemPath: string) => {
		if (!itemPath || typeof itemPath !== 'string') {
			throw new Error('Invalid path: path must be a non-empty string');
		}
		const absolutePath = path.resolve(itemPath);
		if (!fsSync.existsSync(absolutePath)) {
			// Path doesn't exist - log and return gracefully since many callers
			// fire-and-forget without catching. Fixes MAESTRO-B3
			logger.warn(`shell:openPath - path does not exist: ${absolutePath}`, 'Shell');
			return;
		}
		const errorMessage = await openLocalPath(absolutePath);
		if (errorMessage) {
			logger.warn(`shell:openPath failed for ${absolutePath}: ${errorMessage}`, 'Shell');
		}
	});

	// When the app started (ms), for the uptime the About modal and palette show.
	ipcMain.handle('app:getStartedAt', () => getAppStartedAt());

	// This computer's hostname, stamped on every message sent from it.
	ipcMain.handle('app:getHostName', () => os.hostname());

	// Clipboard operations - copy text/image to system clipboard via Electron native API
	ipcMain.handle('clipboard:writeText', async (_event, text: string) => {
		if (typeof text !== 'string') {
			throw new Error('Invalid clipboard text: must be a string');
		}
		clipboard.writeText(text);
	});

	ipcMain.handle('clipboard:writeImage', async (_event, dataUrl: string) => {
		if (!dataUrl || typeof dataUrl !== 'string') {
			throw new Error('Invalid data URL: must be a non-empty string');
		}
		const img = decodeClipboardImage(dataUrl);
		if (img.isEmpty()) {
			throw new Error('Failed to create image from data URL');
		}
		clipboard.writeImage(img);
	});

	// Read image from system clipboard. Returns a PNG data URL, or null when
	// the clipboard does not currently hold an image.
	ipcMain.handle('clipboard:readImage', async (): Promise<string | null> => {
		const img = clipboard.readImage();
		if (img.isEmpty()) return null;
		return img.toDataURL();
	});

	// ============ Page Capture ============

	// Screenshot the calling window exactly as it is painted, as a PNG data URL.
	// `rect` (CSS pixels, viewport-relative) narrows the shot to one region;
	// omit it for the whole page. Captures from the SENDER rather than the main
	// window so a graph opened in a second window shoots itself, not window one.
	ipcMain.handle(
		'window:capturePage',
		async (
			event,
			rect?: { x: number; y: number; width: number; height: number }
		): Promise<string | null> => {
			const contents = event.sender;
			if (!contents || contents.isDestroyed()) return null;

			// getBoundingClientRect() hands back floats; Chromium wants whole
			// DIPs and answers an out-of-range rect with an empty image, so the
			// region is rounded and clamped before it goes over.
			let area: Electron.Rectangle | undefined;
			if (rect) {
				const x = Math.max(0, Math.floor(rect.x));
				const y = Math.max(0, Math.floor(rect.y));
				area = {
					x,
					y,
					width: Math.floor(rect.x + rect.width) - x,
					height: Math.floor(rect.y + rect.height) - y,
				};
				if (area.width <= 0 || area.height <= 0) return null;
			}

			const image = area ? await contents.capturePage(area) : await contents.capturePage();
			if (image.isEmpty()) return null;
			return image.toDataURL();
		}
	);

	// ============ Tunnel Handlers (Cloudflare) ============

	ipcMain.handle('tunnel:isCloudflaredInstalled', async () => {
		return await isCloudflaredInstalled();
	});

	// Remote Control start/stop/status go through the Live mode controller, the
	// same object `maestro-cli live tunnel` reaches, so the panel and the CLI
	// share one implementation and one switch queue.
	ipcMain.handle('tunnel:start', async () => {
		const liveMode = getLiveModeController();
		if (!liveMode) return { success: false, error: LIVE_MODE_NOT_READY };
		const { success, url, error } = await liveMode.startRemoteControl();
		return { success, ...(url ? { url } : {}), ...(error ? { error } : {}) };
	});

	ipcMain.handle('tunnel:stop', async () => {
		const liveMode = getLiveModeController();
		if (!liveMode) return { success: false, error: LIVE_MODE_NOT_READY };
		const { success, error } = await liveMode.stopRemoteControl();
		return { success, ...(error ? { error } : {}) };
	});

	ipcMain.handle('tunnel:getStatus', async () => {
		const status = getLiveModeController()?.getStatus();
		return {
			isRunning: status?.remoteControl ?? false,
			url: status?.remoteControlUrl ?? null,
			error: status?.remoteControlError ?? null,
		};
	});

	// The user's own Cloudflare tunnel (fixed Remote Control address), through
	// the same controller `maestro-cli live tunnel-config` reaches. The read never
	// returns the token.
	ipcMain.handle(
		'tunnel:getNamedTunnel',
		async () => getLiveModeController()?.getNamedTunnel() ?? null
	);

	ipcMain.handle(
		'tunnel:setNamedTunnel',
		async (_event, input: { hostname: string; tunnel: string } | null) => {
			const liveMode = getLiveModeController();
			if (!liveMode) return { success: false, error: LIVE_MODE_NOT_READY, namedTunnel: null };
			return liveMode.setNamedTunnel(input);
		}
	);

	// The stable link through runmaestro.ai, through the same controller
	// `maestro-cli live stable-link` reaches. The read never returns the write key.
	ipcMain.handle(
		'tunnel:getStableLink',
		async () => getLiveModeController()?.getStableLink() ?? null
	);

	ipcMain.handle('tunnel:setStableLink', async (_event, action: StableLinkAction) => {
		const liveMode = getLiveModeController();
		if (!liveMode) return { success: false, error: LIVE_MODE_NOT_READY, stableLink: null };
		return liveMode.setStableLink(action);
	});

	// ============ App Handlers ============

	// Version, build commit, OS and architecture (About Maestro's version plate)
	ipcMain.handle('app:getDiagnostics', async () => getAppDiagnostics());

	// ============ DevTools Handlers ============

	ipcMain.handle('devtools:open', async () => {
		const mainWindow = getMainWindow();
		if (mainWindow && !mainWindow.isDestroyed()) {
			mainWindow.webContents.openDevTools();
		}
	});

	ipcMain.handle('devtools:close', async () => {
		const mainWindow = getMainWindow();
		if (mainWindow && !mainWindow.isDestroyed()) {
			mainWindow.webContents.closeDevTools();
		}
	});

	ipcMain.handle('devtools:toggle', async () => {
		const mainWindow = getMainWindow();
		if (mainWindow && !mainWindow.isDestroyed()) {
			if (mainWindow.webContents.isDevToolsOpened()) {
				mainWindow.webContents.closeDevTools();
			} else {
				mainWindow.webContents.openDevTools();
			}
		}
	});

	// ============ Application Menu Handlers ============

	// The renderer owns the shortcut map (bundled defaults merged with the
	// user's remaps), so it pushes the merged bindings here on mount and on
	// every change. The menu is rebuilt so the accelerators it displays match
	// what is actually bound. Display only - see src/main/app-menu.ts.
	ipcMain.on('menu:setShortcutKeys', (_event, keys: Record<string, string[]>) => {
		setMenuShortcutKeys(keys);
	});

	// ============ Update Check Handler ============

	ipcMain.handle('updates:check', async (_event, includePrerelease: boolean = false) => {
		const currentVersion = app.getVersion();
		return checkForUpdates(currentVersion, includePrerelease);
	});

	// Earlier releases the user can roll back to (Check for Updates -> Roll Back).
	ipcMain.handle(
		'updates:listRollbackTargets',
		async (_event, includePrerelease: boolean = false) =>
			listRollbackTargets(app.getVersion(), includePrerelease)
	);

	// Anonymous DAU/MAU check-in ping. Fired by the renderer alongside the update
	// check, gated by the same "check for updates" preference. Fire-and-forget:
	// we kick it off and return immediately so it never blocks the update check,
	// and sendCheckin swallows all failures internally.
	ipcMain.handle('updates:checkin', async () => {
		// Resolve the active theme id best-effort so we can measure theme
		// popularity. The store is seeded with the default ('dracula'), so this
		// returns a value for every user. Never let it block or throw the ping.
		let theme: string | undefined;
		try {
			const value = settingsStore.get('activeThemeId' as keyof MaestroSettings);
			if (typeof value === 'string') theme = value;
		} catch {
			theme = undefined;
		}
		void sendCheckin(app, theme);
	});

	// Set whether to allow prerelease updates (for electron-updater)
	ipcMain.handle('updates:setAllowPrerelease', async (_event, allow: boolean) => {
		setAllowPrerelease(allow);
	});

	// ============ Logger Handlers ============

	const dispatchRendererLog = (
		level: string,
		message: string,
		context?: string,
		data?: unknown
	): void => {
		const logLevel = level as 'debug' | 'info' | 'warn' | 'error' | 'toast' | 'autorun';
		switch (logLevel) {
			case 'debug':
				logger.debug(message, context, data);
				break;
			case 'info':
				logger.info(message, context, data);
				break;
			case 'warn':
				logger.warn(message, context, data);
				break;
			case 'error':
				logger.error(message, context, data);
				break;
			case 'toast':
				logger.toast(message, context, data);
				break;
			case 'autorun':
				logger.autorun(message, context, data);
				break;
			default:
				// Log unknown levels as info to prevent silent failures
				logger.info(`[${level}] ${message}`, context, data);
				break;
		}
	};

	// Desktop renderers use fire-and-forget `ipcRenderer.send('logger:log', ...)` to avoid
	// IPC reply allocation overhead. Keep `ipcMain.handle('logger:log', ...)` for web-desktop
	// bridge invokes and existing tests.
	ipcMain.on(
		'logger:log',
		(_event, level: string, message: string, context?: string, data?: unknown) => {
			dispatchRendererLog(level, message, context, data);
		}
	);

	ipcMain.handle(
		'logger:log',
		async (_event, level: string, message: string, context?: string, data?: unknown) => {
			dispatchRendererLog(level, message, context, data);
		}
	);

	ipcMain.handle(
		'logger:getLogs',
		async (_event, filter?: { level?: string; context?: string; limit?: number }) => {
			const typedFilter = filter
				? {
						level: filter.level as
							| 'debug'
							| 'info'
							| 'warn'
							| 'error'
							| 'toast'
							| 'autorun'
							| undefined,
						context: filter.context,
						limit: filter.limit,
					}
				: undefined;
			return logger.getLogs(typedFilter);
		}
	);

	ipcMain.handle('logger:clearLogs', async () => {
		clearSystemLogs();
	});

	ipcMain.handle('logger:setLogLevel', async (_event, level: string) => {
		const logLevel = level as 'debug' | 'info' | 'warn' | 'error';
		logger.setLogLevel(logLevel);
		settingsStore.set('logLevel', logLevel);
		broadcastToAllWindows('logger:levelChanged', logLevel);
	});

	ipcMain.handle('logger:getLogLevel', async () => {
		return logger.getLogLevel();
	});

	ipcMain.handle('logger:setMaxLogBuffer', async (_event, max: number) => {
		logger.setMaxLogBuffer(max);
		settingsStore.set('maxLogBuffer', max);
	});

	ipcMain.handle('logger:getMaxLogBuffer', async () => {
		return logger.getMaxLogBuffer();
	});

	// A file-backed source of the System Log Viewer (the model server's log),
	// named by id: main alone maps the id to its file.
	ipcMain.handle(
		'logger:readLogSource',
		async (_event, source: unknown, options?: LogSourceReadOptions) =>
			readLogSource(source, options)
	);

	// Get the path to the debug log file (useful for Windows debugging)
	ipcMain.handle('logger:getLogFilePath', async () => {
		return logger.getLogFilePath();
	});

	// Check if file logging is enabled
	ipcMain.handle('logger:isFileLoggingEnabled', async () => {
		return logger.isFileLoggingEnabled();
	});

	// Enable file logging (automatically enabled on Windows)
	ipcMain.handle('logger:enableFileLogging', async () => {
		logger.enableFileLogging();
	});

	// ============ Sync (Custom Storage Location) Handlers ============

	// List of settings files that should be migrated
	const SETTINGS_FILES = [
		'maestro-settings.json',
		'maestro-sessions.json',
		'maestro-groups.json',
		'maestro-agent-configs.json',
		'maestro-claude-session-origins.json',
	];

	// Get the default storage path
	ipcMain.handle('sync:getDefaultPath', async () => {
		return app.getPath('userData');
	});

	// Get current sync settings
	ipcMain.handle('sync:getSettings', async () => {
		if (!deps.bootstrapStore) {
			return { customSyncPath: undefined };
		}
		return {
			customSyncPath: deps.bootstrapStore.get('customSyncPath') || undefined,
		};
	});

	// Get current storage location (either custom or default)
	ipcMain.handle('sync:getCurrentStoragePath', async () => {
		if (!deps.bootstrapStore) {
			return app.getPath('userData');
		}
		const customPath = deps.bootstrapStore.get('customSyncPath');
		return customPath || app.getPath('userData');
	});

	// Select custom sync folder via dialog
	ipcMain.handle('sync:selectSyncFolder', async () => {
		const mainWindow = getMainWindow();
		if (!mainWindow) return null;

		const result = await dialog.showOpenDialog(mainWindow, {
			properties: ['openDirectory', 'createDirectory'],
			title: 'Select Settings Folder',
			message:
				'Choose a folder for Maestro settings. Use a synced folder (iCloud Drive, Dropbox, OneDrive) to share settings across devices.',
		});

		if (result.canceled || result.filePaths.length === 0) {
			return null;
		}

		return result.filePaths[0];
	});

	// Set custom sync path and migrate settings
	ipcMain.handle('sync:setCustomPath', async (_event, newPath: string | null) => {
		if (!deps.bootstrapStore) {
			return { success: false, error: 'Bootstrap store not available' };
		}

		if (newPath && isInsideInstallDir(newPath, getInstallDir(app))) {
			logger.warn(`Rejected Storage Location inside the install directory: ${newPath}`, 'Sync');
			return { success: false, error: INSTALL_DIR_SYNC_PATH_ERROR };
		}

		const defaultPath = app.getPath('userData');
		const currentCustomPath = deps.bootstrapStore.get('customSyncPath');
		const currentPath = currentCustomPath || defaultPath;
		const targetPath = newPath || defaultPath;

		// Don't do anything if paths are the same
		if (currentPath === targetPath) {
			return { success: true, migrated: 0 };
		}

		// Ensure target directory exists
		if (!fsSync.existsSync(targetPath)) {
			try {
				fsSync.mkdirSync(targetPath, { recursive: true });
			} catch {
				return { success: false, error: `Cannot create directory: ${targetPath}` };
			}
		}

		// Parked transcripts go first, and the move stops when they cannot: a sessions file that
		// names files its new folder does not hold would show those tabs as unreadable.
		const parkedSource = path.join(currentPath, PARKED_TRANSCRIPTS_DIR);
		if (fsSync.existsSync(parkedSource)) {
			try {
				fsSync.cpSync(parkedSource, path.join(targetPath, PARKED_TRANSCRIPTS_DIR), {
					recursive: true,
				});
			} catch (error) {
				logger.error('Failed to copy parked transcripts', 'Sync', error);
				return {
					success: false,
					error: `Failed to copy stored transcripts: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
		}

		// Migrate settings files
		let migratedCount = 0;
		const errors: string[] = [];

		for (const file of SETTINGS_FILES) {
			const sourcePath = path.join(currentPath, file);
			const destPath = path.join(targetPath, file);

			try {
				if (fsSync.existsSync(sourcePath)) {
					// Check if destination already exists
					if (fsSync.existsSync(destPath)) {
						// Read both files to compare
						const sourceContent = fsSync.readFileSync(sourcePath, 'utf-8');
						const destContent = fsSync.readFileSync(destPath, 'utf-8');

						if (sourceContent !== destContent) {
							// Backup existing destination file
							const backupPath = destPath + '.backup.' + Date.now();
							fsSync.copyFileSync(destPath, backupPath);
							logger.info(`Backed up existing ${file} to ${backupPath}`, 'Sync');
						}
					}

					// Copy file to new location
					fsSync.copyFileSync(sourcePath, destPath);
					migratedCount++;
					logger.info(`Migrated ${file} to ${targetPath}`, 'Sync');
				}
			} catch (error) {
				const errMsg = error instanceof Error ? error.message : String(error);
				errors.push(`Failed to migrate ${file}: ${errMsg}`);
				logger.error(`Failed to migrate ${file}`, 'Sync', error);
			}
		}

		// Update bootstrap store
		if (newPath) {
			deps.bootstrapStore.set('customSyncPath', newPath);
		} else {
			deps.bootstrapStore.delete('customSyncPath' as keyof BootstrapSettings);
		}

		// Clear the old iCloudSyncEnabled flag if it exists (legacy cleanup)
		if (deps.bootstrapStore.get('iCloudSyncEnabled')) {
			deps.bootstrapStore.delete('iCloudSyncEnabled' as keyof BootstrapSettings);
		}

		logger.info(
			`Storage location changed to ${targetPath}, migrated ${migratedCount} files`,
			'Sync'
		);

		return {
			success: errors.length === 0,
			migrated: migratedCount,
			errors: errors.length > 0 ? errors : undefined,
			requiresRestart: true,
		};
	});

	// ============ Power Management Handlers ============

	// Load saved preference and enable power manager if it was enabled
	const savedPreventSleep = settingsStore.get('preventSleepEnabled' as keyof MaestroSettings);
	if (savedPreventSleep === true) {
		powerManager.setEnabled(true);
		logger.info('Sleep prevention restored from settings', 'PowerManager');
	}

	const savedKeepDisplayAwake = settingsStore.get(
		'preventDisplaySleepEnabled' as keyof MaestroSettings
	);
	if (savedKeepDisplayAwake === true) {
		powerManager.setKeepDisplayAwake(true);
		logger.info('Display sleep prevention restored from settings', 'PowerManager');
	}

	// Set whether sleep prevention is enabled
	ipcMain.handle('power:setEnabled', async (_event, enabled: boolean) => {
		powerManager.setEnabled(enabled);
		settingsStore.set('preventSleepEnabled' as keyof MaestroSettings, enabled);
	});

	// Check if sleep prevention is enabled
	ipcMain.handle('power:isEnabled', async () => {
		return powerManager.isEnabled();
	});

	// Lift blockers to prevent-display-sleep (screen saver / lock / idle logout)
	ipcMain.handle('power:setKeepDisplayAwake', async (_event, keepAwake: boolean) => {
		powerManager.setKeepDisplayAwake(keepAwake);
		settingsStore.set('preventDisplaySleepEnabled' as keyof MaestroSettings, keepAwake);
	});

	// Get current power management status
	ipcMain.handle('power:getStatus', async () => {
		return powerManager.getStatus();
	});

	// Add a reason to block sleep (for renderer to signal auto-run, etc.)
	ipcMain.handle('power:addReason', async (_event, reason: string) => {
		powerManager.addBlockReason(reason);
	});

	// Remove a reason for blocking sleep
	ipcMain.handle('power:removeReason', async (_event, reason: string) => {
		powerManager.removeBlockReason(reason);
	});
}

/**
 * How long to coalesce log entries before forwarding them to the renderer.
 * Each `webContents.send` carries fixed serialization overhead, so buffering
 * burst output (debug mode, noisy components) materially reduces IPC pressure.
 */
const LOGGER_FORWARD_FLUSH_INTERVAL_MS = 50;
/** Hard cap on buffered entries - flush early if we exceed this size. */
const LOGGER_FORWARD_FLUSH_SIZE = 100;

/** Active listeners for ref-counted log forwarding (replaced when the main window is set up again). */
let activeLoggerListener: ((entry: unknown) => void) | null = null;
let activeLoggerSubscribeListener: ((event: Electron.IpcMainEvent) => void) | null = null;
let activeLoggerUnsubscribeListener: ((event: Electron.IpcMainEvent) => void) | null = null;

/**
 * Setup logger event forwarding to renderer.
 * This should be called after the main window is created.
 *
 * Entries are buffered and dispatched in batches via `logger:newLogBatch`
 * to amortize IPC serialization overhead. The preload layer fans batches
 * out to per-entry consumers so the public API stays single-entry.
 *
 * Forwarding is ref-counted via `logger:subscribe` / `logger:unsubscribe`
 * (auto-cleaned on `webContents` `destroyed`): when 0 viewers are subscribed,
 * buffering and IPC are skipped completely.
 */
export function setupLoggerEventForwarding(getMainWindow: () => BrowserWindow | null): void {
	// The new setup starts with no subscribers, so there is no viewer to hand
	// entries the old listener still held to.
	if (activeLoggerListener) logger.off('newLog', activeLoggerListener);

	const safeSend = createSafeSend(getMainWindow);
	const subscribers = new Set<number>();
	const destroyListeners = new Map<
		number,
		{
			sender: {
				removeListener?: (event: 'destroyed', listener: () => void) => unknown;
				off?: (event: 'destroyed', listener: () => void) => unknown;
			};
			listener: () => void;
		}
	>();
	let buffer: unknown[] = [];
	let flushTimer: ReturnType<typeof setTimeout> | null = null;

	const clearPending = () => {
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = null;
		}
		buffer = [];
	};

	const removeSubscriber = (id: number) => {
		const cleanup = destroyListeners.get(id);
		if (cleanup) {
			destroyListeners.delete(id);
			if (typeof cleanup.sender.removeListener === 'function') {
				cleanup.sender.removeListener('destroyed', cleanup.listener);
			} else if (typeof cleanup.sender.off === 'function') {
				cleanup.sender.off('destroyed', cleanup.listener);
			}
		}
		if (!subscribers.delete(id)) return;
		if (subscribers.size === 0) {
			clearPending();
		}
	};

	if (activeLoggerSubscribeListener) {
		ipcMain.removeListener('logger:subscribe', activeLoggerSubscribeListener);
	}
	if (activeLoggerUnsubscribeListener) {
		ipcMain.removeListener('logger:unsubscribe', activeLoggerUnsubscribeListener);
	}

	activeLoggerSubscribeListener = (event) => {
		const sender = event?.sender;
		const id = sender?.id;
		if (typeof id !== 'number') return;
		if (subscribers.has(id)) return;
		subscribers.add(id);
		const onDestroyed = () => {
			destroyListeners.delete(id);
			removeSubscriber(id);
		};
		if (typeof sender.once === 'function') {
			sender.once('destroyed', onDestroyed);
			destroyListeners.set(id, { sender, listener: onDestroyed });
		}
	};

	activeLoggerUnsubscribeListener = (event) => {
		const id = event?.sender?.id;
		if (typeof id !== 'number') return;
		removeSubscriber(id);
	};

	ipcMain.on('logger:subscribe', activeLoggerSubscribeListener);
	ipcMain.on('logger:unsubscribe', activeLoggerUnsubscribeListener);

	const flush = () => {
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = null;
		}
		if (buffer.length === 0 || subscribers.size === 0) {
			buffer = [];
			return;
		}

		const batch = buffer;
		buffer = [];

		// safeSend handles null/destroyed windows and fans the batch out to
		// web-desktop bridge clients so remote log viewers stay in sync.
		safeSend('logger:newLogBatch', batch);
	};

	activeLoggerListener = (entry: unknown) => {
		if (subscribers.size === 0) return;
		buffer.push(entry);

		if (buffer.length >= LOGGER_FORWARD_FLUSH_SIZE) {
			flush();
			return;
		}

		if (!flushTimer) {
			flushTimer = setTimeout(flush, LOGGER_FORWARD_FLUSH_INTERVAL_MS);
		}
	};

	logger.on('newLog', activeLoggerListener);
}
