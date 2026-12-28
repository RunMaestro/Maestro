/**
 * @file bookmark.test.ts
 * @description Tests for the bookmark / unbookmark CLI commands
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

import { setBookmark } from '../../../cli/commands/bookmark';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { resolveAgentId } from '../../../cli/services/storage';
import { formatError } from '../../../cli/output/formatter';

const mockClient = (result: Record<string, unknown>) =>
	mockMaestroClientReply(withMaestroClient, result).getLastPayload;

describe('bookmark commands', () => {
	const spies = useCliProcessSpies({ exitBehavior: '__exit__' }, () => {
		vi.mocked(resolveAgentId).mockImplementation((id: string) => id);
	});

	it('bookmark sends an explicit bookmarked:true config patch', async () => {
		const getPayload = mockClient({ success: true });
		await setBookmark('agent-1', true, {});
		const p = getPayload();
		expect(p.type).toBe('update_session_config');
		expect(p.sessionId).toBe('agent-1');
		expect(p.configPatch).toEqual({ bookmarked: true });
	});

	it('unbookmark sends bookmarked:false rather than toggling', async () => {
		const getPayload = mockClient({ success: true });
		await setBookmark('agent-1', false, {});
		expect(getPayload().configPatch).toEqual({ bookmarked: false });
	});

	it('resolves a partial agent id before sending', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('session-full-id');
		const getPayload = mockClient({ success: true });
		await setBookmark('sess', true, {});
		expect(resolveAgentId).toHaveBeenCalledWith('sess');
		expect(getPayload().sessionId).toBe('session-full-id');
	});

	it('emits JSON with the resulting state for scripting', async () => {
		mockClient({ success: true });
		await setBookmark('agent-1', true, { json: true });
		expect(spies.getJsonOutput()).toEqual({
			success: true,
			agentId: 'agent-1',
			bookmarked: true,
		});
	});

	it('exits non-zero when the desktop rejects the write', async () => {
		mockClient({ success: false, error: 'Agent not found' });
		await expect(setBookmark('agent-1', true, {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith('Agent not found');
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('exits non-zero when the desktop app is unreachable', async () => {
		vi.mocked(withMaestroClient).mockRejectedValue(new Error('Maestro is not running'));
		await expect(setBookmark('agent-1', true, {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith('Maestro is not running');
	});
});
