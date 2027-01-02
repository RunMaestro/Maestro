/**
 * Which engine runs each catalog speech-to-text model.
 *
 * Parakeet and Whisper are different models with the same shape at this seam:
 * each opens a few ONNX graphs and transcribes a BUFFER of 16 kHz mono audio.
 * The inference lives beside this file (`parakeet/engine.ts`,
 * `whisper/engine.ts`) and `bindings.ts` is the one table that binds a catalog
 * model id to its engine, its files, and the longest buffer one pass accepts.
 * The engine itself runs in an ONNX host process, never in the app's.
 *
 * One table, because three consumers open these models (a voice session's
 * recogniser, the transcription wake word, a dictated clip) and they must not
 * disagree about which files make up a model. They reach it through the shared
 * pool in `speech-to-text.ts`, never directly.
 */

import { getLocalModel } from '../../../shared/local-models/model-catalog';
import type { LocalModelEntry } from '../../../shared/local-models/types';
import { LocalModelError } from '../errors';
import { isInstalled, modelDir } from '../model-store';
import type { OnnxModule } from '../runtime/onnx-types';
import { runtimeSetupLocation } from '../runtime/runtime-consumers';
import { speechToTextMaxSamples } from './bindings';
import { HostedSpeechToTextEngine } from './hosted-engine';

export { hasSpeechToTextEngine } from './bindings';

/** Options belong to one decode, never to the shared resident engine. */
export interface SpeechToTextDecodeOptions {
	/** Literal vocabulary hints, preserved for decoders that support them. */
	vocabulary?: readonly string[];
	language?: string;
	signal?: AbortSignal;
}

/** What a local recogniser provides: open, close, and transcribe one buffer. */
export interface SpeechToTextEngine {
	load(module: OnnxModule): Promise<void>;
	unload(): Promise<void>;
	/** Transcribe 16 kHz mono audio. Returns trimmed text, empty for nothing. */
	transcribe(audio: Float32Array, options?: SpeechToTextDecodeOptions): Promise<string>;
}

/** An installed speech-to-text model, ready to have its engine built. */
export interface InstalledSpeechToTextModel {
	entry: LocalModelEntry;
	/** The longest buffer one pass accepts, in samples at 16 kHz. */
	maxSamples: number;
	createEngine(): Promise<SpeechToTextEngine>;
}

/**
 * The installed files of a catalog speech-to-text model, or a classified
 * refusal.
 *
 * Checked on every load (not every call), with the store's cheap check
 * (manifest plus byte lengths), so a model deleted since the last run is named
 * as such instead of surfacing as an opaque ONNX Runtime open failure.
 */
export async function resolveInstalledSpeechToTextModel(
	modelId: string,
	consumerId: string
): Promise<InstalledSpeechToTextModel> {
	const entry = getLocalModel(modelId);
	const maxSamples = speechToTextMaxSamples(modelId);
	if (!entry || entry.kind !== 'stt' || maxSamples === undefined) {
		throw new LocalModelError(`"${modelId}" is not a local speech-to-text model.`, {
			code: 'model-unsupported',
			recovery: 'Choose a speech-to-text model from the Local Models catalog.',
			consumerId,
		});
	}
	if (entry.pending) {
		throw new LocalModelError(entry.pending, {
			code: 'model-unsupported',
			recovery: 'Use a qualified model from the Local Models catalog.',
			consumerId,
		});
	}
	if (!(await isInstalled(modelId))) {
		throw new LocalModelError(`${entry.displayName} is not downloaded.`, {
			code: 'model-not-installed',
			recovery: `Download it in ${runtimeSetupLocation(entry.runtime)}.`,
			consumerId,
		});
	}
	return {
		entry,
		maxSamples,
		createEngine: async () =>
			new HostedSpeechToTextEngine({ modelId, modelDir: modelDir(modelId), consumerId }),
	};
}
