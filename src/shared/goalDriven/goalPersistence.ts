/**
 * Goal run persistence: keep a Goal-Driven Auto Run going for a fixed window
 * (6 hours to 7 days), whatever the agent reports.
 *
 * Inside the window the run does not end on a completion, a deadlock, a stall,
 * or the iteration cap (`evaluateGoalExit`), and the engine's hard iteration cap
 * does not apply either (`goalSafetyCapDecision`): the deadline bounds the run.
 * Only Stop and the window's end finish it. The agent is told so every
 * iteration (`formatGoalPersistenceBrief`, the `{{GOAL_PERSISTENCE}}` variable),
 * so a goal it has met turns into hardening and a blocker turns into a new
 * approach rather than a repeat of the last attempt.
 *
 * The window is wall-clock: a run set to persist three days ends three days
 * after it started, paused or not. The person picks a step from
 * `GOAL_PERSIST_HOURS_STEPS` (`persistHours`); the
 * deadline (`persistUntil`) is fixed once when the run starts and travels with
 * the run's config, so a run resumed after a restart keeps its first deadline.
 *
 * Pure and dependency-light: the desktop runner, the CLI and hosted runner, the
 * launch modal, and the wire validators all read these rules.
 */

import { DURATION_MS, formatDurationWords } from '../duration';
import { formatTimestamp } from '../formatters';
import { parseDurationInput } from '../timeInput';
import type { GoalRunConfig } from './types';

/**
 * The windows a run can persist for, in hours, shortest first: the Goal-Driven
 * tab's slider stops and the only values the launch validators accept. Hours
 * under a day give a short overnight push; whole days run up to a week.
 */
export const GOAL_PERSIST_HOURS_STEPS: readonly number[] = [
	6, 12, 18, 24, 48, 72, 96, 120, 144, 168,
];

/** Where the slider starts the first time persistence is turned on: one day. */
export const GOAL_PERSIST_DEFAULT_HOURS = 24;

const HOURS_PER_DAY = 24;

/** "6h" or "3d": a step's short name, for the slider's tick labels and CLI values. */
export function formatGoalPersistShort(hours: number): string {
	return hours % HOURS_PER_DAY === 0 ? `${hours / HOURS_PER_DAY}d` : `${hours}h`;
}

/** "6 hours" or "3 days", for the slider read-out, History and the CLI banner. */
export function formatGoalPersistHours(hours: number): string {
	if (hours % HOURS_PER_DAY === 0) {
		const days = hours / HOURS_PER_DAY;
		return `${days} day${days === 1 ? '' : 's'}`;
	}
	return `${hours} hour${hours === 1 ? '' : 's'}`;
}

const STEP_NAMES = GOAL_PERSIST_HOURS_STEPS.map(formatGoalPersistShort).join(', ');

/**
 * Why a `persistHours` value is refused, or `undefined` when it is acceptable.
 * Absent and `null` (persistence off) are acceptable; anything else must be one
 * of `GOAL_PERSIST_HOURS_STEPS`.
 */
export function goalPersistHoursProblem(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	return typeof value === 'number' && GOAL_PERSIST_HOURS_STEPS.includes(value)
		? undefined
		: `Persistence must be one of ${STEP_NAMES}.`;
}

/**
 * Parse a window the user typed (`6h`, `12h`, `1d`, `24h`, `7d`) to hours, or
 * `null` when it is not a duration. The result still has to pass
 * `goalPersistHoursProblem`: `5h` parses but is not a step.
 */
export function parseGoalPersistWindow(raw: string): number | null {
	const ms = parseDurationInput(raw);
	if (ms === null || ms % DURATION_MS.hour !== 0) return null;
	return ms / DURATION_MS.hour;
}

/**
 * The config a run starts with: `persistUntil` fixed from `persistHours` at
 * `now`. Idempotent: a config that already carries a deadline (a run resumed
 * after a restart, or reclaimed after a reload) keeps it. A `persistHours` off the
 * bounds is treated as off rather than trusted, since a config can arrive from
 * a saved session or another client.
 *
 * A persisting run has no iteration cap: the deadline is its bound, so
 * `maxIterations` becomes `null` and the run's readouts never show a loop
 * count past a cap it ignores. A config without persistence comes back as the
 * same object.
 */
export function resolveGoalPersistence(config: GoalRunConfig, now: number): GoalRunConfig {
	const resolved = goalPersistUntil(config);
	if (resolved !== null) {
		return config.maxIterations === null ? config : { ...config, maxIterations: null };
	}
	const hours = config.persistHours;
	if (hours === undefined || hours === null || goalPersistHoursProblem(hours)) return config;
	return { ...config, maxIterations: null, persistUntil: now + hours * DURATION_MS.hour };
}

/** The run's resolved deadline, or `null` when persistence is off. */
export function goalPersistUntil(config: Pick<GoalRunConfig, 'persistUntil'>): number | null {
	const until = config.persistUntil;
	return typeof until === 'number' && Number.isFinite(until) ? until : null;
}

/** True while the run's persistence window is still open at `now`. */
export function isGoalPersisting(
	config: Pick<GoalRunConfig, 'persistUntil'>,
	now: number
): boolean {
	const until = goalPersistUntil(config);
	return until !== null && now < until;
}

/** One line naming the window, for History, the start log and the CLI: "3 days, until ...". */
export function describeGoalPersistence(config: GoalRunConfig): string | null {
	const until = goalPersistUntil(config);
	if (until === null) return null;
	const hours = config.persistHours;
	const lead = typeof hours === 'number' ? `${formatGoalPersistHours(hours)}, ` : '';
	return `${lead}until ${formatTimestamp(until, 'full')}`;
}

/**
 * The block the goal prompt carries while the window is open (the
 * `{{GOAL_PERSISTENCE}}` variable); empty when persistence is off or over.
 */
export function formatGoalPersistenceBrief(config: GoalRunConfig, now: number): string {
	if (!isGoalPersisting(config, now)) return '';
	const until = goalPersistUntil(config)!;
	const left = formatDurationWords(until - now, 2);
	return [
		'### Persistence window',
		'',
		`This run persists until **${formatTimestamp(until, 'full')}** (${left} from now). It does not end when you report the goal complete, when you declare a deadlock, or when progress stays flat: another iteration always follows until the window closes or the operator presses Stop.`,
		'',
		'- **Goal met?** Keep raising its quality: verify it end to end, harden edge cases, add the tests that are missing, close any gap against the exit criteria, and improve what you built. Report progress honestly; 100 is fine when it is true.',
		'- **Blocked or flat?** Change your approach instead of repeating the last attempt: try another path, move a different part of the goal, or build around the blocker.',
		'- **Asked to stop in a steering note?** A deadlock does not stop this run. Say in your synopsis that the operator must press Stop.',
		'- Still end every iteration with the progress marker.',
	].join('\n');
}
