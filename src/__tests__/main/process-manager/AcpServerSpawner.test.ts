import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import type { StopReason } from '@agentclientprotocol/sdk';
import { AcpServerSpawner } from '../../../main/process-manager/spawners/AcpServerSpawner';
import {
	ACP_IDLE_LIMIT_MS,
	ACP_IDLE_LIMIT_NO_REOPEN_MS,
	ACP_MAX_PROCESSES,
	warmAcpSessionManager,
} from '../../../main/process-manager/spawners/WarmAcpSessionManager';
import { DataBufferManager } from '../../../main/process-manager/handlers/DataBufferManager';
import type { ManagedProcess, ProcessConfig } from '../../../main/process-manager/types';
import {
	HARNESS_INTERACTION_REQUEST_CHANNEL,
	harnessInteractionBroker,
	initHarnessControl,
} from '../../../main/harness-control/integration';
import type { HarnessInteractionRequest } from '../../../shared/harness-control/types';
import { stopLiveAcpAgents } from '../../../main/process-manager/utils/liveAcpAgents';
import { ACP_INITIALIZE_TIMEOUT_MS } from '../../../shared/maestro-lib/harness/acp/client';
import { ACP_EXIT_GRACE_MS } from '../../../shared/maestro-lib/harness/acp/end-agent';
import { ompWorkbenchRuntime } from '../../../main/omp-workbench/OmpWorkbenchRuntime';
import { CALLER_RUN_PROOF_FILE_ENV_VAR } from '../../../shared/agentDelegation';
import { hasEmbeddedSystemPrompt } from '../../../shared/embeddedSystemPrompt';
import { FakeAcpAgent, type ClientMessage } from '../../fixtures/fake-acp-agent';

const mockSpawn = vi.fn();
vi.mock('child_process', async (importOriginal) =>
	(await import('../../helpers/mockChildProcess')).createPartialChildProcessMock(importOriginal, {
		spawn: (...args: unknown[]) => mockSpawn(...args),
	})
);
// A lost model waits this long for a list that is still growing.
vi.mock('../../../shared/maestro-lib/harness/acp/client', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/maestro-lib/harness/acp/client')>()),
	ACP_LATE_MODELS_MS: 100,
}));

const mockStopProcess = vi.fn(() => ({ stage: () => undefined, dispose: () => {} }));
vi.mock('../../../shared/maestro-lib/control/termination', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../shared/maestro-lib/control/termination')>();
	return { ...actual, stopProcess: (...args: unknown[]) => mockStopProcess(...(args as [])) };
});

function harness(agent: FakeAcpAgent) {
	mockSpawn.mockReturnValue(agent);
	const processes = new Map<string, ManagedProcess>();
	const emitter = new EventEmitter();
	const fallbackToCli = vi.fn(() => ({ pid: 999, success: true }));
	const spawner = new AcpServerSpawner(
		processes,
		emitter,
		new DataBufferManager(processes, emitter),
		fallbackToCli,
		{ clientVersion: 'test' }
	);
	const data: string[] = [];
	const errors: unknown[] = [];
	emitter.on('data', (_sessionId, line) => data.push(line));
	emitter.on('agent-error', (_sessionId, error) => errors.push(error));
	const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
	emitter.on('exit', (_sessionId, code) => resolveExit(code));
	const config = (overrides: Partial<ProcessConfig> = {}): ProcessConfig => ({
		sessionId: 'maestro-acp',
		toolType: 'qwen3-coder',
		cwd: '/tmp/project',
		command: 'qwen',
		args: [],
		nativeAcpArgs: ['--acp'],
		harnessControlMode: 'native',
		permissionMode: 'standard',
		prompt: 'Run tests',
		tabId: 'tab-a',
		...overrides,
	});
	return { spawner, config, processes, emitter, data, errors, exited, fallbackToCli };
}

function answerWindow(): HarnessInteractionRequest[] {
	const requests: HarnessInteractionRequest[] = [];
	initHarnessControl(
		{
			getMainWindow: () =>
				({
					isDestroyed: () => false,
					webContents: {
						isDestroyed: () => false,
						send: (channel: string, payload: unknown) => {
							if (channel !== HARNESS_INTERACTION_REQUEST_CHANNEL) return;
							const request = payload as HarnessInteractionRequest;
							requests.push(request);
							harnessInteractionBroker.resolve({
								requestId: request.requestId,
								outcome: 'selected',
								optionId: 'allow',
							});
						},
					},
				}) as never,
		},
		null
	);
	return requests;
}

