/**
 * @file wake-scorer.test.ts
 *
 * The openWakeWord scorer over graphs that live in worker threads. A worker can
 * die, and a dead one never answers again: the scorer must open new graphs
 * rather than leave hands-free on and deaf, and must not keep reporting the last
 * score it saw, which would fire the phrase again on every debounce.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const captureException = vi.hoisted(() => vi.fn());
vi.mock('../../../../main/utils/sentry', () => ({ captureException }));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../../main/local-models/model-store', () => ({
	modelFilePath: (id: string, file: string) => `/models/${id}/${file}`,
}));
vi.mock('../../../../main/acappella/wake/wake-enrollment-store', () => ({
	loadEnrolledWakeModel: vi.fn(async () => null),
	hasEnrolledWakeModel: vi.fn(() => false),
}));

const MEL_BINS = 32;
const EMBEDDING_WIDTH = 4;

/** The graphs opened so far, by file, and whether inference currently fails. */
const graphs = vi.hoisted(() => ({
	opened: [] as string[],
	released: 0,
	failing: false,
	failOpen: false,
}));

vi.mock('../../../../main/local-models/runtime/onnx-worker-session', () => ({
	loadOnnxWorkerRuntime: vi.fn(async () => ({
		Tensor: class {
			constructor(
				_type: string,
				readonly data: Float32Array,
				readonly dims: number[]
			) {}
		},
		InferenceSession: {
			create: async (path: string) => {
				if (graphs.failOpen) throw new Error('no worker');
				graphs.opened.push(path);
				return {
					inputNames: ['x'],
					outputNames: ['y'],
					run: async () => {
						if (graphs.failing) throw new Error('ONNX worker exited (code 1).');
						const data = path.includes('melspectrogram')
							? new Float32Array(MEL_BINS * 8)
							: path.includes('embedding_model')
								? new Float32Array(EMBEDDING_WIDTH)
								: Float32Array.of(0.9);
						return { y: { data, dims: [data.length] } };
					},
					release: async () => {
						graphs.released += 1;
					},
				};
			},
		},
	})),
}));

import {
	WAKE_HOP_SAMPLES,
	createOnnxWakeScorer,
	globalWakePhrase,
	type WakePhraseScorer,
} from '../../../../main/acappella/wake/wake-detector';
import { WAKE_WARMUP_HOPS } from '../../../../main/acappella/wake/wake-features';

const PHRASES = [globalWakePhrase('hey jarvis')];
const PHRASE_ID = PHRASES[0].id;

/** Score hops one at a time, letting each finish, and return the last answer. */
async function feed(scorer: WakePhraseScorer, hops: number): Promise<Record<string, number>> {
	let scores: Record<string, number> = {};
	for (let i = 0; i < hops; i++) {
		scores = scorer.score(new Float32Array(WAKE_HOP_SAMPLES), PHRASES);
		await vi.advanceTimersByTimeAsync(80);
	}
	return scores;
}

describe('createOnnxWakeScorer', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		captureException.mockClear();
		Object.assign(graphs, { opened: [], released: 0, failing: false, failOpen: false });
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('drops the last score and opens new graphs after a worker dies', async () => {
		const scorer = (await createOnnxWakeScorer())!;
		expect(await feed(scorer, WAKE_WARMUP_HOPS + 2)).toEqual({ [PHRASE_ID]: expect.closeTo(0.9) });
		const openedBefore = graphs.opened.length;

		graphs.failing = true;
		expect(await feed(scorer, 2)).toEqual({});
		// Mel, embedding and classifier each held a worker.
		expect(graphs.released).toBe(3);
		expect(captureException).toHaveBeenCalledTimes(1);

		graphs.failing = false;
		await vi.advanceTimersByTimeAsync(2_000);
		expect(await feed(scorer, WAKE_WARMUP_HOPS + 2)).toEqual({ [PHRASE_ID]: expect.closeTo(0.9) });
		expect(graphs.opened.length).toBe(openedBefore + 3);
	});

	it('waits longer between attempts while the graphs keep failing, and reports once', async () => {
		const scorer = (await createOnnxWakeScorer())!;
		graphs.failing = true;
		await feed(scorer, 1);
		const opened = graphs.opened.length;

		// 60 seconds of hops: attempts at about 2, 6, 14 and 30 seconds.
		await feed(scorer, 750);
		expect((graphs.opened.length - opened) / 2).toBe(4);
		expect(captureException).toHaveBeenCalledTimes(1);
	});

	it('does not treat a hop cut off by dispose as a failure', async () => {
		const scorer = (await createOnnxWakeScorer())!;
		graphs.failing = true;
		scorer.score(new Float32Array(WAKE_HOP_SAMPLES), PHRASES);
		await scorer.dispose?.();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(captureException).not.toHaveBeenCalled();
		expect(graphs.opened).toHaveLength(2);
		expect(graphs.released).toBe(2);

		// A late frame must not open the graphs of a scorer nobody will dispose again.
		expect(scorer.score(new Float32Array(WAKE_HOP_SAMPLES), PHRASES)).toEqual({});
		await vi.advanceTimersByTimeAsync(10_000);
		expect(graphs.opened).toHaveLength(2);
	});
});
