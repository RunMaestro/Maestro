/**
 * Tests for the agents IPC handlers
 *
 * These tests verify the agent detection and configuration management API.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { ipcMain } from 'electron';
import { capabilitySnapshots } from '../../../../main/agents/capability-snapshot';
import {
	registerAgentsHandlers,
	clearRemoteCodexCommandCache,
	AgentsHandlerDependencies,
	REMOTE_WHICH_COMMAND,
} from '../../../../main/ipc/handlers/agents';
import { clearClaudeSlashCommandCache } from '../../../../main/agents/claude-slash-command-probe';
import { AGENT_MODES, type AgentMode } from '../../../helpers/mockSession';
import * as agentCapabilities from '../../../../main/agents';
import { getSshRemoteById } from '../../../../main/stores';
import { discoverCodexSkills } from '../../../../main/agents/codex-skills';
import { fetchCopilotModelsFromApi } from '../../../../main/agents/copilot-model-catalog';
import { makeGrokCommandObservation } from '../../../fixtures/grok-command-observation';
import * as spawnPath from '../../../../shared/maestro-lib/launch/spawn-path';
import { checkCustomPath } from '../../../../main/agents/path-prober';
import {
	CodexRpcRequestError,
	CodexRpcTransportError,
} from '../../../../main/codex-app-server/rpc-client';
import { captureException } from '../../../../main/utils/sentry';
import { logger } from '../../../../main/utils/logger';
import type { AgentDiscoveryRequest, AgentDiscoveryResult } from '../../../../shared/types';

vi.mock('../../../../main/utils/sentry', () => ({ captureException: vi.fn() }));
// Translation is registered but never invoked here.
vi.mock('../../../../main/provider-translation-service', () => ({
	ProviderTranslationService: class {},
}));

vi.mock('../../../../main/agents/path-prober', () => ({
	checkCustomPath: vi.fn(async (requestedPath: string) => ({ exists: true, path: requestedPath })),
}));

vi.mock('../../../../main/agents/codex-skills', () => ({
	discoverCodexSkills: vi.fn().mockRejectedValue(new Error('Unsupported skills/list')),
}));

// Mutable namespace for scoped PATH isolation; retain real launch-environment layering.
vi.mock('../../../../shared/maestro-lib/launch/spawn-path', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../shared/maestro-lib/launch/spawn-path')>()),
}));

// Mock electron's ipcMain
vi.mock('electron', () => ({
	ipcMain: {
		handle: vi.fn(),
		removeHandler: vi.fn(),
	},
}));

// Mock agents module (capabilities exports)
vi.mock('../../../../main/agents', async () => {
	const opencodeConfig = await import('../../../../main/agents/opencode-config');
	const codexConfig = await import('../../../../main/agents/codex-config');
	return {
		getAgentCapabilities: vi.fn(),
		AGENT_DEFINITIONS: [
			{ id: 'claude-code', name: 'Claude Code', binaryName: 'claude', configOptions: [] },
			{ id: 'codex', name: 'Codex', binaryName: 'codex', configOptions: [] },
			{ id: 'opencode', name: 'OpenCode', binaryName: 'opencode', configOptions: [] },
			{ id: 'omp', name: 'Oh My Pi', binaryName: 'omp', configOptions: [] },
			{ id: 'grok', name: 'Grok CLI', binaryName: 'grok', configOptions: [] },
			{ id: 'terminal', name: 'Terminal', binaryName: 'bash', configOptions: [] },
		],
		DEFAULT_CAPABILITIES: {
			supportsResume: false,
			supportsReadOnlyMode: false,
			supportsJsonOutput: false,
			supportsSessionId: false,
			supportsImageInput: false,
			supportsImageInputOnResume: false,
			supportsSlashCommands: false,
			supportsSessionStorage: false,
			supportsCostTracking: false,
			supportsUsageStats: false,
			supportsBatchMode: false,
			requiresPromptToStart: false,
			supportsStreaming: false,
			supportsResultMessages: false,
			supportsModelSelection: false,
			supportsStreamJsonInput: false,
		},
		parseOpenCodeConfig: opencodeConfig.parseOpenCodeConfig,
		extractModelsFromConfig: opencodeConfig.extractModelsFromConfig,
		getOpenCodeConfigPaths: opencodeConfig.getOpenCodeConfigPaths,
		getOpenCodeCommandDirs: opencodeConfig.getOpenCodeCommandDirs,
		withOpenCodeJsoncVariants: opencodeConfig.withOpenCodeJsoncVariants,
		getCodexSkillDirs: codexConfig.getCodexSkillDirs,
		getCodexPromptDirs: codexConfig.getCodexPromptDirs,
		parseCodexMarkdownDoc: codexConfig.parseCodexMarkdownDoc,
	};
});

// Mock the logger
vi.mock('../../../../main/utils/logger', () => ({
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
	},
}));

// Mock execFileNoThrow
vi.mock('../../../../main/utils/execFile', () => ({
	execFileNoThrow: vi.fn(),
}));

// Mock stores
vi.mock('../../../../main/stores', () => ({
	getSshRemoteById: vi.fn(),
}));

// Mock fs
vi.mock('fs', () => ({
	existsSync: vi.fn(),
	readdirSync: vi.fn(),
	accessSync: vi.fn(),
	constants: { F_OK: 0, R_OK: 4 },
	promises: {
		access: vi.fn(),
		readdir: vi.fn(),
		readFile: vi.fn(),
	},
}));

// Mock ssh-command-builder for remote model discovery tests
vi.mock('../../../../main/utils/ssh-command-builder', async (importOriginal) => ({
	// The real execSshCommand runs the mocked execFileNoThrow.
	...(await importOriginal<typeof import('../../../../main/utils/ssh-command-builder')>()),
	buildSshCommand: vi.fn().mockResolvedValue({ command: 'ssh', args: ['mock'] }),
	buildSshCommandWithStdin: vi.fn(),
}));

// The models.dev catalogue is a network read; tests hand it a list instead.
vi.mock('../../../../main/agents/copilot-model-catalog', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/agents/copilot-model-catalog')>()),
	fetchCopilotModelsFromApi: vi.fn().mockResolvedValue(null),
}));

// Mock stripAnsi (pass through by default)
vi.mock('../../../../main/utils/stripAnsi', () => ({
	stripAnsi: vi.fn((str: string) => str),
}));

import { execFileNoThrow } from '../../../../main/utils/execFile';
import { buildSshCommand } from '../../../../main/utils/ssh-command-builder';
import { setModelsRefreshedBroadcaster } from '../../../../main/agents/model-discovery';
import { MODELS_REFRESHED_CHANNEL } from '../../../../shared/agentModelsRefresh';
import * as fs from 'fs';
import { getCodexSkillDirs, getCodexPromptDirs } from '../../../../main/agents/codex-config';

/** Serve these SSH remotes through the shared store lookup the handlers read. */
function mockSshRemotes(remotes: { id: string }[]): void {
	vi.mocked(getSshRemoteById).mockImplementation(
		(id) => remotes.find((remote) => remote.id === id) as ReturnType<typeof getSshRemoteById>
	);
}

