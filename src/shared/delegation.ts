/**
 * Delegation model - interactive vs autonomous Maestro usage.
 *
 * Maestro tracks AI work in two places that never meet: `query_events` in the
 * stats DB (one row per turn, tagged `user` for a prompt you typed and `auto`
 * for an Auto Run task or a message Auto Drive sent, which `auto_drive` marks) and `cue_events` in the Cue DB (one row per unattended
 * Cue run). Neither half answers "how much of my AI work runs without me", so
 * the main process merges them into a `DelegationTotals` and every delegation
 * surface reads that one shape.
 *
 * The vocabulary, fixed here so the dashboard can't drift:
 *
 *   - INTERACTIVE - a turn you typed and waited on (`source: 'user'`).
 *   - DELEGATED   - Auto Run tasks, turns Auto Drive started, and Cue runs. Work
 *                   that happened whether or not you were at the keyboard.
 *
 * The score is a share of TIME, not of turn count, because those answer
 * different questions: an Auto Run batch is a handful of long turns while an
 * afternoon of chat is hundreds of short ones, so a count-based share would
 * report a heavily delegated day as barely delegated at all.
 *
 * THE TWO SIDES MAY NOT COVER THE SAME HISTORY, and the asymmetry can be severe
 * enough to invert the number if it is ignored:
 *
 *   - `query_events` is never pruned: the stats DB has no retention, so
 *     interactive and automated rows go back to the install.
 *   - Cue totals go back to the first day Cue statistics cover
 *     (`getCueStatsSince()`). `cue_events` itself is pruned to the user's Cue
 *     history retention, but each pruned day is first rolled up into
 *     `cue_daily_stats`. Builds before that rollup deleted the runs outright, so
 *     on an older install the Cue side starts years after the interactive side.
 *
 * A lifetime score built from both would weigh that shorter Cue history against
 * the whole install, which is backwards for a score meant to reward delegating
 * more. The lifetime figure therefore takes its Cue half from
 * `autoRunStats.cueTimeMs`, a persisted accumulator that predates the rollup
 * (see `withLifetimeCueTime`).
 *
 * No Electron imports: the CLI and tests bundle this.
 */

/**
 * One contributor to the delegation split.
 *
 * `count` is turns for the interactive and automated slices and whole runs for
 * the Cue slice - the two systems count different units, which is exactly why
 * the score is computed from `durationMs`.
 */
export interface DelegationSlice {
	count: number;
	durationMs: number;
}

/** What every surface calls each slice. */
export const DELEGATION_SLICE_LABELS = {
	interactive: 'Interactive',
	autoRun: 'Auto Run',
	autoDrive: 'Auto Drive',
	cue: 'Cue',
} as const;

export type DelegationSliceKey = keyof typeof DELEGATION_SLICE_LABELS;

/** The slices in the order every surface draws them. */
export const DELEGATION_SLICE_KEYS = [
	'interactive',
	'autoRun',
	'autoDrive',
	'cue',
] as const satisfies readonly DelegationSliceKey[];

/**
 * The Auto Drive slice of a window. It carries its tokens because nothing else can
 * tell them apart: the token scan splits by who started a SESSION, and an Auto
 * Drive turn runs inside one the user started.
 */
export interface AutoDriveSlice extends DelegationSlice {
	tokens: number;
}

/** Interactive / Auto Run / Auto Drive / Cue totals for a window (or for all retained history). */
export interface DelegationTotals {
	interactive: DelegationSlice;
	autoRun: DelegationSlice;
	autoDrive: AutoDriveSlice;
	cue: DelegationSlice;
}

/** One local-time day of the delegation split, for the Activity trend chart. */
export interface DelegationDay {
	/** Local-time YYYY-MM-DD bucket, matching every other per-day series. */
	date: string;
	interactive: DelegationSlice;
	autoRun: DelegationSlice;
	autoDrive: DelegationSlice;
	cue: DelegationSlice;
}

/** Milestones on the delegation track, ascending. */
export const DELEGATION_MILESTONES = [25, 50, 75, 100] as const;

export type DelegationMilestone = (typeof DELEGATION_MILESTONES)[number];

/** Short names for each milestone, used in the tooltip and the unlock line. */
export const DELEGATION_MILESTONE_LABELS: Record<DelegationMilestone, string> = {
	25: 'Delegating',
	50: 'Half Autonomous',
	75: 'Mostly Autonomous',
	100: 'Fully Autonomous',
};

