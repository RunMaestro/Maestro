/**
 * The llama host process (runs inside an Electron utilityProcess).
 *
 * Holds the one resident llama model for the Local Models text engine, so the
 * model never lives in the app's main process. Two reasons, both found in the
 * field:
 *
 *   1. node-llama-cpp reports a loaded model's size to V8 as external memory.
 *      V8 caps a heap's total (JS heap plus external) at a fixed multiple of its
 *      JS heap limit, so an 18.5 GB model in main pinned main at that cap and V8 ran
 *      back-to-back full garbage collections for as long as the model stayed
 *      loaded (150-340% CPU, 157 major GCs in 32 s, 2026-12-07). Here the
 *      accounting lands on this process's heap, which holds almost no
 *      JavaScript and allocates little, so it collects about once per 15 s
 *      even mid-generation (measured with the same 18.5 GB model). Raising
 *      the cap is not the fix: Electron holds every JS heap at 4 GB, and a
 *      utilityProcess ignores V8 flags passed as `execArgv`.
 *   2. A llama.cpp crash ends this process, not the app.
 *
 * No Electron imports and no stores are reachable from here: the runtime entry
 * and the model path arrive in the request, resolved by the app.
 */

import { importNativeRuntimeEntry } from './native-loader';
import {
	isLlamaHostRequest,
	type LlamaHostRequest,
	type LlamaHostResponse,
} from './llama-host-protocol';
import { isLlamaSessionFailure, LlamaTextSession, type LlamaModule } from './llama-text-session';

interface ParentPort {
	on(event: 'message', listener: (event: { data: unknown }) => void): void;
	postMessage(message: LlamaHostResponse): void;
}

/**
 * The host's message handler, around one {@link LlamaTextSession}. Exported so
 * tests can drive the real handler through a stand-in process.
 *
 * @param importModule Imports the runtime by the specifier an `open` carries.
 * @param post Sends a response back to the app.
 */
export function createLlamaHostHandler(
	importModule: (specifier: string) => Promise<unknown>,
	post: (response: LlamaHostResponse) => void
): (message: unknown) => void {
	/** The runtime to import, by specifier; the app sends it on every open. */
	let runtimeSpecifier: string | null = null;
	const session = new LlamaTextSession(async () => {
		if (!runtimeSpecifier) throw new Error('The llama host was not told which runtime to load.');
		return (await importModule(runtimeSpecifier)) as LlamaModule;
	});
	/** Abort controllers of turns in flight, by request id. */
	const turns = new Map<number, AbortController>();

	async function handle(
		request: Exclude<LlamaHostRequest, { type: 'cancel' }>
	): Promise<LlamaHostResponse> {
		try {
			switch (request.type) {
				case 'open':
					runtimeSpecifier = request.runtimeSpecifier;
					await session.open({
						modelId: request.modelId,
						modelPath: request.modelPath,
						contextTokens: request.contextTokens,
					});
					return { id: request.id, type: 'done' };
				case 'grow-context':
					await session.growContext(request.contextTokens);
					return { id: request.id, type: 'done' };
				case 'turn': {
					const controller = new AbortController();
					turns.set(request.id, controller);
					try {
						const reply = await session.turn(request.request, controller.signal);
						return { id: request.id, type: 'reply', reply };
					} finally {
						turns.delete(request.id);
					}
				}
			}
		} catch (error) {
			return {
				id: request.id,
				type: 'failed',
				failure: isLlamaSessionFailure(error)
					? {
							stage: error.stage,
							message: error.message,
							...(error.contextTokens !== undefined ? { contextTokens: error.contextTokens } : {}),
						}
					: // The runtime import itself: the app validated it first, so this is
						// rare, and it is reported as the open it broke.
						{ stage: 'open', message: error instanceof Error ? error.message : String(error) },
			};
		}
	}

	return (message: unknown) => {
		if (!isLlamaHostRequest(message)) return;
		if (message.type === 'cancel') {
			turns.get(message.id)?.abort();
			return;
		}
		void handle(message).then(post);
	};
}

// utilityProcess exposes its channel on process.parentPort (absent under test).
const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
if (parentPort) {
	const onMessage = createLlamaHostHandler(importNativeRuntimeEntry, (response) =>
		parentPort.postMessage(response)
	);
	parentPort.on('message', (event) => onMessage(event.data));
}
