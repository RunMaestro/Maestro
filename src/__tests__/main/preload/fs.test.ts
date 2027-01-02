/**
 * Tests for filesystem preload API
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock electron ipcRenderer + webUtils
const mockInvoke = vi.fn();
const mockGetPathForFile = vi.fn();

vi.mock('electron', () => ({
	ipcRenderer: {
		invoke: (...args: unknown[]) => mockInvoke(...args),
	},
	webUtils: {
		getPathForFile: (...args: unknown[]) => mockGetPathForFile(...args),
	},
}));

import { createFsApi } from '../../../main/preload/fs';

describe('Filesystem Preload API', () => {
	let api: ReturnType<typeof createFsApi>;

	beforeEach(() => {
		vi.clearAllMocks();
		api = createFsApi();
	});

	describe('homeDir', () => {
		it('should invoke fs:homeDir', async () => {
			mockInvoke.mockResolvedValue('/home/user');

			const result = await api.homeDir();

			expect(mockInvoke).toHaveBeenCalledWith('fs:homeDir');
			expect(result).toBe('/home/user');
		});
	});

	describe('readDirTree', () => {
		it('should invoke fs:readDirTree with the scan options', async () => {
			const scan = {
				tree: [],
				digest: 'def',
				truncated: false,
				filesFound: 0,
				directoriesScanned: 0,
			};
			mockInvoke.mockResolvedValue(scan);

			const options = {
				maxDepth: 5,
				maxEntries: 1000,
				honorGitignore: true,
				knownDigest: 'abc',
			};
			const result = await api.readDirTree('/home/user', options);

			expect(mockInvoke).toHaveBeenCalledWith('fs:readDirTree', '/home/user', options);
			expect(result).toEqual(scan);
		});
	});

	describe('readDir', () => {
		it('should invoke fs:readDir with dirPath', async () => {
			const mockEntries = [
				{ name: 'file.txt', isDirectory: false, path: '/home/user/file.txt' },
				{ name: 'subdir', isDirectory: true, path: '/home/user/subdir' },
			];
			mockInvoke.mockResolvedValue(mockEntries);

			const result = await api.readDir('/home/user');

			expect(mockInvoke).toHaveBeenCalledWith('fs:readDir', '/home/user', undefined);
			expect(result).toEqual(mockEntries);
		});

		it('should invoke fs:readDir with SSH remote', async () => {
			mockInvoke.mockResolvedValue([]);

			await api.readDir('/home/user', 'remote-1');

			expect(mockInvoke).toHaveBeenCalledWith('fs:readDir', '/home/user', 'remote-1');
		});
	});

	describe('readFile', () => {
		it('should invoke fs:readFile with filePath', async () => {
			mockInvoke.mockResolvedValue('file contents');

			const result = await api.readFile('/home/user/file.txt');

			expect(mockInvoke).toHaveBeenCalledWith(
				'fs:readFile',
				'/home/user/file.txt',
				undefined,
				undefined
			);
			expect(result).toBe('file contents');
		});

		it('should invoke fs:readFile with SSH remote', async () => {
			mockInvoke.mockResolvedValue('remote file contents');

			await api.readFile('/home/user/file.txt', 'remote-1');

			expect(mockInvoke).toHaveBeenCalledWith(
				'fs:readFile',
				'/home/user/file.txt',
				'remote-1',
				undefined
			);
		});

		it('should invoke fs:readFile with a requestId for cancellation', async () => {
			mockInvoke.mockResolvedValue('remote file contents');

			await api.readFile('/home/user/file.txt', 'remote-1', 'req-123');

			expect(mockInvoke).toHaveBeenCalledWith(
				'fs:readFile',
				'/home/user/file.txt',
				'remote-1',
				'req-123'
			);
		});
	});

	describe('cancelReadFile', () => {
		it('should invoke fs:cancelReadFile with the requestId', async () => {
			mockInvoke.mockResolvedValue(undefined);

			await api.cancelReadFile('req-123');

			expect(mockInvoke).toHaveBeenCalledWith('fs:cancelReadFile', 'req-123');
		});
	});

	describe('writeFile', () => {
		it('should invoke fs:writeFile with filePath and content', async () => {
			mockInvoke.mockResolvedValue({ success: true });

			const result = await api.writeFile('/home/user/file.txt', 'new contents');

			expect(mockInvoke).toHaveBeenCalledWith(
				'fs:writeFile',
				'/home/user/file.txt',
				'new contents',
				undefined
			);
			expect(result.success).toBe(true);
		});

		it('should invoke fs:writeFile with SSH remote', async () => {
			mockInvoke.mockResolvedValue({ success: true });

			await api.writeFile('/home/user/file.txt', 'new contents', 'remote-1');

			expect(mockInvoke).toHaveBeenCalledWith(
				'fs:writeFile',
				'/home/user/file.txt',
				'new contents',
				'remote-1'
			);
		});
	});

	describe('stat', () => {
		it('should invoke fs:stat with filePath', async () => {
			const mockStat = {
				size: 1024,
				createdAt: '2024-01-01T00:00:00Z',
				modifiedAt: '2024-01-02T00:00:00Z',
				isDirectory: false,
				isFile: true,
			};
			mockInvoke.mockResolvedValue(mockStat);

			const result = await api.stat('/home/user/file.txt');

			expect(mockInvoke).toHaveBeenCalledWith('fs:stat', '/home/user/file.txt', undefined);
			expect(result).toEqual(mockStat);
		});
	});

	describe('directorySize', () => {
		it('should invoke fs:directorySize with dirPath', async () => {
			const mockSize = {
				totalSize: 10240,
				fileCount: 10,
				folderCount: 2,
			};
			mockInvoke.mockResolvedValue(mockSize);

			const result = await api.directorySize('/home/user/project');

			expect(mockInvoke).toHaveBeenCalledWith(
				'fs:directorySize',
				'/home/user/project',
				undefined,
				undefined,
				undefined
			);
			expect(result).toEqual(mockSize);
		});

		it('should pass ignore patterns and honorGitignore to IPC', async () => {
			const mockSize = { totalSize: 5120, fileCount: 5, folderCount: 1 };
			mockInvoke.mockResolvedValue(mockSize);

			const patterns = ['.git', 'node_modules', '*.log'];
			const result = await api.directorySize('/project', undefined, patterns, true);

			expect(mockInvoke).toHaveBeenCalledWith(
				'fs:directorySize',
				'/project',
				undefined,
				patterns,
				true
			);
			expect(result).toEqual(mockSize);
		});
	});

	describe('fetchImageAsBase64', () => {
		it('should invoke fs:fetchImageAsBase64 with url', async () => {
			mockInvoke.mockResolvedValue('base64encodedimage');

			const result = await api.fetchImageAsBase64('https://example.com/image.png');

			expect(mockInvoke).toHaveBeenCalledWith(
				'fs:fetchImageAsBase64',
				'https://example.com/image.png'
			);
			expect(result).toBe('base64encodedimage');
		});

		it('should return null for failed fetch', async () => {
			mockInvoke.mockResolvedValue(null);

			const result = await api.fetchImageAsBase64('https://example.com/notfound.png');

			expect(result).toBeNull();
		});
	});

	describe('rename', () => {
		it('should invoke fs:rename with oldPath and newPath', async () => {
			mockInvoke.mockResolvedValue({ success: true });

			const result = await api.rename('/home/user/old.txt', '/home/user/new.txt');

			expect(mockInvoke).toHaveBeenCalledWith(
				'fs:rename',
				'/home/user/old.txt',
				'/home/user/new.txt',
				undefined
			);
			expect(result.success).toBe(true);
		});

		it('should invoke fs:rename with SSH remote', async () => {
			mockInvoke.mockResolvedValue({ success: true });

			await api.rename('/home/user/old.txt', '/home/user/new.txt', 'remote-1');

			expect(mockInvoke).toHaveBeenCalledWith(
				'fs:rename',
				'/home/user/old.txt',
				'/home/user/new.txt',
				'remote-1'
			);
		});
	});

	describe('mkdir', () => {
		it('should invoke fs:mkdir with dirPath', async () => {
			mockInvoke.mockResolvedValue({ success: true });

			const result = await api.mkdir('/home/user/newdir');

			expect(mockInvoke).toHaveBeenCalledWith('fs:mkdir', '/home/user/newdir', undefined);
			expect(result.success).toBe(true);
		});

		it('should invoke fs:mkdir with SSH remote', async () => {
			mockInvoke.mockResolvedValue({ success: true });

			await api.mkdir('/home/user/newdir', 'remote-1');

			expect(mockInvoke).toHaveBeenCalledWith('fs:mkdir', '/home/user/newdir', 'remote-1');
		});
	});

	describe('delete', () => {
		it('should invoke fs:delete with targetPath', async () => {
			mockInvoke.mockResolvedValue({ success: true });

			const result = await api.delete('/home/user/file.txt');

			expect(mockInvoke).toHaveBeenCalledWith('fs:delete', '/home/user/file.txt', undefined);
			expect(result.success).toBe(true);
		});

		it('should invoke fs:delete with options', async () => {
			mockInvoke.mockResolvedValue({ success: true });

			await api.delete('/home/user/dir', { recursive: true, sshRemoteId: 'remote-1' });

			expect(mockInvoke).toHaveBeenCalledWith('fs:delete', '/home/user/dir', {
				recursive: true,
				sshRemoteId: 'remote-1',
			});
		});
	});

	describe('countItems', () => {
		it('should invoke fs:countItems with dirPath', async () => {
			mockInvoke.mockResolvedValue({ fileCount: 5, folderCount: 2 });

			const result = await api.countItems('/home/user/project');

			expect(mockInvoke).toHaveBeenCalledWith('fs:countItems', '/home/user/project', undefined);
			expect(result.fileCount).toBe(5);
			expect(result.folderCount).toBe(2);
		});
	});

	describe('copyPath', () => {
		it('should invoke fs:copyPath with source and destination', async () => {
			mockInvoke.mockResolvedValue({ success: true });

			const result = await api.copyPath('/external/photo.png', '/project/photo.png');

			expect(mockInvoke).toHaveBeenCalledWith(
				'fs:copyPath',
				'/external/photo.png',
				'/project/photo.png',
				undefined
			);
			expect(result.success).toBe(true);
		});

		it('should pass the overwrite option through', async () => {
			mockInvoke.mockResolvedValue({ success: true });

			await api.copyPath('/external/dir', '/project/dir', { overwrite: true });

			expect(mockInvoke).toHaveBeenCalledWith('fs:copyPath', '/external/dir', '/project/dir', {
				overwrite: true,
			});
		});
	});

	describe('getPathForFile', () => {
		it('should resolve the absolute path via webUtils', () => {
			mockGetPathForFile.mockReturnValue('/abs/path/dropped.txt');
			const file = { name: 'dropped.txt' } as unknown as File;

			const result = api.getPathForFile(file);

			expect(mockGetPathForFile).toHaveBeenCalledWith(file);
			expect(result).toBe('/abs/path/dropped.txt');
		});

		it('should return an empty string when webUtils throws', () => {
			mockGetPathForFile.mockImplementation(() => {
				throw new Error('no backing path');
			});
			const file = { name: 'synthetic.txt' } as unknown as File;

			expect(api.getPathForFile(file)).toBe('');
		});
	});
});