/** An empty split, for loading and error states. */
export function emptyDelegationTotals(): DelegationTotals {
	return {
		interactive: { count: 0, durationMs: 0 },
		autoRun: { count: 0, durationMs: 0 },
		autoDrive: { count: 0, durationMs: 0, tokens: 0 },
		cue: { count: 0, durationMs: 0 },
	};
}

/** A day with no activity. */
export function emptyDelegationDay(date: string): DelegationDay {
	return {
		date,
		interactive: { count: 0, durationMs: 0 },
		autoRun: { count: 0, durationMs: 0 },
		autoDrive: { count: 0, durationMs: 0 },
		cue: { count: 0, durationMs: 0 },
	};
}

/** Add every slice's count and time in `source` to `target`. */
export function addDelegationSlices(
	target: Record<DelegationSliceKey, DelegationSlice>,
	source: Record<DelegationSliceKey, DelegationSlice>
): void {
	for (const key of DELEGATION_SLICE_KEYS) {
		target[key].count += source[key].count;
		target[key].durationMs += source[key].durationMs;
	}
}

/** The delegated slices of a window, a day, or a chart bar. */
type DelegatedSlices = Record<Exclude<DelegationSliceKey, 'interactive'>, DelegationSlice>;

/** Time that ran without you: Auto Run, Auto Drive, and Cue. */
export function delegatedMs(totals: DelegatedSlices): number {
	return totals.autoRun.durationMs + totals.autoDrive.durationMs + totals.cue.durationMs;
}

/** Time you typed a prompt for and waited on. */
export function interactiveMs(totals: DelegationTotals): number {
	return totals.interactive.durationMs;
}

/** Delegated plus interactive. Zero means nothing is tracked yet. */
export function trackedMs(totals: DelegationTotals): number {
	return interactiveMs(totals) + delegatedMs(totals);
}

/** Turns and runs that ran without you: Auto Run, Auto Drive, and Cue. */
export function delegatedCount(totals: DelegatedSlices): number {
	return totals.autoRun.count + totals.autoDrive.count + totals.cue.count;
}

/** Delegated turns/runs plus interactive turns. */
export function trackedCount(totals: Record<DelegationSliceKey, DelegationSlice>): number {
	return totals.interactive.count + delegatedCount(totals);
}

/**
 * Share of tracked time that ran without you, 0-100.
 *
 * Returns 0 when nothing is tracked rather than NaN, so a fresh install renders
 * an honest empty track instead of a broken one.
 */
export function delegationPercent(totals: DelegationTotals): number {
	const total = trackedMs(totals);
	if (total <= 0) return 0;
	return (delegatedMs(totals) / total) * 100;
}

/**
 * Share of tracked turns that ran without you, 0-100. Only for the Queries
 * mode of the trend chart - the headline score is always time-based.
 */
export function delegationPercentByCount(totals: DelegationTotals): number {
	const total = trackedCount(totals);
	if (total <= 0) return 0;
	return (delegatedCount(totals) / total) * 100;
}

/**
 * Swap in the lifetime Cue accumulator for a score that claims to cover all
 * history.
 *
 * Cue statistics can start much later than `query_events` (runs pruned before
 * the daily rollup existed are gone), so the merged totals can weigh part of the
 * Cue history against the entire install. `autoRunStats.cueTimeMs` is the same
 * time counted a different way: the engine credits it live as runs complete and
 * it is persisted in settings, so no prune ever touched it.
 *
 * Takes the LARGER of the two rather than replacing outright, because the
 * accumulator floors each run to whole minutes and only started being written
 * when Cue credit was split out - on a young install, or one whose Cue runs are
 * mostly sub-minute, the Cue database can legitimately hold more. Either way the
 * result is a lower bound, never an inflated one.
 *
 * Only `durationMs` moves. There is no lifetime Cue run COUNT to restore, and
 * the count only feeds the range-scoped Queries mode of the trend chart, which
 * reads the Cue database anyway.
 */
export function withLifetimeCueTime(
	totals: DelegationTotals,
	lifetimeCueMs: number | undefined
): DelegationTotals {
	if (!Number.isFinite(lifetimeCueMs ?? NaN) || (lifetimeCueMs ?? 0) <= totals.cue.durationMs) {
		return totals;
	}
	return {
		...totals,
		cue: { count: totals.cue.count, durationMs: lifetimeCueMs as number },
	};
}

/** The delegation fields a leaderboard submission carries to runmaestro.ai. */
export interface LeaderboardDelegationFields {
	interactiveTimeMs: number;
	delegatedTimeMs: number;
}

