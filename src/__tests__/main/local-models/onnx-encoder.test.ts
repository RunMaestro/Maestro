/**
 * @file onnx-encoder.test.ts
 *
 * The shared ONNX encoder pool. Properties worth protecting:
 *
 *   - **One session per model**, opened once and reused.
 *   - **Idle unload frees the session**, and a call that lands before the
 *     timer fires keeps it alive.
 *   - **Failures are classified and name the model**; a runtime refusal passes
 *     through untouched (no other engine is tried).
 *   - **Refusals for a model of the wrong kind** come from the catalog lookup.
 */

import * as path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';

const hardware = vi.hoisted(() => ({ parallelism: 16 }));
vi.mock('os', async (importOriginal) => ({
	...(await importOriginal<typeof import('os')>()),
	availableParallelism: () => hardware.parallelism,
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/maestro-onnx-encoder-test' } }));

const store = vi.hoisted(() => ({ installed: true }));
vi.mock('../../../main/local-models/model-store', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/local-models/model-store')>()),
	isInstalled: vi.fn(async () => store.installed),
}));

import {
	DEFAULT_ENCODER_IDLE_UNLOAD_MS,
	encoderFeeds,
	LARGE_ENCODER_BYTES,
	LARGE_ENCODER_IDLE_UNLOAD_MS,
	OnnxEncoderPool,
	resolveInstalledEncoder,
	type InstalledEncoder,
} from '../../../main/local-models/onnx-encoder';
import { LocalModelError } from '../../../main/local-models/errors';
import { ONNX_SESSION_OPTIONS } from '../../../main/local-models/runtime/onnx-types';
import type { LocalTokenizer } from '../../../main/local-models/tokenizer';
import {
	BGE_SMALL_EN_ID,
	PROMPT_GUARD_2_22M_ID,
	QWEN3_1_7B_ID,
} from '../../../shared/local-models/model-catalog';

const installed = { entry: { displayName: 'Fake Encoder' } } as unknown as InstalledEncoder;
const tokenizer = {} as LocalTokenizer;

function makePool(
	overrides: { create?: () => Promise<unknown>; idleUnloadMs?: number; bytes?: number } = {}
) {
	const session = { inputNames: [], outputNames: [], run: vi.fn(), release: vi.fn(async () => {}) };
	const create = vi.fn(overrides.create ?? (async () => session));
	const model =
		overrides.bytes === undefined
			? installed
			: ({
					...installed,
					entry: { ...installed.entry, bytes: overrides.bytes },
				} as InstalledEncoder);
	const pool = new OnnxEncoderPool({
		idleUnloadMs: overrides.idleUnloadMs ?? 0,
		resolveModel: async () => model,
		loadRuntime: (async () => ({ InferenceSession: { create }, Tensor: class {} })) as never,
		loadTokenizer: async () => tokenizer,
	});
	return { pool, session, create };
}

afterEach(() => {
	vi.useRealTimers();
	store.installed = true;
	hardware.parallelism = 16;
});

describe('OnnxEncoderPool', () => {
	it('opens a model once and reuses the session', async () => {
		const { pool, create, session } = makePool();
		const seen: unknown[] = [];
		await pool.run('m', 'embedding', 'test', async (encoder) => seen.push(encoder.session));
		await pool.run('m', 'embedding', 'test', async (encoder) => seen.push(encoder.session));
		expect(create).toHaveBeenCalledTimes(1);
		expect(create).toHaveBeenCalledWith(installed.modelPath, {
			...ONNX_SESSION_OPTIONS,
			intraOpNumThreads: 2,
			interOpNumThreads: 1,
			executionMode: 'sequential',
			// Either one left on can ask for 2 GiB at once, which aborts the app.
			enableCpuMemArena: false,
			enableMemPattern: false,
		});
		expect(seen).toEqual([session, session]);
		expect(pool.loadedModelIds).toEqual(['m']);
	});

	it('uses one compute thread on a small machine instead of the runtime default', async () => {
		hardware.parallelism = 2;
		const { pool, create } = makePool();
		await pool.run('m', 'embedding', 'test', async () => {});
		expect(create).toHaveBeenCalledWith(
			installed.modelPath,
			expect.objectContaining({ intraOpNumThreads: 1 })
		);
	});

	it('frees the session after the idle window, and a later call reopens it', async () => {
		vi.useFakeTimers();
		const { pool, create, session } = makePool({ idleUnloadMs: 1000 });
		await pool.run('m', 'embedding', 'test', async () => {});

		await vi.advanceTimersByTimeAsync(999);
		expect(session.release).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(session.release).toHaveBeenCalledTimes(1);
		expect(pool.loadedModelIds).toEqual([]);

		await pool.run('m', 'embedding', 'test', async () => {});
		expect(create).toHaveBeenCalledTimes(2);
	});

	it('restarts the idle clock on every call', async () => {
		vi.useFakeTimers();
		const { pool, session } = makePool({ idleUnloadMs: 1000 });
		await pool.run('m', 'embedding', 'test', async () => {});
		await vi.advanceTimersByTimeAsync(800);
		await pool.run('m', 'embedding', 'test', async () => {});
		await vi.advanceTimersByTimeAsync(800);
		expect(session.release).not.toHaveBeenCalled();
	});

	it('frees a large model after the short window, not the default one', async () => {
		vi.useFakeTimers();
		const { pool, session } = makePool({
			idleUnloadMs: DEFAULT_ENCODER_IDLE_UNLOAD_MS,
			bytes: LARGE_ENCODER_BYTES,
		});
		await pool.run('m', 'classifier', 'test', async () => {});

		await vi.advanceTimersByTimeAsync(LARGE_ENCODER_IDLE_UNLOAD_MS - 1);
		expect(session.release).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(session.release).toHaveBeenCalledTimes(1);
	});

	it('keeps a smaller model for the whole default window', async () => {
		vi.useFakeTimers();
		const { pool, session } = makePool({
			idleUnloadMs: DEFAULT_ENCODER_IDLE_UNLOAD_MS,
			bytes: LARGE_ENCODER_BYTES - 1,
		});
		await pool.run('m', 'classifier', 'test', async () => {});

		await vi.advanceTimersByTimeAsync(DEFAULT_ENCODER_IDLE_UNLOAD_MS - 1);
		expect(session.release).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(session.release).toHaveBeenCalledTimes(1);
	});

	it('never frees a large model when idle unloading is off', async () => {
		vi.useFakeTimers();
		const { pool, session } = makePool({ idleUnloadMs: 0, bytes: LARGE_ENCODER_BYTES });
		await pool.run('m', 'classifier', 'test', async () => {});

		await vi.advanceTimersByTimeAsync(DEFAULT_ENCODER_IDLE_UNLOAD_MS);
		expect(session.release).not.toHaveBeenCalled();
	});

	it('unloads on request', async () => {
		const { pool, session } = makePool();
		await pool.run('m', 'embedding', 'test', async () => {});
		await pool.unload();
		expect(session.release).toHaveBeenCalledTimes(1);
		expect(pool.loadedModelIds).toEqual([]);
	});

	it('classifies a graph that will not open, naming the model, and caches nothing', async () => {
		const { pool, create } = makePool({
			create: async () => {
				throw new Error('protobuf parse failed');
			},
		});

		const error = await pool.run('m', 'embedding', 'test', async () => {}).catch((e) => e);

		expect(error).toBeInstanceOf(LocalModelError);
		expect(error).toMatchObject({ code: 'generation-failed', consumerId: 'test' });
		expect(error.message).toBe('Fake Encoder could not be opened.');
		await pool.run('m', 'embedding', 'test', async () => {}).catch(() => {});
		expect(create).toHaveBeenCalledTimes(2);
	});

	it('passes a runtime refusal through untouched', async () => {
		const refusal = new LocalModelError('ONNX Runtime is not downloaded yet.', {
			code: 'runtime-unavailable',
			recovery: 'Download it.',
			consumerId: 'test',
		});
		const pool = new OnnxEncoderPool({
			resolveModel: async () => installed,
			loadRuntime: (async () => {
				throw refusal;
			}) as never,
		});
		await expect(pool.run('m', 'embedding', 'test', async () => {})).rejects.toBe(refusal);
	});
});

describe('resolveInstalledEncoder', () => {
	it('locates an installed embedding model from its run spec', async () => {
		const resolved = await resolveInstalledEncoder(BGE_SMALL_EN_ID, 'embedding', 'test');
		// A native path: `\\` separators on Windows.
		expect(resolved.modelPath.endsWith(path.join('onnx', 'model_quantized.onnx'))).toBe(true);
		expect(resolved.spec.outputName).toBe('last_hidden_state');
	});

	it('refuses a model of another kind by name', async () => {
		await expect(resolveInstalledEncoder(QWEN3_1_7B_ID, 'embedding', 'test')).rejects.toMatchObject(
			{
				code: 'model-unsupported',
			}
		);
		await expect(
			resolveInstalledEncoder(PROMPT_GUARD_2_22M_ID, 'embedding', 'test')
		).rejects.toMatchObject({ code: 'model-unsupported' });
	});

	it('refuses a model that is not downloaded', async () => {
		store.installed = false;
		await expect(
			resolveInstalledEncoder(BGE_SMALL_EN_ID, 'embedding', 'test')
		).rejects.toMatchObject({
			code: 'model-not-installed',
			message: 'BGE Small (English) is not downloaded.',
		});
	});
});

describe('encoderFeeds', () => {
	it('refuses an input it cannot build, by name', () => {
		const encoder = {
			session: { inputNames: ['input_ids', 'pixel_values'] },
			ort: { Tensor: class {} },
			entry: { displayName: 'Odd Model' },
		} as never;
		const tokens = {
			batchSize: 1,
			sequenceLength: 1,
			inputIds: BigInt64Array.from([1n]),
			attentionMask: BigInt64Array.from([1n]),
		};
		expect(() => encoderFeeds(encoder, tokens, 'test')).toThrow(
			'Odd Model expects an input "pixel_values" Maestro cannot provide.'
		);
	});
});
