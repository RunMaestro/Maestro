/**
 * The lending side. The promises under test: nothing runs or is described while
 * sharing is off, a machine on battery or in use takes no job, only the same
 * file counts as the same model, and a caller can stop its own job only.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
	battery: false,
	share: true,
	interactive: false,
	resident: [] as string[],
	installed: new Set<string>(),
	generateTextHere: vi.fn(),
	embedTextsHere: vi.fn(),
	classifyTextHere: vi.fn(),
	transcribeSamplesHere: vi.fn(),
	captureException: vi.fn(),
}));

vi.mock('../../../../main/power-source', () => ({ isOnBattery: () => state.battery }));
vi.mock('../../../../main/local-models/pool/pool-settings', () => ({
	readPoolSettings: async () => ({ share: state.share, members: [] }),
}));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../../main/utils/sentry', () => ({ captureException: state.captureException }));
vi.mock('../../../../main/local-models/model-store', () => ({
	isInstalled: async (id: string) => state.installed.has(id),
}));
vi.mock('../../../../main/local-models/server/server-endpoint', () => ({
	loadedModelServerTarget: async () => null,
}));
vi.mock('../../../../main/local-models/task-router', () => ({
	isInteractiveLocalTaskRunning: () => state.interactive,
}));
vi.mock('../../../../main/local-models/text-gen', () => ({
	generateTextHere: state.generateTextHere,
	getLocalTextEngine: () => ({ loadedModelId: null }),
}));
vi.mock('../../../../main/local-models/embeddings', () => ({
	embedTextsHere: state.embedTextsHere,
}));
vi.mock('../../../../main/local-models/classifier', () => ({
	classifyTextHere: state.classifyTextHere,
}));
vi.mock('../../../../main/local-models/speech-to-text', () => ({
	transcribeSamplesHere: state.transcribeSamplesHere,
	getSpeechToTextPool: () => ({ loadedModelIds: [] }),
}));
vi.mock('../../../../main/local-models/onnx-encoder', () => ({
	getOnnxEncoderPool: () => ({ loadedModelIds: state.resident }),
}));

import {
	cancelPoolJob,
	getPoolOffer,
	runningPoolJobs,
	runPoolJob,
} from '../../../../main/local-models/pool/pool-host';
import { poolModel } from '../../../../main/local-models/pool/pool-models';
import { LocalModelError, localModelCancelledError } from '../../../../main/local-models/errors';
import { decodeVectors } from '../../../../main/local-models/vectors';
import { encodeWav } from '../../../../shared/audio/pcm';
import {
	BGE_SMALL_EN_ID,
	PARAKEET_TDT_V2_ID,
	PROMPT_GUARD_2_22M_ID,
	QWEN3_1_7B_ID,
} from '../../../../shared/local-models/model-catalog';
import type { PoolWork } from '../../../../shared/local-models/pool';

const MODEL = poolModel(QWEN3_1_7B_ID)!;
const job = (jobId = 'j1', change = {}) => ({
	jobId,
	model: MODEL.id,
	digest: MODEL.digest,
	work: { kind: 'text-gen', prompt: 'hi', maxTokens: 8 },
	...change,
});
/** A job for another kind of model, which is installed here. */
function jobFor(modelId: string, work: PoolWork) {
	const { id, digest } = poolModel(modelId)!;
	state.installed.add(id);
	return job('j1', { model: id, digest, work });
}
const connected = () => new AbortController().signal;

/** A generation that ends only when its signal fires. */
function untilStopped({ signal }: { signal: AbortSignal }) {
	return new Promise((_resolve, reject) => {
		signal.addEventListener('abort', () => reject(localModelCancelledError('test')));
	});
}

beforeEach(() => {
	Object.assign(state, { battery: false, share: true, interactive: false, resident: [] });
	state.installed = new Set([MODEL.id]);
	state.generateTextHere.mockReset().mockResolvedValue({ text: 'ok', tokensOut: 2 });
	state.captureException.mockReset();
});

describe('getPoolOffer', () => {
	it('says nothing about this computer while sharing is off', async () => {
		state.share = false;
		state.battery = true;
		await expect(getPoolOffer()).resolves.toEqual({
			sharing: false,
			onBattery: false,
			busy: false,
			models: [],
		});
	});

	it('says which models are in memory, whatever engine holds them', async () => {
		state.installed = new Set([BGE_SMALL_EN_ID]);
		state.resident = [BGE_SMALL_EN_ID];
		await expect(getPoolOffer()).resolves.toMatchObject({
			models: [{ id: BGE_SMALL_EN_ID, loaded: true }],
		});
	});

	it('offers the installed models with the digest of each file', async () => {
		state.battery = true;
		state.interactive = true;
		await expect(getPoolOffer()).resolves.toEqual({
			sharing: true,
			onBattery: true,
			busy: true,
			models: [{ id: MODEL.id, digest: MODEL.digest, loaded: false }],
		});
	});
});

