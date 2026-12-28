export function isJsonRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
export const isLoopbackHostname = (hostname: string): boolean => LOOPBACK_HOSTS.has(hostname);

/** Resolve a hosted API key from env, falling back from NAN_API_KEY to NAN_BUILDERS_API_KEY. */
export function resolveHostedApiKey(
	apiKeyEnv = 'NAN_API_KEY',
	env: NodeJS.ProcessEnv = process.env
): { envName: string; value: string | undefined } {
	const value =
		env[apiKeyEnv] || (apiKeyEnv === 'NAN_API_KEY' ? env.NAN_BUILDERS_API_KEY : undefined);
	return { envName: apiKeyEnv, value: value || undefined };
}

export interface BoundedTtlCacheLoadOptions<V> {
	clone: (value: V) => V;
	invalidatedMessage: string;
	onHit?: () => Promise<void>;
	validate?: (value: V) => void;
}

/** Process-local bounded LRU + TTL cache with generation-fenced singleflight deduplication. */
export class BoundedTtlCache<V> {
	private readonly entries = new Map<string, { value: V; expires: number }>();
	private readonly pending = new Map<string, Promise<V>>();
	private generation = 0;

	constructor(
		private readonly capacity = 128,
		private readonly ttlMs = 300_000,
		private readonly now: () => number = Date.now,
		boundsErrorMessage = 'Invalid cache bounds'
	) {
		if (!Number.isInteger(capacity) || capacity < 1 || !Number.isFinite(ttlMs) || ttlMs <= 0)
			throw new Error(boundsErrorMessage);
	}

	invalidate(): void {
		this.generation++;
		this.entries.clear();
		this.pending.clear();
	}

	get(key: string): V | undefined {
		const cached = this.entries.get(key);
		if (cached && cached.expires > this.now()) {
			this.entries.delete(key);
			this.entries.set(key, cached);
			return cached.value;
		}
		this.entries.delete(key);
		return undefined;
	}

	set(key: string, value: V): void {
		this.entries.set(key, { value, expires: this.now() + this.ttlMs });
		while (this.entries.size > this.capacity) {
			this.entries.delete(this.entries.keys().next().value!);
		}
	}

	async getOrLoad(
		key: string,
		load: () => Promise<V>,
		options: BoundedTtlCacheLoadOptions<V>
	): Promise<V> {
		const generation = this.generation;
		const cached = this.entries.get(key);
		if (cached && cached.expires > this.now()) {
			if (options.onHit) {
				await options.onHit();
				if (generation !== this.generation) throw new Error(options.invalidatedMessage);
			}
			this.entries.delete(key);
			this.entries.set(key, cached);
			return options.clone(cached.value);
		}
		this.entries.delete(key);
		let promise = this.pending.get(key);
		if (!promise) {
			promise = Promise.resolve()
				.then(load)
				.then((value) => {
					if (generation !== this.generation) throw new Error(options.invalidatedMessage);
					options.validate?.(value);
					const owned = options.clone(value);
					this.set(key, owned);
					return owned;
				});
			if (this.pending.size < this.capacity) this.pending.set(key, promise);
		}
		try {
			const value = await promise;
			if (generation !== this.generation) throw new Error(options.invalidatedMessage);
			return options.clone(value);
		} finally {
			if (this.pending.get(key) === promise) this.pending.delete(key);
		}
	}
}

export interface StructuredChatRequest {
	provider: 'local' | 'hosted';
	model: string;
	system: string;
	user: string;
	schema: object;
	schemaName?: string;
	outputTokens?: number;
	seed?: number;
	stream?: boolean;
	reasoningEffort?: string;
	temperature?: number;
	maxTokenField?: 'max_tokens' | 'max_completion_tokens';
}

export interface StructuredChatContentResult {
	content: string;
	inputTokens?: number;
	outputTokens?: number;
}

/** Build the JSON payload for local Ollama `/api/chat` or hosted `/v1/chat/completions`. */
export function buildStructuredChatBody(request: StructuredChatRequest): Record<string, unknown> {
	const messages = [
		{ role: 'system', content: request.system },
		{ role: 'user', content: request.user },
	];
	if (request.provider === 'local') {
		return {
			model: request.model,
			stream: false,
			format: request.schema,
			think: false,
			options: {
				temperature: 0,
				...(request.outputTokens !== undefined ? { num_predict: request.outputTokens } : {}),
				num_ctx: 32768,
				...(request.seed !== undefined ? { seed: request.seed } : {}),
			},
			messages,
		};
	}
	return {
		model: request.model,
		...(request.stream !== undefined ? { stream: request.stream } : {}),
		...(request.reasoningEffort ? { reasoning_effort: request.reasoningEffort } : {}),
		...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
		...(request.maxTokenField && request.outputTokens !== undefined
			? { [request.maxTokenField]: request.outputTokens }
			: {}),
		response_format: {
			type: 'json_schema',
			json_schema: {
				name: request.schemaName ?? 'structured_output',
				strict: true,
				schema: request.schema,
			},
		},
		messages,
	};
}

/** Extract assistant content and optional token counts from local or hosted chat responses. */
export function extractStructuredChatContent(
	provider: 'local' | 'hosted',
	response: unknown,
	options?: { requireStopModel?: string; requireUsage?: boolean }
): StructuredChatContentResult | null {
	if (!isJsonRecord(response)) return null;
	if (provider === 'local') {
		if (
			options?.requireStopModel &&
			(response.done !== true ||
				response.done_reason !== 'stop' ||
				response.model !== options.requireStopModel)
		)
			return null;
		if (!isJsonRecord(response.message) || typeof response.message.content !== 'string')
			return null;
		return {
			content: response.message.content,
			inputTokens:
				typeof response.prompt_eval_count === 'number' ? response.prompt_eval_count : undefined,
			outputTokens: typeof response.eval_count === 'number' ? response.eval_count : undefined,
		};
	}
	if (
		!Array.isArray(response.choices) ||
		!isJsonRecord(response.choices[0]) ||
		!isJsonRecord(response.choices[0].message) ||
		typeof response.choices[0].message.content !== 'string'
	)
		return null;
	const usage = isJsonRecord(response.usage) ? response.usage : undefined;
	const inputTokens = typeof usage?.prompt_tokens === 'number' ? usage.prompt_tokens : undefined;
	const outputTokens =
		typeof usage?.completion_tokens === 'number' ? usage.completion_tokens : undefined;
	if (options?.requireUsage && (inputTokens === undefined || outputTokens === undefined))
		return null;
	return { content: response.choices[0].message.content, inputTokens, outputTokens };
}

/** Invoke a structured chat model through caller-supplied transport and validate response shape. */
export async function invokeStructuredChatModel(
	options: StructuredChatRequest & {
		send: (path: string, body: Record<string, unknown>) => Promise<unknown>;
		requireStopModel?: string;
		requireUsage?: boolean;
		onMalformed: () => Error;
	}
): Promise<StructuredChatContentResult> {
	const path = options.provider === 'hosted' ? '/v1/chat/completions' : '/api/chat';
	const response = await options.send(path, buildStructuredChatBody(options));
	const extracted = extractStructuredChatContent(options.provider, response, options);
	if (!extracted) throw options.onMalformed();
	return extracted;
}
