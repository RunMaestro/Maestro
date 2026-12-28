/**
 * Preload API for Dataview (`window.maestro.dataview`, D2, DV-7).
 *
 * Mirrors the `dataview:*` channels in `src/main/ipc/handlers/dataview.ts`. Results arrive in wire form;
 * run them through `reviveDataviewResult()` / `reviveDataviewInlineResult()` (`src/shared/dataview`) to
 * get Dataview values back. The web-desktop bridge forwards the DQL channels and the change push (DV-14);
 * `jsSnapshot`, `readInRoot`, `jsRoot`, `jsRunOnce`, and the trust calls are DataviewJS, which is desktop
 * only.
 */

import { ipcRenderer } from 'electron';
import { bindInvoke, subscribeIpc } from './ipc-helpers';
import type {
	DataviewChangeEvent,
	DataviewIndexStatus,
	DataviewInlineQueryRequest,
	DataviewInlineResult,
	DataviewJsRoot,
	DataviewJsRootRequest,
	DataviewJsSnapshotRequest,
	DataviewNoteEmbed,
	DataviewNoteEmbedRequest,
	DataviewQueryRequest,
	DataviewQueryResponse,
	DataviewReadInRootRequest,
	DataviewReadInRootResponse,
	DataviewRebuildRequest,
	DataviewResult,
	DataviewStatusRequest,
	DataviewTrustRequest,
	DataviewTrustResponse,
	OpenInObsidianRequest,
	OpenInObsidianResponse,
} from '../../shared/dataview/types';
import type { SandboxSnapshotPayload } from '../../shared/dataview/sandboxProtocol';
import type {
	DataviewNoteRefreshOutcome,
	DataviewNoteRefreshRequest,
	DataviewRenderCacheCheckRequest,
	DataviewRenderCacheHit,
	DataviewRenderCacheKey,
	DataviewRenderCachePutRequest,
} from '../../shared/dataview/renderCache';

const invoke = bindInvoke('dataview');

/** Creates the Dataview API object for contextBridge exposure. */
export function createDataviewApi() {
	return {
		/** Run one `dataview` block with `this` bound to the note at `request.filePath`. */
		query: invoke<[request: DataviewQueryRequest], DataviewQueryResponse<DataviewResult>>('query'),
		/** Evaluate one inline `` `= expr` ``. */
		queryInline: invoke<
			[request: DataviewInlineQueryRequest],
			DataviewQueryResponse<DataviewInlineResult>
		>('queryInline'),
		/** What an `![[embed]]` in the note at `request.filePath` shows. */
		noteEmbed: invoke<
			[request: DataviewNoteEmbedRequest],
			DataviewQueryResponse<DataviewNoteEmbed>
		>('noteEmbed'),
		/** Open a file of this computer in the Obsidian app (desktop only). */
		openInObsidian: invoke<[request: OpenInObsidianRequest], OpenInObsidianResponse>(
			'openInObsidian'
		),
		/** The named open root, or every open root. Never opens one. */
		status: (request?: DataviewStatusRequest): Promise<DataviewIndexStatus[]> =>
			ipcRenderer.invoke('dataview:status', request ?? {}),
		/** A block's cached output for exactly this content of the note, or null (desktop only). */
		renderCacheGet: invoke<[request: DataviewRenderCacheKey], DataviewRenderCacheHit | null>(
			'renderCacheGet'
		),
		/** The index revision a cached output is current at, or null once the vault changed since (desktop only). */
		renderCacheCheck: invoke<[request: DataviewRenderCacheCheckRequest], number | null>(
			'renderCacheCheck'
		),
		/** Keep a block's output for this content of the note; false when it was too large (desktop only). */
		renderCachePut: invoke<[request: DataviewRenderCachePutRequest], boolean>('renderCachePut'),
		/** Drop a root's cache and index it again; resolves once the full scan has finished. */
		rebuild: invoke<[request: DataviewRebuildRequest], DataviewIndexStatus>('rebuild'),
		/** The index snapshot a DataviewJS run reads, as JSON text for the guest (D4). Refused unless DataviewJS is on and the root trusted. */
		jsSnapshot: invoke<
			[request: DataviewJsSnapshotRequest],
			DataviewQueryResponse<SandboxSnapshotPayload>
		>('jsSnapshot'),
		/** Read a text file inside the note's vault root for a DataviewJS script (`dv.io.load`, D4). */
		readInRoot: invoke<[request: DataviewReadInRootRequest], DataviewReadInRootResponse>(
			'readInRoot'
		),
		/** The vault root of a note with a `dataviewjs` block, as the trust list compares it (D3). */
		jsRoot: invoke<[request: DataviewJsRootRequest], DataviewJsRoot>('jsRoot'),
		/** "Run once": let main answer DataviewJS in the note's vault for this app session (D3). */
		jsRunOnce: invoke<[request: DataviewJsRootRequest], DataviewJsRoot>('jsRunOnce'),
		/** The trusted vault roots (`dataviewJsTrustedRoots`), cleaned. */
		trustedRoots: invoke<[], string[]>('trustedRoots'),
		/** Trust a vault root: its DataviewJS blocks run without asking (D3). */
		trust: invoke<[request: DataviewTrustRequest], DataviewTrustResponse>('trust'),
		/** Stop trusting a vault root, and revoke its "Run once" grants. */
		untrust: invoke<[request: DataviewTrustRequest], DataviewTrustResponse>('untrust'),
		/** Fires when an open index changes (DV-7). Returns the unsubscribe function. */
		onChanged: (handler: (event: DataviewChangeEvent) => void): (() => void) =>
			subscribeIpc('dataview:changed', handler),
		/** Main asks this window to refresh a note (`maestro-cli dataview refresh`). Returns the unsubscribe function. */
		onRefreshNote: (
			handler: (request: DataviewNoteRefreshRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('dataview:refreshNote', handler),
		/** Answer an `onRefreshNote` request. */
		sendRefreshNoteResult: (responseChannel: string, outcome: DataviewNoteRefreshOutcome): void => {
			ipcRenderer.send(responseChannel, outcome);
		},
	};
}

export type DataviewApi = ReturnType<typeof createDataviewApi>;
