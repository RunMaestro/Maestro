/**
 * Per-model token pricing for AI cost estimation.
 *
 * Single source of truth for token pricing across providers, shared by the
 * Electron main process and the standalone CLI (no Electron imports here, so the
 * CLI can bundle it directly instead of duplicating a hardcoded table).
 *
 * Pricing is keyed by canonical model ID. Cache prices follow Anthropic's standard
 * multipliers relative to the base input price (read = 0.1x, 5-minute write =
 * 1.25x, 1-hour write = 2x), so a tier only needs its input/output rates. Unknown
 * models fall back to a family match (gpt/gemini/fable/opus/sonnet/haiku), then to
 * the provider's default tier when the caller knows the agent type
 * ({@link resolveAgentPricing}), and finally to the default Sonnet-tier rates, so
 * cost never silently breaks when a new model ID ships.
 *
 * Every figure here is an API LIST-PRICE equivalent. A subscription plan bills
 * differently, so a surface showing these numbers must say so.
 *
 * The two providers also disagree about what `input_tokens` means: Anthropic
 * reports cache reads BESIDE it, OpenAI reports them INSIDE it. That is a pricing
 * input, not a display detail, so it rides on the tier as
 * `CACHE_READ_SUBSET_OF_INPUT`.
 */

export const TOKENS_PER_MILLION = 1_000_000;

/** Per-million-token prices for a single model tier. */
export interface PricingConfig {
	INPUT_PER_MILLION: number;
	OUTPUT_PER_MILLION: number;
	CACHE_READ_PER_MILLION: number;
	CACHE_CREATION_PER_MILLION: number;
	/**
	 * Rate for cache entries written with Anthropic's 1-hour TTL, which bill at
	 * 2x input rather than the 5-minute 1.25x. Claude Code writes 1-hour entries
	 * (its transcripts report them under `cache_creation.ephemeral_1h_input_tokens`).
	 * Absent means the provider has no such tier: those tokens bill at
	 * `CACHE_CREATION_PER_MILLION`.
	 */
	CACHE_CREATION_1H_PER_MILLION?: number;
	/**
	 * True when the provider reports cached input tokens as a SUBSET of
	 * `input_tokens` rather than alongside it. OpenAI does; Anthropic does not.
	 * Without this the cached half of a Codex turn is billed at the full input
	 * rate AND again as a cache read, which is backwards - a cache hit is the
	 * cheap case. See `calculateWithPricing`.
	 */
	CACHE_READ_SUBSET_OF_INPUT?: boolean;
}

/** Token counts for a cost calculation. */
export interface TokenCounts {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
	cacheCreationTokens?: number;
	/**
	 * The share of `cacheCreationTokens` written with the 1-hour TTL. A SUBSET of
	 * `cacheCreationTokens`, never added on top of it.
	 */
	cacheCreation1hTokens?: number;
}

// Anthropic cache pricing relative to base input price.
const CACHE_READ_MULTIPLIER = 0.1;
const CACHE_CREATION_MULTIPLIER = 1.25;
const CACHE_CREATION_1H_MULTIPLIER = 2;

/** Round to 6 decimals to avoid floating-point noise (e.g. 3 * 0.1 = 0.30000000000000004). */
function round6(n: number): number {
	return Math.round(n * 1e6) / 1e6;
}

/** Build a full PricingConfig from base input/output rates, deriving cache prices. */
function tier(inputPerMillion: number, outputPerMillion: number): PricingConfig {
	return {
		INPUT_PER_MILLION: inputPerMillion,
		OUTPUT_PER_MILLION: outputPerMillion,
		CACHE_READ_PER_MILLION: round6(inputPerMillion * CACHE_READ_MULTIPLIER),
		CACHE_CREATION_PER_MILLION: round6(inputPerMillion * CACHE_CREATION_MULTIPLIER),
		CACHE_CREATION_1H_PER_MILLION: round6(inputPerMillion * CACHE_CREATION_1H_MULTIPLIER),
	};
}

// Family-tier prices, reused for exact entries and the substring fallback.
const FABLE_PRICING = tier(10, 50);
const OPUS_PRICING = tier(5, 25);
const OPUS_LEGACY_PRICING = tier(15, 75); // Opus 4.1 / 4.0 / 3
const SONNET_PRICING = tier(3, 15);
const HAIKU_PRICING = tier(1, 5);
const HAIKU_35_PRICING = tier(0.8, 4);
const HAIKU_3_PRICING = tier(0.25, 1.25);

