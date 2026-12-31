/**
 * Tests for the autorun IPC handlers
 *
 * These tests verify the Auto Run document management API that provides:
 * - Document listing with tree structure
 * - Document read/write operations
 * - Image management (save, delete, list)
 * - Folder watching for external changes
 * - Backup and restore functionality
 * - SSH remote support for all operations
 *
 * Note: All handlers use createIpcHandler which catches errors and returns
 * { success: false, error: "..." } instead of throwing. Tests should check
 * for success: false rather than expect rejects.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain, BrowserWindow, App } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import { autoRunWatchName, registerAutorunHandlers } from '../../../../main/ipc/handlers/autorun';
import fs from 'fs/promises';
import path from 'path';
import Store from 'electron-store';
import type { SshRemoteConfig } from '../../../../shared/types';
import { MAX_AUTO_RUN_DOCUMENTS } from '../../../../shared/autoRunDocumentLimit';

vi.mock('../../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
}));

import { captureException } from '../../../../main/utils/sentry';

// Mock electron's ipcMain
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron({
		App: vi.fn(),
	})
);

// Mock fs/promises - use named exports to match how vitest handles the module
vi.mock('fs/promises', async () =>
	(await import('../../../helpers/mockFs')).createMockFsPromises()
);

// Don't mock path - use the real Node.js implementation

// Mock chokidar. The watch fn and the per-watcher close are hoisted so tests
// can assert WHEN a watcher is created and closed (reference counting).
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

// Mock electron-store
vi.mock('electron-store', async () =>
	(await import('../../../helpers/mockElectronStore')).createElectronStoreMock()
);

// Mock store instances so the real getSshRemoteById() in stores/getters.ts
// runs against this test's mockSettingsStore.
const { storeInstancesState } = vi.hoisted(() => ({
	storeInstancesState: {
		settingsStore: null as { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> } | null,
	},
}));

vi.mock('../../../../main/stores/instances', () => ({
	isInitialized: () => storeInstancesState.settingsStore !== null,
	getStoreInstances: () => ({ settingsStore: storeInstancesState.settingsStore }),
	getCachedPaths: () => ({ syncPath: '/mock/sync', productionDataPath: '/mock/userData' }),
}));

// Mock remote-fs for SSH operations using vi.hoisted for factory hoisting
const {
	mockReadDirRemote,
	mockReadFileRemote,
	mockWriteFileRemote,
	mockExistsRemote,
	mockMkdirRemote,
	mockDeleteRemote,
	mockListTreeRemote,
	mockReadManyFilesRemote,
} = vi.hoisted(() => ({
	mockReadDirRemote: vi.fn(),
	mockReadFileRemote: vi.fn(),
	mockWriteFileRemote: vi.fn(),
	mockExistsRemote: vi.fn(),
	mockMkdirRemote: vi.fn(),
	mockDeleteRemote: vi.fn(),
	mockListTreeRemote: vi.fn(),
	mockReadManyFilesRemote: vi.fn(),
}));

vi.mock('../../../../main/utils/remote-fs', () => ({
	readDirRemote: mockReadDirRemote,
	readFileRemote: mockReadFileRemote,
	readManyFilesRemote: mockReadManyFilesRemote,
	writeFileRemote: mockWriteFileRemote,
	existsRemote: mockExistsRemote,
	mkdirRemote: mockMkdirRemote,
	deleteRemote: mockDeleteRemote,
	listTreeRemote: mockListTreeRemote,
	statRemote: vi.fn(),
}));

describe('autorun IPC handlers', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;
	let mockMainWindow: Partial<BrowserWindow>;
	let mockApp: Partial<App>;
	let appEventHandlers: Map<string, Function>;
	let mockSettingsStore: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };

	// Sample SSH remote configuration for testing
	const sampleSshRemote: SshRemoteConfig = {
		id: 'ssh-remote-1',
		label: 'Test Remote',
		host: 'testserver.example.com',
		username: 'testuser',
		enabled: true,
	};

	beforeEach(() => {
		// Clear mocks
		vi.clearAllMocks();
		ipc.clear();

		// Create mock BrowserWindow
		mockMainWindow = {
			isDestroyed: vi.fn().mockReturnValue(false),
			webContents: {
				send: vi.fn(),
				isDestroyed: vi.fn().mockReturnValue(false),
			} as any,
		};

		// Setup mock settings store for SSH remote lookup
		mockSettingsStore = {
			get: vi.fn().mockImplementation((key: string, defaultValue?: unknown) => {
				if (key === 'sshRemotes') {
					return [sampleSshRemote];
				}
				return defaultValue;
			}),
			set: vi.fn(),
		};
		storeInstancesState.settingsStore = mockSettingsStore;

		// Reset remote-fs mocks
		mockReadDirRemote.mockReset();
		mockReadFileRemote.mockReset();
		mockWriteFileRemote.mockReset();
		mockExistsRemote.mockReset();
		mockMkdirRemote.mockReset();
		mockDeleteRemote.mockReset();
		mockListTreeRemote.mockReset();

		// Create mock App and capture event handlers
		appEventHandlers = new Map();
		mockApp = {
			on: vi.fn((event: string, handler: Function) => {
				appEventHandlers.set(event, handler);
				return mockApp as App;
			}),
		};

		// Register handlers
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

	describe('autorun:watchStatus / unwatchStatus (STATUS.json)', () => {
		it('returns the parsed initial status when .maestro/STATUS.json exists', async () => {
			const status = {
				feature: 'F-13',
				phase: 'IMPLEMENT',
				summary: '11/14 tasks complete',
				tests: { pass: 394, fail: 0 },
			};
			vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(status));

			const handler = handlers.get('autorun:watchStatus');
			const result = await handler!({ sender: { id: 1 } } as any, '/test/project');

			expect(result.success).toBe(true);
			expect(result.status).toEqual(status);
			// Reads the canonical .maestro/STATUS.json path
			expect(vi.mocked(fs.readFile).mock.calls[0][0]).toBe(
				path.join('/test/project', '.maestro', 'STATUS.json')
			);
		});

		it('returns null status when the file does not exist', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(
				Object.assign(new Error('not found'), { code: 'ENOENT' })
			);

			const handler = handlers.get('autorun:watchStatus');
			const result = await handler!({ sender: { id: 1 } } as any, '/test/project');

			expect(result.success).toBe(true);
			expect(result.status).toBeNull();
		});

		it('does not throw and returns null status on malformed initial JSON', async () => {
			vi.mocked(fs.readFile).mockResolvedValue('{ not valid json');

			const handler = handlers.get('autorun:watchStatus');
			const result = await handler!({ sender: { id: 1 } } as any, '/test/project');

			expect(result.success).toBe(true);
			expect(result.status).toBeNull();
		});

		// Several agents can run Auto Run against one project at the same time.
		// The watcher is shared, so it must outlive any single one of them.
		it('keeps the watcher alive while another agent is still subscribed', async () => {
			vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ feature: 'F-1' }));

			await handlers.get('autorun:watchStatus')!(
				{ sender: { id: 1 } } as any,
				'/test/project',
				'agent-1'
			);
			const second = await handlers.get('autorun:watchStatus')!(
				{ sender: { id: 1 } } as any,
				'/test/project',
				'agent-2'
			);
			// The second agent joins the existing watcher instead of replacing it.
			expect(second.watching).toBe(true);
			expect(mockWatcherClose).not.toHaveBeenCalled();

			// agent-1 finishing must not blind agent-2.
			await handlers.get('autorun:unwatchStatus')!(
				{ sender: { id: 1 } } as any,
				'/test/project',
				'agent-1'
			);
			expect(mockWatcherClose).not.toHaveBeenCalled();

			// Only the last release actually closes it.
			await handlers.get('autorun:unwatchStatus')!(
				{ sender: { id: 1 } } as any,
				'/test/project',
				'agent-2'
			);
			expect(mockWatcherClose).toHaveBeenCalled();
		});

		// An SSH agent writes STATUS.json on the remote host; chokidar only sees
		// the local disk, so watching would report nothing forever, or report an
		// unrelated same-named local file.
		it('declines to watch for a remote session instead of watching the wrong host', async () => {
			const result = await handlers.get('autorun:watchStatus')!(
				{ sender: { id: 1 } } as any,
				'/test/project',
				'agent-1',
				true
			);

			expect(result.watching).toBe(false);
			expect(result.isRemote).toBe(true);
			expect(result.status).toBeNull();
			expect(mockChokidarWatch).not.toHaveBeenCalled();
		});
	});

	describe('autorun:listDocs', () => {
		it('should return array of markdown files and tree structure', async () => {
			// Mock stat to return directory
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			// Mock readdir to return markdown files
			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: 'doc1.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
				{
					name: 'doc2.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
			] as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.files).toEqual(['doc1', 'doc2']);
			expect(result.tree).toHaveLength(2);
			expect(result.tree[0].name).toBe('doc1');
			expect(result.tree[0].type).toBe('file');
		});

		it('should filter to only .md files', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: 'doc1.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
				{
					name: 'readme.txt',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
				{
					name: 'image.png',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
				{
					name: 'doc2.MD',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
			] as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.files).toEqual(['doc1', 'doc2']);
		});

		it('should handle empty folder', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			vi.mocked(fs.readdir).mockResolvedValue([]);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.files).toEqual([]);
			expect(result.tree).toEqual([]);
		});

		it('should return error for non-existent folder', async () => {
			vi.mocked(fs.stat).mockRejectedValue(new Error('ENOENT'));

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/nonexistent');

			expect(result.success).toBe(false);
			expect(result.error).toContain('ENOENT');
		});

		it('should return error if path is not a directory', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => false,
				isFile: () => true,
			} as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/file.txt');

			expect(result.success).toBe(false);
			expect(result.error).toContain('Path is not a directory');
		});

		it('should sort files alphabetically', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: 'zebra.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
				{
					name: 'alpha.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
				{
					name: 'Beta.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
			] as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.files).toEqual(['alpha', 'Beta', 'zebra']);
		});

		it('should include subfolders in tree when they contain .md files', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			// First call for root, second for subfolder
			vi.mocked(fs.readdir)
				.mockResolvedValueOnce([
					{
						name: 'subfolder',
						isDirectory: () => true,
						isFile: () => false,
						isSymbolicLink: () => false,
					},
					{
						name: 'root.md',
						isDirectory: () => false,
						isFile: () => true,
						isSymbolicLink: () => false,
					},
				] as any)
				.mockResolvedValueOnce([
					{
						name: 'nested.md',
						isDirectory: () => false,
						isFile: () => true,
						isSymbolicLink: () => false,
					},
				] as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.files).toContain('subfolder/nested');
			expect(result.files).toContain('root');
			expect(result.tree).toHaveLength(2);
		});

		it('should include symlinked .md files as documents', async () => {
			vi.mocked(fs.stat).mockImplementation((p: any) => {
				// First call: the top-level folder. Subsequent calls: symlink resolution.
				if (p === '/test/folder') {
					return Promise.resolve({ isDirectory: () => true, isFile: () => false } as any);
				}
				// Symlink target is a file
				return Promise.resolve({ isDirectory: () => false, isFile: () => true } as any);
			});

			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: 'linked-doc.md',
					isDirectory: () => false,
					isFile: () => false,
					isSymbolicLink: () => true,
				},
				{
					name: 'real.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
			] as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.files).toEqual(['linked-doc', 'real']);
		});

		it('should recurse into symlinked folders containing .md files', async () => {
			vi.mocked(fs.stat).mockImplementation((p: any) => {
				if (p === '/test/folder') {
					return Promise.resolve({ isDirectory: () => true, isFile: () => false } as any);
				}
				// Symlink target is a directory
				return Promise.resolve({ isDirectory: () => true, isFile: () => false } as any);
			});

			// Root contains a symlinked folder; the folder contains nested.md
			vi.mocked(fs.readdir)
				.mockResolvedValueOnce([
					{
						name: 'linked-folder',
						isDirectory: () => false,
						isFile: () => false,
						isSymbolicLink: () => true,
					},
				] as any)
				.mockResolvedValueOnce([
					{
						name: 'nested.md',
						isDirectory: () => false,
						isFile: () => true,
						isSymbolicLink: () => false,
					},
				] as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.files).toContain('linked-folder/nested');
		});

		it('should skip broken symlinks silently', async () => {
			vi.mocked(fs.stat).mockImplementation((p: any) => {
				if (p === '/test/folder') {
					return Promise.resolve({ isDirectory: () => true, isFile: () => false } as any);
				}
				return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
			});

			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: 'broken',
					isDirectory: () => false,
					isFile: () => false,
					isSymbolicLink: () => true,
				},
				{
					name: 'real.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
			] as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.files).toEqual(['real']);
		});

		it('should exclude dotfiles', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: '.hidden.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
				{
					name: 'visible.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
			] as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.files).toEqual(['visible']);
		});

		it('never descends into dependency trees', async () => {
			// An Auto Run folder holding a project checkout used to walk every
			// node_modules entry, and list its READMEs as playbooks.
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);
			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: 'node_modules',
					isDirectory: () => true,
					isFile: () => false,
					isSymbolicLink: () => false,
				},
				{
					name: '__pycache__',
					isDirectory: () => true,
					isFile: () => false,
					isSymbolicLink: () => false,
				},
				{
					name: 'plan.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
			] as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/folder');

			expect(result.files).toEqual(['plan']);
			// Only the root was read: neither skipped tree was opened.
			expect(vi.mocked(fs.readdir)).toHaveBeenCalledTimes(1);
		});

		it('stops at a folder holding a CACHEDIR.TAG, but not at the root', async () => {
			// A playbook's scratch folder held cargo build caches (a CARGO_HOME and a
			// target/, both tagged): over a million files walked on every load.
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);
			const dir = (name: string) => ({
				name,
				isDirectory: () => true,
				isFile: () => false,
				isSymbolicLink: () => false,
			});
			const file = (name: string) => ({
				name,
				isDirectory: () => false,
				isFile: () => true,
				isSymbolicLink: () => false,
			});
			const tree: Record<string, unknown[]> = {
				'/test/folder': [file('CACHEDIR.TAG'), file('plan.md'), dir('Working')],
				[path.join('/test/folder', 'Working')]: [file('REPORT.md'), dir('target')],
				[path.join('/test/folder', 'Working', 'target')]: [file('CACHEDIR.TAG'), file('README.md')],
			};
			vi.mocked(fs.readdir).mockImplementation((async (p: string) => tree[p] ?? []) as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/folder');

			// The root's own tag is ignored; the tagged target/ contributes nothing.
			expect(result.files).toEqual(['Working/REPORT', 'plan']);
		});
	});

	describe('autorun:listDocs SSH', () => {
		const listTreeOk = (files: string[], directories: string[] = []) => ({
			success: true,
			data: { files, directories, truncated: false },
		});

		it('should scan a remote folder in a single round trip', async () => {
			mockListTreeRemote.mockResolvedValue(
				listTreeOk(['root.md', 'message-bus/1_DETECT.md', 'message-bus/2_PLAN.md'])
			);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/remote/folder', 'ssh-remote-1');

			expect(result.success).toBe(true);
			expect(result.files).toEqual(['message-bus/1_DETECT', 'message-bus/2_PLAN', 'root']);
			// One bundled `find`, not one `ls` per directory - a playbooks folder
			// with hundreds of subdirectories used to time out every caller.
			expect(mockListTreeRemote).toHaveBeenCalledTimes(1);
			expect(mockReadDirRemote).not.toHaveBeenCalled();
			expect(mockListTreeRemote).toHaveBeenCalledWith(
				'/remote/folder',
				expect.objectContaining({ ignorePatterns: ['.*', 'node_modules', '__pycache__'] }),
				sampleSshRemote
			);
		});

		it('drops documents inside a folder holding a CACHEDIR.TAG', async () => {
			mockListTreeRemote.mockResolvedValue(
				listTreeOk([
					'plan.md',
					'Working/REPORT.md',
					'Working/cargo-home/registry/CACHEDIR.TAG',
					'Working/cargo-home/registry/src/serde/README.md',
				])
			);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/remote/folder', 'ssh-remote-1');

			expect(result.files).toEqual(['Working/REPORT', 'plan']);
		});

		it('should build folders before files and drop the .md extension', async () => {
			mockListTreeRemote.mockResolvedValue(
				listTreeOk(['zeta.md', 'alpha/nested/deep.md', 'alpha/one.md'])
			);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/remote/folder', 'ssh-remote-1');

			expect(result.tree).toEqual([
				{
					name: 'alpha',
					type: 'folder',
					path: 'alpha',
					children: [
						{
							name: 'nested',
							type: 'folder',
							path: 'alpha/nested',
							children: [{ name: 'deep', type: 'file', path: 'alpha/nested/deep' }],
						},
						{ name: 'one', type: 'file', path: 'alpha/one' },
					],
				},
				{ name: 'zeta', type: 'file', path: 'zeta' },
			]);
		});

		it('should ignore non-markdown files returned by the scan', async () => {
			mockListTreeRemote.mockResolvedValue(
				listTreeOk(['Working/notes.txt', 'Working/report.md', 'script.py'])
			);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/remote/folder', 'ssh-remote-1');

			expect(result.files).toEqual(['Working/report']);
		});

		it('should return an empty listing when the remote scan fails', async () => {
			mockListTreeRemote.mockResolvedValue({ success: false, error: 'ssh: connect failed' });

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/remote/folder', 'ssh-remote-1');

			expect(result.success).toBe(true);
			expect(result.files).toEqual([]);
			expect(result.tree).toEqual([]);
		});
	});

	describe('autorun:listDocs document cap', () => {
		const mdFile = (name: string) => ({
			name,
			isDirectory: () => false,
			isFile: () => true,
			isSymbolicLink: () => false,
		});
		const docNames = (count: number) =>
			Array.from({ length: count }, (_, i) => `doc-${String(i).padStart(4, '0')}`);

		it('lists the first MAX_AUTO_RUN_DOCUMENTS documents of a huge local folder and says so', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);
			const names = docNames(MAX_AUTO_RUN_DOCUMENTS + 5);
			vi.mocked(fs.readdir).mockResolvedValue(names.map((n) => mdFile(`${n}.md`)) as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/huge');

			expect(result.success).toBe(true);
			expect(result.truncated).toBe(true);
			expect(result.totalFound).toBe(MAX_AUTO_RUN_DOCUMENTS + 5);
			expect(result.files).toHaveLength(MAX_AUTO_RUN_DOCUMENTS);
			expect(result.files[0]).toBe('doc-0000');
			expect(result.files[MAX_AUTO_RUN_DOCUMENTS - 1]).toBe(names[MAX_AUTO_RUN_DOCUMENTS - 1]);
			expect(result.tree).toHaveLength(MAX_AUTO_RUN_DOCUMENTS);
		});

		it('reports a folder under the cap as complete', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);
			vi.mocked(fs.readdir).mockResolvedValue([mdFile('a.md'), mdFile('b.md')] as any);

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/test/folder');

			expect(result.truncated).toBe(false);
			expect(result.totalFound).toBe(2);
		});

		it('caps a huge remote folder the same way', async () => {
			const names = docNames(MAX_AUTO_RUN_DOCUMENTS + 3);
			mockListTreeRemote.mockResolvedValue({
				success: true,
				data: { files: names.map((n) => `${n}.md`).reverse(), directories: [], truncated: false },
			});

			const handler = handlers.get('autorun:listDocs');
			const result = await handler!({} as any, '/remote/huge', 'ssh-remote-1');

			expect(result.truncated).toBe(true);
			expect(result.totalFound).toBe(MAX_AUTO_RUN_DOCUMENTS + 3);
			expect(result.files).toEqual(names.slice(0, MAX_AUTO_RUN_DOCUMENTS));
		});
	});

	describe('autorun:countTasks', () => {
		it('counts the tasks of every document in one call and returns no contents', async () => {
			vi.mocked(fs.readFile).mockImplementation(async (p: any) => {
				if (p === path.join('/test/folder', 'alpha.md')) return '- [x] one\n- [ ] two\n';
				if (p === path.join('/test/folder', 'sub/beta.md')) return '- [ ] only\n';
				return 'no tasks\n';
			});

			const handler = handlers.get('autorun:countTasks');
			const result = await handler!({} as any, '/test/folder', ['alpha', 'sub/beta', 'plain']);

			expect(result.success).toBe(true);
			expect(result.counts).toEqual({
				alpha: { completed: 1, total: 2 },
				'sub/beta': { completed: 0, total: 1 },
				plain: { completed: 0, total: 0 },
			});
			expect(result.unreadable).toEqual([]);
			expect(result.capturedContent).toBeUndefined();
		});

		it('returns the content of the captured document only', async () => {
			vi.mocked(fs.readFile).mockImplementation(async (p: any) =>
				p === path.join('/test/folder', 'open.md') ? '- [ ] open doc' : '- [x] other'
			);

			const handler = handlers.get('autorun:countTasks');
			const result = await handler!(
				{} as any,
				'/test/folder',
				['open', 'other'],
				undefined,
				'open'
			);

			expect(result.capturedContent).toBe('- [ ] open doc');
		});

		it('reads a missing document as empty and reports one that cannot be read', async () => {
			vi.mocked(fs.readFile).mockImplementation(async (p: any) => {
				if (p === path.join('/test/folder', 'gone.md')) {
					throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				}
				throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
			});

			const handler = handlers.get('autorun:countTasks');
			const result = await handler!({} as any, '/test/folder', ['gone', 'locked', '../escape']);

			expect(result.counts).toEqual({ gone: { completed: 0, total: 0 } });
			expect(result.unreadable.sort()).toEqual(['../escape', 'locked']);
		});

		it('reads all remote documents in one batched SSH read', async () => {
			mockReadManyFilesRemote.mockImplementation(
				async (
					remotePaths: string[],
					_remote: unknown,
					onFile: (result: unknown, index: number) => void
				) =>
					remotePaths.forEach((remotePath, i) =>
						onFile(
							remotePath === '/remote/folder/doc.md'
								? { success: true, data: '- [x] done\n- [ ] todo' }
								: { success: false, error: 'No such file' },
							i
						)
					)
			);

			const handler = handlers.get('autorun:countTasks');
			const result = await handler!(
				{} as any,
				'/remote/folder',
				['../escape', 'doc', 'missing'],
				'ssh-remote-1',
				'doc'
			);

			expect(result.counts).toEqual({ doc: { completed: 1, total: 2 } });
			expect(result.unreadable).toEqual(['../escape', 'missing']);
			expect(result.capturedContent).toBe('- [x] done\n- [ ] todo');
			expect(mockReadManyFilesRemote).toHaveBeenCalledTimes(1);
			expect(mockReadManyFilesRemote).toHaveBeenCalledWith(
				['/remote/folder/doc.md', '/remote/folder/missing.md'],
				sampleSshRemote,
				expect.any(Function)
			);
			expect(mockReadFileRemote).not.toHaveBeenCalled();
			expect(fs.readFile).not.toHaveBeenCalled();
		});

		it('fails when the SSH remote is unknown', async () => {
			const handler = handlers.get('autorun:countTasks');
			const result = await handler!({} as any, '/remote/folder', ['doc'], 'no-such-remote');

			expect(result.success).toBe(false);
			expect(result.error).toContain('SSH remote not found');
		});
	});

	describe('autorun:hasDocuments', () => {
		it('should return true when folder contains .md files', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: 'doc1.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
			] as any);

			const handler = handlers.get('autorun:hasDocuments');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.hasDocuments).toBe(true);
		});

		it('should return false when folder is empty', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			vi.mocked(fs.readdir).mockResolvedValue([]);

			const handler = handlers.get('autorun:hasDocuments');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.hasDocuments).toBe(false);
		});

		it('should return false when folder contains no .md files', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: 'image.png',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
				{
					name: 'readme.txt',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
			] as any);

			const handler = handlers.get('autorun:hasDocuments');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.hasDocuments).toBe(false);
		});

		it('should return false when folder does not exist', async () => {
			vi.mocked(fs.stat).mockRejectedValue(new Error('ENOENT'));

			const handler = handlers.get('autorun:hasDocuments');
			const result = await handler!({} as any, '/test/nonexistent');

			expect(result.success).toBe(true);
			expect(result.hasDocuments).toBe(false);
		});

		it('should return false when path is not a directory', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => false,
				isFile: () => true,
			} as any);

			const handler = handlers.get('autorun:hasDocuments');
			const result = await handler!({} as any, '/test/file.txt');

			expect(result.success).toBe(true);
			expect(result.hasDocuments).toBe(false);
		});

		it('should find .md files in subdirectories', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			// First call for root (no .md), second for subfolder (has .md)
			vi.mocked(fs.readdir)
				.mockResolvedValueOnce([
					{
						name: 'subfolder',
						isDirectory: () => true,
						isFile: () => false,
						isSymbolicLink: () => false,
					},
				] as any)
				.mockResolvedValueOnce([
					{
						name: 'nested.md',
						isDirectory: () => false,
						isFile: () => true,
						isSymbolicLink: () => false,
					},
				] as any);

			const handler = handlers.get('autorun:hasDocuments');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.hasDocuments).toBe(true);
		});

		it('does not count documents inside a tagged cache folder', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);
			vi.mocked(fs.readdir)
				.mockResolvedValueOnce([
					{
						name: 'cargo-home',
						isDirectory: () => true,
						isFile: () => false,
						isSymbolicLink: () => false,
					},
				] as any)
				.mockResolvedValueOnce([
					{
						name: 'CACHEDIR.TAG',
						isDirectory: () => false,
						isFile: () => true,
						isSymbolicLink: () => false,
					},
					{
						name: 'README.md',
						isDirectory: () => false,
						isFile: () => true,
						isSymbolicLink: () => false,
					},
				] as any);

			const handler = handlers.get('autorun:hasDocuments');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.hasDocuments).toBe(false);
		});

		it('should skip dotfiles and dot directories', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: '.hidden.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
				{ name: '.git', isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false },
			] as any);

			const handler = handlers.get('autorun:hasDocuments');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.hasDocuments).toBe(false);
		});

		it('should handle case-insensitive .md extension', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: 'doc1.MD',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
			] as any);

			const handler = handlers.get('autorun:hasDocuments');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.hasDocuments).toBe(true);
		});

		it('should return early once first .md file is found', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
				isFile: () => false,
			} as any);

			// Root has a .md file, so we shouldn't recurse into subfolder
			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: 'first.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
				{
					name: 'subfolder',
					isDirectory: () => true,
					isFile: () => false,
					isSymbolicLink: () => false,
				},
			] as any);

			const handler = handlers.get('autorun:hasDocuments');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(result.hasDocuments).toBe(true);
			// readdir should only be called once (for root)
			expect(fs.readdir).toHaveBeenCalledTimes(1);
		});
	});

	describe('autorun:readDoc', () => {
		it('should return file content as string', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.readFile).mockResolvedValue('# Test Document\n\nContent here');

			const handler = handlers.get('autorun:readDoc');
			const result = await handler!({} as any, '/test/folder', 'doc1');

			expect(result.success).toBe(true);
			expect(fs.readFile).toHaveBeenCalledWith(expect.stringContaining('doc1.md'), 'utf-8');
			expect(result.content).toBe('# Test Document\n\nContent here');
		});

		it('should handle filename with or without .md extension', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.readFile).mockResolvedValue('content');

			const handler = handlers.get('autorun:readDoc');

			// Without extension
			await handler!({} as any, '/test/folder', 'doc1');
			expect(fs.readFile).toHaveBeenCalledWith(expect.stringContaining('doc1.md'), 'utf-8');

			// With extension
			await handler!({} as any, '/test/folder', 'doc2.md');
			expect(fs.readFile).toHaveBeenCalledWith(expect.stringContaining('doc2.md'), 'utf-8');
		});

		it('should return empty content with notFound flag for missing file', async () => {
			vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'));

			const handler = handlers.get('autorun:readDoc');
			const result = await handler!({} as any, '/test/folder', 'nonexistent');

			expect(result.success).toBe(true);
			expect(result.content).toBe('');
			expect(result.notFound).toBe(true);
		});

		it('should return error for directory traversal attempts', async () => {
			const handler = handlers.get('autorun:readDoc');

			const result1 = await handler!({} as any, '/test/folder', '../etc/passwd');
			expect(result1.success).toBe(false);
			expect(result1.error).toContain('Invalid filename');

			const result2 = await handler!({} as any, '/test/folder', '../../secret');
			expect(result2.success).toBe(false);
			expect(result2.error).toContain('Invalid filename');
		});

		it('should handle UTF-8 content', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.readFile).mockResolvedValue('Unicode: 日本語 한국어 🚀');

			const handler = handlers.get('autorun:readDoc');
			const result = await handler!({} as any, '/test/folder', 'unicode');

			expect(result.success).toBe(true);
			expect(result.content).toBe('Unicode: 日本語 한국어 🚀');
		});

		it('should support subdirectory paths', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.readFile).mockResolvedValue('nested content');

			const handler = handlers.get('autorun:readDoc');
			const result = await handler!({} as any, '/test/folder', 'subdir/nested');

			expect(result.success).toBe(true);
			expect(fs.readFile).toHaveBeenCalledWith(expect.stringContaining('subdir'), 'utf-8');
			expect(result.content).toBe('nested content');
		});
	});

	describe('autorun:writeDoc', () => {
		it('should write content to file', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.writeFile).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:writeDoc');
			const result = await handler!({} as any, '/test/folder', 'doc1', '# New Content');

			expect(result.success).toBe(true);
			expect(fs.writeFile).toHaveBeenCalledWith(
				expect.stringContaining('doc1.md'),
				'# New Content',
				'utf-8'
			);
		});

		it('should create parent directories if needed', async () => {
			vi.mocked(fs.access).mockRejectedValueOnce(new Error('ENOENT'));
			vi.mocked(fs.mkdir).mockResolvedValue(undefined);
			vi.mocked(fs.writeFile).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:writeDoc');
			const result = await handler!({} as any, '/test/folder', 'subdir/doc1', 'content');

			expect(result.success).toBe(true);
			expect(fs.mkdir).toHaveBeenCalledWith(expect.stringContaining('subdir'), { recursive: true });
		});

		it('should return error for directory traversal attempts', async () => {
			const handler = handlers.get('autorun:writeDoc');

			const result = await handler!({} as any, '/test/folder', '../etc/passwd', 'content');
			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid filename');
		});

		it('should overwrite existing file', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.writeFile).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:writeDoc');
			const result = await handler!({} as any, '/test/folder', 'existing', 'new content');

			expect(result.success).toBe(true);
			expect(fs.writeFile).toHaveBeenCalled();
		});

		it('should handle filename with or without .md extension', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.writeFile).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:writeDoc');

			await handler!({} as any, '/test/folder', 'doc1', 'content');
			expect(fs.writeFile).toHaveBeenCalledWith(
				expect.stringContaining('doc1.md'),
				'content',
				'utf-8'
			);

			await handler!({} as any, '/test/folder', 'doc2.md', 'content');
			expect(fs.writeFile).toHaveBeenCalledWith(
				expect.stringContaining('doc2.md'),
				'content',
				'utf-8'
			);
		});
	});

	describe('autorun:deleteFolder', () => {
		it('should remove the playbooks folder', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
			} as any);
			vi.mocked(fs.rm).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:deleteFolder');
			const result = await handler!({} as any, '/test/project');

			expect(result.success).toBe(true);
			expect(fs.rm).toHaveBeenCalledWith(path.join('/test/project', '.maestro/playbooks'), {
				recursive: true,
				force: true,
			});
		});

		it('should handle non-existent folder gracefully', async () => {
			const error = new Error('ENOENT');
			vi.mocked(fs.stat).mockRejectedValue(error);

			const handler = handlers.get('autorun:deleteFolder');
			const result = await handler!({} as any, '/test/project');

			expect(result.success).toBe(true);
			expect(fs.rm).not.toHaveBeenCalled();
		});

		it('should skip non-directory paths without error', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => false,
			} as any);

			const handler = handlers.get('autorun:deleteFolder');
			const result = await handler!({} as any, '/test/project');

			// Both canonical and legacy are non-directories, so nothing to delete
			expect(result.success).toBe(true);
			expect(fs.rm).not.toHaveBeenCalled();
		});

		it('should return error for invalid project path', async () => {
			const handler = handlers.get('autorun:deleteFolder');

			const result1 = await handler!({} as any, '');
			expect(result1.success).toBe(false);
			expect(result1.error).toContain('Invalid project path');

			const result2 = await handler!({} as any, null);
			expect(result2.success).toBe(false);
			expect(result2.error).toContain('Invalid project path');
		});
	});

	describe('autorun:listImages', () => {
		it('should return array of image files for a document', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.readdir).mockResolvedValue([
				'doc1-1234567890.png',
				'doc1-1234567891.jpg',
				'other-9999.png',
			] as any);

			const handler = handlers.get('autorun:listImages');
			const result = await handler!({} as any, '/test/folder', 'doc1');

			expect(result.success).toBe(true);
			expect(result.images).toHaveLength(2);
			expect(result.images[0].filename).toBe('doc1-1234567890.png');
			expect(result.images[0].relativePath).toBe('images/doc1-1234567890.png');
		});

		it('should filter by valid image extensions', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.readdir).mockResolvedValue([
				'doc1-123.png',
				'doc1-124.jpg',
				'doc1-125.jpeg',
				'doc1-126.gif',
				'doc1-127.webp',
				'doc1-128.svg',
				'doc1-129.txt',
				'doc1-130.pdf',
			] as any);

			const handler = handlers.get('autorun:listImages');
			const result = await handler!({} as any, '/test/folder', 'doc1');

			expect(result.success).toBe(true);
			expect(result.images).toHaveLength(6);
			expect(result.images.map((i: any) => i.filename)).not.toContain('doc1-129.txt');
			expect(result.images.map((i: any) => i.filename)).not.toContain('doc1-130.pdf');
		});

		it('should handle empty images folder', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.readdir).mockResolvedValue([]);

			const handler = handlers.get('autorun:listImages');
			const result = await handler!({} as any, '/test/folder', 'doc1');

			expect(result.success).toBe(true);
			expect(result.images).toEqual([]);
		});

		it('should handle non-existent images folder', async () => {
			vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'));

			const handler = handlers.get('autorun:listImages');
			const result = await handler!({} as any, '/test/folder', 'doc1');

			expect(result.success).toBe(true);
			expect(result.images).toEqual([]);
		});

		it('should sanitize directory traversal in document name using basename', async () => {
			// The code uses path.basename() to sanitize the document name,
			// so '../etc' becomes 'etc' (safe) and 'path/to/doc' becomes 'doc' (safe)
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.readdir).mockResolvedValue([]);

			const handler = handlers.get('autorun:listImages');

			// ../etc gets sanitized to 'etc' by path.basename
			const result1 = await handler!({} as any, '/test/folder', '../etc');
			expect(result1.success).toBe(true);
			expect(result1.images).toEqual([]);

			// path/to/doc gets sanitized to 'doc' by path.basename
			const result2 = await handler!({} as any, '/test/folder', 'path/to/doc');
			expect(result2.success).toBe(true);
			expect(result2.images).toEqual([]);
		});
	});

	describe('autorun:saveImage', () => {
		it('should save image to images subdirectory', async () => {
			vi.mocked(fs.mkdir).mockResolvedValue(undefined);
			vi.mocked(fs.writeFile).mockResolvedValue(undefined);

			const base64Data = Buffer.from('fake image data').toString('base64');

			const handler = handlers.get('autorun:saveImage');
			const result = await handler!({} as any, '/test/folder', 'doc1', base64Data, 'png');

			expect(result.success).toBe(true);
			expect(fs.mkdir).toHaveBeenCalledWith(expect.stringContaining('images'), { recursive: true });
			expect(fs.writeFile).toHaveBeenCalled();
			expect(result.relativePath).toMatch(/^images\/doc1-\d+\.png$/);
		});

		it('should return error for invalid image extension', async () => {
			const handler = handlers.get('autorun:saveImage');

			const result1 = await handler!({} as any, '/test/folder', 'doc1', 'data', 'exe');
			expect(result1.success).toBe(false);
			expect(result1.error).toContain('Invalid image extension');

			const result2 = await handler!({} as any, '/test/folder', 'doc1', 'data', 'php');
			expect(result2.success).toBe(false);
			expect(result2.error).toContain('Invalid image extension');
		});

		it('should accept valid image extensions', async () => {
			vi.mocked(fs.mkdir).mockResolvedValue(undefined);
			vi.mocked(fs.writeFile).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:saveImage');
			const validExtensions = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'];

			for (const ext of validExtensions) {
				const result = await handler!({} as any, '/test/folder', 'doc1', 'ZmFrZQ==', ext);
				expect(result.success).toBe(true);
				expect(result.relativePath).toContain(`.${ext}`);
			}
		});

		it('should sanitize directory traversal in document name using basename', async () => {
			// The code uses path.basename() to sanitize the document name,
			// so '../etc' becomes 'etc' (safe) and 'path/to/doc' becomes 'doc' (safe)
			vi.mocked(fs.mkdir).mockResolvedValue(undefined);
			vi.mocked(fs.writeFile).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:saveImage');

			// ../etc gets sanitized to 'etc' by path.basename
			const result1 = await handler!({} as any, '/test/folder', '../etc', 'ZmFrZQ==', 'png');
			expect(result1.success).toBe(true);
			expect(result1.relativePath).toMatch(/images\/etc-\d+\.png/);

			// path/to/doc gets sanitized to 'doc' by path.basename
			const result2 = await handler!({} as any, '/test/folder', 'path/to/doc', 'ZmFrZQ==', 'png');
			expect(result2.success).toBe(true);
			expect(result2.relativePath).toMatch(/images\/doc-\d+\.png/);
		});

		it('should generate unique filenames with timestamp', async () => {
			vi.mocked(fs.mkdir).mockResolvedValue(undefined);
			vi.mocked(fs.writeFile).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:saveImage');
			const result = await handler!({} as any, '/test/folder', 'doc1', 'ZmFrZQ==', 'png');

			expect(result.success).toBe(true);
			expect(result.relativePath).toMatch(/images\/doc1-\d+\.png/);
		});
	});

	describe('autorun:deleteImage', () => {
		it('should remove image file', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.unlink).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:deleteImage');
			const result = await handler!({} as any, '/test/folder', 'images/doc1-123.png');

			expect(result.success).toBe(true);
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining('images'));
		});

		it('should return error for missing image', async () => {
			vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'));

			const handler = handlers.get('autorun:deleteImage');
			const result = await handler!({} as any, '/test/folder', 'images/nonexistent.png');

			expect(result.success).toBe(false);
			expect(result.error).toContain('Image file not found');
		});

		it('should only allow deleting from images folder', async () => {
			const handler = handlers.get('autorun:deleteImage');

			const result1 = await handler!({} as any, '/test/folder', 'doc1.md');
			expect(result1.success).toBe(false);
			expect(result1.error).toContain('Invalid image path');

			const result2 = await handler!({} as any, '/test/folder', '../images/test.png');
			expect(result2.success).toBe(false);
			expect(result2.error).toContain('Invalid image path');

			const result3 = await handler!({} as any, '/test/folder', '/absolute/path.png');
			expect(result3.success).toBe(false);
			expect(result3.error).toContain('Invalid image path');
		});
	});

	describe('autorun:watchFolder', () => {
		it('should start watching a folder', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
			} as any);

			const chokidar = await import('chokidar');

			const handler = handlers.get('autorun:watchFolder');
			const result = await handler!({ sender: { id: 1 } } as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(chokidar.default.watch).toHaveBeenCalledWith('/test/folder', expect.any(Object));
		});

		it('watches only what it reports: no dependency trees, no non-markdown files', async () => {
			vi.mocked(fs.stat).mockResolvedValue({ isDirectory: () => true } as any);
			const chokidar = await import('chokidar');
			vi.mocked(chokidar.default.watch).mockClear();

			const handler = handlers.get('autorun:watchFolder');
			// rc leases each watch to the requesting window, so the event needs a sender.
			await handler!({ sender: { id: 1 } } as any, '/repo/.maestro/playbooks');

			const options = vi.mocked(chokidar.default.watch).mock.calls[0][1] as {
				ignored: Array<RegExp | ((p: string, stats?: { isFile(): boolean }) => boolean)>;
			};
			const matcher = options.ignored.find((m) => typeof m === 'function') as (
				p: string,
				stats?: { isFile(): boolean }
			) => boolean;
			const file = { isFile: () => true };
			expect(matcher('/repo/.maestro/playbooks/plan.md', file)).toBe(false);
			expect(matcher('/repo/.maestro/playbooks/app/node_modules')).toBe(true);
			expect(matcher('/repo/.maestro/playbooks/app/src/index.ts', file)).toBe(true);
			// A directory is still walked, so a document deeper down is still seen.
			expect(matcher('/repo/.maestro/playbooks/app/src')).toBe(false);
		});

		it('should create folder if it does not exist', async () => {
			vi.mocked(fs.stat)
				.mockRejectedValueOnce(new Error('ENOENT'))
				.mockResolvedValueOnce({ isDirectory: () => true } as any);
			vi.mocked(fs.mkdir).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:watchFolder');
			const result = await handler!({ sender: { id: 1 } } as any, '/test/newfolder');

			expect(result.success).toBe(true);
			expect(fs.mkdir).toHaveBeenCalledWith('/test/newfolder', { recursive: true });
		});

		it('should return error if path is not a directory', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => false,
			} as any);

			const handler = handlers.get('autorun:watchFolder');
			const result = await handler!({ sender: { id: 1 } } as any, '/test/file.txt');

			expect(result.success).toBe(false);
			expect(result.error).toContain('Path is not a directory');
		});
	});

	// The renderer matches watcher names against `autorun:listDocs` entries,
	// which always use forward slashes (#2346).
	describe('autoRunWatchName', () => {
		it('uses forward slashes for a nested Windows document', () => {
			expect(
				autoRunWatchName('C:\\docs\\playbook', 'C:\\docs\\playbook\\runs\\loop-03.md', path.win32)
			).toBe('runs/loop-03.md');
		});

		it('leaves a nested POSIX document as it is', () => {
			expect(autoRunWatchName('/docs/playbook', '/docs/playbook/runs/loop-03.md', path.posix)).toBe(
				'runs/loop-03.md'
			);
		});

		it('sends the listDocs form of a nested document to the renderer', async () => {
			vi.useFakeTimers();
			try {
				vi.mocked(fs.stat).mockResolvedValue({ isDirectory: () => true } as any);
				const events = new Map<string, (p: string) => void>();
				mockChokidarWatch.mockReturnValueOnce({
					on: vi.fn(function (this: unknown, event: string, cb: (p: string) => void) {
						events.set(event, cb);
						return this;
					}),
					close: mockWatcherClose,
				} as any);

				const folder = path.join(path.sep, 'docs', 'playbook');
				const result = await handlers.get('autorun:watchFolder')!(
					{ sender: { id: 1 } } as any,
					folder
				);
				expect(result.success).toBe(true);
				events.get('add')!(path.join(folder, 'runs', 'loop-03.md'));
				await vi.advanceTimersByTimeAsync(400);

				expect(mockMainWindow.webContents!.send).toHaveBeenCalledWith('autorun:fileChanged', {
					folderPath: folder,
					filename: 'runs/loop-03',
					eventType: 'rename',
				});
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe('autorun:unwatchFolder', () => {
		it('should stop watching a folder', async () => {
			// First start watching
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
			} as any);

			const watchHandler = handlers.get('autorun:watchFolder');
			await watchHandler!({ sender: { id: 1 } } as any, '/test/folder');

			// Then stop watching
			const unwatchHandler = handlers.get('autorun:unwatchFolder');
			const result = await unwatchHandler!({ sender: { id: 1 } } as any, '/test/folder');

			expect(result.success).toBe(true);
		});

		it('should handle unwatching a folder that was not being watched', async () => {
			const unwatchHandler = handlers.get('autorun:unwatchFolder');
			const result = await unwatchHandler!({ sender: { id: 1 } } as any, '/test/other');

			expect(result.success).toBe(true);
		});
	});

	describe('autorun:createBackup', () => {
		it('should create backup copy of document', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.copyFile).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:createBackup');
			const result = await handler!({} as any, '/test/folder', 'doc1');

			expect(result.success).toBe(true);
			expect(fs.copyFile).toHaveBeenCalledWith(
				expect.stringContaining('doc1.md'),
				expect.stringContaining('doc1.backup.md')
			);
			expect(result.backupFilename).toBe('doc1.backup.md');
		});

		it('should return error for missing source file', async () => {
			vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'));

			const handler = handlers.get('autorun:createBackup');
			const result = await handler!({} as any, '/test/folder', 'nonexistent');

			expect(result.success).toBe(false);
			expect(result.error).toContain('Source file not found');
		});

		it('should return error for directory traversal', async () => {
			const handler = handlers.get('autorun:createBackup');
			const result = await handler!({} as any, '/test/folder', '../etc/passwd');

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid filename');
		});
	});

	describe('autorun:restoreBackup', () => {
		it('should restore document from backup', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.copyFile).mockResolvedValue(undefined);
			vi.mocked(fs.unlink).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:restoreBackup');
			const result = await handler!({} as any, '/test/folder', 'doc1');

			expect(result.success).toBe(true);
			expect(fs.copyFile).toHaveBeenCalledWith(
				expect.stringContaining('doc1.backup.md'),
				expect.stringContaining('doc1.md')
			);
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining('doc1.backup.md'));
		});

		it('should return error for missing backup file', async () => {
			vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'));

			const handler = handlers.get('autorun:restoreBackup');
			const result = await handler!({} as any, '/test/folder', 'nobkp');

			expect(result.success).toBe(false);
			expect(result.error).toContain('Backup file not found');
		});

		it('should return error for directory traversal', async () => {
			const handler = handlers.get('autorun:restoreBackup');
			const result = await handler!({} as any, '/test/folder', '../etc/passwd');

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid filename');
		});
	});

	describe('autorun:deleteBackups', () => {
		it('should delete all backup files in folder', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
			} as any);
			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: 'doc1.backup.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
				{
					name: 'doc2.backup.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
				{
					name: 'doc3.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
			] as any);
			vi.mocked(fs.unlink).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:deleteBackups');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(fs.unlink).toHaveBeenCalledTimes(2);
			expect(result.deletedCount).toBe(2);
		});

		it('should handle folder with no backups', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
			} as any);
			vi.mocked(fs.readdir).mockResolvedValue([
				{
					name: 'doc1.md',
					isDirectory: () => false,
					isFile: () => true,
					isSymbolicLink: () => false,
				},
			] as any);

			const handler = handlers.get('autorun:deleteBackups');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(fs.unlink).not.toHaveBeenCalled();
			expect(result.deletedCount).toBe(0);
		});

		it('should recursively delete backups in subdirectories', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => true,
			} as any);
			vi.mocked(fs.readdir)
				.mockResolvedValueOnce([
					{
						name: 'doc1.backup.md',
						isDirectory: () => false,
						isFile: () => true,
						isSymbolicLink: () => false,
					},
					{
						name: 'subfolder',
						isDirectory: () => true,
						isFile: () => false,
						isSymbolicLink: () => false,
					},
				] as any)
				.mockResolvedValueOnce([
					{
						name: 'nested.backup.md',
						isDirectory: () => false,
						isFile: () => true,
						isSymbolicLink: () => false,
					},
				] as any);
			vi.mocked(fs.unlink).mockResolvedValue(undefined);

			const handler = handlers.get('autorun:deleteBackups');
			const result = await handler!({} as any, '/test/folder');

			expect(result.success).toBe(true);
			expect(fs.unlink).toHaveBeenCalledTimes(2);
			expect(result.deletedCount).toBe(2);
		});

		it('should return error if path is not a directory', async () => {
			vi.mocked(fs.stat).mockResolvedValue({
				isDirectory: () => false,
			} as any);

			const handler = handlers.get('autorun:deleteBackups');
			const result = await handler!({} as any, '/test/file.txt');

			expect(result.success).toBe(false);
			expect(result.error).toContain('Path is not a directory');
		});
	});

	describe('SSH remote operations', () => {
		describe('autorun:saveImage SSH', () => {
			it('should use mkdirRemote and writeFileRemote when sshRemoteId is provided', async () => {
				// Mock existsRemote to say images directory doesn't exist
				mockExistsRemote.mockResolvedValue({ success: true, data: false });
				mockMkdirRemote.mockResolvedValue({ success: true });
				mockWriteFileRemote.mockResolvedValue({ success: true });

				const base64Data = Buffer.from('fake image data').toString('base64');

				const handler = handlers.get('autorun:saveImage');
				const result = await handler!(
					{} as any,
					'/remote/folder',
					'doc1',
					base64Data,
					'png',
					'ssh-remote-1'
				);

				expect(result.success).toBe(true);
				expect(result.relativePath).toMatch(/^images\/doc1-\d+\.png$/);

				// Verify remote operations were called
				expect(mockExistsRemote).toHaveBeenCalledWith('/remote/folder/images', sampleSshRemote);
				expect(mockMkdirRemote).toHaveBeenCalledWith(
					'/remote/folder/images',
					sampleSshRemote,
					true
				);
				expect(mockWriteFileRemote).toHaveBeenCalledWith(
					expect.stringContaining('/remote/folder/images/doc1-'),
					expect.any(Buffer),
					sampleSshRemote
				);

				// Local fs should NOT be called
				expect(fs.mkdir).not.toHaveBeenCalled();
				expect(fs.writeFile).not.toHaveBeenCalled();
			});

			it('should use local fs when sshRemoteId is not provided', async () => {
				vi.mocked(fs.mkdir).mockResolvedValue(undefined);
				vi.mocked(fs.writeFile).mockResolvedValue(undefined);

				const base64Data = Buffer.from('fake image data').toString('base64');

				const handler = handlers.get('autorun:saveImage');
				const result = await handler!({} as any, '/test/folder', 'doc1', base64Data, 'png');

				expect(result.success).toBe(true);
				expect(fs.mkdir).toHaveBeenCalled();
				expect(fs.writeFile).toHaveBeenCalled();

				// Remote operations should NOT be called
				expect(mockExistsRemote).not.toHaveBeenCalled();
				expect(mockMkdirRemote).not.toHaveBeenCalled();
				expect(mockWriteFileRemote).not.toHaveBeenCalled();
			});
		});

		describe('autorun:deleteImage SSH', () => {
			it('should use deleteRemote when sshRemoteId is provided', async () => {
				mockDeleteRemote.mockResolvedValue({ success: true });

				const handler = handlers.get('autorun:deleteImage');
				const result = await handler!(
					{} as any,
					'/remote/folder',
					'images/doc1-123.png',
					'ssh-remote-1'
				);

				expect(result.success).toBe(true);
				expect(mockDeleteRemote).toHaveBeenCalledWith(
					'/remote/folder/images/doc1-123.png',
					sampleSshRemote,
					false
				);

				// Local fs should NOT be called
				expect(fs.access).not.toHaveBeenCalled();
				expect(fs.unlink).not.toHaveBeenCalled();
			});

			it('should use local fs when sshRemoteId is not provided', async () => {
				vi.mocked(fs.access).mockResolvedValue(undefined);
				vi.mocked(fs.unlink).mockResolvedValue(undefined);

				const handler = handlers.get('autorun:deleteImage');
				const result = await handler!({} as any, '/test/folder', 'images/doc1-123.png');

				expect(result.success).toBe(true);
				expect(fs.access).toHaveBeenCalled();
				expect(fs.unlink).toHaveBeenCalled();

				// Remote operations should NOT be called
				expect(mockDeleteRemote).not.toHaveBeenCalled();
			});
		});

		describe('autorun:listImages SSH', () => {
			it('should use existsRemote and readDirRemote when sshRemoteId is provided', async () => {
				mockExistsRemote.mockResolvedValue({ success: true, data: true });
				mockReadDirRemote.mockResolvedValue({
					success: true,
					data: [
						{ name: 'doc1-123.png', isDirectory: false, isSymlink: false },
						{ name: 'doc1-456.jpg', isDirectory: false, isSymlink: false },
						{ name: 'other-789.png', isDirectory: false, isSymlink: false },
					],
				});

				const handler = handlers.get('autorun:listImages');
				const result = await handler!({} as any, '/remote/folder', 'doc1', 'ssh-remote-1');

				expect(result.success).toBe(true);
				expect(result.images).toHaveLength(2);
				expect(result.images[0].filename).toBe('doc1-123.png');
				expect(result.images[1].filename).toBe('doc1-456.jpg');

				// Verify remote operations were called
				expect(mockExistsRemote).toHaveBeenCalledWith('/remote/folder/images', sampleSshRemote);
				expect(mockReadDirRemote).toHaveBeenCalledWith('/remote/folder/images', sampleSshRemote);

				// Local fs should NOT be called
				expect(fs.access).not.toHaveBeenCalled();
				expect(fs.readdir).not.toHaveBeenCalled();
			});

			it('should return empty images when remote images directory does not exist', async () => {
				mockExistsRemote.mockResolvedValue({ success: true, data: false });

				const handler = handlers.get('autorun:listImages');
				const result = await handler!({} as any, '/remote/folder', 'doc1', 'ssh-remote-1');

				expect(result.success).toBe(true);
				expect(result.images).toEqual([]);
				expect(mockReadDirRemote).not.toHaveBeenCalled();
			});
		});

		describe('autorun:createBackup SSH', () => {
			it('should use readFileRemote and writeFileRemote when sshRemoteId is provided', async () => {
				mockReadFileRemote.mockResolvedValue({
					success: true,
					data: '# Original Content',
				});
				mockWriteFileRemote.mockResolvedValue({ success: true });

				const handler = handlers.get('autorun:createBackup');
				const result = await handler!({} as any, '/remote/folder', 'doc1', 'ssh-remote-1');

				expect(result.success).toBe(true);
				expect(result.backupFilename).toBe('doc1.backup.md');

				// Verify remote operations were called
				expect(mockReadFileRemote).toHaveBeenCalledWith('/remote/folder/doc1.md', sampleSshRemote);
				expect(mockWriteFileRemote).toHaveBeenCalledWith(
					'/remote/folder/doc1.backup.md',
					'# Original Content',
					sampleSshRemote
				);

				// Local fs should NOT be called
				expect(fs.access).not.toHaveBeenCalled();
				expect(fs.copyFile).not.toHaveBeenCalled();
			});

			it('should use local fs when sshRemoteId is not provided', async () => {
				vi.mocked(fs.access).mockResolvedValue(undefined);
				vi.mocked(fs.copyFile).mockResolvedValue(undefined);

				const handler = handlers.get('autorun:createBackup');
				const result = await handler!({} as any, '/test/folder', 'doc1');

				expect(result.success).toBe(true);
				expect(fs.access).toHaveBeenCalled();
				expect(fs.copyFile).toHaveBeenCalled();

				// Remote operations should NOT be called
				expect(mockReadFileRemote).not.toHaveBeenCalled();
				expect(mockWriteFileRemote).not.toHaveBeenCalled();
			});
		});

		describe('autorun:restoreBackup SSH', () => {
			it('should use remote utilities for read, write, and delete operations when sshRemoteId is provided', async () => {
				mockReadFileRemote.mockResolvedValue({
					success: true,
					data: '# Backup Content',
				});
				mockWriteFileRemote.mockResolvedValue({ success: true });
				mockDeleteRemote.mockResolvedValue({ success: true });

				const handler = handlers.get('autorun:restoreBackup');
				const result = await handler!({} as any, '/remote/folder', 'doc1', 'ssh-remote-1');

				expect(result.success).toBe(true);

				// Verify remote operations were called in order
				expect(mockReadFileRemote).toHaveBeenCalledWith(
					'/remote/folder/doc1.backup.md',
					sampleSshRemote
				);
				expect(mockWriteFileRemote).toHaveBeenCalledWith(
					'/remote/folder/doc1.md',
					'# Backup Content',
					sampleSshRemote
				);
				expect(mockDeleteRemote).toHaveBeenCalledWith(
					'/remote/folder/doc1.backup.md',
					sampleSshRemote,
					false
				);

				// Local fs should NOT be called
				expect(fs.access).not.toHaveBeenCalled();
				expect(fs.copyFile).not.toHaveBeenCalled();
				expect(fs.unlink).not.toHaveBeenCalled();
			});

			it('should continue even if remote backup delete fails', async () => {
				mockReadFileRemote.mockResolvedValue({
					success: true,
					data: '# Backup Content',
				});
				mockWriteFileRemote.mockResolvedValue({ success: true });
				mockDeleteRemote.mockResolvedValue({
					success: false,
					error: 'Delete failed',
				});

				const handler = handlers.get('autorun:restoreBackup');
				const result = await handler!({} as any, '/remote/folder', 'doc1', 'ssh-remote-1');

				// Restore should still succeed even if backup delete fails
				expect(result.success).toBe(true);
			});
		});

		describe('autorun:createWorkingCopy SSH', () => {
			it('should use mkdirRemote and remote file copy when sshRemoteId is provided', async () => {
				mockReadFileRemote.mockResolvedValue({
					success: true,
					data: '# Source Content',
				});
				mockMkdirRemote.mockResolvedValue({ success: true });
				mockWriteFileRemote.mockResolvedValue({ success: true });

				const handler = handlers.get('autorun:createWorkingCopy');
				const result = await handler!({} as any, '/remote/folder', 'doc1', 1, 'ssh-remote-1');

				expect(result.success).toBe(true);
				expect(result.workingCopyPath).toMatch(/^runs\/doc1-\d+-loop-1$/);
				expect(result.originalPath).toBe('doc1');

				// Verify remote operations were called
				expect(mockReadFileRemote).toHaveBeenCalledWith('/remote/folder/doc1.md', sampleSshRemote);
				expect(mockMkdirRemote).toHaveBeenCalledWith('/remote/folder/runs', sampleSshRemote, true);
				expect(mockWriteFileRemote).toHaveBeenCalledWith(
					expect.stringContaining('/remote/folder/runs/doc1-'),
					'# Source Content',
					sampleSshRemote
				);

				// Local fs should NOT be called
				expect(fs.access).not.toHaveBeenCalled();
				expect(fs.mkdir).not.toHaveBeenCalled();
				expect(fs.copyFile).not.toHaveBeenCalled();
			});

			it('should handle subdirectory paths correctly with SSH', async () => {
				mockReadFileRemote.mockResolvedValue({
					success: true,
					data: '# Nested Content',
				});
				mockMkdirRemote.mockResolvedValue({ success: true });
				mockWriteFileRemote.mockResolvedValue({ success: true });

				const handler = handlers.get('autorun:createWorkingCopy');
				const result = await handler!(
					{} as any,
					'/remote/folder',
					'subdir/nested-doc',
					2,
					'ssh-remote-1'
				);

				expect(result.success).toBe(true);
				expect(result.workingCopyPath).toMatch(/^runs\/subdir\/nested-doc-\d+-loop-2$/);
				expect(result.originalPath).toBe('subdir/nested-doc');

				// Verify remote mkdir creates the correct subdirectory
				expect(mockMkdirRemote).toHaveBeenCalledWith(
					'/remote/folder/runs/subdir',
					sampleSshRemote,
					true
				);
			});
		});

		describe('autorun:deleteBackups SSH', () => {
			it('should use readDirRemote and deleteRemote when sshRemoteId is provided', async () => {
				mockReadDirRemote.mockResolvedValue({
					success: true,
					data: [
						{ name: 'doc1.backup.md', isDirectory: false, isSymlink: false },
						{ name: 'doc2.backup.md', isDirectory: false, isSymlink: false },
						{ name: 'doc3.md', isDirectory: false, isSymlink: false },
					],
				});
				mockDeleteRemote.mockResolvedValue({ success: true });

				const handler = handlers.get('autorun:deleteBackups');
				const result = await handler!({} as any, '/remote/folder', 'ssh-remote-1');

				expect(result.success).toBe(true);
				expect(result.deletedCount).toBe(2);

				// Verify remote operations were called
				expect(mockReadDirRemote).toHaveBeenCalledWith('/remote/folder', sampleSshRemote);
				expect(mockDeleteRemote).toHaveBeenCalledTimes(2);
				expect(mockDeleteRemote).toHaveBeenCalledWith(
					'/remote/folder/doc1.backup.md',
					sampleSshRemote,
					false
				);
				expect(mockDeleteRemote).toHaveBeenCalledWith(
					'/remote/folder/doc2.backup.md',
					sampleSshRemote,
					false
				);

				// Local fs should NOT be called
				expect(fs.stat).not.toHaveBeenCalled();
				expect(fs.readdir).not.toHaveBeenCalled();
				expect(fs.unlink).not.toHaveBeenCalled();
			});

			it('should recursively delete backups in subdirectories with SSH', async () => {
				// Root directory has one backup and one subdirectory
				mockReadDirRemote
					.mockResolvedValueOnce({
						success: true,
						data: [
							{ name: 'doc1.backup.md', isDirectory: false, isSymlink: false },
							{ name: 'subfolder', isDirectory: true, isSymlink: false },
						],
					})
					// Subdirectory has one backup
					.mockResolvedValueOnce({
						success: true,
						data: [{ name: 'nested.backup.md', isDirectory: false, isSymlink: false }],
					});
				mockDeleteRemote.mockResolvedValue({ success: true });

				const handler = handlers.get('autorun:deleteBackups');
				const result = await handler!({} as any, '/remote/folder', 'ssh-remote-1');

				expect(result.success).toBe(true);
				expect(result.deletedCount).toBe(2);
				expect(mockDeleteRemote).toHaveBeenCalledTimes(2);
			});

			it('should handle delete failures gracefully with SSH', async () => {
				mockReadDirRemote.mockResolvedValue({
					success: true,
					data: [
						{ name: 'doc1.backup.md', isDirectory: false, isSymlink: false },
						{ name: 'doc2.backup.md', isDirectory: false, isSymlink: false },
					],
				});
				// First delete succeeds, second fails
				mockDeleteRemote
					.mockResolvedValueOnce({ success: true })
					.mockResolvedValueOnce({ success: false, error: 'Permission denied' });

				const handler = handlers.get('autorun:deleteBackups');
				const result = await handler!({} as any, '/remote/folder', 'ssh-remote-1');

				// Should still succeed, just with fewer deletions
				expect(result.success).toBe(true);
				expect(result.deletedCount).toBe(1);
			});
		});

		describe('SSH remote lookup failure', () => {
			it('should throw error when SSH remote ID is not found', async () => {
				// Return empty array - no SSH remotes configured
				mockSettingsStore.get.mockImplementation((key: string, defaultValue?: unknown) => {
					if (key === 'sshRemotes') return [];
					return defaultValue;
				});

				const handler = handlers.get('autorun:saveImage');
				const result = await handler!(
					{} as any,
					'/remote/folder',
					'doc1',
					'ZmFrZQ==',
					'png',
					'non-existent-ssh-remote'
				);

				expect(result.success).toBe(false);
				expect(result.error).toContain('SSH remote not found');
			});

			it('should still use disabled SSH remote (does not check enabled status)', async () => {
				// Return SSH remote that is disabled
				// Note: Unlike marketplace/git/agentSessions handlers, autorun handlers
				// do NOT filter by enabled status - they just look up by ID
				mockSettingsStore.get.mockImplementation((key: string, defaultValue?: unknown) => {
					if (key === 'sshRemotes') return [{ ...sampleSshRemote, enabled: false }];
					return defaultValue;
				});

				// Mock remote operations - even disabled remotes will be used
				mockReadFileRemote.mockResolvedValue({
					success: true,
					data: '# Original Content',
				});
				mockWriteFileRemote.mockResolvedValue({ success: true });

				const handler = handlers.get('autorun:createBackup');
				const result = await handler!({} as any, '/remote/folder', 'doc1', 'ssh-remote-1');

				// The handler uses the disabled remote (doesn't check enabled status)
				// Remote operations are called with the disabled remote config
				expect(result.success).toBe(true);
				expect(mockReadFileRemote).toHaveBeenCalled();
				expect(mockWriteFileRemote).toHaveBeenCalled();
			});

			it('should not throw when sshRemotes setting is malformed', async () => {
				// Return a non-array value (simulating hand-edited or corrupted settings.json)
				mockSettingsStore.get.mockImplementation((key: string, defaultValue?: unknown) => {
					if (key === 'sshRemotes') return 'not-an-array';
					return defaultValue;
				});

				const base64Data = Buffer.from('fake image data').toString('base64');
				const handler = handlers.get('autorun:saveImage');

				const result = await handler!(
					{} as any,
					'/test/folder',
					'doc1',
					base64Data,
					'png',
					'ssh-remote-1'
				);

				expect(result.success).toBe(false);
				expect(result.error).toContain('SSH remote not found');
				expect(captureException).not.toHaveBeenCalled();
			});

			it('keeps local ENOENT and expected remote errors out of Sentry on autorun:listDocs', async () => {
				const missing = Object.assign(new Error('ENOENT: no such file or directory'), {
					code: 'ENOENT',
				});
				vi.mocked(fs.stat).mockRejectedValueOnce(missing);

				const listDocs = handlers.get('autorun:listDocs');
				const resMissing = await listDocs!({} as any, '/missing/folder');
				expect(resMissing.success).toBe(false);
				expect(captureException).not.toHaveBeenCalled();

				const boom = new Error('Unexpected disk I/O fault');
				vi.mocked(fs.stat).mockRejectedValueOnce(boom);
				const resBoom = await listDocs!({} as any, '/broken/folder');
				expect(resBoom.success).toBe(false);
				expect(captureException).toHaveBeenCalledTimes(1);
				expect(captureException).toHaveBeenCalledWith(boom, {
					context: '[AutoRun]',
					operation: 'listDocs',
				});
			});

			it('still reports local EIO errors containing "not found" in the path to Sentry', async () => {
				const ioError = Object.assign(new Error("EIO: i/o error, stat '/work/not found/tasks'"), {
					code: 'EIO',
				});
				vi.mocked(fs.stat).mockRejectedValueOnce(ioError);

				const listDocs = handlers.get('autorun:listDocs');
				const res = await listDocs!({} as any, '/work/not found/tasks');
				expect(res.success).toBe(false);
				expect(captureException).toHaveBeenCalledTimes(1);
				expect(captureException).toHaveBeenCalledWith(ioError, {
					context: '[AutoRun]',
					operation: 'listDocs',
				});
			});

			it('keeps local EACCES and EPERM permission refusals out of Sentry', async () => {
				const listDocs = handlers.get('autorun:listDocs');
				for (const code of ['EACCES', 'EPERM'] as const) {
					const permError = Object.assign(new Error(`${code}: permission denied`), { code });
					vi.mocked(fs.stat).mockRejectedValueOnce(permError);

					const res = await listDocs!({} as any, '/restricted/folder');
					expect(res.success).toBe(false);
				}
				expect(captureException).not.toHaveBeenCalled();
			});

			it('classifies remote errors by label prefix, not pathname text', async () => {
				const readDoc = handlers.get('autorun:readDoc');

				mockReadFileRemote.mockResolvedValueOnce({
					success: false,
					error: 'File not found: /work/a.md',
				});
				const missing = await readDoc!({} as any, '/work', 'a.md', 'ssh-remote-1');
				expect(missing.success).toBe(false);
				expect(captureException).not.toHaveBeenCalled();

				mockReadFileRemote.mockResolvedValueOnce({
					success: false,
					error: 'cat: /work/not found/a.md: Too many levels of symbolic links',
				});
				const rawError = await readDoc!({} as any, '/work/not found', 'a.md', 'ssh-remote-1');
				expect(rawError.success).toBe(false);
				expect(captureException).toHaveBeenCalledTimes(1);
				expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
					context: '[AutoRun]',
					operation: 'readDoc',
				});
			});
		});
	});
});
