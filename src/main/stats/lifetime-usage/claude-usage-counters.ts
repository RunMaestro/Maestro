/**
 * Claude Code's own lifetime usage counters, as an estimate of the Claude usage
 * whose transcripts are gone.
 *
 * Claude Code keeps `<config dir>/stats-cache.json`: per model its lifetime
 * token split (`modelUsage`), per day each model's input plus output
 * (`dailyModelTokens`), and per day its session count (`dailyActivity`). Those
 * survive transcript pruning, so for a period whose transcripts were deleted they
 * are the only record of what was used.
 *
 * - A day's split is each model's lifetime split in that day's share of the
 *   model's input plus output (the only per-day number the file keeps). The file
 *   names no 1-hour cache writes, so they price at the 5-minute rate.
 * - Account dirs can hold COPIES of the same history (one pool linked into
 *   several dirs), so copies are never summed: each day is the larger reading of
 *   every copy (`mergeClaudeCounterDays`), and the lifetime cache keeps it, since
 *   Claude Code rewrites the file and may stop writing it.
 * - The counters never add on top of conversations the ledger already holds: per
 *   calendar month of the period they cover, each number counts at the larger of
 *   the counters and the ledger's own Claude conversations on this computer
 *   (`estimateFromClaudeCounters`), and only that excess is the estimate.
 *
 * Pure: the caller reads the files and keeps the result.
 */

