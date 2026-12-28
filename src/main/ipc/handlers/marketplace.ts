/**
 * Marketplace IPC Handlers
 *
 * Thin IPC wrappers around the marketplace service. The heavy lifting
 * (cache, fetch, merge, import) lives in
 * `src/main/services/marketplace-service.ts` so the web-server (mobile
 * clients) can reuse the exact same logic.
 *
 * Cache Strategy:
 * - Manifest is cached locally with 6-hour TTL
 * - Individual documents are fetched on-demand (not cached)
 * - Force refresh bypasses cache and fetches fresh data
 */

import { ipcMain, App, BrowserWindow } from 'electron';
import { logger } from '../../utils/logger';
import { createIpcHandler, createHandlerOpts } from '../../utils/ipcHandler';
import { createSafeSend } from '../../utils/safe-send';
import { isFetchUnreachableError } from '../../utils/fetchWithTimeout';
import { getSshRemoteById } from '../../stores';
import { MarketplaceFetchError, MarketplaceImportError } from '../../../shared/marketplace-types';
import {
	getMarketplaceManifest,
	refreshMarketplaceManifest,
	getMarketplaceDocument,
	getMarketplaceReadme,
	importMarketplacePlaybook,
	createLocalManifestWatcher,
} from '../../services/marketplace-service';

const LOG_CONTEXT = '[Marketplace]';

export interface MarketplaceHandlerDependencies {
	app: App;
	/** Main window getter, used to bridge manifest-change pushes to web clients */
	getMainWindow?: () => BrowserWindow | null;
}

let manifestWatcher: { stop: () => void } | undefined;

/**
 * The marketplace service words its failures for the user (offline, a missing document, an
 * incompatible playbook), and has already reported the ones it caught on the way.
 */
function isExpectedMarketplaceError(error: unknown): boolean {
	return (
		error instanceof MarketplaceFetchError ||
		error instanceof MarketplaceImportError ||
		isFetchUnreachableError(error) ||
		(error instanceof Error && error.message.startsWith('SSH remote not found or disabled: '))
	);
}

const handlerOpts = createHandlerOpts(LOG_CONTEXT, true, {
	isExpectedError: isExpectedMarketplaceError,
});

/**
 * Register all Marketplace-related IPC handlers.
 */
export function registerMarketplaceHandlers(deps: MarketplaceHandlerDependencies): void {
	const { app, getMainWindow } = deps;
	const safeSend = createSafeSend(getMainWindow ?? (() => null));

	// Setup hot reload watcher for local manifest
	manifestWatcher?.stop();
	manifestWatcher = createLocalManifestWatcher(app, () => {
		logger.info('Local manifest changed, broadcasting refresh event', LOG_CONTEXT);
		// safeSend reaches the desktop renderer (when alive) and always fans out
		// to web-desktop bridge clients, so mobile/web users see the refresh too.
		safeSend('marketplace:manifestChanged');
	});

	app.on('will-quit', () => {
		manifestWatcher?.stop();
		manifestWatcher = undefined;
	});

	// marketplace:getManifest - Get manifest (from cache if valid, else fetch)
	ipcMain.handle(
		'marketplace:getManifest',
		createIpcHandler(handlerOpts('getManifest'), async () => {
			const result = await getMarketplaceManifest(app);
			return { ...result };
		})
	);

	// marketplace:refreshManifest - Force refresh (bypass cache)
	ipcMain.handle(
		'marketplace:refreshManifest',
		createIpcHandler(handlerOpts('refreshManifest'), async () => {
			logger.info('Force refreshing manifest (bypass cache)', LOG_CONTEXT);
			return refreshMarketplaceManifest(app);
		})
	);

	// marketplace:getDocument - Fetch a single document
	ipcMain.handle(
		'marketplace:getDocument',
		createIpcHandler(handlerOpts('getDocument'), async (playbookPath: string, filename: string) => {
			return getMarketplaceDocument(playbookPath, filename);
		})
	);

	// marketplace:getReadme - Fetch README for a playbook
	ipcMain.handle(
		'marketplace:getReadme',
		createIpcHandler(handlerOpts('getReadme'), async (playbookPath: string) => {
			return getMarketplaceReadme(playbookPath);
		})
	);

	// marketplace:importPlaybook - Import a playbook (local or remote via SSH)
	ipcMain.handle(
		'marketplace:importPlaybook',
		createIpcHandler(
			handlerOpts('importPlaybook'),
			async (
				playbookId: string,
				targetFolderName: string,
				autoRunFolderPath: string,
				sessionId: string,
				sshRemoteId?: string
			) => {
				const candidateRemote = sshRemoteId ? getSshRemoteById(sshRemoteId) : undefined;
				const sshConfig = candidateRemote?.enabled ? candidateRemote : undefined;
				// Fail loudly when the user opted into SSH but the remote
				// can't be resolved - silently importing locally would land
				// the playbook on the wrong host (mirrors the SSH spawn
				// pattern in CLAUDE.md: never silently downgrade to local).
				if (sshRemoteId && !sshConfig) {
					throw new Error(`SSH remote not found or disabled: ${sshRemoteId}`);
				}
				const result = await importMarketplacePlaybook({
					app,
					playbookId,
					targetFolderName,
					autoRunFolderPath,
					sessionId,
					sshConfig,
				});
				return { ...result };
			}
		)
	);

	logger.debug(`${LOG_CONTEXT} Marketplace IPC handlers registered`);
}
