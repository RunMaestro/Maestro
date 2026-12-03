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

let sent: Array<Record<string, unknown>>;
let reply: Record<string, unknown>;

beforeEach(() => {
	sent = [];
	reply = { success: true, accounts: [], missingConversations: 0 };
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn().mockImplementation((msg: Record<string, unknown>) => {
				sent.push(msg);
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
