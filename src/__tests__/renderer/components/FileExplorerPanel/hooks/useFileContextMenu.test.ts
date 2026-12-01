import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useFileContextMenu } from '../../../../../renderer/components/FileExplorerPanel/hooks/useFileContextMenu';
import type { FileNode } from '../../../../../renderer/types/fileTree';
import * as pathHelpers from '../../../../../renderer/components/FileExplorerPanel/utils/pathHelpers';
import * as modalStore from '../../../../../renderer/stores/modalStore';
import { useCenterFlashStore } from '../../../../../renderer/stores/centerFlashStore';
import { AGENT_MODES } from '../../../../helpers';

vi.mock('../../../../../renderer/hooks/ui/useClickOutside', () => ({
	useClickOutside: vi.fn(),
}));

vi.mock('../../../../../renderer/hooks/ui/useContextMenuPosition', () => ({
	useContextMenuPosition: vi.fn(() => ({ top: 100, left: 200, ready: true })),
}));

const openBatchRunnerWithPresets = vi.fn();
// Spread the real module so a new modalStore export cannot break this mock at
// import time. `fileExplorerStore` calls `registerExternalDestination` at module
// scope, and a factory mock that omits it throws before any test runs.
vi.mock('../../../../../renderer/stores/modalStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../../renderer/stores/modalStore')>()),
	useModalStore: { getState: vi.fn(() => ({ openModal: vi.fn() })) },
	getModalActions: vi.fn(() => ({ openBatchRunnerWithPresets })),
}));

// The Auto Run document list is the source of truth for what can be staged.
const batchDocumentList = vi.fn<() => string[]>(() => []);
vi.mock('../../../../../renderer/stores/batchStore', () => ({
	useBatchStore: (selector: (state: { documentList: string[] }) => unknown) =>
		selector({ documentList: batchDocumentList() }),
}));

vi.mock('../../../../../renderer/utils/clipboard', () => ({
	safeClipboardWrite: vi.fn(),
}));

vi.mock('../../../../../renderer/utils/sentry', () => ({
	captureException: vi.fn(),
}));

vi.mock('../../../../../renderer/utils/flashCopiedToClipboard', () => ({
	flashCopiedToClipboard: vi.fn(),
}));

const notifyToast = vi.fn();
vi.mock('../../../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../../renderer/stores/notificationStore')>()),
	notifyToast: (...args: unknown[]) => notifyToast(...args),
}));

vi.mock('../../../../../renderer/components/FileExplorerPanel/utils/pathHelpers', () => ({
	collectPreviewableFiles: vi.fn(() => [
		{ node: { name: 'a.md', type: 'file' }, path: 'docs/a.md' },
	]),
	findNodeAtPath: vi.fn((tree: FileNode[] | undefined, relativePath: string) => {
		const parts = relativePath.split('/').filter(Boolean);
		let children = tree;
		let node: FileNode | undefined;
		for (const part of parts) {
			node = children?.find((child) => child.name === part);
			children = node?.children;
		}
		return node ?? null;
	}),
}));

const fileNode: FileNode = { name: 'App.tsx', type: 'file' };
const folderNode: FileNode = {
	name: 'docs',
	type: 'folder',
	children: [{ name: 'a.md', type: 'file' }],
};

const session = {
	id: 'sess-1',
	fullPath: '/project',
	cwd: '/project',
	projectRoot: '/project',
	fileTree: [
		fileNode,
		{ name: 'README.md', type: 'file' },
		{ name: 'diagram.pdf', type: 'file' },
		folderNode,
	],
} as any;
const theme = {} as any;

const makeEvent = () =>
	({
		clientX: 100,
		clientY: 200,
		preventDefault: vi.fn(),
		stopPropagation: vi.fn(),
	}) as unknown as React.MouseEvent;

const defaultArgs = {
	session,
	theme,
	onShowFlash: vi.fn(),
	onFocusFileInGraph: vi.fn(),
	onOpenBrowserTabAt: vi.fn(),
	handleFileClick: vi.fn().mockResolvedValue(undefined),
	openRenameModal: vi.fn(),
	openDeleteModal: vi.fn().mockResolvedValue(undefined),
	openNewFileModal: vi.fn(),
	openNewFolderModal: vi.fn(),
	setSelectedFileIndex: vi.fn(),
	selectedPathsRef: { current: new Set<string>() },
	setSelectedPaths: vi.fn(),
	refreshFileTree: vi.fn().mockResolvedValue(undefined),
	sshRemoteId: undefined,
};

const mockMaestro = {
	shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
	fs: {
		delete: vi.fn().mockResolvedValue({ success: true }),
		deleteMany: vi.fn(async (paths: string[]) => ({
			results: paths.map((path) => ({ path, success: true })),
		})),
		downloadRemoteFile: vi.fn().mockResolvedValue({ success: true, path: '/local/App.tsx' }),
		copyPath: vi.fn().mockResolvedValue({ success: true }),
		compressFolder: vi
			.fn()
			.mockResolvedValue({ success: true, path: '/project/docs.zip', name: 'docs.zip' }),
	},
	dialog: { saveFile: vi.fn().mockResolvedValue('/local/App.tsx') },
};
(window as any).maestro = mockMaestro;

