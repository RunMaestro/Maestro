/** `maestro-cli browser-tunnel`: what the pill and the notice of a browser tab show. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCliProcessSpies, mockMaestroClientReply } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
	resolveSessionId: vi.fn(() => 'active-session'),
}));
vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((id: string) => `resolved-${id}`),
	readActiveAgentId: vi.fn((): string | null => 'active-session'),
}));

import { browserTunnel } from '../../../cli/commands/open-browser';
import { withMaestroClient } from '../../../cli/services/maestro-client';

const stubDesktop = (status: Record<string, unknown>) => {
	const sent: Record<string, unknown>[] = [];
	mockMaestroClientReply(withMaestroClient, (message, responseType) => {
		sent.push(message);
		return { type: responseType, success: true, status };
	});
	return sent;
};

describe('browser-tunnel command', () => {
	const spies = useCliProcessSpies({ exitBehavior: 'noop' });
	afterEach(() => {
		process.exitCode = undefined;
	});

	it('names the machine and succeeds while the tunnel is up', async () => {
		const sent = stubDesktop({
			route: 'remote',
			routeKey: 'remote:r1',
			machine: 'Box',
			state: 'up',
		});
		await browserTunnel({ agent: 'a', retry: true });
		expect(sent).toEqual([{ type: 'browser_tunnel', sessionId: 'resolved-a', retry: true }]);
		expect(spies.consoleSpy.mock.calls[0][0]).toBe('Browser tabs load through Box (connected)');
		expect(process.exitCode).toBeUndefined();
	});

	it('fails with the reason while it is down, so a script does not have to parse it', async () => {
		stubDesktop({
			route: 'remote',
			routeKey: 'remote:r1',
			machine: 'Box',
			state: 'down',
			error: 'ssh exited',
		});
		await browserTunnel({ json: true });
		expect(JSON.parse(String(spies.consoleSpy.mock.calls[0][0]))).toMatchObject({
			machine: 'Box',
			state: 'down',
			error: 'ssh exited',
		});
		expect(process.exitCode).toBe(1);
	});

	it('fails a --retry that is still connecting when the desktop stops waiting', async () => {
		const status = { route: 'remote', routeKey: 'remote:r1', machine: 'Box', state: 'connecting' };
		stubDesktop(status);
		await browserTunnel({});
		expect(process.exitCode).toBeUndefined();
		stubDesktop(status);
		await browserTunnel({ retry: true });
		expect(process.exitCode).toBe(1);
	});

	it('says a local agent loads from this computer', async () => {
		stubDesktop({ route: 'local' });
		await browserTunnel({});
		expect(spies.consoleSpy.mock.calls[0][0]).toBe('Browser tabs load from this computer');
	});
});
