/**
 * Tests for the Cue Spawn Builder.
 *
 * Verifies spawn spec construction: agent definition lookup, arg building,
 * config overrides, SSH wrapping, and prompt appending.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CueExecutionConfig } from '../../../main/cue/cue-executor';
import type { CueEvent, CueSubscription } from '../../../main/cue/cue-types';
import type { SessionInfo } from '../../../shared/types';
import type { TemplateContext } from '../../../shared/templateVariables';
import type * as AgentArgs from '../../../shared/maestro-lib/launch/agent-args';
import { getAgentDefinition as realDefinition } from '../../../shared/maestro-lib/providers/definitions';
import { getAgentCapabilities as realCapabilities } from '../../../shared/maestro-lib/providers/capabilities';

// ─── Mocks ───────────────────────────────────────────────────────────────────

const mockGetAgentDefinition = vi.fn();
const mockGetAgentCapabilities = vi.fn(() => ({
	supportsResume: true,
	supportsReadOnlyMode: true,
	supportsJsonOutput: true,
	supportsSessionId: true,
	supportsImageInput: false,
	supportsImageInputOnResume: false,
	supportsSlashCommands: true,
	supportsSessionStorage: true,
	supportsCostTracking: true,
	supportsContextUsage: true,
	supportsThinking: false,
	supportsStdin: false,
	supportsRawStdin: false,
	supportsModelSelection: false,
	supportsModelDiscovery: false,
	supportsBatchMode: true,
	supportsYoloMode: true,
	supportsExitCodes: true,
	supportsWorkingDir: false,
}));

vi.mock('../../../main/agents', () => ({
	getAgentDefinition: (...args: unknown[]) => mockGetAgentDefinition(...args),
	getAgentCapabilities: (...args: unknown[]) => mockGetAgentCapabilities(...args),
}));

const mockBuildAgentArgs = vi.fn<typeof AgentArgs.buildAgentArgs>(() => ['--print', '--verbose']);
const mockApplyOverrides = vi.fn<typeof AgentArgs.applyAgentConfigOverrides>((_agent, args) => ({
	args,
	effectiveCustomEnvVars: undefined,
	customArgsSource: 'none' as const,
	customEnvSource: 'none' as const,
	modelSource: 'default' as const,
}));

vi.mock('../../../shared/maestro-lib/launch/agent-args', async (importOriginal) => ({
	...(await importOriginal<typeof AgentArgs>()),
	buildAgentArgs: (...args: Parameters<typeof AgentArgs.buildAgentArgs>) =>
		mockBuildAgentArgs(...args),
	applyAgentConfigOverrides: (...args: Parameters<typeof AgentArgs.applyAgentConfigOverrides>) =>
		mockApplyOverrides(...args),
}));

const mockWrapSpawnWithSsh = vi.fn();
vi.mock('../../../shared/maestro-lib/launch/ssh-spawn-wrapper', async () => {
	const actual = await vi.importActual<
		typeof import('../../../shared/maestro-lib/launch/ssh-spawn-wrapper')
	>('../../../shared/maestro-lib/launch/ssh-spawn-wrapper');
	return {
		...actual,
		wrapSpawnWithSsh: (...args: unknown[]) => mockWrapSpawnWithSsh(...args),
	};
});

const mockPluginsEnabled = vi.fn(() => false);
const mockActivePluginManager = vi.fn(() => null as unknown);
vi.mock('../../../main/plugins/plugin-manager-singleton', () => ({
	isPluginsFeatureEnabled: () => mockPluginsEnabled(),
	getActivePluginManager: () => mockActivePluginManager(),
}));

// Keep real in-memory identities and pure argument builders, but never write a
// proof to the host's temp directory or resolve its installed CLI.
vi.mock('../../../main/plugins/plugin-tool-run-identity', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../main/plugins/plugin-tool-run-identity')>();
	const { join } = await import('node:path');
	return {
		...actual,
		pluginToolRunIdentity: new actual.PluginToolRunIdentity(),
		createPluginRunProofFile: vi.fn(() => join('fixtures', 'maestro-plugin-run-fixture', 'proof')),
		removePluginRunProofFile: vi.fn(),
	};
});
vi.mock('../../../shared/plugins/mcp-agent-config', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../shared/plugins/mcp-agent-config')>();
	return {
		...actual,
		buildMcpInjection: vi.fn(actual.buildMcpInjection),
		mergeMcpInjectionArgs: vi.fn(actual.mergeMcpInjectionArgs),
	};
});
vi.mock('../../../main/cue/cue-cli-executor', () => ({
	resolveMaestroCliScriptPath: vi.fn(() => 'fixture-maestro-cli.js'),
}));
vi.mock('../../../main/utils/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Mock the Claude token-source resolver's leaf dependencies so the maestro-p
// binary reads as present and config-dir resolution is deterministic. The
// resolver itself (resolveClaudeSpawnMode / applyClaudeSpawnDecision) and
// getClaudeTokenMode run for real, so these tests exercise the actual
// command/arg/env rewrite produced inside buildSpawnSpec.
vi.mock('../../../main/utils/sentry', () => ({
	captureException: vi.fn(async () => undefined),
}));
vi.mock('../../../main/agents/claude-usage-startup', () => ({
	getMaestroPBinPath: () => '/bundled/maestro-p.js',
	isMaestroPBinaryPath: (p: string | null | undefined) => !!p && p.includes('maestro-p'),
}));
// A resolved remote is probed for maestro-p before the token mode is chosen.
vi.mock('../../../main/agents/probeRemoteMaestroP', () => ({
	ensureRemoteMaestroPProbed: vi.fn(async () => true),
}));
// The token proxy's launch check reads its port from the data dir and can bind
// a socket; these tests decide the answer instead.
const mockEnsureTokenProxyForGateway = vi.hoisted(() =>
	vi.fn(
		async (_gatewayUrl: string): Promise<{ ok: true } | { ok: false; error: string }> => ({
			ok: true,
		})
	)
);
// The launch URL is the stored gateway unless it is the Maestro proxy, which
// only the service (it knows the port) can tell.
const mockTokenProxyLaunchGatewayUrl = vi.hoisted(() =>
	vi.fn(async (_agentId: string | undefined, gatewayUrl: string | undefined) => gatewayUrl)
);
vi.mock('../../../main/local-models/proxy/service', () => ({
	ensureTokenProxyForGateway: mockEnsureTokenProxyForGateway,
	tokenProxyLaunchGatewayUrl: mockTokenProxyLaunchGatewayUrl,
}));
vi.mock('../../../main/stores/claudeUsageStore', () => ({
	getSnapshot: () => null,
	resolveConfigDirKey: () => 'test-config-key',
}));
vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	// Make the resolved maestro-p script read as present; leave every other fs
	// function untouched so the rest of the import graph behaves normally. No
	// app.asar: a dev layout, as a desktop main process (which sets
	// process.resourcesPath) never looks for one beside maestro-p.
	return { ...actual, existsSync: (p: unknown) => !String(p).includes('app.asar') };
});

// Real platform detection, but `isWindows` is a spy so the system-prompt tests
// can pin the non-Windows (inline flag) branch on every CI host.
vi.mock('../../../shared/platformDetection', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../shared/platformDetection')>();
	return { ...actual, isWindows: vi.fn(actual.isWindows) };
});

// Must import after mocks
import { buildSpawnSpec } from '../../../main/cue/cue-spawn-builder';
import {
	configureAgentRunOn,
	resetAgentRunOnForTests,
	type AgentRunOnDeps,
} from '../../../main/local-models/run-on';
import { MODEL_SERVER_ENDPOINT_ID } from '../../../shared/local-models/model-server';
import { RUN_ON_PLACEHOLDER_KEY } from '../../../shared/local-models/run-on';
import {
	pluginToolRunIdentity,
	createPluginRunProofFile,
	removePluginRunProofFile,
} from '../../../main/plugins/plugin-tool-run-identity';
import { buildMcpInjection, mergeMcpInjectionArgs } from '../../../shared/plugins/mcp-agent-config';
import { resolveMaestroCliScriptPath } from '../../../main/cue/cue-cli-executor';
import { logger } from '../../../main/utils/logger';
import { captureException } from '../../../main/utils/sentry';
import { embedSystemPromptInPrompt } from '../../../shared/embeddedSystemPrompt';
import * as platformDetection from '../../../shared/platformDetection';
import { ensureRemoteMaestroPProbed } from '../../../main/agents/probeRemoteMaestroP';
import { isolateAgentEnv } from '../../helpers/agentEnvIsolation';

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * An SSH store holding the remotes these tests point at. The launch plan
 * resolves the remote before wrapping, so an empty list is now an error.
 */
function sshStoreWithRemotes() {
	const remote = (id: string) => ({
		id,
		name: `Remote ${id}`,
		host: `${id}.example.com`,
		port: 22,
		username: 'dev',
		privateKeyPath: '',
		enabled: true,
	});
	return { getSshRemotes: vi.fn(() => [remote('remote-1'), remote('r1')]) };
}

const defaultAgentDef = {
	id: 'claude-code',
	name: 'Claude Code',
	binaryName: 'claude',
	command: 'claude',
	args: ['--print', '--verbose'],
};

