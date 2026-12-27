/**
 * Conductor activity a leaderboard submission carries, beyond the time and
 * delegation split: lifetime tokens, weekly busy time and concurrency,
 * lifetime delegation counts, and all-time peaks. All per install, all optional on the wire, each
 * group sent or omitted on its own. The site stores them for internal ranking
 * (`conductor_install_stats`, `conductor_install_weeks` in RunMaestro.ai).
 *
 * The weeks carry an ISO week key and durations only: no timestamps and no
 * hours of day.
 *
 * Imports only other shared modules, so main, renderer and CLI share it.
 */

import type { ActivityCounts } from './activityCounters';
import type { AgentActivityWeek } from './agentActivityWeeks';
import type { DelegationDayPeaks } from './delegation';
import { billableInputTokens, resolveAgentPricing } from './modelPricing';
import type { TokenHourPeaks } from './tokenSpeed';
import { mergeUsagePeaks, type UsagePeaks } from './usagePeaks';

/** How many ISO weeks (including the current one) each submission reports. */
export const LEADERBOARD_ACTIVITY_WEEKS = 8;

/** Most providers listed in `tokenUsage.byProvider`; the site rejects more. */
export const LEADERBOARD_MAX_PROVIDERS = 20;

/**
 * How the token counts in a submission are measured. The site keeps the larger
 * of the stored and submitted value per column, so a correction that LOWERS a
 * count only lands when it can tell the two apart: a higher version replaces
 * the stored counts once, and a lower one is ignored after that. Raise this
 * only for a change in what the counts mean.
 *
 * - 1 (sent without the field): raw provider counts. Codex and Grok report
 *   cache reads inside input, so input + cache read counted each hit twice.
 * - 2: `inputTokens` never includes cache reads, for every provider.
 */
export const LEADERBOARD_TOKEN_ACCOUNTING_VERSION = 2;

/** Token and cost totals, as summed from `query_events`. */
export interface TokenTotals {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	/** Estimated USD. */
	costUsd: number;
}

/** Lifetime totals for one provider (`query_events.agent_type`). */
export interface AgentTypeTokenTotals extends TokenTotals {
	agentType: string;
	/** Turns that reported any usage. */
	pricedTurns: number;
}

/** `inputTokens` here never includes cache reads, so the four counts add up. */
export interface LeaderboardTokenUsage extends TokenTotals {
	/** See `LEADERBOARD_TOKEN_ACCOUNTING_VERSION`. */
	accountingVersion: number;
	pricedTurns: number;
	/** Per provider, most tokens first. */
	byProvider?: Array<TokenTotals & { agentType: string }>;
}

/**
 * All-time records for this install: the busiest token hour, the most delegated
 * day, and the high-water marks the achievement card shows. Magnitudes only,
 * never when a record was set.
 */
export type LeaderboardPeaks = TokenHourPeaks & DelegationDayPeaks & UsagePeaks;

export interface LeaderboardActivityFields {
	tokenUsage?: LeaderboardTokenUsage;
	activityWeeks?: AgentActivityWeek[];
	delegationCounts?: ActivityCounts;
	peaks?: LeaderboardPeaks;
}

/**
 * Longest week the site accepts, in ms. A local ISO week that holds the autumn
 * DST change runs an hour longer, so its figures are clamped to this.
 */
export const LEADERBOARD_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** The provider ids the site accepts; every Maestro agent id fits. */
const AGENT_TYPE_PATTERN = /^[a-z0-9-]{1,32}$/;

const isCount = (n: number) => Number.isFinite(n) && n >= 0;

/**
 * The site takes integer counts only and drops the whole group on a
 * fraction, so every count is rounded before it goes on the wire.
 */
function roundCounts<T extends TokenTotals & { pricedTurns: number }>(row: T): T {
	return {
		...row,
		inputTokens: Math.round(row.inputTokens),
		outputTokens: Math.round(row.outputTokens),
		cacheReadTokens: Math.round(row.cacheReadTokens),
		cacheCreationTokens: Math.round(row.cacheCreationTokens),
		pricedTurns: Math.round(row.pricedTurns),
	};
}

/**
 * Take cache reads out of `inputTokens` for a provider that reports them inside
 * it, by the same rule the Usage Dashboard and the share card use.
 */
function separateCacheReads<T extends AgentTypeTokenTotals>(row: T): T {
	return {
		...row,
		inputTokens: billableInputTokens(row, resolveAgentPricing(undefined, row.agentType)),
	};
}

