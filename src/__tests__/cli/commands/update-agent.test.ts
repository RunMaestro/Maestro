/**
 * @file update-agent.test.ts
 * @description Tests for the update-agent CLI command (group + cwd mutation).
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import {
	installCliProcessSpies,
	type CliProcessSpies,
	mockMaestroClientWith,
} from '../helpers/cliCommandHarness';
import path from 'path';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn(),
	resolveGroupId: vi.fn(),
	getSessionById: vi.fn(),
	// The saved sources `--model-source`, `--tier` and `--background-requests` are
	// checked against.
	// The harness tier defaults `--model auto` is judged against.
	resolveSshRemoteId: vi.fn((ref: string) => ref),
}));
vi.mock('../../../cli/services/local-model-settings', () => ({
	readHarnessTierDefaults: vi.fn(() => ({})),
	readLocalModelEndpoints: vi.fn(() => [
		{
			id: 'ep-ollama',
			name: 'Ollama',
			kind: 'ollama',
			baseUrl: 'http://127.0.0.1:11434',
			enabled: true,
		},
		{
			id: 'ep-cloud',
			name: 'OpenRouter',
			kind: 'openai-compatible',
			baseUrl: 'https://openrouter.ai/api/v1',
			enabled: true,
		},
	]),
}));

vi.mock('../../../cli/output/formatter', () => ({
	formatError: vi.fn((msg) => `Error: ${msg}`),
	formatSuccess: vi.fn((msg) => `Success: ${msg}`),
}));

import { updateAgent } from '../../../cli/commands/update-agent';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import {
	resolveAgentId,
	resolveGroupId,
	getSessionById,
	resolveSshRemoteId,
} from '../../../cli/services/storage';
import { readHarnessTierDefaults } from '../../../cli/services/local-model-settings';
import { formatError, formatSuccess } from '../../../cli/output/formatter';

describe('update-agent command', () => {
	let spies: CliProcessSpies;
	let consoleSpy: CliProcessSpies['consoleSpy'];
	let processExitSpy: CliProcessSpies['processExitSpy'];

	beforeEach(() => {
		vi.clearAllMocks();
		spies = installCliProcessSpies({ exitBehavior: 'noop' });
		({ consoleSpy, processExitSpy } = spies);
	});

	it('errors when no mutable field is provided', async () => {
		await updateAgent('agent-1', {});

		expect(formatError).toHaveBeenCalledWith(
			expect.stringContaining('Specify at least one field to update')
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('sends move_session_to_group when --group is provided', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(resolveGroupId).mockReturnValue('full-group-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'move_session_to_group_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { group: 'grp' });

		expect(resolveAgentId).toHaveBeenCalledWith('agent-1');
		expect(resolveGroupId).toHaveBeenCalledWith('grp');
		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'move_session_to_group',
				sessionId: 'full-session-id',
				groupId: 'full-group-id',
			}),
			'move_session_to_group_result'
		);
		expect(formatSuccess).toHaveBeenCalledWith('Updated agent full-session-id');
	});

	it('treats --group none as ungroup (null) without calling resolveGroupId', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'move_session_to_group_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { group: 'none' });

		expect(resolveGroupId).not.toHaveBeenCalled();
		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'move_session_to_group', groupId: null }),
			'move_session_to_group_result'
		);
	});

	it('sends update_session_cwd with absolute resolved path', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_cwd_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { cwd: 'some/path' });

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'update_session_cwd',
				sessionId: 'full-session-id',
				newCwd: path.resolve('some/path'),
			}),
			'update_session_cwd_result'
		);
	});

	it('keeps a POSIX --cwd as typed on Windows (issue #1940)', async () => {
		const originalPlatform = process.platform;
		Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
		try {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			const sendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'update_session_cwd_result', success: true });
			mockMaestroClientWith(withMaestroClient, sendCommand);

			await updateAgent('agent-1', { cwd: '/home/me/b' });

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({ type: 'update_session_cwd', newCwd: '/home/me/b' }),
				'update_session_cwd_result'
			);
		} finally {
			Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
		}
	});

	it('sends update_session_ssh enabling a remote with --ssh-remote and --ssh-cwd', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_ssh_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { sshRemote: 'remote-7', sshCwd: '/srv/app' });

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'update_session_ssh',
				sessionId: 'full-session-id',
				sshPatch: { enabled: true, remoteId: 'remote-7', workingDirOverride: '/srv/app' },
			}),
			'update_session_ssh_result'
		);
	});

	it('stores the resolved remote ID when --ssh-remote names the remote', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(resolveSshRemoteId).mockReturnValueOnce('remote-uuid-1');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_ssh_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { sshRemote: 'durable' });

		expect(resolveSshRemoteId).toHaveBeenCalledWith('durable');
		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'update_session_ssh',
				sshPatch: { enabled: true, remoteId: 'remote-uuid-1' },
			}),
			'update_session_ssh_result'
		);
	});

	it('refuses an unknown --ssh-remote with a non-zero exit and changes nothing', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(resolveSshRemoteId).mockImplementationOnce(() => {
			throw new Error('SSH remote not found: nope');
		});
		processExitSpy.mockImplementation(() => {
			throw new Error('exit');
		});
		const sendCommand = vi.fn();
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await expect(updateAgent('agent-1', { sshRemote: 'nope' })).rejects.toThrow('exit');

		expect(formatError).toHaveBeenCalledWith('SSH remote not found: nope');
		expect(processExitSpy).toHaveBeenCalledWith(1);
		expect(sendCommand).not.toHaveBeenCalled();
	});

	it('treats --ssh-remote none as reverting to local (enabled:false, remoteId:null)', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_ssh_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { sshRemote: 'none' });

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'update_session_ssh',
				sshPatch: { enabled: false, remoteId: null },
			}),
			'update_session_ssh_result'
		);
	});

	it('maps --sync-history-to-remote to a syncHistory-only patch', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_ssh_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { syncHistoryToRemote: 'true' });

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'update_session_ssh', sshPatch: { syncHistory: true } }),
			'update_session_ssh_result'
		);
	});

	it('sends update_session_config for editable settings (nudge, model, env)', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_config_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', {
			nudge: 'stay focused',
			model: 'opus',
			env: ['FOO=bar', 'BAZ=qux'],
		});

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'update_session_config',
				sessionId: 'full-session-id',
				configPatch: {
					nudgeMessage: 'stay focused',
					customModel: 'opus',
					customEnvVars: { FOO: 'bar', BAZ: 'qux' },
				},
			}),
			'update_session_config_result'
		);
	});

	it.each([
		[{ autoDrive: 'Say yes' }, { instructions: 'Say yes' }],
		[{ autoDriveModel: 'agent-model' }, { model: 'agent-model' }],
		[{ autoDrive: 'On' }, { enabled: true }],
		[{ autoDrive: 'off' }, { enabled: false }],
		[{ autoDrive: '' }, { instructions: null }],
		[{ autoDriveModel: 'default' }, { model: null }],
	])('sends only the Auto Drive half that %j touches', async (flags, autoDrive) => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_config_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', flags);

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'update_session_config', configPatch: { autoDrive } }),
			'update_session_config_result'
		);
	});

	it('maps an empty-string text field to a null clear in the config patch', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_config_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { nudge: '' });

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'update_session_config',
				configPatch: { nudgeMessage: null },
			}),
			'update_session_config_result'
		);
	});

	it('encodes --token-source tui as the enableMaestroP/maestroPMode pair', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_config_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { tokenSource: 'tui' });

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'update_session_config',
				configPatch: { enableMaestroP: true, maestroPMode: 'interactive' },
			}),
			'update_session_config_result'
		);
	});

	it('sends bookmarked in the config patch for --bookmark', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_config_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { bookmark: 'true' });

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'update_session_config', configPatch: { bookmarked: true } }),
			'update_session_config_result'
		);
	});

	it('sends bookmarked:false for --bookmark false rather than dropping the key', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_config_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { bookmark: 'no' });

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({ configPatch: { bookmarked: false } }),
			'update_session_config_result'
		);
	});

	it('stores the default of --browser-tunnel as unset, and off as false', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_config_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { browserTunnel: 'false' });
		await updateAgent('agent-1', { browserTunnel: 'true' });
		expect(sendCommand.mock.calls.map(([message]) => message.configPatch)).toEqual([
			{ remoteBrowserTunnel: false },
			{ remoteBrowserTunnel: null },
		]);
	});

	it('rejects a non-boolean --bookmark value before contacting the app', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi.fn();
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { bookmark: 'maybe' });

		expect(formatError).toHaveBeenCalledWith(expect.stringContaining('--bookmark expects'));
		expect(sendCommand).not.toHaveBeenCalled();
	});

	it('rejects an invalid --token-source value before contacting the app', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi.fn();
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { tokenSource: 'bogus' });

		expect(formatError).toHaveBeenCalledWith(expect.stringContaining('--token-source expects'));
		expect(processExitSpy).toHaveBeenCalledWith(1);
		expect(sendCommand).not.toHaveBeenCalled();
	});

	it('rejects --token-source on a non-Claude agent', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(getSessionById).mockReturnValue({
			id: 'full-session-id',
			toolType: 'codex',
		} as never);
		const sendCommand = vi.fn();
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { tokenSource: 'tui' });

		// The guard fires before any send (in production process.exit terminates;
		// the test's exit mock is a no-op, so we assert the guard itself fired).
		expect(formatError).toHaveBeenCalledWith(
			expect.stringContaining('only applies to Claude Code agents')
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	describe('--gateway-url', () => {
		function mockAgent(toolType: string) {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			vi.mocked(getSessionById).mockReturnValue({ id: 'full-session-id', toolType } as never);
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'update_session_config_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return sendCommand;
		}

		it('sends the normalized URL in the config patch', async () => {
			const sendCommand = mockAgent('claude-code');

			await updateAgent('agent-1', { gatewayUrl: ' http://127.0.0.1:8787/anthropic/ ' });

			expect(sendCommand).toHaveBeenCalledWith(
				{
					type: 'update_session_config',
					sessionId: 'full-session-id',
					configPatch: { gatewayUrl: 'http://127.0.0.1:8787/anthropic' },
				},
				'update_session_config_result'
			);
			expect(consoleSpy).toHaveBeenCalledWith('  Gateway URL: http://127.0.0.1:8787/anthropic');
		});

		it.each(['none', 'NONE', ''])('clears the gateway for %j', async (value) => {
			const sendCommand = mockAgent('claude-code');

			await updateAgent('agent-1', { gatewayUrl: value });

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({ configPatch: { gatewayUrl: null } }),
				'update_session_config_result'
			);
			expect(consoleSpy).toHaveBeenCalledWith('  Gateway URL: (cleared)');
		});

		it('refuses a provider that cannot use a gateway, with the reason', async () => {
			mockAgent('copilot-cli');

			await updateAgent('agent-1', { gatewayUrl: 'http://127.0.0.1:8787' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('reads a base URL only for a BYOK provider')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('refuses a value that is not a URL', async () => {
			mockAgent('codex');

			await updateAgent('agent-1', { gatewayUrl: 'nope' });

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('--gateway-url:'));
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('still clears a gateway left on a provider that cannot use one', async () => {
			const sendCommand = mockAgent('copilot-cli');

			await updateAgent('agent-1', { gatewayUrl: 'none' });

			expect(formatError).not.toHaveBeenCalled();
			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({ configPatch: { gatewayUrl: null } }),
				'update_session_config_result'
			);
		});
	});

	describe('--proxy-mode', () => {
		function mockAgent() {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			vi.mocked(getSessionById).mockReturnValue({
				id: 'full-session-id',
				toolType: 'claude-code',
			} as never);
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'update_session_config_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return sendCommand;
		}

		it.each([
			['off', 'off'],
			['passthrough', 'passthrough'],
			[' Compress ', 'compress'],
		])('sends %j as the mode for the app to apply', async (value, mode) => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { proxyMode: value });

			// The app chooses the gateway URL the mode implies; the CLI sends
			// only the mode.
			expect(sendCommand).toHaveBeenCalledWith(
				{
					type: 'update_session_config',
					sessionId: 'full-session-id',
					configPatch: { tokenProxyMode: mode },
				},
				'update_session_config_result'
			);
			expect(consoleSpy).toHaveBeenCalledWith(`  Token proxy mode: ${mode}`);
		});

		it('refuses a mode that is not one of the three, before it reaches the app', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { proxyMode: 'on' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('--proxy-mode expects off, passthrough, compress')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(sendCommand).not.toHaveBeenCalledWith(
				expect.objectContaining({ configPatch: expect.anything() }),
				'update_session_config_result'
			);
		});

		it('refuses to be combined with --gateway-url: the mode chooses the URL', async () => {
			mockAgent();

			await updateAgent('agent-1', { proxyMode: 'compress', gatewayUrl: 'http://127.0.0.1:1' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('Use --proxy-mode or --gateway-url, not both')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('--model-source', () => {
		const QWEN = { type: 'source', endpointId: 'ep-ollama', model: 'qwen3:latest' };

		function mockAgent(agent: Record<string, unknown> = {}) {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			vi.mocked(getSessionById).mockReturnValue({
				id: 'full-session-id',
				toolType: 'claude-code',
				...agent,
			} as never);
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'update_session_config_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return sendCommand;
		}

		const sentPatch = (sendCommand: ReturnType<typeof vi.fn>) =>
			sendCommand.mock.calls.find(([request]) => request.type === 'update_session_config')?.[0]
				.configPatch;

		/**
		 * Run a call that must be refused. The suite's `process.exit` stub returns,
		 * so a refused command would carry on and send its patch; here it stops
		 * the command, as the real exit does.
		 */
		async function refused(flags: Parameters<typeof updateAgent>[1]) {
			processExitSpy.mockImplementation(() => {
				throw new Error('process.exit');
			});
			await expect(updateAgent('agent-1', flags)).rejects.toThrow('process.exit');
		}

		it('sends the target the picker would store, at its default context', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { modelSource: 'ep-ollama:qwen3:latest' });

			expect(sendCommand).toHaveBeenCalledWith(
				{
					type: 'update_session_config',
					sessionId: 'full-session-id',
					configPatch: { runOn: { ...QWEN, contextTokens: 40_960 } },
				},
				'update_session_config_result'
			);
			expect(consoleSpy).toHaveBeenCalledWith(
				'  Model source: ep-ollama:qwen3:latest (context 40960 tokens)'
			);
		});

		it.each(['provider', 'PROVIDER'])('clears the target for %j', async (value) => {
			const sendCommand = mockAgent({ runOn: QWEN });

			await updateAgent('agent-1', { modelSource: value });

			// `null` on the wire: the app stores the absence of a target.
			expect(sentPatch(sendCommand)).toEqual({ runOn: null });
			expect(consoleSpy).toHaveBeenCalledWith('  Model source: provider');
		});

		it('stores the context it is given', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', {
				modelSource: 'ep-ollama:qwen3:latest',
				modelSourceContext: '131072',
			});

			expect(sentPatch(sendCommand)).toEqual({ runOn: { ...QWEN, contextTokens: 131_072 } });
		});

		it("changes only the context of the agent's current target, given the context alone", async () => {
			const sendCommand = mockAgent({ runOn: { ...QWEN, contextTokens: 131_072 } });

			await updateAgent('agent-1', { modelSourceContext: '65536' });

			expect(sentPatch(sendCommand)).toEqual({ runOn: { ...QWEN, contextTokens: 65_536 } });
		});

		it('rides in the same patch as another setting', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { modelSource: 'ep-ollama:qwen3:latest', nudge: 'be brief' });

			expect(sendCommand).toHaveBeenCalledTimes(2);
			expect(sendCommand).toHaveBeenNthCalledWith(
				1,
				{ type: 'local_models_endpoint_models', endpoint: 'ep-ollama' },
				'local_models_endpoint_models_result'
			);
			expect(sentPatch(sendCommand)).toEqual({
				nudgeMessage: 'be brief',
				runOn: { ...QWEN, contextTokens: 40_960 },
			});
		});

		it('uses a source-reported default after the edit passes validation', async () => {
			const sendCommand = mockAgent();
			sendCommand.mockImplementation(async (request) =>
				request.type === 'local_models_endpoint_models'
					? {
							success: true,
							result: { ok: true, models: [{ id: 'qwen3:latest', contextTokens: 131_072 }] },
						}
					: { success: true }
			);
			await updateAgent('agent-1', { modelSource: 'ep-ollama:qwen3:latest' });
			expect(sentPatch(sendCommand)).toEqual({ runOn: { ...QWEN, contextTokens: 131_072 } });
		});

		it('reports the target in JSON, the form show agent reads back', async () => {
			mockAgent();

			await updateAgent('agent-1', { modelSource: 'ep-ollama:qwen3:latest', json: true });

			expect(JSON.parse(consoleSpy.mock.calls[0][0])).toEqual({
				success: true,
				agentId: 'full-session-id',
				config: { runOn: { ...QWEN, contextTokens: 40_960 } },
			});
		});

		it.each([
			['a spelling that is not a target', {}, { modelSource: 'qwen3' }, '--model-source:'],
			[
				'a source id that names nothing',
				{},
				{ modelSource: 'ep-typo:qwen3' },
				'No source has the id',
			],
			[
				'a context under the agent minimum',
				{},
				{ modelSource: 'ep-ollama:qwen3', modelSourceContext: '8192' },
				'at least 40960 tokens',
			],
			[
				'a context alone for an agent on its provider',
				{},
				{ modelSourceContext: '65536' },
				'Pass --model-source',
			],
			[
				'a source for a provider with no recipe',
				{ toolType: 'gemini-cli' },
				{ modelSource: 'ep-ollama:qwen3' },
				'speaks only the Gemini API',
			],
		])('refuses %s before it reaches the app', async (_name, agent, flags, expected) => {
			const sendCommand = mockAgent(agent);

			await refused(flags);

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining(expected));
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(sendCommand).not.toHaveBeenCalled();
		});

		it('still clears a target left on a provider with no recipe', async () => {
			const sendCommand = mockAgent({ toolType: 'gemini-cli', runOn: QWEN });

			await updateAgent('agent-1', { modelSource: 'provider' });

			expect(sentPatch(sendCommand)).toEqual({ runOn: null });
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('counts as a field to update on its own', async () => {
			mockAgent();

			await updateAgent('agent-1', { modelSource: 'provider' });

			expect(formatError).not.toHaveBeenCalledWith(
				expect.stringContaining('Specify at least one field to update')
			);
		});

		it('cannot be combined with --provider, like any other settings edit', async () => {
			const sendCommand = mockAgent();

			await refused({ modelSource: 'provider', provider: 'codex', force: true });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('Provider migration must be a separate operation')
			);
			expect(sendCommand).not.toHaveBeenCalled();
		});

		describe('and the gateway', () => {
			it.each([
				['--gateway-url', { gatewayUrl: 'http://127.0.0.1:8787' }],
				['--proxy-mode', { proxyMode: 'compress' }],
			])('refuses %s for an agent on a source, with the reason', async (flag, flags) => {
				const sendCommand = mockAgent({ runOn: QWEN });

				await refused(flags);

				expect(formatError).toHaveBeenCalledWith(
					expect.stringContaining(
						`${flag}: Not applied while the model source is a Local Models source`
					)
				);
				expect(processExitSpy).toHaveBeenCalledWith(1);
				expect(sendCommand).not.toHaveBeenCalled();
			});

			it('refuses a gateway set in the same call as a source target', async () => {
				const sendCommand = mockAgent();

				await refused({
					modelSource: 'ep-ollama:qwen3:latest',
					gatewayUrl: 'http://127.0.0.1:8787',
				});

				expect(formatError).toHaveBeenCalledWith(
					expect.stringContaining('Not applied while the model source is a Local Models source')
				);
				expect(sendCommand).not.toHaveBeenCalled();
			});

			it.each([
				['clearing the gateway', { gatewayUrl: 'none' }, { gatewayUrl: null }],
				['switching the proxy off', { proxyMode: 'off' }, { tokenProxyMode: 'off' }],
			])('allows %s for an agent on a source', async (_name, flags, patch) => {
				const sendCommand = mockAgent({ runOn: QWEN });

				await updateAgent('agent-1', flags);

				expect(sentPatch(sendCommand)).toEqual(patch);
				expect(processExitSpy).not.toHaveBeenCalled();
			});

			it('allows a gateway in the call that moves the agent back to its provider', async () => {
				const sendCommand = mockAgent({ runOn: QWEN });

				await updateAgent('agent-1', {
					modelSource: 'provider',
					gatewayUrl: 'http://127.0.0.1:8787',
				});

				expect(sentPatch(sendCommand)).toEqual({
					gatewayUrl: 'http://127.0.0.1:8787',
					runOn: null,
				});
			});
		});
	});

	describe('--cyber-access-program (Codex Daybreak)', () => {
		const mockCodexAgent = (toolType = 'codex') =>
			vi.mocked(getSessionById).mockReturnValue({ id: 'full-session-id', toolType } as never);

		it('sends the program as a typed config field for a Codex agent', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			mockCodexAgent();
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'update_session_config_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);

			await updateAgent('agent-1', { cyberAccessProgram: 'daybreak-blue' });

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'update_session_config',
					configPatch: { cyberAccessProgram: 'daybreak_blue' },
				}),
				'update_session_config_result'
			);
		});

		it.each([
			['default', null],
			['off', 'standard'],
			['standard', 'standard'],
		])('maps %s to %s (default clears the field)', async (input, expected) => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			mockCodexAgent();
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'update_session_config_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);

			await updateAgent('agent-1', { cyberAccessProgram: input });

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({ configPatch: { cyberAccessProgram: expected } }),
				'update_session_config_result'
			);
		});

		it('rejects an unknown program before contacting the app', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			mockCodexAgent();
			const sendCommand = vi.fn();
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);

			await updateAgent('agent-1', { cyberAccessProgram: 'daybreak_green' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('--cyber-access-program expects')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(sendCommand).not.toHaveBeenCalled();
		});

		it('rejects a Daybreak program on a non-Codex agent', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			mockCodexAgent('claude-code');
			const sendCommand = vi.fn();
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);

			await updateAgent('agent-1', { cyberAccessProgram: 'daybreak_red' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('only applies to Codex agents')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('rejects standard on a non-Codex agent', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			mockCodexAgent('claude-code');
			const sendCommand = vi.fn();
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);

			await updateAgent('agent-1', { cyberAccessProgram: 'standard' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('only applies to Codex agents')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('allows default (clear) on a non-Codex agent', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			mockCodexAgent('claude-code');
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'update_session_config_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);

			await updateAgent('agent-1', { cyberAccessProgram: 'default' });

			expect(formatError).not.toHaveBeenCalledWith(
				expect.stringContaining('only applies to Codex agents')
			);
			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({ configPatch: { cyberAccessProgram: null } }),
				'update_session_config_result'
			);
		});
	});

	describe('--codex-transport', () => {
		const codexAgent = () =>
			vi
				.mocked(getSessionById)
				.mockReturnValue({ id: 'full-session-id', toolType: 'codex' } as never);

		const connect = (sendCommand: ReturnType<typeof vi.fn>) =>
			vi
				.mocked(withMaestroClient)
				.mockImplementation(async (action) => action({ sendCommand } as never));

		it('stores app-server on a Codex agent', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			codexAgent();
			const sendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'update_session_config_result', success: true });
			connect(sendCommand);

			await updateAgent('agent-1', { codexTransport: 'App-Server' });

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'update_session_config',
					configPatch: { codexTransport: 'app-server' },
				}),
				'update_session_config_result'
			);
			expect(consoleSpy).toHaveBeenCalledWith('  Codex transport: app-server');
		});

		it('stores an explicit exec rather than clearing it (unset now means app-server)', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			codexAgent();
			const sendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'update_session_config_result', success: true });
			connect(sendCommand);

			await updateAgent('agent-1', { codexTransport: 'exec' });

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({ configPatch: { codexTransport: 'exec' } }),
				'update_session_config_result'
			);
			expect(consoleSpy).toHaveBeenCalledWith('  Codex transport: exec');
		});

		it('rejects an invalid value before contacting the app', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			codexAgent();
			const sendCommand = vi.fn();
			connect(sendCommand);

			await updateAgent('agent-1', { codexTransport: 'websocket' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('--codex-transport expects exec or app-server')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(sendCommand).not.toHaveBeenCalled();
		});

		it('rejects the flag on a non-Codex agent', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			vi.mocked(getSessionById).mockReturnValue({
				id: 'full-session-id',
				toolType: 'claude-code',
			} as never);
			const sendCommand = vi.fn();
			connect(sendCommand);

			await updateAgent('agent-1', { codexTransport: 'app-server' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('only applies to Codex agents')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('--control-mode', () => {
		const agentOf = (toolType: string, sshEnabled = false, savedMode?: string) =>
			vi.mocked(getSessionById).mockReturnValue({
				id: 'full-session-id',
				toolType,
				...(savedMode ? { harnessControlMode: savedMode } : {}),
				...(sshEnabled
					? {
							sessionSshRemoteConfig: {
								enabled: true,
								remoteId: 'box',
								workingDirOverride: '/srv',
							},
						}
					: {}),
			} as never);

		const connect = () => {
			const sendCommand = vi.fn().mockResolvedValue({ success: true });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return sendCommand;
		};

		const lastJson = () => JSON.parse(String(consoleSpy.mock.calls.at(-1)?.[0]));

		it('sends native on a provider with native control, and prints it', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('hermes');
			const sendCommand = connect();

			await updateAgent('agent-1', { controlMode: 'Native' });

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'update_session_config',
					sessionId: 'full-session-id',
					configPatch: { harnessControlMode: 'native' },
				}),
				'update_session_config_result'
			);
			expect(consoleSpy).toHaveBeenCalledWith('  Control mode: native');
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('sends current as given; the app stores it as unset, as Edit Agent does', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('claude-code');
			const sendCommand = connect();

			await updateAgent('agent-1', { controlMode: 'current', json: true });

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({ configPatch: { harnessControlMode: 'current' } }),
				'update_session_config_result'
			);
			expect(lastJson()).toMatchObject({
				success: true,
				config: { harnessControlMode: 'current' },
			});
			expect(lastJson()).not.toHaveProperty('notices');
		});

		it('refuses an unknown value before contacting the app', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('hermes');
			const sendCommand = connect();

			await updateAgent('agent-1', { controlMode: 'sdk' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('--control-mode expects current or native, got "sdk"')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(sendCommand).not.toHaveBeenCalled();
		});

		it('refuses a provider without native control', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('codex');
			connect();

			await updateAgent('agent-1', { controlMode: 'native' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('--control-mode only applies to agents with native control')
			);
			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('"full-session-id" is a codex agent')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('saves native on an SSH agent, as Edit Agent does, and says turns there are refused', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('claude-code', true);
			connect();

			await updateAgent('agent-1', { controlMode: 'native', json: true });

			expect(lastJson()).toMatchObject({
				success: true,
				config: { harnessControlMode: 'native' },
				notices: [expect.stringContaining('Native control is local-only')],
			});
		});

		it('says nothing when the same command turns SSH off', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('claude-code', true);
			connect();

			await updateAgent('agent-1', { controlMode: 'native', sshRemote: 'none', json: true });

			expect(lastJson().success).toBe(true);
			expect(lastJson()).not.toHaveProperty('notices');
		});

		it('says it when the same command turns SSH on', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('claude-code');
			connect();

			await updateAgent('agent-1', { controlMode: 'native', sshRemote: 'box' });

			expect(consoleSpy).toHaveBeenCalledWith(
				expect.stringContaining('Native control is local-only')
			);
		});

		it('says it when SSH is turned on for an agent already saved as native', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('hermes', false, 'native');
			connect();

			await updateAgent('agent-1', { sshRemote: 'box', json: true });

			expect(lastJson()).toMatchObject({
				success: true,
				notices: [expect.stringContaining('Native control is local-only')],
			});
		});

		it('says nothing on an update that changes neither the mode nor SSH', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('hermes', true, 'native');
			connect();

			await updateAgent('agent-1', { model: 'nous/welcome', json: true });

			expect(lastJson().success).toBe(true);
			expect(lastJson()).not.toHaveProperty('notices');
		});

		it('says nothing when a native SSH agent is switched to current', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('hermes', true, 'native');
			connect();

			await updateAgent('agent-1', { controlMode: 'current', json: true });

			expect(lastJson().success).toBe(true);
			expect(lastJson()).not.toHaveProperty('notices');
		});

		it('ignores a stale native value on a provider without native control', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('codex', false, 'native');
			connect();

			await updateAgent('agent-1', { sshRemote: 'box', json: true });

			expect(lastJson().success).toBe(true);
			expect(lastJson()).not.toHaveProperty('notices');
		});
	});

	it('reports library refusal and sends no blanket destructive switch', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(getSessionById).mockReturnValue({
			id: 'full-session-id',
			toolType: 'claude-code',
		} as never);
		const sendCommand = vi.fn().mockResolvedValue({
			success: false,
			error: 'Native translation is unverified; explicit limitation acceptance required',
		});
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { provider: 'codex', convert: true });

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				configPatch: {
					toolType: 'codex',
					migrationAction: 'apply',
					acceptTranslationLimitations: false,
				},
			}),
			'provider_translation_result',
			120000
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('switches without converting when --convert is not passed', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(getSessionById).mockReturnValue({
			id: 'full-session-id',
			toolType: 'claude-code',
		} as never);
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'provider_translation_result', success: true, notices: [] });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { provider: 'codex', json: true });

		expect(sendCommand).toHaveBeenCalledWith(
			{
				type: 'provider_translation',
				sessionId: 'full-session-id',
				configPatch: { toolType: 'codex', migrationAction: 'switch' },
			},
			'provider_translation_result'
		);
		expect(consoleSpy).toHaveBeenCalledWith(
			JSON.stringify({
				success: true,
				agentId: 'full-session-id',
				provider: 'codex',
				converted: false,
				notices: [],
			})
		);
		expect(processExitSpy).not.toHaveBeenCalled();
	});

	it.each(['force', 'projectResources'] as const)(
		'uses the dedicated translation verb with %s',
		async (flag) => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			vi.mocked(getSessionById).mockReturnValue({
				id: 'full-session-id',
				toolType: 'claude-code',
			} as never);
			const sendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'provider_translation_result', success: true });
			mockMaestroClientWith(withMaestroClient, sendCommand);

			await updateAgent('agent-1', { provider: 'codex', [flag]: true });

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'provider_translation',
					sessionId: 'full-session-id',
					configPatch: {
						toolType: 'codex',
						migrationAction: 'apply',
						acceptTranslationLimitations: flag === 'force',
						...(flag === 'projectResources' && { projectResourcesIntoRepo: true }),
					},
				}),
				'provider_translation_result',
				120000
			);
		}
	);

	it('rejects a non-boolean --sync-history-to-remote value', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			return action({ sendCommand: vi.fn() } as never);
		});

		await updateAgent('agent-1', { syncHistoryToRemote: 'maybe' });

		expect(formatError).toHaveBeenCalledWith(
			'--sync-history-to-remote expects true or false, got "maybe"'
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('fans out to both messages when --group and --cwd are both provided', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(resolveGroupId).mockReturnValue('full-group-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValueOnce({ type: 'move_session_to_group_result', success: true })
			.mockResolvedValueOnce({ type: 'update_session_cwd_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { group: 'grp', cwd: '/tmp/foo' });

		expect(sendCommand).toHaveBeenCalledTimes(2);
		expect(sendCommand.mock.calls[0][0].type).toBe('move_session_to_group');
		expect(sendCommand.mock.calls[1][0].type).toBe('update_session_cwd');
	});

	it('surfaces the renderer error when cwd update is refused (agent running)', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'update_session_cwd_result',
				success: false,
				error: 'Agent process is running; stop it before changing cwd',
			});
			return action({ sendCommand } as never);
		});

		await updateAgent('agent-1', { cwd: '/tmp/foo' });

		expect(formatError).toHaveBeenCalledWith(
			'Agent process is running; stop it before changing cwd'
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('emits JSON on success when --json is set', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(resolveGroupId).mockReturnValue('full-group-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValueOnce({ type: 'move_session_to_group_result', success: true })
			.mockResolvedValueOnce({ type: 'update_session_cwd_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		// Relative, so the expectation holds on both CI legs: a POSIX absolute
		// path is kept as typed on Windows (#1940) and resolved elsewhere.
		await updateAgent('agent-1', { group: 'grp', cwd: 'foo', json: true });

		const parsed = spies.getJsonOutput();
		expect(parsed).toMatchObject({
			success: true,
			agentId: 'full-session-id',
			group: 'full-group-id',
			cwd: path.resolve('foo'),
		});
	});

	describe('--tier and --background-requests', () => {
		const LOCAL = { type: 'source', endpointId: 'ep-ollama', model: 'qwen3:latest' };

		function mockAgent(agent: Record<string, unknown> = {}) {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			vi.mocked(getSessionById).mockReturnValue({
				id: 'full-session-id',
				toolType: 'claude-code',
				...agent,
			} as never);
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'update_session_config_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return sendCommand;
		}

		const sentPatch = (sendCommand: ReturnType<typeof vi.fn>) =>
			sendCommand.mock.calls[0][0].configPatch;

		/** Run a call that must be refused before it reaches the app. */
		async function refused(flags: Parameters<typeof updateAgent>[1]) {
			processExitSpy.mockImplementation(() => {
				throw new Error('process.exit');
			});
			await expect(updateAgent('agent-1', flags)).rejects.toThrow('process.exit');
			expect(withMaestroClient).not.toHaveBeenCalled();
		}

		it('sends one entry per tier named: a patch, not the whole record', async () => {
			// The agent already holds a medium tier; the patch does not restate it.
			const sendCommand = mockAgent({ tierTargets: { medium: LOCAL } });

			await updateAgent('agent-1', {
				tier: ['low=ep-ollama:qwen3:latest', 'high=provider:opus'],
			});

			expect(sentPatch(sendCommand)).toEqual({
				tierTargets: { low: LOCAL, high: { type: 'provider-model', model: 'opus' } },
			});
			expect(consoleSpy).toHaveBeenCalledWith('  Tier low: ep-ollama:qwen3:latest');
			expect(consoleSpy).toHaveBeenCalledWith('  Tier high: provider:opus');
		});

		it('sends null for default: the tier follows its harness default again', async () => {
			const sendCommand = mockAgent({ tierTargets: { low: LOCAL } });

			await updateAgent('agent-1', { tier: ['low=default'] });

			expect(sentPatch(sendCommand)).toEqual({ tierTargets: { low: null } });
			expect(consoleSpy).toHaveBeenCalledWith('  Tier low: default');
		});

		it("reads provider as the provider on the agent's own model", async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { tier: ['medium=provider'] });

			expect(sentPatch(sendCommand)).toEqual({
				tierTargets: { medium: { type: 'provider-model' } },
			});
		});

		it.each([
			['a word that is not tier=target', ['low'], '<low|medium|high>=<target>'],
			['a tier that does not exist', ['turbo=provider:opus'], '<low|medium|high>=<target>'],
			['a target that is not one', ['low=opus'], 'low: A tier target is'],
			['a tier set twice', ['low=provider', 'low=default'], 'set more than once'],
			['a source that does not exist', ['low=ep-gone:m'], 'low: No source has the id "ep-gone"'],
		])('refuses %s before it reaches the app', async (_what, tier, message) => {
			mockAgent();

			await refused({ tier });

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining(message));
		});

		it('refuses a source tier on a harness with no model source recipe', async () => {
			mockAgent({ toolType: 'factory-droid' });

			await refused({ tier: ['high=ep-ollama:qwen3:latest'] });

			expect(formatError).toHaveBeenCalledWith(expect.stringMatching(/^--tier high: /));
		});

		it('sends the background requests target with no context size', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { backgroundRequests: 'ep-ollama:qwen3:4b' });

			expect(sentPatch(sendCommand)).toEqual({
				backgroundRequests: {
					target: { type: 'source', endpointId: 'ep-ollama', model: 'qwen3:4b' },
				},
			});
			expect(consoleSpy).toHaveBeenCalledWith('  Background requests: ep-ollama:qwen3:4b');
		});

		it.each(['none', 'NONE'])('turns background requests off for %j', async (value) => {
			// Off is sent for any provider: it is how a stale target is removed.
			const sendCommand = mockAgent({ toolType: 'codex' });

			await updateAgent('agent-1', { backgroundRequests: value });

			expect(sentPatch(sendCommand)).toEqual({ backgroundRequests: null });
			expect(consoleSpy).toHaveBeenCalledWith('  Background requests: none');
		});

		it('refuses a background target on a provider the proxy cannot route for', async () => {
			mockAgent({ toolType: 'codex' });

			await refused({ backgroundRequests: 'ep-ollama:qwen3:4b' });

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('Claude Code agents only'));
		});

		it('refuses a source not known to serve the Anthropic Messages route', async () => {
			mockAgent();

			await refused({ backgroundRequests: 'ep-cloud:some/model' });

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('/v1/messages'));
		});

		it('refuses a word that is neither none nor a source and a model', async () => {
			mockAgent();

			await refused({ backgroundRequests: 'qwen' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('"none" or <source id>:<model>')
			);
		});

		it.each([
			['--proxy-mode off', { proxyMode: 'off' }],
			['--gateway-url', { gatewayUrl: 'http://127.0.0.1:8787' }],
		])('refuses a background target beside %s: it needs the proxy', async (_what, rest) => {
			mockAgent();

			await refused({ backgroundRequests: 'ep-ollama:qwen3:4b', ...rest });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('routed by the token proxy')
			);
		});

		it('turns the proxy on and names the target in one call', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', {
				proxyMode: 'passthrough',
				backgroundRequests: 'ep-ollama:qwen3:4b',
			});

			expect(sentPatch(sendCommand)).toMatchObject({
				tokenProxyMode: 'passthrough',
				backgroundRequests: {
					target: { type: 'source', endpointId: 'ep-ollama', model: 'qwen3:4b' },
				},
			});
		});
	});

	// `--model auto`: the Auto choice of the model picker. Stored as the word,
	// and only for an agent Auto can act on.
	describe('--model auto', () => {
		function mockAgent(agent: Record<string, unknown> = {}) {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			vi.mocked(getSessionById).mockReturnValue({
				id: 'full-session-id',
				toolType: 'claude-code',
				...agent,
			} as never);
			vi.mocked(readHarnessTierDefaults).mockReturnValue({});
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'update_session_config_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return sendCommand;
		}

		const sentPatch = (sendCommand: ReturnType<typeof vi.fn>) =>
			sendCommand.mock.calls[0][0].configPatch;

		/** Run a call that must be refused before it reaches the app. */
		async function refused(flags: Parameters<typeof updateAgent>[1]) {
			processExitSpy.mockImplementation(() => {
				throw new Error('process.exit');
			});
			await expect(updateAgent('agent-1', flags)).rejects.toThrow('process.exit');
			expect(withMaestroClient).not.toHaveBeenCalled();
		}

		it.each(['auto', 'Auto', 'AUTO'])('stores %s as the word auto', async (model) => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { model });

			expect(sentPatch(sendCommand)).toEqual({ customModel: 'auto' });
		});

		it('leaves a named model as it was typed', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { model: 'Opus' });

			expect(sentPatch(sendCommand)).toEqual({ customModel: 'Opus' });
			expect(readHarnessTierDefaults).not.toHaveBeenCalled();
		});

		it('refuses it by name for an agent Auto cannot act on', async () => {
			mockAgent({ toolType: 'opencode' });

			await refused({ model: 'auto' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringMatching(/^--model auto: Auto would change nothing for this agent/)
			);
		});

		it('refuses it as JSON with --json', async () => {
			mockAgent({ toolType: 'opencode' });

			await refused({ model: 'auto', json: true });

			expect(JSON.parse(consoleSpy.mock.calls[0][0])).toEqual({
				success: false,
				error: expect.stringMatching(/^--model auto: /),
			});
		});

		it('allows it for that provider when the same call maps a tier', async () => {
			const sendCommand = mockAgent({ toolType: 'opencode' });

			await updateAgent('agent-1', { model: 'Auto', tier: ['medium=provider:some-model'] });

			expect(sentPatch(sendCommand)).toEqual({
				customModel: 'auto',
				tierTargets: { medium: { type: 'provider-model', model: 'some-model' } },
			});
		});

		it('allows it for that provider when the agent already holds a mapped tier', async () => {
			const sendCommand = mockAgent({
				toolType: 'opencode',
				tierTargets: { high: { type: 'provider-model', model: 'some-model' } },
			});

			await updateAgent('agent-1', { model: 'auto' });

			expect(sentPatch(sendCommand)).toEqual({ customModel: 'auto' });
		});

		it('allows it for that provider when a harness default maps a tier', async () => {
			const sendCommand = mockAgent({ toolType: 'opencode' });
			vi.mocked(readHarnessTierDefaults).mockReturnValue({
				opencode: { low: { type: 'provider-model', model: 'some-model' } },
			});

			await updateAgent('agent-1', { model: 'auto' });

			expect(sentPatch(sendCommand)).toEqual({ customModel: 'auto' });
		});

		it('refuses it when the same call takes away the only mapped tier', async () => {
			mockAgent({
				toolType: 'opencode',
				tierTargets: { high: { type: 'provider-model', model: 'some-model' } },
			});

			await refused({ model: 'auto', tier: ['high=default'] });

			expect(formatError).toHaveBeenCalledWith(expect.stringMatching(/^--model auto: /));
		});
	});

	describe('--system-one', () => {
		function mockAgent() {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			vi.mocked(getSessionById).mockReturnValue({
				id: 'full-session-id',
				toolType: 'claude-code',
			} as never);
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'update_session_config_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return sendCommand;
		}

		it.each(['off', 'OFF', ' off '])('stores the opt-out for %j', async (value) => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { systemOne: value });

			expect(sendCommand).toHaveBeenCalledWith(
				{
					type: 'update_session_config',
					sessionId: 'full-session-id',
					configPatch: { systemOneOptOut: true },
				},
				'update_session_config_result'
			);
			expect(consoleSpy).toHaveBeenCalledWith(
				expect.stringMatching(/^ {2}System One: off\. This agent cannot ask System One/)
			);
		});

		it('clears the opt-out for on, which is the agent following the switch for all agents', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { systemOne: 'on' });

			// On is the absence of the field: null on the wire, never `false`.
			expect(sendCommand.mock.calls[0][0].configPatch).toEqual({ systemOneOptOut: null });
			expect(consoleSpy).toHaveBeenCalledWith(
				expect.stringMatching(
					/^ {2}System One: on\. This agent follows "Let agents use System One"/
				)
			);
			expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('(cleared)'));
		});

		it('rides in one patch with the other settings', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { systemOne: 'off', nudge: 'be brief', json: true });

			expect(sendCommand.mock.calls[0][0].configPatch).toEqual({
				systemOneOptOut: true,
				nudgeMessage: 'be brief',
			});
			expect(JSON.parse(consoleSpy.mock.calls[0][0])).toMatchObject({
				success: true,
				config: { systemOneOptOut: true },
			});
		});

		it.each(['yes', 'true', ''])('refuses %j before it reaches the app', async (value) => {
			mockAgent();
			processExitSpy.mockImplementation(() => {
				throw new Error('process.exit');
			});

			await expect(updateAgent('agent-1', { systemOne: value })).rejects.toThrow('process.exit');

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('--system-one expects on or off')
			);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('--proxy-retrieval', () => {
		function mockAgent() {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			vi.mocked(getSessionById).mockReturnValue({
				id: 'full-session-id',
				toolType: 'claude-code',
				gatewayUrl: 'http://127.0.0.1:48123/anthropic',
				tokenProxyMode: 'compress-early',
			} as never);
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'update_session_config_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return sendCommand;
		}

		it.each(['on', 'ON', ' on '])('turns it on for %j', async (value) => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { proxyRetrieval: value });

			expect(sendCommand).toHaveBeenCalledWith(
				{
					type: 'update_session_config',
					sessionId: 'full-session-id',
					configPatch: { tokenProxyRetrieval: true },
				},
				'update_session_config_result'
			);
			expect(consoleSpy).toHaveBeenCalledWith(
				expect.stringMatching(/^ {2}Retrieval: on\. The model can ask for the original lines/)
			);
		});

		it('turns it off with false on the wire: a cleared field is on', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { proxyRetrieval: 'off' });

			expect(sendCommand.mock.calls[0][0].configPatch).toEqual({ tokenProxyRetrieval: false });
			expect(consoleSpy).toHaveBeenCalledWith(
				expect.stringMatching(/^ {2}Retrieval: off\. The model cannot ask for an original/)
			);
			expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('(cleared)'));
		});

		it('rides in one patch with the proxy mode that makes it count', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', {
				proxyRetrieval: 'on',
				proxyMode: 'compress-early',
				json: true,
			});

			expect(sendCommand.mock.calls[0][0].configPatch).toEqual({
				tokenProxyMode: 'compress-early',
				tokenProxyRetrieval: true,
			});
			expect(JSON.parse(consoleSpy.mock.calls[0][0])).toMatchObject({
				success: true,
				config: { tokenProxyRetrieval: true },
			});
		});

		it.each([
			['--proxy-mode off', { proxyMode: 'off' }],
			['--gateway-url', { gatewayUrl: 'http://127.0.0.1:8787' }],
		])('refuses on beside %s before it reaches the app', async (_what, rest) => {
			mockAgent();
			processExitSpy.mockImplementation(() => {
				throw new Error('process.exit');
			});

			await expect(updateAgent('agent-1', { proxyRetrieval: 'on', ...rest })).rejects.toThrow(
				'process.exit'
			);

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('--proxy-retrieval: Retrieval works only while')
			);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it.each(['yes', 'true', ''])('refuses %j before it reaches the app', async (value) => {
			mockAgent();
			processExitSpy.mockImplementation(() => {
				throw new Error('process.exit');
			});

			await expect(updateAgent('agent-1', { proxyRetrieval: value })).rejects.toThrow(
				'process.exit'
			);

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('--proxy-retrieval expects on or off')
			);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('peer flags', () => {
		// Names resolve to ids the way the real helper would: `self` is the agent
		// being edited, the rest are other agents.
		const IDS: Record<string, string> = {
			self: 'self-id',
			alpha: 'alpha-id',
			bravo: 'bravo-id',
			'agent-1': 'self-id',
		};

		function mockAgent(peerAgents?: unknown) {
			vi.mocked(resolveAgentId).mockImplementation((ref: string) => {
				const id = IDS[ref];
				if (!id) throw new Error(`Agent not found: ${ref}`);
				return id;
			});
			vi.mocked(getSessionById).mockReturnValue({
				id: 'self-id',
				toolType: 'claude-code',
				peerAgents,
			} as never);
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'update_session_config_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return sendCommand;
		}

		async function refused(options: Record<string, unknown>) {
			processExitSpy.mockImplementation(() => {
				throw new Error('process.exit');
			});
			await expect(updateAgent('agent-1', options)).rejects.toThrow('process.exit');
			expect(withMaestroClient).not.toHaveBeenCalled();
		}

		it('sends one row per --peer, resolved to an id, as a patch', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { peer: ['alpha:r', 'bravo:rw'] });

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'update_session_config',
					sessionId: 'self-id',
					configPatch: {
						peerAgentEdits: {
							upsert: [
								{ sessionId: 'alpha-id', read: true, write: false },
								{ sessionId: 'bravo-id', read: true, write: true },
							],
						},
					},
				}),
				'update_session_config_result'
			);
			expect(consoleSpy).toHaveBeenCalledWith('  Peer alpha-id: Consult only');
			expect(consoleSpy).toHaveBeenCalledWith('  Peer bravo-id: Consult + Delegate');
		});

		it('writes none as a row with neither bit, the exclusion', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { peer: ['alpha:none'] });

			expect(sendCommand.mock.calls[0][0].configPatch.peerAgentEdits.upsert).toEqual([
				{ sessionId: 'alpha-id', read: false, write: false },
			]);
			expect(consoleSpy).toHaveBeenCalledWith('  Peer alpha-id: No access');
		});

		it("sets and clears the agent's advertised specialty through the config patch", async () => {
			const sendCommand = mockAgent();
			await updateAgent('agent-1', { peerDescription: 'Builds labs' });
			expect(sendCommand.mock.calls[0][0].configPatch).toEqual({ peerDescription: 'Builds labs' });
			await updateAgent('agent-1', { peerDescription: '' });
			expect(sendCommand.mock.calls[1][0].configPatch).toEqual({ peerDescription: null });
		});

		it('reads the access word after the last colon, so a name may hold one', async () => {
			IDS['ops: east'] = 'east-id';
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { peer: ['ops: east:w'] });

			expect(sendCommand.mock.calls[0][0].configPatch.peerAgentEdits.upsert).toEqual([
				{ sessionId: 'east-id', read: false, write: true },
			]);
			delete IDS['ops: east'];
		});

		it('sets a note on a row the call adds, keeping colons in the text', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', {
				peer: ['alpha:r'],
				peerNote: ['alpha:infra: ask first'],
			});

			expect(sendCommand.mock.calls[0][0].configPatch.peerAgentEdits).toEqual({
				upsert: [{ sessionId: 'alpha-id', read: true, write: false }],
				notes: [{ sessionId: 'alpha-id', description: 'infra: ask first' }],
			});
		});

		it('sets a note on a row the agent already has', async () => {
			const sendCommand = mockAgent([{ sessionId: 'alpha-id', read: true, write: false }]);

			await updateAgent('agent-1', { peerNote: ['alpha:docs'] });

			expect(sendCommand.mock.calls[0][0].configPatch.peerAgentEdits.notes).toEqual([
				{ sessionId: 'alpha-id', description: 'docs' },
			]);
		});

		it('refuses a note on a peer with no row before it reaches the app', async () => {
			mockAgent();

			await refused({ peerNote: ['alpha:docs'] });

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('no peer row'));
		});

		it('removes a row', async () => {
			const sendCommand = mockAgent([{ sessionId: 'alpha-id', read: true, write: true }]);

			await updateAgent('agent-1', { removePeer: ['alpha'] });

			expect(sendCommand.mock.calls[0][0].configPatch).toEqual({
				peerAgentEdits: { remove: ['alpha-id'] },
			});
			expect(consoleSpy).toHaveBeenCalledWith('  Peer alpha-id: removed');
		});

		it('sets and clears the two derived grants', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { groupPeers: 'rw', worktreePeers: 'off' });

			expect(sendCommand.mock.calls[0][0].configPatch).toEqual({
				groupPeerAccess: { read: true, write: true },
				worktreePeerAccess: null,
			});
			expect(consoleSpy).toHaveBeenCalledWith('  Peers in my group: Consult + Delegate');
			expect(consoleSpy).toHaveBeenCalledWith('  Worktree family peers: off');
		});

		it('rides in one patch with other settings and reports JSON', async () => {
			const sendCommand = mockAgent();

			await updateAgent('agent-1', { peer: ['alpha:r'], nudge: 'be brief', json: true });

			expect(sendCommand).toHaveBeenCalledTimes(1);
			expect(sendCommand.mock.calls[0][0].configPatch).toEqual({
				nudgeMessage: 'be brief',
				peerAgentEdits: { upsert: [{ sessionId: 'alpha-id', read: true, write: false }] },
			});
			expect(JSON.parse(consoleSpy.mock.calls[0][0])).toMatchObject({
				success: true,
				agentId: 'self-id',
				config: { peerAgentEdits: { upsert: [{ sessionId: 'alpha-id' }] } },
			});
		});

		it.each([
			['a row with no access word', { peer: ['alpha'] }, '--peer expects'],
			['an unknown access word', { peer: ['alpha:read'] }, '--peer expects'],
			['a note with no text', { peerNote: ['alpha'] }, '--peer-note expects'],
			['none as a grant', { groupPeers: 'none' }, '--group-peers expects'],
			['a bad worktree grant', { worktreePeers: 'yes' }, '--worktree-peers expects'],
			['the same peer twice', { peer: ['alpha:r', 'alpha:w'] }, 'named more than once'],
			['the agent as its own peer', { peer: ['self:r'] }, 'its own peer'],
			['an agent that does not resolve', { peer: ['ghost:r'] }, 'Agent not found'],
			[
				'a peer both given access and removed',
				{ peer: ['alpha:r'], removePeer: ['alpha'] },
				'both given access and removed',
			],
		])('refuses %s', async (_label, options, message) => {
			mockAgent();

			await refused(options);

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining(message));
		});

		it('cannot be combined with --provider', async () => {
			mockAgent();

			await refused({ peer: ['alpha:r'], provider: 'codex', force: true });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('Provider migration must be a separate operation')
			);
		});
	});

	it('errors when agent ID cannot be resolved', async () => {
		vi.mocked(resolveAgentId).mockImplementation(() => {
			throw new Error('Agent not found: xyz');
		});

		await updateAgent('xyz', { group: 'grp' });

		expect(formatError).toHaveBeenCalledWith('Agent not found: xyz');
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('errors when --json is set and command fails', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(withMaestroClient).mockRejectedValue(new Error('Connection lost'));

		await updateAgent('agent-1', { cwd: '/tmp/foo', json: true });

		const parsed = spies.getJsonOutput();
		expect(parsed).toMatchObject({ success: false, error: 'Connection lost' });
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});
	// A deferred plan never reads a transcript mid-turn: "0 records carried" read as "carries nothing".
	it('says a deferred plan reads its transcript once the turn finishes, never zero records', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(getSessionById).mockReturnValue({
			id: 'full-session-id',
			toolType: 'claude-code',
		} as never);
		const sendCommand = vi.fn().mockResolvedValue({
			success: true,
			plan: {
				source: { provider: 'codex' },
				destination: { provider: 'claude-code' },
				status: 'deferred',
				verification: 'unverified',
				tabs: [{ tabId: 'busy-tab', records: 0 }],
				counts: { records: 0, artifacts: 3 },
				limitations: [],
			},
		});
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({ sendCommand } as never)
		);
		await updateAgent('agent-1', { provider: 'claude-code', dryRun: true });
		const lines = consoleSpy.mock.calls.map(([line]) => line);
		expect(lines).toContain(
			'  1 conversations; records read once the source turn finishes; 3 artifacts'
		);
		expect(lines).toContain('  busy-tab: transcript read once its turn finishes');
		expect(lines.join('\n')).not.toContain('0 records');
	});
	it.each([false, true])(
		'prints carried/archive counts and separates Notes from warnings=%s',
		async (withWarning) => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			vi.mocked(getSessionById).mockReturnValue({
				id: 'full-session-id',
				toolType: 'claude-code',
			} as never);
			const sendCommand = vi.fn().mockResolvedValue({
				success: true,
				plan: {
					source: { provider: 'claude-code' },
					destination: { provider: 'codex' },
					status: 'ready',
					verification: 'unverified',
					tabs: [
						{ tabId: 'compacted', records: 4492, activeRecords: 312, archivedRecords: 4180 },
						{ tabId: 'legacy', records: 12 },
					],
					deferredTabs: [{ id: 'closed-tab', agentSessionId: 'closed-native' }],
					counts: { records: 4504, artifacts: 0 },
					limitations: [
						{
							code: 'native-cwd-drift',
							severity: 'info',
							message: 'Original directories stay archived',
						},
						...(withWarning
							? [{ code: 'unverified-native-resume', severity: 'warning', message: 'Unverified' }]
							: []),
					],
				},
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			await updateAgent('agent-1', {
				provider: 'codex',
				dryRun: true,
				acceptTranslationLimitations: withWarning,
			});
			const lines = consoleSpy.mock.calls.map(([line]) => line);
			expect(lines).toContain(
				'  compacted: 312 records carried, 4,180 archived before the last compaction'
			);
			expect(lines).toContain('  legacy: 12 records carried');
			expect(lines).toContain('  Translated now: 2');
			expect(lines).toContain('  Translated on next use: 1');
			expect(lines).toContain('  closed-tab');
			expect(lines).toContain('Notes:');
			expect(lines[lines.indexOf('Notes:') + 1]).toBe(
				'  native-cwd-drift: Original directories stay archived'
			);
			if (withWarning)
				expect(lines.indexOf('  [warning] unverified-native-resume: Unverified')).toBeLessThan(
					lines.indexOf('Notes:')
				);
			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({
					configPatch: expect.objectContaining({
						migrationAction: 'plan',
						acceptTranslationLimitations: withWarning,
					}),
				}),
				'provider_translation_result',
				120000
			);
			expect(processExitSpy).not.toHaveBeenCalled();
		}
	);

	it('uses the same provider route for dry-run and status without forcing acceptance', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(getSessionById).mockReturnValue({
			id: 'full-session-id',
			toolType: 'claude-code',
		} as never);
		const sendCommand = vi.fn().mockResolvedValue({ success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);
		await updateAgent('agent-1', { provider: 'codex', dryRun: true });
		expect(sendCommand).toHaveBeenLastCalledWith(
			expect.objectContaining({
				configPatch: {
					toolType: 'codex',
					migrationAction: 'plan',
					acceptTranslationLimitations: false,
				},
			}),
			'provider_translation_result',
			120000
		);
		await updateAgent('agent-1', { migration: 'status' });
		expect(sendCommand).toHaveBeenLastCalledWith(
			expect.objectContaining({
				configPatch: { migrationAction: 'status', acceptTranslationLimitations: false },
			}),
			'provider_translation_result',
			120000
		);
	});
	it.each(['recover', 'rollback'] as const)(
		'waits for a %s migration report before closing the CLI connection',
		async (migration) => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			const sendCommand = vi.fn().mockResolvedValue({ success: true });
			mockMaestroClientWith(withMaestroClient, sendCommand);
			await updateAgent('agent-1', { migration });
			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({
					configPatch: { migrationAction: migration, acceptTranslationLimitations: false },
				}),
				'provider_translation_result',
				120000
			);
		}
	);
	it('carries project resource opt-in and a reviewed operation ID through the dedicated translation request', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi.fn().mockResolvedValue({ success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);
		await updateAgent('agent-1', {
			provider: 'codex',
			migrationPlan: ' reviewed-plan ',
			projectResources: true,
			acceptTranslationLimitations: true,
		});
		expect(sendCommand).toHaveBeenCalledWith(
			{
				type: 'provider_translation',
				sessionId: 'full-session-id',
				configPatch: {
					toolType: 'codex',
					migrationAction: 'apply',
					migrationPlanId: 'reviewed-plan',
					projectResourcesIntoRepo: true,
					acceptTranslationLimitations: true,
				},
			},
			'provider_translation_result',
			120000
		);
	});
	it('refuses an older desktop without falling back to a destructive settings patch', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'error', message: 'Provider translation is unavailable' });
		mockMaestroClientWith(withMaestroClient, sendCommand);
		await updateAgent('agent-1', { provider: 'codex', dryRun: true, json: true });
		expect(sendCommand).toHaveBeenCalledTimes(1);
		expect(sendCommand.mock.calls[0][0].type).toBe('provider_translation');
		expect(processExitSpy).toHaveBeenCalledWith(1);
		expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('no legacy provider switch'));
	});
});

