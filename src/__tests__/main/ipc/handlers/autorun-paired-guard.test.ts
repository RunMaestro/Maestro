/**
 * Defense-in-depth tests verifying that autorun:* IPC handlers refuse paired
 * Zero-SSH Federation station remote IDs (`paired:*`) without touching the
 * hub's local filesystem, chokidar watchers, or SSH remote-fs helpers.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain, BrowserWindow, App } from 'electron';
import fs from 'fs/promises';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import { registerAutorunHandlers } from '../../../../main/ipc/handlers/autorun';
import { PAIRED_STATION_LOCAL_OP_UNAVAILABLE } from '../../../../shared/executionTarget';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron({
		App: vi.fn(),
	})
);

vi.mock('fs/promises', async () =>
	(await import('../../../helpers/mockFs')).createMockFsPromises()
);

const { mockChokidarWatch, mockWatcherClose } = vi.hoisted(() => {
	const close = vi.fn();
	return {
		mockWatcherClose: close,
		mockChokidarWatch: vi.fn(() => ({
			on: vi.fn().mockReturnThis(),
			close,
		})),
	};
});

vi.mock('chokidar', () => ({
	default: { watch: mockChokidarWatch },
}));

vi.mock('electron-store', async () =>
	(await import('../../../helpers/mockElectronStore')).createElectronStoreMock()
);

const { mockGetSshRemoteById } = vi.hoisted(() => ({
	mockGetSshRemoteById: vi.fn(),
}));

vi.mock('../../../../main/stores', () => ({
	getSshRemoteById: mockGetSshRemoteById,
}));

const {
	mockReadDirRemote,
	mockReadFileRemote,
	mockWriteFileRemote,
	mockExistsRemote,
	mockMkdirRemote,
	mockDeleteRemote,
	mockListTreeRemote,
	mockStatRemote,
} = vi.hoisted(() => ({
	mockReadDirRemote: vi.fn(),
	mockReadFileRemote: vi.fn(),
	mockWriteFileRemote: vi.fn(),
	mockExistsRemote: vi.fn(),
	mockMkdirRemote: vi.fn(),
	mockDeleteRemote: vi.fn(),
	mockListTreeRemote: vi.fn(),
	mockStatRemote: vi.fn(),
}));

vi.mock('../../../../main/utils/remote-fs', () => ({
	readDirRemote: mockReadDirRemote,
	readFileRemote: mockReadFileRemote,
	writeFileRemote: mockWriteFileRemote,
	existsRemote: mockExistsRemote,
	mkdirRemote: mockMkdirRemote,
	deleteRemote: mockDeleteRemote,
	listTreeRemote: mockListTreeRemote,
	statRemote: mockStatRemote,
}));

const PAIRED_REMOTE_ID = 'paired:station-abc123';
const FAKE_EVENT = { sender: { id: 1 } } as any;

function expectNoDiskOrSshSideEffects() {
	expect(fs.stat).not.toHaveBeenCalled();
	expect(fs.readdir).not.toHaveBeenCalled();
	expect(fs.access).not.toHaveBeenCalled();
	expect(fs.readFile).not.toHaveBeenCalled();
	expect(fs.writeFile).not.toHaveBeenCalled();
	expect(fs.mkdir).not.toHaveBeenCalled();
	expect(fs.unlink).not.toHaveBeenCalled();
	expect(fs.copyFile).not.toHaveBeenCalled();
	expect(fs.rm).not.toHaveBeenCalled();
	expect(mockChokidarWatch).not.toHaveBeenCalled();
	expect(mockGetSshRemoteById).not.toHaveBeenCalled();
	expect(mockReadDirRemote).not.toHaveBeenCalled();
	expect(mockReadFileRemote).not.toHaveBeenCalled();
	expect(mockWriteFileRemote).not.toHaveBeenCalled();
	expect(mockExistsRemote).not.toHaveBeenCalled();
	expect(mockMkdirRemote).not.toHaveBeenCalled();
	expect(mockDeleteRemote).not.toHaveBeenCalled();
	expect(mockListTreeRemote).not.toHaveBeenCalled();
	expect(mockStatRemote).not.toHaveBeenCalled();
}

describe('autorun IPC handlers - paired station guard', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;
	let appEventHandlers: Map<string, Function>;

	beforeEach(() => {
		vi.clearAllMocks();
		ipc.clear();
		appEventHandlers = new Map();

		const mockMainWindow: Partial<BrowserWindow> = {
			isDestroyed: vi.fn().mockReturnValue(false),
			webContents: {
				send: vi.fn(),
				isDestroyed: vi.fn().mockReturnValue(false),
			} as any,
		};

		const mockApp: Partial<App> = {
			on: vi.fn((event: string, handler: Function) => {
				appEventHandlers.set(event, handler);
				return mockApp as App;
			}),
		};

		registerAutorunHandlers({
			mainWindow: mockMainWindow as BrowserWindow,
			getMainWindow: () => mockMainWindow as BrowserWindow,
			app: mockApp as App,
		});
	});

	afterEach(() => {
		appEventHandlers.get('before-quit')?.();
		handlers.clear();
		appEventHandlers.clear();
	});

	it('refuses autorun:listDocs for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:listDocs')!(
			FAKE_EVENT,
			'/remote/playbooks',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:countTasks for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:countTasks')!(
			FAKE_EVENT,
			'/remote/playbooks',
			['phase-1.md'],
			PAIRED_REMOTE_ID,
			'phase-1.md'
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:hasDocuments for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:hasDocuments')!(
			FAKE_EVENT,
			'/remote/playbooks',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:readDoc for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:readDoc')!(
			FAKE_EVENT,
			'/remote/playbooks',
			'phase-1.md',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:writeDoc for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:writeDoc')!(
			FAKE_EVENT,
			'/remote/playbooks',
			'phase-1.md',
			'- [ ] task',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:saveImage for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:saveImage')!(
			FAKE_EVENT,
			'/remote/playbooks',
			'phase-1',
			'iVBORw0KGgo=',
			'png',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:deleteImage for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:deleteImage')!(
			FAKE_EVENT,
			'/remote/playbooks',
			'images/phase-1-123.png',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:replaceImage for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:replaceImage')!(
			FAKE_EVENT,
			'/remote/playbooks',
			'images/phase-1-123.png',
			'iVBORw0KGgo=',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:listImages for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:listImages')!(
			FAKE_EVENT,
			'/remote/playbooks',
			'phase-1',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:deleteFolder for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:deleteFolder')!(
			FAKE_EVENT,
			'/remote/project',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:watchFolder for paired:* remote IDs without arming chokidar or touching disk', async () => {
		const res = await handlers.get('autorun:watchFolder')!(
			FAKE_EVENT,
			'/remote/playbooks',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:createBackup for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:createBackup')!(
			FAKE_EVENT,
			'/remote/playbooks',
			'phase-1.md',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:restoreBackup for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:restoreBackup')!(
			FAKE_EVENT,
			'/remote/playbooks',
			'phase-1.md',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:createWorkingCopy for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:createWorkingCopy')!(
			FAKE_EVENT,
			'/remote/playbooks',
			'phase-1.md',
			1,
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:deleteBackups for paired:* remote IDs without touching disk', async () => {
		const res = await handlers.get('autorun:deleteBackups')!(
			FAKE_EVENT,
			'/remote/playbooks',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
	});

	it('refuses autorun:watchStatus when passed a paired:* remote ID without arming chokidar', async () => {
		const res = await handlers.get('autorun:watchStatus')!(
			FAKE_EVENT,
			'/remote/project',
			'agent-1',
			PAIRED_REMOTE_ID
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		expectNoDiskOrSshSideEffects();
		expect(mockWatcherClose).not.toHaveBeenCalled();
	});
});
