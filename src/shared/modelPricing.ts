/**
 * Per-model token pricing for AI cost estimation.
 *
 * Single source of truth for token pricing across providers, shared by the
 * Electron main process and the standalone CLI (no Electron imports here, so the
 * CLI can bundle it directly instead of duplicating a hardcoded table).
 *
 * The NUMBERS come from `modelPricing.generated.json`, a committed snapshot of
 * LiteLLM's public price feed that `scripts/refresh-model-pricing.mjs` refreshes
 * on every local build (never on CI, so a release ships the prices that are in
 * git). The SEMANTICS stay here as code: which provider reports cache reads
 * inside or beside input, what a cache write costs when the feed omits it, and
 * how an unknown model id falls back. {@link PRICE_OVERRIDES} win over the
 * snapshot, for models the feed lacks or prices wrong.
 *
 * Lookup order: local models price at zero; then an exact table key, an alias,
 * the same id without an effort suffix (`gemini-4-hydrogen-low`), and a family
 * match (newest model of the same line); then the provider's default when the
 * caller knows the agent type ({@link resolveAgentPricing}); and finally the
 * default Sonnet-tier rates, so cost never silently breaks when a new id ships.
 *
 * Every figure here is an API LIST-PRICE equivalent. A subscription plan bills
 * differently, so a surface showing these numbers must say so. Long-context
 * surcharges (Claude Haiku 5.5 above 100K prompt tokens, GPT-6 and Grok above
 * their thresholds) are not applied: usage arrives summed per model, without the
 * per-request prompt size that decides them.
 *
 * The providers also disagree about what `input_tokens` means: Anthropic
 * reports cache reads BESIDE it, OpenAI reports them INSIDE it. That is a pricing
 * input, not a display detail, so it rides on the tier as
 * `CACHE_READ_SUBSET_OF_INPUT`.
 */

import pricingSnapshot from './modelPricing.generated.json';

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

/** Who bills a model, which decides how its reported token counts are priced. */
export type PricingProvider = 'anthropic' | 'openai' | 'google' | 'xai' | 'deepseek';

/** Published rates for one model in USD per million tokens: the snapshot's entry shape. */
export interface ModelRates {
	provider: PricingProvider;
	input: number;
	output: number;
	cacheRead?: number;
	/** Cache write: Anthropic's 5-minute TTL, OpenAI's 30-minute one. */
	cacheWrite?: number;
	/** Anthropic's 1-hour TTL cache write. */
	cacheWrite1h?: number;
}

// Defaults for a rate the feed or an override leaves out, relative to input.
// Anthropic's standard cache multipliers; every provider's default read discount.
const CACHE_READ_MULTIPLIER = 0.1;
const CACHE_CREATION_MULTIPLIER = 1.25;
const CACHE_CREATION_1H_MULTIPLIER = 2;

/** Round to 6 decimals to avoid floating-point noise (e.g. 3 * 0.1 = 0.30000000000000004). */
function round6(n: number): number {
	return Math.round(n * 1e6) / 1e6;
}

/**
 * Turn a model's published rates into a {@link PricingConfig} carrying its
 * provider's semantics. The feed supplies the numbers; this is the part it
 * cannot know.
 *
 * - `anthropic`: cache reads BESIDE input. A missing write rate is 1.25x input
 *   (5-minute) and 2x input (1-hour, which Claude Code writes).
 * - `openai`, `xai`: cache reads INSIDE input (`CACHE_READ_SUBSET_OF_INPUT`).
 *   OpenAI publishes a cache write rate for most models from GPT-5.6 on. Codex counts the
 *   writes inside `input_tokens` as well, and `splitCodexInput` takes them out, so
 *   a model with no write rate bills them as the ordinary input they are.
 * - `google`: reads BESIDE input, as Antigravity's envelope reports them
 *   (verified on a live `agy` 1.5.20 run: `input_tokens: 2209,
 *   cache_read_tokens: 12968, total_tokens: 2248`). The raw Gemini API counts
 *   them inside `promptTokenCount`, so do not reuse this for a provider that
 *   passes raw API counts through. No write charge (implicit caching).
 * - `deepseek`: reads BESIDE input; Claude Code and OpenCode reach it through
 *   its Anthropic-format endpoint. No write charge.
 */
