// Auto Run history reconciliation.
//
// The Auto Run runners (renderer batch runner and CLI batch processor) keep
// cumulative counters in memory: tasks completed, tokens, cost, elapsed time.
// Those counters reset whenever an Auto Run spans a process/runtime boundary
// (app restart, resume, manual stop/restart, process kill). The per-task
// history entries, however, persist on disk. This module reconstructs the
// cumulative totals from the durable history so the final summary survives
// restarts, and merges them with the live counters via Math.max so neither
// source can undercount the other.
//
// This is shared between the renderer and the CLI so both surfaces report the
// same cumulative stats. One difference: the desktop's clock carries over a
// restart by itself, so the desktop keeps its own time (`reconcileFinalTotals`).

import { reportedInputTokens } from './modelUsage';
import type { HistoryEntry } from './types';

// Only the fields reconciliation needs. Accepts both the shared HistoryEntry
// and the renderer's extension of it.
export type AutoRunHistoryEntry = Pick<
	HistoryEntry,
	'type' | 'summary' | 'usageStats' | 'elapsedTimeMs' | 'timestamp' | 'completedTaskCount'
>;

export interface FinalSummaryTotals {
	totalCompletedTasks: number;
	totalElapsedMs: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCost: number;
}

export interface AutoRunHistoryTotals extends FinalSummaryTotals {
	entryCount: number;
}

// Every way a run can END. This set IS the run boundary: `aggregateAutoRunHistoryTotals`
// scans back to the most recent match and sums only what follows, so a terminal
// state missing from this list makes the next run absorb this run's task rows.
// Adding a new terminal outcome means adding it here in the same change.
const FINAL_AUTORUN_SUMMARY_RE =
	/^Auto Run (completed|completed with stalls|stalled|stopped|killed|failed|halted):/;
const LOOP_SUMMARY_RE = /^Loop \d+(?: \(final\))? completed:/;
// The CLI and desktop word some goal-run control entries differently; both
// are listed on purpose so neither runner's summaries inflate task counts.
const CONTROL_SUMMARY_PREFIXES = [
	'Auto Run started in worktree',
	'Auto Run error:',
	'PR created:',
	'PR creation failed:',
	'Document stalled:',
	'Goal-Driven Auto Run started',
	'Goal progress:',
	'Goal completed',
	'Goal run deadlocked',
	'Goal run hit a deadlock',
	'Goal run hit iteration limit',
	'Goal run reached its iteration limit',
	'Goal run stalled',
	'Goal run stopped',
	'Goal run failed verification',
	'Verify command passed (',
	'Verify command failed (',
];

function isFinalAutoRunSummary(entry: AutoRunHistoryEntry): boolean {
	// Real per-task rows carry completedTaskCount; summary/control rows never do.
	// A genuine task summary can still read like a control phrase (e.g.
	// "Auto Run completed: ..." pasted into a task), so trust the field first.
	if (entry.completedTaskCount !== undefined) return false;
	return entry.type === 'AUTO' && FINAL_AUTORUN_SUMMARY_RE.test(entry.summary);
}

function isAutoRunControlEntry(entry: AutoRunHistoryEntry): boolean {
	if (entry.type !== 'AUTO') return true;
	// A persisted task row (completedTaskCount set) is real work, never a control
	// row, regardless of how its free-form summary happens to read.
	if (entry.completedTaskCount !== undefined) return false;
	if (isFinalAutoRunSummary(entry)) return true;
	if (LOOP_SUMMARY_RE.test(entry.summary)) return true;
	return CONTROL_SUMMARY_PREFIXES.some((prefix) => entry.summary.startsWith(prefix));
}

/**
 * Reconstruct cumulative Auto Run work stats from persisted history entries.
 *
 * The runner keeps in-memory counters, but those reset if an Auto Run spans
 * process/runtime boundaries. The history file is the durable source for the
 * final summary, so aggregate entries after the previous final summary and
 * exclude summary/control rows that would double-count task work.
 *
 * A row written after the boundary can still belong to the run that ended there:
 * Force Kill writes the summary first, and the task it interrupted settles, and
 * writes its row, once the process is gone. Such a task began before the boundary.
 *
 * Known limitation: the run boundary is the last persisted final-summary row.
 * If a prior run crashed or was force-quit before writing its final summary,
 * its task rows fall inside this window and inflate the totals. Because callers
 * merge with `Math.max`, that inflation wins over the live counter. Filtering by
 * a per-run start timestamp would close this gap; until every run writes a start
 * marker, treat the aggregate as an upper bound rather than an exact count. The
 * desktop does not take a run's time from here at all (`reconcileFinalTotals`).
 */
