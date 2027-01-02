/**
 * @file llama-host.test.ts
 *
 * The llama host: the app-side client and the host-side handler, joined by a
 * stand-in for the utilityProcess so the real handler and the real session run
 * against a mocked node-llama-cpp. What it pins:
 *
 *   - a model opens in the host, turns run there, and unload ends the process;
 *   - a swap ends the old host before the next model opens;
 *   - a cancel reaches the turn and comes back as `cancelled`;
 *   - a host that dies fails the call in flight with the stage it was on, and
 *     the next call starts a fresh host;
 *   - a runtime refusal from `prepareRuntime` passes through untouched.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../main/utils/logger', () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { createLlamaHostHandler } from '../../../../main/local-models/runtime/llama-host-entry';
import {
	LlamaHostClient,
	type LlamaHostProcess,
} from '../../../../main/local-models/runtime/llama-host-client';
import type { LlamaHostRequest } from '../../../../main/local-models/runtime/llama-host-protocol';
import { LlamaSessionFailure } from '../../../../main/local-models/runtime/llama-text-session';

interface MockLlamaOptions {
	/** Make `prompt` wait on this before answering. */
	gate?: Promise<void>;
	loadError?: Error;
}

function mockLlamaModule(options: MockLlamaOptions = {}) {
	const events: string[] = [];
	const module = {
		getLlama: async () => ({
			loadModel: async ({ modelPath }: { modelPath: string }) => {
				if (options.loadError) throw options.loadError;
				events.push(`load:${modelPath}`);
				return {
					createContext: async ({ contextSize }: { contextSize: number }) => ({
						contextSize,
						getSequence: () => ({ tokenMeter: { usedInputTokens: 7, usedOutputTokens: 3 } }),
						dispose: () => events.push(`dispose-context:${modelPath}`),
					}),
					dispose: () => events.push(`dispose-model:${modelPath}`),
				};
			},
			createGrammarForJsonSchema: async () => ({}),
		}),
		LlamaChatSession: class {
			async prompt(text: string, promptOptions: { signal?: AbortSignal } = {}) {
				if (options.gate) await options.gate;
				if (promptOptions.signal?.aborted) throw new Error('aborted');
				return `reply to ${text}`;
			}
		},
	};
	return { module, events };
}

/** A stand-in utilityProcess running the real host handler in this process. */
class FakeHostProcess implements LlamaHostProcess {
	readonly sent: LlamaHostRequest[] = [];
	killed = false;
	private readonly listeners = {
		message: [] as Array<(m: unknown) => void>,
		exit: [] as Array<(c: number) => void>,
	};
	private readonly handle: (message: unknown) => void;

	constructor(importModule: (specifier: string) => Promise<unknown>) {
		this.handle = createLlamaHostHandler(importModule, (response) => {
			if (this.killed) return;
			for (const listener of this.listeners.message) listener(response);
		});
	}

	on(event: 'message' | 'exit', listener: (value: never) => void): this {
		(this.listeners[event] as Array<(value: never) => void>).push(listener);
		return this;
	}

	postMessage(message: LlamaHostRequest): void {
		this.sent.push(message);
		// Structured-cloned and delivered later, like a real process boundary.
		const copy = structuredClone(message);
		queueMicrotask(() => this.handle(copy));
	}

	kill(): boolean {
		this.crash(0);
		return true;
	}

	/** End the process as the OS would. */
	crash(code: number): void {
		if (this.killed) return;
		this.killed = true;
		for (const listener of this.listeners.exit) listener(code);
	}
}

function setup(llama = mockLlamaModule()) {
	const processes: FakeHostProcess[] = [];
	const imported: string[] = [];
	const prepareRuntime = vi.fn(async () => '/runtimes/llama/index.js');
	const client = new LlamaHostClient({
		prepareRuntime,
		spawn: () => {
			const proc = new FakeHostProcess(async (specifier) => {
				imported.push(specifier);
				return llama.module;
			});
			processes.push(proc);
			return proc;
		},
	});
	return { client, processes, imported, prepareRuntime, events: llama.events };
}

const OPEN = { modelId: 'qwen', modelPath: '/models/qwen.gguf', contextTokens: 4096 };
const TURN = { prompt: 'name this tab', maxTokens: 32, temperature: 0 };

