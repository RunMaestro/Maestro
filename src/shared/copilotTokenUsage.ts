/**
 * Token accounting for Copilot CLI usage records.
 *
 * Copilot reports `inputTokens` as everything sent to the model: fresh input,
 * cache reads and cache writes together, for every model it runs. Its own
 * itemized breakdown (`tokenDetails` on `session.shutdown`) adds up that way:
 * `input + cache_read + cache_write === inputTokens`. No Electron imports, so
 * the CLI can bundle it.
 */

/** The counts on `modelMetrics[model].usage` and on the SDK's `assistant.usage`. */
export interface CopilotUsageRecord {
	inputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
}

/**
 * Split a Copilot input count the way Maestro stores it: cache reads INSIDE the
 * input, cache writes BESIDE it (the same split as `splitCodexInput`).
 *
 * Context size, token totals and pricing all add the writes to the input, so
 * leaving them inside counts them twice. Writes are capped at the uncached
 * input: a malformed record never yields more tokens than it reported. The
 * writes taken out are also returned as `UsageStats.inputCacheWriteTokens`.
 */
export function splitCopilotInput(usage: CopilotUsageRecord | undefined): {
	inputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	inputCacheWriteTokens?: number;
} {
	const input = usage?.inputTokens || 0;
	const cacheReadTokens = usage?.cacheReadTokens || 0;
	const cacheCreationTokens = Math.max(
		0,
		Math.min(usage?.cacheWriteTokens || 0, input - cacheReadTokens)
	);
	return {
		inputTokens: input - cacheCreationTokens,
		cacheReadTokens,
		cacheCreationTokens,
		...(cacheCreationTokens > 0 ? { inputCacheWriteTokens: cacheCreationTokens } : {}),
	};
}
