/**
 * Which engine runs each catalog speech-to-text model, and over which files.
 *
 * Free of Electron and of the model store, because the engines are built inside
 * an ONNX host process (`runtime/onnx-host-entry.ts`) that has neither: the app
 * sends it a model id and a directory. `engines.ts` is the app's side.
 */

import { readFile } from 'node:fs/promises';
import * as path from 'path';

import {
	PARAKEET_TDT_V2_ID,
	WHISPER_BASE_EN_ID,
	WHISPER_BASE_ID,
	WHISPER_SMALL_ID,
} from '../../../shared/local-models/model-catalog';
import type { SpeechToTextEngine } from './engines';
import { ParakeetEngine, PARAKEET_MAX_SAMPLES } from './parakeet/engine';
import { WhisperEngine, WHISPER_MAX_SAMPLES } from './whisper/engine';
import { WHISPER_MULTILINGUAL_SPECIAL_TOKENS } from './whisper/tokenizer';

interface SpeechToTextBinding {
	/** The longest buffer one pass accepts, in samples at 16 kHz. */
	readonly maxSamples: number;
	/** Build the engine over the model's files. `file` resolves a catalog path. */
	create(file: (relative: string) => string, consumerId: string): Promise<SpeechToTextEngine>;
}

/**
 * The catalog files each engine loads, by their path inside the model
 * directory. Named here rather than inlined so the set a decode needs and the
 * set the catalog downloads can be compared at a glance when either changes.
 */
const BINDINGS: Readonly<Record<string, SpeechToTextBinding>> = Object.freeze({
	[PARAKEET_TDT_V2_ID]: {
		maxSamples: PARAKEET_MAX_SAMPLES,
		create: async (file, consumerId) =>
			new ParakeetEngine({
				preprocessorPath: file('nemo128.onnx'),
				encoderPath: file('encoder-model.int8.onnx'),
				decoderJointPath: file('decoder_joint-model.int8.onnx'),
				vocabText: await readFile(file('vocab.txt'), 'utf8'),
				consumerId,
			}),
	},
	[WHISPER_BASE_EN_ID]: {
		// One encoder pass covers a fixed 30 s window.
		maxSamples: WHISPER_MAX_SAMPLES,
		create: async (file, consumerId) =>
			new WhisperEngine({
				encoderPath: file('onnx/encoder_model.onnx'),
				decoderPath: file('onnx/decoder_model_merged_q4.onnx'),
				tokenizerJson: await readFile(file('tokenizer.json'), 'utf8'),
				consumerId,
			}),
	},
	[WHISPER_BASE_ID]: {
		maxSamples: WHISPER_MAX_SAMPLES,
		create: async (file, consumerId) =>
			new WhisperEngine({
				encoderPath: file('onnx/encoder_model.onnx'),
				decoderPath: file('onnx/decoder_model_merged_q4.onnx'),
				tokenizerJson: await readFile(file('tokenizer.json'), 'utf8'),
				specialTokens: WHISPER_MULTILINGUAL_SPECIAL_TOKENS,
				consumerId,
			}),
	},
	[WHISPER_SMALL_ID]: {
		maxSamples: WHISPER_MAX_SAMPLES,
		create: async (file, consumerId) =>
			new WhisperEngine({
				encoderPath: file('onnx/encoder_model.onnx'),
				decoderPath: file('onnx/decoder_model_merged_q4.onnx'),
				tokenizerJson: await readFile(file('tokenizer.json'), 'utf8'),
				geometry: { layers: 12, heads: 12, headDim: 64 },
				specialTokens: WHISPER_MULTILINGUAL_SPECIAL_TOKENS,
				consumerId,
			}),
	},
});

/** The longest buffer one pass accepts, or undefined when no engine runs the model. */
export function speechToTextMaxSamples(modelId: string): number | undefined {
	return hasSpeechToTextEngine(modelId) ? BINDINGS[modelId].maxSamples : undefined;
}

/** Whether this build has an engine for a catalog speech-to-text model. */
export function hasSpeechToTextEngine(modelId: string): boolean {
	return Object.prototype.hasOwnProperty.call(BINDINGS, modelId);
}

/** Build a model's engine over its install directory. Opens no graph yet. */
export function createSpeechToTextEngine(
	modelId: string,
	modelDir: string,
	consumerId: string
): Promise<SpeechToTextEngine> {
	if (!hasSpeechToTextEngine(modelId)) throw new Error(`No speech-to-text engine: ${modelId}`);
	return BINDINGS[modelId].create((file) => path.join(modelDir, file), consumerId);
}
