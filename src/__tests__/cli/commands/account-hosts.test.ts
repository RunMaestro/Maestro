/** `maestro-cli account hosts | host-add | host-remove | sign-in`: what each one sends. */

import { describe, expect, it, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));
vi.mock('../../../cli/services/storage', () => ({
	resolveSshRemoteId: vi.fn((name: string) => {
		if (name !== 'devbox') throw new Error(`SSH remote not found: ${name}`);
		return 'remote-1';
	}),
}));

import {
	accountHostAdd,
	accountHostRemove,
	accountHosts,
	accountSignIn,
} from '../../../cli/commands/account-hosts';
import { withMaestroClient } from '../../../cli/services/maestro-client';

let sent: Array<Record<string, unknown>>;
let reply: Record<string, unknown>;

const spies = useCliProcessSpies({ exitBehavior: 'exit', spyError: false }, () => {
	sent = [];
	reply = { success: true };
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn(async (message: Record<string, unknown>) => {
				sent.push(message);
				return reply;
			}),
		} as never)
	);
});

const pair = { provider: 'claude-code', account: '.claude-work', host: 'devbox' };
const target = { toolType: 'claude-code', account: '.claude-work', remoteId: 'remote-1' };

describe('account host commands', () => {
	it('checks only when asked to', async () => {
		await accountHosts({ json: true });
		await accountHosts({ check: true, json: true });
		await accountHosts({ find: true, json: true });
		expect(sent.map((message) => message.action)).toEqual(['status', 'check', 'find']);
	});

	it('resolves the host name for both directions', async () => {
		await accountHostAdd(pair);
		await accountHostRemove(pair);
		expect(sent).toEqual([
			{ type: 'host_sign_in_command', action: 'include', target },
			{ type: 'host_sign_in_command', action: 'exclude', target },
		]);
	});

	it('refuses a wrong provider, account or host before it sends anything', async () => {
		for (const wrong of [{ provider: 'grok' }, { account: '.ssh' }, { host: 'nowhere' }]) {
			await expect(accountHostAdd({ ...pair, ...wrong })).rejects.toThrow();
		}
		expect(sent).toEqual([]);
	});

	it('opens the window with the logins started', async () => {
		await accountSignIn({});
		expect(sent).toEqual([
			{ type: 'open_modal', surface: 'sign-in-everywhere', params: { start: 'true' } },
		]);
	});

	it('fails when the desktop refuses', async () => {
		reply = { success: false, error: 'no' };
		await expect(accountHosts({})).rejects.toThrow();
		expect(spies).toBeDefined();
	});
});
