/**
 * The hand-over window: what opens instead of the app when a headless host has the data directory.
 *
 * It runs before the backend is imported (`bootstrap.ts`), so no store is open and nothing here may
 * open one: the theme is read from the settings file, never written. Once the directory is free the
 * app restarts, because `index.ts` must register its schemes and switches before Electron is ready
 * and this window needed Electron ready.
 */

import * as fs from 'fs';
import * as path from 'path';
import { app, BrowserWindow, dialog, ipcMain } from 'electron';

import { ATTACH_HOST_FLAG } from '../../shared/hostAttach';
import {
	TAKEOVER_ACTIONS,
	type TakeoverAction,
	type TakeoverView,
} from '../../shared/hostTakeover';
import { requestHostStatus, requestHostStop } from '../../shared/maestro-lib/client/host-control';
import { resolveMaestroPaths } from '../../shared/maestro-lib/paths/resolve';
import {
	acquireDataDirLock,
	readLiveCliServer,
	type DataDirLock,
} from '../../shared/maestro-lib/runtime/data-dir-lock';
import {
	clearTakeover,
	reserveTakeover,
} from '../../shared/maestro-lib/runtime/takeover-reservation';
import { errorText } from '../../shared/serializeError';
import { wordmarkSvg } from '../../shared/wordmark';
import { resolveLinuxWindowIconPath } from '../app-lifecycle/app-icon';
import { attachedProfileDir } from '../app-lifecycle/attached-profile';
import type { DataDirHolder } from '../app-lifecycle/data-dir-guard';
import { DEMO_SHOW_INACTIVE } from '../constants';
import { getThemeById, THEMES, type ThemeColors } from '../themes';
import { resolveAppImagePath } from '../utils/app-image';
import { logger } from '../utils/logger';
import { createTakeoverController } from './controller';

const LOG_CONTEXT = 'HostTakeover';
const WIDTH = 460;
const MIN_HEIGHT = 170;
const MAX_HEIGHT = 720;

/** The user's theme, read without opening the settings store. */
function readThemeColors(settingsFile: string): ThemeColors {
	try {
		const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8')) as {
			activeThemeId?: unknown;
			customThemeColors?: Partial<ThemeColors>;
		};
		const id = typeof settings.activeThemeId === 'string' ? settings.activeThemeId : '';
		const theme = getThemeById(id);
		if (theme) {
			return id === 'custom' ? { ...theme.colors, ...settings.customThemeColors } : theme.colors;
		}
	} catch {
		// No settings yet, or not readable now: the default theme.
	}
	return THEMES.dracula.colors;
}

/** Restart as the app proper. The new process starts once this one is gone. */
function relaunch(attach = false): void {
	const execPath =
		process.platform === 'win32'
			? process.env.PORTABLE_EXECUTABLE_FILE
			: (resolveAppImagePath() ?? undefined);
	const args = process.argv.slice(1).filter((arg) => arg !== ATTACH_HOST_FLAG);
	if (attach) args.push(ATTACH_HOST_FLAG);
	app.relaunch({ args, ...(execPath ? { execPath } : {}) });
}

export async function runHostTakeover(userDataDir: string, holder: DataDirHolder): Promise<void> {
	if (!app.requestSingleInstanceLock()) {
		// The window is already open, in another launch of the app: that one comes forward.
		app.exit(0);
		return;
	}
	// A desktop already runs beside this host: bring it forward (its own instance lock does that).
	// An unpackaged build takes no such lock, so there this would only open a second one.
	const attached = resolveMaestroPaths({
		env: { MAESTRO_USER_DATA: attachedProfileDir(userDataDir) },
	});
	if (app.isPackaged && readLiveCliServer(attached)) {
		relaunch(true);
		app.exit(0);
		return;
	}
	await app.whenReady();
	const paths = resolveMaestroPaths({ env: { MAESTRO_USER_DATA: userDataDir } });
	const window = new BrowserWindow({
		width: WIDTH,
		height: MIN_HEIGHT,
		show: false,
		frame: false,
		resizable: false,
		maximizable: false,
		fullscreenable: false,
		title: 'Maestro',
		icon: resolveLinuxWindowIconPath(),
		backgroundColor: readThemeColors(paths.settingsFile).bgMain,
		webPreferences: {
			preload: path.join(__dirname, '..', 'host-takeover-preload.js'),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
		},
	});
	window.setMenu(null);
	window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
	window.webContents.on('will-navigate', (event) => event.preventDefault());
	app.on('second-instance', () => {
		if (window.isMinimized()) window.restore();
		window.focus();
	});

	let view: TakeoverView = { phase: 'taking-over' };
	let lock: DataDirLock | undefined;
	let done = false;
	const leave = (): void => {
		done = true;
		lock?.release();
		app.exit(0);
	};

	const controller = createTakeoverController(holder, {
		requestStop: (input) => requestHostStop(userDataDir, input),
		requestStatus: () => requestHostStatus(userDataDir),
		tryClaim: () => {
			if (lock) return true;
			const result = acquireDataDirLock(paths, 'desktop');
			if (result.ok) lock = result.lock;
			return result.ok;
		},
		reserve: () => {
			try {
				reserveTakeover(userDataDir);
			} catch (error) {
				// The takeover still works; another machine could only win the short gap.
				logger.warn(`Could not reserve the data directory: ${errorText(error)}`, LOG_CONTEXT);
			}
		},
		unreserve: () => clearTakeover(userDataDir),
		show: (next) => {
			view = next;
			if (!window.isDestroyed()) window.webContents.send('host-takeover:view', next);
		},
		open: () => {
			logger.info('The headless host handed the data directory over', LOG_CONTEXT);
			relaunch();
			leave();
		},
		attach: () => {
			logger.info('Opening beside the headless host', LOG_CONTEXT);
			relaunch(true);
			leave();
		},
		quit: leave,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now: () => Date.now(),
	});

	// Closed any other way (Cmd+Q, the Dock): the same as leaving the host running.
	window.on('closed', () => {
		if (!done) controller.act('quit');
	});
	ipcMain.handle('host-takeover:load', () => ({
		view,
		colors: readThemeColors(paths.settingsFile),
		wordmark: wordmarkSvg(),
	}));
	ipcMain.handle('host-takeover:act', (_event, action: unknown) => {
		if (TAKEOVER_ACTIONS.includes(action as TakeoverAction)) {
			controller.act(action as TakeoverAction);
		}
	});
	ipcMain.handle('host-takeover:fit', (_event, height: unknown) => {
		if (typeof height !== 'number' || !Number.isFinite(height) || window.isDestroyed()) return;
		const fitted = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, height)));
		const bounds = window.getBounds();
		if (bounds.height !== fitted) {
			// Grown from its middle, so the card does not walk down the screen.
			window.setBounds({
				...bounds,
				y: Math.max(0, bounds.y - Math.round((fitted - bounds.height) / 2)),
				height: fitted,
			});
		}
		if (window.isVisible()) return;
		if (DEMO_SHOW_INACTIVE) window.showInactive();
		else window.show();
	});

	try {
		await window.loadFile(path.join(__dirname, '..', 'host-takeover.html'));
	} catch (error) {
		if (done) return;
		logger.error(`The hand-over window did not load: ${errorText(error)}`, LOG_CONTEXT);
		dialog.showErrorBox(
			'Maestro is running in the background',
			`A headless Maestro (pid ${holder.pid}) has this data directory. Stop it with \`maestro-cli host stop --wait\`, then open Maestro again.`
		);
		leave();
		return;
	}
	controller.start();
}
