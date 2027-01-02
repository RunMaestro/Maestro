/**
 * The messages between the app and the llama host process.
 *
 * Plain data only: every message is structured-cloned across the process
 * boundary. Shared by `llama-host-client.ts` (the app side) and
 * `llama-host-entry.ts` (the host side), and importing nothing either side
 * could not load.
 */

import type {
	LlamaFailureStage,
	LlamaOpenRequest,
	LlamaTurnReply,
	LlamaTurnRequest,
} from './llama-text-session';

export type LlamaHostRequest =
	| ({ id: number; type: 'open'; runtimeSpecifier: string } & LlamaOpenRequest)
	| { id: number; type: 'grow-context'; contextTokens: number }
	| { id: number; type: 'turn'; request: LlamaTurnRequest }
	/** Abort the turn with this id. Answered by that turn, not by itself. */
	| { id: number; type: 'cancel' };

export interface LlamaHostFailure {
	stage: LlamaFailureStage;
	message: string;
	contextTokens?: number;
}

export type LlamaHostResponse =
	| { id: number; type: 'done' }
	| { id: number; type: 'reply'; reply: LlamaTurnReply }
	| { id: number; type: 'failed'; failure: LlamaHostFailure };

/** True for anything shaped like a host request. The host trusts nothing else. */
export function isLlamaHostRequest(value: unknown): value is LlamaHostRequest {
	if (!value || typeof value !== 'object') return false;
	const { id, type } = value as { id?: unknown; type?: unknown };
	return (
		typeof id === 'number' &&
		(type === 'open' || type === 'grow-context' || type === 'turn' || type === 'cancel')
	);
}

/** True for anything shaped like a host response. */
export function isLlamaHostResponse(value: unknown): value is LlamaHostResponse {
	if (!value || typeof value !== 'object') return false;
	const { id, type } = value as { id?: unknown; type?: unknown };
	return typeof id === 'number' && (type === 'done' || type === 'reply' || type === 'failed');
}
