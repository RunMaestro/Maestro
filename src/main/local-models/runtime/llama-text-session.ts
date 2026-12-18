/**
 * One resident llama model and the turns run against it.
 *
 * This is the half of the Local Models text engine that touches node-llama-cpp.
 * It runs in the llama host process in production (`llama-host-entry.ts`), and
 * in the calling process where there is no Electron to fork a host from (the
 * on-device E2E suites, unit tests). `text-gen.ts` owns everything around it:
 * the queue, the idle unload, model resolution, and the words a person reads.
 *
 * It imports nothing from Electron and no store, so the host process can load it.
 *
 * Failures are thrown as {@link LlamaSessionFailure}, tagged with the stage that
 * failed. The session does not word them: `text-gen.ts` turns a stage into a
 * classified `LocalModelError`, the same way whichever process ran the session.
 */

import { LLAMA_CHAT_WRAPPER_OPTIONS, LLAMA_GET_OPTIONS } from './llama-options';

/**
 * Small context: a roster, a tab transcript excerpt, one request. Never a
 * codebase. It is also the floor: a call that asks for more grows the context,
 * and a call never gets less. Re-exported by `text-gen.ts`.
 */
export const LOCAL_TEXT_CONTEXT_TOKENS = 4096;

/** One turn, as the session runs it. Plain data: it crosses a process boundary. */
export interface LlamaTurnRequest {
	prompt: string;
	system?: string;
	maxTokens: number;
	temperature: number;
	jsonSchema?: Record<string, unknown>;
}

export interface LlamaTurnReply {
	text: string;
	tokensIn?: number;
	tokensOut?: number;
}

export interface LlamaOpenRequest {
	modelId: string;
	modelPath: string;
	/** Tokens the first context opens at. */
	contextTokens: number;
}

/**
 * Where a llama model runs. {@link LlamaTextSession} is one (in this process);
 * the llama host client is the other (in the host process). The engine in
 * `text-gen.ts` serializes every call, so no implementation sees two at once.
 */
export interface LlamaTextHost {
	/** The id of the resident model, or null when nothing is loaded. */
	readonly loadedModelId: string | null;
	/** Open a model, freeing any resident one first. */
	open(request: LlamaOpenRequest): Promise<void>;
	/** Grow the resident model's context to at least `contextTokens`. */
	growContext(contextTokens: number): Promise<void>;
	turn(request: LlamaTurnRequest, signal?: AbortSignal): Promise<LlamaTurnReply>;
	/** Free the resident model. Never throws. */
	unload(): Promise<void>;
}

/** Which step failed. `text-gen.ts` words each one. */
export type LlamaFailureStage = 'open' | 'context' | 'turn' | 'cancelled';

/** A session failure: the stage, and the underlying message. */
export class LlamaSessionFailure extends Error {
	readonly stage: LlamaFailureStage;
	/** For `context`: the size that could not be opened. */
	readonly contextTokens?: number;

	constructor(
		stage: LlamaFailureStage,
		message: string,
		options: { contextTokens?: number; cause?: unknown } = {}
	) {
		super(message);
		this.name = 'LlamaSessionFailure';
		this.stage = stage;
		if (options.contextTokens !== undefined) this.contextTokens = options.contextTokens;
		if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
	}
}

export function isLlamaSessionFailure(error: unknown): error is LlamaSessionFailure {
	return error instanceof LlamaSessionFailure;
}

// ---------------------------------------------------------------------------
// The node-llama-cpp surface, structurally
// ---------------------------------------------------------------------------

interface LlamaGrammar {
	readonly _grammar?: unknown;
}

interface LlamaTokenMeter {
	usedInputTokens?: unknown;
	usedOutputTokens?: unknown;
}

interface LlamaContextSequence {
	tokenMeter?: LlamaTokenMeter;
	/** Hands the sequence back to its context. Async: it waits on the context lock. */
	dispose?(): Promise<void> | void;
}

interface LlamaChatSessionInstance {
	prompt(text: string, options?: Record<string, unknown>): Promise<string>;
	dispose?(): Promise<void> | void;
}

interface LlamaContextInstance {
	/** The size it opened at; with a `{ min, max }` request, what fit in memory. */
	readonly contextSize?: number;
	getSequence(): unknown;
	dispose?(): Promise<void> | void;
}

interface LlamaModelInstance {
	createContext(options?: Record<string, unknown>): Promise<LlamaContextInstance>;
	dispose?(): Promise<void> | void;
}

