/**
 * The `acp_connection_check` WebSocket handler behind `maestro-cli acp check`. It must run the
 * service of the Test Connection button, with the settings the saved agent has.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const checkAcpConnection = vi.hoisted(() => vi.fn());
vi.mock('../../../../main/agents/acp-connection-check', () => ({ checkAcpConnection }));

const ACP = { id: 'a1', toolType: 'acp', customPath: 'goose', customArgs: 'acp', liftedTo: null };
vi.mock('../../../../main/stores/getters', () => ({
	getLiveSessions: () => [ACP, { id: 'c1', toolType: 'codex' }],
}));

import { handleAcpConnectionCheck } from '../../../../main/web-server/handlers/messageHandlers/acpConnectionCheck';

const client = { id: 'cli', connectedAt: 0, cli: true } as never;

async function ask(message: Record<string, unknown>) {
	const send = vi.fn();
	await handleAcpConnectionCheck({ send } as never, client, {
		type: 'acp_connection_check',
		requestId: 'r1',
		...message,
	});
	expect(send).toHaveBeenCalledTimes(1);
	return send.mock.calls[0][1] as Record<string, unknown>;
}

describe('handleAcpConnectionCheck', () => {
	beforeEach(() => {
		checkAcpConnection.mockReset().mockResolvedValue({ ok: true });
	});

	it('tests a saved agent with its whole record', async () => {
		expect(await ask({ sessionId: 'a1' })).toEqual({
			type: 'acp_connection_check_result',
			success: true,
			result: { ok: true },
			requestId: 'r1',
		});
		expect(checkAcpConnection).toHaveBeenCalledWith(ACP);
	});

	it('tests a command line that is not saved', async () => {
		await ask({
			launch: {
				customPath: 'goose',
				customArgs: 'acp',
				customEnvVars: { KEY: 'v' },
				acpPresetId: 'goose',
				sshRemoteId: 'box',
				other: 'dropped',
			},
		});
		expect(checkAcpConnection).toHaveBeenCalledWith({
			customPath: 'goose',
			customArgs: 'acp',
			customEnvVars: { KEY: 'v' },
			acpPresetId: 'goose',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'box' },
		});
	});

	it('passes on a failed test as an answer, not as an error', async () => {
		const result = { ok: false, error: { type: 'agent_not_installed', message: 'missing' } };
		checkAcpConnection.mockResolvedValue(result);
		expect(await ask({ sessionId: 'a1' })).toMatchObject({ success: true, result });
	});

	it.each([
		['an unknown agent', { sessionId: 'zz' }, 'Agent not found'],
		['another provider', { sessionId: 'c1' }, 'this is a codex agent'],
		['nothing to test', {}, 'required'],
		['an unknown preset', { launch: { acpPresetId: 'nope' } }, "Unknown ACP preset 'nope'"],
		['a value that is not text', { launch: { customEnvVars: { A: 1 } } }, 'text values'],
	])('refuses %s and starts nothing', async (_label, message, error) => {
		expect(await ask(message)).toMatchObject({
			success: false,
			error: expect.stringContaining(error),
			requestId: 'r1',
		});
		expect(checkAcpConnection).not.toHaveBeenCalled();
	});
});