/**
 * Build an OpenAI-shaped PricingConfig. Cached input is billed at 0.1x the input
 * rate (matching OpenAI's published discount), there is no separate cache-write
 * charge, and cached tokens are a subset of the reported input tokens.
 */
function openAiTier(inputPerMillion: number, outputPerMillion: number): PricingConfig {
	return {
		INPUT_PER_MILLION: inputPerMillion,
		OUTPUT_PER_MILLION: outputPerMillion,
		CACHE_READ_PER_MILLION: round6(inputPerMillion * CACHE_READ_MULTIPLIER),
		CACHE_CREATION_PER_MILLION: 0,
		CACHE_READ_SUBSET_OF_INPUT: true,
	};
}

// GPT-5 family. Codex model slugs are discovered at runtime and version faster
// than any table can track (`gpt-5.4`, `gpt-5.6-sol`, ...), so the exact entries
// below are anchors and everything else in the family resolves by size class
// (mini / nano / frontier) rather than by exact slug. Better a same-family rate
// than the Anthropic Sonnet default these used to silently fall through to.
const GPT5_PRICING = openAiTier(1.25, 10);
const GPT5_MINI_PRICING = openAiTier(0.25, 2);
const GPT5_NANO_PRICING = openAiTier(0.05, 0.4);

/**
 * Build a Gemini-shaped PricingConfig: cached input at 0.1x the input rate, no
 * cache-write charge (implicit caching), and cache reads reported BESIDE input.
 *
 * "Beside" is what Antigravity's envelope reports, verified against a live
 * `agy` 1.5.20 run: a step with a 15K-token context reported
 * `input_tokens: 2209, cache_read_tokens: 12968, total_tokens: 2248` (total is
 * input + output, cache outside it). That is the opposite of the raw Gemini
 * API's `promptTokenCount`, which includes cached tokens, so do not reuse these
 * tiers for a provider that passes the raw API counts through.
 */
function geminiTier(inputPerMillion: number, outputPerMillion: number): PricingConfig {
	return {
		INPUT_PER_MILLION: inputPerMillion,
		OUTPUT_PER_MILLION: outputPerMillion,
		CACHE_READ_PER_MILLION: round6(inputPerMillion * CACHE_READ_MULTIPLIER),
		CACHE_CREATION_PER_MILLION: 0,
	};
}

// Gemini family, resolved by size class like GPT-5: Antigravity ships model
// names (`gemini-4-hydrogen`, `gemini-3.8-flash`) faster than Google publishes
// prices for them. Rates are Google's published Pro (<=200K prompt) and Flash
// list prices as of 2026-12; Flash doubles on 2027-01-01.
const GEMINI_PRO_PRICING = geminiTier(2, 12);
const GEMINI_FLASH_PRICING = geminiTier(0.75, 3.75);

/**
 * Default pricing for unknown models. Matches the historical flat Sonnet-tier
 * constant, so behavior is unchanged when a model can't be resolved.
 */
export const DEFAULT_MODEL_PRICING: PricingConfig = SONNET_PRICING;

/** Exact per-model pricing, keyed by normalized (lowercase, suffix-stripped) model ID. */
export const MODEL_PRICING: Record<string, PricingConfig> = {
	// Fable / Mythos family
	'claude-fable-5': FABLE_PRICING,
	'claude-mythos-5': FABLE_PRICING,
	'claude-mythos-preview': FABLE_PRICING,
	// Opus current tier ($5 / $25)
	'claude-opus-4-8': OPUS_PRICING,
	'claude-opus-4-7': OPUS_PRICING,
	'claude-opus-4-6': OPUS_PRICING,
	'claude-opus-4-5': OPUS_PRICING,
	// Opus legacy tier ($15 / $75)
	'claude-opus-4-1': OPUS_LEGACY_PRICING,
	'claude-opus-4-0': OPUS_LEGACY_PRICING,
	'claude-3-opus': OPUS_LEGACY_PRICING,
	// Sonnet family
	'claude-sonnet-4-6': SONNET_PRICING,
	'claude-sonnet-4-5': SONNET_PRICING,
	'claude-sonnet-4-0': SONNET_PRICING,
	// Haiku family
	'claude-haiku-4-5': HAIKU_PRICING,
	'claude-3-5-haiku': HAIKU_35_PRICING,
	'claude-3-haiku': HAIKU_3_PRICING,
	// OpenAI (Codex CLI) anchors; the family fallback in `resolveModelPricing`
	// covers the point releases.
	'gpt-5': GPT5_PRICING,
	'gpt-5-codex': GPT5_PRICING,
	'gpt-5-mini': GPT5_MINI_PRICING,
	'gpt-5-nano': GPT5_NANO_PRICING,
};