export function buildPricing(rates: ModelRates): PricingConfig {
	const { provider, input, output } = rates;
	const cacheRead = rates.cacheRead ?? round6(input * CACHE_READ_MULTIPLIER);
	if (provider === 'anthropic') {
		return {
			INPUT_PER_MILLION: input,
			OUTPUT_PER_MILLION: output,
			CACHE_READ_PER_MILLION: cacheRead,
			CACHE_CREATION_PER_MILLION: rates.cacheWrite ?? round6(input * CACHE_CREATION_MULTIPLIER),
			CACHE_CREATION_1H_PER_MILLION:
				rates.cacheWrite1h ?? round6(input * CACHE_CREATION_1H_MULTIPLIER),
		};
	}
	const pricing: PricingConfig = {
		INPUT_PER_MILLION: input,
		OUTPUT_PER_MILLION: output,
		CACHE_READ_PER_MILLION: cacheRead,
		CACHE_CREATION_PER_MILLION: rates.cacheWrite ?? (provider === 'openai' ? input : 0),
	};
	if (provider === 'openai' || provider === 'xai') pricing.CACHE_READ_SUBSET_OF_INPUT = true;
	return pricing;
}

/** Local inference has no list price. */
const FREE_PRICING: PricingConfig = {
	INPUT_PER_MILLION: 0,
	OUTPUT_PER_MILLION: 0,
	CACHE_READ_PER_MILLION: 0,
	CACHE_CREATION_PER_MILLION: 0,
};

/**
 * Hand-written rates that WIN over the snapshot: models the feed lacks (retired
 * models that old stats rows and transcripts still name) or prices wrong. Each
 * group says where its numbers were checked; keep that note true when editing.
 */
export const PRICE_OVERRIDES: Readonly<Record<string, ModelRates>> = {
	// Anthropic pricing page, checked 2026-12-05. Retired, absent from the feed.
	'claude-opus-4-1': { provider: 'anthropic', input: 15, output: 75 },
	'claude-opus-4-0': { provider: 'anthropic', input: 15, output: 75 },
	'claude-sonnet-4-0': { provider: 'anthropic', input: 3, output: 15 },
	// Retired and gone from the price page; their last published rates.
	'claude-3-opus': { provider: 'anthropic', input: 15, output: 75 },
	'claude-3-5-haiku': { provider: 'anthropic', input: 0.8, output: 4 },
	'claude-3-haiku': { provider: 'anthropic', input: 0.25, output: 1.25 },
};

/** Model names that are not table keys, mapped to the key that bills them. */
const MODEL_ALIASES: Readonly<Record<string, string>> = {
	// Claude Code's shorthands (an agent's customModel `opus`, `opus[1m]`, ...)
	// run the current generation.
	opus: 'claude-opus-5-5',
	sonnet: 'claude-sonnet-5-5',
	haiku: 'claude-haiku-5-5',
	fable: 'claude-fable-5-2',
	// Undated forms of the Claude 4.0 snapshots (`claude-opus-4-20250514`).
	'claude-opus-4': 'claude-opus-4-0',
	'claude-sonnet-4': 'claude-sonnet-4-0',
	// DeepSeek bills V4.1 Flash as `deepseek-flash`; Ollama Cloud names it by version.
	'deepseek-v4.1-flash': 'deepseek-flash',
};

interface PricingSnapshot {
	models: Record<string, ModelRates>;
}

/**
 * Exact per-model pricing, keyed by normalized (lowercase, suffix-stripped)
 * model ID: the generated snapshot with {@link PRICE_OVERRIDES} applied.
 */
export const MODEL_PRICING: Record<string, PricingConfig> = Object.fromEntries(
	Object.entries({
		...(pricingSnapshot as unknown as PricingSnapshot).models,
		...PRICE_OVERRIDES,
	}).map(([id, rates]) => [id, buildPricing(rates)])
);

/**
 * Default pricing for unknown models. Matches the historical flat Sonnet-tier
 * constant, so behavior is unchanged when a model can't be resolved.
 */
