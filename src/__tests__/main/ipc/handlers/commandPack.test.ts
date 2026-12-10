/**
 * Tests for the shared command-pack IPC handler factory and SpecKit registration.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain } from 'electron';
import { registerCommandPackHandlers } from '../../../../main/ipc/handlers/commandPack';
import { registerSpeckitHandlers } from '../../../../main/ipc/handlers/speckit';
import * as speckitManager from '../../../../main/speckit-manager';
import { logger } from '../../../../main/utils/logger';

vi.mock('electron', () => ({
	ipcMain: {
		handle: vi.fn(),
		removeHandler: vi.fn(),
	},
}));

vi.mock('../../../../main/speckit-manager', () => ({
	getSpeckitMetadata: vi.fn(),
	getSpeckitPrompts: vi.fn(),
	getSpeckitCommandBySlash: vi.fn(),
	saveSpeckitPrompt: vi.fn(),
	resetSpeckitPrompt: vi.fn(),
	refreshSpeckitPrompts: vi.fn(),
}));

vi.mock('../../../../main/utils/logger', () => ({
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
	},
}));

describe('registerCommandPackHandlers', () => {
	let handlers: Map<string, Function>;

	beforeEach(() => {
		vi.clearAllMocks();
		handlers = new Map();
		vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
			handlers.set(channel, handler);
		});
	});

	afterEach(() => {
		handlers.clear();
	});

	it('registers all six channels for a custom pack and delegates to its manager', async () => {
		const mockMetadata = {
			lastRefreshed: '2026-01-01T00:00:00Z',
			commitSha: 'deadbeef',
			sourceVersion: '1.2.3',
			sourceUrl: 'https://example.com/fakepack',
		};
		const mockCommand = {
			id: 'plan',
			command: '/fakepack.plan',
			description: 'Plan work',
			prompt: '# Plan',
			isCustom: false,
			isModified: false,
		};
		const manager = {
			getMetadata: vi.fn().mockResolvedValue(mockMetadata),
			getPrompts: vi.fn().mockResolvedValue([mockCommand]),
			getCommandBySlash: vi.fn().mockResolvedValue(mockCommand),
			savePrompt: vi.fn().mockResolvedValue(undefined),
			resetPrompt: vi.fn().mockResolvedValue('# Default Plan'),
			refreshPrompts: vi.fn().mockResolvedValue(mockMetadata),
		};

		registerCommandPackHandlers({
			prefix: 'fakepack',
			logContext: '[FakePack]',
			packLabel: 'Fake Pack',
			formatRefreshLog: (metadata) => `Refreshed fake-pack to ${metadata.sourceVersion}`,
			manager,
		});

		expect(Array.from(handlers.keys())).toEqual([
			'fakepack:getMetadata',
			'fakepack:getPrompts',
			'fakepack:getCommand',
			'fakepack:savePrompt',
			'fakepack:resetPrompt',
			'fakepack:refresh',
		]);

		await expect(handlers.get('fakepack:getMetadata')!({} as any)).resolves.toEqual({
			success: true,
			metadata: mockMetadata,
		});
		expect(manager.getMetadata).toHaveBeenCalledTimes(1);

		await expect(handlers.get('fakepack:getPrompts')!({} as any)).resolves.toEqual({
			success: true,
			commands: [mockCommand],
		});
		expect(manager.getPrompts).toHaveBeenCalledTimes(1);

		await expect(
			handlers.get('fakepack:getCommand')!({} as any, '/fakepack.plan')
		).resolves.toEqual({
			success: true,
			command: mockCommand,
		});
		expect(manager.getCommandBySlash).toHaveBeenCalledWith('/fakepack.plan');

		await expect(
			handlers.get('fakepack:savePrompt')!({} as any, 'plan', '# Custom')
		).resolves.toEqual({
			success: true,
		});
		expect(manager.savePrompt).toHaveBeenCalledWith('plan', '# Custom');
		expect(logger.info).toHaveBeenCalledWith('Saved custom prompt for fakepack.plan', '[FakePack]');

		await expect(handlers.get('fakepack:resetPrompt')!({} as any, 'plan')).resolves.toEqual({
			success: true,
			prompt: '# Default Plan',
		});
		expect(manager.resetPrompt).toHaveBeenCalledWith('plan');
		expect(logger.info).toHaveBeenCalledWith(
			'Reset fakepack.plan to bundled default',
			'[FakePack]'
		);

		await expect(handlers.get('fakepack:refresh')!({} as any)).resolves.toEqual({
			success: true,
			metadata: mockMetadata,
		});
		expect(manager.refreshPrompts).toHaveBeenCalledTimes(1);
		expect(logger.info).toHaveBeenCalledWith('Refreshed fake-pack to 1.2.3', '[FakePack]');
		expect(logger.debug).toHaveBeenCalledWith('[FakePack] Fake Pack IPC handlers registered');
	});

	it('returns { success: false, error } when a manager method rejects', async () => {
		const manager = {
			getMetadata: vi.fn().mockRejectedValue(new Error('Disk failure')),
			getPrompts: vi.fn(),
			getCommandBySlash: vi.fn(),
			savePrompt: vi.fn(),
			resetPrompt: vi.fn(),
			refreshPrompts: vi.fn(),
		};

		registerCommandPackHandlers({
			prefix: 'fakepack',
			logContext: '[FakePack]',
			packLabel: 'Fake Pack',
			formatRefreshLog: () => 'Refreshed',
			manager,
		});

		const result = await handlers.get('fakepack:getMetadata')!({} as any);
		expect(result.success).toBe(false);
		expect(result.error).toContain('Disk failure');
	});
});

describe('speckit IPC handlers', () => {
	let handlers: Map<string, Function>;

	beforeEach(() => {
		vi.clearAllMocks();
		handlers = new Map();
		vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
			handlers.set(channel, handler);
		});
		registerSpeckitHandlers();
	});

	afterEach(() => {
		handlers.clear();
	});

	it('registers all six speckit channels and delegates to speckit-manager', async () => {
		const mockMetadata = {
			lastRefreshed: '2026-02-01T00:00:00Z',
			commitSha: '1234abcd',
			sourceVersion: '0.0.90',
			sourceUrl: 'https://github.com/github/spec-kit',
		};
		const mockCommand = {
			id: 'constitution',
			command: '/speckit.constitution',
			description: 'Constitution',
			prompt: '# Constitution',
			isCustom: false,
			isModified: false,
		};

		vi.mocked(speckitManager.getSpeckitMetadata).mockResolvedValue(mockMetadata);
		vi.mocked(speckitManager.getSpeckitPrompts).mockResolvedValue([mockCommand]);
		vi.mocked(speckitManager.getSpeckitCommandBySlash).mockResolvedValue(mockCommand);
		vi.mocked(speckitManager.saveSpeckitPrompt).mockResolvedValue(undefined);
		vi.mocked(speckitManager.resetSpeckitPrompt).mockResolvedValue('# Default');
		vi.mocked(speckitManager.refreshSpeckitPrompts).mockResolvedValue(mockMetadata);

		await expect(handlers.get('speckit:getMetadata')!({} as any)).resolves.toEqual({
			success: true,
			metadata: mockMetadata,
		});
		await expect(handlers.get('speckit:getPrompts')!({} as any)).resolves.toEqual({
			success: true,
			commands: [mockCommand],
		});
		await expect(
			handlers.get('speckit:getCommand')!({} as any, '/speckit.constitution')
		).resolves.toEqual({
			success: true,
			command: mockCommand,
		});
		await expect(
			handlers.get('speckit:savePrompt')!({} as any, 'constitution', '# Edited')
		).resolves.toEqual({ success: true });
		await expect(handlers.get('speckit:resetPrompt')!({} as any, 'constitution')).resolves.toEqual({
			success: true,
			prompt: '# Default',
		});
		await expect(handlers.get('speckit:refresh')!({} as any)).resolves.toEqual({
			success: true,
			metadata: mockMetadata,
		});
		expect(logger.info).toHaveBeenCalledWith('Refreshed spec-kit prompts to 0.0.90', '[SpecKit]');
	});
});
