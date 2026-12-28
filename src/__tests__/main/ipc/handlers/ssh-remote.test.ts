/**
 * Tests for SSH Remote IPC Handlers
 *
 * Tests the IPC handlers for managing SSH remote configurations:
 * - ssh-remote:saveConfig
 * - ssh-remote:deleteConfig
 * - ssh-remote:getConfigs
 * - ssh-remote:getDefaultId
 * - ssh-remote:setDefaultId
 * - ssh-remote:test
 */

import { describe, it, expect, beforeEach, vi, Mock } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import { registerSshRemoteHandlers } from '../../../../main/ipc/handlers/ssh-remote';
import { SshRemoteConfig } from '../../../../shared/types';
import * as sshRemoteManagerModule from '../../../../main/ssh-remote-manager';
import { captureException } from '../../../../main/utils/sentry';

// Mock electron's ipcMain
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

vi.mock('../../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
}));

const mockCheckSshRemote = vi.fn();
const mockGetUnreachable = vi.fn(() => [] as unknown[]);
const mockNoteSshExit = vi.fn();
vi.mock('../../../../main/ssh-reachability', () => ({
	checkRemoteLink: (...args: unknown[]) => mockCheckSshRemote(...args),
	getUnreachableSshRemotes: () => mockGetUnreachable(),
	noteSshExit: (...args: unknown[]) => mockNoteSshExit(...args),
}));

// Capture registered handlers
const ipc = createIpcMainHarness(ipcMain);
const registeredHandlers = ipc.handlers;