// The Edit Agent settings `update-agent` did not reach: Agent Resilience, the
// Codex auto reset, Additional Directories, parking an environment variable,
// and mirroring History into the project directory.
describe('update-agent command: the rest of the Edit Agent dialog', () => {
	let processExitSpy: MockInstance;

	function mockSend() {
		const sendCommand = vi.fn().mockResolvedValue({ success: true });
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({ sendCommand } as never)
		);
		return sendCommand;
	}

	const configPatch = (sendCommand: ReturnType<typeof vi.fn>) =>
		sendCommand.mock.calls.find(([payload]) => payload.type === 'update_session_config')?.[0]
			.configPatch;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
	});

	it('sends the resilience switches as booleans, and "default" as a clear', async () => {
		const sendCommand = mockSend();

		await updateAgent('agent-1', {
			retryOnAvailability: 'false',
			retryOnTokenExhaustion: 'default',
			codexAutoReset: 'on',
			codexKeepAlive: 'off',
		});

		// The two retries are on by default, so dropping the choice (null) is not
		// the same as switching it off (false).
		expect(configPatch(sendCommand)).toEqual({
			retryOnAvailabilityErrors: false,
			retryOnTokenExhaustion: null,
			codexAutoResetOnExhaustion: true,
			codexKeepAlive: false,
		});
	});

	it('replaces the additional directories with the ones given', async () => {
		const sendCommand = mockSend();

		await updateAgent('agent-1', { additionalDir: ['/srv/docs', '/srv/out:rw'] });

		expect(configPatch(sendCommand)).toEqual({
			additionalDirectories: [
				{ path: '/srv/docs', read: true, write: false },
				{ path: '/srv/out', read: true, write: true },
			],
		});
	});

	it('clears the additional directories', async () => {
		const sendCommand = mockSend();
		await updateAgent('agent-1', { clearAdditionalDirs: true });
		expect(configPatch(sendCommand)).toEqual({ additionalDirectories: null });
	});

	it('sends the variables to park and to switch back on by name', async () => {
		const sendCommand = mockSend();

		await updateAgent('agent-1', { envPark: ['DEBUG'], envUnpark: ['OLD_FLAG'] });

		expect(configPatch(sendCommand)).toEqual({
			envParkEdits: { park: ['DEBUG'], unpark: ['OLD_FLAG'] },
		});
	});

	it('refuses to park beside a flag that replaces the variables being parked', async () => {
		const sendCommand = mockSend();

		await updateAgent('agent-1', { envPark: ['DEBUG'], env: ['FOO=bar'] });

		expect(formatError).toHaveBeenCalledWith(
			expect.stringContaining('cannot be combined with --env or --clear-env')
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
		expect(configPatch(sendCommand)).toBeUndefined();
	});

	it('refuses a malformed switch, directory, or both directory flags at once', async () => {
		mockSend();

		await updateAgent('agent-1', { retryOnAvailability: 'sometimes' });
		expect(formatError).toHaveBeenCalledWith(
			expect.stringContaining('--retry-on-availability expects true or false')
		);

		await updateAgent('agent-1', { additionalDir: ['/srv/docs:none'] });
		expect(formatError).toHaveBeenCalledWith(expect.stringContaining('needs r, w or rw'));

		await updateAgent('agent-1', { additionalDir: ['/srv/docs'], clearAdditionalDirs: true });
		expect(formatError).toHaveBeenCalledWith(
			expect.stringContaining('--additional-dir or --clear-additional-dirs, not both')
		);
	});

	it('sends the history mirror switch in the SSH block, where the record keeps it', async () => {
		const sendCommand = mockSend();

		await updateAgent('agent-1', { shareHistoryToProjectDir: 'true' });

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'update_session_ssh',
				sessionId: 'full-session-id',
				sshPatch: { shareHistoryToProjectDir: true },
			}),
			'update_session_ssh_result'
		);
	});
});

