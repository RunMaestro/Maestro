/**
 * Lifetime activity counters: how often this install delegated work.
 *
 * Each counter is one row in the stats DB's `activity_counters` table, bumped
 * by `recordActivityCounter()` in the main process at the one choke point the
 * action passes through. They are per install and only grow. Nothing older than
 * the build that added a counter is counted.
 *
 * Import-free so the main process, the renderer and the CLI share the names.
 */

/** Every counter, in the order they are reported. */
export const ACTIVITY_COUNTERS = [
	/** A cross-agent consult: an `@mention` or `maestro-cli ask` (`cross-agent:send`). */
	'consults',
	/** An agent handed work to another agent with `maestro-cli dispatch`. */
	'dispatches',
	/** A group chat moderator turn (one round of routing to participants). */
	'groupChatRounds',
	/** A Cue subscription started a run. */
	'cueRuns',
] as const;

export type ActivityCounter = (typeof ACTIVITY_COUNTERS)[number];

/** Lifetime count per counter. A counter never bumped reads 0. */
export type ActivityCounts = Record<ActivityCounter, number>;

export function isActivityCounter(value: unknown): value is ActivityCounter {
	return (ACTIVITY_COUNTERS as readonly unknown[]).includes(value);
}

/** Fold stored rows into a full `ActivityCounts`, ignoring unknown or invalid rows. */
export function toActivityCounts(
	rows: Iterable<{ counter: string; count: number }>
): ActivityCounts {
	const counts = Object.fromEntries(ACTIVITY_COUNTERS.map((c) => [c, 0])) as ActivityCounts;
	for (const row of rows) {
		if (!isActivityCounter(row.counter)) continue;
		if (!Number.isFinite(row.count) || row.count < 0) continue;
		counts[row.counter] = Math.floor(row.count);
	}
	return counts;
}