/**
 * Normalize a raw model string to a canonical lookup key.
 * Strips the `[1m]` extended-context marker and a trailing date snapshot
 * (e.g. `-20251001`), and lowercases.
 */
export function normalizeModelId(modelId: string): string {
	return modelId
		.toLowerCase()
		.replace(/\[1m\]/g, '')
		.replace(/-\d{8}$/, '')
		.trim();
}

/**
 * Pricing for a model string when it names a known model or family, else null.
 * The null is what lets {@link resolveAgentPricing} tell "unknown model" apart
 * from "a Sonnet-priced model".
 */
function matchModelPricing(modelId?: string | null): PricingConfig | null {
	if (!modelId) return null;
	const normalized = normalizeModelId(modelId);
	const exact = MODEL_PRICING[normalized];
	if (exact) return exact;
	// OpenAI first: a Codex slug never contains an Anthropic family word, and
	// leaving it to fall through priced GPT tokens at Anthropic Sonnet rates.
	// Deliberately scoped to the GPT-5 family and codex slugs - the models Codex
	// actually ships. Older OpenAI lines still fall through to the default rather
	// than being priced off a family they don't belong to.
	if (normalized.startsWith('gpt-5') || normalized.includes('codex')) {
		if (normalized.includes('nano')) return GPT5_NANO_PRICING;
		if (normalized.includes('mini')) return GPT5_MINI_PRICING;
		return GPT5_PRICING;
	}
	if (normalized.startsWith('gemini')) {
		return normalized.includes('flash') ? GEMINI_FLASH_PRICING : GEMINI_PRO_PRICING;
	}
	if (normalized.includes('fable') || normalized.includes('mythos')) return FABLE_PRICING;
	if (normalized.includes('haiku')) return HAIKU_PRICING;
	if (normalized.includes('opus')) return OPUS_PRICING;
	if (normalized.includes('sonnet')) return SONNET_PRICING;
	return null;
}

/**
 * Resolve a model string to its pricing. Tries an exact match, then a family
 * substring match, then the default tier.
 */
export function resolveModelPricing(modelId?: string | null): PricingConfig {
	return matchModelPricing(modelId) ?? DEFAULT_MODEL_PRICING;
}

/**
 * What a provider's turns cost when the model they ran is unknown: an agent
 * with no `customModel` runs the provider's own default, and a deleted agent
 * leaves only its agent type in the stats rows.
 *
 * Without this, a Codex turn with no model priced at Anthropic Sonnet rates AND
 * with Anthropic's cache-beside-input semantics, so its cached tokens (a subset
 * of input for OpenAI) were billed twice, the second time at the full $3/M
 * input rate. Claude Code has no entry: it reports its own cost, and its default
 * model is the user's plan choice, which the agent type cannot tell us.
 */
const PROVIDER_DEFAULT_PRICING: Readonly<Record<string, PricingConfig>> = {
	codex: GPT5_PRICING,
	antigravity: GEMINI_PRO_PRICING,
};

/**
 * Resolve pricing for a turn from its model when known, else from the agent
 * type that ran it, else the default tier. The model wins because a provider
 * can run another vendor's model (Antigravity offers Claude Sonnet and Opus).
 */
export function resolveAgentPricing(
	modelId?: string | null,
	agentType?: string | null
): PricingConfig {
	return (
		matchModelPricing(modelId) ??
		(agentType ? PROVIDER_DEFAULT_PRICING[agentType] : undefined) ??
		DEFAULT_MODEL_PRICING
	);
}

/**
 * Input tokens billed at the full input rate: all of them when the provider
 * reports cache reads beside input, the uncached remainder when it reports them
 * inside (`CACHE_READ_SUBSET_OF_INPUT`). Also the right "input" for a token
 * DISPLAY that sums input and cache, which would otherwise count an OpenAI
 * cache hit twice.
 */