interface LlamaInstance {
	loadModel(options: { modelPath: string }): Promise<LlamaModelInstance>;
	createGrammarForJsonSchema(schema: unknown): Promise<LlamaGrammar>;
}

/** The node-llama-cpp module, as far as this session uses it. */
export interface LlamaModule {
	getLlama(options?: Record<string, unknown>): Promise<LlamaInstance>;
	LlamaChatSession: new (options: Record<string, unknown>) => LlamaChatSessionInstance;
	/** The chat format for a model. Optional: a session picks its own without it. */
	resolveChatWrapper?(model: LlamaModelInstance, options: Record<string, unknown>): unknown;
}

/** Everything one resident model holds, so unloading is one object to drop. */
interface LoadedModel {
	modelId: string;
	model: LlamaModelInstance;
	context: LlamaContextInstance;
	/** Tokens `context` holds. Grows when a call asks for more; never shrinks while loaded. */
	contextSize: number;
	ChatSession: LlamaModule['LlamaChatSession'];
	/**
	 * The model's chat format with reasoning switched off (see
	 * `LLAMA_CHAT_WRAPPER_OPTIONS`), resolved once per load. Undefined when the
	 * binding cannot resolve one; the session then picks its default.
	 */
	chatWrapper: unknown;
	/** Compile a JSON-schema grammar on this load's llama instance. */
	createGrammar(schema: unknown): Promise<LlamaGrammar | null>;
	/**
	 * Compiled grammars by schema, built once per schema per load: compiling one
	 * is not free and a caller's schema rarely changes. `null` records a build
	 * of llama.cpp that cannot compile JSON-schema grammars.
	 */
	grammars: Map<string, Promise<LlamaGrammar | null>>;
}

/**
 * Holds one llama model in THIS process. Calls must be serialized by the caller.
 *
 * @param loadModule Supplies the node-llama-cpp module. Its failure is not a
 *   session failure: it passes through untouched, so a classified runtime
 *   refusal reaches the caller as itself.
 */
export class LlamaTextSession implements LlamaTextHost {
	private loaded: LoadedModel | null = null;

	constructor(private readonly loadModule: () => Promise<LlamaModule>) {}

	get loadedModelId(): string | null {
		return this.loaded?.modelId ?? null;
	}

	async open({ modelId, modelPath, contextTokens }: LlamaOpenRequest): Promise<void> {
		// One resident model: free the old one before opening the next, never after.
		await this.unload();
		const module = await this.loadModule();
		try {
			const llama = await module.getLlama({ ...LLAMA_GET_OPTIONS });
			const model = await llama.loadModel({ modelPath });
			let opened: { context: LlamaContextInstance; size: number };
			try {
				opened = await openContext(model, contextTokens);
			} catch (error) {
				await safeDispose(() => model.dispose?.());
				throw error;
			}
			this.loaded = {
				modelId,
				model,
				context: opened.context,
				contextSize: opened.size,
				ChatSession: module.LlamaChatSession,
				chatWrapper: module.resolveChatWrapper?.(model, { ...LLAMA_CHAT_WRAPPER_OPTIONS }),
				createGrammar: (schema) =>
					llama
						.createGrammarForJsonSchema(schema)
						// A build of llama.cpp without JSON-schema grammars still generates;
						// it just relies on the prompt and the caller's parser instead of
						// being unable to emit bad JSON.
						.catch(() => null),
				grammars: new Map(),
			};
		} catch (error) {
			throw new LlamaSessionFailure('open', errorMessage(error), { cause: error });
		}
	}

	/**
	 * Replace the resident model's context with a larger one. Nothing is using
	 * the old context (calls are serialized). When the larger one cannot be
	 * opened, the model is freed: the next call reloads it at the size it asks
	 * for, instead of running on a context that is gone.
	 */
	async growContext(contextTokens: number): Promise<void> {
		const loaded = this.loaded;
		if (!loaded || loaded.contextSize >= contextTokens) return;
		await safeDispose(() => loaded.context.dispose?.());
		try {
			const opened = await openContext(loaded.model, contextTokens);
			loaded.context = opened.context;
			loaded.contextSize = opened.size;
		} catch (error) {
			this.loaded = null;
			await safeDispose(() => loaded.model.dispose?.());
			throw new LlamaSessionFailure('context', errorMessage(error), {
				contextTokens,
				cause: error,
			});
		}
	}

