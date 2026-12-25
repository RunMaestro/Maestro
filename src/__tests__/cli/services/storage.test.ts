/**
 * @file storage.test.ts
 * @description Tests for the CLI storage service
 *
 * Tests all functionality of the storage service including:
 * - Platform-specific config directory detection
 * - Reading sessions, groups, history, settings, agent configs
 * - Partial ID resolution for agents and groups
 * - Session lookup by ID and group
 * - History entry writing
 */

import { hostedAgentsEnabled } from '../../../shared/maestro-lib/agents/lift-pointer';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Group, SessionInfo, HistoryEntry, SshRemoteConfig } from '../../../shared/types';

// Store original env values
const originalEnv = { ...process.env };

// Mock the fs module
vi.mock('fs', async () => (await import('../../helpers/mockFs')).createMockFsSync());

// Over the mocked `fs` a lock and a rename say nothing; storage-concurrency.test.ts runs them for real.
vi.mock('../../../shared/crossProcessLock', async () => {
	const { mkdirSync, writeFileSync } = await import('fs');
	const { dirname } = await import('path');
	return {
		withFileLockSync: (_path: string, fn: () => unknown) => fn(),
		atomicWriteFileSync: (file: string, contents: string) => {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, contents, 'utf-8');
		},
	};
});

// Mock the os module
vi.mock('os', () => ({
	platform: vi.fn(),
	homedir: vi.fn(),
}));

import {
	readSessions,
	readLiveSessions,
	readGroups,
	readHistory,
	readSettings,
	readSettingValue,
	writeSettingValue,
	deleteSettingValue,
	readAgentConfigs,
	readAgentConfig,
	readAgentConfigValue,
	writeAgentConfigValue,
	deleteAgentConfigValue,
	getAgentCustomPath,
	resolveAgentId,
	resolveGroupId,
	getSessionById,
	readStoredAiTabs,
	resolveStoredAiTabId,
	getSessionsByGroup,
	getConfigDirectory,
	getSyncDir,
	getSyncDirFallbackReason,
	addHistoryEntry,
	readSshRemotes,
	readSshRemotesForEdit,
	writeSshRemotes,
	writeSettingValueIn,
	resolveSshRemoteId,
	clearStorageCache,
} from '../../../cli/services/storage';
import { loadUserLocalModels } from '../../../cli/services/local-model-settings';
import {
	getLocalModel,
	setUserLocalModels,
	userLocalModels,
} from '../../../shared/local-models/model-catalog';
import { userLocalModelEntry } from '../../../shared/local-models/user-models';

