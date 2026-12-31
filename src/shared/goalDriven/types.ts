/**
 * Type contracts for Goal-Driven Auto Run mode.
 *
 * Goal-Driven mode is the document-less counterpart to Maestro's existing
 * task/document-driven Auto Run. Instead of counting `- [ ]` checkboxes, the
 * agent pursues a free-text goal and, at the end of each iteration, emits a
 * structured `<!-- maestro:... -->` marker (see `goalMarkers.ts`) that the
 * engine parses to drive a progress bar and decide when to stop (see
 * `goalExitEvaluator.ts`).
 *
 * These types are pure data contracts - no Electron, React, or IPC. They are
 * consumed by later phases (the engine, the modal, the progress UI).
 */

import type { AgentSshRemoteConfig, ToolType } from '../types';

/** User-authored configuration for a goal-driven run. */
export interface GoalRunConfig {
	/** The free-text objective the agent pursues. */
	goal: string;
	/**
	 * Free-text guidance describing what "done" looks like and when to declare
	 * a deadlock. Surfaced to the agent in its prompt; not machine-parsed here.
	 */
	exitCriteria: string;
	/**
	 * Shell command Maestro runs when the agent claims completion. Exit code 0 is
	 * the only result that ends the run as completed; anything else sends the
	 * agent back to work (see `goalVerification.ts`). Fixed at launch. Absent =
	 * the agent's own report ends the run.
	 */
	verifyCommand?: string;
	/** Maximum iterations before forcing a stop. `null` = run indefinitely. */
	maxIterations: number | null;
	/**
	 * Persistence: keep the run going for this many hours (6h to 7d), whatever the agent
	 * reports. Inside the window a completion, a deadlock, a stall and the
	 * iteration cap do not end the run; only Stop and the window's end do.
	 * Absent or `null` = off. Bounds in `goalPersistence.ts`.
	 */
	persistHours?: number | null;
	/**
	 * The wall-clock instant (epoch ms) the persistence window closes. Resolved
	 * once from `persistHours` when the run starts (`resolveGoalPersistence`) and
	 * carried from then on, so a run resumed after a restart keeps its original
	 * deadline instead of starting a fresh window.
	 */
	persistUntil?: number | null;
}

/**
 * Parsed markers from a single iteration's agent output.
 *
 * Any field may be absent in the raw text; the parser normalizes missing
 * values to `null`/`false`. The caller (the exit evaluator) decides how to
 * treat a missing progress report.
 */
export interface GoalMarkers {
	/** Reported progress, clamped to 0-100 and rounded; `null` if not reported. */
	progress: number | null;
	/**
	 * The same report clamped to 0-100 but NOT rounded; `null` if not reported.
	 * Stall detection reads this one: on a long goal a real iteration can move
	 * the needle by a fraction of a percent (48.27 -> 48.33), which `progress`
	 * rounds flat and would misread as a stall.
	 */
	exactProgress: number | null;
	/** Optional short rationale accompanying the progress marker; `null` if absent or empty. */
	rationale: string | null;
	/** True if the agent declared the goal complete (bare marker or progress === 100). */
	complete: boolean;
	/** True if the agent declared a deadlock. */
	deadlock: boolean;
	/** Optional reason the agent gave for the deadlock; `null` if absent. */
	deadlockReason: string | null;
}

/** One row of run history, recorded per completed iteration. */
export interface GoalIterationRecord {
	/** 1-based iteration number. */
	iteration: number;
	/**
	 * Raw progress for this iteration at full reported precision (0-100, never
	 * null in history). Not rounded, so sub-1% movement resets a stall window.
	 */
	progress: number;
	/** Optional rationale captured from the iteration's progress marker. */
	rationale: string | null;
	/** Whether the iteration reported completion. */
	complete: boolean;
	/** Whether the iteration reported a deadlock. */
	deadlock: boolean;
	/** Optional reason captured from the iteration's deadlock marker; `null` if absent. */
	deadlockReason: string | null;
	/** Result of the verify command, when this iteration's completion claim was checked. */
	verification?: GoalVerifyResult;
}