export function billableInputTokens(
	tokens: Pick<TokenCounts, 'inputTokens' | 'cacheReadTokens'>,
	pricing: PricingConfig
): number {
	const { inputTokens, cacheReadTokens = 0 } = tokens;
	return pricing.CACHE_READ_SUBSET_OF_INPUT
		? Math.max(0, inputTokens - cacheReadTokens)
		: inputTokens;
}

/** Calculate cost (USD) for token counts against an explicit pricing config. */
export function calculateWithPricing(
	tokens: TokenCounts,
	pricing: PricingConfig = DEFAULT_MODEL_PRICING
): number {
	const { outputTokens, cacheReadTokens = 0, cacheCreationTokens = 0 } = tokens;
	// When the provider counts cached tokens inside `input_tokens`, only the
	// uncached remainder is billed at the input rate.
	const billableInput = billableInputTokens(tokens, pricing);
	// 1-hour writes are a subset of all writes, clamped so a malformed record
	// can never bill more write tokens than it reported.
	const creation1h = Math.min(Math.max(0, tokens.cacheCreation1hTokens ?? 0), cacheCreationTokens);
	const creation1hRate =
		pricing.CACHE_CREATION_1H_PER_MILLION ?? pricing.CACHE_CREATION_PER_MILLION;
	return (
		(billableInput / TOKENS_PER_MILLION) * pricing.INPUT_PER_MILLION +
		(outputTokens / TOKENS_PER_MILLION) * pricing.OUTPUT_PER_MILLION +
		(cacheReadTokens / TOKENS_PER_MILLION) * pricing.CACHE_READ_PER_MILLION +
		((cacheCreationTokens - creation1h) / TOKENS_PER_MILLION) * pricing.CACHE_CREATION_PER_MILLION +
		(creation1h / TOKENS_PER_MILLION) * creation1hRate
	);
}

/** Calculate cost (USD) for token counts using the pricing for a given model. */
export function calculateModelCost(tokens: TokenCounts, modelId?: string | null): number {
	return calculateWithPricing(tokens, resolveModelPricing(modelId));
}

/** Token counts plus a rate-table cost for a single model. */
export interface ModelCost {
	/** Raw model id as it appeared in the transcript (empty string when absent). */
	model: string;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	/** USD cost priced with this model's rate. */
	costUsd: number;
}

/** Grand-total token counts plus a per-model-accurate cost for a Claude session. */
export interface ClaudeUsageBreakdown {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	costUsd: number;
	/**
	 * Per-model split (tokens + rate-table cost) the grand totals were summed
	 * from. Sessions can mix models, so this preserves the breakdown callers need
	 * for a by-model view instead of collapsing straight to totals.
	 */
	byModel: ModelCost[];
}

interface TokenBucket {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	/** Subset of `cacheCreationTokens` written with the 1-hour TTL (billed at 2x input). */
	cacheCreation1hTokens: number;
}

function emptyBucket(): TokenBucket {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		cacheCreation1hTokens: 0,
	};
}

function toInt(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Parse a Claude Code session JSONL string into grand-total token counts and a
 * cost that prices each model's tokens separately (sessions can mix models, e.g.
 * a cheap model for a sub-task alongside the main one).
 *
 * Only lines containing a `"usage"` object are JSON-parsed, keeping this close to
 * the cost of the previous whole-file regex scan while recovering the model ID
 * that lives on the same assistant message line.
 *
 * Claude Code writes ONE line per content block (thinking, text, each tool_use)
 * and repeats the whole API response's `usage` on every one of them, so a
 * response is counted once per `message.id` + `requestId`. Summing every line
 * overstated cost and tokens by roughly 1.5x on real transcripts. A line with no
 * message id cannot be matched to its siblings and is counted as-is.
 */
export function computeClaudeUsageCost(content: string): ClaudeUsageBreakdown {
	const usage = createClaudeUsageAccumulator();
	usage.add(content);
	return usage.finish();
}

