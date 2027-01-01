/**
 * Token accounting for Codex CLI rollout transcripts.
 *
 * Codex reports usage in two shapes and only one of them is incremental:
 *
 * - `turn.completed` carries `usage` for THAT turn (legacy / app-server format).
 * - `event_msg` + `payload.type === 'token_count'` carries
 *   `info.last_token_usage` for that turn AND `info.total_token_usage`, which is
 *   the running SESSION TOTAL.
 *
 * Summing `total_token_usage` across events is the trap: a session with N turns
 * then reports 1+2+...+N times its real tokens, so cost grows with the SQUARE of
 * the conversation length. On a real corpus that inflated 1.3B input tokens into
 * 75B and turned a ~$350 estimate into ~$250,000, which is why Codex could
 * outrank Claude on a dashboard driven almost entirely by Claude agents.
 *
 * Every Codex transcript scan goes through this accumulator so the three call
 * sites that used to hand-roll the sum cannot disagree again. No Electron
 * imports, so the CLI can bundle it.
 */

/** Per-turn usage as it appears on `turn.completed` and `info.last_token_usage`. */
export interface CodexUsageRecord {
	input_tokens?: number;
	output_tokens?: number;
	cached_input_tokens?: number;
	cache_write_input_tokens?: number;
	reasoning_output_tokens?: number;
	total_tokens?: number;
}

/** The `info` object on a `token_count` event payload. */
export interface CodexTokenCountInfo {
	total_token_usage?: CodexUsageRecord | null;
	last_token_usage?: CodexUsageRecord | null;
	model_context_window?: number;
}

