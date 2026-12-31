/**
 * A hosted agent's verify command from the CLI: it runs on the agent's host, and a stop reaches it.
 *
 * @file src/cli/services/goal-verify.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { ask, cancel, liftedPeerTarget } = vi.hoisted(() => ({
	ask: vi.fn(),
	cancel: vi.fn(),
	liftedPeerTarget: vi.fn(),
}));
vi.mock('../../../cli/services/storage', () => ({
	readAgentConfigValue: () => undefined,
	readSettings: () => ({}),
	readSshRemotes: () => [],
}));
vi.mock('../../../cli/services/peer-resolver', () => ({
	liftedPeerTarget,
	withPeerAgent: (_target: unknown, action: (resolved: unknown) => unknown) =>
		action({ agent: { id: 'on-host' }, client: { consults: { ask, cancel } } }),
}));

import { runSessionVerifyCommand } from '../../../cli/services/goal-verify';

const AGENT = {
	id: 'here',
	toolType: 'claude-code' as const,
	cwd: '/only/on/the/host',
	customEnvVars: { A: '1' },
};

describe('runSessionVerifyCommand for a hosted agent', () => {
	beforeEach(() => {
		ask.mockReset();
		cancel.mockReset();
		liftedPeerTarget.mockReturnValue({ peer: 'box', agent: 'on-host' });
	});

	it('runs the command on the host and reports how it ended there', async () => {
		ask.mockResolvedValue({
			ok: true,
			value: { answer: '', shell: { exitCode: 2, stdout: 'nope', stderr: '' } },
		});
		expect(await runSessionVerifyCommand(AGENT, 'npm test')).toMatchObject({
			status: 'failed',
			exitCode: 2,
			output: 'nope',
		});
		expect(ask).toHaveBeenCalledWith(
			expect.objectContaining({
				targetAgentId: 'on-host',
				question: 'npm test',
				agentRun: { permissionMode: 'full', shell: { env: { A: '1' } } },
			})
		);
	});

	it('is a failed check when the host refuses', async () => {
		ask.mockResolvedValue({ ok: false, error: { message: 'Update that host.' } });
		expect(await runSessionVerifyCommand(AGENT, 'npm test')).toMatchObject({
			status: 'spawn-error',
			error: 'Update that host.',
		});
	});

	it('stops the command on the host when it is cancelled', async () => {
		let settle: (value: unknown) => void = () => {};
		ask.mockImplementation(() => new Promise((resolve) => (settle = resolve)));
		cancel.mockImplementation(async () => settle({ ok: false, error: { message: 'stopped' } }));
		const stop = new AbortController();
		const running = runSessionVerifyCommand(AGENT, 'npm test', { signal: stop.signal });
		await vi.waitFor(() => expect(ask).toHaveBeenCalled(), { interval: 5 });
		stop.abort();
		expect(await running).toBeNull();
		expect(cancel).toHaveBeenCalledWith({ askerKey: ask.mock.calls[0][0].askerKey });
	});
});
