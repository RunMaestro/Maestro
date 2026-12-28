/**
 * Tests for Tab Naming IPC Handlers
 *
 * Tests the IPC handlers for automatic tab naming:
 * - tabNaming:generateTabName
 */

import { describe, it, expect, beforeEach, afterEach, vi, Mock } from 'vitest';
import * as path from 'node:path';
import { getAgentDefinition } from '../../../../shared/maestro-lib/providers/definitions';
import { getAgentCapabilities } from '../../../../shared/maestro-lib/providers/capabilities';
import type { ProcessConfig } from '../../../../main/process-manager/types';
import { captureException } from '../../../../main/utils/sentry';
import { getPrompt } from '../../../../main/prompt-manager';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import {
	generateTabName,
	registerTabNamingHandlers,
} from '../../../../main/ipc/handlers/tabNaming';
import { logger } from '../../../../main/utils/logger';
import { isWindows } from '../../../../shared/platformDetection';
import { buildAgentArgs, applyAgentConfigOverrides } from '../../../../main/utils/agent-args';
import { getSshRemoteConfig } from '../../../../main/utils/ssh-remote-resolver';
import { buildSshCommand } from '../../../../main/utils/ssh-command-builder';
import { ensureRemoteMaestroPProbed } from '../../../../main/agents/probeRemoteMaestroP';
import type { ProcessManager } from '../../../../main/process-manager';
import type { AgentDetector, AgentConfig } from '../../../../main/agents';

// Mock electron's ipcMain
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

// Mock uuid
vi.mock('../../../../shared/uuid', () => ({
	generateUUID: vi.fn(() => 'mock-uuid-1234'),
}));

// Mock prompt-manager so getPrompt() returns mock content without needing disk I/O
vi.mock('../../../../main/prompt-manager', () => ({
	getPrompt: vi.fn((id: string) => {
		if (id === 'tab-naming') return 'You are a tab naming assistant. Generate a concise tab name.';
		return `mock prompt for ${id}`;
	}),
}));

// Mock the agent args utilities
vi.mock('../../../../shared/maestro-lib/launch/agent-args', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../../shared/maestro-lib/launch/agent-args')>();
	return {
		...actual,
		buildAgentArgs: vi.fn((agent, options) =>
			agent?.promptFile ? actual.buildAgentArgs(agent, options) : options.baseArgs || []
		),
		applyAgentConfigOverrides: vi.fn((agent, args, overrides) =>
			agent?.promptFile
				? actual.applyAgentConfigOverrides(agent, args, overrides)
				: {
						args,
						effectiveCustomEnvVars: undefined,
						customArgsSource: 'none' as const,
						customEnvSource: 'none' as const,
						modelSource: 'default' as const,
					}
		),
	};
});

// Mock SSH utilities
vi.mock('../../../../main/utils/ssh-remote-resolver', () => ({
	getSshRemoteConfig: vi.fn(() => ({ config: null, source: 'none' })),
	createSshRemoteStoreAdapter: vi.fn(() => ({
		getSshRemotes: vi.fn(() => []),
	})),
}));

vi.mock('../../../../main/utils/ssh-command-builder', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/utils/ssh-command-builder')>()),
	buildSshCommand: vi.fn(),
}));
vi.mock('../../../../shared/maestro-lib/launch/ssh-path', () => ({
	resolveSshPath: vi.fn(async () => 'synthetic-ssh'),
}));

// Mock the remote maestro-p probe so the SSH token-mode resolution mirrors the
// chat spawn WITHOUT doing a real SSH round-trip.
vi.mock('../../../../main/agents/probeRemoteMaestroP', () => ({
	ensureRemoteMaestroPProbed: vi.fn().mockResolvedValue(true),
}));

// Mock platform detection so we can toggle isWindows() per test
vi.mock('../../../../shared/platformDetection', () => ({
	isWindows: vi.fn(() => false),
	isMacOS: vi.fn(() => true),
	isLinux: vi.fn(() => false),
}));

// Mock fs.existsSync so the shared Claude spawn-mode resolver's maestro-p binary
// existence check passes. No app.asar: a dev layout, as a desktop main process
// (which sets process.resourcesPath) never looks for one beside maestro-p.
vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	return {
		...actual,
		existsSync: vi.fn((p: unknown) => !String(p).includes('app.asar')),
	};
});

// Only an ACP turn reads the stores here.
const savedAgents = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../../../../main/stores', () => ({
	getSettingsStore: () => ({
		get: (key: string, fallback: unknown) =>
			key === 'encoreFeatures' ? { acpAgents: true } : fallback,
	}),
	getSessionsStore: () => ({ get: () => savedAgents }),
}));

const ipc = createIpcMainHarness(ipcMain);
const registeredHandlers = ipc.handlers;

const NAMING_SESSION = 'tab-naming-mock-uuid-1234';
const DEFAULT_REQUEST = {
	userMessage: 'Help me implement a login form',
	agentType: 'claude-code',
	cwd: '/test/project',
};

const BASE_CLAUDE_AGENT: AgentConfig = {
	id: 'claude-code',
	name: 'Claude Code',
	command: 'claude',
	path: '/usr/local/bin/claude',
	args: [
		'--print',
		'--verbose',
		'--output-format',
		'stream-json',
		'--dangerously-skip-permissions',
	],
	batchModeArgs: ['--print'],
	readOnlyArgs: ['--permission-mode', 'plan'],
	capabilities: {
		supportsPromptViaStdin: true,
	},
};

const MINIMAL_CLAUDE_AGENT: AgentConfig = {
	id: 'claude-code',
	name: 'Claude Code',
	command: 'claude',
	path: '/usr/local/bin/claude',
	args: [],
};

type TabNamingDeps = Parameters<typeof registerTabNamingHandlers>[0];
type TabNamingRequest = Parameters<typeof generateTabName>[1];

interface ProcessCallbacks {
	data?: (sessionId: string, data: string) => void;
	'raw-stdout'?: (sessionId: string, data: string) => void;
	exit?: (sessionId: string, code?: number) => void;
	'agent-error'?: (sessionId: string, error: unknown) => void;
}

function invokeHandler(channel: string, ...args: unknown[]): Promise<unknown> {
	const handler = registeredHandlers.get(channel);
	if (!handler) {
		throw new Error(`No handler registered for channel: ${channel}`);
	}
	return handler({}, ...args) as Promise<unknown>;
}

function defaultSettingsGet(overrides: Record<string, unknown> = {}) {
	return (key: string, defaultValue?: unknown) => {
		if (key in overrides) return overrides[key];
		if (key === 'utilityAgentId' || key === 'utilityModelId') {
			return defaultValue ?? null;
		}
		return defaultValue ?? {};
	};
}

function createHarness(defaultAgent: AgentConfig = BASE_CLAUDE_AGENT) {
	const mockProcessManager = {
		spawn: vi.fn(),
		kill: vi.fn(),
		on: vi.fn(),
		off: vi.fn(),
	};
	const mockAgentDetector = {
		getAgent: vi.fn().mockResolvedValue(defaultAgent),
	};
	const mockAgentConfigsStore = {
		get: vi.fn().mockReturnValue({}),
		set: vi.fn(),
	};
	const mockSettingsStore = {
		get: vi.fn(defaultSettingsGet()),
		set: vi.fn(),
	};

	function makeDeps(overrides: Partial<TabNamingDeps> = {}): TabNamingDeps {
		return {
			getProcessManager: () => mockProcessManager as unknown as ProcessManager,
			getAgentDetector: () => mockAgentDetector as unknown as AgentDetector,
			agentConfigsStore: mockAgentConfigsStore as unknown as TabNamingDeps['agentConfigsStore'],
			settingsStore: mockSettingsStore as unknown as TabNamingDeps['settingsStore'],
			...overrides,
		};
	}

	function captureListeners() {
		const callbacks: ProcessCallbacks = {};
		mockProcessManager.on.mockImplementation(
			(event: string, callback: (...args: any[]) => void) => {
				(callbacks as Record<string, unknown>)[event] = callback;
			}
		);
		return {
			callbacks,
			emitData: (data: string, sessionId = NAMING_SESSION) => callbacks.data?.(sessionId, data),
			emitRaw: (data: string, sessionId = NAMING_SESSION) =>
				callbacks['raw-stdout']?.(sessionId, data),
			emitExit: (code?: number, sessionId = NAMING_SESSION) => callbacks.exit?.(sessionId, code),
			emitError: (error: unknown, sessionId = NAMING_SESSION) =>
				callbacks['agent-error']?.(sessionId, error),
			finish: (data?: string, code?: number, sessionId = NAMING_SESSION) => {
				if (data !== undefined) callbacks.data?.(sessionId, data);
				callbacks.exit?.(sessionId, code);
			},
		};
	}

	async function startTurn(overrides: Partial<TabNamingRequest> = {}, expectedSpawns = 1) {
		const emitter = captureListeners();
		const resultPromise = invokeHandler('tabNaming:generateTabName', {
			...DEFAULT_REQUEST,
			...overrides,
		});
		await vi.waitFor(() => {
			expect(mockProcessManager.spawn).toHaveBeenCalledTimes(expectedSpawns);
		});
		return { resultPromise, ...emitter };
	}

	async function runWithOutput(
		output: string | undefined,
		overrides: Partial<TabNamingRequest> = {},
		exitCode?: number
	) {
		const turn = await startTurn(overrides);
		turn.finish(output, exitCode);
		return turn.resultPromise;
	}

	function setSettings(overrides: Record<string, unknown>) {
		mockSettingsStore.get.mockImplementation(defaultSettingsGet(overrides));
	}

	function mockSshTarget(
		remote: Record<string, unknown> = { id: 'test-remote', host: 'test.example.com', port: 22 },
		commandResult: Record<string, unknown> = { command: '/usr/bin/ssh', args: [] }
	) {
		vi.mocked(getSshRemoteConfig).mockReturnValue({
			config: remote as any,
			source: 'session',
		});
		vi.mocked(buildSshCommand).mockResolvedValue(commandResult as any);
		return remote;
	}

	registerTabNamingHandlers(makeDeps());

	return {
		mockProcessManager,
		mockAgentDetector,
		mockAgentConfigsStore,
		mockSettingsStore,
		makeDeps,
		captureListeners,
		startTurn,
		runWithOutput,
		setSettings,
		mockSshTarget,
	};
}