describe('AcpServerSpawner', () => {
	beforeEach(() => {
		mockSpawn.mockReset();
		mockStopProcess.mockClear();
		harnessInteractionBroker.closeAll();
	});

	it('runs ACP v1 session updates and a permission round trip', async () => {
		const agent = new FakeAcpAgent();
		const h = harness(agent);
		const requests = answerWindow();
		const result = h.spawner.spawn(h.config());
		const managed = h.processes.get('maestro-acp');

		await expect(h.exited).resolves.toBe(0);
		expect(agent.responseTo('permission-1')?.result).toEqual({
			outcome: { outcome: 'selected', optionId: 'allow' },
		});
		expect(requests[0]).toMatchObject({ provider: 'qwen3-coder', toolCallId: 'call-1' });
		expect(h.data.join('')).toContain('NATIVE_OK');
		expect(managed?.harnessControl?.getCapabilities()).toMatchObject({
			protocol: 'acp',
			resume: true,
			imagePrompts: true,
		});
	});

	describe('steering', () => {
		/** An agent whose prompts stay open until the test answers them, as agy's do. */
		class OpenPromptAgent extends FakeAcpAgent {
			prompts: ClientMessage[] = [];
			onPrompt?: (index: number) => void;
			constructor() {
				super(false);
				const base = this as unknown as { handle: (msg: ClientMessage) => void };
				const inherited = base.handle.bind(this);
				base.handle = (msg) => {
					if (msg.method !== 'session/prompt') return inherited(msg);
					this.written.push(msg);
					this.prompts.push(msg);
					this.onPrompt?.(this.prompts.length - 1);
				};
			}
			answer(index: number): void {
				this.send({ id: this.prompts[index].id, result: { stopReason: 'end_turn' } });
			}
			say(text: string): void {
				this.send({
					method: 'session/update',
					params: {
						sessionId: 'acp-session',
						update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
					},
				});
			}
		}

		async function runningTurn(toolType: ProcessConfig['toolType']) {
			const agent = new OpenPromptAgent();
			const h = harness(agent);
			const exits: number[] = [];
			h.emitter.on('exit', (_sessionId, code: number) => exits.push(code));
			h.spawner.spawn(h.config({ toolType, permissionMode: 'full' }));
			const control = h.processes.get('maestro-acp')!.harnessControl!;
			await vi.waitFor(() => expect(agent.prompts).toHaveLength(1), { interval: 5 });
			return { agent, h, exits, control };
		}

		it('keeps the turn running until the steer is answered', async () => {
			const { agent, h, exits, control } = await runningTurn('antigravity');
			// agy closes the running prompt the moment the steer arrives.
			agent.onPrompt = () => agent.answer(0);

			await expect(control.steer({ id: 'steer-1', text: 'stop there' })).resolves.toEqual({
				type: 'steering',
				id: 'steer-1',
				verdict: 'absorbed',
			});
			expect(agent.prompts[1].params).toEqual({
				sessionId: 'acp-session',
				prompt: [{ type: 'text', text: 'stop there' }],
			});
			expect(exits).toEqual([]);

			agent.say('STEERED');
			agent.answer(1);
			await expect(h.exited).resolves.toBe(0);
			expect(h.data.join('')).toContain('STEERED');
			expect(exits).toEqual([0]);
		});

		it('leaves the turn on its own prompt when the agent rejects the steer', async () => {
			const { agent, h, control } = await runningTurn('antigravity');
			agent.onPrompt = (index) =>
				agent.send({ id: agent.prompts[index].id, error: { code: -32600, message: 'busy' } });

			await expect(control.steer({ id: 'steer-1', text: 'stop' })).resolves.toMatchObject({
				verdict: 'refused',
			});
			agent.answer(0);
			await expect(h.exited).resolves.toBe(0);
			expect(h.errors).toHaveLength(0);
		});

		it('keeps an answer that arrives together with the rejection of a steer', async () => {
			const { agent, h, control } = await runningTurn('antigravity');
			agent.onPrompt = (index) => {
				agent.send({ id: agent.prompts[index].id, error: { code: -32600, message: 'busy' } });
				agent.say('ORIGINAL');
				agent.answer(0);
			};

			await expect(control.steer({ id: 'steer-1', text: 'stop' })).resolves.toMatchObject({
				verdict: 'refused',
			});
			await expect(h.exited).resolves.toBe(0);
			expect(h.data.join('')).toContain('ORIGINAL');
			expect(h.errors).toHaveLength(0);
		});

		it('reports a steer that fails after the agent took it', async () => {
			const { agent, h, control } = await runningTurn('antigravity');
			agent.onPrompt = () => agent.answer(0);
			await expect(control.steer({ id: 'steer-1', text: 'stop' })).resolves.toMatchObject({
				verdict: 'absorbed',
			});

			// The message has left the queue, so ending cleanly here would lose it in silence.
			agent.send({ id: agent.prompts[1].id, error: { code: -32603, message: 'boom' } });
			await vi.waitFor(() => expect(h.errors).toHaveLength(1), { interval: 5 });
		});

		it('survives two steers sent together that the agent both rejects', async () => {
			const { agent, h, control } = await runningTurn('antigravity');
			agent.onPrompt = (index) =>
				agent.send({ id: agent.prompts[index].id, error: { code: -32600, message: 'busy' } });

			const verdicts = await Promise.all([
				control.steer({ id: 'steer-1', text: 'stop' }),
				control.steer({ id: 'steer-2', text: 'stop now' }),
			]);
			expect(verdicts.map((v) => [v.id, v.verdict])).toEqual([
				['steer-1', 'refused'],
				['steer-2', 'refused'],
			]);
			agent.answer(0);
			await expect(h.exited).resolves.toBe(0);
			expect(h.errors).toHaveLength(0);
		});

		it('sends nothing to a provider not known to steer over ACP', async () => {
			const { agent, h, control } = await runningTurn('qwen3-coder');

			await expect(control.steer({ id: 'steer-1', text: 'stop' })).resolves.toMatchObject({
				verdict: 'refused',
			});
			expect(control.getCapabilities().steering).toBe('none');
			expect(agent.prompts).toHaveLength(1);
			agent.answer(0);
			await h.exited;
		});

		it('refuses a steer once the turn has finished', async () => {
			const { agent, h, control } = await runningTurn('antigravity');
			agent.answer(0);
			await h.exited;

			await expect(control.steer({ id: 'steer-1', text: 'late' })).resolves.toMatchObject({
				verdict: 'refused',
				refusal: 'not-running',
			});
			expect(agent.prompts).toHaveLength(1);
		});
	});

	it('uses session/load for an advertised resume capability', async () => {
		const agent = new FakeAcpAgent(false);
		const h = harness(agent);
		answerWindow();
		h.spawner.spawn(h.config({ agentSessionId: 'acp-session' }));

		await expect(h.exited).resolves.toBe(0);
		expect(agent.written.some((msg) => msg.method === 'session/load')).toBe(true);
		expect(agent.written.some((msg) => msg.method === 'session/new')).toBe(false);
	});

	it.each([false, true])('sends the same turn when the process is warm: %s', async (warm) => {
		const agent = new FakeAcpAgent(false);
		const h = harness(agent);
		h.spawner.spawn(h.config({ ompWorkbenchWarmRpc: warm, tabId: 'tab-wire' }));

		await expect(h.exited).resolves.toBe(0);
		expect(agent.sentCalls()).toEqual([
			{
				method: 'initialize',
				params: {
					protocolVersion: 1,
					clientCapabilities: {
						fs: { readTextFile: false, writeTextFile: false },
						terminal: false,
					},
					clientInfo: { name: 'maestro', version: 'test' },
				},
			},
			{ method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } },
			{
				method: 'session/prompt',
				params: { sessionId: 'acp-session', prompt: [{ type: 'text', text: 'Run tests' }] },
			},
		]);
		await warmAcpSessionManager.closeTab('tab-wire');
	});

	it('closes the warm process when the agent picks another protocol version', async () => {
		const agent = new FakeAcpAgent(false);
		agent.protocolVersion = 2;
		const h = harness(agent);
		h.spawner.spawn(h.config({ ompWorkbenchWarmRpc: true, tabId: 'tab-version' }));

		await vi.waitFor(() => expect(h.errors).toHaveLength(1));
		expect(h.errors[0]).toMatchObject({
			message: expect.stringContaining('unsupported protocol version 2'),
		});
		expect(agent.sentCalls().map((call) => call.method)).toEqual(['initialize']);
		expect(
			warmAcpSessionManager.getLeaseBySessionOrTab('maestro-acp', 'tab-version')
		).toBeUndefined();
	});

	it('falls back instead of replacing a conversation when resume is unsupported', async () => {
		const agent = new FakeAcpAgent(true, false);
		const h = harness(agent);
		h.spawner.spawn(h.config({ agentSessionId: 'existing-session', permissionMode: 'full' }));
		await vi.waitFor(() => expect(h.fallbackToCli).toHaveBeenCalled());
		expect(agent.written.some((record) => record.method === 'session/new')).toBe(false);
	});

	it('falls back only before native setup succeeds', async () => {
		class FailingAgent extends FakeAcpAgent {
			override send(msg: ClientMessage): void {
				if (msg.id !== undefined && msg.method === undefined) {
					super.send({ id: msg.id, error: { code: -32603, message: 'boom' } });
					return;
				}
				super.send(msg);
			}
		}
		const agent = new FailingAgent(false);
		const h = harness(agent);
		const fallback = h.fallbackToCli;
		h.spawner.spawn(h.config({ permissionMode: 'full' }));

		await vi.waitFor(() => expect(fallback).toHaveBeenCalled());
	});

	it('does not submit a prompt when session setup completes after Stop', async () => {
		const agent = new FakeAcpAgent(false);
		agent.holdSession = true;
		const h = harness(agent);
		h.spawner.spawn(h.config({ permissionMode: 'full' }));
		const managed = h.processes.get('maestro-acp')!;
		await vi.waitFor(() =>
			expect(agent.written.some((message) => message.method === 'session/new')).toBe(true)
		);

		await managed.harnessControl!.interrupt();
		agent.releaseSession();

		await expect(h.exited).resolves.toBe(0);
		expect(agent.written.some((message) => message.method === 'session/prompt')).toBe(false);
		expect(h.fallbackToCli).not.toHaveBeenCalled();
	});

	it('does not restart a cancelled startup through the current transport', async () => {
		const agent = new FakeAcpAgent(false);
		const h = harness(agent);
		h.spawner.spawn(h.config({ permissionMode: 'full' }));
		const managed = h.processes.get('maestro-acp')!;
		await managed.harnessControl!.interrupt();
		agent.exit(1);

		await expect(h.exited).resolves.toBe(0);
		expect(h.fallbackToCli).not.toHaveBeenCalled();
	});

	it('does not fall back to prompt-less CLI for Standard setup failures', async () => {
		class FailingAgent extends FakeAcpAgent {
			override send(msg: ClientMessage): void {
				if (msg.id !== undefined && msg.method === undefined) {
					super.send({ id: msg.id, error: { code: -32603, message: 'boom' } });
					return;
				}
				super.send(msg);
			}
		}
		const agent = new FailingAgent(false);
		const h = harness(agent);
		h.spawner.spawn(h.config());

		await vi.waitFor(() => expect(h.errors).toHaveLength(1));
		expect(mockStopProcess).toHaveBeenCalled();
	});

	it('reuses an open warm ACP conversation across turns even when loadSession is unsupported', async () => {
		const agent = new FakeAcpAgent(false, false);
		const h = harness(agent);
		const exitCodes: number[] = [];
		h.emitter.on('exit', (_sessionId, code: number) => exitCodes.push(code));

		const warmConfig = (overrides: Partial<ProcessConfig> = {}) =>
			h.config({
				ompWorkbenchWarmRpc: true,
				tabId: 'warm-tab-no-load',
				...overrides,
			});

		// Turn 1 opens 'acp-session' in the warm lease
		h.spawner.spawn(warmConfig({ prompt: 'turn 1' }));
		await vi.waitFor(() => expect(exitCodes).toHaveLength(1));
		expect(exitCodes[0]).toBe(0);

		// Turn 2 resumes the same already-open conversation without requiring loadSession
		h.spawner.spawn(warmConfig({ prompt: 'turn 2', agentSessionId: 'acp-session' }));
		await vi.waitFor(() => expect(exitCodes).toHaveLength(2));
		expect(exitCodes[1]).toBe(0);
		expect(h.errors).toHaveLength(0);
		expect(h.fallbackToCli).not.toHaveBeenCalled();

		await warmAcpSessionManager.closeTab('warm-tab-no-load');
	});

	it('closes a newly acquired warm ACP child when stopped during initialize before lease assignment', async () => {
		const agent = new FakeAcpAgent(false, true);
		const origHandle = (agent as unknown as { handle: (msg: ClientMessage) => void }).handle.bind(
			agent
		);
		let releaseInit: (() => void) | undefined;
		(agent as unknown as { handle: (msg: ClientMessage) => void }).handle = (msg) => {
			if (msg.method === 'initialize') {
				releaseInit = () => origHandle(msg);
				return;
			}
			origHandle(msg);
		};

		const h = harness(agent);
		h.spawner.spawn(
			h.config({
				ompWorkbenchWarmRpc: true,
				tabId: 'warm-tab-kill-during-init',
			})
		);

		await vi.waitFor(() => expect(typeof releaseInit).toBe('function'));
		const proc = h.processes.get('maestro-acp');
		expect(proc).toBeDefined();
		await proc?.sdkController?.kill();

		// Now let initialize finish; the newly acquired lease must be closed instead of left busy.
		releaseInit!();
		await vi.waitFor(() =>
			expect(
				warmAcpSessionManager.getLeaseBySessionOrTab('maestro-acp', 'warm-tab-kill-during-init')
			).toBeUndefined()
		);
		expect(mockStopProcess).toHaveBeenCalled();
	});
});

