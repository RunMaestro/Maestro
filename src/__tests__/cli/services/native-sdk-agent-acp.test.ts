import type { StopReason } from '@agentclientprotocol/sdk';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpawnAgentOptions } from '../../../cli/services/agent-spawner';
import { spawnNativeSdkAgent } from '../../../cli/services/native-sdk-agent';
import { initializeOutputParsers } from '../../../main/parsers';
import { embedSystemPromptInPrompt } from '../../../shared/embeddedSystemPrompt';
import { ACP_EXIT_GRACE_MS } from '../../../shared/maestro-lib/harness/acp/end-agent';
import type { TurnExit } from '../../../shared/maestro-lib/run/start-turn';
import { FakeAcpAgent } from '../../fixtures/fake-acp-agent';

const startTurnMock = vi.hoisted(() => vi.fn());
vi.mock('../../../shared/maestro-lib/run/start-turn', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/maestro-lib/run/start-turn')>()),
	startTurn: startTurnMock,
}));
const stopProcessMock = vi.hoisted(() => vi.fn());
vi.mock('../../../shared/maestro-lib/control/termination', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/maestro-lib/control/termination')>()),
	stopProcess: stopProcessMock,
}));
const reapMock = vi.hoisted(() => vi.fn());
vi.mock('../../../shared/maestro-lib/control/ssh-remote-signal', async (importOriginal) => ({
	...(await importOriginal<
		typeof import('../../../shared/maestro-lib/control/ssh-remote-signal')
	>()),
	reapRemoteAgent: reapMock,
}));
vi.mock('../../../shared/maestro-lib/launch/ssh-path', () => ({
	resolveSshPath: async () => 'ssh',
}));
vi.mock('../../../cli/services/storage', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/storage')>()),
	readSshRemotes: () => [
		{
			id: 'r1',
			name: 'Big Box',
			host: 'box.example',
			port: 22,
			username: 'me',
			privateKeyPath: '',
			enabled: true,
		},
	],
}));

function run(
	agent: FakeAcpAgent,
	command = 'gemini',
	presetId = 'gemini-cli',
	options: Partial<SpawnAgentOptions> = {},
	toolType: Parameters<typeof spawnNativeSdkAgent>[0] = 'acp'
) {
	const { promise: done, resolve } = Promise.withResolvers<TurnExit>();
	agent.on('close', (exitCode) => resolve({ exitCode, signal: null } as TurnExit));
	agent.on('error', (spawnError) => resolve({ exitCode: null, signal: null, spawnError } as never));
	startTurnMock.mockReturnValue({ child: agent, done });
	return spawnNativeSdkAgent(
		toolType,
		process.cwd(),
		'hello',
		undefined,
		{ harnessControlMode: 'native', acpPresetId: presetId, ...options },
		command
	);
}

// The CLI and the desktop describe a failure with the same function, so these cases only
// check that the CLI reports it, stops the process, and returns.
describe('a failed acp turn in the CLI', () => {
	beforeAll(() => initializeOutputParsers());
	beforeEach(() => vi.clearAllMocks());

	it('starts nothing for an agent with no command', async () => {
		const result = await run(new FakeAcpAgent(false), ' ');
		expect(result).toMatchObject({
			success: false,
			error: expect.stringContaining('has no command'),
		});
		expect(startTurnMock).not.toHaveBeenCalled();
	});

	it('names a command that is not there', async () => {
		const agent = FakeAcpAgent.notInstalled();
		const running = run(agent);
		await vi.waitFor(() => expect(startTurnMock).toHaveBeenCalled());
		agent.failToStart('gemini');

		await expect(running).resolves.toMatchObject({
			success: false,
			error: expect.stringContaining('could not find "gemini"'),
		});
	});

	it('gives the login hint and stops the process when the agent is signed out', async () => {
		const agent = new FakeAcpAgent(false);
		agent.sessionError = { code: -32000, message: 'Authentication required' };

		await expect(run(agent)).resolves.toMatchObject({
			success: false,
			error: expect.stringContaining('Run `gemini` in a terminal and sign in.'),
			// An Auto Run pauses on this instead of failing every task that is left.
			agentError: { type: 'auth_expired', agentId: 'acp' },
		});
		expect(stopProcessMock).toHaveBeenCalledWith(
			expect.objectContaining({ child: agent }),
			expect.anything()
		);
	});
});