function totalTokens(t: TokenTotals): number {
	return t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheCreationTokens;
}

/** Cost to the micro-dollar, so float sums do not travel as 0.30000000000000004. */
function roundUsd(usd: number): number {
	return Math.round(usd * 1e6) / 1e6;
}

/**
 * Lifetime token usage for a submission, from per-provider totals, or null when
 * nothing was recorded. A provider row with a non-finite or negative figure is
 * dropped whole rather than sent half-wrong.
 */
export function leaderboardTokenUsage(rows: AgentTypeTokenTotals[]): LeaderboardTokenUsage | null {
	const valid = rows
		.filter(
			(row) =>
				AGENT_TYPE_PATTERN.test(row.agentType) &&
				[
					row.inputTokens,
					row.outputTokens,
					row.cacheReadTokens,
					row.cacheCreationTokens,
					row.costUsd,
					row.pricedTurns,
				].every(isCount)
		)
		.map(separateCacheReads)
		.map(roundCounts);

	const usage: LeaderboardTokenUsage = {
		accountingVersion: LEADERBOARD_TOKEN_ACCOUNTING_VERSION,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: 0,
		pricedTurns: 0,
	};
	for (const row of valid) {
		usage.inputTokens += row.inputTokens;
		usage.outputTokens += row.outputTokens;
		usage.cacheReadTokens += row.cacheReadTokens;
		usage.cacheCreationTokens += row.cacheCreationTokens;
		usage.costUsd += row.costUsd;
		usage.pricedTurns += row.pricedTurns;
	}
	if (totalTokens(usage) <= 0 && usage.costUsd <= 0) return null;
	usage.costUsd = roundUsd(usage.costUsd);

	const byProvider = valid
		.filter((row) => totalTokens(row) > 0 || row.costUsd > 0)
		.sort((a, b) => totalTokens(b) - totalTokens(a) || a.agentType.localeCompare(b.agentType))
		.slice(0, LEADERBOARD_MAX_PROVIDERS)
		.map((row) => ({
			agentType: row.agentType,
			inputTokens: row.inputTokens,
			outputTokens: row.outputTokens,
			cacheReadTokens: row.cacheReadTokens,
			cacheCreationTokens: row.cacheCreationTokens,
			costUsd: roundUsd(row.costUsd),
		}));
	if (byProvider.length > 0) usage.byProvider = byProvider;
	return usage;
}

/**
 * Activity weeks in the shape the site accepts. It drops the whole list over
 * one bad week, so each week is made valid here or left out: integer ms,
 * `busyMs` at most one week, `agentBusyMs` between `busyMs` and
 * `peak` weeks, and no week without busy time or a busy agent.
 */
export function leaderboardActivityWeeks(weeks: AgentActivityWeek[]): AgentActivityWeek[] {
	const result: AgentActivityWeek[] = [];
	for (const week of weeks) {
		const peak = Math.round(week.peakConcurrentAgents);
		const busyMs = Math.min(Math.round(week.busyMs), LEADERBOARD_WEEK_MS);
		const agentBusyMs = Math.round(week.agentBusyMs);
		if (![peak, busyMs, agentBusyMs].every(Number.isFinite) || busyMs <= 0 || peak < 1) continue;
		result.push({
			week: week.week,
			busyMs,
			agentBusyMs: Math.min(Math.max(agentBusyMs, busyMs), peak * LEADERBOARD_WEEK_MS),
			peakConcurrentAgents: peak,
		});
	}
	return result;
}

/**
 * The peaks for a submission as whole numbers, or null when none was ever set.
 * `usagePeaks` comes straight from settings, so it is sanitized here; a bad
 * computed figure reads 0, which can never lower a record the site holds.
 */
export function leaderboardPeaks(
	tokens: TokenHourPeaks,
	delegation: DelegationDayPeaks,
	usagePeaks: Partial<UsagePeaks> | null | undefined
): LeaderboardPeaks | null {
	const whole = (n: number) => (isCount(n) ? Math.round(n) : 0);
	const peaks: LeaderboardPeaks = {
		maxOutputTokensPerHour: whole(tokens.maxOutputTokensPerHour),
		maxTokensPerHour: whole(tokens.maxTokensPerHour),
		maxDelegatedMsPerDay: whole(delegation.maxDelegatedMsPerDay),
		maxDelegationsPerDay: whole(delegation.maxDelegationsPerDay),
		...mergeUsagePeaks(null, usagePeaks),
	};
	return Object.values(peaks).some((n) => n > 0) ? peaks : null;
}