// `acp` has no other transport, so every failure must end the turn, say why, and leave no process.
describe.each([
	['a process per turn', false],
	['a warm process', true],
])('a failed acp turn on %s', (_label, warm) => {
	beforeEach(() => {
		mockSpawn.mockReset();
		mockStopProcess.mockClear();
		harnessInteractionBroker.closeAll();
	});
	afterEach(async () => {
		vi.useRealTimers();
		await warmAcpSessionManager.closeAll();
	});

	function start(agent: FakeAcpAgent, overrides: Partial<ProcessConfig> = {}) {
		const h = harness(agent);
		h.spawner.spawn(
			h.config({
				toolType: 'acp',
				command: 'gemini',
				acpPresetId: 'gemini-cli',
				permissionMode: 'full',
				persistentNativeProcess: warm,
				tabId: 'tab-acp-failure',
				...overrides,
			})
		);
		return h;
	}

	async function expectFailure(
		h: ReturnType<typeof start>,
		error: { type: string; message: unknown }
	) {
		await expect(h.exited).resolves.toBe(1);
		expect(h.errors).toEqual([expect.objectContaining({ ...error, agentId: 'acp' })]);
		expect(h.fallbackToCli).not.toHaveBeenCalled();
		expect(h.processes.size).toBe(0);
	}

	function expectChildStopped(agent: FakeAcpAgent) {
		expect(mockStopProcess).toHaveBeenCalledWith(
			expect.objectContaining({ child: agent }),
			expect.anything()
		);
	}

	it.each(['full', 'standard'] as const)(
		'ends the turn on a setup error in %s permission mode',
		async (permissionMode) => {
			const agent = new FakeAcpAgent(false);
			agent.sessionError = { code: -32603, message: 'Internal error', data: 'boom' };
			const h = start(agent, { permissionMode });

			await expectFailure(h, {
				type: 'agent_crashed',
				message: expect.stringContaining('Internal error: boom'),
			});
			expectChildStopped(agent);
		}
	);

	it('names the missing command and how to install it', async () => {
		const agent = FakeAcpAgent.notInstalled();
		const h = start(agent);
		await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
		agent.failToStart('gemini');

		await expectFailure(h, {
			type: 'agent_not_installed',
			message:
				'Maestro could not find "gemini" on this machine. Run `npm install -g @google/gemini-cli`.',
		});
	});

	it('shows the text of a program that does not speak ACP', async () => {
		const agent = new FakeAcpAgent(false);
		agent.ignores = ['initialize'];
		const h = start(agent);
		await vi.waitFor(() => expect(agent.written).toHaveLength(1));
		agent.stdout.write('Welcome to the interactive prompt\n');
		agent.exit(0);

		await expectFailure(h, {
			type: 'agent_crashed',
			message: expect.stringMatching(
				/printed ordinary text instead of ACP messages: "Welcome to the interactive prompt".*`gemini --acp`/
			),
		});
	});

	it('refuses another protocol version', async () => {
		const agent = new FakeAcpAgent(false);
		agent.protocolVersion = 2;
		const h = start(agent);

		await expectFailure(h, {
			type: 'agent_crashed',
			message: expect.stringContaining('unsupported protocol version 2'),
		});
		expect(agent.sentCalls().map((call) => call.method)).toEqual(['initialize']);
		expectChildStopped(agent);
	});

	it('stops an agent that never answers the handshake', async () => {
		vi.useFakeTimers({
			toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
		});
		const agent = new FakeAcpAgent(false);
		agent.ignores = ['initialize'];
		const h = start(agent);
		await vi.waitFor(() => expect(agent.written).toHaveLength(1));
		await vi.advanceTimersByTimeAsync(ACP_INITIALIZE_TIMEOUT_MS);

		await expectFailure(h, {
			type: 'agent_crashed',
			message: expect.stringContaining('no answer to initialize within 60 seconds'),
		});
		expectChildStopped(agent);
	});

	it('reports a sign-in the agent needs, with its methods and the login hint', async () => {
		const agent = new FakeAcpAgent(false);
		agent.authMethods = [{ id: 'oauth', name: 'Log in with Google' }];
		agent.sessionError = { code: -32000, message: 'Authentication required' };
		const h = start(agent);

		await expectFailure(h, {
			type: 'auth_expired',
			message:
				'Gemini CLI is not signed in. Sign-in methods it offers: Log in with Google. Run `gemini` in a terminal and sign in. Then send the message again.',
		});
		expect(agent.sentCalls().map((call) => call.method)).not.toContain('authenticate');
		expectChildStopped(agent);
	});

	it('does not call an agent that quits during the turn a success', async () => {
		const agent = new FakeAcpAgent(false);
		agent.ignores = ['session/prompt'];
		const h = start(agent);
		await vi.waitFor(() =>
			expect(agent.sentCalls().map((call) => call.method)).toContain('session/prompt')
		);
		agent.exit(0);

		await expectFailure(h, {
			type: 'agent_crashed',
			message: expect.stringContaining('stopped before it finished the turn (exit code 0)'),
		});
	});

	it('starts nothing for an agent with no command', () => {
		const h = harness(new FakeAcpAgent(false));
		const result = h.spawner.spawn(
			h.config({ toolType: 'acp', command: ' ', persistentNativeProcess: warm })
		);

		expect(result.success).toBe(false);
		expect(h.errors).toEqual([
			expect.objectContaining({ message: expect.stringContaining('has no command') }),
		]);
		expect(mockSpawn).not.toHaveBeenCalled();
		expect(h.fallbackToCli).not.toHaveBeenCalled();
	});
});

describe('the process of an acp turn that answered', () => {
	beforeEach(() => {
		mockSpawn.mockReset();
		mockStopProcess.mockClear();
		vi.useFakeTimers();
	});
	afterEach(() => vi.useRealTimers());

	async function answered(agent: FakeAcpAgent) {
		const h = harness(agent);
		h.spawner.spawn(h.config({ toolType: 'acp', command: 'gemini', permissionMode: 'full' }));
		await vi.waitFor(() => expect(agent.stdin.writableEnded).toBe(true), { interval: 5 });
		await expect(h.exited).resolves.toBe(0);
	}

	it('ends by itself when its input ends', async () => {
		await answered(new FakeAcpAgent(false));
		await vi.advanceTimersByTimeAsync(ACP_EXIT_GRACE_MS);
		expect(mockStopProcess).not.toHaveBeenCalled();
	});

	it('is stopped when it stays', async () => {
		const agent = new FakeAcpAgent(false);
		agent.staysAfterInput = true;
		await answered(agent);
		expect(mockStopProcess).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(ACP_EXIT_GRACE_MS);
		expect(mockStopProcess).toHaveBeenCalledWith(
			expect.objectContaining({ child: agent }),
			expect.anything()
		);
	});

	it('is stopped at once when the app quits', async () => {
		const agent = new FakeAcpAgent(false);
		agent.staysAfterInput = true;
		await answered(agent);
		stopLiveAcpAgents();
		await vi.waitFor(() => expect(mockStopProcess).toHaveBeenCalled(), { interval: 5 });
	});
});

