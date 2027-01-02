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
	resolveSshRemoteId: vi.fn((ref: string) => ref),
	readSettingValue: vi.fn(),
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

			await updateAgent('agent-1', { controlMode: 'grpc' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining(
					'--control-mode expects cli, acp, rpc, sdk, current or native, got "grpc"'
				)
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(sendCommand).not.toHaveBeenCalled();
		});

		it('refuses a transport this provider does not have', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('antigravity');
			const sendCommand = connect();

			await updateAgent('agent-1', { controlMode: 'sdk' });

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('offers cli and acp'));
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
				notices: [expect.stringContaining('This connection is local-only')],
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
				expect.stringContaining('This connection is local-only')
			);
		});

		it('says it when SSH is turned on for an agent already saved as native', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
			agentOf('hermes', false, 'native');
			connect();

			await updateAgent('agent-1', { sshRemote: 'box', json: true });

			expect(lastJson()).toMatchObject({
				success: true,
				notices: [expect.stringContaining('This connection is local-only')],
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

	it('uses the dedicated translation verb for --provider with --force', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		vi.mocked(getSessionById).mockReturnValue({
			id: 'full-session-id',
			toolType: 'claude-code',
		} as never);
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ type: 'provider_translation_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);

		await updateAgent('agent-1', { provider: 'codex', force: true });

		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'provider_translation',
				sessionId: 'full-session-id',
				configPatch: {
					toolType: 'codex',
					migrationAction: 'apply',
					acceptTranslationLimitations: true,
				},
			}),
			'provider_translation_result',
			120000
		);
	});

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

	// A deferred plan never reads a transcript mid-turn: "0 records" read as "carries nothing".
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
		mockMaestroClientWith(withMaestroClient, sendCommand);
		await updateAgent('agent-1', { provider: 'claude-code', dryRun: true });
		const lines = consoleSpy.mock.calls.map(([line]) => line);
		expect(lines).toContain(
			'  1 conversations; records read once the source turn finishes; 3 artifacts'
		);
		expect(lines.join('\n')).not.toContain('0 records');
	});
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
	it('carries a reviewed operation ID through the dedicated translation request', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('full-session-id');
		const sendCommand = vi.fn().mockResolvedValue({ success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);
		await updateAgent('agent-1', {
			provider: 'codex',
			migrationPlan: ' reviewed-plan ',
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

	it('refuses a switch to the ACP agent by feature name while the feature is off', async () => {
		await expect(updateAgent('grok', { provider: 'acp', json: true })).rejects.toThrow(
			'process.exit(1)'
		);
		expect(lastJson().error).toContain('ACP Agents is turned off');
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

describe('update-agent --acp-preset', () => {
	let spies: CliProcessSpies;
	const sendCommand = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		spies = installCliProcessSpies({ exitBehavior: 'noop' });
		vi.mocked(resolveAgentId).mockReturnValue('acp-1');
		vi.mocked(getSessionById).mockReturnValue({ id: 'acp-1', toolType: 'acp' } as never);
		sendCommand.mockResolvedValue({ type: 'update_session_config_result', success: true });
		mockMaestroClientWith(withMaestroClient, sendCommand);
	});

	it.each([
		[
			'writes the command of the preset too',
			{ acpPreset: 'goose' },
			{ acpPresetId: 'goose', customPath: 'goose', customArgs: 'acp' },
		],
		[
			'clears old arguments for a preset that has none',
			{ acpPreset: 'codex-acp' },
			{ acpPresetId: 'codex-acp', customPath: 'codex-acp', customArgs: null },
		],
		[
			'lets an explicit path win',
			{ acpPreset: 'goose', customPath: '/opt/goose' },
			{ acpPresetId: 'goose', customPath: '/opt/goose', customArgs: 'acp' },
		],
		['forgets only the preset for none', { acpPreset: 'none' }, { acpPresetId: null }],
	])('%s', async (_label, options, configPatch) => {
		await updateAgent('acp-1', { ...options, json: true });
		expect(sendCommand.mock.calls[0][0]).toEqual({
			type: 'update_session_config',
			sessionId: 'acp-1',
			configPatch,
		});
	});

	it('refuses an unknown id', async () => {
		await updateAgent('acp-1', { acpPreset: 'nope', json: true });
		expect(spies.getJsonOutput().error).toContain("Unknown ACP preset 'nope'");
		expect(sendCommand).not.toHaveBeenCalled();
	});

	it('refuses a preset for an agent of another provider', async () => {
		vi.mocked(getSessionById).mockReturnValue({ id: 'c-1', toolType: 'codex' } as never);
		await updateAgent('c-1', { acpPreset: 'goose', json: true });
		expect(spies.getJsonOutput().error).toContain('this is a codex agent');
		expect(sendCommand).not.toHaveBeenCalled();
	});
});
