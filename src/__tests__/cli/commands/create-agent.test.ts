/**
 * @file create-agent.test.ts
 * @description Tests for the create-agent CLI command
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import path from 'path';
import {
	installCliProcessSpies,
	type CliProcessSpies,
	mockMaestroClientWith,
} from '../helpers/cliCommandHarness';

// Mock maestro-client
vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

// The saved sources `--model-source` is checked against. Mocked so the real settings
// file is never read.
vi.mock('../../../cli/services/storage', () => ({
	// The harness tier defaults `--model auto` is judged against.
	// `--group` is resolved and its defaults read from the stored group list.
	readGroups: vi.fn(() => []),
	resolveGroupId: vi.fn((id: string) => id),
	// `--ssh-remote` takes a name or an ID prefix.
	resolveSshRemoteId: vi.fn((ref: string) => ref),
	// `--peer` names an agent the way every agent flag does.
	resolveAgentId: vi.fn((ref: string) => {
		if (ref === 'ghost') throw new Error('Agent not found: ghost');
		return `agent-${ref}`;
	}),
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
	]),
}));

// Mock formatter
vi.mock('../../../cli/output/formatter', () => ({
	formatError: vi.fn((msg) => `Error: ${msg}`),
	formatSuccess: vi.fn((msg) => `Success: ${msg}`),
}));

import { createAgent, CREATE_AGENT_TYPES } from '../../../cli/commands/create-agent';
import { AGENT_IDS } from '../../../shared/agentIds';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { readGroups, resolveGroupId } from '../../../cli/services/storage';
import { readHarnessTierDefaults } from '../../../cli/services/local-model-settings';
import { formatError, formatSuccess } from '../../../cli/output/formatter';
import { resolveSshRemoteId } from '../../../cli/services/storage';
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
				autoDrive: 'If it costs less than $5, go ahead',
				autoDriveModel: 'agent-model',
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
			expect(sentPayload.autoDrive).toEqual({
				instructions: 'If it costs less than $5, go ahead',
				model: 'agent-model',
			});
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

		it('refuses a --gateway-url that is not a URL, by name', async () => {
			await createAgent('Bad', { cwd: '/tmp', type: 'claude-code', gatewayUrl: 'not a url' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringMatching(/^--gateway-url: .*not a URL/)
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('refuses a --gateway-url for a provider that cannot use one', async () => {
			await createAgent('Bad', {
				cwd: '/tmp',
				type: 'copilot-cli',
				gatewayUrl: 'http://127.0.0.1:8787',
				json: true,
			});

			const parsed = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(parsed.success).toBe(false);
			expect(parsed.error).toContain('Copilot CLI reads a base URL only for a BYOK provider');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('--gateway-url', () => {
		let sentPayload: Record<string, unknown>;

		beforeEach(() => {
			sentPayload = {};
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((payload) => {
						sentPayload = payload;
						return Promise.resolve({
							type: 'create_session_result',
							success: true,
							sessionId: 'gw-1',
						});
					}),
				};
				return action(mockClient as never);
			});
		});

		it('sends the normalized gateway, as the New Agent Models tab stores it', async () => {
			await createAgent('Agent', {
				cwd: '/tmp',
				type: 'claude-code',
				gatewayUrl: ' http://127.0.0.1:8787/ ',
			});

			expect(sentPayload.gatewayUrl).toBe('http://127.0.0.1:8787');
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('sends no gateway for "none"', async () => {
			await createAgent('Agent', { cwd: '/tmp', type: 'codex', gatewayUrl: 'none' });

			expect(sentPayload).not.toHaveProperty('gatewayUrl');
			expect(processExitSpy).not.toHaveBeenCalled();
		});
	});

	describe('--model-source', () => {
		let sentPayload: Record<string, unknown>;
		const QWEN = { type: 'source', endpointId: 'ep-ollama', model: 'qwen3:latest' };

		beforeEach(() => {
			sentPayload = {};
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((payload) => {
						sentPayload = payload;
						return Promise.resolve({
							type: 'create_session_result',
							success: true,
							sessionId: 'ro-1',
						});
					}),
				};
				return action(mockClient as never);
			});
		});

		it('sends the target the New Agent picker would store, at its default context', async () => {
			await createAgent('Agent', {
				cwd: '/tmp',
				type: 'claude-code',
				modelSource: 'ep-ollama:qwen3:latest',
			});

			expect(sentPayload.runOn).toEqual({ ...QWEN, contextTokens: 40_960 });
			expect(consoleSpy).toHaveBeenCalledWith(
				'  Model source: ep-ollama:qwen3:latest (context 40960 tokens)'
			);
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('starts the target at the context its source reports for the model', async () => {
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((payload) => {
						if (payload.type === 'local_models_endpoint_models') {
							expect(payload.endpoint).toBe('ep-ollama');
							return Promise.resolve({
								success: true,
								result: {
									ok: true,
									models: [{ id: 'qwen3:latest', contextTokens: 262_144 }],
								},
							});
						}
						sentPayload = payload;
						return Promise.resolve({
							type: 'create_session_result',
							success: true,
							sessionId: 'ro-1',
						});
					}),
				};
				return action(mockClient as never);
			});

			await createAgent('Agent', {
				cwd: '/tmp',
				type: 'claude-code',
				modelSource: 'ep-ollama:qwen3:latest',
			});

			expect(sentPayload.runOn).toEqual({ ...QWEN, contextTokens: 262_144 });
		});

		it('sends the context it is given, and reports the target in JSON', async () => {
			await createAgent('Agent', {
				cwd: '/tmp',
				type: 'codex',
				modelSource: 'ep-ollama:qwen3:latest',
				modelSourceContext: '131072',
				json: true,
			});

			const target = { ...QWEN, contextTokens: 131_072 };
			expect(sentPayload.runOn).toEqual(target);
			expect(JSON.parse(consoleSpy.mock.calls[0][0])).toMatchObject({
				success: true,
				runOn: target,
			});
		});

		it.each([[{ modelSource: 'provider' }], [{}]])(
			'sends no target for the provider (%j): it is the absence of one',
			async (flags) => {
				await createAgent('Agent', { cwd: '/tmp', type: 'claude-code', ...flags, json: true });

				expect(sentPayload).not.toHaveProperty('runOn');
				expect(JSON.parse(consoleSpy.mock.calls[0][0])).not.toHaveProperty('runOn');
				expect(processExitSpy).not.toHaveBeenCalled();
			}
		);

		it.each([
			['a spelling that is not a target', { modelSource: 'qwen3' }, '--model-source:'],
			['a source id that names nothing', { modelSource: 'ep-typo:qwen3' }, 'No source has the id'],
			[
				'a context under the agent minimum',
				{ modelSource: 'ep-ollama:qwen3', modelSourceContext: '8192' },
				'at least 40960 tokens',
			],
			['a context with no target', { modelSourceContext: '65536' }, 'Pass --model-source'],
			[
				'a gateway beside a source target',
				{ modelSource: 'ep-ollama:qwen3', gatewayUrl: 'http://127.0.0.1:8787' },
				'--gateway-url: Not applied while the model source is a Local Models source',
			],
		])('refuses %s before it reaches the app', async (_name, flags, expected) => {
			await createAgent('Bad', { cwd: '/tmp', type: 'claude-code', ...flags });

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining(expected));
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('refuses a source for a provider with no recipe, with the reason, in JSON', async () => {
			await createAgent('Bad', {
				cwd: '/tmp',
				type: 'gemini-cli',
				modelSource: 'ep-ollama:qwen3',
				json: true,
			});

			const parsed = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(parsed.success).toBe(false);
			expect(parsed.error).toContain('speaks only the Gemini API');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	// `--model auto`: the Auto choice of the New Agent model picker. Stored as
	// the word, and only for a provider Auto can act on.
	describe('--model auto', () => {
		let sentPayload: Record<string, unknown>;

		beforeEach(() => {
			sentPayload = {};
			vi.mocked(readHarnessTierDefaults).mockReturnValue({});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((payload) => {
						sentPayload = payload;
						return Promise.resolve({
							type: 'create_session_result',
							success: true,
							sessionId: 'auto-1',
						});
					}),
				};
				return action(mockClient as never);
			});
		});

		/** Run a call that must be refused before it reaches the app. */
		async function refused(flags: Parameters<typeof createAgent>[1]) {
			processExitSpy.mockImplementation(() => {
				throw new Error('process.exit');
			});
			await expect(createAgent('Bad', flags)).rejects.toThrow('process.exit');
			expect(withMaestroClient).not.toHaveBeenCalled();
		}

		it.each(['auto', 'Auto'])('sends %s as the word auto for claude-code', async (model) => {
			await createAgent('Agent', { cwd: '/tmp', type: 'claude-code', model });

			expect(sentPayload.customModel).toBe('auto');
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('leaves a named model as it was typed', async () => {
			await createAgent('Agent', { cwd: '/tmp', type: 'claude-code', model: 'Opus' });

			expect(sentPayload.customModel).toBe('Opus');
			expect(readHarnessTierDefaults).not.toHaveBeenCalled();
		});

		it('refuses it by name for a provider Auto cannot act on', async () => {
			await refused({ cwd: '/tmp', type: 'opencode', model: 'auto' });

			expect(formatError).toHaveBeenCalledWith(
				expect.stringMatching(/^--model auto: Auto would change nothing for this agent/)
			);
		});

		it('refuses it as JSON with --json', async () => {
			await refused({ cwd: '/tmp', type: 'opencode', model: 'auto', json: true });

			expect(JSON.parse(consoleSpy.mock.calls[0][0])).toEqual({
				success: false,
				error: expect.stringMatching(/^--model auto: /),
			});
		});

		it('allows it for that provider when a harness default maps a tier', async () => {
			vi.mocked(readHarnessTierDefaults).mockReturnValue({
				opencode: { medium: { type: 'provider-model', model: 'some-model' } },
			});

			await createAgent('Agent', { cwd: '/tmp', type: 'opencode', model: 'auto' });

			expect(sentPayload.customModel).toBe('auto');
			expect(processExitSpy).not.toHaveBeenCalled();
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

	describe('group defaults', () => {
		const GROUP = {
			id: 'group-1',
			name: 'Work',
			emoji: '💼',
			collapsed: false,
			defaults: {
				toolType: 'codex',
				projectRoot: '/work/api',
				customModel: 'gpt-5',
				sessionSshRemoteConfig: { enabled: false, remoteId: null },
			},
		};
		let sentPayload: Record<string, unknown>;

		beforeEach(() => {
			sentPayload = {};
			vi.mocked(resolveGroupId).mockImplementation((id: string) => id);
			vi.mocked(readGroups).mockReturnValue([GROUP] as never);
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((payload) => {
						sentPayload = payload;
						return Promise.resolve({
							type: 'create_session_result',
							success: true,
							sessionId: 'id-1',
							seededFromGroup: 'group-1',
							skipped: ['Model Source: the source is on this machine'],
						});
					}),
				};
				return action(mockClient as never);
			});
		});

		it('sends the resolved group id, so the app can seed from it', async () => {
			vi.mocked(resolveGroupId).mockReturnValue('group-1');

			await createAgent('Agent', { cwd: '/tmp', type: 'codex', group: 'group-' });

			expect(resolveGroupId).toHaveBeenCalledWith('group-');
			expect(sentPayload.groupId).toBe('group-1');
			expect(sentPayload).not.toHaveProperty('seedFromGroup');
		});

		it('reports the group it seeded from in JSON, and what it left out', async () => {
			await createAgent('Agent', { cwd: '/tmp', type: 'codex', group: 'group-1', json: true });

			expect(JSON.parse(consoleSpy.mock.calls[0][0])).toMatchObject({
				success: true,
				seededFromGroup: 'group-1',
				seedSkipped: ['Model Source: the source is on this machine'],
			});
		});

		it('reports no group when the agent was not seeded', async () => {
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockResolvedValue({
						type: 'create_session_result',
						success: true,
						sessionId: 'id-2',
					}),
				};
				return action(mockClient as never);
			});

			await createAgent('Agent', { cwd: '/tmp', type: 'codex', json: true });

			const printed = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(printed.seededFromGroup).toBeNull();
			expect(printed).not.toHaveProperty('seedSkipped');
		});

		it('says so in the human output, and names what was not applied', async () => {
			await createAgent('Agent', { cwd: '/tmp', type: 'codex', group: 'group-1' });

			const lines = consoleSpy.mock.calls.map((call) => String(call[0]));
			expect(lines).toContainEqual(expect.stringContaining('Group defaults: from "Work"'));
			expect(lines).toContainEqual(
				expect.stringContaining('Not applied: Model Source: the source is on this machine')
			);
		});

		it('sends seedFromGroup: false for --no-group-defaults', async () => {
			await createAgent('Agent', {
				cwd: '/tmp',
				type: 'codex',
				group: 'group-1',
				groupDefaults: false,
			});

			expect(sentPayload.groupId).toBe('group-1');
			expect(sentPayload.seedFromGroup).toBe(false);
		});

		it('does not send a refusal to seed when there is no group', async () => {
			await createAgent('Agent', { cwd: '/tmp', type: 'codex', groupDefaults: false });

			expect(sentPayload).not.toHaveProperty('seedFromGroup');
		});

		it("takes the group's provider when --type was not typed", async () => {
			await createAgent('Agent', {
				cwd: '/tmp',
				type: 'claude-code',
				typeExplicit: false,
				group: 'group-1',
			});

			expect(sentPayload.toolType).toBe('codex');
		});

		it("keeps the provider that was typed, over the group's", async () => {
			await createAgent('Agent', {
				cwd: '/tmp',
				type: 'claude-code',
				typeExplicit: true,
				group: 'group-1',
			});

			expect(sentPayload.toolType).toBe('claude-code');
		});

		it('keeps the default provider when --no-group-defaults is given', async () => {
			await createAgent('Agent', {
				cwd: '/tmp',
				type: 'claude-code',
				typeExplicit: false,
				group: 'group-1',
				groupDefaults: false,
			});

			expect(sentPayload.toolType).toBe('claude-code');
		});

		it("uses the group's working directory when --cwd is not given", async () => {
			await createAgent('Agent', { type: 'codex', group: 'group-1' });

			// A local group directory is made absolute with this machine's rules,
			// so on Windows `/work/api` gains the current drive.
			expect(sentPayload.cwd).toBe(path.resolve('/work/api'));
		});

		it('prefers --cwd to the group working directory', async () => {
			await createAgent('Agent', { cwd: '/tmp/mine', type: 'codex', group: 'group-1' });

			expect(sentPayload.cwd).toBe('/tmp/mine');
		});

		it('passes a remote working directory as stored, not made absolute', async () => {
			vi.mocked(readGroups).mockReturnValue([
				{
					...GROUP,
					defaults: {
						projectRoot: 'work/api',
						sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
					},
				},
			] as never);

			await createAgent('Agent', { type: 'claude-code', group: 'group-1' });

			expect(sentPayload.cwd).toBe('work/api');
		});

		it('refuses a create with no --cwd and no group working directory', async () => {
			vi.mocked(readGroups).mockReturnValue([
				{ ...GROUP, defaults: { customModel: 'x' } },
			] as never);

			await createAgent('Agent', { type: 'codex', group: 'group-1' });

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('No working directory'));
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('refuses a create with no --cwd and no group at all', async () => {
			await createAgent('Agent', { type: 'codex' });

			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('--cwd'));
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('refuses a group that does not exist', async () => {
			vi.mocked(resolveGroupId).mockImplementation(() => {
				throw new Error('Group not found: nope');
			});

			await createAgent('Agent', { cwd: '/tmp', type: 'codex', group: 'nope' });

			expect(formatError).toHaveBeenCalledWith('Group not found: nope');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it("lays --ssh-cwd and --sync-history-to-remote over the group's remote", async () => {
			vi.mocked(readGroups).mockReturnValue([
				{
					...GROUP,
					defaults: { sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' } },
				},
			] as never);

			await createAgent('Agent', {
				cwd: '/tmp',
				type: 'codex',
				group: 'group-1',
				sshCwd: '/srv/app',
				syncHistoryToRemote: 'true',
			});

			expect(sentPayload.sessionSshRemoteConfig).toEqual({
				enabled: true,
				remoteId: 'remote-1',
				workingDirOverride: '/srv/app',
				syncHistory: true,
			});
		});

		it('still requires --ssh-remote for --sync-history-to-remote when the group has none', async () => {
			await createAgent('Agent', {
				cwd: '/tmp',
				type: 'codex',
				group: 'group-1',
				syncHistoryToRemote: 'true',
			});

			expect(formatError).toHaveBeenCalledWith(
				expect.stringContaining('--sync-history-to-remote requires --ssh-remote')
			);
		});

		it('does not read the stored groups for a create with no --group', async () => {
			await createAgent('Agent', { cwd: '/tmp', type: 'codex' });

			expect(readGroups).not.toHaveBeenCalled();
			expect(resolveGroupId).not.toHaveBeenCalled();
		});
	});
});

// The New Agent dialog has a Peers tab; `create-agent` had no peer flag, so an
// agent could not be created with its team. The rows are written after the
// create, through the message `update-agent --peer` sends.
describe('create-agent command: peers', () => {
	let consoleSpy: MockInstance;
	let consoleErrorSpy: MockInstance;
	let processExitSpy: MockInstance;

	/** Answer the create, then the peer write, recording both messages. */
	function mockCreate(peerResult: Record<string, unknown> = { success: true }) {
		const sent: Array<Record<string, unknown>> = [];
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({
				sendCommand: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
					sent.push(payload);
					return Promise.resolve(
						payload.type === 'create_session'
							? { type: 'create_session_result', success: true, sessionId: 'new-id-123' }
							: peerResult
					);
				}),
			} as never)
		);
		return sent;
	}

	beforeEach(() => {
		vi.clearAllMocks();
		consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
	});

	it('creates the agent, then writes its peers through the update-agent message', async () => {
		const sent = mockCreate();

		await createAgent('Lead', {
			cwd: '/tmp/project',
			type: 'claude-code',
			peer: ['scout:rw'],
			peerNote: ['scout:reads the logs'],
			groupPeers: 'r',
			json: true,
		});

		expect(sent.map((message) => message.type)).toEqual([
			'create_session',
			'update_session_config',
		]);
		expect(sent[1]).toEqual({
			type: 'update_session_config',
			sessionId: 'new-id-123',
			configPatch: {
				peerAgentEdits: {
					upsert: [{ sessionId: 'agent-scout', read: true, write: true }],
					notes: [{ sessionId: 'agent-scout', description: 'reads the logs' }],
				},
				groupPeerAccess: { read: true, write: false },
			},
		});
		expect(JSON.parse(String(consoleSpy.mock.calls[0][0]))).toMatchObject({
			success: true,
			agentId: 'new-id-123',
			peers: { groupPeerAccess: { read: true, write: false } },
		});
		expect(processExitSpy).not.toHaveBeenCalled();
	});

	it('sends no second message when no peer flag was passed', async () => {
		const sent = mockCreate();
		await createAgent('Solo', { cwd: '/tmp/project', type: 'claude-code', peer: [] });
		expect(sent.map((message) => message.type)).toEqual(['create_session']);
	});

	it('creates nothing when a peer flag is misspelled or names no agent', async () => {
		const sent = mockCreate();

		await createAgent('Lead', { cwd: '/tmp/project', type: 'claude-code', peer: ['scout'] });
		await createAgent('Lead', { cwd: '/tmp/project', type: 'claude-code', peer: ['ghost:rw'] });

		// The flag is read before the create, so a typo costs no agent.
		expect(sent).toEqual([]);
		expect(processExitSpy).toHaveBeenCalledWith(1);
		expect(formatError).toHaveBeenCalledWith(expect.stringContaining('--peer expects'));
		expect(formatError).toHaveBeenCalledWith('Agent not found: ghost');
	});

	it('says the agent exists when the app refuses its peers, and exits non-zero', async () => {
		mockCreate({ success: false, error: 'A peer must be another live agent.' });

		await createAgent('Lead', {
			cwd: '/tmp/project',
			type: 'claude-code',
			peer: ['scout:rw'],
			json: true,
		});

		const out = JSON.parse(String(consoleSpy.mock.calls[0][0]));
		expect(out).toMatchObject({ success: false, agentId: 'new-id-123' });
		// Both halves: what was made, and what was not.
		expect(out.error).toContain('new-id-123');
		expect(out.error).toContain('A peer must be another live agent.');
		expect(processExitSpy).toHaveBeenCalledWith(1);
		expect(consoleErrorSpy).not.toHaveBeenCalled();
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
			seededFromGroup: null,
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

	it('refuses an unknown value before calling the bridge', async () => {
		await createAgent('Hermes Bad', {
			cwd: '/tmp/project',
			type: 'hermes',
			controlMode: 'sdk',
		});

		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(processExitSpy).toHaveBeenCalledWith(1);
		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('--control-mode expects current or native, got "sdk"')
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
		expect(lastJson().notices).toEqual([expect.stringContaining('Native control is local-only')]);
	});

	it.each([
		['--cyber-access-program', { cyberAccessProgram: 'standard' }],
		['--codex-transport', { codexTransport: 'app-server' }],
		['--provider-path', { providerPath: '/custom/bin/codex' }],
		['--focus', { focus: true }],
		['--gateway-url', { gatewayUrl: 'http://127.0.0.1:8080' }],
		['--model-source', { modelSource: 'maestro-server:qwen' }],
		['peer flags', { peer: ['Reviewer:r'] }],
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

	it('sends a --station group as typed, without resolving it or seeding from it here', async () => {
		await createAgent('Station Agent', {
			cwd: '/srv/project',
			type: 'codex',
			station: 'paired:office-mac',
			group: 'host-group-id',
			json: true,
		});

		expect(resolveGroupId).not.toHaveBeenCalled();
		expect(sentPayload).toMatchObject({
			action: 'create-agent',
			peer: 'paired:office-mac',
			createInput: { groupId: 'host-group-id', cwd: '/srv/project' },
		});
	});
});