describe('the persistent process of an acp chat tab', () => {
	beforeEach(() => {
		mockSpawn.mockReset();
		mockStopProcess.mockClear();
		harnessInteractionBroker.closeAll();
	});
	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		await warmAcpSessionManager.closeAll();
	});

	/** A desktop whose `acp` agent runs these processes, in the order they start. */
	function desktop(...agents: FakeAcpAgent[]) {
		const h = harness(agents[0]);
		mockSpawn.mockReset();
		for (const agent of agents) mockSpawn.mockReturnValueOnce(agent);
		const exits: Array<[string, number]> = [];
		const notices: string[] = [];
		h.emitter.on('exit', (sessionId: string, code: number) => exits.push([sessionId, code]));
		h.emitter.on('stderr', (_sessionId, text: string) => notices.push(text));

		function start(tabId: string, overrides: Partial<ProcessConfig> = {}) {
			h.spawner.spawn(
				h.config({
					sessionId: `agent-1-ai-${tabId}`,
					tabId,
					toolType: 'acp',
					command: 'gemini',
					acpPresetId: 'gemini-cli',
					permissionMode: 'full',
					persistentNativeProcess: true,
					...overrides,
				})
			);
		}
		/** One whole turn. */
		async function turn(tabId: string, overrides: Partial<ProcessConfig> = {}) {
			const before = exits.length;
			start(tabId, overrides);
			await vi.waitFor(() => expect(exits).toHaveLength(before + 1), { interval: 5 });
			expect(exits[before][1]).toBe(0);
		}
		return { ...h, start, turn, notices, exits };
	}

	const methods = (agent: FakeAcpAgent) => agent.sentCalls().map((call) => call.method);
	const lastPrompt = (agent: FakeAcpAgent) =>
		JSON.stringify(
			agent
				.sentCalls()
				.filter((call) => call.method === 'session/prompt')
				.at(-1)?.params?.prompt
		);
	const isOpen = (tabId: string) =>
		warmAcpSessionManager.getLeaseBySessionOrTab(`agent-1-ai-${tabId}`, tabId) !== undefined;

	async function dieBetweenTurns(agent: FakeAcpAgent, tabId: string) {
		agent.exit(1);
		await vi.waitFor(() => expect(isOpen(tabId)).toBe(false), { interval: 5 });
	}

	it('runs every turn of a tab on one process and tells the Workbench nothing', async () => {
		const workbench = vi.spyOn(ompWorkbenchRuntime, 'emit');
		const agent = new FakeAcpAgent(false, false);
		const d = desktop(agent);

		await d.turn('tab-1', { customEnvVars: { [CALLER_RUN_PROOF_FILE_ENV_VAR]: '/proof/1' } });
		await d.turn('tab-1', {
			agentSessionId: 'acp-session',
			permissionMode: 'standard',
			customEnvVars: { [CALLER_RUN_PROOF_FILE_ENV_VAR]: '/proof/2' },
		});

		expect(mockSpawn).toHaveBeenCalledOnce();
		expect(methods(agent)).toEqual([
			'initialize',
			'session/new',
			'session/prompt',
			'session/prompt',
		]);
		expect(workbench).not.toHaveBeenCalled();
	});

	// Without a proof the host takes a `maestro-cli` call for a person's.
	it.each([
		['closes', async () => warmAcpSessionManager.closeTab('tab-1')],
		['dies', async (agent: FakeAcpAgent) => dieBetweenTurns(agent, 'tab-1')],
	])('proves its agent to the host until the process %s', async (_label, end) => {
		const agent = new FakeAcpAgent(false);
		const d = desktop(agent);
		const dispose = vi.fn();
		const issueProcessCallerProof = vi.fn(() => ({ runTokenFile: '/proof/process', dispose }));
		await d.turn('tab-1', { issueProcessCallerProof });
		await d.turn('tab-1', { issueProcessCallerProof, agentSessionId: 'acp-session' });

		expect(issueProcessCallerProof).toHaveBeenCalledOnce();
		expect(mockSpawn.mock.calls[0][2].env[CALLER_RUN_PROOF_FILE_ENV_VAR]).toBe('/proof/process');
		expect(dispose).not.toHaveBeenCalled();
		await end(agent);
		expect(dispose).toHaveBeenCalled();
	});

	it.each([
		['replaces it when the agent can reopen the conversation', true, 2],
		['keeps it when that would end the conversation', false, 1],
	])('asks again for a proof a process started without, and %s', async (_label, load, spawns) => {
		const agents = [new FakeAcpAgent(false, load), new FakeAcpAgent(false, load)];
		const d = desktop(...agents);
		const issued = vi.fn(() => ({ runTokenFile: '/proof/process', dispose: vi.fn() }));
		await d.turn('tab-1', { issueProcessCallerProof: () => undefined });
		await d.turn('tab-1', {
			issueProcessCallerProof: () => undefined,
			agentSessionId: 'acp-session',
		});
		expect(mockSpawn).toHaveBeenCalledOnce();
		await d.turn('tab-1', { issueProcessCallerProof: issued, agentSessionId: 'acp-session' });

		expect(mockSpawn).toHaveBeenCalledTimes(spawns);
		expect(issued).toHaveBeenCalledTimes(spawns - 1);
	});

	it('gives the next message a new process after a Stop while the session opened', async () => {
		const [first, second] = [new FakeAcpAgent(false), new FakeAcpAgent(false)];
		first.holdSession = true;
		const d = desktop(first, second);
		d.start('tab-1');
		const opening = d.processes.get('agent-1-ai-tab-1')!;
		await vi.waitFor(() => expect(methods(first)).toContain('session/new'), { interval: 5 });

		await opening.harnessControl!.interrupt();
		await vi.waitFor(() => expect(d.exits).toHaveLength(1), { interval: 5 });
		expect(isOpen('tab-1')).toBe(false);
		await d.turn('tab-1');

		expect(methods(first)).not.toContain('session/prompt');
		expect(methods(second)).toEqual(['initialize', 'session/new', 'session/prompt']);
	});

	it('starts another process when what it is launched with changes', async () => {
		const [first, second] = [new FakeAcpAgent(false), new FakeAcpAgent(false)];
		const d = desktop(first, second);
		await d.turn('tab-1', { customEnvVars: { API_BASE: 'a' } });
		await d.turn('tab-1', { customEnvVars: { API_BASE: 'b' }, agentSessionId: 'acp-session' });

		expect(isOpen('tab-1')).toBe(true);
		expect(methods(second)).toEqual(['initialize', 'session/load', 'session/prompt']);
		expect(mockStopProcess).toHaveBeenCalledWith(
			expect.objectContaining({ child: first }),
			expect.anything()
		);
	});

	it('does not carry the old conversation into a tab that has none', async () => {
		const [first, second] = [new FakeAcpAgent(false), new FakeAcpAgent(false)];
		const d = desktop(first, second);
		await d.turn('tab-1');
		await d.turn('tab-1');

		expect(methods(second)).toEqual(['initialize', 'session/new', 'session/prompt']);
	});

	it.each([
		['session/load', true, false],
		['session/resume', true, true],
	])('reopens the conversation with %s after the process dies', async (method, load, resume) => {
		const [first, second] = [new FakeAcpAgent(false, load), new FakeAcpAgent(false, load)];
		first.resumeSession = second.resumeSession = resume;
		const d = desktop(first, second);
		await d.turn('tab-1');
		await dieBetweenTurns(first, 'tab-1');
		await d.turn('tab-1', { agentSessionId: 'acp-session' });

		expect(second.sentCalls()).toContainEqual({
			method,
			params: { sessionId: 'acp-session', cwd: '/tmp/project', mcpServers: [] },
		});
		expect(methods(second)).not.toContain('session/new');
		expect(d.notices).toEqual([]);
		expect(d.errors).toEqual([]);
	});

	// The renderer reports a changed session id itself. Both notices at once would say it twice.
	it.each([
		['the same id', 'acp-session', 1],
		['another id', 'acp-session-2', 0],
	])(
		'starts over with the system prompt when nothing can reopen it: %s',
		async (_label, sessionId, noticeCount) => {
			const [first, second] = [new FakeAcpAgent(false, false), new FakeAcpAgent(false, false)];
			second.sessionId = sessionId;
			const d = desktop(first, second);
			const sessionIds: string[] = [];
			d.emitter.on('session-id', (_sessionId, id: string) => sessionIds.push(id));
			await d.turn('tab-1');
			await dieBetweenTurns(first, 'tab-1');
			await d.turn('tab-1', {
				agentSessionId: 'acp-session',
				prompt: 'Go on',
				appendSystemPrompt: 'You run in Maestro.',
			});

			expect(methods(second)).toEqual(['initialize', 'session/new', 'session/prompt']);
			const [block] = JSON.parse(lastPrompt(second)) as Array<{ text: string }>;
			expect(hasEmbeddedSystemPrompt(block.text)).toBe(true);
			expect(block.text).toContain('You run in Maestro.');
			expect(block.text).toContain('Go on');
			expect(d.notices).toHaveLength(noticeCount);
			if (noticeCount) expect(d.notices[0]).toContain('does not remember anything above');
			expect(sessionIds.at(-1)).toBe(sessionId);
			expect(d.errors).toEqual([]);
		}
	);

	const IMAGE = 'data:image/png;base64,aGk=';
	const IMAGE_BLOCK = { type: 'image', data: 'aGk=', mimeType: 'image/png' };

	it('sends images on a new and a resumed turn, and a file mention as the user typed it', async () => {
		const agent = new FakeAcpAgent(false);
		const d = desktop(agent);
		const text = 'Compare this with @src/app.ts';
		await d.turn('tab-1', { prompt: text, images: [IMAGE] });
		await d.turn('tab-1', { prompt: 'And this', images: [IMAGE], agentSessionId: 'acp-session' });

		const prompts = agent.sentCalls().filter((call) => call.method === 'session/prompt');
		expect(prompts.map((call) => call.params?.prompt)).toEqual([
			[{ type: 'text', text }, IMAGE_BLOCK],
			[{ type: 'text', text: 'And this' }, IMAGE_BLOCK],
		]);
	});

	// An announced session would make the next message a resume, which gets no system prompt.
	it.each([
		['the agent takes none', true, false, IMAGE, 'Gemini CLI cannot read images'],
		['the agent takes none (one-shot)', false, false, IMAGE, 'Gemini CLI cannot read images'],
		['one cannot be read', true, true, 'not-an-image', 'image could not be read'],
	])(
		'refuses images before it opens a session when %s',
		async (_label, persistentNativeProcess, imagePrompts, image, words) => {
			const agent = new FakeAcpAgent(false);
			agent.imagePrompts = imagePrompts;
			const d = desktop(agent);
			const sessionIds: string[] = [];
			d.emitter.on('session-id', (_sessionId, id: string) => sessionIds.push(id));
			d.start('tab-1', { images: [image], persistentNativeProcess });

			await expect(d.exited).resolves.not.toBe(0);
			expect(methods(agent)).toEqual(['initialize']);
			expect(d.errors).toEqual([
				expect.objectContaining({ message: expect.stringContaining(words) }),
			]);
			expect(sessionIds).toEqual([]);
			expect(d.fallbackToCli).not.toHaveBeenCalled();
		}
	);

	const DATA = { path: '/data', read: true, write: true };
	const roots = (agent: FakeAcpAgent) =>
		agent
			.sentCalls()
			.filter((call) => call.method === 'session/new' || call.method === 'session/load')
			.map((call) => [call.method, call.params?.additionalDirectories]);

	it('reopens the conversation when the additional directories change', async () => {
		const agents = [new FakeAcpAgent(false), new FakeAcpAgent(false)];
		for (const agent of agents) agent.additionalDirectories = true;
		const d = desktop(...agents);
		const more = [DATA, { ...DATA, path: '/more' }];
		await d.turn('tab-1', { sessionAdditionalDirectories: [DATA] });
		await d.turn('tab-1', {
			sessionAdditionalDirectories: more,
			agentSessionId: 'acp-session',
		});
		await d.turn('tab-1', {
			sessionAdditionalDirectories: more.toReversed(),
			agentSessionId: 'acp-session',
		});

		expect(agents.map(roots)).toEqual([
			[['session/new', ['/data']]],
			[['session/load', ['/data', '/more']]],
		]);
	});

	it('sends nothing when directories change and the agent cannot reopen', async () => {
		const agent = new FakeAcpAgent(false, false);
		agent.additionalDirectories = true;
		const d = desktop(agent);
		await d.turn('tab-1', { sessionAdditionalDirectories: [DATA] });
		d.start('tab-1', { agentSessionId: 'acp-session' });
		await vi.waitFor(() => expect(d.exits).toHaveLength(2), { interval: 5 });

		expect(d.errors).toEqual([
			expect.objectContaining({ message: expect.stringContaining('Open a new tab') }),
		]);
		expect(methods(agent).filter((method) => method === 'session/prompt')).toHaveLength(1);
		expect(isOpen('tab-1')).toBe(true);
	});

	it.each([
		['a read-only directory', true, { ...DATA, write: false }, 'read-only access in "/data"'],
		['any directory without the capability', false, DATA, "Additional Directories in this agent's"],
	])('refuses %s before it opens a session', async (_label, supported, directory, words) => {
		for (const persistentNativeProcess of [true, false]) {
			const agent = new FakeAcpAgent(false);
			agent.additionalDirectories = supported;
			const d = desktop(agent);
			d.start('tab-1', { persistentNativeProcess, sessionAdditionalDirectories: [directory] });
			await expect(d.exited).resolves.not.toBe(0);
			expect(methods(agent)).toEqual(['initialize']);
			expect(d.errors).toEqual([
				expect.objectContaining({ message: expect.stringContaining(words) }),
			]);
		}
	});

	it.each([
		['one persistent process', true],
		['a one-shot process', false],
	])('gives MCP servers to %s until it ends', async (_label, persistentNativeProcess) => {
		const agent = new FakeAcpAgent(false);
		const d = desktop(agent);
		const dispose = vi.fn();
		const env = [{ name: 'SECRET', value: 'token-value' }];
		const servers = [{ name: 'maestro', command: '/bin/node', args: [], env }];
		const openAcpMcpServers = vi.fn(async () => ({ servers, dispose }));
		await d.turn('tab-1', { openAcpMcpServers, persistentNativeProcess });

		const opening = agent.sentCalls().find((call) => call.method === 'session/new');
		expect(opening?.params?.mcpServers).toEqual(servers);
		if (persistentNativeProcess) {
			await d.turn('tab-1', { openAcpMcpServers, agentSessionId: 'acp-session' });
			expect(openAcpMcpServers).toHaveBeenCalledOnce();
			expect(dispose).not.toHaveBeenCalled();
			await warmAcpSessionManager.closeTab('tab-1');
		} else {
			agent.exit(0);
		}
		await vi.waitFor(() => expect(dispose).toHaveBeenCalled(), { interval: 5 });
	});

	it.each([[true], [false]])(
		'says once that the agent refused the servers, and repeats no secret (persistent: %s)',
		async (persistentNativeProcess) => {
			const agent = new FakeAcpAgent(false);
			agent.refusesMcpServers = true;
			const d = desktop(agent);
			const env = [{ name: 'SECRET', value: 'token-value' }];
			await d.turn('tab-1', {
				persistentNativeProcess,
				openAcpMcpServers: async () => ({
					servers: [{ name: 'maestro', command: '/bin/node', args: [], env }],
					dispose: () => {},
				}),
			});

			expect(d.notices.join('').match(/refused the MCP servers/g)).toHaveLength(1);
			expect(d.notices.join('')).toContain('"maestro"');
			expect(JSON.stringify([d.notices, d.data, d.errors])).not.toContain('token-value');
		}
	);

	it('keeps the conversation of a turn whose images it refused', async () => {
		const agent = new FakeAcpAgent(false, false);
		agent.imagePrompts = false;
		const d = desktop(agent);
		await d.turn('tab-1');
		d.start('tab-1', { images: [IMAGE], agentSessionId: 'acp-session' });
		await vi.waitFor(() => expect(d.exits).toHaveLength(2), { interval: 5 });
		expect(d.errors).toHaveLength(1);
		expect(isOpen('tab-1')).toBe(true);
		await d.turn('tab-1', { agentSessionId: 'acp-session' });

		expect(mockSpawn).toHaveBeenCalledOnce();
		expect(methods(agent).filter((method) => method === 'session/prompt')).toHaveLength(2);
	});

	it.each([
		['can reopen', true, ACP_IDLE_LIMIT_MS],
		['cannot reopen', false, ACP_IDLE_LIMIT_NO_REOPEN_MS],
	])('closes an idle process whose agent %s the conversation', async (_label, load, limit) => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const agent = new FakeAcpAgent(false, load);
		const d = desktop(agent);
		await d.turn('tab-1');
		await vi.advanceTimersByTimeAsync(limit - 60_000);
		expect(isOpen('tab-1')).toBe(true);

		// A turn starts the wait again.
		await d.turn('tab-1', { agentSessionId: 'acp-session' });
		await vi.advanceTimersByTimeAsync(limit - 60_000);
		expect(isOpen('tab-1')).toBe(true);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(isOpen('tab-1')).toBe(false);
		expect(mockStopProcess).toHaveBeenCalledWith(
			expect.objectContaining({ child: agent }),
			expect.anything()
		);
	});

	it('never closes a running turn for being old', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const agent = new FakeAcpAgent(false);
		const d = desktop(agent);
		await d.turn('tab-1');
		agent.ignores = ['session/prompt'];
		d.start('tab-1', { agentSessionId: 'acp-session' });
		await vi.advanceTimersByTimeAsync(ACP_IDLE_LIMIT_MS * 2);

		expect(isOpen('tab-1')).toBe(true);
	});

	it('makes room by closing first what it can reopen, and never a running turn', async () => {
		const agents = Array.from(
			{ length: ACP_MAX_PROCESSES + 1 },
			(_value, index) => new FakeAcpAgent(false, index !== 1)
		);
		agents[0].ignores = ['session/prompt'];
		const d = desktop(...agents);
		d.start('tab-0');
		await vi.waitFor(() => expect(methods(agents[0])).toContain('session/prompt'), {
			interval: 5,
		});
		for (let index = 1; index <= ACP_MAX_PROCESSES; index++) await d.turn(`tab-${index}`);

		// tab-0 is busy and tab-1 cannot be reopened, so the oldest of the rest went.
		const open = agents.map((_agent, index) => isOpen(`tab-${index}`));
		expect(open.filter(Boolean)).toHaveLength(ACP_MAX_PROCESSES);
		expect(open.indexOf(false)).toBe(2);
	});

	it('closes only the idle processes of the agent whose settings changed', async () => {
		const [idle, busy, other] = [1, 2, 3].map(() => new FakeAcpAgent(false));
		busy.ignores = ['session/prompt'];
		const d = desktop(idle, busy, other);
		await d.turn('tab-idle');
		d.start('tab-busy');
		await vi.waitFor(() => expect(methods(busy)).toContain('session/prompt'), { interval: 5 });
		await d.turn('tab-other', { sessionId: 'agent-2-ai-tab-other' });

		await warmAcpSessionManager.closeIdleOfAgent('agent-1');
		expect(['tab-idle', 'tab-busy', 'tab-other'].map(isOpen)).toEqual([false, true, true]);

		await warmAcpSessionManager.closeAgent('agent-1');
		expect(['tab-busy', 'tab-other'].map(isOpen)).toEqual([false, true]);
	});

	it('keeps the acp processes and the Workbench processes apart', async () => {
		const agents = [1, 2].map(() => new FakeAcpAgent(false));
		const d = desktop(...agents);
		await d.turn('tab-acp');
		await d.turn('tab-qwen', {
			toolType: 'qwen3-coder',
			persistentNativeProcess: undefined,
			ompWorkbenchWarmRpc: true,
		});

		await warmAcpSessionManager.closeWorkbenchSessions();
		expect(['tab-acp', 'tab-qwen'].map(isOpen)).toEqual([true, false]);
		await warmAcpSessionManager.closePool();
		expect(isOpen('tab-acp')).toBe(false);
	});

	it('shows only the new turn after a reopened session sent its old messages again', async () => {
		const old = new FakeAcpAgent(false);
		const agent = new FakeAcpAgent(false);
		agent.openingUpdates = [
			{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'OLD_QUESTION' } },
			{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_ANSWER' } },
			{ sessionUpdate: 'tool_call', toolCallId: 'old', title: 'OLD_TOOL', status: 'completed' },
			{
				sessionUpdate: 'available_commands_update',
				availableCommands: [{ name: 'review', description: 'Review' }],
			},
			{ sessionUpdate: 'usage_update', used: 50, size: 100, cost: { amount: 2, currency: 'USD' } },
			{ sessionUpdate: 'session_info_update', title: 'Old work' },
		];
		const d = desktop(old, agent);
		const tools = vi.fn();
		const commands = vi.fn();
		const usage = vi.fn();
		d.emitter.on('tool-execution', tools);
		d.emitter.on('slash-commands', commands);
		d.emitter.on('usage', usage);

		await d.turn('tab-1');
		await dieBetweenTurns(old, 'tab-1');
		d.data.length = 0;
		await d.turn('tab-1', { agentSessionId: 'acp-session' });

		expect(methods(agent)).toContain('session/load');
		expect(d.data.join('')).toContain('NATIVE_OK');
		expect(d.data.join('')).not.toContain('OLD_');
		expect(tools).not.toHaveBeenCalled();
		// Its state is news, though: nobody told it yet. What it cost before is not.
		expect(commands).toHaveBeenCalledWith('agent-1-ai-tab-1', [
			{ name: '/review', description: 'Review' },
		]);
		expect(usage).toHaveBeenCalledOnce();
		expect(usage.mock.calls[0][1]).toMatchObject({
			totalCostUsd: 0,
			contextWindow: 100,
			absoluteUsage: { inputTokens: 50 },
		});
		expect(
			warmAcpSessionManager.getLeaseBySessionOrTab('agent-1-ai-tab-1', 'tab-1')?.liveState
		).toMatchObject({ sessionTitle: 'Old work' });
	});

	it('shows a running tool call again when it changes', async () => {
		const agent = new FakeAcpAgent(false);
		const call = { toolCallId: 'edit-1', kind: 'edit' } as const;
		agent.promptUpdates = [
			{ sessionUpdate: 'tool_call', title: 'Edit', status: 'pending', ...call },
			{ sessionUpdate: 'tool_call_update', status: 'in_progress', ...call },
			{ sessionUpdate: 'tool_call_update', locations: [{ path: '/a.ts' }], ...call },
			{ sessionUpdate: 'tool_call_update', status: 'completed', ...call },
		];
		const d = desktop(agent);
		const tools = vi.fn();
		d.emitter.on('tool-execution', tools);
		await d.turn('tab-1');

		expect(tools.mock.calls.map(([, event]) => event.state)).toMatchObject([
			{ status: 'running', input: {} },
			{ status: 'running', input: { path: '/a.ts' } },
			{ status: 'completed', input: { path: '/a.ts' } },
		]);
	});

	it('counts the cost and the tokens of two turns once each', async () => {
		const agent = new FakeAcpAgent(false);
		agent.promptUsage = { totalTokens: 12, inputTokens: 10, outputTokens: 2 };
		const total = (amount: number) => {
			agent.promptUpdates = [
				{ sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount, currency: 'USD' } },
			];
		};
		const d = desktop(agent);
		const sums = { cost: 0, input: 0 };
		d.emitter.on('usage', (_sessionId, usage) => {
			sums.cost += usage.totalCostUsd;
			sums.input += usage.inputTokens;
		});
		total(0.5);
		await d.turn('tab-1');
		total(0.75);
		await d.turn('tab-1', { agentSessionId: 'acp-session' });

		expect(sums.cost).toBeCloseTo(0.75);
		expect(sums.input).toBe(20);
	});

	it.each<StopReason>(['max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])(
		'keeps the answer and says why when the agent ends with %s',
		async (stopReason) => {
			const agent = new FakeAcpAgent(false);
			agent.stopReason = stopReason;
			const d = desktop(agent);
			await d.turn('tab-1');

			expect(d.data.join('')).toContain('NATIVE_OK');
			expect(d.notices).toEqual([expect.stringMatching(/^Gemini CLI /)]);
			expect(d.errors).toEqual([]);
		}
	);

	it('reports what the session shows, at its start and when there is more', async () => {
		const agent = new FakeAcpAgent(false);
		agent.sessionFields = {
			modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }] },
		};
		agent.promptUpdates = [{ sessionUpdate: 'usage_update', used: 1, size: 100 }];
		const onAcpSession = vi.fn();
		await desktop(agent).turn('tab-1', { onAcpSession });
		const opened = { modes: [{ id: 'ask', name: 'Ask' }], models: [], efforts: [] };

		expect(onAcpSession.mock.calls).toEqual([
			[expect.objectContaining({ protocolVersion: 1 }), { ...opened }],
			[expect.objectContaining({ protocolVersion: 1 }), { ...opened, usage: true }],
		]);
		await warmAcpSessionManager.closeTab('tab-1');
	});
});

