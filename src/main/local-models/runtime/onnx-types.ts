/**
 * The ONNX Runtime surface the local speech-to-text engines use, structurally.
 *
 * Declared rather than imported: `onnxruntime-node` is a downloaded runtime, so
 * a static import would make it a build dependency and defeat the whole reason
 * it is fetched on demand. Whisper and Parakeet both ride this one declaration,
 * so a dtype one engine needs (Parakeet's int32 `targets`) is added once rather
 * than to a private copy that the other engine then drifts from.
 */

import { isMacOS } from '../../../shared/platformDetection';

export type OnnxTensorData = Float32Array | BigInt64Array | Int32Array | Uint8Array;

export interface OnnxTensor {
	readonly dims: readonly number[];
	readonly data: OnnxTensorData;
}

export interface OnnxSession {
	readonly inputNames: readonly string[];
	readonly outputNames: readonly string[];
	run(feeds: Record<string, OnnxTensor>): Promise<Record<string, OnnxTensor>>;
	release?(): Promise<void>;
}

export interface OnnxModule {
	InferenceSession: { create(path: string, options?: OnnxSessionOptions): Promise<OnnxSession> };
	Tensor: new (
		type: 'float32' | 'int64' | 'int32' | 'bool',
		data: OnnxTensorData,
		dims: readonly number[]
	) => OnnxTensor;
}

/** CPU allocation supported by the downloaded Node.js binding. */
export interface OnnxSessionOptions {
	extra?: Record<string, unknown>;
	intraOpNumThreads: number;
	interOpNumThreads: number;
	executionMode: 'sequential';
	enableCpuMemArena?: boolean;
	enableMemPattern?: boolean;
}

/**
 * V8 CPU sampling can interrupt a KleidiAI SME kernel on Apple Silicon. Its
 * signal handler then executes a non-streaming SIMD instruction and SIGILLs.
 * Select ordinary MLAS kernels at session creation, before any profiler starts.
 * This also protects voice graphs while keeping CPU attribution in traces.
 */
export const ONNX_SESSION_OPTIONS = Object.freeze(
	isMacOS() && process.arch === 'arm64'
		? { extra: Object.freeze({ mlas: Object.freeze({ disable_kleidiai: '1' }) }) }
		: {}
);

/**
 * The memory policy for a graph whose input shape changes from run to run (the
 * text encoders). Every allocation is made at its own size and freed after use.
 *
 * Electron replaces malloc with PartitionAlloc, which cannot serve one block of
 * 2 GiB and aborts the whole app instead of failing the call, so no `catch` and
 * no worker boundary contains it. Two ONNX Runtime defaults reach that size on
 * runs that need far less: the CPU arena doubles on every growth, and the
 * memory pattern plans a repeated shape as one contiguous block. Both must be
 * off: with only the arena off, the second run of a large shape still aborts.
 * It also stops a resident encoder from holding its largest run's memory.
 */
export const VARIABLE_SHAPE_ONNX_SESSION_OPTIONS = Object.freeze({
	...ONNX_SESSION_OPTIONS,
	enableCpuMemArena: false,
	enableMemPattern: false,
});

/** One bounded CPU policy for every local STT graph, regardless of consumer. */
export const SPEECH_ONNX_SESSION_OPTIONS = Object.freeze({
	...ONNX_SESSION_OPTIONS,
	intraOpNumThreads: 2,
	interOpNumThreads: 1,
	executionMode: 'sequential' as const,
});

/**
 * The CPU policy for a graph that runs on every audio frame for as long as a
 * listener is open (the wake word's mel, embedding and classifier graphs).
 *
 * One intra-op thread, so there is no thread pool at all. ONNX Runtime's default
 * pool has one worker per core, and each worker spin-waits after every run. On a
 * graph that runs every 80 ms, the spin never ends: on an 18-core machine three
 * idle wake graphs held about one and a half cores busy while nobody spoke.
 * These graphs are tiny, so one thread finishes each run well inside its frame.
 */
export const ALWAYS_ON_ONNX_SESSION_OPTIONS: OnnxSessionOptions = Object.freeze({
	...ONNX_SESSION_OPTIONS,
	intraOpNumThreads: 1,
	interOpNumThreads: 1,
	executionMode: 'sequential' as const,
});
