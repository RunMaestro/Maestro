/**
 * `dataview:*` IPC. Each handler is a pass-through to one DataviewService request method (the CLI's WS
 * verbs call the same methods), and every index change goes out as `dataview:changed` through the
 * all-windows `safeSend` (DV-7). The DataviewJS channels (`jsSnapshot`, `readInRoot`, D4) and the trust gate's
 * channels (`jsRoot`, `jsRunOnce`, `trustedRoots`, `trust`, `untrust`, D3) pass through the same way,
 * registration wires the guest host's serving check to the service, and a trust edit tells every window to
 * reload settings.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ipcMain } from 'electron';
import type { DataviewChangeEvent } from '../../../../shared/dataview';
import { createIpcMainHarness } from '../../../helpers/mockElectron';

const h = vi.hoisted(() => ({
	changeListeners: [] as Array<(event: unknown) => void>,
	trustListeners: [] as Array<(roots: string[]) => void>,
	service: null as Record<string, ReturnType<typeof vi.fn>> | null,
	mainWindow: null as object | null,
	requestFromRenderer: vi.fn(),
}));

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);
vi.mock('../../../../main/dataview/dataview-service', () => ({
	getDataviewService: () => h.service,
}));

vi.mock('../../../../main/web-server/callbacks/remoteRequest', () => ({
	requestFromRenderer: h.requestFromRenderer,
}));

import {
	refreshDataviewNote,
	registerDataviewHandlers,
} from '../../../../main/ipc/handlers/dataview';
import {
	isDataviewJsServing,
	setDataviewJsServingCheck,
} from '../../../../main/dataview/guest-host';

const queryRequest = { filePath: '/vault/People/A.md', source: 'LIST', agentId: 'agent-1' };
const queryResponse = {
	root: '/vault',
	sshRemoteId: null,
	revision: 3,
	path: 'People/A.md',
	result: { kind: 'list', items: [], idMeaning: { type: 'path' }, warnings: [] },
};
const status = {
	root: '/vault',
	sshRemoteId: null,
	pageCount: 2,
	revision: 3,
	lastScanDurationMs: 5,
	lastScanAt: 1,
	cacheHit: false,
	watchMode: 'chokidar',
};

const invoke = (channel: string, ...args: unknown[]) => ipc.handlers.get(channel)!({}, ...args);

let safeSend: Mock<(channel: string, ...args: unknown[]) => void>;

const ipc = createIpcMainHarness(ipcMain);

beforeEach(() => {
	ipc.clear();
	h.changeListeners = [];
	h.trustListeners = [];
	h.mainWindow = { isDestroyed: () => false };
	h.requestFromRenderer.mockReset();
	h.service = {
		renderCacheCheck: vi.fn(async () => 3),
		locateNoteFile: vi.fn((request: object) => ({ ...request, sshRemoteId: 'remote-1' })),
		noteRenderStatus: vi.fn(async () => ({
			root: '/vault',
			path: 'People/A.md',
			renderedAt: 5,
			blocks: [],
		})),
		query: vi.fn(async () => queryResponse),
		queryInline: vi.fn(async () => ({ ...queryResponse, result: { kind: 'value', value: 'A' } })),
		noteEmbed: vi.fn(async () => ({ ...queryResponse, result: { kind: 'missing-note' } })),
		openInObsidian: vi.fn(async () => ({ root: '/vault', path: 'People/A.md' })),
		indexStatus: vi.fn(() => [status]),
		rebuildIndex: vi.fn(async () => status),
		jsSnapshot: vi.fn(async () => ({ ...queryResponse, result: { revision: 3, pages: [] } })),
		readInRoot: vi.fn(async () => ({
			root: '/vault',
			sshRemoteId: null,
			path: 'a.csv',
			text: 'x',
		})),
		jsServing: vi.fn(() => true),
		jsRoot: vi.fn(async () => ({ root: '/vault', sshRemoteId: null })),
		grantJsRunOnce: vi.fn(async () => ({ root: '/vault', sshRemoteId: null })),
		trustedRootList: vi.fn(() => ['/vault']),
		trustRoot: vi.fn(() => ({ root: '/vault', trusted: true, changed: true, roots: ['/vault'] })),
		untrustRoot: vi.fn(() => ({ root: '/vault', trusted: false, changed: true, roots: [] })),
		onTrustedRootsChange: vi.fn((listener: (roots: string[]) => void) => {
			h.trustListeners.push(listener);
			return () => undefined;
		}),
		onChange: vi.fn((listener: (event: unknown) => void) => {
			h.changeListeners.push(listener);
			return () => undefined;
		}),
	};
	safeSend = vi.fn<(channel: string, ...args: unknown[]) => void>();
	setDataviewJsServingCheck(() => false);
	registerDataviewHandlers({ safeSend, getMainWindow: () => h.mainWindow as never });
});

describe('dataview IPC', () => {
	it('registers the DQL and note embed channels, Open in Obsidian, the DataviewJS channels, the render cache, and the trust channels', () => {
		expect([...ipc.handlers.keys()].sort()).toEqual([
			'dataview:jsRoot',
			'dataview:jsRunOnce',
			'dataview:jsSnapshot',
			'dataview:noteEmbed',
			'dataview:openInObsidian',
			'dataview:query',
			'dataview:queryInline',
			'dataview:readInRoot',
			'dataview:rebuild',
			'dataview:renderCacheCheck',
			'dataview:renderCacheGet',
			'dataview:renderCachePut',
			'dataview:status',
			'dataview:trust',
			'dataview:trustedRoots',
			'dataview:untrust',
		]);
	});

	it('answers a note embed and Open in Obsidian through the service', async () => {
		const embed = { filePath: '/vault/People/A.md', agentId: 'agent-1', reference: 'B#H' };
		await invoke('dataview:noteEmbed', embed);
		expect(h.service!.noteEmbed).toHaveBeenCalledWith(embed);
		await invoke('dataview:openInObsidian', { filePath: '/vault/People/A.md' });
		expect(h.service!.openInObsidian).toHaveBeenCalledWith({ filePath: '/vault/People/A.md' });
	});

	it('answers the trust gate through the service', async () => {
		const note = { filePath: '/vault/People/A.md', agentId: 'agent-1' };
		await expect(invoke('dataview:jsRoot', note)).resolves.toEqual({
			root: '/vault',
			sshRemoteId: null,
		});
		expect(h.service!.jsRoot).toHaveBeenCalledWith(note);
		await invoke('dataview:jsRunOnce', note);
		expect(h.service!.grantJsRunOnce).toHaveBeenCalledWith(note);

		await expect(invoke('dataview:trustedRoots')).resolves.toEqual(['/vault']);
		await expect(invoke('dataview:trust', { root: '/vault' })).resolves.toMatchObject({
			trusted: true,
		});
		expect(h.service!.trustRoot).toHaveBeenCalledWith({ root: '/vault' });
		await expect(invoke('dataview:untrust', { root: '/vault' })).resolves.toMatchObject({
			trusted: false,
		});
		expect(h.service!.untrustRoot).toHaveBeenCalledWith({ root: '/vault' });
	});

	describe('refreshDataviewNote (maestro-cli dataview refresh)', () => {
		const note = { filePath: '/vault/People/A.md', agentId: 'agent-1' };

		it('asks the main window to render the note, then answers what is kept with the problems', async () => {
			const problems = [{ language: 'dataviewjs', line: 4, message: 'boom' }];
			h.requestFromRenderer.mockResolvedValue({ problems });

			await expect(refreshDataviewNote(note)).resolves.toEqual({
				root: '/vault',
				path: 'People/A.md',
				renderedAt: 5,
				blocks: [],
				problems,
			});
			const [win, channel, options] = h.requestFromRenderer.mock.calls[0];
			expect(win).toBe(h.mainWindow);
			expect(channel).toBe('dataview:refreshNote');
			expect(options.args).toEqual([{ ...note, sshRemoteId: 'remote-1' }]);
		});

		it('rejects when there is no window to run it', async () => {
			h.mainWindow = null;
			await expect(refreshDataviewNote(note)).rejects.toThrow('needs the Maestro window');
			expect(h.requestFromRenderer).not.toHaveBeenCalled();
		});

		it('rejects with the text of a window that could not do it', async () => {
			h.requestFromRenderer.mockResolvedValue({ error: 'could not be read', problems: [] });
			await expect(refreshDataviewNote(note)).rejects.toThrow('could not be read');
			expect(h.service!.noteRenderStatus).not.toHaveBeenCalled();
		});
	});

	it('defers DataviewService instantiation until first IPC call', () => {
		expect(h.changeListeners).toHaveLength(0);
		expect(h.trustListeners).toHaveLength(0);
	});

	it('tells every window to reload settings after a trust edit', async () => {
		await invoke('dataview:trustedRoots');
		expect(h.trustListeners).toHaveLength(1);
		h.trustListeners[0](['/vault']);
		expect(safeSend).toHaveBeenCalledWith('settings:externalChange');
	});

	it('answers the DataviewJS snapshot and in-root reads through the service', async () => {
		const snapshotRequest = { filePath: '/vault/People/A.md', agentId: 'agent-1' };
		await expect(invoke('dataview:jsSnapshot', snapshotRequest)).resolves.toMatchObject({
			root: '/vault',
			result: { revision: 3 },
		});
		expect(h.service!.jsSnapshot).toHaveBeenCalledWith(snapshotRequest);

		const readRequest = { ...snapshotRequest, path: 'a.csv' };
		await expect(invoke('dataview:readInRoot', readRequest)).resolves.toMatchObject({ text: 'x' });
		expect(h.service!.readInRoot).toHaveBeenCalledWith(readRequest);

		h.service!.readInRoot.mockRejectedValueOnce(new Error('Dataview: ../x is not a path inside'));
		await expect(invoke('dataview:readInRoot', { ...readRequest, path: '../x' })).rejects.toThrow(
			'not a path inside'
		);
	});

	it('wires the guest host to ask the service whether DataviewJS may run', async () => {
		await invoke('dataview:status');
		expect(isDataviewJsServing()).toBe(true);
		h.service!.jsServing.mockReturnValue(false);
		expect(isDataviewJsServing()).toBe(false);
	});

	it('runs a block through the service and returns its answer unchanged', async () => {
		await expect(invoke('dataview:query', queryRequest)).resolves.toEqual(queryResponse);
		expect(h.service!.query).toHaveBeenCalledWith(queryRequest);
	});

	it('evaluates an inline expression through the service', async () => {
		const request = {
			filePath: '/vault/People/A.md',
			expression: '= this.file.name',
			agentId: 'a',
		};
		await expect(invoke('dataview:queryInline', request)).resolves.toMatchObject({
			result: { kind: 'value', value: 'A' },
		});
		expect(h.service!.queryInline).toHaveBeenCalledWith(request);
	});

	it('reports status for one root or, with no request, every open root', async () => {
		await expect(invoke('dataview:status', { root: '/vault' })).resolves.toEqual([status]);
		expect(h.service!.indexStatus).toHaveBeenLastCalledWith({ root: '/vault' });
		await invoke('dataview:status');
		expect(h.service!.indexStatus).toHaveBeenLastCalledWith({});
	});

	it('rebuilds a root through the service', async () => {
		await expect(
			invoke('dataview:rebuild', { root: '/vault', agentId: 'agent-1' })
		).resolves.toEqual(status);
		expect(h.service!.rebuildIndex).toHaveBeenCalledWith({ root: '/vault', agentId: 'agent-1' });
	});

	it('rejects with the service error, so an unresolvable SSH remote fails loudly', async () => {
		h.service!.query.mockRejectedValueOnce(
			new Error('SSH remote execution is enabled for this session but the configured remote')
		);
		await expect(invoke('dataview:query', queryRequest)).rejects.toThrow(/SSH remote execution/);
	});

	it('sends every index change to all windows as dataview:changed', async () => {
		await invoke('dataview:status');
		const event: DataviewChangeEvent = {
			root: '/vault',
			sshRemoteId: null,
			revision: 4,
			changedPaths: ['People/A.md'],
		};
		expect(h.changeListeners).toHaveLength(1);
		h.changeListeners[0](event);
		expect(safeSend).toHaveBeenCalledWith('dataview:changed', event);
	});
});
