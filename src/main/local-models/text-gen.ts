/**
 * The Local Models text-generation service: one call, two kinds of source.
 *
 * Every consumer that wants a few hundred tokens of text (the voice Conductor
 * Brain, and the housekeeping tasks behind the task router) calls
 * {@link generateText} and names a source: a catalog model run in-process on
 * llama.cpp, or a model on a user-run endpoint (Ollama, LM Studio, any
 * OpenAI-compatible server). The caller gets the same result shape either way.
 *
 * **One local model is resident, app-wide.** A GGUF is a gigabyte or more of
 * RAM, and llama.cpp takes seconds to open one, so the model is loaded lazily,
 * held between calls, and freed after {@link DEFAULT_IDLE_UNLOAD_MS} of silence
 * by one shared {@link LocalTextEngine}. Voice and housekeeping go through the
 * same engine, so a tab name generated mid-conversation reuses the model the
 * Conductor already loaded instead of opening a second copy. Asking for a
 * different model unloads the resident one first: two at once is how a laptop
 * starts swapping.
 *
 * **The model never lives in the main process.** In the app it is held by the
 * llama host process (`runtime/llama-host-entry.ts`): node-llama-cpp reports a
 * model's size to V8 as external memory, and an 18.5 GB model held in main
 * pinned main's heap at V8's global limit and kept it in back-to-back full
 * garbage collections. Idle unload ends that process.
 *
 * **Calls are serialized.** The context has one sequence, and a second turn
 * started while the first holds it fails with "No sequences left". A queue in
 * front of the engine turns that crash into a short wait.
 *
 * **A model the Maestro model server already holds is used there.** When the
 * server is running with a local model loaded, a call for that model goes to
 * the server instead of opening a second copy in-process (and drops an
 * in-process copy left from before), because two copies of the same weights in
 * memory is the failure the one-resident-model rule exists to prevent. The
 * server is only used when it is ALREADY up with the model loaded: a local
 * assignment never starts it.
 *
 * **A source that cannot run fails as itself.** A missing model, a runtime that
 * will not load, or an endpoint that is down throws a classified error naming
 * it. Nothing in here reaches for a different model or a cloud agent: that
 * would spend resources (or money) the user did not choose to spend.
 */

import { getLocalModel, localModelGgufFile } from '../../shared/local-models/model-catalog';
import { MODEL_SERVER_AGENT_MIN_CONTEXT } from '../../shared/local-models/model-server';
import { modelsSettingsLocation } from '../../shared/local-models/settings-location';
import { extractJsonObject } from '../../shared/jsonUtils';
import { createKeyedWriteQueue } from '../../shared/keyedWriteQueue';
import { beginSleepAwareSpan, sleepAwareElapsedMs } from '../utils/sleep-tracker';
import { chatWithLocalModelEndpoint } from './endpoint-service';
import { runLocalInference } from './pool/pool-router';
import { endpointChat, type EndpointChatMessage, type EndpointChatResult } from './endpoint-client';
import {
	isLocalModelCancelled,
	LocalModelError,
	localModelCancelledError,
	throwIfLocalModelCancelled,
} from './errors';
import { isInstalled, modelFilePath } from './model-store';
import { LlamaHostClient } from './runtime/llama-host-client';
import {
	isLlamaSessionFailure,
	LlamaTextSession,
	LOCAL_TEXT_CONTEXT_TOKENS,
	type LlamaModule,
	type LlamaTextHost,
	type LlamaTurnReply,
	type LlamaTurnRequest,
} from './runtime/llama-text-session';
import { loadLocalRuntime } from './runtime/load-runtime';
import { nativeRuntimeImportSpecifier } from './runtime/native-loader';
import { runtimeSetupLocation } from './runtime/runtime-consumers';
import { loadedModelServerTarget } from './server/server-endpoint';
import { ownModelId, type LocalModelSource } from './sources';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Where the text comes from. */
export type TextGenSource = LocalModelSource;