import { priceModelSplits, type ModelTokenSplit } from '../../../shared/modelPricing';
import { toLocalYmd } from '../../../shared/localDay';
import type { CachedSessionStats, ClaudeCounterDay } from '../../utils/statsCache';

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** A finite non-negative number, else 0. */
function count(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One counter file as days, and the models it could not place on any day. */
export interface ClaudeCounterFileDays {
	days: Record<string, ClaudeCounterDay>;
	/** Models with lifetime usage but no day to spread it over: left out. */
	undatedModels: string[];
}

/** Read one parsed `stats-cache.json` into days. A file of another shape yields no day. */
export function claudeCounterFileDays(raw: unknown): ClaudeCounterFileDays {
	const result: ClaudeCounterFileDays = { days: {}, undatedModels: [] };
	if (!isRecord(raw) || !isRecord(raw.modelUsage) || !Array.isArray(raw.dailyModelTokens)) {
		return result;
	}
	const daily: Array<{ date: string; byModel: Record<string, number> }> = [];
	const weightOf = new Map<string, number>();
	for (const day of raw.dailyModelTokens) {
		if (!isRecord(day) || typeof day.date !== 'string' || !YMD.test(day.date)) continue;
		if (!isRecord(day.tokensByModel)) continue;
		const byModel: Record<string, number> = {};
		for (const [model, tokens] of Object.entries(day.tokensByModel)) {
			const weight = count(tokens);
			if (weight === 0) continue;
			byModel[model] = weight;
			weightOf.set(model, (weightOf.get(model) ?? 0) + weight);
		}
		daily.push({ date: day.date, byModel });
	}

	const lifetime = new Map<string, Omit<ModelTokenSplit, 'model'>>();
	for (const [model, usage] of Object.entries(raw.modelUsage)) {
		if (!isRecord(usage)) continue;
		const split = {
			inputTokens: count(usage.inputTokens),
			outputTokens: count(usage.outputTokens),
			cacheReadTokens: count(usage.cacheReadInputTokens),
			cacheCreationTokens: count(usage.cacheCreationInputTokens),
			cacheCreation1hTokens: 0,
		};
		if (Object.values(split).every((value) => value === 0)) continue;
		if (!weightOf.get(model)) {
			result.undatedModels.push(model);
			continue;
		}
		lifetime.set(model, split);
	}

	for (const { date, byModel } of daily) {
		const splits: ModelTokenSplit[] = [];
		for (const [model, weight] of Object.entries(byModel)) {
			const total = lifetime.get(model);
			if (!total) continue;
			const share = weight / (weightOf.get(model) ?? weight);
			splits.push({
				model,
				inputTokens: Math.round(total.inputTokens * share),
				outputTokens: Math.round(total.outputTokens * share),
				cacheReadTokens: Math.round(total.cacheReadTokens * share),
				cacheCreationTokens: Math.round(total.cacheCreationTokens * share),
				cacheCreation1hTokens: 0,
			});
		}
		if (splits.length > 0) result.days[date] = { byModel: splits, sessions: 0 };
	}

	if (Array.isArray(raw.dailyActivity)) {
		for (const day of raw.dailyActivity) {
			if (!isRecord(day) || typeof day.date !== 'string') continue;
			const kept = result.days[day.date];
			if (kept) kept.sessions = Math.round(count(day.sessionCount));
		}
	}
	return result;
}

/** What a counter day costs at today's table. */
function dayCost(day: ClaudeCounterDay): number {
	return priceModelSplits(day.byModel);
}

/**
 * Keep, per day, the larger reading of `kept` and `fresh` (copies of one
 * history, never summed). Mutates `kept`; returns whether it changed.
 */
export function mergeClaudeCounterDays(
	kept: Record<string, ClaudeCounterDay>,
	fresh: Readonly<Record<string, ClaudeCounterDay>>
): boolean {
	let changed = false;
	for (const [date, day] of Object.entries(fresh)) {
		const previous = kept[date];
		if (!previous) {
			kept[date] = structuredClone(day);
			changed = true;
			continue;
		}
		const larger = dayCost(day) > dayCost(previous) + 1e-9;
		const sessions = Math.max(previous.sessions, day.sessions);
		if (larger) {
			kept[date] = { byModel: structuredClone(day.byModel), sessions };
			changed = true;
		} else if (sessions !== previous.sessions) {
			previous.sessions = sessions;
			changed = true;
		}
	}
	return changed;
}

/** The numbers the counters add above the ledger. */
export interface ClaudeCounterEstimate {
	sessions: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	costUsd: number;
}

type Tally = ClaudeCounterEstimate;

function emptyTally(): Tally {
	return {
		sessions: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: 0,
	};
}

const TALLY_FIELDS = [
	'sessions',
	'inputTokens',
	'outputTokens',
	'cacheReadTokens',
	'cacheCreationTokens',
	'costUsd',
] as const;

/**
 * The usage the counters hold above the ledger: per calendar month of the days
 * they cover, every number at the larger of the two, and the excess returned.
 * `ledger` is the Claude conversations already counted on this computer (never
 * another computer's: the counters are this computer's), each with its cost.
 * Days before `firstUsedMs` are left out, as conversations before it are. Null
 * when the counters cover no day.
 */
export function estimateFromClaudeCounters(
	counters: Readonly<Record<string, ClaudeCounterDay>>,
	ledger: Iterable<{ entry: CachedSessionStats; costUsd: number }>,
	firstUsedMs?: number
): ClaudeCounterEstimate | null {
	const firstUsedDay = firstUsedMs !== undefined ? toLocalYmd(firstUsedMs) : '';
	const days = Object.keys(counters)
		.filter((date) => YMD.test(date) && date >= firstUsedDay)
		.sort();
	if (days.length === 0) return null;
	const firstDay = days[0];
	const lastDay = days[days.length - 1];

	const counted = new Map<string, Tally>();
	for (const date of days) {
		const day = counters[date];
		const month = counted.get(date.slice(0, 7)) ?? emptyTally();
		counted.set(date.slice(0, 7), month);
		month.sessions += day.sessions;
		month.costUsd += dayCost(day);
		for (const split of day.byModel) {
			month.inputTokens += split.inputTokens;
			month.outputTokens += split.outputTokens;
			month.cacheReadTokens += split.cacheReadTokens;
			month.cacheCreationTokens += split.cacheCreationTokens;
		}
	}

	// The ledger's conversations in the same days, by the month of their last activity.
	const held = new Map<string, Tally>();
	for (const { entry, costUsd } of ledger) {
		if (!(entry.fileMtimeMs > 0)) continue;
		const date = toLocalYmd(entry.fileMtimeMs);
		if (date < firstDay || date > lastDay) continue;
		const month = held.get(date.slice(0, 7)) ?? emptyTally();
		held.set(date.slice(0, 7), month);
		month.sessions += 1;
		month.inputTokens += entry.inputTokens;
		month.outputTokens += entry.outputTokens;
		month.cacheReadTokens += entry.cacheReadTokens + (entry.cachedInputTokens ?? 0);
		month.cacheCreationTokens += entry.cacheCreationTokens;
		month.costUsd += costUsd;
	}

	const excess = emptyTally();
	for (const [month, tally] of counted) {
		const kept = held.get(month) ?? emptyTally();
		for (const field of TALLY_FIELDS) excess[field] += Math.max(0, tally[field] - kept[field]);
	}
	return excess;
}