/**
 * Lifetime interactive and delegated time for a leaderboard submission, or
 * null when there is nothing to send.
 *
 * `totals` must be the all-history split (`getDelegationTotals('all')`) and
 * `lifetimeCueMs` the persisted `autoRunStats.cueTimeMs`, so the delegated
 * share the site computes for a one-install user equals the Overview card's
 * Delegation Score. The two fields travel together or not at all: null when
 * either is not a finite non-negative number, or when nothing is tracked yet.
 */
export function leaderboardDelegationFields(
	totals: DelegationTotals,
	lifetimeCueMs: number | undefined
): LeaderboardDelegationFields | null {
	const lifetime = withLifetimeCueTime(totals, lifetimeCueMs);
	const interactiveTimeMs = interactiveMs(lifetime);
	const delegatedTimeMs = delegatedMs(lifetime);
	const valid = (ms: number) => Number.isFinite(ms) && ms >= 0;
	if (!valid(interactiveTimeMs) || !valid(delegatedTimeMs)) return null;
	if (interactiveTimeMs + delegatedTimeMs <= 0) return null;
	return { interactiveTimeMs, delegatedTimeMs };
}

/** Sum a per-day series back into a single split. Days carry no tokens, so neither does it. */
export function sumDelegationDays(days: DelegationDay[]): DelegationTotals {
	const totals = emptyDelegationTotals();
	for (const day of days) {
		addDelegationSlices(totals, day);
	}
	return totals;
}

/** The most a conductor ever delegated in one local day. */
export interface DelegationDayPeaks {
	/** Agent time, summed over parallel runs, so it can pass 24 hours. */
	maxDelegatedMsPerDay: number;
	/** Auto Run and Auto Drive turns plus Cue runs. */
	maxDelegationsPerDay: number;
}

/** Both peaks over a per-day series; they may come from different days. */
export function delegationDayPeaks(days: Iterable<DelegationDay>): DelegationDayPeaks {
	const peaks: DelegationDayPeaks = { maxDelegatedMsPerDay: 0, maxDelegationsPerDay: 0 };
	for (const day of days) {
		peaks.maxDelegatedMsPerDay = Math.max(peaks.maxDelegatedMsPerDay, delegatedMs(day));
		peaks.maxDelegationsPerDay = Math.max(peaks.maxDelegationsPerDay, delegatedCount(day));
	}
	return peaks;
}

/**
 * Highest milestone the given percentage has reached, or 0 for none.
 *
 * Comparison is on the raw percentage, not a rounded one: 74.6% displays as
 * "75%" but has not reached the milestone, and unlocking on the rounded value
 * would fill the bar to a mark the number behind it never hit.
 */
export function highestMilestoneReached(percent: number): number {
	let reached = 0;
	for (const milestone of DELEGATION_MILESTONES) {
		if (percent >= milestone) reached = milestone;
	}
	return reached;
}

/** Next milestone above `percent`, or null once 100% is reached. */
export function nextMilestone(percent: number): DelegationMilestone | null {
	for (const milestone of DELEGATION_MILESTONES) {
		if (percent < milestone) return milestone;
	}
	return null;
}

/**
 * Normalize a persisted milestone high-water mark.
 *
 * The stored value is the highest milestone ever unlocked, which is why the
 * bar can stay filled past a score that has since fallen. Anything that is not
 * one of the milestones (a value from a future build, a hand-edited settings
 * file) rounds DOWN to the nearest real milestone rather than being trusted, so
 * the fill can never claim a mark that does not exist on the track.
 */
export function normalizeUnlockedMilestone(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
	return highestMilestoneReached(value);
}

/**
 * How much more delegated time would reach `target`, holding interactive time
 * fixed. Returns 0 once the target is already met.
 *
 * Solves `(d + x) / (i + d + x) = target/100` for x, which is the honest
 * answer to "how far away am I": adding delegated time grows both the
 * numerator and the denominator, so the gap is never just `target% * total`.
 * A 100% target is unreachable while any interactive time is retained, and
 * reports Infinity rather than a number the user could chase.
 */
export function delegatedMsToReach(totals: DelegationTotals, target: number): number {
	const delegated = delegatedMs(totals);
	const interactive = interactiveMs(totals);
	const total = interactive + delegated;
	if (total > 0 && (delegated / total) * 100 >= target) return 0;
	if (target >= 100) return interactive > 0 ? Infinity : 0;
	const fraction = target / 100;
	// x = (target * interactive - (1 - target) * delegated) / (1 - target)
	const needed = (fraction * interactive - (1 - fraction) * delegated) / (1 - fraction);
	return Math.max(0, needed);
}