const select = (id: string, category: string, values: string[]) => ({
	id,
	name: id,
	category,
	type: 'select',
	currentValue: values[0],
	options: values.map((value) => ({ value, name: value })),
});

describe.each([
	['a process per turn', false],
	['a warm process', true],
])('the model and effort of an acp turn on %s', (_label, warm) => {
	beforeEach(() => {
		mockSpawn.mockReset();
		harnessInteractionBroker.closeAll();
	});
	afterEach(async () => {
		await warmAcpSessionManager.closeAll();
	});

	/** Run these turns one after another, on an agent that never needs a second process. */
	async function run(agent: FakeAcpAgent, ...turns: Partial<ProcessConfig>[]) {
		const h = harness(agent);
		const exits: number[] = [];
		const notices: string[] = [];
		h.emitter.on('exit', (_sessionId, code: number) => exits.push(code));
		h.emitter.on('stderr', (_sessionId, text: string) => notices.push(text));
		for (const [index, turn] of turns.entries()) {
			h.spawner.spawn(
				h.config({
					toolType: 'acp',
					command: 'gemini',
					acpPresetId: 'gemini-cli',
					permissionMode: 'full',
					persistentNativeProcess: warm,
					...(index ? { agentSessionId: 'acp-session' } : {}),
					...turn,
				})
			);
			await vi.waitFor(() => expect(exits).toHaveLength(index + 1), { interval: 5 });
		}
		expect(exits.every((code) => code === 0)).toBe(true);
		return { notices };
	}
	/** Each setting the client sent, and where the prompts were. */
	const settings = (agent: FakeAcpAgent) =>
		agent
			.sentCalls()
			.filter((call) => /set_config_option|set_model|prompt/.test(call.method ?? ''))
			.map(({ params }) => params?.value ?? params?.modelId ?? 'prompt');
	const withOptions = () => {
		const agent = new FakeAcpAgent(false);
		agent.sessionFields = {
			configOptions: [
				select('llm', 'model', ['fast', 'smart']),
				select('reasoning', 'thought_level', ['low', 'high']),
			],
		};
		return agent;
	};

	it('sets both before the prompt', async () => {
		const agent = withOptions();
		const { notices } = await run(agent, { modelId: 'smart', effort: 'high' });
		expect(settings(agent)).toEqual(['smart', 'high', 'prompt']);
		expect(notices).toEqual([]);
	});

	it('sends nothing for what the session already has', async () => {
		const agent = withOptions();
		await run(agent, { modelId: 'fast' });
		expect(settings(agent)).toEqual(['prompt']);
	});

	it('uses the older model request for an agent without a model option', async () => {
		const agent = new FakeAcpAgent(false);
		agent.sessionFields = {
			models: {
				currentModelId: 'fast',
				availableModels: [
					{ modelId: 'fast', name: 'Fast' },
					{ modelId: 'smart', name: 'Smart' },
				],
			},
		};
		await run(agent, { modelId: 'smart' });
		expect(settings(agent)).toEqual(['smart', 'prompt']);
	});

	it.each([
		['no longer offers', {}, 'retired', /does not offer the model "retired".* the model "fast"/],
		[
			'refuses',
			{ settingAnswer: { code: -32603, message: 'Not in your plan' } },
			'smart',
			/refused \("Not in your plan"\) the model "smart".* the model "fast"/,
		],
	])('runs and says so when the agent %s the saved model', async (_name, fields, modelId, said) => {
		const agent = Object.assign(withOptions(), fields);
		const { notices } = await run(agent, { modelId });
		expect(settings(agent).at(-1)).toBe('prompt');
		expect(notices).toEqual([expect.stringMatching(said)]);
	});

	it('waits for a model that the agent adds just after the session opened', async () => {
		const agent = withOptions();
		agent.lateConfigOptions = [select('llm', 'model', ['fast', 'smart', 'late'])];
		const { notices } = await run(agent, { modelId: 'late' });
		expect(settings(agent)).toEqual(['late', 'prompt']);
		expect(notices).toEqual([]);
	});

	if (!warm) return;

	it('tells a lost model once, and again for another one', async () => {
		const agent = withOptions();
		const { notices } = await run(
			agent,
			{ modelId: 'retired' },
			{ modelId: 'retired' },
			{ modelId: 'gone' }
		);
		expect(notices).toEqual([
			expect.stringContaining('"retired"'),
			expect.stringContaining('"gone"'),
		]);
	});

	it('goes back to the own model of the agent when the tab names none', async () => {
		const agent = withOptions();
		await run(agent, { modelId: 'smart' }, {}, {});
		expect(settings(agent)).toEqual(['smart', 'prompt', 'fast', 'prompt', 'prompt']);
	});

	it('keeps a model that the agent chose after Maestro set one', async () => {
		const agent = withOptions();
		agent.promptUpdates = [
			{
				sessionUpdate: 'config_option_update',
				configOptions: [select('llm', 'model', ['third', 'fast', 'smart'])],
			} as never,
		];
		await run(agent, { modelId: 'smart' }, {});
		expect(settings(agent)).toEqual(['smart', 'prompt', 'prompt']);
	});
});

