/**
 * @file clear-error.test.ts
 * @description Tests for `maestro-cli clear-error <agent>`, the CLI path to the Left Bar's Clear Error.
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
vi.mock('../../../cli/services/peer-resolver', () => ({
	routeAgentTarget: (target: string) => ({ kind: target.includes(':') ? 'peer' : 'local' }),
}));

import { clearError } from '../../../cli/commands/clear-error';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { resolveAgentId } from '../../../cli/services/storage';
import { formatError } from '../../../cli/output/formatter';

const mockClient = (result: Record<string, unknown>) =>
	mockMaestroClientReply(withMaestroClient, result).getLastPayload;

describe('clear-error command', () => {
	const spies = useCliProcessSpies({ exitBehavior: '__exit__' }, () => {
		vi.mocked(resolveAgentId).mockImplementation((id: string) => id);
	});

	it('reports the tabs whose error was cleared', async () => {
		const getPayload = mockClient({ success: true, cleared: true, tabIds: ['t1', 't2'] });
		await clearError('agent-1', { json: true });
		expect(getPayload()).toMatchObject({ type: 'clear_agent_errors', sessionId: 'agent-1' });
		expect(spies.getJsonOutput()).toEqual({
			success: true,
			agentId: 'agent-1',
			cleared: true,
			tabIds: ['t1', 't2'],
		});
	});

	it('succeeds with cleared:false when there is nothing to clear', async () => {
		mockClient({ success: true, cleared: false, tabIds: [] });
		await clearError('agent-1', { json: true });
		expect(spies.getJsonOutput()).toMatchObject({ success: true, cleared: false });
	});

	it('exits non-zero when the desktop rejects the clear', async () => {
		mockClient({ success: false, error: 'That agent is no longer open.' });
		await expect(clearError('agent-1', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith('That agent is no longer open.');
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('refuses a peer:agent target', async () => {
		await expect(clearError('host:agent', {})).rejects.toThrow('__exit__');
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});
});
