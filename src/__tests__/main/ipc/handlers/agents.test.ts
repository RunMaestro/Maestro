/**
 * Tests for the agents IPC handlers
 *
 * These tests verify the agent detection and configuration management API.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import { capabilitySnapshots } from '../../../../main/agents/capability-snapshot';
import {
	registerAgentsHandlers,
	clearRemoteCodexCommandCache,
	AgentsHandlerDependencies,
} from '../../../../main/ipc/handlers/agents';
import { REMOTE_WHICH_COMMAND } from '../../../../main/agents/provider-detection';
import { clearClaudeSlashCommandCache } from '../../../../main/agents/claude-slash-command-probe';
import {
	antigravitySkillPrompt,
	clearAntigravitySkillsCache,
} from '../../../../main/agents/antigravity-skills';

/**
 * agy answering through the mocked execFileNoThrow, locally or as the ssh command:
 * `--version` reports 1.5.24, anything else (the `/skills` probe) gets `result`.
 */
function answerAgy(result: { stdout: string; stderr: string; exitCode: number }) {
	vi.mocked(execFileNoThrow).mockImplementation(async (_command, args) =>
		args?.includes('--version') ? { stdout: '1.5.24\n', stderr: '', exitCode: 0 } : result
	);
}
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
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

// One definitions list for the barrel AND the definitions module. Provider
// detection (`main/agents/provider-detection.ts`) imports `./definitions`
// directly, so a barrel-only mock lets the real list through, and on a
// Windows host the real Terminal binary is `powershell.exe`, not `bash`.
const { MOCK_AGENT_DEFINITIONS } = vi.hoisted(() => ({
	MOCK_AGENT_DEFINITIONS: [
		{ id: 'claude-code', name: 'Claude Code', binaryName: 'claude', configOptions: [] },
		{ id: 'codex', name: 'Codex', binaryName: 'codex', configOptions: [] },
		{ id: 'opencode', name: 'OpenCode', binaryName: 'opencode', configOptions: [] },
		{ id: 'omp', name: 'Oh My Pi', binaryName: 'omp', configOptions: [] },
		{ id: 'grok', name: 'Grok CLI', binaryName: 'grok', configOptions: [] },
		{ id: 'antigravity', name: 'Antigravity CLI', binaryName: 'agy', configOptions: [] },
		{ id: 'terminal', name: 'Terminal', binaryName: 'bash', configOptions: [] },
	],
}));

vi.mock('../../../../main/agents/definitions', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../../main/agents/definitions')>();
	return {
		...actual,
		AGENT_DEFINITIONS: [
			...MOCK_AGENT_DEFINITIONS,
			// The SSH model-listing cases read the real listing commands of pi and Droid.
			...actual.AGENT_DEFINITIONS.filter(
				(definition) => definition.id === 'pi' || definition.id === 'factory-droid'
			),
		],
	};
});

