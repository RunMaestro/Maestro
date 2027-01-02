/**
 * @file create-agent.test.ts
 * @description Tests for the create-agent CLI command
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import {
	installCliProcessSpies,
	type CliProcessSpies,
	mockMaestroClientWith,
} from '../helpers/cliCommandHarness';

// Mock maestro-client
vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

vi.mock('../../../cli/services/storage', () => ({
	resolveSshRemoteId: vi.fn((ref: string) => ref),
	readSettingValue: vi.fn(),
}));

// Mock formatter
vi.mock('../../../cli/output/formatter', () => ({
	formatError: vi.fn((msg) => `Error: ${msg}`),
	formatSuccess: vi.fn((msg) => `Success: ${msg}`),
}));

import { createAgent, CREATE_AGENT_TYPES } from '../../../cli/commands/create-agent';
import { AGENT_IDS } from '../../../shared/agentIds';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { formatError, formatSuccess } from '../../../cli/output/formatter';
import { readSettingValue, resolveSshRemoteId } from '../../../cli/services/storage';
import {
	AGENT_CREATION_CLI_TIMEOUT_MS,
	AGENT_CREATION_REPLY_MS,
} from '../../../shared/agentConstants';

describe('create-agent command', () => {
	let spies: CliProcessSpies;
	let consoleSpy: CliProcessSpies['consoleSpy'];
	let consoleErrorSpy: CliProcessSpies['consoleErrorSpy'];
	let processExitSpy: CliProcessSpies['processExitSpy'];

	beforeEach(() => {
		vi.clearAllMocks();
		spies = installCliProcessSpies({ exitBehavior: 'noop' });
		({ consoleSpy, consoleErrorSpy, processExitSpy } = spies);
	});

	describe('successful creation', () => {
		// Saving a large roster can outlast an ordinary bridge request. Giving up
		// first reports a failure for an agent that is then created, and a retry
		// makes a second one. The CLI outwaits the desktop, so the desktop's own
		// "unconfirmed" answer (with the agent id) is the one the caller reads.
		it('waits longer than the desktop does for the new agent', async () => {
			const sendCommand = vi.fn().mockResolvedValue({
				type: 'create_session_result',
				success: true,
				sessionId: 'new-id-123',
			});
			mockMaestroClientWith(withMaestroClient, sendCommand);

			await createAgent('My Agent', { cwd: '/tmp/project', type: 'claude-code' });

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({ type: 'create_session' }),
				'create_session_result',
				AGENT_CREATION_CLI_TIMEOUT_MS
			);
			expect(AGENT_CREATION_CLI_TIMEOUT_MS).toBeGreaterThan(AGENT_CREATION_REPLY_MS);
		});

		it('should create an agent with required options', async () => {
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockResolvedValue({
						type: 'create_session_result',
						success: true,
						sessionId: 'new-id-123',
					}),
				};
				return action(mockClient as never);
			});

			await createAgent('My Agent', { cwd: '/tmp/project', type: 'claude-code' });

			expect(formatSuccess).toHaveBeenCalledWith('Created agent "My Agent" (claude-code)');
			expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('new-id-123'));
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('does not record provenance when --context-window is not passed', async () => {
			let sentPayload: Record<string, unknown> = {};
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((payload) => {
						sentPayload = payload;
						return Promise.resolve({
							type: 'create_session_result',
							success: true,
							sessionId: 'id-1',
						});
					}),
				};
				return action(mockClient as never);
			});

			await createAgent('Agent', { cwd: '/tmp', type: 'codex', model: 'gpt-4' });

			// No window, so nothing to describe. A provenance marker with no value
			// would outrank the provider's report on whatever gets set later.
			expect(sentPayload.customContextWindow).toBeUndefined();
			expect(sentPayload.contextWindowSource).toBeUndefined();
		});

		it('should send config fields when provided', async () => {
			let sentPayload: Record<string, unknown> = {};
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((payload) => {
						sentPayload = payload;
						return Promise.resolve({
							type: 'create_session_result',
							success: true,
							sessionId: 'id-1',
						});
					}),
				};
				return action(mockClient as never);
			});

			await createAgent('Agent', {
				cwd: '/tmp',
				type: 'codex',
				model: 'gpt-4',
				effort: 'high',
				nudge: 'Be concise',
				newSessionMessage: 'Init context for every session',
				customPath: '/usr/local/bin/codex',
				customArgs: '--verbose',
				contextWindow: '128000',
				providerPath: '/custom/path',
				env: ['FOO=bar', 'BAZ=qux'],
			});

			expect(sentPayload.customModel).toBe('gpt-4');
			expect(sentPayload.customEffort).toBe('high');
			expect(sentPayload.nudgeMessage).toBe('Be concise');
			expect(sentPayload.newSessionMessage).toBe('Init context for every session');
			expect(sentPayload.customPath).toBe('/usr/local/bin/codex');
			expect(sentPayload.customArgs).toBe('--verbose');
			expect(sentPayload.customContextWindow).toBe(128000);
			// Typing the flag is a deliberate choice, so it must carry provenance or
			// the provider's reported window silently overrides it and the user has
			// to re-apply the same number with `update-agent` (finding AD1, review
			// of PR #1362). `update-agent` already did this; `create-agent` did not.
			expect(sentPayload.contextWindowSource).toBe('user-edited');
			expect(sentPayload.customProviderPath).toBe('/custom/path');
			expect(sentPayload.customEnvVars).toEqual({ FOO: 'bar', BAZ: 'qux' });
		});

		describe('--cyber-access-program (Codex Daybreak)', () => {
			const captureCreate = () => {
				const sent: Record<string, unknown> = {};
				const sendCommand = vi.fn().mockImplementation((payload) => {
					Object.assign(sent, payload);
					return Promise.resolve({
						type: 'create_session_result',
						success: true,
						sessionId: 'id-1',
					});
				});
				vi.mocked(withMaestroClient).mockImplementation(async (action) =>
					action({ sendCommand } as never)
				);
				return { sent, sendCommand };
			};

			it('sends the program as a typed payload field', async () => {
				const { sent } = captureCreate();

				await createAgent('Agent', { cwd: '/tmp', type: 'codex', cyberAccessProgram: 'red' });

				expect(sent.cyberAccessProgram).toBe('daybreak_red');
				expect(processExitSpy).not.toHaveBeenCalled();
			});

			it('omits the field for default', async () => {
				const { sent } = captureCreate();

				await createAgent('Agent', { cwd: '/tmp', type: 'codex', cyberAccessProgram: 'default' });

				expect(sent.cyberAccessProgram).toBeUndefined();
				expect(processExitSpy).not.toHaveBeenCalled();
			});

			it('sends standard for off, so Daybreak is off even when config.toml turns it on', async () => {
				const { sent } = captureCreate();

				await createAgent('Agent', { cwd: '/tmp', type: 'codex', cyberAccessProgram: 'off' });

				expect(sent.cyberAccessProgram).toBe('standard');
			});

			it('rejects an unknown program', async () => {
				captureCreate();

				await createAgent('Agent', { cwd: '/tmp', type: 'codex', cyberAccessProgram: 'purple' });

				expect(formatError).toHaveBeenCalledWith(
					expect.stringContaining('--cyber-access-program expects')
				);
				expect(processExitSpy).toHaveBeenCalledWith(1);
			});

			it('rejects a Daybreak program for a non-Codex type', async () => {
				captureCreate();

				await createAgent('Agent', {
					cwd: '/tmp',
					type: 'claude-code',
					cyberAccessProgram: 'daybreak_blue',
				});

				expect(formatError).toHaveBeenCalledWith(
					expect.stringContaining('only applies to Codex agents')
				);
				expect(processExitSpy).toHaveBeenCalledWith(1);
			});
		});

		describe('placement', () => {
			function capture() {
				const sent: Record<string, unknown> = {};
				vi.mocked(withMaestroClient).mockImplementation(async (action) => {
					const mockClient = {
						sendCommand: vi.fn().mockImplementation((payload) => {
							Object.assign(sent, payload);
							return Promise.resolve({
								type: 'create_session_result',
								success: true,
								sessionId: 'id-1',
							});
						}),
					};
					return action(mockClient as never);
				});
				return sent;
			}

			it('selects the new agent by default, exactly as it always has', async () => {
				const sent = capture();
				await createAgent('Agent', { cwd: '/tmp', type: 'claude-code' });
				expect(sent.background).toBe(false);
			});

			it('leaves the Left Bar selection alone with --background', async () => {
				const sent = capture();
				await createAgent('Agent', { cwd: '/tmp', type: 'claude-code', background: true });
				expect(sent.background).toBe(true);
				// The agent still exists and is still addressable - "created but
				// invisible" would be a different bug, so the id is still reported.
				expect(formatSuccess).toHaveBeenCalledWith(expect.stringContaining('in the background'));
				expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('id-1'));
			});

			it('reports the placement in JSON output', async () => {
				capture();
				await createAgent('Agent', {
					cwd: '/tmp',
					type: 'claude-code',
					background: true,
					json: true,
				});
				const printed = JSON.parse(vi.mocked(consoleSpy).mock.calls.at(-1)![0] as string);
				expect(printed).toMatchObject({ success: true, agentId: 'id-1', background: true });
			});

			it('lets --focus win over --background', async () => {
				const sent = capture();
				await createAgent('Agent', {
					cwd: '/tmp',
					type: 'claude-code',
					background: true,
					focus: true,
				});
				expect(sent.background).toBe(false);
			});
		});

		it('should send SSH config when ssh-remote is provided', async () => {
			let sentPayload: Record<string, unknown> = {};
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((payload) => {
						sentPayload = payload;
						return Promise.resolve({
							type: 'create_session_result',
							success: true,
							sessionId: 'id-1',
						});
					}),
				};
				return action(mockClient as never);
			});

			await createAgent('Remote Agent', {
				cwd: '/tmp',
				type: 'claude-code',
				sshRemote: 'remote-id-123',
				sshCwd: '/remote/path',
			});

			expect(sentPayload.sessionSshRemoteConfig).toEqual({
				enabled: true,
				remoteId: 'remote-id-123',
				workingDirOverride: '/remote/path',
			});
			// AI turns spawn in cwd, so it must be the remote directory too, exactly as
			// the New Agent dialog stores it. A local --cwd here made every turn cd
			// into a path that does not exist on the remote.
			expect(sentPayload.cwd).toBe('/remote/path');
		});

		it('stores the resolved remote ID when --ssh-remote names the remote', async () => {
			vi.mocked(resolveSshRemoteId).mockReturnValueOnce('remote-uuid-1');
			let sentPayload: Record<string, unknown> = {};
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
						sentPayload = payload;
						return Promise.resolve({
							type: 'create_session_result',
							success: true,
							sessionId: 'id-3',
						});
					}),
				};
				return action(mockClient as never);
			});

			await createAgent('Remote Agent', {
				cwd: '/srv/app',
				type: 'claude-code',
				sshRemote: 'durable',
			});

			expect(resolveSshRemoteId).toHaveBeenCalledWith('durable');
			expect(sentPayload.sessionSshRemoteConfig).toEqual({
				enabled: true,
				remoteId: 'remote-uuid-1',
				workingDirOverride: '/srv/app',
			});
		});

		it('refuses an unknown --ssh-remote with a non-zero exit and creates nothing', async () => {
			vi.mocked(resolveSshRemoteId).mockImplementationOnce(() => {
				throw new Error('SSH remote not found: nope');
			});
			processExitSpy.mockImplementation(() => {
				throw new Error('exit');
			});

			await expect(
				createAgent('Remote Agent', {
					cwd: '/srv/app',
					type: 'claude-code',
					sshRemote: 'nope',
					json: true,
				})
			).rejects.toThrow('exit');

			expect(consoleSpy).toHaveBeenCalledWith(
				JSON.stringify({ success: false, error: 'SSH remote not found: nope' })
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('uses --cwd as the remote directory when --ssh-cwd is absent', async () => {
			let sentPayload: Record<string, unknown> = {};
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
						sentPayload = payload;
						return Promise.resolve({
							type: 'create_session_result',
							success: true,
							sessionId: 'id-2',
						});
					}),
				};
				return action(mockClient as never);
			});

			await createAgent('Remote Agent', {
				cwd: '/srv/app',
				type: 'claude-code',
				sshRemote: 'remote-id-123',
			});

			expect(sentPayload.cwd).toBe('/srv/app');
			expect(sentPayload.sessionSshRemoteConfig).toEqual({
				enabled: true,
				remoteId: 'remote-id-123',
				workingDirOverride: '/srv/app',
			});
		});

		it('should output JSON when --json flag is set', async () => {
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockResolvedValue({
						type: 'create_session_result',
						success: true,
						sessionId: 'json-id',
					}),
				};
				return action(mockClient as never);
			});

			await createAgent('JSON Agent', { cwd: '/tmp', type: 'claude-code', json: true });

			const parsed = spies.getJsonOutput();
			expect(parsed.success).toBe(true);
			expect(parsed.agentId).toBe('json-id');
			expect(parsed.name).toBe('JSON Agent');
		});
	});

	describe('validation errors', () => {
		it('should reject invalid agent type', async () => {
			await createAgent('Bad Agent', { cwd: '/tmp', type: 'invalid-type' });

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('Invalid agent type'));
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('should reject invalid agent type in JSON mode', async () => {
			await createAgent('Bad Agent', { cwd: '/tmp', type: 'invalid-type', json: true });

			const parsed = spies.getJsonOutput();
			expect(parsed.success).toBe(false);
			expect(parsed.error).toContain('Invalid agent type');
		});

		it('refuses an ACP agent by feature name, and leaves it off the list, while the feature is off', async () => {
			await createAgent('My ACP', { cwd: '/tmp', type: 'acp', json: true });
			expect(spies.getJsonOutput().error).toContain('ACP Agents is turned off');
			expect(withMaestroClient).not.toHaveBeenCalled();

			spies.consoleSpy.mockClear();
			await createAgent('Bad', { cwd: '/tmp', type: 'invalid-type', json: true });
			expect(spies.getJsonOutput().error).not.toMatch(/\bacp\b/);
		});

		it('sends an ACP agent to the desktop once the feature is on', async () => {
			vi.mocked(readSettingValue).mockReturnValueOnce({ acpAgents: true });
			vi.mocked(withMaestroClient).mockResolvedValue({
				type: 'create_session_result',
				success: true,
				sessionId: 'acp-1',
			});
			await createAgent('My ACP', { cwd: '/tmp', type: 'acp', json: true });
			expect(spies.getJsonOutput()).toMatchObject({
				success: true,
				agentId: 'acp-1',
				notices: [expect.stringContaining('no command yet')],
			});
		});

		it('should reject invalid context window', async () => {
			await createAgent('Bad', { cwd: '/tmp', type: 'claude-code', contextWindow: 'abc' });

			expect(formatError).toHaveBeenCalledWith('--context-window must be a positive integer');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('should reject invalid env format', async () => {
			await createAgent('Bad', { cwd: '/tmp', type: 'claude-code', env: ['NOEQUALS'] });

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('Invalid --env format'));
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('error handling', () => {
		it('should handle server returning failure', async () => {
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockResolvedValue({
						type: 'create_session_result',
						success: false,
						error: 'Duplicate name',
					}),
				};
				return action(mockClient as never);
			});

			await createAgent('Dupe', { cwd: '/tmp', type: 'claude-code' });

			expect(formatError).toHaveBeenCalledWith('Duplicate name');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('should handle connection error', async () => {
			vi.mocked(withMaestroClient).mockRejectedValue(new Error('App not running'));

			await createAgent('No App', { cwd: '/tmp', type: 'claude-code' });

			expect(formatError).toHaveBeenCalledWith('App not running');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('should handle connection error in JSON mode', async () => {
			vi.mocked(withMaestroClient).mockRejectedValue(new Error('Connection refused'));

			await createAgent('No App', { cwd: '/tmp', type: 'claude-code', json: true });

			const parsed = spies.getJsonOutput();
			expect(parsed.success).toBe(false);
			expect(parsed.error).toBe('Connection refused');
		});
	});
});

// Grok through `create-agent` (stable ID, same bridge message, no
// provider substitution, background placement, parseable JSON errors).
describe('create-agent Grok', () => {
	let logSpy: MockInstance;
	let exitSpy: MockInstance;
	const sent: Array<{ payload: Record<string, unknown>; expect: string }> = [];
	const desktop = (reply: Record<string, unknown>) =>
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({
				sendCommand: vi.fn(async (payload: Record<string, unknown>, expectType: string) => {
					sent.push({ payload, expect: expectType });
					return reply;
				}),
			} as never)
		);
	const lastJson = () => JSON.parse(String(logSpy.mock.calls.at(-1)![0]));

	beforeEach(() => {
		vi.clearAllMocks();
		sent.length = 0;
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		// Throwing exit: a refusal must stop before the bridge is touched.
		exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
			throw new Error(`process.exit(${code})`);
		});
	});

	it('advertises and accepts exactly the registry IDs except terminal, grok included', () => {
		expect(CREATE_AGENT_TYPES).toContain('grok');
		expect(CREATE_AGENT_TYPES).not.toContain('terminal');
		expect([...CREATE_AGENT_TYPES]).toEqual(AGENT_IDS.filter((id) => id !== 'terminal'));
	});

	it('creates a Grok agent through the one create_session bridge message with its model and env', async () => {
		desktop({ type: 'create_session_result', success: true, sessionId: 'grok-agent-1' });

		await createAgent('Grok Worker', {
			cwd: '/tmp/grok-project',
			type: 'grok',
			model: 'grok-code-fast-1',
			effort: 'high',
			env: ['GROK_TELEMETRY=0'],
			background: true,
			json: true,
		});

		expect(sent).toHaveLength(1);
		expect(sent[0].expect).toBe('create_session_result');
		expect(sent[0].payload).toMatchObject({
			type: 'create_session',
			name: 'Grok Worker',
			toolType: 'grok',
			customModel: 'grok-code-fast-1',
			customEffort: 'high',
			customEnvVars: { GROK_TELEMETRY: '0' },
			background: true,
		});
		expect(exitSpy).not.toHaveBeenCalled();
		expect(lastJson()).toEqual({
			success: true,
			agentId: 'grok-agent-1',
			name: 'Grok Worker',
			type: 'grok',
			background: true,
		});
	});

	it('selects the new Grok agent by default and --focus wins over --background', async () => {
		desktop({ type: 'create_session_result', success: true, sessionId: 'g' });
		await createAgent('G1', { cwd: '/tmp', type: 'grok' });
		await createAgent('G2', { cwd: '/tmp', type: 'grok', background: true, focus: true });
		expect(sent.map((s) => [s.payload.toolType, s.payload.background])).toEqual([
			['grok', false],
			['grok', false],
		]);
	});

	it.each(['grok-cli', 'Grok', 'xai'])(
		'refuses %s with a parseable JSON error naming grok, before any bridge call',
		async (type) => {
			await expect(createAgent('Bad', { cwd: '/tmp', type, json: true })).rejects.toThrow(
				'process.exit(1)'
			);
			const printed = lastJson();
			expect(printed.success).toBe(false);
			expect(printed.error).toContain(`Invalid agent type "${type}"`);
			expect(printed.error).toMatch(/\bgrok\b/);
			expect(withMaestroClient).not.toHaveBeenCalled();
		}
	);

	it('reports a desktop refusal of a Grok create as parseable JSON, never a substituted provider', async () => {
		exitSpy.mockImplementation(() => undefined as never);
		desktop({
			type: 'create_session_result',
			success: false,
			error: 'Managed policy refuses provider grok',
		});

		await createAgent('Grok Worker', { cwd: '/tmp', type: 'grok', json: true });

		expect(sent).toHaveLength(1);
		expect(sent[0].payload.toolType).toBe('grok');
		expect(lastJson()).toEqual({ success: false, error: 'Managed policy refuses provider grok' });
		expect(exitSpy).toHaveBeenCalledWith(1);
	});
});

describe('create-agent --codex-transport', () => {
	let consoleSpy: MockInstance;
	let consoleErrorSpy: MockInstance;
	let processExitSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		({ consoleSpy, consoleErrorSpy, processExitSpy } = installCliProcessSpies({
			exitBehavior: 'noop',
		}));
	});

	it.each([
		['exec', 'exec'],
		['app-server', 'app-server'],
		['App-Server', 'app-server'],
		[' EXEC ', 'exec'],
	])(
		'normalizes and forwards --codex-transport %s as %s for Codex agents',
		async (input, expected) => {
			let sentPayload: Record<string, unknown> = {};
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((payload) => {
						sentPayload = payload;
						return Promise.resolve({
							type: 'create_session_result',
							success: true,
							sessionId: 'codex-1',
						});
					}),
				};
				return action(mockClient as never);
			});

			await createAgent('Codex Worker', {
				cwd: '/tmp/project',
				type: 'codex',
				codexTransport: input,
			});

			expect(sentPayload.codexTransport).toBe(expected);
			expect(processExitSpy).not.toHaveBeenCalled();
		}
	);

	it('omits codexTransport from payload when --codex-transport is not passed', async () => {
		let sentPayload: Record<string, unknown> = {};
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((payload) => {
					sentPayload = payload;
					return Promise.resolve({
						type: 'create_session_result',
						success: true,
						sessionId: 'codex-2',
					});
				}),
			};
			return action(mockClient as never);
		});

		await createAgent('Codex Default', { cwd: '/tmp/project', type: 'codex' });

		expect('codexTransport' in sentPayload).toBe(false);
		expect(processExitSpy).not.toHaveBeenCalled();
	});

	it('rejects --codex-transport on non-Codex agents before calling the bridge', async () => {
		await createAgent('Claude Worker', {
			cwd: '/tmp/project',
			type: 'claude-code',
			codexTransport: 'exec',
			json: true,
		});

		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(processExitSpy).toHaveBeenCalledWith(1);
		const parsed = JSON.parse(String(consoleSpy.mock.calls.at(-1)?.[0]));
		expect(parsed.success).toBe(false);
		expect(parsed.error).toContain('--codex-transport only applies to Codex agents');
	});

	it('rejects unknown --codex-transport values before calling the bridge', async () => {
		await createAgent('Codex Bad', {
			cwd: '/tmp/project',
			type: 'codex',
			codexTransport: 'websocket',
		});

		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(processExitSpy).toHaveBeenCalledWith(1);
		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('--codex-transport expects')
		);
	});

	it('forwards --kind conversation on create_session and rejects unknown --kind values', async () => {
		const mockSendCommand = vi.fn().mockResolvedValue({
			type: 'create_session_result',
			success: true,
			sessionId: 'thread-new-1',
		});
		vi.mocked(withMaestroClient).mockImplementation(async (fn) =>
			fn({ sendCommand: mockSendCommand } as any)
		);

		await createAgent('Quick Thread', {
			cwd: '/tmp/project',
			type: 'codex',
			kind: 'conversation',
			json: true,
		});

		const sentPayload = mockSendCommand.mock.calls[0][0];
		expect(sentPayload.sessionKind).toBe('conversation');
		expect(JSON.parse(String(consoleSpy.mock.calls.at(-1)?.[0]))).toMatchObject({
			success: true,
			agentId: 'thread-new-1',
			sessionKind: 'conversation',
		});

		vi.mocked(withMaestroClient).mockClear();
		await createAgent('Bad Kind', {
			cwd: '/tmp/project',
			type: 'codex',
			kind: 'workspace',
			json: true,
		});
		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});
});

describe('create-agent --control-mode', () => {
	let consoleSpy: MockInstance;
	let consoleErrorSpy: MockInstance;
	let processExitSpy: MockInstance;
	let sentPayload: Record<string, unknown>;

	beforeEach(() => {
		vi.clearAllMocks();
		consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
		sentPayload = {};
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({
				sendCommand: vi.fn().mockImplementation((payload) => {
					sentPayload = payload;
					return Promise.resolve({
						type: 'create_session_result',
						success: true,
						sessionId: 'native-1',
					});
				}),
			} as never)
		);
	});

	const lastJson = () => JSON.parse(String(consoleSpy.mock.calls.at(-1)?.[0]));

	it.each(['native', ' Native '])(
		'sends native control (%s) for a provider that has it, and reports it',
		async (input) => {
			await createAgent('Hermes Native', {
				cwd: '/tmp/project',
				type: 'hermes',
				controlMode: input,
				json: true,
			});

			expect(sentPayload.harnessControlMode).toBe('native');
			expect(processExitSpy).not.toHaveBeenCalled();
			expect(lastJson()).toMatchObject({
				success: true,
				agentId: 'native-1',
				controlMode: 'native',
			});
			expect(lastJson()).not.toHaveProperty('notices');
		}
	);

	it('prints the control mode in the text output', async () => {
		await createAgent('Claude Native', {
			cwd: '/tmp/project',
			type: 'claude-code',
			controlMode: 'native',
		});

		expect(consoleSpy).toHaveBeenCalledWith('  Control mode: native');
	});

	it('sends nothing for current, the default, as the New Agent dialog does', async () => {
		await createAgent('Claude Current', {
			cwd: '/tmp/project',
			type: 'claude-code',
			controlMode: 'current',
		});

		expect('harnessControlMode' in sentPayload).toBe(false);
		expect(processExitSpy).not.toHaveBeenCalled();
	});

	it('omits the field when --control-mode is not passed', async () => {
		await createAgent('Claude Default', { cwd: '/tmp/project', type: 'claude-code' });

		expect('harnessControlMode' in sentPayload).toBe(false);
	});

	it('refuses a provider without native control before calling the bridge', async () => {
		await createAgent('Codex Worker', {
			cwd: '/tmp/project',
			type: 'codex',
			controlMode: 'native',
			json: true,
		});

		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(processExitSpy).toHaveBeenCalledWith(1);
		expect(lastJson().success).toBe(false);
		expect(lastJson().error).toContain('--control-mode only applies to agents with native control');
		expect(lastJson().error).toContain('is a codex agent');
	});

	it('refuses a control mode for the ACP agent, which has only one', async () => {
		vi.mocked(readSettingValue).mockReturnValueOnce({ acpAgents: true });
		await createAgent('My ACP', {
			cwd: '/tmp/project',
			type: 'acp',
			controlMode: 'current',
			json: true,
		});

		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(lastJson().error).toContain('always runs over its native protocol');
	});

	it('refuses an unknown value before calling the bridge', async () => {
		await createAgent('Hermes Bad', {
			cwd: '/tmp/project',
			type: 'hermes',
			controlMode: 'grpc',
		});

		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(processExitSpy).toHaveBeenCalledWith(1);
		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining(
				'--control-mode expects cli, acp, rpc, sdk, current or native, got "grpc"'
			)
		);
	});

	it('creates native control over SSH, as the dialog does, and says each turn there is refused', async () => {
		await createAgent('Remote Native', {
			cwd: '/tmp/project',
			type: 'claude-code',
			controlMode: 'native',
			sshRemote: 'box',
			json: true,
		});

		expect(sentPayload.harnessControlMode).toBe('native');
		expect(lastJson().notices).toEqual([expect.stringContaining('This connection is local-only')]);
	});

	it.each([
		['--cyber-access-program', { cyberAccessProgram: 'standard' }],
		['--codex-transport', { codexTransport: 'app-server' }],
		['--provider-path', { providerPath: '/custom/bin/codex' }],
		['--focus', { focus: true }],
	])('refuses %s when creating an agent on a --station', async (flag, extra) => {
		await createAgent('Station Agent', {
			cwd: '/srv/project',
			type: 'codex',
			station: 'paired:office-mac',
			json: true,
			...extra,
		});

		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(processExitSpy).toHaveBeenCalledWith(1);
		expect(lastJson().success).toBe(false);
		expect(lastJson().error).toContain('--station');
		expect(lastJson().error).toContain(flag);
	});
});

describe('create-agent --acp-preset', () => {
	let spies: CliProcessSpies;
	let sent: Record<string, unknown> | undefined;

	beforeEach(() => {
		vi.clearAllMocks();
		spies = installCliProcessSpies({ exitBehavior: 'noop' });
		vi.mocked(readSettingValue).mockReturnValue({ acpAgents: true });
		sent = undefined;
		mockMaestroClientWith(
			withMaestroClient,
			vi.fn(async (payload: Record<string, unknown>) => {
				sent = payload;
				return { type: 'create_session_result', success: true, sessionId: 'acp-1' };
			})
		);
	});

	const create = (options: Partial<Parameters<typeof createAgent>[1]>) =>
		createAgent('My ACP', { cwd: '/tmp', type: 'acp', json: true, ...options });

	it('fills in the command and the arguments of the preset', async () => {
		await create({ acpPreset: 'goose' });
		expect(sent).toMatchObject({ acpPresetId: 'goose', customPath: 'goose', customArgs: 'acp' });
		expect(spies.getJsonOutput()).not.toHaveProperty('notices');
	});

	it('lets an explicit path and explicit arguments win', async () => {
		await create({ acpPreset: 'goose', customPath: '/opt/goose', customArgs: 'acp --debug' });
		expect(sent).toMatchObject({
			acpPresetId: 'goose',
			customPath: '/opt/goose',
			customArgs: 'acp --debug',
		});
	});

	it.each([
		['an unknown id', { acpPreset: 'nope' }, "Unknown ACP preset 'nope'. Known presets: "],
		['another provider', { acpPreset: 'goose', type: 'codex' }, 'only applies to ACP agents'],
	])('refuses %s and creates nothing', async (_label, options, message) => {
		await create(options);
		expect(sent).toBeUndefined();
		expect(spies.getJsonOutput().error).toContain(message);
	});
});
