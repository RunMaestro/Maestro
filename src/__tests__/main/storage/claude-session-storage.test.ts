/**
 * Tests for ClaudeSessionStorage
 *
 * Verifies:
 * - Session origin registration and retrieval
 * - Session naming and starring
 * - Context usage tracking
 * - Origin info attachment to sessions
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import { ClaudeSessionStorage } from '../../../main/storage/claude-session-storage';
import { captureException } from '../../../main/utils/sentry';
import {
	listDirWithStatsRemote,
	readFileRemote,
	renameRemote,
	writeFileRemote,
} from '../../../main/utils/remote-fs';
import type { SshRemoteConfig } from '../../../shared/types';
import type Store from 'electron-store';
import type { ClaudeSessionOriginsData } from '../../../main/storage/claude-session-storage';

// Mock electron-store
const mockStoreData: Record<string, unknown> = {};
vi.mock('electron-store', () => {
	return {
		default: vi.fn().mockImplementation(() => ({
			get: vi.fn((key: string, defaultValue?: unknown) => {
				return mockStoreData[key] ?? defaultValue;
			}),
			set: vi.fn((key: string, value: unknown) => {
				mockStoreData[key] = value;
			}),
			store: mockStoreData,
		})),
	};
});

// Mock fs/promises. Both shapes are needed: the storage imports the default
// export, while the session-info cache it now lists through uses a namespace
// import, which only sees the named ones.
vi.mock('fs/promises', async () => (await import('../../helpers/mockFs')).createMockFsPromises());

// Transcript reads stream; feed them from the readFile stub above.
vi.mock('../../../main/utils/jsonl-stream', async () =>
	(await import('../../helpers/mockJsonlStream')).jsonlStreamFromReadFileMock()
);

// Account dirs the storage falls back to when a transcript is not in the default
// account. Empty unless a test names some.
const mockAccountDirs = vi.fn(async (): Promise<string[]> => []);
vi.mock('../../../main/agents/provider-account-dirs', () => ({
	getProviderAccountDirs: () => mockAccountDirs(),
}));

// Mock remote-fs utilities
vi.mock('../../../main/utils/remote-fs', () => ({
	readFileRemote: vi.fn(),
	listDirWithStatsRemote: vi.fn(),
	writeFileRemote: vi.fn(),
	renameRemote: vi.fn(),
}));

// Mock statsCache
vi.mock('../../../main/utils/statsCache', () => ({
	encodeClaudeProjectPath: vi.fn((projectPath: string) => {
		// Match Claude Code's encoding: replace all non-alphanumeric with -
		return projectPath.replace(/[^a-zA-Z0-9]/g, '-');
	}),
}));

// Mock pricing
vi.mock('../../../main/utils/pricing', () => ({
	calculateClaudeCost: vi.fn(() => 0.05),
}));

// Listing routes through the shared session-info parse cache, which resolves
// its directory off the app's userData directory at construction time.
vi.mock('../../../main/utils/app-user-data', () => ({
	getAppUserDataDir: vi.fn().mockReturnValue('/tmp/maestro-test-userdata'),
}));

describe('ClaudeSessionStorage', () => {
	let storage: ClaudeSessionStorage;
	let mockStore: {
		get: ReturnType<typeof vi.fn>;
		set: ReturnType<typeof vi.fn>;
		store: Record<string, unknown>;
	};

	beforeEach(() => {
		vi.clearAllMocks();

		// Reset mock store data
		Object.keys(mockStoreData).forEach((key) => delete mockStoreData[key]);
		mockStoreData['origins'] = {};

		mockStore = {
			get: vi.fn((key: string, defaultValue?: unknown) => {
				return mockStoreData[key] ?? defaultValue;
			}),
			set: vi.fn((key: string, value: unknown) => {
				mockStoreData[key] = value;
			}),
			store: mockStoreData,
		};

		// Create storage with mock store
		storage = new ClaudeSessionStorage(mockStore as unknown as Store<ClaudeSessionOriginsData>);
	});

	describe('Origin Management', () => {
		describe('registerSessionOrigin', () => {
			it('should register a user session origin', () => {
				storage.registerSessionOrigin('/project/path', 'session-123', 'user');

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-123']).toEqual({ origin: 'user' });
			});

			it('should register an auto session origin', () => {
				storage.registerSessionOrigin('/project/path', 'session-456', 'auto');

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-456']).toEqual({ origin: 'auto' });
			});

			it('should register origin with session name', () => {
				storage.registerSessionOrigin('/project/path', 'session-789', 'user', 'My Session');

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-789']).toEqual({
					origin: 'user',
					sessionName: 'My Session',
				});
			});

			it('should handle multiple sessions for same project', () => {
				storage.registerSessionOrigin('/project/path', 'session-1', 'user');
				storage.registerSessionOrigin('/project/path', 'session-2', 'auto');
				storage.registerSessionOrigin('/project/path', 'session-3', 'user', 'Named');

				const origins = storage.getSessionOrigins('/project/path');
				expect(Object.keys(origins)).toHaveLength(3);
			});

			it('should handle multiple projects', () => {
				storage.registerSessionOrigin('/project/a', 'session-a', 'user');
				storage.registerSessionOrigin('/project/b', 'session-b', 'auto');

				expect(storage.getSessionOrigins('/project/a')['session-a']).toBeDefined();
				expect(storage.getSessionOrigins('/project/b')['session-b']).toBeDefined();
				expect(storage.getSessionOrigins('/project/a')['session-b']).toBeUndefined();
			});

			it('should persist to store', () => {
				storage.registerSessionOrigin('/project/path', 'session-123', 'user');

				expect(mockStore.set).toHaveBeenCalledWith(
					'origins',
					expect.objectContaining({
						'/project/path': expect.objectContaining({
							'session-123': 'user',
						}),
					})
				);
			});
		});

		describe('updateSessionName', () => {
			it('should update name for existing session with string origin', () => {
				storage.registerSessionOrigin('/project/path', 'session-123', 'user');
				storage.updateSessionName('/project/path', 'session-123', 'New Name');

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-123']).toEqual({
					origin: 'user',
					sessionName: 'New Name',
				});
			});

			it('should update name for existing session with object origin', () => {
				storage.registerSessionOrigin('/project/path', 'session-123', 'user', 'Old Name');
				storage.updateSessionName('/project/path', 'session-123', 'New Name');

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-123'].sessionName).toBe('New Name');
			});

			it('should create origin entry if session not registered', () => {
				storage.updateSessionName('/project/path', 'new-session', 'Session Name');

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['new-session']).toEqual({
					origin: 'user',
					sessionName: 'Session Name',
				});
			});

			it('should preserve existing starred status', () => {
				storage.registerSessionOrigin('/project/path', 'session-123', 'user');
				storage.updateSessionStarred('/project/path', 'session-123', true);
				storage.updateSessionName('/project/path', 'session-123', 'Named');

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-123'].starred).toBe(true);
				expect(origins['session-123'].sessionName).toBe('Named');
			});
		});

		describe('updateSessionStarred', () => {
			it('should star a session', () => {
				storage.registerSessionOrigin('/project/path', 'session-123', 'user');
				storage.updateSessionStarred('/project/path', 'session-123', true);

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-123'].starred).toBe(true);
			});

			it('should unstar a session', () => {
				storage.registerSessionOrigin('/project/path', 'session-123', 'user');
				storage.updateSessionStarred('/project/path', 'session-123', true);
				storage.updateSessionStarred('/project/path', 'session-123', false);

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-123'].starred).toBe(false);
			});

			it('should create origin entry if session not registered', () => {
				storage.updateSessionStarred('/project/path', 'new-session', true);

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['new-session']).toEqual({
					origin: 'user',
					starred: true,
				});
			});

			it('should preserve existing session name', () => {
				storage.registerSessionOrigin('/project/path', 'session-123', 'user', 'My Session');
				storage.updateSessionStarred('/project/path', 'session-123', true);

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-123'].sessionName).toBe('My Session');
				expect(origins['session-123'].starred).toBe(true);
			});
		});

		describe('updateSessionContextUsage', () => {
			it('should store context usage percentage', () => {
				storage.registerSessionOrigin('/project/path', 'session-123', 'user');
				storage.updateSessionContextUsage('/project/path', 'session-123', 75);

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-123'].contextUsage).toBe(75);
			});

			it('should create origin entry if session not registered', () => {
				storage.updateSessionContextUsage('/project/path', 'new-session', 50);

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['new-session']).toEqual({
					origin: 'user',
					contextUsage: 50,
				});
			});

			it('should preserve existing origin data', () => {
				storage.registerSessionOrigin('/project/path', 'session-123', 'auto', 'Named');
				storage.updateSessionStarred('/project/path', 'session-123', true);
				storage.updateSessionContextUsage('/project/path', 'session-123', 80);

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-123']).toEqual({
					origin: 'auto',
					sessionName: 'Named',
					starred: true,
					contextUsage: 80,
				});
			});

			it('should update context usage on subsequent calls', () => {
				storage.registerSessionOrigin('/project/path', 'session-123', 'user');
				storage.updateSessionContextUsage('/project/path', 'session-123', 25);
				storage.updateSessionContextUsage('/project/path', 'session-123', 50);
				storage.updateSessionContextUsage('/project/path', 'session-123', 75);

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-123'].contextUsage).toBe(75);
			});
		});

		describe('getSessionOrigins', () => {
			it('should return empty object for project with no sessions', () => {
				const origins = storage.getSessionOrigins('/nonexistent/project');
				expect(origins).toEqual({});
			});

			it('should normalize string origins to SessionOriginInfo format', () => {
				// Simulate legacy string-only origin stored directly
				mockStoreData['origins'] = {
					'/project/path': {
						'session-123': 'user',
					},
				};

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-123']).toEqual({ origin: 'user' });
			});

			it('should return full SessionOriginInfo for object origins', () => {
				storage.registerSessionOrigin('/project/path', 'session-123', 'user', 'Named');
				storage.updateSessionStarred('/project/path', 'session-123', true);
				storage.updateSessionContextUsage('/project/path', 'session-123', 60);

				const origins = storage.getSessionOrigins('/project/path');
				expect(origins['session-123']).toEqual({
					origin: 'user',
					sessionName: 'Named',
					starred: true,
					contextUsage: 60,
				});
			});
		});
	});

	describe('Session Path', () => {
		describe('getSessionPath', () => {
			it('should return correct local path', () => {
				const sessionPath = storage.getSessionPath('/project/path', 'session-123');

				expect(sessionPath).toBeDefined();
				expect(sessionPath).toContain('session-123.jsonl');
				expect(sessionPath).toContain('.claude');
				expect(sessionPath).toContain('projects');
			});

			it('should return remote path when sshConfig provided', () => {
				const sshConfig: SshRemoteConfig = {
					id: 'test-remote',
					name: 'Test Remote',
					host: 'remote.example.com',
					port: 22,
					username: 'testuser',
					privateKeyPath: '~/.ssh/id_rsa',
					enabled: true,
					useSshConfig: false,
				};
				const sessionPath = storage.getSessionPath('/project/path', 'session-123', sshConfig);

				expect(sessionPath).toBeDefined();
				expect(sessionPath).toContain('session-123.jsonl');
				expect(sessionPath).toContain('~/.claude/projects');
			});
		});
	});

	describe('deleteMessagePair on an SSH remote', () => {
		const sshConfig: SshRemoteConfig = {
			id: 'test-remote',
			name: 'Test Remote',
			host: 'remote.example.com',
			port: 22,
			username: 'testuser',
			privateKeyPath: '~/.ssh/id_rsa',
			enabled: true,
			useSshConfig: false,
		};
		const transcript =
			[
				JSON.stringify({ type: 'user', uuid: 'u1', message: { content: 'first' } }),
				JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'a1' }] } }),
				JSON.stringify({ type: 'user', uuid: 'u2', message: { content: 'second' } }),
				JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'a2' }] } }),
			].join('\n') + '\n';

		it('rewrites the remote transcript through a temp file and a rename', async () => {
			vi.mocked(readFileRemote).mockResolvedValue({ success: true, data: transcript });
			vi.mocked(writeFileRemote).mockResolvedValue({ success: true });
			vi.mocked(renameRemote).mockResolvedValue({ success: true });

			const result = await storage.deleteMessagePair(
				'/remote/project',
				'session-123',
				'maestro-log-id',
				'second',
				sshConfig
			);

			expect(result).toEqual({ success: true, linesRemoved: 2 });
			const remotePath = storage.getSessionPath('/remote/project', 'session-123', sshConfig)!;
			expect(readFileRemote).toHaveBeenCalledWith(remotePath, sshConfig);
			const [tempPath, written] = vi.mocked(writeFileRemote).mock.calls[0];
			expect(tempPath).not.toBe(remotePath);
			expect(String(written)).toContain('"first"');
			expect(String(written)).not.toContain('"second"');
			expect(renameRemote).toHaveBeenCalledWith(tempPath, remotePath, sshConfig);
			expect(fs.writeFile).not.toHaveBeenCalled();
		});

		it("edits the transcript under the agent's own account directory", async () => {
			vi.mocked(readFileRemote).mockResolvedValue({ success: true, data: transcript });
			vi.mocked(writeFileRemote).mockResolvedValue({ success: true });
			vi.mocked(renameRemote).mockResolvedValue({ success: true });

			await storage.deleteMessagePair(
				'/remote/project',
				'session-123',
				'maestro-log-id',
				'second',
				sshConfig,
				'~/.claude-work'
			);

			const [readPath] = vi.mocked(readFileRemote).mock.calls[0];
			expect(readPath).toMatch(/^~\/\.claude-work\/projects\/.*\/session-123\.jsonl$/);
		});

		it('finds the newest message by what it contains, and reports an emptied session', async () => {
			vi.mocked(readFileRemote).mockResolvedValue({
				success: true,
				data: `${JSON.stringify({ type: 'user', uuid: 'u1', message: { content: 'Context.\n\nonly' } })}\n`,
			});
			vi.mocked(writeFileRemote).mockResolvedValue({ success: true });
			vi.mocked(renameRemote).mockResolvedValue({ success: true });

			const result = await storage.deleteMessagePair(
				'/p',
				's',
				'maestro-log-id',
				'only',
				sshConfig,
				undefined,
				{ newest: true }
			);

			expect(result).toEqual({ success: true, linesRemoved: 1, emptied: true });
		});

		it('reports a remote read failure and writes nothing', async () => {
			vi.mocked(readFileRemote).mockResolvedValue({ success: false, error: 'File not found: x' });

			const result = await storage.deleteMessagePair('/p', 's', 'id', 'second', sshConfig);

			expect(result).toEqual({ success: false, error: 'File not found: x' });
			expect(writeFileRemote).not.toHaveBeenCalled();
		});

		it('leaves the transcript alone when the message is not in it', async () => {
			vi.mocked(readFileRemote).mockResolvedValue({ success: true, data: transcript });

			const result = await storage.deleteMessagePair('/p', 's', 'id', 'not there', sshConfig);

			// Never recorded, so nothing is in the agent's context to remove.
			expect(result).toEqual({ success: true, linesRemoved: 0, notInTranscript: true });
			expect(writeFileRemote).not.toHaveBeenCalled();
			expect(renameRemote).not.toHaveBeenCalled();
		});

		it('does not rename when the temp write fails', async () => {
			vi.mocked(readFileRemote).mockResolvedValue({ success: true, data: transcript });
			vi.mocked(writeFileRemote).mockResolvedValue({ success: false, error: 'Permission denied' });

			const result = await storage.deleteMessagePair('/p', 's', 'id', 'second', sshConfig);

			expect(result).toEqual({ success: false, error: 'Permission denied' });
			expect(renameRemote).not.toHaveBeenCalled();
		});
	});

	describe('Agent ID', () => {
		it('should have correct agent ID', () => {
			expect(storage.agentId).toBe('claude-code');
		});
	});

	it('says which transcripts it found but could not read, and not one that is simply gone', async () => {
		vi.mocked(fs.readdir).mockResolvedValue(['locked.jsonl', 'gone.jsonl'] as never);
		vi.mocked(fs.stat).mockImplementation(async (file) => {
			if (String(file).includes('gone')) {
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			}
			throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
		});
		const observer = vi.fn();
		expect(
			await storage.listSessions('/local/project', undefined, undefined, {
				onSkippedFile: observer,
			})
		).toEqual([]);
		expect(observer.mock.calls).toEqual([[{ sizeBytes: 0, reason: 'unreadable' }]]);
	});

	it('says which transcripts a listing left out as too large to read, locally and over SSH', async () => {
		const big = 200 * 1024 * 1024;
		vi.mocked(fs.readdir).mockResolvedValue(['big.jsonl'] as never);
		vi.mocked(fs.stat).mockResolvedValue({
			size: big,
			mtimeMs: 1_000,
			isFile: () => true,
		} as never);
		const local = vi.fn();
		expect(
			await storage.listSessions('/local/project', undefined, undefined, { onSkippedFile: local })
		).toEqual([]);
		expect(local).toHaveBeenCalledWith({ sizeBytes: big, reason: 'too-large' });

		const sshConfig: SshRemoteConfig = {
			id: 'remote',
			name: 'Remote',
			host: 'example.test',
			port: 22,
			username: 'test',
			privateKeyPath: '',
			enabled: true,
			useSshConfig: false,
		};
		vi.mocked(listDirWithStatsRemote).mockResolvedValue({
			success: true,
			data: [{ name: 'big.jsonl', size: big, mtime: 1_000 }],
		} as never);
		const remote = vi.fn();
		expect(
			await storage.listSessions('/remote/project', sshConfig, undefined, { onSkippedFile: remote })
		).toEqual([]);
		expect(remote).toHaveBeenCalledWith({ sizeBytes: big, reason: 'too-large' });
	});

	it.each([
		[undefined, '~/.claude/projects'],
		['~/.claude-work/', '~/.claude-work/projects'],
		['$HOME/claude-work', '$HOME/claude-work/projects'],
		['/srv/account with spaces', '/srv/account with spaces/projects'],
	])(
		'lists the remote account directory %s without local expansion',
		async (configDir, projectsDir) => {
			const sshConfig: SshRemoteConfig = {
				id: 'remote',
				name: 'Remote',
				host: 'example.test',
				port: 22,
				username: 'test',
				privateKeyPath: '',
				enabled: true,
				useSshConfig: false,
			};
			vi.mocked(listDirWithStatsRemote).mockResolvedValue({ success: true, data: [] });

			expect(await storage.listSessions('/remote/project', sshConfig, configDir)).toEqual([]);
			expect(listDirWithStatsRemote).toHaveBeenCalledWith(
				`${projectsDir}/-remote-project`,
				sshConfig,
				{ nameSuffix: '.jsonl' }
			);
			expect(fs.readdir).not.toHaveBeenCalled();
		}
	);

	describe('Edge Cases', () => {
		it('should handle special characters in project path', () => {
			storage.registerSessionOrigin('/path/with spaces/and-dashes', 'session-1', 'user');

			const origins = storage.getSessionOrigins('/path/with spaces/and-dashes');
			expect(origins['session-1']).toBeDefined();
		});

		it('should handle special characters in session ID', () => {
			storage.registerSessionOrigin('/project', 'session-with-dashes-123', 'user');
			storage.registerSessionOrigin('/project', 'session_with_underscores', 'auto');

			const origins = storage.getSessionOrigins('/project');
			expect(origins['session-with-dashes-123']).toBeDefined();
			expect(origins['session_with_underscores']).toBeDefined();
		});

		it('should handle empty session name', () => {
			storage.registerSessionOrigin('/project', 'session-123', 'user', '');

			const origins = storage.getSessionOrigins('/project');
			// Empty string is falsy, so sessionName is not stored when empty
			expect(origins['session-123']).toEqual({ origin: 'user' });
		});

		it('should handle zero context usage', () => {
			storage.updateSessionContextUsage('/project', 'session-123', 0);

			const origins = storage.getSessionOrigins('/project');
			expect(origins['session-123'].contextUsage).toBe(0);
		});

		it('should handle 100% context usage', () => {
			storage.updateSessionContextUsage('/project', 'session-123', 100);

			const origins = storage.getSessionOrigins('/project');
			expect(origins['session-123'].contextUsage).toBe(100);
		});
	});

	describe('Storage Persistence', () => {
		it('should call store.set on every origin update', () => {
			storage.registerSessionOrigin('/project', 'session-1', 'user');
			expect(mockStore.set).toHaveBeenCalledTimes(1);

			storage.updateSessionName('/project', 'session-1', 'Name');
			expect(mockStore.set).toHaveBeenCalledTimes(2);

			storage.updateSessionStarred('/project', 'session-1', true);
			expect(mockStore.set).toHaveBeenCalledTimes(3);

			storage.updateSessionContextUsage('/project', 'session-1', 50);
			expect(mockStore.set).toHaveBeenCalledTimes(4);
		});

		it('should always call store.set with origins key', () => {
			storage.registerSessionOrigin('/project', 'session-1', 'user');

			expect(mockStore.set).toHaveBeenCalledWith('origins', expect.any(Object));
		});
	});

	describe('readSessionMessages - a missing or unreadable transcript, in every mode', () => {
		const sshConfig = { id: 'r1', host: 'box', port: 22 } as unknown as SshRemoteConfig;
		const errno = (code: string) => Object.assign(new Error(code), { code });
		const EMPTY = { messages: [], total: 0, hasMore: false };

		// A hosted agent's host reads its own disk, so it takes the local path below.
		it.each(['local', 'hosted'])(
			'reads a missing transcript as an empty conversation for a %s agent',
			async () => {
				vi.mocked(fs.access).mockRejectedValue(errno('ENOENT'));
				vi.mocked(fs.readFile).mockRejectedValue(errno('ENOENT'));
				await expect(storage.readSessionMessages('/project', 'gone')).resolves.toMatchObject(EMPTY);
			}
		);

		it('reads a missing transcript as an empty conversation for an SSH agent', async () => {
			vi.mocked(readFileRemote).mockResolvedValue({ success: false, error: 'File not found: x' });
			await expect(
				storage.readSessionMessages('/project', 'gone', undefined, sshConfig)
			).resolves.toMatchObject(EMPTY);
		});

		it.each(['local', 'hosted'])(
			'rejects a transcript that exists and cannot be read for a %s agent',
			async () => {
				vi.mocked(fs.access).mockResolvedValue(undefined);
				vi.mocked(fs.readFile).mockRejectedValue(errno('EACCES'));
				await expect(storage.readSessionMessages('/project', 'locked')).rejects.toThrow('EACCES');
			}
		);

		it('rejects a transcript that exists and cannot be read for an SSH agent', async () => {
			vi.mocked(readFileRemote).mockResolvedValue({
				success: false,
				error: 'Permission denied: x',
			});
			await expect(
				storage.readSessionMessages('/project', 'locked', undefined, sshConfig)
			).rejects.toThrow('Permission denied: x');
		});
	});

	describe('readSessionMessages - account lookup', () => {
		it("reads a transcript from another account's dir when the default has none", async () => {
			const workDir = path.join(path.sep, 'home', '.claude-work');
			const expected = path.join(workDir, 'projects', '-project', 'session-9.jsonl');
			mockAccountDirs.mockResolvedValueOnce([path.join(path.sep, 'home', '.claude'), workDir]);
			vi.mocked(fs.access).mockImplementation(async (file) => {
				if (String(file) !== expected) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			});
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({ type: 'user', message: { content: 'hi' } }) as never
			);

			const result = await storage.readSessionMessages('/project', 'session-9');

			expect(fs.readFile).toHaveBeenCalledWith(expected, 'utf-8');
			expect(result.messages).toHaveLength(1);
		});
	});

	describe('readSessionMessages - image reconstruction', () => {
		const jsonl = (entries: unknown[]): string => entries.map((e) => JSON.stringify(e)).join('\n');

		it('keeps valid repeated native messages around malformed and unknown records', async () => {
			vi.mocked(fs.readFile).mockResolvedValue(
				('broken\n' +
					jsonl([
						{ type: 'unknown', uuid: 'raw' },
						{ type: 'user', uuid: 'one', message: { role: 'user', content: 'same' } },
						{ type: 'user', uuid: 'two', message: { role: 'user', content: 'same' } },
					])) as never
			);
			const result = await storage.readSessionMessages('/project', 's');
			expect(result.messages.map((m) => m.uuid)).toEqual(['one', 'two']);
		});

		it('reconstructs base64 data URLs from image content blocks', async () => {
			const transcript = jsonl([
				{
					type: 'user',
					timestamp: '2026-06-02T02:41:00.000Z',
					uuid: 'u1',
					message: {
						role: 'user',
						content: [
							{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
							{ type: 'text', text: 'look at this' },
						],
					},
				},
			]);
			vi.mocked(fs.readFile).mockResolvedValue(transcript as never);

			const result = await storage.readSessionMessages('/project', 'session-1');

			expect(result.messages).toHaveLength(1);
			expect(result.messages[0].images).toEqual(['data:image/png;base64,AAAA']);
			expect(result.messages[0].content).toBe('look at this');
		});

		it('drops the synthetic [Image: ...] placeholder text when images are recovered', async () => {
			const transcript = jsonl([
				{
					type: 'user',
					timestamp: '2026-06-02T02:41:00.000Z',
					uuid: 'u1',
					message: {
						role: 'user',
						content: [
							{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
							{
								type: 'text',
								text: '[Image: original 2808x1566, displayed at 2000x1115. Multiply coordinates by 1.40 to map to original image.]',
							},
						],
					},
				},
			]);
			vi.mocked(fs.readFile).mockResolvedValue(transcript as never);

			const result = await storage.readSessionMessages('/project', 'session-1');

			expect(result.messages).toHaveLength(1);
			expect(result.messages[0].images).toEqual(['data:image/jpeg;base64,BBBB']);
			expect(result.messages[0].content).toBe('');
		});

		it('drops a standalone placeholder-only message that has no image block', async () => {
			// The harness sometimes emits the [Image: ...] description as its own
			// follow-up message (an echo of an image shown in a prior turn). With no
			// real image to render, the whole message collapses to nothing.
			const transcript = jsonl([
				{
					type: 'user',
					timestamp: '2026-06-02T02:41:00.000Z',
					uuid: 'real',
					message: {
						role: 'user',
						content: [
							{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
							{ type: 'text', text: 'Getting better but...' },
						],
					},
				},
				{
					type: 'user',
					timestamp: '2026-06-02T02:41:01.000Z',
					uuid: 'echo',
					message: {
						role: 'user',
						content: [
							{
								type: 'text',
								text: '[Image: original 2808x1566, displayed at 2000x1115. Multiply coordinates by 1.40 to map to original image.]\n[Image: original 2828x1906, displayed at 2000x1348. Multiply coordinates by 1.41 to map to original image.]',
							},
						],
					},
				},
			]);
			vi.mocked(fs.readFile).mockResolvedValue(transcript as never);

			const result = await storage.readSessionMessages('/project', 'session-1');

			expect(result.messages).toHaveLength(1);
			expect(result.messages[0].uuid).toBe('real');
			expect(result.messages[0].images).toEqual(['data:image/png;base64,AAAA']);
			expect(result.messages[0].content).toBe('Getting better but...');
		});

		it('keeps real text while stripping a placeholder line in the same block', async () => {
			const transcript = jsonl([
				{
					type: 'user',
					timestamp: '2026-06-02T02:41:00.000Z',
					uuid: 'u1',
					message: {
						role: 'user',
						content: [
							{
								type: 'text',
								text: 'before\n[Image: original 100x100, displayed at 50x50. Multiply coordinates by 2.00 to map to original image.]\nafter',
							},
						],
					},
				},
			]);
			vi.mocked(fs.readFile).mockResolvedValue(transcript as never);

			const result = await storage.readSessionMessages('/project', 'session-1');

			expect(result.messages).toHaveLength(1);
			expect(result.messages[0].content).toBe('before\nafter');
		});

		it('keeps a message that has only images and no text', async () => {
			const transcript = jsonl([
				{
					type: 'user',
					timestamp: '2026-06-02T02:41:00.000Z',
					uuid: 'u1',
					message: {
						role: 'user',
						content: [
							{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'CCCC' } },
						],
					},
				},
			]);
			vi.mocked(fs.readFile).mockResolvedValue(transcript as never);

			const result = await storage.readSessionMessages('/project', 'session-1');

			expect(result.messages).toHaveLength(1);
			expect(result.messages[0].images).toEqual(['data:image/png;base64,CCCC']);
		});

		it('preserves multiple images in order', async () => {
			const transcript = jsonl([
				{
					type: 'user',
					timestamp: '2026-06-02T02:41:00.000Z',
					uuid: 'u1',
					message: {
						role: 'user',
						content: [
							{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'one' } },
							{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'two' } },
							{ type: 'text', text: 'two shots' },
						],
					},
				},
			]);
			vi.mocked(fs.readFile).mockResolvedValue(transcript as never);

			const result = await storage.readSessionMessages('/project', 'session-1');

			expect(result.messages[0].images).toEqual([
				'data:image/png;base64,one',
				'data:image/png;base64,two',
			]);
		});

		it('does not set images for text-only messages', async () => {
			const transcript = jsonl([
				{
					type: 'assistant',
					timestamp: '2026-06-02T02:42:00.000Z',
					uuid: 'a1',
					message: { role: 'assistant', content: [{ type: 'text', text: 'plain reply' }] },
				},
			]);
			vi.mocked(fs.readFile).mockResolvedValue(transcript as never);

			const result = await storage.readSessionMessages('/project', 'session-1');

			expect(result.messages[0].images).toBeUndefined();
			expect(result.messages[0].content).toBe('plain reply');
		});

		it('ignores malformed image blocks lacking base64 data', async () => {
			const transcript = jsonl([
				{
					type: 'user',
					timestamp: '2026-06-02T02:41:00.000Z',
					uuid: 'u1',
					message: {
						role: 'user',
						content: [
							{ type: 'image', source: { type: 'url', url: 'https://example.com/x.png' } },
							{ type: 'text', text: 'with a url image' },
						],
					},
				},
			]);
			vi.mocked(fs.readFile).mockResolvedValue(transcript as never);

			const result = await storage.readSessionMessages('/project', 'session-1');

			expect(result.messages[0].images).toBeUndefined();
			expect(result.messages[0].content).toBe('with a url image');
		});
	});

	// MAESTRO-YH: transcripts under ~/.claude/projects belong to the Claude CLI.
	// A tree we can't read (restrictive umask, another user's home) paged one
	// Sentry event per file per listing. Environmental, so it must stay local.
	describe('unreadable transcripts are not reported to Sentry', () => {
		const listOneSessionFile = () => {
			vi.mocked(fs.access).mockResolvedValue(undefined as never);
			vi.mocked(fs.readdir).mockResolvedValue(['session-1.jsonl'] as never);
			vi.mocked(fs.stat).mockResolvedValue({
				size: 1024,
				mtime: new Date('2026-08-06T02:00:00.000Z'),
				mtimeMs: Date.parse('2026-08-06T02:00:00.000Z'),
			} as never);
		};

		it.each(['EACCES', 'EPERM', 'ENOENT'])(
			'skips captureException when the read fails with %s',
			async (code) => {
				listOneSessionFile();
				vi.mocked(fs.readFile).mockRejectedValue(
					Object.assign(new Error(`${code}: permission denied, open 'session-1.jsonl'`), { code })
				);

				const result = await storage.listSessionsPaginated('/project/path');

				expect(result.sessions).toEqual([]);
				expect(vi.mocked(captureException)).not.toHaveBeenCalled();
			}
		);

		it('still reports an unexpected read failure', async () => {
			listOneSessionFile();
			vi.mocked(fs.readFile).mockRejectedValue(
				Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' })
			);

			const result = await storage.listSessionsPaginated('/project/path');

			expect(result.sessions).toEqual([]);
			expect(vi.mocked(captureException)).toHaveBeenCalledTimes(1);
		});

		// The directory read is the outermost half of the same boundary: a
		// `~/.claude` tree owned by another user fails here, before any file is
		// touched. It still throws (reporting it as "zero sessions" would hide
		// the user's transcripts) but must not page.
		it.each(['EACCES', 'EPERM'])(
			'skips captureException when the project directory read fails with %s',
			async (code) => {
				vi.mocked(fs.access).mockResolvedValue(undefined as never);
				vi.mocked(fs.readdir).mockRejectedValue(
					Object.assign(new Error(`${code}: permission denied, scandir`), { code })
				);

				await expect(storage.listSessionsPaginated('/project/path')).rejects.toThrow();
				expect(vi.mocked(captureException)).not.toHaveBeenCalled();
			}
		);

		it('still reports an unexpected project directory failure', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined as never);
			vi.mocked(fs.readdir).mockRejectedValue(
				Object.assign(new Error('EIO: i/o error, scandir'), { code: 'EIO' })
			);

			await expect(storage.listSessionsPaginated('/project/path')).rejects.toThrow();
			expect(vi.mocked(captureException)).toHaveBeenCalledTimes(1);
		});

		it('serves unchanged remote sessions from SessionInfoCache without re-reading over SSH', async () => {
			const sshConfig: SshRemoteConfig = {
				id: 'remote-cache-test',
				name: 'Remote',
				host: 'example.test',
				port: 22,
				username: 'test',
				privateKeyPath: '',
				enabled: true,
				useSshConfig: false,
			};
			vi.mocked(listDirWithStatsRemote).mockResolvedValue({
				success: true,
				data: [{ name: 'sess-1.jsonl', size: 512, mtime: 1_776_000_000_000 }],
			} as never);
			const sampleLine = JSON.stringify({
				type: 'user',
				uuid: 'u1',
				timestamp: '2026-04-01T00:00:00.000Z',
				message: { role: 'user', content: 'hello remote' },
			});
			vi.mocked(readFileRemote).mockResolvedValue({ success: true, data: `${sampleLine}\n` });

			const first = await storage.listSessions('/remote/cached-proj', sshConfig);
			expect(first).toHaveLength(1);
			expect(readFileRemote).toHaveBeenCalledTimes(1);

			vi.mocked(readFileRemote).mockClear();
			const second = await storage.listSessions('/remote/cached-proj', sshConfig);
			expect(second).toHaveLength(1);
			expect(second[0].sessionId).toBe('sess-1');
			expect(readFileRemote).not.toHaveBeenCalled();
		});
	});
});
