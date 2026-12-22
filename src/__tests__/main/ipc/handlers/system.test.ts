/**
 * Tests for the system IPC handlers
 *
 * These tests verify system-level operations:
 * - Dialog: folder selection
 * - Fonts: system font detection
 * - Shells: available shell detection, open external URLs
 * - Tunnel: Cloudflare tunnel management
 * - DevTools: developer tools control
 * - Updates: update checking
 * - Logger: logging operations
 * - Sync: custom storage path management
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { ipcMain, dialog, shell, clipboard, nativeImage, BrowserWindow, App } from 'electron';
import Store from 'electron-store';
import {
	registerSystemHandlers,
	SystemHandlerDependencies,
} from '../../../../main/ipc/handlers/system';

// Mock electron modules
vi.mock('electron', () => ({
	ipcMain: {
		handle: vi.fn(),
		on: vi.fn(),
		removeHandler: vi.fn(),
	},
	dialog: {
		showOpenDialog: vi.fn(),
		showSaveDialog: vi.fn(),
	},
	shell: {
		openExternal: vi.fn(),
		openPath: vi.fn(),
		showItemInFolder: vi.fn(),
		trashItem: vi.fn(),
	},
	BrowserWindow: {
		getFocusedWindow: vi.fn(),
		getAllWindows: vi.fn(() => []),
	},
	app: {
		getVersion: vi.fn(),
		getPath: vi.fn(),
	},
	clipboard: {
		writeImage: vi.fn(),
		readImage: vi.fn(),
	},
	nativeImage: {
		createFromDataURL: vi.fn(),
		createFromBuffer: vi.fn(),
	},
}));

// Mock logger
vi.mock('../../../../main/utils/logger', () => ({
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		toast: vi.fn(),
		autorun: vi.fn(),
		getLogs: vi.fn(),
		clearLogs: vi.fn(),
		setLogLevel: vi.fn(),
		getLogLevel: vi.fn(),
		setMaxLogBuffer: vi.fn(),
		getMaxLogBuffer: vi.fn(),
		getLogFilePath: vi.fn(),
		isFileLoggingEnabled: vi.fn(),
		enableFileLogging: vi.fn(),
		on: vi.fn(),
	},
}));

// Mock shell detector
vi.mock('../../../../main/utils/shellDetector', () => ({
	detectShells: vi.fn(),
}));

// Mock CLI detection
vi.mock('../../../../main/utils/cliDetection', () => ({
	isCloudflaredInstalled: vi.fn(),
}));

// Mock execFile utility
vi.mock('../../../../main/runtime/getShellPath', () => ({
	peekShellPath: vi.fn(() => '/opt/homebrew/bin:/usr/bin:/bin'),
}));
vi.mock('../../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
}));
vi.mock('../../../../main/utils/execFile', () => ({
	execFileNoThrow: vi.fn(),
}));

// Mock update checker
vi.mock('../../../../main/update-checker', () => ({
	checkForUpdates: vi.fn(),
	listRollbackTargets: vi.fn(),
}));

// Mock auto-updater
vi.mock('../../../../main/auto-updater', () => ({
	setAllowPrerelease: vi.fn(),
}));

// Mock power manager. The real singleton reaches for electron's
// powerSaveBlocker, which this file's electron mock does not provide.
vi.mock('../../../../main/power-manager', () => ({
	powerManager: {
		setEnabled: vi.fn(),
		isEnabled: vi.fn(),
		setKeepDisplayAwake: vi.fn(),
		isKeepingDisplayAwake: vi.fn(),
		getStatus: vi.fn(),
		addBlockReason: vi.fn(),
		removeBlockReason: vi.fn(),
	},
}));

// Mock tunnel manager
vi.mock('../../../../main/tunnel-manager', () => ({
	tunnelManager: {
		start: vi.fn(),
		stop: vi.fn(),
		getStatus: vi.fn(),
		onEstablished: vi.fn(() => () => {}),
		onStateChanged: vi.fn(() => () => {}),
	},
}));

// Mock fs
vi.mock('fs', () => ({
	default: {
		existsSync: vi.fn(),
		mkdirSync: vi.fn(),
		readFileSync: vi.fn(),
		copyFileSync: vi.fn(),
	},
	existsSync: vi.fn(),
	mkdirSync: vi.fn(),
	readFileSync: vi.fn(),
	copyFileSync: vi.fn(),
}));

// shell.openPath never settles on Linux (MAESTRO-QH), so the handlers branch on
// the platform. Default to "not Linux" so the rest of the suite is platform-neutral
// on every CI leg; the Linux cases flip it explicitly.
const { mockIsLinux } = vi.hoisted(() => ({ mockIsLinux: vi.fn(() => false) }));
vi.mock('../../../../shared/platformDetection', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../shared/platformDetection')>()),
	isLinux: mockIsLinux,
}));

// Import mocked modules for test control
import { logger } from '../../../../main/utils/logger';
import { detectShells } from '../../../../main/utils/shellDetector';
import { isCloudflaredInstalled } from '../../../../main/utils/cliDetection';
import { execFileNoThrow } from '../../../../main/utils/execFile';
import { captureException } from '../../../../main/utils/sentry';
import { checkForUpdates, listRollbackTargets } from '../../../../main/update-checker';
import { setAllowPrerelease } from '../../../../main/auto-updater';
import { tunnelManager } from '../../../../main/tunnel-manager';
import { powerManager } from '../../../../main/power-manager';
import * as fsSync from 'fs';
import { INSTALL_DIR_SYNC_PATH_ERROR } from '../../../../shared/syncPath';

describe('system IPC handlers', () => {
	let handlers: Map<string, Function>;
	let mockMainWindow: any;
	let mockApp: any;
	let mockSettingsStore: any;
	let mockBootstrapStore: any;
	let mockWebServer: any;
	let mockTunnelManager: any;
	let deps: SystemHandlerDependencies;

	beforeEach(() => {
		vi.clearAllMocks();
		mockIsLinux.mockReturnValue(false);

		// Capture all registered handlers
		handlers = new Map();
		vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
			handlers.set(channel, handler);
		});

		// Setup mock main window
		mockMainWindow = {
			isDestroyed: vi.fn().mockReturnValue(false),
			webContents: {
				openDevTools: vi.fn(),
				closeDevTools: vi.fn(),
				isDevToolsOpened: vi.fn(),
				send: vi.fn(),
			},
		};

		// Setup mock app
		mockApp = {
			getVersion: vi.fn().mockReturnValue('1.0.0'),
			getPath: vi.fn().mockReturnValue('/default/user/data'),
		};

		// Setup mock settings store
		mockSettingsStore = {
			get: vi.fn(),
			set: vi.fn(),
			delete: vi.fn(),
		};

		// Setup mock bootstrap store
		mockBootstrapStore = {
			get: vi.fn(),
			set: vi.fn(),
			delete: vi.fn(),
		};

		vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);

		// Setup mock web server
		mockWebServer = {
			getSecureUrl: vi.fn().mockReturnValue('http://localhost:3000/token-path'),
			// Live Mode on: the LAN server is up. The tunnel refuses anything else.
			isActive: vi.fn().mockReturnValue(true),
			isLanAccessible: vi.fn().mockReturnValue(true),
		};

		// Setup mock tunnel manager (use the imported mock). Starting and
		// stopping read the status back for the live:stateChanged push.
		mockTunnelManager = tunnelManager;
		vi.mocked(mockTunnelManager.getStatus).mockReturnValue({
			isRunning: false,
			url: null,
			error: null,
		});

		// Create dependencies
		deps = {
			getMainWindow: () => mockMainWindow,
			app: mockApp as unknown as App,
			settingsStore: mockSettingsStore as unknown as Store<any>,
			tunnelManager: mockTunnelManager,
			getWebServer: () => mockWebServer,
			bootstrapStore: mockBootstrapStore as unknown as Store<any>,
		};

		// Register handlers
		registerSystemHandlers(deps);
	});

	afterEach(() => {
		handlers.clear();
	});

	describe('registration', () => {
		it('should register all system handlers', () => {
			const expectedChannels = [
				// Dialog handlers
				'dialog:selectFolder',
				'dialog:saveFile',
				// Font handlers
				'fonts:detect',
				// Shell handlers
				'shells:detect',
				'shell:openExternal',
				'shell:openPath',
				'shell:trashItem',
				'shell:showItemInFolder',
				// Tunnel handlers
				'tunnel:isCloudflaredInstalled',
				'tunnel:start',
				'tunnel:stop',
				'tunnel:getStatus',
				'tunnel:getNamedTunnel',
				'tunnel:setNamedTunnel',
				'tunnel:getStableLink',
				'tunnel:setStableLink',
				// DevTools handlers
				'devtools:open',
				'devtools:close',
				'devtools:toggle',
				// Update handlers
				'updates:check',
				'updates:checkin',
				'updates:listRollbackTargets',
				'updates:setAllowPrerelease',
				// Logger handlers
				'logger:log',
				'logger:getLogs',
				'logger:clearLogs',
				'logger:setLogLevel',
				'logger:getLogLevel',
				'logger:setMaxLogBuffer',
				'logger:getMaxLogBuffer',
				'logger:getLogFilePath',
				'logger:isFileLoggingEnabled',
				'logger:enableFileLogging',
				// Sync handlers
				'sync:getDefaultPath',
				'sync:getSettings',
				'sync:getCurrentStoragePath',
				'sync:selectSyncFolder',
				'sync:setCustomPath',
				// Power management handlers
				'power:setEnabled',
				'power:isEnabled',
				'power:setKeepDisplayAwake',
				'power:getStatus',
				'power:addReason',
				'power:removeReason',
				// Clipboard handlers
				'app:getStartedAt',
				'clipboard:writeText',
				'clipboard:writeImage',
				'clipboard:readImage',
				// Page capture
				'window:capturePage',
			];

			for (const channel of expectedChannels) {
				expect(handlers.has(channel), `Missing handler for ${channel}`).toBe(true);
			}

			// Verify exact count
			expect(handlers.size).toBe(expectedChannels.length);
		});
	});

	// The graph screenshot shoots the SENDER's contents, and the rect it hands
	// over comes from getBoundingClientRect(), so it arrives as floats that
	// Chromium would answer with an empty image.
	describe('window:capturePage', () => {
		function makeEvent(capturePage: ReturnType<typeof vi.fn>) {
			return { sender: { isDestroyed: () => false, capturePage } } as any;
		}

		function fakeImage(dataUrl: string | null) {
			return {
				isEmpty: () => dataUrl === null,
				toDataURL: () => dataUrl ?? '',
			};
		}

		it('rounds a fractional rect outward instead of truncating it', async () => {
			const capturePage = vi.fn().mockResolvedValue(fakeImage('data:image/png;base64,AAA'));

			const result = await handlers.get('window:capturePage')!(makeEvent(capturePage), {
				x: 10.6,
				y: 20.4,
				width: 100.7,
				height: 50.9,
			});

			expect(capturePage).toHaveBeenCalledWith({ x: 10, y: 20, width: 101, height: 51 });
			expect(result).toBe('data:image/png;base64,AAA');
		});

		it('captures the whole page when no rect is given', async () => {
			const capturePage = vi.fn().mockResolvedValue(fakeImage('data:image/png;base64,BBB'));

			await handlers.get('window:capturePage')!(makeEvent(capturePage), undefined);

			expect(capturePage).toHaveBeenCalledWith();
		});

		it('refuses a zero-area rect rather than asking for an empty shot', async () => {
			const capturePage = vi.fn();

			const result = await handlers.get('window:capturePage')!(makeEvent(capturePage), {
				x: 0,
				y: 0,
				width: 0,
				height: 100,
			});

			expect(result).toBeNull();
			expect(capturePage).not.toHaveBeenCalled();
		});

		it('returns null for an empty capture so callers do not paste a blank image', async () => {
			const capturePage = vi.fn().mockResolvedValue(fakeImage(null));

			const result = await handlers.get('window:capturePage')!(makeEvent(capturePage), {
				x: 0,
				y: 0,
				width: 10,
				height: 10,
			});

			expect(result).toBeNull();
		});

		it('returns null when the sender is already gone', async () => {
			const capturePage = vi.fn();
			const event = { sender: { isDestroyed: () => true, capturePage } } as any;

			await expect(handlers.get('window:capturePage')!(event, undefined)).resolves.toBeNull();
			expect(capturePage).not.toHaveBeenCalled();
		});
	});

	// `preventDisplaySleepEnabled` is the only power preference the main process
	// has to restore for itself: the renderer's toggle pushes the value down on
	// change, but nothing replays it after a restart, so without the read at
	// registration the setting reads as ON in Settings while the blocker is
	// still running at the weaker `prevent-app-suspension` type.
	describe('power:setKeepDisplayAwake', () => {
		it('persists the preference and pushes it to the power manager', async () => {
			await handlers.get('power:setKeepDisplayAwake')!({} as any, true);

			expect(powerManager.setKeepDisplayAwake).toHaveBeenCalledWith(true);
			expect(mockSettingsStore.set).toHaveBeenCalledWith('preventDisplaySleepEnabled', true);
		});

		it('persists the off state too', async () => {
			await handlers.get('power:setKeepDisplayAwake')!({} as any, false);

			expect(powerManager.setKeepDisplayAwake).toHaveBeenCalledWith(false);
			expect(mockSettingsStore.set).toHaveBeenCalledWith('preventDisplaySleepEnabled', false);
		});

		it('restores a saved preference at registration', () => {
			vi.clearAllMocks();
			mockSettingsStore.get.mockImplementation((key: string) =>
				key === 'preventDisplaySleepEnabled' ? true : undefined
			);

			registerSystemHandlers(deps);

			expect(powerManager.setKeepDisplayAwake).toHaveBeenCalledWith(true);
		});

		it('does not touch the power manager when nothing was saved', () => {
			vi.clearAllMocks();
			mockSettingsStore.get.mockReturnValue(undefined);

			registerSystemHandlers(deps);

			expect(powerManager.setKeepDisplayAwake).not.toHaveBeenCalled();
		});
	});

	describe('clipboard:writeImage', () => {
		const JPEG_DATA_URL = 'data:image/jpg;base64,/9j/4AAQSkZJRg==';

		it('writes the image when the declared media type decodes', async () => {
			const image = { isEmpty: () => false };
			vi.mocked(nativeImage.createFromDataURL).mockReturnValue(image as any);

			await handlers.get('clipboard:writeImage')!({} as any, 'data:image/png;base64,iVBORw0KGgo=');

			expect(nativeImage.createFromBuffer).not.toHaveBeenCalled();
			expect(clipboard.writeImage).toHaveBeenCalledWith(image);
		});

		// nativeImage only accepts image/png and image/jpeg, so a JPEG mislabeled
		// `image/jpg` decodes empty. The bytes still have to reach the clipboard.
		it('falls back to the raw bytes when the media type is mislabeled', async () => {
			const image = { isEmpty: () => false };
			vi.mocked(nativeImage.createFromDataURL).mockReturnValue({ isEmpty: () => true } as any);
			vi.mocked(nativeImage.createFromBuffer).mockReturnValue(image as any);

			await handlers.get('clipboard:writeImage')!({} as any, JPEG_DATA_URL);

			const buffer = vi.mocked(nativeImage.createFromBuffer).mock.calls[0][0] as Buffer;
			expect(buffer.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
			expect(clipboard.writeImage).toHaveBeenCalledWith(image);
		});

		it('throws when the bytes cannot be decoded either', async () => {
			vi.mocked(nativeImage.createFromDataURL).mockReturnValue({ isEmpty: () => true } as any);
			vi.mocked(nativeImage.createFromBuffer).mockReturnValue({ isEmpty: () => true } as any);

			await expect(
				handlers.get('clipboard:writeImage')!({} as any, 'data:image/webp;base64,UklGRg==')
			).rejects.toThrow('Failed to create image from data URL');
			expect(clipboard.writeImage).not.toHaveBeenCalled();
		});

		it('rejects an empty data URL', async () => {
			await expect(handlers.get('clipboard:writeImage')!({} as any, '')).rejects.toThrow(
				'Invalid data URL'
			);
		});
	});

	describe('dialog:selectFolder', () => {
		it('should open dialog and return selected path', async () => {
			vi.mocked(dialog.showOpenDialog).mockResolvedValue({
				canceled: false,
				filePaths: ['/selected/path'],
			});

			const handler = handlers.get('dialog:selectFolder');
			const result = await handler!({} as any);

			expect(dialog.showOpenDialog).toHaveBeenCalledWith(mockMainWindow, {
				properties: ['openDirectory', 'createDirectory'],
				title: 'Select Working Directory',
			});
			expect(result).toBe('/selected/path');
		});

		it('should return null when dialog is cancelled', async () => {
			vi.mocked(dialog.showOpenDialog).mockResolvedValue({
				canceled: true,
				filePaths: [],
			});

			const handler = handlers.get('dialog:selectFolder');
			const result = await handler!({} as any);

			expect(result).toBeNull();
		});

		it('should return null when no files selected', async () => {
			vi.mocked(dialog.showOpenDialog).mockResolvedValue({
				canceled: false,
				filePaths: [],
			});

			const handler = handlers.get('dialog:selectFolder');
			const result = await handler!({} as any);

			expect(result).toBeNull();
		});

		it('should return null when no main window available', async () => {
			deps.getMainWindow = () => null;
			handlers.clear();
			registerSystemHandlers(deps);

			const handler = handlers.get('dialog:selectFolder');
			const result = await handler!({} as any);

			expect(result).toBeNull();
			expect(dialog.showOpenDialog).not.toHaveBeenCalled();
		});
	});

	describe('dialog:saveFile', () => {
		it('should open save dialog and return selected path', async () => {
			vi.mocked(dialog.showSaveDialog).mockResolvedValue({
				canceled: false,
				filePath: '/path/to/save/file.csv',
			});

			const handler = handlers.get('dialog:saveFile');
			const options = {
				defaultPath: 'export.csv',
				filters: [{ name: 'CSV Files', extensions: ['csv'] }],
				title: 'Export Data',
			};
			const result = await handler!({} as any, options);

			expect(dialog.showSaveDialog).toHaveBeenCalledWith(mockMainWindow, {
				defaultPath: 'export.csv',
				filters: [{ name: 'CSV Files', extensions: ['csv'] }],
				title: 'Export Data',
			});
			expect(result).toBe('/path/to/save/file.csv');
		});

		it('should return null when dialog is cancelled', async () => {
			vi.mocked(dialog.showSaveDialog).mockResolvedValue({
				canceled: true,
				filePath: undefined,
			});

			const handler = handlers.get('dialog:saveFile');
			const result = await handler!({} as any, { defaultPath: 'test.csv' });

			expect(result).toBeNull();
		});

		it('should use default title when not provided', async () => {
			vi.mocked(dialog.showSaveDialog).mockResolvedValue({
				canceled: false,
				filePath: '/path/to/file.csv',
			});

			const handler = handlers.get('dialog:saveFile');
			await handler!({} as any, { defaultPath: 'test.csv' });

			expect(dialog.showSaveDialog).toHaveBeenCalledWith(mockMainWindow, {
				defaultPath: 'test.csv',
				filters: undefined,
				title: 'Save File',
			});
		});

		it('should return null when no main window available', async () => {
			deps.getMainWindow = () => null;
			handlers.clear();
			registerSystemHandlers(deps);

			const handler = handlers.get('dialog:saveFile');
			const result = await handler!({} as any, { defaultPath: 'test.csv' });

			expect(result).toBeNull();
			expect(dialog.showSaveDialog).not.toHaveBeenCalled();
		});
	});

	describe('fonts:detect', () => {
		// The handler returns a RESULT rather than a bare array now: the caller
		// has to be able to tell "here is what is installed" from "we could not
		// look", or it annotates real fonts "(Not Found)".
		const FALLBACK = [
			'Monaco',
			'Menlo',
			'Courier New',
			'Consolas',
			'Roboto Mono',
			'Fira Code',
			'JetBrains Mono',
		];

		it('should return the installed fonts, flagged reliable', async () => {
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: 'Arial\nHelvetica\nMonaco\nCourier New',
				stderr: '',
				exitCode: 0,
			});

			const handler = handlers.get('fonts:detect');
			const result = await handler!({} as any);

			expect(result).toEqual({
				fonts: ['Arial', 'Helvetica', 'Monaco', 'Courier New'],
				source: 'fc-list',
				reliable: true,
			});
		});

		it('should run fc-list with the login-shell PATH', async () => {
			// The GUI process PATH excludes /opt/homebrew/bin, so a packaged app
			// could not find fc-list even where it was installed.
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: 'Arial',
				stderr: '',
				exitCode: 0,
			});

			const handler = handlers.get('fonts:detect');
			await handler!({} as any);

			expect(execFileNoThrow).toHaveBeenCalledWith(
				'fc-list',
				[':', 'family'],
				undefined,
				expect.objectContaining({ env: expect.anything() })
			);
		});

		it('should split comma-separated family aliases', async () => {
			// fc-list prints "DejaVu Sans,DejaVu Sans Book" for one family. The
			// previous parse kept the whole line, so an aliased family could
			// never match a picker entry by name.
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: 'DejaVu Sans,DejaVu Sans Book\nArial',
				stderr: '',
				exitCode: 0,
			});

			const handler = handlers.get('fonts:detect');
			const result = await handler!({} as any);

			expect((result as { fonts: string[] }).fonts).toEqual([
				'DejaVu Sans',
				'DejaVu Sans Book',
				'Arial',
			]);
		});

		it('should deduplicate fonts', async () => {
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: 'Arial\nArial\nHelvetica\nArial',
				stderr: '',
				exitCode: 0,
			});

			const handler = handlers.get('fonts:detect');
			const result = await handler!({} as any);

			expect((result as { fonts: string[] }).fonts).toEqual(['Arial', 'Helvetica']);
		});

		it('should filter empty lines', async () => {
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: 'Arial\n\nHelvetica\n  \nMonaco',
				stderr: '',
				exitCode: 0,
			});

			const handler = handlers.get('fonts:detect');
			const result = await handler!({} as any);

			expect((result as { fonts: string[] }).fonts).toEqual(['Arial', 'Helvetica', 'Monaco']);
		});

		it('should flag the fallback list unreliable when fc-list is absent', async () => {
			// This is the majority case: fontconfig ships with neither macOS nor
			// Windows. The seven names are a placeholder so the picker has
			// something to show, NOT a claim about what is installed.
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: '',
				stderr: 'command not found',
				exitCode: 1,
			});

			const handler = handlers.get('fonts:detect');
			const result = await handler!({} as any);

			expect(result).toMatchObject({
				fonts: FALLBACK,
				source: 'fallback',
				reliable: false,
			});
			expect((result as { reason?: string }).reason).toBeTruthy();
		});

		it('should flag the fallback list unreliable on error', async () => {
			vi.mocked(execFileNoThrow).mockRejectedValue(new Error('Command failed'));

			const handler = handlers.get('fonts:detect');
			const result = await handler!({} as any);

			expect(result).toMatchObject({
				fonts: FALLBACK,
				source: 'fallback',
				reliable: false,
			});
		});

		it('should not report a missing fc-list to Sentry', async () => {
			// It is the EXPECTED path off Linux, so reporting it would bury real
			// crashes under noise from the majority platform.
			vi.mocked(execFileNoThrow).mockRejectedValue(new Error('ENOENT'));

			const handler = handlers.get('fonts:detect');
			await handler!({} as any);

			expect(captureException).not.toHaveBeenCalled();
		});
	});

	describe('shells:detect', () => {
		it('should return array of available shells', async () => {
			const mockShells = [
				{ id: 'zsh', name: 'Zsh', available: true, path: '/bin/zsh' },
				{ id: 'bash', name: 'Bash', available: true, path: '/bin/bash' },
				{ id: 'fish', name: 'Fish', available: false },
			];

			vi.mocked(detectShells).mockResolvedValue(mockShells);

			const handler = handlers.get('shells:detect');
			const result = await handler!({} as any);

			expect(detectShells).toHaveBeenCalled();
			expect(result).toEqual(mockShells);
			expect(logger.info).toHaveBeenCalledWith('Detecting available shells', 'ShellDetector');
		});

		it('should return default unavailable shells on error', async () => {
			vi.mocked(detectShells).mockRejectedValue(new Error('Detection failed'));

			const handler = handlers.get('shells:detect');
			const result = await handler!({} as any);

			expect(result).toEqual([
				{ id: 'zsh', name: 'Zsh', available: false },
				{ id: 'bash', name: 'Bash', available: false },
				{ id: 'sh', name: 'Bourne Shell (sh)', available: false },
				{ id: 'fish', name: 'Fish', available: false },
				{ id: 'tcsh', name: 'Tcsh', available: false },
			]);
			expect(logger.error).toHaveBeenCalledWith(
				'Shell detection error',
				'ShellDetector',
				expect.any(Error)
			);
		});
	});

	describe('shell:openExternal', () => {
		it('should open URL in default browser', async () => {
			vi.mocked(shell.openExternal).mockResolvedValue(undefined);

			const handler = handlers.get('shell:openExternal');
			await handler!({} as any, 'https://example.com');

			expect(shell.openExternal).toHaveBeenCalledWith('https://example.com');
		});

		it('should allow http URLs', async () => {
			vi.mocked(shell.openExternal).mockResolvedValue(undefined);

			const handler = handlers.get('shell:openExternal');
			await handler!({} as any, 'http://example.com');

			expect(shell.openExternal).toHaveBeenCalledWith('http://example.com');
		});

		it('should allow mailto URLs', async () => {
			vi.mocked(shell.openExternal).mockResolvedValue(undefined);

			const handler = handlers.get('shell:openExternal');
			await handler!({} as any, 'mailto:test@example.com');

			expect(shell.openExternal).toHaveBeenCalledWith('mailto:test@example.com');
		});

		it('should redirect file:// URLs to shell.openPath', async () => {
			vi.mocked(fsSync.existsSync).mockReturnValue(true);
			vi.mocked(shell.openPath).mockResolvedValue('');

			const handler = handlers.get('shell:openExternal');
			await handler!({} as any, 'file:///Users/test/document.pdf');

			expect(shell.openExternal).not.toHaveBeenCalled();
			expect(shell.openPath).toHaveBeenCalledWith('/Users/test/document.pdf');
		});

		it('should reject file:// URLs when path does not exist', async () => {
			vi.mocked(fsSync.existsSync).mockReturnValue(false);

			const handler = handlers.get('shell:openExternal');
			await expect(handler!({} as any, 'file:///nonexistent/path')).rejects.toThrow(
				'Path does not exist'
			);
			expect(shell.openExternal).not.toHaveBeenCalled();
		});

		it('should reject javascript: URLs', async () => {
			const handler = handlers.get('shell:openExternal');
			await expect(handler!({} as any, 'javascript:alert(1)')).rejects.toThrow(
				'Protocol not allowed: javascript:'
			);
			expect(shell.openExternal).not.toHaveBeenCalled();
		});

		it('should reject data: URLs', async () => {
			const handler = handlers.get('shell:openExternal');
			await expect(handler!({} as any, 'data:text/html,<h1>hi</h1>')).rejects.toThrow(
				'Protocol not allowed: data:'
			);
			expect(shell.openExternal).not.toHaveBeenCalled();
		});

		it('should silently ignore non-URL strings like relative file paths', async () => {
			const handler = handlers.get('shell:openExternal');
			// These should return gracefully instead of throwing - Fixes MAESTRO-F4/E5
			await expect(handler!({} as any, 'LICENSE')).resolves.toBeUndefined();
			await expect(handler!({} as any, './README.md')).resolves.toBeUndefined();
			await expect(handler!({} as any, '../docs/guide.md')).resolves.toBeUndefined();
			await expect(handler!({} as any, 'vscode/')).resolves.toBeUndefined();
			expect(shell.openExternal).not.toHaveBeenCalled();
		});

		it('should gracefully handle Launch Services errors', async () => {
			vi.mocked(shell.openExternal).mockRejectedValue(
				new Error('No application in the Launch Services database matches the input criteria.')
			);

			const handler = handlers.get('shell:openExternal');
			// Should not throw - known recoverable error is caught and logged
			await expect(handler!({} as any, 'https://example.com/some/path')).resolves.toBeUndefined();
		});

		it('should re-throw unexpected openExternal errors', async () => {
			vi.mocked(shell.openExternal).mockRejectedValue(
				new Error('Unexpected Electron internal failure')
			);

			const handler = handlers.get('shell:openExternal');
			await expect(handler!({} as any, 'https://example.com')).rejects.toThrow(
				'Unexpected Electron internal failure'
			);
		});

		it('should redirect absolute file paths to openPath', async () => {
			vi.mocked(fsSync.existsSync).mockReturnValue(true);
			vi.mocked(shell.openPath).mockResolvedValue('');

			const handler = handlers.get('shell:openExternal');
			await handler!({} as any, '/Users/test/workspace/src/app.tsx');

			expect(shell.openExternal).not.toHaveBeenCalled();
			expect(shell.openPath).toHaveBeenCalledWith('/Users/test/workspace/src/app.tsx');
		});

		it('should throw for non-existent absolute file paths', async () => {
			vi.mocked(fsSync.existsSync).mockReturnValue(false);

			const handler = handlers.get('shell:openExternal');
			await expect(handler!({} as any, '/nonexistent/path.tsx')).rejects.toThrow(
				'Path does not exist'
			);
		});

		it('should silently ignore relative paths like LICENSE or ./README.md', async () => {
			const handler = handlers.get('shell:openExternal');

			await expect(handler!({} as any, 'LICENSE')).resolves.toBeUndefined();
			await expect(handler!({} as any, './README.md')).resolves.toBeUndefined();
			await expect(handler!({} as any, 'vscode/**')).resolves.toBeUndefined();
			expect(shell.openExternal).not.toHaveBeenCalled();
			expect(shell.openPath).not.toHaveBeenCalled();
		});
	});

	describe('shell:showItemInFolder', () => {
		it('should reveal file in system file manager', async () => {
			// Mock existsSync to return true
			vi.mocked(fsSync.existsSync).mockReturnValue(true);

			const handler = handlers.get('shell:showItemInFolder');
			await handler!({} as any, '/path/to/file.txt');

			expect(shell.showItemInFolder).toHaveBeenCalledWith(path.resolve('/path/to/file.txt'));
		});

		it('should throw error for empty path', async () => {
			const handler = handlers.get('shell:showItemInFolder');

			await expect(handler!({} as any, '')).rejects.toThrow('Invalid path');
		});

		it('should resolve gracefully (no throw) for non-existent path', async () => {
			// Stale paths are user-caused (file deleted between display and click);
			// handler should log + return rather than reject the IPC. Fixes
			// MAESTRO-K1/HN/HS.
			vi.mocked(fsSync.existsSync).mockReturnValue(false);

			const handler = handlers.get('shell:showItemInFolder');

			await expect(handler!({} as any, '/non/existent/path')).resolves.toBeUndefined();
			expect(shell.showItemInFolder).not.toHaveBeenCalled();
		});
	});

	describe('shell:trashItem', () => {
		it('should trash item successfully', async () => {
			vi.mocked(fsSync.existsSync).mockReturnValue(true);
			vi.mocked(shell.trashItem).mockResolvedValue();

			const handler = handlers.get('shell:trashItem');
			await handler!({} as any, '/path/to/file.txt');

			expect(shell.trashItem).toHaveBeenCalledWith(path.resolve('/path/to/file.txt'));
		});

		it('should throw error for empty path', async () => {
			const handler = handlers.get('shell:trashItem');
			await expect(handler!({} as any, '')).rejects.toThrow('Invalid path');
		});

		it('should resolve gracefully (no throw) for non-existent path', async () => {
			// File already gone → user's intent is satisfied; treat as no-op
			// instead of rejecting the IPC. Fixes MAESTRO-JD/JC.
			vi.mocked(fsSync.existsSync).mockReturnValue(false);
			const handler = handlers.get('shell:trashItem');
			await expect(handler!({} as any, '/non/existent/path')).resolves.toBeUndefined();
			expect(shell.trashItem).not.toHaveBeenCalled();
		});

		it('should handle aborted operation gracefully', async () => {
			vi.mocked(fsSync.existsSync).mockReturnValue(true);
			vi.mocked(shell.trashItem).mockRejectedValue(new Error('Operation was aborted'));

			const handler = handlers.get('shell:trashItem');
			// Should not throw - aborted operations are expected
			await expect(handler!({} as any, '/path/to/file.txt')).resolves.toBeUndefined();
		});

		it('should rethrow unexpected errors', async () => {
			vi.mocked(fsSync.existsSync).mockReturnValue(true);
			vi.mocked(shell.trashItem).mockRejectedValue(new Error('Permission denied'));

			const handler = handlers.get('shell:trashItem');
			await expect(handler!({} as any, '/path/to/file.txt')).rejects.toThrow('Permission denied');
		});
	});

	describe('shell:openPath', () => {
		it('should open file in default application', async () => {
			vi.mocked(fsSync.existsSync).mockReturnValue(true);
			vi.mocked(shell.openPath).mockResolvedValue('');

			const handler = handlers.get('shell:openPath');
			await handler!({} as any, '/path/to/file.txt');

			expect(shell.openPath).toHaveBeenCalledWith(path.resolve('/path/to/file.txt'));
		});

		it('should throw error for empty path', async () => {
			const handler = handlers.get('shell:openPath');

			await expect(handler!({} as any, '')).rejects.toThrow('Invalid path');
		});

		it('should return gracefully for non-existent path', async () => {
			vi.mocked(fsSync.existsSync).mockReturnValue(false);

			const handler = handlers.get('shell:openPath');
			// Should not throw - logs warning and returns gracefully
			await expect(handler!({} as any, '/non/existent/path')).resolves.toBeUndefined();
		});

		it('should log warning when shell.openPath returns error message', async () => {
			vi.mocked(fsSync.existsSync).mockReturnValue(true);
			vi.mocked(shell.openPath).mockResolvedValue('No application found');

			const handler = handlers.get('shell:openPath');
			// Should not throw - logs warning instead
			await expect(handler!({} as any, '/path/to/file.xyz')).resolves.toBeUndefined();
		});

		// MAESTRO-QH: Electron's Linux openPath never runs its completion callback,
		// so awaiting it left the invoke unanswered ("reply was never sent").
		it('replies on Linux even though shell.openPath never settles there', async () => {
			mockIsLinux.mockReturnValue(true);
			vi.mocked(fsSync.existsSync).mockReturnValue(true);
			vi.mocked(shell.openPath).mockReturnValue(new Promise<string>(() => {}));

			const handler = handlers.get('shell:openPath');
			await expect(handler!({} as any, '/path/to/file.txt')).resolves.toBeUndefined();
			expect(shell.openPath).toHaveBeenCalledWith(path.resolve('/path/to/file.txt'));
		});

		it('openExternal with a file:// URL also replies on Linux', async () => {
			mockIsLinux.mockReturnValue(true);
			vi.mocked(fsSync.existsSync).mockReturnValue(true);
			vi.mocked(shell.openPath).mockReturnValue(new Promise<string>(() => {}));

			const handler = handlers.get('shell:openExternal');
			await expect(handler!({} as any, 'file:///tmp/report.pdf')).resolves.toBeUndefined();
			expect(shell.openPath).toHaveBeenCalledWith('/tmp/report.pdf');
		});
	});

	describe('tunnel:isCloudflaredInstalled', () => {
		it('should return true when cloudflared is installed', async () => {
			vi.mocked(isCloudflaredInstalled).mockResolvedValue(true);

			const handler = handlers.get('tunnel:isCloudflaredInstalled');
			const result = await handler!({} as any);

			expect(result).toBe(true);
		});

		it('should return false when cloudflared is not installed', async () => {
			vi.mocked(isCloudflaredInstalled).mockResolvedValue(false);

			const handler = handlers.get('tunnel:isCloudflaredInstalled');
			const result = await handler!({} as any);

			expect(result).toBe(false);
		});
	});

	describe('tunnel:getNamedTunnel / tunnel:setNamedTunnel', () => {
		it('reports no named tunnel before one is saved', async () => {
			const handler = handlers.get('tunnel:getNamedTunnel');
			expect(await handler!({} as any)).toBeNull();
		});

		it('refuses to save before Live Mode is wired with its machine-local store', async () => {
			const handler = handlers.get('tunnel:setNamedTunnel');
			const result = await handler!({} as any, {
				hostname: 'maestro.example.com',
				tunnel: 'maestro',
			});
			expect(result).toMatchObject({ success: false, namedTunnel: null });
		});
	});

	describe('tunnel:getStableLink / tunnel:setStableLink', () => {
		it('reports no stable link before one is turned on', async () => {
			const handler = handlers.get('tunnel:getStableLink');
			expect(await handler!({} as any)).toBeNull();
		});

		it('refuses to change it before Live Mode is wired with its machine-local store', async () => {
			const handler = handlers.get('tunnel:setStableLink');
			const result = await handler!({} as any, 'on');
			expect(result).toMatchObject({ success: false, stableLink: null });
		});
	});

	describe('tunnel:start', () => {
		it('should start tunnel and return full URL with token', async () => {
			mockWebServer.getSecureUrl.mockReturnValue('http://localhost:3000/secret-token');
			vi.mocked(mockTunnelManager.start).mockResolvedValue({
				success: true,
				url: 'https://abc.trycloudflare.com',
			});

			const handler = handlers.get('tunnel:start');
			const result = await handler!({} as any);

			expect(mockTunnelManager.start).toHaveBeenCalledWith(3000, null);
			expect(result).toEqual({
				success: true,
				url: 'https://abc.trycloudflare.com/secret-token',
			});
		});

		it('should return error when web server not running', async () => {
			deps.getWebServer = () => null;
			handlers.clear();
			registerSystemHandlers(deps);

			const handler = handlers.get('tunnel:start');
			const result = await handler!({} as any);

			expect(result).toEqual({
				success: false,
				error: 'Live mode is off. Turn on the web interface before starting the tunnel.',
			});
			expect(mockTunnelManager.start).not.toHaveBeenCalled();
		});

		it('should refuse to tunnel the loopback CLI server while Live mode is off', async () => {
			// Only the CLI server is running: tunneling it would publish the CLI's
			// control channel to the internet.
			mockWebServer.isLanAccessible.mockReturnValue(false);

			const handler = handlers.get('tunnel:start');
			const result = await handler!({} as any);

			expect(result).toEqual({
				success: false,
				error: 'Live mode is off. Turn on the web interface before starting the tunnel.',
			});
			expect(mockTunnelManager.start).not.toHaveBeenCalled();
		});

		it('should push the new state to every window after starting', async () => {
			const send = vi.fn();
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([
				{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } },
			] as any);
			vi.mocked(mockTunnelManager.start).mockResolvedValue({
				success: true,
				url: 'https://abc.trycloudflare.com',
			});
			vi.mocked(mockTunnelManager.getStatus).mockReturnValue({
				isRunning: true,
				url: 'https://abc.trycloudflare.com',
				error: null,
			});

			const handler = handlers.get('tunnel:start');
			await handler!({} as any);

			expect(send).toHaveBeenCalledWith('live:stateChanged', {
				live: true,
				url: 'http://localhost:3000/token-path',
				tunnel: {
					isRunning: true,
					url: 'https://abc.trycloudflare.com/token-path',
					error: null,
				},
				namedTunnel: null,
				stableLink: null,
			});
		});

		it('should return tunnel manager error result', async () => {
			mockWebServer.getSecureUrl.mockReturnValue('http://localhost:3000/token');
			vi.mocked(mockTunnelManager.start).mockResolvedValue({
				success: false,
				error: 'Tunnel failed to start',
			});

			const handler = handlers.get('tunnel:start');
			const result = await handler!({} as any);

			expect(result).toEqual({
				success: false,
				error: 'Tunnel failed to start',
			});
		});
	});

	describe('tunnel:stop', () => {
		it('should stop tunnel and return success', async () => {
			vi.mocked(mockTunnelManager.stop).mockResolvedValue(undefined);

			const handler = handlers.get('tunnel:stop');
			const result = await handler!({} as any);

			expect(mockTunnelManager.stop).toHaveBeenCalled();
			expect(result).toEqual({ success: true });
		});
	});

	describe('tunnel:getStatus', () => {
		it('should append web server token path to running tunnel URL', async () => {
			mockWebServer.getSecureUrl.mockReturnValue('http://localhost:3000/secret-token');
			vi.mocked(mockTunnelManager.getStatus).mockReturnValue({
				isRunning: true,
				url: 'https://abc.trycloudflare.com',
				error: null,
			});

			const handler = handlers.get('tunnel:getStatus');
			const result = await handler!({} as any);

			expect(result).toEqual({
				isRunning: true,
				url: 'https://abc.trycloudflare.com/secret-token',
				error: null,
			});
		});

		it('should not double-append token when URL already contains it', async () => {
			mockWebServer.getSecureUrl.mockReturnValue('http://localhost:3000/secret-token');
			vi.mocked(mockTunnelManager.getStatus).mockReturnValue({
				isRunning: true,
				url: 'https://abc.trycloudflare.com/secret-token',
				error: null,
			});

			const handler = handlers.get('tunnel:getStatus');
			const result = await handler!({} as any);

			expect(result.url).toBe('https://abc.trycloudflare.com/secret-token');
		});

		it('should return bare status when tunnel is not running', async () => {
			const mockStatus = { isRunning: false, url: null, error: null };
			vi.mocked(mockTunnelManager.getStatus).mockReturnValue(mockStatus);

			const handler = handlers.get('tunnel:getStatus');
			const result = await handler!({} as any);

			expect(result).toEqual(mockStatus);
		});

		it('should return bare tunnel URL when web server is unavailable', async () => {
			deps.getWebServer = () => null;
			vi.mocked(ipcMain.handle).mockClear();
			handlers.clear();
			vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: Function) => {
				handlers.set(channel, handler);
			});
			registerSystemHandlers(deps);

			vi.mocked(mockTunnelManager.getStatus).mockReturnValue({
				isRunning: true,
				url: 'https://abc.trycloudflare.com',
				error: null,
			});

			const handler = handlers.get('tunnel:getStatus');
			const result = await handler!({} as any);

			expect(result.url).toBe('https://abc.trycloudflare.com');
		});
	});

	// Regression guard: a previous bug had tunnel:start returning a tokenized
	// URL while tunnel:getStatus returned a bare one. The renderer polls
	// getStatus every 500-2000ms, so the bare URL overwrote the good one
	// within seconds, breaking the QR code and remote access. These tests
	// lock in the invariant that both channels agree on the URL.
	describe('tunnel URL consistency between start and getStatus', () => {
		it('tunnel:start and tunnel:getStatus must return the same URL for the same session', async () => {
			mockWebServer.getSecureUrl.mockReturnValue('http://localhost:3000/abc-123-token');
			const bareTunnelUrl = 'https://raise-skins-flickr-wagner.trycloudflare.com';

			vi.mocked(mockTunnelManager.start).mockResolvedValue({
				success: true,
				url: bareTunnelUrl,
			});
			vi.mocked(mockTunnelManager.getStatus).mockReturnValue({
				isRunning: true,
				url: bareTunnelUrl,
				error: null,
			});

			const startHandler = handlers.get('tunnel:start');
			const statusHandler = handlers.get('tunnel:getStatus');

			const startResult = await startHandler!({} as any);
			const statusResult = await statusHandler!({} as any);

			expect(startResult.url).toBe(statusResult.url);
			expect(startResult.url).toBe(`${bareTunnelUrl}/abc-123-token`);
		});

		it('repeated polling of tunnel:getStatus must not drop the token', async () => {
			mockWebServer.getSecureUrl.mockReturnValue('http://localhost:3000/persistent-token');
			const bareTunnelUrl = 'https://xyz.trycloudflare.com';

			vi.mocked(mockTunnelManager.start).mockResolvedValue({
				success: true,
				url: bareTunnelUrl,
			});
			vi.mocked(mockTunnelManager.getStatus).mockReturnValue({
				isRunning: true,
				url: bareTunnelUrl,
				error: null,
			});

			const startHandler = handlers.get('tunnel:start');
			const statusHandler = handlers.get('tunnel:getStatus');

			const startResult = await startHandler!({} as any);
			const expectedUrl = `${bareTunnelUrl}/persistent-token`;
			expect(startResult.url).toBe(expectedUrl);

			// Simulate the renderer's polling loop (useLiveOverlay.ts:131-136).
			// Every call must return the tokenized URL - never the bare one.
			for (let i = 0; i < 5; i++) {
				const pollResult = await statusHandler!({} as any);
				expect(pollResult.url).toBe(expectedUrl);
				expect(pollResult.url).not.toBe(bareTunnelUrl);
			}
		});

		it('tunnel:getStatus URL must always contain the web server security token path', async () => {
			mockWebServer.getSecureUrl.mockReturnValue('http://localhost:3000/mandatory-token');
			vi.mocked(mockTunnelManager.getStatus).mockReturnValue({
				isRunning: true,
				url: 'https://tunnel.trycloudflare.com',
				error: null,
			});

			const handler = handlers.get('tunnel:getStatus');
			const result = await handler!({} as any);

			// The token path is required for the web server to accept the request.
			// Without it, the remote tunnel URL 404s.
			expect(result.url).toMatch(/\/mandatory-token$/);
		});
	});

	describe('devtools:open', () => {
		it('should open devtools on main window', async () => {
			const handler = handlers.get('devtools:open');
			await handler!({} as any);

			expect(mockMainWindow.webContents.openDevTools).toHaveBeenCalled();
		});

		it('should not throw when no main window', async () => {
			deps.getMainWindow = () => null;
			handlers.clear();
			registerSystemHandlers(deps);

			const handler = handlers.get('devtools:open');
			await expect(handler!({} as any)).resolves.not.toThrow();
		});

		it('should not open devtools when window is destroyed', async () => {
			mockMainWindow.isDestroyed.mockReturnValue(true);

			const handler = handlers.get('devtools:open');
			await handler!({} as any);

			expect(mockMainWindow.webContents.openDevTools).not.toHaveBeenCalled();
		});
	});

	describe('devtools:close', () => {
		it('should close devtools on main window', async () => {
			const handler = handlers.get('devtools:close');
			await handler!({} as any);

			expect(mockMainWindow.webContents.closeDevTools).toHaveBeenCalled();
		});

		it('should not throw when no main window', async () => {
			deps.getMainWindow = () => null;
			handlers.clear();
			registerSystemHandlers(deps);

			const handler = handlers.get('devtools:close');
			await expect(handler!({} as any)).resolves.not.toThrow();
		});

		it('should not close devtools when window is destroyed', async () => {
			mockMainWindow.isDestroyed.mockReturnValue(true);

			const handler = handlers.get('devtools:close');
			await handler!({} as any);

			expect(mockMainWindow.webContents.closeDevTools).not.toHaveBeenCalled();
		});
	});

	describe('devtools:toggle', () => {
		it('should close devtools when currently open', async () => {
			mockMainWindow.webContents.isDevToolsOpened.mockReturnValue(true);

			const handler = handlers.get('devtools:toggle');
			await handler!({} as any);

			expect(mockMainWindow.webContents.closeDevTools).toHaveBeenCalled();
			expect(mockMainWindow.webContents.openDevTools).not.toHaveBeenCalled();
		});

		it('should open devtools when currently closed', async () => {
			mockMainWindow.webContents.isDevToolsOpened.mockReturnValue(false);

			const handler = handlers.get('devtools:toggle');
			await handler!({} as any);

			expect(mockMainWindow.webContents.openDevTools).toHaveBeenCalled();
			expect(mockMainWindow.webContents.closeDevTools).not.toHaveBeenCalled();
		});

		it('should not throw when no main window', async () => {
			deps.getMainWindow = () => null;
			handlers.clear();
			registerSystemHandlers(deps);

			const handler = handlers.get('devtools:toggle');
			await expect(handler!({} as any)).resolves.not.toThrow();
		});

		it('should not toggle when window is destroyed', async () => {
			mockMainWindow.isDestroyed.mockReturnValue(true);

			const handler = handlers.get('devtools:toggle');
			await handler!({} as any);

			expect(mockMainWindow.webContents.isDevToolsOpened).not.toHaveBeenCalled();
		});
	});

	describe('updates:check', () => {
		it('should check for updates with current version (stable only by default)', async () => {
			const mockUpdateInfo = {
				hasUpdate: true,
				latestVersion: '2.0.0',
				currentVersion: '1.0.0',
				downloadUrl: 'https://example.com/download',
			};
			vi.mocked(checkForUpdates).mockResolvedValue(mockUpdateInfo);

			const handler = handlers.get('updates:check');
			const result = await handler!({} as any);

			expect(mockApp.getVersion).toHaveBeenCalled();
			expect(checkForUpdates).toHaveBeenCalledWith('1.0.0', false);
			expect(result).toEqual(mockUpdateInfo);
		});

		it('should pass includePrerelease flag to checkForUpdates', async () => {
			const mockUpdateInfo = {
				hasUpdate: true,
				latestVersion: '2.0.0-beta',
				currentVersion: '1.0.0',
			};
			vi.mocked(checkForUpdates).mockResolvedValue(mockUpdateInfo);

			const handler = handlers.get('updates:check');
			const result = await handler!({} as any, true);

			expect(checkForUpdates).toHaveBeenCalledWith('1.0.0', true);
			expect(result).toEqual(mockUpdateInfo);
		});

		it('should return no update available', async () => {
			const mockUpdateInfo = {
				hasUpdate: false,
				latestVersion: '1.0.0',
				currentVersion: '1.0.0',
			};
			vi.mocked(checkForUpdates).mockResolvedValue(mockUpdateInfo);

			const handler = handlers.get('updates:check');
			const result = await handler!({} as any);

			expect(result).toEqual(mockUpdateInfo);
		});
	});

	describe('updates:listRollbackTargets', () => {
		it('lists rollback targets for the running version (stable only by default)', async () => {
			const targets = {
				currentVersion: '1.0.0',
				releases: [],
				releasesUrl: 'https://github.com/RunMaestro/Maestro/releases',
			};
			vi.mocked(listRollbackTargets).mockResolvedValue(targets);

			const handler = handlers.get('updates:listRollbackTargets');
			const result = await handler!({} as any);

			expect(listRollbackTargets).toHaveBeenCalledWith('1.0.0', false);
			expect(result).toEqual(targets);
		});

		it('passes the includePrerelease flag through', async () => {
			vi.mocked(listRollbackTargets).mockResolvedValue({
				currentVersion: '1.0.0',
				releases: [],
				releasesUrl: 'https://github.com/RunMaestro/Maestro/releases',
			});

			const handler = handlers.get('updates:listRollbackTargets');
			await handler!({} as any, true);

			expect(listRollbackTargets).toHaveBeenCalledWith('1.0.0', true);
		});
	});

	describe('updates:setAllowPrerelease', () => {
		it('should enable prerelease updates', async () => {
			const handler = handlers.get('updates:setAllowPrerelease');
			await handler!({} as any, true);

			expect(setAllowPrerelease).toHaveBeenCalledWith(true);
		});

		it('should disable prerelease updates', async () => {
			const handler = handlers.get('updates:setAllowPrerelease');
			await handler!({} as any, false);

			expect(setAllowPrerelease).toHaveBeenCalledWith(false);
		});
	});

	describe('logger:log', () => {
		it('should log debug message', async () => {
			const handler = handlers.get('logger:log');
			await handler!({} as any, 'debug', 'Debug message', 'TestContext', { key: 'value' });

			expect(logger.debug).toHaveBeenCalledWith('Debug message', 'TestContext', { key: 'value' });
		});

		it('should log info message', async () => {
			const handler = handlers.get('logger:log');
			await handler!({} as any, 'info', 'Info message', 'TestContext');

			expect(logger.info).toHaveBeenCalledWith('Info message', 'TestContext', undefined);
		});

		it('should log warn message', async () => {
			const handler = handlers.get('logger:log');
			await handler!({} as any, 'warn', 'Warning message', 'TestContext');

			expect(logger.warn).toHaveBeenCalledWith('Warning message', 'TestContext', undefined);
		});

		it('should log error message', async () => {
			const handler = handlers.get('logger:log');
			await handler!({} as any, 'error', 'Error message', 'TestContext', { error: 'details' });

			expect(logger.error).toHaveBeenCalledWith('Error message', 'TestContext', {
				error: 'details',
			});
		});

		it('should log toast message', async () => {
			const handler = handlers.get('logger:log');
			await handler!({} as any, 'toast', 'Toast message', 'TestContext');

			expect(logger.toast).toHaveBeenCalledWith('Toast message', 'TestContext', undefined);
		});

		it('should log autorun message', async () => {
			const handler = handlers.get('logger:log');
			await handler!({} as any, 'autorun', 'Autorun message', 'TestContext');

			expect(logger.autorun).toHaveBeenCalledWith('Autorun message', 'TestContext', undefined);
		});

		it('should log autorun message with full Auto Run workflow data', async () => {
			const autorunData = {
				documents: ['phase-1.md', 'phase-2.md'],
				totalTasks: 10,
				loopEnabled: true,
				maxLoops: 3,
			};

			const handler = handlers.get('logger:log');
			await handler!({} as any, 'autorun', 'Auto Run started', 'MySession', autorunData);

			expect(logger.autorun).toHaveBeenCalledWith('Auto Run started', 'MySession', autorunData);
		});

		it('should handle unknown log level gracefully via default case', async () => {
			const handler = handlers.get('logger:log');
			await handler!({} as any, 'unknown-level', 'Unknown level message', 'TestContext');

			// Unknown levels fall through to default case which logs as info
			expect(logger.info).toHaveBeenCalledWith(
				'[unknown-level] Unknown level message',
				'TestContext',
				undefined
			);
		});
	});

	describe('logger:getLogs', () => {
		it('should return logs without filter', async () => {
			const mockLogs = [
				{ level: 'info', message: 'Test 1' },
				{ level: 'error', message: 'Test 2' },
			];
			vi.mocked(logger.getLogs).mockReturnValue(mockLogs);

			const handler = handlers.get('logger:getLogs');
			const result = await handler!({} as any);

			expect(logger.getLogs).toHaveBeenCalledWith(undefined);
			expect(result).toEqual(mockLogs);
		});

		it('should return logs with filter', async () => {
			const mockLogs = [{ level: 'error', message: 'Error only' }];
			vi.mocked(logger.getLogs).mockReturnValue(mockLogs);

			const handler = handlers.get('logger:getLogs');
			const result = await handler!({} as any, { level: 'error', limit: 10 });

			expect(logger.getLogs).toHaveBeenCalledWith({
				level: 'error',
				context: undefined,
				limit: 10,
			});
			expect(result).toEqual(mockLogs);
		});

		it('should pass context filter', async () => {
			vi.mocked(logger.getLogs).mockReturnValue([]);

			const handler = handlers.get('logger:getLogs');
			await handler!({} as any, { context: 'MyContext' });

			expect(logger.getLogs).toHaveBeenCalledWith({
				level: undefined,
				context: 'MyContext',
				limit: undefined,
			});
		});
	});

	describe('logger:clearLogs', () => {
		it('should clear all logs', async () => {
			const handler = handlers.get('logger:clearLogs');
			await handler!({} as any);

			expect(logger.clearLogs).toHaveBeenCalled();
		});
	});

	describe('logger:setLogLevel', () => {
		it('should set log level and persist to settings', async () => {
			const handler = handlers.get('logger:setLogLevel');
			await handler!({} as any, 'debug');

			expect(logger.setLogLevel).toHaveBeenCalledWith('debug');
			expect(mockSettingsStore.set).toHaveBeenCalledWith('logLevel', 'debug');
		});

		it('should set error log level', async () => {
			const handler = handlers.get('logger:setLogLevel');
			await handler!({} as any, 'error');

			expect(logger.setLogLevel).toHaveBeenCalledWith('error');
			expect(mockSettingsStore.set).toHaveBeenCalledWith('logLevel', 'error');
		});
	});

	describe('logger:getLogLevel', () => {
		it('should return current log level', async () => {
			vi.mocked(logger.getLogLevel).mockReturnValue('info');

			const handler = handlers.get('logger:getLogLevel');
			const result = await handler!({} as any);

			expect(result).toBe('info');
		});
	});

	describe('logger:setMaxLogBuffer', () => {
		it('should set max log buffer and persist to settings', async () => {
			const handler = handlers.get('logger:setMaxLogBuffer');
			await handler!({} as any, 5000);

			expect(logger.setMaxLogBuffer).toHaveBeenCalledWith(5000);
			expect(mockSettingsStore.set).toHaveBeenCalledWith('maxLogBuffer', 5000);
		});
	});

	describe('logger:getMaxLogBuffer', () => {
		it('should return current max log buffer', async () => {
			vi.mocked(logger.getMaxLogBuffer).mockReturnValue(1000);

			const handler = handlers.get('logger:getMaxLogBuffer');
			const result = await handler!({} as any);

			expect(result).toBe(1000);
		});
	});

	describe('logger:getLogFilePath', () => {
		it('should return log file path', async () => {
			vi.mocked(logger.getLogFilePath).mockReturnValue('/tmp/maestro-debug.log');

			const handler = handlers.get('logger:getLogFilePath');
			const result = await handler!({} as any);

			expect(result).toBe('/tmp/maestro-debug.log');
		});
	});

	describe('logger:isFileLoggingEnabled', () => {
		it('should return file logging status', async () => {
			vi.mocked(logger.isFileLoggingEnabled).mockReturnValue(true);

			const handler = handlers.get('logger:isFileLoggingEnabled');
			const result = await handler!({} as any);

			expect(result).toBe(true);
		});
	});

	describe('logger:enableFileLogging', () => {
		it('should enable file logging', async () => {
			const handler = handlers.get('logger:enableFileLogging');
			await handler!({} as any);

			expect(logger.enableFileLogging).toHaveBeenCalled();
		});
	});

	describe('sync:getDefaultPath', () => {
		it('should return default user data path', async () => {
			mockApp.getPath.mockReturnValue('/Users/test/Library/Application Support/Maestro');

			const handler = handlers.get('sync:getDefaultPath');
			const result = await handler!({} as any);

			expect(mockApp.getPath).toHaveBeenCalledWith('userData');
			expect(result).toBe('/Users/test/Library/Application Support/Maestro');
		});
	});

	describe('sync:getSettings', () => {
		it('should return custom sync path from bootstrap store', async () => {
			mockBootstrapStore.get.mockReturnValue('/custom/sync/path');

			const handler = handlers.get('sync:getSettings');
			const result = await handler!({} as any);

			expect(result).toEqual({ customSyncPath: '/custom/sync/path' });
		});

		it('should return undefined when no custom path set', async () => {
			mockBootstrapStore.get.mockReturnValue(null);

			const handler = handlers.get('sync:getSettings');
			const result = await handler!({} as any);

			expect(result).toEqual({ customSyncPath: undefined });
		});

		it('should return undefined when bootstrap store not available', async () => {
			deps.bootstrapStore = undefined;
			handlers.clear();
			registerSystemHandlers(deps);

			const handler = handlers.get('sync:getSettings');
			const result = await handler!({} as any);

			expect(result).toEqual({ customSyncPath: undefined });
		});
	});

	describe('sync:getCurrentStoragePath', () => {
		it('should return custom path when set', async () => {
			mockBootstrapStore.get.mockReturnValue('/custom/path');

			const handler = handlers.get('sync:getCurrentStoragePath');
			const result = await handler!({} as any);

			expect(result).toBe('/custom/path');
		});

		it('should return default path when no custom path set', async () => {
			mockBootstrapStore.get.mockReturnValue(null);
			mockApp.getPath.mockReturnValue('/default/path');

			const handler = handlers.get('sync:getCurrentStoragePath');
			const result = await handler!({} as any);

			expect(result).toBe('/default/path');
		});

		it('should return default path when bootstrap store not available', async () => {
			deps.bootstrapStore = undefined;
			mockApp.getPath.mockReturnValue('/default/path');
			handlers.clear();
			registerSystemHandlers(deps);

			const handler = handlers.get('sync:getCurrentStoragePath');
			const result = await handler!({} as any);

			expect(result).toBe('/default/path');
		});
	});

	describe('sync:selectSyncFolder', () => {
		it('should open dialog and return selected folder', async () => {
			vi.mocked(dialog.showOpenDialog).mockResolvedValue({
				canceled: false,
				filePaths: ['/iCloud/Maestro'],
			});

			const handler = handlers.get('sync:selectSyncFolder');
			const result = await handler!({} as any);

			expect(dialog.showOpenDialog).toHaveBeenCalledWith(mockMainWindow, {
				properties: ['openDirectory', 'createDirectory'],
				title: 'Select Settings Folder',
				message:
					'Choose a folder for Maestro settings. Use a synced folder (iCloud Drive, Dropbox, OneDrive) to share settings across devices.',
			});
			expect(result).toBe('/iCloud/Maestro');
		});

		it('should return null when dialog cancelled', async () => {
			vi.mocked(dialog.showOpenDialog).mockResolvedValue({
				canceled: true,
				filePaths: [],
			});

			const handler = handlers.get('sync:selectSyncFolder');
			const result = await handler!({} as any);

			expect(result).toBeNull();
		});

		it('should return null when no main window', async () => {
			deps.getMainWindow = () => null;
			handlers.clear();
			registerSystemHandlers(deps);

			const handler = handlers.get('sync:selectSyncFolder');
			const result = await handler!({} as any);

			expect(result).toBeNull();
		});
	});

	describe('sync:setCustomPath', () => {
		it('should return error when bootstrap store not available', async () => {
			deps.bootstrapStore = undefined;
			handlers.clear();
			registerSystemHandlers(deps);

			const handler = handlers.get('sync:setCustomPath');
			const result = await handler!({} as any, '/new/path');

			expect(result).toEqual({
				success: false,
				error: 'Bootstrap store not available',
			});
		});

		it('should return success when paths are the same', async () => {
			mockBootstrapStore.get.mockReturnValue('/same/path');
			mockApp.getPath.mockReturnValue('/default/path');

			const handler = handlers.get('sync:setCustomPath');
			const result = await handler!({} as any, '/same/path');

			expect(result).toEqual({ success: true, migrated: 0 });
		});

		it('should return success when resetting to default path that is current', async () => {
			mockBootstrapStore.get.mockReturnValue(null);
			mockApp.getPath.mockReturnValue('/default/path');

			const handler = handlers.get('sync:setCustomPath');
			const result = await handler!({} as any, null);

			expect(result).toEqual({ success: true, migrated: 0 });
		});

		it('should create target directory if it does not exist', async () => {
			mockBootstrapStore.get.mockReturnValue(null);
			mockApp.getPath.mockReturnValue('/default/path');
			vi.mocked(fsSync.existsSync).mockReturnValue(false);
			vi.mocked(fsSync.mkdirSync).mockImplementation(() => undefined);

			const handler = handlers.get('sync:setCustomPath');
			await handler!({} as any, '/new/path');

			expect(fsSync.mkdirSync).toHaveBeenCalledWith('/new/path', { recursive: true });
		});

		it('should return error when cannot create directory', async () => {
			mockBootstrapStore.get.mockReturnValue(null);
			mockApp.getPath.mockReturnValue('/default/path');
			vi.mocked(fsSync.existsSync).mockReturnValue(false);
			vi.mocked(fsSync.mkdirSync).mockImplementation(() => {
				throw new Error('Permission denied');
			});

			const handler = handlers.get('sync:setCustomPath');
			const result = await handler!({} as any, '/protected/path');

			expect(result).toEqual({
				success: false,
				error: 'Cannot create directory: /protected/path',
			});
		});

		it('should reject a path inside the install directory (#1875)', async () => {
			mockBootstrapStore.get.mockReturnValue(null);
			const exe = path.join(path.resolve('/apps/Maestro'), 'Maestro.exe');
			mockApp.getPath.mockImplementation((name: string) =>
				name === 'exe' ? exe : '/default/path'
			);

			const handler = handlers.get('sync:setCustomPath');
			const result = await handler!({} as any, path.join(path.dirname(exe), 'storage'));

			expect(result).toEqual({ success: false, error: INSTALL_DIR_SYNC_PATH_ERROR });
			expect(fsSync.mkdirSync).not.toHaveBeenCalled();
			expect(fsSync.copyFileSync).not.toHaveBeenCalled();
			expect(mockBootstrapStore.set).not.toHaveBeenCalled();
		});

		it('should migrate settings files to new location', async () => {
			mockBootstrapStore.get.mockReturnValue(null);
			mockApp.getPath.mockReturnValue('/default/path');

			// Target directory exists
			vi.mocked(fsSync.existsSync).mockImplementation((path: any) => {
				if (path === '/new/path') return true;
				// Source files exist (handle both forward and back slashes)
				const normalizedPath = path.replace(/\\/g, '/');
				if (normalizedPath.startsWith('/default/path/')) return true;
				return false;
			});

			const handler = handlers.get('sync:setCustomPath');
			const result = await handler!({} as any, '/new/path');

			expect(result.success).toBe(true);
			expect(result.migrated).toBeGreaterThan(0);
			expect(result.requiresRestart).toBe(true);
			expect(mockBootstrapStore.set).toHaveBeenCalledWith('customSyncPath', '/new/path');
		});

		it('should backup existing destination files', async () => {
			mockBootstrapStore.get.mockReturnValue(null);
			mockApp.getPath.mockReturnValue('/default/path');

			// All files exist in both locations with different content
			vi.mocked(fsSync.existsSync).mockReturnValue(true);
			vi.mocked(fsSync.readFileSync).mockImplementation((path: any) => {
				if (path.startsWith('/default/path')) return 'source content';
				return 'different content';
			});

			const handler = handlers.get('sync:setCustomPath');
			await handler!({} as any, '/new/path');

			// Should have created backups
			expect(fsSync.copyFileSync).toHaveBeenCalled();
		});

		it('should delete customSyncPath when setting to null', async () => {
			mockBootstrapStore.get.mockReturnValue('/custom/path');
			mockApp.getPath.mockReturnValue('/default/path');
			vi.mocked(fsSync.existsSync).mockReturnValue(true);

			const handler = handlers.get('sync:setCustomPath');
			await handler!({} as any, null);

			expect(mockBootstrapStore.delete).toHaveBeenCalledWith('customSyncPath');
		});

		it('should clean up legacy iCloudSyncEnabled flag', async () => {
			mockBootstrapStore.get.mockImplementation((key: string) => {
				if (key === 'customSyncPath') return null;
				if (key === 'iCloudSyncEnabled') return true;
				return null;
			});
			mockApp.getPath.mockReturnValue('/default/path');
			vi.mocked(fsSync.existsSync).mockReturnValue(true);

			const handler = handlers.get('sync:setCustomPath');
			await handler!({} as any, '/new/path');

			expect(mockBootstrapStore.delete).toHaveBeenCalledWith('iCloudSyncEnabled');
		});

		it('should handle file migration errors gracefully', async () => {
			mockBootstrapStore.get.mockReturnValue(null);
			mockApp.getPath.mockReturnValue('/default/path');
			vi.mocked(fsSync.existsSync).mockReturnValue(true);
			vi.mocked(fsSync.readFileSync).mockReturnValue('content');
			vi.mocked(fsSync.copyFileSync).mockImplementation(() => {
				throw new Error('Copy failed');
			});

			const handler = handlers.get('sync:setCustomPath');
			const result = await handler!({} as any, '/new/path');

			expect(result.success).toBe(false);
			expect(result.errors).toBeDefined();
			expect(result.errors!.length).toBeGreaterThan(0);
		});
	});
});
