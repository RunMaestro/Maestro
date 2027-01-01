/**
 * Which fields of a usage record say how full the context window is.
 *
 * Shared by the renderer's tab gauges and the main process's group chat gauges,
 * so a participant card and a normal tab read the same number.
 */

/** Token fields a context gauge measures occupancy from. */
export interface GaugeTokenStats {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadInputTokens?: number;
	cacheCreationInputTokens?: number;
	inputCacheWriteTokens?: number;
}

/**
 * Pick the token fields a context GAUGE should measure from a stored usage record.
 *
 * A tab's top-level usage fields are not occupancy for Claude Code: its result
 * message sums every internal API call of the turn, so a turn that made seven
 * calls of ~75k input reports ~526k. The overflow guards in
 * `estimateContextUsage` / `calculateContextDisplay` only catch that sum once it
 * EXCEEDS the window, which a 200k window does within a few calls and a 1M
 * window almost never does - so the sum was rendered as if it were the context
 * size and climbed with every request (issue #1782). The parser attaches the
 * LAST internal call's usage as `absoluteUsage`, and a single call's input is
 * what was physically sent to the model, so that snapshot is the reading.
 *
 * Codex has the same split: its stream carries the thread's running total, and the
 * snapshot is its last model call, read from its session log.
 *
 * A record with no snapshot (older persisted tabs, a Codex agent on an SSH host,
 * providers whose top-level fields are already occupancy) falls through to the
 * top-level fields, where the overflow guards still apply.
 *
 * @param stats - Stored usage for a tab, optionally carrying an occupancy snapshot
 * @returns The token fields to hand to `calculateContextDisplay`
 */
export function resolveGaugeTokenStats(
	stats: GaugeTokenStats & { absoluteUsage?: GaugeTokenStats }
): GaugeTokenStats {
	return stats.absoluteUsage ?? stats;
}