describe('storage service', () => {
	const mockSession = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
		id: 'session-123',
		name: 'Test Session',
		toolType: 'claude-code',
		cwd: '/path/to/project',
		projectRoot: '/path/to/project',
		...overrides,
	});

	const mockGroup = (overrides: Partial<Group> = {}): Group => ({
		id: 'group-123',
		name: 'Test Group',
		emoji: '🚀',
		collapsed: false,
		...overrides,
	});

	const mockHistoryEntry = (overrides: Partial<HistoryEntry> = {}): HistoryEntry => ({
		id: 'entry-123',
		type: 'AUTO',
		timestamp: Date.now(),
		summary: 'Test entry',
		projectPath: '/path/to/project',
		...overrides,
	});

	beforeEach(() => {
		vi.clearAllMocks();
		clearStorageCache();
		// Reset environment
		process.env = { ...originalEnv };
		// Strip MAESTRO_USER_DATA if set in the test runner's shell - getConfigDir()
		// honors it as an override, so leaving it set would shadow the mocked
		// homedir/platform paths these tests assert against.
		delete process.env.MAESTRO_USER_DATA;
		// Default to macOS
		vi.mocked(os.platform).mockReturnValue('darwin');
		vi.mocked(os.homedir).mockReturnValue('/Users/testuser');
		// Default to legacy mode (not migrated) by returning false for migration marker
		vi.mocked(fs.existsSync).mockReturnValue(false);
		vi.mocked(fs.readdirSync).mockReturnValue([]);
	});

	afterEach(() => {
		process.env = { ...originalEnv };
	});

	describe('getConfigDirectory', () => {
		it('should return macOS config path on darwin', () => {
			vi.mocked(os.platform).mockReturnValue('darwin');
			vi.mocked(os.homedir).mockReturnValue('/Users/testuser');

			const result = getConfigDirectory();

			expect(result).toBe(
				path.join('/Users/testuser', 'Library', 'Application Support', 'Maestro')
			);
		});

		it('should return Windows config path with APPDATA', () => {
			vi.mocked(os.platform).mockReturnValue('win32');
			vi.mocked(os.homedir).mockReturnValue('C:\\Users\\testuser');
			process.env.APPDATA = 'C:\\Users\\testuser\\AppData\\Roaming';

			const result = getConfigDirectory();

			expect(result).toContain('Roaming');
			expect(result).toContain('Maestro');
		});

		it('should return Windows config path fallback without APPDATA', () => {
			vi.mocked(os.platform).mockReturnValue('win32');
			vi.mocked(os.homedir).mockReturnValue('C:\\Users\\testuser');
			delete process.env.APPDATA;

			const result = getConfigDirectory();

			expect(result).toContain('testuser');
			expect(result).toContain('Maestro');
		});

		it('should return the lowercase Linux config path with XDG_CONFIG_HOME', () => {
			vi.mocked(os.platform).mockReturnValue('linux');
			vi.mocked(os.homedir).mockReturnValue('/home/testuser');
			process.env.XDG_CONFIG_HOME = '/home/testuser/.custom-config';

			const result = getConfigDirectory();

			expect(result).toBe(path.join('/home/testuser/.custom-config', 'maestro'));
		});

		it('should return Linux config path fallback without XDG_CONFIG_HOME', () => {
			vi.mocked(os.platform).mockReturnValue('linux');
			vi.mocked(os.homedir).mockReturnValue('/home/testuser');
			delete process.env.XDG_CONFIG_HOME;

			const result = getConfigDirectory();

			expect(result).toBe(path.join('/home/testuser', '.config', 'maestro'));
		});

		it('should use Linux path for unknown platforms', () => {
			vi.mocked(os.platform).mockReturnValue('freebsd' as NodeJS.Platform);
			vi.mocked(os.homedir).mockReturnValue('/home/testuser');
			delete process.env.XDG_CONFIG_HOME;

			const result = getConfigDirectory();

			expect(result).toBe(path.join('/home/testuser', '.config', 'Maestro'));
		});
	});

	// Issue #1784: with a custom Storage Location the desktop keeps its synced
	// stores somewhere else, and the CLI kept reading the copies left behind.
	describe('custom sync path', () => {
		const configDir = path.join('/Users/testuser', 'Library', 'Application Support', 'Maestro');
		const syncDir = '/Users/testuser/Sync/Maestro';

		function enoent(): NodeJS.ErrnoException {
			const error = new Error('ENOENT') as NodeJS.ErrnoException;
			error.code = 'ENOENT';
			return error;
		}

		/** Serve the given files by absolute path; every other read is a missing file. */
		function mockFiles(files: Record<string, unknown>): void {
			vi.mocked(fs.readFileSync).mockImplementation((file) => {
				const content = files[file as string];
				if (content === undefined) throw enoent();
				return JSON.stringify(content);
			});
		}

		const bootstrap = {
			[path.join(configDir, 'maestro-bootstrap.json')]: { customSyncPath: syncDir },
		};

		beforeEach(() => {
			vi.mocked(fs.existsSync).mockImplementation((file) => file === syncDir);
			vi.mocked(fs.writeFileSync).mockReset();
			vi.spyOn(console, 'error').mockImplementation(() => {});
		});

		it('resolves the sync directory from the bootstrap store', () => {
			mockFiles(bootstrap);

			expect(getSyncDir()).toBe(syncDir);
			expect(getConfigDirectory()).toBe(configDir);
		});

		it('reads agents from the sync directory, not the stale copy beside the bootstrap store', () => {
			mockFiles({
				...bootstrap,
				[path.join(configDir, 'maestro-sessions.json')]: {
					sessions: [mockSession({ id: 'stale' })],
				},
				[path.join(syncDir, 'maestro-sessions.json')]: {
					sessions: [mockSession({ id: 'stale' }), mockSession({ id: 'created-after-move' })],
				},
			});

			expect(readSessions().map((s) => s.id)).toEqual(['stale', 'created-after-move']);
			expect(getSessionById('created-after-move')?.id).toBe('created-after-move');
		});

		it('reads groups and settings from the sync directory', () => {
			mockFiles({
				...bootstrap,
				[path.join(syncDir, 'maestro-groups.json')]: { groups: [mockGroup({ id: 'synced' })] },
				[path.join(syncDir, 'maestro-settings.json')]: { fontSize: 18 },
				[path.join(configDir, 'maestro-settings.json')]: { fontSize: 12 },
			});

			expect(readGroups().map((g) => g.id)).toEqual(['synced']);
			expect(readSettingValue('fontSize')).toBe(18);
		});

		it('writes settings to the sync directory', () => {
			mockFiles({ ...bootstrap, [path.join(syncDir, 'maestro-settings.json')]: { fontSize: 12 } });

			writeSettingValue('fontSize', 18);

			expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
			expect(vi.mocked(fs.writeFileSync).mock.calls[0][0]).toBe(
				path.join(syncDir, 'maestro-settings.json')
			);
		});

		it('keeps reading agent configs from the config directory', () => {
			mockFiles({
				...bootstrap,
				[path.join(configDir, 'maestro-agent-configs.json')]: {
					configs: { 'claude-code': { customPath: '/real/claude' } },
				},
				[path.join(syncDir, 'maestro-agent-configs.json')]: {
					configs: { 'claude-code': { customPath: '/migrated/copy/claude' } },
				},
			});

			expect(getAgentCustomPath('claude-code')).toBe('/real/claude');
		});

		it('falls back to the config directory when the sync directory is missing', () => {
			vi.mocked(fs.existsSync).mockReturnValue(false);
			mockFiles({
				...bootstrap,
				[path.join(configDir, 'maestro-sessions.json')]: {
					sessions: [mockSession({ id: 'local' })],
				},
			});

			expect(getSyncDir()).toBe(configDir);
			expect(readSessions().map((s) => s.id)).toEqual(['local']);
			expect(fs.mkdirSync).not.toHaveBeenCalled();
		});

		it('writes settings into a missing sync directory the desktop would create (#2082)', () => {
			vi.mocked(fs.existsSync).mockReturnValue(false);
			vi.mocked(fs.mkdirSync).mockClear();
			mockFiles({
				...bootstrap,
				[path.join(configDir, 'maestro-settings.json')]: {
					activeThemeId: 'old-theme',
					fontSize: 12,
				},
			});

			writeSettingValue('activeThemeId', 'new-theme');

			expect(fs.mkdirSync).toHaveBeenCalledWith(syncDir, { recursive: true });
			expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
			const [file, content] = vi.mocked(fs.writeFileSync).mock.calls[0];
			expect(file).toBe(path.join(syncDir, 'maestro-settings.json'));
			// The merge starts from the (empty) store the desktop will read, not the stale local copy.
			expect(JSON.parse(content as string)).toEqual({ activeThemeId: 'new-theme' });
		});

		it('reads SSH remotes for an edit from the directory the write will use (#2082)', () => {
			vi.mocked(fs.existsSync).mockReturnValue(false);
			mockFiles({
				...bootstrap,
				[path.join(configDir, 'maestro-settings.json')]: {
					sshRemotes: [{ id: 'stale', name: 'Stale' }],
				},
			});

			// A plain read still sees the config-dir copy and creates nothing.
			expect(readSshRemotes().map((r) => r.id)).toEqual(['stale']);
			// A read for an edit starts from the store the desktop will read.
			expect(readSshRemotesForEdit()).toEqual({ remotes: [], defaultId: null, dir: syncDir });
			expect(fs.mkdirSync).toHaveBeenCalledWith(syncDir, { recursive: true });
		});

		it('writes an SSH remote edit back to the store it read, even if a later resolution differs', () => {
			vi.mocked(fs.existsSync).mockReturnValue(false);
			// Creating the custom folder fails for the read, then would succeed for the write.
			vi.mocked(fs.mkdirSync).mockImplementationOnce(() => {
				throw new Error('EACCES');
			});
			mockFiles({
				...bootstrap,
				[path.join(configDir, 'maestro-settings.json')]: {
					sshRemotes: [{ id: 'local', name: 'Local' }],
				},
			});

			const { remotes, dir } = readSshRemotesForEdit();
			expect(dir).toBe(configDir);
			writeSshRemotes([...remotes, { ...remotes[0], id: 'added' }], dir);

			expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
			const [file, content] = vi.mocked(fs.writeFileSync).mock.calls[0];
			expect(file).toBe(path.join(configDir, 'maestro-settings.json'));
			expect(JSON.parse(content as string).sshRemotes.map((r: { id: string }) => r.id)).toEqual([
				'local',
				'added',
			]);
		});

		it('writes the default remote to the store the list came from, even if a later resolution differs', () => {
			vi.mocked(fs.existsSync).mockReturnValue(false);
			vi.mocked(fs.mkdirSync).mockImplementationOnce(() => {
				throw new Error('EACCES');
			});
			mockFiles({
				...bootstrap,
				[path.join(configDir, 'maestro-settings.json')]: {
					sshRemotes: [{ id: 'local', name: 'Local' }],
					defaultSshRemoteId: 'local',
				},
			});

			const { defaultId, dir } = readSshRemotesForEdit();
			expect(defaultId).toBe('local');
			writeSettingValueIn(dir, 'defaultSshRemoteId', null);

			expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
			const [file, content] = vi.mocked(fs.writeFileSync).mock.calls[0];
			expect(file).toBe(path.join(configDir, 'maestro-settings.json'));
			expect(JSON.parse(content as string).defaultSshRemoteId).toBeNull();
		});

		// A command that deletes on the agent list asks this before it trusts the list.
		describe('getSyncDirFallbackReason', () => {
			it('is undefined while the Storage Location is in use', () => {
				mockFiles(bootstrap);

				expect(getSyncDir()).toBe(syncDir);
				expect(getSyncDirFallbackReason()).toBeUndefined();
			});

			it('is undefined when no Storage Location is set', () => {
				mockFiles({});

				expect(getSyncDirFallbackReason()).toBeUndefined();
			});

			it('is undefined for a bootstrap file that names no location', () => {
				mockFiles({ [path.join(configDir, 'maestro-bootstrap.json')]: {} });

				expect(getSyncDirFallbackReason()).toBeUndefined();
			});

			it('says the folder does not exist when the Storage Location is missing', () => {
				vi.mocked(fs.existsSync).mockReturnValue(false);
				mockFiles(bootstrap);

				expect(getSyncDir()).toBe(configDir);
				expect(getSyncDirFallbackReason()).toBe(`Custom sync path does not exist: ${syncDir}`);
			});

			it('says why when the desktop would refuse the path', () => {
				mockFiles({
					[path.join(configDir, 'maestro-bootstrap.json')]: { customSyncPath: 'relative/sync' },
				});

				expect(getSyncDir()).toBe(configDir);
				expect(getSyncDirFallbackReason()).toBe('Custom sync path must be absolute: relative/sync');
			});

			it('creates nothing', () => {
				vi.mocked(fs.existsSync).mockReturnValue(false);
				mockFiles(bootstrap);

				getSyncDirFallbackReason();

				expect(fs.mkdirSync).not.toHaveBeenCalled();
				expect(fs.writeFileSync).not.toHaveBeenCalled();
			});
		});
	});

	describe('readSessions', () => {
		it('should return sessions from file', () => {
			const sessions = [mockSession({ id: 'sess-1' }), mockSession({ id: 'sess-2' })];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sessions }));

			const result = readSessions();

			expect(result).toHaveLength(2);
			expect(result[0].id).toBe('sess-1');
		});

		it('should return empty array when file does not exist', () => {
			const error = new Error('File not found') as NodeJS.ErrnoException;
			error.code = 'ENOENT';
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				throw error;
			});

			const result = readSessions();

			expect(result).toEqual([]);
		});

		it('should return empty array when sessions is undefined', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({}));

			const result = readSessions();

			expect(result).toEqual([]);
		});

		it('should throw error for non-ENOENT errors', () => {
			const error = new Error('Permission denied') as NodeJS.ErrnoException;
			error.code = 'EACCES';
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				throw error;
			});

			expect(() => readSessions()).toThrow('Permission denied');
		});
	});

	describe('readGroups', () => {
		it('should return groups from file', () => {
			const groups = [mockGroup({ id: 'grp-1' }), mockGroup({ id: 'grp-2' })];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ groups }));

			const result = readGroups();

			expect(result).toHaveLength(2);
			expect(result[0].id).toBe('grp-1');
		});

		it('should return empty array when file does not exist', () => {
			const error = new Error('File not found') as NodeJS.ErrnoException;
			error.code = 'ENOENT';
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				throw error;
			});

			const result = readGroups();

			expect(result).toEqual([]);
		});

		it('should return empty array when groups is undefined', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({}));

			const result = readGroups();

			expect(result).toEqual([]);
		});
	});

	describe('readHistory', () => {
		it('should return all entries when no filters provided', () => {
			const entries = [
				mockHistoryEntry({ id: 'e1', projectPath: '/proj1' }),
				mockHistoryEntry({ id: 'e2', projectPath: '/proj2' }),
			];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ entries }));

			const result = readHistory();

			expect(result).toHaveLength(2);
		});

		it('should filter by projectPath', () => {
			const entries = [
				mockHistoryEntry({ id: 'e1', projectPath: '/proj1' }),
				mockHistoryEntry({ id: 'e2', projectPath: '/proj2' }),
				mockHistoryEntry({ id: 'e3', projectPath: '/proj1' }),
			];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ entries }));

			const result = readHistory('/proj1');

			expect(result).toHaveLength(2);
			expect(result.every((e) => e.projectPath === '/proj1')).toBe(true);
		});

		it('should filter by sessionId', () => {
			const entries = [
				mockHistoryEntry({ id: 'e1', sessionId: 'sess-1' }),
				mockHistoryEntry({ id: 'e2', sessionId: 'sess-2' }),
				mockHistoryEntry({ id: 'e3', sessionId: 'sess-1' }),
			];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ entries }));

			const result = readHistory(undefined, 'sess-1');

			expect(result).toHaveLength(2);
			expect(result.every((e) => e.sessionId === 'sess-1')).toBe(true);
		});

		it('should filter by both projectPath and sessionId', () => {
			const entries = [
				mockHistoryEntry({ id: 'e1', projectPath: '/proj1', sessionId: 'sess-1' }),
				mockHistoryEntry({ id: 'e2', projectPath: '/proj1', sessionId: 'sess-2' }),
				mockHistoryEntry({ id: 'e3', projectPath: '/proj2', sessionId: 'sess-1' }),
			];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ entries }));

			const result = readHistory('/proj1', 'sess-1');

			expect(result).toHaveLength(1);
			expect(result[0].id).toBe('e1');
		});

		it('should return empty array when file does not exist', () => {
			const error = new Error('File not found') as NodeJS.ErrnoException;
			error.code = 'ENOENT';
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				throw error;
			});

			const result = readHistory();

			expect(result).toEqual([]);
		});

		it('should return empty array when entries is undefined', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({}));

			const result = readHistory();

			expect(result).toEqual([]);
		});
	});

	describe('readSettings', () => {
		it('should return settings from file', () => {
			const settings = { activeThemeId: 'dark', customSetting: 'value' };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(settings));

			const result = readSettings();

			expect(result.activeThemeId).toBe('dark');
			expect(result.customSetting).toBe('value');
		});

		it('should return empty object when file does not exist', () => {
			const error = new Error('File not found') as NodeJS.ErrnoException;
			error.code = 'ENOENT';
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				throw error;
			});

			const result = readSettings();

			expect(result).toEqual({});
		});

		it('reads hosted agents and automatic moves as off until the desktop ran the default-off migration', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({ federationHostedAgents: true, federationAutoMove: true, other: 1 })
			);
			const result = readSettings();
			expect(result.federationHostedAgents).toBe(false);
			expect(result.federationAutoMove).toBe(false);
			expect(result.other).toBe(1);
			// The send gates read the same answer.
			expect(hostedAgentsEnabled(result)).toBe(false);
		});

		it('keeps an opt-in made after the migration', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					federationHostedAgents: true,
					federationAutoMove: true,
					migration_federationHostingDefaultOffV1: true,
				})
			);
			const result = readSettings();
			expect(result.federationHostedAgents).toBe(true);
			expect(result.federationAutoMove).toBe(true);
		});
	});

	describe('loadUserLocalModels', () => {
		const record = {
			id: 'hf-someone-model-q4_k_m',
			displayName: 'model-Q4_K_M',
			repo: 'someone/model-GGUF',
			revision: '0'.repeat(40),
			license: { spdx: 'mit', url: 'https://huggingface.co/someone/model-GGUF' },
			files: [{ path: 'model-Q4_K_M.gguf', sha256: 'a'.repeat(64), bytes: 1_000_000_000 }],
			parametersB: 1.5,
			contextLength: 8192,
			addedAt: 0,
		};

		afterEach(() => setUserLocalModels([]));

		it('puts the models the desktop saved into the catalog, from the data folder', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({ version: 1, models: [record, { ...record, id: '../escape' }] })
			);

			loadUserLocalModels();

			expect(vi.mocked(fs.readFileSync).mock.calls[0][0]).toBe(
				path.join(
					'/Users/testuser',
					'Library',
					'Application Support',
					'Maestro',
					'local-models-user.json'
				)
			);
			// The record the app would drop is dropped here too.
			expect(userLocalModels().map((entry) => entry.id)).toEqual([record.id]);
			expect(getLocalModel(record.id)).toMatchObject({ userAdded: true });
		});

		it('knows no added models when the file is missing or is not JSON', () => {
			setUserLocalModels([userLocalModelEntry(record)]);
			const missing = new Error('File not found') as NodeJS.ErrnoException;
			missing.code = 'ENOENT';
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				throw missing;
			});
			loadUserLocalModels();
			expect(userLocalModels()).toEqual([]);

			setUserLocalModels([userLocalModelEntry(record)]);
			vi.mocked(fs.readFileSync).mockReturnValue('{ not json');
			loadUserLocalModels();
			expect(userLocalModels()).toEqual([]);
		});

		it('does not hide a file it could not read', () => {
			const denied = new Error('EACCES') as NodeJS.ErrnoException;
			denied.code = 'EACCES';
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				throw denied;
			});
			expect(() => loadUserLocalModels()).toThrow('EACCES');
		});
	});

	describe('readAgentConfigs', () => {
		it('should return agent configs from file', () => {
			const configs = {
				configs: {
					'claude-code': { customPath: '/custom/path' },
					'factory-droid': { setting: 'value' },
				},
			};
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(configs));

			const result = readAgentConfigs();

			expect(result['claude-code']).toEqual({ customPath: '/custom/path' });
			expect(result['factory-droid']).toEqual({ setting: 'value' });
		});

		it('should return empty object when file does not exist', () => {
			const error = new Error('File not found') as NodeJS.ErrnoException;
			error.code = 'ENOENT';
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				throw error;
			});

			const result = readAgentConfigs();

			expect(result).toEqual({});
		});

		it('should return empty object when configs is undefined', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({}));

			const result = readAgentConfigs();

			expect(result).toEqual({});
		});
	});

	describe('getAgentCustomPath', () => {
		it('should return custom path when configured', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					configs: {
						'claude-code': { customPath: '/custom/claude/path' },
					},
				})
			);

			const result = getAgentCustomPath('claude-code');

			expect(result).toBe('/custom/claude/path');
		});

		it('should return undefined when agent not in configs', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					configs: {
						'claude-code': { customPath: '/custom/path' },
					},
				})
			);

			const result = getAgentCustomPath('factory-droid');

			expect(result).toBeUndefined();
		});

		it('should return undefined when customPath is not a string', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					configs: {
						'claude-code': { customPath: 123 },
					},
				})
			);

			const result = getAgentCustomPath('claude-code');

			expect(result).toBeUndefined();
		});

		it('should return undefined when customPath is empty string', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					configs: {
						'claude-code': { customPath: '' },
					},
				})
			);

			const result = getAgentCustomPath('claude-code');

			expect(result).toBeUndefined();
		});

		it('should return undefined when agent config has no customPath', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					configs: {
						'claude-code': { otherSetting: 'value' },
					},
				})
			);

			const result = getAgentCustomPath('claude-code');

			expect(result).toBeUndefined();
		});
	});

	describe('resolveAgentId', () => {
		it('should return exact match', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [mockSession({ id: 'exact-session-id' })],
				})
			);

			const result = resolveAgentId('exact-session-id');

			expect(result).toBe('exact-session-id');
		});

		it('should return single prefix match', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [
						mockSession({ id: 'unique-abc-123' }),
						mockSession({ id: 'different-xyz-456' }),
					],
				})
			);

			const result = resolveAgentId('unique');

			expect(result).toBe('unique-abc-123');
		});

		it('should throw when agent not found', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sessions: [] }));

			expect(() => resolveAgentId('nonexistent')).toThrow('Agent not found: nonexistent');
		});

		it('matches the readable name when the stored name carries an emoji prefix', () => {
			// Agent names are routinely prefixed with a glyph. Both a human and an
			// agent type the name they READ, so an exact-name match alone reports a
			// visible agent as missing.
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [mockSession({ id: 'ped-1', name: '\u{1F4DC} Substrate PedTome' })],
				})
			);

			expect(resolveAgentId('Substrate PedTome')).toBe('ped-1');
			expect(resolveAgentId('substrate pedtome')).toBe('ped-1');
		});

		it('still prefers an exact name match over a decoration-stripped one', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [
						mockSession({ id: 'plain-1', name: 'Kensho' }),
						mockSession({ id: 'fancy-1', name: '\u{1F94B} Kensho' }),
					],
				})
			);

			expect(resolveAgentId('Kensho')).toBe('plain-1');
		});

		it('reports ambiguity rather than guessing between two decorated names', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [
						mockSession({ id: 'a-1', name: '\u{1F94B} Kensho' }),
						mockSession({ id: 'b-1', name: '\u{1F4DC} Kensho' }),
					],
				})
			);

			expect(() => resolveAgentId('Kensho')).toThrow('Ambiguous agent name');
		});

		it('does not match two decoration-only names to each other', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({ sessions: [mockSession({ id: 'glyph-1', name: '\u{1F4DC}' })] })
			);

			expect(() => resolveAgentId('\u{1F94B}')).toThrow('Agent not found');
		});

		describe('a dormant Pianola agent', () => {
			const stores = (encoreFeatures: Record<string, boolean>) =>
				vi.mocked(fs.readFileSync).mockImplementation(((file: fs.PathOrFileDescriptor) =>
					String(file).includes('maestro-settings')
						? JSON.stringify({ encoreFeatures })
						: JSON.stringify({
								sessions: [
									mockSession({ id: 'pianola-1', name: 'Pianola', isPianola: true }),
									mockSession({ id: 'worker-1', name: 'Worker' }),
								],
							})) as never);

			it('never resolves while the pianola flag is off, and says why', () => {
				stores({ pianola: false });
				expect(() => resolveAgentId('Pianola')).toThrow('Pianola is turned off');
				expect(() => resolveAgentId('pianola-1')).toThrow('Pianola is turned off');
				expect(readLiveSessions().map((s) => s.id)).toEqual(['worker-1']);
				expect(getSessionById('pianola-1')).toBeUndefined();
			});

			it('resolves normally once the flag is on', () => {
				stores({ pianola: true });
				expect(resolveAgentId('Pianola')).toBe('pianola-1');
				expect(getSessionById('pianola-1')?.id).toBe('pianola-1');
			});
		});

		it('should throw with match list when ambiguous', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [
						mockSession({ id: 'test-abc-123', name: 'First Agent' }),
						mockSession({ id: 'test-def-456', name: 'Second Agent' }),
					],
				})
			);

			expect(() => resolveAgentId('test')).toThrow(/Ambiguous agent ID 'test'/);
		});

		it('should include agent names and truncated IDs in ambiguous error', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [
						mockSession({ id: 'test-abcdefgh-1', name: 'Alpha Agent' }),
						mockSession({ id: 'test-ijklmnop-2', name: 'Beta Agent' }),
					],
				})
			);

			try {
				resolveAgentId('test');
				expect.fail('Should have thrown');
			} catch (error) {
				expect((error as Error).message).toContain('test-abc');
				expect((error as Error).message).toContain('Alpha Agent');
				expect((error as Error).message).toContain('test-ijk');
				expect((error as Error).message).toContain('Beta Agent');
			}
		});

		it('should show Unknown when agent name is missing', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [
						{ ...mockSession({ id: 'test-123' }), name: undefined },
						mockSession({ id: 'test-456', name: 'Named Agent' }),
					],
				})
			);

			try {
				resolveAgentId('test');
				expect.fail('Should have thrown');
			} catch (error) {
				expect((error as Error).message).toContain('Unknown');
				expect((error as Error).message).toContain('Named Agent');
			}
		});

		it('should fall back to an exact, case-insensitive name match', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [
						mockSession({ id: 'abc-111', name: 'Frontend' }),
						mockSession({ id: 'def-222', name: 'Backend' }),
					],
				})
			);

			expect(resolveAgentId('Frontend')).toBe('abc-111');
			expect(resolveAgentId('frontend')).toBe('abc-111');
		});

		it('should prefer an ID match over a name match', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [
						mockSession({ id: 'frontend-id', name: 'Other' }),
						mockSession({ id: 'xyz-999', name: 'frontend-id' }),
					],
				})
			);

			// 'frontend-id' is an exact ID of the first session, so it wins
			expect(resolveAgentId('frontend-id')).toBe('frontend-id');
		});

		it('should throw an ambiguous-name error when multiple agents share a name', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [
						mockSession({ id: 'aaa-1', name: 'Worker' }),
						mockSession({ id: 'bbb-2', name: 'Worker' }),
					],
				})
			);

			expect(() => resolveAgentId('Worker')).toThrow(/Ambiguous agent name 'Worker'/);
		});
	});

	describe('resolveGroupId', () => {
		it('should return exact match', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					groups: [mockGroup({ id: 'exact-group-id' })],
				})
			);

			const result = resolveGroupId('exact-group-id');

			expect(result).toBe('exact-group-id');
		});

		it('should return single prefix match', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					groups: [mockGroup({ id: 'unique-grp-abc' }), mockGroup({ id: 'different-grp-xyz' })],
				})
			);

			const result = resolveGroupId('unique');

			expect(result).toBe('unique-grp-abc');
		});

		it('should throw when group not found', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ groups: [] }));

			expect(() => resolveGroupId('nonexistent')).toThrow('Group not found: nonexistent');
		});

		it('falls back to the group name, case-insensitive and without its emoji', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					groups: [
						mockGroup({ id: 'g-1', name: 'SANS SEC590' }),
						mockGroup({ id: 'g-2', name: '🧠 Research' }),
					],
				})
			);

			expect(resolveGroupId('sans sec590')).toBe('g-1');
			expect(resolveGroupId('research')).toBe('g-2');
		});

		it('refuses a name two groups share', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					groups: [mockGroup({ id: 'g-1', name: 'Ops' }), mockGroup({ id: 'g-2', name: 'ops' })],
				})
			);

			expect(() => resolveGroupId('OPS')).toThrow(/Ambiguous group name 'OPS'/);
		});

		it('should throw with match list when ambiguous', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					groups: [
						mockGroup({ id: 'test-group-1', name: 'First Group' }),
						mockGroup({ id: 'test-group-2', name: 'Second Group' }),
					],
				})
			);

			expect(() => resolveGroupId('test')).toThrow(/Ambiguous group ID 'test'/);
		});

		it('should include group names in ambiguous error', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					groups: [
						mockGroup({ id: 'work-projects', name: 'Work' }),
						mockGroup({ id: 'work-personal', name: 'Personal' }),
					],
				})
			);

			try {
				resolveGroupId('work');
				expect.fail('Should have thrown');
			} catch (error) {
				expect((error as Error).message).toContain('work-projects');
				expect((error as Error).message).toContain('Work');
				expect((error as Error).message).toContain('work-personal');
				expect((error as Error).message).toContain('Personal');
			}
		});

		it('should show Unknown when group name is missing', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					groups: [
						{ ...mockGroup({ id: 'test-1' }), name: undefined },
						mockGroup({ id: 'test-2', name: 'Named Group' }),
					],
				})
			);

			try {
				resolveGroupId('test');
				expect.fail('Should have thrown');
			} catch (error) {
				expect((error as Error).message).toContain('Unknown');
				expect((error as Error).message).toContain('Named Group');
			}
		});
	});

	describe('readStoredAiTabs / resolveStoredAiTabId', () => {
		const withTabs = (tabs: Array<{ id: string; agentSessionId?: string }>) =>
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [
						{ ...mockSession({ id: 'agent-1' }), aiTabs: tabs },
						{ ...mockSession({ id: 'agent-2' }), aiTabs: [{ id: 'tab-other' }] },
					],
				})
			);

		it("returns only the named agent's tabs, and none for an unknown agent", () => {
			withTabs([{ id: 'tab-aaa', agentSessionId: 'prov-1' }]);

			expect(readStoredAiTabs('agent-1')).toEqual([{ id: 'tab-aaa', agentSessionId: 'prov-1' }]);
			expect(readStoredAiTabs('missing')).toEqual([]);
		});

		it('resolves an exact id, then a unique prefix, else null', () => {
			withTabs([{ id: 'tab-aaa' }, { id: 'tab-bbb' }]);

			expect(resolveStoredAiTabId('agent-1', 'tab-aaa')).toBe('tab-aaa');
			expect(resolveStoredAiTabId('agent-1', 'tab-b')).toBe('tab-bbb');
			expect(resolveStoredAiTabId('agent-1', 'tab-other')).toBeNull();
		});

		it('throws on an ambiguous prefix', () => {
			withTabs([{ id: 'tab-aaa' }, { id: 'tab-abb' }]);

			expect(() => resolveStoredAiTabId('agent-1', 'tab-a')).toThrow(/Ambiguous tab/);
		});
	});

	describe('getSessionById', () => {
		it('should return exact match', () => {
			const session = mockSession({ id: 'exact-id-123', name: 'My Session' });
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sessions: [session] }));

			const result = getSessionById('exact-id-123');

			expect(result?.name).toBe('My Session');
		});

		it('should return single prefix match', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [
						mockSession({ id: 'unique-abc-123', name: 'Target' }),
						mockSession({ id: 'different-xyz', name: 'Other' }),
					],
				})
			);

			const result = getSessionById('unique');

			expect(result?.name).toBe('Target');
		});

		it('should return undefined when not found', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sessions: [] }));

			const result = getSessionById('nonexistent');

			expect(result).toBeUndefined();
		});

		it('should return undefined when multiple prefix matches', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [mockSession({ id: 'test-123' }), mockSession({ id: 'test-456' })],
				})
			);

			const result = getSessionById('test');

			expect(result).toBeUndefined();
		});

		it('should prefer exact match over prefix match', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [
						mockSession({ id: 'test', name: 'Exact' }),
						mockSession({ id: 'test-extended', name: 'Extended' }),
					],
				})
			);

			const result = getSessionById('test');

			expect(result?.name).toBe('Exact');
		});
	});

	describe('getSessionsByGroup', () => {
		it('should return sessions for exact group ID', () => {
			vi.mocked(fs.readFileSync).mockImplementation((filepath) => {
				if (String(filepath).includes('sessions')) {
					return JSON.stringify({
						sessions: [
							mockSession({ id: 's1', groupId: 'group-123' }),
							mockSession({ id: 's2', groupId: 'group-456' }),
							mockSession({ id: 's3', groupId: 'group-123' }),
						],
					});
				}
				return JSON.stringify({
					groups: [mockGroup({ id: 'group-123' }), mockGroup({ id: 'group-456' })],
				});
			});

			const result = getSessionsByGroup('group-123');

			expect(result).toHaveLength(2);
			expect(result.every((s) => s.groupId === 'group-123')).toBe(true);
		});

		it('should return sessions for prefix group ID match', () => {
			vi.mocked(fs.readFileSync).mockImplementation((filepath) => {
				if (String(filepath).includes('sessions')) {
					return JSON.stringify({
						sessions: [
							mockSession({ id: 's1', groupId: 'unique-group-123' }),
							mockSession({ id: 's2', groupId: 'other-group' }),
						],
					});
				}
				return JSON.stringify({
					groups: [mockGroup({ id: 'unique-group-123' }), mockGroup({ id: 'other-group' })],
				});
			});

			const result = getSessionsByGroup('unique');

			expect(result).toHaveLength(1);
			expect(result[0].id).toBe('s1');
		});

		it('should return empty array when group not found', () => {
			vi.mocked(fs.readFileSync).mockImplementation((filepath) => {
				if (String(filepath).includes('sessions')) {
					return JSON.stringify({ sessions: [mockSession()] });
				}
				return JSON.stringify({ groups: [] });
			});

			const result = getSessionsByGroup('nonexistent');

			expect(result).toEqual([]);
		});

		it('should return empty array when multiple prefix matches', () => {
			vi.mocked(fs.readFileSync).mockImplementation((filepath) => {
				if (String(filepath).includes('sessions')) {
					return JSON.stringify({
						sessions: [
							mockSession({ id: 's1', groupId: 'test-group-1' }),
							mockSession({ id: 's2', groupId: 'test-group-2' }),
						],
					});
				}
				return JSON.stringify({
					groups: [mockGroup({ id: 'test-group-1' }), mockGroup({ id: 'test-group-2' })],
				});
			});

			const result = getSessionsByGroup('test');

			expect(result).toEqual([]);
		});
	});

	describe('addHistoryEntry', () => {
		let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

		beforeEach(() => {
			consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		});

		afterEach(() => {
			consoleErrorSpy.mockRestore();
		});

		it('should write entry to history file', () => {
			const existingEntries = [mockHistoryEntry({ id: 'existing' })];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ entries: existingEntries }));

			const newEntry = mockHistoryEntry({ id: 'new-entry' });
			addHistoryEntry(newEntry);

			expect(fs.writeFileSync).toHaveBeenCalled();
			const writeCall = vi.mocked(fs.writeFileSync).mock.calls[0];
			const writtenData = JSON.parse(writeCall[1] as string);
			expect(writtenData.entries).toHaveLength(2);
			expect(writtenData.entries[0].id).toBe('new-entry'); // New entry at beginning
			expect(writtenData.entries[1].id).toBe('existing');
		});

		it('should create entries array if file does not exist', () => {
			const error = new Error('File not found') as NodeJS.ErrnoException;
			error.code = 'ENOENT';
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				throw error;
			});

			const newEntry = mockHistoryEntry({ id: 'first-entry' });
			addHistoryEntry(newEntry);

			expect(fs.writeFileSync).toHaveBeenCalled();
			const writeCall = vi.mocked(fs.writeFileSync).mock.calls[0];
			const writtenData = JSON.parse(writeCall[1] as string);
			expect(writtenData.entries).toHaveLength(1);
			expect(writtenData.entries[0].id).toBe('first-entry');
		});

		it('should log error but not throw on write failure', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ entries: [] }));
			vi.mocked(fs.writeFileSync).mockImplementation(() => {
				throw new Error('Disk full');
			});

			const newEntry = mockHistoryEntry({ id: 'entry' });

			// Should not throw
			expect(() => addHistoryEntry(newEntry)).not.toThrow();
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				expect.stringContaining('Failed to write history entry')
			);
			expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Disk full'));
		});

		it('should log error with non-Error thrown value', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ entries: [] }));
			vi.mocked(fs.writeFileSync).mockImplementation(() => {
				throw 'String error'; // eslint-disable-line no-throw-literal
			});

			const newEntry = mockHistoryEntry({ id: 'entry' });

			expect(() => addHistoryEntry(newEntry)).not.toThrow();
			expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('String error'));
		});

		it('should write to correct file path', () => {
			vi.mocked(os.platform).mockReturnValue('darwin');
			vi.mocked(os.homedir).mockReturnValue('/Users/testuser');
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ entries: [] }));

			addHistoryEntry(mockHistoryEntry());

			const writeCall = vi.mocked(fs.writeFileSync).mock.calls[0];
			expect(writeCall[0]).toContain('maestro-history.json');
			expect(writeCall[0]).toContain(
				path.join('/Users/testuser', 'Library', 'Application Support', 'Maestro')
			);
		});
	});

	describe('edge cases', () => {
		it('should handle sessions with special characters in names', () => {
			const session = mockSession({
				id: 'special-session',
				name: 'Test <>&"\'Session',
			});
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sessions: [session] }));

			const result = getSessionById('special-session');

			expect(result?.name).toBe('Test <>&"\'Session');
		});

		it('should handle unicode in group names', () => {
			const group = mockGroup({
				id: 'unicode-group',
				name: '日本語グループ 🎮',
				emoji: '🚀',
			});
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ groups: [group] }));

			const result = readGroups();

			expect(result[0].name).toBe('日本語グループ 🎮');
		});

		it('should handle very long session IDs', () => {
			const longId = 'a'.repeat(200);
			vi.mocked(fs.readFileSync).mockReturnValue(
				JSON.stringify({
					sessions: [mockSession({ id: longId })],
				})
			);

			const result = resolveAgentId(longId);

			expect(result).toBe(longId);
		});

		it('should handle history entries with all optional fields', () => {
			const entry: HistoryEntry = {
				id: 'full-entry',
				type: 'USER',
				timestamp: Date.now(),
				summary: 'Full entry',
				projectPath: '/project',
				fullResponse: 'Full response text',
				agentSessionId: 'claude-123',
				sessionName: 'My Session',
				sessionId: 'session-123',
				contextUsage: 50000,
				usageStats: {
					inputTokens: 1000,
					outputTokens: 500,
					cacheReadInputTokens: 100,
					cacheCreationInputTokens: 50,
					totalCostUsd: 0.05,
					contextWindow: 100000,
				},
				success: true,
				elapsedTimeMs: 5000,
				validated: true,
			};
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ entries: [entry] }));

			const result = readHistory();

			expect(result[0].fullResponse).toBe('Full response text');
			expect(result[0].usageStats?.inputTokens).toBe(1000);
		});

		it('should handle empty config file', () => {
			vi.mocked(fs.readFileSync).mockReturnValue('{}');

			expect(readSessions()).toEqual([]);
			expect(readGroups()).toEqual([]);
			expect(readHistory()).toEqual([]);
			expect(readSettings()).toEqual({});
			expect(readAgentConfigs()).toEqual({});
		});
	});

	describe('per-session history (migrated mode)', () => {
		beforeEach(() => {
			// Enable migrated mode by making existsSync return true for migration marker
			vi.mocked(fs.existsSync).mockImplementation((filepath: fs.PathLike) => {
				const pathStr = path.normalize(String(filepath));
				if (pathStr.includes('history-migrated.json')) {
					return true;
				}
				if (pathStr.includes(`${path.sep}history${path.sep}`)) {
					// Check specific session file existence
					return pathStr.includes('session-123.json') || pathStr.includes('session-456.json');
				}
				return false;
			});
		});

		it('reads the per-session files of a host that never ran the desktop (no migration marker)', () => {
			const file = 'session-123.json';
			vi.mocked(fs.existsSync).mockImplementation((filepath: fs.PathLike) => {
				const pathStr = path.normalize(String(filepath));
				return pathStr.endsWith(`${path.sep}history`) || pathStr.includes(file);
			});
			vi.mocked(fs.readFileSync).mockReturnValue(
				`${JSON.stringify(mockHistoryEntry({ id: 'e1', sessionId: 'session-123' }))}\n`
			);
			expect(readHistory(undefined, 'session-123').map((entry) => entry.id)).toEqual(['e1']);
		});

		describe('readHistory with per-session storage', () => {
			it('should read from session file when sessionId provided', () => {
				const sessionEntries = [
					mockHistoryEntry({ id: 'e1', sessionId: 'session-123' }),
					mockHistoryEntry({ id: 'e2', sessionId: 'session-123' }),
				];
				vi.mocked(fs.readFileSync).mockReturnValue(
					sessionEntries.map((e) => `${JSON.stringify(e)}\n`).join('')
				);

				const result = readHistory(undefined, 'session-123');

				expect(result).toHaveLength(2);
				expect(result[0].sessionId).toBe('session-123');
			});

			it('should return empty array when session file does not exist', () => {
				vi.mocked(fs.existsSync).mockImplementation((filepath: fs.PathLike) => {
					const pathStr = String(filepath);
					if (pathStr.includes('history-migrated.json')) {
						return true;
					}
					return false; // Session file doesn't exist
				});

				const result = readHistory(undefined, 'nonexistent-session');

				expect(result).toEqual([]);
			});

			it('should aggregate entries by projectPath across all sessions', () => {
				vi.mocked(fs.readdirSync).mockReturnValue([
					'session-123.json',
					'session-456.json',
				] as unknown as fs.Dirent[]);

				vi.mocked(fs.existsSync).mockImplementation((filepath: fs.PathLike) => {
					const pathStr = path.normalize(String(filepath));
					if (pathStr.includes('history-migrated.json') || pathStr.includes(`${path.sep}history`)) {
						return true;
					}
					return false;
				});

				vi.mocked(fs.readFileSync).mockImplementation((filepath) => {
					const pathStr = path.normalize(String(filepath));
					if (pathStr.includes('session-123.json')) {
						return `${JSON.stringify(mockHistoryEntry({ id: 'e1', projectPath: '/project/alpha', timestamp: 2000 }))}\n`;
					}
					if (pathStr.includes('session-456.json')) {
						return `${JSON.stringify(mockHistoryEntry({ id: 'e2', projectPath: '/project/beta', timestamp: 1000 }))}\n`;
					}
					return '{}';
				});

				const result = readHistory('/project/alpha');

				expect(result).toHaveLength(1);
				expect(result[0].id).toBe('e1');
			});

			it('should return all entries sorted by timestamp when no filters', () => {
				vi.mocked(fs.readdirSync).mockReturnValue([
					'session-123.json',
					'session-456.json',
				] as unknown as fs.Dirent[]);

				vi.mocked(fs.existsSync).mockImplementation((filepath: fs.PathLike) => {
					const pathStr = path.normalize(String(filepath));
					if (pathStr.includes('history-migrated.json') || pathStr.includes(`${path.sep}history`)) {
						return true;
					}
					return false;
				});

				vi.mocked(fs.readFileSync).mockImplementation((filepath) => {
					const pathStr = path.normalize(String(filepath));
					if (pathStr.includes('session-123.json')) {
						return `${JSON.stringify(mockHistoryEntry({ id: 'e1', timestamp: 1000 }))}\n`;
					}
					if (pathStr.includes('session-456.json')) {
						return `${JSON.stringify(mockHistoryEntry({ id: 'e2', timestamp: 2000 }))}\n`;
					}
					return '{}';
				});

				const result = readHistory();

				expect(result).toHaveLength(2);
				// Most recent first
				expect(result[0].id).toBe('e2');
				expect(result[1].id).toBe('e1');
			});
		});

		describe('addHistoryEntry with per-session storage', () => {
			let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

			beforeEach(() => {
				consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			});

			afterEach(() => {
				consoleErrorSpy.mockRestore();
			});

			it('should write entry to session-specific file', () => {
				vi.mocked(fs.existsSync).mockImplementation((filepath: fs.PathLike) => {
					const pathStr = path.normalize(String(filepath));
					if (pathStr.includes('history-migrated.json')) {
						return true;
					}
					if (pathStr.includes(`${path.sep}history${path.sep}session-123.json`)) {
						return true;
					}
					return pathStr.includes(`${path.sep}history`);
				});

				vi.mocked(fs.readFileSync).mockReturnValue(
					`${JSON.stringify(mockHistoryEntry({ id: 'existing' }))}\n`
				);

				const newEntry = mockHistoryEntry({
					id: 'new-entry',
					sessionId: 'session-123',
					projectPath: '/project',
				});
				addHistoryEntry(newEntry);

				// Appends one line; must NOT rewrite the file. A rewrite here is a
				// cross-process lost update waiting to happen, because the desktop
				// app appends to this same file concurrently.
				expect(fs.writeFileSync).not.toHaveBeenCalled();
				const appendCall = vi.mocked(fs.appendFileSync).mock.calls[0];
				expect(appendCall[0]).toContain(path.join('history', 'session-123.jsonl'));
				const appended = String(appendCall[1]);
				expect(appended.trimEnd().split('\n')).toHaveLength(1);
				expect(JSON.parse(appended.trim()).id).toBe('new-entry');
			});

			it('should create history directory if it does not exist', () => {
				vi.mocked(fs.existsSync).mockImplementation((filepath: fs.PathLike) => {
					const pathStr = path.normalize(String(filepath));
					if (pathStr.includes('history-migrated.json')) {
						return true;
					}
					return false; // History directory doesn't exist
				});

				const newEntry = mockHistoryEntry({
					id: 'first-entry',
					sessionId: 'new-session',
					projectPath: '/project',
				});
				addHistoryEntry(newEntry);

				expect(fs.mkdirSync).toHaveBeenCalledWith(expect.stringContaining(`${path.sep}history`), {
					recursive: true,
				});
			});

			it('should skip entries without sessionId', () => {
				vi.mocked(fs.existsSync).mockImplementation((filepath: fs.PathLike) => {
					const pathStr = path.normalize(String(filepath));
					if (pathStr.includes('history-migrated.json')) {
						return true;
					}
					return pathStr.includes(`${path.sep}history`);
				});

				const newEntry = mockHistoryEntry({
					id: 'orphaned-entry',
					projectPath: '/project',
				});
				// Explicitly remove sessionId
				delete (newEntry as { sessionId?: string }).sessionId;
				addHistoryEntry(newEntry);

				// Should not write anything - entries without sessionId are skipped
				expect(fs.writeFileSync).not.toHaveBeenCalled();
			});

			it('does NOT trim the file - rotation belongs to the desktop app', () => {
				vi.mocked(fs.existsSync).mockImplementation((filepath: fs.PathLike) => {
					const pathStr = path.normalize(String(filepath));
					if (pathStr.includes('history-migrated.json')) {
						return true;
					}
					return pathStr.includes(`${path.sep}history`);
				});

				const existingEntries = Array.from(
					{ length: 5000 },
					(_, i) => `${JSON.stringify(mockHistoryEntry({ id: `entry-${i}` }))}\n`
				).join('');
				vi.mocked(fs.readFileSync).mockReturnValue(existingEntries);

				addHistoryEntry(
					mockHistoryEntry({ id: 'new-entry', sessionId: 'session-123', projectPath: '/project' })
				);

				// One append, no rewrite: two processes trimming the same file is
				// exactly the destructive race the append-only format removes. The
				// app rotates on its own schedule.
				expect(vi.mocked(fs.appendFileSync)).toHaveBeenCalledTimes(1);
				expect(fs.writeFileSync).not.toHaveBeenCalled();
			});
		});
	});

	describe('readSettingValue', () => {
		it('should read a top-level setting', () => {
			const settings = { fontSize: 16, activeThemeId: 'monokai' };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(settings));

			expect(readSettingValue('fontSize')).toBe(16);
		});

		it('should read a nested setting via dot-notation', () => {
			const settings = { encoreFeatures: { directorNotes: true } };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(settings));

			expect(readSettingValue('encoreFeatures.directorNotes')).toBe(true);
		});

		it('should return undefined for non-existent key', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({}));

			expect(readSettingValue('nonExistent')).toBeUndefined();
		});

		it('should return undefined for non-existent nested key', () => {
			const settings = { encoreFeatures: { directorNotes: true } };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(settings));

			expect(readSettingValue('encoreFeatures.nonExistent')).toBeUndefined();
		});
	});

	describe('writeSettingValue', () => {
		beforeEach(() => {
			// Reset writeFileSync to plain mock (may have been set to throw by earlier tests)
			vi.mocked(fs.writeFileSync).mockReset();
		});

		it('should write a top-level setting', () => {
			const settings = { fontSize: 14 };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(settings));
			vi.mocked(fs.existsSync).mockReturnValue(true);

			const result = writeSettingValue('fontSize', 18);

			expect(result).toBe(true);
			expect(fs.writeFileSync).toHaveBeenCalled();
			const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls[0][1] as string);
			expect(written.fontSize).toBe(18);
		});

		it('should write a nested setting via dot-notation', () => {
			const settings = { encoreFeatures: { directorNotes: false } };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(settings));
			vi.mocked(fs.existsSync).mockReturnValue(true);

			writeSettingValue('encoreFeatures.directorNotes', true);

			const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls[0][1] as string);
			expect(written.encoreFeatures.directorNotes).toBe(true);
		});

		it('should create intermediate objects for new nested paths', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({}));
			vi.mocked(fs.existsSync).mockReturnValue(true);

			writeSettingValue('newSection.newKey', 'hello');

			const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls[0][1] as string);
			expect(written.newSection.newKey).toBe('hello');
		});

		it('should create config directory if it does not exist', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({}));
			vi.mocked(fs.existsSync).mockReturnValue(false);

			writeSettingValue('fontSize', 16);

			expect(fs.mkdirSync).toHaveBeenCalledWith(expect.stringContaining('Maestro'), {
				recursive: true,
			});
		});
	});

	describe('deleteSettingValue', () => {
		beforeEach(() => {
			vi.mocked(fs.writeFileSync).mockReset();
		});

		it('should delete a top-level setting', () => {
			const settings = { fontSize: 16, activeThemeId: 'monokai' };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(settings));
			vi.mocked(fs.existsSync).mockReturnValue(true);

			const result = deleteSettingValue('fontSize');

			expect(result).toBe(true);
			const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls[0][1] as string);
			expect(written.fontSize).toBeUndefined();
			expect(written.activeThemeId).toBe('monokai');
		});

		it('should delete a nested setting via dot-notation', () => {
			const settings = { encoreFeatures: { directorNotes: true, other: false } };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(settings));
			vi.mocked(fs.existsSync).mockReturnValue(true);

			const result = deleteSettingValue('encoreFeatures.directorNotes');

			expect(result).toBe(true);
			const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls[0][1] as string);
			expect(written.encoreFeatures.directorNotes).toBeUndefined();
			expect(written.encoreFeatures.other).toBe(false);
		});

		it('should return false when key does not exist', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({}));

			const result = deleteSettingValue('nonExistent');

			expect(result).toBe(false);
			expect(fs.writeFileSync).not.toHaveBeenCalled();
		});

		it('should return false for non-existent nested path', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ a: { b: 1 } }));

			const result = deleteSettingValue('a.c');

			expect(result).toBe(false);
			expect(fs.writeFileSync).not.toHaveBeenCalled();
		});
	});

	describe('readAgentConfig', () => {
		it('should return config for a specific agent', () => {
			const data = { configs: { 'claude-code': { model: 'opus', customPath: '/usr/bin/claude' } } };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(data));

			const result = readAgentConfig('claude-code');

			expect(result.model).toBe('opus');
			expect(result.customPath).toBe('/usr/bin/claude');
		});

		it('should return empty object for unknown agent', () => {
			const data = { configs: {} };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(data));

			expect(readAgentConfig('unknown')).toEqual({});
		});
	});

	describe('readAgentConfigValue', () => {
		it('should return a specific config value', () => {
			const data = { configs: { codex: { contextWindow: 400000 } } };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(data));

			expect(readAgentConfigValue('codex', 'contextWindow')).toBe(400000);
		});

		it('should return undefined for missing key', () => {
			const data = { configs: { codex: {} } };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(data));

			expect(readAgentConfigValue('codex', 'model')).toBeUndefined();
		});
	});

	describe('writeAgentConfigValue', () => {
		beforeEach(() => {
			vi.mocked(fs.writeFileSync).mockReset();
		});

		it('should write a config value for an existing agent', () => {
			const data = { configs: { codex: { model: 'gpt-4o' } } };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(data));
			vi.mocked(fs.existsSync).mockReturnValue(true);

			writeAgentConfigValue('codex', 'contextWindow', 128000);

			const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls[0][1] as string);
			expect(written.configs.codex.model).toBe('gpt-4o');
			expect(written.configs.codex.contextWindow).toBe(128000);
		});

		it('should create agent entry if it does not exist', () => {
			const data = { configs: {} };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(data));
			vi.mocked(fs.existsSync).mockReturnValue(true);

			writeAgentConfigValue('opencode', 'model', 'sonnet');

			const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls[0][1] as string);
			expect(written.configs.opencode.model).toBe('sonnet');
		});
	});

	describe('deleteAgentConfigValue', () => {
		beforeEach(() => {
			vi.mocked(fs.writeFileSync).mockReset();
		});

		it('should delete a config key', () => {
			const data = { configs: { codex: { model: 'gpt-4o', contextWindow: 400000 } } };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(data));
			vi.mocked(fs.existsSync).mockReturnValue(true);

			const result = deleteAgentConfigValue('codex', 'model');

			expect(result).toBe(true);
			const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls[0][1] as string);
			expect(written.configs.codex.model).toBeUndefined();
			expect(written.configs.codex.contextWindow).toBe(400000);
		});

		it('should remove empty agent config object after last key deleted', () => {
			const data = { configs: { codex: { model: 'gpt-4o' } } };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(data));
			vi.mocked(fs.existsSync).mockReturnValue(true);

			deleteAgentConfigValue('codex', 'model');

			const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls[0][1] as string);
			expect(written.configs.codex).toBeUndefined();
		});

		it('should return false for non-existent key', () => {
			const data = { configs: { codex: { model: 'gpt-4o' } } };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(data));

			const result = deleteAgentConfigValue('codex', 'nonExistent');

			expect(result).toBe(false);
			expect(fs.writeFileSync).not.toHaveBeenCalled();
		});

		it('should return false for non-existent agent', () => {
			const data = { configs: {} };
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(data));

			const result = deleteAgentConfigValue('unknown', 'model');

			expect(result).toBe(false);
			expect(fs.writeFileSync).not.toHaveBeenCalled();
		});
	});

	// ============================================================================
	// SSH Remote Helpers
	// ============================================================================

	const mockSshRemote = (overrides: Partial<SshRemoteConfig> = {}): SshRemoteConfig => ({
		id: 'remote-1',
		name: 'Dev Server',
		host: '192.168.1.100',
		port: 22,
		username: 'deploy',
		privateKeyPath: '',
		enabled: true,
		...overrides,
	});

	describe('readSshRemotes', () => {
		it('should read SSH remotes from settings', () => {
			const remotes = [mockSshRemote()];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sshRemotes: remotes }));

			const result = readSshRemotes();

			expect(result).toEqual(remotes);
		});

		it('should return empty array when no remotes configured', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({}));

			const result = readSshRemotes();

			expect(result).toEqual([]);
		});

		it('should return empty array when settings file does not exist', () => {
			vi.mocked(fs.readFileSync).mockImplementation(() => {
				const err = new Error('ENOENT') as NodeJS.ErrnoException;
				err.code = 'ENOENT';
				throw err;
			});

			const result = readSshRemotes();

			expect(result).toEqual([]);
		});
	});

	describe('writeSshRemotes', () => {
		it('should write SSH remotes to settings file', () => {
			const remotes = [mockSshRemote()];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ otherSetting: true }));
			vi.mocked(fs.existsSync).mockReturnValue(true);

			writeSshRemotes(remotes);

			expect(fs.writeFileSync).toHaveBeenCalledWith(
				expect.stringContaining('maestro-settings.json'),
				expect.stringContaining('"sshRemotes"'),
				'utf-8'
			);
		});
	});

	describe('resolveSshRemoteId', () => {
		it('should resolve exact ID match', () => {
			const remotes = [mockSshRemote({ id: 'remote-abc-123' })];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sshRemotes: remotes }));

			const result = resolveSshRemoteId('remote-abc-123');

			expect(result).toBe('remote-abc-123');
		});

		it('should resolve partial ID match', () => {
			const remotes = [mockSshRemote({ id: 'remote-abc-123' })];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sshRemotes: remotes }));

			const result = resolveSshRemoteId('remote-abc');

			expect(result).toBe('remote-abc-123');
		});

		it('should throw for ambiguous ID', () => {
			const remotes = [
				mockSshRemote({ id: 'remote-abc-1', name: 'Server A' }),
				mockSshRemote({ id: 'remote-abc-2', name: 'Server B' }),
			];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sshRemotes: remotes }));

			expect(() => resolveSshRemoteId('remote-abc')).toThrow('Ambiguous SSH remote ID');
		});

		it('resolves a remote by its name, case-insensitively', () => {
			const remotes = [
				mockSshRemote({ id: 'remote-abc-1', name: 'Durable' }),
				mockSshRemote({ id: 'remote-abc-2', name: 'Other' }),
			];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sshRemotes: remotes }));

			expect(resolveSshRemoteId('durable')).toBe('remote-abc-1');
		});

		it('prefers an exact name over an ID prefix', () => {
			const remotes = [
				mockSshRemote({ id: 'abc-123', name: 'Server A' }),
				mockSshRemote({ id: 'remote-2', name: 'abc' }),
			];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sshRemotes: remotes }));

			expect(resolveSshRemoteId('abc')).toBe('remote-2');
		});

		it('throws for a name two remotes share', () => {
			const remotes = [
				mockSshRemote({ id: 'remote-1', name: 'box' }),
				mockSshRemote({ id: 'remote-2', name: 'Box' }),
			];
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sshRemotes: remotes }));

			expect(() => resolveSshRemoteId('box')).toThrow('Ambiguous SSH remote name');
		});

		it('should throw for non-existent ID', () => {
			vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ sshRemotes: [] }));

			expect(() => resolveSshRemoteId('nonexistent')).toThrow('SSH remote not found');
		});
	});

	describe('stat-validated store cache', () => {
		it('parses maestro-sessions.json once across repeated reads when stat is unchanged and re-reads on stat change', () => {
			const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			let statSig = { mtimeMs: 1000, size: 120, ino: 42 };
			vi.mocked(fs.statSync).mockImplementation((filePath) => {
				if (String(filePath).endsWith('maestro-sessions.json')) {
					return statSig as fs.Stats;
				}
				throw enoent;
			});
			let version = 1;
			vi.mocked(fs.readFileSync).mockImplementation((filePath) => {
				if (String(filePath).endsWith('maestro-sessions.json')) {
					return JSON.stringify({
						activeSessionId: `session-${version}`,
						sessions: [mockSession({ id: `session-${version}`, name: `Session ${version}` })],
					});
				}
				throw enoent;
			});

			expect(readSessions()[0].id).toBe('session-1');
			expect(readSessions()[0].id).toBe('session-1');

			const sessionReads = vi
				.mocked(fs.readFileSync)
				.mock.calls.filter(([p]) => String(p).endsWith('maestro-sessions.json'));
			expect(sessionReads).toHaveLength(1);

			// Mutating the returned array must not corrupt the cached list
			const list = readSessions();
			list.push(mockSession({ id: 'mutated' }));
			expect(readSessions()).toHaveLength(1);

			// Updating stat mtime invalidates the cache
			version = 2;
			statSig = { mtimeMs: 2000, size: 120, ino: 42 };
			expect(readSessions()[0].id).toBe('session-2');
		});

		it('invalidates cached settings on writeSettingValue and isolates caller mutations', () => {
			const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			const statSig = { mtimeMs: 5000, size: 80, ino: 99 };
			vi.mocked(fs.statSync).mockImplementation((filePath) => {
				if (String(filePath).endsWith('maestro-settings.json')) {
					return statSig as fs.Stats;
				}
				throw enoent;
			});
			let storedJson = JSON.stringify({ activeThemeId: 'dracula', encoreFeatures: { a: true } });
			vi.mocked(fs.readFileSync).mockImplementation((filePath) => {
				if (String(filePath).endsWith('maestro-settings.json')) {
					return storedJson;
				}
				throw enoent;
			});
			vi.mocked(fs.writeFileSync).mockImplementation((filePath, content) => {
				if (String(filePath).endsWith('maestro-settings.json')) {
					storedJson = String(content);
				}
			});

			const first = readSettings();
			expect(first.activeThemeId).toBe('dracula');
			// Mutate returned object + nested container
			first.activeThemeId = 'corrupted';
			(first.encoreFeatures as Record<string, unknown>).a = false;

			// Cached read still sees original values and does not re-read disk
			const second = readSettings();
			expect(second.activeThemeId).toBe('dracula');
			expect((second.encoreFeatures as Record<string, unknown>).a).toBe(true);
			const settingsReadsBeforeWrite = vi
				.mocked(fs.readFileSync)
				.mock.calls.filter(([p]) => String(p).endsWith('maestro-settings.json'));
			expect(settingsReadsBeforeWrite).toHaveLength(1);

			// Writing invalidates cache so next read observes the written value
			writeSettingValue('activeThemeId', 'nord');
			expect(readSettings().activeThemeId).toBe('nord');
		});
	});
});
