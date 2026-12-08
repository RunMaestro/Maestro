/**
 * Tests for the `maestro-cli account` verbs. Pins what the CLI owns: the agent
 * is resolved locally, `switch` refuses to send without a target, and the verb
 * sends exactly one `account_command` for the resolved agent.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

const mockSession = {
	id: 'agent-1',
	name: 'Alpha',
	toolType: 'claude-code',
	cwd: '/proj',
	projectRoot: '/proj',
};
vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((id: string) => (id === 'missing' ? undefined : 'agent-1')),
	readActiveAgentId: vi.fn(() => 'agent-1'),
	getSessionById: vi.fn(() => mockSession),
	readSessions: vi.fn(() => [mockSession]),
	getSessionHistoryMtimeMs: vi.fn(() => 0),
}));

import { accountList, accountSwitch } from '../../../cli/commands/account';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { ACCOUNT_COMMAND_TIMEOUT_MS } from '../../../shared/agentAccountCommands';

let sent: Array<Record<string, unknown>>;
let timeouts: Array<number | undefined>;
let reply: Record<string, unknown>;

beforeEach(() => {
	sent = [];
	timeouts = [];
	reply = { success: true, accounts: [], missingConversations: 0 };
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi
				.fn()
				.mockImplementation((msg: Record<string, unknown>, _type: string, timeoutMs?: number) => {
					sent.push(msg);
					timeouts.push(timeoutMs);
					return reply;
				}),
		} as never)
	);
	vi.spyOn(console, 'log').mockClear();
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(process, 'exit').mockImplementation((() => {
		throw new Error('exit');
	}) as never);
});

describe('account switch', () => {
	it('sends one switch command for the resolved agent', async () => {
		await accountSwitch({ agent: 'agent-1', to: '/h/.claude-work' });

		expect(sent).toEqual([
			{
				type: 'account_command',
				action: 'switch',
				sessionId: 'agent-1',
				targetAccountKey: '/h/.claude-work',
			},
		]);
	});

	it('waits past the desktop reply window instead of the 10s client default', async () => {
		await accountSwitch({ agent: 'agent-1', to: '/h/.claude-work' });
		// The desktop allows a switch ACCOUNT_COMMAND_TIMEOUT_MS for its transcript
		// copies; a shorter client wait reports failure for a switch that completes.
		expect(timeouts).toHaveLength(1);
		expect(timeouts[0]).toBeGreaterThan(ACCOUNT_COMMAND_TIMEOUT_MS);
	});

	it('fails before any round trip when --to is missing', async () => {
		await expect(accountSwitch({ agent: 'agent-1' })).rejects.toThrow('exit');
		expect(sent).toHaveLength(0);
	});
});

describe('account list', () => {
	it('sends a list command and prints the accounts as JSON', async () => {
		reply = {
			success: true,
			accounts: [
				{ accountKey: '/h/.claude', label: 'a@x.com', signedIn: true, isCurrent: true, usage: '' },
			],
		};
		await accountList({ agent: 'agent-1', json: true });

		expect(sent).toEqual([{ type: 'account_command', action: 'list', sessionId: 'agent-1' }]);
		expect(JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0] as string)).toMatchObject({
			success: true,
			accounts: [{ accountKey: '/h/.claude', label: 'a@x.com' }],
		});
	});
});