describe('useFileContextMenu', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('initialises with contextMenu = null', () => {
		const { result } = renderHook(() => useFileContextMenu(defaultArgs));
		expect(result.current.contextMenu).toBeNull();
	});

	it('openContextMenu sets contextMenu state', () => {
		const { result } = renderHook(() => useFileContextMenu(defaultArgs));
		const e = {
			clientX: 100,
			clientY: 200,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'App.tsx', 3);
		});
		expect(result.current.contextMenu?.path).toBe('App.tsx');
		expect(result.current.contextMenu?.node).toBe(fileNode);
	});

	it('openContextMenu calls setSelectedFileIndex', () => {
		const setSelectedFileIndex = vi.fn();
		const { result } = renderHook(() =>
			useFileContextMenu({ ...defaultArgs, setSelectedFileIndex })
		);
		const e = {
			clientX: 50,
			clientY: 60,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'App.tsx', 7);
		});
		expect(setSelectedFileIndex).toHaveBeenCalledWith(7);
	});

	it('openContextMenu clears multi-selection when right-clicking outside it', () => {
		const setSelectedPaths = vi.fn();
		const selectedPathsRef = { current: new Set(['README.md', 'docs/a.md']) };
		const { result } = renderHook(() =>
			useFileContextMenu({ ...defaultArgs, selectedPathsRef, setSelectedPaths })
		);
		const e = {
			clientX: 50,
			clientY: 60,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;

		act(() => {
			result.current.openContextMenu(e, fileNode, 'App.tsx', 7);
		});

		expect(setSelectedPaths).toHaveBeenCalledWith(expect.any(Set));
		expect((setSelectedPaths.mock.calls[0][0] as Set<string>).size).toBe(0);
	});

	it('closeContextMenu sets contextMenu to null', () => {
		const { result } = renderHook(() => useFileContextMenu(defaultArgs));
		const e = {
			clientX: 10,
			clientY: 20,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'App.tsx', 0);
		});
		act(() => {
			result.current.closeContextMenu();
		});
		expect(result.current.contextMenu).toBeNull();
	});

	it('handleCopyPath calls safeClipboardWrite with the absolute path', async () => {
		const { safeClipboardWrite } = await import('../../../../../renderer/utils/clipboard');
		const { result } = renderHook(() => useFileContextMenu(defaultArgs));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'src/App.tsx', 0);
		});
		act(() => {
			result.current.handleCopyPath();
		});
		expect(safeClipboardWrite).toHaveBeenCalledWith('/project/src/App.tsx');
		expect(result.current.contextMenu).toBeNull();
	});

	it('handleCopyFileName calls safeClipboardWrite with just the leaf name', async () => {
		const { safeClipboardWrite } = await import('../../../../../renderer/utils/clipboard');
		const { result } = renderHook(() => useFileContextMenu(defaultArgs));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'src/App.tsx', 0);
		});
		act(() => {
			result.current.handleCopyFileName();
		});
		expect(safeClipboardWrite).toHaveBeenCalledWith('App.tsx');
		expect(result.current.contextMenu).toBeNull();
	});

	it('handleOpenInDefaultApp calls shell.openPath', async () => {
		const { result } = renderHook(() => useFileContextMenu(defaultArgs));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'App.tsx', 0);
		});
		act(() => {
			result.current.handleOpenInDefaultApp();
		});
		await vi.waitFor(() =>
			expect(mockMaestro.shell.openPath).toHaveBeenCalledWith('/project/App.tsx')
		);
	});

	it('handleDownloadFile (Save a Copy) downloads a remote file to the chosen local path', async () => {
		const onShowFlash = vi.fn();
		const { result } = renderHook(() =>
			useFileContextMenu({ ...defaultArgs, sshRemoteId: 'remote-1', onShowFlash })
		);
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'src/App.tsx', 0);
		});
		await act(async () => {
			await result.current.handleDownloadFile();
		});
		expect(mockMaestro.dialog.saveFile).toHaveBeenCalledWith({
			defaultPath: 'App.tsx',
			title: 'Save a Copy',
		});
		expect(mockMaestro.fs.downloadRemoteFile).toHaveBeenCalledWith(
			'/project/src/App.tsx',
			'remote-1',
			'/local/App.tsx'
		);
		expect(onShowFlash).toHaveBeenCalledWith('Saved a copy of "App.tsx"');
		expect(result.current.contextMenu).toBeNull();
	});

	it('handleDownloadFile skips the download when the save dialog is cancelled', async () => {
		mockMaestro.dialog.saveFile.mockResolvedValueOnce(null);
		const { result } = renderHook(() =>
			useFileContextMenu({ ...defaultArgs, sshRemoteId: 'remote-1' })
		);
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'src/App.tsx', 0);
		});
		await act(async () => {
			await result.current.handleDownloadFile();
		});
		expect(mockMaestro.fs.downloadRemoteFile).not.toHaveBeenCalled();
	});

	it('handleDownloadFile (Save a Copy) copies a local file to the chosen path', async () => {
		const { result } = renderHook(() => useFileContextMenu(defaultArgs));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'src/App.tsx', 0);
		});
		await act(async () => {
			await result.current.handleDownloadFile();
		});
		expect(mockMaestro.dialog.saveFile).toHaveBeenCalledWith({
			defaultPath: 'App.tsx',
			title: 'Save a Copy',
		});
		expect(mockMaestro.fs.copyPath).toHaveBeenCalledWith('/project/src/App.tsx', '/local/App.tsx', {
			overwrite: true,
		});
		expect(mockMaestro.fs.downloadRemoteFile).not.toHaveBeenCalled();
	});

	it('handleOpenInExplorer calls shell.showItemInFolder', async () => {
		const { result } = renderHook(() => useFileContextMenu(defaultArgs));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'src/App.tsx', 0);
		});
		act(() => {
			result.current.handleOpenInExplorer();
		});
		await vi.waitFor(() =>
			expect(mockMaestro.shell.showItemInFolder).toHaveBeenCalledWith('/project/src/App.tsx')
		);
	});

	it('handlePreviewFile calls handleFileClick', async () => {
		const handleFileClick = vi.fn().mockResolvedValue(undefined);
		const { result } = renderHook(() => useFileContextMenu({ ...defaultArgs, handleFileClick }));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'App.tsx', 0);
		});
		await act(async () => {
			await result.current.handlePreviewFile();
		});
		expect(handleFileClick).toHaveBeenCalledWith(fileNode, 'App.tsx');
	});

	it('handleFocusInGraph calls onFocusFileInGraph with the path', () => {
		const onFocusFileInGraph = vi.fn();
		const { result } = renderHook(() => useFileContextMenu({ ...defaultArgs, onFocusFileInGraph }));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'docs/readme.md', 0);
		});
		act(() => {
			result.current.handleFocusInGraph();
		});
		expect(onFocusFileInGraph).toHaveBeenCalledWith('docs/readme.md');
	});

	it('handleOpenRename dispatches to openRenameModal', () => {
		const openRenameModal = vi.fn();
		const { result } = renderHook(() => useFileContextMenu({ ...defaultArgs, openRenameModal }));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'App.tsx', 0);
		});
		act(() => {
			result.current.handleOpenRename();
		});
		expect(openRenameModal).toHaveBeenCalledWith(fileNode, 'App.tsx');
	});

	it('handleOpenNewFile dispatches to openNewFileModal for folder', () => {
		const openNewFileModal = vi.fn();
		const { result } = renderHook(() => useFileContextMenu({ ...defaultArgs, openNewFileModal }));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, folderNode, 'docs', 0);
		});
		act(() => {
			result.current.handleOpenNewFile();
		});
		expect(openNewFileModal).toHaveBeenCalledWith('docs', '/project/docs');
	});

	it('handleOpenNewFolder dispatches to openNewFolderModal for folder', () => {
		const openNewFolderModal = vi.fn();
		const { result } = renderHook(() => useFileContextMenu({ ...defaultArgs, openNewFolderModal }));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, folderNode, 'docs', 0);
		});
		act(() => {
			result.current.handleOpenNewFolder();
		});
		expect(openNewFolderModal).toHaveBeenCalledWith('docs', '/project/docs');
	});

	it('handleNewAgentHere opens the newInstance modal seeded with the folder path', () => {
		const openModal = vi.fn();
		vi.mocked(modalStore.useModalStore.getState).mockReturnValueOnce({ openModal } as any);

		const { result } = renderHook(() => useFileContextMenu(defaultArgs));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, folderNode, 'docs', 0);
		});
		act(() => {
			result.current.handleNewAgentHere();
		});
		expect(openModal).toHaveBeenCalledWith('newInstance', {
			duplicatingSessionId: null,
			presetWorkingDir: '/project/docs',
			presetSshRemoteId: null,
		});
		expect(result.current.contextMenu).toBeNull();
	});

	it('handleNewAgentHere seeds the SSH remote for an SSH or hosted agent', () => {
		const openModal = vi.fn();
		vi.mocked(modalStore.useModalStore.getState).mockReturnValueOnce({ openModal } as any);

		const { result } = renderHook(() =>
			useFileContextMenu({ ...defaultArgs, sshRemoteId: 'remote-1' })
		);
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, folderNode, 'docs', 0);
		});
		act(() => {
			result.current.handleNewAgentHere();
		});
		expect(openModal).toHaveBeenCalledWith('newInstance', {
			duplicatingSessionId: null,
			presetWorkingDir: '/project/docs',
			presetSshRemoteId: 'remote-1',
		});
	});

	it('handleNewAgentHere joins nested folder paths with the base separator', () => {
		const openModal = vi.fn();
		vi.mocked(modalStore.useModalStore.getState).mockReturnValueOnce({ openModal } as any);

		const winSession = {
			...session,
			fullPath: 'C:\\Users\\Test',
			cwd: 'C:\\Users\\Test',
			projectRoot: 'C:\\Users\\Test',
		};
		const { result } = renderHook(() =>
			useFileContextMenu({ ...defaultArgs, session: winSession })
		);
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, folderNode, 'src/renderer', 0);
		});
		act(() => {
			result.current.handleNewAgentHere();
		});
		expect(openModal).toHaveBeenCalledWith('newInstance', {
			duplicatingSessionId: null,
			presetWorkingDir: 'C:\\Users\\Test\\src\\renderer',
			presetSshRemoteId: null,
		});
	});

	it('handleNewAgentHere is a no-op for file rows', () => {
		const openModal = vi.fn();
		vi.mocked(modalStore.useModalStore.getState).mockReturnValue({ openModal } as any);

		const { result } = renderHook(() => useFileContextMenu(defaultArgs));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, fileNode, 'App.tsx', 0);
		});
		act(() => {
			result.current.handleNewAgentHere();
		});
		expect(openModal).not.toHaveBeenCalled();
		expect(result.current.contextMenu).toBeNull();
	});

	it('handleOpenInMaestroBrowser encodes the file:// URL', async () => {
		const onOpenBrowserTabAt = vi.fn();
		const { result } = renderHook(() => useFileContextMenu({ ...defaultArgs, onOpenBrowserTabAt }));
		const htmlNode: FileNode = { name: 'index.html', type: 'file' };
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, htmlNode, 'public/index.html', 0);
		});
		act(() => {
			result.current.handleOpenInMaestroBrowser();
		});
		await vi.waitFor(() =>
			expect(onOpenBrowserTabAt).toHaveBeenCalledWith('file:///project/public/index.html', {
				title: 'index.html',
			})
		);
	});

	it('handleOpenInMaestroBrowser preserves Windows drive-letter file:// URLs', async () => {
		const onOpenBrowserTabAt = vi.fn();
		const windowsSession = {
			...session,
			fullPath: 'C:\\Users\\Test Project',
			cwd: 'C:\\Users\\Test Project',
			projectRoot: 'C:\\Users\\Test Project',
		} as any;
		const { result } = renderHook(() =>
			useFileContextMenu({ ...defaultArgs, session: windowsSession, onOpenBrowserTabAt })
		);
		const htmlNode: FileNode = { name: 'index.html', type: 'file' };
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, htmlNode, 'public/index.html', 0);
		});
		act(() => {
			result.current.handleOpenInMaestroBrowser();
		});
		await vi.waitFor(() =>
			expect(onOpenBrowserTabAt).toHaveBeenCalledWith(
				'file:///C:/Users/Test%20Project/public/index.html',
				{ title: 'index.html' }
			)
		);
	});

	// One set of actions for a local, an SSH, and a hosted agent. A remote file is
	// fetched to this machine first and the OS gets the fetched copy; a remote
	// folder, which has no location here, is shown in the Files panel instead.
	describe.each(AGENT_MODES)('in %s mode', (mode) => {
		const sshRemoteId = mode === 'local' ? undefined : 'r1';
		const copy = (p: string) => (mode === 'local' ? `/project/${p}` : '/local/App.tsx');
		const menuEvent = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;

		it('opens, reveals, and browses a file through a copy on this machine', async () => {
			const onOpenBrowserTabAt = vi.fn();
			const { result } = renderHook(() =>
				useFileContextMenu({ ...defaultArgs, sshRemoteId, onOpenBrowserTabAt })
			);
			const htmlNode: FileNode = { name: 'App.html', type: 'file' };
			const run = async (action: () => void) => {
				act(() => result.current.openContextMenu(menuEvent, htmlNode, 'src/App.html', 0));
				act(action);
			};
			await run(() => result.current.handleOpenInDefaultApp());
			await vi.waitFor(() =>
				expect(mockMaestro.shell.openPath).toHaveBeenCalledWith(copy('src/App.html'))
			);
			await run(() => result.current.handleOpenInExplorer());
			await vi.waitFor(() =>
				expect(mockMaestro.shell.showItemInFolder).toHaveBeenCalledWith(copy('src/App.html'))
			);
			await run(() => result.current.handleOpenInMaestroBrowser());
			await vi.waitFor(() =>
				expect(onOpenBrowserTabAt).toHaveBeenCalledWith(`file://${copy('src/App.html')}`, {
					title: 'App.html',
				})
			);
			expect(mockMaestro.fs.downloadRemoteFile).toHaveBeenCalledTimes(mode === 'local' ? 0 : 3);
		});

		it('opens every file of a multi-selection in its default app', async () => {
			const selectedPathsRef = { current: new Set(['README.md', 'diagram.pdf']) };
			const { result } = renderHook(() =>
				useFileContextMenu({ ...defaultArgs, sshRemoteId, selectedPathsRef })
			);
			act(() => result.current.handleOpenInDefaultAppMulti());
			await vi.waitFor(() => expect(mockMaestro.shell.openPath).toHaveBeenCalledTimes(2));
			expect(mockMaestro.fs.downloadRemoteFile).toHaveBeenCalledTimes(mode === 'local' ? 0 : 2);
		});

		it('reveals a folder: in the file manager locally, in the Files panel when remote', async () => {
			const { result } = renderHook(() => useFileContextMenu({ ...defaultArgs, sshRemoteId }));
			act(() => result.current.openContextMenu(menuEvent, folderNode, 'docs', 0));
			act(() => result.current.handleOpenInExplorer());
			if (mode === 'local') {
				await vi.waitFor(() =>
					expect(mockMaestro.shell.showItemInFolder).toHaveBeenCalledWith('/project/docs')
				);
			} else {
				// 🔒 A remote folder has no location on this computer.
				await vi.waitFor(() =>
					expect(useCenterFlashStore.getState().active?.message).toMatch(/remote host|Files panel/)
				);
				expect(mockMaestro.shell.showItemInFolder).not.toHaveBeenCalled();
				expect(mockMaestro.fs.downloadRemoteFile).not.toHaveBeenCalled();
			}
		});
	});

	it('handlePreviewAllInFolder opens modal when files exceed threshold', () => {
		const manyFiles = Array.from({ length: 30 }, (_, i) => ({
			node: { name: `f${i}.md`, type: 'file' },
			path: `docs/f${i}.md`,
		}));
		vi.mocked(pathHelpers.collectPreviewableFiles).mockReturnValueOnce(manyFiles as any);

		const openModal = vi.fn();
		vi.mocked(modalStore.useModalStore.getState).mockReturnValueOnce({ openModal } as any);

		const { result } = renderHook(() => useFileContextMenu(defaultArgs));
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;
		act(() => {
			result.current.openContextMenu(e, folderNode, 'docs', 0);
		});
		act(() => {
			result.current.handlePreviewAllInFolder();
		});
		expect(openModal).toHaveBeenCalledWith(
			'confirm',
			expect.objectContaining({ message: expect.stringContaining('30') })
		);
	});

	it('handlePreviewMulti previews selected previewable files', async () => {
		const handleFileClick = vi.fn().mockResolvedValue(undefined);
		const selectedPathsRef = { current: new Set(['README.md', 'diagram.pdf']) };
		const { result } = renderHook(() =>
			useFileContextMenu({ ...defaultArgs, selectedPathsRef, handleFileClick })
		);
		const e = {
			clientX: 10,
			clientY: 10,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as React.MouseEvent;

		act(() => {
			result.current.openContextMenu(e, fileNode, 'README.md', 0);
		});
		await act(async () => {
			await result.current.handlePreviewMulti();
		});

		expect(handleFileClick).toHaveBeenCalledWith(
			expect.objectContaining({ name: 'README.md' }),
			'README.md',
			// Not media, so the mode is irrelevant, but the multi-open path is what
			// decides play-vs-queue and it always says which it means.
			{ mediaMode: 'play' }
		);
		expect(handleFileClick).toHaveBeenCalledTimes(1);
	});

	describe('media', () => {
		const podcast: FileNode = { name: 'podcast.mp3', type: 'file' };
		const talk: FileNode = { name: 'talk.mp4', type: 'file' };
		const mediaSession = {
			...session,
			fileTree: [...session.fileTree, podcast, talk],
		} as any;

		/** Right-click `path`, with `selected` already selected in the tree. */
		function openMenu(
			result: { current: ReturnType<typeof useFileContextMenu> },
			node: FileNode,
			path: string
		) {
			const e = {
				clientX: 10,
				clientY: 10,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			} as unknown as React.MouseEvent;
			act(() => {
				result.current.openContextMenu(e, node, path, 0);
			});
		}

		it('plays the first media file of a multi-open and queues the rest', async () => {
			const handleFileClick = vi.fn().mockResolvedValue(undefined);
			const selectedPathsRef = { current: new Set(['podcast.mp3', 'talk.mp4']) };
			const { result } = renderHook(() =>
				useFileContextMenu({
					...defaultArgs,
					session: mediaSession,
					selectedPathsRef,
					handleFileClick,
				})
			);
			openMenu(result, podcast, 'podcast.mp3');
			await act(async () => {
				await result.current.handlePreviewMulti();
			});

			// Without this every file would steal the player from the one before and
			// only the last would survive.
			expect(handleFileClick.mock.calls.map((call) => [call[1], call[2]])).toEqual([
				['podcast.mp3', { mediaMode: 'play' }],
				['talk.mp4', { mediaMode: 'queue' }],
			]);
		});

		it('queues a single file without disturbing what is playing', async () => {
			const handleFileClick = vi.fn().mockResolvedValue(undefined);
			const { result } = renderHook(() =>
				useFileContextMenu({ ...defaultArgs, session: mediaSession, handleFileClick })
			);
			openMenu(result, podcast, 'podcast.mp3');
			await act(async () => {
				await result.current.handleQueueMedia();
			});

			expect(handleFileClick).toHaveBeenCalledWith(podcast, 'podcast.mp3', {
				mediaMode: 'queue',
			});
		});

		it('queues the whole selection when the click lands inside it', async () => {
			const handleFileClick = vi.fn().mockResolvedValue(undefined);
			const selectedPathsRef = { current: new Set(['podcast.mp3', 'talk.mp4', 'README.md']) };
			const { result } = renderHook(() =>
				useFileContextMenu({
					...defaultArgs,
					session: mediaSession,
					selectedPathsRef,
					handleFileClick,
				})
			);
			openMenu(result, talk, 'talk.mp4');
			await act(async () => {
				await result.current.handleQueueMedia();
			});

			// The non-media file in the selection is simply skipped.
			expect(handleFileClick.mock.calls.map((call) => call[1])).toEqual([
				'podcast.mp3',
				'talk.mp4',
			]);
		});

		it('says so when the selection has nothing playable', async () => {
			const onShowFlash = vi.fn();
			const handleFileClick = vi.fn().mockResolvedValue(undefined);
			const { result } = renderHook(() =>
				useFileContextMenu({
					...defaultArgs,
					session: mediaSession,
					handleFileClick,
					onShowFlash,
				})
			);
			openMenu(result, fileNode, 'App.tsx');
			await act(async () => {
				await result.current.handleQueueMedia();
			});

			expect(handleFileClick).not.toHaveBeenCalled();
			expect(onShowFlash).toHaveBeenCalledWith('No playable media in selection');
		});
	});

	it('handleOpenDeleteMulti opens the multi-delete modal', () => {
		const selectedPathsRef = { current: new Set(['README.md', 'docs/a.md']) };
		const { result } = renderHook(() => useFileContextMenu({ ...defaultArgs, selectedPathsRef }));

		act(() => {
			result.current.handleOpenDeleteMulti();
		});

		expect(result.current.multiDeleteModal?.nodes.map((node) => node.path)).toEqual([
			'README.md',
			'docs/a.md',
		]);
	});

	it('handleDeleteMulti deletes selected nodes and refreshes once', async () => {
		const refreshFileTree = vi.fn().mockResolvedValue(undefined);
		const setSelectedPaths = vi.fn();
		const selectedPathsRef = { current: new Set(['README.md', 'docs/a.md']) };
		const { result } = renderHook(() =>
			useFileContextMenu({ ...defaultArgs, selectedPathsRef, setSelectedPaths, refreshFileTree })
		);

		act(() => {
			result.current.handleOpenDeleteMulti();
		});
		await act(async () => {
			await result.current.handleDeleteMulti();
		});

		// One batched call for the whole selection, not one call per file - the
		// per-file loop put a round trip in front of every path (issue #1423).
		expect(mockMaestro.fs.deleteMany).toHaveBeenCalledTimes(1);
		expect(mockMaestro.fs.deleteMany).toHaveBeenCalledWith(
			['/project/README.md', '/project/docs/a.md'],
			{ sshRemoteId: undefined }
		);
		expect(mockMaestro.fs.delete).not.toHaveBeenCalled();
		expect(refreshFileTree).toHaveBeenCalledWith('sess-1');
		expect(setSelectedPaths).toHaveBeenCalledWith(expect.any(Set));
		expect(result.current.multiDeleteModal).toBeNull();
	});

	it('handleDeleteMulti reports partial failures without losing the successes', async () => {
		const refreshFileTree = vi.fn().mockResolvedValue(undefined);
		const onShowFlash = vi.fn();
		const selectedPathsRef = { current: new Set(['README.md', 'docs/a.md']) };
		// A bulk delete is partially successful all the time (one locked or
		// permission-denied file among many), so the batch resolves with a
		// per-path outcome rather than rejecting on the first failure.
		mockMaestro.fs.deleteMany.mockResolvedValueOnce({
			results: [
				{ path: '/project/README.md', success: true },
				{ path: '/project/docs/a.md', success: false, error: 'Permission denied' },
			],
		});

		const { result } = renderHook(() =>
			useFileContextMenu({ ...defaultArgs, selectedPathsRef, refreshFileTree, onShowFlash })
		);

		act(() => {
			result.current.handleOpenDeleteMulti();
		});
		await act(async () => {
			await result.current.handleDeleteMulti();
		});

		expect(onShowFlash).toHaveBeenCalledWith('Deleted 1, 1 failed');
		expect(refreshFileTree).toHaveBeenCalledWith('sess-1');
		expect(result.current.multiDeleteModal).toBeNull();
	});
	it('handleCompressFolder zips the folder, toasts the archive name, and refreshes', async () => {
		const refreshFileTree = vi.fn().mockResolvedValue(undefined);
		const { result } = renderHook(() => useFileContextMenu({ ...defaultArgs, refreshFileTree }));

		act(() => {
			result.current.openContextMenu(makeEvent(), folderNode, 'docs', 3);
		});
		await act(async () => {
			await result.current.handleCompressFolder();
		});

		expect(mockMaestro.fs.compressFolder).toHaveBeenCalledWith('/project/docs', {
			sshRemoteId: undefined,
		});
		// The main process owns the collision suffix, so the toast reports the name
		// it actually wrote rather than the one we guessed.
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({ color: 'green', message: expect.stringContaining('docs.zip') })
		);
		expect(refreshFileTree).toHaveBeenCalledWith('sess-1');
		expect(result.current.contextMenu).toBeNull();
	});

	it('handleCompressFolder toasts the failure instead of throwing', async () => {
		mockMaestro.fs.compressFolder.mockRejectedValueOnce(new Error('disk full'));
		const { result } = renderHook(() => useFileContextMenu(defaultArgs));

		act(() => {
			result.current.openContextMenu(makeEvent(), folderNode, 'docs', 3);
		});
		await act(async () => {
			await result.current.handleCompressFolder();
		});

		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({ color: 'red', message: expect.stringContaining('disk full') })
		);
	});

	describe('Auto Run staging', () => {
		const autoRunSession = {
			...session,
			autoRunFolderPath: '/project/.maestro/playbooks',
		} as any;
		const playbookFolder: FileNode = { name: 'RET', type: 'folder', children: [] };

		it('stages every document under a folder inside the Auto Run folder', () => {
			batchDocumentList.mockReturnValue(['RET/RET-01', 'RET/nested/RET-02', 'OTHER/OTH-01']);
			const { result } = renderHook(() =>
				useFileContextMenu({ ...defaultArgs, session: autoRunSession })
			);

			act(() => {
				result.current.openContextMenu(makeEvent(), playbookFolder, '.maestro/playbooks/RET', 4);
			});
			expect(result.current.autoRunStagedDocs).toEqual(['RET/RET-01', 'RET/nested/RET-02']);

			act(() => {
				result.current.handleStageForAutoRun();
			});
			expect(openBatchRunnerWithPresets).toHaveBeenCalledWith(['RET/RET-01', 'RET/nested/RET-02']);
			expect(result.current.contextMenu).toBeNull();
		});

		it('stages the whole list when the Auto Run folder itself is right-clicked', () => {
			batchDocumentList.mockReturnValue(['RET/RET-01', 'SPEC']);
			const { result } = renderHook(() =>
				useFileContextMenu({ ...defaultArgs, session: autoRunSession })
			);

			act(() => {
				result.current.openContextMenu(
					makeEvent(),
					{ name: 'playbooks', type: 'folder', children: [] },
					'.maestro/playbooks',
					4
				);
			});
			expect(result.current.autoRunStagedDocs).toEqual(['RET/RET-01', 'SPEC']);
		});

		it('stages nothing for a folder outside the Auto Run folder', () => {
			batchDocumentList.mockReturnValue(['RET/RET-01']);
			const { result } = renderHook(() =>
				useFileContextMenu({ ...defaultArgs, session: autoRunSession })
			);

			act(() => {
				result.current.openContextMenu(makeEvent(), folderNode, 'docs', 3);
			});
			expect(result.current.autoRunStagedDocs).toEqual([]);

			act(() => {
				result.current.handleStageForAutoRun();
			});
			expect(openBatchRunnerWithPresets).not.toHaveBeenCalled();
		});

		it('stages a single markdown file inside the Auto Run folder', () => {
			batchDocumentList.mockReturnValue(['RET/RET-01', 'RET/RET-02']);
			const { result } = renderHook(() =>
				useFileContextMenu({ ...defaultArgs, session: autoRunSession })
			);

			act(() => {
				result.current.openContextMenu(
					makeEvent(),
					{ name: 'RET-01.md', type: 'file' },
					'.maestro/playbooks/RET/RET-01.md',
					4
				);
			});
			expect(result.current.autoRunStagedDocs).toEqual(['RET/RET-01']);

			act(() => {
				result.current.handleStageForAutoRun();
			});
			expect(openBatchRunnerWithPresets).toHaveBeenCalledWith(['RET/RET-01']);
		});

		it('stages nothing for a non-markdown file inside the Auto Run folder', () => {
			batchDocumentList.mockReturnValue(['RET/RET-01']);
			const { result } = renderHook(() =>
				useFileContextMenu({ ...defaultArgs, session: autoRunSession })
			);

			act(() => {
				result.current.openContextMenu(
					makeEvent(),
					{ name: 'bundle.txt', type: 'file' },
					'.maestro/playbooks/RET/bundle.txt',
					4
				);
			});
			expect(result.current.autoRunStagedDocs).toEqual([]);
		});

		it('stages nothing for a file the Auto Run loader does not know about', () => {
			batchDocumentList.mockReturnValue(['RET/RET-01']);
			const { result } = renderHook(() =>
				useFileContextMenu({ ...defaultArgs, session: autoRunSession })
			);

			act(() => {
				result.current.openContextMenu(
					makeEvent(),
					{ name: 'RET-99.md', type: 'file' },
					'.maestro/playbooks/RET/RET-99.md',
					4
				);
			});
			expect(result.current.autoRunStagedDocs).toEqual([]);
		});

		it('stages the whole selection when right-clicking inside a multi-selection', () => {
			batchDocumentList.mockReturnValue(['RET/RET-01', 'RET/RET-02', 'RET/RET-03']);
			const selectionSession = {
				...autoRunSession,
				fileTree: [
					{
						name: '.maestro',
						type: 'folder',
						children: [
							{
								name: 'playbooks',
								type: 'folder',
								children: [
									{
										name: 'RET',
										type: 'folder',
										children: [
											{ name: 'RET-01.md', type: 'file' },
											{ name: 'RET-03.md', type: 'file' },
										],
									},
								],
							},
						],
					},
				],
			} as any;
			const selectedPathsRef = {
				current: new Set(['.maestro/playbooks/RET/RET-01.md', '.maestro/playbooks/RET/RET-03.md']),
			};
			const { result } = renderHook(() =>
				useFileContextMenu({ ...defaultArgs, session: selectionSession, selectedPathsRef })
			);

			act(() => {
				result.current.openContextMenu(
					makeEvent(),
					{ name: 'RET-01.md', type: 'file' },
					'.maestro/playbooks/RET/RET-01.md',
					4
				);
			});
			// Emitted in loader order, not selection order.
			expect(result.current.autoRunStagedDocs).toEqual(['RET/RET-01', 'RET/RET-03']);
		});

		it('stages only the clicked row when right-clicking outside the selection', () => {
			batchDocumentList.mockReturnValue(['RET/RET-01', 'RET/RET-02', 'RET/RET-03']);
			const selectedPathsRef = {
				current: new Set(['.maestro/playbooks/RET/RET-01.md', '.maestro/playbooks/RET/RET-03.md']),
			};
			const { result } = renderHook(() =>
				useFileContextMenu({ ...defaultArgs, session: autoRunSession, selectedPathsRef })
			);

			act(() => {
				result.current.openContextMenu(
					makeEvent(),
					{ name: 'RET-02.md', type: 'file' },
					'.maestro/playbooks/RET/RET-02.md',
					5
				);
			});
			expect(result.current.autoRunStagedDocs).toEqual(['RET/RET-02']);
		});

		it('folds a folder, a file already under it, and an outsider into one staged run', () => {
			batchDocumentList.mockReturnValue(['RET/RET-01', 'RET/RET-02', 'SPEC']);
			const mixedSession = {
				...autoRunSession,
				fileTree: [
					{
						name: '.maestro',
						type: 'folder',
						children: [
							{
								name: 'playbooks',
								type: 'folder',
								children: [
									{
										name: 'RET',
										type: 'folder',
										children: [{ name: 'RET-01.md', type: 'file' }],
									},
									{ name: 'SPEC.md', type: 'file' },
								],
							},
						],
					},
					{ name: 'docs', type: 'folder', children: [{ name: 'README.md', type: 'file' }] },
				],
			} as any;
			const selectedPathsRef = {
				current: new Set([
					'.maestro/playbooks/RET',
					'.maestro/playbooks/RET/RET-01.md',
					'.maestro/playbooks/SPEC.md',
					'docs/README.md',
				]),
			};
			const { result } = renderHook(() =>
				useFileContextMenu({ ...defaultArgs, session: mixedSession, selectedPathsRef })
			);

			act(() => {
				result.current.openContextMenu(
					makeEvent(),
					{ name: 'RET-01.md', type: 'file' },
					'.maestro/playbooks/RET/RET-01.md',
					4
				);
			});
			// RET/RET-02 arrives from the folder, RET/RET-01 is not staged twice for
			// being both picked and under it, and the file outside contributes nothing.
			expect(result.current.autoRunStagedDocs).toEqual(['RET/RET-01', 'RET/RET-02', 'SPEC']);
		});

		it('stages nothing when the session has no Auto Run folder configured', () => {
			batchDocumentList.mockReturnValue(['RET/RET-01']);
			const { result } = renderHook(() => useFileContextMenu(defaultArgs));

			act(() => {
				result.current.openContextMenu(makeEvent(), playbookFolder, '.maestro/playbooks/RET', 4);
			});
			expect(result.current.autoRunStagedDocs).toEqual([]);
		});
	});

	it('handleCompressFolder is a no-op on a file row', async () => {
		const { result } = renderHook(() => useFileContextMenu(defaultArgs));

		act(() => {
			result.current.openContextMenu(makeEvent(), fileNode, 'App.tsx', 0);
		});
		await act(async () => {
			await result.current.handleCompressFolder();
		});

		expect(mockMaestro.fs.compressFolder).not.toHaveBeenCalled();
	});
});