describe('Tab Naming IPC Handlers', () => {
	let h: ReturnType<typeof createHarness>;

	beforeEach(() => {
		vi.clearAllMocks();
		ipc.clear();
		vi.mocked(isWindows).mockReturnValue(false);
		h = createHarness(BASE_CLAUDE_AGENT);
	});

	describe('handler registration', () => {
		it('registers the tabNaming:generateTabName handler', () => {
			expect(ipcMain.handle).toHaveBeenCalledWith(
				'tabNaming:generateTabName',
				expect.any(Function)
			);
		});
	});

	it('cancels the shared naming turn and releases its process listeners', async () => {
		const controller = new AbortController();
		const pending = generateTabName(
			h.makeDeps(),
			{ userMessage: 'Build a login form', agentType: 'claude-code', cwd: '/test/project' },
			controller.signal
		);
		await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalledOnce());
		controller.abort();
		await expect(pending).resolves.toBeNull();
		expect(h.mockProcessManager.kill).toHaveBeenCalledWith(NAMING_SESSION);
		expect(h.mockProcessManager.off).toHaveBeenCalledWith('data', expect.any(Function));
		expect(h.mockProcessManager.off).toHaveBeenCalledWith('exit', expect.any(Function));
	});

	it.each([null, 'missing', 'disabled'])(
		'refuses an enabled unresolved SSH title target before a local spawn: %s',
		async (remoteId) => {
			vi.mocked(getSshRemoteConfig).mockReturnValue({ config: null, source: 'none' });
			const result = await generateTabName(h.makeDeps(), {
				userMessage: 'remote private text',
				agentType: 'codex',
				cwd: '/remote',
				sessionSshRemoteConfig: { enabled: true, remoteId },
				useUtilityAgent: false,
			});
			expect(result).toBeNull();
			expect(h.mockProcessManager.spawn).not.toHaveBeenCalled();
			expect(h.mockAgentDetector.getAgent).not.toHaveBeenCalled();
		}
	);

	it.each([
		['claude-code', 'detection'],
		['codex', 'detection'],
		['claude-code', 'probe'],
	])('keeps %s naming on the resolved SSH target across %s', async (agentType, stage) => {
		const remote = h.mockSshTarget(
			{ id: 'r1', host: 'remote.example.com', port: 22 },
			{ command: 'ssh', args: ['remote.example.com'] }
		);
		h.mockAgentDetector.getAgent.mockImplementation(async () => {
			if (stage === 'detection') {
				vi.mocked(getSshRemoteConfig).mockReturnValue({ config: null, source: 'none' });
			}
			return {
				...BASE_CLAUDE_AGENT,
				id: agentType,
				command: agentType === 'codex' ? 'codex' : 'claude',
			};
		});
		if (stage === 'probe') {
			vi.mocked(ensureRemoteMaestroPProbed).mockImplementationOnce(async () => {
				vi.mocked(getSshRemoteConfig).mockReturnValue({ config: null, source: 'none' });
				return true;
			});
		}
		const controller = new AbortController();
		const pending = generateTabName(
			h.makeDeps(),
			{
				userMessage: 'remote private text',
				agentType,
				cwd: '/remote',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
				useUtilityAgent: false,
				enableMaestroP: false,
			},
			controller.signal
		);
		try {
			await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalledOnce());
			expect(h.mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ command: 'ssh' })
			);
			expect(buildSshCommand).toHaveBeenCalledWith(remote, expect.anything());
			expect(getSshRemoteConfig).toHaveBeenCalledOnce();
		} finally {
			controller.abort();
			await pending;
		}
	});

	describe('tabNaming:generateTabName', () => {
		it('returns null when agent is not found', async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue(null);

			const result = await invokeHandler('tabNaming:generateTabName', {
				...DEFAULT_REQUEST,
				agentType: 'unknown-agent',
			});

			expect(result).toBeNull();
		});

		it('spawns a process with the correct configuration', async () => {
			const turn = await h.startTurn();

			expect(h.mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: expect.stringContaining('tab-naming-'),
					toolType: 'claude-code',
					cwd: '/test/project',
					prompt: expect.stringContaining('Help me implement a login form'),
				})
			);

			turn.finish('Login Form Implementation');
			expect(await turn.resultPromise).toBe('Login Form Implementation');
		});

		it('routes naming to the configured utility agent instead of the session agent', async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue({
				id: 'codex',
				name: 'OpenAI Codex',
				command: 'codex',
				path: '/usr/local/bin/codex',
				args: [],
			});
			h.setSettings({ utilityAgentId: 'codex', utilityModelId: 'gpt-4o-mini' });

			const turn = await h.startTurn();

			expect(h.mockAgentDetector.getAgent).toHaveBeenCalledWith('codex');
			expect(h.mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ toolType: 'codex' })
			);

			turn.finish('Login Form Implementation');
			await turn.resultPromise;
		});

		it('pins plugin title generation to the authorized agent despite a utility agent setting', async () => {
			h.setSettings({ utilityAgentId: 'codex', utilityModelId: 'gpt-4o-mini' });
			const controller = new AbortController();
			const pending = generateTabName(
				h.makeDeps(),
				{
					userMessage: 'Build a login form',
					agentType: 'claude-code',
					cwd: '/test/project',
					useUtilityAgent: false,
				},
				controller.signal
			);
			await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalledOnce());
			expect(h.mockAgentDetector.getAgent).toHaveBeenCalledWith('claude-code');
			expect(h.mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ toolType: 'claude-code' })
			);
			expect(h.mockSettingsStore.get).not.toHaveBeenCalledWith('utilityAgentId', null);
			controller.abort();
			await expect(pending).resolves.toBeNull();
		});

		it('uses the session agent when no utility agent is configured (backward compatible)', async () => {
			const turn = await h.startTurn();

			expect(h.mockAgentDetector.getAgent).toHaveBeenCalledWith('claude-code');
			expect(h.mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ toolType: 'claude-code' })
			);

			turn.finish('Login Form Implementation');
			await turn.resultPromise;
		});

		// An agent pinned to its own binary (a stub, a wrapper, another account) must
		// name its tabs with that binary. Using the provider's ran real Claude for a
		// stub agent in the 1.1.1-RC packaged smoke test.
		it("runs the agent's own binary when it names its tabs", async () => {
			void invokeHandler('tabNaming:generateTabName', {
				...DEFAULT_REQUEST,
				sessionCustomPath: process.execPath,
			});

			await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalled());
			expect(h.mockProcessManager.spawn.mock.calls[0][0].command).toBe(process.execPath);
		});

		it("ignores the agent's own binary when a utility agent of another provider names the tab", async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue({
				id: 'codex',
				name: 'OpenAI Codex',
				command: 'codex',
				path: '/usr/local/bin/codex',
				args: [],
			} as AgentConfig);
			h.setSettings({ utilityAgentId: 'codex' });

			void invokeHandler('tabNaming:generateTabName', {
				...DEFAULT_REQUEST,
				sessionCustomPath: process.execPath,
			});

			await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalled());
			expect(h.mockProcessManager.spawn.mock.calls[0][0].command).toBe('/usr/local/bin/codex');
		});

		it("runs the agent's own binary on its SSH remote, as given", async () => {
			h.mockSshTarget();

			void invokeHandler('tabNaming:generateTabName', {
				userMessage: 'Help me with SSH remote feature',
				agentType: 'claude-code',
				cwd: '/test/project',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'test-remote-id' },
				enableMaestroP: false,
				sessionCustomPath: '/remote/bin/claude-wrapper',
			});

			await vi.waitFor(() => expect(buildSshCommand).toHaveBeenCalled());
			expect(buildSshCommand).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ command: '/remote/bin/claude-wrapper' })
			);
		});

		it.each([
			{
				label: 'promptArgs so agents like copilot-cli receive -p <prompt>',
				agent: {
					id: 'copilot-cli',
					name: 'Copilot-CLI',
					command: 'copilot',
					path: '/usr/local/bin/copilot',
					args: [],
					promptArgs: vi.fn((p: string) => ['-p', p]),
				} as AgentConfig,
				expectedKey: 'promptArgs',
			},
			{
				label: 'noPromptSeparator for agents that use bare positional prompts (factory-droid)',
				agent: {
					id: 'factory-droid',
					name: 'Factory Droid',
					command: 'droid',
					path: '/usr/local/bin/droid',
					args: [],
					noPromptSeparator: true,
				} as AgentConfig,
				expectedKey: 'noPromptSeparator',
			},
		])('forwards $label', async ({ agent, expectedKey }) => {
			h.mockAgentDetector.getAgent.mockResolvedValue(agent);

			void invokeHandler('tabNaming:generateTabName', {
				userMessage: 'Review this repo',
				agentType: agent.id,
				cwd: '/test/project',
			});

			await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalled());
			expect(h.mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					toolType: agent.id,
					[expectedKey]: agent[expectedKey as keyof AgentConfig],
				})
			);
		});

		it('filters out --dangerously-skip-permissions for read-only parallel execution', async () => {
			const turn = await h.startTurn({ userMessage: 'Help me with something' });

			expect(buildAgentArgs).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					baseArgs: expect.not.arrayContaining(['--dangerously-skip-permissions']),
					readOnlyMode: true,
				})
			);

			const callArgs = (buildAgentArgs as Mock).mock.calls[0][1];
			expect(callArgs.baseArgs).toContain('--print');
			expect(callArgs.baseArgs).toContain('--verbose');
			expect(callArgs.baseArgs).not.toContain('--dangerously-skip-permissions');

			turn.finish('Test Tab');
			await turn.resultPromise;
		});

		// Claude Code answers a `--permission-mode plan` turn on Sonnet even when
		// `--model haiku` is passed, so plan mode turned every cheap naming turn into
		// a Sonnet turn. With every tool switched off it protects nothing.
		it('drops read-only mode when the agent can switch all tools off', async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue({
				...BASE_CLAUDE_AGENT,
				noToolsArgs: ['--tools', ''],
			});

			const turn = await h.startTurn({ userMessage: 'Help me with something' });

			expect(buildAgentArgs).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ readOnlyMode: false })
			);
			expect(applyAgentConfigOverrides).toHaveBeenCalledWith(
				expect.anything(),
				expect.anything(),
				expect.objectContaining({ readOnlyMode: false })
			);
			const spawnArgs = h.mockProcessManager.spawn.mock.calls[0][0].args as string[];
			expect(spawnArgs).toEqual(expect.arrayContaining(['--tools', '']));

			turn.finish('Test Tab', 0);
			await expect(turn.resultPromise).resolves.toBe('Test Tab');
		});

		it.each([
			{
				label: 'extracts tab name from agent output with ANSI codes',
				userMessage: 'Fix the authentication bug',
				output: '\x1B[32mAuth Bug Fix\x1B[0m',
				expected: 'Auth Bug Fix',
			},
			{
				label: 'extracts tab name from output with markdown formatting',
				userMessage: 'Add a dark mode toggle',
				output: '**Dark Mode Toggle**',
				expected: 'Dark Mode Toggle',
			},
			{
				label: 'returns null when output is leaked tool-call markup (maestro-p TUI transcript)',
				userMessage: 'for generated SVG, add a right click option to save',
				output: '</parameter> </invoke> (no content)',
				expected: null,
			},
			{
				label: 'returns null for a bare TUI empty-turn placeholder',
				userMessage: 'Something',
				output: '(no output)',
				expected: null,
			},
			{
				label: 'returns null for very long tab names exceeding 40 chars',
				userMessage: 'Something complex',
				output:
					'This Is A Very Long Tab Name That Should Be Truncated Because It Exceeds The Maximum Length',
				expected: null,
			},
			{
				label: 'filters out lines starting with quotes (example inputs)',
				userMessage: 'Something with quotes',
				output: '"Quoted Tab Name"',
				expected: null,
			},
			{
				label: 'removes trailing quotes from tab names',
				userMessage: 'Something with quotes',
				output: "Tab Name'",
				expected: 'Tab Name',
			},
			{
				label: 'returns null for empty output',
				userMessage: 'Hello',
				output: undefined,
				expected: null,
			},
		])('$label', async ({ userMessage, output, expected }) => {
			expect(await h.runWithOutput(output, { userMessage })).toBe(expected);
		});

		it('fences the message and restates the instruction after it', async () => {
			const turn = await h.startTurn({
				userMessage: 'what would it take to track plugin stats?',
			});

			const prompt: string = h.mockProcessManager.spawn.mock.calls[0][0].prompt;
			expect(prompt).toContain('<message>\nwhat would it take to track plugin stats?\n</message>');
			expect(prompt.indexOf('</message>')).toBeLessThan(
				prompt.indexOf('Reply with the tab name for the message above')
			);

			turn.finish('Plugin Stats', 0);
			await expect(turn.resultPromise).resolves.toBe('Plugin Stats');
		});

		it('returns null when the model answers the message instead of naming it', async () => {
			const result = await h.runWithOutput(
				[
					"I can't answer this from the code yet. Here's what it would likely take:",
					'',
					'1. **Find the existing pipeline.** Search for where version and theme are emitted.',
					'2. **Define the event.** Send a plugin ID and its version.',
					'3. **Respect opt-out.** Whatever switch disables version reporting should disable this too.',
				].join('\n'),
				{ userMessage: 'what would it take to track plugin stats?' },
				0
			);

			expect(result).toBeNull();
			expect(logger.warn).toHaveBeenCalledWith(
				'Tab naming extraction failed',
				expect.any(String),
				expect.objectContaining({
					reason: expect.stringContaining('answered_instead_of_naming'),
				})
			);
		});

		it('extracts the tab name from Claude stream-json output (the real-world path)', async () => {
			const streamJson = [
				JSON.stringify({
					type: 'system',
					subtype: 'init',
					session_id: 'abc',
					tools: ['Bash', 'Read', 'Grep'],
					slash_commands: ['/help', '/compact'],
				}),
				JSON.stringify({
					type: 'assistant',
					message: { role: 'assistant', content: [{ type: 'text', text: 'Side-Scroller Game' }] },
					session_id: 'abc',
				}),
				JSON.stringify({
					type: 'result',
					subtype: 'success',
					is_error: false,
					result: 'Side-Scroller Game',
					session_id: 'abc',
				}),
			].join('\n');

			expect(
				await h.runWithOutput(
					streamJson,
					{ userMessage: 'Help me build a Rick and Morty side scroller game' },
					0
				)
			).toBe('Side-Scroller Game');
		});

		const LONG_TITLE_AGENTS = [
			'claude-code',
			'codex',
			'grok',
			'factory-droid',
			'copilot-cli',
		] as const;
		it.each(
			LONG_TITLE_AGENTS.flatMap((agentType) => [
				[agentType, true, 'Donation Appeal Pages Japanese...'] as const,
				[agentType, false, 'Donation Appeal Pages Japanese Translation Dates'] as const,
			])
		)(
			'names a 48-character final title from %s (shortenLongTabNames: %s)',
			async (agentType, shorten, expected) => {
				const title = 'Donation Appeal Pages Japanese Translation Dates';
				h.setSettings({ shortenLongTabNames: shorten });
				h.mockAgentDetector.getAgent.mockResolvedValue({ ...BASE_CLAUDE_AGENT, id: agentType });

				const turn = await h.startTurn({
					userMessage: 'Translate the donation appeal pages and dates into Japanese',
					agentType,
				});

				const streams = {
					'claude-code': [{ type: 'result', result: title }],
					codex: [{ type: 'item.completed', item: { type: 'agent_message', text: title } }],
					grok: [
						{ type: 'thought', data: 'Generate a short title' },
						{ type: 'text', data: title.slice(0, 20) },
						{ type: 'text', data: title.slice(20) },
						{ type: 'end', stopReason: 'end_turn' },
					],
					'factory-droid': [
						{ type: 'message', role: 'assistant', text: title },
						{ type: 'completion' },
					],
					'copilot-cli': [
						{ type: 'assistant.message_delta', data: { deltaContent: title } },
						{ type: 'result' },
					],
				};
				const raw = streams[agentType].map((event) => JSON.stringify(event)).join('\n') + '\n';
				if (agentType !== 'claude-code') {
					turn.emitRaw(raw.slice(0, 20));
					turn.emitRaw(raw.slice(20));
					turn.emitData(title);
				} else {
					turn.emitData(raw);
				}
				turn.emitExit(0);

				expect(title).toHaveLength(48);
				expect(await turn.resultPromise).toBe(expected);
				expect(h.mockProcessManager.off).toHaveBeenCalledWith(
					'raw-stdout',
					turn.callbacks['raw-stdout']
				);
			}
		);

		it('cuts a final title past 80 characters even with shortening off', async () => {
			const title =
				'Translate Donation Appeal Pages And Every Event Date Into Japanese For The Autumn Campaign';
			expect(title.length).toBeGreaterThan(80);
			expect(
				await h.runWithOutput(
					JSON.stringify({ type: 'result', result: title }) + '\n',
					{ userMessage: 'Translate the donation appeal pages and dates into Japanese' },
					0
				)
			).toBe('Translate Donation Appeal Pages And Every Event Date Into Japanese For The...');
		});

		it.each(['missing', 'cancelled'])(
			'rejects a long Grok title with %s completion',
			async (kind) => {
				const title = 'Donation Appeal Pages Japanese Translation Dates';
				h.mockAgentDetector.getAgent.mockResolvedValue({ ...BASE_CLAUDE_AGENT, id: 'grok' });
				const turn = await h.startTurn({
					userMessage: 'Translate the donation appeal pages and dates into Japanese',
					agentType: 'grok',
				});

				const stream = [JSON.stringify({ type: 'text', data: title })];
				if (kind === 'cancelled') {
					stream.push(JSON.stringify({ type: 'end', stopReason: 'cancelled' }));
				}
				turn.emitRaw(stream.join('\n') + '\n');
				turn.finish(title, 0);
				expect(await turn.resultPromise).toBeNull();
			}
		);

		it.each(['raw', 'partial', 'noise'])('does not shorten a long %s response', async (kind) => {
			const title = 'Donation Appeal Pages Japanese Translation Dates';
			const output =
				kind === 'raw'
					? title
					: JSON.stringify(
							kind === 'partial'
								? { type: 'assistant', message: { content: [{ type: 'text', text: title }] } }
								: { type: 'result', result: title + ' <invoke>' }
						);
			expect(
				await h.runWithOutput(
					output,
					{ userMessage: 'Translate the donation appeal pages and dates into Japanese' },
					0
				)
			).toBeNull();
		});

		it('extracts from streaming assistant text when no result event arrives (early extraction)', async () => {
			const streamJson = [
				JSON.stringify({ type: 'system', subtype: 'init', session_id: 'abc' }),
				JSON.stringify({
					type: 'assistant',
					message: { role: 'assistant', content: [{ type: 'text', text: 'Leaderboard Endpoint' }] },
					session_id: 'abc',
				}),
			].join('\n');

			expect(
				await h.runWithOutput(streamJson, { userMessage: 'Add a leaderboard endpoint' }, 0)
			).toBe('Leaderboard Endpoint');
		});

		it('ignores reasoning deltas when extracting from Grok streaming-json output', async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue({
				id: 'grok',
				name: 'Grok CLI',
				command: 'grok',
				path: '/usr/local/bin/grok',
				args: [],
				promptArgs: (p: string) => ['-p', p],
			});

			const streamJson = [
				JSON.stringify({ type: 'thought', data: 'The user wants a name' }),
				JSON.stringify({ type: 'text', data: 'Auth Bug' }),
				JSON.stringify({ type: 'text', data: ' Fix' }),
				JSON.stringify({
					type: 'end',
					stopReason: 'EndTurn',
					sessionId: '019f47fb-2316-7f21-98db-55907d4ddb60',
					requestId: 'req-1',
				}),
			].join('\n');

			expect(
				await h.runWithOutput(
					streamJson,
					{ userMessage: 'Fix the authentication bug', agentType: 'grok' },
					0
				)
			).toBe('Auth Bug Fix');
		});

		it('returns null on timeout', async () => {
			vi.useFakeTimers();
			try {
				const resultPromise = invokeHandler('tabNaming:generateTabName', {
					...DEFAULT_REQUEST,
					userMessage: 'Help me with something',
				});

				await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalled());

				vi.advanceTimersByTime(121000);

				expect(await resultPromise).toBeNull();
				expect(h.mockProcessManager.kill).toHaveBeenCalledWith(NAMING_SESSION);
			} finally {
				vi.useRealTimers();
			}
		});

		it('cleans up listeners on completion', async () => {
			await h.runWithOutput('Test Tab', { userMessage: 'Test cleanup' });

			expect(h.mockProcessManager.off).toHaveBeenCalledWith('data', expect.any(Function));
			expect(h.mockProcessManager.off).toHaveBeenCalledWith('exit', expect.any(Function));
		});

		it('ignores events from other sessions', async () => {
			const turn = await h.startTurn({ userMessage: 'My specific request' });

			turn.emitData('Wrong Tab Name', 'other-session-id');
			turn.finish('Correct Tab Name');

			expect(await turn.resultPromise).toBe('Correct Tab Name');
		});

		it.each([
			{
				label: 'sets sendPromptViaStdinRaw on Windows to avoid ENAMETOOLONG',
				windows: true,
				expected: true,
			},
			{
				label: 'does NOT set sendPromptViaStdinRaw for agents that never read stdin',
				windows: true,
				agent: {
					...BASE_CLAUDE_AGENT,
					id: 'omp',
					command: 'omp',
					path: '/home/user/.bun/bin/omp',
					capabilities: { supportsPromptViaStdin: false },
				} as AgentConfig,
				request: { agentType: 'omp' },
				expected: false,
			},
			{
				label: 'does NOT set sendPromptViaStdinRaw on non-Windows platforms',
				windows: false,
				expected: false,
			},
			{
				label: 'does NOT set sendPromptViaStdinRaw on Windows when SSH is enabled',
				windows: true,
				ssh: true,
				request: { sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } },
				expected: false,
			},
		])('$label', async ({ windows, agent, ssh, request, expected }) => {
			vi.mocked(isWindows).mockReturnValue(windows);
			if (agent) h.mockAgentDetector.getAgent.mockResolvedValue(agent);
			if (ssh) h.mockSshTarget({ id: 'r1', host: 'h', port: 22 }, { command: 'ssh', args: [] });

			const turn = await h.startTurn({ userMessage: 'long first message', ...request });
			expect(h.mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ sendPromptViaStdinRaw: expected })
			);
			turn.finish('Tab Name');
			await turn.resultPromise;
		});

		it('uses stdin for prompt when SSH remote is configured', async () => {
			h.mockSshTarget(
				{ id: 'test-remote', host: 'test.example.com', port: 22 },
				{
					command: '/usr/bin/ssh',
					args: [
						'-o',
						'BatchMode=yes',
						'test.example.com',
						'claude --print --input-format stream-json',
					],
				}
			);
			h.mockAgentDetector.getAgent.mockResolvedValue({
				...BASE_CLAUDE_AGENT,
				capabilities: { supportsStreamJsonInput: true },
			});

			const turn = await h.startTurn({
				userMessage: 'Help me with SSH remote feature',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'test-remote-id' },
			});

			expect(h.mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ sendPromptViaStdin: true })
			);
			expect(buildSshCommand).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ useStdin: true })
			);

			turn.finish('SSH Remote Feature');
			expect(await turn.resultPromise).toBe('SSH Remote Feature');
		});

		it('embeds prompt in SSH wrapper args for non-stream-json agents (copilot)', async () => {
			h.mockSshTarget(
				{ id: 'test-remote', host: 'test.example.com', port: 22 },
				{
					command: '/usr/bin/ssh',
					args: ['-o', 'BatchMode=yes', 'test.example.com', "/bin/bash -c '...'"],
				}
			);
			h.mockAgentDetector.getAgent.mockResolvedValue({
				id: 'copilot-cli',
				name: 'Copilot-CLI',
				command: 'copilot',
				path: '/usr/local/bin/copilot',
				args: [],
				promptArgs: vi.fn((p: string) => ['-p', p]),
				capabilities: { supportsStreamJsonInput: false },
			});

			const turn = await h.startTurn({
				userMessage: 'Review this repo',
				agentType: 'copilot-cli',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'test-remote-id' },
			});

			const sshCall = vi.mocked(buildSshCommand).mock.calls[0][1];
			expect(sshCall.args).toContain('-p');
			const promptIdx = sshCall.args!.indexOf('-p');
			expect(sshCall.args![promptIdx + 1]).toContain('Review this repo');
			expect(sshCall.useStdin).toBe(false);
			expect(h.mockProcessManager.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					promptAlreadyInArgs: true,
					sendPromptViaStdin: false,
				})
			);

			turn.finish('Repo Review');
			await turn.resultPromise;
		});

		it('handles process manager not available', async () => {
			ipc.clear();
			registerTabNamingHandlers(h.makeDeps({ getProcessManager: () => null }));

			await expect(
				invokeHandler('tabNaming:generateTabName', {
					userMessage: 'Test',
					agentType: 'claude-code',
					cwd: '/test',
				})
			).rejects.toThrow('Process manager');
		});
	});

	describe('Claude token-source resolution', () => {
		const interactiveClaudeAgent: AgentConfig = {
			...BASE_CLAUDE_AGENT,
			capabilities: undefined,
			batchModeArgs: undefined,
			readOnlyArgs: undefined,
			interactiveCommand: 'maestro-p',
			interactiveModeArgs: ['--dangerously-skip-permissions'],
		};
		const TUI_REQUEST: Partial<TabNamingRequest> = {
			enableMaestroP: true,
			maestroPMode: 'interactive',
			maestroPPath: '/bundled/maestro-p.js',
		};

		it('wraps the spawn with maestro-p when the agent selected interactive (TUI) mode', async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue(interactiveClaudeAgent);
			const turn = await h.startTurn(TUI_REQUEST);

			const spawnCall = h.mockProcessManager.spawn.mock.calls[0][0];
			expect(spawnCall.command).toBe(process.execPath);
			expect(spawnCall.args[0]).toMatch(/maestro-p\.js$/);
			expect(spawnCall.customEnvVars?.MAESTRO_CLAUDE_BIN).toBe('/usr/local/bin/claude');

			turn.finish('Generated Tab Name', 0);
			await turn.resultPromise;
		});

		it.each([
			{
				label: 'accepts the parsed result text ProcessManager emits on the TUI path',
				output: 'Login Form',
			},
			{
				label: 'still accepts a stream-json name on the TUI path',
				output: `${JSON.stringify({ type: 'result', subtype: 'success', result: 'Login Form' })}\n`,
			},
		])('$label', async ({ output }) => {
			h.mockAgentDetector.getAgent.mockResolvedValue(interactiveClaudeAgent);
			await expect(h.runWithOutput(output, TUI_REQUEST, 0)).resolves.toBe('Login Form');
		});

		it('spawns plain claude when the agent is API-only (enableMaestroP false)', async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue(interactiveClaudeAgent);
			const turn = await h.startTurn({ enableMaestroP: false });

			const spawnCall = h.mockProcessManager.spawn.mock.calls[0][0];
			expect(spawnCall.command).toBe('/usr/local/bin/claude');
			expect(spawnCall.command).not.toBe(process.execPath);
			expect(spawnCall.args[0]).not.toMatch(/maestro-p\.js$/);
			expect(spawnCall.args).toContain('--print');

			turn.finish('Generated Tab Name', 0);
			await turn.resultPromise;
		});

		it('forwards global shell env + session env so naming inherits the same provider auth as the chat', async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue(interactiveClaudeAgent);
			h.setSettings({ shellEnvVars: { CLAUDE_CONFIG_DIR: '/home/u/.claude' } });
			const turn = await h.startTurn({
				enableMaestroP: false,
				sessionCustomEnvVars: { ANTHROPIC_API_KEY: 'sk-session' },
			});

			const spawnCall = h.mockProcessManager.spawn.mock.calls[0][0];
			expect(spawnCall.shellEnvVars).toMatchObject({ CLAUDE_CONFIG_DIR: '/home/u/.claude' });
			expect(spawnCall.customEnvVars).toMatchObject({ ANTHROPIC_API_KEY: 'sk-session' });

			turn.finish('Generated Tab Name', 0);
			await turn.resultPromise;
		});

		it('runs maestro-p on the remote host when an SSH agent selected interactive (TUI) mode', async () => {
			h.mockSshTarget(
				{ id: 'r1', host: 'h', port: 22 },
				{ command: 'ssh', args: ['remote', 'cmd'] }
			);
			h.mockAgentDetector.getAgent.mockResolvedValue({
				...interactiveClaudeAgent,
				capabilities: { supportsStreamJsonInput: true },
			});

			const turn = await h.startTurn({
				enableMaestroP: true,
				maestroPMode: 'interactive',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
			});

			const sshCall = vi.mocked(buildSshCommand).mock.calls[0][1];
			expect(sshCall.command).toBe('maestro-p');
			expect(sshCall.args![0]).toBe('--dangerously-skip-permissions');
			expect(sshCall.useStdin).toBe(true);

			turn.finish('Generated Tab Name', 0);
			await turn.resultPromise;
		});

		it('spawns plain claude over SSH when the agent is API-only (enableMaestroP false)', async () => {
			h.mockSshTarget(
				{ id: 'r1', host: 'h', port: 22 },
				{ command: 'ssh', args: ['remote', 'cmd'] }
			);
			h.mockAgentDetector.getAgent.mockResolvedValue({
				...interactiveClaudeAgent,
				capabilities: { supportsStreamJsonInput: true },
			});

			const turn = await h.startTurn({
				enableMaestroP: false,
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
			});

			const sshCall = vi.mocked(buildSshCommand).mock.calls[0][1];
			expect(sshCall.command).toBe('claude');
			expect(sshCall.args).not.toContain('--dangerously-skip-permissions');

			turn.finish('Generated Tab Name', 0);
			await turn.resultPromise;
		});
	});

	describe('effort refused by the provider', () => {
		const REFUSAL = {
			type: 'unknown',
			agentId: 'claude-code',
			recoverable: true,
			timestamp: 0,
			message:
				'{"type":"error","error":{"message":"Unsupported value: \'low\' is not supported with the \'gpt-6-astra\' model. Supported values are: \'medium\', \'high\'.","type":"invalid_request_error","param":"reasoning.effort","code":"unsupported_value"},"status":400}',
		};
		const SLACK_REQ = { userMessage: 'Fix the Slack formatting' };

		it('runs the naming turn once more with the effort left to the agent', async () => {
			const turn = await h.startTurn(SLACK_REQ);
			expect((applyAgentConfigOverrides as Mock).mock.calls[0][2]).toMatchObject({
				sessionCustomEffort: 'low',
			});

			turn.emitError(REFUSAL);
			turn.emitExit(1);

			await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(2));
			const retryOverrides = (applyAgentConfigOverrides as Mock).mock.calls[1][2];
			expect(retryOverrides.sessionCustomEffort).toBeUndefined();
			expect(retryOverrides.sessionCustomModel).toBe('haiku');

			turn.finish('Slack Formatting Fix', 0);
			expect(await turn.resultPromise).toBe('Slack Formatting Fix');
		});

		it('retries when the refusal is only in the raw stderr (Copilot Auto model)', async () => {
			const turn = await h.startTurn(SLACK_REQ);

			turn.emitError({
				type: 'agent_crashed',
				agentId: 'copilot-cli',
				recoverable: true,
				timestamp: 0,
				message: 'Agent exited with code 1',
				raw: {
					exitCode: 1,
					stderr:
						'Error: Model "auto" does not support reasoning effort configuration (requested: "low").',
				},
			});
			turn.emitExit(1);

			await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(2));
			expect((applyAgentConfigOverrides as Mock).mock.calls[1][2].sessionCustomEffort).toBe(
				undefined
			);

			turn.finish('Slack Formatting Fix', 0);
			expect(await turn.resultPromise).toBe('Slack Formatting Fix');
		});

		it('detaches the first attempt listeners before retrying', async () => {
			const turn = await h.startTurn(SLACK_REQ);
			const firstErrorListener = turn.callbacks['agent-error'];

			turn.emitError(REFUSAL);
			turn.emitExit(1);
			await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(2));

			expect(h.mockProcessManager.off).toHaveBeenCalledWith('agent-error', firstErrorListener);

			turn.finish('Slack Formatting Fix', 0);
			await turn.resultPromise;
		});

		it('gives up after one retry rather than looping', async () => {
			const turn = await h.startTurn(SLACK_REQ);
			turn.emitError(REFUSAL);
			turn.emitExit(1);
			await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(2));

			turn.emitError(REFUSAL);
			turn.emitExit(1);

			expect(await turn.resultPromise).toBeNull();
			expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(2);
		});

		it('does not retry an ordinary failure', async () => {
			const turn = await h.startTurn(SLACK_REQ);
			turn.emitError({ ...REFUSAL, message: 'Not logged in' });
			turn.emitExit(1);

			expect(await turn.resultPromise).toBeNull();
			expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(1);
		});

		it('ignores a refusal that belongs to another process', async () => {
			const turn = await h.startTurn(SLACK_REQ);
			turn.emitError(REFUSAL, 'some-other-session');
			turn.emitExit(1);

			expect(await turn.resultPromise).toBeNull();
			expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(1);
		});

		describe('Grok effort refusal keeps the first failure', () => {
			const GROK_REFUSAL = {
				type: 'unknown',
				agentId: 'grok',
				recoverable: true,
				timestamp: 0,
				message:
					"--effort/--reasoning-effort: unknown effort level 'low'; use one of: medium, high",
			};
			const grokAgent = { ...BASE_CLAUDE_AGENT, id: 'grok', name: 'Grok', command: 'grok' };

			function useGrokUtility(model: string | null = 'grok-utility') {
				h.setSettings({ utilityAgentId: 'grok', utilityModelId: model });
				h.mockAgentDetector.getAgent.mockImplementation(async (id: string) =>
					id === 'grok' ? grokAgent : null
				);
			}

			function grokWarnings(): unknown[][] {
				return (logger.warn as Mock).mock.calls.filter(
					([message]) => message === 'Tab naming effort rejected by Grok; keeping the failure'
				);
			}

			it("a Grok utility agent's effort refusal keeps the failure with one spawn", async () => {
				useGrokUtility();
				const turn = await h.startTurn(SLACK_REQ);

				// Grok's own ladder, not the requesting provider's `low`. With no
				// advertised menu it sends no cheap effort, so the refused value is
				// the agent's own and the failure stands.
				expect(
					(applyAgentConfigOverrides as Mock).mock.calls[0][2].sessionCustomEffort
				).toBeUndefined();
				expect((h.mockProcessManager.spawn.mock.calls[0][0] as ProcessConfig).toolType).toBe(
					'grok'
				);

				turn.emitError(GROK_REFUSAL);
				turn.emitExit(1);

				expect(await turn.resultPromise).toBeNull();
				expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(1);
				expect(applyAgentConfigOverrides).toHaveBeenCalledTimes(1);
				expect(h.mockAgentDetector.getAgent).toHaveBeenCalledExactlyOnceWith('grok');
				expect(grokWarnings()).toEqual([
					[
						'Tab naming effort rejected by Grok; keeping the failure',
						'[TabNaming]',
						{ sessionId: NAMING_SESSION },
					],
				]);
				expect(
					(logger.warn as Mock).mock.calls.some(([message]) =>
						String(message).includes('retrying at the agent default')
					)
				).toBe(false);
			});

			it('keeps an uppercase refusal with no selectable menu, read from the output alone', async () => {
				useGrokUtility();
				const result = await h.runWithOutput(
					"--effort/--reasoning-effort: unknown effort level 'LOW'; this model has no selectable effort levels",
					SLACK_REQ,
					1
				);

				expect(result).toBeNull();
				expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(1);
				expect(grokWarnings()).toHaveLength(1);
			});

			it('a distinct value on the refusal menu is a diagnostic, not a fallback to retry on', async () => {
				useGrokUtility();
				h.mockAgentConfigsStore.get.mockReturnValue({ grok: { effort: 'low' } });
				const turn = await h.startTurn(SLACK_REQ);

				turn.emitError({
					...GROK_REFUSAL,
					message:
						"--effort/--reasoning-effort: unknown effort level 'low'; use one of: minimal, max",
				});
				turn.emitExit(1);

				expect(await turn.resultPromise).toBeNull();
				expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(1);
				expect(applyAgentConfigOverrides).toHaveBeenCalledTimes(1);
				expect((applyAgentConfigOverrides as Mock).mock.calls[0][2].agentConfigValues).toEqual({
					effort: 'low',
				});
			});

			it('a Grok session agent (no utility agent) keeps its refusal with one spawn', async () => {
				h.mockAgentDetector.getAgent.mockResolvedValue(grokAgent);
				const turn = await h.startTurn({ ...SLACK_REQ, agentType: 'grok' });

				turn.emitError({
					...GROK_REFUSAL,
					message: "--effort/--reasoning-effort: unknown effort level 'HIGH'; use one of: low",
				});
				turn.emitExit(1);

				expect(await turn.resultPromise).toBeNull();
				expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(1);
				expect(h.mockAgentDetector.getAgent).toHaveBeenCalledExactlyOnceWith('grok');
			});

			it('the Grok rule keys on the agent that ran: a Grok session named by a Codex utility agent still retries once', async () => {
				h.setSettings({ utilityAgentId: 'codex', utilityModelId: null });
				h.mockAgentDetector.getAgent.mockResolvedValue({ ...BASE_CLAUDE_AGENT, id: 'codex' });
				const turn = await h.startTurn(SLACK_REQ);

				turn.emitError(GROK_REFUSAL);
				turn.emitExit(1);
				await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(2));
				expect((applyAgentConfigOverrides as Mock).mock.calls[1][2].sessionCustomEffort).toBe(
					undefined
				);
				expect((h.mockProcessManager.spawn.mock.calls[1][0] as ProcessConfig).toolType).toBe(
					'codex'
				);

				turn.emitError(GROK_REFUSAL);
				turn.emitExit(1);
				expect(await turn.resultPromise).toBeNull();
				expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(2);
				expect(grokWarnings()).toEqual([]);
			});

			it('a Grok refusal followed by a clean exit is not retried and reads the answer it gave', async () => {
				useGrokUtility();
				const turn = await h.startTurn(SLACK_REQ);

				turn.emitError(GROK_REFUSAL);
				turn.emitExit(0);

				expect(await turn.resultPromise).toBeNull();
				expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(1);
				expect(grokWarnings()).toHaveLength(1);
			});

			it('an ordinary Grok failure is not reported as an effort refusal', async () => {
				useGrokUtility();
				const turn = await h.startTurn(SLACK_REQ);

				turn.emitError({ ...GROK_REFUSAL, message: 'Not logged in' });
				turn.emitExit(1);

				expect(await turn.resultPromise).toBeNull();
				expect(h.mockProcessManager.spawn).toHaveBeenCalledTimes(1);
				expect(grokWarnings()).toEqual([]);
			});
		});
	});

	describe('model on a provider with no cheap tier', () => {
		const CODEX_AGENT = { ...BASE_CLAUDE_AGENT, id: 'codex', name: 'Codex', command: 'codex' };
		const namingModel = () =>
			(applyAgentConfigOverrides as Mock).mock.calls[0][2].sessionCustomModel as string | undefined;

		async function nameWith(request: Partial<TabNamingRequest>) {
			const turn = await h.startTurn(request);
			const model = namingModel();
			turn.finish('Login Form', 0);
			await turn.resultPromise;
			return model;
		}

		it('runs a Codex naming turn on the model its chat turns use', async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue(CODEX_AGENT);

			expect(await nameWith({ agentType: 'codex', sessionCustomModel: 'gpt-5.5-mini' })).toBe(
				'gpt-5.5-mini'
			);
		});

		it.each([undefined, '  '])(
			'leaves the model to the provider when the chat has none (%j)',
			async (sessionCustomModel) => {
				h.mockAgentDetector.getAgent.mockResolvedValue(CODEX_AGENT);

				expect(await nameWith({ agentType: 'codex', sessionCustomModel })).toBeUndefined();
			}
		);

		it('keeps the cheap model on a provider that has one', async () => {
			expect(await nameWith({ sessionCustomModel: 'opus' })).toBe('haiku');
		});

		it('never hands the chat model to a utility agent of another provider', async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue({ ...CODEX_AGENT, id: 'opencode' });
			h.setSettings({ utilityAgentId: 'opencode' });

			expect(await nameWith({ agentType: 'codex', sessionCustomModel: 'gpt-5.5-mini' })).toBe(
				undefined
			);
		});

		it("takes the chat's own arguments with the chat's model", async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue(CODEX_AGENT);

			const turn = await h.startTurn({
				agentType: 'codex',
				sessionCustomModel: 'gpt-5.5-mini',
				sessionCustomArgs: '-c foo=1',
			});
			expect((applyAgentConfigOverrides as Mock).mock.calls[0][2]).toMatchObject({
				sessionCustomModel: 'gpt-5.5-mini',
				sessionCustomArgs: '-c foo=1',
			});
			turn.finish('Login Form', 0);
			await turn.resultPromise;
		});

		it.each([
			['the cheap tier decides the model', { sessionCustomModel: 'opus' }],
			['the chat has no model', { agentType: 'codex', sessionCustomModel: undefined }],
		])("keeps the provider's arguments when %s", async (_label, request) => {
			if (request.agentType === 'codex')
				h.mockAgentDetector.getAgent.mockResolvedValue(CODEX_AGENT);

			const turn = await h.startTurn({ ...request, sessionCustomArgs: '-c foo=1' });
			expect((applyAgentConfigOverrides as Mock).mock.calls[0][2]).not.toHaveProperty(
				'sessionCustomArgs'
			);
			turn.finish('Login Form', 0);
			await turn.resultPromise;
		});

		it("names a Grok tab when the provider's arguments pick another model", async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue({
				...getAgentDefinition('grok')!,
				path: path.resolve('synthetic-bin/grok'),
				capabilities: getAgentCapabilities('grok'),
			});
			h.mockAgentConfigsStore.get.mockReturnValue({ grok: { customArgs: '-m grok-a' } });

			const turn = await h.startTurn({
				agentType: 'grok',
				sessionCustomModel: 'grok-b',
				sessionCustomArgs: '',
			});
			const args = h.mockProcessManager.spawn.mock.calls[0][0].args as string[];
			expect(args).toEqual(expect.arrayContaining(['-m', 'grok-b']));
			expect(args).not.toContain('grok-a');
			turn.finish('Login Form', 0);
			await turn.resultPromise;
		});

		describe('permission bypass in the forwarded arguments', () => {
			async function spawnedArgs(
				agentId: 'codex' | 'gemini-cli',
				request: Partial<TabNamingRequest>,
				providerArgs?: string
			): Promise<string[]> {
				// The real builders, so the read-only flags and the overrides are the ones a turn gets.
				const actual = await vi.importActual<
					typeof import('../../../../shared/maestro-lib/launch/agent-args')
				>('../../../../shared/maestro-lib/launch/agent-args');
				vi.mocked(buildAgentArgs).mockImplementationOnce(actual.buildAgentArgs);
				vi.mocked(applyAgentConfigOverrides).mockImplementationOnce(
					actual.applyAgentConfigOverrides
				);
				h.mockAgentDetector.getAgent.mockResolvedValue({
					...getAgentDefinition(agentId)!,
					path: path.resolve(`synthetic-bin/${agentId}`),
					capabilities: getAgentCapabilities(agentId),
				});
				if (providerArgs) {
					h.mockAgentConfigsStore.get.mockReturnValue({ [agentId]: { customArgs: providerArgs } });
				}
				const turn = await h.startTurn({ agentType: agentId, ...request });
				const args = h.mockProcessManager.spawn.mock.calls[0][0].args as string[];
				turn.finish('Login Form', 0);
				await turn.resultPromise;
				return args;
			}

			it("drops a bypass in the chat's arguments and keeps Codex sandboxed", async () => {
				const args = await spawnedArgs('codex', {
					sessionCustomModel: 'gpt-5.5-mini',
					sessionCustomArgs: '--dangerously-bypass-approvals-and-sandbox',
				});
				expect(args).toEqual(expect.arrayContaining(['--sandbox', 'read-only']));
				expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
			});

			it("drops a bypass in the provider's arguments too", async () => {
				const args = await spawnedArgs(
					'codex',
					{ sessionCustomModel: undefined },
					'--dangerously-bypass-approvals-and-sandbox'
				);
				expect(args).toEqual(expect.arrayContaining(['--sandbox', 'read-only']));
				expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
			});

			it("keeps an agent's own read-only flag that the bypass list also names", async () => {
				// Gemini CLI's read-only flag is `-y`; without it the turn waits for input.
				const args = await spawnedArgs('gemini-cli', {});
				expect(args).toContain('-y');
			});
		});

		it('leaves a chosen utility model in charge', async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue(CODEX_AGENT);
			h.setSettings({ utilityAgentId: 'codex', utilityModelId: 'gpt-4o-mini' });

			// Sent once, as the session model, so no later model flag can replace it.
			expect(await nameWith({ agentType: 'codex', sessionCustomModel: 'gpt-5.5-mini' })).toBe(
				'gpt-4o-mini'
			);
			expect((buildAgentArgs as Mock).mock.calls[0][1].modelId).toBeUndefined();
		});

		// Codex refuses `-m` given twice ("cannot be used multiple times"), so the
		// command line the real builders make from these inputs has one model flag.
		it('puts one model flag on the command line for a chosen utility model', async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue(CODEX_AGENT);
			h.setSettings({ utilityAgentId: 'codex', utilityModelId: 'gpt-4o-mini' });
			await nameWith({ agentType: 'claude-code' });

			const actual = await vi.importActual<
				typeof import('../../../../shared/maestro-lib/launch/agent-args')
			>('../../../../shared/maestro-lib/launch/agent-args');
			const codex = getAgentDefinition('codex')!;
			const built = actual.buildAgentArgs(codex, (buildAgentArgs as Mock).mock.calls[0][1]);
			const argv = actual.applyAgentConfigOverrides(
				codex,
				built,
				(applyAgentConfigOverrides as Mock).mock.calls[0][2]
			).args;

			expect(argv.filter((arg) => arg === '-m')).toHaveLength(1);
			expect(argv[argv.indexOf('-m') + 1]).toBe('gpt-4o-mini');
		});
	});

	describe('cheap tier with a utility agent of another provider', () => {
		async function nameWith(request: Partial<TabNamingRequest>) {
			const turn = await h.startTurn(request);
			const { sessionCustomModel, sessionCustomEffort } = (applyAgentConfigOverrides as Mock).mock
				.calls[0][2];
			turn.finish('Login Form', 0);
			await turn.resultPromise;
			return { model: sessionCustomModel, effort: sessionCustomEffort };
		}

		it('takes it from the utility agent that runs the turn', async () => {
			h.mockAgentDetector.getAgent.mockResolvedValue({
				...BASE_CLAUDE_AGENT,
				id: 'opencode',
				name: 'OpenCode',
				command: 'opencode',
			});
			h.setSettings({ utilityAgentId: 'opencode' });

			// Claude's `haiku` and `low` mean nothing to OpenCode, which has no cheap tier.
			expect(await nameWith({ agentType: 'claude-code' })).toEqual({
				model: undefined,
				effort: undefined,
			});
		});

		it('gives a Claude Code utility agent its own cheap model when the chat runs on Codex', async () => {
			h.setSettings({ utilityAgentId: 'claude-code' });

			expect(await nameWith({ agentType: 'codex', sessionCustomModel: 'gpt-5.5-mini' })).toEqual({
				model: 'haiku',
				effort: 'low',
			});
		});

		it.each([
			['another provider', 'codex'],
			['the same provider', 'claude-code'],
		])(
			'never replaces a utility model the user chose, for a chat on %s',
			async (_label, agentType) => {
				h.setSettings({ utilityAgentId: 'claude-code', utilityModelId: 'sonnet' });

				const { model } = await nameWith({ agentType, sessionCustomModel: 'gpt-5.5-mini' });
				expect(model).toBe('sonnet');
				expect((buildAgentArgs as Mock).mock.calls[0][1].modelId).toBeUndefined();
			}
		);
	});

	describe('Grok owned prompt-file naming', () => {
		const grok = {
			...getAgentDefinition('grok')!,
			path: path.resolve('synthetic-bin/grok'),
			capabilities: getAgentCapabilities('grok'),
		};
		const remote = {
			id: 'grok-remote',
			name: 'Synthetic Grok',
			host: 'grok.invalid',
			port: 22,
			enabled: true,
			username: 'test',
			privateKeyPath: '',
		};
		const cwd = path.resolve('synthetic-project');
		const privateMessage = 'private naming text 雪 $(do-not-run)';
		let controller: AbortController;
		let pending: Promise<string | null> | undefined;
		let releasePreparation: (() => void) | undefined;
		let deps: TabNamingDeps;

		beforeEach(async () => {
			controller = new AbortController();
			pending = undefined;
			releasePreparation = undefined;
			h.mockAgentDetector.getAgent.mockResolvedValue(grok);
			h.mockProcessManager.spawn.mockReturnValue({ success: true, pid: 4242 });
			vi.mocked(getSshRemoteConfig).mockReturnValue({ config: { ...remote }, source: 'session' });
			const actual = await vi.importActual<
				typeof import('../../../../main/utils/ssh-command-builder')
			>('../../../../main/utils/ssh-command-builder');
			vi.mocked(buildSshCommand).mockImplementation(actual.buildSshCommand);
			deps = h.makeDeps();
		});
		afterEach(async () => {
			controller.abort();
			releasePreparation?.();
			await pending;
			vi.mocked(buildSshCommand).mockReset();
		});

		it.each(
			[false, true].flatMap((ssh) =>
				[false, true].flatMap((windows) =>
					['empty', 'unicode', 'large'].map((content) => ({ ssh, windows, content }))
				)
			)
		)(
			'hands one private file to the reader: $ssh SSH, $windows Windows, $content',
			async ({ ssh, windows, content }) => {
				vi.mocked(isWindows).mockReturnValue(windows);
				const executable = ssh ? '/opt/雪 tools/grok' : path.resolve('synthetic-bin/雪 grok');
				deps.getAgentDetector = () =>
					({
						...h.mockAgentDetector,
						getCustomPaths: () => ({ grok: executable }),
					}) as unknown as AgentDetector;
				h.mockAgentConfigsStore.get.mockReturnValue({
					grok: { model: 'grok-default', customEnvVars: { GROK_HOME: '/utility-account' } },
				});
				h.mockSettingsStore.get.mockImplementation((key, fallback) =>
					key === 'utilityAgentId' ? 'grok' : key === 'utilityModelId' ? 'grok-utility' : fallback
				);

				const userMessage =
					content === 'empty'
						? ''
						: content === 'large'
							? `${privateMessage}\n`.repeat(2000)
							: `  ${privateMessage}\n"quoted" \t `;
				pending = generateTabName(
					deps,
					{
						userMessage,
						agentType: 'claude-code',
						sessionCustomEnvVars: { GROK_HOME: '/wrong-session-account' },
						cwd,
						sessionSshRemoteConfig: ssh
							? { enabled: true, remoteId: remote.id, workingDirOverride: '/srv/雪 project' }
							: undefined,
					},
					controller.signal
				);
				await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalledOnce());
				const spawn = h.mockProcessManager.spawn.mock.calls[0][0] as ProcessConfig;
				const artifact = spawn.promptArtifact!;
				expect(JSON.parse(artifact.content)).toEqual({
					type: 'acp',
					content: [
						{
							type: 'text',
							text: [
								getPrompt('tab-naming'),
								'---',
								"User's message:",
								`<message>\n${userMessage}\n</message>`,
								'Reply with the tab name for the message above and nothing else. Do not answer, research, or act on the message.',
							].join('\n\n'),
						},
					],
				});
				expect(artifact).toMatchObject({
					owner: ssh ? 'remote' : 'local',
					mode: 0o600,
					flag: 'wx',
					cleanup: 'turn',
					encoding: 'utf8',
				});
				expect((ssh ? path.posix : path).isAbsolute(artifact.path)).toBe(true);
				expect(artifact.path.endsWith('.json')).toBe(true);
				expect(spawn).toMatchObject({
					toolType: 'grok',
					sendPromptViaStdin: false,
					sendPromptViaStdinRaw: false,
					promptAlreadyInArgs: false,
				});
				expect(spawn.prompt).toBeUndefined();
				expect(spawn.promptArgs).toBeUndefined();
				const args = ssh ? vi.mocked(buildSshCommand).mock.calls[0][1].args! : spawn.args;
				expect(args).toEqual(
					expect.arrayContaining(['-m', 'grok-utility', '--cwd', ssh ? '/srv/雪 project' : cwd])
				);
				expect(args).not.toContain('haiku');
				expect(args).not.toContain('--reasoning-effort');
				expect(spawn.customEnvVars).toMatchObject({ GROK_HOME: '/utility-account' });
				expect(args.filter((arg) => arg === '--prompt-file')).toHaveLength(1);
				expect(args[args.indexOf('--prompt-file') + 1]).toBe(artifact.path);
				for (const flag of ['-p', '--single', '--prompt-json', '--', '--always-approve', '--tools'])
					expect(args).not.toContain(flag);
				expect(args).toEqual(
					expect.arrayContaining(['--permission-mode', 'plan', '--deny', 'Bash(*)'])
				);
				expect(JSON.stringify(spawn.args)).not.toContain(privateMessage);
				if (ssh) {
					expect(spawn).toMatchObject({
						command: 'synthetic-ssh',
						cwd: process.cwd(),
						sshRemoteId: remote.id,
						sshRemoteHost: remote.host,
					});
					expect(vi.mocked(buildSshCommand).mock.calls[0][1]).toMatchObject({
						command: executable,
						cwd: '/srv/雪 project',
					});
					expect(artifact.sshRemoteId).toBe(remote.id);
					expect(spawn.sshStdinScript).toContain(Buffer.from(artifact.content).toString('base64'));
					expect(spawn.sshRemoteCommand).toContain('[private prompt file]');
					expect(spawn.sshRemoteCommand).not.toContain(artifact.path);
				} else {
					expect(spawn).toMatchObject({ command: executable, cwd });
					expect(spawn.sshStdinScript).toBeUndefined();
				}
				h.mockProcessManager.on.mock.calls.find(([event]) => event === 'data')![1](
					spawn.sessionId,
					'Safe Title'
				);
				h.mockProcessManager.on.mock.calls.find(([event]) => event === 'exit')![1](
					spawn.sessionId,
					0
				);
				await expect(pending).resolves.toBe('Safe Title');
				expect(h.mockProcessManager.kill).toHaveBeenCalledWith(spawn.sessionId);
				for (const event of ['data', 'raw-stdout', 'exit', 'agent-error'])
					expect(h.mockProcessManager.off).toHaveBeenCalledWith(event, expect.any(Function));
				expect(
					JSON.stringify(Object.values(logger).map((log) => vi.mocked(log).mock.calls))
				).not.toContain(privateMessage);
			}
		);

		it.each(
			['detector-local', 'detector-ssh', 'ssh-preparation'].flatMap((stage) =>
				['session', 'empty', 'blank', 'provider', 'global', 'utility'].map((account) => ({
					stage,
					account,
				}))
			)
		)(
			'captures naming identity before $stage with $account account precedence',
			async ({ stage, account }) => {
				const ssh = stage !== 'detector-local';
				const utility = account === 'utility';
				const executable = ssh ? '/opt/selected tools/grok' : path.resolve('selected-bin/grok');
				const customPaths = { grok: executable };
				const provider = {
					model: 'selected-model',
					customEnvVars: account === 'global' ? {} : { GROK_HOME: '/selected-provider' },
				};
				const configs = { grok: provider };
				const settings = {
					utilityAgentId: utility ? 'grok' : null,
					utilityModelId: utility ? 'selected-utility-model' : null,
					shellEnvVars: { GROK_HOME: '/selected-global', SNAPSHOT_GLOBAL: 'selected' },
				};
				h.mockAgentConfigsStore.get.mockReturnValue(configs);
				h.mockSettingsStore.get.mockImplementation((key: keyof typeof settings, fallback) =>
					key in settings ? settings[key] : fallback
				);
				deps.getAgentDetector = () =>
					({
						...h.mockAgentDetector,
						getCustomPaths: () => customPaths,
					}) as unknown as AgentDetector;
				const selectedRemote = { ...remote, remoteEnv: { SNAPSHOT_REMOTE: 'selected' } };
				vi.mocked(getSshRemoteConfig).mockReturnValue({
					config: selectedRemote,
					source: 'session',
				});
				if (stage === 'ssh-preparation') {
					const actual = await vi.importActual<
						typeof import('../../../../main/utils/ssh-command-builder')
					>('../../../../main/utils/ssh-command-builder');
					vi.mocked(buildSshCommand).mockImplementationOnce(async (...args) => {
						await new Promise<void>((resolve) => {
							releasePreparation = resolve;
						});
						return actual.buildSshCommand(...args);
					});
				} else {
					h.mockAgentDetector.getAgent.mockImplementationOnce(
						() =>
							new Promise((resolve) => {
								releasePreparation = () => resolve(grok);
							})
					);
				}
				const request: TabNamingRequest = {
					userMessage: privateMessage,
					agentType: utility ? 'claude-code' : 'grok',
					cwd,
					sessionCustomEnvVars:
						account === 'empty'
							? {}
							: account === 'blank'
								? { GROK_HOME: '  ' }
								: account === 'session' || utility
									? { GROK_HOME: '/selected-session' }
									: undefined,
					sessionSshRemoteConfig: ssh
						? { enabled: true, remoteId: remote.id, workingDirOverride: '/srv/selected project' }
						: undefined,
				};
				pending = generateTabName(deps, request, controller.signal);
				await vi.waitFor(() => expect(releasePreparation).toBeDefined());
				expect(h.mockProcessManager.spawn).not.toHaveBeenCalled();

				if (request.sessionCustomEnvVars)
					request.sessionCustomEnvVars.GROK_HOME = '/edited-session';
				if (request.sessionSshRemoteConfig) {
					request.sessionSshRemoteConfig.remoteId = 'edited-host';
					request.sessionSshRemoteConfig.workingDirOverride = '/srv/edited';
				}
				Object.assign(request, {
					userMessage: 'replacement message',
					cwd: path.resolve('replacement-project'),
					agentType: utility ? 'codex' : 'grok',
					sessionCustomEnvVars: { GROK_HOME: '/replacement-account' },
					sessionSshRemoteConfig: { enabled: false, remoteId: null },
				});
				provider.model = 'edited-model';
				provider.customEnvVars.GROK_HOME = '/edited-provider';
				configs.grok = {
					model: 'replacement-model',
					customEnvVars: { GROK_HOME: '/replacement-provider' },
				};
				settings.utilityAgentId = 'codex';
				settings.utilityModelId = 'replacement-utility-model';
				settings.shellEnvVars.GROK_HOME = '/edited-global';
				settings.shellEnvVars.SNAPSHOT_GLOBAL = 'edited';
				customPaths.grok = '/replacement/grok';
				selectedRemote.id = 'replacement-host';
				selectedRemote.host = 'replacement.invalid';
				selectedRemote.remoteEnv.SNAPSHOT_REMOTE = 'edited';
				releasePreparation!();
				await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalledOnce());

				const spawn = h.mockProcessManager.spawn.mock.calls[0][0] as ProcessConfig;
				const wrapped = vi.mocked(buildSshCommand).mock.calls[0];
				const args = ssh ? wrapped[1].args! : spawn.args;
				expect(h.mockAgentDetector.getAgent).toHaveBeenCalledExactlyOnceWith('grok');
				expect(spawn.toolType).toBe('grok');
				expect(args).toEqual(
					expect.arrayContaining([
						'-m',
						utility ? 'selected-utility-model' : 'selected-model',
						'--cwd',
						ssh ? '/srv/selected project' : cwd,
					])
				);
				const selectedAccount =
					account === 'session'
						? '/selected-session'
						: account === 'empty' || account === 'global'
							? undefined
							: account === 'blank'
								? '  '
								: '/selected-provider';
				expect(spawn.customEnvVars?.GROK_HOME).toBe(selectedAccount);
				expect(spawn.shellEnvVars).toEqual({
					GROK_HOME: '/selected-global',
					SNAPSHOT_GLOBAL: 'selected',
				});
				expect(spawn.promptArtifact?.content).toContain(privateMessage);
				expect(spawn.promptArtifact?.content).not.toContain('replacement message');
				expect(spawn.prompt).toBeUndefined();
				if (ssh) {
					expect(getSshRemoteConfig).toHaveBeenCalledOnce();
					expect(buildSshCommand).toHaveBeenCalledOnce();
					expect(wrapped[0]).toMatchObject({
						id: remote.id,
						host: remote.host,
						remoteEnv: { SNAPSHOT_REMOTE: 'selected' },
					});
					expect(spawn.sshStdinScript).toContain("export SNAPSHOT_REMOTE='selected'");
					expect(wrapped[1]).toMatchObject({
						command: executable,
						cwd: '/srv/selected project',
						env: { GROK_HOME: selectedAccount ?? '/selected-global', SNAPSHOT_GLOBAL: 'selected' },
					});
					expect(spawn).toMatchObject({
						sshRemoteId: remote.id,
						sshRemoteHost: remote.host,
						promptArtifact: { owner: 'remote', sshRemoteId: remote.id },
					});
					expect(spawn.args.join(' ')).toContain(remote.host);
					expect(spawn.args.join(' ')).not.toContain('replacement.invalid');
				} else {
					expect(buildSshCommand).not.toHaveBeenCalled();
					expect(spawn).toMatchObject({
						command: executable,
						cwd,
						promptArtifact: { owner: 'local' },
					});
				}
				controller.abort();
				await expect(pending).resolves.toBeNull();
				const diagnostics = JSON.stringify([
					...Object.values(logger).map((log) => vi.mocked(log).mock.calls),
					vi.mocked(captureException).mock.calls.map(([error]) => String(error)),
					spawn.args,
					spawn.sshRemoteCommand,
				]);
				const prompt = JSON.parse(spawn.promptArtifact!.content).content[0].text as string;
				for (const privateBytes of [
					privateMessage,
					JSON.stringify(prompt).slice(1, -1),
					encodeURIComponent(prompt),
					Buffer.from(spawn.promptArtifact!.content).toString('base64'),
				])
					expect(diagnostics).not.toContain(privateBytes);
			}
		);

		it.each(['cancel', 'missing-script', 'reject'])(
			'starts no reader when remote preparation ends in %s',
			async (outcome) => {
				let prepared!: (value: Awaited<ReturnType<typeof buildSshCommand>>) => void;
				let reject!: (error: Error) => void;
				vi.mocked(buildSshCommand).mockImplementationOnce(
					() =>
						new Promise((resolve, fail) => {
							prepared = resolve;
							reject = fail;
							releasePreparation = () => resolve({ command: 'synthetic-ssh', args: [] });
						})
				);
				pending = generateTabName(
					deps,
					{
						userMessage: privateMessage,
						agentType: 'grok',
						cwd,
						sessionSshRemoteConfig: { enabled: true, remoteId: remote.id },
					},
					controller.signal
				);
				await vi.waitFor(() => expect(buildSshCommand).toHaveBeenCalledOnce());
				const encodedPrompt = Buffer.from(
					vi.mocked(buildSshCommand).mock.calls[0][1].promptArtifact!.content
				).toString('base64');
				if (outcome === 'cancel') controller.abort();
				if (outcome === 'reject') reject(new Error(`${privateMessage} ${encodedPrompt}`));
				else
					prepared({
						command: 'synthetic-ssh',
						args: [],
						...(outcome === 'cancel' ? { stdinScript: 'owned-script' } : {}),
					});
				await expect(pending).resolves.toBeNull();
				expect(h.mockProcessManager.spawn).not.toHaveBeenCalled();
				expect(h.mockProcessManager.on).not.toHaveBeenCalled();
				expect(
					JSON.stringify([vi.mocked(logger.error).mock.calls, vi.mocked(logger.warn).mock.calls])
				).not.toContain(privateMessage);
				expect(
					JSON.stringify(Object.values(logger).map((log) => vi.mocked(log).mock.calls))
				).not.toContain(encodedPrompt);
				for (const [error] of vi.mocked(captureException).mock.calls) {
					expect(String(error)).not.toContain(privateMessage);
					expect(String(error)).not.toContain(encodedPrompt);
				}
			}
		);

		it.each([
			'-p competing',
			'--single=competing',
			'--prompt-json={}',
			'--prompt-file=/unowned.json',
			'-- competing',
		])('refuses competing prompt sources before spawning: %s', async (customArgs) => {
			h.mockAgentConfigsStore.get.mockReturnValue({ grok: { customArgs } });
			pending = generateTabName(
				deps,
				{ userMessage: privateMessage, agentType: 'grok', cwd },
				controller.signal
			);
			await expect(pending).resolves.toBeNull();
			expect(h.mockProcessManager.spawn).not.toHaveBeenCalled();
		});

		it.each(['throw', 'refused', 'exit', 'stop'])(
			'releases reader ownership without prompt diagnostics on %s',
			async (outcome) => {
				if (outcome === 'throw')
					h.mockProcessManager.spawn.mockImplementationOnce(() => {
						throw new Error(privateMessage);
					});
				if (outcome === 'refused')
					h.mockProcessManager.spawn.mockReturnValueOnce({
						success: false,
						pid: -1,
						error: privateMessage,
					});
				pending = generateTabName(
					deps,
					{ userMessage: privateMessage, agentType: 'grok', cwd },
					controller.signal
				);
				await vi.waitFor(() => expect(h.mockProcessManager.spawn).toHaveBeenCalledOnce());
				const spawn = h.mockProcessManager.spawn.mock.calls[0][0] as ProcessConfig;
				if (outcome === 'stop') controller.abort();
				if (outcome === 'exit') {
					h.mockProcessManager.on.mock.calls.find(([event]) => event === 'data')![1](
						spawn.sessionId,
						privateMessage
					);
					h.mockProcessManager.on.mock.calls.find(([event]) => event === 'exit')![1](
						spawn.sessionId,
						1
					);
				}
				await expect(pending).resolves.toBeNull();
				expect(h.mockProcessManager.kill).toHaveBeenCalledWith(spawn.sessionId);
				expect(h.mockProcessManager.off).toHaveBeenCalledTimes(4);
				expect(
					JSON.stringify(
						[logger.info, logger.warn, logger.error, logger.debug].map(
							(fn) => vi.mocked(fn).mock.calls
						)
					)
				).not.toContain(privateMessage);
				for (const [error] of vi.mocked(captureException).mock.calls)
					expect(String(error)).not.toContain(privateMessage);
			}
		);
	});

	describe('spawn failures (MAESTRO-X4)', () => {
		async function spawnThrowing(error: unknown) {
			vi.mocked(captureException).mockClear();
			h.mockProcessManager.spawn.mockImplementation(() => {
				throw error;
			});
			const result = await invokeHandler('tabNaming:generateTabName', DEFAULT_REQUEST);
			return { result, captureException: vi.mocked(captureException) };
		}

		function errnoError(message: string, code: string): NodeJS.ErrnoException {
			const err = new Error(message) as NodeJS.ErrnoException;
			err.code = code;
			return err;
		}

		it('resolves to null instead of rejecting when spawn throws EFTYPE', async () => {
			const { result } = await spawnThrowing(errnoError('spawn EFTYPE', 'EFTYPE'));
			expect(result).toBeNull();
		});

		it('does not page Sentry for an unusable agent binary', async () => {
			for (const code of ['ENOENT', 'EFTYPE', 'EACCES', 'EPERM', 'ENOEXEC']) {
				const { result, captureException: capture } = await spawnThrowing(
					errnoError(`spawn ${code}`, code)
				);
				expect(result).toBeNull();
				expect(capture).not.toHaveBeenCalled();
			}
		});

		it('still reports an unexpected spawn error to Sentry', async () => {
			const { result, captureException: capture } = await spawnThrowing(
				new TypeError('spawnCommand is not a string')
			);
			expect(result).toBeNull();
			expect(capture).toHaveBeenCalledTimes(1);
		});

		it('removes its process listeners when the spawn fails', async () => {
			await spawnThrowing(errnoError('spawn EFTYPE', 'EFTYPE'));
			expect(h.mockProcessManager.off).toHaveBeenCalledWith('data', expect.any(Function));
			expect(h.mockProcessManager.off).toHaveBeenCalledWith('exit', expect.any(Function));
		});
	});
});

