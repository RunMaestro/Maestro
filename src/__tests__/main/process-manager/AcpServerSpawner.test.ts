import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough, Writable } from 'stream';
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

type ClientMessage = {
	id?: number | string;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: unknown;
};

class FakeAcpAgent extends EventEmitter {
	pid = 4242;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	stdout = new PassThrough();
	stderr = new PassThrough();
	stdin: Writable;
	written: ClientMessage[] = [];
	holdSession = false;
	private heldSession?: ClientMessage;

	releaseSession(): void {
		if (!this.heldSession) return;
		const request = this.heldSession;
		this.heldSession = undefined;
		this.send({ id: request.id, result: { sessionId: 'acp-session' } });
	}

	constructor(
		private readonly permission = true,
		private readonly loadSession = true
	) {
		super();
		let pending = '';
		this.stdin = new Writable({
			write: (chunk, _encoding, callback) => {
				pending += chunk.toString();
				let index = pending.indexOf('\n');
				while (index !== -1) {
					const line = pending.slice(0, index);
					pending = pending.slice(index + 1);
					if (line.trim()) this.handle(JSON.parse(line));
					index = pending.indexOf('\n');
				}
				callback();
			},
			final: (callback) => {
				callback();
				this.exit(0);
			},
		});
	}

	send(msg: ClientMessage): void {
		this.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
	}

	responseTo(id: string | number): ClientMessage | undefined {
		return this.written.find((msg) => msg.id === id && msg.method === undefined);
	}

	exit(code: number): void {
		if (this.exitCode !== null) return;
		this.exitCode = code;
		this.stdout.end();
		this.stderr.end();
		setImmediate(() => this.emit('close', code, null));
	}

	private handle(msg: ClientMessage): void {
		this.written.push(msg);
		if (msg.method === 'initialize') {
			this.send({
				id: msg.id,
				result: {
					protocolVersion: 1,
					agentCapabilities: { loadSession: this.loadSession, promptCapabilities: { image: true } },
					agentInfo: { name: 'fixture-acp', version: '1.0.0' },
					authMethods: [],
				},
			});
			return;
		}
		if (msg.method === 'session/new' || msg.method === 'session/load') {
			if (!Array.isArray(msg.params?.mcpServers)) {
				throw new Error('mcpServers is required');
			}
			if (this.holdSession) {
				this.heldSession = msg;
				return;
			}
			this.send({ id: msg.id, result: { sessionId: 'acp-session' } });
			return;
		}
		if (msg.method === 'session/prompt') {
			this.send({
				method: 'session/update',
				params: {
					sessionId: 'acp-session',
					update: {
						sessionUpdate: 'agent_message_chunk',
						content: { type: 'text', text: 'NATIVE_OK' },
					},
				},
			});
			if (this.permission) {
				this.send({
					id: 'permission-1',
					method: 'session/request_permission',
					params: {
						sessionId: 'acp-session',
						toolCall: {
							toolCallId: 'call-1',
							title: 'Run tests?',
							name: 'Bash',
							status: 'pending',
						},
						options: [
							{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
							{ optionId: 'deny', name: 'Deny', kind: 'reject_once' },
						],
					},
				});
			} else {
				this.send({ id: msg.id, result: { stopReason: 'end_turn' } });
			}
			return;
		}
		if (msg.id === 'permission-1' && msg.method === undefined) {
			this.send({
				method: 'session/update',
				params: {
					sessionId: 'acp-session',
					update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' },
				},
			});
			const prompt = this.written.find((item) => item.method === 'session/prompt');
			this.send({ id: prompt?.id, result: { stopReason: 'end_turn' } });
		}
	}
}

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