export interface GenerateTextRequest {
	source: TextGenSource;
	prompt: string;
	system?: string;
	maxTokens: number;
	/**
	 * Sampling temperature. Defaults to 0: housekeeping output should be
	 * reproducible, and a bad answer that cannot be reproduced cannot be fixed.
	 */
	temperature?: number;
	/**
	 * A JSON Schema the reply must satisfy. A local model is grammar-constrained
	 * to it (structurally unable to emit anything else); an endpoint is sent it as
	 * a response format.
	 */
	jsonSchema?: Record<string, unknown>;
	signal?: AbortSignal;
	/**
	 * The context this call needs, in tokens: prompt, system prompt, and reply.
	 * Without it a local model runs at {@link LOCAL_TEXT_CONTEXT_TOKENS}. With
	 * it, the resident model's context grows to fit (up to what the model
	 * supports), and an Ollama endpoint is sent it as `num_ctx`. Maestro's
	 * model server and other servers run at the context they were started with.
	 */
	contextTokens?: number;
	/** It can run hours late, so a pool member that lets it down leaves it waiting for power. */
	waitsForPower?: boolean;
	/** Told the Maestro Pool member that ran it. Not called when this computer did. */
	onMember?: (name: string) => void;
}

export interface GenerateTextResult {
	text: string;
	/**
	 * The reply parsed as JSON, present only when `jsonSchema` was given AND the
	 * reply parsed. Schema-valid is not guaranteed for an endpoint (servers vary
	 * in how strictly they honor a response format), so a caller still validates.
	 */
	json?: unknown;
	source: TextGenSource;
	/**
	 * Set when the Maestro model server answered for a local source, because it
	 * already held the model. The source stays the one that was asked for; this
	 * is where the work ran, for a caller that records it.
	 */
	servedByModelServer?: true;
	/** Wall time of the call with machine sleep removed. Includes a cold load. */
	durationMs: number;
	tokensIn?: number;
	tokensOut?: number;
}

/**
 * Generate text from a local model or an endpoint. A model Maestro runs itself
 * runs on whichever of the user's machines should run it (`pool-router.ts`).
 *
 * Throws a {@link LocalModelError} for a local source and a
 * `LocalModelEndpointError` for an endpoint; both carry a message written for a
 * person and a code a caller can switch on.
 */
export async function generateText(request: GenerateTextRequest): Promise<GenerateTextResult> {
	const { source, prompt, system, maxTokens, jsonSchema, signal } = request;
	const modelId = ownModelId(source);
	if (modelId === null) return generateTextHere(request);
	const span = beginSleepAwareSpan();
	// The model server always runs at this context, so a member must open as much.
	const contextTokens =
		request.contextTokens ??
		(source.type === 'endpoint' ? MODEL_SERVER_AGENT_MIN_CONTEXT : undefined);
	return runLocalInference<GenerateTextResult>({
		modelId,
		consumerId: CONSUMER_ID,
		signal,
		waitsForPower: request.waitsForPower,
		onMember: request.onMember,
		runHere: () => generateTextHere(request),
		work: () => ({
			kind: 'text-gen',
			prompt,
			...(system ? { system } : {}),
			maxTokens,
			temperature: request.temperature ?? 0,
			...(jsonSchema ? { jsonSchema } : {}),
			...(contextTokens !== undefined ? { contextTokens } : {}),
		}),
		read: (output) =>
			output.kind === 'text-gen' ? toResult(request, output, sleepAwareElapsedMs(span)) : null,
	});
}

/** {@link generateText} without the pool: what a member runs for another computer. */
export async function generateTextHere(request: GenerateTextRequest): Promise<GenerateTextResult> {
	const span = beginSleepAwareSpan();
	const temperature = request.temperature ?? 0;
	const { source } = request;

	const chatRequest = {
		messages: [
			...(request.system ? [{ role: 'system' as const, content: request.system }] : []),
			{ role: 'user' as const, content: request.prompt },
		] satisfies EndpointChatMessage[],
		maxTokens: request.maxTokens,
		temperature,
		...(request.jsonSchema ? { jsonSchema: request.jsonSchema } : {}),
		...(request.signal ? { signal: request.signal } : {}),
		...(request.contextTokens !== undefined ? { contextTokens: request.contextTokens } : {}),
	};

	let reply: LocalTextReply;
	let servedByModelServer = false;
	if (source.type === 'local') {
		const served = await loadedModelServerTarget(source.modelId);
		if (served) {
			servedByModelServer = true;
			// The server's copy is the one to use; an in-process copy is the second.
			void getLocalTextEngine().unload(source.modelId);
			reply = chatReply(
				await endpointChat(served.endpoint, {
					...chatRequest,
					apiKey: served.apiKey,
					model: source.modelId,
					// The in-process engine answers with no reasoning segment; so does this.
					disableThinking: true,
				})
			);
		} else {
			reply = await getLocalTextEngine().generate(source.modelId, {
				prompt: request.prompt,
				system: request.system,
				maxTokens: request.maxTokens,
				temperature,
				jsonSchema: request.jsonSchema,
				signal: request.signal,
				...(request.contextTokens !== undefined ? { contextTokens: request.contextTokens } : {}),
			});
		}
	} else {
		reply = chatReply(
			await chatWithLocalModelEndpoint(source.endpointId, { ...chatRequest, model: source.model })
		);
	}

	return {
		...toResult(request, reply, sleepAwareElapsedMs(span)),
		...(servedByModelServer ? { servedByModelServer: true as const } : {}),
	};
}

