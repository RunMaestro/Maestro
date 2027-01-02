/**
 * Browser Session IPC Handlers
 *
 * Provides IPC handlers for clearing per-partition browsing data
 * (cookies, storage, cache) of embedded browser tabs.
 *
 * Usage:
 * - window.maestro.browserSession.clearSessionData(partition)
 * - window.maestro.browserSession.tunnelPrepare(partition), tunnelRetry, tunnelIcon: loading a
 *   remote agent's tab through its machine (src/main/browser-tunnel/)
 */

import { ipcMain, session } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { logger } from '../../utils/logger';
import { isAllowedBrowserTabPartition } from '../../../shared/browserTabPartition';
import type { BrowserTunnelStatus } from '../../../shared/browserTunnel';
import {
	configureBrowserTunnels,
	fetchBrowserPartitionIcon,
	prepareBrowserPartition,
	retryBrowserTunnel,
} from '../../browser-tunnel';
import type { SafeSendFn } from '../../utils/safe-send';

const LOG_CONTEXT = '[BrowserSession]';

// clearSessionData is validated against the FULL minted partition shape (see
// src/shared/browserTabPartition.ts), shared with the will-attach-webview gate
// in window-manager.ts and the renderer-side minting in
// src/renderer/utils/browserTabPersistence.ts. Anything else (the default
// session, other persist: partitions, malformed keys) is rejected so a
// misbehaving caller cannot wipe unrelated storage.

/**
 * Register all browser session IPC handlers.
 *
 * Handlers:
 * - browser:clearSessionData - Clear all storage data and cache for a browser tab partition
 * - browser:tunnelPrepare - Put a tab's route in place before its page mounts
 * - browser:tunnelRetry - Dial the machine behind a tab again now
 * - browser:tunnelIcon - A tab's icon, fetched the way its page was
 *
 * `browser:tunnelStatus` goes out whenever the status of a tab's tunnel changes.
 */
export function registerBrowserSessionHandlers(deps: { safeSend: SafeSendFn }): void {
	configureBrowserTunnels((event) => deps.safeSend('browser:tunnelStatus', event));

	// The app window, or a web client over the bridge (its event has no sender): never a page.
	const tunnelPartition = (event: IpcMainInvokeEvent, partition: unknown): string => {
		const overBridge = (event as { type?: string }).type === 'bridge';
		if (!overBridge && event.sender.getType() !== 'window') {
			throw new Error('Not allowed from this context');
		}
		if (typeof partition !== 'string' || !isAllowedBrowserTabPartition(partition)) {
			throw new Error('Invalid browser tab partition');
		}
		return partition;
	};
	ipcMain.handle(
		'browser:tunnelPrepare',
		(event, partition: unknown): Promise<BrowserTunnelStatus> =>
			prepareBrowserPartition(tunnelPartition(event, partition))
	);
	ipcMain.handle(
		'browser:tunnelRetry',
		(event, partition: unknown): Promise<BrowserTunnelStatus> =>
			retryBrowserTunnel(tunnelPartition(event, partition))
	);
	ipcMain.handle(
		'browser:tunnelIcon',
		(event, partition: unknown, url: unknown): Promise<string | null> =>
			fetchBrowserPartitionIcon(tunnelPartition(event, partition), String(url))
	);

	// Clear storage data (cookies, localStorage, IndexedDB, ...) and HTTP cache
	// for a single browser tab partition. Destructive, so the handler validates
	// the SENDER too: only a top-level window webContents (the trusted app
	// renderer) may invoke it: a webview guest that somehow reached ipcRenderer
	// is rejected outright.
	ipcMain.handle(
		'browser:clearSessionData',
		async (
			event: IpcMainInvokeEvent,
			partition: string
		): Promise<{ ok: boolean; error?: string }> => {
			if (event.sender.getType() !== 'window') {
				logger.warn(
					`${LOG_CONTEXT} clearSessionData rejected: sender type '${event.sender.getType()}' is not a window`,
					'BrowserSession'
				);
				return { ok: false, error: 'Not allowed from this context' };
			}
			if (typeof partition !== 'string' || !isAllowedBrowserTabPartition(partition)) {
				return { ok: false, error: 'Invalid browser tab partition' };
			}

			try {
				const tabSession = session.fromPartition(partition);
				await tabSession.clearStorageData();
				await tabSession.clearCache();
				return { ok: true };
			} catch (error) {
				logger.error(
					`${LOG_CONTEXT} clearSessionData failed: ${error instanceof Error ? error.message : String(error)}`,
					'BrowserSession'
				);
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		}
	);
}
