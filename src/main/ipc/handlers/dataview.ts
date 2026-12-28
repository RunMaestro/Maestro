/**
 * Dataview IPC (`dataview:*`, D2, DV-7, DV-14).
 *
 * Thin pass-throughs to the one DataviewService: each handler body is a service request method, and the
 * CLI's WS verbs call the same methods. Main resolves the agent's cwd and SSH remote from its id, so a
 * request never names a host. The DQL channels are on the web bridge's allowlist
 * (`src/main/web-server/handlers/bridgeDenyList.ts`), so the browser build runs DQL too; the DataviewJS
 * channels (`jsSnapshot`, `readInRoot`, `jsRoot`, `jsRunOnce`) and the trust channels (`trustedRoots`,
 * `trust`, `untrust`) are not, since DataviewJS is desktop only (DV-14). The CLI edits trust over its own
 * WS verb, which calls the same service methods.
 *
 * Gate (D3): the service's request methods refuse while the `dataview` Encore Feature is off, with the
 * readable `encoreDisabledMessage('dataview')` text, so these handlers and the WS bridge refuse alike
 * and no root opens.
 *
 * `dataview:changed` goes out through the all-windows `safeSend`, which also reaches bridge clients:
 * File Preview can sit in a secondary window.
 */

import { ipcMain, type BrowserWindow } from 'electron';
import { createHandlerOpts, withIpcErrorLogging } from '../../utils/ipcHandler';
import { setDataviewJsServingCheck } from '../../dataview/guest-host';
import { getSettingsStore } from '../../stores/getters';
import { isEncoreFeatureEnabled } from '../../../shared/encoreFeatureDefaults';
import type { SafeSendFn } from '../../utils/safe-send';
import { requestFromRenderer } from '../../web-server/callbacks/remoteRequest';
import type {
	DataviewInlineQueryRequest,
	DataviewJsRootRequest,
	DataviewJsSnapshotRequest,
	DataviewNoteRefreshOutcome,
	DataviewNoteRefreshRequest,
	DataviewNoteRefreshResponse,
	DataviewNoteRenderRequest,
	DataviewQueryRequest,
	DataviewNoteEmbedRequest,
	DataviewReadInRootRequest,
	OpenInObsidianRequest,
	DataviewRebuildRequest,
	DataviewRenderCacheCheckRequest,
	DataviewRenderCacheKey,
	DataviewRenderCachePutRequest,
	DataviewStatusRequest,
	DataviewTrustRequest,
} from '../../../shared/dataview';

const LOG_CONTEXT = '[Dataview]';

/** How long the renderer may take to refresh a note. Under the CLI's own two minutes, so its error arrives. */
export const DATAVIEW_REFRESH_NOTE_TIMEOUT_MS = 110_000;

export interface DataviewHandlerDependencies {
	safeSend: SafeSendFn;
	/** The main window, which refreshes a note for the CLI. */
	getMainWindow: () => BrowserWindow | null;
}

type DataviewServiceModule = typeof import('../../dataview/dataview-service');
type DataviewService = ReturnType<DataviewServiceModule['getDataviewService']>;

const opts = createHandlerOpts(LOG_CONTEXT);

let safeSendSink: SafeSendFn | null = null;
let mainWindowOf: () => BrowserWindow | null = () => null;
let wiredService: DataviewService | null = null;
let wiredServicePromise: Promise<DataviewService> | null = null;
let listenersWiredForService: DataviewService | null = null;

function wireServiceListenersOnce(instance: DataviewService): void {
	if (!safeSendSink || listenersWiredForService === instance) return;
	listenersWiredForService = instance;
	// DV-7: every open index's changes, to every window and bridge client.
	instance.onChange((event) => safeSendSink?.('dataview:changed', event));
	// A trust edit is a settings write main made itself, which the settings file watcher ignores, so tell
	// every window to reload settings: the open settings list and every `dataviewjs` block follow it.
	instance.onTrustedRootsChange(() => safeSendSink?.('settings:externalChange'));
}

/**
 * Shared lazy accessor for DataviewService used by both desktop IPC and CLI
 * WebSocket handlers. Guarantees `onChange` and `onTrustedRootsChange`
 * renderer notification listeners are installed once before either surface
 * operates on the service.
 */
export function ensureDataviewService(): Promise<DataviewService> {
	if (wiredService) {
		wireServiceListenersOnce(wiredService);
		return Promise.resolve(wiredService);
	}
	if (!wiredServicePromise) {
		wiredServicePromise = import('../../dataview/dataview-service')
			.then(({ getDataviewService }) => {
				const instance = getDataviewService();
				wiredService = instance;
				wireServiceListenersOnce(instance);
				return instance;
			})
			.catch((err) => {
				wiredServicePromise = null;
				throw err;
			});
	}
	return wiredServicePromise;
}

/**
 * Run every Dataview block of a note again and answer its new render times (`maestro-cli dataview refresh`).
 * The main window runs them, through the same code as the refresh button in File Preview, because DataviewJS runs
 * in its guests only. The note need not be open.
 */
export async function refreshDataviewNote(
	request: DataviewNoteRenderRequest
): Promise<DataviewNoteRefreshResponse> {
	const service = await ensureDataviewService();
	const note: DataviewNoteRefreshRequest = service.locateNoteFile(request);
	const win = mainWindowOf();
	if (!win || win.isDestroyed()) {
		throw new Error('Dataview: a refresh needs the Maestro window, and none is open.');
	}
	const outcome = await requestFromRenderer<DataviewNoteRefreshOutcome>(
		win,
		'dataview:refreshNote',
		{
			args: [note],
			timeoutMs: DATAVIEW_REFRESH_NOTE_TIMEOUT_MS,
			fallback: { error: 'Dataview: the Maestro window did not finish the refresh.', problems: [] },
		}
	);
	if (outcome.error) throw new Error(outcome.error);
	return { ...(await service.noteRenderStatus(request)), problems: outcome.problems };
}

