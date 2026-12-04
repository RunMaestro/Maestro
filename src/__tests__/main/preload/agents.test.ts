/**
 * Tests for agents preload API
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock electron ipcRenderer
const mockInvoke = vi.fn();

vi.mock('electron', () => ({
	ipcRenderer: {
		invoke: (...args: unknown[]) => mockInvoke(...args),
	},
}));

import { createAgentsApi } from '../../../main/preload/agents';

describe('Agents Preload API', () => {
	let api: ReturnType<typeof createAgentsApi>;

	beforeEach(() => {
		vi.clearAllMocks();
		api = createAgentsApi();
	});

	describe('detect', () => {
		it('should invoke agents:detect', async () => {
			const mockAgents = [
				{
					id: 'claude-code',
					name: 'Claude Code',
					command: 'claude',
					available: true,
					path: '/usr/local/bin/claude',
				},
			];
			mockInvoke.mockResolvedValue(mockAgents);

			const result = await api.detect();

			expect(mockInvoke).toHaveBeenCalledWith('agents:detect', undefined);
			expect(result).toEqual(mockAgents);
		});

		it('should invoke agents:detect with SSH remote', async () => {
			mockInvoke.mockResolvedValue([]);

			await api.detect('remote-1');

			expect(mockInvoke).toHaveBeenCalledWith('agents:detect', 'remote-1');
		});
	});

	describe('refresh', () => {
		it('should invoke agents:refresh without parameters', async () => {
			const mockResult = { agents: [], debugInfo: {} };
			mockInvoke.mockResolvedValue(mockResult);

			const result = await api.refresh();

			expect(mockInvoke).toHaveBeenCalledWith('agents:refresh', undefined, undefined);
			expect(result).toEqual(mockResult);
		});

		it('should invoke agents:refresh with agentId', async () => {
			mockInvoke.mockResolvedValue({ agents: [], debugInfo: {} });

			await api.refresh('claude-code');

			expect(mockInvoke).toHaveBeenCalledWith('agents:refresh', 'claude-code', undefined);
		});

		it('should invoke agents:refresh with SSH remote', async () => {
			mockInvoke.mockResolvedValue({ agents: [], debugInfo: {} });

			await api.refresh(undefined, 'remote-1');

			expect(mockInvoke).toHaveBeenCalledWith('agents:refresh', undefined, 'remote-1');
		});
	});

	describe('get', () => {
		it('should invoke agents:get with agentId', async () => {
			const mockAgent = {
				id: 'claude-code',
				name: 'Claude Code',
				command: 'claude',
				available: true,
			};
			mockInvoke.mockResolvedValue(mockAgent);

			const result = await api.get('claude-code');

			expect(mockInvoke).toHaveBeenCalledWith('agents:get', 'claude-code', undefined);
			expect(result).toEqual(mockAgent);
		});

		it('should return null for non-existent agent', async () => {
			mockInvoke.mockResolvedValue(null);

			const result = await api.get('nonexistent');

			expect(result).toBeNull();
		});

		it('should invoke agents:get with SSH remote ID', async () => {
			mockInvoke.mockResolvedValue({ id: 'claude-code', available: true });

			await api.get('claude-code', 'remote-1');

			expect(mockInvoke).toHaveBeenCalledWith('agents:get', 'claude-code', 'remote-1');
		});
	});

	describe('getCapabilities', () => {
		it('should invoke agents:getCapabilities with agentId', async () => {
			const mockCapabilities = {
				supportsResume: true,
				supportsReadOnlyMode: true,
				supportsJsonOutput: true,
				supportsSessionId: true,
				supportsImageInput: true,
				supportsImageInputOnResume: false,
				supportsSlashCommands: true,
				supportsSessionStorage: true,
				supportsCostTracking: true,
				supportsUsageStats: true,
				supportsBatchMode: true,
				requiresPromptToStart: false,
				supportsStreaming: true,
				supportsResultMessages: true,
				supportsModelSelection: false,
				supportsStreamJsonInput: true,
			};
			mockInvoke.mockResolvedValue(mockCapabilities);

			const result = await api.getCapabilities('claude-code');

			expect(mockInvoke).toHaveBeenCalledWith('agents:getCapabilities', 'claude-code');
			expect(result).toEqual(mockCapabilities);
		});
	});

	describe('getAllCapabilities', () => {
		it('should invoke agents:getAllCapabilities with no arguments', async () => {
			const mockAll = {
				'claude-code': { supportsBatchMode: true },
				opencode: { supportsBatchMode: true },
				terminal: { supportsBatchMode: false },
			};
			mockInvoke.mockResolvedValue(mockAll);

			const result = await api.getAllCapabilities();

			expect(mockInvoke).toHaveBeenCalledWith('agents:getAllCapabilities');
			expect(result).toEqual(mockAll);
		});
	});

	describe('getConfig', () => {
		it('should invoke agents:getConfig with agentId', async () => {
			const mockConfig = { theme: 'dark', autoSave: true };
			mockInvoke.mockResolvedValue(mockConfig);

			const result = await api.getConfig('claude-code');

			expect(mockInvoke).toHaveBeenCalledWith('agents:getConfig', 'claude-code');
			expect(result).toEqual(mockConfig);
		});
	});

	describe('setConfig', () => {
		it('should invoke agents:setConfig with agentId and config', async () => {
			mockInvoke.mockResolvedValue(true);

			const result = await api.setConfig('claude-code', { theme: 'light' });

			expect(mockInvoke).toHaveBeenCalledWith('agents:setConfig', 'claude-code', {
				theme: 'light',
			});
			expect(result).toBe(true);
		});
	});

	describe('getConfigValue', () => {
		it('should invoke agents:getConfigValue with agentId and key', async () => {
			mockInvoke.mockResolvedValue('dark');

			const result = await api.getConfigValue('claude-code', 'theme');

			expect(mockInvoke).toHaveBeenCalledWith('agents:getConfigValue', 'claude-code', 'theme');
			expect(result).toBe('dark');
		});
	});

	describe('setConfigValue', () => {
		it('should invoke agents:setConfigValue with agentId, key, and value', async () => {
			mockInvoke.mockResolvedValue(true);

			const result = await api.setConfigValue('claude-code', 'theme', 'light');

			expect(mockInvoke).toHaveBeenCalledWith(
				'agents:setConfigValue',
				'claude-code',
				'theme',
				'light'
			);
			expect(result).toBe(true);
		});
	});

	describe('setCustomPath', () => {
		it('should invoke agents:setCustomPath with agentId and customPath', async () => {
			mockInvoke.mockResolvedValue(true);

			const result = await api.setCustomPath('claude-code', '/custom/path/claude');

			expect(mockInvoke).toHaveBeenCalledWith(
				'agents:setCustomPath',
				'claude-code',
				'/custom/path/claude'
			);
			expect(result).toBe(true);
		});

		it('should invoke agents:setCustomPath with null to clear', async () => {
			mockInvoke.mockResolvedValue(true);

			await api.setCustomPath('claude-code', null);

			expect(mockInvoke).toHaveBeenCalledWith('agents:setCustomPath', 'claude-code', null);
		});
	});

	describe('getCustomPath', () => {
		it('should invoke agents:getCustomPath with agentId', async () => {
			mockInvoke.mockResolvedValue('/custom/path/claude');

			const result = await api.getCustomPath('claude-code');

			expect(mockInvoke).toHaveBeenCalledWith('agents:getCustomPath', 'claude-code');
			expect(result).toBe('/custom/path/claude');
		});

		it('should return null when no custom path', async () => {
			mockInvoke.mockResolvedValue(null);

			const result = await api.getCustomPath('claude-code');

			expect(result).toBeNull();
		});
	});

	describe('getAllCustomPaths', () => {
		it('should invoke agents:getAllCustomPaths', async () => {
			const mockPaths = {
				'claude-code': '/custom/claude',
				codex: '/custom/codex',
			};
			mockInvoke.mockResolvedValue(mockPaths);

			const result = await api.getAllCustomPaths();

			expect(mockInvoke).toHaveBeenCalledWith('agents:getAllCustomPaths');
			expect(result).toEqual(mockPaths);
		});
	});

	describe('setCustomArgs', () => {
		it('should invoke agents:setCustomArgs', async () => {
			mockInvoke.mockResolvedValue(true);

			const result = await api.setCustomArgs('claude-code', '--verbose --debug');

			expect(mockInvoke).toHaveBeenCalledWith(
				'agents:setCustomArgs',
				'claude-code',
				'--verbose --debug'
			);
			expect(result).toBe(true);
		});
	});

	describe('getCustomArgs', () => {
		it('should invoke agents:getCustomArgs', async () => {
			mockInvoke.mockResolvedValue('--verbose');

			const result = await api.getCustomArgs('claude-code');

			expect(mockInvoke).toHaveBeenCalledWith('agents:getCustomArgs', 'claude-code');
			expect(result).toBe('--verbose');
		});
	});

	describe('getAllCustomArgs', () => {
		it('should invoke agents:getAllCustomArgs', async () => {
			const mockArgs = { 'claude-code': '--verbose' };
			mockInvoke.mockResolvedValue(mockArgs);

			const result = await api.getAllCustomArgs();

			expect(mockInvoke).toHaveBeenCalledWith('agents:getAllCustomArgs');
			expect(result).toEqual(mockArgs);
		});
	});

	describe('setCustomEnvVars', () => {
		it('should invoke agents:setCustomEnvVars', async () => {
			mockInvoke.mockResolvedValue(true);

			const envVars = { CLAUDE_API_KEY: 'test-key' };
			const result = await api.setCustomEnvVars('claude-code', envVars);

			expect(mockInvoke).toHaveBeenCalledWith('agents:setCustomEnvVars', 'claude-code', envVars);
			expect(result).toBe(true);
		});
	});

	describe('getCustomEnvVars', () => {
		it('should invoke agents:getCustomEnvVars', async () => {
			const envVars = { CLAUDE_API_KEY: 'test-key' };
			mockInvoke.mockResolvedValue(envVars);

			const result = await api.getCustomEnvVars('claude-code');

			expect(mockInvoke).toHaveBeenCalledWith('agents:getCustomEnvVars', 'claude-code');
			expect(result).toEqual(envVars);
		});
	});

	describe('getAllCustomEnvVars', () => {
		it('should invoke agents:getAllCustomEnvVars', async () => {
			const allEnvVars = {
				'claude-code': { CLAUDE_API_KEY: 'key1' },
				codex: { OPENAI_API_KEY: 'key2' },
			};
			mockInvoke.mockResolvedValue(allEnvVars);

			const result = await api.getAllCustomEnvVars();

			expect(mockInvoke).toHaveBeenCalledWith('agents:getAllCustomEnvVars');
			expect(result).toEqual(allEnvVars);
		});
	});

	describe('getModels', () => {
		it('should invoke agents:getModels with agentId', async () => {
			const models = ['gpt-4', 'gpt-3.5-turbo'];
			mockInvoke.mockResolvedValue(models);

			const result = await api.getModels('opencode');

			expect(mockInvoke).toHaveBeenCalledWith('agents:getModels', 'opencode', undefined, undefined);
			expect(result).toEqual(models);
		});

		it('should invoke agents:getModels with forceRefresh', async () => {
			mockInvoke.mockResolvedValue([]);

			await api.getModels('opencode', true);

			expect(mockInvoke).toHaveBeenCalledWith('agents:getModels', 'opencode', true, undefined);
		});
	});

	describe('discoverSlashCommands', () => {
		it('should invoke agents:discoverSlashCommands', async () => {
			const commands = ['compact', 'help', 'review'];
			mockInvoke.mockResolvedValue(commands);

			const result = await api.discoverSlashCommands('claude-code', '/home/user/project');

			expect(mockInvoke).toHaveBeenCalledWith(
				'agents:discoverSlashCommands',
				'claude-code',
				'/home/user/project',
				undefined,
				undefined
			);
			expect(result).toEqual(commands);
		});

		it('should invoke agents:discoverSlashCommands with customPath', async () => {
			mockInvoke.mockResolvedValue(['help']);

			await api.discoverSlashCommands('claude-code', '/home/user/project', '/custom/claude');

			expect(mockInvoke).toHaveBeenCalledWith(
				'agents:discoverSlashCommands',
				'claude-code',
				'/home/user/project',
				'/custom/claude',
				undefined
			);
		});

		it('should invoke agents:discoverSlashCommands with sshRemoteId', async () => {
			mockInvoke.mockResolvedValue(['review']);

			await api.discoverSlashCommands('opencode', '/home/user/project', undefined, 'remote-1');

			expect(mockInvoke).toHaveBeenCalledWith(
				'agents:discoverSlashCommands',
				'opencode',
				'/home/user/project',
				undefined,
				'remote-1'
			);
		});

		it('should return null when discovery fails', async () => {
			mockInvoke.mockResolvedValue(null);

			const result = await api.discoverSlashCommands('unknown-agent', '/home/user/project');

			expect(result).toBeNull();
		});
	});

	describe('usage quota APIs', () => {
		it('should invoke agents:getClaudeUsageAccountKeys', async () => {
			const keys = ['/Users/me/.claude-work'];
			mockInvoke.mockResolvedValue(keys);

			const result = await api.getClaudeUsageAccountKeys();

			expect(mockInvoke).toHaveBeenCalledWith('agents:getClaudeUsageAccountKeys');
			expect(result).toEqual(keys);
		});

		it('should invoke agents:getCodexUsageAccountKeys', async () => {
			const keys = ['/Users/me/.codex-work'];
			mockInvoke.mockResolvedValue(keys);

			const result = await api.getCodexUsageAccountKeys();

			expect(mockInvoke).toHaveBeenCalledWith('agents:getCodexUsageAccountKeys');
			expect(result).toEqual(keys);
		});

		it('should invoke agents:getProviderAccounts', async () => {
			const accounts = [{ accountKey: '/Users/me/.claude-work', email: 'a@x.com', signedIn: true }];
			mockInvoke.mockResolvedValue(accounts);

			const result = await api.getProviderAccounts('claude-code');

			expect(mockInvoke).toHaveBeenCalledWith('agents:getProviderAccounts', 'claude-code');
			expect(result).toEqual(accounts);
		});

		it('should invoke agents:resolveAccountDir', async () => {
			mockInvoke.mockResolvedValue('/Users/me/.claude-work');
			const input = { toolType: 'claude-code', customEnvVars: { KEEP: '1' } };

			const result = await api.resolveAccountDir(input);

			expect(mockInvoke).toHaveBeenCalledWith('agents:resolveAccountDir', input);
			expect(result).toBe('/Users/me/.claude-work');
		});

		it('should invoke agents:carryProviderSession', async () => {
			const req = {
				toolType: 'claude-code',
				fromAccountKey: '/Users/me/.claude',
				toAccountKey: '/Users/me/.claude-work',
				sessionId: 'abc',
				cwd: '/Users/me/project',
			};
			mockInvoke.mockResolvedValue('copied');

			const result = await api.carryProviderSession(req);

			expect(mockInvoke).toHaveBeenCalledWith('agents:carryProviderSession', req);
			expect(result).toBe('copied');
		});

		it('should invoke agents:getKnownAuthDirs', async () => {
			const dirs = {
				claudeConfigDirs: ['/Users/me/.claude-work'],
				codexHomes: ['/Users/me/.codex-work'],
			};
			mockInvoke.mockResolvedValue(dirs);

			const result = await api.getKnownAuthDirs();

			expect(mockInvoke).toHaveBeenCalledWith('agents:getKnownAuthDirs');
			expect(result).toEqual(dirs);
		});

		it('should invoke agents:getKnownEnvVarKeys', async () => {
			const envVarKeys = {
				byProvider: { 'claude-code': ['CLAUDE_CONFIG_DIR'] },
				global: ['HTTPS_PROXY'],
			};
			mockInvoke.mockResolvedValue(envVarKeys);

			const result = await api.getKnownEnvVarKeys();

			expect(mockInvoke).toHaveBeenCalledWith('agents:getKnownEnvVarKeys');
			expect(result).toEqual(envVarKeys);
		});
	});
});