/**
 * Result of running a goal run's verify command once. A check the user stopped
 * has no result: the run it belonged to is ending.
 */
export interface GoalVerifyResult {
	/** The command as it was run. */
	command: string;
	status: 'passed' | 'failed' | 'timeout' | 'spawn-error';
	/** Process exit code; `null` when the command never ran, timed out, or died from a signal. */
	exitCode: number | null;
	durationMs: number;
	/** End of stdout and stderr together, in arrival order, without ANSI codes. */
	output: string;
	/** Why the command could not run or ended without an exit code. */
	error?: string;
	/** Identity of this failure, for spotting the same one twice in a row. */
	fingerprint: string;
}

/** What a caller hands the main process to run a verify command as an agent. */
export interface GoalVerifyRunRequest {
	/** Names this check so it can be cancelled. */
	id: string;
	/** The agent it is for: a hosted one's command runs on its host. */
	ownerAgentId?: string;
	command: string;
	/** The agent's provider, whose environment applies when the agent sets none. */
	toolType: ToolType;
	/** The agent's working directory, on the agent's own host. */
	cwd: string;
	/** The agent's own environment overrides. */
	customEnvVars?: Record<string, string>;
	sshConfig?: AgentSshRemoteConfig;
}

/** The reason a goal-driven run stopped. */
export type GoalExitReason =
	| 'completed'
	| 'deadlock'
	| 'max-iterations'
	| 'stalled'
	| 'persisted'
	| 'verification-failed'
	| 'stopped-by-user';

/** The evaluator's decision after an iteration: keep going or stop (and why). */
export type GoalExitDecision =
	| { action: 'continue' }
	| { action: 'stop'; reason: GoalExitReason; detail: string };

/**
 * Per-loop readout for a running goal run, published on the batch state so the
 * Auto Run card can show momentum instead of an ETA (a goal run has no task
 * count to project from). Built by `summarizeGoalLoops()` after each loop.
 */
export interface GoalLoopStats {
	/** The run's iteration cap; `null` for an unlimited run. */
	maxIterations: number | null;
	/** Raw progress gained by the last finished loop (can be negative); `null` before the first one finishes. */
	lastDelta: number | null;
	/** Finished loops in a row that did not raise progress. */
	flatStreak: number;
	/** Flat loops in a row that stop the run as stalled. */
	flatLimit: number;
	/** Active run time (sleep and paused spans excluded) when the last loop finished. */
	completedActiveMs: number;
	/** When the run's persistence window closes (epoch ms); `null` when persistence is off. */
	persistUntil: number | null;
}

/**
 * Number of consecutive non-progressing iterations that trips stall detection.
 *
 * Mirrors `MAX_CONSECUTIVE_NO_CHANGES` (= 3) in the task-mode runner
 * (`src/renderer/hooks/batch/internal/useBatchRunner.ts`). Both detectors share
 * the same intent: an agent that keeps running without moving the needle is
 * making no real progress. Keeping the values aligned keeps the two Auto Run
 * modes conceptually consistent.
 */
export const STALL_THRESHOLD = 3;

/**
 * Absolute upper bound on iterations for an "infinite" (`maxIterations: null`)
 * run.
 *
 * The normal exit paths - completion, deadlock, and stall detection - should
 * stop any healthy run long before this. But a buggy or adversarial agent can
 * defeat the stall detector indefinitely (e.g. oscillating its reported
 * progress 50 → 51 → 50 → 51 so a strict upward tick keeps resetting the stall
 * window) while never reaching 100 or declaring a deadlock. Without a hard
 * ceiling that pattern would spin forever, burning tokens and money. The cap is
 * deliberately high so it never interferes with a legitimately long goal; it is
 * a last-resort safety net, not a tuning knob, and hitting it is reported as a
 * "safety limit reached" stop rather than a normal completion.
 */
export const GOAL_RUN_HARD_ITERATION_CAP = 500;