function toResult(
	{ source, jsonSchema }: GenerateTextRequest,
	reply: LocalTextReply,
	durationMs: number
): GenerateTextResult {
	const json = jsonSchema ? parseJsonReply(reply.text) : undefined;
	return {
		text: reply.text,
		...(json !== undefined ? { json } : {}),
		source,
		durationMs,
		...(reply.tokensIn !== undefined ? { tokensIn: reply.tokensIn } : {}),
		...(reply.tokensOut !== undefined ? { tokensOut: reply.tokensOut } : {}),
	};
}

function chatReply(result: EndpointChatResult): LocalTextReply {
	return {
		text: result.content,
		tokensIn: result.usage?.promptTokens,
		tokensOut: result.usage?.completionTokens,
	};
}

/**
 * Parse a reply as JSON: the whole text first (any root type), then the first
 * object inside prose or a code fence, which is how an unconstrained model
 * answers however it is told.
 */
function parseJsonReply(text: string): unknown {
	try {
		return JSON.parse(text.trim());
	} catch {
		return extractJsonObject(text) ?? undefined;
	}
}

// ---------------------------------------------------------------------------
// The shared local engine
// ---------------------------------------------------------------------------

/**
 * How long a local model stays resident after the last call.
 *
 * Five minutes is longer than a pause in a conversation and shorter than a
 * coffee break, which is the line this timer is trying to draw: warm within a
 * burst of work, cold between them.
 */
export const DEFAULT_IDLE_UNLOAD_MS = 5 * 60_000;

/**
 * Small context: a roster, a tab transcript excerpt, one request. Never a
 * codebase. Exported for a caller that must refuse an input too long to fit
 * (the System One local judge) instead of handing it over. It is also the
 * floor: a call that asks for more (`contextTokens`) grows the context, and a
 * call never gets less.
 */
export { LOCAL_TEXT_CONTEXT_TOKENS };

/**
 * The context to open for a call that asked for `requested` tokens on
 * `modelId`: never under {@link LOCAL_TEXT_CONTEXT_TOKENS}, never past the
 * context the model was trained for (the catalog's `contextLength`).
 */
export function localTextContextFor(modelId: string, requested: number | undefined): number {
	if (requested === undefined || !(requested > LOCAL_TEXT_CONTEXT_TOKENS)) {
		return LOCAL_TEXT_CONTEXT_TOKENS;
	}
	const limit = getLocalModel(modelId)?.contextLength ?? LOCAL_TEXT_CONTEXT_TOKENS;
	return Math.max(LOCAL_TEXT_CONTEXT_TOKENS, Math.min(Math.floor(requested), limit));
}

/** Who the core names when a runtime failure reaches a caller. */
const CONSUMER_ID = 'local-models:text-gen';

/** The one queue key: there is one resident model, so there is one line. */
const ENGINE_QUEUE_KEY = 'llama';

/** One turn's options, after `generateText` has applied its defaults. */
export interface LocalTextOptions extends LlamaTurnRequest {
	signal?: AbortSignal;
	/** See {@link GenerateTextRequest.contextTokens}. */
	contextTokens?: number;
}

export type LocalTextReply = LlamaTurnReply;

