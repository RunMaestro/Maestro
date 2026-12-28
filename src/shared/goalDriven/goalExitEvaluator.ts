/**
 * Exit evaluator for Goal-Driven Auto Run mode.
 *
 * Pure decision function: given the run's history and config, decide whether
 * the next iteration should run or the run should stop (and why). It is the
 * goal-driven counterpart to the task-mode stop logic in
 * `src/renderer/hooks/batch/internal/useBatchRunner.ts` (all-tasks-checked,
 * loop-limit, stall detection), but driven by self-reported progress instead
 * of `- [ ]` checkbox counts.
 *
 * No Electron, React, or IPC - just data in, decision out.
 */

import type {
	GoalExitDecision,
	GoalExitReason,
	GoalIterationRecord,
	GoalLoopStats,
	GoalMarkers,
	GoalRunConfig,
} from './types';
import { GOAL_RUN_HARD_ITERATION_CAP, STALL_THRESHOLD } from './types';
import { describeGoalPersistence, goalPersistUntil, isGoalPersisting } from './goalPersistence';

/**
 * Resolve one iteration's progress for both consumers of it.
 *
 * - `reported` is the raw self-report at full precision, stored on the history
 *   record for the exit evaluator. A missing marker carries the previous raw
 *   value forward (0 on the first iteration). It is NOT rounded: on a long goal
 *   an honest iteration can gain 0.06%, and a rounded series reads that as flat
 *   and stops a healthy run as stalled.
 * - `display` is what the user sees: a whole-percent, monotonic high-water mark
 *   (`previousDisplay` is the prior one), so a noisy self-assessment that dips
 *   never slides the bar backward.
 *
 * Shared by the desktop runner (`useGoalRunner`) and the CLI runner
 * (`goal-runner.ts`) so the two cannot drift.
 */
export function resolveGoalIterationProgress(
	markers: Pick<GoalMarkers, 'exactProgress'>,
	history: GoalIterationRecord[],
	previousDisplay: number
): { reported: number; display: number } {
	const reported =
		markers.exactProgress ?? (history.length > 0 ? history[history.length - 1].progress : 0);
	return { reported, display: Math.max(previousDisplay, Math.round(reported)) };
}

/**
 * Build a progress series for the stall check, normalizing any missing report.
 *
 * A record's `progress` is typed as a number, but a "silent" iteration (the
 * agent emitted no progress marker) can surface here as a nullish/non-finite
 * value. We treat that as no-progress by carrying the previous record's value
 * forward (or 0 for the first iteration) so a silent iteration counts toward a
 * stall rather than crashing the comparison.
 */
function normalizeProgressSeries(history: GoalIterationRecord[]): number[] {
	const series: number[] = [];
	for (let i = 0; i < history.length; i++) {
		const raw = history[i].progress;
		if (typeof raw === 'number' && Number.isFinite(raw)) {
			series.push(raw);
		} else {
			series.push(i > 0 ? series[i - 1] : 0);
		}
	}
	return series;
}

/**
 * Detect a stall against the (already normalized) progress series.
 *
 * A stall means the last `STALL_THRESHOLD` iterations show no upward progress
 * movement - every consecutive pair within that window is flat or declining.
 * Requires at least `STALL_THRESHOLD` entries.
 */
function detectStall(series: number[]): boolean {
	if (series.length < STALL_THRESHOLD) {
		return false;
	}
	const window = series.slice(series.length - STALL_THRESHOLD);
	for (let i = 1; i < window.length; i++) {
		if (window[i] > window[i - 1]) {
			return false; // an upward tick within the window resets the stall
		}
	}
	return true;
}

/**
 * The percent a stalled run is stuck at, as the user saw it.
 *
 * The run shows a whole-percent high-water mark (`resolveGoalIterationProgress`),
 * so a self-report that dips after a peak never moves the bar back. The stall
 * detail names that same number. The latest raw report would name the dip: a
 * run that reported 48, 42, 36 showed 48% everywhere and then stopped with
 * "stuck at 36%". `Math.round(max)` equals the running max of rounded values,
 * so this is exactly the displayed figure.
 */
function stalledAtPercent(series: number[]): number {
	return Math.round(Math.max(0, ...series));
}

/**
 * Flat loops in a row that stop the run: `detectStall` needs `STALL_THRESHOLD`
 * records with no rise between them, which is `STALL_THRESHOLD - 1` non-rising
 * steps after the loop that set the plateau.
 */
export const GOAL_STALL_FLAT_LIMIT = STALL_THRESHOLD - 1;

/**
 * The 1-based loop a running goal run is on. `goalIteration` on the batch state
 * counts FINISHED loops (the runner sets it after each one), so the loop in
 * flight is one past it, capped at a finite limit because the last loop's count
 * lands just before the run exits.
 */
export function goalLoopInFlight(
	finishedLoops: number | undefined,
	maxIterations: number | null | undefined
): number {
	const next = (finishedLoops ?? 0) + 1;
	return maxIterations == null ? next : Math.min(next, maxIterations);
}

/**
 * Summarize the finished loops for the Auto Run card: the last loop's raw gain
 * and how many trailing loops were flat. Reads the same normalized series as
 * `detectStall`, so `flatStreak` reaching `flatLimit` is exactly when the
 * evaluator stops the run as stalled.
 */
