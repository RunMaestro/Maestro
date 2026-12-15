/**
 * Tests for the `maestro-cli nav` verbs: a bad argument fails before the
 * desktop is dialled, each verb sends one validated `navigate_command`, the
 * answer is printed as where the window landed, and a refusal exits non-zero
 * with the desktop's own text.
 */

import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

import { navAgent, navTab, navUnread, navUnreadFilter, navWhere } from '../../../cli/commands/nav';
import { withMaestroClient } from '../../../cli/services/maestro-client';

const LANDED = {
	success: true,
	moved: true,
	location: {
		agentId: 'a-backend',
		agentName: 'Backend',
		tabId: 't-auth',
		tabName: 'Auth bug',
		tabKind: 'ai',
	},
	filters: { agents: true, tabs: false },
};

/** Every message the command sent, in order. */
let sent: Array<Record<string, unknown>>;

function stubDesktop(reply: Record<string, unknown> = LANDED): void {
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn().mockImplementation((msg: Record<string, unknown>, type: string) => {
				sent.push({ ...msg, responseType: type });
				return reply;
			}),
		} as never)
	);
}

describe('maestro-cli nav', () => {
	const spies = useCliProcessSpies({ exitBehavior: 'process.exit' }, () => {
		sent = [];
		stubDesktop();
	});

	it('sends each walk with its direction, defaulting to next', async () => {
		await navUnread(undefined, {});
		await navAgent('previous', {});
		await navTab('next', {});
		expect(sent).toEqual([
			{
				type: 'navigate_command',
				action: 'unread',
				direction: 'next',
				responseType: 'navigate_command_result',
			},
			{
				type: 'navigate_command',
				action: 'agent',
				direction: 'previous',
				responseType: 'navigate_command_result',
			},
			{
				type: 'navigate_command',
				action: 'tab',
				direction: 'next',
				responseType: 'navigate_command_result',
			},
		]);
	});

	it('refuses a bad direction or filter argument without dialling the desktop', async () => {
		await expect(navAgent('sideways', {})).rejects.toThrow('process.exit');
		expect(spies.consoleErrorSpy.mock.calls[0][0]).toContain('Direction must be next or previous');
		await expect(navUnreadFilter('everything', 'on', {})).rejects.toThrow('process.exit');
		expect(spies.consoleErrorSpy.mock.calls[1][0]).toContain('agents, tabs, both');
		expect(sent).toEqual([]);
		expect(withMaestroClient).not.toHaveBeenCalled();
	});

	it('prints where a walk landed, or that nothing moved', async () => {
		await navAgent('next', {});
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Backend, Auth bug');
		stubDesktop({ ...LANDED, moved: false });
		await navUnread('next', {});
		expect(spies.consoleSpy).toHaveBeenLastCalledWith(
			'Nothing to move to. Still on Backend, Auth bug'
		);
	});

	it('where prints the location and the filters together', async () => {
		await navWhere({});
		expect(sent[0]).toMatchObject({ action: 'where' });
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Backend, Auth bug. Unread only: agents.');
	});

	it('unread-filter sends scope and mode and prints the resulting filters', async () => {
		stubDesktop({ ...LANDED, moved: false, filters: { agents: true, tabs: true } });
		await navUnreadFilter('both', 'on', {});
		expect(sent[0]).toMatchObject({ action: 'unread-filter', scope: 'both', mode: 'on' });
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Unread only: agents and tabs');
	});

	it('--json prints moved, location, and filters', async () => {
		await navTab('next', { json: true });
		expect(spies.getJsonOutput()).toEqual({
			moved: true,
			location: LANDED.location,
			filters: LANDED.filters,
		});
	});

	it('exits non-zero with the desktop error text', async () => {
		stubDesktop({ success: false, error: 'Agent navigation is not available in this window' });
		await expect(navAgent('next', {})).rejects.toThrow('process.exit');
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		expect(spies.consoleErrorSpy.mock.calls[0][0]).toContain(
			'Agent navigation is not available in this window'
		);
	});
});