describe('tab naming diagnostic logging', () => {
	let h: ReturnType<typeof createHarness>;
	const DIAG_REQ = { userMessage: 'Test', cwd: '/test' };

	beforeEach(() => {
		vi.clearAllMocks();
		ipc.clear();
		h = createHarness(MINIMAL_CLAUDE_AGENT);
	});

	it('logs warn with output snippet when extraction fails on empty output', async () => {
		await h.runWithOutput(undefined, DIAG_REQ, 0);

		expect(logger.warn).toHaveBeenCalledWith(
			'Tab naming extraction failed',
			expect.any(String),
			expect.objectContaining({
				reason: 'empty_output',
				outputLength: 0,
			})
		);
	});

	it('logs warn with non-zero exit code and output snippet', async () => {
		const result = await h.runWithOutput('Error: authentication failed', DIAG_REQ, 1);

		expect(result).toBeNull();
		expect(logger.warn).toHaveBeenCalledWith(
			'Tab naming process exited with non-zero code',
			expect.any(String),
			expect.objectContaining({
				exitCode: 1,
				outputSnippet: expect.stringContaining('authentication failed'),
			})
		);
	});

	it('logs warn with filter reason when output exists but parsing fails', async () => {
		await h.runWithOutput(
			'This is a very long output that exceeds the maximum character limit for tab names',
			DIAG_REQ,
			0
		);

		expect(logger.warn).toHaveBeenCalledWith(
			'Tab naming extraction failed',
			expect.any(String),
			expect.objectContaining({
				reason: expect.stringContaining('no_valid_lines_after_filtering'),
				outputSnippet: expect.stringContaining('This is a very long output'),
			})
		);
	});

	it('logs warn with output snippet on timeout', async () => {
		vi.useFakeTimers();
		try {
			const emitter = h.captureListeners();
			const resultPromise = invokeHandler('tabNaming:generateTabName', {
				...DEFAULT_REQUEST,
				...DIAG_REQ,
			});

			await vi.advanceTimersByTimeAsync(0);
			expect(h.mockProcessManager.spawn).toHaveBeenCalled();

			emitter.emitData(
				'Thinking about what name to give this tab based on the conversation context provided'
			);
			await vi.advanceTimersByTimeAsync(121000);

			expect(await resultPromise).toBeNull();
			expect(logger.warn).toHaveBeenCalledWith(
				'Tab naming request timed out',
				expect.any(String),
				expect.objectContaining({
					outputLength: expect.any(Number),
					outputSnippet: expect.stringContaining('Thinking about what name'),
				})
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it('does not log extraction failure warn when extraction succeeds', async () => {
		expect(await h.runWithOutput('Clean Tab Name', DIAG_REQ, 0)).toBe('Clean Tab Name');

		const extractionFailCalls = (logger.warn as Mock).mock.calls.filter(
			(call: unknown[]) => call[0] === 'Tab naming extraction failed'
		);
		expect(extractionFailCalls).toHaveLength(0);
	});
});

describe('extractTabName utility', () => {
	describe('edge cases', () => {
		let h: ReturnType<typeof createHarness>;

		beforeEach(() => {
			vi.clearAllMocks();
			ipc.clear();
			h = createHarness(MINIMAL_CLAUDE_AGENT);
		});

		it.each([
			{
				label: 'returns null for whitespace-only output',
				output: '   \n\t  \n  ',
				expected: null,
			},
			{
				label: 'returns null for single character output',
				output: 'A',
				expected: null,
			},
			{
				label: 'handles multiple lines and uses the last meaningful one',
				output: 'Here is a suggested tab name.\nActual Tab Name',
				expected: 'Actual Tab Name',
			},
			{
				label: 'removes backticks from code-formatted output',
				output: '`Code Style Name`',
				expected: 'Code Style Name',
			},
			{
				label: 'removes trailing punctuation from output',
				output: 'Tab Name With Period.',
				expected: 'Tab Name With Period',
			},
			{
				label: 'removes markdown headers from output',
				output: '## Header Name',
				expected: 'Header Name',
			},
			{
				label: 'removes common preamble phrases',
				output: 'Tab name: Auth Bug Fix',
				expected: 'Auth Bug Fix',
			},
			{
				label: 'filters out lines with example keywords',
				output: 'Example: Dark Mode. Actual Tab Name',
				expected: 'Actual Tab Name',
			},
			{
				label: 'filters out lines longer than 40 characters',
				output: 'This Is A Very Long Tab Name That Exceeds The Maximum Length Limit',
				expected: null,
			},
		])('$label', async ({ output, expected }) => {
			expect(await h.runWithOutput(output, { userMessage: 'Test', cwd: '/test' })).toBe(expected);
		});
	});
});

describe('tab naming on an ACP Agent', () => {
	let h: ReturnType<typeof createHarness>;
	const COMMAND = path.join(path.sep, 'no-such-dir', 'agent');
	const TURN = { agentType: 'acp', sessionCustomPath: COMMAND, ownerAgentId: 'agent-1' };

	beforeEach(() => {
		vi.clearAllMocks();
		ipc.clear();
		vi.mocked(isWindows).mockReturnValue(false);
		h = createHarness();
		savedAgents.splice(0, Infinity, { id: 'agent-1', toolType: 'acp', acpPresetId: 'codex-acp' });
		// Never detected: the command belongs to each agent.
		h.mockAgentDetector.getAgent.mockResolvedValue({
			...getAgentDefinition('acp')!,
			capabilities: getAgentCapabilities('acp'),
			available: false,
		});
		h.mockProcessManager.spawn.mockReturnValue({ pid: 4242, success: true });
	});

	it('names the tab in a read-only session of its own', async () => {
		await expect(h.runWithOutput('Login Form', TURN, 0)).resolves.toBe('Login Form');
		const config = h.mockProcessManager.spawn.mock.calls[0][0] as ProcessConfig;
		expect(config).toMatchObject({
			sessionId: NAMING_SESSION,
			toolType: 'acp',
			command: COMMAND,
			args: [],
			harnessControlMode: 'native',
			acpPresetId: 'codex-acp',
			permissionMode: 'readonly',
			acpTurnAudience: 'maestro',
		});
		expect(config.prompt).toContain(DEFAULT_REQUEST.userMessage);
		expect(config.agentSessionId).toBeUndefined();
	});

	it.each([
		['the agent has no command', { sessionCustomPath: undefined }],
		[
			'the agent runs on an SSH remote',
			{ sessionSshRemoteConfig: { enabled: true, remoteId: 'test-remote' } },
		],
	])('keeps the tab name and starts nothing when %s', async (_label, overrides) => {
		await expect(
			invokeHandler('tabNaming:generateTabName', { ...DEFAULT_REQUEST, ...TURN, ...overrides })
		).resolves.toBeNull();
		expect(h.mockProcessManager.spawn).not.toHaveBeenCalled();
	});

	it('gives up at once when the process does not start', async () => {
		h.mockProcessManager.spawn.mockReturnValue({ pid: -1, success: false });
		const { resultPromise } = await h.startTurn(TURN);
		await expect(resultPromise).resolves.toBeNull();
	});
});
