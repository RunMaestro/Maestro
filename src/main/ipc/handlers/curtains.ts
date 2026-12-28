/**
 * Curtains IPC (`curtains:*`).
 *
 * Thin pass-throughs to the one controller in src/main/curtains.ts, which
 * `maestro-cli curtains` reaches over the WS bridge as well. Every change is
 * broadcast to every window and every browser client.
 */

import { BrowserWindow, ipcMain } from 'electron';
import { createHandlerOpts, withIpcErrorLogging } from '../../utils/ipcHandler';
import { createSafeSend } from '../../utils/safe-send';
import {
	createCurtainsController,
	getCurtainsController,
	setCurtainsController,
	type CurtainsController,
} from '../../curtains';
import type { CurtainsState } from '../../../shared/curtains';

const opts = createHandlerOpts('[Curtains]');

function controller(): CurtainsController {
	let current = getCurtainsController();
	if (!current) {
		current = createCurtainsController(createSafeSend(() => BrowserWindow.getAllWindows()));
		setCurtainsController(current);
	}
	return current;
}

export function registerCurtainsHandlers(): void {
	// Create the controller now so the WS bridge finds it before any window asks.
	controller();
	ipcMain.handle(
		'curtains:getState',
		withIpcErrorLogging(
			opts('getState'),
			async (): Promise<CurtainsState> => controller().getState()
		)
	);
	ipcMain.handle(
		'curtains:setClosed',
		withIpcErrorLogging(
			opts('setClosed'),
			async (closed: unknown): Promise<CurtainsState> =>
				controller().run(closed === true ? 'close' : 'open')
		)
	);
	ipcMain.handle(
		'curtains:toggle',
		withIpcErrorLogging(
			opts('toggle'),
			async (): Promise<CurtainsState> => controller().run('toggle')
		)
	);
}