// Mock agents module (capabilities exports)
vi.mock('../../../../main/agents', async () => {
	const opencodeConfig = await import('../../../../main/agents/opencode-config');
	const codexConfig = await import('../../../../main/agents/codex-config');
	return {
		getAgentCapabilities: vi.fn(),
		AGENT_DEFINITIONS: MOCK_AGENT_DEFINITIONS,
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

// Mock execFileNoThrow
vi.mock('../../../../main/utils/execFile', () => ({
	execFileNoThrow: vi.fn(),
}));

// Mock stores
vi.mock('../../../../main/stores', () => ({
	getSshRemoteById: vi.fn(),
}));

// Mock fs
vi.mock('fs', async () => (await import('../../../helpers/mockFs')).createMockFsSync());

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

// Mock stripAnsiCodes (pass through by default)
vi.mock('../../../../shared/stringUtils', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../shared/stringUtils')>()),
	stripAnsiCodes: vi.fn((str: string) => str),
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
	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;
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
			getLookupAttempt: vi.fn(),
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

		ipc.clear();

		// Register handlers
		registerAgentsHandlers(deps);
		clearRemoteCodexCommandCache();
		clearClaudeSlashCommandCache();
		clearAntigravitySkillsCache();
	});

	afterEach(() => {
		handlers.clear();
	});

	const invoke = (channel: string, ...args: unknown[]): Promise<any> =>
		(handlers.get(channel) as unknown as (...a: unknown[]) => Promise<any>)({}, ...args);

	const registerWith = (overrides: Partial<AgentsHandlerDependencies>) => {
		handlers.clear();
		registerAgentsHandlers({ ...deps, ...overrides });
	};

	const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

	const makeSshRemote = (overrides: Record<string, unknown> = {}) => ({
		id: 'remote-1',
		host: 'dev.example.com',
		username: 'dev',
		port: 22,
		enabled: true,
		...overrides,
	});

	const makeCapabilities = (overrides: Record<string, boolean> = {}) => ({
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
		...overrides,
	});

	const CLAUDE_AGENT = {
		id: 'claude-code',
		available: true,
		path: '/usr/bin/claude',
		command: 'claude',
	};
	const OPENCODE_AGENT = {
		id: 'opencode',
		available: true,
		path: '/usr/bin/opencode',
	};
	const claudeInitStdout = (slash_commands: string[]) =>
		JSON.stringify({ type: 'system', subtype: 'init', slash_commands }) + '\n';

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
				// Codex models_cache.json access programs (Daybreak compatibility).
				'agents:getCodexModelAccess',
				// Is a Codex account signed in right now (gates the re-auth login).
				'agents:checkCodexSignIn',
				// Codex rate-limit reset credits: READ the list, WRITE one back.
				'agents:getCodexResetCredits',
				'agents:consumeCodexResetCredit',
				// Claude usage-limit reset grants: READ the list, WRITE one back.
				'agents:getClaudeResetGrants',
				'agents:consumeClaudeResetGrant',
				'codex:usage:refresh-all',
				'agents:getAntigravityUsageSnapshots',
				'antigravity:usage:refresh-all',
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
		expect(
			await invoke('agents:translateProvider', {
				agentId: 'agent',
				destination: 'codex',
				action: 'apply',
			})
		).toEqual({ success: false, error: 'Provider translation host unavailable' });
	});

	describe('agents:getKnownAuthDirs', () => {
		const runKnownAuthDirs = async (configs: Record<string, unknown>, sessions: unknown[]) => {
			mockAgentConfigsStore.get.mockImplementation((key: string, fallback?: unknown) =>
				key === 'configs' ? configs : fallback
			);
			registerWith({
				sessionsStore: { get: vi.fn().mockReturnValue(sessions) } as unknown as NonNullable<
					AgentsHandlerDependencies['sessionsStore']
				>,
			});
			return invoke('agents:getKnownAuthDirs');
		};

		it('returns canonical local auth paths from agent and session env vars', async () => {
			const result = await runKnownAuthDirs(
				{
					'claude-code': { customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-agent' } },
					codex: { customEnvVars: { CODEX_HOME: '/Users/me/.codex-agent' } },
				},
				[
					{
						toolType: 'claude-code',
						cwd: '/Users/me/project',
						customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/work/../.claude-session' },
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
				]
			);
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
			const result = await runKnownAuthDirs(
				{
					'claude-code': { customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-agent' } },
					codex: { customEnvVars: { CODEX_HOME: '/Users/me/.codex-agent' } },
				},
				[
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
				]
			);
			expect(result).toEqual({
				claudeConfigDirs: [path.resolve('/Users/me/.claude-agent')],
				codexHomes: [path.resolve('/Users/me/.codex-agent')],
				grokHomes: [],
			});
		});

		it('includes session auth paths when a migrated SSH enabled value explicitly disables SSH', async () => {
			const result = await runKnownAuthDirs(
				{ 'claude-code': { customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-agent' } } },
				[
					{
						toolType: 'claude-code',
						cwd: '/Users/me/project',
						sessionSshRemoteConfig: { enabled: 'false' },
						customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-migrated' },
					},
				]
			);
			expect(result).toEqual({
				claudeConfigDirs: [
					path.resolve('/Users/me/.claude-agent'),
					path.resolve('/Users/me/.claude-migrated'),
				],
				codexHomes: [],
				grokHomes: [],
			});
		});

		it('collects configured Grok homes from provider settings and local Grok agents', async () => {
			const result = await runKnownAuthDirs(
				{ grok: { customEnvVars: { GROK_HOME: '/Users/me/.grok-provider' } } },
				[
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
				]
			);
			expect(result).toEqual({
				claudeConfigDirs: [],
				codexHomes: [],
				grokHomes: ['/Users/me/.grok-agent', '/Users/me/.grok-provider'],
			});
		});

		it('offers no Grok home when GROK_HOME is unset or blank', async () => {
			const result = await runKnownAuthDirs({ grok: { customEnvVars: { GROK_HOME: '   ' } } }, [
				{ toolType: 'grok', cwd: '/Users/me/project', customEnvVars: {} },
				{ toolType: 'grok', cwd: '/Users/me/project', customEnvVars: { GROK_HOME: '' } },
			]);
			expect(result.grokHomes).toEqual([]);
		});
	});

	describe('agents:detect', () => {
		it('should return array of detected agents', async () => {
			mockAgentDetector.detectAgents.mockResolvedValue([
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
			]);
			const result = await invoke('agents:detect');
			expect(mockAgentDetector.detectAgents).toHaveBeenCalled();
			expect(result).toHaveLength(2);
			expect(result[0].id).toBe('claude-code');
			expect(result[1].id).toBe('opencode');
		});

		it('should return empty array when no agents found', async () => {
			mockAgentDetector.detectAgents.mockResolvedValue([]);
			expect(await invoke('agents:detect')).toEqual([]);
		});

		it('should strip every arg-builder function so the payload survives IPC', async () => {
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
			const result = await invoke('agents:detect');
			expect(() => structuredClone(result)).not.toThrow();
			expect(result[0].id).toBe('claude-code');
		});

		it('should include agent id and path for each detected agent', async () => {
			mockAgentDetector.detectAgents.mockResolvedValue([
				{
					id: 'claude-code',
					name: 'Claude Code',
					binaryName: 'claude',
					command: 'claude',
					args: [],
					available: true,
					path: '/opt/homebrew/bin/claude',
				},
			]);
			const result = await invoke('agents:detect');
			expect(result[0].id).toBe('claude-code');
			expect(result[0].path).toBe('/opt/homebrew/bin/claude');
		});

		it('should strip function properties from agent config before returning', async () => {
			mockAgentDetector.detectAgents.mockResolvedValue([
				{
					id: 'claude-code',
					name: 'Claude Code',
					binaryName: 'claude',
					command: 'claude',
					args: [],
					available: true,
					path: '/usr/local/bin/claude',
					resumeArgs: (sessionId: string) => ['--resume', sessionId],
					modelArgs: (modelId: string) => ['--model', modelId],
					workingDirArgs: (dir: string) => ['-C', dir],
					imageArgs: (p: string) => ['-i', p],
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
			]);
			const result = await invoke('agents:detect');
			for (const fnKey of [
				'resumeArgs',
				'modelArgs',
				'workingDirArgs',
				'imageArgs',
				'promptArgs',
			]) {
				expect(result[0][fnKey]).toBeUndefined();
			}
			expect(result[0].configOptions[0].argBuilder).toBeUndefined();
			expect(result[0].configOptions[0].key).toBe('test');
		});

		describe('SSH remote detection (issue #878)', () => {
			beforeEach(() => {
				vi.mocked(getSshRemoteById).mockImplementation((id) =>
					id === 'remote-1' ? (makeSshRemote() as any) : undefined
				);
				registerWith({
					settingsStore: { get: vi.fn().mockReturnValue([]), set: vi.fn() } as any,
				});
				vi.mocked(buildSshCommand).mockResolvedValue({
					command: 'ssh',
					args: ['-o', 'BatchMode=yes', 'dev@dev.example.com', 'mock'],
				});
			});

			it("uses POSIX 'command -v' (not 'which') in a single batched sh probe for all agents", async () => {
				const batchedStdout = agentCapabilities.AGENT_DEFINITIONS.map(
					(a) => `${a.id}\t/home/dev/.local/bin/${a.binaryName}`
				).join('\n');
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout: `${batchedStdout}\n`,
					stderr: '',
				});
				await invoke('agents:detect', 'remote-1');
				const calls = vi.mocked(buildSshCommand).mock.calls;
				const hasGrok = agentCapabilities.AGENT_DEFINITIONS.some((a) => a.id === 'grok');
				// 1 batched agent probe + 1 maestro-p probe + (1 grok context probe if grok is present)
				expect(calls.length).toBe(1 + 1 + (hasGrok ? 1 : 0));
				const maestroPProbe = calls.find(([, o]) => o.command === 'maestro-p');
				expect(maestroPProbe).toBeDefined();
				expect(maestroPProbe![1].args).toEqual(['--version', '--capabilities']);
				const agentProbe = calls[0][1];
				expect(agentProbe.command).toBe('sh');
				expect(agentProbe.args[0]).toBe('-c');
				const probeScript = agentProbe.args[1];
				expect(probeScript).not.toContain('which ');
				for (const agentDef of agentCapabilities.AGENT_DEFINITIONS) {
					expect(probeScript).toContain(`command -v ${agentDef.binaryName}`);
				}
			});

			it.each([
				[
					'available with resolved path',
					0,
					'claude-code\t/home/dev/.claude/local/claude\n',
					true,
					'/home/dev/.claude/local/claude',
				],
				['unavailable when command -v exits non-zero', 0, 'claude-code\t\n', false, undefined],
			])('marks the agent %s', async (_label, exitCode, stdout, available, expectedPath) => {
				vi.mocked(execFileNoThrow).mockResolvedValue({ exitCode, stdout, stderr: '' });
				const result = await invoke('agents:detect', 'remote-1');
				const claude = result.find((a: any) => a.id === 'claude-code');
				expect(claude.available).toBe(available);
				expect(claude.path).toBe(expectedPath);
			});

			describe('concurrent probes of one host', () => {
				const found = { exitCode: 0, stdout: '/usr/local/bin/claude\n', stderr: '' };

				it('answers simultaneous agents:get calls with one probe of each kind, then probes again', async () => {
					vi.mocked(execFileNoThrow).mockReset().mockResolvedValue(found);
					const get = handlers.get('agents:get')!;

					const results = await Promise.all(
						Array.from({ length: 20 }, () => get({} as any, 'claude-code', 'remote-1'))
					);

					// The binary lookup, then the list of every installation: one of each for all 20.
					expect(execFileNoThrow).toHaveBeenCalledTimes(2);
					for (const agent of results) expect(agent.path).toBe('/usr/local/bin/claude');

					// Shared while running, never cached.
					await get({} as any, 'claude-code', 'remote-1');
					expect(execFileNoThrow).toHaveBeenCalledTimes(4);
				});

				it('shares one full scan between simultaneous agents:detect calls', async () => {
					vi.mocked(execFileNoThrow).mockReset().mockResolvedValue(found);
					const detect = handlers.get('agents:detect')!;

					await Promise.all([detect({} as any, 'remote-1'), detect({} as any, 'remote-1')]);

					// One batched lookup of every binary, plus the maestro-p launch test.
					expect(execFileNoThrow).toHaveBeenCalledTimes(2);
				});

				it('reports a probe killed at its deadline as a timeout, not an unreachable host', async () => {
					vi.mocked(execFileNoThrow)
						.mockReset()
						.mockResolvedValue({ exitCode: 255, stdout: '', stderr: '', timedOut: true });

					const claude = await handlers.get('agents:get')!({} as any, 'claude-code', 'remote-1');

					expect(claude.error).toBe('Failed to connect: SSH connection timed out after 10s');
					expect(vi.mocked(execFileNoThrow).mock.calls[0][3]).toEqual({ timeout: 10000 });
				});
			});

			// Issue #2338: a probe that never ran must not mark providers not_installed.
			describe('failed probes (issue #2338)', () => {
				const SECRET = 'sk-remote-env-secret';

				beforeEach(() => {
					vi.mocked(buildSshCommand).mockResolvedValue({
						command: 'ssh',
						args: [
							'-o',
							'BatchMode=yes',
							'dev@dev.example.com',
							`ANTHROPIC_API_KEY='${SECRET}' cmd`,
						],
					});
				});

				let markNotInstalled: ReturnType<typeof vi.spyOn>;
				let markFailed: ReturnType<typeof vi.spyOn>;
				beforeEach(() => {
					capabilitySnapshots.__resetForTests();
					markNotInstalled = vi.spyOn(capabilitySnapshots, 'markNotInstalled');
					markFailed = vi.spyOn(capabilitySnapshots, 'markFailed');
				});

				afterEach(() => {
					markNotInstalled.mockRestore();
					markFailed.mockRestore();
				});

				it('reports ssh exit 255 (host key verification) as a probe error, not not_installed', async () => {
					vi.mocked(execFileNoThrow).mockResolvedValue({
						exitCode: 255,
						stdout: '',
						stderr: 'Host key verification failed.\n',
					});

					const result = await handlers.get('agents:detect')!({} as any, 'remote-1');

					const claude = result.find((a: any) => a.id === 'claude-code');
					expect(claude.available).toBe(false);
					expect(claude.error).toBe(
						'Unable to connect to "dev.example.com" over SSH. Host key verification failed.'
					);
					expect(markNotInstalled).not.toHaveBeenCalledWith('claude-code', 'remote-1');
					expect(markFailed).toHaveBeenCalledWith('claude-code', claude.error, 'remote-1');
				});

				it('never surfaces the SSH argv echo when stderr is the execFile fallback', async () => {
					vi.mocked(execFileNoThrow).mockResolvedValue({
						exitCode: 255,
						stdout: '',
						stderr: `Command failed: ssh -o BatchMode=yes dev@dev.example.com ANTHROPIC_API_KEY='${SECRET}' cmd`,
					});

					const result = await handlers.get('agents:detect')!({} as any, 'remote-1');

					const claude = result.find((a: any) => a.id === 'claude-code');
					expect(claude.error).toBe('Unable to connect to "dev.example.com" over SSH.');
					expect(JSON.stringify(result)).not.toContain(SECRET);
				});

				it('reports a non-ssh exit (127) without remote stderr', async () => {
					vi.mocked(execFileNoThrow).mockResolvedValue({
						exitCode: 127,
						stdout: '',
						stderr: `bash: line 1: ANTHROPIC_API_KEY='${SECRET}': command not found`,
					});

					const result = await handlers.get('agents:detect')!({} as any, 'remote-1');

					const claude = result.find((a: any) => a.id === 'claude-code');
					expect(claude.available).toBe(false);
					expect(claude.error).toBe('Provider probe on "dev.example.com" failed (exit code 127).');
					expect(JSON.stringify(result)).not.toContain(SECRET);
				});

				it('still marks a provider not_installed when the probe completes with exit 1', async () => {
					vi.mocked(execFileNoThrow).mockResolvedValue({
						exitCode: 1,
						stdout: '',
						stderr: `Command failed: ssh dev@dev.example.com ANTHROPIC_API_KEY='${SECRET}' cmd`,
					});

					const result = await handlers.get('agents:detect')!({} as any, 'remote-1');

					const claude = result.find((a: any) => a.id === 'claude-code');
					expect(claude.available).toBe(false);
					expect(claude.error).toBeUndefined();
					expect(markNotInstalled).toHaveBeenCalledWith('claude-code', 'remote-1');
				});

				it('does not let one failed probe hide a later completed one', async () => {
					// Remote detection is one round trip for every provider, so a failed
					// probe errors them all; the next probe that completes clears it.
					vi.mocked(execFileNoThrow)
						.mockResolvedValueOnce({
							exitCode: 255,
							stdout: '',
							stderr: 'Host key verification failed.',
						})
						.mockResolvedValue({ exitCode: 1, stdout: '', stderr: '' });

					const failed = await handlers.get('agents:detect')!({} as any, 'remote-1');
					for (const agent of failed.filter((a: any) => a.id !== 'terminal')) {
						expect(agent.error).toContain('Host key verification failed.');
					}

					const completed = await handlers.get('agents:detect')!({} as any, 'remote-1');
					for (const agent of completed) expect(agent.error).toBeUndefined();
				});

				it('agents:get reports exit 255 as a probe error and marks the snapshot failed', async () => {
					vi.mocked(execFileNoThrow).mockResolvedValue({
						exitCode: 255,
						stdout: '',
						stderr: 'Host key verification failed.\n',
					});

					const claude = await handlers.get('agents:get')!({} as any, 'claude-code', 'remote-1');

					expect(claude.available).toBe(false);
					expect(claude.error).toBe(
						'Unable to connect to "dev.example.com" over SSH. Host key verification failed.'
					);
					expect(markNotInstalled).not.toHaveBeenCalled();
					expect(markFailed).toHaveBeenCalledWith('claude-code', claude.error, 'remote-1');
				});

				it('agents:get still marks not_installed when the probe completes with exit 1', async () => {
					vi.mocked(execFileNoThrow).mockResolvedValue({ exitCode: 1, stdout: '', stderr: '' });

					const claude = await handlers.get('agents:get')!({} as any, 'claude-code', 'remote-1');

					expect(claude.available).toBe(false);
					expect(claude.error).toBeUndefined();
					expect(markNotInstalled).toHaveBeenCalledWith('claude-code', 'remote-1');
				});
			});
		});
	});

	describe('agents:get', () => {
		it('should return specific agent config by id', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({
				...CLAUDE_AGENT,
				name: 'Claude Code',
				binaryName: 'claude',
				args: ['--print'],
				path: '/usr/local/bin/claude',
				version: '1.0.0',
			});
			const result = await invoke('agents:get', 'claude-code');
			expect(mockAgentDetector.getAgent).toHaveBeenCalledWith('claude-code');
			expect(result).toMatchObject({
				id: 'claude-code',
				name: 'Claude Code',
				path: '/usr/local/bin/claude',
			});
		});

		it('should return null for unknown agent id', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(null);
			expect(await invoke('agents:get', 'unknown-agent')).toBeNull();
			expect(mockAgentDetector.getAgent).toHaveBeenCalledWith('unknown-agent');
		});

		describe('on an SSH remote', () => {
			beforeEach(() => {
				registerWith({
					settingsStore: { get: vi.fn().mockReturnValue([makeSshRemote()]), set: vi.fn() } as any,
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
				const result = await invoke('agents:get', 'codex', 'remote-1');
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
				const pending = invoke('agents:get', 'codex', 'remote-1');
				await started;
				expect(capabilitySnapshots.get('codex', 'remote-1')?.path).toBe(
					'/home/dev/.order/bin/codex'
				);
				answerList({ exitCode: 0, stdout: '', stderr: '' });
				await pending;
			});

			it('bounds the installation list with a timeout that ends ssh itself', async () => {
				remoteAnswers('/home/dev/.local/bin/codex\n', { exitCode: 0, stdout: '' });
				await invoke('agents:get', 'codex', 'remote-1');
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
				expect((await invoke('agents:get', 'codex', 'remote-1')).allPaths).toBeUndefined();

				remoteAnswers('/home/dev/.local/bin/codex\n', { exitCode: 1, stdout: '' });
				const failed = await invoke('agents:get', 'codex', 'remote-1');
				expect(failed.available).toBe(true);
				expect(failed.allPaths).toBeUndefined();
			});
		});

		it('should strip function properties from returned agent', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'claude-code',
				name: 'Claude Code',
				resumeArgs: (id: string) => ['--resume', id],
			});
			const result = await invoke('agents:get', 'claude-code');
			expect(result.resumeArgs).toBeUndefined();
			expect(result.id).toBe('claude-code');
		});
	});

	describe('agents:getCapabilities', () => {
		it('should return capabilities for known agent', async () => {
			const mockCapabilities = makeCapabilities({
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
				supportsStreaming: true,
				supportsResultMessages: true,
				supportsStreamJsonInput: true,
			});
			vi.mocked(agentCapabilities.getAgentCapabilities).mockReturnValue(mockCapabilities);
			const result = await invoke('agents:getCapabilities', 'claude-code');
			expect(agentCapabilities.getAgentCapabilities).toHaveBeenCalledWith('claude-code');
			expect(result).toEqual(mockCapabilities);
		});

		it('should return default capabilities for unknown agent', async () => {
			vi.mocked(agentCapabilities.getAgentCapabilities).mockReturnValue(makeCapabilities());
			const result = await invoke('agents:getCapabilities', 'unknown-agent');
			expect(result.supportsResume).toBe(false);
			expect(result.supportsJsonOutput).toBe(false);
		});

		it('should include all expected capability fields', async () => {
			vi.mocked(agentCapabilities.getAgentCapabilities).mockReturnValue(
				makeCapabilities({ supportsResume: true, supportsModelSelection: true })
			);
			const result = await invoke('agents:getCapabilities', 'opencode');
			for (const field of [
				'supportsResume',
				'supportsReadOnlyMode',
				'supportsJsonOutput',
				'supportsSessionId',
				'supportsImageInput',
				'supportsImageInputOnResume',
				'supportsSlashCommands',
				'supportsSessionStorage',
				'supportsCostTracking',
				'supportsUsageStats',
				'supportsBatchMode',
				'requiresPromptToStart',
				'supportsStreaming',
				'supportsResultMessages',
				'supportsModelSelection',
				'supportsStreamJsonInput',
			]) {
				expect(result).toHaveProperty(field);
			}
		});
	});

	describe('agents:getAllCapabilities', () => {
		beforeEach(async () => {
			const real = await import('../../../../main/agents/capabilities');
			vi.mocked(agentCapabilities.getAgentCapabilities).mockImplementation(
				real.getAgentCapabilities
			);
		});

		it('should return an entry for every known agent definition', async () => {
			const result = (await invoke('agents:getAllCapabilities')) as Record<
				string,
				{ supportsBatchMode: boolean }
			>;
			const expectedIds = agentCapabilities.AGENT_DEFINITIONS.map((def) => def.id);
			expect(Object.keys(result).sort()).toEqual([...expectedIds].sort());
			for (const id of expectedIds) expect(result[id]).toBeDefined();
		});

		it('should report the two poles of the dispatch capability bug', async () => {
			const result = (await invoke('agents:getAllCapabilities')) as Record<
				string,
				{ supportsBatchMode: boolean }
			>;
			expect(result['opencode'].supportsBatchMode).toBe(true);
			expect(result['terminal'].supportsBatchMode).toBe(false);
		});
	});

	describe('agents:refresh', () => {
		it('should clear cache and return updated agent list', async () => {
			mockAgentDetector.detectAgents.mockResolvedValue([
				{ id: 'claude-code', name: 'Claude Code', available: true, path: '/bin/claude' },
			]);
			const result = await invoke('agents:refresh');
			expect(mockAgentDetector.clearCache).toHaveBeenCalled();
			expect(mockAgentDetector.detectAgents).toHaveBeenCalled();
			expect(result.agents).toHaveLength(1);
			expect(result.debugInfo).toBeNull();
		});

		it('should report the PATH and lookup result from the detection attempt', async () => {
			const mockAgents = [
				{ id: 'claude-code', name: 'Claude Code', available: false, binaryName: 'claude' },
			];
			// Detection searched a login-shell PATH the process PATH does not hold.
			const loginShellPath = ['/Users/me/.login-shell/bin', process.env.PATH || ''].join(
				path.delimiter
			);
			expect(loginShellPath).not.toBe(process.env.PATH);

			mockAgentDetector.detectAgents.mockResolvedValue(mockAgents);
			mockAgentDetector.getLookupAttempt.mockReturnValue({
				command: 'which',
				searchedPath: loginShellPath,
				exitCode: 1,
				stderr: 'claude not found (from detection)',
			});
			const result = await invoke('agents:refresh', 'claude-code');
			expect(mockAgentDetector.clearCache).toHaveBeenCalled();
			expect(mockAgentDetector.getLookupAttempt).toHaveBeenCalledWith('claude-code');
			expect(result.debugInfo).not.toBeNull();
			expect(result.debugInfo.agentId).toBe('claude-code');
			expect(result.debugInfo.available).toBe(false);
			expect(result.debugInfo.envPath).toBe(loginShellPath);
			expect(result.debugInfo.whichCommand).toBe('which');
			expect(result.debugInfo.error).toBe(
				'which claude failed (exit code 1): claude not found (from detection)'
			);
			// No second which/where lookup.
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it('should say so when detection never reached a lookup', async () => {
			const mockAgents = [
				{ id: 'claude-code', name: 'Claude Code', available: false, binaryName: 'claude' },
			];

			mockAgentDetector.detectAgents.mockResolvedValue(mockAgents);
			mockAgentDetector.getLookupAttempt.mockReturnValue(undefined);

			const handler = handlers.get('agents:refresh');
			const result = await handler!({} as any, 'claude-code');

			expect(result.debugInfo.envPath).toBe(process.env.PATH || '');
			expect(result.debugInfo.error).toContain('Detection did not reach');
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it('should return debug info without error for available agent', async () => {
			mockAgentDetector.detectAgents.mockResolvedValue([
				{
					id: 'claude-code',
					name: 'Claude Code',
					available: true,
					path: '/bin/claude',
					binaryName: 'claude',
				},
			]);
			const result = await invoke('agents:refresh', 'claude-code');
			expect(result.debugInfo).toMatchObject({
				agentId: 'claude-code',
				available: true,
				path: '/bin/claude',
				error: null,
			});
		});

		describe('re-detects where the agent runs (local, SSH, hosted)', () => {
			beforeEach(() => {
				registerWith({
					settingsStore: { get: vi.fn().mockReturnValue([makeSshRemote()]), set: vi.fn() } as any,
				});
				vi.mocked(buildSshCommand).mockClear();
				vi.mocked(buildSshCommand).mockResolvedValue({ command: 'ssh', args: ['mock'] });
				mockAgentDetector.detectAgents.mockResolvedValue([
					{ id: 'claude-code', name: 'Claude Code', available: false, binaryName: 'claude' },
				]);
			});

			const refreshIn = async (mode: AgentMode) => {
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
				return invoke('agents:refresh', 'claude-code', mode === 'local' ? undefined : 'remote-1');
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
					expect(
						probes.some(
							(o) =>
								o.command === 'sh' &&
								o.args?.[0] === '-c' &&
								String(o.args?.[1] ?? '').includes('command -v claude')
						)
					).toBe(true);
					expect(result.debugInfo).toMatchObject({
						binaryName: 'claude',
						platform: 'linux',
						homeDir: '/home/dev',
						envPath: '/usr/bin:/bin',
						whichCommand: REMOTE_WHICH_COMMAND,
					});
					expect(result.debugInfo.error).toContain('command -v claude');
					const factsCall = vi
						.mocked(execFileNoThrow)
						.mock.calls.find(([, args]) => (args ?? []).join(' ').includes('uname -s'));
					expect(factsCall?.[3]).toMatchObject({ timeout: expect.any(Number) });
					expect(result.agents.find((a: any) => a.id === 'claude-code')).toBeDefined();
				}
			);

			it('an unknown remote returns every agent unavailable with the reason, never this machine', async () => {
				mockAgentDetector.detectAgents.mockClear();
				const result = await invoke('agents:refresh', 'claude-code', 'gone-remote');
				expect(mockAgentDetector.detectAgents).not.toHaveBeenCalled();
				expect(result.agents.every((a: any) => a.available === false)).toBe(true);
				expect(result.debugInfo.error).toBe('SSH remote configuration not found: gone-remote');
				expect(result.debugInfo.platform).toBe('unknown');
			});
		});
	});

	describe('agents:getConfig', () => {
		it.each([
			[
				'return configuration for agent',
				{ 'claude-code': { customPath: '/custom/path', model: 'gpt-4' } },
				'claude-code',
				{ customPath: '/custom/path', model: 'gpt-4' },
			],
			['return empty object for agent without config', {}, 'unknown-agent', {}],
		])('should %s', async (_label, stored, agentId, expected) => {
			mockAgentConfigsStore.get.mockReturnValue(stored);
			expect(await invoke('agents:getConfig', agentId)).toEqual(expected);
			expect(mockAgentConfigsStore.get).toHaveBeenCalledWith('configs', {});
		});
	});

	describe('agents:setConfig', () => {
		it.each([
			[
				'set configuration for agent',
				{},
				'claude-code',
				{ model: 'gpt-4', theme: 'dark' },
				{ 'claude-code': { model: 'gpt-4', theme: 'dark' } },
			],
			[
				'merge with existing configs for other agents',
				{ opencode: { model: 'ollama/qwen3' } },
				'claude-code',
				{ customPath: '/custom' },
				{ opencode: { model: 'ollama/qwen3' }, 'claude-code': { customPath: '/custom' } },
			],
		])('should %s', async (_label, initial, agentId, next, expected) => {
			mockAgentConfigsStore.get.mockReturnValue(initial);
			expect(await invoke('agents:setConfig', agentId, next)).toBe(true);
			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', expected);
		});
	});

	describe('agents:getConfigValue', () => {
		it.each([
			[
				'return specific config value for agent',
				{ 'claude-code': { customPath: '/custom/path', model: 'gpt-4' } },
				'claude-code',
				'customPath',
				'/custom/path',
			],
			[
				'return undefined for non-existent config key',
				{ 'claude-code': { customPath: '/custom/path' } },
				'claude-code',
				'nonExistent',
				undefined,
			],
			['return undefined for agent without config', {}, 'unknown-agent', 'model', undefined],
		])('should %s', async (_label, stored, agentId, key, expected) => {
			mockAgentConfigsStore.get.mockReturnValue(stored);
			expect(await invoke('agents:getConfigValue', agentId, key)).toBe(expected);
		});
	});

	describe('agents:setConfigValue', () => {
		it.each([
			[
				'set specific config value for agent',
				{ 'claude-code': { existing: 'value' } },
				'claude-code',
				'newKey',
				'newValue',
				{ 'claude-code': { existing: 'value', newKey: 'newValue' } },
			],
			[
				'create agent config if it does not exist',
				{},
				'new-agent',
				'key',
				'value',
				{ 'new-agent': { key: 'value' } },
			],
		])('should %s', async (_label, initial, agentId, key, value, expected) => {
			mockAgentConfigsStore.get.mockReturnValue(initial);
			expect(await invoke('agents:setConfigValue', agentId, key, value)).toBe(true);
			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', expected);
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

				expect(execFileNoThrow).toHaveBeenCalledWith(
					'ssh',
					[...connectionArgs, remoteLine],
					undefined,
					{ timeout: 10000 }
				);
			});
		});
	});

	describe('agents:setCustomPath', () => {
		it.each([
			[
				'set custom path for agent',
				{},
				'claude-code',
				'/custom/bin/claude',
				{ 'claude-code': { customPath: '/custom/bin/claude' } },
				{ 'claude-code': '/custom/bin/claude' },
			],
			[
				'clear custom path when null is passed',
				{ 'claude-code': { customPath: '/old/path', otherConfig: 'value' } },
				'claude-code',
				null,
				{ 'claude-code': { otherConfig: 'value' } },
				{},
			],
			[
				'update agent detector with all custom paths',
				{ opencode: { customPath: '/custom/opencode' } },
				'claude-code',
				'/custom/claude',
				{
					opencode: { customPath: '/custom/opencode' },
					'claude-code': { customPath: '/custom/claude' },
				},
				{ opencode: '/custom/opencode', 'claude-code': '/custom/claude' },
			],
		])(
			'should %s',
			async (_label, initial, agentId, customPath, expectedConfigs, expectedPaths) => {
				mockAgentConfigsStore.get.mockReturnValue(initial);
				expect(await invoke('agents:setCustomPath', agentId, customPath)).toBe(true);
				expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', expectedConfigs);
				expect(mockAgentDetector.setCustomPaths).toHaveBeenCalledWith(expectedPaths);
			}
		);
	});

	describe('agents:getCustomPath', () => {
		it.each([
			[
				'return custom path for agent',
				{ 'claude-code': { customPath: '/custom/bin/claude' } },
				'claude-code',
				'/custom/bin/claude',
			],
			['return null when no custom path set', {}, 'claude-code', null],
			[
				'return null for agent without config',
				{ opencode: { customPath: '/custom/opencode' } },
				'unknown-agent',
				null,
			],
		])('should %s', async (_label, stored, agentId, expected) => {
			mockAgentConfigsStore.get.mockReturnValue(stored);
			expect(await invoke('agents:getCustomPath', agentId)).toBe(expected);
		});
	});

	describe('agents:getAllCustomPaths', () => {
		it.each([
			[
				'return all custom paths',
				{
					'claude-code': { customPath: '/custom/claude' },
					opencode: { customPath: '/custom/opencode' },
					codex: { model: 'gpt-4' },
				},
				{ 'claude-code': '/custom/claude', opencode: '/custom/opencode' },
			],
			['return empty object when no custom paths set', {}, {}],
		])('should %s', async (_label, stored, expected) => {
			mockAgentConfigsStore.get.mockReturnValue(stored);
			expect(await invoke('agents:getAllCustomPaths')).toEqual(expected);
		});
	});

	describe('agents:setCustomArgs', () => {
		it.each([
			[
				'set custom args for agent',
				{},
				'--verbose --debug',
				{ 'claude-code': { customArgs: '--verbose --debug' } },
			],
			[
				'clear custom args when null or empty string passed',
				{ 'claude-code': { customArgs: '--old-args', otherConfig: 'value' } },
				null,
				{ 'claude-code': { otherConfig: 'value' } },
			],
			[
				'trim whitespace from custom args',
				{},
				'  --verbose  ',
				{ 'claude-code': { customArgs: '--verbose' } },
			],
		])('should %s', async (_label, initial, customArgs, expected) => {
			mockAgentConfigsStore.get.mockReturnValue(initial);
			expect(await invoke('agents:setCustomArgs', 'claude-code', customArgs)).toBe(true);
			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', expected);
		});
	});

	describe('agents:getCustomArgs', () => {
		it.each([
			[
				'return custom args for agent',
				{ 'claude-code': { customArgs: '--verbose --debug' } },
				'--verbose --debug',
			],
			['return null when no custom args set', {}, null],
		])('should %s', async (_label, stored, expected) => {
			mockAgentConfigsStore.get.mockReturnValue(stored);
			expect(await invoke('agents:getCustomArgs', 'claude-code')).toBe(expected);
		});
	});

	describe('agents:getAllCustomArgs', () => {
		it.each([
			[
				'return all custom args',
				{
					'claude-code': { customArgs: '--verbose' },
					opencode: { customArgs: '--debug' },
					codex: { model: 'gpt-4' },
				},
				{ 'claude-code': '--verbose', opencode: '--debug' },
			],
			['return empty object when no custom args set', {}, {}],
		])('should %s', async (_label, stored, expected) => {
			mockAgentConfigsStore.get.mockReturnValue(stored);
			expect(await invoke('agents:getAllCustomArgs')).toEqual(expected);
		});
	});

	describe('agents:setCustomEnvVars', () => {
		it.each([
			[
				'set custom env vars for agent',
				{},
				{ API_KEY: 'secret', DEBUG: 'true' },
				{ 'claude-code': { customEnvVars: { API_KEY: 'secret', DEBUG: 'true' } } },
			],
			[
				'clear custom env vars when null passed',
				{ 'claude-code': { customEnvVars: { OLD: 'value' }, otherConfig: 'value' } },
				null,
				{ 'claude-code': { otherConfig: 'value' } },
			],
			[
				'clear custom env vars when empty object passed',
				{ 'claude-code': { customEnvVars: { OLD: 'value' }, otherConfig: 'value' } },
				{},
				{ 'claude-code': { otherConfig: 'value' } },
			],
		])('should %s', async (_label, initial, envVars, expected) => {
			mockAgentConfigsStore.get.mockReturnValue(initial);
			expect(await invoke('agents:setCustomEnvVars', 'claude-code', envVars)).toBe(true);
			expect(mockAgentConfigsStore.set).toHaveBeenCalledWith('configs', expected);
		});
	});

	describe('agents:getCustomEnvVars', () => {
		it.each([
			[
				'return custom env vars for agent',
				{ 'claude-code': { customEnvVars: { API_KEY: 'secret' } } },
				{ API_KEY: 'secret' },
			],
			['return null when no custom env vars set', {}, null],
		])('should %s', async (_label, stored, expected) => {
			mockAgentConfigsStore.get.mockReturnValue(stored);
			expect(await invoke('agents:getCustomEnvVars', 'claude-code')).toEqual(expected);
		});
	});

	describe('agents:getAllCustomEnvVars', () => {
		it.each([
			[
				'return all custom env vars',
				{
					'claude-code': { customEnvVars: { KEY1: 'val1' } },
					opencode: { customEnvVars: { KEY2: 'val2' } },
					codex: { model: 'gpt-4' },
				},
				{ 'claude-code': { KEY1: 'val1' }, opencode: { KEY2: 'val2' } },
			],
			['return empty object when no custom env vars set', {}, {}],
		])('should %s', async (_label, stored, expected) => {
			mockAgentConfigsStore.get.mockReturnValue(stored);
			expect(await invoke('agents:getAllCustomEnvVars')).toEqual(expected);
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
		it.each([
			[
				'return models for agent',
				'opencode',
				undefined,
				['opencode/gpt-5-nano', 'ollama/qwen3:8b', 'anthropic/claude-sonnet'],
				false,
			],
			['pass forceRefresh flag to detector', 'opencode', true, [], true],
			[
				'return empty array when agent does not support model selection',
				'claude-code',
				undefined,
				[],
				false,
			],
		])('should %s', async (_label, agentId, forceRefresh, mockModels, expectedForce) => {
			mockAgentDetector.discoverModels.mockResolvedValue(mockModels);
			const result =
				forceRefresh === undefined
					? await invoke('agents:getModels', agentId)
					: await invoke('agents:getModels', agentId, forceRefresh);
			expect(mockAgentDetector.discoverModels).toHaveBeenCalledWith(agentId, expectedForce);
			expect(result).toEqual(mockModels);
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
				await invoke('agents:getModels', 'opencode', true);
				expect(broadcast).toHaveBeenCalledWith(MODELS_REFRESHED_CHANNEL, {
					agentId: 'opencode',
					sshRemoteId: null,
					models: ['ollama/qwen3:8b', 'ollama/new'],
				});
			});

			it('stays quiet on a cached read', async () => {
				mockAgentDetector.discoverModels.mockResolvedValue(['ollama/qwen3:8b']);
				await invoke('agents:getModels', 'opencode', false);
				expect(broadcast).not.toHaveBeenCalled();
			});

			it('still returns the list when the broadcast throws', async () => {
				broadcast.mockImplementation(() => {
					throw new Error('window gone');
				});
				mockAgentDetector.discoverModels.mockResolvedValue(['ollama/qwen3:8b']);
				await expect(invoke('agents:getModels', 'opencode', true)).resolves.toEqual([
					'ollama/qwen3:8b',
				]);
			});
		});

		describe('SSH remote model discovery', () => {
			beforeEach(() => {
				vi.mocked(getSshRemoteById).mockReset();
				registerWith({
					settingsStore: { get: vi.fn().mockReturnValue([]), set: vi.fn() } as any,
				});
			});

			it.each([
				[
					'discover models on SSH remote when sshRemoteId is provided',
					'opencode',
					false,
					makeSshRemote({ id: 'remote-1', user: 'dev', enabled: true }),
					{ command: 'opencode', args: ['models'] },
					'opencode/gpt-5-nano\nollama/qwen3:8b\n',
					['opencode/gpt-5-nano', 'ollama/qwen3:8b'],
				],
				[
					'still use disabled SSH remote (does not check enabled status)',
					'opencode',
					true,
					makeSshRemote({ id: 'remote-disabled', user: 'dev', enabled: false }),
					{ command: 'opencode', args: ['models'] },
					'opencode/gpt-5-nano\n',
					['opencode/gpt-5-nano'],
				],
				[
					'discover omp models over SSH via models --json',
					'omp',
					false,
					makeSshRemote({ id: 'remote-1', user: 'dev', enabled: true }),
					{ command: 'omp', args: ['models', '--json'] },
					JSON.stringify({
						models: [
							{ id: 'claude-opus-4-8', selector: 'anthropic/claude-opus-4-8' },
							{ id: 'gpt-5.2', selector: 'openai-codex/gpt-5.2' },
						],
					}),
					['anthropic/claude-opus-4-8', 'openai-codex/gpt-5.2'],
				],
			])(
				'should %s',
				async (_label, agentId, forceRefresh, remote, expectedCmd, stdout, expectedModels) => {
					vi.mocked(getSshRemoteById).mockImplementation((id) =>
						id === remote.id ? (remote as any) : undefined
					);
					vi.mocked(buildSshCommand).mockResolvedValue({
						command: 'ssh',
						args: ['-o', 'BatchMode=yes', 'dev@dev.example.com', 'mock'],
					});
					vi.mocked(execFileNoThrow).mockResolvedValue({ exitCode: 0, stdout, stderr: '' });
					const result = await invoke('agents:getModels', agentId, forceRefresh, remote.id);
					expect(buildSshCommand).toHaveBeenCalledWith(
						expect.objectContaining({ id: remote.id, enabled: remote.enabled }),
						expect.objectContaining(expectedCmd)
					);
					expect(result).toEqual(expectedModels);
					expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
				}
			);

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
					id === 'remote-1' ? (makeSshRemote() as any) : undefined
				);
				await expect(
					invoke('agents:getModels', 'opencode', false, 'nonexistent-remote')
				).rejects.toThrow('SSH remote not found: nonexistent-remote');
				expect(buildSshCommand).not.toHaveBeenCalled();
				expect(mockAgentDetector.discoverModels).not.toHaveBeenCalled();
			});

			it('should fall through to local discovery when no sshRemoteId', async () => {
				mockAgentDetector.discoverModels.mockResolvedValue(['model-a', 'model-b']);
				const result = await invoke('agents:getModels', 'opencode', false);
				expect(mockAgentDetector.discoverModels).toHaveBeenCalledWith('opencode', false);
				expect(result).toEqual(['model-a', 'model-b']);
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

		const setupClaudeProbe = (slashCommands: string[]) => {
			mockAgentDetector.getAgent.mockResolvedValue(CLAUDE_AGENT);
			vi.mocked(fs.existsSync).mockReturnValue(true);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: claudeInitStdout(slashCommands),
				stderr: '',
				exitCode: 0,
			});
		};

		it('should return slash commands for Claude Code', async () => {
			setupClaudeProbe(['/help', '/compact', '/clear']);
			const result = await invoke('agents:discoverSlashCommands', 'claude-code', '/test/project');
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

		it.each([
			[
				'enriches Claude skill commands with descriptions from SKILL.md frontmatter',
				['/Research', '/help'],
				'---\nname: Research\ndescription: Deep literature review\n---\n\nBody',
				[{ name: '/Research', description: 'Deep literature review' }, { name: '/help' }],
			],
			[
				'ignores a "description:" line that appears in the body (not the frontmatter)',
				['/Research'],
				'---\nname: Research\n---\n\nSee description: this is body text.',
				[{ name: '/Research' }],
			],
		])('%s', async (_label, slashCommands, skillMd, expected) => {
			setupClaudeProbe(slashCommands);
			vi.mocked(fs.promises.readdir).mockImplementation(async (dir: any) => {
				if (String(dir).replace(/\\/g, '/') === '/test/project/.claude/skills') {
					return [{ name: 'Research', isDirectory: () => true }] as any;
				}
				throw enoent();
			});
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath: any) => {
				if (
					String(filePath).replace(/\\/g, '/') === '/test/project/.claude/skills/Research/SKILL.md'
				) {
					return skillMd;
				}
				throw enoent();
			});
			expect(await invoke('agents:discoverSlashCommands', 'claude-code', '/test/project')).toEqual(
				expected
			);
		});

		it('falls back to names-only when skill enrichment fails, preserving slash commands', async () => {
			setupClaudeProbe(['/x', '/y']);
			vi.mocked(fs.promises.readdir).mockImplementation(async () => {
				throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
			});
			expect(await invoke('agents:discoverSlashCommands', 'claude-code', '/test/project')).toEqual([
				{ name: '/x' },
				{ name: '/y' },
			]);
		});

		it('should use custom path if provided', async () => {
			setupClaudeProbe(['/help']);
			await invoke('agents:discoverSlashCommands', 'claude-code', '/test', '/custom/claude');
			expect(execFileNoThrow).toHaveBeenCalledWith('/custom/claude', expect.any(Array), '/test', {
				env: expect.any(Object),
			});
		});

		it('should return null for unsupported agents', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'terminal',
				available: true,
				path: '/bin/bash',
			});
			expect(await invoke('agents:discoverSlashCommands', 'terminal', '/test')).toBeNull();
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it('should return empty array when no custom commands exist for opencode', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(OPENCODE_AGENT);
			vi.mocked(fs.promises.readdir).mockRejectedValue(enoent());
			vi.mocked(fs.promises.readFile).mockRejectedValue(enoent());
			expect(await invoke('agents:discoverSlashCommands', 'opencode', '/test')).toEqual([]);
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it.each([
			[
				'discover opencode commands from project .opencode/commands/*.md with prompt content',
				(dir: string) => dir.includes('/test/.opencode/commands'),
				['deploy.md', 'lint.md', 'README.txt'],
				{
					'deploy.md': 'Deploy the application to production',
					'lint.md': 'Run linting on the codebase',
				},
				(result: any[]) => {
					const names = result.map((c) => c.name);
					expect(names).toEqual(expect.arrayContaining(['deploy', 'lint']));
					expect(names).not.toContain('README.txt');
					expect(result.find((c) => c.name === 'deploy').prompt).toBe(
						'Deploy the application to production'
					);
				},
			],
			[
				'discover opencode commands from ~/.opencode/commands/ (home directory)',
				(dir: string) =>
					dir === `${String(require('os').homedir()).replace(/\\/g, '/')}/.opencode/commands`,
				['octest.md'],
				{ 'octest.md': 'Report your status.' },
				(result: any[]) => {
					expect(result.find((c) => c.name === 'octest')?.prompt).toBe('Report your status.');
				},
			],
			[
				'strip YAML frontmatter from command .md files',
				(dir: string) => dir.includes('/test/.opencode/commands'),
				['deploy.md'],
				{ 'deploy.md': '---\ndescription: Deploy cmd\nagent: build\n---\n\nDeploy the app.' },
				(result: any[]) => {
					expect(result.find((c) => c.name === 'deploy')?.prompt).toBe('Deploy the app.');
				},
			],
		])('should %s', async (_label, matchDir, files, contents, assertResult) => {
			mockAgentDetector.getAgent.mockResolvedValue(OPENCODE_AGENT);
			vi.mocked(fs.promises.readdir).mockImplementation(async (dir) => {
				if (matchDir(String(dir).replace(/\\/g, '/'))) return files as any;
				throw enoent();
			});
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
				const p = String(filePath);
				for (const [suffix, body] of Object.entries(contents)) {
					if (p.endsWith(suffix)) return body;
				}
				throw enoent();
			});
			assertResult(await invoke('agents:discoverSlashCommands', 'opencode', '/test'));
		});

		it.each([
			[
				'discover opencode commands from opencode.json config',
				JSON.stringify({ command: { 'my-cmd': { prompt: 'Do the thing' } } }),
				(result: any[]) =>
					expect(result.find((c) => c.name === 'my-cmd')?.prompt).toBe('Do the thing'),
			],
			[
				'ignore array values in opencode.json command property',
				JSON.stringify({ command: ['not', 'an', 'object'] }),
				(result: any[]) => expect(result).toEqual([]),
			],
			[
				'gracefully handle malformed opencode.json and return empty array',
				'{ invalid json, }',
				(result: any[]) => expect(result).toEqual([]),
			],
		])('should %s', async (_label, jsonContent, assertResult) => {
			mockAgentDetector.getAgent.mockResolvedValue(OPENCODE_AGENT);
			vi.mocked(fs.promises.readdir).mockRejectedValue(enoent());
			vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
				if (String(filePath).replace(/\\/g, '/').includes('/test/opencode.json'))
					return jsonContent;
				throw enoent();
			});
			assertResult(await invoke('agents:discoverSlashCommands', 'opencode', '/test'));
		});

		it('should honor OPENCODE_CONFIG env var for config discovery', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(OPENCODE_AGENT);
			const originalEnv = process.env.OPENCODE_CONFIG;
			process.env.OPENCODE_CONFIG = '/custom/path/opencode.json';
			try {
				vi.mocked(fs.promises.readdir).mockRejectedValue(enoent());
				vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
					if (String(filePath) === '/custom/path/opencode.json') {
						return JSON.stringify({ command: { 'env-cmd': { prompt: 'From env config' } } });
					}
					throw enoent();
				});
				const result = await invoke('agents:discoverSlashCommands', 'opencode', '/test');
				expect(result.find((c: any) => c.name === 'env-cmd')?.prompt).toBe('From env config');
			} finally {
				if (originalEnv === undefined) delete process.env.OPENCODE_CONFIG;
				else process.env.OPENCODE_CONFIG = originalEnv;
			}
		});

		it('should rethrow non-ENOENT errors for opencode discovery', async () => {
			mockAgentDetector.getAgent.mockResolvedValue(OPENCODE_AGENT);
			vi.mocked(fs.promises.readdir).mockRejectedValue(
				Object.assign(new Error('EACCES'), { code: 'EACCES' })
			);
			vi.mocked(fs.promises.readFile).mockRejectedValue(enoent());
			await expect(invoke('agents:discoverSlashCommands', 'opencode', '/test')).rejects.toThrow(
				'EACCES'
			);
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

			it('runs the Antigravity /skills probe on the remote, in the folder there', async () => {
				answerAgy({
					exitCode: 0,
					stdout:
						JSON.stringify({
							status: 'SUCCESS',
							command: {
								name: 'skills',
								data: {
									skills: [{ name: 'deploy', path: '/srv/test/.agents/skills/deploy/SKILL.md' }],
								},
							},
						}) + '\n',
					stderr: '',
				});

				const handler = handlers.get('agents:discoverSlashCommands');
				const result = await handler!({} as any, 'antigravity', '/srv/test', undefined, 'remote-1');

				expect(result).toEqual([
					{
						name: 'deploy',
						prompt: antigravitySkillPrompt('deploy', '/srv/test/.agents/skills/deploy/SKILL.md'),
					},
				]);
				expect(buildSshCommand).toHaveBeenCalledWith(
					expect.objectContaining({ id: 'remote-1' }),
					expect.objectContaining({
						command: 'agy',
						args: ['-p', '/skills', '--output-format', 'json'],
						cwd: '/srv/test',
					})
				);
				// Nothing ran on this machine: only ssh was started.
				for (const [command] of vi.mocked(execFileNoThrow).mock.calls) {
					expect(command).toBe('ssh');
				}
				expect(mockAgentDetector.getAgent).not.toHaveBeenCalled();
			});

			it("runs the remote Antigravity probe with the global shell vars beneath the agent's own", async () => {
				// A turn on the remote gets the global shell vars, then the agent's vars
				// over them (wrap-spawn-for-ssh.ts); the probe must look where it looks.
				let shellEnvVars: Record<string, string> = {
					GEMINI_CLI_HOME: '/srv/account-a',
					SHARED: 'global',
				};
				const settingsStore = {
					get: vi.fn((key: string, fallback?: unknown) =>
						key === 'shellEnvVars' ? shellEnvVars : fallback
					),
					set: vi.fn(),
				};
				handlers.clear();
				registerAgentsHandlers({ ...deps, settingsStore: settingsStore as any });
				answerAgy({
					exitCode: 0,
					stdout:
						JSON.stringify({
							status: 'SUCCESS',
							command: {
								name: 'skills',
								data: { skills: [{ name: 'deploy', path: '/srv/a/deploy/SKILL.md' }] },
							},
						}) + '\n',
					stderr: '',
				});
				const skillProbes = () =>
					vi
						.mocked(buildSshCommand)
						.mock.calls.filter(([, options]) => options.args?.includes('/skills'));

				const handler = handlers.get('agents:discoverSlashCommands');
				await handler!({} as any, 'antigravity', '/srv/test', undefined, 'remote-1', {
					SHARED: 'agent',
				});

				expect(skillProbes()).toHaveLength(1);
				expect(skillProbes()[0][1].env).toEqual({
					GEMINI_CLI_HOME: '/srv/account-a',
					SHARED: 'agent',
				});

				// Other global shell vars can be another account: the cached list is not reused.
				shellEnvVars = { GEMINI_CLI_HOME: '/srv/account-b', SHARED: 'global' };
				await handler!({} as any, 'antigravity', '/srv/test', undefined, 'remote-1', {
					SHARED: 'agent',
				});

				expect(skillProbes()).toHaveLength(2);
				expect(skillProbes()[1][1].env).toEqual({
					GEMINI_CLI_HOME: '/srv/account-b',
					SHARED: 'agent',
				});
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
				// The remote has no prompt folders (batched script reaches DONE with no entries).
				vi.mocked(execFileNoThrow).mockResolvedValue({
					exitCode: 0,
					stdout: '___CODEX_DONE___\n',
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
					exitCode: 0,
					stdout: '___CODEX_DONE___\n',
					stderr: '',
				});
				await handler!({} as any, 'codex', '/srv/partial', undefined, 'remote-1');
				await handler!({} as any, 'codex', '/srv/partial', undefined, 'remote-1');
				expect(vi.mocked(discoverCodexSkills).mock.calls.length).toBe(calls + 2);
			});

			it('batches remote Codex skill and prompt discovery into a single SSH invocation with base64 framing', async () => {
				clearRemoteCodexCommandCache();
				vi.mocked(discoverCodexSkills).mockRejectedValueOnce(new Error('rpc unavailable'));
				vi.mocked(execFileNoThrow).mockClear();
				const encodeEntry = (name: string, body: string) =>
					[
						'___CODEX_B64_START___',
						Buffer.from(name, 'utf-8').toString('base64'),
						'___CODEX_B64_BODY___',
						Buffer.from(body, 'utf-8').toString('base64'),
						'___CODEX_B64_END___',
					].join('\n');
				const markerHeavyBody = [
					'Review the diff carefully',
					'Literal markers inside docs must survive:',
					'___CODEX_B64_END___',
					'___CODEX_ERR___',
					'___CODEX_DONE___',
				].join('\n');
				vi.mocked(execFileNoThrow).mockResolvedValueOnce({
					exitCode: 0,
					stdout: [
						encodeEntry('deploy', '---\ndescription: Deploy app\n---\nRun deploy script'),
						encodeEntry('review', markerHeavyBody),
						'___CODEX_DONE___',
						'',
					].join('\n'),
					stderr: '',
				});
				const handler = handlers.get('agents:discoverSlashCommands');
				const result = await handler!({} as any, 'codex', '/srv/batch', undefined, 'remote-1');

				expect(execFileNoThrow).toHaveBeenCalledTimes(1);
				expect(result).toEqual([
					{ name: 'deploy', prompt: 'Run deploy script', description: 'Deploy app' },
					{ name: 'review', prompt: markerHeavyBody, description: undefined },
				]);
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
					exitCode: 0,
					stdout: '___CODEX_DONE___\n',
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

		const agySkills = (skills: Array<{ name: string; description?: string; path: string }>) =>
			JSON.stringify({
				conversation_id: '',
				status: 'SUCCESS',
				num_turns: 0,
				command: { name: 'skills', data: { skills } },
			}) + '\n';

		it('lists Antigravity skills from `agy -p /skills`, each expanding to its slash text and file', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'antigravity',
				available: true,
				path: '/usr/local/bin/agy',
				command: 'agy',
			});
			answerAgy({
				stdout: agySkills([
					{
						name: 'release-notes',
						description: 'Draft release notes',
						path: '/test/.agents/skills/release-notes/SKILL.md',
					},
				]),
				stderr: '',
				exitCode: 0,
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			const result = await handler!({} as any, 'antigravity', '/test');

			expect(result).toEqual([
				{
					name: 'release-notes',
					description: 'Draft release notes',
					prompt: antigravitySkillPrompt(
						'release-notes',
						'/test/.agents/skills/release-notes/SKILL.md'
					),
				},
			]);
			expect(execFileNoThrow).toHaveBeenCalledWith(
				'/usr/local/bin/agy',
				['-p', '/skills', '--output-format', 'json'],
				'/test',
				expect.objectContaining({ timeout: 30_000 })
			);
		});

		it("probes Antigravity with the agent's custom path", async () => {
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'antigravity',
				available: true,
				path: '/usr/local/bin/agy',
			});
			answerAgy({
				stdout: agySkills([]),
				stderr: '',
				exitCode: 0,
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			expect(await handler!({} as any, 'antigravity', '/test', '/opt/agy')).toEqual([]);
			expect(execFileNoThrow).toHaveBeenCalledWith(
				'/opt/agy',
				expect.any(Array),
				'/test',
				expect.anything()
			);
		});

		it('returns null for Antigravity when agy gives no skill list', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'antigravity',
				available: true,
				path: '/usr/local/bin/agy',
			});
			answerAgy({
				stdout: JSON.stringify({ status: 'SUCCESS', response: 'Here are my skills', num_turns: 1 }),
				stderr: '',
				exitCode: 0,
			});

			const handler = handlers.get('agents:discoverSlashCommands');
			expect(await handler!({} as any, 'antigravity', '/test')).toBeNull();
		});

		// The agent runs with its custom path even when no agy is on PATH, so its
		// skills must not depend on the detector finding one.
		it("probes Antigravity with the agent's own vars", async () => {
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'antigravity',
				available: true,
				path: '/usr/local/bin/agy',
			});
			answerAgy({ stdout: agySkills([]), stderr: '', exitCode: 0 });

			const handler = handlers.get('agents:discoverSlashCommands');
			await handler!({} as any, 'antigravity', '/test', undefined, undefined, {
				GEMINI_CLI_HOME: '/alt',
			});

			const probe = vi
				.mocked(execFileNoThrow)
				.mock.calls.find(([, args]) => args?.[0] === '-p') as any[];
			expect(probe[3].env).toEqual(expect.objectContaining({ GEMINI_CLI_HOME: '/alt' }));
		});

		// Like Codex discovery: the global shell vars apply even with no agent vars.
		it('probes Antigravity with the global shell vars', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'antigravity',
				available: true,
				path: '/usr/local/bin/agy',
			});
			const settingsStore = {
				get: vi.fn((key: string, fallback?: unknown) =>
					key === 'shellEnvVars' ? { GEMINI_CLI_HOME: '/shell' } : fallback
				),
				set: vi.fn(),
			};
			handlers.clear();
			registerAgentsHandlers({ ...deps, settingsStore: settingsStore as any });
			answerAgy({ stdout: agySkills([]), stderr: '', exitCode: 0 });

			const handler = handlers.get('agents:discoverSlashCommands');
			await handler!({} as any, 'antigravity', '/test');

			const probe = vi
				.mocked(execFileNoThrow)
				.mock.calls.find(([, args]) => args?.[0] === '-p') as any[];
			expect(probe[3].env).toEqual(expect.objectContaining({ GEMINI_CLI_HOME: '/shell' }));
		});

		it('probes an agy found only at the custom path', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({ id: 'antigravity', available: false });
			answerAgy({ stdout: agySkills([]), stderr: '', exitCode: 0 });

			const handler = handlers.get('agents:discoverSlashCommands');
			expect(await handler!({} as any, 'antigravity', '/test', '/opt/agy')).toEqual([]);
			expect(checkCustomPath).toHaveBeenCalledWith('/opt/agy');
			expect(execFileNoThrow).toHaveBeenCalledWith(
				'/opt/agy',
				['-p', '/skills', '--output-format', 'json'],
				'/test',
				expect.anything()
			);
		});

		it('keeps the detected agy when the custom path does not exist', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'antigravity',
				available: true,
				path: '/usr/local/bin/agy',
			});
			vi.mocked(checkCustomPath).mockResolvedValue({ exists: false } as any);
			answerAgy({ stdout: agySkills([]), stderr: '', exitCode: 0 });

			const handler = handlers.get('agents:discoverSlashCommands');
			await handler!({} as any, 'antigravity', '/test', '/missing/agy');
			for (const [command] of vi.mocked(execFileNoThrow).mock.calls) {
				expect(command).toBe('/usr/local/bin/agy');
			}
		});

		it('never sends /skills to an agy too old to answer it without a turn', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({
				id: 'antigravity',
				available: true,
				path: '/usr/local/bin/agy',
			});
			vi.mocked(execFileNoThrow).mockImplementation(async (_command, args) =>
				args?.includes('--version')
					? { stdout: '1.0.9\n', stderr: '', exitCode: 0 }
					: { stdout: agySkills([]), stderr: '', exitCode: 0 }
			);

			const handler = handlers.get('agents:discoverSlashCommands');
			expect(await handler!({} as any, 'antigravity', '/test')).toBeNull();
			expect(vi.mocked(execFileNoThrow).mock.calls.map(([, args]) => args)).toEqual([
				['--version'],
			]);
		});

		it('does not probe an Antigravity that is not installed', async () => {
			mockAgentDetector.getAgent.mockResolvedValue({ id: 'antigravity', available: false });

			const handler = handlers.get('agents:discoverSlashCommands');
			expect(await handler!({} as any, 'antigravity', '/test')).toBeNull();
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it.each([
			['agent is not available', { id: 'claude-code', available: false }, undefined],
			['command fails', CLAUDE_AGENT, { stdout: '', stderr: 'Error', exitCode: 1 }],
			[
				'no init message found in output',
				CLAUDE_AGENT,
				{ stdout: 'some non-json output\n', stderr: '', exitCode: 0 },
			],
		])('should return null when %s', async (_label, agent, execResult) => {
			mockAgentDetector.getAgent.mockResolvedValue(agent);
			if (execResult) vi.mocked(execFileNoThrow).mockResolvedValue(execResult);
			expect(await invoke('agents:discoverSlashCommands', 'claude-code', '/test')).toBeNull();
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
			ipc.clear();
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
