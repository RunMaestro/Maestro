/**
 * An ONNX host process (the app's own binary run as Node, see `forkNodeChild`).
 *
 * Every ONNX graph Maestro runs is held by one of these and never by the app's
 * main process. ONNX Runtime can abort the process it runs in: on 2027-01-01 an
 * embedding batch asked for 2 GiB in one block, Electron's allocator refused by
 * trapping, and the whole app went down three times, from a worker thread. Here
 * the same abort ends this process, and the call that caused it fails.
 *
 * It serves two kinds of request. `open` / `run` / `close` are single graphs,
 * for callers that run a graph once per input. The `speech-*` requests hold a
 * whole recogniser: a Whisper decode feeds about 36 MB of attention cache back
 * into the graph for every token, which must not cross a process boundary.
 *
 * No Electron imports and no stores are reachable from here.
 */

import { isLocalModelError, LocalModelError } from '../errors';
import { createSpeechToTextEngine } from '../stt/bindings';
import type { SpeechToTextEngine } from '../stt/engines';
import { importNativeRuntimeEntry } from './native-loader';
import type { OnnxHostRequest, OnnxHostResponse } from './onnx-host-protocol';
import type { OnnxModule, OnnxSession, OnnxTensor } from './onnx-types';

let runtime: Promise<OnnxModule> | null = null;
/** Open graphs, each with its newest run: a graph must not be freed under one. */
const sessions = new Map<number, { graph: OnnxSession; lastRun: Promise<unknown> }>();
let speech: SpeechToTextEngine | null = null;
/** Abort controllers of transcriptions in flight, by request id. */
const transcriptions = new Map<number, AbortController>();

function loadRuntime(entry: string): Promise<OnnxModule> {
	runtime ??= importNativeRuntimeEntry(entry) as Promise<OnnxModule>;
	return runtime;
}

function tensorType(data: OnnxTensor['data']): 'int64' | 'int32' | 'bool' | 'float32' {
	if (data instanceof BigInt64Array) return 'int64';
	if (data instanceof Int32Array) return 'int32';
	if (data instanceof Uint8Array) return 'bool';
	return 'float32';
}

async function handle(
	request: Exclude<OnnxHostRequest, { type: 'speech-cancel' }>
): Promise<OnnxHostResponse> {
	const { id } = request;
	switch (request.type) {
		case 'open': {
			const ort = await loadRuntime(request.runtimeEntry);
			const graph = await ort.InferenceSession.create(request.modelPath, request.options);
			sessions.set(request.session, { graph, lastRun: Promise.resolve() });
			return {
				id,
				type: 'opened',
				inputNames: [...graph.inputNames],
				outputNames: [...graph.outputNames],
			};
		}
		case 'run': {
			const session = sessions.get(request.session);
			if (!session || !runtime) throw new Error('The ONNX graph is not open.');
			const { Tensor } = await runtime;
			const feeds = Object.fromEntries(
				Object.entries(request.feeds).map(([name, { data, dims }]) => [
					name,
					new Tensor(tensorType(data), data, dims),
				])
			);
			const run = session.graph.run(feeds);
			session.lastRun = run.catch(() => {});
			const result = await run;
			const outputs = Object.fromEntries(
				Object.entries(result).map(([name, { dims, data }]) => [name, { dims: [...dims], data }])
			);
			return { id, type: 'result', outputs };
		}
		case 'close': {
			const session = sessions.get(request.session);
			sessions.delete(request.session);
			await session?.lastRun;
			await session?.graph.release?.();
			return { id, type: 'done' };
		}
		case 'speech-load': {
			const ort = await loadRuntime(request.runtimeEntry);
			const engine = await createSpeechToTextEngine(
				request.modelId,
				request.modelDir,
				request.consumerId
			);
			await engine.load(ort);
			speech = engine;
			return { id, type: 'done' };
		}
		case 'speech-transcribe': {
			if (!speech) throw new Error('No speech-to-text model is loaded.');
			const controller = new AbortController();
			transcriptions.set(id, controller);
			try {
				const text = await speech.transcribe(request.audio, {
					...(request.language !== undefined ? { language: request.language } : {}),
					...(request.vocabulary ? { vocabulary: request.vocabulary } : {}),
					signal: controller.signal,
				});
				return { id, type: 'text', text };
			} finally {
				transcriptions.delete(id);
			}
		}
	}
}

function failure(id: number, error: unknown): OnnxHostResponse {
	return {
		id,
		type: 'error',
		message: error instanceof Error ? error.message : String(error),
		...(isLocalModelError(error) ? { classified: classify(error) } : {}),
	};
}

function classify({ code, recovery, consumerId }: LocalModelError) {
	return { code, recovery, consumerId };
}

process.on('message', (request: OnnxHostRequest) => {
	if (request.type === 'speech-cancel') {
		transcriptions.get(request.id)?.abort();
		return;
	}
	void handle(request)
		.catch((error: unknown) => failure(request.id, error))
		.then((response) => process.send?.(response));
});
// The app is gone: nothing is left to answer. Not `process.exit()`, which runs
// ONNX Runtime's native teardown and aborts there, leaving a crash report behind
// every quit with a model loaded.
process.once('disconnect', () => process.kill(process.pid, 'SIGKILL'));