describe('runPoolJob', () => {
	it('runs the job on the local model and returns its text', async () => {
		await expect(runPoolJob('c1', job(), connected())).resolves.toEqual({
			ok: true,
			output: { kind: 'text-gen', text: 'ok', tokensOut: 2 },
		});
		expect(state.generateTextHere).toHaveBeenCalledWith(
			expect.objectContaining({ source: { type: 'local', modelId: MODEL.id }, prompt: 'hi' })
		);
		expect(runningPoolJobs()).toBe(0);
	});

	it.each([
		['not-sharing', () => (state.share = false), {}],
		['on-battery', () => (state.battery = true), {}],
		['busy', () => (state.interactive = true), {}],
		['invalid', () => {}, { work: { kind: 'text-gen', prompt: '', maxTokens: 8 } }],
		['invalid', () => {}, { work: { kind: 'classifier', text: 'hi' } }],
		['model-unavailable', () => {}, { digest: 'another build' }],
		['model-unavailable', () => state.installed.clear(), {}],
	])('refuses with %s and runs nothing', async (refusal, arrange, change) => {
		arrange();
		await expect(runPoolJob('c1', job('j1', change), connected())).resolves.toMatchObject({
			ok: false,
			refusal,
		});
		expect(state.generateTextHere).not.toHaveBeenCalled();
		expect(runningPoolJobs()).toBe(0);
	});

	it('embeds, classifies and transcribes on the engines here', async () => {
		state.embedTextsHere.mockResolvedValue([new Float32Array([0.5, -1]), new Float32Array([0, 2])]);
		const embedded = await runPoolJob(
			'c1',
			jobFor(BGE_SMALL_EN_ID, { kind: 'embedding', mode: 'query', texts: ['a', 'b'] }),
			connected()
		);
		expect(embedded).toMatchObject({ ok: true, output: { kind: 'embedding', dimensions: 2 } });
		const vectors = (embedded as { output: { vectors: string } }).output.vectors;
		expect(decodeVectors(vectors, 2, 2)).toEqual([
			new Float32Array([0.5, -1]),
			new Float32Array([0, 2]),
		]);

		const verdict = { label: 'SAFE', score: 0.1, flagged: false, chunks: 1 };
		state.classifyTextHere.mockResolvedValue(verdict);
		await expect(
			runPoolJob(
				'c1',
				jobFor(PROMPT_GUARD_2_22M_ID, { kind: 'classifier', text: 'a' }),
				connected()
			)
		).resolves.toEqual({ ok: true, output: { kind: 'classifier', ...verdict } });

		state.transcribeSamplesHere.mockResolvedValue('hello');
		const audio = Buffer.from(encodeWav(new Int16Array([0, 16384]), 16_000)).toString('base64');
		await expect(
			runPoolJob('c1', jobFor(PARAKEET_TDT_V2_ID, { kind: 'stt', audio }), connected())
		).resolves.toEqual({ ok: true, output: { kind: 'stt', text: 'hello' } });
		const [, samples] = state.transcribeSamplesHere.mock.calls[0];
		expect(samples).toHaveLength(2);
		expect(samples[1]).toBeCloseTo(0.5, 2);
	});

	it('takes two jobs that arrive together and refuses the third', async () => {
		state.generateTextHere.mockImplementation(untilStopped);
		const gone = new AbortController();
		const running = [
			runPoolJob('c1', job('j1'), gone.signal),
			runPoolJob('c2', job('j1'), gone.signal),
		];
		await expect(runPoolJob('c1', job('j2'), connected())).resolves.toMatchObject({
			refusal: 'busy',
		});
		await expect(runPoolJob('c1', job('j1'), connected())).resolves.toMatchObject({
			refusal: 'invalid',
		});
		await vi.waitFor(() => expect(state.generateTextHere).toHaveBeenCalledTimes(2), {
			interval: 5,
		});
		// Its connection closed: nobody is left to read the answers.
		gone.abort();
		await expect(Promise.all(running)).resolves.toEqual([
			expect.objectContaining({ refusal: 'cancelled' }),
			expect.objectContaining({ refusal: 'cancelled' }),
		]);
		expect(runningPoolJobs()).toBe(0);
	});

	it('lets a caller cancel its own job and no other', async () => {
		state.generateTextHere.mockImplementation(untilStopped);
		const running = runPoolJob('c1', job(), connected());
		await vi.waitFor(() => expect(state.generateTextHere).toHaveBeenCalled(), { interval: 5 });
		expect(cancelPoolJob('c2', 'j1')).toBe(false);
		expect(cancelPoolJob('c1', 7)).toBe(false);
		expect(cancelPoolJob('c1', 'j1')).toBe(true);
		await expect(running).resolves.toMatchObject({ refusal: 'cancelled' });
	});

	it('reports a bug to Sentry, and a model that will not load only to the caller', async () => {
		state.generateTextHere.mockRejectedValueOnce(new TypeError('boom'));
		await expect(runPoolJob('c1', job(), connected())).resolves.toEqual({
			ok: false,
			refusal: 'failed',
			message: 'boom',
		});
		expect(state.captureException).toHaveBeenCalledOnce();

		const known = Object.assign(Object.create(LocalModelError.prototype), { message: 'no memory' });
		state.generateTextHere.mockRejectedValueOnce(known);
		await expect(runPoolJob('c1', job(), connected())).resolves.toMatchObject({
			message: 'no memory',
		});
		expect(state.captureException).toHaveBeenCalledOnce();
	});
});