export function aggregateAutoRunHistoryTotals(
	entries: ReadonlyArray<AutoRunHistoryEntry>
): AutoRunHistoryTotals | null {
	const orderedEntries = [...entries]
		.filter((entry) => entry.type === 'AUTO')
		.sort((a, b) => a.timestamp - b.timestamp);
	let previousFinalSummaryIndex = -1;
	for (let i = orderedEntries.length - 1; i >= 0; i--) {
		if (isFinalAutoRunSummary(orderedEntries[i])) {
			previousFinalSummaryIndex = i;
			break;
		}
	}
	const previousRunEnd = orderedEntries[previousFinalSummaryIndex]?.timestamp ?? -Infinity;
	const currentRunEntries = orderedEntries.slice(previousFinalSummaryIndex + 1);
	const taskEntries = currentRunEntries.filter(
		(entry) =>
			!isAutoRunControlEntry(entry) &&
			entry.timestamp - (entry.elapsedTimeMs ?? 0) >= previousRunEnd
	);

	if (taskEntries.length === 0) return null;

	return taskEntries.reduce<AutoRunHistoryTotals>(
		(totals, entry) => {
			const usageStats = entry.usageStats;
			// `?? 1` is a deliberate FLOOR for legacy rows written before
			// `completedTaskCount` existed. Such a row may represent several tasks,
			// and nothing on disk says how many, so one-per-row is the only honest
			// reading - it can undercount an old run, never overcount one. Rows
			// written by current code always carry the exact count.
			totals.totalCompletedTasks += Math.max(0, entry.completedTaskCount ?? 1);
			totals.totalElapsedMs += entry.elapsedTimeMs || 0;
			totals.totalInputTokens += reportedInputTokens(usageStats);
			totals.totalOutputTokens += usageStats?.outputTokens || 0;
			totals.totalCost += usageStats?.totalCostUsd || 0;
			totals.entryCount += 1;
			return totals;
		},
		{
			totalCompletedTasks: 0,
			totalElapsedMs: 0,
			totalInputTokens: 0,
			totalOutputTokens: 0,
			totalCost: 0,
			entryCount: 0,
		}
	);
}

/** How a finished run ended, read from the entries it left (`finishedAutoRunFromHistory()`). */
export interface FinishedAutoRun {
	completedTasks: number;
	elapsedTimeMs: number;
	wasStopped: boolean;
}

/**
 * How the task run that started at `startedAt` ended, from the history it wrote: its final summary
 * and the task rows before it. Null while no final summary is there (the run did not record one, or
 * `entries` do not reach it). Both times are the clock of the computer that ran it.
 */
export function finishedAutoRunFromHistory(
	entries: ReadonlyArray<AutoRunHistoryEntry>,
	startedAt: number
): FinishedAutoRun | null {
	const run = entries
		.filter((entry) => entry.type === 'AUTO' && entry.timestamp >= startedAt)
		.sort((a, b) => a.timestamp - b.timestamp);
	const end = run.findIndex(isFinalAutoRunSummary);
	if (end === -1) return null;
	const totals = aggregateAutoRunHistoryTotals(run.slice(0, end));
	return {
		completedTasks: totals?.totalCompletedTasks ?? 0,
		elapsedTimeMs: run[end].elapsedTimeMs ?? totals?.totalElapsedMs ?? 0,
		wasStopped: /^Auto Run (stopped|killed|failed|halted):/.test(run[end].summary),
	};
}

export function mergeFinalSummaryTotals(
	runtimeTotals: FinalSummaryTotals,
	historyTotals: AutoRunHistoryTotals | null
): FinalSummaryTotals {
	if (!historyTotals) return runtimeTotals;

	return {
		totalCompletedTasks: Math.max(
			runtimeTotals.totalCompletedTasks,
			historyTotals.totalCompletedTasks
		),
		totalElapsedMs: Math.max(runtimeTotals.totalElapsedMs, historyTotals.totalElapsedMs),
		totalInputTokens: Math.max(runtimeTotals.totalInputTokens, historyTotals.totalInputTokens),
		totalOutputTokens: Math.max(runtimeTotals.totalOutputTokens, historyTotals.totalOutputTokens),
		totalCost: Math.max(runtimeTotals.totalCost, historyTotals.totalCost),
	};
}