describe('agents IPC handlers', () => {
	let handlers: Map<string, (...args: never[]) => unknown>;
	let mockAgentDetector: {
		detectAgents: ReturnType<typeof vi.fn>;
		getAgent: ReturnType<typeof vi.fn>;
		clearCache: ReturnType<typeof vi.fn>;
		setCustomPaths: ReturnType<typeof vi.fn>;
		discoverModels: ReturnType<typeof vi.fn>;
		discoverGrokOptions: ReturnType<typeof vi.fn>;
	};
	let mockAgentConfigsStore: {
		get: ReturnType<typeof vi.fn>;
		set: ReturnType<typeof vi.fn>;
	};
	let deps: AgentsHandlerDependencies;

	beforeEach(() => {
		// Clear mocks
		vi.clearAllMocks();
		vi.mocked(discoverCodexSkills)
			.mockReset()
			.mockRejectedValue(
				new CodexRpcRequestError('skills/list', { code: -32601, message: 'Method not found' })
			);
		vi.mocked(checkCustomPath)
			.mockReset()
			.mockImplementation(async (requestedPath: string) => ({
				exists: true,
				path: requestedPath,
			}));
		vi.mocked(fs.readdirSync).mockReturnValue([] as any);
		vi.mocked(fs.accessSync).mockImplementation(() => undefined);

		// Create mock agent detector
		mockAgentDetector = {
			detectAgents: vi.fn(),
			getAgent: vi.fn(),
			clearCache: vi.fn(),
			setCustomPaths: vi.fn(),
			discoverModels: vi.fn(),
			discoverGrokOptions: vi.fn(),
		};

		// Create mock config store
		mockAgentConfigsStore = {
			get: vi.fn().mockReturnValue({}),
			set: vi.fn(),
		};

		// Create dependencies
		deps = {
			getAgentDetector: () => mockAgentDetector as any,
			agentConfigsStore: mockAgentConfigsStore as any,
		};

		// Capture all registered handlers
		handlers = new Map();
		vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
			handlers.set(channel, handler);
		});

		// Register handlers
		registerAgentsHandlers(deps);
		clearRemoteCodexCommandCache();
		clearClaudeSlashCommandCache();
	});

	afterEach(() => {
		handlers.clear();
	});

	describe('registration', () => {
		it('should register all agents handlers', () => {
			const expectedChannels = [
				'agents:translateProvider',
				'agents:detect',
				'agents:refresh',
				'agents:get',
				'agents:getCapabilities',
				'agents:getAllCapabilities',
				'agents:getConfig',
				'agents:setConfig',
				'agents:getConfigValue',
				'agents:setConfigValue',
				'agents:setCustomPath',
				'agents:getCustomPath',
				'agents:getAllCustomPaths',
				'agents:setCustomArgs',
				'agents:getCustomArgs',
				'agents:getAllCustomArgs',
				'agents:setCustomEnvVars',
				'agents:getCustomEnvVars',
				'agents:getAllCustomEnvVars',
				'agents:getKnownEnvVarKeys',
				'agents:getModels',
				'agents:getConfigOptions',
				'agents:discoverSlashCommands',
				// Capability snapshot bridge (status pill + reprobe + live events)
				'agents:getSnapshot',
				'agents:getAllSnapshots',
				'agents:reprobe',
				'agents:getMaestroPDetectedPath',
				'agents:getRemoteMaestroPAvailable',
				'agents:getClaudeUsageSnapshots',
				'agents:getClaudeUsageAccountKeys',
				'agents:getKnownAuthDirs',
				'agents:getLimitResetAt',
				'claude:usage:refresh-all',
				'agents:getCodexUsageSnapshots',
				'agents:getCodexUsageAccountKeys',
				// Codex rate-limit reset credits: READ the list, WRITE one back.
				'agents:getCodexResetCredits',
				'agents:consumeCodexResetCredit',
				// Claude usage-limit reset grants: READ the list, WRITE one back.
				'agents:getClaudeResetGrants',
				'agents:consumeClaudeResetGrant',
				'codex:usage:refresh-all',
				'agents:getProviderAccounts',
				'agents:resolveAccountDir',
				'agents:carryProviderSession',
			];

			for (const channel of expectedChannels) {
				expect(handlers.has(channel)).toBe(true);
			}
			expect(handlers.size).toBe(expectedChannels.length);
		});
	});

	it('reports a missing translation host without mutating configuration', async () => {
		const handler = handlers.get('agents:translateProvider')!;
		expect(
			await (handler as any)({}, { agentId: 'agent', destination: 'codex', action: 'apply' })
		).toEqual({ success: false, error: 'Provider translation host unavailable' });
	});
	describe('agents:getKnownAuthDirs', () => {
		it('returns canonical local auth paths from agent and session env vars', async () => {
			mockAgentConfigsStore.get.mockImplementation((key: string, fallback?: unknown) => {
				if (key !== 'configs') return fallback;
				return {
					'claude-code': {
						customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-agent' },
					},
					codex: {
						customEnvVars: { CODEX_HOME: '/Users/me/.codex-agent' },
					},
				};
			});
			const sessionsStore = {
				get: vi.fn().mockReturnValue([
					{
						toolType: 'claude-code',
						cwd: '/Users/me/project',
						customEnvVars: {
							CLAUDE_CONFIG_DIR: '/Users/me/work/../.claude-session',
						},
					},
					{
						toolType: 'codex',
						cwd: '/Users/me/project',
						customEnvVars: { CODEX_HOME: '/Users/me/.codex-session' },
					},
					{
						toolType: 'claude-code',
						cwd: 'ssh://host/project',
						sshRemoteId: 'remote-1',
						customEnvVars: { CLAUDE_CONFIG_DIR: '/remote/.claude' },
					},
					{
						toolType: 'codex',
						cwd: '/Users/me/project',
						sessionSshRemoteConfig: { enabled: true },
						customEnvVars: { CODEX_HOME: '/remote/.codex' },
					},
				]),
			};
			// The handler accepts electron-store's full Store shape, but reads only get().
			registerAgentsHandlers({
				...deps,
				sessionsStore: sessionsStore as unknown as NonNullable<
					AgentsHandlerDependencies['sessionsStore']
				>,
			});

			const handler = handlers.get('agents:getKnownAuthDirs');
			expect(handler).toBeDefined();
			const result = await handler?.({});

			expect(result).toEqual({
				claudeConfigDirs: [
					path.resolve('/Users/me/.claude-agent'),
					path.resolve('/Users/me/.claude-session'),
				],
				codexHomes: [
					path.resolve('/Users/me/.codex-agent'),
					path.resolve('/Users/me/.codex-session'),
				],
				grokHomes: [],
			});
		});

		it('excludes sessions whose migrated SSH enabled value explicitly enables SSH', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': {
					customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-agent' },
				},
				codex: {
					customEnvVars: { CODEX_HOME: '/Users/me/.codex-agent' },
				},
			});
			const sessionsStore = {
				get: vi.fn().mockReturnValue([
					{
						toolType: 'claude-code',
						cwd: '/Users/me/project',
						sessionSshRemoteConfig: { enabled: 'true' },
						customEnvVars: { CLAUDE_CONFIG_DIR: '/remote/.claude-migrated' },
					},
					{
						toolType: 'claude-code',
						cwd: '/Users/me/project',
						sessionSshRemoteConfig: { enabled: 'TRUE' },
						customEnvVars: { CLAUDE_CONFIG_DIR: '/remote/.claude-uppercase' },
					},
					{
						toolType: 'codex',
						cwd: '/Users/me/project',
						sessionSshRemoteConfig: { enabled: 1 },
						customEnvVars: { CODEX_HOME: '/remote/.codex-migrated' },
					},
				]),
			};
			registerAgentsHandlers({
				...deps,
				sessionsStore: sessionsStore as unknown as NonNullable<
					AgentsHandlerDependencies['sessionsStore']
				>,
			});

			const handler = handlers.get('agents:getKnownAuthDirs');
			const result = await handler?.({});

			expect(result).toEqual({
				claudeConfigDirs: [path.resolve('/Users/me/.claude-agent')],
				codexHomes: [path.resolve('/Users/me/.codex-agent')],
				grokHomes: [],
			});
		});

		it('includes session auth paths when a migrated SSH enabled value explicitly disables SSH', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': {
					customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-agent' },
				},
			});
			const sessionsStore = {
				get: vi.fn().mockReturnValue([
					{
						toolType: 'claude-code',
						cwd: '/Users/me/project',
						sessionSshRemoteConfig: { enabled: 'false' },
						customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-migrated' },
					},
				]),
			};
			registerAgentsHandlers({
				...deps,
				sessionsStore: sessionsStore as unknown as NonNullable<
					AgentsHandlerDependencies['sessionsStore']
				>,
			});

			const handler = handlers.get('agents:getKnownAuthDirs');
			const result = await handler?.({});

			expect(result).toEqual({
				claudeConfigDirs: [
					path.resolve('/Users/me/.claude-agent'),
					path.resolve('/Users/me/.claude-migrated'),
				],
				codexHomes: [],
				grokHomes: [],
			});
		});

		// Pins: Grok homes come from configured GROK_HOME values only,
		// through the same walk as the comparators, never from the implicit ~/.grok.
		// Keys are the provider-profile keys (resolveAgentAccountKey), so two agents
		// on one home collapse to one suggestion.
		it('collects configured Grok homes from provider settings and local Grok agents', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				grok: { customEnvVars: { GROK_HOME: '/Users/me/.grok-provider' } },
			});
			const sessionsStore = {
				get: vi.fn().mockReturnValue([
					{
						toolType: 'grok',
						cwd: '/Users/me/project',
						customEnvVars: { GROK_HOME: '/Users/me/.grok-agent' },
					},
					{
						toolType: 'grok',
						cwd: '/Users/me/other',
						customEnvVars: { GROK_HOME: '/Users/me/.grok-agent' },
					},
					{
						toolType: 'grok',
						cwd: '/Users/me/project',
						sshRemoteId: 'remote-1',
						customEnvVars: { GROK_HOME: '/remote/.grok' },
					},
					{
						toolType: 'codex',
						cwd: '/Users/me/project',
						customEnvVars: { GROK_HOME: '/Users/me/.grok-on-codex' },
					},
				]),
			};
			registerAgentsHandlers({
				...deps,
				sessionsStore: sessionsStore as unknown as NonNullable<
					AgentsHandlerDependencies['sessionsStore']
				>,
			});

			const result = await handlers.get('agents:getKnownAuthDirs')?.({});

			expect(result).toEqual({
				claudeConfigDirs: [],
				codexHomes: [],
				// The provider-profile account key (the configured value, trailing
				// separators stripped), not path.resolve: on Windows that would
				// prefix a drive the profile picker never sees.
				grokHomes: ['/Users/me/.grok-agent', '/Users/me/.grok-provider'],
			});
		});

		it('offers no Grok home when GROK_HOME is unset or blank', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				grok: { customEnvVars: { GROK_HOME: '   ' } },
			});
			const sessionsStore = {
				get: vi.fn().mockReturnValue([
					{ toolType: 'grok', cwd: '/Users/me/project', customEnvVars: {} },
					{
						toolType: 'grok',
						cwd: '/Users/me/project',
						customEnvVars: { GROK_HOME: '' },
					},
				]),
			};
			registerAgentsHandlers({
				...deps,
				sessionsStore: sessionsStore as unknown as NonNullable<
					AgentsHandlerDependencies['sessionsStore']
				>,
			});

			const result = (await handlers.get('agents:getKnownAuthDirs')?.({})) as {
				grokHomes: string[];
			};

			// Not the implicit ~/.grok default, and not a blank value resolved to a path.
			expect(result.grokHomes).toEqual([]);
		});
	});

	describe('agents:detect', () => {
		it('should return array of detected agents', async () => {
			const mockAgents = [
				{
					id: 'claude-code',
					name: 'Claude Code',
					binaryName: 'claude',
					command: 'claude',
					args: ['--print'],
					available: true,
					path: '/usr/local/bin/claude',
				},
				{
					id: 'opencode',
					name: 'OpenCode',
					binaryName: 'opencode',
					command: 'opencode',
					args: [],
					available: true,
					path: '/usr/local/bin/opencode',
				},
			];

			mockAgentDetector.detectAgents.mockResolvedValue(mockAgents);

			const handler = handlers.get('agents:detect');
			const result = await handler!({} as any);

			expect(mockAgentDetector.detectAgents).toHaveBeenCalled();
			expect(result).toHaveLength(2);
			expect(result[0].id).toBe('claude-code');
			expect(result[1].id).toBe('opencode');
		});

		it('should return empty array when no agents found', async () => {
			mockAgentDetector.detectAgents.mockResolvedValue([]);

			const handler = handlers.get('agents:detect');
			const result = await handler!({} as any);

			expect(result).toEqual([]);
		});

		it('should strip every arg-builder function so the payload survives IPC', async () => {
			// A definition carries arg builders (including ones added after this test was
			// written). Leaving even one behind makes the whole response fail to structured
			// clone, which strands the agent pickers on "Loading agents..." forever.
			mockAgentDetector.detectAgents.mockResolvedValue([
				{
					id: 'claude-code',
					name: 'Claude Code',
					binaryName: 'claude',
					available: true,
					resumeArgs: (id: string) => ['--resume', id],
					additionalDirArgs: (dirs: unknown[]) => dirs.map(() => '--add-dir'),
					configOptions: [{ id: 'model', argBuilder: (v: string) => ['--model', v] }],
				},
			]);

			const handler = handlers.get('agents:detect');
			const result = await handler!({} as any);

			expect(() => structuredClone(result)).not.toThrow();
			expect(result[0].id).toBe('claude-code');
		});

		it('should include agent id and path for each detected agent', async () => {
			const mockAgents = [
				{
					id: 'claude-code',
					name: 'Claude Code',
					binaryName: 'claude',
					command: 'claude',
					args: [],
					available: true,
					path: '/opt/homebrew/bin/claude',
				},
			];

			mockAgentDetector.detectAgents.mockResolvedValue(mockAgents);

			const handler = handlers.get('agents:detect');
			const result = await handler!({} as any);

			expect(result[0].id).toBe('claude-code');
			expect(result[0].path).toBe('/opt/homebrew/bin/claude');
		});

		it('should strip function properties from agent config before returning', async () => {
			const mockAgents = [
				{
					id: 'claude-code',
					name: 'Claude Code',
					binaryName: 'claude',
					command: 'claude',
					args: [],
					available: true,
					path: '/usr/local/bin/claude',
					// Function properties that should be stripped
					resumeArgs: (sessionId: string) => ['--resume', sessionId],
					modelArgs: (modelId: string) => ['--model', modelId],
					workingDirArgs: (dir: string) => ['-C', dir],
					imageArgs: (path: string) => ['-i', path],
					promptArgs: (prompt: string) => ['-p', prompt],
					configOptions: [
						{
							key: 'test',
							type: 'text',
							label: 'Test',
							description: 'Test option',
							default: '',
							argBuilder: (val: string) => ['--test', val],
						},
					],
				},
			];

			mockAgentDetector.detectAgents.mockResolvedValue(mockAgents);

			const handler = handlers.get('agents:detect');
			const result = await handler!({} as any);

			// Verify function properties are stripped
			expect(result[0].resumeArgs).toBeUndefined();
			expect(result[0].modelArgs).toBeUndefined();
			expect(result[0].workingDirArgs).toBeUndefined();
			expect(result[0].imageArgs).toBeUndefined();
			expect(result[0].promptArgs).toBeUndefined();
			// configOptions should still exist but without argBuilder
			expect(result[0].configOptions[0].argBuilder).toBeUndefined();
			expect(result[0].configOptions[0].key).toBe('test');
		});

		describe('SSH remote detection (issue #878)', () => {
			let mockSettingsStore: {
				get: ReturnType<typeof vi.fn>;
				set: ReturnType<typeof vi.fn>;
			};

			beforeEach(() => {
				mockSettingsStore = {
					get: vi.fn().mockReturnValue([]),
					set: vi.fn(),
				};

				vi.mocked(getSshRemoteById).mockImplementation((id) =>
					id === 'remote-1'
						? ({
								id: 'remote-1',
								host: 'dev.example.com',
								username: 'dev',
								port: 22,
								enabled: true,
							} as any)
						: undefined
				);

				handlers.clear();
				registerAgentsHandlers({
					...deps,
					settingsStore: mockSettingsStore as any,
				});

				vi.mocked(buildSshCommand).mockResolvedValue({
					command: 'ssh',
					args: ['-o', 'BatchMode=yes', 'dev@dev.example.com', 'mock'],
				});
			});

			it("uses POSIX 'command -v' (not 'which') to probe each agent binary", async () => {
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout: '/home/dev/.local/bin/claude\n',
					stderr: '',
				});

				const handler = handlers.get('agents:detect');
				await handler!({} as any, 'remote-1');

				// The remote detection piggybacks one extra maestro-p launch test
				// (`maestro-p --version`) on top of the per-agent binary probes, and,
				// when Grok is found, one read of its account catalog (`sh -c cat ...`)
				// for the context gauge, so the total is AGENT_DEFINITIONS.length + 2.
				const calls = vi.mocked(buildSshCommand).mock.calls;
				const hasGrok = agentCapabilities.AGENT_DEFINITIONS.some((a) => a.id === 'grok');
				expect(calls.length).toBe(
					agentCapabilities.AGENT_DEFINITIONS.length + 1 + (hasGrok ? 1 : 0)
				);
				expect(calls.filter(([, o]) => o.command === 'sh')).toHaveLength(hasGrok ? 1 : 0);

				// The maestro-p availability check is a LAUNCH test, not a path check:
				// it runs `maestro-p --version` (which loads node + node-pty) rather
				// than `command -v maestro-p`, so a host with no node fails it. The
				// trailing `--capabilities` asks whether it can relay a steer.
				const maestroPProbe = calls.find(([, o]) => o.command === 'maestro-p');
				expect(maestroPProbe).toBeDefined();
				expect(maestroPProbe![1].args).toEqual(['--version', '--capabilities']);

				// Every other (per-agent) probe should invoke 'command -v <binary>',
				// never 'which'. Asserting one such call per AGENT_DEFINITION catches
				// regressions that silently skip agents instead of just dropping to zero.
				const agentProbes = calls.filter(
					([, o]) => o.command !== 'maestro-p' && o.command !== 'sh'
				);
				expect(agentProbes.length).toBe(agentCapabilities.AGENT_DEFINITIONS.length);
				for (const [, options] of agentProbes) {
					expect(options.command).toBe('command');
					expect(options.args[0]).toBe('-v');
				}
			});

			it('marks the agent available and records the resolved remote path', async () => {
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout: '/home/dev/.claude/local/claude\n',
					stderr: '',
				});

				const handler = handlers.get('agents:detect');
				const result = await handler!({} as any, 'remote-1');

				const claude = result.find((a: any) => a.id === 'claude-code');
				expect(claude.available).toBe(true);
				expect(claude.path).toBe('/home/dev/.claude/local/claude');
			});

			it('marks the agent unavailable when command -v exits non-zero', async () => {
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 1,
					stdout: '',
					stderr: '',
				});

				const handler = handlers.get('agents:detect');
				const result = await handler!({} as any, 'remote-1');

				const claude = result.find((a: any) => a.id === 'claude-code');
				expect(claude.available).toBe(false);
				expect(claude.path).toBeUndefined();
			});
		});
	});

	describe('agents:get', () => {
		it('should return specific agent config by id', async () => {
			const mockAgent = {
				id: 'claude-code',
				name: 'Claude Code',
				binaryName: 'claude',
				command: 'claude',
				args: ['--print'],
				available: true,
				path: '/usr/local/bin/claude',
				version: '1.0.0',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const handler = handlers.get('agents:get');
			const result = await handler!({} as any, 'claude-code');

			expect(mockAgentDetector.getAgent).toHaveBeenCalledWith('claude-code');
			expect(result.id).toBe('claude-code');
			expect(result.name).toBe('Claude Code');
			expect(result.path).toBe('/usr/local/bin/claude');
		});

		it('should return null for unknown agent id', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(null);

			const handler = handlers.get('agents:get');
			const result = await handler!({} as any, 'unknown-agent');

			expect(mockAgentDetector.getAgent).toHaveBeenCalledWith('unknown-agent');
			expect(result).toBeNull();
		});

		describe('on an SSH remote', () => {
			beforeEach(() => {
				handlers.clear();
				registerAgentsHandlers({
					...deps,
					settingsStore: {
						get: vi.fn().mockReturnValue([
							{
								id: 'remote-1',
								host: 'dev.example.com',
								username: 'dev',
								port: 22,
								enabled: true,
							},
						]),
						set: vi.fn(),
					} as any,
				});
				vi.mocked(buildSshCommand).mockImplementation(async (_remote, options) => ({
					command: 'ssh',
					args: [options.command, ...(options.args ?? [])],
				}));
			});

			function remoteAnswers(lookup: string, list: { exitCode: number; stdout: string }) {
				vi.mocked(execFileNoThrow).mockImplementation(async (_cmd, args) => {
					const remote = (args as string[]) ?? [];
					if (remote[0] === 'type') return { ...list, stderr: '' };
					return { exitCode: 0, stdout: lookup, stderr: '' };
				});
			}

			it('lists every installation on the remote, the resolved one first', async () => {
				remoteAnswers('/home/dev/.local/bin/codex\n', {
					exitCode: 0,
					stdout: '/home/dev/.nvm/bin/codex\n/home/dev/.local/bin/codex\n',
				});
				const result = await handlers.get('agents:get')!({} as any, 'codex', 'remote-1');

				expect(result.path).toBe('/home/dev/.local/bin/codex');
				expect(result.allPaths).toEqual(['/home/dev/.local/bin/codex', '/home/dev/.nvm/bin/codex']);
				expect(buildSshCommand).toHaveBeenCalledWith(expect.objectContaining({ id: 'remote-1' }), {
					command: 'type',
					args: ['-a', '-p', 'codex'],
				});
			});

			it('writes the snapshot of the path it saw before it looks up the installations', async () => {
				let listStarted!: () => void;
				const started = new Promise<void>((resolve) => (listStarted = resolve));
				let answerList!: (value: { exitCode: number; stdout: string; stderr: string }) => void;
				vi.mocked(execFileNoThrow).mockImplementation(async (_cmd, args) => {
					if (((args as string[]) ?? [])[0] === 'type') {
						listStarted();
						return new Promise((resolve) => (answerList = resolve));
					}
					return { exitCode: 0, stdout: '/home/dev/.order/bin/codex\n', stderr: '' };
				});
				const pending = handlers.get('agents:get')!({} as any, 'codex', 'remote-1');
				await started;
				// A second request that answers first must not be overwritten by this one.
				expect(capabilitySnapshots.get('codex', 'remote-1')?.path).toBe(
					'/home/dev/.order/bin/codex'
				);
				answerList({ exitCode: 0, stdout: '', stderr: '' });
				await pending;
			});

			it('bounds the installation list with a timeout that ends ssh itself', async () => {
				remoteAnswers('/home/dev/.local/bin/codex\n', { exitCode: 0, stdout: '' });
				await handlers.get('agents:get')!({} as any, 'codex', 'remote-1');

				expect(execFileNoThrow).toHaveBeenCalledWith(
					'ssh',
					['type', '-a', '-p', 'codex'],
					undefined,
					{ timeout: 10000 }
				);
			});

			it('offers no list when the remote has one installation or the list fails', async () => {
				remoteAnswers('/home/dev/.local/bin/codex\n', {
					exitCode: 0,
					stdout: '/home/dev/.local/bin/codex\n',
				});
				const single = await handlers.get('agents:get')!({} as any, 'codex', 'remote-1');
				expect(single.allPaths).toBeUndefined();

				remoteAnswers('/home/dev/.local/bin/codex\n', { exitCode: 1, stdout: '' });
				const failed = await handlers.get('agents:get')!({} as any, 'codex', 'remote-1');
				expect(failed.available).toBe(true);
				expect(failed.allPaths).toBeUndefined();
			});
		});

		it('should strip function properties from returned agent', async () => {
			const mockAgent = {
				id: 'claude-code',
				name: 'Claude Code',
				resumeArgs: (id: string) => ['--resume', id],
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const handler = handlers.get('agents:get');
			const result = await handler!({} as any, 'claude-code');

			expect(result.resumeArgs).toBeUndefined();
			expect(result.id).toBe('claude-code');
		});
	});

	describe('agents:getCapabilities', () => {
		it('should return capabilities for known agent', async () => {
			const mockCapabilities = {
				supportsResume: true,
				supportsReadOnlyMode: true,
				supportsJsonOutput: true,
				supportsSessionId: true,
				supportsImageInput: true,
				supportsImageInputOnResume: true,
				supportsSlashCommands: true,
				supportsSessionStorage: true,
				supportsCostTracking: true,
				supportsUsageStats: true,
				supportsBatchMode: true,
				requiresPromptToStart: false,
				supportsStreaming: true,
				supportsResultMessages: true,
				supportsModelSelection: false,
				supportsStreamJsonInput: true,
				supportsThinkingDisplay: false,
				supportsContextMerge: false,
				supportsContextExport: false,
				supportsWizard: false,
				supportsGroupChatModeration: false,
				usesJsonLineOutput: false,
				usesCombinedContextWindow: false,
				supportsAppendSystemPrompt: false,
				supportsProjectMemory: false,
			};

			vi.mocked(agentCapabilities.getAgentCapabilities).mockReturnValue(mockCapabilities);

			const handler = handlers.get('agents:getCapabilities');
			const result = await handler!({} as any, 'claude-code');

			expect(agentCapabilities.getAgentCapabilities).toHaveBeenCalledWith('claude-code');
			expect(result).toEqual(mockCapabilities);
		});

		it('should return default capabilities for unknown agent', async () => {
			const defaultCaps = {
				supportsResume: false,
				supportsReadOnlyMode: false,
				supportsJsonOutput: false,
				supportsSessionId: false,
				supportsImageInput: false,
				supportsImageInputOnResume: false,
				supportsSlashCommands: false,
				supportsSessionStorage: false,
				supportsCostTracking: false,
				supportsUsageStats: false,
				supportsBatchMode: false,
				requiresPromptToStart: false,
				supportsStreaming: false,
				supportsResultMessages: false,
				supportsModelSelection: false,
				supportsStreamJsonInput: false,
				supportsThinkingDisplay: false,
				supportsContextMerge: false,
				supportsContextExport: false,
				supportsWizard: false,
				supportsGroupChatModeration: false,
				usesJsonLineOutput: false,
				usesCombinedContextWindow: false,
				supportsAppendSystemPrompt: false,
				supportsProjectMemory: false,
			};

			vi.mocked(agentCapabilities.getAgentCapabilities).mockReturnValue(defaultCaps);

			const handler = handlers.get('agents:getCapabilities');
			const result = await handler!({} as any, 'unknown-agent');

			expect(result.supportsResume).toBe(false);
			expect(result.supportsJsonOutput).toBe(false);
		});

		it('should include all expected capability fields', async () => {
			const mockCapabilities = {
				supportsResume: true,
				supportsReadOnlyMode: true,
				supportsJsonOutput: true,
				supportsSessionId: true,
				supportsImageInput: true,
				supportsImageInputOnResume: false,
				supportsSlashCommands: true,
				supportsSessionStorage: true,
				supportsCostTracking: true,
				supportsUsageStats: true,
				supportsBatchMode: true,
				requiresPromptToStart: false,
				supportsStreaming: true,
				supportsResultMessages: true,
				supportsModelSelection: true,
				supportsStreamJsonInput: true,
				supportsThinkingDisplay: false,
				supportsContextMerge: false,
				supportsContextExport: false,
				supportsWizard: false,
				supportsGroupChatModeration: false,
				usesJsonLineOutput: false,
				usesCombinedContextWindow: false,
				supportsAppendSystemPrompt: false,
				supportsProjectMemory: false,
			};

			vi.mocked(agentCapabilities.getAgentCapabilities).mockReturnValue(mockCapabilities);

			const handler = handlers.get('agents:getCapabilities');
			const result = await handler!({} as any, 'opencode');

			expect(result).toHaveProperty('supportsResume');
			expect(result).toHaveProperty('supportsReadOnlyMode');
			expect(result).toHaveProperty('supportsJsonOutput');
			expect(result).toHaveProperty('supportsSessionId');
			expect(result).toHaveProperty('supportsImageInput');
			expect(result).toHaveProperty('supportsImageInputOnResume');
			expect(result).toHaveProperty('supportsSlashCommands');
			expect(result).toHaveProperty('supportsSessionStorage');
			expect(result).toHaveProperty('supportsCostTracking');
			expect(result).toHaveProperty('supportsUsageStats');
			expect(result).toHaveProperty('supportsBatchMode');
			expect(result).toHaveProperty('requiresPromptToStart');
			expect(result).toHaveProperty('supportsStreaming');
			expect(result).toHaveProperty('supportsResultMessages');
			expect(result).toHaveProperty('supportsModelSelection');
			expect(result).toHaveProperty('supportsStreamJsonInput');
		});
	});

	describe('agents:getAllCapabilities', () => {
		it('should return an entry for every known agent definition', async () => {
			// Delegate to the REAL capability table so the assertions below are
			// about shipped values, not values this test invented.
			const real = await import('../../../../main/agents/capabilities');
			vi.mocked(agentCapabilities.getAgentCapabilities).mockImplementation(
				real.getAgentCapabilities
			);

			const handler = handlers.get('agents:getAllCapabilities');
			const result = (await handler!({} as any)) as Record<string, { supportsBatchMode: boolean }>;

			const expectedIds = agentCapabilities.AGENT_DEFINITIONS.map((def) => def.id);
			expect(Object.keys(result).sort()).toEqual([...expectedIds].sort());
			for (const id of expectedIds) {
				expect(result[id]).toBeDefined();
			}
		});

		it('should report the two poles of the dispatch capability bug', async () => {
			// opencode IS batch-capable and terminal is NOT. A background CLI
			// dispatch to opencode used to be dropped purely because nothing had
			// ever primed the renderer cache for it (finding V1).
			const real = await import('../../../../main/agents/capabilities');
			vi.mocked(agentCapabilities.getAgentCapabilities).mockImplementation(
				real.getAgentCapabilities
			);

			const handler = handlers.get('agents:getAllCapabilities');
			const result = (await handler!({} as any)) as Record<string, { supportsBatchMode: boolean }>;

			expect(result['opencode'].supportsBatchMode).toBe(true);
			expect(result['terminal'].supportsBatchMode).toBe(false);
		});
	});

	describe('agents:refresh', () => {
		it('should clear cache and return updated agent list', async () => {
			const mockAgents = [
				{ id: 'claude-code', name: 'Claude Code', available: true, path: '/bin/claude' },
			];

			mockAgentDetector.detectAgents.mockResolvedValue(mockAgents);

			const handler = handlers.get('agents:refresh');
			const result = await handler!({} as any);

			expect(mockAgentDetector.clearCache).toHaveBeenCalled();
			expect(mockAgentDetector.detectAgents).toHaveBeenCalled();
			expect(result.agents).toHaveLength(1);
			expect(result.debugInfo).toBeNull();
		});

		it('should return detailed debug info when specific agent requested', async () => {
			const mockAgents = [
				{ id: 'claude-code', name: 'Claude Code', available: false, binaryName: 'claude' },
			];

			mockAgentDetector.detectAgents.mockResolvedValue(mockAgents);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: '',
				stderr: 'claude: not found',
				exitCode: 1,
			});

			const handler = handlers.get('agents:refresh');
			const result = await handler!({} as any, 'claude-code');

			expect(mockAgentDetector.clearCache).toHaveBeenCalled();
			expect(result.debugInfo).not.toBeNull();
			expect(result.debugInfo.agentId).toBe('claude-code');
			expect(result.debugInfo.available).toBe(false);
			expect(result.debugInfo.error).toContain('failed');
		});

		it('should return debug info without error for available agent', async () => {
			const mockAgents = [
				{
					id: 'claude-code',
					name: 'Claude Code',
					available: true,
					path: '/bin/claude',
					binaryName: 'claude',
				},
			];

			mockAgentDetector.detectAgents.mockResolvedValue(mockAgents);

			const handler = handlers.get('agents:refresh');
			const result = await handler!({} as any, 'claude-code');

			expect(result.debugInfo).not.toBeNull();
			expect(result.debugInfo.agentId).toBe('claude-code');
			expect(result.debugInfo.available).toBe(true);
			expect(result.debugInfo.path).toBe('/bin/claude');
			expect(result.debugInfo.error).toBeNull();
		});

		// Parity (docs/parity/agent-ux-parity.md): the New Agent modal's per-agent refresh
		// re-detects where the agent will run. A local agent asks this machine; an SSH agent and
		// a hosted agent (which keeps its SSH remote) ask the remote, never this machine.
		describe('re-detects where the agent runs (local, SSH, hosted)', () => {
			beforeEach(() => {
				const settingsStore = {
					get: vi
						.fn()
						.mockReturnValue([
							{ id: 'remote-1', host: 'dev.example.com', username: 'dev', port: 22, enabled: true },
						]),
					set: vi.fn(),
				};
				handlers.clear();
				registerAgentsHandlers({ ...deps, settingsStore: settingsStore as any });
				vi.mocked(buildSshCommand).mockClear();
				vi.mocked(buildSshCommand).mockResolvedValue({ command: 'ssh', args: ['mock'] });
				mockAgentDetector.detectAgents.mockResolvedValue([
					{ id: 'claude-code', name: 'Claude Code', available: false, binaryName: 'claude' },
				]);
			});

			const refreshIn = async (mode: AgentMode) => {
				// Every remote probe finds nothing; the debug-facts script answers with the host facts.
				vi.mocked(execFileNoThrow).mockImplementation(async (_cmd, args) => {
					const text = (args ?? []).join(' ');
					if (text.includes('uname -s')) {
						return { exitCode: 0, stdout: 'Linux\n/home/dev\n/usr/bin:/bin\n', stderr: '' };
					}
					return { exitCode: 1, stdout: '', stderr: '' };
				});
				vi.mocked(buildSshCommand).mockImplementation(async (_remote, options) => ({
					command: 'ssh',
					args: ['dev@dev.example.com', options.command, ...(options.args ?? [])],
				}));
				const handler = handlers.get('agents:refresh');
				return handler!({} as any, 'claude-code', mode === 'local' ? undefined : 'remote-1');
			};

			it.each(AGENT_MODES)('%s: returns the same debug fields', async (mode) => {
				const local = await refreshIn('local');
				const result = await refreshIn(mode);
				expect(Object.keys(result.debugInfo).sort()).toEqual(Object.keys(local.debugInfo).sort());
				expect(result.debugInfo.agentId).toBe('claude-code');
				expect(result.debugInfo.available).toBe(false);
				expect(result.debugInfo.error).toBeTruthy();
			});

			it.each(['ssh', 'hosted'] as const)(
				'%s: detects on the remote and reads its platform, home, and PATH there',
				async (mode) => {
					mockAgentDetector.detectAgents.mockClear();
					mockAgentDetector.clearCache.mockClear();
					const result = await refreshIn(mode);
					expect(mockAgentDetector.detectAgents).not.toHaveBeenCalled();
					expect(mockAgentDetector.clearCache).not.toHaveBeenCalled();
					const probes = vi.mocked(buildSshCommand).mock.calls.map(([, o]) => o);
					expect(probes).toContainEqual(
						expect.objectContaining({ command: 'command', args: ['-v', 'claude'] })
					);
					expect(result.debugInfo).toMatchObject({
						binaryName: 'claude',
						platform: 'linux',
						homeDir: '/home/dev',
						envPath: '/usr/bin:/bin',
						whichCommand: REMOTE_WHICH_COMMAND,
					});
					expect(result.debugInfo.error).toContain('command -v claude');
					// The facts probe's ssh child has the same bound as the wait for it.
					const factsCall = vi
						.mocked(execFileNoThrow)
						.mock.calls.find(([, args]) => (args ?? []).join(' ').includes('uname -s'));
					expect(factsCall?.[3]).toMatchObject({ timeout: expect.any(Number) });
					// The agents come back tagged with the remote they were detected on.
					expect(result.agents.find((a: any) => a.id === 'claude-code')).toBeDefined();
				}
			);

			it('an unknown remote returns every agent unavailable with the reason, never this machine', async () => {
				mockAgentDetector.detectAgents.mockClear();
				const handler = handlers.get('agents:refresh');
				const result = await handler!({} as any, 'claude-code', 'gone-remote');
				expect(mockAgentDetector.detectAgents).not.toHaveBeenCalled();
				expect(result.agents.every((a: any) => a.available === false)).toBe(true);
				expect(result.debugInfo.error).toBe('SSH remote configuration not found: gone-remote');
				expect(result.debugInfo.platform).toBe('unknown');
			});
		});
	});

	describe('agents:getConfig', () => {
		it('should return configuration for agent', async () => {
			const mockConfigs = {
				'claude-code': { customPath: '/custom/path', model: 'gpt-4' },
			};

			mockAgentConfigsStore.get.mockReturnValue(mockConfigs);

			const handler = handlers.get('agents:getConfig');
			const result = await handler!({} as any, 'claude-code');

			expect(mockAgentConfigsStore.get).toHaveBeenCalledWith('configs', {});
			expect(result).toEqual({ customPath: '/custom/path', model: 'gpt-4' });
		});

		it('should return empty object for agent without config', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:getConfig');
			const result = await handler!({} as any, 'unknown-agent');

			expect(result).toEqual({});
		});
	});

	describe('agents:setConfig', () => {
		it('should set configuration for agent', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:setConfig');
			const result = await handler!({} as any, 'claude-code', { model: 'gpt-4', theme: 'dark' });

			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
				'claude-code': { model: 'gpt-4', theme: 'dark' },
			});
			expect(result).toBe(true);
		});

		it('should merge with existing configs for other agents', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				opencode: { model: 'ollama/qwen3' },
			});

			const handler = handlers.get('agents:setConfig');
			await handler!({} as any, 'claude-code', { customPath: '/custom' });

			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
				opencode: { model: 'ollama/qwen3' },
				'claude-code': { customPath: '/custom' },
			});
		});
	});

	describe('agents:getConfigValue', () => {
		it('should return specific config value for agent', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customPath: '/custom/path', model: 'gpt-4' },
			});

			const handler = handlers.get('agents:getConfigValue');
			const result = await handler!({} as any, 'claude-code', 'customPath');

			expect(result).toBe('/custom/path');
		});

		it('should return undefined for non-existent config key', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customPath: '/custom/path' },
			});

			const handler = handlers.get('agents:getConfigValue');
			const result = await handler!({} as any, 'claude-code', 'nonExistent');

			expect(result).toBeUndefined();
		});

		it('should return undefined for agent without config', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:getConfigValue');
			const result = await handler!({} as any, 'unknown-agent', 'model');

			expect(result).toBeUndefined();
		});
	});

	describe('agents:setConfigValue', () => {
		it('should set specific config value for agent', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { existing: 'value' },
			});

			const handler = handlers.get('agents:setConfigValue');
			const result = await handler!({} as any, 'claude-code', 'newKey', 'newValue');

			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
				'claude-code': { existing: 'value', newKey: 'newValue' },
			});
			expect(result).toBe(true);
		});

		it('should create agent config if it does not exist', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:setConfigValue');
			await handler!({} as any, 'new-agent', 'key', 'value');

			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
				'new-agent': { key: 'value' },
			});
		});
	});

	// The System Log Viewer shows these lines, and file logging (on by default on Windows) writes
	// them to disk, so they must carry the NAMES of the env vars an agent or an SSH remote is
	// configured with and never their values (RC-F07).
	describe('env var values in log lines', () => {
		// Names no keyword list knows (NPM_TOKEN, HF_TOKEN, MY_API) and one that is harmless
		// (EDITOR): the log masks all four, because it cannot tell them apart by name.
		const customEnvVars = {
			NPM_TOKEN: 'npm_synthetic0123456789abcdefghijklmnopqrst',
			HF_TOKEN: 'hf_synthetic0123456789abcdefghijklmnopqrstuv',
			MY_API: 'https://internal.synthetic.invalid/v2?key=synthetic-query-secret',
			EDITOR: 'vim',
		};
		const customEnvVarsDisabled = { PARKED_SECRET: 'parked-synthetic-secret-value' };
		const maskedEnvVars = {
			NPM_TOKEN: `[redacted, ${customEnvVars.NPM_TOKEN.length} chars]`,
			HF_TOKEN: `[redacted, ${customEnvVars.HF_TOKEN.length} chars]`,
			MY_API: `[redacted, ${customEnvVars.MY_API.length} chars]`,
			EDITOR: '[redacted, 3 chars]',
		};
		const everyValue = [...Object.values(customEnvVars), ...Object.values(customEnvVarsDisabled)];

		const invoke = (channel: string, ...args: unknown[]) =>
			(handlers.get(channel) as unknown as (...a: unknown[]) => Promise<unknown>)({}, ...args);

		const everythingLogged = () =>
			JSON.stringify([
				...vi.mocked(logger.error).mock.calls,
				...vi.mocked(logger.warn).mock.calls,
				...vi.mocked(logger.info).mock.calls,
				...vi.mocked(logger.debug).mock.calls,
			]);

		describe('agents:setConfig', () => {
			const message = 'Updated config for agent: claude-code';

			it('logs every customEnvVars value masked and keeps the names', async () => {
				mockAgentConfigsStore.get.mockReturnValue({});

				await invoke('agents:setConfig', 'claude-code', {
					model: 'gpt-4',
					customEnvVars,
					customEnvVarsDisabled,
				});

				expect(logger.info).toHaveBeenCalledWith(message, '[AgentConfig]', {
					model: 'gpt-4',
					customEnvVars: maskedEnvVars,
					customEnvVarsDisabled: { PARKED_SECRET: '[redacted, 29 chars]' },
				});
			});

			it('puts no env value into any log call', async () => {
				mockAgentConfigsStore.get.mockReturnValue({});

				await invoke('agents:setConfig', 'claude-code', { customEnvVars, customEnvVarsDisabled });

				const logged = everythingLogged();
				for (const value of everyValue) expect(logged).not.toContain(value);
			});

			it('stores the real values, and logs a copy instead of the stored object', async () => {
				mockAgentConfigsStore.get.mockReturnValue({});
				const config = {
					model: 'gpt-4',
					customEnvVars: { ...customEnvVars },
					customEnvVarsDisabled,
				};

				await invoke('agents:setConfig', 'claude-code', config);

				// The store gets the caller's own object, real values and all.
				const [key, stored] = mockAgentConfigsStore.set.mock.calls[0];
				expect(key).toBe('configs');
				expect(stored['claude-code']).toBe(config);
				expect(stored['claude-code'].customEnvVars).toEqual(customEnvVars);
				// A logger keeps its argument by reference, so the log must not be handed that object.
				const [, , logged] = vi.mocked(logger.info).mock.calls.find(([text]) => text === message)!;
				expect(logged).not.toBe(config);
				expect(config.customEnvVars).toEqual(customEnvVars);
			});

			it('masks an env record nested anywhere in the config, not only at the top', async () => {
				mockAgentConfigsStore.get.mockReturnValue({});

				await invoke('agents:setConfig', 'claude-code', {
					profiles: [{ name: 'work', customEnvVars: { NPM_TOKEN: 'nested-synthetic-token' } }],
				});

				expect(everythingLogged()).not.toContain('nested-synthetic-token');
				expect(logger.info).toHaveBeenCalledWith(message, '[AgentConfig]', {
					profiles: [{ name: 'work', customEnvVars: { NPM_TOKEN: '[redacted, 22 chars]' } }],
				});
			});

			it('logs a config with no env vars as it is', async () => {
				mockAgentConfigsStore.get.mockReturnValue({});

				await invoke('agents:setConfig', 'claude-code', { model: 'gpt-4', theme: 'dark' });

				expect(logger.info).toHaveBeenCalledWith(message, '[AgentConfig]', {
					model: 'gpt-4',
					theme: 'dark',
				});
			});
		});

		describe('agents:setConfigValue', () => {
			const messageFor = (key: string) => `Updated config ${key} for agent claude-code`;

			it.each([
				['customEnvVars', customEnvVars, maskedEnvVars],
				['customEnvVarsDisabled', customEnvVarsDisabled, { PARKED_SECRET: '[redacted, 29 chars]' }],
			])(
				'logs the %s record with every value masked and keeps the names',
				async (key, record, masked) => {
					mockAgentConfigsStore.get.mockReturnValue({});

					await invoke('agents:setConfigValue', 'claude-code', key, record);

					expect(logger.debug).toHaveBeenCalledWith(messageFor(key), '[AgentConfig]', {
						value: masked,
					});
					const logged = everythingLogged();
					for (const value of everyValue) expect(logged).not.toContain(value);
				}
			);

			it('stores the real values', async () => {
				mockAgentConfigsStore.get.mockReturnValue({});

				await invoke('agents:setConfigValue', 'claude-code', 'customEnvVars', customEnvVars);

				expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
					'claude-code': { customEnvVars },
				});
			});

			it('masks an env record inside a value stored under another key', async () => {
				mockAgentConfigsStore.get.mockReturnValue({});

				await invoke('agents:setConfigValue', 'claude-code', 'profile', {
					customEnvVars: { NPM_TOKEN: 'nested-synthetic-token' },
				});

				expect(everythingLogged()).not.toContain('nested-synthetic-token');
				expect(logger.debug).toHaveBeenCalledWith(messageFor('profile'), '[AgentConfig]', {
					value: { customEnvVars: { NPM_TOKEN: '[redacted, 22 chars]' } },
				});
			});

			it.each([
				['model', 'gpt-4'],
				['customPath', '/custom/bin/claude'],
				['theme', { mode: 'dark' }],
				['env', 'production'],
			])('logs %s as it is', async (key, value) => {
				mockAgentConfigsStore.get.mockReturnValue({});

				await invoke('agents:setConfigValue', 'claude-code', key, value);

				expect(logger.debug).toHaveBeenCalledWith(messageFor(key), '[AgentConfig]', { value });
			});
		});

		describe('agents:get over SSH', () => {
			// `buildSshCommand()` merges the remote's `remoteEnv` into the command it builds, as
			// `NAME='value'` ahead of the invocation, and its last argument is that whole line.
			const remoteEnv = {
				NPM_TOKEN: 'npm_synthetic0123456789abcdefghijklmnopqrst',
				MY_API: 'https://internal.synthetic.invalid/v2?key=synthetic-query-secret',
			};
			const connectionArgs = ['-o', 'BatchMode=yes', 'dev@dev.example.com'];
			const remoteLine = `/bin/bash -c "NPM_TOKEN='${remoteEnv.NPM_TOKEN}' MY_API='${remoteEnv.MY_API}' command -v claude"`;

			// One-shot mocks, so nothing set here outlives the test that asked for it.
			beforeEach(() => {
				const settingsStore = {
					get: vi.fn().mockReturnValue([
						{
							id: 'remote-1',
							host: 'dev.example.com',
							username: 'dev',
							port: 22,
							enabled: true,
							remoteEnv,
						},
					]),
					set: vi.fn(),
				};
				handlers.clear();
				registerAgentsHandlers({ ...deps, settingsStore: settingsStore as any });
				vi.mocked(buildSshCommand).mockResolvedValueOnce({
					command: 'ssh',
					args: [...connectionArgs, remoteLine],
					remoteCommandLine: "'command' '-v' 'claude'",
				});
				vi.mocked(execFileNoThrow).mockResolvedValueOnce({
					exitCode: 0,
					stdout: '/home/dev/.local/bin/claude\n',
					stderr: '',
				});
			});

			it('logs the connection arguments and the bare invocation, not the remote env', async () => {
				await invoke('agents:get', 'claude-code', 'remote-1');

				expect(logger.info).toHaveBeenCalledWith(
					"Executing SSH detection command for 'claude'",
					'[AgentDetector]',
					{
						command: 'ssh',
						args: connectionArgs,
						remoteCommandLine: "'command' '-v' 'claude'",
					}
				);
			});

			it('puts no remote env value into any log call', async () => {
				await invoke('agents:get', 'claude-code', 'remote-1');

				const logged = everythingLogged();
				for (const value of Object.values(remoteEnv)) expect(logged).not.toContain(value);
			});

			it('still runs the command it built, env and all', async () => {
				await invoke('agents:get', 'claude-code', 'remote-1');

				expect(execFileNoThrow).toHaveBeenCalledWith('ssh', [...connectionArgs, remoteLine]);
			});
		});
	});

	describe('agents:setCustomPath', () => {
		it('should set custom path for agent', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:setCustomPath');
			const result = await handler!({} as any, 'claude-code', '/custom/bin/claude');

			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
				'claude-code': { customPath: '/custom/bin/claude' },
			});
			expect(mockAgentDetector.setCustomPaths).toHaveBeenCalledWith({
				'claude-code': '/custom/bin/claude',
			});
			expect(result).toBe(true);
		});

		it('should clear custom path when null is passed', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customPath: '/old/path', otherConfig: 'value' },
			});

			const handler = handlers.get('agents:setCustomPath');
			const result = await handler!({} as any, 'claude-code', null);

			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
				'claude-code': { otherConfig: 'value' },
			});
			expect(mockAgentDetector.setCustomPaths).toHaveBeenCalledWith({});
			expect(result).toBe(true);
		});

		it('should update agent detector with all custom paths', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				opencode: { customPath: '/custom/opencode' },
			});

			const handler = handlers.get('agents:setCustomPath');
			await handler!({} as any, 'claude-code', '/custom/claude');

			expect(mockAgentDetector.setCustomPaths).toHaveBeenCalledWith({
				opencode: '/custom/opencode',
				'claude-code': '/custom/claude',
			});
		});
	});

	describe('agents:getCustomPath', () => {
		it('should return custom path for agent', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customPath: '/custom/bin/claude' },
			});

			const handler = handlers.get('agents:getCustomPath');
			const result = await handler!({} as any, 'claude-code');

			expect(result).toBe('/custom/bin/claude');
		});

		it('should return null when no custom path set', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:getCustomPath');
			const result = await handler!({} as any, 'claude-code');

			expect(result).toBeNull();
		});

		it('should return null for agent without config', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				opencode: { customPath: '/custom/opencode' },
			});

			const handler = handlers.get('agents:getCustomPath');
			const result = await handler!({} as any, 'unknown-agent');

			expect(result).toBeNull();
		});
	});

	describe('agents:getAllCustomPaths', () => {
		it('should return all custom paths', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customPath: '/custom/claude' },
				opencode: { customPath: '/custom/opencode' },
				codex: { model: 'gpt-4' }, // No customPath
			});

			const handler = handlers.get('agents:getAllCustomPaths');
			const result = await handler!({} as any);

			expect(result).toEqual({
				'claude-code': '/custom/claude',
				opencode: '/custom/opencode',
			});
		});

		it('should return empty object when no custom paths set', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:getAllCustomPaths');
			const result = await handler!({} as any);

			expect(result).toEqual({});
		});
	});

	describe('agents:setCustomArgs', () => {
		it('should set custom args for agent', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:setCustomArgs');
			const result = await handler!({} as any, 'claude-code', '--verbose --debug');

			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
				'claude-code': { customArgs: '--verbose --debug' },
			});
			expect(result).toBe(true);
		});

		it('should clear custom args when null or empty string passed', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customArgs: '--old-args', otherConfig: 'value' },
			});

			const handler = handlers.get('agents:setCustomArgs');
			await handler!({} as any, 'claude-code', null);

			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
				'claude-code': { otherConfig: 'value' },
			});
		});

		it('should trim whitespace from custom args', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:setCustomArgs');
			await handler!({} as any, 'claude-code', '  --verbose  ');

			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
				'claude-code': { customArgs: '--verbose' },
			});
		});
	});

	describe('agents:getCustomArgs', () => {
		it('should return custom args for agent', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customArgs: '--verbose --debug' },
			});

			const handler = handlers.get('agents:getCustomArgs');
			const result = await handler!({} as any, 'claude-code');

			expect(result).toBe('--verbose --debug');
		});

		it('should return null when no custom args set', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:getCustomArgs');
			const result = await handler!({} as any, 'claude-code');

			expect(result).toBeNull();
		});
	});

	describe('agents:getAllCustomArgs', () => {
		it('should return all custom args', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customArgs: '--verbose' },
				opencode: { customArgs: '--debug' },
				codex: { model: 'gpt-4' }, // No customArgs
			});

			const handler = handlers.get('agents:getAllCustomArgs');
			const result = await handler!({} as any);

			expect(result).toEqual({
				'claude-code': '--verbose',
				opencode: '--debug',
			});
		});

		it('should return empty object when no custom args set', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:getAllCustomArgs');
			const result = await handler!({} as any);

			expect(result).toEqual({});
		});
	});

	describe('agents:setCustomEnvVars', () => {
		it('should set custom env vars for agent', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:setCustomEnvVars');
			const result = await handler!({} as any, 'claude-code', { API_KEY: 'secret', DEBUG: 'true' });

			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
				'claude-code': { customEnvVars: { API_KEY: 'secret', DEBUG: 'true' } },
			});
			expect(result).toBe(true);
		});

		it('should clear custom env vars when null passed', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customEnvVars: { OLD: 'value' }, otherConfig: 'value' },
			});

			const handler = handlers.get('agents:setCustomEnvVars');
			await handler!({} as any, 'claude-code', null);

			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
				'claude-code': { otherConfig: 'value' },
			});
		});

		it('should clear custom env vars when empty object passed', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customEnvVars: { OLD: 'value' }, otherConfig: 'value' },
			});

			const handler = handlers.get('agents:setCustomEnvVars');
			await handler!({} as any, 'claude-code', {});

			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', {
				'claude-code': { otherConfig: 'value' },
			});
		});
	});

	describe('agents:getCustomEnvVars', () => {
		it('should return custom env vars for agent', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customEnvVars: { API_KEY: 'secret' } },
			});

			const handler = handlers.get('agents:getCustomEnvVars');
			const result = await handler!({} as any, 'claude-code');

			expect(result).toEqual({ API_KEY: 'secret' });
		});

		it('should return null when no custom env vars set', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:getCustomEnvVars');
			const result = await handler!({} as any, 'claude-code');

			expect(result).toBeNull();
		});
	});

	describe('agents:getAllCustomEnvVars', () => {
		it('should return all custom env vars', async () => {
			mockAgentConfigsStore.get.mockReturnValue({
				'claude-code': { customEnvVars: { KEY1: 'val1' } },
				opencode: { customEnvVars: { KEY2: 'val2' } },
				codex: { model: 'gpt-4' }, // No customEnvVars
			});

			const handler = handlers.get('agents:getAllCustomEnvVars');
			const result = await handler!({} as any);

			expect(result).toEqual({
				'claude-code': { KEY1: 'val1' },
				opencode: { KEY2: 'val2' },
			});
		});

		it('should return empty object when no custom env vars set', async () => {
			mockAgentConfigsStore.get.mockReturnValue({});

			const handler = handlers.get('agents:getAllCustomEnvVars');
			const result = await handler!({} as any);

			expect(result).toEqual({});
		});
	});

	describe('agents:getKnownEnvVarKeys', () => {
		it('remembers names set on agent configs, sessions, and the global environment', async () => {
			mockAgentConfigsStore.get.mockImplementation((key: string, fallback?: unknown) => {
				if (key !== 'configs') return fallback;
				return {
					'claude-code': {
						customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-agent' },
						customEnvVarsDisabled: { ANTHROPIC_BASE_URL: 'https://gateway.example' },
					},
					codex: { customEnvVars: { CODEX_HOME: '/Users/me/.codex-agent' } },
				};
			});
			const sessionsStore = {
				get: vi.fn().mockReturnValue([
					{ toolType: 'claude-code', customEnvVars: { MAX_THINKING_TOKENS: '31999' } },
					{ toolType: 'opencode', customEnvVars: { OPENCODE_CONFIG: '/Users/me/oc.json' } },
				]),
			};
			const settingsStore = {
				get: vi.fn().mockImplementation((key: string, fallback?: unknown) => {
					if (key === 'shellEnvVars') return { HTTPS_PROXY: 'http://proxy:3128' };
					if (key === 'shellEnvVarsDisabled') return { NO_PROXY: 'localhost' };
					return fallback;
				}),
			};
			registerAgentsHandlers({
				...deps,
				sessionsStore: sessionsStore as any,
				settingsStore: settingsStore as any,
			});

			const handler = handlers.get('agents:getKnownEnvVarKeys');
			expect(handler).toBeDefined();

			expect(await handler!({} as any)).toEqual({
				byProvider: {
					'claude-code': ['ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR', 'MAX_THINKING_TOKENS'],
					codex: ['CODEX_HOME'],
					opencode: ['OPENCODE_CONFIG'],
				},
				global: ['HTTPS_PROXY', 'NO_PROXY'],
			});
		});

		it('skips names with no value, so a half-finished row is never suggested back', async () => {
			mockAgentConfigsStore.get.mockImplementation((key: string, fallback?: unknown) => {
				if (key !== 'configs') return fallback;
				return { 'claude-code': { customEnvVars: { VAR: '', ANTHROPIC_MODEL: '  ' } } };
			});

			const handler = handlers.get('agents:getKnownEnvVarKeys');

			expect(await handler!({} as any)).toEqual({ byProvider: {}, global: [] });
		});
	});

	describe('selected Grok discovery', () => {
		const cwd = path.resolve('synthetic-discovery');
		const providerEnv = { GROK_HOME: path.join(cwd, 'provider'), XAI_API_KEY: 'provider-secret' };
		const globalEnv = { XAI_API_KEY: '', GROK_AUTH: 'global-secret' };
		let settingsStore: { get: ReturnType<typeof vi.fn> };
		let sessionsStore: { get: ReturnType<typeof vi.fn> };

		beforeEach(() => {
			mockAgentConfigsStore.get.mockReturnValue({
				grok: {
					customPath: path.join(cwd, 'provider-grok'),
					customEnvVars: providerEnv,
					model: 'saved-model',
					reasoningEffort: 'high',
				},
			});
			settingsStore = {
				get: vi.fn((key, fallback) => {
					if (key === 'shellEnvVars') return globalEnv;
					if (key === 'sshRemotes')
						return [
							{ id: 'remote', enabled: true },
							{ id: 'disabled', enabled: false },
						];
					return fallback;
				}),
			};
			sessionsStore = {
				get: vi.fn().mockReturnValue(
					['alice', 'bob', 'mismatch'].map((id) => ({
						id,
						toolType: id === 'mismatch' ? 'codex' : 'grok',
						cwd: path.join(cwd, id),
						customPath: path.join(cwd, id, 'grok'),
						customEnvVars: { GROK_HOME: path.join(cwd, id, 'state'), XAI_API_KEY: `${id}-secret` },
						customModel: `${id}-model`,
						customEffort: 'low',
					}))
				),
			};
			registerAgentsHandlers({
				...deps,
				settingsStore: settingsStore as any,
				sessionsStore: sessionsStore as any,
			});
			mockAgentDetector.discoverGrokOptions.mockResolvedValue({
				status: 'discovered',
				options: ['catalog-model'],
			});
		});

		describe('Grok command advertisements', () => {
			let readObservation: ReturnType<typeof vi.fn<typeof makeGrokCommandObservation>>;
			let missingOwner: boolean;
			let discover: (event: object, request: unknown, cwd?: string) => Promise<unknown>;
			const request = { providerId: 'grok', context: { kind: 'agent', sessionId: 'alice' } };
			const unavailable = { status: 'unavailable', commands: [] };

			beforeEach(() => {
				missingOwner = false;
				vi.spyOn(spawnPath, 'buildSpawnPath').mockImplementation((extraPaths) =>
					[...(extraPaths ?? []), path.resolve('fixture-bin')].join(path.delimiter)
				);
				readObservation = vi.fn(makeGrokCommandObservation);
				for (const session of sessionsStore.get()) {
					session.activeTabId = `${session.id}-tab`;
					session.aiTabs = [{ id: session.activeTabId, agentSessionId: `${session.id}-native` }];
				}
				registerAgentsHandlers({
					...deps,
					settingsStore: settingsStore as any,
					sessionsStore: sessionsStore as any,
					getProcessManager: () =>
						missingOwner
							? null
							: ({
									grokCommandObservation: readObservation,
								} as any),
				});
				discover = handlers.get('agents:discoverSlashCommands')! as typeof discover;
			});

			afterEach(() => {
				vi.restoreAllMocks();
				for (const operation of [
					execFileNoThrow,
					buildSshCommand,
					checkCustomPath,
					discoverCodexSkills,
					mockAgentDetector.getAgent,
					mockAgentDetector.discoverGrokOptions,
					fs.existsSync,
					fs.readdirSync,
					fs.accessSync,
					fs.promises.readdir,
					fs.promises.readFile,
				]) {
					expect(operation).not.toHaveBeenCalled();
				}
			});

			it.each([false, true])(
				'binds both saved accounts and selected tab settings (inherited=%s)',
				async (inherited) => {
					for (const session of sessionsStore.get().slice(0, 2)) {
						if (!inherited)
							Object.assign(session.aiTabs[0], { customModel: 'tab-model', customEffort: 'max' });
						const request = {
							providerId: 'grok',
							context: {
								kind: 'agent',
								sessionId: session.id,
								cwd: 'forged',
								customPath: 'forged',
								customEnvVars: { GROK_HOME: 'forged' },
								grokCommandObservation: { commands: ['forged'] },
							},
						};
						const result = await discover({}, request);
						expect(readObservation).toHaveBeenLastCalledWith({
							cwd: session.cwd,
							customPath: session.customPath,
							model: inherited ? session.customModel : 'tab-model',
							effort: inherited ? 'low' : 'max',
							sessionId: `${session.id}-native`,
							environment: {
								surface: 'desktop',
								defaultEnvVars: undefined,
								globalShellEnvVars: globalEnv,
								agentCustomEnvVars: providerEnv,
								sessionCustomEnvVars: session.customEnvVars,
							},
						});
						expect(result).toMatchObject({
							status: 'discovered',
							commands: [{ name: 'review', kind: 'native-command' }],
							binding: {
								route: 'grok-acp',
								sessionId: `${session.id}-native`,
								processGeneration: 'process-1',
								configGeneration: 'config-1',
								catalogRevision: 1,
								agentVersion: '1.0.70',
							},
						});
						expect(JSON.stringify(result)).not.toMatch(/secret|forged/);
						expect(JSON.stringify(result)).not.toContain(cwd);
					}
					expect(readObservation).toHaveBeenCalledTimes(2);
				}
			);

			it('inherits provider settings while preserving an explicitly empty account environment', async () => {
				const session = sessionsStore.get()[0];
				for (const key of ['customPath', 'customModel', 'customEffort']) delete session[key];
				session.customEnvVars = {};
				const result = await discover({}, request);
				expect(result).toMatchObject({ status: 'discovered' });
				expect(readObservation).toHaveBeenCalledWith(
					expect.objectContaining({
						customPath: path.join(cwd, 'provider-grok'),
						model: 'saved-model',
						effort: 'high',
						environment: expect.objectContaining({
							sessionCustomEnvVars: {},
							agentCustomEnvVars: providerEnv,
						}),
					})
				);
			});

			it.each([
				undefined,
				{ kind: 'draft', cwd },
				{ kind: 'provider-settings', cwd },
				{ kind: 'agent', sessionId: 'missing' },
				{ kind: 'agent', sessionId: 'mismatch' },
				{ kind: 'agent', sessionId: 'alice', model: 'stale-model' },
				{ kind: 'agent', sessionId: 'alice', effort: 'stale-effort' },
			])('refuses unowned or stale command context %j before observing', async (context) => {
				expect(await discover({}, { ...request, context })).toEqual({
					...unavailable,
					reason: 'missing-context',
				});
				expect(readObservation).not.toHaveBeenCalled();
			});

			it.each(['remote', 'disabled', 'missing'])(
				'refuses %s command discovery without a probe',
				async (target) => {
					sessionsStore.get()[0].sessionSshRemoteConfig = { enabled: true, remoteId: target };
					expect(await discover({}, request)).toEqual({
						...unavailable,
						reason: 'remote-unqualified',
					});
					expect(readObservation).not.toHaveBeenCalled();
				}
			);

			it('keeps discovery unavailable when the host has no observation reader', async () => {
				missingOwner = true;
				expect(await discover({}, request)).toEqual({
					...unavailable,
					reason: 'observation-unavailable',
				});
			});

			it('discards a receipt when the selected account changes while the read settles', async () => {
				readObservation.mockImplementation((selection) => {
					const receipt = makeGrokCommandObservation(selection);
					sessionsStore.get()[0].customEnvVars = { GROK_HOME: path.join(cwd, 'replacement') };
					return receipt;
				});
				expect(await discover({}, request)).toEqual({ ...unavailable, reason: 'missing-context' });
				expect(readObservation).toHaveBeenCalledTimes(1);
			});

			it('preserves legacy Grok null without detection or provider substitution', async () => {
				expect(await discover({}, 'grok', cwd)).toBeNull();
				expect(readObservation).not.toHaveBeenCalled();
			});
		});

		it('builds distinct saved account contexts on the host and ignores forged execution fields', async () => {
			const handler = handlers.get('agents:getModels')!;
			for (const [index, id] of ['alice', 'bob'].entries()) {
				const context = {
					kind: 'agent',
					sessionId: id,
					model: '',
					effort: '',
					cwd: 'forged-cwd',
					customPath: 'forged-path',
					customEnvVars: { GROK_HOME: 'forged-root' },
					environment: { surface: 'forged' },
					target: { kind: 'local' },
					configGeneration: 999,
				};
				const request = { providerId: 'grok', forceRefresh: true, context };
				const result = await handler({} as never, request as never);
				expect(mockAgentDetector.discoverGrokOptions).toHaveBeenNthCalledWith(
					index + 1,
					{
						target: { kind: 'local' },
						cwd: path.join(cwd, id),
						customPath: path.join(cwd, id, 'grok'),
						model: `${id}-model`,
						effort: 'low',
						environment: {
							surface: 'desktop',
							defaultEnvVars: undefined,
							globalShellEnvVars: globalEnv,
							agentCustomEnvVars: providerEnv,
							sessionCustomEnvVars: {
								GROK_HOME: path.join(cwd, id, 'state'),
								XAI_API_KEY: `${id}-secret`,
							},
						},
					},
					'model',
					true
				);
				expect(result).toEqual({
					status: 'discovered',
					options: ['catalog-model'],
				});
				expect(JSON.stringify(result)).not.toContain('secret');
				expect(JSON.stringify(result)).not.toContain(cwd);
			}
		});

		it.each(['draft', 'provider-settings'] as const)(
			'preserves absent, empty and blank %s environment selections',
			async (kind) => {
				for (const customEnvVars of [undefined, {}, { GROK_HOME: '', XAI_API_KEY: '  ' }]) {
					const request: AgentDiscoveryRequest = {
						providerId: 'grok',
						context: {
							kind,
							cwd,
							customPath: path.join(cwd, 'custom grok'),
							customEnvVars,
							model: 'manual-model',
							effort: 'max',
						},
					};
					await handlers.get('agents:getModels')!({} as never, request as never);
					const [selected, optionKey, refresh] =
						mockAgentDetector.discoverGrokOptions.mock.lastCall!;
					expect(refresh).toBe(false);
					expect(optionKey).toBe('model');
					expect(selected).toMatchObject({
						cwd,
						customPath: path.join(cwd, 'custom grok'),
						effort: 'max',
						model: 'manual-model',
					});
					expect(selected.environment).toEqual({
						surface: 'desktop',
						defaultEnvVars: undefined,
						sessionCustomEnvVars: customEnvVars,
						agentCustomEnvVars: providerEnv,
						globalShellEnvVars: globalEnv,
					});
				}
			}
		);

		it.each`
			selection                                                                                           | reason                              | options
			${undefined}                                                                                        | ${'missing-context'}                | ${[]}
			${{ kind: 'agent', sessionId: 'missing' }}                                                          | ${'missing-context'}                | ${[]}
			${{ kind: 'agent', sessionId: 'mismatch' }}                                                         | ${'missing-context'}                | ${[]}
			${{}}                                                                                               | ${'missing-context'}                | ${['saved-model']}
			${{ cwd: 'relative' }}                                                                              | ${'missing-context'}                | ${['saved-model']}
			${{ cwd, customEnvVars: { GROK_HOME: null } }}                                                      | ${'invalid-context'}                | ${[]}
			${{ cwd, sessionSshRemoteConfig: false }}                                                           | ${'invalid-context'}                | ${['saved-model']}
			${{ cwd, sessionSshRemoteConfig: null }}                                                            | ${'invalid-context'}                | ${['saved-model']}
			${{ kind: 'provider-settings', cwd, customPath: '' }}                                               | ${'executable-context-unavailable'} | ${['saved-model']}
			${{ cwd, sessionSshRemoteConfig: { enabled: true, remoteId: null } }}                               | ${'remote-unresolved'}              | ${['saved-model']}
			${{ cwd, sshRemoteId: 'absent' }}                                                                   | ${'remote-unresolved'}              | ${['saved-model']}
			${{ cwd, sshRemoteId: 'disabled' }}                                                                 | ${'remote-unresolved'}              | ${['saved-model']}
			${{ cwd, sshRemoteId: 'remote', sessionSshRemoteConfig: { enabled: false, remoteId: 'remote' } }}   | ${'remote-unresolved'}              | ${['saved-model']}
			${{ cwd, sshRemoteId: 'remote', sessionSshRemoteConfig: { enabled: true, remoteId: 'different' } }} | ${'remote-unresolved'}              | ${['saved-model']}
		`(
			'refuses unqualified context $selection ($reason)',
			async ({ selection, reason, options }) => {
				const context = selection && { kind: 'draft', ...selection };
				const request = { providerId: 'grok', context };
				for (const optionKey of ['model', 'effort', 'reasoningEffort']) {
					const result =
						optionKey === 'model'
							? await handlers.get('agents:getModels')!({} as never, request as never)
							: await handlers.get('agents:getConfigOptions')!(
									{} as never,
									request as never,
									optionKey as never
								);
					expect(result).toMatchObject({
						reason,
						options: optionKey === 'model' ? options : options.length ? ['high'] : [],
					});
				}

				expect(mockAgentDetector.discoverGrokOptions).not.toHaveBeenCalled();
				expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
				expect(buildSshCommand).not.toHaveBeenCalled();
				expect(execFileNoThrow).not.toHaveBeenCalled();
			}
		);

		describe('on an SSH remote', () => {
			const remoteCache = {
				identity: 'remote-account',
				models: {
					'grok-a': {
						api_key: 'remote-secret',
						info: {
							context_window: 256000,
							reasoning_efforts: [{ value: 'low' }, { value: 'high' }],
						},
					},
					'grok-b': { info: {} },
					'grok-hidden': { info: { hidden: true } },
				},
			};
			const remoteFile = (text: string) => ({
				exitCode: 0,
				stdout: `___MAESTRO_REMOTE_FILE_START___ /home/dev/.grok/models_cache.json\n${text}\n___MAESTRO_REMOTE_FILE_END___\n`,
				stderr: '',
			});
			const ask = (selection: Record<string, unknown>, optionKey: string) => {
				const request = { providerId: 'grok', context: { kind: 'draft', ...selection } };
				return optionKey === 'model'
					? handlers.get('agents:getModels')!({} as never, request as never)
					: handlers.get('agents:getConfigOptions')!(
							{} as never,
							request as never,
							optionKey as never
						);
			};

			it.each([
				{ cwd, sshRemoteId: 'remote' },
				{ cwd, sessionSshRemoteConfig: { enabled: true, remoteId: 'remote' } },
			])(
				"lists the remote account's models and efforts from its models_cache.json (%o)",
				async (selection) => {
					vi.mocked(execFileNoThrow).mockResolvedValue(remoteFile(JSON.stringify(remoteCache)));

					expect(await ask({ ...selection, model: 'grok-a' }, 'model')).toEqual({
						status: 'discovered',
						options: ['grok-a', 'grok-b'],
						configuredValue: 'grok-a',
					});
					expect(await ask({ ...selection, model: 'grok-a' }, 'reasoningEffort')).toEqual({
						status: 'discovered',
						options: ['low', 'high'],
						configuredValue: 'high',
					});
					// The agent's own GROK_HOME scopes the read to its account.
					expect(buildSshCommand).toHaveBeenCalledWith(
						expect.objectContaining({ id: 'remote' }),
						expect.objectContaining({
							command: 'sh',
							args: ['-c', expect.stringContaining(`${providerEnv.GROK_HOME}'/models_cache.json`)],
						})
					);
					expect(mockAgentDetector.discoverGrokOptions).not.toHaveBeenCalled();
				}
			);

			it('keeps a configured model the remote cache does not list, marked stale', async () => {
				vi.mocked(execFileNoThrow).mockResolvedValue(remoteFile(JSON.stringify(remoteCache)));

				expect(await ask({ cwd, sshRemoteId: 'remote' }, 'model')).toEqual({
					status: 'configured-fallback',
					options: ['grok-a', 'grok-b', 'saved-model'],
					configuredValue: 'saved-model',
					reason: 'metadata-unavailable',
				});
			});

			it('falls back to the configured values when the remote has no cache', async () => {
				vi.mocked(execFileNoThrow).mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });

				expect(await ask({ cwd, sshRemoteId: 'remote' }, 'model')).toMatchObject({
					reason: 'discovery-unavailable',
					options: ['saved-model'],
				});
				expect(await ask({ cwd, sshRemoteId: 'remote' }, 'effort')).toMatchObject({
					reason: 'discovery-unavailable',
					options: ['high'],
				});
			});

			it('reads the remote default account when the agent names no GROK_HOME', async () => {
				mockAgentConfigsStore.get.mockReturnValue({ grok: { model: 'saved-model' } });
				vi.mocked(execFileNoThrow).mockResolvedValue(remoteFile(JSON.stringify(remoteCache)));

				await ask({ cwd, sshRemoteId: 'remote' }, 'model');

				expect(buildSshCommand).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({
						args: ['-c', expect.stringContaining('"${GROK_HOME:-$HOME/.grok}"/models_cache.json')],
					})
				);
			});
		});

		it('keeps cleared provider settings unavailable rather than restoring saved model or effort', async () => {
			mockAgentDetector.discoverGrokOptions
				.mockResolvedValueOnce({
					status: 'unavailable',
					options: [],
					reason: 'discovery-unavailable',
				})
				.mockResolvedValueOnce({
					status: 'unavailable',
					options: [],
					reason: 'metadata-unavailable',
				});
			const request: AgentDiscoveryRequest = {
				providerId: 'grok',
				context: { kind: 'provider-settings', cwd, model: '', effort: '' },
			};
			expect(await handlers.get('agents:getModels')!({} as never, request as never)).toEqual({
				status: 'unavailable',
				options: [],
				reason: 'discovery-unavailable',
			});
			expect(
				await handlers.get('agents:getConfigOptions')!(
					{} as never,
					request as never,
					'reasoningEffort' as never
				)
			).toEqual({ status: 'unavailable', options: [], reason: 'metadata-unavailable' });
			expect(mockAgentDetector.discoverGrokOptions).toHaveBeenCalledTimes(2);
			for (const [context] of mockAgentDetector.discoverGrokOptions.mock.calls) {
				expect(context).toMatchObject({ model: '', effort: '' });
			}
		});

		it.each([false, true])(
			'returns only configured values when the owned observation is unavailable or fails (throws=%s)',
			async (throws) => {
				if (throws)
					mockAgentDetector.discoverGrokOptions.mockRejectedValue(
						new Error('GROK_AUTH=synthetic-private-bundle')
					);
				else
					mockAgentDetector.discoverGrokOptions.mockResolvedValue({
						status: 'configured-fallback',
						options: ['saved-model'],
						configuredValue: 'saved-model',
						reason: 'discovery-unavailable',
					});
				const request: AgentDiscoveryRequest = {
					providerId: 'grok',
					context: { kind: 'draft', cwd, customEnvVars: { GROK_AUTH: 'synthetic-private-bundle' } },
				};
				const result = await handlers.get('agents:getModels')!({} as never, request as never);
				expect(result).toEqual({
					status: 'configured-fallback',
					options: ['saved-model'],
					configuredValue: 'saved-model',
					reason: 'discovery-unavailable',
				});
				expect(mockAgentDetector.discoverGrokOptions).toHaveBeenCalledTimes(1);
				expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
				expect(checkCustomPath).not.toHaveBeenCalled();
				expect(execFileNoThrow).not.toHaveBeenCalled();
				expect(buildSshCommand).not.toHaveBeenCalled();
				if (throws)
					expect(captureException).toHaveBeenCalledWith(
						new Error('Selected agent discovery failed'),
						{ operation: 'agent:discovery' }
					);
				const diagnostics = JSON.stringify([
					result,
					...vi.mocked(captureException).mock.calls.map(([error]) => String(error)),
					...vi.mocked(logger.error).mock.calls,
					...vi.mocked(logger.warn).mock.calls,
					...vi.mocked(logger.info).mock.calls,
					...vi.mocked(logger.debug).mock.calls,
				]);
				expect(diagnostics).not.toContain('synthetic-private-bundle');
				expect(diagnostics).not.toContain('provider-secret');
				expect(diagnostics).not.toContain('global-secret');
			}
		);

		it.each(['effort', 'reasoningEffort'])(
			'preserves independent typed model/%s provenance',
			async (optionKey) => {
				const request: AgentDiscoveryRequest = {
					providerId: 'grok',
					forceRefresh: true,
					context: {
						kind: 'provider-settings',
						cwd,
						model: 'manual-model',
						effort: 'manual-effort',
					},
				};
				const cases: [AgentDiscoveryResult, AgentDiscoveryResult][] = [
					[
						{ status: 'discovered', options: [] },
						{ status: 'unavailable', options: [], reason: 'metadata-unavailable' },
					],
					[
						{
							status: 'configured-fallback',
							options: ['catalog-model', 'manual-model'],
							configuredValue: 'manual-model',
							reason: 'metadata-unavailable',
						},
						{ status: 'discovered', options: [] },
					],
					[
						{ status: 'unavailable', options: [], reason: 'discovery-unavailable' },
						{
							status: 'configured-fallback',
							options: ['manual-effort'],
							configuredValue: 'manual-effort',
							reason: 'metadata-unavailable',
						},
					],
				];
				for (const [modelResult, effortResult] of cases) {
					request.context = {
						kind: 'provider-settings',
						cwd,
						model: modelResult.configuredValue ?? '',
						effort: effortResult.configuredValue ?? '',
					};
					mockAgentDetector.discoverGrokOptions
						.mockResolvedValueOnce(modelResult)
						.mockResolvedValueOnce(effortResult);
					expect(await handlers.get('agents:getModels')!({} as never, request as never)).toEqual(
						modelResult
					);
					expect(
						await handlers.get('agents:getConfigOptions')!(
							{} as never,
							request as never,
							optionKey as never
						)
					).toEqual(effortResult);
					expect(mockAgentDetector.discoverGrokOptions).toHaveBeenLastCalledWith(
						expect.objectContaining({
							model: request.context.model,
							effort: request.context.effort,
						}),
						optionKey,
						true
					);
				}
				expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
			}
		);

		it('forwards changed selections on every request without accepting renderer ownership', async () => {
			for (const [index, model] of ['model-a', 'model-b'].entries()) {
				const customEnvVars = {
					GROK_HOME: path.join(cwd, model),
					GROK_XAI_API_BASE_URL: `https://${model}.invalid`,
				};
				const context = {
					kind: 'draft',
					cwd,
					model,
					effort: 'high',
					customEnvVars,
					agentVersion: `forged-${index}`,
					configGeneration: `forged-${index}`,
					grokAcpObservation: { configuration: { model }, processGeneration: 'forged' },
				};
				const result: AgentDiscoveryResult =
					index === 0
						? { status: 'discovered', options: ['high'] }
						: {
								status: 'configured-fallback',
								options: ['high'],
								configuredValue: 'high',
								reason: 'metadata-unavailable',
							};
				mockAgentDetector.discoverGrokOptions.mockResolvedValueOnce(result);
				expect(
					await handlers.get('agents:getConfigOptions')!(
						{} as never,
						{ providerId: 'grok', context } as never,
						'effort' as never
					)
				).toEqual(result);
				const [selected, optionKey, refresh] = mockAgentDetector.discoverGrokOptions.mock.lastCall!;
				expect(selected).toEqual({
					target: { kind: 'local' },
					cwd,
					customPath: path.join(cwd, 'provider-grok'),
					model,
					effort: 'high',
					environment: {
						surface: 'desktop',
						defaultEnvVars: undefined,
						globalShellEnvVars: globalEnv,
						agentCustomEnvVars: providerEnv,
						sessionCustomEnvVars: customEnvVars,
					},
				});
				expect([optionKey, refresh]).toEqual(['effort', false]);
			}
			expect(mockAgentDetector.discoverGrokOptions).toHaveBeenCalledTimes(2);
			expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
			expect(execFileNoThrow).not.toHaveBeenCalled();
			expect(buildSshCommand).not.toHaveBeenCalled();
		});

		it.each(['agents:getModels', 'agents:getConfigOptions'])(
			'rejects unscoped legacy Grok requests through %s',
			async (channel) => {
				await expect(
					handlers.get(channel)!({} as never, 'grok' as never, 'reasoningEffort' as never)
				).rejects.toThrow(
					'Grok discovery requires selected agent, draft or provider-settings context'
				);
				expect(mockAgentDetector.discoverGrokOptions).not.toHaveBeenCalled();
				expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
			}
		);
	});

	describe('agents:getModels', () => {
		it('should return models for agent', async () => {
			const mockModels = ['opencode/gpt-5-nano', 'ollama/qwen3:8b', 'anthropic/claude-sonnet'];

			mockAgentDetector.discoverModels.mockResolvedValue(mockModels);

			const handler = handlers.get('agents:getModels');
			const result = await handler!({} as any, 'opencode');

			expect(mockAgentDetector.discoverModels).toHaveBeenCalledWith('opencode', false);
			expect(result).toEqual(mockModels);
		});

		it('should pass forceRefresh flag to detector', async () => {
			mockAgentDetector.discoverModels.mockResolvedValue([]);

			const handler = handlers.get('agents:getModels');
			await handler!({} as any, 'opencode', true);

			expect(mockAgentDetector.discoverModels).toHaveBeenCalledWith('opencode', true);
		});

		describe('refreshed-models broadcast', () => {
			const broadcast = vi.fn();
			beforeEach(() => {
				broadcast.mockReset();
				setModelsRefreshedBroadcaster(broadcast);
			});
			afterEach(() => setModelsRefreshedBroadcaster(undefined));

			it('pushes the fresh list to every open picker on a forced refresh', async () => {
				mockAgentDetector.discoverModels.mockResolvedValue(['ollama/qwen3:8b', 'ollama/new']);

				const handler = handlers.get('agents:getModels');
				await handler!({} as any, 'opencode', true);

				expect(broadcast).toHaveBeenCalledWith(MODELS_REFRESHED_CHANNEL, {
					agentId: 'opencode',
					sshRemoteId: null,
					models: ['ollama/qwen3:8b', 'ollama/new'],
				});
			});

			it('stays quiet on a cached read', async () => {
				mockAgentDetector.discoverModels.mockResolvedValue(['ollama/qwen3:8b']);

				const handler = handlers.get('agents:getModels');
				await handler!({} as any, 'opencode', false);

				expect(broadcast).not.toHaveBeenCalled();
			});

			it('still returns the list when the broadcast throws', async () => {
				broadcast.mockImplementation(() => {
					throw new Error('window gone');
				});
				mockAgentDetector.discoverModels.mockResolvedValue(['ollama/qwen3:8b']);

				const handler = handlers.get('agents:getModels');
				await expect(handler!({} as any, 'opencode', true)).resolves.toEqual(['ollama/qwen3:8b']);
			});
		});

		it('should return empty array when agent does not support model selection', async () => {
			mockAgentDetector.discoverModels.mockResolvedValue([]);

			const handler = handlers.get('agents:getModels');
			const result = await handler!({} as any, 'claude-code');

			expect(result).toEqual([]);
		});

		describe('SSH remote model discovery', () => {
			let mockSettingsStore: {
				get: ReturnType<typeof vi.fn>;
				set: ReturnType<typeof vi.fn>;
			};

			beforeEach(() => {
				mockSettingsStore = {
					get: vi.fn().mockReturnValue([]),
					set: vi.fn(),
				};

				vi.mocked(getSshRemoteById).mockReset();

				// Re-register handlers with settingsStore
				handlers.clear();
				registerAgentsHandlers({
					...deps,
					settingsStore: mockSettingsStore as any,
				});
			});

			it('should discover models on SSH remote when sshRemoteId is provided', async () => {
				vi.mocked(getSshRemoteById).mockImplementation((id) =>
					id === 'remote-1'
						? ({
								id: 'remote-1',
								host: 'dev.example.com',
								user: 'dev',
								enabled: true,
							} as any)
						: undefined
				);

				vi.mocked(buildSshCommand).mockResolvedValue({
					command: 'ssh',
					args: ['-o', 'BatchMode=yes', 'dev@dev.example.com', 'opencode models'],
				});

				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout: 'opencode/gpt-5-nano\nollama/qwen3:8b\n',
					stderr: '',
				});

				const handler = handlers.get('agents:getModels');
				const result = await handler!({} as any, 'opencode', false, 'remote-1');

				expect(buildSshCommand).toHaveBeenCalledWith(
					expect.objectContaining({ id: 'remote-1', host: 'dev.example.com' }),
					expect.objectContaining({ command: 'opencode', args: ['models'] })
				);
				expect(result).toEqual(['opencode/gpt-5-nano', 'ollama/qwen3:8b']);
				expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
			});

			it('should still use disabled SSH remote (does not check enabled status)', async () => {
				vi.mocked(getSshRemoteById).mockImplementation((id) =>
					id === 'remote-disabled'
						? ({
								id: 'remote-disabled',
								host: 'dev.example.com',
								user: 'dev',
								enabled: false,
							} as any)
						: undefined
				);

				vi.mocked(buildSshCommand).mockResolvedValue({
					command: 'ssh',
					args: ['-o', 'BatchMode=yes', 'dev@dev.example.com', 'opencode models'],
				});

				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout: 'opencode/gpt-5-nano\n',
					stderr: '',
				});

				const handler = handlers.get('agents:getModels');
				const result = await handler!({} as any, 'opencode', true, 'remote-disabled');

				expect(buildSshCommand).toHaveBeenCalledWith(
					expect.objectContaining({ id: 'remote-disabled', enabled: false }),
					expect.objectContaining({ command: 'opencode', args: ['models'] })
				);
				expect(result).toEqual(['opencode/gpt-5-nano']);
			});

			it('should discover omp models over SSH via models --json', async () => {
				vi.mocked(getSshRemoteById).mockImplementation((id) =>
					id === 'remote-1'
						? ({
								id: 'remote-1',
								host: 'dev.example.com',
								user: 'dev',
								enabled: true,
							} as any)
						: undefined
				);

				vi.mocked(buildSshCommand).mockResolvedValue({
					command: 'ssh',
					args: ['-o', 'BatchMode=yes', 'dev@dev.example.com', 'omp models --json'],
				});

				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout: JSON.stringify({
						models: [
							{ id: 'claude-opus-4-8', selector: 'anthropic/claude-opus-4-8' },
							{ id: 'gpt-5.2', selector: 'openai-codex/gpt-5.2' },
						],
					}),
					stderr: '',
				});

				const handler = handlers.get('agents:getModels');
				const result = await handler!({} as any, 'omp', false, 'remote-1');

				expect(buildSshCommand).toHaveBeenCalledWith(
					expect.objectContaining({ id: 'remote-1', host: 'dev.example.com' }),
					expect.objectContaining({ command: 'omp', args: ['models', '--json'] })
				);
				expect(result).toEqual(['anthropic/claude-opus-4-8', 'openai-codex/gpt-5.2']);
			});

			it('lists Claude Code models on SSH from the aliases and the remote catalog, never `claude models`', async () => {
				mockSshRemotes([
					{ id: 'remote-claude', host: 'tome.example.com', user: 'dev', enabled: true },
				]);
				vi.mocked(buildSshCommand).mockResolvedValue({
					command: 'ssh',
					args: ['-o', 'BatchMode=yes', 'dev@tome.example.com', 'sh -c ...'],
				});
				const catalog = (surface: string, ids: string[]) =>
					JSON.stringify({ catalog: { surface, config: { models: ids.map((id) => ({ id })) } } });
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout: [
						'___MAESTRO_REMOTE_FILE_START___ /home/dev/.claude/cache/model-catalog/a-cc.json',
						catalog('cc', ['opus', 'claude-opus-5-5', 'claude-sonnet-5-5']),
						'___MAESTRO_REMOTE_FILE_END___',
						'___MAESTRO_REMOTE_FILE_START___ /home/dev/.claude/cache/model-catalog/b-chat.json',
						catalog('chat', ['chat-only-model']),
						'___MAESTRO_REMOTE_FILE_END___',
						'___MAESTRO_REMOTE_FILE_START___ /home/dev/.claude/cache/model-catalog/published-floor.json',
						catalog('cc', ['floor-index-model']),
						'___MAESTRO_REMOTE_FILE_END___',
						'',
					].join('\n'),
					stderr: '',
				});

				const handler = handlers.get('agents:getModels');
				const result = await handler!({} as any, 'claude-code', false, 'remote-claude');

				expect(buildSshCommand).toHaveBeenCalledTimes(1);
				const remoteOptions = vi.mocked(buildSshCommand).mock.calls[0][1];
				expect(remoteOptions).toMatchObject({ command: 'sh' });
				expect(remoteOptions.args?.[1]).toContain(
					'"${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/cache/model-catalog/*.json'
				);
				expect(result).toEqual([
					'fable',
					'sonnet',
					'opus',
					'haiku',
					'opus[1m]',
					'sonnet[1m]',
					'claude-opus-5-5',
					'claude-sonnet-5-5',
				]);
				expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
			});

			it('lists Codex models on SSH from the remote models_cache.json, never `codex models`', async () => {
				mockSshRemotes([
					{ id: 'remote-codex', host: 'arrows.example.com', user: 'dev', enabled: true },
				]);
				vi.mocked(buildSshCommand).mockResolvedValue({
					command: 'ssh',
					args: ['-o', 'BatchMode=yes', 'dev@arrows.example.com', 'sh -c ...'],
				});
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout: [
						'___MAESTRO_REMOTE_FILE_START___ /config/.codex/models_cache.json',
						JSON.stringify({
							models: [
								{ slug: 'gpt-6.2-sol', visibility: 'list' },
								{ slug: 'internal-only', visibility: 'hide' },
								{ slug: 'gpt-6.1-terra', visibility: 'list' },
							],
						}),
						'___MAESTRO_REMOTE_FILE_END___',
						'',
					].join('\n'),
					stderr: '',
				});

				const handler = handlers.get('agents:getModels');
				const result = await handler!({} as any, 'codex', false, 'remote-codex');

				expect(buildSshCommand).toHaveBeenCalledTimes(1);
				const remoteOptions = vi.mocked(buildSshCommand).mock.calls[0][1];
				expect(remoteOptions).toMatchObject({ command: 'sh' });
				expect(remoteOptions.args?.[1]).toContain(
					'"${CODEX_HOME:-$HOME/.codex}"/models_cache.json'
				);
				expect(result).toEqual(['gpt-6.2-sol', 'gpt-6.1-terra']);
				expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
			});

			it('does not cache an empty Codex list when the SSH remote cannot be read', async () => {
				mockSshRemotes([
					{ id: 'remote-codex-flaky', host: 'flaky.example.com', user: 'dev', enabled: true },
				]);
				vi.mocked(buildSshCommand).mockResolvedValue({
					command: 'ssh',
					args: ['dev@flaky.example.com', 'sh -c ...'],
				});
				vi.mocked(execFileNoThrow).mockResolvedValueOnce({
					exitCode: 255,
					stdout: '',
					stderr: 'ssh: connect to host flaky.example.com: Connection refused',
				});

				const handler = handlers.get('agents:getModels');
				expect(await handler!({} as any, 'codex', false, 'remote-codex-flaky')).toEqual([]);

				vi.mocked(execFileNoThrow).mockResolvedValueOnce({
					exitCode: 0,
					stdout: [
						'___MAESTRO_REMOTE_FILE_START___ /home/dev/.codex/models_cache.json',
						JSON.stringify({ models: [{ slug: 'gpt-6.2-sol' }] }),
						'___MAESTRO_REMOTE_FILE_END___',
						'',
					].join('\n'),
					stderr: '',
				});
				expect(await handler!({} as any, 'codex', false, 'remote-codex-flaky')).toEqual([
					'gpt-6.2-sol',
				]);
			});

			it("lists Copilot CLI models on SSH with the remote's configured model first, never `copilot models`", async () => {
				mockSshRemotes([
					{ id: 'remote-copilot', host: 'copilot.example.com', user: 'dev', enabled: true },
				]);
				vi.mocked(fetchCopilotModelsFromApi).mockResolvedValueOnce([
					'gpt-6.1-terra',
					'gpt-6.2-sol',
				]);
				vi.mocked(buildSshCommand).mockResolvedValue({
					command: 'ssh',
					args: ['dev@copilot.example.com', 'sh -c ...'],
				});
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout: [
						'___MAESTRO_REMOTE_FILE_START___ /home/dev/.copilot/config.json',
						JSON.stringify({ model: 'remote-only-model' }),
						'___MAESTRO_REMOTE_FILE_END___',
						'',
					].join('\n'),
					stderr: '',
				});

				const handler = handlers.get('agents:getModels');
				const result = await handler!({} as any, 'copilot-cli', false, 'remote-copilot');

				expect(buildSshCommand).toHaveBeenCalledTimes(1);
				const remoteOptions = vi.mocked(buildSshCommand).mock.calls[0][1];
				expect(remoteOptions).toMatchObject({ command: 'sh' });
				expect(remoteOptions.args?.[1]).toContain(
					'"${COPILOT_CONFIG_DIR:-$HOME/.copilot}"/config.json'
				);
				expect(result).toEqual(['remote-only-model', 'gpt-6.1-terra', 'gpt-6.2-sol']);
				expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
			});

			it.each([
				{
					agentId: 'pi',
					args: ['--list-models'],
					// Pi prints its table to stderr.
					stdout: '',
					stderr: [
						'provider   model              context  max-out  thinking  images',
						'anthropic  claude-opus-5-5    1M       128K     yes       yes',
						'openai     gpt-6.1-sol        400K     128K     yes       yes',
						'',
					].join('\n'),
					models: ['anthropic/claude-opus-5-5', 'openai/gpt-6.1-sol'],
				},
				{
					agentId: 'factory-droid',
					args: ['exec', '--help'],
					stdout: [
						'Available Models:',
						'  auto                         Auto Model',
						'  claude-opus-5-5              Opus 5.5 (default)',
						'  gpt-5.4-mini-fast            GPT-5.4 Mini Fast Mode [Deprecated]',
						'  glm-5.3                      GLM-5.3',
						'',
						'Custom Models:',
						'  custom:My-Local-Qwen-0       My Local Qwen',
						'',
						'Model details:',
						'  - Opus 5.5: supports reasoning: Yes',
					].join('\n'),
					stderr: '',
					models: ['claude-opus-5-5', 'glm-5.3', 'custom:My-Local-Qwen-0'],
				},
			])(
				'lists $agentId models on SSH with its listing command, never a bare `models` prompt',
				async ({ agentId, args, stdout, stderr, models }) => {
					mockSshRemotes([
						{ id: 'remote-list', host: 'list.example.com', user: 'dev', enabled: true },
					]);
					vi.mocked(execFileNoThrow).mockResolvedValue({ exitCode: 0, stdout, stderr });

					const handler = handlers.get('agents:getModels');
					expect(await handler!({} as any, agentId, false, 'remote-list')).toEqual(models);
					expect(buildSshCommand).toHaveBeenCalledWith(
						expect.objectContaining({ id: 'remote-list' }),
						expect.objectContaining({ args })
					);
					expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
				}
			);

			it("lists Qwen Code models on SSH from the remote's settings.json", async () => {
				mockSshRemotes([
					{ id: 'remote-qwen', host: 'qwen.example.com', user: 'dev', enabled: true },
				]);
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout: [
						'___MAESTRO_REMOTE_FILE_START___ /home/dev/.qwen/settings.json',
						JSON.stringify({
							model: { name: 'qwen3-coder-plus' },
							modelProviders: {
								openai: [{ id: 'gpt-6.1' }, { id: 'tiny', fastOnly: true }],
							},
						}),
						'___MAESTRO_REMOTE_FILE_END___',
						'',
					].join('\n'),
					stderr: '',
				});

				const handler = handlers.get('agents:getModels');
				expect(await handler!({} as any, 'qwen3-coder', false, 'remote-qwen')).toEqual([
					'qwen3-coder-plus',
					'gpt-6.1',
					'coder-model',
				]);
				const remoteOptions = vi.mocked(buildSshCommand).mock.calls[0][1];
				expect(remoteOptions).toMatchObject({ command: 'sh' });
				expect(remoteOptions.args?.[1]).toContain('"${QWEN_HOME:-$HOME/.qwen}"/settings.json');
			});

			it("lists Hermes models on SSH from the remote's config.yaml and picker cache", async () => {
				mockSshRemotes([
					{ id: 'remote-hermes', host: 'hermes.example.com', user: 'dev', enabled: true },
				]);
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout: [
						'___MAESTRO_REMOTE_FILE_START___ /home/dev/.hermes/config.yaml',
						'model:',
						'  default: anthropic/claude-opus-5.5',
						'  provider: openrouter',
						'___MAESTRO_REMOTE_FILE_END___',
						'___MAESTRO_REMOTE_FILE_START___ /home/dev/.hermes/provider_models_cache.json',
						JSON.stringify({
							openrouter: { models: ['openai/gpt-6.1', 'anthropic/claude-opus-5.5'] },
							nous: { models: ['other-provider-model'] },
						}),
						'___MAESTRO_REMOTE_FILE_END___',
						'',
					].join('\n'),
					stderr: '',
				});

				const handler = handlers.get('agents:getModels');
				expect(await handler!({} as any, 'hermes', false, 'remote-hermes')).toEqual([
					'anthropic/claude-opus-5.5',
					'openai/gpt-6.1',
				]);
				const script = vi.mocked(buildSshCommand).mock.calls[0][1].args?.[1];
				expect(script).toContain('"${HERMES_HOME:-$HOME/.hermes}"/config.yaml');
				expect(script).toContain('"${HERMES_HOME:-$HOME/.hermes}"/provider_models_cache.json');
			});

			it.each(['qwen3-coder', 'hermes', 'pi', 'factory-droid'])(
				'never asks %s for its models with a bare `models` word, which it would run as a prompt',
				async (agentId) => {
					mockSshRemotes([
						{ id: 'remote-plain', host: 'plain.example.com', user: 'dev', enabled: true },
					]);
					vi.mocked(execFileNoThrow).mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });

					const handler = handlers.get('agents:getModels');
					await handler!({} as any, agentId, false, 'remote-plain');
					for (const [, options] of vi.mocked(buildSshCommand).mock.calls) {
						expect(options.args).not.toContain('models');
					}
				}
			);

			it('still offers the Claude Code aliases when the SSH remote cannot be read', async () => {
				mockSshRemotes([
					{ id: 'remote-claude-down', host: 'down.example.com', user: 'dev', enabled: true },
				]);
				vi.mocked(buildSshCommand).mockResolvedValue({
					command: 'ssh',
					args: ['dev@down.example.com', 'sh -c ...'],
				});
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 255,
					stdout: '',
					stderr: 'ssh: connect to host down.example.com: Connection refused',
				});

				const handler = handlers.get('agents:getModels');
				const result = await handler!({} as any, 'claude-code', false, 'remote-claude-down');

				expect(result).toEqual(['fable', 'sonnet', 'opus', 'haiku', 'opus[1m]', 'sonnet[1m]']);
			});

			it('should throw when SSH remote not found', async () => {
				vi.mocked(getSshRemoteById).mockImplementation((id) =>
					id === 'remote-1'
						? ({ id: 'remote-1', host: 'dev.example.com', enabled: true } as any)
						: undefined
				);

				const handler = handlers.get('agents:getModels');
				await expect(handler!({} as any, 'opencode', false, 'nonexistent-remote')).rejects.toThrow(
					'SSH remote not found: nonexistent-remote'
				);
				expect(buildSshCommand).not.toHaveBeenCalled();
				expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
			});

			it('should fall through to local discovery when no sshRemoteId', async () => {
				const mockModels = ['model-a', 'model-b'];
				mockAgentDetector.discoverModels.mockResolvedValue(mockModels);

				const handler = handlers.get('agents:getModels');
				const result = await handler!({} as any, 'opencode', false);

				expect(mockAgentDetector.discoverModels).toHaveBeenCalledWith('opencode', false);
				expect(result).toEqual(mockModels);
				expect(buildSshCommand).not.toHaveBeenCalled();
			});
		});
	});

	describe('agents:discoverSlashCommands', () => {
		it('uses the selected Claude account for the probe and description enrichment', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'claude-code',
				available: true,
				path: '/usr/bin/claude',
			});
			vi.mocked(fs.existsSync).mockReturnValue(true);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				exitCode: 0,
				stdout: JSON.stringify({ type: 'system', subtype: 'init', slash_commands: ['work'] }),
				stderr: '',
			});
			await (
				handlers.get('agents:discoverSlashCommands') as (...args: unknown[]) => Promise<unknown>
			)({}, 'claude-code', '/test', undefined, undefined, { CLAUDE_CONFIG_DIR: '/accounts/work' });
			expect(execFileNoThrow).toHaveBeenCalledWith('/usr/bin/claude', expect.any(Array), '/test', {
				env: expect.objectContaining({ CLAUDE_CONFIG_DIR: '/accounts/work' }),
			});
			expect(fs.promises.readdir).toHaveBeenCalledWith(
				// The handler joins with the platform separator, so the expectation does too.
				expect.stringContaining(path.join('/accounts/work', 'skills')),
				expect.anything()
			);
		});

		it('does not probe local Claude accounts for an SSH host', async () => {
			expect(
				await (
					handlers.get('agents:discoverSlashCommands') as (...args: unknown[]) => Promise<unknown>
				)({}, 'claude-code', '/remote', undefined, 'ssh-1')
			).toBeNull();
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it('should return slash commands for Claude Code', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				path: '/usr/bin/claude',
				command: 'claude',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const initMessage = JSON.stringify({
				type: 'system',
				subtype: 'init',
				slash_commands: ['/help', '/compact', '/clear'],
			});

			vi.mocked(fs.existsSync).mockReturnValue(true);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: initMessage + '\n',
				stderr: '',
				exitCode: 0,
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'claude-code', '/test/project');

			expect(mockAgentDetector.getAgent).toHaveBeenCalledWith('claude-code');
			expect(execFileNoThrow).toHaveBeenCalledWith(
				'/usr/bin/claude',
				[
					'--print',
					'--verbose',
					'--output-format',
					'stream-json',
					'--dangerously-skip-permissions',
					'--no-session-persistence',
					'--',
					'/help',
				],
				'/test/project',
				{ env: expect.any(Object) }
			);
			expect(result).toEqual([{ name: '/help' }, { name: '/compact' }, { name: '/clear' }]);
		});

		it('enriches Claude skill commands with descriptions from SKILL.md frontmatter', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				path: '/usr/bin/claude',
				command: 'claude',
			};
			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const initMessage = JSON.stringify({
				type: 'system',
				subtype: 'init',
				slash_commands: ['/Research', '/help'],
			});

			vi.mocked(fs.existsSync).mockReturnValue(true);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: initMessage + '\n',
				stderr: '',
				exitCode: 0,
			});

			// Project-level skill directory lists Research; user-level has nothing.
			vi.mocked(fs.promises.readdir).mockImplementation(async (dir: any) => {
				if (String(dir).replace(/\\/g, '/') === '/test/project/.claude/skills') {
					return [{ name: 'Research', isDirectory: () => true }] as any;
				}
				const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				throw enoent;
			});
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath: any) => {
				const p = String(filePath).replace(/\\/g, '/');
				// Canonical uppercase SKILL.md is what Claude Code actually writes.
				if (p === '/test/project/.claude/skills/Research/SKILL.md') {
					return '---\nname: Research\ndescription: Deep literature review\n---\n\nBody';
				}
				const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				throw enoent;
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'claude-code', '/test/project');

			expect(result).toEqual([
				{ name: '/Research', description: 'Deep literature review' },
				{ name: '/help' }, // built-in, no skill file → no description
			]);
		});

		it('ignores a "description:" line that appears in the body (not the frontmatter)', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				path: '/usr/bin/claude',
				command: 'claude',
			};
			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			vi.mocked(fs.existsSync).mockReturnValue(true);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout:
					JSON.stringify({
						type: 'system',
						subtype: 'init',
						slash_commands: ['/Research'],
					}) + '\n',
				stderr: '',
				exitCode: 0,
			});

			vi.mocked(fs.promises.readdir).mockImplementation(async (dir: any) => {
				if (String(dir) === '/test/project/.claude/skills') {
					return [{ name: 'Research', isDirectory: () => true }] as any;
				}
				const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				throw enoent;
			});
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath: any) => {
				const p = String(filePath);
				// Frontmatter has no description; body contains a misleading
				// "description:" line that must NOT be picked up.
				if (p === '/test/project/.claude/skills/Research/SKILL.md') {
					return '---\nname: Research\n---\n\nSee description: this is body text.';
				}
				const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				throw enoent;
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'claude-code', '/test/project');

			expect(result).toEqual([{ name: '/Research' }]);
		});

		it('falls back to names-only when skill enrichment fails, preserving slash commands', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				path: '/usr/bin/claude',
				command: 'claude',
			};
			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			vi.mocked(fs.existsSync).mockReturnValue(true);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout:
					JSON.stringify({ type: 'system', subtype: 'init', slash_commands: ['/x', '/y'] }) + '\n',
				stderr: '',
				exitCode: 0,
			});

			// An unexpected failure on the skills dir (e.g. EACCES) should
			// NOT tear down the slash-command list - enrichment is
			// best-effort. The error is still captured by Sentry inside
			// discoverSlashCommands; the list itself survives.
			vi.mocked(fs.promises.readdir).mockImplementation(async () => {
				throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'claude-code', '/test/project');
			expect(result).toEqual([{ name: '/x' }, { name: '/y' }]);
		});

		it('should use custom path if provided', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				path: '/usr/bin/claude',
				command: 'claude',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const initMessage = JSON.stringify({
				type: 'system',
				subtype: 'init',
				slash_commands: ['/help'],
			});

			vi.mocked(fs.existsSync).mockReturnValue(true);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: initMessage + '\n',
				stderr: '',
				exitCode: 0,
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			await handler!({} as any, 'claude-code', '/test', '/custom/claude');

			expect(execFileNoThrow).toHaveBeenCalledWith('/custom/claude', expect.any(Array), '/test', {
				env: expect.any(Object),
			});
		});

		it('should return null for unsupported agents', async () => {
			const mockAgent = {
				id: 'terminal',
				available: true,
				path: '/bin/bash',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'terminal', '/test');

			expect(result).toBeNull();
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it('should return empty array when no custom commands exist for opencode', async () => {
			const mockAgent = {
				id: 'opencode',
				available: true,
				path: '/usr/bin/opencode',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			// All disk reads return ENOENT (no custom commands)
			const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			vi.mocked(fs.promises.readdir).mockRejectedValue(enoent);
			vi.mocked(fs.promises.readFile).mockRejectedValue(enoent);

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'opencode', '/test');

			// No built-in commands - only custom .md commands are discoverable
			expect(result).toEqual([]);
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it('should discover opencode commands from project .opencode/commands/*.md with prompt content', async () => {
			const mockAgent = {
				id: 'opencode',
				available: true,
				path: '/usr/bin/opencode',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			// Project commands dir has custom .md files
			vi.mocked(fs.promises.readdir).mockImplementation(async (dir) => {
				if (String(dir).replace(/\\/g, '/').includes('/test/.opencode/commands')) {
					return ['deploy.md', 'lint.md', 'README.txt'] as any;
				}
				throw enoent;
			});
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
				const p = String(filePath);
				if (p.endsWith('deploy.md')) return 'Deploy the application to production';
				if (p.endsWith('lint.md')) return 'Run linting on the codebase';
				throw enoent;
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'opencode', '/test');

			const names = result.map((c: any) => c.name);
			expect(names).toContain('deploy');
			expect(names).toContain('lint');
			// Non-.md files should be ignored
			expect(names).not.toContain('README.txt');
			// Custom commands should have prompt content
			const deployCmd = result.find((c: any) => c.name === 'deploy');
			expect(deployCmd.prompt).toBe('Deploy the application to production');
		});

		it('should discover opencode commands from ~/.opencode/commands/ (home directory)', async () => {
			const mockAgent = {
				id: 'opencode',
				available: true,
				path: '/usr/bin/opencode',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			const homeDir = require('os').homedir();
			vi.mocked(fs.promises.readdir).mockImplementation(async (dir) => {
				if (
					String(dir).replace(/\\/g, '/') ===
					`${String(homeDir).replace(/\\/g, '/')}/.opencode/commands`
				) {
					return ['octest.md'] as any;
				}
				throw enoent;
			});
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
				const p = String(filePath);
				if (p.endsWith('octest.md')) return 'Report your status.';
				throw enoent;
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'opencode', '/test');

			const names = result.map((c: any) => c.name);
			expect(names).toContain('octest');
			const octest = result.find((c: any) => c.name === 'octest');
			expect(octest.prompt).toBe('Report your status.');
		});

		it('should strip YAML frontmatter from command .md files', async () => {
			const mockAgent = {
				id: 'opencode',
				available: true,
				path: '/usr/bin/opencode',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			vi.mocked(fs.promises.readdir).mockImplementation(async (dir) => {
				if (String(dir).replace(/\\/g, '/').includes('/test/.opencode/commands')) {
					return ['deploy.md'] as any;
				}
				throw enoent;
			});
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
				const p = String(filePath);
				if (p.endsWith('deploy.md'))
					return '---\ndescription: Deploy cmd\nagent: build\n---\n\nDeploy the app.';
				throw enoent;
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'opencode', '/test');

			const deployCmd = result.find((c: any) => c.name === 'deploy');
			expect(deployCmd.prompt).toBe('Deploy the app.');
		});

		it('should discover opencode commands from opencode.json config', async () => {
			const mockAgent = {
				id: 'opencode',
				available: true,
				path: '/usr/bin/opencode',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			vi.mocked(fs.promises.readdir).mockRejectedValue(enoent);
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
				if (String(filePath).replace(/\\/g, '/').includes('/test/opencode.json')) {
					return JSON.stringify({ command: { 'my-cmd': { prompt: 'Do the thing' } } });
				}
				throw enoent;
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'opencode', '/test');

			const names = result.map((c: any) => c.name);
			expect(names).toContain('my-cmd');
			// Config commands should have prompt content
			const myCmd = result.find((c: any) => c.name === 'my-cmd');
			expect(myCmd.prompt).toBe('Do the thing');
		});

		it('should ignore array values in opencode.json command property', async () => {
			const mockAgent = {
				id: 'opencode',
				available: true,
				path: '/usr/bin/opencode',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			vi.mocked(fs.promises.readdir).mockRejectedValue(enoent);
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
				if (String(filePath).includes('/test/opencode.json')) {
					return JSON.stringify({ command: ['not', 'an', 'object'] });
				}
				throw enoent;
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'opencode', '/test');

			// Array config ignored, no built-ins - result should be empty
			expect(result).toEqual([]);
		});

		it('should gracefully handle malformed opencode.json and return empty array', async () => {
			const mockAgent = {
				id: 'opencode',
				available: true,
				path: '/usr/bin/opencode',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			vi.mocked(fs.promises.readdir).mockRejectedValue(enoent);
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
				if (String(filePath).includes('/test/opencode.json')) {
					return '{ invalid json, }';
				}
				throw enoent;
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'opencode', '/test');

			// Malformed JSON skipped gracefully, no built-ins - empty result
			expect(result).toEqual([]);
		});

		it('should honor OPENCODE_CONFIG env var for config discovery', async () => {
			const mockAgent = {
				id: 'opencode',
				available: true,
				path: '/usr/bin/opencode',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			const originalEnv = process.env.OPENCODE_CONFIG;
			process.env.OPENCODE_CONFIG = '/custom/path/opencode.json';

			const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			vi.mocked(fs.promises.readdir).mockRejectedValue(enoent);
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
				if (String(filePath) === '/custom/path/opencode.json') {
					return JSON.stringify({ command: { 'env-cmd': { prompt: 'From env config' } } });
				}
				throw enoent;
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'opencode', '/test');

			const envCmd = result.find((c: any) => c.name === 'env-cmd');
			expect(envCmd).toBeDefined();
			expect(envCmd.prompt).toBe('From env config');

			// Restore env
			if (originalEnv === undefined) {
				delete process.env.OPENCODE_CONFIG;
			} else {
				process.env.OPENCODE_CONFIG = originalEnv;
			}
		});

		it('should rethrow non-ENOENT errors for opencode discovery', async () => {
			const mockAgent = {
				id: 'opencode',
				available: true,
				path: '/usr/bin/opencode',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);

			// Permission error (not ENOENT)
			const permError = Object.assign(new Error('EACCES'), { code: 'EACCES' });
			vi.mocked(fs.promises.readdir).mockRejectedValue(permError);
			vi.mocked(fs.promises.readFile).mockRejectedValue(
				Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
			);

			const handler = handlers.get('agents:discoverSlashCommands');
			await expect(handler!({} as any, 'opencode', '/test')).rejects.toThrow('EACCES');
		});

		// ---- Codex (issue #1434) -------------------------------------------
		// Codex custom commands live on disk as skills / prompts. Maestro drives
		// Codex through headless `codex exec`, which does NOT expand a slash, so
		// every discovered command must carry its body as `prompt` for the
		// renderer to substitute before sending.

		const codexAgent = { id: 'codex', available: true, path: '/usr/bin/codex' };

		it.each([
			new CodexRpcRequestError('skills/list', { code: -32601, message: 'Method not found' }),
			new CodexRpcTransportError('initialize', 'Codex skill discovery exited'),
		])('falls back quietly for expected CLI failures: %s', async (error) => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);
			vi.mocked(discoverCodexSkills).mockRejectedValueOnce(error);
			vi.mocked(fs.promises.readdir).mockRejectedValue(
				Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
			);
			expect(await handlers.get('agents:discoverSlashCommands')!({}, 'codex', '/test')).toEqual([]);
			expect(captureException).not.toHaveBeenCalled();
		});

		it.each([
			new TypeError('Malformed skills/list response'),
			new CodexRpcRequestError('skills/list', { code: -32603, message: 'Internal error' }),
		])('reports unexpected discovery errors before falling back: %s', async (error) => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);
			vi.mocked(discoverCodexSkills).mockRejectedValueOnce(error);
			vi.mocked(fs.promises.readdir).mockRejectedValue(
				Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
			);
			expect(await handlers.get('agents:discoverSlashCommands')!({}, 'codex', '/test')).toEqual([]);
			expect(captureException).toHaveBeenCalledWith(error, {
				operation: 'discoverCodexSlashCommands',
			});
		});

		it('resolves a session custom binary even when the default Codex is unavailable', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({ ...codexAgent, available: false });
			const resolvedPath = path.resolve('custom', 'codex');
			vi.mocked(checkCustomPath).mockResolvedValueOnce({ exists: true, path: resolvedPath });
			vi.mocked(discoverCodexSkills).mockResolvedValueOnce([]);
			vi.mocked(fs.promises.readdir).mockRejectedValue(
				Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
			);

			expect(
				await handlers.get('agents:discoverSlashCommands')!({}, 'codex', '/test', '~/bin/codex')
			).toEqual([]);
			expect(checkCustomPath).toHaveBeenCalledWith('~/bin/codex');
			expect(discoverCodexSkills).toHaveBeenCalledWith(
				resolvedPath,
				'/test',
				expect.anything(),
				undefined
			);
		});

		it('falls back to the detected binary when a session custom binary is invalid', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);
			vi.mocked(checkCustomPath).mockResolvedValueOnce({ exists: false });
			vi.mocked(discoverCodexSkills).mockResolvedValueOnce([]);
			vi.mocked(fs.promises.readdir).mockRejectedValue(
				Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
			);
			await handlers.get('agents:discoverSlashCommands')!({}, 'codex', '/test', '/missing/codex');
			expect(discoverCodexSkills).toHaveBeenCalledWith(
				codexAgent.path,
				'/test',
				expect.anything(),
				undefined
			);
		});

		it('offers plugin and system skills reported by Codex, even outside the legacy skill dirs', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);
			const skills = [
				{
					name: 'mattpocock-skills:code-review',
					description: 'Review changes',
					prompt: '$mattpocock-skills:code-review',
				},
				{ name: 'skill-creator', description: 'Create skills', prompt: '$skill-creator' },
			];
			vi.mocked(discoverCodexSkills).mockResolvedValueOnce(skills);
			vi.mocked(fs.promises.readdir).mockRejectedValue(
				Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
			);

			const result = await handlers.get('agents:discoverSlashCommands')!(
				{} as any,
				'codex',
				'/test'
			);

			expect(result).toEqual(skills);
		});

		it('uses the session profile and custom binary for Codex skill discovery', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);
			mockAgentConfigsStore.get.mockReturnValue({
				codex: { customEnvVars: { CODEX_HOME: '/provider' } },
			});
			vi.mocked(discoverCodexSkills).mockResolvedValueOnce([]);
			vi.mocked(fs.promises.readdir).mockRejectedValue(
				Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
			);
			await handlers.get('agents:discoverSlashCommands')!(
				{} as any,
				'codex',
				'/test',
				'/custom/codex',
				undefined,
				{ CODEX_HOME: '/session' }
			);
			expect(discoverCodexSkills).toHaveBeenCalledWith(
				'/custom/codex',
				'/test',
				expect.objectContaining({ CODEX_HOME: '/session' }),
				undefined
			);
		});

		it('does not reintroduce disk skills disabled in the native skill list', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);
			vi.mocked(discoverCodexSkills).mockResolvedValueOnce([]);
			vi.mocked(fs.promises.readdir).mockRejectedValue(
				Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
			);
			expect(
				await handlers.get('agents:discoverSlashCommands')!({} as any, 'codex', '/test')
			).toEqual([]);
			expect(fs.promises.readdir).not.toHaveBeenCalledWith(expect.anything(), {
				withFileTypes: true,
			});
		});
		const enoentError = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

		/** Build a readdir/readFile pair backed by a virtual path -> content map. */
		const mockCodexDisk = (
			dirs: Record<string, { name: string; isDirectory: () => boolean }[]>,
			files: Record<string, string>
		) => {
			vi.mocked(fs.promises.readdir).mockImplementation(async (dir: any) => {
				const entries = dirs[String(dir)];
				if (!entries) throw enoentError();
				return entries as any;
			});
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath: any) => {
				const content = files[String(filePath)];
				if (content === undefined) throw enoentError();
				return content;
			});
		};

		it('discovers Codex skills and carries SKILL.md body as the prompt', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);

			const [projectSkills] = getCodexSkillDirs('/test');
			mockCodexDisk(
				{ [projectSkills]: [{ name: 'ship-it', isDirectory: () => true }] },
				{
					[path.join(projectSkills, 'ship-it', 'SKILL.md')]:
						'---\nname: ship-it\ndescription: Cut a release\n---\n\nRun the release checklist.',
				}
			);

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'codex', '/test');

			expect(result).toEqual([
				{
					name: 'ship-it',
					description: 'Cut a release',
					prompt: 'Run the release checklist.',
				},
			]);
			// Discovery is pure disk reads - it must never spawn the CLI.
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it('discovers legacy Codex prompts from <CODEX_HOME>/prompts/*.md', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);

			const globalPrompts = getCodexPromptDirs('/test')[1];
			// A prompts dir is read without withFileTypes, so it yields filenames.
			vi.mocked(fs.promises.readdir).mockImplementation(async (dir: any) => {
				if (String(dir) === globalPrompts) return ['triage.md', 'notes.txt'] as any;
				throw enoentError();
			});
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath: any) => {
				if (String(filePath) === path.join(globalPrompts, 'triage.md')) {
					return 'Triage the open bugs.';
				}
				throw enoentError();
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'codex', '/test');

			expect(result).toEqual([
				{ name: 'triage', description: undefined, prompt: 'Triage the open bugs.' },
			]);
		});

		it('skips Codex skills marked user-invocable: false', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);

			const [projectSkills] = getCodexSkillDirs('/test');
			mockCodexDisk(
				{
					[projectSkills]: [
						{ name: 'background', isDirectory: () => true },
						{ name: 'usable', isDirectory: () => true },
					],
				},
				{
					[path.join(projectSkills, 'background', 'SKILL.md')]:
						'---\nname: background\nuser-invocable: false\n---\nReference only.',
					[path.join(projectSkills, 'usable', 'SKILL.md')]: '---\nname: usable\n---\nDo it.',
				}
			);

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'codex', '/test');

			expect(result.map((c: any) => c.name)).toEqual(['usable']);
		});

		it("skips Codex's internal .system skills directory", async () => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);

			const [projectSkills] = getCodexSkillDirs('/test');
			mockCodexDisk(
				{ [projectSkills]: [{ name: '.system', isDirectory: () => true }] },
				{
					[path.join(projectSkills, '.system', 'SKILL.md')]:
						'---\nname: review-agent\n---\nInternal.',
				}
			);

			const handler = handlers.get('agents:discoverSlashCommands');
			expect(await handler!({} as any, 'codex', '/test')).toEqual([]);
		});

		it('lets a project-local Codex skill win over a same-named global one', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);

			const [projectSkills, globalSkills] = getCodexSkillDirs('/test');
			mockCodexDisk(
				{
					[projectSkills]: [{ name: 'dup', isDirectory: () => true }],
					[globalSkills]: [{ name: 'dup', isDirectory: () => true }],
				},
				{
					[path.join(projectSkills, 'dup', 'SKILL.md')]: 'project body',
					[path.join(globalSkills, 'dup', 'SKILL.md')]: 'global body',
				}
			);

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'codex', '/test');

			expect(result).toEqual([{ name: 'dup', description: undefined, prompt: 'project body' }]);
		});

		it('returns an empty list when Codex has no custom commands on disk', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);
			vi.mocked(fs.promises.readdir).mockRejectedValue(enoentError());
			vi.mocked(fs.promises.readFile).mockRejectedValue(enoentError());

			const handler = handlers.get('agents:discoverSlashCommands');
			expect(await handler!({} as any, 'codex', '/test')).toEqual([]);
		});

		it("probes a local Claude with the agent's account, a blank value cancelling the global one", async () => {
			handlers.clear();
			registerAgentsHandlers({
				...deps,
				settingsStore: {
					get: vi.fn((key: string) =>
						key === 'shellEnvVars' ? { CLAUDE_CONFIG_DIR: '/cfg/work' } : []
					),
					set: vi.fn(),
				} as any,
			});
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'claude-code',
				available: true,
				path: '/usr/bin/claude',
				command: 'claude',
			});
			vi.mocked(fs.existsSync).mockReturnValue(true);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: JSON.stringify({ type: 'system', subtype: 'init', slash_commands: ['/x'] }) + '\n',
				stderr: '',
				exitCode: 0,
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			await handler!({} as any, 'claude-code', '/proj', undefined, undefined, {
				CLAUDE_CONFIG_DIR: '',
				FOO: '1',
			});

			const options = vi.mocked(execFileNoThrow).mock.calls[0][3] as { env: NodeJS.ProcessEnv };
			expect(options.env.FOO).toBe('1');
			expect(options.env.CLAUDE_CONFIG_DIR).toBeUndefined();
		});

		describe('on an SSH remote (an SSH or a hosted agent)', () => {
			const remote = {
				id: 'remote-1',
				name: 'Dev Box',
				host: 'dev.example.com',
				username: 'dev',
				port: 22,
				enabled: true,
			};
			beforeEach(() => {
				handlers.clear();
				registerAgentsHandlers(deps);
				vi.mocked(getSshRemoteById).mockImplementation((id) =>
					id === remote.id ? (remote as any) : undefined
				);
				vi.mocked(buildSshCommand).mockImplementation(async (_remote, options) => ({
					command: 'ssh',
					args: [options.command, ...(options.args ?? [])],
				}));
			});

			it("discovers Codex skills on the remote, never this machine's", async () => {
				mockAgentDetector.getAgent.mockResolvedValue(codexAgent);
				const [projectSkills] = getCodexSkillDirs('/test');
				mockCodexDisk(
					{ [projectSkills]: [{ name: 'local-only', isDirectory: () => true }] },
					{ [path.join(projectSkills, 'local-only', 'SKILL.md')]: 'local body' }
				);
				vi.mocked(discoverCodexSkills).mockResolvedValueOnce([
					{ name: 'remote-skill', prompt: '$remote-skill' },
				]);
				// The remote has no prompt folders.
				vi.mocked(execFileNoThrow).mockResolvedValue({ exitCode: 2, stdout: '', stderr: '' });

				const handler = handlers.get('agents:discoverSlashCommands');
				const result = await handler!({} as any, 'codex', '/srv/test', undefined, 'remote-1', {
					CODEX_HOME: '/srv/codex',
				});

				expect(result).toEqual([{ name: 'remote-skill', prompt: '$remote-skill' }]);
				expect(discoverCodexSkills).toHaveBeenLastCalledWith('codex', '/srv/test', process.env, {
					config: expect.objectContaining({ id: 'remote-1' }),
					env: { CODEX_HOME: '/srv/codex' },
				});
				expect(fs.promises.readdir).not.toHaveBeenCalled();
				expect(mockAgentDetector.getAgent).not.toHaveBeenCalled();
			});

			it('runs the Claude /help probe on the remote, in the folder there', async () => {
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout:
						JSON.stringify({ type: 'system', subtype: 'init', slash_commands: ['/deploy'] }) + '\n',
					stderr: '',
				});

				const handler = handlers.get('agents:discoverSlashCommands');
				const result = await handler!({} as any, 'claude-code', '/srv/test', undefined, 'remote-1');

				expect(result).toEqual([{ name: '/deploy' }]);
				expect(buildSshCommand).toHaveBeenCalledWith(
					expect.objectContaining({ id: 'remote-1' }),
					expect.objectContaining({ command: 'claude', cwd: '/srv/test' })
				);
				// Nothing ran on this machine: only ssh was started.
				for (const [command] of vi.mocked(execFileNoThrow).mock.calls) {
					expect(command).toBe('ssh');
				}
				expect(mockAgentDetector.getAgent).not.toHaveBeenCalled();
				expect(fs.existsSync).not.toHaveBeenCalled();
			});

			it("probes Claude with the agent's own account vars", async () => {
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout:
						JSON.stringify({ type: 'system', subtype: 'init', slash_commands: ['/x'] }) + '\n',
					stderr: '',
				});

				const handler = handlers.get('agents:discoverSlashCommands');
				await handler!({} as any, 'claude-code', '/srv/acct', undefined, 'remote-1', {
					CLAUDE_CONFIG_DIR: '~/.claude-work',
				});

				expect(buildSshCommand).toHaveBeenCalledWith(
					expect.objectContaining({ id: 'remote-1' }),
					expect.objectContaining({
						cwd: '/srv/acct',
						env: expect.objectContaining({ CLAUDE_CONFIG_DIR: '~/.claude-work' }),
					})
				);
			});

			it('asks a remote Codex once per window, and again after an unreachable answer', async () => {
				clearRemoteCodexCommandCache();
				// The remote has no prompt folders (what `ls` answers for a missing folder).
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 1,
					stdout: '__LS_ERROR__\n__SYMDIR__\n',
					stderr: '',
				});
				const handler = handlers.get('agents:discoverSlashCommands');

				// Unreachable: Codex never answered, so nothing is kept.
				vi.mocked(discoverCodexSkills).mockRejectedValueOnce(new Error('ssh: connect failed'));
				expect(await handler!({} as any, 'codex', '/srv/cache', undefined, 'remote-1')).toEqual([]);
				vi.mocked(discoverCodexSkills).mockResolvedValueOnce([{ name: 's', prompt: '$s' }]);
				expect(await handler!({} as any, 'codex', '/srv/cache', undefined, 'remote-1')).toEqual([
					{ name: 's', prompt: '$s' },
				]);
				const calls = vi.mocked(discoverCodexSkills).mock.calls.length;
				// The answer Codex gave is kept: switching back does not ask again.
				expect(await handler!({} as any, 'codex', '/srv/cache', undefined, 'remote-1')).toEqual([
					{ name: 's', prompt: '$s' },
				]);
				expect(vi.mocked(discoverCodexSkills).mock.calls.length).toBe(calls);
			});

			it('does not keep a remote Codex list whose prompt folder could not be read', async () => {
				clearRemoteCodexCommandCache();
				vi.mocked(discoverCodexSkills).mockResolvedValue([{ name: 's', prompt: '$s' }]);
				// The prompt scan fails for a reason other than "folder missing".
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 2,
					stdout: '',
					stderr: 'ls: reading directory: Input/output error',
				});
				const handler = handlers.get('agents:discoverSlashCommands');
				await handler!({} as any, 'codex', '/srv/partial', undefined, 'remote-1');
				const calls = vi.mocked(discoverCodexSkills).mock.calls.length;
				await handler!({} as any, 'codex', '/srv/partial', undefined, 'remote-1');
				expect(vi.mocked(discoverCodexSkills).mock.calls.length).toBe(calls + 1);

				// Folders that are simply missing give a complete list, which is kept.
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 1,
					stdout: '__LS_ERROR__\n__SYMDIR__\n',
					stderr: '',
				});
				await handler!({} as any, 'codex', '/srv/partial', undefined, 'remote-1');
				await handler!({} as any, 'codex', '/srv/partial', undefined, 'remote-1');
				expect(vi.mocked(discoverCodexSkills).mock.calls.length).toBe(calls + 2);
			});

			it("lets a blank CODEX_HOME cancel the remote's for both Codex and the disk scan", async () => {
				clearRemoteCodexCommandCache();
				handlers.clear();
				registerAgentsHandlers({
					...deps,
					settingsStore: {
						get: vi.fn().mockReturnValue([{ ...remote, remoteEnv: { CODEX_HOME: '/srv/other' } }]),
						set: vi.fn(),
					} as any,
				});
				vi.mocked(discoverCodexSkills).mockResolvedValue([]);
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 1,
					stdout: '__LS_ERROR__\n__SYMDIR__\n',
					stderr: '',
				});
				await handlers.get('agents:discoverSlashCommands')!(
					{} as any,
					'codex',
					'/srv/blank',
					undefined,
					'remote-1',
					{ CODEX_HOME: '' }
				);
				// Neither Codex nor the disk scan is pointed at the cancelled /srv/other.
				const sent = [
					...vi
						.mocked(buildSshCommand)
						.mock.calls.map(([config, options]) =>
							JSON.stringify({ remoteEnv: config.remoteEnv, env: options.env })
						),
					...vi.mocked(execFileNoThrow).mock.calls.map(([, args]) => JSON.stringify(args)),
				];
				expect(sent.join('\n')).not.toContain('/srv/other');
				expect(vi.mocked(execFileNoThrow).mock.calls.length).toBeGreaterThan(0);
			});

			it.each(['claude-code', 'codex'])(
				'gives %s no list, and connects nowhere, when its remote is switched off',
				async (agentId) => {
					vi.mocked(getSshRemoteById).mockImplementation((id) =>
						id === remote.id ? ({ ...remote, enabled: false } as any) : undefined
					);
					const result = await handlers.get('agents:discoverSlashCommands')!(
						{} as any,
						agentId,
						'/srv/off',
						undefined,
						'remote-1'
					);
					expect(result).toBeNull();
					expect(execFileNoThrow).not.toHaveBeenCalled();
					expect(discoverCodexSkills).not.toHaveBeenCalled();
				}
			);

			it('gives no list, and runs nothing here, when the remote is unknown', async () => {
				const handler = handlers.get('agents:discoverSlashCommands');
				const result = await handler!({} as any, 'claude-code', '/srv/test', undefined, 'gone');

				expect(result).toBeNull();
				expect(execFileNoThrow).not.toHaveBeenCalled();
				expect(mockAgentDetector.getAgent).not.toHaveBeenCalled();
			});
		});

		it('rethrows non-ENOENT errors from Codex discovery so Sentry sees them', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(codexAgent);
			vi.mocked(fs.promises.readdir).mockRejectedValue(
				Object.assign(new Error('EACCES'), { code: 'EACCES' })
			);

			const handler = handlers.get('agents:discoverSlashCommands');
			await expect(handler!({} as any, 'codex', '/test')).rejects.toThrow('EACCES');
		});

		it('should return null when agent is not available', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({ id: 'claude-code', available: false });

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'claude-code', '/test');

			expect(result).toBeNull();
		});

		it('should return null when command fails', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				path: '/usr/bin/claude',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: '',
				stderr: 'Error',
				exitCode: 1,
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'claude-code', '/test');

			expect(result).toBeNull();
		});

		it('should return null when no init message found in output', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				path: '/usr/bin/claude',
			};

			mockAgentDetector.getAgent.mockResolvedValue(mockAgent);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: 'some non-json output\n',
				stderr: '',
				exitCode: 0,
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'claude-code', '/test');

			expect(result).toBeNull();
		});

		describe('OpenCode over SSH', () => {
			/** Run remote discovery for `cwd` and return the `sh -c` script it built. */
			async function remoteScriptFor(cwd: string): Promise<string> {
				vi.mocked(getSshRemoteById).mockImplementation((id) =>
					id === 'remote-1'
						? ({ id: 'remote-1', host: 'dev.example.com', user: 'dev', enabled: true } as any)
						: undefined
				);
				vi.mocked(buildSshCommand).mockResolvedValue({ command: 'ssh', args: ['mock'] });
				vi.mocked(execFileNoThrow).mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });

				const handler = handlers.get('agents:discoverSlashCommands');
				await handler!({} as any, 'opencode', cwd, undefined, 'remote-1');

				const [, options] = vi.mocked(buildSshCommand).mock.calls.at(-1)!;
				expect(options.command).toBe('sh');
				expect(options.args[0]).toBe('-c');
				return options.args[1];
			}

			it('quotes the project cwd so spaces and shell syntax stay literal', async () => {
				const script = await remoteScriptFor('/srv/my repo; touch pwned');

				expect(script).toContain(`[ -d '/srv/my repo; touch pwned/.opencode/commands' ]`);
				expect(script).toContain(`'/srv/my repo; touch pwned/.opencode/commands'/*.md`);
				expect(script).toContain(`[ -f '/srv/my repo; touch pwned/.opencode/opencode.jsonc' ]`);
				expect(script).toContain(`cat '/srv/my repo; touch pwned/opencode.json';`);
				expect(script).not.toMatch(/(-d|-f|cat|for f in) \/srv\/my repo/);
			});

			it('expands a home-relative cwd and the global locations on the remote', async () => {
				const script = await remoteScriptFor('~/proj');

				expect(script).toContain(`[ -f "$HOME/proj/opencode.jsonc" ]`);
				expect(script).toContain(`[ -d "$HOME/.opencode/commands" ]`);
				expect(script).toContain(
					`[ -f "\${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.jsonc" ]`
				);
			});
		});
	});

	describe('error handling', () => {
		it('should throw error when agent detector is not available', async () => {
			// Create deps with null agent detector
			const nullDeps: AgentsHandlerDependencies = {
				getAgentDetector: () => null,
				agentConfigsStore: mockAgentConfigsStore as any,
			};

			// Re-register handlers with null detector
			handlers.clear();
			registerAgentsHandlers(nullDeps);

			const handler = handlers.get('agents:detect');

			await expect(handler!({} as any)).rejects.toThrow('Agent detector');
		});
	});

	describe('agents:getClaudeUsageSnapshots', () => {
		// The dashboard mirror serves the RETAINED map, not the live one: an
		// account whose agents all moved away keeps its row (and its last known
		// bars, badged stale) instead of vanishing at the 24h TTL.
		it('returns the retained snapshot map from claudeUsageStore', async () => {
			const claudeUsageStore = await import('../../../../main/stores/claudeUsageStore');
			const getAllSpy = vi.spyOn(claudeUsageStore, 'getRetainedSnapshots').mockReturnValue({
				'/Users/me/.claude': {
					sampledAt: '2026-05-15T00:00:00.000Z',
					configDirKey: '/Users/me/.claude',
					session: { percent: 42, resetsAt: '2026-05-15T05:00:00.000Z' },
					weekAllModels: { percent: 7, resetsAt: '2026-05-22T00:00:00.000Z' },
					weekSonnetOnly: { percent: 3, resetsAt: '2026-05-22T00:00:00.000Z' },
				},
			});

			const handler = handlers.get('agents:getClaudeUsageSnapshots')!;
			const result = await handler({} as any);

			expect(getAllSpy).toHaveBeenCalled();
			expect(result).toHaveProperty('/Users/me/.claude');
			expect(result['/Users/me/.claude'].session?.percent).toBe(42);
			getAllSpy.mockRestore();
		});

		it('returns an empty object when no snapshots are cached', async () => {
			const claudeUsageStore = await import('../../../../main/stores/claudeUsageStore');
			const getAllSpy = vi.spyOn(claudeUsageStore, 'getRetainedSnapshots').mockReturnValue({});

			const handler = handlers.get('agents:getClaudeUsageSnapshots')!;
			const result = await handler({} as any);

			expect(result).toEqual({});
			getAllSpy.mockRestore();
		});

		// Snapshots are retained for weeks, and the dashboard draws a row for
		// every snapshot key, so a deleted config dir kept its row long after the
		// account list had forgotten it. Its snapshot is dropped and forgotten here.
		it('drops and forgets the snapshot of an account whose dir was deleted', async () => {
			const claudeUsageStore = await import('../../../../main/stores/claudeUsageStore');
			const snapshot = (configDirKey: string) => ({
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey,
				weekAllModels: { percent: 7 },
				weekSonnetOnly: { percent: 3 },
			});
			const retainedSpy = vi.spyOn(claudeUsageStore, 'getRetainedSnapshots').mockReturnValue({
				'/Users/me/.claude-smash': snapshot('/Users/me/.claude-smash'),
				'/Users/me/.claude-adrian': snapshot('/Users/me/.claude-adrian'),
			});
			const forgetSpy = vi.spyOn(claudeUsageStore, 'forgetSnapshots').mockImplementation(() => {});
			vi.mocked(fs.promises.access).mockImplementation(async (target) => {
				if (String(target).endsWith('.claude-adrian')) {
					throw Object.assign(new Error('missing'), { code: 'ENOENT' });
				}
			});

			try {
				const handler = handlers.get('agents:getClaudeUsageSnapshots')!;
				const result = await handler({} as any);

				expect(Object.keys(result)).toEqual(['/Users/me/.claude-smash']);
				expect(forgetSpy).toHaveBeenCalledWith(new Set(['/Users/me/.claude-adrian']));
			} finally {
				vi.mocked(fs.promises.access).mockReset();
				retainedSpy.mockRestore();
				forgetSpy.mockRestore();
			}
		});
	});

	describe('agents:getCodexUsageSnapshots', () => {
		it('drops and forgets the snapshot of a Codex home that was deleted', async () => {
			const codexUsageStore = await import('../../../../main/stores/codexUsageStore');
			const snapshot = (codexHomeKey: string) => ({
				sampledAt: '2026-05-15T00:00:00.000Z',
				codexHomeKey,
				authState: 'authenticated' as const,
			});
			const retainedSpy = vi
				.spyOn(codexUsageStore, 'getRetainedCodexUsageSnapshots')
				.mockReturnValue({
					'/Users/me/.codex': snapshot('/Users/me/.codex'),
					'/Users/me/.codex-old': snapshot('/Users/me/.codex-old'),
				} as any);
			const forgetSpy = vi
				.spyOn(codexUsageStore, 'forgetCodexUsageSnapshots')
				.mockImplementation(() => {});
			vi.mocked(fs.promises.access).mockImplementation(async (target) => {
				if (String(target).endsWith('.codex-old')) {
					throw Object.assign(new Error('missing'), { code: 'ENOENT' });
				}
			});

			try {
				const handler = handlers.get('agents:getCodexUsageSnapshots')!;
				const result = await handler({} as any);

				expect(Object.keys(result)).toEqual(['/Users/me/.codex']);
				expect(forgetSpy).toHaveBeenCalledWith(new Set(['/Users/me/.codex-old']));
			} finally {
				vi.mocked(fs.promises.access).mockReset();
				retainedSpy.mockRestore();
				forgetSpy.mockRestore();
			}
		});
	});

	describe('agents:getClaudeUsageAccountKeys', () => {
		it('unions discovered dirs with remembered accounts', async () => {
			// The remembered account is the one whose agents all moved away after it
			// hit its limit: the sweep cannot see it (symlinked / outside $HOME /
			// name filtered) but its row has to stay on the dashboard.
			const claudeUsageStartup = await import('../../../../main/agents/claude-usage-startup');
			const providerAccountSwitch = await import('../../../../main/agents/provider-account-switch');
			const quotaAccountsStore = await import('../../../../main/stores/quotaAccountsStore');
			// A remembered key was itself written through `resolveConfigDirKey`, so
			// it arrives already resolved - spell both sides that way or the union
			// stops deduping on Windows, where the discovered dir gains a drive
			// letter the POSIX literal does not have.
			const discoveredKey = path.resolve('/Users/me/.claude');
			const cappedKey = path.resolve('/Volumes/keys/claude-capped');
			const discoverSpy = vi
				.spyOn(claudeUsageStartup, 'discoverClaudeConfigDirs')
				.mockResolvedValue(['/Users/me/.claude']);
			const pruneSpy = vi
				.spyOn(quotaAccountsStore, 'pruneMissingQuotaAccounts')
				.mockResolvedValue([discoveredKey, cappedKey]);
			const defaultLoginSpy = vi
				.spyOn(providerAccountSwitch, 'hasDefaultClaudeLogin')
				.mockResolvedValue(false);

			const handler = handlers.get('agents:getClaudeUsageAccountKeys')!;
			const result = await handler({} as any);

			expect(pruneSpy).toHaveBeenCalledWith('claude-code');
			expect(result).toEqual([discoveredKey, cappedKey]);
			discoverSpy.mockRestore();
			pruneSpy.mockRestore();
			defaultLoginSpy.mockRestore();
		});

		it('lists the implicit default Claude account when its login file exists', async () => {
			const claudeUsageStartup = await import('../../../../main/agents/claude-usage-startup');
			const providerAccountSwitch = await import('../../../../main/agents/provider-account-switch');
			const quotaAccountsStore = await import('../../../../main/stores/quotaAccountsStore');
			const discoverSpy = vi
				.spyOn(claudeUsageStartup, 'discoverClaudeConfigDirs')
				.mockResolvedValue([]);
			const pruneSpy = vi
				.spyOn(quotaAccountsStore, 'pruneMissingQuotaAccounts')
				.mockResolvedValue([]);
			const defaultLoginSpy = vi
				.spyOn(providerAccountSwitch, 'hasDefaultClaudeLogin')
				.mockResolvedValue(true);

			const handler = handlers.get('agents:getClaudeUsageAccountKeys')!;
			const result = await handler({} as any);

			expect(result).toEqual([path.resolve(require('os').homedir(), '.claude')]);
			discoverSpy.mockRestore();
			pruneSpy.mockRestore();
			defaultLoginSpy.mockRestore();
		});
	});

	describe('claude:usage:refresh-all', () => {
		it('delegates to runStartupUsageSampling and returns the snapshot count', async () => {
			const claudeUsageStartup = await import('../../../../main/agents/claude-usage-startup');
			const claudeUsageStore = await import('../../../../main/stores/claudeUsageStore');

			const runSpy = vi
				.spyOn(claudeUsageStartup, 'runStartupUsageSampling')
				.mockResolvedValue(undefined);
			const getAllSpy = vi.spyOn(claudeUsageStore, 'getAllSnapshots').mockReturnValue({
				'/Users/me/.claude': {
					sampledAt: '2026-05-15T00:00:00.000Z',
					configDirKey: '/Users/me/.claude',
					session: { percent: 50, resetsAt: '2026-05-15T05:00:00.000Z' },
					weekAllModels: { percent: 7, resetsAt: '2026-05-22T00:00:00.000Z' },
					weekSonnetOnly: { percent: 3, resetsAt: '2026-05-22T00:00:00.000Z' },
				},
				'/Users/me/.claude-gmail': {
					sampledAt: '2026-05-15T00:00:00.000Z',
					configDirKey: '/Users/me/.claude-gmail',
					session: { percent: 20, resetsAt: '2026-05-15T05:00:00.000Z' },
					weekAllModels: { percent: 5, resetsAt: '2026-05-22T00:00:00.000Z' },
					weekSonnetOnly: { percent: 1, resetsAt: '2026-05-22T00:00:00.000Z' },
				},
			});

			// Re-register with the full dep set so the handler can delegate.
			handlers.clear();
			vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
				handlers.set(channel, handler);
			});
			registerAgentsHandlers({
				getAgentDetector: () => mockAgentDetector as any,
				agentConfigsStore: mockAgentConfigsStore as any,
				settingsStore: { get: vi.fn(), set: vi.fn() } as any,
				sessionsStore: { get: vi.fn(), set: vi.fn() } as any,
			});

			const handler = handlers.get('claude:usage:refresh-all')!;
			const result = await handler({} as any);

			expect(runSpy).toHaveBeenCalledTimes(1);
			// Manual refresh must opt into the aggressive sampling path - startup
			// mode would skip when no maestro-p session exists.
			expect(runSpy).toHaveBeenCalledWith(expect.objectContaining({ mode: 'manual' }));
			expect(result).toEqual({ refreshed: 2 });

			runSpy.mockRestore();
			getAllSpy.mockRestore();
		});

		it('returns refreshed: 0 without throwing when sessionsStore is missing', async () => {
			const claudeUsageStartup = await import('../../../../main/agents/claude-usage-startup');
			const runSpy = vi
				.spyOn(claudeUsageStartup, 'runStartupUsageSampling')
				.mockResolvedValue(undefined);

			// The default beforeEach() wires deps WITHOUT sessionsStore/settingsStore,
			// so the registered handler should fall back to the no-op path.
			const handler = handlers.get('claude:usage:refresh-all')!;
			const result = await handler({} as any);

			expect(runSpy).not.toHaveBeenCalled();
			expect(result).toEqual({ refreshed: 0 });

			runSpy.mockRestore();
		});
	});
});