export const DEFAULT_MODEL_PRICING: PricingConfig = buildPricing({
	provider: 'anthropic',
	input: 3,
	output: 15,
});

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
 * True for a model that runs on the user's own machine: an Ollama `name:tag`
 * (except `:cloud`, which runs on Ollama's servers), a bare `ollama/` model, a
 * GGUF quantization name (`-q4km`, `-q4_k_m`), and Claude Code's `<synthetic>`
 * placeholder for messages no model produced.
 */
function isLocalModel(modelId: string): boolean {
	const id = modelId.toLowerCase().trim();
	if (id === '<synthetic>') return true;
	const tag = /:([a-z0-9._-]+)$/.exec(id)?.[1];
	if (tag) return tag !== 'cloud';
	return id.startsWith('ollama/') || /-q\d[a-z0-9_]*$/.test(id);
}

/** A reasoning-effort suffix some providers append to a model name (`gemini-4-hydrogen-low`). */
const EFFORT_SUFFIX = /-(none|minimal|low|medium|high|xhigh|max)$/;

/** The model lines Codex ships; older OpenAI lines are not priced off them. */
const CODEX_FAMILY = /^gpt-([5-9]|daybreak|reserve)|codex/;

/**
 * The table key for an id no exact entry or alias covers: the newest model of
 * the same line. Codex, Antigravity and Claude ship ids faster than any price
 * table tracks (`gpt-6.3-sol`, `gemini-4-boron`), and a same-line rate beats the
 * Anthropic Sonnet default these used to fall through to.
 */
function familyFallbackKey(id: string): string | null {
	// OpenAI first: a Codex slug never contains an Anthropic family word.
	if (CODEX_FAMILY.test(id)) {
		if (id.includes('nano')) return 'gpt-5.4-nano';
		if (id.includes('mini')) return 'gpt-5.4-mini';
		if (/-luna\b/.test(id)) return 'gpt-6-luna';
		if (/-terra\b/.test(id)) return 'gpt-6.1-terra';
		if (/-astra\b/.test(id)) return 'gpt-6.3-astra';
		return 'gpt-6.2-sol';
	}
	if (id.startsWith('gemini')) {
		if (id.includes('flash-lite')) return 'gemini-3.5-flash-lite';
		return id.includes('flash') ? 'gemini-3.8-flash' : 'gemini-4-hydrogen';
	}
	if (id.startsWith('grok')) return 'grok-4.5';
	if (id.startsWith('deepseek')) return id.includes('flash') ? 'deepseek-flash' : 'deepseek-v4-pro';
	if (id.includes('fable') || id.includes('mythos')) return 'claude-fable-5-2';
	if (id.includes('haiku')) return 'claude-haiku-5-5';
	if (id.includes('opus')) return 'claude-opus-5-5';
	if (id.includes('sonnet')) return 'claude-sonnet-5-5';
	return null;
}

/**
 * The {@link MODEL_PRICING} key that bills a model string, or null when nothing
 * matches. Strips a vendor prefix (`anthropic/`, `ollama/`), an Ollama tag
 * (`:cloud`) or Vertex snapshot (`@20251101`), and spells a dotted Claude
 * version the API's way (`claude-sonnet-4.5`, as Copilot and OpenCode write it,
 * is `claude-sonnet-4-5`); then tries the exact key, an alias, the id without
 * an effort suffix, and the family fallback.
 */
export function resolvePriceKey(modelId: string): string | null {
	let id = normalizeModelId(modelId)
		.replace(/^[a-z0-9_.-]+\//, '')
		.replace(/[:@].*$/, '');
	if (id.startsWith('claude-')) id = id.replace(/(\d)\.(\d)/g, '$1-$2');
	if (!id) return null;
	for (const candidate of [id, id.replace(EFFORT_SUFFIX, '')]) {
		if (MODEL_PRICING[candidate]) return candidate;
		const alias = MODEL_ALIASES[candidate];
		if (alias) return alias;
	}
	return familyFallbackKey(id);
}

/**
 * Pricing for a model string when it names a known model or family, else null.
 * The null is what lets {@link resolveAgentPricing} tell "unknown model" apart
 * from "a Sonnet-priced model".
 */
function matchModelPricing(modelId?: string | null): PricingConfig | null {
	if (!modelId) return null;
	if (isLocalModel(modelId)) return FREE_PRICING;
	const key = resolvePriceKey(modelId);
	return key ? (MODEL_PRICING[key] ?? null) : null;
}

/**
 * Resolve a model string to its pricing. Tries an exact match, then a family
 * substring match, then the default tier.
 */
export function resolveModelPricing(modelId?: string | null): PricingConfig {
	return matchModelPricing(modelId) ?? DEFAULT_MODEL_PRICING;
}

/**
 * Agents whose usage records count cached input tokens INSIDE `inputTokens`,
 * whatever model they run. A dashboard breakdown reduces their input to the fresh
 * part (so every provider's token fields add up the same way); pricing puts the
 * reads back where the model's rates expect them ({@link inputForPricing}).
 */
export const CACHE_READ_INSIDE_INPUT_AGENTS: ReadonlySet<string> = new Set([
	'codex',
	'copilot-cli',
]);

/**
 * The model a provider's turns ran when the stats row names none: an agent with
 * no `customModel` runs the provider's own default, and a deleted agent leaves
 * only its agent type in the stats rows.
 *
 * Without this, a Codex turn with no model priced at Anthropic Sonnet rates AND
 * with Anthropic's cache-beside-input semantics, so its cached tokens (a subset
 * of input for OpenAI) were billed twice, the second time at the full $3/M
 * input rate. Claude Code has no entry: it reports its own cost, and its default
 * model is the user's plan choice, which the agent type cannot tell us.
 */
const PROVIDER_DEFAULT_MODEL: Readonly<Record<string, string>> = {
	codex: 'gpt-6.2-sol', // `codex debug models` priority 1
	antigravity: 'gemini-4-hydrogen', // the only line `agy models` lists
	grok: 'grok-4.5', // Grok CLI default
};

/** The model a provider runs when nothing names one, or undefined (Claude Code: the plan decides). */
export function providerDefaultModel(agentType: string): string | undefined {
	return PROVIDER_DEFAULT_MODEL[agentType];
}

/**
 * Resolve pricing for a turn from its model when known, else from the agent
 * type that ran it, else the default tier. The model wins because a provider
 * can run another vendor's model (Antigravity offers Claude Sonnet and Opus).
 */
export function resolveAgentPricing(
	modelId?: string | null,
	agentType?: string | null
): PricingConfig {
	if (agentType === 'acp') {
		// Its input is stored without the cached part, whoever made the model.
		return { ...resolveModelPricing(modelId), CACHE_READ_SUBSET_OF_INPUT: false };
	}
	const providerDefault = agentType ? PROVIDER_DEFAULT_MODEL[agentType] : undefined;
	const pricing =
		matchModelPricing(modelId) ??
		(providerDefault ? MODEL_PRICING[providerDefault] : undefined) ??
		DEFAULT_MODEL_PRICING;
	// The rates belong to the model, the way tokens are counted to the agent:
	// Copilot counts a Claude model's cache reads inside the input as well.
	return !pricing.CACHE_READ_SUBSET_OF_INPUT &&
		agentType &&
		CACHE_READ_INSIDE_INPUT_AGENTS.has(agentType)
		? { ...pricing, CACHE_READ_SUBSET_OF_INPUT: true }
		: pricing;
}

/**
 * The input count `pricing` bills correctly, from one with the cache reads taken
 * out: they go back in for a model whose rates expect them there.
 */
export function inputForPricing(
	freshInputTokens: number,
	cacheReadTokens: number,
	pricing: PricingConfig
): number {
	return pricing.CACHE_READ_SUBSET_OF_INPUT ? freshInputTokens + cacheReadTokens : freshInputTokens;
}

/**
 * Whether a turn's price can be estimated. An ACP agent can run any model of any vendor,
 * so without a known model the default tier would be an invented price. For every other
 * provider the fallback is at least a guess about the right vendor.
 */
export function canEstimateCost(modelId?: string | null, agentType?: string | null): boolean {
	return agentType !== 'acp' || matchModelPricing(modelId) !== null;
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
	/** The share of `cacheCreationTokens` written with the 1-hour TTL (a subset, never added). */
	cacheCreation1hTokens: number;
	/** USD cost priced with this model's rate. */
	costUsd: number;
}

/**
 * One model's tokens as its provider reported them (an OpenAI model's cache reads
 * INSIDE its input), with the 1-hour share of its cache writes: everything a cost
 * is derived from. A record that keeps this keeps no cost beside it that it
 * trusts: {@link priceModelSplits} prices it at the CURRENT table, so a price
 * correction reaches every record that holds one.
 */
export type ModelTokenSplit = Omit<ModelCost, 'costUsd'>;

/** The cost of a per-model split at today's rate table. */
export function priceModelSplits(splits: readonly ModelTokenSplit[]): number {
	let costUsd = 0;
	for (const split of splits) costUsd += calculateModelCost(split, split.model || undefined);
	return costUsd;
}

/** A per-model cost without its cost: the split it was priced from. */
export function modelTokenSplit(cost: ModelCost): ModelTokenSplit {
	return {
		model: cost.model,
		inputTokens: cost.inputTokens,
		outputTokens: cost.outputTokens,
		cacheReadTokens: cost.cacheReadTokens,
		cacheCreationTokens: cost.cacheCreationTokens,
		cacheCreation1hTokens: cost.cacheCreation1hTokens,
	};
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
				cacheCreation1hTokens: bucket.cacheCreation1hTokens,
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