/** Folds several Claude transcripts into one {@link ClaudeUsageBreakdown}. */
export interface ClaudeUsageAccumulator {
	/** Count one transcript's usage lines. Duplicates of earlier responses are skipped. */
	add(content: string): void;
	/**
	 * Count one line of a transcript. Lets a caller stream a file line by line
	 * instead of holding it as one string; feeding every line of a document
	 * here is the same as passing the document to `add`.
	 */
	addLine(line: string): void;
	/** Price what has been added so far. */
	finish(): ClaudeUsageBreakdown;
}

/**
 * {@link computeClaudeUsageCost} over several documents (a session plus its
 * subagent transcripts) without concatenating them. Joining them into one
 * string can pass V8's maximum string length on a long session with many
 * subagents (`RangeError: Invalid string length`, MAESTRO-17M), and it holds a
 * second copy of every byte while the parse runs. The response dedupe set is
 * shared across documents, so the result equals pricing the joined text.
 */
export function createClaudeUsageAccumulator(): ClaudeUsageAccumulator {
	const totals = emptyBucket();
	const byModel = new Map<string, TokenBucket>();
	const seenResponses = new Set<string>();

	const addLine = (line: string): void => {
		if (line.indexOf('"usage"') === -1) return;
		let entry: {
			model?: unknown;
			requestId?: unknown;
			usage?: Record<string, unknown>;
			message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown> };
		};
		try {
			entry = JSON.parse(line);
		} catch {
			return;
		}
		// Real Claude Code files nest usage/model under `message`; tolerate a
		// top-level `usage`/`model` too so any variant is counted.
		const usage = entry?.message?.usage ?? entry?.usage;
		if (!usage || typeof usage !== 'object') return;

		const input = toInt(usage.input_tokens);
		const output = toInt(usage.output_tokens);
		const cacheRead = toInt(usage.cache_read_input_tokens);
		const cacheCreation = toInt(usage.cache_creation_input_tokens);
		// Claude Code writes 1-hour cache entries, which bill at 2x input rather
		// than the 5-minute 1.25x. The split rides in `cache_creation`; a line
		// without it (older CLI) prices every write at the 5-minute rate.
		const creationSplit = usage.cache_creation as Record<string, unknown> | undefined;
		const cacheCreation1h =
			creationSplit && typeof creationSplit === 'object'
				? toInt(creationSplit.ephemeral_1h_input_tokens)
				: 0;
		if (input === 0 && output === 0 && cacheRead === 0 && cacheCreation === 0) return;

		const messageId = entry.message?.id;
		if (typeof messageId === 'string' && messageId) {
			const requestId = typeof entry.requestId === 'string' ? entry.requestId : '';
			const responseKey = `${messageId}:${requestId}`;
			if (seenResponses.has(responseKey)) return;
			seenResponses.add(responseKey);
		}

		totals.inputTokens += input;
		totals.outputTokens += output;
		totals.cacheReadTokens += cacheRead;
		totals.cacheCreationTokens += cacheCreation;
		totals.cacheCreation1hTokens += cacheCreation1h;

		const rawModel = entry.message?.model ?? entry.model;
		const model = typeof rawModel === 'string' ? rawModel : '';
		let bucket = byModel.get(model);
		if (!bucket) {
			bucket = emptyBucket();
			byModel.set(model, bucket);
		}
		bucket.inputTokens += input;
		bucket.outputTokens += output;
		bucket.cacheReadTokens += cacheRead;
		bucket.cacheCreationTokens += cacheCreation;
		bucket.cacheCreation1hTokens += cacheCreation1h;
	};

	const add = (content: string): void => {
		for (const line of content.split('\n')) addLine(line);
	};

	const finish = (): ClaudeUsageBreakdown => {
		let costUsd = 0;
		const byModelCosts: ModelCost[] = [];
		for (const [model, bucket] of byModel) {
			const modelCost = calculateModelCost(bucket, model || undefined);
			costUsd += modelCost;
			byModelCosts.push({
				model,
				inputTokens: bucket.inputTokens,
				outputTokens: bucket.outputTokens,
				cacheReadTokens: bucket.cacheReadTokens,
				cacheCreationTokens: bucket.cacheCreationTokens,
				costUsd: modelCost,
			});
		}

		return {
			inputTokens: totals.inputTokens,
			outputTokens: totals.outputTokens,
			cacheReadTokens: totals.cacheReadTokens,
			cacheCreationTokens: totals.cacheCreationTokens,
			costUsd,
			byModel: byModelCosts,
		};
	};

	return { add, addLine, finish };
}
