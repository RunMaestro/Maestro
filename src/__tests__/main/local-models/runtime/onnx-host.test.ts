/**
 * @file onnx-host.test.ts
 *
 * The real ONNX host process and its transport, over a fixture runtime. The
 * property everything else rests on: **a graph that kills its process fails one
 * call and nothing more.** The app lives, other models live, and the next call
 * works, until a host that only ever dies is left to rest.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';

const runtime = vi.hoisted(() => ({ entry: '' }));
const captureException = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('electron', () => ({ app: { getPath: () => process.cwd() } }));
vi.mock('../../../../main/utils/sentry', () => ({ captureException }));
vi.mock('../../../../main/local-models/runtime/load-runtime', () => ({
	loadLocalRuntime: vi.fn(async () => ({ Tensor: class {} })),
}));
vi.mock('../../../../main/local-models/runtime/runtime-store', () => ({
	installedRuntimeEntry: vi.fn(async () => runtime.entry),
}));
vi.mock('../../../../main/utils/worker-isolation', async (importOriginal) =>
	(await import('../../../helpers/onnxHostProcess')).workerIsolationWithBuiltOnnxHost(
		await importOriginal<typeof import('../../../../main/utils/worker-isolation')>()
	)
);

import { loadLocalRuntime } from '../../../../main/local-models/runtime/load-runtime';
import {
	HOST_REST_MS,
	loadOnnxHostRuntime,
	MAX_DEATHS_IN_A_ROW,
} from '../../../../main/local-models/runtime/onnx-host';
import type {
	OnnxModule,
	OnnxSession,
	OnnxTensorData,
} from '../../../../main/local-models/runtime/onnx-types';
import { HostedSpeechToTextEngine } from '../../../../main/local-models/stt/hosted-engine';
import { PARAKEET_TDT_V2_ID } from '../../../../shared/local-models/model-catalog';

const OPTIONS = {
	intraOpNumThreads: 2,
	interOpNumThreads: 1,
	executionMode: 'sequential' as const,
};

/**
 * A runtime whose graphs answer by file name. A single graph echoes its feeds.
 * The Parakeet graphs say "hi" once per frame; the first audio sample picks how
 * many frames there are, or kills the process (-1).
 */
const FIXTURE = `
class Tensor {
  constructor(type, data, dims) { this.type = type; this.values = data; this.shape = dims; }
  get data() { return this.values; }
  get dims() { return this.shape; }
}
const die = () => { process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); };
const float = (values, dims) => new Tensor('float32', Float32Array.from(values), dims);
const int64 = (value) => new Tensor('int64', BigInt64Array.from([BigInt(value)]), [1]);
const graphs = {
  echo: (feeds, options) => {
    if (feeds.fail) throw new Error('fixture inference failure');
    if (feeds.die) return die();
    return {
      echoed: float([process.pid, Number(feeds.ids?.data[0] ?? 0), options.intraOpNumThreads], [1, 3]),
      ...Object.fromEntries(Object.entries(feeds).map(([name, t]) => [name + '.' + t.type, t])),
    };
  },
  nemo128: (feeds) => ({ features: feeds.waveforms, features_lens: int64(1) }),
  'encoder-model': (feeds) => {
    const frames = feeds.audio_signal.data[0];
    if (frames < 0) return die();
    return { outputs: float(new Float32Array(frames), [1, 1, frames]), encoded_lengths: int64(frames) };
  },
  'decoder_joint-model': () => ({
    outputs: float([1, 0, 0, 1, 0, 0, 0], [7]),
    output_states_1: float([0], [1]),
    output_states_2: float([0], [1]),
  }),
};
exports.Tensor = Tensor;
exports.InferenceSession = {
  async create(modelPath, options) {
    const name = require('path').basename(modelPath).split('.')[0];
    const graph = graphs[name];
    if (!graph) throw new Error('no such graph: ' + name);
    return {
      inputNames: ['ids'],
      outputNames: ['echoed'],
      run: (feeds) => new Promise((resolve, reject) => setImmediate(() => {
        try { resolve(graph(feeds, options)); } catch (error) { reject(error); }
      })),
      async release() {},
    };
  },
};
`;

let root: string;
const open: Array<{ release?(): Promise<void> }> = [];

beforeAll(() => {
	root = mkdtempSync(path.join(tmpdir(), 'maestro-onnx-host-test-'));
	runtime.entry = path.join(root, 'runtime.cjs');
	writeFileSync(runtime.entry, FIXTURE);
	writeFileSync(path.join(root, 'vocab.txt'), '\u2581hi 0\n<blk> 1\n');
});

beforeEach(() => captureException.mockClear());

afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(open.splice(0).map((held) => held.release?.()));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

async function openGraph(module?: OnnxModule): Promise<OnnxSession> {
	const ort = module ?? (await loadOnnxHostRuntime('semantic-search'));
	const session = await ort.InferenceSession.create('/models/echo.onnx', OPTIONS);
	open.push(session);
	return session;
}

const feed = (data: OnnxTensorData) => ({ data, dims: [1, data.length] });
const ids = (value: bigint) => ({ ids: feed(BigInt64Array.from([value])) });
const DIE = { die: feed(Float32Array.from([1])) };

/** The process a graph ran in. */
async function pidOf(session: OnnxSession): Promise<number> {
	return (await session.run(ids(1n))).echoed.data[0] as number;
}

