import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { AcpServerSpawner } from '../../../main/process-manager/spawners/AcpServerSpawner';
import { warmAcpSessionManager } from '../../../main/process-manager/spawners/WarmAcpSessionManager';
import { DataBufferManager } from '../../../main/process-manager/handlers/DataBufferManager';
import type { ManagedProcess, ProcessConfig } from '../../../main/process-manager/types';
import {
	HARNESS_INTERACTION_REQUEST_CHANNEL,
	harnessInteractionBroker,
	initHarnessControl,
} from '../../../main/harness-control/integration';
import type { HarnessInteractionRequest } from '../../../shared/harness-control/types';
import { ACP_INITIALIZE_TIMEOUT_MS } from '../../../shared/maestro-lib/harness/acp/client';
import { FakeAcpAgent, type ClientMessage } from '../../fixtures/fake-acp-agent';

const mockSpawn = vi.fn();
vi.mock('child_process', async (importOriginal) =>
	(await import('../../helpers/mockChildProcess')).createPartialChildProcessMock(importOriginal, {
		spawn: (...args: unknown[]) => mockSpawn(...args),
	})
);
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
				ompWorkbenchWarmRpc: warm,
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
		const agent = new FakeAcpAgent(false);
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
			h.config({ toolType: 'acp', command: ' ', ompWorkbenchWarmRpc: warm })
		);

		expect(result.success).toBe(false);
		expect(h.errors).toEqual([
			expect.objectContaining({ message: expect.stringContaining('has no command') }),
		]);
		expect(mockSpawn).not.toHaveBeenCalled();
		expect(h.fallbackToCli).not.toHaveBeenCalled();
	});
});