	/**
	 * One turn against the resident context.
	 *
	 * A fresh chat session per call, on the same context: no consumer wants
	 * memory between calls (each prompt carries what it needs), and a session
	 * that accumulated history would grow until it evicted the system prompt.
	 */
	async turn(request: LlamaTurnRequest, signal?: AbortSignal): Promise<LlamaTurnReply> {
		const loaded = this.loaded;
		if (!loaded) throw new LlamaSessionFailure('turn', 'No model is loaded.');
		const grammar = request.jsonSchema ? await this.grammarFor(loaded, request.jsonSchema) : null;
		const sequence = loaded.context.getSequence() as LlamaContextSequence;
		let session: LlamaChatSessionInstance | null = null;

		try {
			// Inside the `try`: a session that cannot be built (a chat template the
			// binding cannot read) must still give the sequence back.
			session = new loaded.ChatSession({
				contextSequence: sequence,
				...(loaded.chatWrapper ? { chatWrapper: loaded.chatWrapper } : {}),
				...(request.system ? { systemPrompt: request.system } : {}),
			});
			const text = await session.prompt(request.prompt, {
				temperature: request.temperature,
				maxTokens: request.maxTokens,
				// No reasoning segment. A thinking model (Qwen3 is one) opens a
				// free-text reply with a thought the chat session strips from what it
				// returns, and that thought is charged against `maxTokens`: on real
				// hardware a 400-token summary turn came back as an EMPTY string,
				// because every token went to thinking. Every consumer here wants the
				// answer, not the deliberation. This is the budget; the chat wrapper
				// (`loaded.chatWrapper`) is what stops a Qwen reply from STARTING in a
				// thought, which a budget alone does not.
				budgets: { thoughtTokens: 0 },
				...(grammar ? { grammar } : {}),
				...(signal ? { signal } : {}),
			});
			// Read before the session disposes the sequence. A fresh sequence per
			// turn means the meter counts this turn only.
			return {
				text,
				tokensIn: tokenCount(sequence.tokenMeter?.usedInputTokens),
				tokensOut: tokenCount(sequence.tokenMeter?.usedOutputTokens),
			};
		} catch (error) {
			if (signal?.aborted) throw new LlamaSessionFailure('cancelled', 'Cancelled.');
			throw new LlamaSessionFailure('turn', errorMessage(error), { cause: error });
		} finally {
			await safeDispose(() => session?.dispose?.());
			// The context has ONE sequence, and this turn must not end before it is
			// back. The session disposes it and WAITS, instead of asking the chat
			// session to (`autoDisposeSequence`): the chat session starts the
			// sequence's async dispose and returns at once, so the next turn races
			// it. Qwen3 1.7B always won that race; Qwen3.5 (whose sequences keep
			// checkpoints) lost it every time, and every turn after the first failed
			// with "No sequences left". Both were found by the on-device E2E, which
			// the mocked unit tests could not see.
			await safeDispose(() => sequence.dispose?.());
		}
	}

	async unload(): Promise<void> {
		const loaded = this.loaded;
		this.loaded = null;
		if (!loaded) return;
		// Innermost first: disposing a model out from under a live context is how
		// llama.cpp gets a use-after-free instead of a clean shutdown.
		await safeDispose(() => loaded.context.dispose?.());
		await safeDispose(() => loaded.model.dispose?.());
	}

	private grammarFor(
		loaded: LoadedModel,
		schema: Record<string, unknown>
	): Promise<LlamaGrammar | null> {
		const key = JSON.stringify(schema);
		let grammar = loaded.grammars.get(key);
		if (!grammar) {
			grammar = loaded.createGrammar(schema);
			loaded.grammars.set(key, grammar);
		}
		return grammar;
	}
}

/**
 * Open a context of `contextTokens` on `model`. A larger-than-default request
 * that does not fit in memory at that exact size is retried as a range, which
 * llama.cpp fills with the largest size that fits; the size it got is
 * returned so the session knows what it holds.
 */
async function openContext(
	model: LlamaModelInstance,
	contextTokens: number
): Promise<{ context: LlamaContextInstance; size: number }> {
	try {
		const context = await model.createContext({ contextSize: contextTokens });
		return { context, size: context.contextSize ?? contextTokens };
	} catch (error) {
		if (contextTokens <= LOCAL_TEXT_CONTEXT_TOKENS) throw error;
		const context = await model.createContext({
			contextSize: { min: LOCAL_TEXT_CONTEXT_TOKENS, max: contextTokens },
		});
		return { context, size: context.contextSize ?? LOCAL_TEXT_CONTEXT_TOKENS };
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function tokenCount(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Teardown must not throw: it runs from `finally` blocks and from disposal. */
async function safeDispose(dispose: () => Promise<void> | void | undefined): Promise<void> {
	try {
		await dispose();
	} catch {
		/* best-effort */
	}
}
