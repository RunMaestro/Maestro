/**
 * Every local model service hands its call to `runLocalInference()` and returns
 * its answer. The lint rule keeps features on the services; this keeps the
 * services on the router. An engine is never opened here: the router is a stub
 * that does not run the call.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalInference } from '../../../../main/local-models/pool/pool-router';
import type { PoolOutput } from '../../../../shared/local-models/pool';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/maestro-placement-test' } }));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const router = vi.hoisted(() => ({ runLocalInference: vi.fn() }));
vi.mock('../../../../main/local-models/pool/pool-router', () => router);

import { classifyText } from '../../../../main/local-models/classifier';
import { embedTexts } from '../../../../main/local-models/embeddings';
import { transcribeSpeech } from '../../../../main/local-models/speech-to-text';
import { generateText } from '../../../../main/local-models/text-gen';
import { encodeVectors } from '../../../../main/local-models/vectors';
import {
	BGE_SMALL_EN_ID,
	getLocalModel,
	PARAKEET_TDT_V2_ID,
	PROMPT_GUARD_2_22M_ID,
	QWEN3_1_7B_ID,
} from '../../../../shared/local-models/model-catalog';

const local = (modelId: string) => ({ type: 'local', modelId }) as const;
const DIMENSIONS = getLocalModel(BGE_SMALL_EN_ID)!.embedding!.dimensions;
const VERDICT = { label: 'SAFE', score: 0.1, flagged: false, chunks: 1 };

const CASES: Array<[string, string, () => Promise<unknown>, PoolOutput, unknown]> = [
	[
		'generateText',
		QWEN3_1_7B_ID,
		() => generateText({ source: local(QWEN3_1_7B_ID), prompt: 'p', maxTokens: 4 }),
		{ kind: 'text-gen', text: 'there' },
		expect.objectContaining({ text: 'there' }),
	],
	[
		'embedTexts',
		BGE_SMALL_EN_ID,
		() => embedTexts(local(BGE_SMALL_EN_ID), ['a'], { mode: 'query' }),
		{
			kind: 'embedding',
			vectors: encodeVectors([new Float32Array(DIMENSIONS).fill(0.5)]),
			dimensions: DIMENSIONS,
		},
		[new Float32Array(DIMENSIONS).fill(0.5)],
	],
	[
		'classifyText',
		PROMPT_GUARD_2_22M_ID,
		() => classifyText(local(PROMPT_GUARD_2_22M_ID), 'a'),
		{ kind: 'classifier', ...VERDICT },
		VERDICT,
	],
	[
		'transcribeSpeech',
		PARAKEET_TDT_V2_ID,
		() => transcribeSpeech(local(PARAKEET_TDT_V2_ID), new Float32Array(16_000).fill(0.1), 16_000),
		{ kind: 'stt', text: 'there' },
		expect.objectContaining({ text: 'there' }),
	],
];

beforeEach(() => {
	router.runLocalInference.mockReset();
});

describe('local model services', () => {
	it.each(CASES)('%s runs where the router says', async (_name, modelId, call, output, result) => {
		router.runLocalInference.mockImplementation(async (asked: LocalInference<unknown>) => {
			expect(asked.work().kind).toBe(output.kind);
			return asked.read(output);
		});
		await expect(call()).resolves.toEqual(result);
		expect(router.runLocalInference).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ modelId })
		);
	});
});
