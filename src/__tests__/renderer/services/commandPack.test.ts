/**
 * Parametrized tests for the shared command-pack renderer services
 * (SpecKit, OpenSpec, BMAD).
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { logger } from '../../../renderer/utils/logger';
import {
	getSpeckitCommands,
	getSpeckitMetadata,
	getSpeckitCommand,
} from '../../../renderer/services/speckit';
import {
	getOpenSpecCommands,
	getOpenSpecMetadata,
	getOpenSpecCommand,
} from '../../../renderer/services/openspec';
import { getBmadCommands, getBmadMetadata, getBmadCommand } from '../../../renderer/services/bmad';

const PACKS = [
	{
		namespace: 'speckit' as const,
		logContext: '[SpecKit]',
		slashCommand: '/speckit.constitution',
		getCommands: getSpeckitCommands,
		getMetadata: getSpeckitMetadata,
		getCommand: getSpeckitCommand,
	},
	{
		namespace: 'openspec' as const,
		logContext: '[OpenSpec]',
		slashCommand: '/openspec.proposal',
		getCommands: getOpenSpecCommands,
		getMetadata: getOpenSpecMetadata,
		getCommand: getOpenSpecCommand,
	},
	{
		namespace: 'bmad' as const,
		logContext: '[BMAD]',
		slashCommand: '/bmad-help',
		getCommands: getBmadCommands,
		getMetadata: getBmadMetadata,
		getCommand: getBmadCommand,
	},
];

describe.each(PACKS)(
	'$namespace command-pack service',
	({ namespace, logContext, slashCommand, getCommands, getMetadata, getCommand }) => {
		const mockApi = {
			getPrompts: vi.fn(),
			getMetadata: vi.fn(),
			getCommand: vi.fn(),
		};

		beforeEach(() => {
			vi.clearAllMocks();
			(window as any).maestro = {
				...(window as any).maestro,
				[namespace]: mockApi,
			};
			vi.spyOn(logger, 'error').mockImplementation(() => {});
		});

		afterEach(() => {
			vi.restoreAllMocks();
		});

		test('returns commands, metadata, and single command on success', async () => {
			const command = {
				id: 'cmd',
				command: slashCommand,
				description: 'Test command',
				prompt: '# Prompt',
				isCustom: false,
				isModified: false,
			};
			const metadata = {
				lastRefreshed: '2026-01-01T00:00:00Z',
				commitSha: 'abc1234',
				sourceVersion: '1.0.0',
				sourceUrl: 'https://example.com',
			};

			mockApi.getPrompts.mockResolvedValue({ success: true, commands: [command] });
			mockApi.getMetadata.mockResolvedValue({ success: true, metadata });
			mockApi.getCommand.mockResolvedValue({ success: true, command });

			await expect(getCommands()).resolves.toEqual([command]);
			await expect(getMetadata()).resolves.toEqual(metadata);
			await expect(getCommand(slashCommand)).resolves.toEqual(command);
			expect(mockApi.getCommand).toHaveBeenCalledWith(slashCommand);
		});

		test('returns empty/null fallbacks when namespace is missing', async () => {
			(window as any).maestro = {
				...(window as any).maestro,
				[namespace]: undefined,
			};

			await expect(getCommands()).resolves.toEqual([]);
			await expect(getMetadata()).resolves.toBeNull();
			await expect(getCommand(slashCommand)).resolves.toBeNull();
			expect(logger.error).not.toHaveBeenCalled();
		});

		test('logs with pack context and returns fallbacks on IPC rejection', async () => {
			mockApi.getPrompts.mockRejectedValue(new Error('IPC error'));
			mockApi.getMetadata.mockRejectedValue(new Error('IPC error'));
			mockApi.getCommand.mockRejectedValue(new Error('IPC error'));

			await expect(getCommands()).resolves.toEqual([]);
			await expect(getMetadata()).resolves.toBeNull();
			await expect(getCommand(slashCommand)).resolves.toBeNull();

			expect(logger.error).toHaveBeenCalledWith(
				`${logContext} Failed to get commands:`,
				undefined,
				expect.any(Error)
			);
			expect(logger.error).toHaveBeenCalledWith(
				`${logContext} Failed to get metadata:`,
				undefined,
				expect.any(Error)
			);
			expect(logger.error).toHaveBeenCalledWith(
				`${logContext} Failed to get command:`,
				undefined,
				expect.any(Error)
			);
		});
	}
);