export function summarizeGoalLoops(
	history: GoalIterationRecord[],
	config: Pick<GoalRunConfig, 'maxIterations' | 'persistUntil'>,
	completedActiveMs: number
): GoalLoopStats {
	const maxIterations = config.maxIterations;
	const series = normalizeProgressSeries(history);
	const n = series.length;
	let flatStreak = 0;
	for (let i = n - 1; i > 0 && series[i] <= series[i - 1]; i--) {
		flatStreak++;
	}
	return {
		maxIterations,
		lastDelta: n === 0 ? null : series[n - 1] - (n > 1 ? series[n - 2] : 0),
		flatStreak,
		flatLimit: GOAL_STALL_FLAT_LIMIT,
		completedActiveMs,
		persistUntil: goalPersistUntil(config),
	};
}

/**
 * Whether a goal run that stopped for `reason` did what was asked: it met the
 * goal, or it persisted for the whole window the person set. Shared by every
 * runner and History writer so the success flag cannot drift between them.
 */
export function isSuccessfulGoalExit(reason: GoalExitReason): boolean {
	return reason === 'completed' || reason === 'persisted';
}

/**
 * The engine's last-resort stop for a run with no iteration cap: after
 * `GOAL_RUN_HARD_ITERATION_CAP` finished iterations with no completion,
 * deadlock, or stall, it stops rather than spin forever. A run with a
 * persistence window is exempt: its deadline already bounds it, and stopping
 * it early is exactly what the person turned persistence on to prevent.
 * Shared by the desktop runner and the CLI / hosted runner.
 */
export function goalSafetyCapDecision(
	config: GoalRunConfig,
	completedIterations: number
): GoalExitDecision | null {
	if (config.maxIterations !== null || goalPersistUntil(config) !== null) return null;
	if (completedIterations < GOAL_RUN_HARD_ITERATION_CAP) return null;
	return {
		action: 'stop',
		reason: 'max-iterations',
		detail: `Safety limit reached: stopped after ${GOAL_RUN_HARD_ITERATION_CAP} iterations without completion, deadlock, or stall.`,
	};
}

/**
 * Evaluate whether a goal-driven run should continue or stop.
 *
 * While the run's persistence window is open (`isGoalPersisting` at
 * `context.now`), nothing below stops it: it continues. Once the window has
 * closed, a completion still reads as `completed`; anything else stops as
 * `persisted` (the window ran its full length).
 *
 * Otherwise stop conditions are checked in strict priority order; the first match wins:
 *   1. Completion    - latest `complete` (or `progress === 100`), unless work the
 *                      run delegated is still running: a goal is not done while
 *                      its delegates are mid-work, so the run waits for them and
 *                      lets one more iteration judge what came back
 *   2. Deadlock      - latest `deadlock`
 *   3. Max iterations - finite `config.maxIterations` reached
 *   4. Stall          - no upward progress across the last `STALL_THRESHOLD` records
 *   5. otherwise      - continue
 *
 * `detail` is a concise, human-readable string surfaced in History.
 */
export function evaluateGoalExit(
	history: GoalIterationRecord[],
	config: GoalRunConfig,
	context: { pendingDelegations?: number; now?: number } = {}
): GoalExitDecision {
	// Nothing has run yet - keep going.
	if (history.length === 0) {
		return { action: 'continue' };
	}

	// Persistence: inside the window the run does not exit on anything it reports.
	const now = context.now ?? Date.now();
	if (isGoalPersisting(config, now)) {
		return { action: 'continue' };
	}

	const latest = history[history.length - 1];

	// 1. Completion beats everything, including a simultaneous iteration cap.
	const delegatesStillWorking = (context.pendingDelegations ?? 0) > 0;
	if ((latest.complete || latest.progress === 100) && !delegatesStillWorking) {
		return {
			action: 'stop',
			reason: 'completed',
			detail: `Agent self-reported the goal is complete (${latest.progress}%).`,
		};
	}

	// A persistence window that has closed ends the run: the person asked for this
	// long and no longer, so the normal rules below do not extend it.
	const persistence = describeGoalPersistence(config);
	if (persistence !== null) {
		return {
			action: 'stop',
			reason: 'persisted',
			// The percent the user saw: the whole-percent high-water mark.
			detail: `Persisted for the full window (${persistence}); progress ${stalledAtPercent(normalizeProgressSeries(history))}%.`,
		};
	}

	// 2. Deadlock - the agent declared it cannot make further progress. Prefer the
	// reason from the deadlock marker itself (what the prompt instructs the agent
	// to emit); fall back to the progress rationale only when no deadlock reason
	// was given.
	if (latest.deadlock) {
		const reason = latest.deadlockReason?.trim() || latest.rationale?.trim();
		return {
			action: 'stop',
			reason: 'deadlock',
			detail: reason
				? `Agent reported a deadlock: ${reason}`
				: 'Agent reported a deadlock with no stated reason.',
		};
	}

	// 3. Max iterations - only when a finite cap is configured.
	if (config.maxIterations !== null && history.length >= config.maxIterations) {
		return {
			action: 'stop',
			reason: 'max-iterations',
			detail: `Reached the maximum of ${config.maxIterations} iteration${
				config.maxIterations === 1 ? '' : 's'
			}.`,
		};
	}

	// 4. Stall - running without moving the number is no real progress. Use the
	// normalized series so a silent (missing-progress) iteration counts as flat
	// rather than a raw null. The detail names the high-water mark the user saw.
	const series = normalizeProgressSeries(history);
	if (detectStall(series)) {
		return {
			action: 'stop',
			reason: 'stalled',
			detail: `No progress across the last ${STALL_THRESHOLD} iterations (stuck at ${stalledAtPercent(series)}%).`,
		};
	}

	// 5. Healthy - keep going.
	return { action: 'continue' };
}