beforeEach(() => vi.clearAllMocks());

describe('llama host', () => {
	it('opens the model in the host and runs turns there', async () => {
		const { client, processes, imported, events } = setup();
		expect(client.loadedModelId).toBeNull();

		await client.open(OPEN);
		expect(processes).toHaveLength(1);
		expect(imported).toEqual(['/runtimes/llama/index.js']);
		expect(events).toEqual(['load:/models/qwen.gguf']);
		expect(client.loadedModelId).toBe('qwen');

		await expect(client.turn(TURN)).resolves.toEqual({
			text: 'reply to name this tab',
			tokensIn: 7,
			tokensOut: 3,
		});
		// One host for the life of the model.
		expect(processes).toHaveLength(1);
	});

	it('ends the host process on unload, and starts a fresh one for the next model', async () => {
		const { client, processes } = setup();
		await client.open(OPEN);
		await client.unload();
		expect(processes[0].killed).toBe(true);
		expect(client.loadedModelId).toBeNull();

		await client.open({ ...OPEN, modelId: 'other', modelPath: '/models/other.gguf' });
		expect(processes).toHaveLength(2);
		expect(processes[1].killed).toBe(false);
		expect(client.loadedModelId).toBe('other');
	});

	it('ends the old host before a swap opens the next model', async () => {
		const { client, processes } = setup();
		await client.open(OPEN);
		await client.open({ ...OPEN, modelId: 'other', modelPath: '/models/other.gguf' });
		expect(processes[0].killed).toBe(true);
		expect(processes[1].sent.map((m) => m.type)).toEqual(['open']);
	});

	it('grows the context in the host', async () => {
		const { client, processes } = setup();
		await client.open(OPEN);
		await client.growContext(16384);
		expect(processes[0].sent.at(-1)).toMatchObject({ type: 'grow-context', contextTokens: 16384 });
	});

	it('sends a cancel to the host and reports the turn as cancelled', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const { client, processes } = setup(mockLlamaModule({ gate }));
		await client.open(OPEN);

		const controller = new AbortController();
		const turn = client.turn(TURN, controller.signal);
		await new Promise((resolve) => setTimeout(resolve, 0));
		controller.abort();
		release();

		await expect(turn).rejects.toMatchObject({ stage: 'cancelled' });
		const turnId = processes[0].sent.find((m) => m.type === 'turn')!.id;
		expect(processes[0].sent).toContainEqual({ id: turnId, type: 'cancel' });
	});

	it('fails a turn in flight when the host dies, and recovers with a fresh host', async () => {
		const gate = new Promise<void>(() => {});
		const { client, processes } = setup(mockLlamaModule({ gate }));
		await client.open(OPEN);

		const turn = client.turn(TURN);
		await new Promise((resolve) => setTimeout(resolve, 0));
		processes[0].crash(134);

		const error = await turn.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(LlamaSessionFailure);
		expect(error).toMatchObject({ stage: 'turn' });
		expect((error as Error).message).toContain('exit code 134');
		expect(client.loadedModelId).toBeNull();

		await client.open(OPEN);
		expect(processes).toHaveLength(2);
		expect(client.loadedModelId).toBe('qwen');
	});

	it('reports a model that will not open as an open failure, and ends that host', async () => {
		const { client, processes } = setup(mockLlamaModule({ loadError: new Error('bad gguf') }));
		await expect(client.open(OPEN)).rejects.toMatchObject({ stage: 'open', message: 'bad gguf' });
		expect(processes[0].killed).toBe(true);
		expect(client.loadedModelId).toBeNull();
	});

	it('passes a runtime refusal through untouched, without starting a host', async () => {
		const { client, processes, prepareRuntime } = setup();
		const refusal = new Error('runtime-unavailable');
		prepareRuntime.mockRejectedValueOnce(refusal);
		await expect(client.open(OPEN)).rejects.toBe(refusal);
		expect(processes).toHaveLength(0);
	});

	it('ignores a message that is not a host request', async () => {
		const post = vi.fn();
		const handle = createLlamaHostHandler(async () => ({}), post);
		handle({ type: 'open' });
		handle('open');
		handle(null);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(post).not.toHaveBeenCalled();
	});
});
