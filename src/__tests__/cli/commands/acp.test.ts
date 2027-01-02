/**
 * `maestro-cli acp presets` and `acp check`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockMaestroClientWith, useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));
vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((ref: string) => `full-${ref}`),
	resolveSshRemoteId: vi.fn((ref: string) => `remote-${ref}`),
}));

import { acpCheck, acpPresets } from '../../../cli/commands/acp';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { ACP_CONNECTION_CHECK_MAX_MS } from '../../../shared/acp/connection-check';
import { ACP_PRESETS } from '../../../shared/acp/presets';

const spies = useCliProcessSpies({ exitBehavior: '__exit__' });
const sendCommand = vi.fn();
const lastJson = () => JSON.parse(String(spies.consoleSpy.mock.calls.at(-1)?.[0]));

const HANDSHAKE = {
	name: 'Goose',
	version: '1.2',
	protocolVersion: 1,
	authMethods: ['goose-login'],
};
const OK = {
	ok: true,
	handshake: HANDSHAKE,
	capabilities: {
		supported: ['supportsResume'],
		unsupported: ['supportsImageInput'],
		unknown: ['supportsCostTracking'],
	},
	modelCount: 3,
	modeCount: 2,
};

beforeEach(() => {
	sendCommand.mockReset().mockResolvedValue({ success: true, result: OK });
	mockMaestroClientWith(withMaestroClient, sendCommand);
});

it('lists every preset, as data', () => {
	acpPresets({ json: true });
	expect(lastJson()).toEqual({ success: true, presets: ACP_PRESETS });
});

describe('acp check', () => {
	it('tests a saved agent, and waits longer than the desktop does', async () => {
		await acpCheck('a1', { env: [], json: true });
		expect(sendCommand).toHaveBeenCalledWith(
			{ type: 'acp_connection_check', sessionId: 'full-a1' },
			'acp_connection_check_result',
			expect.any(Number)
		);
		expect(sendCommand.mock.calls[0][2]).toBeGreaterThan(ACP_CONNECTION_CHECK_MAX_MS);
		const { ok: _ok, ...result } = OK;
		expect(lastJson()).toEqual({ success: true, agentId: 'full-a1', ...result });
	});

	it('tests a command line, with the flags of create-agent', async () => {
		await acpCheck(undefined, {
			acpPreset: 'goose',
			customArgs: 'acp --debug',
			env: ['KEY=v'],
			sshRemote: 'box',
			json: true,
		});
		expect(sendCommand.mock.calls[0][0]).toEqual({
			type: 'acp_connection_check',
			launch: {
				acpPresetId: 'goose',
				customPath: 'goose',
				customArgs: 'acp --debug',
				customEnvVars: { KEY: 'v' },
				sshRemoteId: 'remote-box',
			},
		});
	});

	it('says what the agent can do in plain words', async () => {
		await acpCheck('a1', {});
		const text = spies.consoleSpy.mock.calls.flat().join('\n');
		expect(text).toContain('Connected to Goose 1.2 (ACP version 1)');
		expect(text).toContain('Supported: Reopen earlier conversations');
		expect(text).toContain('Not known before its first message: Report cost');
	});

	it('exits 1 with the reason and its type when the agent refuses', async () => {
		sendCommand.mockResolvedValue({
			success: true,
			result: {
				ok: false,
				error: { type: 'auth_expired', message: 'Sign in first.' },
				handshake: HANDSHAKE,
			},
		});
		await expect(acpCheck('a1', { json: true })).rejects.toThrow('__exit__');
		expect(lastJson()).toEqual({
			success: false,
			error: 'Sign in first.',
			code: 'AUTH_EXPIRED',
			agentId: 'full-a1',
			handshake: HANDSHAKE,
		});
	});

	it('reports a request the desktop did not accept', async () => {
		sendCommand.mockResolvedValue({ success: false, error: 'Agent not found: x' });
		await expect(acpCheck('x', { json: true })).rejects.toThrow('__exit__');
		expect(lastJson()).toEqual({ success: false, error: 'Agent not found: x' });
	});

	it.each([
		['nothing to test', undefined, {}],
		['a preset with no command', undefined, { acpPreset: 'none' }],
		['an agent and a command line', 'a1', { customPath: 'goose' }],
		['an unknown preset', undefined, { acpPreset: 'nope' }],
	])('refuses %s without asking the app', async (_label, agent, options) => {
		await expect(acpCheck(agent, { ...options, json: true })).rejects.toThrow('__exit__');
		expect(lastJson().success).toBe(false);
		expect(sendCommand).not.toHaveBeenCalled();
	});
});