/** Test-only reset for isolated unit tests that mock DataviewService per test. */
export function __resetDataviewServiceAccessorForTests(): void {
	safeSendSink = null;
	mainWindowOf = () => null;
	wiredService = null;
	wiredServicePromise = null;
	listenersWiredForService = null;
}

export function registerDataviewHandlers(deps: DataviewHandlerDependencies): void {
	safeSendSink = deps.safeSend;
	mainWindowOf = deps.getMainWindow;
	wiredService = null;
	wiredServicePromise = null;
	listenersWiredForService = null;

	ipcMain.handle(
		'dataview:query',
		withIpcErrorLogging(opts('query'), async (request: DataviewQueryRequest) =>
			(await ensureDataviewService()).query(request)
		)
	);
	ipcMain.handle(
		'dataview:queryInline',
		withIpcErrorLogging(opts('queryInline'), async (request: DataviewInlineQueryRequest) =>
			(await ensureDataviewService()).queryInline(request)
		)
	);
	ipcMain.handle(
		'dataview:noteEmbed',
		withIpcErrorLogging(opts('noteEmbed'), async (request: DataviewNoteEmbedRequest) =>
			(await ensureDataviewService()).noteEmbed(request)
		)
	);
	// Opens an app on this computer, so it is not on the web bridge's allowlist.
	ipcMain.handle(
		'dataview:openInObsidian',
		withIpcErrorLogging(opts('openInObsidian'), async (request: OpenInObsidianRequest) =>
			(await ensureDataviewService()).openInObsidian(request)
		)
	);
	ipcMain.handle(
		'dataview:status',
		withIpcErrorLogging(opts('status'), async (request?: DataviewStatusRequest) =>
			(await ensureDataviewService()).indexStatus(request ?? {})
		)
	);
	ipcMain.handle(
		'dataview:rebuild',
		withIpcErrorLogging(opts('rebuild'), async (request: DataviewRebuildRequest) =>
			(await ensureDataviewService()).rebuildIndex(request)
		)
	);
	// The render cache: desktop only, so no channel of it is on the web bridge's allowlist. A cached
	// `dataviewjs` output is HTML the desktop paints into its guest, which a browser client must not write.
	ipcMain.handle(
		'dataview:renderCacheGet',
		withIpcErrorLogging(opts('renderCacheGet'), async (request: DataviewRenderCacheKey) =>
			(await ensureDataviewService()).renderCacheGet(request)
		)
	);
	ipcMain.handle(
		'dataview:renderCachePut',
		withIpcErrorLogging(opts('renderCachePut'), async (request: DataviewRenderCachePutRequest) =>
			(await ensureDataviewService()).renderCachePut(request)
		)
	);
	ipcMain.handle(
		'dataview:renderCacheCheck',
		withIpcErrorLogging(
			opts('renderCacheCheck'),
			async (request: DataviewRenderCacheCheckRequest) =>
				(await ensureDataviewService()).renderCacheCheck(request)
		)
	);
	// DataviewJS (D4): desktop only, so neither channel is on the web bridge's allowlist. The service
	// refuses both unless DataviewJS is on and the root trusted, and re-checks every path in main.
	ipcMain.handle(
		'dataview:jsSnapshot',
		withIpcErrorLogging(opts('jsSnapshot'), async (request: DataviewJsSnapshotRequest) =>
			(await ensureDataviewService()).jsSnapshot(request)
		)
	);
	ipcMain.handle(
		'dataview:readInRoot',
		withIpcErrorLogging(opts('readInRoot'), async (request: DataviewReadInRootRequest) =>
			(await ensureDataviewService()).readInRoot(request)
		)
	);

	// The trust gate (D3, DV-12): a block's root and its "Run once" grant, then the trust list the settings
	// UI and a block's "Always trust this vault" edit (the CLI reaches the same methods over WS).
	ipcMain.handle(
		'dataview:jsRoot',
		withIpcErrorLogging(opts('jsRoot'), async (request: DataviewJsRootRequest) =>
			(await ensureDataviewService()).jsRoot(request)
		)
	);
	ipcMain.handle(
		'dataview:jsRunOnce',
		withIpcErrorLogging(opts('jsRunOnce'), async (request: DataviewJsRootRequest) =>
			(await ensureDataviewService()).grantJsRunOnce(request)
		)
	);
	ipcMain.handle(
		'dataview:trustedRoots',
		withIpcErrorLogging(opts('trustedRoots'), async () =>
			(await ensureDataviewService()).trustedRootList()
		)
	);
	ipcMain.handle(
		'dataview:trust',
		withIpcErrorLogging(opts('trust'), async (request: DataviewTrustRequest) =>
			(await ensureDataviewService()).trustRoot(request)
		)
	);
	ipcMain.handle(
		'dataview:untrust',
		withIpcErrorLogging(opts('untrust'), async (request: DataviewTrustRequest) =>
			(await ensureDataviewService()).untrustRoot(request)
		)
	);

	// The guest host serves and attaches DataviewJS guests only while this says yes (default deny).
	// Avoids loading or instantiating DataviewService on cold boot while still answering accurately.
	setDataviewJsServingCheck(() => {
		if (wiredService) return wiredService.jsServing();
		try {
			const settingsStore = getSettingsStore();
			return (
				isEncoreFeatureEnabled(settingsStore, 'dataview') &&
				settingsStore.get('dataviewJsEnabled') === true
			);
		} catch {
			return false;
		}
	});
}
