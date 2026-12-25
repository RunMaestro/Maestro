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
	installed: new Set<string>(),
	generateText: vi.fn(),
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
	generateText: state.generateText,
	getLocalTextEngine: () => ({ loadedModelId: null }),
}));

import {
	cancelPoolJob,
	getPoolOffer,
	runningPoolJobs,
	runPoolJob,
} from '../../../../main/local-models/pool/pool-host';
import { poolModel } from '../../../../main/local-models/pool/pool-models';
import { LocalModelError, localModelCancelledError } from '../../../../main/local-models/errors';
import { QWEN3_1_7B_ID } from '../../../../shared/local-models/model-catalog';

const MODEL = poolModel(QWEN3_1_7B_ID)!;
const job = (jobId = 'j1', change = {}) => ({
	jobId,
	model: MODEL.id,
	digest: MODEL.digest,
	prompt: 'hi',
	maxTokens: 8,
	...change,
});
const connected = () => new AbortController().signal;

/** A generation that ends only when its signal fires. */
function untilStopped({ signal }: { signal: AbortSignal }) {
	return new Promise((_resolve, reject) => {
		signal.addEventListener('abort', () => reject(localModelCancelledError('test')));
	});
}

beforeEach(() => {
	Object.assign(state, { battery: false, share: true, interactive: false });
	state.installed = new Set([MODEL.id]);
	state.generateText.mockReset().mockResolvedValue({ text: 'ok', tokensOut: 2 });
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
			text: 'ok',
			tokensOut: 2,
		});
		expect(state.generateText).toHaveBeenCalledWith(
			expect.objectContaining({ source: { type: 'local', modelId: MODEL.id }, prompt: 'hi' })
		);
		expect(runningPoolJobs()).toBe(0);
	});

	it.each([
		['not-sharing', () => (state.share = false), {}],
		['on-battery', () => (state.battery = true), {}],
		['busy', () => (state.interactive = true), {}],
		['invalid', () => {}, { prompt: '' }],
		['model-unavailable', () => {}, { digest: 'another build' }],
		['model-unavailable', () => state.installed.clear(), {}],
	])('refuses with %s and runs nothing', async (refusal, arrange, change) => {
		arrange();
		await expect(runPoolJob('c1', job('j1', change), connected())).resolves.toMatchObject({
			ok: false,
			refusal,
		});
		expect(state.generateText).not.toHaveBeenCalled();
		expect(runningPoolJobs()).toBe(0);
	});

	it('takes two jobs that arrive together and refuses the third', async () => {
		state.generateText.mockImplementation(untilStopped);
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
		await vi.waitFor(() => expect(state.generateText).toHaveBeenCalledTimes(2), { interval: 5 });
		// Its connection closed: nobody is left to read the answers.
		gone.abort();
		await expect(Promise.all(running)).resolves.toEqual([
			expect.objectContaining({ refusal: 'cancelled' }),
			expect.objectContaining({ refusal: 'cancelled' }),
		]);
		expect(runningPoolJobs()).toBe(0);
	});

	it('lets a caller cancel its own job and no other', async () => {
		state.generateText.mockImplementation(untilStopped);
		const running = runPoolJob('c1', job(), connected());
		await vi.waitFor(() => expect(state.generateText).toHaveBeenCalled(), { interval: 5 });
		expect(cancelPoolJob('c2', 'j1')).toBe(false);
		expect(cancelPoolJob('c1', 7)).toBe(false);
		expect(cancelPoolJob('c1', 'j1')).toBe(true);
		await expect(running).resolves.toMatchObject({ refusal: 'cancelled' });
	});

	it('reports a bug to Sentry, and a model that will not load only to the caller', async () => {
		state.generateText.mockRejectedValueOnce(new TypeError('boom'));
		await expect(runPoolJob('c1', job(), connected())).resolves.toEqual({
			ok: false,
			refusal: 'failed',
			message: 'boom',
		});
		expect(state.captureException).toHaveBeenCalledOnce();

		const known = Object.assign(Object.create(LocalModelError.prototype), { message: 'no memory' });
		state.generateText.mockRejectedValueOnce(known);
		await expect(runPoolJob('c1', job(), connected())).resolves.toMatchObject({
			message: 'no memory',
		});
		expect(state.captureException).toHaveBeenCalledOnce();
	});
});
