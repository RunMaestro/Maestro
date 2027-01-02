/**
 * A speech-to-text engine that runs in an ONNX host process.
 *
 * The whole recogniser lives there, not just its graphs: audio goes in and text
 * comes out, so the per-token tensors never cross the process boundary and the
 * decode loop leaves the main thread. A host that dies fails the transcription
 * in flight; the next one loads the model again in a fresh process.
 */

import { isLocalModelError, LocalModelError, throwIfLocalModelCancelled } from '../errors';
import { nativeRuntimeImportSpecifier } from '../runtime/native-loader';
import { HostResident, OnnxHost } from '../runtime/onnx-host';
import type { SpeechToTextDecodeOptions, SpeechToTextEngine } from './engines';

export interface HostedSpeechToTextOptions {
	modelId: string;
	/** Absolute install directory of the model. */
	modelDir: string;
	/** Who is asking, so a classified failure can name its consumer. */
	consumerId: string;
}

export class HostedSpeechToTextEngine implements SpeechToTextEngine {
	private readonly host: OnnxHost;
	private resident: HostResident<void> | null = null;

	constructor(private readonly options: HostedSpeechToTextOptions) {
		this.host = new OnnxHost(options.modelId);
	}

	/** Start the host and load the model. The host opens the runtime itself. */
	async load(): Promise<void> {
		const runtimeEntry = await nativeRuntimeImportSpecifier('onnx');
		const resident = new HostResident(this.host, async (generation) => {
			await this.host.call(generation, { type: 'speech-load', runtimeEntry, ...this.options });
		});
		try {
			await resident.ready();
		} catch (error) {
			await resident.release();
			throw this.classified(error);
		}
		this.resident = resident;
	}

	async unload(): Promise<void> {
		const resident = this.resident;
		this.resident = null;
		await resident?.release();
	}

	async transcribe(audio: Float32Array, options: SpeechToTextDecodeOptions = {}): Promise<string> {
		const { signal, language, vocabulary } = options;
		throwIfLocalModelCancelled(signal, this.options.consumerId);
		let requestId: number | null = null;
		const onAbort = () => {
			if (requestId !== null) this.host.cancel(requestId);
		};
		signal?.addEventListener('abort', onAbort, { once: true });
		try {
			if (!this.resident) throw new Error('The model was asked to transcribe before it loaded.');
			const { generation } = await this.resident.ready();
			throwIfLocalModelCancelled(signal, this.options.consumerId);
			const response = await this.host.call(
				generation,
				{ type: 'speech-transcribe', audio, language, vocabulary },
				(id) => (requestId = id)
			);
			if (response.type !== 'text') throw new Error('The ONNX process returned no transcript.');
			return response.text;
		} catch (error) {
			throw this.classified(error);
		} finally {
			signal?.removeEventListener('abort', onAbort);
		}
	}

	private classified(error: unknown): LocalModelError {
		if (isLocalModelError(error)) return error;
		return new LocalModelError((error as Error).message, {
			code: 'generation-failed',
			recovery: 'Try again.',
			consumerId: this.options.consumerId,
			cause: error,
		});
	}
}
