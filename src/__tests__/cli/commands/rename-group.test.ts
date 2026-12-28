/**
 * @file rename-group.test.ts
 * @description Tests for the rename-group CLI command
 */

import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies, mockMaestroClientReply } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));
vi.mock('../../../cli/services/storage', async () =>
	(await import('../helpers/cliCommandHarness')).createMockCliStorage()
);
vi.mock('../../../cli/output/formatter', async () =>
	(await import('../helpers/cliCommandHarness')).createMockCliFormatter()
);

import { renameGroup } from '../../../cli/commands/rename-group';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { resolveGroupId } from '../../../cli/services/storage';
import { formatError, formatSuccess } from '../../../cli/output/formatter';

const mockSend = (result: Record<string, unknown>) =>
	mockMaestroClientReply(withMaestroClient, result).getLastPayload;

describe('rename-group command', () => {
	const spies = useCliProcessSpies({ exitBehavior: '__exit__' }, () => {
		vi.mocked(resolveGroupId).mockImplementation((id: string) => id);
	});

	it('renames a group and sends groupId + name', async () => {
		const getPayload = mockSend({ success: true });
		await renameGroup('group-1', 'Frontend', {});
		const p = getPayload();
		expect(p.type).toBe('rename_group');
		expect(p.groupId).toBe('group-1');
		expect(p.name).toBe('Frontend');
		expect(formatSuccess).toHaveBeenCalledWith(expect.stringContaining('Frontend'));
	});

	it('rejects an empty name', async () => {
		await expect(renameGroup('group-1', '  ', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith('New name must not be empty');
		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('fails when the group cannot be resolved', async () => {
		vi.mocked(resolveGroupId).mockImplementation(() => {
			throw new Error('Group not found: nope');
		});
		await expect(renameGroup('nope', 'Name', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith('Group not found: nope');
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('reports a server failure', async () => {
		mockSend({ success: false, error: 'Group renaming not configured' });
		await expect(renameGroup('group-1', 'Name', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith('Group renaming not configured');
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});
});
