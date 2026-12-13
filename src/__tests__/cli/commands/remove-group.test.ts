/**
 * @file remove-group.test.ts
 * @description Tests for the remove-group CLI command
 */

import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies, mockMaestroClientReply } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));
vi.mock('../../../cli/services/storage', async () =>
	(await import('../helpers/cliCommandHarness')).createMockCliStorage({
		readGroups: vi.fn(() => [{ id: 'group-1', name: 'Backend' }]),
	})
);
vi.mock('../../../cli/output/formatter', async () =>
	(await import('../helpers/cliCommandHarness')).createMockCliFormatter()
);

import { removeGroup } from '../../../cli/commands/remove-group';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { resolveGroupId, getSessionsByGroup } from '../../../cli/services/storage';
import { formatError, formatSuccess } from '../../../cli/output/formatter';

const mockDeleteResult = (result: { success: boolean; error?: string }) =>
	mockMaestroClientReply(withMaestroClient, { type: 'delete_group_result', ...result });

describe('remove-group command', () => {
	const spies = useCliProcessSpies({ exitBehavior: '__exit__' }, () => {
		vi.mocked(resolveGroupId).mockImplementation((id: string) => id);
		vi.mocked(getSessionsByGroup).mockReturnValue([]);
	});

	describe('successful deletion', () => {
		it('should delete an empty group', async () => {
			mockDeleteResult({ success: true });

			await removeGroup('group-1', {});

			expect(formatSuccess).toHaveBeenCalledWith(expect.stringContaining('group-1'));
			expect(spies.processExitSpy).not.toHaveBeenCalled();
		});

		it('should send the resolved group ID in the payload', async () => {
			const { getLastPayload } = mockDeleteResult({ success: true });

			await removeGroup('group-1', {});

			expect(getLastPayload().type).toBe('delete_group');
			expect(getLastPayload().groupId).toBe('group-1');
		});

		it('should output JSON when --json flag is set', async () => {
			mockDeleteResult({ success: true });

			await removeGroup('group-1', { json: true });

			const parsed = spies.getJsonOutput();
			expect(parsed.success).toBe(true);
			expect(parsed.groupId).toBe('group-1');
			expect(parsed.ungrouped).toBe(0);
		});
	});

	describe('non-empty group guard', () => {
		it('should refuse a non-empty group without --force', async () => {
			vi.mocked(getSessionsByGroup).mockReturnValue([{ id: 'a' }, { id: 'b' }] as never);

			await expect(removeGroup('group-1', {})).rejects.toThrow('__exit__');

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('2 agent(s)'));
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('should delete a non-empty group with --force and report ungrouped count', async () => {
			vi.mocked(getSessionsByGroup).mockReturnValue([{ id: 'a' }, { id: 'b' }] as never);
			mockDeleteResult({ success: true });

			await removeGroup('group-1', { force: true });

			expect(withMaestroClient).toHaveBeenCalled();
			expect(spies.consoleSpy).toHaveBeenCalledWith(
				expect.stringContaining('Ungrouped 2 agent(s)')
			);
			expect(spies.processExitSpy).not.toHaveBeenCalled();
		});

		it('should report ungrouped count in JSON with --force', async () => {
			vi.mocked(getSessionsByGroup).mockReturnValue([{ id: 'a' }] as never);
			mockDeleteResult({ success: true });

			await removeGroup('group-1', { force: true, json: true });

			expect(spies.getJsonOutput().ungrouped).toBe(1);
		});
	});

	describe('validation and error handling', () => {
		it('should error when the group cannot be resolved', async () => {
			vi.mocked(resolveGroupId).mockImplementation(() => {
				throw new Error('Group not found: nope');
			});

			await expect(removeGroup('nope', {})).rejects.toThrow('__exit__');

			expect(formatError).toHaveBeenCalledWith('Group not found: nope');
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});

		it('should handle server returning failure', async () => {
			mockDeleteResult({ success: false, error: 'Group deletion not configured' });

			await expect(removeGroup('group-1', {})).rejects.toThrow('__exit__');

			expect(formatError).toHaveBeenCalledWith('Group deletion not configured');
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});

		it('should handle connection error in JSON mode', async () => {
			vi.mocked(withMaestroClient).mockRejectedValue(new Error('App not running'));

			await expect(removeGroup('group-1', { json: true })).rejects.toThrow('__exit__');

			const parsed = spies.getJsonOutput();
			expect(parsed.success).toBe(false);
			expect(parsed.error).toBe('App not running');
		});
	});
});
