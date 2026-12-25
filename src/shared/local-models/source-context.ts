/**
 * How much a task's source can read in one call.
 *
 * A long-input task (a Computer History digest, a Director's Notes synopsis)
 * sizes its input by the context its source runs at. Maestro knows that context
 * only for some sources, so this answers one question: may the call ask for
 * {@link LARGE_CONTEXT_TOKENS} and get it?
 */

import { getLocalModel } from './model-catalog';
import { MODEL_SERVER_ENDPOINT_ID } from './model-server';
import type { LocalModelEndpoint } from './endpoints';
import type { LocalModelAssignment } from './tasks';
import { POOL_ENDPOINT_ID } from './pool';

/**
 * The context a long-input call asks for when its source can hold it. Every
 * source {@link sourceHoldsLargeContext} accepts runs at least this much.
 */
export const LARGE_CONTEXT_TOKENS = 32_768;

/**
 * The context a long-input call is sized for when its source's context is
 * unknown: a server that runs at whatever it was started with.
 */
export const SMALL_CONTEXT_TOKENS = 4096;

/**
 * Whether the source runs at a context Maestro sets or knows, of at least
 * {@link LARGE_CONTEXT_TOKENS}:
 *
 * - a catalog model run in-process that was trained for it (the engine opens
 *   the context each call asks for);
 * - Maestro's model server (its catalog models run at 40,960);
 * - Ollama (sent `num_ctx` on every call).
 *
 * Anything else (LM Studio, llama-server or vLLM run by the user, a plain
 * OpenAI-compatible server, a Model Map slot, `off`) runs at a context Maestro
 * cannot see, so a caller sizes for {@link SMALL_CONTEXT_TOKENS}.
 */
export function sourceHoldsLargeContext(
	source: LocalModelAssignment,
	endpoints: readonly Pick<LocalModelEndpoint, 'id' | 'kind'>[]
): boolean {
	if (source.type === 'local') {
		return (getLocalModel(source.modelId)?.contextLength ?? 0) >= LARGE_CONTEXT_TOKENS;
	}
	if (source.type !== 'endpoint') return false;
	if (source.endpointId === MODEL_SERVER_ENDPOINT_ID) return true;
	if (source.endpointId === POOL_ENDPOINT_ID) {
		return (getLocalModel(source.model)?.contextLength ?? 0) >= LARGE_CONTEXT_TOKENS;
	}
	return endpoints.find((e) => e.id === source.endpointId)?.kind === 'ollama';
}