/** A window that shows each request and answers none. */
function silentWindow(): HarnessInteractionRequest[] {
	const shown: HarnessInteractionRequest[] = [];
	const send = (channel: string, payload: unknown) => {
		if (channel === HARNESS_INTERACTION_REQUEST_CHANNEL) {
			shown.push(payload as HarnessInteractionRequest);
		}
	};
	const webContents = { isDestroyed: () => false, send };
	const window = { isDestroyed: () => false, webContents };
	initHarnessControl({ getMainWindow: () => window as never }, null);
	return shown;
}

describe.each([
	['a process per turn', false],
	['a warm process', true],
])('the permission mode of an acp turn on %s', (_label, warm) => {
	beforeEach(() => {
		mockSpawn.mockReset();
		mockStopProcess.mockClear();
		harnessInteractionBroker.closeAll();
	});
	afterEach(async () => {
		await warmAcpSessionManager.closeAll();
		// The mode of a tab outlives its process, so only closing the tab forgets it.
		await warmAcpSessionManager.closeTab('tab-acp-permission');
	});

	const CANCELLED = { outcome: { outcome: 'cancelled' } };
	const MODES = {
		modes: {
			currentModeId: 'auto',
			availableModes: [
				{ id: 'auto', name: 'Auto' },
				{ id: 'read-only', name: 'Read Only' },
			],
		},
	};

	function start(agent: FakeAcpAgent, overrides: Partial<ProcessConfig> = {}) {
		const h = harness(agent);
		const spawn = (more: Partial<ProcessConfig> = {}) =>
			h.spawner.spawn(
				h.config({
					toolType: 'acp',
					command: 'codex-acp',
					acpPresetId: 'codex-acp',
					persistentNativeProcess: warm,
					tabId: 'tab-acp-permission',
					querySource: 'user',
					...overrides,
					...more,
				})
			);
		spawn();
		return { ...h, spawn };
	}
	const modeCalls = (agent: FakeAcpAgent) =>
		agent
			.sentCalls()
			.filter((call) => /set_mode|prompt/.test(call.method ?? ''))
			.map((call) => call.params?.modeId ?? 'prompt');

	it.each([
		['asks nobody in Full Access', { permissionMode: 'full' }, 'allow', 0],
		['asks the user in Standard', { permissionMode: 'standard' }, 'allow', 1],
		['asks the user when no mode was named', { permissionMode: undefined }, 'allow', 1],
		[
			'denies at once in a Standard turn nobody watches',
			{ permissionMode: 'standard', querySource: 'auto' },
			'deny',
			0,
		],
		['denies in Read-Only', { permissionMode: 'readonly' }, 'deny', 0],
	] as const)('%s', async (_name, overrides, optionId, asked) => {
		const agent = new FakeAcpAgent();
		agent.sessionFields = MODES;
		const requests = answerWindow();
		await expect(start(agent, overrides).exited).resolves.toBe(0);
		expect(agent.responseTo('permission-1')?.result).toEqual({
			outcome: { outcome: 'selected', optionId },
		});
		expect(requests).toHaveLength(asked);
	});

	it('leaves a choice between two ways to the user in Full Access', async () => {
		const agent = new FakeAcpAgent();
		agent.permissionOptions = [
			{ optionId: 'plan-a', name: 'Plan A', kind: 'allow_once' },
			{ optionId: 'allow', name: 'Plan B', kind: 'allow_once' },
		];
		const requests = answerWindow();
		await start(agent, { permissionMode: 'full' }).exited;
		expect(requests).toHaveLength(1);
	});

	it.each([
		['the user stops the turn', 'interrupt'],
		['the tab closes', 'kill'],
		['the process dies', 'die'],
	] as const)('takes a pending request back when %s', async (_name, how) => {
		const agent = new FakeAcpAgent();
		const shown = silentWindow();
		const h = start(agent);
		await vi.waitFor(() => expect(shown).toHaveLength(1), { interval: 5 });
		const controller = h.processes.get('maestro-acp')?.sdkController;

		if (how === 'die') agent.exit(1);
		else {
			void controller?.[how]();
			await vi.waitFor(() => expect(agent.responseTo('permission-1')?.result).toEqual(CANCELLED), {
				interval: 5,
			});
			// The stop ladder is a mock, so the process ends here.
			if (!warm) agent.exit(0);
		}
		await h.exited;
		expect(harnessInteractionBroker.pendingRequests()).toEqual([]);
	});

	it('enters a read-only mode that the agent has only as a config option, and guards it', async () => {
		const agent = new FakeAcpAgent(false);
		agent.sessionFields = { configOptions: [select('agent', 'mode', ['auto', 'read-only'])] };
		agent.promptUpdates = [
			{
				sessionUpdate: 'config_option_update',
				configOptions: [select('agent', 'mode', ['auto', 'read-only'])],
			} as never,
		];
		const h = start(agent, { permissionMode: 'readonly' });
		await expect(h.exited).resolves.toBe(1);
		expect(h.errors).toEqual([
			expect.objectContaining({ message: expect.stringContaining('left its read-only mode') }),
		]);
		const sent = agent.sentCalls().map(({ method, params }) => [method, params?.value]);
		expect(sent).toContainEqual(['session/set_config_option', 'read-only']);
		expect(sent.map(([method]) => method)).not.toContain('session/set_mode');
	});

	it('sets the read-only mode before the prompt', async () => {
		const agent = new FakeAcpAgent(false);
		agent.sessionFields = MODES;
		const h = start(agent, { permissionMode: 'readonly' });
		await expect(h.exited).resolves.toBe(0);
		expect(modeCalls(agent)).toEqual(['read-only', 'prompt']);
	});

	it.each<[string, Partial<FakeAcpAgent>, Partial<ProcessConfig>, string]>([
		['the preset names no mode', {}, { acpPresetId: 'gemini-cli' }, 'knows no read-only mode'],
		['the agent has no such mode', { sessionFields: {} }, {}, 'does not offer'],
		[
			'the agent refuses',
			{ modeAnswer: { code: -32603, message: 'Managed by your admin' } },
			{},
			'Managed by your admin',
		],
		['the agent stays in its mode', { modeAnswer: { staysIn: 'auto' } }, {}, 'did not confirm'],
	])('sends nothing in Read-Only when %s', async (_name, fields, overrides, reason) => {
		const agent = Object.assign(new FakeAcpAgent(false), { sessionFields: MODES }, fields);
		const h = start(agent, { permissionMode: 'readonly', ...overrides });
		await expect(h.exited).resolves.toBe(1);
		expect(modeCalls(agent)).not.toContain('prompt');
		expect(h.errors).toEqual([
			expect.objectContaining({
				message: expect.stringMatching(new RegExp(`cannot run in Read-Only.*${reason}`)),
			}),
		]);
	});

	it.each<StopReason>(['max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])(
		'fails a background turn that ends early with %s, because nobody reads the notice',
		async (stopReason) => {
			const agent = new FakeAcpAgent(false);
			agent.stopReason = stopReason;
			const h = start(agent, { acpTurnAudience: 'background' });
			await expect(h.exited).resolves.toBe(1);
			expect(h.errors).toEqual([
				expect.objectContaining({ type: 'unknown', message: expect.any(String) }),
			]);
		}
	);

	it('denies at once in a turn that runs in the background', async () => {
		const agent = new FakeAcpAgent();
		const requests = answerWindow();
		await start(agent, { acpTurnAudience: 'background' }).exited;
		expect(agent.responseTo('permission-1')?.result).toEqual({
			outcome: { outcome: 'selected', optionId: 'deny' },
		});
		expect(requests).toHaveLength(0);
	});

	it.each<[string, Partial<FakeAcpAgent>, Partial<ProcessConfig>]>([
		['the preset names no mode', {}, { acpPresetId: 'gemini-cli' }],
		['the agent has no such mode', { sessionFields: {} }, {}],
	])("runs Maestro's own turn when %s, and denies it everything", async (_name, fields, more) => {
		const agent = Object.assign(new FakeAcpAgent(), { sessionFields: MODES }, fields);
		const requests = answerWindow();
		const h = start(agent, { permissionMode: 'readonly', acpTurnAudience: 'maestro', ...more });
		await expect(h.exited).resolves.toBe(0);
		expect(agent.responseTo('permission-1')?.result).toEqual({
			outcome: { outcome: 'selected', optionId: 'deny' },
		});
		expect(requests).toHaveLength(0);
	});

	it.each<[string, Partial<FakeAcpAgent>]>([
		['refuses', { modeAnswer: { code: -32603, message: 'Managed by your admin' } }],
		['does not confirm', { modeAnswer: { staysIn: 'auto' } }],
	])("ends Maestro's own turn when the agent %s the mode it offers", async (_name, fields) => {
		const agent = Object.assign(new FakeAcpAgent(false), { sessionFields: MODES }, fields);
		const h = start(agent, { permissionMode: 'readonly', acpTurnAudience: 'maestro' });
		await expect(h.exited).resolves.toBe(1);
		expect(modeCalls(agent)).not.toContain('prompt');
	});

	it('ends a Read-Only turn whose agent leaves the mode', async () => {
		const agent = new FakeAcpAgent();
		agent.sessionFields = MODES;
		agent.permissionOptions = [];
		agent.promptUpdates = [{ sessionUpdate: 'current_mode_update', currentModeId: 'auto' }];
		const h = start(agent, { permissionMode: 'readonly' });
		await expect(h.exited).resolves.toBe(1);
		expect(h.errors).toEqual([
			expect.objectContaining({ message: expect.stringContaining('left its read-only mode') }),
		]);
		expect(mockStopProcess).toHaveBeenCalled();
	});

	if (!warm) return;

	it('goes back to the earlier mode on the next turn that is not Read-Only', async () => {
		const agent = new FakeAcpAgent(false);
		agent.sessionFields = MODES;
		const exits: number[] = [];
		const h = start(agent, { permissionMode: 'readonly' });
		h.emitter.on('exit', (_sessionId, code: number) => exits.push(code));
		for (const [index, permissionMode] of (['readonly', 'full', 'full'] as const).entries()) {
			await vi.waitFor(() => expect(exits).toHaveLength(index + 1), { interval: 5 });
			h.spawn({ permissionMode, agentSessionId: 'acp-session' });
		}
		await vi.waitFor(() => expect(exits).toEqual([0, 0, 0, 0]), { interval: 5 });
		expect(modeCalls(agent)).toEqual([
			'read-only',
			'prompt',
			'read-only',
			'prompt',
			'auto',
			'prompt',
			'prompt',
		]);
	});

	describe('the mode the user picks for the tab', () => {
		const TAB = 'tab-acp-permission';
		const pick = (modeId: string) => warmAcpSessionManager.setTabMode('agent-1', TAB, modeId);
		const inMode = () => warmAcpSessionManager.getTabMode(TAB).current;

		it('changes at once while the process is up, and only to a mode it offers', async () => {
			const agent = new FakeAcpAgent(false);
			agent.sessionFields = MODES;
			await start(agent, { permissionMode: 'full' }).exited;
			expect(inMode()).toBe('auto');

			await pick('read-only');
			expect(modeCalls(agent)).toEqual(['prompt', 'read-only']);
			expect(inMode()).toBe('read-only');
			await expect(pick('nonsense')).rejects.toThrow('does not offer');
		});

		it('keeps the old mode when the agent stays in it', async () => {
			const agent = Object.assign(new FakeAcpAgent(false), {
				sessionFields: MODES,
				modeAnswer: { staysIn: 'auto' },
			});
			await start(agent, { permissionMode: 'full' }).exited;
			await expect(pick('read-only')).rejects.toThrow('did not change');
			expect(inMode()).toBe('auto');
		});

		it('waits for the process to start, and outlives it', async () => {
			const [first, second] = [new FakeAcpAgent(false), new FakeAcpAgent(false)];
			first.sessionFields = second.sessionFields = MODES;
			await pick('read-only');
			const h = start(first, { permissionMode: 'full' });
			await h.exited;
			expect(modeCalls(first)).toEqual(['read-only', 'prompt']);

			first.exit(1);
			await vi.waitFor(
				() => expect(warmAcpSessionManager.getLeaseBySessionOrTab(TAB, TAB)).toBeUndefined(),
				{ interval: 5 }
			);
			mockSpawn.mockReturnValue(second);
			h.spawn({ permissionMode: 'full', agentSessionId: 'acp-session' });
			await vi.waitFor(() => expect(modeCalls(second)).toEqual(['read-only', 'prompt']), {
				interval: 5,
			});
			await warmAcpSessionManager.closeTab(TAB);
			expect(inMode()).toBeUndefined();
		});
	});

	it('keeps the conversation of a turn it refused', async () => {
		const agent = new FakeAcpAgent(false, false);
		const h = start(agent, { permissionMode: 'readonly' });
		await h.exited;
		expect(mockStopProcess).not.toHaveBeenCalled();
		h.spawn({ permissionMode: 'full', agentSessionId: 'acp-session' });
		await vi.waitFor(() => expect(h.data.join('')).toContain('NATIVE_OK'), { interval: 5 });
		expect(mockSpawn).toHaveBeenCalledOnce();
	});
});