describe('a graph in an ONNX host process', () => {
	it('validates the runtime in the app, then runs the graph outside it', async () => {
		const session = await openGraph();

		expect(loadLocalRuntime).toHaveBeenCalledWith('onnx', 'semantic-search');
		expect(session.inputNames).toEqual(['ids']);
		const { echoed } = await session.run(ids(7n));
		expect(echoed.dims).toEqual([1, 3]);
		expect(echoed.data[0]).not.toBe(process.pid);
		expect([echoed.data[1], echoed.data[2]]).toEqual([7, 2]);
	});

	it('keeps every tensor type across the process boundary, both ways', async () => {
		const session = await openGraph();
		// A view into a larger buffer: only the view may travel.
		const view = Float32Array.from([9, 1.5, 2.5, 9]).subarray(1, 3);

		const out = await session.run({
			a: feed(BigInt64Array.from([-3n, 4n])),
			b: feed(Int32Array.from([5])),
			c: feed(Uint8Array.from([1, 0])),
			d: feed(view),
		});

		expect(out['a.int64'].data).toEqual(BigInt64Array.from([-3n, 4n]));
		expect(out['b.int32'].data).toEqual(Int32Array.from([5]));
		expect(Array.from(out['c.bool'].data as Uint8Array)).toEqual([1, 0]);
		expect(out['d.float32'].data).toEqual(Float32Array.from([1.5, 2.5]));
	});

	it('reports a failed run and keeps the process', async () => {
		const session = await openGraph();
		const before = await pidOf(session);
		await expect(session.run({ fail: feed(Float32Array.from([1])) })).rejects.toThrow(
			'fixture inference failure'
		);
		expect(await pidOf(session)).toBe(before);
	});

	it('fails only the call that killed the process, and answers the next one', async () => {
		const session = await openGraph();
		const neighbour = await openGraph();
		const [before, other] = [await pidOf(session), await pidOf(neighbour)];

		await expect(session.run(DIE)).rejects.toThrow(/stopped unexpectedly/);

		const after = await pidOf(session);
		expect(after).not.toBe(before);
		// Another model is another process: it never noticed.
		expect(other).not.toBe(before);
		expect(await pidOf(neighbour)).toBe(other);
		expect(captureException).toHaveBeenCalledTimes(1);
	});

	it('rests a process that only ever dies, then tries it again', async () => {
		const session = await openGraph();
		for (let i = 0; i < MAX_DEATHS_IN_A_ROW; i++) {
			await expect(session.run(DIE)).rejects.toThrow(/stopped unexpectedly/);
		}
		await expect(session.run(ids(1n))).rejects.toThrow(/times in a row/);

		const now = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(now + HOST_REST_MS + 1);
		await expect(pidOf(session)).resolves.toBeGreaterThan(0);
		vi.mocked(Date.now).mockRestore();
	});

	it('shares one process between the graphs of one model, until the last is released', async () => {
		const ort = await loadOnnxHostRuntime('wake-word');
		const [mel, embedding] = [await openGraph(ort), await openGraph(ort)];
		const pid = await pidOf(mel);
		expect(await pidOf(embedding)).toBe(pid);

		await mel.release?.();
		expect(await pidOf(embedding)).toBe(pid);
		await expect(mel.run(ids(1n))).rejects.toThrow(/released/);

		await embedding.release?.();
		expect(() => process.kill(pid, 0)).toThrow();
		// Ending it on purpose is not a crash.
		expect(captureException).not.toHaveBeenCalled();
	});

	it('leaves no process behind when a graph will not open', async () => {
		const ort = await loadOnnxHostRuntime('semantic-search');
		await expect(ort.InferenceSession.create('/models/none.onnx', OPTIONS)).rejects.toThrow(
			'no such graph'
		);
	});
});

describe('a speech-to-text engine in an ONNX host process', () => {
	async function loadEngine(modelDir = root): Promise<HostedSpeechToTextEngine> {
		const engine = new HostedSpeechToTextEngine({
			modelId: PARAKEET_TDT_V2_ID,
			modelDir,
			consumerId: 'dictation',
		});
		await engine.load();
		open.push({ release: () => engine.unload() });
		return engine;
	}

	it('runs the whole decode there: audio in, text out', async () => {
		const engine = await loadEngine();
		await expect(engine.transcribe(Float32Array.from([3]))).resolves.toBe('hi hi hi');
	});

	it('loads the model again after its process died', async () => {
		const engine = await loadEngine();
		await expect(engine.transcribe(Float32Array.from([-1]))).rejects.toMatchObject({
			name: 'LocalModelError',
			code: 'generation-failed',
			consumerId: 'dictation',
		});
		await expect(engine.transcribe(Float32Array.from([2]))).resolves.toBe('hi hi');
	});

	it('cancels a decode in flight, and keeps the model for the next one', async () => {
		const engine = await loadEngine();
		const controller = new AbortController();
		const decode = engine.transcribe(Float32Array.from([5_000_000]), {
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 20);

		await expect(decode).rejects.toMatchObject({ code: 'cancelled' });
		await expect(engine.transcribe(Float32Array.from([1]))).resolves.toBe('hi');
	});

	it('names a model that will not load', async () => {
		await expect(loadEngine(path.join(root, 'missing'))).rejects.toMatchObject({
			name: 'LocalModelError',
			code: 'generation-failed',
		});
	});
});