export interface LocalTextEngineOptions {
	/** Idle time before the resident model is freed. 0 keeps it loaded forever. */
	idleUnloadMs?: number;
	/**
	 * Injected in tests; production goes through `native-loader.ts`. Given
	 * without `host`, the model runs in this process on the injected runtime.
	 */
	loadRuntime?: typeof loadLocalRuntime;
	/** Injected in tests; production resolves an installed catalog GGUF. */
	resolveModelPath?: (modelId: string) => Promise<string>;
	/**
	 * Where the model runs. Defaults to the llama host process under Electron
	 * (see `runtime/llama-host-entry.ts` for why), and to this process where
	 * there is no Electron to fork it from (the on-device E2E suites).
	 */
	host?: LlamaTextHost;
}

/**
 * The installed GGUF for a catalog text-generation model, or a classified refusal.
 *
 * Checked on every load (not every turn), with the store's cheap check (manifest
 * plus byte lengths, never a re-hash), so a model deleted or half-downloaded
 * since the last run is named as such instead of surfacing as an opaque
 * llama.cpp open failure.
 */
export async function resolveInstalledTextModelPath(modelId: string): Promise<string> {
	const entry = getLocalModel(modelId);
	const gguf = entry ? localModelGgufFile(entry) : undefined;
	if (!entry || !gguf) {
		throw new LocalModelError(`"${modelId}" is not a local text-generation model.`, {
			code: 'model-unsupported',
			recovery: 'Choose a text-generation model from the Local Models catalog.',
			consumerId: CONSUMER_ID,
		});
	}
	if (!(await isInstalled(modelId))) {
		throw new LocalModelError(`${entry.displayName} is not downloaded.`, {
			code: 'model-not-installed',
			recovery: `Download it in ${runtimeSetupLocation('llama')}.`,
			consumerId: CONSUMER_ID,
		});
	}
	return modelFilePath(modelId, gguf.path);
}

/**
 * True in the Electron main process, the only place a utilityProcess can be
 * forked from. Plain Node (vitest, the E2E suites) runs the model in-process.
 */
function canForkLlamaHost(): boolean {
	return (process as { type?: string }).type === 'browser';
}

/**
 * Holds the one resident llama model and runs turns against it, one at a time.
 *
 * The model itself lives in a {@link LlamaTextHost}: the llama host process in
 * the app, so its memory never counts against the main process's V8 heap. This
 * class owns everything around it: the queue, the idle unload, which model is
 * installed where, and the words a person reads when something fails.
 *
 * Exported for tests and for consumers that need to inject one (the voice
 * provider's tests); production code shares {@link getLocalTextEngine}.
 */
export class LocalTextEngine {
	private readonly idleUnloadMs: number;
	private readonly loadRuntime: typeof loadLocalRuntime;
	private readonly resolveModelPath: (modelId: string) => Promise<string>;
	private readonly host: LlamaTextHost;
	private readonly queue = createKeyedWriteQueue();

	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	/**
	 * Bumped when a turn STARTS. An idle unload captures it when scheduled and
	 * does nothing if it moved, so a timer that fired just as a new turn began
	 * cannot free the model out from under that turn's follow-up.
	 */
	private useToken = 0;

	constructor(options: LocalTextEngineOptions = {}) {
		this.idleUnloadMs = options.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS;
		this.loadRuntime = options.loadRuntime ?? loadLocalRuntime;
		this.resolveModelPath = options.resolveModelPath ?? resolveInstalledTextModelPath;
		const loadModule = () => this.loadRuntime<LlamaModule>('llama', CONSUMER_ID);
		this.host =
			options.host ??
			(options.loadRuntime === undefined && canForkLlamaHost()
				? new LlamaHostClient({
						// Validated and classified here, where the loader remembers a
						// failure for the capability gate; imported again by the host.
						prepareRuntime: async () => {
							await loadModule();
							return nativeRuntimeImportSpecifier('llama');
						},
					})
				: new LlamaTextSession(loadModule));
	}

	/** The id of the resident model, or null when nothing is loaded. */
	get loadedModelId(): string | null {
		return this.host.loadedModelId;
	}

	/** Run one turn on `modelId`, loading it (and unloading any other) first. */
	async generate(modelId: string, options: LocalTextOptions): Promise<LocalTextReply> {
		throwIfCancelled(options.signal);
		return this.queue.enqueue(ENGINE_QUEUE_KEY, async () => {
			// It may have waited behind another turn; the caller may have gone.
			throwIfCancelled(options.signal);
			this.useToken++;
			this.clearIdleTimer();
			try {
				await this.ensureLoaded(modelId, localTextContextFor(modelId, options.contextTokens));
				const { signal, contextTokens: _contextTokens, ...turn } = options;
				try {
					return await this.host.turn(turn, signal);
				} catch (error) {
					if (signal?.aborted) throw cancelledError();
					throw this.classify(modelId, error);
				}
			} finally {
				// Restarted after every turn, not before: the clock runs from the last
				// request, not from the start of a slow inference.
				this.scheduleIdleUnload();
			}
		});
	}