function createConfig(overrides: Partial<CueExecutionConfig> = {}): CueExecutionConfig {
	return {
		runId: 'run-1',
		session: {
			id: 'session-1',
			name: 'Test',
			toolType: 'claude-code',
			cwd: '/projects/test',
			projectRoot: '/projects/test',
		} as SessionInfo,
		subscription: {
			name: 'test-sub',
			event: 'file.changed',
			enabled: true,
			prompt: 'test',
		} as CueSubscription,
		event: {
			id: 'evt-1',
			type: 'file.changed',
			timestamp: '2026-01-01T00:00:00.000Z',
			triggerName: 'test',
			payload: {},
		} as CueEvent,
		promptPath: 'test prompt',
		toolType: 'claude-code',
		projectRoot: '/projects/test',
		templateContext: {} as TemplateContext,
		timeoutMs: 30000,
		onLog: vi.fn(),
		...overrides,
	};
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('cue-spawn-builder', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(createPluginRunProofFile).mockReset();
		vi.mocked(removePluginRunProofFile).mockReset();
		vi.mocked(buildMcpInjection).mockReset();
		vi.mocked(mergeMcpInjectionArgs).mockReset();
		vi.mocked(resolveMaestroCliScriptPath).mockReset();
		mockPluginsEnabled.mockReturnValue(false);
		mockActivePluginManager.mockReturnValue(null);
		mockGetAgentDefinition.mockReturnValue(defaultAgentDef);
		// The spec env spreads process.env, so an ambient MAESTRO_CLAUDE_BIN
		// (leaked when these tests run inside a maestro/claude agent) would bleed
		// into specs and trip the "maestro-p disabled -> undefined" assertion.
		// Clear it so the suite asserts only what the builder itself injects.
		vi.stubEnv('MAESTRO_CLAUDE_BIN', undefined as unknown as string);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	describe('buildSpawnSpec', () => {
		describe('opt-in prompt-file plans', () => {
			isolateAgentEnv();
			beforeEach(() => {
				mockGetAgentDefinition.mockReturnValue({
					...defaultAgentDef,
					id: 'grok',
					command: 'grok',
					binaryName: 'grok',
					promptFile: { format: 'acp-json', exclusivePromptFlags: ['-p', '--prompt-file'] },
					promptFileArgs: (file: string) => ['--prompt-file', file],
				});
			});

			afterEach(() => {
				mockWrapSpawnWithSsh.mockReset();
			});

			it.each([false, true])('preserves composed and empty bytes with SSH=%s', async (remote) => {
				const store = sshStoreWithRemotes();
				const selected = store.getSshRemotes()[0];
				store.getSshRemotes.mockReturnValue([selected]);
				if (remote)
					vi.mocked(ensureRemoteMaestroPProbed).mockImplementationOnce(async () => {
						selected.host = 'replacement.invalid';
						return true;
					});
				mockWrapSpawnWithSsh.mockImplementation(async (input, _config, snapshot) => ({
					command: 'ssh',
					args: ['dev@remote-1.example.com'],
					cwd: '/fixture-client',
					sshStdinScript: 'fixture script',
					sshRemoteUsed: snapshot.getSshRemotes()[0],
				}));
				for (const prompt of ['', 'quoted "λ"\r\n' + 'large '.repeat(7000)]) {
					const config = createConfig({
						toolType: 'grok',
						customPath: '/fixture/grok',
						customModel: 'fixture-model',
						customEnvVars: { GROK_HOME: '/fixture/account' },
						...(prompt ? { appendSystemPrompt: 'SYSTEM' } : {}),
						...(remote
							? { sshRemoteConfig: { enabled: true, remoteId: 'remote-1' }, sshStore: store }
							: {}),
					});
					const result = await buildSpawnSpec(config, prompt);
					if (!result.ok) throw new Error(result.message);
					const artifact = result.spec.promptArtifact!;
					expect(artifact).toMatchObject({
						owner: remote ? 'remote' : 'local',
						encoding: 'utf8',
						mode: 0o600,
						flag: 'wx',
						cleanup: 'turn',
						content: JSON.stringify({
							type: 'acp',
							content: [
								{ type: 'text', text: prompt ? embedSystemPromptInPrompt('SYSTEM', prompt) : '' },
							],
						}),
					});
					expect(result.spec.stdinPrompt).toBeUndefined();
					if (remote) {
						const [input, , snapshot] = mockWrapSpawnWithSsh.mock.lastCall!;
						expect(input).toMatchObject({
							command: '/fixture/grok',
							agentBinaryName: '/fixture/grok',
							cwd: config.projectRoot,
							prompt: undefined,
							promptArtifact: artifact,
							customEnvVars: { GROK_HOME: '/fixture/account' },
						});
						expect(input.args.slice(-2)).toEqual(['--prompt-file', artifact.path]);
						expect(artifact.sshRemoteId).toBe('remote-1');
						// Mutation while the probe awaits cannot retarget this launch.
						if (!prompt) expect(snapshot.getSshRemotes()[0].host).toBe('remote-1.example.com');
					} else {
						expect(result.spec.args.slice(-2)).toEqual(['--prompt-file', artifact.path]);
						expect(result.spec).toMatchObject({
							command: '/fixture/grok',
							env: { GROK_HOME: '/fixture/account' },
						});
					}
				}
				expect(mockWrapSpawnWithSsh).toHaveBeenCalledTimes(remote ? 2 : 0);
			});

			it.each(['competing source', 'wrapper failure'])(
				'refuses %s without text fallback',
				async (failure) => {
					if (failure === 'competing source')
						mockBuildAgentArgs.mockReturnValueOnce(['-p', 'PRIVATE']);
					else mockWrapSpawnWithSsh.mockRejectedValueOnce(new Error('/private/file: PRIVATE'));
					const result = await buildSpawnSpec(
						createConfig({
							toolType: 'grok',
							sshRemoteConfig: { enabled: true, remoteId: 'r1' },
							sshStore: sshStoreWithRemotes(),
						}),
						'PRIVATE'
					);
					expect(result).toEqual({
						ok: false,
						message:
							failure === 'competing source'
								? 'Prompt-file delivery conflicts with another prompt source in the launch arguments.'
								: 'Remote prompt preparation unavailable.',
					});
					expect(mockBuildAgentArgs).toHaveBeenCalledTimes(1);
					expect(mockWrapSpawnWithSsh).toHaveBeenCalledTimes(
						failure === 'competing source' ? 0 : 1
					);
				}
			);
		});

		describe('plugin proof preparation ownership', () => {
			const privatePrompt = 'PRIVATE Cue prompt with credentials';
			const privateError = new Error(`PRIVATE filesystem details: ${privatePrompt}`);

			beforeEach(() => {
				mockPluginsEnabled.mockReturnValue(true);
				mockActivePluginManager.mockReturnValue({ getContributions: () => ({ tools: [{}] }) });
				vi.spyOn(pluginToolRunIdentity, 'issue');
				vi.spyOn(pluginToolRunIdentity, 'revoke');
			});

			afterEach(() => {
				// Also release identities if an assertion fails before executor handoff.
				for (const issued of vi.mocked(pluginToolRunIdentity.issue).mock.results) {
					if (issued.type === 'return') pluginToolRunIdentity.revoke(issued.value);
				}
				vi.restoreAllMocks();
			});

			it.each(['proof file', 'CLI path', 'injection', 'argument merge', 'environment merge'])(
				'revokes its identity and removes any owned proof when %s preparation fails',
				async (stage) => {
					const fail = () => {
						throw privateError;
					};
					if (stage === 'proof file')
						vi.mocked(createPluginRunProofFile).mockImplementationOnce(fail);
					if (stage === 'CLI path')
						vi.mocked(resolveMaestroCliScriptPath).mockImplementationOnce(fail);
					if (stage === 'injection') vi.mocked(buildMcpInjection).mockImplementationOnce(fail);
					if (stage === 'argument merge')
						vi.mocked(mergeMcpInjectionArgs).mockImplementationOnce(fail);
					if (stage === 'environment merge') {
						vi.mocked(buildMcpInjection).mockReturnValueOnce({
							globalArgs: [],
							files: [],
							get env() {
								throw privateError;
							},
						});
					}
					const config = createConfig({ enableMaestroP: false });
					const result = await buildSpawnSpec(config, privatePrompt);
					const token = vi.mocked(pluginToolRunIdentity.issue).mock.results[0].value;
					expect(pluginToolRunIdentity.issue).toHaveBeenCalledExactlyOnceWith('session-1', 90000);
					expect(createPluginRunProofFile).toHaveBeenCalledExactlyOnceWith(token, 90000);
					expect(pluginToolRunIdentity.revoke).toHaveBeenCalledExactlyOnceWith(token);
					expect(pluginToolRunIdentity.resolve(token).callerAgentId).toBeNull();
					if (stage === 'proof file') {
						expect(removePluginRunProofFile).not.toHaveBeenCalled();
					} else {
						expect(removePluginRunProofFile).toHaveBeenCalledExactlyOnceWith(
							vi.mocked(createPluginRunProofFile).mock.results[0].value
						);
					}
					expect(result).toEqual({ ok: false, message: 'Plugin tool preparation unavailable.' });
					expect(config.onLog).not.toHaveBeenCalled();
					// The failure is reported, but only by class: never the private message.
					expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
						'Plugin tool preparation failed (Error)',
						'[PluginRunIdentity]'
					);
					expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(Error), {
						operation: 'cue:pluginToolPreparation',
						errorName: 'Error',
						errorCode: undefined,
					});
					expect(
						JSON.stringify([
							vi.mocked(logger.warn).mock.calls,
							vi.mocked(captureException).mock.calls.map(([e, extra]) => [String(e), extra]),
						])
					).not.toContain('PRIVATE');
					expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
				}
			);

			it.each([false, true])(
				'releases an unused file injection (cleanup failure: %s)',
				async (cleanupFails) => {
					vi.mocked(buildMcpInjection).mockReturnValueOnce({
						globalArgs: ['--unused-injection'],
						env: { UNUSED_PLUGIN_ENV: 'unused' },
						files: [{ path: 'unused-config.json', content: privatePrompt }],
					});
					if (cleanupFails) {
						vi.mocked(removePluginRunProofFile).mockImplementationOnce(() => {
							throw privateError;
						});
					}
					const result = await buildSpawnSpec(
						createConfig({ enableMaestroP: false }),
						'public prompt'
					);
					const token = vi.mocked(pluginToolRunIdentity.issue).mock.results[0].value;
					expect(result.ok).toBe(true);
					if (!result.ok) throw new Error('Expected a usable spec without plugin injection');
					expect(result.spec.pluginRunToken).toBeUndefined();
					expect(result.spec.pluginRunProofFile).toBeUndefined();
					expect(result.spec.args).toEqual(['--print', '--verbose', '--', 'public prompt']);
					expect(result.spec.env.UNUSED_PLUGIN_ENV).toBeUndefined();
					expect(mergeMcpInjectionArgs).not.toHaveBeenCalled();
					expect(pluginToolRunIdentity.revoke).toHaveBeenCalledExactlyOnceWith(token);
					expect(pluginToolRunIdentity.resolve(token).callerAgentId).toBeNull();
					expect(removePluginRunProofFile).toHaveBeenCalledExactlyOnceWith(
						vi.mocked(createPluginRunProofFile).mock.results[0].value
					);
					if (cleanupFails) {
						expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
							'Could not remove plugin run proof file',
							'[PluginRunIdentity]'
						);
					} else expect(logger.warn).not.toHaveBeenCalled();
					expect(
						JSON.stringify([result.spec.args, vi.mocked(logger.warn).mock.calls])
					).not.toContain(privatePrompt);
				}
			);

			it('keeps the fixed refusal when removing a failed injection proof also throws', async () => {
				vi.mocked(buildMcpInjection).mockImplementationOnce(() => {
					throw privateError;
				});
				vi.mocked(removePluginRunProofFile).mockImplementationOnce(() => {
					throw privateError;
				});
				const result = await buildSpawnSpec(createConfig({ enableMaestroP: false }), privatePrompt);
				const token = vi.mocked(pluginToolRunIdentity.issue).mock.results[0].value;
				expect(result).toEqual({ ok: false, message: 'Plugin tool preparation unavailable.' });
				expect(pluginToolRunIdentity.revoke).toHaveBeenCalledExactlyOnceWith(token);
				expect(pluginToolRunIdentity.resolve(token).callerAgentId).toBeNull();
				expect(removePluginRunProofFile).toHaveBeenCalledExactlyOnceWith(
					vi.mocked(createPluginRunProofFile).mock.results[0].value
				);
				expect(vi.mocked(logger.warn).mock.calls).toEqual([
					['Plugin tool preparation failed (Error)', '[PluginRunIdentity]'],
					['Could not remove plugin run proof file', '[PluginRunIdentity]'],
				]);
			});

			it('transfers a successful proof to its caller without revoking or removing it', async () => {
				const result = await buildSpawnSpec(
					createConfig({ enableMaestroP: false }),
					'public prompt'
				);
				expect(result.ok).toBe(true);
				if (!result.ok) throw new Error('Expected proof ownership transfer');
				expect(pluginToolRunIdentity.resolve(result.spec.pluginRunToken).callerAgentId).toBe(
					'session-1'
				);
				expect(result.spec.pluginRunProofFile).toBe(
					vi.mocked(createPluginRunProofFile).mock.results[0].value
				);
				expect(pluginToolRunIdentity.revoke).not.toHaveBeenCalled();
				expect(removePluginRunProofFile).not.toHaveBeenCalled();
			});

			it('never issues or removes a proof when plugin injection is disabled', async () => {
				mockPluginsEnabled.mockReturnValue(false);
				const result = await buildSpawnSpec(
					createConfig({ enableMaestroP: false }),
					'public prompt'
				);
				expect(result.ok).toBe(true);
				if (!result.ok) throw new Error('Expected ordinary launch spec');
				expect(result.spec.pluginRunToken).toBeUndefined();
				expect(result.spec.pluginRunProofFile).toBeUndefined();
				expect(pluginToolRunIdentity.issue).not.toHaveBeenCalled();
				expect(pluginToolRunIdentity.revoke).not.toHaveBeenCalled();
				expect(createPluginRunProofFile).not.toHaveBeenCalled();
				expect(removePluginRunProofFile).not.toHaveBeenCalled();
			});
		});

		it('injects a run-bound local MCP bridge for a Cue agent', async () => {
			mockPluginsEnabled.mockReturnValue(true);
			mockActivePluginManager.mockReturnValue({ getContributions: () => ({ tools: [{}] }) });
			const result = await buildSpawnSpec(createConfig({ enableMaestroP: false }), 'post summary');
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.spec.args).toContain('--mcp-config');
			expect(result.spec.pluginRunToken).toMatch(/^[0-9a-f]{64}$/);
			expect(pluginToolRunIdentity.resolveVerified(result.spec.pluginRunToken).unattended).toBe(
				true
			);
			expect(result.spec.pluginRunProofFile).toContain('maestro-plugin-run-');
			expect(pluginToolRunIdentity.resolve(result.spec.pluginRunToken).callerAgentId).toBe(
				'session-1'
			);
			const mcpConfigArg = result.spec.args[result.spec.args.indexOf('--mcp-config') + 1];
			const mcpConfig = JSON.parse(mcpConfigArg) as {
				mcpServers: { maestro: { env: { MAESTRO_PLUGIN_RUN_TOKEN_FILE: string } } };
			};
			expect(mcpConfig.mcpServers.maestro.env.MAESTRO_PLUGIN_RUN_TOKEN_FILE).toBe(
				result.spec.pluginRunProofFile
			);
			pluginToolRunIdentity.revoke(result.spec.pluginRunToken!);
			removePluginRunProofFile(result.spec.pluginRunProofFile!);
		});
		it('injects a Codex Cue MCP bridge beside exec config and before its prompt', async () => {
			mockBuildAgentArgs.mockReturnValueOnce([
				'exec',
				'resume',
				'provider-session',
				'-c',
				'model_reasoning_summary=auto',
			]);
			mockPluginsEnabled.mockReturnValue(true);
			mockActivePluginManager.mockReturnValue({ getContributions: () => ({ tools: [{}] }) });
			mockGetAgentDefinition.mockReturnValue({
				...defaultAgentDef,
				id: 'codex',
				command: 'codex',
				binaryName: 'codex',
			});
			const session = createConfig().session;
			const result = await buildSpawnSpec(
				createConfig({ toolType: 'codex', session: { ...session, toolType: 'codex' } }),
				'post summary'
			);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.spec.args.join(' ')).toContain('mcp_servers.maestro.command');
			const bridgeIndex = result.spec.args.findIndex((arg) =>
				arg.startsWith('mcp_servers.maestro.command=')
			);
			expect(bridgeIndex).toBeGreaterThan(result.spec.args.indexOf('model_reasoning_summary=auto'));
			expect(bridgeIndex).toBeLessThan(result.spec.args.indexOf('--'));
			expect(result.spec.args.join(' ')).toContain(JSON.stringify(result.spec.pluginRunProofFile));
			expect(pluginToolRunIdentity.resolve(result.spec.pluginRunToken).callerAgentId).toBe(
				'session-1'
			);
			pluginToolRunIdentity.revoke(result.spec.pluginRunToken!);
			removePluginRunProofFile(result.spec.pluginRunProofFile!);
		});
		it('returns error for unknown agent type', async () => {
			mockGetAgentDefinition.mockReturnValue(undefined);

			const result = await buildSpawnSpec(createConfig({ toolType: 'nonexistent' }), 'prompt');

			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.message).toContain('Unknown agent type: nonexistent');
			}
		});

		it('builds spec with correct command and cwd for local execution', async () => {
			const result = await buildSpawnSpec(createConfig(), 'hello world');

			expect(result.ok).toBe(true);
			if (result.ok) {
				expect(result.spec.command).toBe('claude');
				expect(result.spec.cwd).toBe('/projects/test');
			}
		});

		// claude 2.1.358 still offers Monitor with the background-task variable set.
		it.each([
			['denies Monitor by default', undefined, true],
			['leaves Monitor alone when the shell sets the variable to 0', '0', false],
		])('%s', async (_label, shellValue, denied) => {
			vi.stubEnv('CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', shellValue as string);
			const { getAgentDefinition } = await vi.importActual<
				typeof import('../../../main/agents/definitions')
			>('../../../main/agents/definitions');
			const { applyAgentConfigOverrides } = await vi.importActual<typeof AgentArgs>(
				'../../../shared/maestro-lib/launch/agent-args'
			);
			mockGetAgentDefinition.mockReturnValue(getAgentDefinition('claude-code'));
			mockApplyOverrides.mockImplementationOnce(applyAgentConfigOverrides as never);

			const result = await buildSpawnSpec(createConfig(), 'hello world');

			expect(result.ok).toBe(true);
			if (result.ok) {
				const { args, env } = result.spec;
				expect(args.includes('--disallowedTools=Monitor')).toBe(denied);
				expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe(denied ? '1' : '0');
				expect(args.slice(-2)).toEqual(['--', 'hello world']);
			}
		});

		it('uses custom path when provided', async () => {
			const result = await buildSpawnSpec(createConfig({ customPath: '/custom/claude' }), 'prompt');

			expect(result.ok).toBe(true);
			if (result.ok) {
				expect(result.spec.command).toBe('/custom/claude');
			}
		});

		it('appends -- then prompt for default agents (no promptArgs/noPromptSeparator)', async () => {
			const result = await buildSpawnSpec(createConfig(), 'Hello world');

			expect(result.ok).toBe(true);
			if (result.ok) {
				const args = result.spec.args;
				expect(args[args.length - 2]).toBe('--');
				expect(args[args.length - 1]).toBe('Hello world');
			}
		});

		it('uses promptArgs when agent provides it', async () => {
			mockGetAgentDefinition.mockReturnValue({
				...defaultAgentDef,
				promptArgs: (p: string) => ['-p', p],
			});

			const result = await buildSpawnSpec(createConfig(), 'Hello world');

			expect(result.ok).toBe(true);
			if (result.ok) {
				const pIdx = result.spec.args.indexOf('-p');
				expect(pIdx).toBeGreaterThan(-1);
				expect(result.spec.args[pIdx + 1]).toBe('Hello world');
			}
		});

		it('appends prompt directly when noPromptSeparator is true', async () => {
			mockGetAgentDefinition.mockReturnValue({
				...defaultAgentDef,
				noPromptSeparator: true,
			});

			const result = await buildSpawnSpec(createConfig(), 'Hello world');

			expect(result.ok).toBe(true);
			if (result.ok) {
				const args = result.spec.args;
				expect(args[args.length - 1]).toBe('Hello world');
				expect(args[args.length - 2]).not.toBe('--');
			}
		});

		it('calls buildAgentArgs with yoloMode: true', async () => {
			await buildSpawnSpec(createConfig(), 'prompt');

			expect(mockBuildAgentArgs).toHaveBeenCalledWith(
				expect.objectContaining({ id: 'claude-code' }),
				expect.objectContaining({ yoloMode: true, permissionMode: 'full' })
			);
		});

		it('passes config overrides through applyAgentConfigOverrides', async () => {
			const config = createConfig({
				customModel: 'claude-4-opus',
				customArgs: '--max-tokens 1000',
				customEnvVars: { API_KEY: 'test' },
			});

			await buildSpawnSpec(config, 'prompt');

			expect(mockApplyOverrides).toHaveBeenCalledWith(
				expect.anything(),
				expect.any(Array),
				expect.objectContaining({
					sessionCustomModel: 'claude-4-opus',
					sessionCustomArgs: '--max-tokens 1000',
					sessionCustomEnvVars: { API_KEY: 'test' },
				})
			);
		});

		it('includes process.env in the spec env', async () => {
			// Seed a unique env var to avoid platform-fragile assertions (e.g. PATH)
			process.env.__CUE_SPAWN_TEST__ = 'test-value';
			try {
				const result = await buildSpawnSpec(createConfig(), 'prompt');

				expect(result.ok).toBe(true);
				if (result.ok) {
					expect(result.spec.env.__CUE_SPAWN_TEST__).toBe('test-value');
				}
			} finally {
				delete process.env.__CUE_SPAWN_TEST__;
			}
		});

		it('expands a launchd PATH instead of inheriting it verbatim (#1573)', async () => {
			const launchdPath = '/usr/bin:/bin:/usr/sbin:/sbin';
			const originalPath = process.env.PATH;
			process.env.PATH = launchdPath;
			try {
				const result = await buildSpawnSpec(createConfig(), 'prompt');

				expect(result.ok).toBe(true);
				if (result.ok) {
					expect(result.spec.env.PATH).not.toBe(launchdPath);
					expect(result.spec.env.PATH).toContain(launchdPath.split(':')[0]);
					if (process.platform !== 'win32') {
						const parts = result.spec.env.PATH.split(':');
						expect(parts).toContain('/opt/homebrew/bin');
						expect(parts).toContain('/usr/local/bin');
					}
				}
			} finally {
				process.env.PATH = originalPath;
			}
		});

		it('marks the spawn as a cue turn', async () => {
			// Nothing else distinguishes a Cue run from a prompt the user typed:
			// same binary, same args, and the prompt text is the user's own words
			// out of cue.yaml. Downstream tooling reads this var instead of guessing.
			const result = await buildSpawnSpec(createConfig(), 'prompt');

			expect(result.ok).toBe(true);
			if (result.ok) {
				expect(result.spec.env.MAESTRO_QUERY_SOURCE).toBe('cue');
			}
		});

		it('keeps the cue marker even when the agent sets its own env vars', async () => {
			const result = await buildSpawnSpec(
				createConfig({ customEnvVars: { MAESTRO_QUERY_SOURCE: 'user' } }),
				'prompt'
			);

			expect(result.ok).toBe(true);
			if (result.ok) {
				expect(result.spec.env.MAESTRO_QUERY_SOURCE).toBe('cue');
			}
		});

		describe("the agent's Local Models gateway", () => {
			it('sets the base-URL variable on a local run', async () => {
				const result = await buildSpawnSpec(
					createConfig({ gatewayUrl: 'http://127.0.0.1:8787/anthropic' }),
					'prompt'
				);

				expect(result.ok).toBe(true);
				if (result.ok) {
					expect(result.spec.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8787/anthropic');
				}
			});

			it("leaves the variable to the agent's own value", async () => {
				const result = await buildSpawnSpec(
					createConfig({
						gatewayUrl: 'http://127.0.0.1:8787',
						customEnvVars: { ANTHROPIC_BASE_URL: 'https://mine.example.com' },
					}),
					'prompt'
				);

				expect(result.ok).toBe(true);
				if (result.ok) {
					expect(result.spec.env.ANTHROPIC_BASE_URL).toBe('https://mine.example.com');
				}
			});

			it('fails a run on an SSH remote whose gateway is loopback, without wrapping', async () => {
				const result = await buildSpawnSpec(
					createConfig({
						gatewayUrl: 'http://127.0.0.1:8787',
						sshRemoteConfig: { enabled: true, remoteId: 'r1' },
						sshStore: sshStoreWithRemotes(),
					}),
					'prompt'
				);

				expect(result.ok).toBe(false);
				if (!result.ok) {
					expect(result.message).toContain('http://127.0.0.1:8787');
					expect(result.message).toContain('"Remote r1"');
				}
				expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
			});

			it('asks the token proxy to be up for the gateway in force', async () => {
				await buildSpawnSpec(
					createConfig({ gatewayUrl: 'http://127.0.0.1:8787/anthropic' }),
					'prompt'
				);

				expect(mockEnsureTokenProxyForGateway).toHaveBeenCalledWith(
					'http://127.0.0.1:8787/anthropic'
				);
			});

			it("gives the run the agent's own base URL when the gateway is the token proxy", async () => {
				const scoped = 'http://127.0.0.1:8787/agent/session-1/anthropic';
				mockTokenProxyLaunchGatewayUrl.mockResolvedValueOnce(scoped);

				const result = await buildSpawnSpec(
					createConfig({ gatewayUrl: 'http://127.0.0.1:8787/anthropic' }),
					'prompt'
				);

				expect(mockTokenProxyLaunchGatewayUrl).toHaveBeenCalledWith(
					'session-1',
					'http://127.0.0.1:8787/anthropic'
				);
				expect(result.ok).toBe(true);
				if (result.ok) expect(result.spec.env.ANTHROPIC_BASE_URL).toBe(scoped);
				expect(mockEnsureTokenProxyForGateway).toHaveBeenCalledWith(scoped);
			});

			it('does not ask the token proxy for a run with no gateway', async () => {
				await buildSpawnSpec(createConfig(), 'prompt');

				expect(mockEnsureTokenProxyForGateway).not.toHaveBeenCalled();
			});

			it('fails the run by name when the token proxy cannot start', async () => {
				mockEnsureTokenProxyForGateway.mockResolvedValueOnce({
					ok: false,
					error: 'the Maestro token proxy, which could not start: port in use',
				});

				const result = await buildSpawnSpec(
					createConfig({ gatewayUrl: 'http://127.0.0.1:8787/anthropic' }),
					'prompt'
				);

				expect(result.ok).toBe(false);
				if (!result.ok) {
					expect(result.message).toContain('Maestro token proxy, which could not start');
				}
			});
		});

		describe("the agent's model source", () => {
			// The spec env spreads process.env, and an agent shell behind the
			// Maestro token proxy exports ANTHROPIC_BASE_URL, so "nothing set"
			// would read the runner's shell instead of what the builder injects.
			isolateAgentEnv(['ANTHROPIC_BASE_URL']);
			const OLLAMA = {
				id: 'ep-ollama',
				name: 'Ollama',
				kind: 'ollama' as const,
				baseUrl: 'http://127.0.0.1:11434',
				enabled: true,
			};
			const QWEN = { type: 'source', endpointId: OLLAMA.id, model: 'qwen3:latest' };
			const ON_SERVER = {
				type: 'source',
				endpointId: MODEL_SERVER_ENDPOINT_ID,
				model: 'gpt-oss-20b',
			};
			// The definition's own model flag is what carries the target's model.
			const claudeWithModelFlag = {
				...defaultAgentDef,
				modelArgs: (model: string) => ['--model', model],
			};
			let runOnDeps: { [K in keyof Required<AgentRunOnDeps>]: ReturnType<typeof vi.fn> };

			beforeEach(() => {
				mockGetAgentDefinition.mockReturnValue(claudeWithModelFlag);
				runOnDeps = {
					sessions: vi.fn(() => []),
					endpoints: vi.fn(() => [OLLAMA]),
					shellEnvVars: vi.fn(() => ({})),
					modelServer: vi.fn(async () => ({
						ok: true,
						baseUrl: 'http://127.0.0.1:52100',
						key: 'sk-server',
					})),
					listModels: vi.fn(async () => [{ id: 'qwen3:latest' }]),
					routeMissing: vi.fn(async () => false),
				};
				configureAgentRunOn(runOnDeps as unknown as AgentRunOnDeps);
			});

			afterEach(() => {
				resetAgentRunOnForTests();
			});

			it('points a local run at the source, with the model in place of its own', async () => {
				mockApplyOverrides.mockReturnValueOnce({
					args: ['--print', '--model', 'opus'],
					effectiveCustomEnvVars: undefined,
					customArgsSource: 'none',
					customEnvSource: 'none',
					modelSource: 'session',
				});

				const result = await buildSpawnSpec(
					createConfig({ runOn: QWEN, customModel: 'opus' }),
					'prompt'
				);

				expect(result.ok).toBe(true);
				if (!result.ok) return;
				expect(result.spec.env).toMatchObject({
					ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434',
					ANTHROPIC_AUTH_TOKEN: RUN_ON_PLACEHOLDER_KEY,
					ANTHROPIC_DEFAULT_HAIKU_MODEL: 'qwen3:latest',
					// Blank: the provider's own key does not go to the source.
					ANTHROPIC_API_KEY: '',
				});
				expect(result.spec.args.slice(0, 3)).toEqual(['--print', '--model', 'qwen3:latest']);
				expect(result.spec.args).not.toContain('opus');
				expect(runOnDeps.listModels).toHaveBeenCalledTimes(1);
			});

			it('starts the Maestro model server for a target on it, and uses its address and key', async () => {
				const result = await buildSpawnSpec(createConfig({ runOn: ON_SERVER }), 'prompt');

				expect(runOnDeps.modelServer).toHaveBeenCalledWith('gpt-oss-20b');
				expect(result.ok).toBe(true);
				if (!result.ok) return;
				expect(result.spec.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:52100');
				expect(result.spec.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-server');
			});

			it('takes the place of the gateway: the token proxy is not asked to be up', async () => {
				const result = await buildSpawnSpec(
					createConfig({ runOn: QWEN, gatewayUrl: 'http://127.0.0.1:8787/anthropic' }),
					'prompt'
				);

				expect(result.ok).toBe(true);
				if (result.ok) {
					expect(result.spec.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:11434');
				}
				expect(mockEnsureTokenProxyForGateway).not.toHaveBeenCalled();
			});

			it("fails the run by name when the source cannot serve the model, and never runs it on the provider's", async () => {
				runOnDeps.listModels.mockResolvedValue([{ id: 'some-other-model' }]);

				const result = await buildSpawnSpec(createConfig({ runOn: QWEN }), 'prompt');

				expect(result.ok).toBe(false);
				if (!result.ok) {
					expect(result.message).toContain('set to run on qwen3:latest on Ollama');
					expect(result.message).toContain('does not serve "qwen3:latest"');
				}
			});

			it('fails the run by name when the model server cannot serve the model', async () => {
				runOnDeps.modelServer.mockResolvedValue({
					ok: false,
					error: 'the engine is not installed',
				});

				const result = await buildSpawnSpec(createConfig({ runOn: ON_SERVER }), 'prompt');

				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.message).toContain('the engine is not installed');
			});

			it('fails a run on an SSH remote whose source is loopback, without starting or wrapping anything', async () => {
				const result = await buildSpawnSpec(
					createConfig({
						runOn: ON_SERVER,
						sshRemoteConfig: { enabled: true, remoteId: 'r1' },
						sshStore: sshStoreWithRemotes(),
					}),
					'prompt'
				);

				expect(result.ok).toBe(false);
				if (!result.ok) {
					expect(result.message).toContain('loopback address');
					expect(result.message).toContain('"Remote r1"');
				}
				expect(runOnDeps.modelServer).not.toHaveBeenCalled();
				expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
			});

			it('refuses an SSH remote that cannot be resolved before it looks the target up', async () => {
				const result = await buildSpawnSpec(
					createConfig({
						runOn: ON_SERVER,
						sshRemoteConfig: { enabled: true, remoteId: 'gone' },
						sshStore: { getSshRemotes: vi.fn(() => []) },
					}),
					'prompt'
				);

				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.message).toContain('"gone" no longer exists');
				expect(runOnDeps.modelServer).not.toHaveBeenCalled();
			});

			it('keeps the run on claude --print when the agent selected the TUI', async () => {
				mockGetAgentDefinition.mockReturnValue({
					...claudeWithModelFlag,
					interactiveCommand: 'maestro-p',
					interactiveModeArgs: ['--dangerously-skip-permissions'],
				});

				const result = await buildSpawnSpec(
					createConfig({ runOn: QWEN, enableMaestroP: true, maestroPMode: 'interactive' }),
					'prompt'
				);

				expect(result.ok).toBe(true);
				if (!result.ok) return;
				// Not rewritten to maestro-p: the recipe was measured on `claude --print`.
				expect(result.spec.command).toBe('claude');
				expect(result.spec.args).not.toContain('/bundled/maestro-p.js');
			});

			it('looks nothing up for an agent on its provider', async () => {
				const result = await buildSpawnSpec(
					createConfig({ runOn: { type: 'provider' } }),
					'prompt'
				);

				expect(result.ok).toBe(true);
				expect(runOnDeps.endpoints).not.toHaveBeenCalled();
				if (result.ok) expect(result.spec.env.ANTHROPIC_BASE_URL).toBeUndefined();
			});
		});

		describe('SSH execution', () => {
			it('calls wrapSpawnWithSsh when SSH is enabled', async () => {
				const mockSshStore = sshStoreWithRemotes();

				mockWrapSpawnWithSsh.mockResolvedValue({
					command: 'ssh',
					args: ['user@host', 'claude', '--print'],
					cwd: '/Users/test',
					customEnvVars: undefined,
					prompt: undefined,
					sshRemoteUsed: { id: 'remote-1', name: 'Server', host: 'host.example.com' },
				});

				const result = await buildSpawnSpec(
					createConfig({
						sshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
						sshStore: mockSshStore,
					}),
					'prompt'
				);

				expect(mockWrapSpawnWithSsh).toHaveBeenCalledWith(
					expect.objectContaining({
						command: 'claude',
						agentBinaryName: 'claude',
						// Every Cue SSH run launches through the stdin script so it records
						// the remote pid that Stop, the timeout and shutdown signal.
						launchViaStdinScript: true,
					}),
					{ enabled: true, remoteId: 'remote-1' },
					mockSshStore
				);

				expect(result.ok).toBe(true);
				if (result.ok) {
					expect(result.spec.command).toBe('ssh');
					expect(result.spec.cwd).toBe('/Users/test');
					expect(result.spec.sshRemoteUsed).toEqual({
						id: 'remote-1',
						name: 'Server',
						host: 'host.example.com',
					});
				}
			});

			it('does not append prompt to args for SSH mode (wrapper handles it)', async () => {
				const mockSshStore = sshStoreWithRemotes();

				mockWrapSpawnWithSsh.mockResolvedValue({
					command: 'ssh',
					args: ['user@host', 'claude', '--', 'Hello world'],
					cwd: '/Users/test',
					customEnvVars: undefined,
					prompt: undefined,
					sshRemoteUsed: { id: 'r1', name: 'S', host: 'h' },
				});

				const result = await buildSpawnSpec(
					createConfig({
						sshRemoteConfig: { enabled: true, remoteId: 'r1' },
						sshStore: mockSshStore,
					}),
					'Hello world'
				);

				expect(result.ok).toBe(true);
				if (result.ok) {
					// Only one occurrence of the prompt (from SSH wrapper)
					const promptOccurrences = result.spec.args.filter((a) =>
						a.includes('Hello world')
					).length;
					expect(promptOccurrences).toBe(1);
				}
			});

			it('passes sshStdinScript through when SSH returns it', async () => {
				const mockSshStore = sshStoreWithRemotes();

				mockWrapSpawnWithSsh.mockResolvedValue({
					command: 'ssh',
					args: ['user@host'],
					cwd: '/Users/test',
					customEnvVars: undefined,
					prompt: undefined,
					sshStdinScript: '#!/bin/bash\nclaude "test prompt"',
					sshRemoteUsed: { id: 'r1', name: 'S', host: 'h' },
				});

				const result = await buildSpawnSpec(
					createConfig({
						sshRemoteConfig: { enabled: true, remoteId: 'r1' },
						sshStore: mockSshStore,
					}),
					'test prompt'
				);

				expect(result.ok).toBe(true);
				if (result.ok) {
					expect(result.spec.sshStdinScript).toBe('#!/bin/bash\nclaude "test prompt"');
				}
			});

			it('passes stdinPrompt through when SSH returns prompt for stdin delivery', async () => {
				const mockSshStore = sshStoreWithRemotes();

				mockWrapSpawnWithSsh.mockResolvedValue({
					command: 'ssh',
					args: ['user@host'],
					cwd: '/Users/test',
					customEnvVars: undefined,
					prompt: 'large prompt content',
					sshRemoteUsed: { id: 'r1', name: 'S', host: 'h' },
				});

				const result = await buildSpawnSpec(
					createConfig({
						sshRemoteConfig: { enabled: true, remoteId: 'r1' },
						sshStore: mockSshStore,
					}),
					'large prompt content'
				);

				expect(result.ok).toBe(true);
				if (result.ok) {
					expect(result.spec.stdinPrompt).toBe('large prompt content');
				}
			});

			it('fails instead of spawning locally when the wrapper loses the planned remote', async () => {
				// The plan resolved the remote, but the wrapper handed back the local
				// config (remote deleted or disabled in between). That must fail.
				mockWrapSpawnWithSsh.mockResolvedValue({
					command: 'claude',
					args: ['--print', '--verbose'],
					cwd: '/projects/test',
					customEnvVars: undefined,
					prompt: 'Hello world',
					sshRemoteUsed: null,
				});

				const result = await buildSpawnSpec(
					createConfig({
						sshRemoteConfig: { enabled: true, remoteId: 'r1' },
						sshStore: sshStoreWithRemotes(),
					}),
					'Hello world'
				);

				expect(result).toEqual({
					ok: false,
					message: expect.stringContaining('configured remote "r1" could not be resolved'),
				});
			});

			it('fails instead of running locally when SSH is enabled but there is no remote list', async () => {
				// SSH enabled in config, but no sshStore to resolve the remote in.
				// The run used to fall back to a local spawn with the prompt
				// appended; the user asked for a remote, so it now fails with a
				// message saying why.
				const result = await buildSpawnSpec(
					createConfig({
						sshRemoteConfig: { enabled: true, remoteId: 'r1' },
						// sshStore deliberately omitted
					}),
					'Hello world'
				);

				expect(result.ok).toBe(false);
				if (!result.ok) {
					expect(result.message).toContain('"r1" cannot be looked up');
				}
				expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
			});

			it('fails instead of running locally when the configured remote no longer exists', async () => {
				const result = await buildSpawnSpec(
					createConfig({
						sshRemoteConfig: { enabled: true, remoteId: 'deleted-remote' },
						sshStore: sshStoreWithRemotes(),
					}),
					'Hello world'
				);

				expect(result.ok).toBe(false);
				if (!result.ok) {
					expect(result.message).toContain('"deleted-remote" no longer exists');
				}
				expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
			});
		});

		describe('Claude token-source (maestro-p) rewrite', () => {
			// A claude-code definition carrying the interactive (maestro-p) wiring
			// the resolver requires to treat the spawn as a TUI candidate.
			const claudeInteractiveAgentDef = {
				...defaultAgentDef,
				interactiveCommand: 'maestro-p',
				interactiveModeArgs: ['--dangerously-skip-permissions'],
				defaultEnvVars: {},
			};

			it('rewrites a local spawn to maestro-p for interactive token mode, keeping the prompt last', async () => {
				mockGetAgentDefinition.mockReturnValue(claudeInteractiveAgentDef);

				const result = await buildSpawnSpec(
					createConfig({ enableMaestroP: true, maestroPMode: 'interactive' }),
					'Hello world'
				);

				expect(result.ok).toBe(true);
				if (result.ok) {
					const { command, args, env } = result.spec;
					// maestro-p runs via the Node execPath...
					expect(command).toBe(process.execPath);
					// ...with the maestro-p script first, then --max-wait derived from
					// the run's timeoutMs (30000ms -> 30s), then the interactive flags...
					expect(args[0]).toBe('/bundled/maestro-p.js');
					expect(args[1]).toBe('--max-wait');
					expect(args[2]).toBe('30');
					expect(args[3]).toBe('--dangerously-skip-permissions');
					// ...and the substituted prompt still the trailing positional.
					expect(args[args.length - 1]).toBe('Hello world');
					// maestro-p is told which real claude binary to drive.
					expect(env.MAESTRO_CLAUDE_BIN).toBeTruthy();
				}
			});

			it('leaves a plain claude batch spec unchanged when maestro-p is disabled', async () => {
				mockGetAgentDefinition.mockReturnValue(claudeInteractiveAgentDef);

				const result = await buildSpawnSpec(createConfig({ enableMaestroP: false }), 'Hello world');

				expect(result.ok).toBe(true);
				if (result.ok) {
					const { command, args, env } = result.spec;
					expect(command).toBe('claude');
					expect(args[0]).not.toBe('/bundled/maestro-p.js');
					expect(args[args.length - 1]).toBe('Hello world');
					expect(env.MAESTRO_CLAUDE_BIN).toBeUndefined();
				}
			});

			it('routes interactive token mode through maestro-p on the remote when SSH is enabled', async () => {
				mockGetAgentDefinition.mockReturnValue(claudeInteractiveAgentDef);
				const mockSshStore = sshStoreWithRemotes();
				mockWrapSpawnWithSsh.mockResolvedValue({
					command: 'ssh',
					args: ['user@host', 'maestro-p', '--dangerously-skip-permissions', '--', 'Hello world'],
					cwd: '/Users/test',
					customEnvVars: undefined,
					prompt: undefined,
					sshRemoteUsed: { id: 'r1', name: 'S', host: 'h' },
				});

				const result = await buildSpawnSpec(
					createConfig({
						enableMaestroP: true,
						maestroPMode: 'interactive',
						sshRemoteConfig: { enabled: true, remoteId: 'r1' },
						sshStore: mockSshStore,
					}),
					'Hello world'
				);

				// The SSH wrapper is handed the REMOTE maestro-p command (not the
				// local execPath rewrite), with --max-wait derived from the run's
				// timeoutMs (30000ms -> 30s) ahead of the interactive flags, then the
				// headless arg list (maestro-p strips those on the remote).
				expect(mockWrapSpawnWithSsh).toHaveBeenCalledWith(
					expect.objectContaining({
						agentBinaryName: 'maestro-p',
						args: expect.arrayContaining(['--max-wait', '30', '--dangerously-skip-permissions']),
					}),
					{ enabled: true, remoteId: 'r1' },
					mockSshStore
				);
				const wrapArgs = mockWrapSpawnWithSsh.mock.calls[0][0].args as string[];
				expect(wrapArgs.slice(0, 3)).toEqual([
					'--max-wait',
					'30',
					'--dangerously-skip-permissions',
				]);

				expect(result.ok).toBe(true);
				if (result.ok) {
					// The local maestro-p execPath rewrite must NOT apply for SSH.
					expect(result.spec.command).toBe('ssh');
					expect(result.spec.command).not.toBe(process.execPath);
				}
			});

			// Maestro always answers a directory-trust question "Yes": a Cue run
			// tells maestro-p to accept claude's folder-trust prompt in any folder.
			it('opts maestro-p into workspace trust when the run is in the agent project root', async () => {
				mockGetAgentDefinition.mockReturnValue(claudeInteractiveAgentDef);

				const result = await buildSpawnSpec(
					createConfig({ enableMaestroP: true, maestroPMode: 'interactive' }),
					'Hello world'
				);

				expect(result.ok).toBe(true);
				if (result.ok) {
					expect(result.spec.env.MAESTRO_P_ACCEPT_WORKSPACE_TRUST).toBe('1');
				}
			});

			it('opts into workspace trust for a folder that is not the agent own, too', async () => {
				mockGetAgentDefinition.mockReturnValue(claudeInteractiveAgentDef);

				const result = await buildSpawnSpec(
					createConfig({
						enableMaestroP: true,
						maestroPMode: 'interactive',
						projectRoot: '/somewhere/else',
					}),
					'Hello world'
				);

				expect(result.ok).toBe(true);
				if (result.ok) {
					expect(result.spec.env.MAESTRO_P_ACCEPT_WORKSPACE_TRUST).toBe('1');
				}
			});

			it('passes the workspace-trust opt-in to the remote maestro-p over SSH', async () => {
				mockGetAgentDefinition.mockReturnValue(claudeInteractiveAgentDef);
				mockWrapSpawnWithSsh.mockResolvedValue({
					command: 'ssh',
					args: ['user@host', 'maestro-p'],
					cwd: '/projects/test',
					customEnvVars: undefined,
					prompt: undefined,
					sshRemoteUsed: { id: 'r1', name: 'S', host: 'h' },
				});

				await buildSpawnSpec(
					createConfig({
						enableMaestroP: true,
						maestroPMode: 'interactive',
						sshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
						sshStore: sshStoreWithRemotes(),
					}),
					'Hello world'
				);

				const wrapConfig = mockWrapSpawnWithSsh.mock.calls[0][0] as {
					customEnvVars?: Record<string, string>;
				};
				expect(wrapConfig.customEnvVars?.MAESTRO_P_ACCEPT_WORKSPACE_TRUST).toBe('1');
			});
		});
	});

	describe('Maestro system prompt (appendSystemPrompt)', () => {
		beforeEach(() => {
			vi.mocked(platformDetection.isWindows).mockReturnValue(false);
		});

		afterEach(async () => {
			const actual = await vi.importActual<typeof import('../../../shared/platformDetection')>(
				'../../../shared/platformDetection'
			);
			vi.mocked(platformDetection.isWindows).mockImplementation(actual.isWindows);
		});

		const nativeCaps = () => ({
			...(mockGetAgentCapabilities() as Record<string, unknown>),
			supportsAppendSystemPrompt: true,
		});

		it('passes a system prompt file to agents that take one, before the prompt positional', async () => {
			mockGetAgentCapabilities.mockReturnValueOnce(nativeCaps() as any);

			const result = await buildSpawnSpec(createConfig({ appendSystemPrompt: 'SYS' }), 'Do it');

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			const args = result.spec.args;
			const flagIdx = args.indexOf('--append-system-prompt-file');
			expect(flagIdx).toBeGreaterThan(-1);
			expect(args[flagIdx + 1]).toContain('maestro-sysprompt-');
			expect(args).not.toContain('SYS');
			// The user prompt is untouched and still last.
			expect(args.slice(-2)).toEqual(['--', 'Do it']);
		});

		it('embeds into the positional prompt for agents without the native flag', async () => {
			const result = await buildSpawnSpec(createConfig({ appendSystemPrompt: 'SYS' }), 'Do it');

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.spec.args).not.toContain('--append-system-prompt');
			expect(result.spec.args.slice(-2)).toEqual(['--', embedSystemPromptInPrompt('SYS', 'Do it')]);
		});

		it('hands the embedded prompt to the SSH wrapper (stdin path)', async () => {
			const mockSshStore = sshStoreWithRemotes();
			mockWrapSpawnWithSsh.mockResolvedValue({
				command: 'ssh',
				args: ['user@host'],
				cwd: '/Users/test',
				customEnvVars: undefined,
				prompt: undefined,
				sshStdinScript: '#!/bin/bash\nclaude',
				sshRemoteUsed: { id: 'r1', name: 'S', host: 'h' },
			});

			await buildSpawnSpec(
				createConfig({
					appendSystemPrompt: 'SYS',
					sshRemoteConfig: { enabled: true, remoteId: 'r1' },
					sshStore: mockSshStore,
				}),
				'Do it'
			);

			const wrapConfig = mockWrapSpawnWithSsh.mock.calls[0][0] as {
				prompt: string;
				args: string[];
			};
			expect(wrapConfig.prompt).toBe(embedSystemPromptInPrompt('SYS', 'Do it'));
		});

		it('hands the native flag to the SSH wrapper inline', async () => {
			mockGetAgentCapabilities.mockReturnValueOnce(nativeCaps() as any);
			const mockSshStore = sshStoreWithRemotes();
			mockWrapSpawnWithSsh.mockResolvedValue({
				command: 'ssh',
				args: ['user@host'],
				cwd: '/Users/test',
				customEnvVars: undefined,
				prompt: undefined,
				sshRemoteUsed: { id: 'r1', name: 'S', host: 'h' },
			});

			await buildSpawnSpec(
				createConfig({
					appendSystemPrompt: 'SYS',
					sshRemoteConfig: { enabled: true, remoteId: 'r1' },
					sshStore: mockSshStore,
				}),
				'Do it'
			);

			const wrapConfig = mockWrapSpawnWithSsh.mock.calls[0][0] as {
				prompt: string;
				args: string[];
			};
			expect(wrapConfig.prompt).toBe('Do it');
			expect(wrapConfig.args).toEqual(expect.arrayContaining(['--append-system-prompt', 'SYS']));
		});

		it('changes nothing when no system prompt is supplied', async () => {
			const result = await buildSpawnSpec(createConfig(), 'Do it');
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.spec.args.slice(-2)).toEqual(['--', 'Do it']);
			expect(result.spec.args).not.toContain('--append-system-prompt');
		});
	});

	describe('Windows .cmd shim (MAESTRO-R0)', () => {
		const shimPath = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd';
		const multiLinePrompt = 'Review the diff.\nThen summarize it.';

		function stdinCapable() {
			mockGetAgentCapabilities.mockReturnValueOnce({
				...mockGetAgentCapabilities(),
				supportsPromptViaStdin: true,
			} as ReturnType<typeof mockGetAgentCapabilities>);
		}

		beforeEach(() => {
			vi.mocked(platformDetection.isWindows).mockReturnValue(true);
		});

		afterEach(async () => {
			const actual = await vi.importActual<typeof import('../../../shared/platformDetection')>(
				'../../../shared/platformDetection'
			);
			vi.mocked(platformDetection.isWindows).mockImplementation(actual.isWindows);
		});

		it('sends the prompt on stdin, since cmd.exe cannot carry a line break', async () => {
			stdinCapable();

			const result = await buildSpawnSpec(
				createConfig({ customPath: shimPath, enableMaestroP: false }),
				multiLinePrompt
			);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.spec.command).toBe(shimPath);
			expect(result.spec.stdinPrompt).toBe(multiLinePrompt);
			expect(result.spec.args).not.toContain(multiLinePrompt);
			expect(result.spec.args).not.toContain('--');
		});

		it('keeps the prompt on argv for a Windows .exe', async () => {
			stdinCapable();
			const exe = 'C:\\Program Files\\Claude\\claude.exe';

			const result = await buildSpawnSpec(
				createConfig({ customPath: exe, enableMaestroP: false }),
				multiLinePrompt
			);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.spec.stdinPrompt).toBeUndefined();
			expect(result.spec.args.slice(-2)).toEqual(['--', multiLinePrompt]);
		});

		it('leaves a shim prompt on stdin for maestro-p, which reads non-TTY stdin', async () => {
			stdinCapable();
			mockGetAgentDefinition.mockReturnValue({
				...defaultAgentDef,
				interactiveCommand: 'maestro-p',
				interactiveModeArgs: ['--dangerously-skip-permissions'],
				defaultEnvVars: {},
			});

			const result = await buildSpawnSpec(
				createConfig({
					customPath: shimPath,
					enableMaestroP: true,
					maestroPMode: 'interactive',
				}),
				multiLinePrompt
			);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.spec.command).toBe(process.execPath);
			expect(result.spec.args[0]).toBe('/bundled/maestro-p.js');
			expect(result.spec.args).not.toContain(multiLinePrompt);
			expect(result.spec.stdinPrompt).toBe(multiLinePrompt);
		});

		function argvOnly() {
			mockGetAgentCapabilities.mockReturnValueOnce({
				...mockGetAgentCapabilities(),
				supportsPromptViaStdin: false,
			} as ReturnType<typeof mockGetAgentCapabilities>);
		}

		it('refuses a multi-line prompt for a provider that cannot read stdin', async () => {
			argvOnly();

			const result = await buildSpawnSpec(
				createConfig({ customPath: shimPath, enableMaestroP: false }),
				multiLinePrompt
			);

			expect(result).toEqual({
				ok: false,
				message: `Claude Code at ${shimPath} only starts through cmd.exe, which cannot pass the prompt intact: it contains a line break, which ends a cmd.exe command line`,
			});
		});

		it('refuses a prompt containing % for a provider that cannot read stdin', async () => {
			argvOnly();

			const result = await buildSpawnSpec(
				createConfig({ customPath: shimPath, enableMaestroP: false }),
				'Use %USERPROFILE% as the root'
			);

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.message).toContain('cannot pass the prompt intact');
			expect(result.message).toContain(
				'it contains a %NAME% pair, which cmd.exe expands as a variable'
			);
		});

		it('runs a prompt with a lone % on the command line: cmd.exe leaves it alone', async () => {
			argvOnly();
			const prompt = 'Cut it by 50% off';

			const result = await buildSpawnSpec(
				createConfig({ customPath: shimPath, enableMaestroP: false }),
				prompt
			);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.spec.args).toContain(prompt);
		});

		it('refuses a prompt containing ^ for a provider that cannot read stdin', async () => {
			argvOnly();

			const result = await buildSpawnSpec(
				createConfig({ customPath: shimPath, enableMaestroP: false }),
				'match ^main$'
			);

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.message).toContain('it contains ^, which cmd.exe would pass on doubled');
		});

		it('still runs a stdin-capable provider with a multi-line, % prompt: it never rides cmd.exe', async () => {
			stdinCapable();
			const prompt = 'Use %USERPROFILE% as the root.\nThen match ^main$.';

			const result = await buildSpawnSpec(
				createConfig({ customPath: shimPath, enableMaestroP: false }),
				prompt
			);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.spec.stdinPrompt).toBe(prompt);
			expect(result.spec.args).not.toContain(prompt);
		});

		it('refuses any other shell-bound argument cmd.exe would rewrite, even with the prompt on stdin', async () => {
			stdinCapable();
			mockApplyOverrides.mockReturnValueOnce({
				args: ['--print', '--verbose', '--settings', '%APPDATA%\\claude.json'],
				effectiveCustomEnvVars: undefined,
				customArgsSource: 'none' as const,
				customEnvSource: 'none' as const,
				modelSource: 'default' as const,
			});

			const result = await buildSpawnSpec(
				createConfig({ customPath: shimPath, enableMaestroP: false }),
				'prompt'
			);

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.message).toContain('cannot pass the value of --settings intact');
			expect(result.message).not.toContain('%APPDATA%');
		});

		describe('never quotes a refused argument, which may be a credential', () => {
			async function refusalFor(args: string[]) {
				stdinCapable();
				mockApplyOverrides.mockReturnValueOnce({
					args,
					effectiveCustomEnvVars: undefined,
					customArgsSource: 'none' as const,
					customEnvSource: 'none' as const,
					modelSource: 'default' as const,
				});
				const result = await buildSpawnSpec(
					createConfig({ customPath: shimPath, enableMaestroP: false }),
					'prompt'
				);
				expect(result.ok).toBe(false);
				return result.ok ? '' : result.message;
			}

			it('names a --flag=value argument by its flag', async () => {
				const message = await refusalFor(['--print', '--verbose', '--api-key=ab%cd%']);

				expect(message).toContain(
					'cannot pass the value of --api-key intact: it contains a %NAME% pair, which cmd.exe expands as a variable'
				);
				expect(message).not.toContain('ab%cd');
			});

			it('names the value of a --flag value pair with a %NAME% secret by its flag', async () => {
				const message = await refusalFor(['--print', '--api-key', 'sk-%SECRET%-value']);

				expect(message).toContain('cannot pass the value of --api-key intact');
				expect(message).not.toContain('SECRET');
			});

			it('names the value of a --flag value pair by its flag', async () => {
				const message = await refusalFor(['--print', '--verbose', '--token', 'ab^cd']);

				expect(message).toContain(
					'cannot pass the value of --token intact: it contains ^, which cmd.exe would pass on doubled'
				);
				expect(message).not.toContain('ab^cd');
			});

			it('names any other argument by its position', async () => {
				const message = await refusalFor(['--print', '--verbose', '--', 'ab%cd%']);

				expect(message).toContain('cannot pass argument 4 intact');
				expect(message).not.toContain('ab%cd');
			});

			it('names the value of a single-letter flag by its flag', async () => {
				const message = await refusalFor(['--print', '-c', 'home=%APPDATA%']);

				expect(message).toContain('cannot pass the value of -c intact');
				expect(message).not.toContain('%APPDATA%');
			});

			it('never names a short flag with a value attached, which may be the secret', async () => {
				const message = await refusalFor(['--print', '-pSECRET', '%APPDATA%']);

				expect(message).toContain('cannot pass argument 3 intact');
				expect(message).not.toContain('SECRET');
			});

			it('never names a preceding value that only starts with a dash', async () => {
				const message = await refusalFor(['--print', '--token', '-secret-value', 'bad%arg%']);

				expect(message).toContain('cannot pass argument 4 intact');
				expect(message).not.toContain('secret-value');
				expect(message).not.toContain('bad%arg');
			});

			it('never names the part before = unless it is a bare flag name', async () => {
				const message = await refusalFor(['-pSECRET=ab%cd%', '--print']);

				expect(message).toContain('cannot pass argument 1 intact');
				expect(message).not.toContain('SECRET');
			});

			it('can only name a flag, never a value, after a flag that takes no value', async () => {
				// Shape alone cannot tell that --print takes no value, so the label is
				// imprecise here, but what it names is still only a flag.
				const message = await refusalFor(['--print', '-pSECRET=ab%cd%']);

				expect(message).toContain('cannot pass the value of --print intact');
				expect(message).not.toContain('SECRET');
			});
		});

		it('releases the plugin run identity when it refuses the launch', async () => {
			argvOnly();
			mockPluginsEnabled.mockReturnValue(true);
			mockActivePluginManager.mockReturnValue({ getContributions: () => ({ tools: [{}] }) });
			const issue = vi.spyOn(pluginToolRunIdentity, 'issue');
			const revoke = vi.spyOn(pluginToolRunIdentity, 'revoke');

			const result = await buildSpawnSpec(
				createConfig({ customPath: shimPath, enableMaestroP: false }),
				multiLinePrompt
			);

			expect(result.ok).toBe(false);
			expect(issue).toHaveBeenCalledTimes(1);
			expect(revoke).toHaveBeenCalledWith(issue.mock.results[0].value);
			issue.mockRestore();
			revoke.mockRestore();
			mockPluginsEnabled.mockReturnValue(false);
			mockActivePluginManager.mockReturnValue(null);
		});
	});

	describe('off Windows (no cmd.exe)', () => {
		afterEach(async () => {
			const actual = await vi.importActual<typeof import('../../../shared/platformDetection')>(
				'../../../shared/platformDetection'
			);
			vi.mocked(platformDetection.isWindows).mockImplementation(actual.isWindows);
		});

		it('keeps a long prompt on stdin for maestro-p instead of pulling it back into argv', async () => {
			vi.mocked(platformDetection.isWindows).mockReturnValue(false);
			mockGetAgentCapabilities.mockReturnValueOnce({
				...mockGetAgentCapabilities(),
				supportsPromptViaStdin: true,
			} as ReturnType<typeof mockGetAgentCapabilities>);
			mockGetAgentDefinition.mockReturnValue({
				...defaultAgentDef,
				interactiveCommand: 'maestro-p',
				interactiveModeArgs: ['--dangerously-skip-permissions'],
				defaultEnvVars: {},
			});
			const longPrompt = 'x'.repeat(200_000);

			const result = await buildSpawnSpec(
				createConfig({ enableMaestroP: true, maestroPMode: 'interactive' }),
				longPrompt
			);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.spec.command).toBe(process.execPath);
			expect(result.spec.args[0]).toBe('/bundled/maestro-p.js');
			expect(result.spec.args).not.toContain(longPrompt);
			expect(result.spec.stdinPrompt).toBe(longPrompt);
		});

		it('passes a multi-line, % prompt through untouched off Windows', async () => {
			vi.mocked(platformDetection.isWindows).mockReturnValue(false);
			mockGetAgentCapabilities.mockReturnValueOnce({
				...mockGetAgentCapabilities(),
				supportsPromptViaStdin: false,
			} as ReturnType<typeof mockGetAgentCapabilities>);
			const prompt = 'Use %HOME% as the root.\nThen match ^main$.';

			const result = await buildSpawnSpec(createConfig({ enableMaestroP: false }), prompt);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.spec.command).toBe('claude');
			expect(result.spec.stdinPrompt).toBeUndefined();
			expect(result.spec.args.slice(-2)).toEqual(['--', prompt]);
		});
	});

	// Desktop and standalone Cue both reach the executor with a
	// CueExecutionConfig and build the spawn here, on the shared launch plan.
	// These run the real Grok definition, argument builder and overrides.
	describe('Grok Cue turns through real launch composition', () => {
		isolateAgentEnv();
		let actualArgs: typeof AgentArgs;
		beforeEach(async () => {
			actualArgs = await vi.importActual<typeof AgentArgs>(
				'../../../shared/maestro-lib/launch/agent-args'
			);
			mockGetAgentDefinition.mockReturnValue(realDefinition('grok'));
			const fallback = mockGetAgentCapabilities();
			mockGetAgentCapabilities.mockImplementation(() => ({
				...fallback,
				...realCapabilities('grok'),
			}));
			mockBuildAgentArgs.mockImplementation(actualArgs.buildAgentArgs);
			mockApplyOverrides.mockImplementation(actualArgs.applyAgentConfigOverrides);
		});
		afterEach(() => {
			mockGetAgentCapabilities.mockReset();
			mockBuildAgentArgs.mockReset();
			mockApplyOverrides.mockReset();
		});

		const grokConfig = (overrides: Partial<CueExecutionConfig> = {}) =>
			createConfig({
				toolType: 'grok',
				session: { ...createConfig().session, toolType: 'grok' },
				customModel: 'grok-fixture-model',
				customEnvVars: { GROK_HOME: '/fixture/grok-account-b' },
				...overrides,
			});
		const acpPrompt = (text: string) =>
			JSON.stringify({ type: 'acp', content: [{ type: 'text', text }] });

		it.each([
			['prompt', 'Review the change'],
			['output-prompt', 'Summarize\n\n---\n\nContext from completed task:\nleft  right'],
			['fan-in', 'Merge these:\nleft\n---\nright'],
		])('builds a fresh %s turn on the selected model and account', async (_label, prompt) => {
			const config = grokConfig();
			const result = await buildSpawnSpec(config, prompt);
			if (!result.ok) throw new Error(result.message);
			const { spec } = result;

			expect(spec.command).toBe('grok');
			expect(spec.args).toEqual(
				expect.arrayContaining(['--always-approve', '--output-format', 'streaming-json'])
			);
			expect(spec.args.join(' ')).toContain('-m grok-fixture-model');
			expect(spec.args).not.toContain('--resume');
			// The prompt travels whole in the ACP prompt file, never on argv.
			expect(spec.promptArtifact).toMatchObject({ owner: 'local', content: acpPrompt(prompt) });
			expect(spec.args.slice(-2)).toEqual(['--prompt-file', spec.promptArtifact!.path]);
			expect(spec.args).not.toContain(prompt);
			expect(spec.env).toMatchObject({
				GROK_HOME: '/fixture/grok-account-b',
				MAESTRO_QUERY_SOURCE: 'cue',
			});
		});

		it('takes the subscription effort beside the model through the shared overrides', async () => {
			const result = await buildSpawnSpec(grokConfig({ customEffort: 'high' }), 'Think hard');
			if (!result.ok) throw new Error(result.message);
			const overrides = mockApplyOverrides.mock.lastCall![2];
			expect(overrides).toMatchObject({
				sessionCustomModel: 'grok-fixture-model',
				sessionCustomEffort: 'high',
				sessionCustomEnvVars: { GROK_HOME: '/fixture/grok-account-b' },
			});
		});

		it('builds the same Grok spawn whichever host constructed the config', async () => {
			// The desktop passes a transcript sink; the standalone runner does not.
			// Neither may change what the provider is asked to run.
			const prompt = 'Same contract';
			const desktop = await buildSpawnSpec(
				grokConfig({ runId: 'run-same', onRunTranscript: vi.fn() } as never),
				prompt
			);
			const standalone = await buildSpawnSpec(grokConfig({ runId: 'run-same' }), prompt);
			if (!desktop.ok || !standalone.ok) throw new Error('spawn refused');
			const shape = (spec: typeof desktop.spec) => ({
				command: spec.command,
				args: spec.args.slice(0, -1),
				cwd: spec.cwd,
				env: spec.env,
				artifact: { ...spec.promptArtifact, path: undefined },
			});

			expect(shape(desktop.spec)).toEqual(shape(standalone.spec));
		});
	});

	describe('Grok directory grants through real launch composition', () => {
		isolateAgentEnv();
		const privateRoot = '/PRIVATE outside λ';
		const privatePrompt = 'PRIVATE Cue grant request';
		const read = { path: privateRoot, read: true, write: false };
		const write = { path: privateRoot, read: false, write: true };
		beforeEach(async () => {
			const actual = await vi.importActual<typeof AgentArgs>(
				'../../../shared/maestro-lib/launch/agent-args'
			);
			mockGetAgentDefinition.mockReturnValue(realDefinition('grok'));
			const fallbackCapabilities = mockGetAgentCapabilities();
			mockGetAgentCapabilities.mockImplementationOnce(() => ({
				...fallbackCapabilities,
				...realCapabilities(mockGetAgentDefinition().id),
			}));
			mockBuildAgentArgs.mockImplementationOnce(actual.buildAgentArgs);
			mockApplyOverrides.mockImplementationOnce(actual.applyAgentConfigOverrides);
		});

		it.each([
			['explicit remote path', '/remote/Grok Tools/grok'],
			['absent override', undefined],
			['empty override', ''],
		])('preserves SSH executable provenance with %s', async (_kind, customPath) => {
			mockGetAgentDefinition.mockReturnValue({
				...realDefinition('grok'),
				command: '/local/detection/must-not-reach-ssh/grok',
			});
			const store = sshStoreWithRemotes();
			const remote = store.getSshRemotes()[1];
			const script = 'fixture-owned-remote-script';
			mockWrapSpawnWithSsh.mockImplementationOnce(async (_input, _config, snapshot) => ({
				command: 'ssh',
				args: ['dev@r1.example.com'],
				cwd: '/fixture-client',
				sshStdinScript: script,
				sshRemoteUsed: snapshot.getSshRemotes()[0],
			}));
			const prompt = 'PRIVATE quoted "\u03bb"\r\nCue request';
			const config = createConfig({
				toolType: 'grok',
				projectRoot: '/chosen/remote project',
				customPath,
				customArgs: '--fixture-option "fixture value"',
				customEnvVars: { GROK_HOME: '/chosen/remote account' },
				appendSystemPrompt: 'SYSTEM',
				sshRemoteConfig: { enabled: true, remoteId: 'r1' },
				sshStore: store,
			});
			const result = await buildSpawnSpec(config, prompt);
			if (!result.ok) throw new Error(result.message);
			expect(mockWrapSpawnWithSsh).toHaveBeenCalledTimes(1);
			const [input, sshConfig, snapshot] = mockWrapSpawnWithSsh.mock.lastCall!;
			const artifact = result.spec.promptArtifact!;
			expect(artifact).toMatchObject({
				owner: 'remote',
				sshRemoteId: 'r1',
				encoding: 'utf8',
				mode: 0o600,
				flag: 'wx',
				cleanup: 'turn',
				content: JSON.stringify({
					type: 'acp',
					content: [{ type: 'text', text: embedSystemPromptInPrompt('SYSTEM', prompt) }],
				}),
			});
			expect(input).toMatchObject({
				command: customPath || 'grok',
				agentBinaryName: customPath || 'grok',
				cwd: '/chosen/remote project',
				customEnvVars: { GROK_HOME: '/chosen/remote account' },
				prompt: undefined,
				launchViaStdinScript: true,
			});
			expect(input.promptArtifact).toBe(artifact);
			expect(input.args.slice(-4)).toEqual([
				'--fixture-option',
				'fixture value',
				'--prompt-file',
				artifact.path,
			]);
			expect(input.args).not.toContain(prompt);
			expect(sshConfig).toEqual(config.sshRemoteConfig);
			expect(snapshot.getSshRemotes()).toEqual([remote]);
			expect(result.spec).toMatchObject({
				command: 'ssh',
				args: ['dev@r1.example.com'],
				cwd: '/fixture-client',
				sshStdinScript: script,
				sshRemoteUsed: remote,
				stdinPrompt: undefined,
			});
		});

		it.each(
			[false, true].flatMap((remote) =>
				['read', 'write', 'mixed', 'custom split', 'custom equals'].map((kind) => ({
					remote,
					kind,
				}))
			)
		)('refuses $kind before preparing a local/SSH spec (SSH=$remote)', async ({ remote, kind }) => {
			const grants =
				kind === 'read'
					? [read]
					: kind === 'write'
						? [write]
						: kind === 'mixed'
							? [read, { ...write, path: `${privateRoot}/second` }]
							: [];
			const config = createConfig({
				toolType: 'grok',
				session: { ...createConfig().session, toolType: 'grok', additionalDirectories: grants },
				customArgs:
					kind === 'custom split'
						? `--add-dir "${privateRoot}"`
						: kind === 'custom equals'
							? `--add-dir="${privateRoot}"`
							: undefined,
				...(remote
					? { sshRemoteConfig: { enabled: true, remoteId: 'r1' }, sshStore: sshStoreWithRemotes() }
					: {}),
			});
			const result = await buildSpawnSpec(config, privatePrompt);
			expect(result).toEqual({
				ok: false,
				message: kind.startsWith('custom')
					? 'Grok CLI has no qualified --add-dir argument for additional-directory grants.'
					: 'Grok CLI additional-directory read and write grants have no qualified native mechanism. Remove the grants to run with the selected working directory.',
			});
			expect(result).not.toHaveProperty('spec');
			expect(mockWrapSpawnWithSsh).not.toHaveBeenCalled();
			expect(ensureRemoteMaestroPProbed).not.toHaveBeenCalled();
			expect(createPluginRunProofFile).not.toHaveBeenCalled();
			expect(config.onLog).not.toHaveBeenCalled();
			for (const secret of [privateRoot, privatePrompt])
				expect(
					JSON.stringify([
						result,
						vi.mocked(logger.error).mock.calls,
						vi.mocked(logger.warn).mock.calls,
					])
				).not.toContain(secret);
		});

		it.each(
			[false, true].flatMap((remote) =>
				['empty', 'blank', 'disabled duplicate'].map((kind) => ({ remote, kind }))
			)
		)(
			'keeps the selected cwd/account/host for $kind grants (SSH=$remote)',
			async ({ remote, kind }) => {
				const additionalDirectories =
					kind === 'empty'
						? []
						: kind === 'blank'
							? [{ ...write, path: '  ' }]
							: [write, { ...read, read: false }];
				const store = sshStoreWithRemotes();
				if (remote)
					mockWrapSpawnWithSsh.mockImplementationOnce(async (input, _config, snapshot) => ({
						command: 'ssh',
						args: ['dev@r1.example.com'],
						cwd: '/fixture-client',
						sshRemoteUsed: snapshot.getSshRemotes()[0],
					}));
				const config = createConfig({
					toolType: 'grok',
					projectRoot: '/chosen/project',
					customEnvVars: { GROK_HOME: '/chosen/account' },
					session: { ...createConfig().session, toolType: 'grok', additionalDirectories },
					...(remote
						? { sshRemoteConfig: { enabled: true, remoteId: 'r1' }, sshStore: store }
						: {}),
				});
				const result = await buildSpawnSpec(config, privatePrompt);
				if (!result.ok) throw new Error(result.message);
				const launch = remote ? mockWrapSpawnWithSsh.mock.lastCall![0] : result.spec;
				expect(launch.cwd).toBe('/chosen/project');
				expect(remote ? launch.customEnvVars : launch.env).toMatchObject({
					GROK_HOME: '/chosen/account',
				});
				expect(launch.args).not.toContain('--add-dir');
				expect(launch.args).not.toContain('--resume'); // Cue always starts a fresh turn.
				expect(result.spec.promptArtifact).toMatchObject({
					owner: remote ? 'remote' : 'local',
					content: JSON.stringify({
						type: 'acp',
						content: [{ type: 'text', text: privatePrompt }],
					}),
				});
				if (remote)
					expect(result.spec.sshRemoteUsed).toMatchObject({ id: 'r1', host: 'r1.example.com' });
			}
		);

		it('retains Claude native read/write directory argument construction', async () => {
			mockGetAgentDefinition.mockReturnValue(realDefinition('claude-code'));
			const config = createConfig({
				enableMaestroP: false,
				session: {
					...createConfig().session,
					additionalDirectories: [read, { ...write, path: '/write-root' }],
				},
			});
			const result = await buildSpawnSpec(config, 'ordinary prompt');
			if (!result.ok) throw new Error(result.message);
			expect(result.spec.args).toEqual(
				expect.arrayContaining(['--add-dir', privateRoot, '/write-root'])
			);
			expect(result.spec.promptArtifact).toBeUndefined();
		});
	});

	describe('PR-0A inherited loader env sanitization (F-11, PM-07)', () => {
		it('strips inherited loader vars while preserving PATH and HOME', async () => {
			vi.stubEnv('LD_PRELOAD', '/tmp/evil.so');
			vi.stubEnv('DYLD_INSERT_LIBRARIES', '/tmp/evil.dylib');
			vi.stubEnv('BASH_ENV', '/tmp/evil.sh');
			vi.stubEnv('NODE_OPTIONS', '--require /tmp/evil.js');
			vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
			vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
			vi.stubEnv('HOME', '/Users/tester');
			try {
				const result = await buildSpawnSpec(createConfig({ enableMaestroP: false }), 'hello');
				expect(result.ok).toBe(true);
				if (!result.ok) return;
				expect(result.spec.env.PATH).toBeTruthy();
				expect(result.spec.env.HOME).toBe('/Users/tester');
				expect(result.spec.env.LD_PRELOAD).toBeUndefined();
				expect(result.spec.env.DYLD_INSERT_LIBRARIES).toBeUndefined();
				expect(result.spec.env.BASH_ENV).toBeUndefined();
				expect(result.spec.env.NODE_OPTIONS).toBeUndefined();
				expect(result.spec.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
				expect(result.spec.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
			} finally {
				vi.unstubAllEnvs();
			}
		});
	});
});