// Grok carry-over at the CLI boundary: the CLI prints the desktop's one plan
// and never stores a provider by itself. Deterministic tests, not native qualification.
describe('update-agent Grok carry-over', () => {
	let consoleSpy: MockInstance;
	let errorSpy: MockInstance;
	let processExitSpy: MockInstance;
	const grokPlan = (status: string, limitations: object[]) => ({
		id: 'grok-plan',
		agentId: 'full-session-id',
		status,
		verification: 'unverified',
		source: { provider: 'claude-code' },
		destination: { provider: 'grok' },
		tabs: [{ tabId: 'tab' }],
		counts: { records: 2, artifacts: 1, bytes: 10 },
		limitations,
	});
	const warning = {
		code: 'grok-native-replay-absent',
		severity: 'warning',
		message: 'Grok replay may be empty.',
	};
	const block = {
		code: 'destination-account-missing',
		severity: 'block',
		message: 'The selected Grok CLI account folder does not exist yet.',
	};
	const printed = () => consoleSpy.mock.calls.map((call) => String(call[0])).join('\n');
	function connect(report: object) {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(getSessionById).mockReturnValue({
			id: 'full-session-id',
			toolType: 'claude-code',
		} as never);
		// Ordinary settings edits succeed; only the translation verb answers with the plan.
		const sendCommand = vi.fn(async (message: { type: string }) =>
			message.type === 'provider_translation' ? report : { success: true }
		);
		mockMaestroClientWith(withMaestroClient, sendCommand);
		return sendCommand;
	}
	/** No call may write a provider outside the translation verb. */
	function expectNoDirectProviderWrite(sendCommand: ReturnType<typeof vi.fn>) {
		for (const [message] of sendCommand.mock.calls) {
			if (message.type === 'provider_translation') continue;
			expect(message.configPatch ?? {}).not.toHaveProperty('toolType');
		}
	}

	beforeEach(() => {
		vi.clearAllMocks();
		consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
	});

	it('prints a Grok dry run as unverified with each warning, without acceptance', async () => {
		const sendCommand = connect({ success: true, plan: grokPlan('ready', [warning]) });
		await updateAgent('agent-1', { provider: 'grok', dryRun: true });
		expect(sendCommand).toHaveBeenCalledTimes(1);
		expect(sendCommand).toHaveBeenCalledWith(
			{
				type: 'provider_translation',
				sessionId: 'full-session-id',
				configPatch: {
					toolType: 'grok',
					migrationAction: 'plan',
					acceptTranslationLimitations: false,
				},
			},
			'provider_translation_result',
			120000
		);
		expect(printed()).toContain('Provider migration: claude-code -> grok; ready; unverified');
		expect(printed()).toContain(`[warning] grok-native-replay-absent: ${warning.message}`);
		// A plan is not a switch: no success line claims the provider changed.
		expect(printed()).not.toContain('Provider: grok');
		expect(formatSuccess).not.toHaveBeenCalled();
		expect(processExitSpy).not.toHaveBeenCalled();
	});

	it('exits non-zero on a blocked Grok plan even with --force, and stores nothing', async () => {
		const plan = grokPlan('blocked', [block]);
		const sendCommand = connect({
			success: false,
			plan,
			result: { success: false, state: 'refused', plan, mappings: [] },
			error: block.message,
		});
		await updateAgent('agent-1', { provider: 'grok', force: true, model: 'grok-synthetic' });
		const translation = sendCommand.mock.calls.filter(
			([message]) => message.type === 'provider_translation'
		);
		expect(translation).toHaveLength(1);
		expect(translation[0][0].configPatch).toMatchObject({
			toolType: 'grok',
			migrationAction: 'apply',
			acceptTranslationLimitations: true,
		});
		expectNoDirectProviderWrite(sendCommand);
		expect(printed()).toContain('claude-code -> grok; refused; unverified');
		expect(printed()).toContain(`[block] destination-account-missing: ${block.message}`);
		expect(errorSpy).toHaveBeenCalledWith(`Error: ${block.message}`);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('passes a stale reviewed Grok plan ID through and reports the refusal', async () => {
		const sendCommand = connect({
			success: false,
			plan: { ...grokPlan('ready', [warning]), id: 'fresh-plan' },
			error: 'Preflight changed. Review the new plan before apply.',
		});
		await updateAgent('agent-1', {
			provider: 'grok',
			migrationPlan: 'reviewed-plan',
			acceptTranslationLimitations: true,
			json: true,
		});
		expect(sendCommand.mock.calls[0][0].configPatch).toEqual({
			toolType: 'grok',
			migrationAction: 'apply',
			migrationPlanId: 'reviewed-plan',
			acceptTranslationLimitations: true,
		});
		const output = JSON.parse(String(consoleSpy.mock.calls[0][0]));
		expect(output).toMatchObject({
			success: false,
			agentId: 'full-session-id',
			error: 'Preflight changed. Review the new plan before apply.',
			plan: { id: 'fresh-plan', verification: 'unverified' },
		});
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('reports a committed Grok apply as unverified, not as certified continuity', async () => {
		const plan = grokPlan('ready', [warning]);
		connect({
			success: true,
			plan,
			result: { success: true, state: 'committed', plan, mappings: [] },
		});
		await updateAgent('agent-1', { provider: 'grok', acceptTranslationLimitations: true });
		expect(printed()).toContain('claude-code -> grok; committed; unverified');
		expect(printed()).not.toMatch(/claude-code -> grok; committed; verified/);
		expect(processExitSpy).not.toHaveBeenCalled();
	});

	it.each(['recover', 'rollback', 'status'] as const)(
		'routes a Grok %s through the translation verb with no provider and no acceptance',
		async (migration) => {
			const sendCommand = connect({ success: true, plan: grokPlan('ready', []) });
			await updateAgent('agent-1', { migration });
			expect(sendCommand).toHaveBeenCalledTimes(1);
			expect(sendCommand.mock.calls[0][0]).toEqual({
				type: 'provider_translation',
				sessionId: 'full-session-id',
				configPatch: { migrationAction: migration, acceptTranslationLimitations: false },
			});
		}
	);
});

// Editable settings of an existing Grok agent. Model, effort and env
// ride the generic update_session_config message; Claude-only and Codex-only
// fields are refused with a parseable JSON error before the bridge is touched.
describe('update-agent Grok agent settings', () => {
	let logSpy: MockInstance;
	let exitSpy: MockInstance;
	let sendCommand: ReturnType<typeof vi.fn>;
	const lastJson = () => JSON.parse(String(logSpy.mock.calls.at(-1)![0]));

	beforeEach(() => {
		vi.clearAllMocks();
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
			throw new Error(`process.exit(${code})`);
		});
		vi.mocked(resolveAgentId).mockReturnValue('grok-session-id');
		vi.mocked(getSessionById).mockReturnValue({ id: 'grok-session-id', toolType: 'grok' } as never);
		sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'update_session_config_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);
	});

	it('sends the selected model, effort and env as one config patch with no provider change', async () => {
		await updateAgent('grok', {
			model: 'grok-code-fast-1',
			effort: 'high',
			env: ['GROK_TELEMETRY=0'],
			json: true,
		});

		expect(sendCommand).toHaveBeenCalledTimes(1);
		const [message, expectType] = sendCommand.mock.calls[0];
		expect(expectType).toBe('update_session_config_result');
		expect(message).toEqual({
			type: 'update_session_config',
			sessionId: 'grok-session-id',
			configPatch: {
				customModel: 'grok-code-fast-1',
				customEffort: 'high',
				customEnvVars: { GROK_TELEMETRY: '0' },
			},
		});
		expect(message.configPatch).not.toHaveProperty('toolType');
		expect(lastJson()).toMatchObject({ success: true });
		expect(exitSpy).not.toHaveBeenCalled();
	});

	it('clears the Grok model override with an empty value instead of substituting a default', async () => {
		await updateAgent('grok', { model: '' });
		expect(sendCommand.mock.calls[0][0].configPatch).toEqual({ customModel: null });
	});

	it.each([
		[{ tokenSource: 'tui' }, 'only applies to Claude Code agents'],
		[{ codexTransport: 'app-server' }, 'only applies to Codex agents'],
	])('refuses %o on a Grok agent as parseable JSON, before any bridge call', async (flags, why) => {
		await expect(updateAgent('grok', { ...flags, json: true })).rejects.toThrow('process.exit(1)');
		const printed = lastJson();
		expect(printed.success).toBe(false);
		expect(printed.error).toContain(why);
		expect(printed.error).toContain('is a grok agent');
		expect(withMaestroClient).not.toHaveBeenCalled();
	});

	it('refuses a non-registry provider spelling and lists grok, without a translation request', async () => {
		await expect(updateAgent('grok', { provider: 'grok-cli', json: true })).rejects.toThrow(
			'process.exit(1)'
		);
		const printed = lastJson();
		expect(printed.error).toContain('Invalid provider "grok-cli"');
		expect(printed.error).toMatch(/\bgrok\b/);
		expect(withMaestroClient).not.toHaveBeenCalled();
	});

	it('updates sessionKind via --kind (conversation sets, agent clears) and rejects invalid --kind', async () => {
		await updateAgent('grok', { kind: 'conversation' });
		expect(sendCommand.mock.calls[0][0].configPatch).toEqual({ sessionKind: 'conversation' });

		sendCommand.mockClear();
		await updateAgent('grok', { kind: 'agent' });
		expect(sendCommand.mock.calls[0][0].configPatch).toEqual({ sessionKind: null });

		await expect(updateAgent('grok', { kind: 'invalid', json: true })).rejects.toThrow(
			'process.exit(1)'
		);
		expect(lastJson().error).toContain('--kind expects agent or conversation');
	});

	it('archives and unarchives Studio threads via --archive / --unarchive and rejects both together', async () => {
		await updateAgent('grok', { archive: true });
		expect(sendCommand.mock.calls[0][0].configPatch).toEqual({ archived: true });

		sendCommand.mockClear();
		await updateAgent('grok', { unarchive: true });
		expect(sendCommand.mock.calls[0][0].configPatch).toEqual({ archived: false });

		await expect(
			updateAgent('grok', { archive: true, unarchive: true, json: true })
		).rejects.toThrow('process.exit(1)');
		expect(lastJson().error).toContain('Cannot pass both --archive and --unarchive');
	});
});
