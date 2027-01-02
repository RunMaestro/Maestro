/**
 * What the app and an ONNX host process say to each other.
 *
 * Requests carry an id the response repeats. Tensors travel as plain
 * `{ dims, data }`: a native tensor has accessors and cannot be cloned.
 */

import type { LocalModelErrorCode } from '../errors';
import type { OnnxSessionOptions, OnnxTensor } from './onnx-types';

export type OnnxHostRequest =
	| {
			id: number;
			type: 'open';
			/** Names the graph in later `run` and `close` requests. */
			session: number;
			runtimeEntry: string;
			modelPath: string;
			options?: OnnxSessionOptions;
	  }
	| { id: number; type: 'run'; session: number; feeds: Record<string, OnnxTensor> }
	| { id: number; type: 'close'; session: number }
	| {
			id: number;
			type: 'speech-load';
			runtimeEntry: string;
			modelId: string;
			/** Absolute install directory of the model. */
			modelDir: string;
			consumerId: string;
	  }
	| {
			id: number;
			type: 'speech-transcribe';
			audio: Float32Array;
			language?: string;
			vocabulary?: readonly string[];
	  }
	/** Abort the `speech-transcribe` request with this id. Gets no response. */
	| { id: number; type: 'speech-cancel' };

export type OnnxHostResponse =
	| { id: number; type: 'opened'; inputNames: string[]; outputNames: string[] }
	| { id: number; type: 'result'; outputs: Record<string, OnnxTensor> }
	| { id: number; type: 'text'; text: string }
	| { id: number; type: 'done' }
	| {
			id: number;
			type: 'error';
			message: string;
			/** Present when the failure was already classified for a person. */
			classified?: { code: LocalModelErrorCode; recovery: string; consumerId: string };
	  };

/** A request before the host client numbers it. */
export type OnnxHostCall = DistributiveOmit<
	Exclude<OnnxHostRequest, { type: 'speech-cancel' }>,
	'id'
>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
