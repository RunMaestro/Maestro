/**
 * @file remove-playbook.test.ts
 * @description Tests for the remove-playbook CLI command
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

import { removePlaybook } from '../../../cli/commands/remove-playbook';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { resolveAgentId } from '../../../cli/services/storage';
import { formatError } from '../../../cli/output/formatter';

const mockSend = (result: Record<string, unknown>) =>
	mockMaestroClientReply(withMaestroClient, result).getLastPayload;

describe('remove-playbook command', () => {
	const spies = useCliProcessSpies({ exitBehavior: '__exit__' }, () => {
		vi.mocked(resolveAgentId).mockImplementation((id: string) => id);
	});

	it('sends delete_playbook with sessionId + playbookId', async () => {
		const getPayload = mockSend({ success: true });
		await removePlaybook('agent-1', 'pb-42', {});
		const p = getPayload();
		expect(p.type).toBe('delete_playbook');
		expect(p.sessionId).toBe('agent-1');
		expect(p.playbookId).toBe('pb-42');
	});

	it('rejects an empty playbook id', async () => {
		await expect(removePlaybook('agent-1', '   ', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith('Playbook ID must not be empty');
		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('reports a server failure', async () => {
		mockSend({ success: false, error: 'Playbook deletion not configured' });
		await expect(removePlaybook('agent-1', 'pb-1', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith('Playbook deletion not configured');
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});
});