function num(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Split a Codex input count the way Maestro stores it: cache reads INSIDE the
 * input, cache writes BESIDE it.
 *
 * Codex counts both inside `input_tokens`. Everything that adds a usage record up
 * (context size, throughput, pricing, dashboard totals) adds cache writes to the
 * input, so leaving them inside would count them twice. Writes are capped at the
 * uncached input: a malformed record never yields more tokens than it reported.
 */
export function splitCodexInput(usage: CodexUsageRecord): {
	inputTokens: number;
	cachedTokens: number;
	cacheWriteTokens: number;
} {
	const input = num(usage.input_tokens);
	const cachedTokens = num(usage.cached_input_tokens);
	const cacheWriteTokens = Math.max(
		0,
		Math.min(num(usage.cache_write_input_tokens), input - cachedTokens)
	);
	return { inputTokens: input - cacheWriteTokens, cachedTokens, cacheWriteTokens };
}

/** How full the context window was at one model call, in `UsageStats` field names. */
export interface CodexCallOccupancy {
	inputTokens: number;
	outputTokens: number;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
	inputCacheWriteTokens?: number;
	reasoningTokens: number;
}

/**
 * One Codex model call's usage as an occupancy snapshot, or null when it is empty.
 *
 * After it compacts a conversation, Codex writes a record that is no call at all:
 * every field is zero except `total_tokens`, its estimate of what is left. Taking
 * that for an empty record would report the nearly full call before it.
 */
export function codexCallOccupancy(
	call: CodexUsageRecord | null | undefined
): CodexCallOccupancy | null {
	const reportedInput = num(call?.input_tokens) || num(call?.total_tokens);
	if (!call || reportedInput <= 0) return null;
	const { inputTokens, cachedTokens, cacheWriteTokens } = splitCodexInput({
		...call,
		input_tokens: reportedInput,
	});
	return {
		inputTokens,
		outputTokens: num(call.output_tokens),
		cacheReadInputTokens: cachedTokens,
		cacheCreationInputTokens: cacheWriteTokens,
		...(cacheWriteTokens > 0 ? { inputCacheWriteTokens: cacheWriteTokens } : {}),
		reasoningTokens: num(call.reasoning_output_tokens),
	};
}

/** Whether two cumulative usage records report the same totals. */
function sameUsage(a: CodexUsageRecord, b: CodexUsageRecord): boolean {
	return (
		num(a.input_tokens) === num(b.input_tokens) &&
		num(a.cached_input_tokens) === num(b.cached_input_tokens) &&
		num(a.cache_write_input_tokens) === num(b.cache_write_input_tokens) &&
		num(a.output_tokens) === num(b.output_tokens) &&
		num(a.reasoning_output_tokens) === num(b.reasoning_output_tokens) &&
		num(a.total_tokens) === num(b.total_tokens)
	);
}

/**
 * Accumulates a Codex session's real token totals from its rollout events.
 *
 * Reasoning output is already INSIDE `output_tokens` (Codex's own
 * `blended_total` is non-cached input plus output, with no reasoning term, and
 * `total_tokens` equals `input_tokens + output_tokens`), so it is never added a
 * second time. `cachedTokens` stays a SUBSET of `inputTokens`, matching how
 * Codex reports it. Pricing accounts for that via `CACHE_READ_SUBSET_OF_INPUT`
 * in `modelPricing`. `cacheWriteTokens` is NOT in `inputTokens`: see
 * {@link splitCodexInput}.
 */
export class CodexTokenCounts {
	private input = 0;
	private output = 0;
	private cached = 0;
	private cacheWrites = 0;
	private sawAny = false;
	/** Last `total_token_usage` seen, for the delta fallback below. */
	private previousTotal: CodexUsageRecord | null = null;

	/** Add a per-turn usage record (`turn.completed.usage`). */
	addTurn(usage: CodexUsageRecord | null | undefined): void {
		if (!usage) return;
		this.input += num(usage.input_tokens);
		// `reasoning_output_tokens` is a subset of `output_tokens`, not an addition.
		this.output += num(usage.output_tokens);
		this.cached += num(usage.cached_input_tokens);
		this.cacheWrites += num(usage.cache_write_input_tokens);
		this.sawAny = true;
	}

	/**
	 * Add a `token_count` event. Prefers `last_token_usage` (the turn's own
	 * numbers). When only the cumulative `total_token_usage` is present, adds the
	 * delta since the previous event instead of the whole running total; a total
	 * that moves BACKWARDS means the session restarted its counter (a resume or a
	 * fork), so the new value is taken whole rather than clamped to zero.
	 *
	 * Codex writes `token_count` again with an unchanged `total_token_usage` when
	 * only its rate limits change. That repeat still carries the previous turn's
	 * `last_token_usage`, so it is skipped rather than counted a second time.
	 */
	addTokenCountEvent(info: CodexTokenCountInfo | null | undefined): void {
		if (!info) return;

		if (
			info.total_token_usage &&
			this.previousTotal &&
			sameUsage(info.total_token_usage, this.previousTotal)
		) {
			return;
		}

		if (info.last_token_usage) {
			this.addTurn(info.last_token_usage);
			// Keep the baseline current so a later event that drops
			// `last_token_usage` still produces a correct delta.
			if (info.total_token_usage) this.previousTotal = info.total_token_usage;
			return;
		}

		const total = info.total_token_usage;
		if (!total) return;

		const previous = this.previousTotal;
		const restarted = previous !== null && num(total.input_tokens) < num(previous.input_tokens);
		const base = restarted ? null : previous;

		this.input += num(total.input_tokens) - num(base?.input_tokens);
		this.output += num(total.output_tokens) - num(base?.output_tokens);
		this.cached += num(total.cached_input_tokens) - num(base?.cached_input_tokens);
		this.cacheWrites += num(total.cache_write_input_tokens) - num(base?.cache_write_input_tokens);
		this.sawAny = true;
		this.previousTotal = total;
	}

	private get split(): ReturnType<typeof splitCodexInput> {
		return splitCodexInput({
			input_tokens: this.input,
			cached_input_tokens: this.cached,
			cache_write_input_tokens: this.cacheWrites,
		});
	}

	/** Total input tokens, cached reads included and cache writes left out. */
	get inputTokens(): number {
		return this.split.inputTokens;
	}

	/** Total output tokens. Codex already counts reasoning tokens inside them. */
	get outputTokens(): number {
		return this.output;
	}

	/** Cached input tokens - a SUBSET of {@link inputTokens}, not an addition. */
	get cachedTokens(): number {
		return this.cached;
	}

	/** Input tokens written to the prompt cache, beside {@link inputTokens}. */
	get cacheWriteTokens(): number {
		return this.split.cacheWriteTokens;
	}

	/** True when no usage event contributed anything. */
	get isEmpty(): boolean {
		return !this.sawAny || (this.input === 0 && this.output === 0 && this.cached === 0);
	}
}