describe('SSH Remote IPC Handlers', () => {
	let mockSettingsStore: {
		get: Mock;
		set: Mock;
	};

	const createMockConfig = (overrides: Partial<SshRemoteConfig> = {}): SshRemoteConfig => ({
		id: 'test-id',
		name: 'Test Remote',
		host: 'example.com',
		port: 22,
		username: 'testuser',
		privateKeyPath: '/home/user/.ssh/id_rsa',
		enabled: true,
		...overrides,
	});

	beforeEach(() => {
		vi.clearAllMocks();
		ipc.clear();

		// Create mock settings store
		mockSettingsStore = {
			get: vi.fn(),
			set: vi.fn(),
		};

		// Default store state
		mockSettingsStore.get.mockImplementation((key: string, defaultValue: unknown) => {
			if (key === 'sshRemotes') return [];
			if (key === 'defaultSshRemoteId') return null;
			return defaultValue;
		});

		// Register handlers
		registerSshRemoteHandlers({
			settingsStore: mockSettingsStore as unknown as Parameters<
				typeof registerSshRemoteHandlers
			>[0]['settingsStore'],
		});
	});

	// Helper to invoke a registered handler
	async function invokeHandler(channel: string, ...args: unknown[]): Promise<unknown> {
		const handler = registeredHandlers.get(channel);
		if (!handler) {
			throw new Error(`No handler registered for channel: ${channel}`);
		}
		// IPC handlers receive (event, ...args), but our wrapper strips the event
		return handler({}, ...args);
	}

	describe('handler registration', () => {
		it('registers all SSH remote handlers', () => {
			expect(ipcMain.handle).toHaveBeenCalledWith('ssh-remote:saveConfig', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith('ssh-remote:deleteConfig', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith('ssh-remote:getConfigs', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith('ssh-remote:getDefaultId', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith('ssh-remote:setDefaultId', expect.any(Function));
			expect(ipcMain.handle).toHaveBeenCalledWith('ssh-remote:test', expect.any(Function));
		});
	});

	describe('ssh-remote:getConfigs', () => {
		it('returns empty array when no configs exist', async () => {
			const result = await invokeHandler('ssh-remote:getConfigs');
			expect(result).toEqual({ success: true, configs: [] });
		});

		it('returns existing configs', async () => {
			const configs = [createMockConfig()];
			mockSettingsStore.get.mockImplementation((key: string) => {
				if (key === 'sshRemotes') return configs;
				return null;
			});

			const result = await invokeHandler('ssh-remote:getConfigs');
			expect(result).toEqual({ success: true, configs });
		});
	});

	describe('ssh-remote:saveConfig', () => {
		beforeEach(() => {
			// Mock validateConfig to return valid
			vi.spyOn(sshRemoteManagerModule.sshRemoteManager, 'validateConfig').mockReturnValue({
				valid: true,
				errors: [],
			});
		});

		it('creates a new config with generated ID', async () => {
			const configData = {
				name: 'New Remote',
				host: 'new.example.com',
				port: 22,
				username: 'user',
				privateKeyPath: '/path/to/key',
			};

			const result = (await invokeHandler('ssh-remote:saveConfig', configData)) as {
				success: boolean;
				config?: SshRemoteConfig;
			};

			expect(result.success).toBe(true);
			expect(result.config).toBeDefined();
			expect(result.config?.id).toBeDefined();
			expect(result.config?.name).toBe('New Remote');
			expect(mockSettingsStore.set).toHaveBeenCalledWith('sshRemotes', expect.any(Array));
		});

		it('updates existing config when ID matches', async () => {
			const existingConfig = createMockConfig();
			mockSettingsStore.get.mockImplementation((key: string) => {
				if (key === 'sshRemotes') return [existingConfig];
				return null;
			});

			const updates = {
				id: existingConfig.id,
				name: 'Updated Remote',
				host: existingConfig.host,
				port: existingConfig.port,
				username: existingConfig.username,
				privateKeyPath: existingConfig.privateKeyPath,
				enabled: true,
			};

			const result = (await invokeHandler('ssh-remote:saveConfig', updates)) as {
				success: boolean;
				config?: SshRemoteConfig;
			};

			expect(result.success).toBe(true);
			expect(result.config?.name).toBe('Updated Remote');
			expect(mockSettingsStore.set).toHaveBeenCalled();
		});

		it('persists sshOptions rather than dropping them', async () => {
			// The handler rebuilds the config field by field, so a field missing from
			// that literal is silently discarded on every save from the UI.
			const result = (await invokeHandler('ssh-remote:saveConfig', {
				name: 'Tunnelled',
				host: 'tailcat-devbox',
				port: 22,
				sshOptions: { ProxyCommand: 'tailcat tcABC 22', ConnectTimeout: '45' },
			})) as { success: boolean; config?: SshRemoteConfig };

			expect(result.config?.sshOptions).toEqual({
				ProxyCommand: 'tailcat tcABC 22',
				ConnectTimeout: '45',
			});
		});

		it('persists only the Federation opt-out: on (or absent) stores nothing', async () => {
			const on = (await invokeHandler('ssh-remote:saveConfig', {
				name: 'Host Box',
				host: 'box',
				port: 22,
				federation: true,
			})) as { success: boolean; config?: SshRemoteConfig };
			expect(on.config?.federation).toBeUndefined();

			const off = (await invokeHandler('ssh-remote:saveConfig', {
				name: 'Plain Box',
				host: 'box',
				port: 22,
				federation: false,
			})) as { success: boolean; config?: SshRemoteConfig };
			expect(off.config?.federation).toBe(false);
		});

		it('persists keep-turns only when on: off (or absent) stores nothing', async () => {
			const on = (await invokeHandler('ssh-remote:saveConfig', {
				name: 'Durable Box',
				host: 'box',
				port: 22,
				keepTurnsOnDisconnect: true,
			})) as { success: boolean; config?: SshRemoteConfig };
			expect(on.config?.keepTurnsOnDisconnect).toBe(true);

			const off = (await invokeHandler('ssh-remote:saveConfig', {
				name: 'Plain Box',
				host: 'box',
				port: 22,
				keepTurnsOnDisconnect: false,
			})) as { success: boolean; config?: SshRemoteConfig };
			expect(off.config?.keepTurnsOnDisconnect).toBeUndefined();
		});

		it('strips a reserved ssh option before it reaches disk', async () => {
			const result = (await invokeHandler('ssh-remote:saveConfig', {
				name: 'Tunnelled',
				host: 'tailcat-devbox',
				port: 22,
				sshOptions: { RequestTTY: 'force', ProxyJump: 'bastion' },
			})) as { success: boolean; config?: SshRemoteConfig };

			expect(result.config?.sshOptions).toEqual({ ProxyJump: 'bastion' });
		});

		it('persists the parked records, which the field-by-field rebuild can drop', async () => {
			// The handler names every field it copies, so a field it does not name is
			// discarded on every save from the UI - the feature would work from the
			// CLI and be dead in Settings.
			const result = (await invokeHandler('ssh-remote:saveConfig', {
				name: 'Tunnelled',
				host: 'tailcat-devbox',
				port: 22,
				sshOptions: { ConnectTimeout: '45' },
				sshOptionsDisabled: { ProxyCommand: 'tailcat tcABC 22' },
				remoteEnv: { FOO: '1' },
				remoteEnvDisabled: { BAR: '2' },
			})) as { success: boolean; config?: SshRemoteConfig };

			expect(result.config?.sshOptionsDisabled).toEqual({ ProxyCommand: 'tailcat tcABC 22' });
			expect(result.config?.remoteEnvDisabled).toEqual({ BAR: '2' });
			// The live records are untouched by the parked ones.
			expect(result.config?.sshOptions).toEqual({ ConnectTimeout: '45' });
			expect(result.config?.remoteEnv).toEqual({ FOO: '1' });
		});

		it('strips a reserved key from the parked record too', async () => {
			// A parked RequestTTY could only ever be switched on into a rejection,
			// so it does not reach disk in the first place.
			const result = (await invokeHandler('ssh-remote:saveConfig', {
				name: 'Tunnelled',
				host: 'tailcat-devbox',
				port: 22,
				sshOptionsDisabled: { RequestTTY: 'force', ProxyJump: 'bastion' },
			})) as { success: boolean; config?: SshRemoteConfig };

			expect(result.config?.sshOptionsDisabled).toEqual({ ProxyJump: 'bastion' });
		});

		it('leaves sshOptions unset when none are supplied', async () => {
			const result = (await invokeHandler('ssh-remote:saveConfig', {
				name: 'Plain',
				host: 'example.com',
				port: 22,
			})) as { success: boolean; config?: SshRemoteConfig };

			expect(result.config?.sshOptions).toBeUndefined();
		});

		it('returns error when validation fails', async () => {
			vi.spyOn(sshRemoteManagerModule.sshRemoteManager, 'validateConfig').mockReturnValue({
				valid: false,
				errors: ['Host is required', 'Username is required'],
			});

			const result = (await invokeHandler('ssh-remote:saveConfig', {})) as {
				success: boolean;
				error?: string;
			};

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid configuration');
			expect(result.error).toContain('Host is required');
		});
	});

	describe('ssh-remote:deleteConfig', () => {
		it('deletes an existing config', async () => {
			const config = createMockConfig();
			mockSettingsStore.get.mockImplementation((key: string) => {
				if (key === 'sshRemotes') return [config];
				if (key === 'defaultSshRemoteId') return null;
				return null;
			});

			const result = await invokeHandler('ssh-remote:deleteConfig', config.id);

			expect(result).toEqual({ success: true });
			expect(mockSettingsStore.set).toHaveBeenCalledWith('sshRemotes', []);
		});

		it('clears default ID when deleted config was default', async () => {
			const config = createMockConfig();
			mockSettingsStore.get.mockImplementation((key: string) => {
				if (key === 'sshRemotes') return [config];
				if (key === 'defaultSshRemoteId') return config.id;
				return null;
			});

			await invokeHandler('ssh-remote:deleteConfig', config.id);

			expect(mockSettingsStore.set).toHaveBeenCalledWith('defaultSshRemoteId', null);
		});

		it('returns error when config not found', async () => {
			const result = (await invokeHandler('ssh-remote:deleteConfig', 'non-existent-id')) as {
				success: boolean;
				error?: string;
			};

			expect(result.success).toBe(false);
			expect(result.error).toContain('SSH remote not found');
		});
	});

	describe('Sentry reporting', () => {
		it('keeps a wrong form and a deleted remote out of Sentry, and reports a store failure', async () => {
			await invokeHandler('ssh-remote:saveConfig', { name: 'No host' });
			await invokeHandler('ssh-remote:deleteConfig', 'non-existent-id');
			expect(captureException).not.toHaveBeenCalled();

			const boom = new Error('store unreadable');
			mockSettingsStore.get.mockImplementation(() => {
				throw boom;
			});
			await invokeHandler('ssh-remote:deleteConfig', 'any-id');
			expect(captureException).toHaveBeenCalledTimes(1);
			expect(captureException).toHaveBeenCalledWith(boom, {
				context: '[SshRemote]',
				operation: 'deleteConfig',
			});
		});
	});

	describe('ssh-remote:getDefaultId', () => {
		it('returns null when no default is set', async () => {
			const result = await invokeHandler('ssh-remote:getDefaultId');
			expect(result).toEqual({ success: true, id: null });
		});

		it('returns the default ID when set', async () => {
			mockSettingsStore.get.mockImplementation((key: string) => {
				if (key === 'defaultSshRemoteId') return 'my-default-id';
				return null;
			});

			const result = await invokeHandler('ssh-remote:getDefaultId');
			expect(result).toEqual({ success: true, id: 'my-default-id' });
		});
	});

	describe('ssh-remote:setDefaultId', () => {
		it('sets the default ID', async () => {
			const config = createMockConfig({ id: 'config-to-set' });
			mockSettingsStore.get.mockImplementation((key: string) => {
				if (key === 'sshRemotes') return [config];
				return null;
			});

			const result = await invokeHandler('ssh-remote:setDefaultId', 'config-to-set');

			expect(result).toEqual({ success: true });
			expect(mockSettingsStore.set).toHaveBeenCalledWith('defaultSshRemoteId', 'config-to-set');
		});

		it('clears the default ID when null is passed', async () => {
			const result = await invokeHandler('ssh-remote:setDefaultId', null);

			expect(result).toEqual({ success: true });
			expect(mockSettingsStore.set).toHaveBeenCalledWith('defaultSshRemoteId', null);
		});

		it('returns error when config ID does not exist', async () => {
			const result = (await invokeHandler('ssh-remote:setDefaultId', 'non-existent-id')) as {
				success: boolean;
				error?: string;
			};

			expect(result.success).toBe(false);
			expect(result.error).toContain('SSH remote not found');
		});
	});

	describe('ssh-remote reachability', () => {
		const outage = {
			remoteId: 'test-id',
			remoteName: 'Test Remote',
			reachable: false,
			message: 'Unable to connect to "Test Remote" over SSH.',
			since: 1,
		};

		it('getReachability returns the remotes the tracker holds as down', async () => {
			mockGetUnreachable.mockReturnValue([outage]);
			await expect(invokeHandler('ssh-remote:getReachability')).resolves.toEqual({
				success: true,
				unreachable: [outage],
			});
		});

		it('checkReachability probes and returns the outage when still down', async () => {
			mockCheckSshRemote.mockResolvedValue(false);
			mockGetUnreachable.mockReturnValue([outage]);
			await expect(invokeHandler('ssh-remote:checkReachability', 'test-id')).resolves.toEqual({
				success: true,
				reachable: false,
				event: outage,
			});
			expect(mockCheckSshRemote).toHaveBeenCalledWith('test-id');
		});

		it("a passing Test Connection by id closes that remote's outage", async () => {
			const config = createMockConfig();
			mockSettingsStore.get.mockImplementation((key: string) =>
				key === 'sshRemotes' ? [config] : null
			);
			vi.spyOn(sshRemoteManagerModule.sshRemoteManager, 'testConnection').mockResolvedValue({
				success: true,
				remoteInfo: { hostname: 'h' },
			});

			await invokeHandler('ssh-remote:test', config.id);

			expect(mockNoteSshExit).toHaveBeenCalledWith(config.id, 0);
		});
	});

	describe('ssh-remote:test', () => {
		beforeEach(() => {
			// Default mock for testConnection
			vi.spyOn(sshRemoteManagerModule.sshRemoteManager, 'testConnection').mockResolvedValue({
				success: true,
				remoteInfo: {
					hostname: 'test-host',
				},
			});
		});

		it('tests connection using config object', async () => {
			const config = createMockConfig();

			const result = (await invokeHandler('ssh-remote:test', config)) as {
				success: boolean;
				result?: { success: boolean };
			};

			expect(result.success).toBe(true);
			expect(result.result?.success).toBe(true);
			expect(sshRemoteManagerModule.sshRemoteManager.testConnection).toHaveBeenCalledWith(
				config,
				undefined
			);
		});

		it('tests connection by config ID', async () => {
			const config = createMockConfig();
			mockSettingsStore.get.mockImplementation((key: string) => {
				if (key === 'sshRemotes') return [config];
				return null;
			});

			const result = (await invokeHandler('ssh-remote:test', config.id)) as {
				success: boolean;
				result?: { success: boolean };
			};

			expect(result.success).toBe(true);
			expect(result.result?.success).toBe(true);
			expect(sshRemoteManagerModule.sshRemoteManager.testConnection).toHaveBeenCalledWith(
				config,
				undefined
			);
		});

		it('passes agent command when provided', async () => {
			const config = createMockConfig();
			mockSettingsStore.get.mockImplementation((key: string) => {
				if (key === 'sshRemotes') return [config];
				return null;
			});

			await invokeHandler('ssh-remote:test', config.id, 'claude');

			expect(sshRemoteManagerModule.sshRemoteManager.testConnection).toHaveBeenCalledWith(
				config,
				'claude'
			);
		});

		it('returns error when config ID not found', async () => {
			const result = (await invokeHandler('ssh-remote:test', 'non-existent-id')) as {
				success: boolean;
				error?: string;
			};

			expect(result.success).toBe(false);
			expect(result.error).toContain('SSH remote not found');
		});

		it('returns test failure result', async () => {
			vi.spyOn(sshRemoteManagerModule.sshRemoteManager, 'testConnection').mockResolvedValue({
				success: false,
				error: 'Connection refused',
			});

			const config = createMockConfig();
			const result = (await invokeHandler('ssh-remote:test', config)) as {
				success: boolean;
				result?: { success: boolean; error?: string };
			};

			expect(result.success).toBe(true); // IPC call succeeded
			expect(result.result?.success).toBe(false); // But test failed
			expect(result.result?.error).toBe('Connection refused');
		});
	});
});