describe('an acp turn that ends in the CLI', () => {
	beforeAll(() => initializeOutputParsers());
	beforeEach(() => vi.clearAllMocks());

	it('succeeds with the tokens and the cost of the turn', async () => {
		const agent = new FakeAcpAgent(false);
		agent.promptUpdates = [
			{
				sessionUpdate: 'usage_update',
				used: 90,
				size: 1000,
				cost: { amount: 0.1, currency: 'USD' },
			},
			{
				sessionUpdate: 'usage_update',
				used: 120,
				size: 1000,
				cost: { amount: 0.3, currency: 'USD' },
			},
		];
		agent.promptUsage = { totalTokens: 120, inputTokens: 100, outputTokens: 20 };

		const result = await run(agent);
		expect(result).toMatchObject({
			success: true,
			response: 'NATIVE_OK',
			usageStats: { inputTokens: 100, outputTokens: 20 },
		});
		expect(result.usageStats?.totalCostUsd).toBeCloseTo(0.3);
	});

	it('stops an agent that stays after its answer, and still succeeds', async () => {
		vi.useFakeTimers();
		try {
			const agent = new FakeAcpAgent(false);
			agent.staysAfterInput = true;
			// Nothing but the stop ends it, and a stopped process has an exit code of its own.
			stopProcessMock.mockImplementationOnce(() => agent.exit(143));
			const running = run(agent);
			await vi.waitFor(() => expect(agent.stdin.writableEnded).toBe(true), { interval: 5 });
			expect(stopProcessMock).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(ACP_EXIT_GRACE_MS);
			await expect(running).resolves.toMatchObject({ success: true, response: 'NATIVE_OK' });
			expect(stopProcessMock).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	// A script reads the result, so an answer that is not finished must not look finished.
	it.each<[StopReason, string]>([
		['max_tokens', 'the answer is incomplete'],
		['max_turn_requests', 'its work is incomplete'],
		['refusal', 'refused to continue'],
		['cancelled', 'cancelled this turn'],
	])('does not call a turn that ended with %s a success', async (stopReason, words) => {
		const agent = new FakeAcpAgent(false);
		agent.stopReason = stopReason;

		await expect(run(agent)).resolves.toMatchObject({
			success: false,
			error: expect.stringContaining(words),
		});
	});
});

describe('the permission mode of an acp turn in the CLI', () => {
	beforeAll(() => initializeOutputParsers());
	beforeEach(() => vi.clearAllMocks());

	it.each([
		['full', 'allow'],
		['standard', 'deny'],
	] as const)('answers at once in %s mode when nobody can', async (permissionMode, optionId) => {
		const agent = new FakeAcpAgent();
		await run(agent, undefined, undefined, { permissionMode });
		expect(agent.responseTo('permission-1')?.result).toEqual({
			outcome: { outcome: 'selected', optionId },
		});
	});

	it('asks the owner in Standard mode', async () => {
		const agent = new FakeAcpAgent();
		const onHarnessInteraction = vi.fn(async () => ({
			outcome: 'selected' as const,
			optionId: 'allow',
		}));
		await run(agent, undefined, undefined, { permissionMode: 'standard', onHarnessInteraction });
		expect(onHarnessInteraction).toHaveBeenCalledOnce();
		expect(agent.responseTo('permission-1')?.result).toEqual({
			outcome: { outcome: 'selected', optionId: 'allow' },
		});
	});

	it('cancels a request the owner still has when the turn is interrupted', async () => {
		const agent = new FakeAcpAgent();
		const stop = new AbortController();
		const onHarnessInteraction = vi.fn(() => new Promise<never>(() => {}));
		const running = run(agent, undefined, undefined, {
			permissionMode: 'standard',
			onHarnessInteraction,
			signal: stop.signal,
		});
		await vi.waitFor(() => expect(onHarnessInteraction).toHaveBeenCalled(), { interval: 5 });
		stop.abort();
		await running;
		expect(agent.responseTo('permission-1')?.result).toEqual({
			outcome: { outcome: 'cancelled' },
		});
	});

	it('sets the read-only mode before the prompt, or does not send it', async () => {
		const modes = {
			currentModeId: 'auto',
			availableModes: [{ id: 'auto' }, { id: 'read-only' }].map((mode) => ({
				...mode,
				name: mode.id,
			})),
		};
		const able = new FakeAcpAgent(false);
		able.sessionFields = { modes };
		await expect(
			run(able, 'codex-acp', 'codex-acp', { permissionMode: 'readonly' })
		).resolves.toMatchObject({ success: true });
		expect(able.sentCalls().map((call) => call.method)).toEqual([
			'initialize',
			'session/new',
			'session/set_mode',
			'session/prompt',
		]);

		const unable = new FakeAcpAgent(false);
		await expect(
			run(unable, 'codex-acp', 'codex-acp', { permissionMode: 'readonly' })
		).resolves.toMatchObject({
			success: false,
			error: expect.stringContaining('cannot run in Read-Only'),
		});
		expect(unable.sentCalls().map((call) => call.method)).not.toContain('session/prompt');
	});
});

describe('the model and effort of an acp turn in the CLI', () => {
	beforeAll(() => initializeOutputParsers());
	beforeEach(() => vi.clearAllMocks());
	const option = (id: string, category: string, values: string[]) => ({
		id,
		name: id,
		category,
		type: 'select',
		currentValue: values[0],
		options: values.map((value) => ({ value, name: value })),
	});
	const configOptions = [
		option('llm', 'model', ['fast', 'smart']),
		option('think', 'thought_level', ['low', 'high']),
	];

	it('sets both before the prompt', async () => {
		const agent = new FakeAcpAgent(false);
		agent.sessionFields = { configOptions };
		await expect(
			run(agent, undefined, undefined, { customModel: 'smart', customEffort: 'high' })
		).resolves.toMatchObject({ success: true });
		expect(agent.sentCalls().map(({ method, params }) => [method, params?.value])).toEqual([
			['initialize', undefined],
			['session/new', undefined],
			['session/set_config_option', 'smart'],
			['session/set_config_option', 'high'],
			['session/prompt', undefined],
		]);
	});

	it('goes on without an effort level that is not offered, and says so on stderr', async () => {
		const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const agent = new FakeAcpAgent(false);
			agent.sessionFields = { configOptions };
			await expect(
				run(agent, undefined, undefined, { customEffort: 'max' })
			).resolves.toMatchObject({ success: true });
			expect(stderr).toHaveBeenCalledWith(
				expect.stringMatching(/effort level "max".*choose another effort level for this agent/)
			);
		} finally {
			stderr.mockRestore();
		}
	});
});

describe('a provider driven over ACP in the CLI', () => {
	beforeAll(() => initializeOutputParsers());
	beforeEach(() => vi.clearAllMocks());
	const option = (id: string, category: string, values: string[]) => ({
		id,
		name: id,
		category,
		type: 'select',
		currentValue: values[0],
		options: values.map((value) => ({ value, name: value })),
	});
	const selected = (agent: FakeAcpAgent) =>
		agent
			.sentCalls()
			.filter(({ method }) => method === 'session/set_config_option')
			.map(({ params }) => [params?.configId, params?.value]);
	const launchArgs = () => startTurnMock.mock.calls.at(-1)?.[0].args;

	it('sets the Antigravity model and the final effort over the protocol', async () => {
		const agent = new FakeAcpAgent(false);
		agent.sessionFields = {
			configOptions: [
				option('model', 'model', ['gemini-4-carbon', 'gemini-4-neon']),
				option('thought_level', 'thought_level', ['low', 'medium', 'high']),
			],
		};
		const options = {
			customModel: 'gemini-4-neon',
			customEffort: 'medium',
			customArgs: '--effort high',
			agentConfigValues: {},
		};
		await expect(run(agent, 'agy', undefined, options, 'antigravity')).resolves.toMatchObject({
			success: true,
		});
		expect(selected(agent)).toEqual([
			['model', 'gemini-4-neon'],
			['thought_level', 'high'],
		]);
		expect(launchArgs()).not.toContain('--effort');
	});

	it('runs Antigravity without an effort it does not offer, and says so on stderr', async () => {
		const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const agent = new FakeAcpAgent(false);
			agent.sessionFields = {
				configOptions: [option('thought_level', 'thought_level', ['low', 'high'])],
			};
			const options = { agentConfigValues: { effort: 'turbo' } };
			await expect(run(agent, 'agy', undefined, options, 'antigravity')).resolves.toMatchObject({
				success: true,
			});
			expect(selected(agent)).toEqual([]);
			expect(stderr).toHaveBeenCalledWith(expect.stringContaining('effort level "turbo"'));
		} finally {
			stderr.mockRestore();
		}
	});

	it('turns the OpenCode --agent argument into the session mode', async () => {
		const agent = new FakeAcpAgent(false);
		agent.sessionFields = {
			configOptions: [
				option('model', 'model', ['a/one', 'a/two']),
				option('mode', 'mode', ['build', 'plan']),
			],
		};
		const options = { customModel: 'a/two', customArgs: '--agent plan', agentConfigValues: {} };
		await expect(run(agent, 'opencode', undefined, options, 'opencode')).resolves.toMatchObject({
			success: true,
		});
		expect(selected(agent)).toEqual([
			['mode', 'plan'],
			['model', 'a/two'],
		]);
		expect(launchArgs()).toEqual(['acp']);
	});
});

describe('the prompt of an acp turn in the CLI', () => {
	beforeAll(() => initializeOutputParsers());
	beforeEach(() => vi.clearAllMocks());
	const images = ['data:image/png;base64,aGk='];

	it('carries the system prompt and the images', async () => {
		const agent = new FakeAcpAgent(false);
		await expect(
			run(agent, undefined, undefined, { images, appendSystemPrompt: 'You run in Maestro.' })
		).resolves.toMatchObject({ success: true });

		expect(agent.sentCalls().at(-1)?.params?.prompt).toEqual([
			{ type: 'text', text: embedSystemPromptInPrompt('You run in Maestro.', 'hello') },
			{ type: 'image', data: 'aGk=', mimeType: 'image/png' },
		]);
	});

	it('opens the session with the directories and the plugin tools of the run', async () => {
		const agent = new FakeAcpAgent(false);
		agent.additionalDirectories = true;
		await expect(
			run(agent, undefined, undefined, {
				additionalDirectories: [{ path: process.cwd(), read: true, write: true }],
				pluginRunProofFile: '/proof',
				mcpCliScriptPath: '/cli.js',
			})
		).resolves.toMatchObject({ success: true });

		expect(agent.sentCalls().find((call) => call.method === 'session/new')?.params).toMatchObject({
			additionalDirectories: [process.cwd()],
			mcpServers: [
				{
					name: 'maestro',
					args: ['/cli.js', 'mcp', 'serve'],
					env: expect.arrayContaining([{ name: 'MAESTRO_PLUGIN_RUN_TOKEN_FILE', value: '/proof' }]),
				},
			],
		});
	});

	it('opens no session when a directory is granted for reading only', async () => {
		const agent = new FakeAcpAgent(false);
		agent.additionalDirectories = true;
		await expect(
			run(agent, undefined, undefined, {
				additionalDirectories: [{ path: process.cwd(), read: true, write: false }],
			})
		).resolves.toMatchObject({
			success: false,
			error: expect.stringContaining('read-only access'),
		});
		expect(agent.sentCalls().map((call) => call.method)).toEqual(['initialize']);
	});

	it('opens no session when the agent takes no images', async () => {
		const agent = new FakeAcpAgent(false);
		agent.imagePrompts = false;
		await expect(run(agent, undefined, undefined, { images })).resolves.toMatchObject({
			success: false,
			error: expect.stringContaining('cannot read images'),
		});
		expect(agent.sentCalls().map((call) => call.method)).toEqual(['initialize']);
	});
});

describe('an acp turn of the CLI on an SSH remote', () => {
	beforeAll(() => initializeOutputParsers());
	beforeEach(() => vi.clearAllMocks());

	const sshRemoteConfig = { enabled: true, remoteId: 'r1' };
	const remote = (agent: FakeAcpAgent, options: Partial<SpawnAgentOptions> = {}) =>
		run(agent, 'gemini', 'gemini-cli', { sshRemoteConfig, ...options });

	it('runs there, with no MCP server of this computer and no secret in its arguments', async () => {
		const said = vi.spyOn(console, 'error').mockImplementation(() => {});
		const agent = new FakeAcpAgent(false);
		agent.additionalDirectories = true;
		agent.remote = { home: '/home/me', cwd: '/home/me/project' };
		await expect(
			remote(agent, {
				customEnvVars: { TOKEN: 'hush' },
				additionalDirectories: [{ path: '~/only-there', read: true, write: true }],
				pluginRunProofFile: '/proof',
				mcpCliScriptPath: '/cli.js',
			})
		).resolves.toMatchObject({ success: true, response: 'NATIVE_OK' });

		const start = startTurnMock.mock.calls[0][0];
		expect(start.command).toBe('ssh');
		expect(start.args.at(-1)).toContain('gemini');
		expect(JSON.stringify(start)).not.toContain('hush');
		expect(agent.prelude).toContain("TOKEN='hush'");
		expect(agent.sentCalls().find((call) => call.method === 'session/new')?.params).toMatchObject({
			cwd: '/home/me/project',
			additionalDirectories: ['/home/me/only-there'],
			mcpServers: [],
		});
		expect(said).toHaveBeenCalledWith(expect.stringContaining('run on this computer ("maestro")'));
		said.mockRestore();
	});

	it('starts nothing when the remote is gone', async () => {
		await expect(
			remote(new FakeAcpAgent(false), { sshRemoteConfig: { enabled: true, remoteId: 'gone' } })
		).resolves.toMatchObject({ success: false, error: expect.stringContaining('"gone"') });
		expect(startTurnMock).not.toHaveBeenCalled();
	});

	it('says that the host cannot be reached', async () => {
		const agent = new FakeAcpAgent(false);
		agent.stdin.write = () => true;
		const running = remote(agent);
		await vi.waitFor(() => expect(startTurnMock).toHaveBeenCalled(), { interval: 5 });
		agent.exit(255);
		await expect(running).resolves.toMatchObject({
			success: false,
			error: expect.stringContaining('Unable to connect to "Big Box"'),
			agentError: { type: 'network_error', sshRemoteId: 'r1' },
		});
		expect(reapMock).not.toHaveBeenCalled();
	});
});