	/**
	 * Free the resident model now. With `modelId`, only when that model is the
	 * resident one, so one consumer tearing down cannot evict another's model.
	 * Waits for an in-flight turn rather than disposing under it.
	 */
	unload(modelId?: string): Promise<void> {
		return this.queue.enqueue(ENGINE_QUEUE_KEY, async () => {
			if (modelId !== undefined && this.host.loadedModelId !== modelId) return;
			this.clearIdleTimer();
			await this.host.unload();
		});
	}

	// -- Internals -----------------------------------------------------------

	private async ensureLoaded(modelId: string, contextTokens: number): Promise<void> {
		if (this.host.loadedModelId === modelId) {
			try {
				await this.host.growContext(contextTokens);
			} catch (error) {
				throw this.classify(modelId, error);
			}
			return;
		}
		// One resident model: free the old one before opening the next, never after.
		await this.host.unload();
		// Throws a classified refusal of its own (model-unsupported,
		// model-not-installed); it passes through untouched, and so does a runtime
		// that will not load (runtime-unavailable) from inside `open`.
		const modelPath = await this.resolveModelPath(modelId);
		try {
			await this.host.open({ modelId, modelPath, contextTokens });
		} catch (error) {
			throw this.classify(modelId, error);
		}
	}

	/** A host failure, worded for a person. Anything else passes through. */
	private classify(modelId: string, error: unknown): unknown {
		if (!isLlamaSessionFailure(error)) return error;
		const label = modelLabel(modelId);
		switch (error.stage) {
			case 'cancelled':
				return cancelledError();
			case 'open':
				return new LocalModelError(`${label} could not be opened.`, {
					code: 'generation-failed',
					recovery: `Verify or re-download it in ${runtimeSetupLocation('llama')}.`,
					consumerId: CONSUMER_ID,
					cause: error,
				});
			case 'context':
				return new LocalModelError(
					`${label} could not open a ${error.contextTokens ?? 'larger'}-token context.`,
					{
						code: 'generation-failed',
						recovery: 'Free some memory, or assign a smaller model to this task.',
						consumerId: CONSUMER_ID,
						cause: error,
					}
				);
			case 'turn':
				return new LocalModelError(`${label} failed on this request: ${error.message}`, {
					code: 'generation-failed',
					recovery: `Try again. If it keeps failing, verify the model in ${modelsSettingsLocation('library')}.`,
					consumerId: CONSUMER_ID,
					cause: error,
				});
		}
	}

	private scheduleIdleUnload(): void {
		this.clearIdleTimer();
		if (this.idleUnloadMs <= 0 || !this.host.loadedModelId) return;
		const token = this.useToken;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null;
			void this.queue.enqueue(ENGINE_QUEUE_KEY, async () => {
				if (this.useToken !== token) return;
				await this.host.unload();
			});
		}, this.idleUnloadMs);
		// The timer must never be the reason the app stays alive.
		this.idleTimer.unref?.();
	}

	private clearIdleTimer(): void {
		if (!this.idleTimer) return;
		clearTimeout(this.idleTimer);
		this.idleTimer = null;
	}
}

let sharedEngine: LocalTextEngine | null = null;

/** The app-wide engine every local text consumer shares. */
export function getLocalTextEngine(): LocalTextEngine {
	sharedEngine ??= new LocalTextEngine();
	return sharedEngine;
}

/** Tests only: replace (or with null, forget) the shared engine. */
export function __setLocalTextEngine(engine: LocalTextEngine | null): void {
	sharedEngine = engine;
}

/** True when an error from {@link generateText} means the caller cancelled. */
export const isTextGenCancelled = isLocalModelCancelled;

function modelLabel(modelId: string): string {
	return getLocalModel(modelId)?.displayName ?? modelId;
}

function cancelledError(): LocalModelError {
	return localModelCancelledError(CONSUMER_ID);
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
	throwIfLocalModelCancelled(signal, CONSUMER_ID);
}
